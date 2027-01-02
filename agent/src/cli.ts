/** Reading the command line. Pure: it returns what was asked for, or says what was wrong. */

export class UsageError extends Error {
    readonly key: string;
    readonly vars: Record<string, unknown>;
    constructor(key: string, vars: Record<string, unknown> = {}) {
        super(key);
        this.name = 'UsageError';
        this.key = key;
        this.vars = vars;
    }
}

export interface WatchArgs {
    cmd: 'watch';
    link: string;
    name?: string;
    /**
     * Which member in that room this agent is the other half of.
     *
     * The room's own page prints this into the command it shows you, and the `alavez://`
     * handover carries it too. Without it the coordinator has to make a second member, and the
     * browser half is then told for ever that mpv is shut.
     */
    member?: string;
    /** Copies to bring, read and offered to the playlist as soon as the room is open. */
    files: string[];
    mpv?: string;
    mpvArgs: string[];
    withMpv: boolean;
    verbose: boolean;
    /**
     * Whether the run is written down on this machine, which it is unless told otherwise.
     *
     * `--verbose` is about the terminal; this is about the file. They were one switch once,
     * and the result was that the only runs anybody could look into afterwards were the ones
     * already suspected of something.
     */
    withLog: boolean;
    /** Somewhere other than `logPath()`: a scratch file, a tmpfs, a place that gets collected. */
    logFile?: string;
    /**
     * Fluency over obedience: nothing moves this player once it is running.
     *
     * For the person who would rather sit a third of a second off the room for ever than see
     * the picture touched once. The room is still obeyed in everything it *says* -- play,
     * pause, seek, what to play -- and never in what it works out about this player's position.
     */
    smooth: boolean;
}

export type ParsedArgs =
    | WatchArgs
    | { cmd: 'help' }
    | { cmd: 'version' };

function value(argv: string[], at: number, option: string): string {
    const next = argv[at];
    if (next === undefined || next.startsWith('-')) throw new UsageError('cli.missingValue', { option });
    return next;
}

/** For `--mpv-arg`, whose value is nearly always another option: taken verbatim. */
function rawValue(argv: string[], at: number, option: string): string {
    const next = argv[at];
    if (next === undefined) throw new UsageError('cli.missingValue', { option });
    return next;
}

export function parseCli(argv: string[]): ParsedArgs {
    const command = argv[0];
    if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
        return { cmd: 'help' };
    }
    if (command === 'version' || command === '--version' || command === '-V') return { cmd: 'version' };
    if (command !== 'watch') throw new UsageError('cli.unknownCommand', { command });

    const args: WatchArgs = {
        cmd: 'watch',
        link: '',
        files: [],
        mpvArgs: [],
        withMpv: true,
        verbose: false,
        withLog: true,
        smooth: false,
    };
    for (let i = 1; i < argv.length; i++) {
        const arg = argv[i] as string;
        switch (arg) {
            case '--name':
                args.name = value(argv, ++i, arg);
                break;
            case '--member':
                args.member = value(argv, ++i, arg);
                break;
            case '--file':
                args.files.push(value(argv, ++i, arg));
                break;
            case '--mpv':
                args.mpv = value(argv, ++i, arg);
                break;
            case '--mpv-arg':
                args.mpvArgs.push(rawValue(argv, ++i, arg));
                break;
            case '--no-mpv':
                args.withMpv = false;
                break;
            case '--log-file':
                args.logFile = value(argv, ++i, arg);
                args.withLog = true;
                break;
            case '--no-log':
                args.withLog = false;
                break;
            case '--smooth':
                args.smooth = true;
                break;
            case '--verbose':
            case '-v':
                args.verbose = true;
                break;
            case '--help':
            case '-h':
                return { cmd: 'help' };
            default:
                if (arg.startsWith('-')) throw new UsageError('cli.unknownCommand', { command: arg });
                if (args.link) throw new UsageError('cli.unknownCommand', { command: arg });
                args.link = arg;
        }
    }
    if (!args.link) throw new UsageError('cli.badUrl', { url: '(nothing)' });
    return args;
}

/** The key bindings the agent registers in mpv. They come back as `script-message`. */
export const KEY_BINDINGS: Array<[string, string]> = [
    ['Alt+a', 'script-message alavez-add'],
    ['Alt+s', 'script-message alavez-status'],
    ['Alt+RIGHT', 'script-message alavez-shift 100'],
    ['Alt+LEFT', 'script-message alavez-shift -100'],
    ['Alt+UP', 'script-message alavez-shift 1000'],
    ['Alt+DOWN', 'script-message alavez-shift -1000'],
    ['Alt+0', 'script-message alavez-shift-reset'],
];
