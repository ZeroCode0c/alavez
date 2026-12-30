/**
 * The link the room hands to the desktop.
 *
 * Both halves of this have to agree and they are in different languages, so the shape is pinned
 * from both sides: here, and in `agent/test/cli.test.ts`, which parses the same string back
 * into a room. What matters is that the invite link survives the trip whole — a link with a
 * query of its own, or one that has been through the wrapper, is where a hand-rolled
 * concatenation would quietly lose half the room.
 */

import { describe, expect, it } from 'vitest';
import { agentLink } from '../src/room/agent-link.js';

describe('the handover link', () => {
    it('wraps the invite link and nothing else', () => {
        expect(agentLink('http://192.0.2.10:8347/n/tok-9')).toBe(
            'alavez://watch?url=http%3A%2F%2F192.0.2.10%3A8347%2Fn%2Ftok-9',
        );
    });

    it('keeps a link that has a query of its own', () => {
        // `?room=` is the other spelling the agent accepts, and an unencoded `&` or `?` here
        // would arrive as a second parameter of the wrapper rather than as part of the room.
        const invite = 'https://example.invalid/n/tok-9?room=tok-9&lang=es';
        const url = new URL(agentLink(invite));
        expect(url.searchParams.get('url')).toBe(invite);
    });
});
