/**
 * The stub coordinator, over a real socket.
 *
 * It is a fixture, not a coordinator, so what is tested is only what a client would be broken
 * by: the handshake, a frame big enough to worry about, and the three rules about who is in a
 * room that every client is written against.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeServerFrame, encode, type ClientFrame, type ServerFrame } from '../src/proto.ts';
import { startStub, type Stub } from '../src/stub/coordinator.ts';
import { contentTicks, localTicks } from '../src/ticks.ts';

interface Client {
    frames: ServerFrame[];
    send(frame: ClientFrame): void;
    waitFor<T extends ServerFrame['Type']>(
        type: T,
        timeoutMs?: number,
    ): Promise<Extract<ServerFrame, { Type: T }>>;
    close(): void;
}

async function connect(stub: Stub): Promise<Client> {
    const socket = new WebSocket(stub.socketUrl);
    const frames: ServerFrame[] = [];
    const waiters: Array<{ type: string; resolve(frame: ServerFrame): void }> = [];
    socket.addEventListener('message', event => {
        const frame = decodeServerFrame(String((event as MessageEvent).data));
        frames.push(frame);
        for (const waiter of waiters.filter(w => w.type === frame.Type)) {
            waiters.splice(waiters.indexOf(waiter), 1);
            waiter.resolve(frame);
        }
    });
    await new Promise<void>((resolve, reject) => {
        socket.addEventListener('open', () => resolve());
        socket.addEventListener('error', () => reject(new Error('the stub would not open')));
    });
    return {
        frames,
        send: frame => socket.send(encode(frame)),
        waitFor<T extends ServerFrame['Type']>(type: T, timeoutMs = 3000) {
            const already = frames.find(f => f.Type === type);
            if (already) return Promise.resolve(already as Extract<ServerFrame, { Type: T }>);
            return new Promise<Extract<ServerFrame, { Type: T }>>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`no ${type} arrived`)), timeoutMs);
                waiters.push({
                    type,
                    resolve: frame => {
                        clearTimeout(timer);
                        resolve(frame as Extract<ServerFrame, { Type: T }>);
                    },
                });
            });
        },
        close: () => socket.close(),
    };
}

const hello = (token: string, member: string | null = null): ClientFrame => ({
    Type: 'Hello',
    Data: { Room: token, Member: member, Kind: 'Agent', Name: 'somebody' },
});

test('Hello is answered with who you are and the whole room', async () => {
    const stub = await startStub();
    const client = await connect(stub);
    try {
        client.send(hello(stub.token));
        const welcome = await client.waitFor('Welcome');
        assert.match(welcome.Data.Member, /^m-/);
        assert.equal(welcome.Data.Snapshot.Room, stub.roomId);
        assert.ok(welcome.Data.Attachment > 0);
    } finally {
        client.close();
        await stub.close();
    }
});

test('a token that opens no room is refused and the socket is closed', async () => {
    const stub = await startStub();
    const client = await connect(stub);
    try {
        client.send(hello('not-the-token'));
        const rejected = await client.waitFor('Rejected');
        assert.equal(rejected.Data.Reason, 'UnknownRoom');
    } finally {
        client.close();
        await stub.close();
    }
});

test('a frame before Hello has no member to belong to', async () => {
    const stub = await startStub();
    const client = await connect(stub);
    try {
        client.send({ Type: 'Pong' });
        const rejected = await client.waitFor('Rejected');
        assert.equal(rejected.Data.Reason, 'UnknownMember');
    } finally {
        client.close();
        await stub.close();
    }
});

test('a second agent connection replaces the first, which is told so', async () => {
    const stub = await startStub();
    const first = await connect(stub);
    try {
        first.send(hello(stub.token));
        const welcome = await first.waitFor('Welcome');
        const second = await connect(stub);
        second.send(hello(stub.token, welcome.Data.Member));
        const back = await second.waitFor('Welcome');
        assert.equal(back.Data.Member, welcome.Data.Member, 'the same person');
        const superseded = await first.waitFor('Rejected');
        assert.equal(superseded.Data.Reason, 'Superseded');
        assert.equal(stub.snapshot().Members.length, 1, 'listed once, whatever the sockets did');
        second.close();
    } finally {
        first.close();
        await stub.close();
    }
});

test('an alignment sample goes through whole, all twelve kilobytes of it', async () => {
    // 1 200 floats is comfortably past the 125-byte form and into the 16-bit length form; this
    // is the frame the stub's own framing is most likely to be wrong about. What is checked is
    // the framing itself, so the assertion is on the frame as it was received — not on what the
    // room later decided to do with it, which is a different question.
    const stub = await startStub();
    const client = await connect(stub);
    try {
        client.send(hello(stub.token));
        await client.waitFor('Welcome');
        client.send({
            Type: 'AddEntries',
            Data: {
                Entries: [
                    {
                        Title: 'Film',
                        Duration: contentTicks(1),
                        QuickHash: '0000000000000001',
                        Path: '/media/films/one.mkv',
                        Thumbnail: null,
                    },
                ],
            },
        });
        const playlist = await client.waitFor('PlaylistChanged');
        const entry = playlist.Data.Entries[0] as string;

        const features = Array.from({ length: 1200 }, (_, i) => Math.sin(i / 7) / 3);
        client.send({
            Type: 'AlignmentSample',
            Data: { Entry: entry, LocalStart: localTicks(0), Features: features },
        });
        await new Promise(resolve => setTimeout(resolve, 200));

        const arrived = stub.received.map(r => r.frame).find(f => f.Type === 'AlignmentSample');
        assert.ok(arrived && arrived.Type === 'AlignmentSample', 'it arrived');
        assert.equal(arrived.Data.Features.length, 1200, 'and all of it arrived');
        for (let i = 0; i < 1200; i++) {
            assert.ok(
                Math.abs((arrived.Data.Features[i] as number) - (features[i] as number)) < 1e-6,
                `feature ${i}`,
            );
        }
    } finally {
        client.close();
        await stub.close();
    }
});

test('a member who goes dark keeps their place, and comes back to it', async () => {
    const stub = await startStub();
    const first = await connect(stub);
    let member = '';
    try {
        first.send(hello(stub.token));
        member = (await first.waitFor('Welcome')).Data.Member;
        first.close();
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(stub.snapshot().Members.length, 1, 'still listed');
        assert.equal(stub.snapshot().Members[0]?.Presence, 'Abandoned');

        const again = await connect(stub);
        again.send(hello(stub.token, member));
        assert.equal((await again.waitFor('Welcome')).Data.Member, member);
        assert.equal(stub.snapshot().Members[0]?.Presence, 'Here');
        again.close();
    } finally {
        await stub.close();
    }
});

test('pressing leave takes you off the list at once', async () => {
    const stub = await startStub();
    const client = await connect(stub);
    try {
        client.send(hello(stub.token));
        await client.waitFor('Welcome');
        assert.equal(stub.snapshot().Members.length, 1);
        client.send({ Type: 'Leave' });
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(stub.snapshot().Members.length, 0, 'they meant it');
    } finally {
        client.close();
        await stub.close();
    }
});

test('an entry is not alignable until its feature track is uploaded', async () => {
    const stub = await startStub();
    const client = await connect(stub);
    try {
        client.send(hello(stub.token));
        await client.waitFor('Welcome');
        client.send({
            Type: 'AddEntries',
            Data: {
                Entries: [
                    {
                        Title: 'Film',
                        Duration: contentTicks(1),
                        QuickHash: '0000000000000001',
                        Path: '/media/films/one.mkv',
                        Thumbnail: null,
                    },
                ],
            },
        });
        const playlist = await client.waitFor('PlaylistChanged');
        const entry = playlist.Data.Entries[0] as string;
        assert.equal(playlist.Data.Details[0]?.Alignable, false);

        const track = new Uint8Array(400);
        const response = await fetch(`${stub.baseUrl}/track/${entry}`, {
            method: 'POST',
            body: track,
        });
        // 204, as the coordinator answers: there is nothing to say, and the room announces the
        // entry's new state itself rather than the upload reporting on it.
        assert.equal(response.status, 204);
        const changed = await client.waitFor('EntryChanged');
        assert.equal(changed.Data.Entry.Alignable, true);
    } finally {
        client.close();
        await stub.close();
    }
});

test('a track for an entry that is not there is a 404, not a new entry', async () => {
    const stub = await startStub();
    try {
        const response = await fetch(`${stub.baseUrl}/track/e-nope`, {
            method: 'POST',
            body: new Uint8Array(4),
        });
        assert.equal(response.status, 404);
    } finally {
        await stub.close();
    }
});

test('a command carries no epoch, because the room is the authority', async () => {
    const stub = await startStub({ leadMs: 10 });
    const client = await connect(stub);
    try {
        client.send(hello(stub.token));
        await client.waitFor('Welcome');
        client.send({
            Type: 'AddEntries',
            Data: {
                Entries: [
                    {
                        Title: 'Film',
                        Duration: contentTicks(1),
                        QuickHash: '0000000000000001',
                        Path: '/media/films/one.mkv',
                        Thumbnail: null,
                    },
                ],
            },
        });
        const playlist = await client.waitFor('PlaylistChanged');
        stub.play(playlist.Data.Entries[0] as string, contentTicks(0));
        const act = await client.waitFor('Act');
        assert.equal(act.Data.Command, 'Play');
        assert.ok(!('Epoch' in act.Data), 'there is no epoch on a command and there must not be');
        assert.ok(act.Data.Command === 'Play' && act.Data.At > 0, 'and it announces when it starts');
    } finally {
        client.close();
        await stub.close();
    }
});
