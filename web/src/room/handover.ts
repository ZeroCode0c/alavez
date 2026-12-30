/**
 * What the room should say about handing itself over to an agent.
 *
 * The page cannot see what a browser did with an `alavez://` link. A scheme nothing has
 * claimed is dropped in silence: no error, no event, nothing to catch. So the room does not
 * guess. It asks, waits, and then says which of the two things happened -- because it knows
 * the answer from the other side: an agent that started announces itself, and the member row
 * stops saying that mpv is shut.
 */

/**
 * How long to wait for an agent before calling the handover silent.
 *
 * Long enough for a cold start -- the process has to boot, read the link, open a socket and
 * be announced -- and short enough that nobody stares at a page wondering.
 */
export const HANDOVER_WAIT_MS = 6_000;

export type Handover =
    /** Nothing asked for yet: offer the link, and the command for anyone who prefers it. */
    | 'offer'
    /** The link was followed. The agent may still be starting, so say nothing yet. */
    | 'waiting'
    /** Waited long enough and nobody came. Say so plainly, and why it usually happens. */
    | 'silent';

/**
 * `askedAt` is when the link was last followed, or `null` if it has not been.
 *
 * An agent that is here answers the question by being here, so it resets the offer: a member
 * whose agent arrived and then left has a link that demonstrably works, and telling them it
 * is silent would be a lie.
 */
export const handoverState = (askedAt: number | null, now: number, hasAgent: boolean): Handover => {
    if (hasAgent || askedAt === null) return 'offer';
    return now - askedAt >= HANDOVER_WAIT_MS ? 'silent' : 'waiting';
};
