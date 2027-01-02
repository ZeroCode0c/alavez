/**
 * Where the agent says what it is doing.
 *
 * Two places at once, and they are not told the same thing. The **file** (`logfile.ts`) gets
 * every level always: it exists to be read after the fact, and a log that only has the run you
 * already knew to ask about is no log. The **terminal** stays as it was — quiet unless
 * `--verbose`, loud when something breaks — because that one is read over your shoulder while
 * a film is playing, and a debug line a second there is noise.
 */

export interface Logger {
    debug(...args: unknown[]): void;
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error(...args: unknown[]): void;
}

function render(value: unknown): string {
    if (value instanceof Error) return value.stack ?? value.message;
    return typeof value === 'string' ? value : JSON.stringify(value);
}

/** One line, the same for both sinks, so the file and the terminal never disagree. */
export function logLine(level: string, args: unknown[]): string {
    return `[${new Date().toISOString()}] ${level} ${args.map(render).join(' ')}\n`;
}

export interface LoggerOptions {
    /** Whether the terminal hears `debug` and `info` too. The file always does. */
    verbose: boolean;
    /** Where the spoken half goes. Standard error, except in the tests. */
    terminal?: (line: string) => void;
    /** The written half, if there is one: `--no-log`, or a disk that refused, leaves it out. */
    file?: ((line: string) => void) | null;
}

export function makeLogger(options: LoggerOptions): Logger {
    const terminal = options.terminal ?? ((line: string) => void process.stderr.write(line));
    const file = options.file ?? null;
    const at = (level: string, spoken: boolean) => (...args: unknown[]) => {
        // Composed once even when only one sink wants it: the cost is a timestamp, and
        // composing it twice is how the file and the terminal come to say different times.
        const line = logLine(level, args);
        if (spoken) terminal(line);
        file?.(line);
    };
    return {
        debug: at('debug', options.verbose),
        info: at('info', options.verbose),
        warn: at('warn', true),
        error: at('error', true),
    };
}

export const silentLogger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
};
