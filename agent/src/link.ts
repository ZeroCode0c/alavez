/**
 * The invite link, which is the whole of membership.
 *
 * An invite link carries the coordinator and the room token and nothing else. There is nothing
 * to log in to, so there is nothing to parse but those two, and a link without a token is not a
 * link to a room. The handover wrapper carries one thing more -- which member this agent is the
 * other half of -- and that is the only link it may ride on, because an invite is given away.
 *
 * **There is one invite link, and this reads it.** For a while there were two: the room hands
 * out `http://host:8347/n/<token>`, with the token in the path, and this only understood
 * `?room=<token>` in the query -- so the link beside the room's "copy" button, the one a
 * person is actually given, was refused by the one piece that needs it most. Both are read
 * now; the path is the one to write down.
 *
 * And there is a third spelling of that same one link, `alavez://watch?url=<the invite link>`,
 * which exists because a browser cannot run a command. Without it the only way in was to copy
 * the link out of the room and type `alavez-agent watch` in front of it in a terminal -- a
 * problem the Jellyfin fork this project replaced had already solved with a scheme handler,
 * and which was lost on the way here. The wrapper's whole job is to disappear: it must read as
 * exactly the room it wraps.
 */

export interface RoomLink {
    /** Where the WebSocket is. */
    socketUrl: string;
    /** Where the HTTP endpoints are, for the frame and the feature track. */
    baseUrl: string;
    token: string;
    /**
     * Which member this agent is the other half of, when the handover said so.
     *
     * A member of a room has two halves, the room in a browser and the agent on a machine, and
     * the coordinator joins an agent to a member that already exists when the agent names one.
     * Named by nobody, the agent arrives as a stranger and becomes a *second* member -- and
     * then the person in the browser is told for ever that their mpv is shut.
     *
     * `null` when the link does not say, which is every invite link: an invite is given to
     * other people, and a member id in one would let somebody else's agent claim your place.
     */
    member: string | null;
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
 * The invite link inside `alavez://watch?url=...`, as the desktop hands it over.
 *
 * Both `alavez://watch?...` and `alavez:watch?...` are accepted: the first puts `watch` in the
 * host and the second in the path, and nobody writing one out should have to know which. The
 * action is checked rather than ignored, because `alavez://` is a door anything on the web can
 * knock on and the agent should refuse what it does not understand instead of guessing.
 */
const unwrapHandover = (url: URL, input: string): string => {
    const action = (url.host !== '' ? url.host : url.pathname).replace(/^\/+|\/+$/g, '');
    if (action !== 'watch') {
        throw new Error(`${input} is not a room link: alavez://${action} is not something this does`);
    }
    const inner = url.searchParams.get('url')?.trim() ?? '';
    if (inner === '') throw new Error(`${input} is not a room link: it wraps no link`);
    // A wrapper around a wrapper would recurse, and a page could hand one over, so it stops here
    // rather than one level further down.
    if (/^alavez:/i.test(inner)) {
        throw new Error(`${input} is not a room link: it wraps another alavez:// link`);
    }
    return inner;
};

/**
 * Reads an invite link.
 *
 * `http://` and `https://` are accepted and turned into `ws://` and `wss://`, because what a
 * person copies out of a browser is an address, not a scheme they chose. `alavez://` is the
 * same link with a wrapper the desktop can route, and is unwrapped and read again.
 */
export function parseRoomLink(input: string): RoomLink {
    let url: URL;
    try {
        url = new URL(input.trim());
    } catch {
        throw new Error(`${input} is not a URL`);
    }
    if (url.protocol === 'alavez:') {
        // The member rides on the wrapper, not inside the link it wraps: the wrapped link is
        // the invite, and the invite is what gets passed to other people.
        const handed = url.searchParams.get('member')?.trim();
        const inner = parseRoomLink(unwrapHandover(url, input));
        return handed ? { ...inner, member: handed } : inner;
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

    return { socketUrl: socket.href, baseUrl: base.href.replace(/\/$/, ''), token, member: null };
}
