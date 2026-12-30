/**
 * Closing an mpv that outlived the agent which started it.
 *
 * The agent quits mpv on its way out, but there are ways out it does not control: a `SIGKILL`,
 * a crashed host, a session manager tearing the process group down. mpv is started with
 * `--idle=yes --force-window=yes`, so what it leaves behind is not a dead process but a window
 * sitting there for ever, with nothing to drive it and no way to tell what it belonged to.
 *
 * The socket name is the receipt. `alavez-<pid>-<random>.sock` names the agent that asked for
 * it, so a later agent can read the name, ask the operating system whether that agent is still
 * alive, and -- only when it is not -- tell that mpv to quit and take the socket with it.
 *
 * Nothing here guesses. A name that is not one of ours is left alone, a live agent's mpv is
 * left alone, and an unreadable directory is not an error worth stopping an agent over.
 */
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { MpvIpc } from './ipc.ts';

/** The agent named by one of our socket names, or `null` if the name is not ours. */
export function agentOfSocket(name: string): number | null {
    const match = /^alavez-(\d+)-[0-9a-f]+\.sock$/.exec(name);
    if (!match) return null;
    const pid = Number(match[1]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Which of `names` belong to an agent that is gone.
 *
 * `mine` is never swept however the clock looks: an agent does not tidy up after itself while
 * it is still running.
 */
export function leftBehind(names: readonly string[], mine: number, alive: (pid: number) => boolean): string[] {
    return names.filter(name => {
        const pid = agentOfSocket(name);
        return pid !== null && pid !== mine && !alive(pid);
    });
}

/** Whether a process is there, which is all `kill(pid, 0)` is being asked. */
export function processIsAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        // Not ours to signal is still a process that exists.
        return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
}

export interface SweepDeps {
    /** Where the sockets are, which is where {@link socketPathFor} puts them. */
    readonly dir: string;
    readonly mine?: number;
    readonly list?: (dir: string) => Promise<string[]>;
    readonly alive?: (pid: number) => boolean;
    /** Tells one mpv to quit; resolves either way. */
    readonly quit?: (socketPath: string) => Promise<void>;
    readonly remove?: (socketPath: string) => Promise<void>;
}

/** Tells one mpv to quit over its own socket, briefly and without complaint. */
async function quitOverSocket(socketPath: string): Promise<void> {
    const ipc = await MpvIpc.connect(socketPath, { timeoutMs: 400, requestTimeoutMs: 1_000 });
    await ipc.command('quit').catch(() => undefined);
    ipc.close();
}

/**
 * Closes every mpv left behind by an agent that is gone, and returns the sockets dealt with.
 *
 * A socket nothing answers on is a file whose mpv already went: it is removed, because leaving
 * it would mean every later agent tries it again for ever.
 */
export async function sweepLeftoverMpv(deps: SweepDeps): Promise<string[]> {
    const list = deps.list ?? (dir => readdir(dir));
    const alive = deps.alive ?? processIsAlive;
    const quit = deps.quit ?? quitOverSocket;
    const remove = deps.remove ?? (socketPath => rm(socketPath, { force: true }));

    let names: string[];
    try {
        names = await list(deps.dir);
    } catch {
        return [];
    }

    const swept: string[] = [];
    for (const name of leftBehind(names, deps.mine ?? process.pid, alive)) {
        const socketPath = path.join(deps.dir, name);
        await quit(socketPath).catch(() => undefined);
        await remove(socketPath).catch(() => undefined);
        swept.push(socketPath);
    }
    return swept;
}
