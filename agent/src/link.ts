/**
 * The invite link, which is the whole of membership.
 *
 * A link carries the coordinator and the room token and nothing else. There is nothing to log
 * in to, so there is nothing to parse but those two, and a link without a token is not a link
 * to a room.
 */

export interface RoomLink {
    /** Where the WebSocket is. */
    socketUrl: string;
    /** Where the HTTP endpoints are, for the frame and the feature track. */
    baseUrl: string;
    token: string;
}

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
    const token = url.searchParams.get('room') ?? url.searchParams.get('token') ?? '';
    if (!token) throw new Error(`${input} is not a room link: it carries no room token`);

    const socket = new URL(url.href);
    socket.protocol = secure ? 'wss:' : 'ws:';
    if (socket.pathname === '/' || socket.pathname === '') socket.pathname = '/ws';

    const base = new URL(url.href);
    base.protocol = secure ? 'https:' : 'http:';
    base.search = '';
    base.hash = '';
    base.pathname = '/';

    return { socketUrl: socket.href, baseUrl: base.href.replace(/\/$/, ''), token };
}
