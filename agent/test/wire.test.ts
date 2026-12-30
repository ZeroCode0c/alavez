/**
 * The wire, checked against the Rust that defines it.
 *
 * `test/wire-corpus.json` is the output of `cargo run -q --example wire-corpus` from
 * `coordinator/`, which serialises every frame with `coordinator/proto`'s own `serde` derives.
 * These are not this author's idea of the JSON; they are the JSON, and the coordinator's CI
 * fails if they drift. Every vector is decoded and re-encoded and the result compared as a
 * value. Not as text: the corpus is written with its keys sorted, so key order in it says
 * nothing about the wire, and `serde` writes an `f64` of 1 as `1.0` where JavaScript has one
 * kind of number and writes `1`. Spelling — which is the thing that actually breaks a wire — is
 * pinned by the tag and enum tests below, which compare strings exactly.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
    ProtocolError,
    decodeClientFrame,
    decodeServerFrame,
    encode,
    type ClientFrame,
    type ServerFrame,
} from '../src/proto.ts';
import { contentTicks, localTicks } from '../src/ticks.ts';

interface Vector {
    name: string;
    kind: 'client' | 'server' | 'piece';
    json: unknown;
}

const corpus: Vector[] = JSON.parse(
    readFileSync(new URL('./wire-corpus.json', import.meta.url), 'utf8'),
) as Vector[];

const of = (kind: Vector['kind']): Vector[] => corpus.filter(v => v.kind === kind);

/** The one vector with this name, so a rename in the corpus fails loudly instead of silently. */
function named(name: string): Vector {
    const found = corpus.filter(v => v.name === name);
    assert.equal(found.length, 1, `one vector named ${name}`);
    return found[0] as Vector;
}

test('the corpus is the one the coordinator publishes, and it is not empty', () => {
    assert.ok(corpus.length >= 60, `${corpus.length} vectors`);
    assert.ok(of('client').length >= 20);
    assert.ok(of('server').length >= 20);
    for (const vector of corpus) {
        assert.ok(vector.name && vector.kind && vector.json !== undefined, vector.name);
    }
});

test('every client frame the coordinator emits decodes and re-encodes to the same value', () => {
    for (const vector of of('client')) {
        const text = JSON.stringify(vector.json);
        const frame = decodeClientFrame(text);
        assert.deepEqual(
            JSON.parse(encode(frame)),
            vector.json,
            `${vector.name} did not survive the round trip`,
        );
    }
});

test('every server frame the coordinator emits decodes and re-encodes to the same value', () => {
    for (const vector of of('server')) {
        const text = JSON.stringify(vector.json);
        const frame = decodeServerFrame(text);
        assert.deepEqual(
            JSON.parse(encode(frame)),
            vector.json,
            `${vector.name} did not survive the round trip`,
        );
    }
});

test('every frame in the corpus is one this agent knows the name of', () => {
    // The corpus is the whole wire. A frame in it that this agent cannot decode is a frame
    // that would arrive one day and be dropped.
    for (const vector of of('server')) {
        assert.doesNotThrow(
            () => decodeServerFrame(JSON.stringify(vector.json)),
            `${vector.name} is in the wire and not in this agent`,
        );
    }
    for (const vector of of('client')) {
        assert.doesNotThrow(
            () => decodeClientFrame(JSON.stringify(vector.json)),
            `${vector.name} is in the wire and not in this agent`,
        );
    }
});

test('a frame with no payload carries no Data at all', () => {
    for (const name of ['Pong', 'Resync', 'Leave', 'PickFiles']) {
        const vector = named(name);
        assert.deepEqual(vector.json, { Type: name }, `${name} is a bare tag`);
        assert.equal(encode(decodeClientFrame(JSON.stringify(vector.json))), `{"Type":"${name}"}`);
    }
    for (const name of ['Ping', 'Pick']) {
        const vector = named(name);
        assert.deepEqual(vector.json, { Type: name }, `${name} is a bare tag`);
        assert.equal(encode(decodeServerFrame(JSON.stringify(vector.json))), `{"Type":"${name}"}`);
    }
});

test('asking for the file dialog is a bare tag in both directions', () => {
    // The agent owns the dialog, the paths, the hashes and the thumbnails, so there is nothing
    // for either frame to carry. This is the one frame that, unhandled, means nobody can add a
    // video at all.
    assert.deepEqual(decodeServerFrame('{"Type":"Pick"}'), { Type: 'Pick' });
    assert.equal(encode({ Type: 'PickFiles' }), '{"Type":"PickFiles"}');
    assert.ok(!('Data' in (named('Pick').json as object)), 'and it carries no epoch either');
});

test('all five commands arrive, each with its own tag beside the frame tag', () => {
    const commands = of('server').filter(v => v.name.startsWith('Act/'));
    assert.equal(commands.length, 5, 'Play, Pause, Seek, Sync, Stop');
    for (const vector of commands) {
        const frame = decodeServerFrame(JSON.stringify(vector.json));
        assert.equal(frame.Type, 'Act');
        assert.ok(frame.Type === 'Act' && typeof frame.Data.Command === 'string');
        // The room, and not the leader, is the authority: a command carries no epoch.
        assert.ok(!('Epoch' in frame.Data), `${vector.name} must not carry an epoch`);
    }
});

test('a Play command announces the moment it starts', () => {
    const frame = decodeServerFrame(JSON.stringify(named('Act/Play').json));
    assert.ok(frame.Type === 'Act' && frame.Data.Command === 'Play');
    assert.equal(typeof frame.Data.At, 'number');
    assert.ok(Number.isInteger(frame.Data.At), 'a wire time is an integer of milliseconds');
});

test('what a member reports includes their own measurement of their drift', () => {
    const frame = decodeClientFrame(JSON.stringify(named('Report').json));
    assert.ok(frame.Type === 'Report');
    assert.equal(typeof frame.Data.DriftMs, 'number');
    // It is signed, and the sign means something: positive is ahead.
    const ahead = decodeClientFrame(
        '{"Type":"Report","Data":{"RttMs":1,"JitterMs":0,"BufferingEvents":0,"OnBattery":false,"DriftMs":250}}',
    );
    assert.ok(ahead.Type === 'Report' && ahead.Data.DriftMs === 250);
});

test('a member listed in the room carries their drift too', () => {
    const frame = decodeServerFrame(JSON.stringify(named('Welcome').json));
    assert.ok(frame.Type === 'Welcome');
    const member = frame.Data.Snapshot.Members[0];
    assert.ok(member);
    assert.equal(typeof member.DriftMs, 'number');
});

test('the room narrates in a field a member cannot reach', () => {
    const byRoom = decodeServerFrame(JSON.stringify(named('Said/by the room').json));
    assert.ok(byRoom.Type === 'Said');
    assert.equal(byRoom.Data.Line.From, null, 'the room has no member id, and that is the tell');

    const byMember = decodeServerFrame(JSON.stringify(named('Said/by a member').json));
    assert.ok(byMember.Type === 'Said');
    assert.ok(byMember.Data.Line.From !== null);
    assert.equal(byMember.Data.Line.About, null, 'a member says nothing about anybody');

    // The shape pinned by proto's own `narration_names_its_subject_and_a_members_line_does_not`.
    // The corpus happens to carry a narration about nobody, so the named case is spelled out.
    const named3 = decodeServerFrame(
        '{"Type":"Said","Data":{"Line":{"From":null,"Text":"room.memberAbandoned","About":"m-3","At":1767000000000}}}',
    );
    assert.ok(named3.Type === 'Said');
    assert.equal(named3.Data.Line.About, 'm-3');
    assert.equal(named3.Data.Line.From, null);
});

test('an absent member, thumbnail, map or leader is an explicit null', () => {
    const nobody = of('server').find(v => v.name === 'LeaderChanged/nobody') as Vector;
    assert.deepEqual(nobody.json, { Type: 'LeaderChanged', Data: { Leader: null } });
    const first = named('Hello/first arrival').json as { Data: Record<string, unknown> };
    assert.equal(first.Data.Member, null, 'an arrival the room has never seen says so');
    const plain = named('AddEntries/no thumbnail').json as {
        Data: { Entries: Array<Record<string, unknown>> };
    };
    assert.equal(plain.Data.Entries[0]?.Thumbnail, null);
});

test('the enum spellings do not drift', () => {
    const spellings = (prefix: string): string[] =>
        of('piece')
            .filter(v => v.name.startsWith(`${prefix}/`))
            .map(v => v.json as string);
    assert.deepEqual(spellings('Presence'), ['Here', 'Abandoned']);
    assert.deepEqual(spellings('Holding'), [
        'Exact',
        'NeedsAlignment',
        'Aligning',
        'Aligned',
        // Two ways of not holding it. They are on the wire so that the person whose copy was
        // refused is told which, instead of watching their file quietly stop counting.
        'DurationMismatch',
        'AlignmentFailed',
    ]);
    assert.deepEqual(spellings('AttachmentKind'), ['Room', 'Agent']);
    // The one enum that is not PascalCase, and the reason this test exists.
    assert.deepEqual(spellings('LeaderChangeReason'), [
        'initial',
        'left',
        'ineligible',
        'heartbeat-timeout',
        'stalled',
        'better-candidate',
    ]);
});

test('an idle room says so without an entry', () => {
    const idle = of('piece').find(v => v.name === 'Playback/Idle') as Vector;
    assert.deepEqual(idle.json, { State: 'Idle' });
});

test('a holder carries the path of the copy it matched', () => {
    const holder = named('Holder/with a path').json as Record<string, unknown>;
    assert.equal(typeof holder.Path, 'string');
    assert.ok(String(holder.Path).length > 0);
    // Paths travel and are shown in the room. That is deliberate; nothing here hides them.
    const welcome = decodeServerFrame(JSON.stringify(named('Welcome').json));
    assert.ok(welcome.Type === 'Welcome');
    for (const entry of welcome.Data.Snapshot.Details) {
        for (const each of entry.Holders) assert.equal(typeof each.Path, 'string');
    }
});

test('a source map keeps the wire’s own spelling', () => {
    const map = of('piece').find(v => v.name === 'SourceMap/identity') as Vector;
    assert.deepEqual(Object.keys(map.json as object).sort(), ['Offset', 'Scale']);
});

test('ticks cross the wire as plain integers', () => {
    const encoded = encode({
        Type: 'AlignmentSample',
        Data: { Entry: 'e1', LocalStart: localTicks(12_340_000), Features: [0.5, -0.25] },
    });
    assert.equal(encoded, '{"Type":"AlignmentSample","Data":{"Entry":"e1","LocalStart":12340000,"Features":[0.5,-0.25]}}');
    const seek = encode({ Type: 'Seek', Data: { Position: contentTicks(494_000_000) } });
    assert.equal(seek, '{"Type":"Seek","Data":{"Position":494000000}}');
});

test('a frame that is not one is refused with a path, not accepted with a default', () => {
    // A field that may be nobody is read the same whether it arrives as null or not at all:
    // both mean nobody, and the coordinator always sends the null. A *wrong* value is refused.
    const bad: Array<[string, RegExp]> = [
        ['{"Type":"Nonsense"}', /Nonsense/],
        ['{"Type":"Act","Data":{"Command":"Fly"}}', /Command/],
        ['{"Type":"Snapshot"}', /Data/],
        ['not json', /JSON/],
        ['{"Type":"Said","Data":{"Line":{"From":null,"Text":"x","About":7,"At":1}}}', /About/],
        ['{"Type":"MemberChanged","Data":{"Member":{"Id":"m-1"}}}', /Name/],
        ['{"Type":"Act","Data":{"Command":"Seek","Entry":"e1","Position":1.5,"At":2}}', /Position/],
    ];
    for (const [text, matcher] of bad) {
        assert.throws(() => decodeServerFrame(text), matcher, text);
        assert.throws(() => decodeServerFrame(text), ProtocolError, text);
    }
});

test('a snapshot survives the trip whole', () => {
    const welcome = decodeServerFrame(JSON.stringify(named('Welcome').json)) as Extract<
        ServerFrame,
        { Type: 'Welcome' }
    >;
    const snapshot = welcome.Data.Snapshot;
    assert.ok(snapshot.Members.length > 0);
    assert.ok(snapshot.Details.length > 0);
    assert.deepEqual(JSON.parse(encode(welcome)), named('Welcome').json);
});

test('the playback states other than Playing also decode', () => {
    for (const vector of of('piece').filter(v => v.name.startsWith('Playback/'))) {
        const frame: ServerFrame = {
            Type: 'Snapshot',
            Data: {
                Snapshot: {
                    ...(decodeServerFrame(JSON.stringify(named('Welcome').json)) as Extract<
                        ServerFrame,
                        { Type: 'Welcome' }
                    >).Data.Snapshot,
                    Playback: vector.json as never,
                },
            },
        };
        const again = decodeServerFrame(encode(frame));
        assert.ok(again.Type === 'Snapshot');
        assert.deepEqual(again.Data.Snapshot.Playback, vector.json);
    }
});

test('what this agent sends is a frame the wire has a name for', () => {
    // Every ClientFrame this agent constructs anywhere, round-tripped through its own decoder.
    const mine: ClientFrame[] = [
        { Type: 'Hello', Data: { Room: 'tok-9', Member: null, Kind: 'Agent', Name: 'somebody' } },
        { Type: 'Leave' },
        { Type: 'Pong' },
        { Type: 'Resync' },
        { Type: 'PickFiles' },
        { Type: 'TimeRequest', Data: { Sent: 1 } },
        { Type: 'Pause' },
        { Type: 'Resume' },
        { Type: 'Seek', Data: { Position: contentTicks(1) } },
        { Type: 'Buffering', Data: { Entry: 'e1', Position: contentTicks(1) } },
        { Type: 'Ready', Data: { Entry: 'e1', Position: contentTicks(1), IsPlaying: true } },
        { Type: 'Say', Data: { Text: 'hola' } },
    ];
    for (const frame of mine) {
        assert.deepEqual(decodeClientFrame(encode(frame)), frame, frame.Type);
    }
});
