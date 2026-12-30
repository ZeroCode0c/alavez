/**
 * Who you are, which is a cookie and nothing else.
 *
 * A `MemberId` means something only inside the room that minted it, so the cookie is scoped to
 * that room's path: the browser hands back `/n/<token>`'s cookie and no other. The value
 * carries the token as well, so even a cookie that becomes visible at a wider path is refused
 * for a room it was not minted in — inheriting a stranger's place is the one way a room could
 * lie about who is in it (`docs/coordinator.md` §8.5.2).
 *
 * Which is why a new room asks who you are and a reload never does.
 */

import type { MemberId, RoomToken } from '../wire/ids.js';

/** Where the cookies live. A parameter so the rule can be tested without a browser. */
export interface CookieJar {
    /** Every cookie visible at the current path, as `document.cookie` spells it. */
    read(): string;
    /** Sets one, as `document.cookie` takes it. */
    write(cookie: string): void;
}

/** The only cookie this room sets. */
export const COOKIE = 'alavez.member';

/**
 * How long an identity outlives the tab.
 *
 * Longer than the twenty minutes an abandoned room is kept, because a room somebody else kept
 * alive can be rejoined much later and coming back should cost nothing. The coordinator
 * decides whether the id is still good; this is only how long the browser offers it.
 */
export const COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

/** Where a room lives. The invite link is this and nothing more. */
export const roomPath = (token: RoomToken): string => `/n/${encodeURIComponent(token)}`;

/** The browser's own jar. */
export const documentJar: CookieJar = {
    read: () => (typeof document === 'undefined' ? '' : document.cookie),
    write: (cookie) => {
        if (typeof document !== 'undefined') document.cookie = cookie;
    },
};

const valueOf = (jar: CookieJar, name: string): string | null => {
    for (const part of jar.read().split(';')) {
        const at = part.indexOf('=');
        if (at === -1) continue;
        if (part.slice(0, at).trim() !== name) continue;
        return part.slice(at + 1).trim();
    }
    return null;
};

/**
 * The id this browser kept for this room, if it kept one.
 *
 * Returns `null` for a cookie minted in another room, which is what makes last night's
 * identity not yours tonight.
 */
export const recallMember = (jar: CookieJar, token: RoomToken): MemberId | null => {
    const raw = valueOf(jar, COOKIE);
    if (raw === null) return null;
    const at = raw.indexOf(':');
    if (at === -1) return null;
    let forRoom: string;
    let id: string;
    try {
        forRoom = decodeURIComponent(raw.slice(0, at));
        id = decodeURIComponent(raw.slice(at + 1));
    } catch {
        return null;
    }
    if (forRoom !== token || id === '') return null;
    return id as MemberId;
};

/** Keeps the id the coordinator gave you, for this room only. */
export const rememberMember = (jar: CookieJar, token: RoomToken, member: MemberId): void => {
    const value = `${encodeURIComponent(token)}:${encodeURIComponent(member)}`;
    jar.write(
        `${COOKIE}=${value}; Path=${roomPath(token)}; Max-Age=${COOKIE_MAX_AGE_SECONDS}; SameSite=Strict`,
    );
};

/** Lets go of it: the room says it has never heard of you. */
export const forgetMember = (jar: CookieJar, token: RoomToken): void => {
    jar.write(`${COOKIE}=; Path=${roomPath(token)}; Max-Age=0; SameSite=Strict`);
};

/**
 * The room token this page is for, read from its own address.
 *
 * A room is a link, so the link is where the token is. Nothing else about the page says which
 * room it is, and there is nothing to type.
 */
export const tokenFromPath = (pathname: string): RoomToken | null => {
    const match = /^\/n\/([^/]+)\/?$/.exec(pathname);
    if (match === null) return null;
    const raw = match[1];
    if (raw === undefined || raw === '') return null;
    try {
        return decodeURIComponent(raw) as RoomToken;
    } catch {
        return null;
    }
};
