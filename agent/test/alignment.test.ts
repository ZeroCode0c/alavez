/**
 * The whole of what the agent owns about a file, end to end, with real ffmpeg and a real socket.
 *
 * One member brings a copy; its frame and its complete feature track are uploaded, and only
 * then is the entry alignable. Another member brings a different rip of the same thing; the
 * hashes differ, so the room asks for audio, and thirty seconds of SPFP1 features go up. No
 * step of this is inferred from a codec name.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Agent, SAMPLE_COOLDOWN_MS, SAMPLE_SECONDS } from '../src/agent.ts';
import { Connection } from '../src/connection.ts';
import { FRAME_RATE } from '../src/features/spfp1.ts';
import { silentLogger } from '../src/log.ts';
import type { ClientFrame } from '../src/proto.ts';
import { startStub, type Stub } from '../src/stub/coordinator.ts';
import { contentTicks, TICKS_PER_MS } from '../src/ticks.ts';

const run = promisify(execFile);

async function haveFfmpeg(): Promise<boolean> {
    try {
        await run('ffmpeg', ['-version']);
        await run('ffprobe', ['-version']);
        return true;
    } catch {
        return false;
    }
}

const skip = (await haveFfmpeg()) ? false : 'ffmpeg or ffprobe is not installed';

async function makeClip(file: string, seconds: number, frequency: number, rate: number): Promise<string> {
    await run('ffmpeg', [
        '-nostdin', '-hide_banner', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', `testsrc=size=160x90:rate=${rate}:duration=${seconds}`,
        '-f', 'lavfi',
        '-i', `sine=frequency=${frequency}:duration=${seconds},tremolo=f=0.7:d=0.9`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-shortest',
        file,
    ]);
    return file;
}

function waitFor(predicate: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const check = (): void => {
            if (predicate()) return resolve();
            if (Date.now() - started > timeoutMs) return reject(new Error(`timed out waiting for ${what}`));
            setTimeout(check, 20);
        };
        check();
    });
}

interface Watcher {
    agent: Agent;
    connection: Connection;
    stop(): void;
}

async function attach(stub: Stub, name: string): Promise<Watcher> {
    const connection = new Connection({ url: stub.socketUrl, logger: silentLogger });
    const agent = new Agent({
        connection,
        player: null,
        token: stub.token,
        name,
        knownMember: null,
        baseUrl: stub.baseUrl,
        logger: silentLogger,
        notify: () => {},
    });
    connection.on('open', () => agent.hello());
    connection.on('frame', frame => agent.handle(frame));
    connection.open();
    await waitFor(() => agent.member !== null, `${name} to join`);
    return {
        agent,
        connection,
        stop() {
            agent.stop();
            connection.stop();
        },
    };
}

const sent = (stub: Stub, type: ClientFrame['Type']): ClientFrame[] =>
    stub.received.filter(r => r.frame.Type === type).map(r => r.frame);

test('a copy brought to the room is hashed, framed, fingerprinted and then alignable', { skip }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-align-'));
    const samples: Array<{ entry: string; features: number[]; localStartTicks: number }> = [];
    const stub = await startStub({
        align: sample => {
            samples.push(sample);
            return { Scale: 25 / 23.976, Offset: contentTicks(-32_500_000) };
        },
    });
    const first = await attach(stub, 'first');
    let second: Watcher | null = null;
    try {
        // Forty seconds, so a thirty-second sample fits with room to spare.
        const mine = await makeClip(path.join(dir, 'Film 2019 1080p.mkv'), 40, 440, 10);
        await first.agent.bring([mine]);
        await waitFor(() => (first.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        const entry = first.agent.room?.Entries[0] as string;
        const details = first.agent.room?.Details[0];

        assert.ok(details?.Thumbnail, 'a representative frame was uploaded and referred to');
        const thumb = await fetch(`${stub.baseUrl}/thumb/${details.Thumbnail}`);
        assert.equal(thumb.status, 200);
        const jpeg = new Uint8Array(await thumb.arrayBuffer());
        assert.ok(jpeg.length > 400 && jpeg[0] === 0xff && jpeg[1] === 0xd8, 'and it is a JPEG');

        // The feature track goes up because this member's copy is the entry's timeline, and
        // the entry becomes alignable only once it is there.
        await waitFor(
            () => first.agent.room?.Details[0]?.Alignable === true,
            'the feature track to arrive',
        );
        const track = first.agent.room?.Details[0];
        assert.equal(track?.AddedBy, first.agent.member);

        // Now somebody else, with a different rip: a different tone and a different frame rate,
        // so the quick hashes cannot match.
        second = await attach(stub, 'second');
        const theirs = await makeClip(path.join(dir, 'Film.2019.720p.mp4'), 40, 445, 12);
        await second.agent.give(entry, theirs);

        await waitFor(() => sent(stub, 'AlignmentSample').length === 1, 'the alignment sample');
        const frame = sent(stub, 'AlignmentSample')[0];
        assert.ok(frame?.Type === 'AlignmentSample');
        assert.equal(frame.Data.Entry, entry);
        assert.equal(
            frame.Data.Features.length,
            SAMPLE_SECONDS * FRAME_RATE,
            'thirty seconds is 1 200 features',
        );
        assert.equal(frame.Data.Features[0], 0, 'there is no frame before the first one');
        assert.ok(
            frame.Data.Features.some(v => Math.abs(v) > 0.001),
            'the sample has a shape; silence would align with anything',
        );
        assert.ok(frame.Data.LocalStart >= 0, 'and it says where on its own copy it starts');

        // The room answers with a mapping, and the agent takes the room's word for it.
        await waitFor(
            () => second?.agent.mapFor(entry).Scale !== 1,
            'the room to say where this copy sits',
        );
        assert.ok(Math.abs(second.agent.mapFor(entry).Scale - 25 / 23.976) < 1e-12);
        assert.equal(second.agent.mapFor(entry).Offset, -32_500_000);

        // One sample at a time: the room has it in hand, so nothing else was sent.
        assert.equal(sent(stub, 'AlignmentSample').length, 1);
    } finally {
        first.stop();
        second?.stop();
        await stub.close();
        await rm(dir, { recursive: true, force: true });
    }
});

test('an entry nobody has fingerprinted yet asks for no audio', { skip }, async () => {
    const stub = await startStub();
    const them = await attach(stub, 'them');
    const me = await attach(stub, 'me');
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-align2-'));
    try {
        // Their entry, but their agent is not the one running here, so no track is uploaded.
        stub.received.length = 0;
        const theirs = await makeClip(path.join(dir, 'Theirs.mkv'), 6, 440, 10);
        await them.agent.bring([theirs]);
        await waitFor(() => (me.agent.room?.Entries.length ?? 0) === 1, 'their entry');
        const entry = me.agent.room?.Entries[0] as string;

        // A track does arrive, because `them` is a real agent too; wait for it to settle and
        // then check that *this* member, with no copy at all, asked for nothing.
        await new Promise(resolve => setTimeout(resolve, 300));
        const mine = sent(stub, 'AlignmentSample').filter(() => true);
        assert.equal(mine.length, 0, 'no copy, no sample');
        assert.equal(
            me.agent.room?.Details[0]?.Holders.some(h => h.Member === me.agent.member),
            false,
            'and this member is not a holder of it',
        );
        void entry;
    } finally {
        them.stop();
        me.stop();
        await stub.close();
        await rm(dir, { recursive: true, force: true });
    }
});

test('a copy is sampled again whenever the room says it is measuring', { skip }, async () => {
    // Nothing in the wire lets the coordinator ask for a sample, and `core` does not wait to be
    // given one: it moves a copy to `Aligning` the moment the entry becomes alignable, times the
    // attempt out after a minute, and after three of those calls the copy incompatible. So a
    // sample has to be volunteered, and volunteered again every time the room says it is
    // measuring or still needs to. What is counted here is therefore what the *agent sent*, not
    // what the stub did with it: the sending is the part the agent owns.
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-resample-'));
    const stub = await startStub({ align: () => null });
    const first = await attach(stub, 'first');
    let second: Watcher | null = null;
    try {
        const mine = await makeClip(path.join(dir, 'Film 1080p.mkv'), 40, 440, 10);
        await first.agent.bring([mine]);
        await waitFor(() => (first.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        const entry = first.agent.room?.Entries[0] as string;
        await waitFor(() => first.agent.room?.Details[0]?.Alignable === true, 'the feature track');

        second = await attach(stub, 'second');
        const theirs = await makeClip(path.join(dir, 'Film.720p.mp4'), 40, 445, 12);
        await second.agent.give(entry, theirs);

        const samplesSent = (): number => sent(stub, 'AlignmentSample').length;

        // The first one: volunteered, because nothing asked for it.
        await waitFor(() => samplesSent() === 1, 'the first sample');

        // The attempt found nothing, so the room says the copy still needs aligning. A minute
        // on, the coordinator starts measuring again — with nothing to measure, unless the
        // agent volunteers again. It does, even though the state did not change into something
        // new and nothing requested it.
        stub.setHolding(entry, second.agent.member as string, 'NeedsAlignment');
        await waitFor(() => samplesSent() >= 2, 'a sample after the attempt came back empty', 25_000);

        // And again while the room says it is measuring: that is the state a timed-out attempt
        // sits in, and the state a ten-minute re-measurement of a settled copy starts in. The
        // wait first is not padding — it is the agent's own cooldown, and asking during it
        // would be asking whether the state change was seen twice, which is a different test.
        await new Promise(resolve => setTimeout(resolve, SAMPLE_COOLDOWN_MS + 500));
        const before = samplesSent();
        stub.setHolding(entry, second.agent.member as string, 'Aligning');
        await waitFor(() => samplesSent() > before, 'a sample while the room is measuring', 25_000);

        // What never happens: sampling a copy the room has settled, either way. Long enough to
        // cover a sweep and then some.
        stub.setHolding(entry, second.agent.member as string, 'Aligned');
        const settled = samplesSent();
        await new Promise(resolve => setTimeout(resolve, 14_000));
        assert.equal(samplesSent(), settled, 'an aligned copy is left alone');

        stub.setHolding(entry, second.agent.member as string, 'Exact');
        await new Promise(resolve => setTimeout(resolve, 14_000));
        assert.equal(samplesSent(), settled, 'and so is one that needed nothing');
    } finally {
        first.stop();
        second?.stop();
        await stub.close();
        await rm(dir, { recursive: true, force: true });
    }
});

test('each further attempt at the same copy looks at a different part of it', { skip }, async () => {
    // The coordinator allows three attempts and then calls the copy incompatible. Thirty
    // seconds that failed to correlate will fail the same way however many times they are
    // sent — a silent stretch, a different dub on that scene, a loop of score that matches
    // everywhere and so matches nowhere. Moving the window is what makes a retry worth having.
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-windows-'));
    const stub = await startStub({ align: () => null });
    const first = await attach(stub, 'first');
    let second: Watcher | null = null;
    try {
        const mine = await makeClip(path.join(dir, 'Film 1080p.mkv'), 120, 440, 10);
        await first.agent.bring([mine]);
        await waitFor(() => (first.agent.room?.Entries.length ?? 0) === 1, 'the entry');
        const entry = first.agent.room?.Entries[0] as string;
        await waitFor(() => first.agent.room?.Details[0]?.Alignable === true, 'the feature track');

        second = await attach(stub, 'second');
        const theirs = await makeClip(path.join(dir, 'Film.720p.mp4'), 120, 445, 12);
        await second.agent.give(entry, theirs);

        const starts = (): number[] =>
            sent(stub, 'AlignmentSample').map(f =>
                f.Type === 'AlignmentSample' ? (f.Data.LocalStart as number) : -1,
            );

        await waitFor(() => starts().length >= 1, 'the first sample');
        for (let round = 2; round <= 3; round++) {
            await new Promise(resolve => setTimeout(resolve, SAMPLE_COOLDOWN_MS + 500));
            stub.setHolding(entry, second.agent.member as string, 'NeedsAlignment');
            await waitFor(() => starts().length >= round, `sample ${round}`, 25_000);
        }

        const taken = starts().slice(0, 3);
        assert.equal(new Set(taken).size, 3, `three different windows, got ${taken.join(', ')}`);
        // In order, and all of them far enough from the end that thirty seconds fit.
        assert.ok(taken[0]! < taken[1]! && taken[1]! < taken[2]!, taken.join(', '));
        const duration = 120 * 1000 * TICKS_PER_MS;
        for (const start of taken) {
            assert.ok(start >= 0 && start <= duration - SAMPLE_SECONDS * 1000 * TICKS_PER_MS, String(start));
        }
    } finally {
        first.stop();
        second?.stop();
        await stub.close();
        await rm(dir, { recursive: true, force: true });
    }
});
