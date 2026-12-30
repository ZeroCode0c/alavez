/**
 * The colour rule, case by case.
 *
 * The rule has been got wrong once already, and the way it goes wrong is always the same: by
 * counting holders instead of asking whose problem it is. So there is a test per case, and the
 * one that matters most is the last: **a file only you have is yellow, not red.**
 */

import { describe, expect, it } from 'vitest';
import { describeAvailability, matchedCopy, OUTLINE } from '../src/room/availability.js';
import { entry, holder, member, who } from './make.js';

const four = [member(1), member(2), member(3), member(4)];

describe('whose problem an entry is', () => {
    it('is nobody\'s when everybody has it: green', () => {
        const a = describeAvailability(entry(1, [holder(1), holder(2), holder(3), holder(4)]), four, who(1));
        expect(a.whose).toBe('nobody');
        expect(a.outline).toBe('green');
        expect(a.held).toBe(4);
        expect(a.missing).toHaveLength(0);
        expect(a.headline).toEqual({ key: 'availability.everyone', params: { count: 4 } });
    });

    it('is yours when you are the one missing it: red', () => {
        const a = describeAvailability(entry(1, [holder(2), holder(3), holder(4)]), four, who(1));
        expect(a.whose).toBe('you');
        expect(a.outline).toBe('red');
        expect(a.youHold).toBe(false);
        expect(a.headline).toEqual({ key: 'availability.missingYou' });
        expect(a.note).toEqual({ key: 'availability.othersHaveIt', params: { count: 3 } });
    });

    it('is somebody else\'s when they are missing it: yellow', () => {
        const a = describeAvailability(entry(1, [holder(1), holder(2), holder(3)]), four, who(1));
        expect(a.whose).toBe('them');
        expect(a.outline).toBe('yellow');
        expect(a.missing.map((m) => m.Id)).toEqual([who(4)]);
        expect(a.headline).toEqual({ key: 'availability.some', params: { have: 3, total: 4 } });
        expect(a.note).toEqual({ key: 'availability.missing', params: { names: 'Member 4' } });
    });

    it('is yellow, NOT red, when only you have it', () => {
        // Nothing is wrong on your side, so nothing is urgent for you. Counting holders would
        // make this red; asking whose problem it is makes it yellow.
        const a = describeAvailability(entry(1, [holder(1)]), four, who(1));
        expect(a.whose).toBe('them');
        expect(a.outline).toBe('yellow');
        expect(a.onlyYou).toBe(true);
        expect(a.held).toBe(1);
        expect(a.headline).toEqual({ key: 'availability.onlyYou' });
        expect(a.note).toEqual({ key: 'availability.missingOthers', params: { count: 3 } });
    });

    it('is red when nobody at all has it, because you are among the nobody', () => {
        const a = describeAvailability(entry(1, []), four, who(1));
        expect(a.outline).toBe('red');
        expect(a.note).toEqual({ key: 'availability.nobodyHasIt' });
    });

    it('is green when you are alone in the room and you have it', () => {
        const a = describeAvailability(entry(1, [holder(1)]), [member(1)], who(1));
        expect(a.whose).toBe('nobody');
        expect(a.outline).toBe('green');
    });

    it('is red before Welcome has said who you are', () => {
        // Nothing can be shown to be yours yet, and an entry you cannot be shown to hold is
        // not one you can play.
        expect(describeAvailability(entry(1, [holder(1)]), four, null).outline).toBe('red');
    });
});

describe('the same snapshot colours differently for different people', () => {
    const shared = entry(1, [holder(2), holder(3), holder(4)]);

    it('is red for the one who is missing it and yellow for everybody else', () => {
        expect(describeAvailability(shared, four, who(1)).outline).toBe('red');
        expect(describeAvailability(shared, four, who(2)).outline).toBe('yellow');
        expect(describeAvailability(shared, four, who(3)).outline).toBe('yellow');
    });
});

describe('an unreachable member still counts', () => {
    const away = [member(1), member(2, { Presence: 'Abandoned', HasAgent: false })];

    it('keeps an entry they are missing yellow rather than turning it green', () => {
        // They keep their place and their copies for as long as the room lasts, so a copy
        // they are missing is no more your problem when their wifi drops.
        const a = describeAvailability(entry(1, [holder(1)]), away, who(1));
        expect(a.outline).toBe('yellow');
        expect(a.total).toBe(2);
    });

    it('keeps an entry everybody has green', () => {
        expect(describeAvailability(entry(1, [holder(1), holder(2)]), away, who(1)).outline).toBe('green');
    });
});

describe('a holder who has left the room', () => {
    it('does not count towards everybody having it', () => {
        // The roster decides who "everybody" is: a holder who is no longer a member cannot
        // make an entry green.
        const stale = entry(1, [holder(1), holder(9)]);
        const a = describeAvailability(stale, [member(1), member(2)], who(1));
        expect(a.whose).toBe('them');
        expect(a.held).toBe(1);
    });
});

describe('the dashed outline', () => {
    it('is solid when every copy is the same rip', () => {
        expect(describeAvailability(entry(1, [holder(1), holder(2)]), four, who(1)).dashed).toBe(false);
    });

    it('is dashed when a copy somewhere is a different rip', () => {
        const a = describeAvailability(entry(1, [holder(1), holder(2, 'Aligned')]), four, who(1));
        expect(a.dashed).toBe(true);
        expect(a.pending).toBe(0);
    });

    it('says so in words when everybody has it and a copy was lined up by audio', () => {
        const pair = [member(1), member(2)];
        const a = describeAvailability(entry(1, [holder(1), holder(2, 'Aligned')]), pair, who(1));
        expect(a.outline).toBe('green');
        expect(a.dashed).toBe(true);
        expect(a.note).toEqual({ key: 'availability.aligned' });
    });

    it('counts the copies that are not lined up yet', () => {
        const a = describeAvailability(
            entry(1, [holder(1), holder(2, 'Aligning'), holder(3, 'NeedsAlignment'), holder(4)]),
            four,
            who(1),
        );
        expect(a.pending).toBe(2);
        expect(a.note).toEqual({ key: 'availability.toAlign', params: { count: 2 } });
    });
});

describe('the colours themselves', () => {
    it('are the three in PHILOSOPHY.md and no others', () => {
        expect(OUTLINE).toEqual({ you: 'red', them: 'yellow', nobody: 'green' });
    });
});

describe('the copy you matched', () => {
    it('is the path on your own disk, from your own holder', () => {
        const copy = matchedCopy(entry(1, [holder(1), holder(2)]), who(2));
        expect(copy.path).toBe('/media/library/2/copy.mkv');
        expect(copy.holding).toBe('Exact');
    });

    it('is nothing when you do not have the entry', () => {
        expect(matchedCopy(entry(1, [holder(2)]), who(1)).path).toBeNull();
    });
});

describe('a copy the room refused', () => {
    const refused = (holding: 'DurationMismatch' | 'AlignmentFailed') =>
        entry(1, [holder(1), { ...holder(2), Holding: holding }]);

    it('is listed, so the person can be told why their file was not taken', () => {
        // It used to vanish from Holders entirely, which told them nothing at all.
        expect(refused('DurationMismatch').Holders).toHaveLength(2);
        expect(matchedCopy(refused('DurationMismatch'), who(2)).holding).toBe('DurationMismatch');
        expect(matchedCopy(refused('DurationMismatch'), who(2)).path).not.toBeNull();
    });

    it('does not count as having it, however it is listed', () => {
        for (const holding of ['DurationMismatch', 'AlignmentFailed'] as const) {
            const seen = describeAvailability(
                refused(holding),
                [member(1), member(2)],
                who(1),
            );
            expect(seen.whose, holding).toBe('them');
            expect(OUTLINE[seen.whose], holding).toBe('yellow');
        }
    });

    it('is red for the person whose own copy was refused', () => {
        const seen = describeAvailability(
            refused('AlignmentFailed'),
            [member(1), member(2)],
            who(2),
        );
        expect(seen.whose).toBe('you');
        expect(OUTLINE[seen.whose]).toBe('red');
    });

    it('does not make the outline dashed, because it is not pending anything', () => {
        expect(describeAvailability(refused('AlignmentFailed'), [member(1)], who(1)).dashed).toBe(
            false,
        );
    });
});
