/** Where the agent says what it is doing. Quiet unless asked, loud when something breaks. */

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

export function makeLogger(verbose: boolean, write: (s: string) => void = s => process.stderr.write(s)): Logger {
    const at = (level: string) => (...args: unknown[]) => {
        write(`[${new Date().toISOString()}] ${level} ${args.map(render).join(' ')}\n`);
    };
    const quiet = () => {};
    return {
        debug: verbose ? at('debug') : quiet,
        info: verbose ? at('info') : quiet,
        warn: at('warn'),
        error: at('error'),
    };
}

export const silentLogger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
};
