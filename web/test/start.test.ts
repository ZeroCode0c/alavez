/**
 * Making the first room.
 *
 * The button behind this is the only way into a coordinator you have just installed, so what
 * is worth testing is not the happy path — it is every way the answer can disappoint, because
 * each one is a different sentence on the page and the page is all there is. A body that is
 * not what was promised counts as not reaching the coordinator: something is in the way that
 * is not it, and "it did not answer" is the true thing to say about that.
 */

import { describe, expect, it } from 'vitest';
import { startRoom, type Ask } from '../src/room/start.js';

/** An answer with the given status and body, as `startRoom` reads one. */
const answers = (status: number, body: unknown): Ask =>
    async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** A coordinator that is not there. */
const refuses: Ask = async () => {
    throw new TypeError('failed to fetch');
};

describe('asking for a room', () => {
    it('hands back the path to go to', async () => {
        const made = { Room: 'r-1', Token: 'abc', Path: '/n/abc' };
        expect(await startRoom(answers(200, made))).toEqual({ ok: true, path: '/n/abc' });
    });

    it('says you asked too often, which is the rate limit and not a failure', async () => {
        expect(await startRoom(answers(429, null))).toEqual({ ok: false, why: 'tooFast' });
    });

    it('says the coordinator is full, which is a different thing to wait for', async () => {
        expect(await startRoom(answers(503, null))).toEqual({ ok: false, why: 'full' });
    });

    it('says nothing answered when the fetch itself fails', async () => {
        expect(await startRoom(refuses)).toEqual({ ok: false, why: 'unreachable' });
    });

    it('treats a 200 with the wrong shape as nothing answering', async () => {
        for (const body of [null, {}, { Path: '' }, { Path: 7 }, 'ok']) {
            expect(await startRoom(answers(200, body))).toEqual({ ok: false, why: 'unreachable' });
        }
    });

    it('treats a 200 that is not JSON as nothing answering', async () => {
        const notJson: Ask = async () => ({
            ok: true,
            status: 200,
            json: async () => {
                throw new SyntaxError('unexpected token');
            },
        });
        expect(await startRoom(notJson)).toEqual({ ok: false, why: 'unreachable' });
    });

    it('asks the one endpoint, with the one method', async () => {
        const seen: Array<[string, string]> = [];
        const ask: Ask = async (path, init) => {
            seen.push([path, init.method]);
            return { ok: true, status: 200, json: async () => ({ Path: '/n/x' }) };
        };
        await startRoom(ask);
        expect(seen).toEqual([['/api/rooms', 'POST']]);
    });
});
