/**
 * The way in that is not a terminal.
 *
 * Joining a room used to mean copying the invite link out of the page and typing
 * `alavez-agent watch` in front of it at a prompt. That is a thing the Jellyfin fork this
 * project replaced had already solved, with a desktop entry claiming a scheme of its own, and
 * the mechanism was lost on the way here. What is tested here is the whole of it: the entry
 * says what it has to say, the agent really does join a room when it is started the way that
 * entry starts it — no tty, nothing ever typed at it, stdin at end of file from the first
 * instant — and the end of stdin, whenever it comes, is not a reason to leave the room.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startStub, type Stub } from '../src/stub/coordinator.ts';

const ENTRY = fileURLToPath(new URL('../desktop/alavez.desktop', import.meta.url));
const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

test('the desktop entry claims alavez:// and asks for no terminal', async () => {
    const entry = await readFile(ENTRY, 'utf8');

    // Without this line nothing routes an alavez:// link anywhere, and a scheme nobody has
    // claimed fails silently -- the button in the room would look broken rather than absent.
    assert.match(entry, /^MimeType=x-scheme-handler\/alavez;$/m);

    // `%u` is the link itself. Without it the agent is started with no argument at all, prints
    // its usage to a stderr nobody is reading and exits 2.
    assert.match(entry, /^Exec=alavez-agent watch %u$/m);

    // Terminal=false on purpose, and it is the whole of the difference from the fork: this
    // agent needs no prompt, so there is no terminal to find and nothing to find it with.
    // Terminal=true would send glib hunting for xterm, which is often absent or broken.
    assert.match(entry, /^Terminal=false$/m);
});

/**
 * Starts the agent the way something other than a person starts it, against a stub room, and
 * waits until the room has it. `--no-mpv` because this is about getting in; mpv has its own
 * tests. `stdin` says what the agent's standard input is: `ignore` is /dev/null, which is what
 * a desktop hands a program it launched, and `pipe` is a pipe this test can end on purpose.
 */
async function attach(
    t: TestContext,
    stdin: 'ignore' | 'pipe',
): Promise<{ stub: Stub; child: ChildProcess; exit: () => number | null | 'still here' }> {
    const stub = await startStub();
    const config = await mkdtemp(path.join(tmpdir(), 'alavez-desktop-'));
    t.after(async () => {
        await stub.close();
        await rm(config, { recursive: true, force: true });
    });

    const child = spawn(
        process.execPath,
        [MAIN, 'watch', `alavez://watch?url=${encodeURIComponent(stub.link)}`, '--no-mpv'],
        { stdio: [stdin, 'ignore', 'ignore'], env: { ...process.env, XDG_CONFIG_HOME: config } },
    );
    let left: number | null | 'still here' = 'still here';
    child.on('exit', code => {
        left = code;
    });
    t.after(() => void child.kill('SIGKILL'));

    const joined = await new Promise<boolean>(resolve => {
        const started = Date.now();
        const check = (): void => {
            if (stub.snapshot().Members.length > 0) return resolve(true);
            if (left !== 'still here' || Date.now() - started > 15_000) return resolve(false);
            setTimeout(check, 50);
        };
        check();
    });
    assert.equal(joined, true, `the agent never joined the room (it exited with ${String(left)})`);
    return { stub, child, exit: () => left };
}

test('a room opens from a handed-over link, with no terminal and nothing typed', async t => {
    // Exactly what the desktop entry does: the alavez:// link as the only argument, and no
    // standard input of any kind. Before the scheme existed this exited 1 on the first line,
    // because `alavez://...` was not a room link to anything here.
    const { stub, exit } = await attach(t, 'ignore');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(stub.snapshot().Members.length, 1, `the agent did not stay (it exited with ${String(exit())})`);
});

test('the end of stdin is not leaving the room', async t => {
    // A desktop hands the link over and then there is nobody at a keyboard. An agent that read
    // end of file as "leave" would arrive in the room and walk straight back out of it, so the
    // room is asked, rather than the process: a process can outlive its membership.
    const { stub, child } = await attach(t, 'pipe');
    child.stdin?.end();
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.deepEqual(
        stub.received.filter(({ frame }) => frame.Type === 'Leave'),
        [],
        'the agent said goodbye when stdin ended, though nobody asked it to leave',
    );
    assert.equal(stub.snapshot().Members.length, 1, 'the agent is no longer in the room');
});
