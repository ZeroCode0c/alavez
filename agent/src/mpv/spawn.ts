/** Starting mpv, and letting the person's own mpv options win. */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MpvIpc } from './ipc.ts';

export interface MpvProcess {
    child: ChildProcess;
    ipc: MpvIpc;
    socketPath: string;
    /** Resolves when mpv exits. */
    exited: Promise<number | null>;
    quit(): Promise<void>;
}

/** Where the agent's mpv sockets live, which is also where a later agent looks for leftovers. */
export function socketDirFor(env: NodeJS.ProcessEnv = process.env): string {
    return env.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR) ? env.XDG_RUNTIME_DIR : os.tmpdir();
}

/**
 * The socket for this agent's mpv.
 *
 * The name carries this agent's pid on purpose: it is the only thing that says, later and to
 * somebody else, which mpv belonged to a process that is no longer there. See `janitor.ts`.
 */
export function socketPathFor(env: NodeJS.ProcessEnv = process.env): string {
    return path.join(socketDirFor(env), `alavez-${process.pid}-${randomBytes(4).toString('hex')}.sock`);
}

/**
 * The IPC socket the person asked mpv for, if they asked for one.
 *
 * `--input-ipc-server=PATH` or `--input-ipc-server PATH`, last one winning as mpv does. Their
 * option would otherwise replace the agent's and the agent could not reach mpv at all, so the
 * agent talks on theirs instead of insisting on its own.
 */
export function userIpcSocket(userArgs: string[]): string | null {
    let found: string | null = null;
    for (let i = 0; i < userArgs.length; i++) {
        const arg = userArgs[i] as string;
        if (arg.startsWith('--input-ipc-server=')) found = arg.slice('--input-ipc-server='.length) || null;
        else if (arg === '--input-ipc-server' && i + 1 < userArgs.length) found = userArgs[++i] || null;
    }
    return found;
}

/**
 * Base arguments, then the person's own, so theirs override.
 *
 * `--idle` because the room may not be playing anything yet; `--keep-open` because the end of
 * a file is not the end of the room; `--af=scaletempo2` because drift is corrected by nudging
 * the speed and nobody wants to hear that.
 *
 * `--no-resume-playback` and `--no-save-position-on-quit` because **where this player is, is
 * the room's to say.** mpv reads the person's own `mpv.conf`, and plenty of them turn resuming
 * on; a saved position then overrides the `--start` the agent sets, so a file opens where one
 * person stopped watching it last week. That is not a private mistake: the agent forwards a
 * seek it did not make to the room as a seek somebody made, and everybody is dragged there.
 * Saving is off for the same reason in reverse -- a film the room chose is not this person's
 * place in it, and a watch-later file written here is what feeds the next one back in.
 */
export function mpvArgs(socketPath: string, userArgs: string[], title = 'alavez'): string[] {
    return [
        '--idle=yes',
        `--input-ipc-server=${socketPath}`,
        '--keep-open=yes',
        '--af=scaletempo2',
        '--force-window=yes',
        '--hr-seek=yes',
        '--no-resume-playback',
        '--no-save-position-on-quit',
        `--title=${title}`,
        ...userArgs,
    ];
}

export async function spawnMpv(options: {
    bin?: string;
    args: string[];
    verbose?: boolean;
    socketPath?: string;
    title?: string;
}): Promise<MpvProcess> {
    const socketPath = options.socketPath ?? userIpcSocket(options.args) ?? socketPathFor();
    const child = spawn(options.bin ?? 'mpv', mpvArgs(socketPath, options.args, options.title), {
        stdio: ['ignore', options.verbose ? 'inherit' : 'ignore', 'inherit'],
    });
    let alive = true;
    const exited = new Promise<number | null>(resolve => {
        child.once('exit', code => {
            alive = false;
            resolve(code);
        });
        child.once('error', () => {
            alive = false;
            resolve(null);
        });
    });
    exited.then(() => rm(socketPath, { force: true })).catch(() => undefined);

    // Whatever takes this process down, mpv goes with it. `exit` runs on a clean return, on
    // `process.exit`, and after an uncaught error -- which is the case that used to leave an
    // idle window with nothing driving it -- and only a synchronous call is allowed there, so
    // this is a signal and not a polite `quit`. A `SIGKILL` runs nothing at all; the janitor
    // is what answers for that one.
    const takeMpvAlong = (): void => {
        if (alive) child.kill('SIGTERM');
    };
    process.once('exit', takeMpvAlong);
    exited.then(() => process.removeListener('exit', takeMpvAlong)).catch(() => undefined);

    let ipc: MpvIpc;
    try {
        ipc = await MpvIpc.connect(socketPath, { timeoutMs: 15_000, isAlive: () => alive });
    } catch (err) {
        child.kill();
        throw err;
    }

    return {
        child,
        ipc,
        socketPath,
        exited,
        async quit() {
            if (!alive) return;
            await ipc.command('quit').catch(() => undefined);
            const timer = setTimeout(() => child.kill('SIGTERM'), 3000);
            await exited;
            clearTimeout(timer);
        },
    };
}
