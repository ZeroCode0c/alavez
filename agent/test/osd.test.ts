/**
 * What somebody watching is told.
 *
 * The rule under all of it: the agent says who is missing and whose copy is whose, and never a
 * colour — colour is the room's job and the room is in the browser. What is asserted here is
 * that nothing is swallowed, including a chat key this catalogue has never seen.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { setLang, t } from '../src/i18n.ts';
import { chatText, holderText, memberText, statusText } from '../src/osd.ts';
import type { ChatLine, EntryInfo, Holder, MemberInfo, RoomSnapshot } from '../src/proto.ts';
import { contentTicks, TICKS_PER_MS } from '../src/ticks.ts';

const member = (over: Partial<MemberInfo> = {}): MemberInfo => ({
    Id: 'm-1',
    Name: 'alguien',
    Presence: 'Here',
    HasAgent: true,
    Score: 118.5,
    RttMs: 28,
    ManualToleranceMs: null,
    Smooth: false,
    ToleranceMs: 213,
    Buffering: false,
    OnBattery: false,
    DriftMs: 0,
    ...over,
});

const holder = (over: Partial<Holder> = {}): Holder => ({
    Member: 'm-1',
    Holding: 'Exact',
    Map: null,
    Path: '/media/films/one.mkv',
    Manual: null,
    ...over,
});

const entry = (over: Partial<EntryInfo> = {}): EntryInfo => ({
    Id: 'e1',
    Title: 'Akira',
    Duration: contentTicks(74_520_000_000),
    QuickHash: 'e19d5212c9812cd6',
    Thumbnail: null,
    AddedBy: 'm-1',
    Alignable: true,
    Holders: [holder()],
    ...over,
});

test('each way of holding a copy is said in words', () => {
    setLang('en');
    assert.equal(holderText(holder({ Holding: 'Exact' })), t('source.exact'));
    assert.equal(holderText(holder({ Holding: 'NeedsAlignment' })), t('source.needsAlignment'));
    assert.equal(holderText(holder({ Holding: 'Aligning' })), t('source.aligning'));
    const aligned = holderText(
        holder({ Holding: 'Aligned', Map: { Scale: 25 / 23.976, Offset: contentTicks(-32_500_000) } }),
    );
    assert.match(aligned, /-3250/, 'the shift in milliseconds');
    assert.match(aligned, /1\.0427/, 'and the scale');
});

test('a member with mpv closed is not a member who went away', () => {
    setLang('en');
    const closed = memberText(member({ HasAgent: false }), 'm-9', null);
    const away = memberText(member({ Presence: 'Abandoned', HasAgent: false }), 'm-9', null);
    assert.match(closed, /mpv closed/);
    assert.match(away, /away/);
    assert.notEqual(closed, away, 'they are different things and are said differently');
});

test('a member without the entry being played is sitting it out, not broken', () => {
    setLang('en');
    const text = memberText(member({ Id: 'm-2' }), 'm-2', entry());
    assert.match(text, /sitting this one out/);
});

test('you are told that you are you', () => {
    setLang('en');
    assert.match(memberText(member(), 'm-1', null), /· you/);
    assert.ok(!memberText(member(), 'm-9', null).includes('· you'));
});

test('the status says what is playing, who keeps the time and how far off you are', () => {
    setLang('en');
    const snapshot: RoomSnapshot = {
        Room: 'r-1',
        Name: null,
        Members: [member(), member({ Id: 'm-2', Name: 'otro', OnBattery: true })],
        Entries: ['e1'],
        Details: [entry()],
        Leader: { Member: 'm-2', Epoch: 3, Reason: 'better-candidate', Since: 1 },
        Playback: { State: 'Playing', Entry: 'e1', Position: contentTicks(494_000_000), At: 1 },
        Chat: [],
        Now: 2,
    };
    const text = statusText(snapshot, 'm-1', 320);
    assert.match(text, /r-1/, 'an unnamed room is shown by its id, which is all there is');
    assert.match(text, /Akira/);
    assert.match(statusText({ ...snapshot, Name: 'Noche de cine' }, 'm-1', 320), /Noche de cine/);
    assert.match(text, /otro keeps the time/);
    assert.match(text, /on battery/);
    assert.match(text, /320 ms behind/);
    assert.match(statusText(snapshot, 'm-1', -40), /40 ms ahead/);
    assert.ok(!statusText(snapshot, 'm-1', 0).includes('ms'), 'in step is not worth saying');
});

test('no room at all says so instead of drawing an empty one', () => {
    setLang('en');
    assert.equal(statusText(null, null, null), t('status.none'));
});

test('a room with nobody keeping the time says that too', () => {
    setLang('en');
    const snapshot: RoomSnapshot = {
        Room: 'r-1',
        Name: null,
        Members: [],
        Entries: [],
        Details: [],
        Leader: null,
        Playback: { State: 'Idle' },
        Chat: [],
        Now: 1,
    };
    assert.match(statusText(snapshot, null, null), /nobody keeps the time yet/);
    assert.match(statusText(snapshot, null, null), /idle/);
});

const line = (over: Partial<ChatLine> = {}): ChatLine => ({
    From: null,
    Text: 'room.memberLeft',
    About: 'm-1',
    At: 1,
    ...over,
});

test('what the room narrates is read in this language, and names its subject', () => {
    setLang('es');
    assert.equal(chatText(line(), () => 'alguien'), 'alguien se fue');
    setLang('en');
    assert.equal(chatText(line(), () => 'somebody'), 'somebody left');
});

test('a narration about nobody in particular still says what happened', () => {
    setLang('en');
    const text = chatText(line({ Text: 'room.memberAbandoned', About: null }), id => id);
    assert.equal(text, 'went away', 'better an unnamed line than a swallowed one');
});

test('a narration key this catalogue has never seen is shown as it came', () => {
    setLang('en');
    assert.equal(chatText(line({ Text: 'room.somethingNew', About: null }), id => id), 'room.somethingNew');
});

test('something somebody said is shown with their name and not translated', () => {
    setLang('en');
    assert.equal(
        chatText(line({ From: 'm-2', Text: 'me salto ésta', About: null }), id =>
            id === 'm-2' ? 'otro' : id,
        ),
        'otro: me salto ésta',
    );
});

test('a member cannot make the room appear to have said something', () => {
    // The whole reason From and About are separate fields: a line with a From is that person's
    // own text, shown verbatim, however much it looks like one of the room's own keys.
    setLang('en');
    const forged = chatText(
        line({ From: 'm-9', Text: 'room.memberAbandoned', About: null }),
        () => 'impostor',
    );
    assert.equal(forged, 'impostor: room.memberAbandoned');
    assert.ok(!forged.includes('went away'), 'the catalogue was not consulted');
});

test('nothing in any of it is a colour', () => {
    setLang('en');
    const snapshot: RoomSnapshot = {
        Room: 'r-1',
        Name: null,
        Members: [member()],
        Entries: ['e1'],
        Details: [entry()],
        Leader: null,
        Playback: { State: 'Paused', Entry: 'e1', Position: contentTicks(TICKS_PER_MS) },
        Chat: [],
        Now: 1,
    };
    const text = statusText(snapshot, 'm-1', null).toLowerCase();
    for (const colour of ['red', 'yellow', 'green', 'rojo', 'amarillo', 'verde']) {
        assert.ok(!text.includes(colour), `${colour} is the room's business, not the agent's`);
    }
});

test('the playlist is numbered, because the way to offer a copy is by its number', () => {
    // Found by running the real thing: `give <n> <path>` is how a member offers a copy of
    // somebody else's film, and `status` was the only view of the room an agent has -- and it
    // never showed the playlist, so there was no way to learn which number to give.
    setLang('en');
    const snapshot: RoomSnapshot = {
        Room: 'r-1',
        Name: null,
        Members: [member(), member({ Id: 'm-2', Name: 'otro' })],
        Entries: ['e1', 'e2'],
        Details: [
            entry(),
            entry({
                Id: 'e2',
                Title: 'Nostalgia',
                Duration: contentTicks(125 * 60 * 1000 * TICKS_PER_MS),
                // Somebody else has it and this member does not.
                Holders: [holder({ Member: 'm-2' })],
            }),
        ],
        Leader: null,
        Playback: { State: 'Playing', Entry: 'e2', Position: contentTicks(0), At: 1 },
        Chat: [],
        Now: 2,
    };
    const lines = statusText(snapshot, 'm-1', null).split('\n');

    const akira = lines.find(l => l.includes('Akira') && /^\s*1\./.test(l));
    assert.ok(akira, 'the first entry is listed');
    assert.match(akira, /^\s*1\./, 'by the number `give` wants');
    assert.match(akira, /2:04:12/, 'with its length said the way a person says one');
    assert.match(akira, /1\/2 have it/, 'and how many of the room can watch it');
    assert.match(akira, /same copy/, 'and where this member stands with it');

    // The playback line names the entry too, so the numbered one is the one being looked for.
    const nostalgia = lines.find(l => l.includes('Nostalgia') && /^\s*2\./.test(l));
    assert.ok(nostalgia, 'and so is the second');
    assert.match(nostalgia, /^\s*2\.>/, 'the one being played is marked');
    assert.match(nostalgia, /2:05:00/);
    assert.match(nostalgia, /you do not have this one/, 'said plainly rather than left blank');
});

test('a copy the room refused does not count among those who have it', () => {
    setLang('en');
    const snapshot: RoomSnapshot = {
        Room: 'r-1',
        Name: null,
        Members: [member(), member({ Id: 'm-2', Name: 'otro' })],
        Entries: ['e1'],
        Details: [
            entry({
                Holders: [holder(), holder({ Member: 'm-2', Holding: 'DurationMismatch', Map: null })],
            }),
        ],
        Leader: null,
        Playback: { State: 'Idle' },
        Chat: [],
        Now: 2,
    };
    const akira = statusText(snapshot, 'm-1', null)
        .split('\n')
        .find(l => l.includes('Akira'));
    assert.match(
        akira ?? '',
        /1\/2 have it/,
        'the refused copy is listed on the entry but is not somebody who can watch it',
    );
});
