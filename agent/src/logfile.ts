/**
 * The log this machine keeps of its own night, so it can be read the morning after.
 *
 * The terminal is not where a question about a room gets answered. The agent is started by a
 * desktop handover as often as by hand — with `Terminal=false`, no tty at all and stderr going
 * nowhere — and the thing anybody wants to look at afterwards is precisely what happened while
 * nobody was looking: the gap that grew, the reconnection at minute forty, the copy that never
 * answered. So the run is written down here whether or not `--verbose` was asked for, and
 * `--verbose` goes back to meaning only "say it out loud as well".
 *
 * It is written with `writeSync` on purpose. A stream would be faster and would also lose its
 * last buffer exactly when it matters most: the run that ended in a crash, a `SIGKILL` or a
 * machine going to sleep. One line a second is nothing to a disk, and a line that reached the
 * file is a line that survives whatever happened next.
 *
 * What it holds is file paths, room ids and error messages — which can include the invite link,
 * and a room link is the whole of membership. Hence mode `600` under a `700` directory, the
 * same as the config beside it (`SECURITY.md`), and a size cap rather than a file that grows
 * until somebody notices.
 */
import { closeSync, fstatSync, mkdirSync, openSync, renameSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * How big the live log may get before it becomes the previous one.
 *
 * Four mebibytes is around ten hours of a room that tugs, which is a night and a half of film
 * and the longest past worth keeping. With the one rotation below, the agent never holds more
 * than twice this, and it never has to be told to clean up after itself.
 */
export const MAX_BYTES = 4 * 1024 * 1024;

/** `$XDG_STATE_HOME/alavez`, which is where state that survives a run but is not config goes. */
export function logDir(env: NodeJS.ProcessEnv = process.env): string {
    const base = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME)
        ? env.XDG_STATE_HOME
        : path.join(env.HOME ?? os.homedir(), '.local', 'state');
    return path.join(base, 'alavez');
}

/** Where this run will be written, unless the command line names somewhere else. */
export function logPath(env: NodeJS.ProcessEnv = process.env): string {
    const named = env.ALAVEZ_LOG_FILE?.trim();
    if (named) return path.resolve(named);
    return path.join(logDir(env), 'agent.log');
}

export interface LogFile {
    /** Where it is, resolved: what to tell the person at the keyboard. */
    readonly path: string;
    write(line: string): void;
    close(): void;
}

export interface LogFileOptions {
    /** Overridden only by the tests, which would rather not write four mebibytes. */
    maxBytes?: number;
    /**
     * Said once, if the disk stops taking lines.
     *
     * A log that cannot be written is not a reason to stop watching a film, so the writing is
     * abandoned and the room carries on. Once, because the thing that just failed is a write,
     * and a complaint per second about failing to write is the same failure repeated.
     */
    onTrouble?: (why: Error) => void;
}

/**
 * Opens the log for appending, making its directory if that is what is missing.
 *
 * Throws if the file cannot be opened at all — the caller decides what that is worth, and the
 * answer is never "do not start". Once open, nothing in here throws.
 *
 * Two agents on one machine (which is how this project is tested, and how two people on one
 * sofa watch) append to the same file without stepping on each other: every write is one
 * `O_APPEND` line. Only rotation is theirs alone — the other process keeps writing to the file
 * it already has open, which is now the rotated one. Nothing is lost, it just ends up one file
 * to the left, and the header line each run writes says which pid was where.
 */
export function openLogFile(file: string, options: LogFileOptions = {}): LogFile {
    const maxBytes = options.maxBytes ?? MAX_BYTES;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });

    let fd = openSync(file, 'a', 0o600);
    let written = fstatSync(fd).size;
    let giveUp = false;

    const trouble = (why: unknown): void => {
        giveUp = true;
        try {
            closeSync(fd);
        } catch {
            // Already gone. There is nothing further to do about a log.
        }
        options.onTrouble?.(why instanceof Error ? why : new Error(String(why)));
    };

    /** The live file becomes the previous one, and a new live file is opened in its place. */
    const rotate = (): void => {
        closeSync(fd);
        renameSync(file, `${file}.1`);
        fd = openSync(file, 'a', 0o600);
        written = 0;
    };

    return {
        path: file,
        write(line: string): void {
            if (giveUp) return;
            try {
                written += writeSync(fd, line);
                if (written >= maxBytes) rotate();
            } catch (why) {
                trouble(why);
            }
        },
        close(): void {
            if (giveUp) return;
            giveUp = true;
            try {
                closeSync(fd);
            } catch {
                // Nothing to report: the lines are already on disk, written one at a time.
            }
        },
    };
}
