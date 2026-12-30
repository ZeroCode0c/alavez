/**
 * Making the first room, which is the one thing a room's link cannot do for you.
 *
 * Everywhere else in this program a room arrives as a link somebody sent you, and that is the
 * whole of joining. But the first link has to come from somewhere, and until this existed it
 * came from `curl`: `POST /api/rooms` had no caller in the room, in the agent or in the
 * README, so a coordinator you had just installed answered its own front page with "this page
 * is not a room" and left you there.
 *
 * So the front page gets one button, and this is what is behind it. It is kept out of the
 * component for the usual reason — `src/room/` decides, `src/ui/` draws — and because the
 * three answers below are worth testing without a browser.
 */

/** What `POST /api/rooms` answers when it makes one. */
export interface Made {
    /** Which room was made. */
    readonly Room: string;
    /** Its token, which is the whole of membership. */
    readonly Token: string;
    /** Where it lives: the invite link's path and nothing more. */
    readonly Path: string;
}

/**
 * Why a room was not made.
 *
 * Three, because the coordinator distinguishes three and they call for different words: you
 * asked too often, this coordinator is full, or nothing got through.
 */
export type NotMade = 'tooFast' | 'full' | 'unreachable';

/** The outcome, which is a path to go to or a reason not to. */
export type Start = { readonly ok: true; readonly path: string } | { readonly ok: false; readonly why: NotMade };

/** Just enough of `fetch` to ask for a room, so a test needs no network. */
export type Ask = (path: string, init: { method: string }) => Promise<{
    readonly ok: boolean;
    readonly status: number;
    json(): Promise<unknown>;
}>;

/** Whether an answer has the shape the coordinator promises. */
const isMade = (body: unknown): body is Made =>
    typeof body === 'object' &&
    body !== null &&
    typeof (body as Made).Path === 'string' &&
    (body as Made).Path !== '';

/**
 * Asks the coordinator for a room.
 *
 * Never throws: a button that can only say what happened is easier to draw than one that can
 * also explode, and every way this fails is a sentence the page already has.
 */
export const startRoom = async (ask: Ask): Promise<Start> => {
    let answer: Awaited<ReturnType<Ask>>;
    try {
        answer = await ask('/api/rooms', { method: 'POST' });
    } catch {
        return { ok: false, why: 'unreachable' };
    }
    if (!answer.ok) {
        if (answer.status === 429) return { ok: false, why: 'tooFast' };
        if (answer.status === 503) return { ok: false, why: 'full' };
        return { ok: false, why: 'unreachable' };
    }
    let body: unknown;
    try {
        body = await answer.json();
    } catch {
        return { ok: false, why: 'unreachable' };
    }
    // A body that is not what was promised is the same thing as not reaching the coordinator:
    // something is in the way that is not it.
    if (!isMade(body)) return { ok: false, why: 'unreachable' };
    return { ok: true, path: body.Path };
};
