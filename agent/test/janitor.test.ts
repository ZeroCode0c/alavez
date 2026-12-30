/**
 * Closing an mpv that outlived its agent.
 *
 * Found the hard way: two idle mpv windows sitting on a desktop, parented to init, with no
 * agent anywhere and nothing in them -- the leftovers of agents that had been killed outright
 * during a debugging session. `--force-window=yes` means a dead agent does not leave a dead
 * process, it leaves furniture.
 *
 * What is tested here is restraint as much as cleanup. The sweep must never touch a socket
 * belonging to an agent that is still running, must never touch a file that is not one of
 * ours, and must not make an unreadable directory into a reason an agent will not start.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { agentOfSocket, leftBehind, processIsAlive, sweepLeftoverMpv } from '../src/mpv/janitor.ts';
import { socketDirFor, socketPathFor } from '../src/mpv/spawn.ts';

test('a socket name says which agent asked for it', () => {
    assert.equal(agentOfSocket('alavez-1927839-25b5196e.sock'), 1927839);
    assert.equal(agentOfSocket('alavez-1-0a.sock'), 1);
});

test('a name that is not ours is not ours', () => {
    for (const name of [
        'mpvsocket',
        'alavez.sock',
        'alavez-abc-1234.sock',
        'alavez-12-ZZZZ.sock',
        'alavez-12-abcd.sock.bak',
        'not-alavez-12-abcd.sock',
        'alavez-0-abcd.sock',
    ]) {
        assert.equal(agentOfSocket(name), null, `${name} should not be read as ours`);
    }
});

test('the name the agent makes is one the janitor can read back', () => {
    const made = socketPathFor({ XDG_RUNTIME_DIR: '/run/user/1000' });
    assert.ok(made.startsWith('/run/user/1000/'));
    assert.equal(agentOfSocket(made.slice('/run/user/1000/'.length)), process.pid);
});

test('only the sockets of agents that are gone', () => {
    const names = ['alavez-10-aa.sock', 'alavez-11-bb.sock', 'alavez-12-cc.sock', 'other.sock'];
    const alive = (pid: number): boolean => pid === 11;
    assert.deepEqual(leftBehind(names, 12, alive), ['alavez-10-aa.sock']);
});

test('an agent never sweeps up after itself while it is running', () => {
    const mine = `alavez-${process.pid}-dead.sock`;
    assert.deepEqual(leftBehind([mine], process.pid, () => false), []);
});

test('this process is alive and process 2^31 is not', () => {
    assert.equal(processIsAlive(process.pid), true);
    assert.equal(processIsAlive(2 ** 31 - 1), false);
});

test('a leftover is told to quit and its socket taken away', async () => {
    const told: string[] = [];
    const removed: string[] = [];
    const swept = await sweepLeftoverMpv({
        dir: '/run/user/1000',
        mine: 99,
        list: async () => ['alavez-7-aa.sock', 'alavez-99-bb.sock', 'README'],
        alive: () => false,
        quit: async p => {
            told.push(p);
        },
        remove: async p => {
            removed.push(p);
        },
    });
    assert.deepEqual(told, ['/run/user/1000/alavez-7-aa.sock']);
    assert.deepEqual(removed, told);
    assert.deepEqual(swept, told);
});

test('an mpv that cannot be reached still loses its socket, or every later agent retries it', async () => {
    const removed: string[] = [];
    const swept = await sweepLeftoverMpv({
        dir: '/run/user/1000',
        mine: 99,
        list: async () => ['alavez-7-aa.sock'],
        alive: () => false,
        quit: async () => {
            throw new Error('nothing listening');
        },
        remove: async p => {
            removed.push(p);
        },
    });
    assert.deepEqual(removed, ['/run/user/1000/alavez-7-aa.sock']);
    assert.deepEqual(swept, removed);
});

test('a directory that cannot be read is not a reason to refuse to start', async () => {
    const swept = await sweepLeftoverMpv({
        dir: '/nowhere-at-all',
        mine: 99,
        list: async () => {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
    });
    assert.deepEqual(swept, []);
});

test('the directory swept is the directory written to', () => {
    const env = { XDG_RUNTIME_DIR: '/run/user/1000' };
    assert.equal(socketDirFor(env), '/run/user/1000');
    assert.ok(socketPathFor(env).startsWith(`${socketDirFor(env)}/`));
});
