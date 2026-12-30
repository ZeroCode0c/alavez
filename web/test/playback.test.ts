/** Where the room is, which the browser extrapolates and never measures. */

import { describe, expect, it } from 'vitest';
import { clockText, entryOf, isRunning, nowPlaying, positionAt, progressOf } from '../src/room/playback.js';
import { contentTicks, type WireTime } from '../src/wire/ids.js';
import type { Playback } from '../src/wire/types.js';
import { entry, holder, mins, snapshot, what } from './make.js';

const at = 1_767_000_000_000 as WireTime;
const playing: Playback = { State: 'Playing', Entry: what(1), Position: mins(8), At: at };

describe('the position', () => {
    it('is nothing at all when nothing is playing', () => {
        expect(positionAt({ State: 'Idle' }, at)).toBeNull();
        expect(entryOf({ State: 'Idle' })).toBeNull();
        expect(isRunning({ State: 'Idle' })).toBe(false);
    });

    it('moves on from the reference the room last sent', () => {
        expect(positionAt(playing, (at + 60_000) as WireTime)).toBe(mins(9));
    });

    it('stands still where it was held', () => {
        const paused: Playback = { State: 'Paused', Entry: what(1), Position: mins(8) };
        expect(positionAt(paused, (at + 600_000) as WireTime)).toBe(mins(8));
    });

    it('stands still while everybody waits for somebody', () => {
        const waiting: Playback = { State: 'Waiting', Entry: what(1), Position: mins(8) };
        expect(positionAt(waiting, (at + 600_000) as WireTime)).toBe(mins(8));
    });

    it('does not run past the end of the entry', () => {
        expect(positionAt(playing, (at + 10 * 3_600_000) as WireTime, mins(24))).toBe(mins(24));
    });

    it('does not run backwards when this machine\'s clock is behind', () => {
        expect(positionAt(playing, (at - 60_000) as WireTime)).toBe(mins(8));
    });
});

describe('the bar', () => {
    it('is empty, full, or somewhere between', () => {
        expect(progressOf(null, mins(90))).toBe(0);
        expect(progressOf(mins(45), mins(90))).toBe(0.5);
        expect(progressOf(mins(180), mins(90))).toBe(1);
        expect(progressOf(mins(1), contentTicks(0))).toBe(0);
    });
});

describe('the timestamps', () => {
    it('drop the hour when there is not one', () => {
        expect(clockText(contentTicks(0))).toBe('0:00');
        expect(clockText(mins(8))).toBe('8:00');
        expect(clockText(contentTicks(mins(24) + 32 * 1000 * 10_000))).toBe('24:32');
    });

    it('keep it when there is', () => {
        expect(clockText(mins(124))).toBe('2:04:00');
    });

    it('do not go negative', () => {
        expect(clockText(contentTicks(-5_000_000))).toBe('0:00');
    });
});

describe('what the room is on', () => {
    it('is the entry with its details', () => {
        const room = snapshot({ Playback: playing, Details: [entry(1, [holder(1)])] });
        expect(nowPlaying(room)?.entry.Id).toBe(what(1));
    });

    it('is nothing when the details have not arrived', () => {
        expect(nowPlaying(snapshot({ Playback: playing, Details: [] }))).toBeNull();
    });

    it('is nothing when the room is idle', () => {
        expect(nowPlaying(snapshot())).toBeNull();
    });
});
