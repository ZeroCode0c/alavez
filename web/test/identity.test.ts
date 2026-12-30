/**
 * Who you are, which is a cookie scoped to its room.
 *
 * A `MemberId` means something only inside the room that minted it. Honouring one from
 * somewhere else would be the single way a room could lie about who is in it, so the test for
 * that case is the point of this file.
 */

import { describe, expect, it } from 'vitest';
import {
    COOKIE,
    forgetMember,
    recallMember,
    rememberMember,
    roomPath,
    tokenFromPath,
    type CookieJar,
} from '../src/room/identity.js';
import type { MemberId, RoomToken } from '../src/wire/ids.js';

/** A jar that keeps what it is given, and nothing about paths: the browser does that part. */
const jarWith = (initial = ''): CookieJar & { written: string[] } => {
    let value = initial;
    const written: string[] = [];
    return {
        written,
        read: () => value,
        write: (cookie) => {
            written.push(cookie);
            const [pair = ''] = cookie.split(';');
            const expired = /Max-Age=0(\b|;|$)/.test(cookie);
            value = expired ? '' : pair;
        },
    };
};

const tonight = 'tok-tonight' as RoomToken;
const lastNight = 'tok-last-night' as RoomToken;
const me = 'm-4' as MemberId;

describe('keeping an identity', () => {
    it('hands it back in the room that minted it', () => {
        const jar = jarWith();
        rememberMember(jar, tonight, me);
        expect(recallMember(jar, tonight)).toBe(me);
    });

    it('scopes the cookie to the room\'s own path', () => {
        const jar = jarWith();
        rememberMember(jar, tonight, me);
        expect(jar.written[0]).toContain(`Path=${roomPath(tonight)}`);
        expect(jar.written[0]).toContain('SameSite=Strict');
        expect(jar.written[0]?.startsWith(`${COOKIE}=`)).toBe(true);
    });

    it('does not honour last night\'s identity in tonight\'s room', () => {
        // The browser would not normally offer it, because the path differs. The value carries
        // the token as well, so even if it were offered it is refused: inheriting a stranger's
        // place is the one way a room could lie about who is in it.
        const jar = jarWith();
        rememberMember(jar, lastNight, me);
        expect(recallMember(jar, lastNight)).toBe(me);
        expect(recallMember(jar, tonight)).toBeNull();
    });

    it('has nothing to hand back when nothing was kept', () => {
        expect(recallMember(jarWith(), tonight)).toBeNull();
        expect(recallMember(jarWith('other=thing'), tonight)).toBeNull();
        expect(recallMember(jarWith(`${COOKIE}=nonsense`), tonight)).toBeNull();
        expect(recallMember(jarWith(`${COOKIE}=${tonight}:`), tonight)).toBeNull();
    });

    it('lets go of it when the room says it has never heard of you', () => {
        const jar = jarWith();
        rememberMember(jar, tonight, me);
        forgetMember(jar, tonight);
        expect(recallMember(jar, tonight)).toBeNull();
    });

    it('survives a token or an id that needs escaping', () => {
        const awkward = 'tok a/b;c' as RoomToken;
        const jar = jarWith();
        rememberMember(jar, awkward, 'm;7' as MemberId);
        expect(recallMember(jar, awkward)).toBe('m;7');
        expect(recallMember(jar, 'tok a/b' as RoomToken)).toBeNull();
    });

    it('finds its own cookie among others', () => {
        const jar = jarWith(`lang=es; ${COOKIE}=${tonight}:${me}; theme=dark`);
        expect(recallMember(jar, tonight)).toBe(me);
    });
});

describe('which room a page is', () => {
    it('is read off the address, because a room is a link', () => {
        expect(tokenFromPath('/n/4k7m2')).toBe('4k7m2');
        expect(tokenFromPath('/n/4k7m2/')).toBe('4k7m2');
        expect(tokenFromPath('/n/a%20b')).toBe('a b');
    });

    it('is nothing when the page is not a room', () => {
        expect(tokenFromPath('/')).toBeNull();
        expect(tokenFromPath('/n/')).toBeNull();
        expect(tokenFromPath('/n/a/b')).toBeNull();
        expect(tokenFromPath('/rooms/4k7m2')).toBeNull();
    });
});
