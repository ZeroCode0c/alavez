/**
 * Asking for a file with the desktop's own file dialog.
 *
 * mpv has no file dialog and neither has this. Every mpv script that offers one shells out to
 * zenity, kdialog or yad, so this follows the trodden path instead of speaking to
 * xdg-desktop-portal directly, whose answer comes back as a D-Bus signal on a request object
 * and is a great deal of protocol to get wrong for the same dialog.
 *
 * With no desktop to put a window on — over SSH, say — there is no dialog, and the caller asks
 * on the terminal instead. The same is true when every dialog installed here fails: a dialog
 * that cannot draw a window is not a dialog, whatever the package manager says.
 */
import { spawn } from 'node:child_process';

interface Picker {
    bin: string;
    args(title: string, startAt: string | null, many: boolean): string[];
    /** How this one separates several files on one line. */
    separator: string;
    /**
     * What this one exits with when the person said no.
     *
     * Everything else is this dialog failing, not an answer, and the difference matters: a
     * dialog that never drew a window used to be reported as "I cancelled nothing and nothing
     * happened". Measured on a real machine -- `yad` 15.0 against GTK 3.24.52 dies on its own
     * assertion (`gtk_tree_drag_source_drag_data_delete`) and exits 252 having drawn nothing,
     * intermittently, so 252 is not in this list even though yad's own documentation gives it
     * for a window closed by the window manager. A cancel that is read as a failure costs one
     * extra dialog; a failure read as a cancel costs a person their evening.
     */
    cancel: number[];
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
        cancel: [1],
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
        cancel: [1],
    },
    {
        bin: 'kdialog',
        args: (title, startAt, many) => [
            '--title', title,
            ...(many ? ['--multiple', '--separate-output'] : []),
            '--getopenfilename', startAt ?? '.',
        ],
        separator: '\n',
        cancel: [1],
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
        // 1 is no; 70 is yad's own timeout, which is also not a failure of the dialog.
        cancel: [1, 70],
    },
];

/** There is nothing to show a dialog on: no desktop, or no dialog program installed. */
export const NO_DIALOG = 'no-dialog';
export type NoDialog = typeof NO_DIALOG;

export interface PickDeps {
    /** Runs the dialog; resolves with its output, or null when the binary is not there. */
    run(bin: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string } | null>;
    hasDisplay(): boolean;
    /** Told when a dialog refused the arguments, which is a bug here and not an answer. */
    complain?(bin: string, code: number, stderr: string): void;
}

export const defaultPickDeps: PickDeps = {
    run: (bin, args) =>
        new Promise(resolve => {
            let child;
            try {
                child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
            } catch {
                resolve(null);
                return;
            }
            let stdout = '';
            let stderr = '';
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', (chunk: string) => {
                stdout += chunk;
            });
            // Kept, not discarded. It used to go to `ignore`, which meant a dialog refusing its
            // arguments looked exactly like a person pressing Cancel -- the one failure here
            // that is this program's fault was the one it could not see.
            child.stderr.setEncoding('utf8');
            child.stderr.on('data', (chunk: string) => {
                stderr += chunk;
            });
            child.on('error', () => resolve(null));
            child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
        }),
    hasDisplay: () => Boolean(process.env.WAYLAND_DISPLAY ?? process.env.DISPLAY),
    complain: (bin, code, stderr) => {
        process.stderr.write(`${bin} refused the dialog (exit ${code}): ${stderr.trim()}\n`);
    },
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
        if (picker.cancel.includes(result.code)) return []; // said no, which is an answer
        if (result.code !== 0) {
            // This one failed rather than answered, so it is said out loud and the next one is
            // tried. Stopping here is what made a broken dialog indistinguishable from a
            // cancel: the first one installed won even when the first one installed was broken.
            deps.complain?.(picker.bin, result.code, result.stderr);
            continue;
        }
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
