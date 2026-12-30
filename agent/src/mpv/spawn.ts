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

export function socketPathFor(env: NodeJS.ProcessEnv = process.env): string {
    const dir = env.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR) ? env.XDG_RUNTIME_DIR : os.tmpdir();
    return path.join(dir, `alavez-${process.pid}-${randomBytes(4).toString('hex')}.sock`);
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
 */
export function mpvArgs(socketPath: string, userArgs: string[], title = 'alavez'): string[] {
    return [
        '--idle=yes',
        `--input-ipc-server=${socketPath}`,
        '--keep-open=yes',
        '--af=scaletempo2',
        '--force-window=yes',
        '--hr-seek=yes',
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
