/**
 * Asking for a file with the desktop's own dialog.
 *
 * There were no tests here at all, which is why the thing this now pins went unnoticed: the
 * dialog's stderr went to `ignore`, so a dialog that *refused its arguments* -- exit code and
 * a complaint, having never drawn a window -- looked exactly like a person pressing Cancel.
 * The one failure in here that would be this program's own fault was the one it could not see,
 * and it would have been reported as "I cancelled nothing and nothing happened".
 *
 * Nothing in this file runs a real dialog. A test suite that opens a file chooser on whoever
 * ran it is a test suite people stop running.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { NO_DIALOG, pickFiles, startAtFolder, type PickDeps } from '../src/media/pick.ts';

/** A desktop where `installed` exist, each answering as told. */
function desktop(answers: Record<string, { code: number; stdout: string; stderr?: string }>) {
    const tried: Array<{ bin: string; args: string[] }> = [];
    const complaints: Array<{ bin: string; code: number; stderr: string }> = [];
    const deps: PickDeps = {
        hasDisplay: () => true,
        run: async (bin, args) => {
            tried.push({ bin, args });
            const answer = answers[bin];
            return answer === undefined ? null : { stderr: '', ...answer };
        },
        complain: (bin, code, stderr) => complaints.push({ bin, code, stderr }),
    };
    return { tried, complaints, deps };
}

test('no desktop, no dialog', async () => {
    const deps: PickDeps = {
        hasDisplay: () => false,
        run: async () => {
            throw new Error('nothing should be run without a display');
        },
    };
    assert.equal(await pickFiles('t', null, { deps }), NO_DIALOG);
});

test('nothing installed, no dialog', async () => {
    const { deps, tried } = desktop({});
    assert.equal(await pickFiles('t', null, { deps }), NO_DIALOG);
    assert.deepEqual(
        tried.map(t => t.bin),
        ['zenity', 'qarma', 'kdialog', 'yad'],
        'all four are tried before giving up',
    );
});

test('the first one installed answers, and the rest are left alone', async () => {
    const { deps, tried } = desktop({ kdialog: { code: 0, stdout: '/films/the film.mkv\n' } });
    assert.deepEqual(await pickFiles('t', null, { deps }), ['/films/the film.mkv']);
    assert.deepEqual(
        tried.map(t => t.bin),
        ['zenity', 'qarma', 'kdialog'],
        'yad is never asked once kdialog answered',
    );
});

test('several files come back as several', async () => {
    const { deps } = desktop({ zenity: { code: 0, stdout: '/a.mkv\n/b.mkv\n/c.mkv\n' } });
    assert.deepEqual(await pickFiles('t', null, { deps }), ['/a.mkv', '/b.mkv', '/c.mkv']);
});

test('cancelling is an answer, and says nothing', async () => {
    const { deps, complaints, tried } = desktop({ zenity: { code: 1, stdout: '' } });
    assert.deepEqual(await pickFiles('t', null, { deps }), []);
    assert.deepEqual(complaints, [], 'a cancelled dialog is not a complaint');
    assert.deepEqual(tried.map(t => t.bin), ['zenity'], 'and no second dialog is opened over it');
});

test("yad's own timeout is a no, not a failure", async () => {
    const { deps, complaints } = desktop({ yad: { code: 70, stdout: '' } });
    assert.deepEqual(await pickFiles('t', null, { deps }), []);
    assert.deepEqual(complaints, []);
});

/**
 * Measured on a real machine, which is the only reason it is here: `yad` 15.0 against GTK
 * 3.24.52 dies on its own assertion and exits 252 having drawn nothing -- intermittently. It
 * was also the only dialog installed, so it won, and "the first one installed wins" turned a
 * broken dialog into a dead end that reported itself as "I cancelled nothing and nothing
 * happened". A dialog that fails now steps aside for the next one.
 */
test('a broken dialog steps aside instead of winning', async () => {
    const { deps, complaints, tried } = desktop({
        yad: { code: 252, stdout: '', stderr: "Gtk-CRITICAL **: assertion 'iface->drag_data_delete != NULL' failed\n" },
        kdialog: { code: 0, stdout: '/films/the film.mkv\n' },
    });
    // kdialog comes before yad, so this is the order they are really tried in.
    assert.deepEqual(await pickFiles('t', null, { deps }), ['/films/the film.mkv']);
    assert.deepEqual(complaints, [], 'kdialog answered before yad was ever reached');
    assert.ok(tried.some(t => t.bin === 'kdialog'));
});

test('when every dialog installed is broken, there is no dialog, and it is not a cancel', async () => {
    const { deps, complaints } = desktop({
        zenity: { code: 255, stdout: '', stderr: 'Unable to init server\n' },
        yad: { code: 252, stdout: '', stderr: 'Gtk-CRITICAL\n' },
    });
    assert.equal(
        await pickFiles('t', null, { deps }),
        NO_DIALOG,
        'a dialog that cannot draw a window is not a dialog, whatever the package manager says',
    );
    assert.deepEqual(complaints.map(c => c.bin), ['zenity', 'yad'], 'both were named out loud');
});

test('a dialog that refused its arguments is said out loud, not read as a cancel', async () => {
    // The bug this is here for. Without the complaint the only thing anybody could report is
    // that the button does nothing, which is what was reported, for days. Note what it does
    // *not* return: an empty list would say the person had been asked and had said no.
    const { deps, complaints } = desktop({
        zenity: { code: 255, stdout: '', stderr: 'Unknown option --separator\n' },
    });
    assert.equal(await pickFiles('t', null, { deps }), NO_DIALOG);
    assert.equal(complaints.length, 1);
    assert.equal(complaints[0]?.bin, 'zenity');
    assert.equal(complaints[0]?.code, 255);
    assert.match(complaints[0]?.stderr ?? '', /Unknown option/);
});

test('a dialog that answered is not complained about, whatever it wrote to stderr', async () => {
    // Every GTK program on a machine with a sulking GPU writes to stderr. That is not a refusal.
    const { deps, complaints } = desktop({
        zenity: { code: 0, stdout: '/a.mkv\n', stderr: 'MESA: warning: failed to connect to vdrm backend\n' },
    });
    assert.deepEqual(await pickFiles('t', null, { deps }), ['/a.mkv']);
    assert.deepEqual(complaints, [], 'a dialog that worked is never a complaint');
});

test('asking for one file does not ask for many', async () => {
    const { deps, tried } = desktop({ zenity: { code: 0, stdout: '/a.mkv\n' } });
    await pickFiles('t', null, { deps, many: false });
    assert.ok(!(tried[0]?.args ?? []).includes('--multiple'), 'one entry, one answer');
});

test('the folder to open in is handed over so the dialog looks inside it', () => {
    assert.equal(startAtFolder('/films', () => true), '/films/');
    assert.equal(startAtFolder('/films/', () => true), '/films/');
    assert.equal(startAtFolder('/nope', () => false), null, 'a folder that is not there is not a start');
    assert.equal(startAtFolder(undefined, () => true), null);
    assert.equal(startAtFolder('   ', () => true), null);
});
