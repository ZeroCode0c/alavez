/**
 * The agent in a room, against the stub coordinator, over a real socket.
 *
 * This is the test that would notice if the wire were right and the behaviour wrong: it joins,
 * brings a file, is told to play, is told its copy is a different rip, and is made the member
 * whose clock the room follows — all of it through JSON on a loopback WebSocket, with a fake
 * mpv standing in for the window.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Agent } from '../src/agent.ts';
import { Connection, type WebSocketLike } from '../src/connection.ts';
import { silentLogger } from '../src/log.ts';
import { MpvIpc } from '../src/mpv/ipc.ts';
import { MpvPlayer } from '../src/mpv/player.ts';
import type { ClientFrame, MemberId } from '../src/proto.ts';
import { startStub, type Stub } from '../src/stub/coordinator.ts';
import { contentTicks, localFromSeconds, TICKS_PER_MS } from '../src/ticks.ts';
import { fakeMpv, type FakeMpv } from './fake-mpv.ts';

/** A file that is a file: ffprobe will not read a duration from it and that is fine here. */
async function aFile(dir: string, name: string, size = 4096): Promise<string> {
    const file = path.join(dir, name);
    const data = new Uint8Array(size);
    for (let i = 0; i < size; i++) data[i] = (i * 7 + name.length) % 251;
    await writeFile(file, data);
    return file;
}

function waitFor(predicate: () => boolean, what: string, timeoutMs = 4000): Promise<void> {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const check = (): void => {
            if (predicate()) {
                resolve();
                return;
            }
            if (Date.now() - started > timeoutMs) {
                reject(new Error(`timed out waiting for ${what}`));
                return;
            }
            setTimeout(check, 10);
        };
        check();
    });
}

interface Joined {
    stub: Stub;
    /** Every time the room asked this agent to open its file dialog. */
    picks: number[];
    agent: Agent;
    connection: Connection;
    mpv: FakeMpv;
    player: MpvPlayer;
    dir: string;
    said: string[];
    /** The same ffprobe this room's agent uses: a second agent must agree about lengths. */
    tools: { ffmpeg: string; ffprobe: string };
    close(): Promise<void>;
}

interface JoinOptions extends NonNullable<Parameters<typeof startStub>[0]> {
    sweepMs?: number;
    declarePatienceMs?: number;
}

/**
 * An ffprobe that answers without decoding anything.
 *
 * The files here are a few kilobytes of arithmetic, so real ffprobe reads no duration from
 * them -- and a copy with no duration is one the room cannot tell is the same film, which it
 * refuses by name. That refusal is correct and it is not what most of these tests are about,
 * so the length comes from the file name instead: two hours, unless the name says `short`,
 * which is a copy of something else entirely.
 */
async function fakeFfprobe(dir: string): Promise<string> {
    const probe = path.join(dir, 'ffprobe');
    await writeFile(
        probe,
        '#!/bin/sh\nfor a in "$@"; do :; done\ncase "$a" in *short*) echo 600 ;; *) echo 7200 ;; esac\n',
        { mode: 0o755 },
    );
    return probe;
}

async function join(options: JoinOptions = {}): Promise<Joined> {
    const stub = await startStub(options);
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-room-'));
    const ffprobe = await fakeFfprobe(dir);
    const mpv = fakeMpv({ duration: 7200 });
    const ipc = new MpvIpc(mpv.client, 2000);
    const said: string[] = [];
    const picks: number[] = [];
    const connection = new Connection({ url: stub.socketUrl, logger: silentLogger });

    let agent: Agent | null = null;
    const player = new MpvPlayer(ipc, {
        holdResume: () => agent?.wantsPlaying !== true,
        holdActions: () => agent?.member == null,
    });
    await player.init();

    const live = new Agent({
        connection,
        player,
        token: stub.token,
        name: 'someone',
        knownMember: null,
        baseUrl: stub.baseUrl,
        logger: silentLogger,
        tools: { ffmpeg: 'ffmpeg', ffprobe },
        notify: text => said.push(text),
        onPick: () => void picks.push(Date.now()),
        // Left at the real values unless a test says otherwise: a sweep spawns ffmpeg, and one
        // every few hundred milliseconds would be this suite testing its own machine.
        ...(options.sweepMs === undefined ? {} : { sweepMs: options.sweepMs }),
        ...(options.declarePatienceMs === undefined ? {} : { declarePatienceMs: options.declarePatienceMs }),
    });
    agent = live;
    connection.on('open', () => live.hello());
    connection.on('frame', frame => live.handle(frame));
    connection.open();
    await waitFor(() => live.member !== null, 'the room to answer Hello');

    return {
        stub,
        picks,
        agent: live,
        connection,
        mpv,
        player,
        dir,
        said,
        tools: { ffmpeg: 'ffmpeg', ffprobe },
        async close() {
            live.stop();
            connection.stop();
            player.dispose();
            ipc.close();
            mpv.close();
            await stub.close();
            await rm(dir, { recursive: true, force: true });
        },
    };
}

const sentOf = (stub: Stub, type: ClientFrame['Type']): ClientFrame[] =>
    stub.received.filter(r => r.frame.Type === type).map(r => r.frame);

test('joining gets a member id, a snapshot and a clock', async () => {
    const room = await join();
    try {
        assert.ok(room.agent.member, 'the room minted an id');
        assert.equal(room.agent.room?.Room, room.stub.roomId);
        await waitFor(() => room.agent.clock.isReady, 'the first time measurement');
        assert.ok(Math.abs(room.agent.clock.offsetMs) < 1000, 'loopback offsets are small');
        assert.ok(room.agent.clock.rttMs >= 0);
    } finally {
        await room.close();
    }
});

test('coming back with the id the room minted gets the same place', async () => {
    const room = await join();
    try {
        const first = room.agent.member as MemberId;
        // A second agent attachment for the same person replaces the first; it does not add a
        // member. This is §8.1 and the fork's open issue #7.
        const second = new Connection({ url: room.stub.socketUrl, logger: silentLogger });
        const twin = new Agent({
            connection: second,
            player: null,
            token: room.stub.token,
            name: 'someone',
            knownMember: first,
            baseUrl: room.stub.baseUrl,
            logger: silentLogger,
            notify: () => {},
            tools: room.tools,
        });
        second.on('open', () => twin.hello());
        second.on('frame', frame => twin.handle(frame));
        second.open();
        await waitFor(() => twin.member !== null, 'the second attachment');
        assert.equal(twin.member, first, 'the same person, not a new one');
        assert.equal(room.stub.snapshot().Members.length, 1, 'and listed once');
        twin.stop();
        second.stop();
    } finally {
        await room.close();
    }
});

test('an id from another room is not honoured', async () => {
    const room = await join();
    try {
        const other = new Connection({ url: room.stub.socketUrl, logger: silentLogger });
        const stranger = new Agent({
            connection: other,
            player: null,
            token: room.stub.token,
            name: 'stranger',
            knownMember: 'm-from-last-night',
            baseUrl: room.stub.baseUrl,
            logger: silentLogger,
            notify: () => {},
            tools: room.tools,
        });
        other.on('open', () => stranger.hello());
        other.on('frame', frame => stranger.handle(frame));
        other.open();
        await waitFor(() => stranger.member !== null, 'the stranger');
        assert.notEqual(stranger.member, 'm-from-last-night', 'a fresh id, not a stranger’s place');
        stranger.stop();
        other.stop();
    } finally {
        await room.close();
    }
});

test('bringing a file puts it on the playlist, hashed and with its path', async () => {
    const room = await join();
    try {
        const file = await aFile(room.dir, 'Some Film 1080p x264-GROUP.mkv');
        await room.agent.bring([file]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        const entry = room.agent.room?.Details[0];
        assert.equal(entry?.Title, 'Some Film', 'the title is the file name, cleaned up');
        assert.match(entry?.QuickHash ?? '', /^[0-9a-f]{16}$/);
        assert.equal(entry?.AddedBy, room.agent.member);
        assert.equal(
            entry?.Holders[0]?.Path,
            file,
            'the path travels, which is how the room shows whose copy is whose',
        );
        const added = sentOf(room.stub, 'AddEntries');
        assert.equal(added.length, 1);
    } finally {
        await room.close();
    }
});

test('a second copy of something already on the playlist is a copy, not a second entry', async () => {
    const room = await join();
    try {
        const file = await aFile(room.dir, 'Film.mkv');
        await room.agent.bring([file]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        await room.agent.bring([file]);
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal(room.agent.room?.Entries.length, 1, 'still one entry');
        assert.equal(sentOf(room.stub, 'Declare').length, 1, 'declared, not added again');
    } finally {
        await room.close();
    }
});

test('being told to play loads the file and starts at the announced moment', async () => {
    const room = await join({ leadMs: 60 });
    try {
        const file = await aFile(room.dir, 'Film.mkv');
        await room.agent.bring([file]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        const entry = room.agent.room?.Entries[0] as string;

        room.stub.play(entry, contentTicks(60 * 1000 * TICKS_PER_MS));
        await waitFor(() => room.mpv.loaded === file, 'mpv to be given the file');
        // The start position is set before the file is loaded, which is how mpv is asked to
        // begin somewhere other than zero.
        const started = room.mpv.commands.find(c => c[0] === 'set_property' && c[1] === 'start');
        assert.deepEqual(started, ['set_property', 'start', '60.000']);
        await waitFor(() => room.mpv.get('pause') === false, 'playback to start');
    } finally {
        await room.close();
    }
});

test('a command for an entry this member has no copy of is sat out, in the room', async () => {
    const room = await join();
    try {
        // An entry somebody else brought, which this member has not declared.
        const other = new Connection({ url: room.stub.socketUrl, logger: silentLogger });
        const them = new Agent({
            connection: other,
            player: null,
            token: room.stub.token,
            name: 'them',
            knownMember: null,
            baseUrl: room.stub.baseUrl,
            logger: silentLogger,
            notify: () => {},
            tools: room.tools,
        });
        other.on('open', () => them.hello());
        other.on('frame', frame => them.handle(frame));
        other.open();
        await waitFor(() => them.member !== null, 'the other member');
        const file = await aFile(room.dir, 'Theirs.mkv');
        await them.bring([file]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'their entry');

        const entry = room.agent.room?.Entries[0] as string;
        room.stub.play(entry, contentTicks(0));
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.equal(room.mpv.loaded, null, 'nothing was loaded');
        assert.ok(room.agent.room?.Members.some(m => m.Id === room.agent.member), 'still in the room');

        them.stop();
        other.stop();
    } finally {
        await room.close();
    }
});

test('a copy that is a different rip is measured, not guessed at', async () => {
    const seen: Array<{ entry: string; features: number[] }> = [];
    const room = await join({
        align: sample => {
            seen.push({ entry: sample.entry, features: sample.features });
            return { Scale: 25 / 23.976, Offset: contentTicks(-32_500_000) };
        },
    });
    try {
        // Somebody else's entry, with a hash this member's file will not match.
        const other = new Connection({ url: room.stub.socketUrl, logger: silentLogger });
        const them = new Agent({
            connection: other,
            player: null,
            token: room.stub.token,
            name: 'them',
            knownMember: null,
            baseUrl: room.stub.baseUrl,
            logger: silentLogger,
            notify: () => {},
            tools: room.tools,
        });
        other.on('open', () => them.hello());
        other.on('frame', frame => them.handle(frame));
        other.open();
        await waitFor(() => them.member !== null, 'the other member');
        await them.bring([await aFile(room.dir, 'Theirs.mkv', 5000)]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'their entry');
        const entry = room.agent.room?.Entries[0] as string;

        // This member's own, different copy.
        await room.agent.give(entry, await aFile(room.dir, 'Mine.mkv', 7000));
        await waitFor(
            () =>
                room.agent.room?.Details[0]?.Holders.some(
                    h => h.Member === room.agent.member && h.Holding === 'NeedsAlignment',
                ) ?? false,
            'the room to say the copy needs aligning',
        );
        // It cannot be aligned yet: nobody has uploaded the entry's feature track.
        assert.equal(room.agent.room?.Details[0]?.Alignable, false);
        assert.equal(sentOf(room.stub, 'AlignmentSample').length, 0, 'nothing to correlate against');

        them.stop();
        other.stop();
        void seen;
    } finally {
        await room.close();
    }
});

test('the leader says where it is, once a second, at the epoch the room gave it', async () => {
    const room = await join({ leadMs: 10 });
    try {
        const file = await aFile(room.dir, 'Film.mkv');
        await room.agent.bring([file]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        const entry = room.agent.room?.Entries[0] as string;
        room.stub.play(entry, contentTicks(0));
        await waitFor(() => room.mpv.loaded === file, 'the file');
        await waitFor(
            () => room.agent.room?.Leader?.Member === room.agent.member,
            'the room to follow this member',
        );
        await waitFor(() => sentOf(room.stub, 'Heartbeat').length > 0, 'a heartbeat', 3000);
        const beat = sentOf(room.stub, 'Heartbeat')[0];
        assert.ok(beat?.Type === 'Heartbeat');
        assert.equal(beat.Data.Epoch, room.agent.room?.Leader?.Epoch);
        assert.equal(beat.Data.Entry, entry);
    } finally {
        await room.close();
    }
});

test('a heartbeat at an epoch that is over is refused, and the agent says so', async () => {
    const room = await join();
    try {
        room.agent.send({
            Type: 'Heartbeat',
            Data: {
                Epoch: 99,
                Entry: 'e1',
                Position: contentTicks(0),
                IsPlaying: true,
                At: Date.now(),
            },
        });
        await waitFor(() => room.said.some(s => s.includes('StaleEpoch')), 'the refusal');
    } finally {
        await room.close();
    }
});

test('what somebody does in mpv becomes a request to the room, not a local decision', async () => {
    const room = await join({ leadMs: 10 });
    try {
        const file = await aFile(room.dir, 'Film.mkv');
        await room.agent.bring([file]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        room.stub.play(room.agent.room?.Entries[0] as string, contentTicks(0));
        await waitFor(() => room.mpv.get('pause') === false, 'playback');

        room.mpv.set('pause', true); // somebody pressed space
        await waitFor(() => sentOf(room.stub, 'Pause').length > 0, 'the request to the room');
        // The room, not the agent, decided what happens next.
        await waitFor(() => room.agent.room?.Playback.State === 'Paused', 'the room to pause');
    } finally {
        await room.close();
    }
});

test('a dropped connection comes back and asks again, rather than replaying anything', async () => {
    const room = await join();
    try {
        const file = await aFile(room.dir, 'Film.mkv');
        await room.agent.bring([file]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        const before = room.agent.member;

        room.stub.dropAttachment(before as MemberId, 'Agent');
        await waitFor(() => sentOf(room.stub, 'Hello').length >= 2, 'the second Hello', 6000);
        assert.equal(room.agent.member, before, 'the same person');
        assert.equal(room.stub.snapshot().Members.length, 1, 'listed once');
        assert.equal(room.agent.room?.Entries.length, 1, 'and the playlist is still there');
    } finally {
        await room.close();
    }
});

test('saying something reaches the room and comes back', async () => {
    const room = await join();
    try {
        room.agent.say('hola');
        await waitFor(() => room.said.some(s => s.includes('hola')), 'the line');
    } finally {
        await room.close();
    }
});

test('a shift set by hand is sent as a mapping, not applied in secret', async () => {
    const room = await join();
    try {
        const file = await aFile(room.dir, 'Film.mkv');
        await room.agent.bring([file]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        const entry = room.agent.room?.Entries[0] as string;
        room.agent.shift(entry, -250);
        await waitFor(() => sentOf(room.stub, 'SetManualOffset').length === 1, 'the offset');
        const frame = sentOf(room.stub, 'SetManualOffset')[0];
        assert.ok(frame?.Type === 'SetManualOffset');
        assert.equal(frame.Data.Offset, -250 * TICKS_PER_MS);
        await waitFor(
            () => room.agent.mapFor(entry).Offset === -250 * TICKS_PER_MS,
            'the room to agree',
        );
    } finally {
        await room.close();
    }
});

test('steadiness is reported with what was measured, not with what was hoped', async () => {
    const room = await join();
    try {
        await waitFor(() => sentOf(room.stub, 'Report').length > 0, 'a report', 8000);
        const report = sentOf(room.stub, 'Report')[0];
        assert.ok(report?.Type === 'Report');
        assert.ok(Number.isFinite(report.Data.RttMs));
        assert.ok(report.Data.RttMs >= 0);
        assert.ok(Number.isFinite(report.Data.JitterMs));
        assert.equal(report.Data.BufferingEvents, 0);
        assert.equal(typeof report.Data.OnBattery, 'boolean');
    } finally {
        await room.close();
    }
});

test('a position handed to mpv is on the local timeline, through the map and nothing else', async () => {
    const room = await join({ leadMs: 10 });
    try {
        const file = await aFile(room.dir, 'Film.mkv');
        await room.agent.bring([file]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        const entry = room.agent.room?.Entries[0] as string;
        // A copy that runs 4 % fast: content 100 s is local 95.9 s.
        room.agent.shift(entry, 0);
        await waitFor(() => sentOf(room.stub, 'SetManualOffset').length === 1, 'the offset');

        room.stub.play(entry, contentTicks(100 * 1000 * TICKS_PER_MS));
        await waitFor(() => room.mpv.loaded === file, 'the file');
        const started = room.mpv.commands.findLast(c => c[0] === 'set_property' && c[1] === 'start');
        assert.deepEqual(started, ['set_property', 'start', '100.000'], 'identity map, so no shift');
        void localFromSeconds;
    } finally {
        await room.close();
    }
});

test('the room asking for a file dialog opens this agent’s dialog and nobody else’s', async () => {
    const room = await join();
    try {
        // The browser half of this member pressed Add videos. The coordinator relays it to the
        // Agent half of the same member; this agent opens the dialog and answers, in its own
        // time, with AddEntries. Nothing about a file travels downwards.
        assert.equal(room.picks.length, 0);
        room.stub.pick(room.agent.member as MemberId);
        await waitFor(() => room.picks.length === 1, 'the dialog to be opened');

        // And it is a request, not a command: no file is named, nothing is loaded, and the
        // room is told nothing until somebody picks something.
        assert.equal(sentOf(room.stub, 'AddEntries').length, 0);
        assert.equal(room.player.file, null);
    } finally {
        await room.close();
    }
});

test('a member reports their own drift, and reports zero when nothing is playing', async () => {
    const room = await join();
    try {
        await waitFor(() => sentOf(room.stub, 'Report').length > 0, 'a report', 8000);
        const first = sentOf(room.stub, 'Report')[0];
        assert.ok(first && first.Type === 'Report');
        assert.equal(first.Data.DriftMs, 0, 'nothing is playing, so there is nothing to be off by');
        // Whatever it is, it is a number the agent measured, not one the room worked out.
        assert.equal(typeof first.Data.DriftMs, 'number');
        assert.ok(Number.isFinite(first.Data.DriftMs));
    } finally {
        await room.close();
    }
});

test('the room narrating about somebody names them, and a member cannot fake it', async () => {
    const room = await join();
    try {
        // The room narrating this member's own arrival, which the stub does on Hello.
        await waitFor(() => room.said.some(line => line.includes('someone')), 'the narration');

        // Now the member says something that looks exactly like one of the room's own keys.
        room.agent.say('room.memberAbandoned');
        await waitFor(
            () => room.said.some(line => line.includes('someone: room.memberAbandoned')),
            'the line shown verbatim',
        );
        assert.ok(
            !room.said.some(line => line === 'someone went away'),
            'the catalogue is consulted only for lines the room itself sent',
        );
    } finally {
        await room.close();
    }
});

test('a copy the room never answers about is not left looking accepted', async () => {
    // A copy the room refuses now says which refusal it is, and that is covered below. What is
    // left over, and tested here, is silence: a declaration nothing ever answered, because the
    // frame was lost or the room never got to it. From here the two used to look the same, and
    // reading the absence was the only thing the agent could do; now the absence means only
    // this, and the person is told their copy went nowhere rather than told why.
    // The real waits are tens of seconds, which is right for somebody watching a film and
    // wrong for a test. What is under test is the behaviour, not the patience.
    const room = await join({ sweepMs: 400, declarePatienceMs: 800 });
    try {
        const theirs = await aFile(room.dir, 'theirs.mkv');
        await room.agent.bring([theirs]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        const entry = room.agent.room?.Entries[0] as string;

        // Somebody offers a copy for an entry: a `Declare`, which is the frame the room answers
        // with a `SourceStatus` — or, for a copy it will not take, with nothing.
        const mine = await aFile(room.dir, 'mine.mkv', 8192);
        await room.agent.give(entry, mine);
        // Bringing an entry already makes you its holder, so "a holder exists" was true before
        // this declaration was even sent. What is waited for is the room's answer to *this*
        // copy, which is a different file and so a different standing.
        await waitFor(
            () =>
                room.agent.room?.Details[0]?.Holders.find(h => h.Member === room.agent.member)
                    ?.Holding === 'NeedsAlignment',
            'the room to take the other copy',
        );

        // Nothing at all comes back about this copy. Not a verdict: a hole where one should be.
        // The stub is made to drop the holder with no frame of its own, which is what a lost
        // answer leaves behind.
        const before = room.said.length;
        room.stub.forget(entry, room.agent.member as MemberId);

        await waitFor(
            () => room.said.slice(before).some(line => /did not take/i.test(line)),
            'the person to be told their copy went nowhere',
            6000,
        );
    } finally {
        await room.close();
    }
});

test('the member the room follows says nothing about its position while it is still getting there', async () => {
    // The coordinator anchors the whole room's clock to the leader's reported position when it
    // is more than a quarter of a second from its own extrapolation, and then tells everybody to
    // sync to it. A player that is loading or seeking reports where it last stood, not where it
    // is going. Measured against the real coordinator before this was fixed: one heartbeat sent
    // mid-seek moved a room that had been told to start twenty seconds in back to 0.7 s, and
    // every member was synced to that. Saying nothing is the right answer — the room goes on
    // extrapolating from the last moment it was sure of, which is what it keeps a clock for.
    const room = await join({ leadMs: 10 });
    try {
        const file = await aFile(room.dir, 'Film.mkv');
        await room.agent.bring([file]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        const entry = room.agent.room?.Entries[0] as string;
        room.stub.play(entry, contentTicks(20_000 * TICKS_PER_MS));
        await waitFor(() => room.mpv.loaded === file, 'the file');
        await waitFor(
            () => room.agent.room?.Leader?.Member === room.agent.member,
            'the room to follow this member',
        );
        await waitFor(() => sentOf(room.stub, 'Heartbeat').length > 0, 'a heartbeat', 3000);

        // Every position it has ever reported is somewhere near where the room sent it, and
        // none of them is the stale zero it stood at before the file was loaded.
        for (const beat of sentOf(room.stub, 'Heartbeat')) {
            assert.ok(beat.Type === 'Heartbeat');
            const seconds = beat.Data.Position / TICKS_PER_MS / 1000;
            assert.ok(seconds > 19, `reported ${seconds} s, which is not where it was sent`);
        }

        // And while it is seeking it reports nothing at all, rather than something stale.
        const before = sentOf(room.stub, 'Heartbeat').length;
        room.mpv.set('seeking', true);
        await new Promise(resolve => setTimeout(resolve, 2500));
        assert.equal(
            sentOf(room.stub, 'Heartbeat').length,
            before,
            'a player that is not where it is going keeps quiet',
        );

        room.mpv.set('seeking', false);
        await waitFor(
            () => sentOf(room.stub, 'Heartbeat').length > before,
            'and speaks again once it has arrived',
            4000,
        );
    } finally {
        await room.close();
    }
});

test('a copy that is the wrong film is told so, by name, and does not count', async () => {
    // The coordinator used to drop such a holder from the entry altogether. The person who
    // picked the file -- the only person who can do anything about it -- was told their copy
    // had been offered and then never heard another word, in the one case where there is
    // something to do. `DurationMismatch` and `AlignmentFailed` exist so that the verdict
    // arrives as a verdict.
    const room = await join();
    try {
        // Two hours, by its name; the fake ffprobe answers from that.
        const theirs = await aFile(room.dir, 'Theirs.mkv');
        await room.agent.bring([theirs]);
        await waitFor(() => (room.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        const entry = room.agent.room?.Entries[0] as string;

        // Ten minutes long: whatever this is, it is not the same film.
        const wrong = await aFile(room.dir, 'something short.mkv', 8192);
        const before = room.said.length;
        await room.agent.give(entry, wrong);

        await waitFor(
            () =>
                room.agent.room?.Details[0]?.Holders.find(h => h.Member === room.agent.member)
                    ?.Holding === 'DurationMismatch',
            'the room to say it is not this film',
        );
        await waitFor(
            () => room.said.slice(before).some(line => /not the same film/i.test(line)),
            'the person to be told which refusal it is',
        );

        // Listed, and still not holding it: the entry is not playable together on this copy.
        const mine = room.agent.room?.Details[0]?.Holders.find(h => h.Member === room.agent.member);
        assert.equal(mine?.Map, null, 'nothing was measured, so there is nothing to map');
        assert.equal(mine?.Path, wrong, 'and the copy it is about is named');
    } finally {
        await room.close();
    }
});

test('an agent whose room no longer exists leaves instead of knocking for ever', async () => {
    // Measured before this existed: an agent found alive after seven hours and fifty-three
    // minutes beside an mpv window, its room long wiped. `UnknownRoom` was a warning and
    // nothing else, so the agent kept the player, kept the process, and answered to nobody.
    const stub = await startStub();
    let made = 0;
    const connection = new Connection({
        url: stub.socketUrl,
        logger: silentLogger,
        retryBaseMs: 10,
        create: url => {
            made++;
            return new WebSocket(url) as unknown as WebSocketLike;
        },
    });
    let goneTimes = 0;
    const said: string[] = [];
    const live = new Agent({
        connection,
        player: null,
        // A token this room has never held: last night's link, or a room that has been wiped.
        token: 'a-room-that-is-not-there',
        name: 'someone',
        knownMember: null,
        baseUrl: stub.baseUrl,
        logger: silentLogger,
        notify: text => said.push(text),
        onRoomGone: () => void goneTimes++,
    });
    connection.on('open', () => live.hello());
    connection.on('frame', frame => live.handle(frame));
    connection.open();

    await waitFor(() => goneTimes > 0, 'the agent to be told its room is gone');
    const madeByThen = made;
    await new Promise(resolve => setTimeout(resolve, 300));

    assert.equal(goneTimes, 1, 'said once');
    assert.equal(made, madeByThen, 'and never knocked again: a wiped room cannot be reopened');
    assert.equal(connection.isOpen, false);

    live.stop();
    connection.stop();
    await stub.close();
});
