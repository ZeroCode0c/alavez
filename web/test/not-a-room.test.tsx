/**
 * @vitest-environment happy-dom
 *
 * The front page of a coordinator nobody has invited you to.
 *
 * This is the page that used to be a dead end: it said a room is a link somebody sent you, and
 * there was nothing on it to press. The regression worth keeping is small and blunt — there is
 * a button here, pressing it asks for a room, and what comes back is where the browser goes.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { render } from 'preact';
import { NotARoom } from '../src/app.js';
import type { Ask } from '../src/room/start.js';

let host: HTMLElement | null = null;

const draw = (props: Parameters<typeof NotARoom>[0]): HTMLElement => {
    host = document.createElement('div');
    document.body.append(host);
    render(<NotARoom {...props} />, host);
    return host;
};

afterEach(() => {
    if (host !== null) {
        render(null, host);
        host.remove();
        host = null;
    }
});

/** Lets the click's promise chain settle before the page is read. */
const settle = () => new Promise((done) => setTimeout(done, 0));

const button = (page: HTMLElement): HTMLButtonElement => {
    const found = page.querySelector('button');
    expect(found).not.toBeNull();
    return found as HTMLButtonElement;
};

describe('the page that is not a room', () => {
    it('offers a way to make one, because otherwise there is no first link', () => {
        const page = draw({ ask: async () => ({ ok: true, status: 200, json: async () => ({}) }), go: () => {} });
        expect(button(page).disabled).toBe(false);
        expect(button(page).textContent?.trim()).not.toBe('');
    });

    it('goes to the room it was given', async () => {
        const went: string[] = [];
        const ask: Ask = async () => ({ ok: true, status: 200, json: async () => ({ Path: '/n/tok' }) });
        const page = draw({ ask, go: (path) => went.push(path) });
        button(page).click();
        await settle();
        expect(went).toEqual(['/n/tok']);
    });

    it('does not come back to life on the way out, so one press is one room', async () => {
        let asked = 0;
        const ask: Ask = async () => {
            asked += 1;
            return { ok: true, status: 200, json: async () => ({ Path: '/n/tok' }) };
        };
        const page = draw({ ask, go: () => {} });
        button(page).click();
        await settle();
        expect(button(page).disabled).toBe(true);
        expect(asked).toBe(1);
    });

    it('says why when the coordinator refuses, and lets you press again', async () => {
        const ask: Ask = async () => ({ ok: false, status: 429, json: async () => null });
        const page = draw({ ask, go: () => {} });
        button(page).click();
        await settle();
        const said = page.querySelector('[role="alert"]');
        expect(said).not.toBeNull();
        expect(said?.textContent?.trim()).not.toBe('');
        expect(button(page).disabled).toBe(false);
    });

    it('says something different when the coordinator is full', async () => {
        const reason = async (status: number): Promise<string> => {
            const ask: Ask = async () => ({ ok: false, status, json: async () => null });
            const page = draw({ ask, go: () => {} });
            button(page).click();
            await settle();
            const text = page.querySelector('[role="alert"]')?.textContent?.trim() ?? '';
            render(null, page);
            page.remove();
            host = null;
            return text;
        };
        const tooFast = await reason(429);
        const full = await reason(503);
        const unreachable = await reason(500);
        expect(new Set([tooFast, full, unreachable]).size).toBe(3);
    });
});
