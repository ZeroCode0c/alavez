/**
 * The room against the stub, over a real socket.
 *
 * Everything else in this folder tests a part. This one starts the stub coordinator on a real
 * port, connects the room's own `RoomLink` to it with a real `WebSocket`, and watches what
 * arrives — including a socket that really drops and really comes back.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStub, type RunningStub } from '../stub/server.js';
import { RoomLink, type RoomSocket } from '../src/room/connection.js';
import { describeAvailability } from '../src/room/availability.js';
import type { CookieJar } from '../src/room/identity.js';
import type { RoomToken } from '../src/wire/ids.js';

const TOKEN = 'demo' as RoomToken;

let stub: RunningStub;

beforeAll(async () => {
    stub = await startStub({ port: 0, tokens: [TOKEN], log: () => {} });
});

afterAll(async () => {
    await stub.stop();
});

const jar = (): CookieJar => {
    let value = '';
    return {
        read: () => value,
        write: (cookie) => {
            const [pair = ''] = cookie.split(';');
            value = /Max-Age=0(\b|;|$)/.test(cookie) ? '' : pair;
        },
    };
};

const waitFor = async (what: () => boolean, within = 4000): Promise<void> => {
    const until = Date.now() + within;
    while (!what()) {
        if (Date.now() > until) throw new Error('waited too long');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
};

interface Connected {
    readonly link: RoomLink;
    /** Closes the socket under the room, the way a network does. */
    readonly cut: () => void;
}

const connect = (token: RoomToken, cookies: CookieJar): Connected => {
    let raw: WebSocket | null = null;
    const link = new RoomLink({
        token,
        url: `ws://127.0.0.1:${stub.port}/ws`,
        open: (url) => {
            raw = new WebSocket(url);
            return raw as unknown as RoomSocket;
        },
        jar: cookies,
        suggestName: () => 'Guest',
    });
    link.connect();
    return { link, cut: () => raw?.close() };
};

describe('a room over a real socket', () => {
    it('arrives, with the playlist and the people in it', async () => {
        const { link } = connect(TOKEN, jar());
        await waitFor(() => link.state.phase === 'here');
        const snapshot = link.state.room.snapshot;
        expect(snapshot?.Entries.length).toBeGreaterThanOrEqual(5);
        expect(snapshot?.Members.length).toBeGreaterThan(1);
        expect(link.state.room.me).not.toBeNull();
        link.dispose();
    });

    it('colours the five entries from its own id, not from anything the server sent', async () => {
        const { link } = connect(TOKEN, jar());
        await waitFor(() => link.state.phase === 'here');
        const snapshot = link.state.room.snapshot!;
        const outlines = snapshot.Details.slice(0, 5).map(
            (d) => describeAvailability(d, snapshot.Members, link.state.room.me).outline,
        );
        expect(outlines).toEqual(['green', 'green', 'red', 'yellow', 'yellow']);
        link.dispose();
    });

    it('shows the path of the copy each member matched', async () => {
        const { link } = connect(TOKEN, jar());
        await waitFor(() => link.state.phase === 'here');
        const holders = link.state.room.snapshot!.Details.flatMap((d) => d.Holders);
        expect(holders.length).toBeGreaterThan(5);
        for (const holder of holders) expect(holder.Path).toMatch(/^\/[\w./-]+\.mkv$/);
        link.dispose();
    });

    it('says something and hears it come back', async () => {
        const { link } = connect(TOKEN, jar());
        await waitFor(() => link.state.phase === 'here');
        expect(link.send({ Type: 'Say', Data: { Text: 'two minutes' } })).toBe(true);
        await waitFor(() =>
            (link.state.room.snapshot?.Chat ?? []).some((l) => l.Text === 'two minutes'),
        );
        link.dispose();
    });

    it('measures the coordinator\'s clock', async () => {
        const { link } = connect(TOKEN, jar());
        await waitFor(() => link.clock.taken > 0);
        expect(Math.abs(link.clock.offset)).toBeLessThan(1000);
        link.dispose();
    });

    it('comes back as itself after the socket really drops', async () => {
        const cookies = jar();
        const { link, cut } = connect(TOKEN, cookies);
        await waitFor(() => link.state.phase === 'here');
        const me = link.state.room.me;
        const before = link.state.room.snapshot!.Members.length;

        cut();
        await waitFor(() => link.state.phase === 'waiting');
        // The room is still there while it is away.
        expect(link.state.room.snapshot?.Members).toHaveLength(before);

        await waitFor(() => link.state.phase === 'here', 6000);
        expect(link.state.room.me).toBe(me);
        expect(link.state.freshIdentity).toBe(false);
        const ids = link.state.room.snapshot!.Members.map((m) => m.Id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids.filter((id) => id === me)).toHaveLength(1);
        link.dispose();
    });

    it('is told plainly when a link opens no room', async () => {
        const { link } = connect('not-a-room' as RoomToken, jar());
        await waitFor(() => link.state.phase === 'over');
        expect(link.state.ending).toBe('unknown-room');
        link.dispose();
    });
});

describe('what the stub serves over HTTP', () => {
    it('answers for a representative frame', async () => {
        const response = await fetch(`http://127.0.0.1:${stub.port}/thumb/t-9`);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('image/svg+xml');
        expect(await response.text()).toContain('<svg');
    });

    it('asks for the file dialog over the wire, and only the agent hears it', async () => {
        // The room half sends PickFiles; the coordinator relays Pick to the *agent* half of
        // the same member and to nobody else; the agent answers with AddEntries. No HTTP
        // endpoint and no loopback, and the browser never learns a path it was not shown in
        // a snapshot.
        const { link } = connect(TOKEN, jar());
        await waitFor(() => link.state.phase === 'here');
        const me = link.state.room.me;
        expect(me).not.toBeNull();

        const agent = new WebSocket(`ws://127.0.0.1:${stub.port}/ws`);
        const heard: unknown[] = [];
        agent.addEventListener('message', (event: { data: unknown }) => {
            heard.push(JSON.parse(String(event.data)));
        });
        await new Promise((resolve) => agent.addEventListener('open', resolve, { once: true }));
        agent.send(
            JSON.stringify({
                Type: 'Hello',
                Data: { Room: TOKEN, Member: me, Kind: 'Agent', Name: null },
            }),
        );
        await waitFor(() => heard.some((f) => (f as { Type: string }).Type === 'Welcome'));
        const before = link.state.room.snapshot!.Entries.length;

        link.send({ Type: 'PickFiles' });

        await waitFor(() => heard.some((f) => (f as { Type: string }).Type === 'Pick'));
        await waitFor(() => (link.state.room.snapshot?.Entries.length ?? 0) > before);

        const added = link.state.room.snapshot!.Details.at(-1)!;
        expect(added.Holders[0]?.Path).toMatch(/\.mkv$/);
        // The room half was never sent the dialog request it made.
        expect(link.state.room.rejection).toBeNull();
        agent.close();
        link.dispose();
    });

    it('asks nobody for a dialog when there is no agent to ask', async () => {
        const { link } = connect(TOKEN, jar());
        await waitFor(() => link.state.phase === 'here');
        const before = link.state.room.snapshot!.Entries.length;

        link.send({ Type: 'PickFiles' });
        await new Promise((resolve) => setTimeout(resolve, 200));

        expect(link.state.room.snapshot!.Entries.length).toBe(before);
        link.dispose();
    });
});
