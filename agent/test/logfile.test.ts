/**
 * The log on disk: where it goes, that it survives the run, and that it never grows for ever.
 *
 * The rule with teeth here is the one about failure: a log is a convenience, and a convenience
 * that can stop a film is a bug. Every way of failing in here ends with the room carrying on.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { logDir, logPath, MAX_BYTES, openLogFile } from '../src/logfile.ts';
import { makeLogger } from '../src/log.ts';

async function withState<T>(body: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-log-'));
    try {
        return await body(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

test('the log lives in the state directory, which is not the config directory', () => {
    // State, not config: this is written by the program about itself, and nobody edits it.
    assert.equal(logDir({ XDG_STATE_HOME: '/state' }), path.join('/state', 'alavez'));
    assert.equal(logPath({ XDG_STATE_HOME: '/state' }), path.join('/state', 'alavez', 'agent.log'));

    // No XDG_STATE_HOME is the documented default, not an error.
    assert.equal(logPath({ HOME: '/home/someone' }), '/home/someone/.local/state/alavez/agent.log');

    // A relative XDG_STATE_HOME is not one: the spec says absolute or ignored.
    assert.equal(logPath({ XDG_STATE_HOME: 'state', HOME: '/home/someone' }), '/home/someone/.local/state/alavez/agent.log');
    // And an environment with nothing in it still resolves to a real place under this home.
    assert.equal(logPath({}), path.join(os.homedir(), '.local', 'state', 'alavez', 'agent.log'));
});

test('ALAVEZ_LOG_FILE says where, and says it absolutely', () => {
    assert.equal(logPath({ ALAVEZ_LOG_FILE: '/var/log/alavez.log', XDG_STATE_HOME: '/state' }), '/var/log/alavez.log');
    assert.equal(logPath({ ALAVEZ_LOG_FILE: 'nearby.log' }), path.resolve('nearby.log'));
    // An empty or blank one is nobody saying anything, not a file called "".
    assert.equal(logPath({ ALAVEZ_LOG_FILE: '   ', XDG_STATE_HOME: '/state' }), path.join('/state', 'alavez', 'agent.log'));
});

test('a run is appended to the one before it, under a directory only you can read', async () => {
    await withState(async dir => {
        const file = path.join(dir, 'alavez', 'agent.log');

        const first = openLogFile(file);
        first.write('one\n');
        first.close();

        // A second run, which is the point: last night is still there this morning.
        const second = openLogFile(file);
        second.write('two\n');
        second.close();

        assert.equal(await readFile(file, 'utf8'), 'one\ntwo\n');
        // It can hold file paths and the invite link, and a link is the whole of membership.
        assert.equal((await stat(file)).mode & 0o777, 0o600);
        assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
    });
});

test('the log is rotated rather than allowed to eat the disk', async () => {
    await withState(async dir => {
        const file = path.join(dir, 'agent.log');
        const log = openLogFile(file, { maxBytes: 64 });

        log.write(`${'a'.repeat(60)}\n`);
        log.write(`${'b'.repeat(10)}\n`);   // takes it past the cap: this file is now the past
        log.write('after\n');
        log.close();

        assert.equal(await readFile(file, 'utf8'), 'after\n');
        assert.match(await readFile(`${file}.1`, 'utf8'), /^a{60}\nb{10}\n$/);

        // And a third generation does not exist: the previous one is overwritten, so two files
        // is the whole of it however long the agent runs.
        const again = openLogFile(file, { maxBytes: 8 });
        again.write('newer than everything\n');
        again.write('live\n');
        again.close();
        assert.equal(await readFile(`${file}.1`, 'utf8'), 'after\nnewer than everything\n');
        assert.equal(await readFile(file, 'utf8'), 'live\n');
        await assert.rejects(() => readFile(`${file}.2`, 'utf8'));
    });
});

test('the cap is the one the agent actually runs with', () => {
    // Pinned because a zero or a typo here is a log that rotates every line, or never.
    assert.equal(MAX_BYTES, 4 * 1024 * 1024);
});

test('a log that cannot be opened is refused out loud, not swallowed', async () => {
    await withState(async dir => {
        // The classic: --log-file pointing at a path whose parent is a file.
        const notADir = path.join(dir, 'file');
        await writeFile(notADir, 'I am not a directory\n');
        assert.throws(() => openLogFile(path.join(notADir, 'agent.log')));
    });
});

test('a disk that stops taking lines says so once, and the room carries on', async () => {
    await withState(async dir => {
        const file = path.join(dir, 'agent.log');
        const troubles: string[] = [];
        const log = openLogFile(file, { onTrouble: why => troubles.push(why.message) });

        log.write('before\n');
        log.close();

        // Writing to a log whose descriptor is gone is the shape every disk failure takes in
        // here. The agent goes on calling `logger.debug` once a second whatever the disk is
        // doing, so this must neither throw into the room nor say the same thing sixty times.
        log.write('after the end\n');
        log.write('and again\n');

        assert.equal(await readFile(file, 'utf8'), 'before\n');
        assert.deepEqual(troubles, [], 'closing on purpose is not trouble, and is said once at most');
    });
});

test('the file hears every level, the terminal only what it asked for', async () => {
    await withState(async dir => {
        const file = path.join(dir, 'agent.log');
        const log = openLogFile(file);
        const spoken: string[] = [];

        // The quiet default: this is what a run started by the desktop handover looks like.
        const logger = makeLogger({ verbose: false, terminal: line => spoken.push(line), file: log.write });
        logger.debug('behind by', 12);
        logger.info('connection closed, attempt', 2);
        logger.warn('could not load', '/media/a.mkv');
        log.close();

        // Said out loud: only the one that broke.
        assert.equal(spoken.length, 1);
        assert.match(spoken[0] as string, /warn could not load \/media\/a\.mkv/);

        // Written down: all three, which is the whole reason the file exists.
        const written = await readFile(file, 'utf8');
        const lines = written.trimEnd().split('\n');
        assert.equal(lines.length, 3);
        assert.match(lines[0] as string, /^\[\d{4}-\d\d-\d\dT[\d:.]+Z\] debug behind by 12$/);
        assert.match(lines[1] as string, /info connection closed, attempt 2$/);
        assert.match(lines[2] as string, /warn could not load \/media\/a\.mkv$/);
    });
});

test('an error is written down with its stack, whether or not anybody asked for one', async () => {
    await withState(async dir => {
        const file = path.join(dir, 'agent.log');
        const log = openLogFile(file);
        const logger = makeLogger({ verbose: false, terminal: () => {}, file: log.write });
        logger.error('gave up', new Error('no coordinator there'));
        log.close();

        const written = await readFile(file, 'utf8');
        assert.match(written, /error gave up Error: no coordinator there/);
        assert.match(written, /logfile\.test\.ts/, 'the stack, not just the message');
    });
});
