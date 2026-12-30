/**
 * The invite link, which is the whole of membership.
 *
 * A link carries the coordinator and the room token and nothing else. There is nothing to log
 * in to, so there is nothing to parse but those two, and a link without a token is not a link
 * to a room.
 *
 * **There is one invite link, and this reads it.** For a while there were two: the room hands
 * out `http://host:8347/n/<token>`, with the token in the path, and this only understood
 * `?room=<token>` in the query -- so the link beside the room's "copy" button, the one a
 * person is actually given, was refused by the one piece that needs it most. Both are read
 * now; the path is the one to write down.
 */

export interface RoomLink {
    /** Where the WebSocket is. */
    socketUrl: string;
    /** Where the HTTP endpoints are, for the frame and the feature track. */
    baseUrl: string;
    token: string;
}

/** The token out of a room's own path, `/n/<token>`, if that is what this path is. */
const tokenInPath = (pathname: string): string => {
    const match = /^\/n\/([^/]+)\/?$/.exec(pathname);
    if (match === null) return '';
    const raw = match[1];
    if (raw === undefined) return '';
    try {
        return decodeURIComponent(raw);
    } catch {
        return '';
    }
};

/**
 * Reads an invite link.
 *
 * `http://` and `https://` are accepted and turned into `ws://` and `wss://`, because what a
 * person copies out of a browser is an address, not a scheme they chose.
 */
export function parseRoomLink(input: string): RoomLink {
    let url: URL;
    try {
        url = new URL(input.trim());
    } catch {
        throw new Error(`${input} is not a URL`);
    }
    const secure = url.protocol === 'wss:' || url.protocol === 'https:';
    if (!['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol)) {
        throw new Error(`${input} is not a room link: ${url.protocol} is not one of ws, wss, http, https`);
    }
    // The query first, because a link written by hand says what it means; the path is the
    // room's own address, which is what a person is given.
    const token = url.searchParams.get('room') ?? url.searchParams.get('token') ?? tokenInPath(url.pathname);
    if (!token) throw new Error(`${input} is not a room link: it carries no room token`);

    const base = new URL(url.href);
    base.protocol = secure ? 'https:' : 'http:';
    base.search = '';
    base.hash = '';
    base.pathname = '/';

    // One socket, wherever the token was found: the coordinator takes the token in the query,
    // and `/n/<token>` is the room's address in a browser, which means nothing to it. A path
    // that is neither is kept, so a coordinator behind a prefix still works.
    const roomsOwnPath = tokenInPath(url.pathname) !== '' || url.pathname === '/' || url.pathname === '';
    const socket = new URL(base.href);
    socket.protocol = secure ? 'wss:' : 'ws:';
    socket.pathname = roomsOwnPath ? '/ws' : url.pathname;
    socket.searchParams.set('room', token);

    return { socketUrl: socket.href, baseUrl: base.href.replace(/\/$/, ''), token };
}
