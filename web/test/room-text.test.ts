/**
 * The words beside the colours.
 *
 * Colour never carries the meaning alone, so the words are part of the rule rather than
 * decoration, and they are derived in pure functions that can be checked without a browser.
 *
 * The one with teeth in it is `readLine`: a line somebody typed is **never** looked up in the
 * catalogue, so nobody can type `room.memberLeft` and have the room appear to say it.
 */

import { describe, expect, it } from 'vitest';
import { stateOf } from '../src/ui/Members.js';
import { yourPlayer } from '../src/ui/NowPlaying.js';
import { readLine } from '../src/ui/Chat.js';
import { CHIPS, chipFor, initialOf } from '../src/ui/people.js';
import { speakerFor } from '../src/i18n/index.js';
import type { MemberInfo } from '../src/wire/types.js';
import type { WireTime } from '../src/wire/ids.js';
import { entry, holder, member, snapshot, who } from './make.js';

const en = speakerFor('en');

describe('what a member is up to', () => {
    const playing = entry(1, [holder(1), holder(2, 'Aligning')]);

    it('is unreachable first, whatever else is true of them', () => {
        const away = member(1, { Presence: 'Abandoned', HasAgent: false });
        expect(stateOf(away, snapshot({ Members: [away] }), playing).key).toBe('member.abandoned');
    });

    it('is keeping the time when the room follows them', () => {
        const room = snapshot({
            Leader: { Member: who(1), Epoch: 1, Reason: 'initial', Since: 0 as WireTime },
        });
        expect(stateOf(member(1), room, playing).key).toBe('member.reference');
    });

    it('says mpv is closed, which is not the same as unreachable', () => {
        // Both middle cells of the table in §8.3 are normal, and the room says which is which.
        const shut = member(3, { HasAgent: false });
        expect(stateOf(shut, snapshot(), playing).key).toBe('member.mpvClosed');
    });

    it('says they are sitting this one out when they do not have it', () => {
        expect(stateOf(member(3), snapshot(), playing).key).toBe('member.sittingOut');
    });

    it('says their copy is being lined up', () => {
        expect(stateOf(member(2), snapshot(), playing).key).toBe('member.aligning');
    });

    it('says they are in step when they are', () => {
        expect(stateOf(member(1), snapshot(), playing).key).toBe('member.synced');
    });

    it('says only that they are here when nothing is playing', () => {
        expect(stateOf(member(1), snapshot(), null).key).toBe('member.here');
    });
});

describe('a line of chat', () => {
    const members = [member(1), member(2)];

    it('is shown as the person typed it', () => {
        const read = readLine({ From: who(2), Text: 'two minutes', At: 0 as WireTime }, members, who(1), en);
        expect(read).toEqual({ who: 'Member 2', text: 'two minutes', fromRoom: false });
    });

    it('marks your own line as yours', () => {
        const read = readLine({ From: who(1), Text: 'hi', At: 0 as WireTime }, members, who(1), en);
        expect(read.who).toBe('Member 1 · you');
    });

    it('reads the room\'s own narration out of the catalogue', () => {
        const read = readLine({ From: null, Text: 'room.memberLeft', At: 0 as WireTime }, members, who(1), en);
        expect(read.fromRoom).toBe(true);
        expect(read.text).toBe('Somebody left the room');
    });

    it('does not let a member forge the room\'s narration', () => {
        // The same text, typed by somebody. It stays text.
        const read = readLine({ From: who(2), Text: 'room.memberLeft', At: 0 as WireTime }, members, who(1), en);
        expect(read.fromRoom).toBe(false);
        expect(read.text).toBe('room.memberLeft');
    });

    it('still shows a line from somebody the roster has lost', () => {
        const read = readLine({ From: who(9), Text: 'still here', At: 0 as WireTime }, members, who(1), en);
        expect(read.who).toBe('m-9');
        expect(read.text).toBe('still here');
    });
});

describe('telling people apart', () => {
    it('gives everybody the same square in everybody\'s browser', () => {
        expect(chipFor(who(3))).toBe(chipFor(who(3)));
        expect(CHIPS).toContain(chipFor(who(3)));
        expect(chipFor(null)).toBe(CHIPS[0]);
    });

    it('takes the first letter of whatever they called themselves', () => {
        expect(initialOf('Pilar')).toBe('P');
        expect(initialOf('  ángel ')).toBe('Á');
        expect(initialOf('')).toBe('?');
        expect(initialOf('🎬 someone')).toBe('🎬');
    });
});


describe('what the room says about your own drift', () => {
    const playing = entry(1, [holder(1)]);
    const snap = (over: Partial<MemberInfo>) => {
        const me = member(1, over);
        return { me, snapshot: snapshot({ Members: [me] }) };
    };

    it('says nothing while you are inside your own tolerance', () => {
        const { me } = snap({ DriftMs: 8, ToleranceMs: 40 });
        expect(yourPlayer(playing, me, true, en).text).toBe(en.t('now.mpv'));
    });

    it('says how far ahead you are once you are outside it', () => {
        const { me } = snap({ DriftMs: 120, ToleranceMs: 40 });
        expect(yourPlayer(playing, me, true, en).text).toBe(
            en.t('now.driftAhead', { ms: '120' }),
        );
    });

    it('says how far behind, without a minus sign', () => {
        const { me } = snap({ DriftMs: -120, ToleranceMs: 40 });
        const text = yourPlayer(playing, me, true, en).text;
        expect(text).toBe(en.t('now.driftBehind', { ms: '120' }));
        expect(text).not.toContain('-');
    });

    it('says nothing about drift when nothing is playing', () => {
        const { me } = snap({ DriftMs: 9_000, ToleranceMs: 40 });
        expect(yourPlayer(playing, me, false, en).text).toBe(en.t('now.mpv'));
    });

    it('still puts a closed player before any number', () => {
        const { me } = snap({ DriftMs: 9_000, ToleranceMs: 40, HasAgent: false });
        expect(yourPlayer(playing, me, true, en).text).toBe(en.t('member.mpvClosed'));
    });
});
