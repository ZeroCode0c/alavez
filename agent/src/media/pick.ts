/**
 * Asking for a file with the desktop's own file dialog.
 *
 * mpv has no file dialog and neither has this. Every mpv script that offers one shells out to
 * zenity, kdialog or yad, so this follows the trodden path instead of speaking to
 * xdg-desktop-portal directly, whose answer comes back as a D-Bus signal on a request object
 * and is a great deal of protocol to get wrong for the same dialog.
 *
 * With no desktop to put a window on — over SSH, say — there is no dialog, and the caller asks
 * on the terminal instead.
 */
import { spawn } from 'node:child_process';

interface Picker {
    bin: string;
    args(title: string, startAt: string | null, many: boolean): string[];
    /** How this one separates several files on one line. */
    separator: string;
}

const PICKERS: Picker[] = [
    {
        bin: 'zenity',
        args: (title, startAt, many) => [
            '--file-selection',
            `--title=${title}`,
            ...(many ? ['--multiple', '--separator=\n'] : []),
            ...(startAt ? [`--filename=${startAt}`] : []),
        ],
        separator: '\n',
    },
    {
        // The Qt clone of zenity, same arguments; what KDE users without kdialog tend to have.
        bin: 'qarma',
        args: (title, startAt, many) => [
            '--file-selection',
            `--title=${title}`,
            ...(many ? ['--multiple', '--separator=\n'] : []),
            ...(startAt ? [`--filename=${startAt}`] : []),
        ],
        separator: '\n',
    },
    {
        bin: 'kdialog',
        args: (title, startAt, many) => [
            '--title', title,
            ...(many ? ['--multiple', '--separate-output'] : []),
            '--getopenfilename', startAt ?? '.',
        ],
        separator: '\n',
    },
    {
        bin: 'yad',
        args: (title, startAt, many) => [
            '--file',
            `--title=${title}`,
            ...(many ? ['--multiple', '--separator=\n'] : []),
            ...(startAt ? [`--filename=${startAt}`] : []),
        ],
        separator: '\n',
    },
];

/** There is nothing to show a dialog on: no desktop, or no dialog program installed. */
export const NO_DIALOG = 'no-dialog';
export type NoDialog = typeof NO_DIALOG;

export interface PickDeps {
    /** Runs the dialog; resolves with its output, or null when the binary is not there. */
    run(bin: string, args: string[]): Promise<{ code: number; stdout: string } | null>;
    hasDisplay(): boolean;
}

export const defaultPickDeps: PickDeps = {
    run: (bin, args) =>
        new Promise(resolve => {
            let child;
            try {
                child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] });
            } catch {
                resolve(null);
                return;
            }
            let stdout = '';
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', (chunk: string) => {
                stdout += chunk;
            });
            child.on('error', () => resolve(null));
            child.on('close', code => resolve({ code: code ?? 1, stdout }));
        }),
    hasDisplay: () => Boolean(process.env.WAYLAND_DISPLAY ?? process.env.DISPLAY),
};

/**
 * Opens the desktop's file dialog.
 *
 * Returns the chosen paths, an empty array when it was cancelled — cancelling is an answer —
 * or {@link NO_DIALOG} when there is no dialog to open.
 */
export async function pickFiles(
    title: string,
    startAt: string | null,
    options: { many?: boolean; deps?: PickDeps } = {},
): Promise<string[] | NoDialog> {
    const deps = options.deps ?? defaultPickDeps;
    const many = options.many ?? true;
    if (!deps.hasDisplay()) return NO_DIALOG;

    for (const picker of PICKERS) {
        const result = await deps.run(picker.bin, picker.args(title, startAt, many));
        if (result === null) continue; // not installed; try the next
        if (result.code !== 0) return []; // cancelled or closed
        const chosen = result.stdout
            .split(picker.separator)
            .map(line => line.trim())
            .filter(line => line.length > 0);
        return chosen;
    }
    return NO_DIALOG;
}

/**
 * Where the dialog opens: the folder this person keeps their copies in, when they named one.
 * A folder is handed over with a trailing slash, which is what tells these dialogs to open
 * *inside* it rather than to select it.
 */
export function startAtFolder(mediaDir: string | undefined, exists: (p: string) => boolean): string | null {
    const dir = mediaDir?.trim();
    if (!dir || !exists(dir)) return null;
    return dir.endsWith('/') ? dir : `${dir}/`;
}
