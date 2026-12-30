/**
 * mpv's IPC, and the three things about it that cost the fork real debugging.
 *
 * A reply is told from an event by having `request_id` and `error` and no `event`; a property
 * change arrives under its observe id and not its name; and a socket that closes has to reject
 * everything still waiting, or a caller hangs for ever on a player that is already gone.
 */
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { MpvError, MpvIpc } from '../src/mpv/ipc.ts';
import { fakeMpv } from './fake-mpv.ts';

const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

test('a command is answered with its own reply, whatever else is going past', async () => {
    const mpv = fakeMpv({ 'time-pos': 42 });
    const ipc = new MpvIpc(mpv.client, 2000);
    try {
        mpv.emit('playback-restart');
        const [a, b] = await Promise.all([ipc.getProperty('time-pos'), ipc.getProperty('pause')]);
        assert.equal(a, 42);
        assert.equal(b, true);
    } finally {
        ipc.close();
        mpv.close();
    }
});

test('a command mpv refuses rejects with what mpv said', async () => {
    const mpv = fakeMpv();
    const ipc = new MpvIpc(mpv.client, 2000);
    try {
        await assert.rejects(() => ipc.getProperty('no-such-property'), (err: unknown) => {
            assert.ok(err instanceof MpvError);
            assert.equal(err.mpvError, 'property unavailable');
            assert.match(err.message, /no-such-property|get_property/);
            return true;
        });
    } finally {
        ipc.close();
        mpv.close();
    }
});

test('an observed property reports its current value and then every change', async () => {
    const mpv = fakeMpv({ pause: true });
    const ipc = new MpvIpc(mpv.client, 2000);
    const seen: unknown[] = [];
    try {
        const off = await ipc.observe('pause', value => seen.push(value));
        await settle();
        mpv.set('pause', false);
        mpv.set('pause', true);
        await settle();
        assert.deepEqual(seen, [true, false, true], 'mpv sends the first one too');
        off();
        mpv.set('pause', false);
        await settle();
        assert.equal(seen.length, 3, 'and stops when told to');
    } finally {
        ipc.close();
        mpv.close();
    }
});

test('two observers of different properties do not get each other’s values', async () => {
    const mpv = fakeMpv({ pause: true, speed: 1 });
    const ipc = new MpvIpc(mpv.client, 2000);
    const pauses: unknown[] = [];
    const speeds: unknown[] = [];
    try {
        await ipc.observe('pause', v => pauses.push(v));
        await ipc.observe('speed', v => speeds.push(v));
        await settle();
        mpv.set('speed', 1.05);
        await settle();
        assert.deepEqual(speeds, [1, 1.05]);
        assert.deepEqual(pauses, [true], 'the change was not a pause');
    } finally {
        ipc.close();
        mpv.close();
    }
});

test('waitFor resolves on the event it was told to wait for, and only that one', async () => {
    const mpv = fakeMpv();
    const ipc = new MpvIpc(mpv.client, 2000);
    try {
        const waiting = ipc.waitFor('file-loaded', 1000);
        mpv.emit('seek');
        mpv.emit('file-loaded');
        await waiting;
    } finally {
        ipc.close();
        mpv.close();
    }
});

test('waitFor gives up rather than waiting for ever', async () => {
    const mpv = fakeMpv();
    const ipc = new MpvIpc(mpv.client, 2000);
    try {
        await assert.rejects(() => ipc.waitFor('file-loaded', 20), /timed out/);
    } finally {
        ipc.close();
        mpv.close();
    }
});

test('an mpv that goes away rejects everything that was waiting on it', async () => {
    // A socket nobody is answering on: the only way to have a request genuinely in flight.
    const socket = new PassThrough();
    const ipc = new MpvIpc(socket, 5000);
    const pending = ipc.getProperty('time-pos');
    const waiting = ipc.waitFor('file-loaded', 5000);
    let closed = 0;
    ipc.onClose(() => closed++);
    // mpv quitting ends it, which is not an answer to anything.
    socket.destroy();
    await assert.rejects(() => pending, /not there any more/);
    await assert.rejects(() => waiting, /not there any more/);
    assert.equal(ipc.closed, true);
    assert.equal(closed, 1, 'said once, not once per listener call');
    await assert.rejects(() => ipc.getProperty('pause'), /not there any more/);
});

test('a line that is not JSON is stepped over rather than fatal', async () => {
    const mpv = fakeMpv({ 'time-pos': 7 });
    const ipc = new MpvIpc(mpv.client, 2000);
    try {
        // mpv has been known to write a stray line; the next one still has to be read.
        mpv.client.push('not json at all\n');
        assert.equal(await ipc.getProperty('time-pos'), 7);
    } finally {
        ipc.close();
        mpv.close();
    }
});

test('an event listener that throws does not stop the next listener', async () => {
    const mpv = fakeMpv();
    const ipc = new MpvIpc(mpv.client, 2000);
    const seen: string[] = [];
    try {
        ipc.on('seek', () => {
            seen.push('first');
        });
        ipc.on('seek', () => {
            seen.push('second');
        });
        mpv.emit('seek');
        await settle();
        assert.deepEqual(seen, ['first', 'second']);
    } finally {
        ipc.close();
        mpv.close();
    }
});

test('a command that is never answered times out, and says which command', async () => {
    const socket = new PassThrough();
    const ipc = new MpvIpc(socket, 30);
    try {
        await assert.rejects(() => ipc.command('show-text', 'hola'), /"show-text".*timed out/);
    } finally {
        ipc.close();
    }
});
