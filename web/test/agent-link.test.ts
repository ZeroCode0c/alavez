/**
 * The link the room hands to the desktop, and the command beside it.
 *
 * Both halves of this have to agree and they are in different languages, so the shape is pinned
 * from both sides: here, and in `agent/test/cli.test.ts`, which parses the same string back
 * into a room. What matters is that the invite link survives the trip whole — a link with a
 * query of its own, or one that has been through the wrapper, is where a hand-rolled
 * concatenation would quietly lose half the room.
 *
 * And that the handover says **who you are**, because that was the bug that made the room look
 * broken for a week. A member of a room has two halves, the browser and the agent, and the
 * coordinator joins an agent to a member that already exists only when the agent names one.
 * Named by nobody, the agent became a second member: the browser's own row then said mpv was
 * shut for ever, "Add videos" never left its disabled state, and the file dialog — which worked
 * perfectly all along — was never so much as asked for.
 *
 * The member rides on this link and on no other. That is the half of this worth guarding: an
 * invite is given to other people, and somebody else's agent reading a member id out of it
 * would claim a place that is not theirs.
 */

import { describe, expect, it } from 'vitest';
import { agentCommand, agentLink } from '../src/room/agent-link.js';

const INVITE = 'http://192.0.2.10:8347/n/tok-9';
const ME = 'm-7c4e';

describe('the handover link', () => {
    it('wraps the invite link and says which member it is for', () => {
        expect(agentLink(INVITE, ME)).toBe(
            'alavez://watch?url=http%3A%2F%2F192.0.2.10%3A8347%2Fn%2Ftok-9&member=m-7c4e',
        );
    });

    it('wraps the invite link and nothing else when the room does not know you yet', () => {
        expect(agentLink(INVITE, null)).toBe('alavez://watch?url=http%3A%2F%2F192.0.2.10%3A8347%2Fn%2Ftok-9');
    });

    it('keeps a link that has a query of its own', () => {
        // `?room=` is the other spelling the agent accepts, and an unencoded `&` or `?` here
        // would arrive as a second parameter of the wrapper rather than as part of the room.
        const invite = 'https://example.invalid/n/tok-9?room=tok-9&lang=es';
        const url = new URL(agentLink(invite, ME));
        expect(url.searchParams.get('url')).toBe(invite);
        expect(url.searchParams.get('member')).toBe(ME);
    });

    it('never puts the member inside the invite it wraps', () => {
        // The one thing that must not happen: the wrapped link is the invite, the invite is
        // what gets passed to other people, and their agents read it.
        const wrapped = new URL(agentLink(INVITE, ME)).searchParams.get('url') ?? '';
        expect(wrapped).toBe(INVITE);
        expect(wrapped).not.toContain('member');
        expect(wrapped).not.toContain(ME);
    });

    it('escapes a member id rather than trusting it', () => {
        const url = new URL(agentLink(INVITE, 'm-1&url=http://evil.invalid/n/x'));
        expect(url.searchParams.get('url')).toBe(INVITE);
        expect(url.searchParams.get('member')).toBe('m-1&url=http://evil.invalid/n/x');
    });
});

describe('the command beside it', () => {
    it('carries the member, because it is run on your own machine', () => {
        expect(agentCommand(INVITE, ME)).toBe(`alavez-agent watch ${INVITE} --member ${ME}`);
    });

    it('is still a whole command when the room does not know you yet', () => {
        expect(agentCommand(INVITE, null)).toBe(`alavez-agent watch ${INVITE}`);
    });
});
