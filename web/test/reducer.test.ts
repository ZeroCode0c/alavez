/**
 * Snapshot in, room out.
 *
 * The thing worth guarding here is that coming back can never produce a second you: the fork
 * this project replaces showed one person twice, and it did it by treating a socket as a
 * person. The reducer replaces a member in place, by id, always.
 */

import { describe, expect, it } from 'vitest';
import { CHAT_KEPT, EMPTY_ROOM, memberOf, playlistOf, reduce, reduceAll } from '../src/room/reducer.js';
import { contentTicks, type WireTime } from '../src/wire/ids.js';
import type { ServerFrame } from '../src/wire/frames.js';
import { entry, holder, member, mins, snapshot, what, who } from './make.js';

const welcome = (over = {}): ServerFrame => ({
    Type: 'Welcome',
    Data: { Member: who(1), Attachment: 1, Snapshot: snapshot(over) },
});

const here = () => reduce(EMPTY_ROOM, welcome());

describe('arriving', () => {
    it('is told who you are, and keeps it', () => {
        const state = here();
        expect(state.me).toBe(who(1));
        expect(state.attachment).toBe(1);
        expect(state.snapshot?.Members).toHaveLength(2);
    });

    it('clears whatever the coordinator last refused', () => {
        const refused = reduce(here(), { Type: 'Rejected', Data: { Reason: 'TooFast' } });
        expect(refused.rejection).toBe('TooFast');
        expect(reduce(refused, welcome()).rejection).toBeNull();
    });

    it('ignores anything incremental that arrives before the first snapshot', () => {
        const early = reduce(EMPTY_ROOM, { Type: 'MemberChanged', Data: { Member: member(9) } });
        expect(early).toEqual(EMPTY_ROOM);
    });
});

describe('a member changing', () => {
    it('replaces them in place and never adds a second one', () => {
        const renamed = { ...member(2), Name: 'Pilar' };
        const state = reduce(here(), { Type: 'MemberChanged', Data: { Member: renamed } });
        expect(state.snapshot?.Members).toHaveLength(2);
        expect(state.snapshot?.Members[1]?.Name).toBe('Pilar');
    });

    it('survives the same change arriving several times', () => {
        // Reconnection is idempotent on the wire, so it has to be idempotent here too.
        const change: ServerFrame = { Type: 'MemberChanged', Data: { Member: member(2) } };
        const once = reduce(here(), change);
        expect(reduceAll(once, [change, change, change])).toEqual(once);
    });

    it('keeps the roster order when somebody comes back', () => {
        const away = { ...member(1), Presence: 'Abandoned' as const };
        const state = reduceAll(here(), [
            { Type: 'MemberChanged', Data: { Member: away } },
            { Type: 'MemberChanged', Data: { Member: member(1) } },
        ]);
        expect(state.snapshot?.Members.map((m) => m.Id)).toEqual([who(1), who(2)]);
    });

    it('adds somebody the room had not mentioned before', () => {
        const state = reduce(here(), { Type: 'MemberChanged', Data: { Member: member(3) } });
        expect(state.snapshot?.Members.map((m) => m.Id)).toEqual([who(1), who(2), who(3)]);
    });

    it('takes them off the list when they are gone', () => {
        const state = reduce(here(), { Type: 'MemberGone', Data: { Member: who(2) } });
        expect(state.snapshot?.Members.map((m) => m.Id)).toEqual([who(1)]);
    });
});

describe('the playlist', () => {
    it('is replaced whole when it changes', () => {
        const state = reduce(here(), {
            Type: 'PlaylistChanged',
            Data: { Entries: [what(2), what(1)], Details: [entry(2, []), entry(1, [holder(1)])] },
        });
        expect(state.snapshot?.Entries).toEqual([what(2), what(1)]);
        expect(playlistOf(state.snapshot!).map((e) => e.Id)).toEqual([what(2), what(1)]);
    });

    it('skips an id whose details have not arrived yet', () => {
        const half = snapshot({ Entries: [what(1), what(7)] });
        expect(playlistOf(half).map((e) => e.Id)).toEqual([what(1)]);
    });

    it('takes one entry\'s change without touching the order', () => {
        const state = reduce(here(), {
            Type: 'EntryChanged',
            Data: { Entry: entry(1, [holder(1)], { Title: 'Renamed' }) },
        });
        expect(state.snapshot?.Details[0]?.Title).toBe('Renamed');
        expect(state.snapshot?.Entries).toEqual([what(1)]);
    });
});

describe('where you stand with an entry', () => {
    it('replaces your own holder rather than adding another', () => {
        const state = reduce(here(), {
            Type: 'SourceStatus',
            Data: { Entry: what(1), Holder: { ...holder(1, 'Aligned'), Path: '/elsewhere/copy.mkv' } },
        });
        const holders = state.snapshot?.Details[0]?.Holders ?? [];
        expect(holders).toHaveLength(2);
        expect(holders[0]?.Holding).toBe('Aligned');
        expect(holders[0]?.Path).toBe('/elsewhere/copy.mkv');
    });

    it('adds a holder the entry did not have', () => {
        const state = reduce(here(), {
            Type: 'SourceStatus',
            Data: { Entry: what(1), Holder: holder(3) },
        });
        expect(state.snapshot?.Details[0]?.Holders).toHaveLength(3);
    });

    it('ignores a status for an entry that is not there', () => {
        const state = reduce(here(), {
            Type: 'SourceStatus',
            Data: { Entry: what(9), Holder: holder(1) },
        });
        expect(state.snapshot?.Details).toEqual(here().snapshot?.Details);
    });
});

describe('what the room tells the players to do', () => {
    const at = 1_767_000_000_000 as WireTime;

    it('starts playing', () => {
        const state = reduce(here(), {
            Type: 'Act',
            Data: { Command: 'Play', Entry: what(1), Position: contentTicks(0), At: at },
        });
        expect(state.snapshot?.Playback).toEqual({
            State: 'Playing',
            Entry: what(1),
            Position: 0,
            At: at,
        });
    });

    it('holds everybody where they are', () => {
        const state = reduceAll(here(), [
            { Type: 'Act', Data: { Command: 'Play', Entry: what(1), Position: contentTicks(0), At: at } },
            { Type: 'Act', Data: { Command: 'Pause', Entry: what(1), Position: mins(3) } },
        ]);
        expect(state.snapshot?.Playback).toEqual({ State: 'Paused', Entry: what(1), Position: mins(3) });
    });

    it('does not start a paused room playing because somebody moved the position', () => {
        const state = reduceAll(here(), [
            { Type: 'Act', Data: { Command: 'Pause', Entry: what(1), Position: mins(3) } },
            { Type: 'Act', Data: { Command: 'Seek', Entry: what(1), Position: mins(9), At: at } },
        ]);
        expect(state.snapshot?.Playback).toEqual({ State: 'Paused', Entry: what(1), Position: mins(9) });
    });

    it('moves a running room and keeps it running', () => {
        const state = reduceAll(here(), [
            { Type: 'Act', Data: { Command: 'Play', Entry: what(1), Position: contentTicks(0), At: at } },
            { Type: 'Act', Data: { Command: 'Seek', Entry: what(1), Position: mins(9), At: at + 10 } },
        ]);
        expect(state.snapshot?.Playback).toEqual({
            State: 'Playing',
            Entry: what(1),
            Position: mins(9),
            At: at + 10,
        });
    });

    it('takes a fresh reference without rescheduling anything', () => {
        const state = reduceAll(here(), [
            { Type: 'Act', Data: { Command: 'Play', Entry: what(1), Position: contentTicks(0), At: at } },
            { Type: 'Act', Data: { Command: 'Sync', Entry: what(1), Position: mins(1), At: at + 60_000 } },
        ]);
        expect(state.snapshot?.Playback).toEqual({
            State: 'Playing',
            Entry: what(1),
            Position: mins(1),
            At: at + 60_000,
        });
    });

    it('ignores a Sync for an entry the room is not on', () => {
        const state = reduceAll(here(), [
            { Type: 'Act', Data: { Command: 'Play', Entry: what(1), Position: contentTicks(0), At: at } },
            { Type: 'Act', Data: { Command: 'Sync', Entry: what(9), Position: mins(1), At: at } },
        ]);
        expect(state.snapshot?.Playback).toMatchObject({ Entry: what(1), Position: 0 });
    });

    it('puts the player away', () => {
        const state = reduce(here(), { Type: 'Act', Data: { Command: 'Stop' } });
        expect(state.snapshot?.Playback).toEqual({ State: 'Idle' });
    });
});

describe('the chat', () => {
    it('keeps what was said, in order', () => {
        const state = reduceAll(here(), [
            { Type: 'Said', Data: { Line: { From: who(1), Text: 'one', At: 1 as WireTime } } },
            { Type: 'Said', Data: { Line: { From: null, Text: 'room.memberLeft', At: 2 as WireTime } } },
        ]);
        expect(state.snapshot?.Chat.map((l) => l.Text)).toEqual(['one', 'room.memberLeft']);
    });

    it('keeps no more than the coordinator does', () => {
        const many: ServerFrame[] = Array.from({ length: CHAT_KEPT + 40 }, (_unused, i) => ({
            Type: 'Said',
            Data: { Line: { From: who(1), Text: String(i), At: i as WireTime } },
        }));
        const state = reduceAll(here(), many);
        expect(state.snapshot?.Chat).toHaveLength(CHAT_KEPT);
        expect(state.snapshot?.Chat[0]?.Text).toBe('40');
    });
});

describe('the whole truth arriving again', () => {
    it('replaces whatever the incremental frames had built', () => {
        const drifted = reduce(here(), { Type: 'MemberGone', Data: { Member: who(2) } });
        const fresh = reduce(drifted, { Type: 'Snapshot', Data: { Snapshot: snapshot() } });
        expect(fresh.snapshot?.Members).toHaveLength(2);
        expect(fresh.me).toBe(who(1));
    });

    it('leaves liveness and the clock alone', () => {
        const state = here();
        expect(reduce(state, { Type: 'Ping' })).toBe(state);
        expect(
            reduce(state, {
                Type: 'TimeReply',
                Data: { Sent: 1 as WireTime, Received: 2 as WireTime, Replied: 3 as WireTime },
            }),
        ).toBe(state);
    });
});

describe('looking somebody up', () => {
    it('finds them, or says nobody', () => {
        const state = here();
        expect(memberOf(state.snapshot!, who(2))?.Name).toBe('Member 2');
        expect(memberOf(state.snapshot!, who(9))).toBeNull();
        expect(memberOf(state.snapshot!, null)).toBeNull();
    });
});

describe('what your own agent tells you', () => {
    it('is kept for you and shown, because the OSD is not where you are looking', () => {
        // The agent used to say everything on mpv's OSD and on its own terminal — the two
        // places somebody who just pressed a button in the room is not looking.
        const state = reduce(EMPTY_ROOM, {
            Type: 'Noticed',
            Data: { Text: 'no file dialog on this desktop' },
        });
        expect(state.notice).toBe('no file dialog on this desktop');
    });

    it('is replaced by the next one, because it answers the last thing you did', () => {
        const first = reduce(EMPTY_ROOM, { Type: 'Noticed', Data: { Text: 'first' } });
        const second = reduce(first, { Type: 'Noticed', Data: { Text: 'second' } });
        expect(second.notice).toBe('second');
    });
});
