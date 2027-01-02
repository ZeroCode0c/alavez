#!/usr/bin/env node
/**
 * Starting the agent: read the link, open mpv, open the connection, and get out of the way.
 *
 * There is no login, no account and no token to save: the link is the whole of membership, and
 * what is remembered afterwards is the id this room minted, filed under this room.
 */
import { existsSync } from 'node:fs';
import readline from 'node:readline';
import { Agent } from './agent.ts';
import type { EntryId } from './proto.ts';
import { KEY_BINDINGS, parseCli, UsageError, type WatchArgs } from './cli.ts';
import { Connection } from './connection.ts';
import {
    loadConfig,
    memberFor,
    rememberMember,
    suggestedName,
    updateConfig,
    type Config,
} from './config.ts';
import { resolveLang, setLang, t } from './i18n.ts';
import { parseRoomLink } from './link.ts';
import { logLine, makeLogger, type Logger } from './log.ts';
import { logPath, openLogFile, type LogFile } from './logfile.ts';
import { startAtFolder, pickFiles, NO_DIALOG } from './media/pick.ts';
import { MpvPlayer } from './mpv/player.ts';
import { socketDirFor, spawnMpv, type MpvProcess } from './mpv/spawn.ts';
import { sweepLeftoverMpv } from './mpv/janitor.ts';
import { VERSION } from './version.ts';

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
    const out = (text: string): void => void process.stdout.write(text);
    const err = (text: string): void => void process.stderr.write(text);
    const config = await loadConfig(env).catch((): Config => ({}));
    setLang(resolveLang(env, config.lang).code);

    let args;
    try {
        args = parseCli(argv);
    } catch (error) {
        if (error instanceof UsageError) {
            err(`${t(error.key, error.vars)}\n${t('cli.seeHelp')}\n`);
            return 2;
        }
        throw error;
    }

    if (args.cmd === 'help') {
        out(`${t('cli.usage', { version: VERSION })}`);
        return 0;
    }
    if (args.cmd === 'version') {
        out(`alavez-agent ${VERSION}\n`);
        return 0;
    }

    // Opened before anything else can go wrong, so that a run which falls over on its first
    // step -- no mpv on the machine, a link that is not a room, a coordinator that is not
    // there -- still leaves behind the reason it did.
    const trail = args.withLog ? openTrail(args.logFile ?? logPath(env), err) : null;
    if (trail) err(`${t('log.writingTo', { path: trail.path })}\n`);
    const logger = makeLogger({
        verbose: args.verbose,
        file: trail ? (line: string) => trail.write(line) : null,
    });
    trail?.write(logLine('info', [`alavez-agent ${VERSION}, pid ${process.pid}, joining a room`]));

    try {
        return await watch(args, env, err, logger, trail);
    } catch (error) {
        const gaveUp = t('cli.gaveUp', { message: (error as Error).message });
        err(`${gaveUp}\n`);
        // The terminal only gets the stack when asked; the file always does, because the stack
        // is the whole of what the morning after has to work with.
        trail?.write(logLine('error', [gaveUp, error as Error]));
        if (args.verbose) err(`${(error as Error).stack ?? ''}\n`);
        return 1;
    } finally {
        trail?.close();
    }
}

/**
 * The log, or nothing and a word about why.
 *
 * A read-only home, a full disk or a `--log-file` pointing into a directory that is not one are
 * all real, and none of them is a reason not to watch a film. It is said once, on the terminal,
 * and the room carries on without a log.
 */
function openTrail(file: string, err: (text: string) => void): LogFile | null {
    const complain = (why: unknown): void => {
        err(`${t('log.cannotWrite', { path: file, why: (why as Error).message })}\n`);
    };
    try {
        return openLogFile(file, { onTrouble: complain });
    } catch (why) {
        complain(why);
        return null;
    }
}

async function watch(
    args: WatchArgs,
    env: NodeJS.ProcessEnv,
    err: (text: string) => void,
    logger: Logger,
    trail: LogFile | null,
): Promise<number> {
    const link = parseRoomLink(args.link);
    const config = await loadConfig(env).catch((): Config => ({}));
    const name = args.name?.trim() || config.name || suggestedName(env);
    if (args.name && args.name.trim() !== config.name) {
        await updateConfig({ name: args.name.trim() }, env).catch(() => undefined);
    }

    let mpv: MpvProcess | null = null;
    let player: MpvPlayer | null = null;
    if (args.withMpv) {
        // Before starting one of our own: close any mpv whose agent is gone. An agent that was
        // killed outright could not quit its player, and what it leaves is an idle window with
        // nothing driving it, which looks to everybody like the program being broken.
        const swept = await sweepLeftoverMpv({ dir: socketDirFor(env) });
        if (swept.length > 0) logger.debug(`closed ${swept.length} mpv left behind`);

        mpv = await spawnMpv({
            bin: args.mpv ?? config.mpv ?? env.ALAVEZ_MPV,
            args: args.mpvArgs,
            verbose: args.verbose,
        });
    }

    const notify = (text: string, durationMs = 3000): void => {
        err(`${text}\n`);
        // Written down as well, and not as a debug line: these are the things the agent chose
        // to interrupt somebody with -- reconnecting, the room gone, no first frame -- and they
        // are the narrative anybody reading the file afterwards is looking for.
        trail?.write(logLine('info', [text]));
        void player?.showText(text, durationMs);
    };

    // There is nothing left to stay for when a signal arrives, mpv closes, somebody types
    // `leave`, or the room itself stops existing. Made here, above the agent, because the agent
    // is given a way to end it; the things that end it are registered further down.
    let finish: () => void = () => undefined;
    const done = new Promise<void>(resolve => {
        finish = resolve;
    });
    const quit = (): void => finish();
    /** Whether the room was gone rather than left, which is not a clean night out. */
    let vanished = false;

    const connection = new Connection({ url: link.socketUrl, logger });

    // The player needs to ask the agent what the room is doing, and the agent needs the player
    // to obey with. They are tied together here, the player first and the agent around it.
    let agent: Agent | null = null;
    if (mpv) {
        player = new MpvPlayer(mpv.ipc, {
            holdResume: () => agent?.wantsPlaying !== true,
            holdActions: () => agent?.member == null,
            onHeldAction: action => logger.debug('too early for', action.type),
            onNoFirstFrame: () => notify(t('agent.mpvNoFrame'), 5000),
        });
        await player.init();
    }

    const liveAgent = new Agent({
        connection,
        player,
        token: link.token,
        name,
        // Whoever handed this over wins. `--member`, then the member on the handover link,
        // then what this machine remembers of its own last visit: the first two are somebody
        // saying "you are the other half of *this* member", and the third is only a guess from
        // a previous time -- which is right for coming back and wrong for a fresh handover,
        // because a room reached from a different browser is a different member.
        knownMember: args.member ?? link.member ?? memberFor(config, link.token),
        baseUrl: link.baseUrl,
        logger,
        smooth: args.smooth,
        notify,
        onIdentified: (room, member) => rememberMember(room, member, env),
        onRoomGone: () => {
            vanished = true;
            notify(t('agent.roomGone'), 6000);
            quit();
        },
        // The room asked this member's own agent for a dialog; `addFiles` is declared below
        // and closed over, so the two halves of Add videos are the same code path.
        onPick: () => void addFiles(),
        onPickFor: entry => void declareFor(entry),
    });
    agent = liveAgent;

    connection.on('open', () => liveAgent.hello());
    connection.on('frame', frame => liveAgent.handle(frame));
    connection.on('closed', (attempt, delay) => {
        logger.info('connection closed, attempt', attempt);
        notify(t('agent.reconnecting', { seconds: Math.round(delay / 1000) }), 3000);
    });

    const addFiles = async (): Promise<boolean> => {
        const picked = await pickFiles(
            t('pick.dialogTitle'),
            startAtFolder(config.mediaDir ?? env.ALAVEZ_MEDIA_DIR, existsSync),
        );
        if (picked === NO_DIALOG) {
            // Said in the room as well: the button that opened this is there, not here.
            notify(t('pick.noDialog'), 5000);
            liveAgent.tell(t('pick.noDialog'));
            return false;
        }
        if (picked.length === 0) {
            notify(t('pick.cancelled'), 2000);
            return true;
        }
        await liveAgent.bring(picked);
        return true;
    };

    /**
     * The dialog, answering about one entry: this file of mine is that one.
     *
     * One file, not many -- the question is about a single entry, and a second choice could
     * only contradict the first. The dialog opens in the folder of a copy already matched for
     * that entry when there is one, because the other rip is usually beside it.
     */
    const declareFor = async (entry: EntryId): Promise<void> => {
        const picked = await pickFiles(
            t('pick.dialogTitleFor', { title: liveAgent.titleOfEntry(entry) }),
            startAtFolder(config.mediaDir ?? env.ALAVEZ_MEDIA_DIR, existsSync),
            { many: false },
        );
        if (picked === NO_DIALOG) {
            notify(t('pick.noDialog'), 5000);
            liveAgent.tell(t('pick.noDialog'));
            return;
        }
        const path = picked[0];
        if (path === undefined) {
            notify(t('pick.cancelled'), 2000);
            return;
        }
        await liveAgent.give(entry, path);
    };

    if (mpv) {
        for (const [key, command] of KEY_BINDINGS) {
            await mpv.ipc.command('keybind', key, command).catch(e => logger.debug('keybind', e));
        }
        mpv.ipc.on('client-message', event => {
            const parts = Array.isArray(event.args) ? event.args.map(String) : [];
            const entry = liveAgent.room?.Playback.State === 'Idle' ? null : liveAgent.room?.Playback.Entry;
            switch (parts[0]) {
                case 'alavez-add':
                    void addFiles();
                    return;
                case 'alavez-status':
                    notify(liveAgent.statusText(), 6000);
                    return;
                case 'alavez-shift':
                    if (entry) liveAgent.shift(entry, Number(parts[1] ?? 0));
                    return;
                case 'alavez-shift-reset':
                    if (entry) liveAgent.shift(entry, 0);
                    return;
                default:
                    return;
            }
        });
    }

    notify(t('agent.connecting', { url: link.socketUrl }), 3000);
    connection.open();

    if (args.files.length > 0) {
        // Read now, offered as soon as the room answers: hashing is the slow part and there is
        // no reason for it to wait for a socket.
        void (async () => {
            while (liveAgent.member === null) await new Promise(resolve => setTimeout(resolve, 50));
            await liveAgent.bring(args.files);
        })();
    }

    // Read lines whatever stdin is. A terminal is the usual case, but a pipe is how anything
    // else drives this — a test, a script, the room's own wrapper — and refusing to read one
    // would mean the only way in is a keyboard. Its end is not a reason to leave the room.
    const stdin = readline.createInterface({ input: process.stdin });
    {
        process.once('SIGINT', quit);
        process.once('SIGTERM', quit);
        mpv?.exited.then(quit).catch(quit);
        mpv?.ipc.onClose(quit);
        stdin?.on('line', line => {
            const [word, ...rest] = line.trim().split(/\s+/);
            const text = rest.join(' ');
            switch (word) {
                case 'add':
                    void addFiles();
                    return;
                case 'give': {
                    const index = Number(text.split(/\s+/)[0]) - 1;
                    const path = text.split(/\s+/).slice(1).join(' ');
                    const room = liveAgent.room;
                    const id = room?.Entries[index];
                    if (!id || !path) {
                        err(`${t('cli.seeHelp')}\n`);
                        return;
                    }
                    void liveAgent.give(id, path);
                    return;
                }
                case 'say':
                    if (text) liveAgent.say(text);
                    return;
                case 'status':
                    err(`${liveAgent.statusText()}\n`);
                    return;
                case 'leave':
                    quit();
                    return;
                default:
                    return;
            }
        });
        stdin?.on('close', () => {
            // Closing stdin is not leaving: the room is still there and so is mpv.
        });
    }

    await done;
    // Pressing leave is deliberate and immediate: off the list at once, with no grace window.
    connection.leave();
    liveAgent.stop();
    player?.dispose();
    stdin?.close();
    await mpv?.quit();
    const parting = t(vanished ? 'agent.roomOver' : 'agent.left');
    err(`${parting}\n`);
    trail?.write(logLine('info', [parting]));
    // A room that vanished under the agent is not a clean exit: whatever started this -- a
    // script, a desktop handover, a person -- is entitled to know the difference.
    return vanished ? 1 : 0;
}

if (import.meta.filename === process.argv[1]) {
    main(process.argv.slice(2))
        .then(code => {
            process.exitCode = code;
        })
        .catch((error: unknown) => {
            process.stderr.write(`${(error as Error).stack ?? String(error)}\n`);
            process.exitCode = 1;
        });
}
