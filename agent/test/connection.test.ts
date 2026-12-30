/**
 * The connection, with a socket that is a plain object.
 *
 * Coming back is meant to be dull, and dull is testable: it reopens, it says `Hello` again, and
 * a frame it cannot read does not cost it the room.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Connection, type WebSocketLike } from '../src/connection.ts';
import { silentLogger } from '../src/log.ts';
import type { ServerFrame } from '../src/proto.ts';

interface FakeSocket extends WebSocketLike {
    sent: string[];
    open(): void;
    message(text: string): void;
    drop(): void;
    closes: number;
}

function fakeSocket(): FakeSocket {
    const listeners = new Map<string, Array<(event?: unknown) => void>>();
    const add = (type: string, listener: (event?: unknown) => void): void => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    };
    const fire = (type: string, event?: unknown): void => {
        for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
    };
    const socket: FakeSocket = {
        sent: [],
        closes: 0,
        send(data) {
            socket.sent.push(data);
        },
        close() {
            socket.closes++;
        },
        addEventListener: add as WebSocketLike['addEventListener'],
        open: () => fire('open'),
        message: text => fire('message', { data: text }),
        drop: () => fire('close'),
    };
    return socket;
}

test('the first thing on a socket is whatever the agent decides to say', () => {
    const sockets: FakeSocket[] = [];
    const connection = new Connection({
        url: 'ws://host/ws',
        logger: silentLogger,
        create: () => {
            const socket = fakeSocket();
            sockets.push(socket);
            return socket;
        },
    });
    let opened = 0;
    connection.on('open', () => {
        opened++;
        connection.send({ Type: 'Pong' });
    });
    connection.open();
    sockets[0]?.open();
    assert.equal(opened, 1);
    assert.deepEqual(sockets[0]?.sent, ['{"Type":"Pong"}']);
    connection.stop();
});

test('a frame arrives decoded, and one it cannot read costs it nothing', () => {
    const socket = fakeSocket();
    const connection = new Connection({ url: 'ws://host/ws', logger: silentLogger, create: () => socket });
    const frames: ServerFrame[] = [];
    connection.on('frame', frame => frames.push(frame));
    connection.open();
    socket.open();
    socket.message('{"Type":"Ping"}');
    socket.message('this is not a frame');
    socket.message('{"Type":"Rejected","Data":{"Reason":"TooFast"}}');
    assert.deepEqual(
        frames.map(f => f.Type),
        ['Ping', 'Rejected'],
        'the unreadable one was skipped and the next one was read',
    );
    connection.stop();
});

test('a dropped socket is reopened, with a wait that grows', async () => {
    const sockets: FakeSocket[] = [];
    const closed: Array<{ attempt: number; delay: number }> = [];
    const connection = new Connection({
        url: 'ws://host/ws',
        logger: silentLogger,
        retryBaseMs: 5,
        retryMaxMs: 20,
        create: () => {
            const socket = fakeSocket();
            sockets.push(socket);
            return socket;
        },
    });
    connection.on('closed', (attempt, delay) => closed.push({ attempt, delay }));
    connection.on('open', () => connection.send({ Type: 'Resync' }));
    connection.open();
    sockets[0]?.open();
    sockets[0]?.drop();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(sockets.length >= 2, 'it opened another socket');
    assert.equal(closed[0]?.attempt, 1);
    assert.equal(closed[0]?.delay, 5);
    sockets[1]?.open();
    assert.deepEqual(sockets[1]?.sent, ['{"Type":"Resync"}'], 'and said its piece again');
    connection.stop();
});

test('leaving says so and then stops trying', async () => {
    const sockets: FakeSocket[] = [];
    const connection = new Connection({
        url: 'ws://host/ws',
        logger: silentLogger,
        retryBaseMs: 5,
        create: () => {
            const socket = fakeSocket();
            sockets.push(socket);
            return socket;
        },
    });
    connection.open();
    sockets[0]?.open();
    connection.leave();
    assert.deepEqual(sockets[0]?.sent, ['{"Type":"Leave"}'], 'it said it was leaving');
    assert.equal(sockets[0]?.closes, 1);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(sockets.length, 1, 'and did not come back');
});

test('nothing is queued while there is no socket: the snapshot is the truth anyway', () => {
    const socket = fakeSocket();
    const connection = new Connection({ url: 'ws://host/ws', logger: silentLogger, create: () => socket });
    connection.send({ Type: 'Pong' });
    connection.open();
    socket.open();
    assert.deepEqual(socket.sent, [], 'what was said into the void stayed there');
    connection.stop();
});

test('a socket that will not even be created is retried rather than thrown', async () => {
    let tries = 0;
    const connection = new Connection({
        url: 'ws://host/ws',
        logger: silentLogger,
        retryBaseMs: 5,
        create: () => {
            tries++;
            throw new Error('no network');
        },
    });
    connection.open();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(tries >= 2, `tried ${tries} times`);
    connection.stop();
});

/**
 * Leaving while the socket is still opening.
 *
 * `socket` was only set in the `open` listener, so for the few milliseconds a WebSocket takes
 * to connect this object looked closed and was not. Pressing leave in that window closed
 * nothing, the socket opened anyway, the agent announced itself -- and rejoined the room it
 * had just left. The same blindness let a second `open()` build a second socket.
 */
test('leaving before the socket opens does not announce anything', () => {
    const sockets: FakeSocket[] = [];
    const connection = new Connection({
        url: 'ws://host/ws',
        logger: silentLogger,
        create: () => {
            const socket = fakeSocket();
            sockets.push(socket);
            return socket;
        },
    });
    let opened = 0;
    connection.on('open', () => {
        opened++;
        connection.send({
            Type: 'Hello',
            Data: { Room: 'tok', Member: null, Kind: 'Agent', Name: 'me' },
        });
    });

    connection.open();
    connection.stop();
    sockets[0]?.open();

    assert.equal(opened, 0, 'the agent announced itself in a room it had left');
    assert.deepEqual(sockets[0]?.sent, [], 'nothing may be sent after leaving');
    assert.equal(connection.isOpen, false);
    assert.ok((sockets[0]?.closes ?? 0) >= 1, 'the socket that was still opening was not closed');
});

test('a socket still opening is not reopened on top of itself', () => {
    const sockets: FakeSocket[] = [];
    const connection = new Connection({
        url: 'ws://host/ws',
        logger: silentLogger,
        create: () => {
            const socket = fakeSocket();
            sockets.push(socket);
            return socket;
        },
    });

    connection.open();
    connection.open();
    connection.open();
    assert.equal(sockets.length, 1, 'one connection, one socket');

    sockets[0]?.open();
    assert.equal(connection.isOpen, true);
    connection.open();
    assert.equal(sockets.length, 1, 'an open connection is not opened again either');
    connection.stop();
});

test('a socket that drops while still opening gives way to the next attempt', () => {
    const sockets: FakeSocket[] = [];
    const connection = new Connection({
        url: 'ws://host/ws',
        logger: silentLogger,
        retryBaseMs: 1,
        create: () => {
            const socket = fakeSocket();
            sockets.push(socket);
            return socket;
        },
    });
    let told = 0;
    connection.on('closed', () => {
        told++;
    });

    connection.open();
    sockets[0]?.drop();
    assert.equal(told, 1, 'a socket that never opened still counts as gone');

    // The retry is on a timer; what matters here is that nothing is left blocking it.
    connection.open();
    assert.equal(sockets.length, 2, 'a dropped pending socket must not block the next one');
    connection.stop();
});

test('an attempt that never opens does not block every attempt after it', async () => {
    // What this pins, found on a real machine: a laptop resumed, its socket was gone, and the
    // attempt that followed never opened and never failed. `pending` stayed set, `open()`
    // returns early while anything is pending, and the agent sat there for eight hours with an
    // mpv window and no connection at all -- never trying again.
    const sockets: FakeSocket[] = [];
    const connection = new Connection({
        url: 'ws://host/ws',
        logger: silentLogger,
        retryBaseMs: 5,
        connectMs: 20,
        create: () => {
            const socket = fakeSocket();
            sockets.push(socket);
            return socket;
        },
    });

    connection.open(); // this one hangs in its handshake: no open, no error, no close
    assert.equal(sockets.length, 1);

    await new Promise(resolve => setTimeout(resolve, 120));

    assert.ok(sockets.length > 1, 'it gave up on the stuck attempt and tried again');
    assert.equal(sockets[0]?.closes, 1, 'and let go of the one it gave up on');
    connection.stop();
});

test('a late event from an abandoned attempt does not take the live socket with it', async () => {
    const sockets: FakeSocket[] = [];
    const connection = new Connection({
        url: 'ws://host/ws',
        logger: silentLogger,
        retryBaseMs: 5,
        connectMs: 20,
        create: () => {
            const socket = fakeSocket();
            sockets.push(socket);
            return socket;
        },
    });
    connection.open();
    await new Promise(resolve => setTimeout(resolve, 60));

    const live = sockets.at(-1);
    assert.ok(live && live !== sockets[0]);
    live.open();
    assert.ok(connection.isOpen);
    const madeSoFar = sockets.length;

    // The one that was given up on finally answers. It is nobody's socket now.
    sockets[0]?.drop();

    assert.ok(connection.isOpen, 'the connection that works is still the connection');
    assert.equal(sockets.length, madeSoFar, 'and nothing was opened over the top of it');
    connection.stop();
});
