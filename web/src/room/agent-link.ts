/**
 * The link that hands this room over to the agent on the person's own machine.
 *
 * A page cannot start a program, and for a while that meant the room's answer to "I have no
 * agent" was a command to copy into a terminal — true, and a dead end for anybody who does not
 * live in one. A custom scheme is how a page asks the desktop to start something, and
 * `agent/desktop/alavez.desktop` is what answers: the agent registers itself for `alavez://`,
 * and `agent/src/link.ts` unwraps what arrives back into the same room link that went in.
 *
 * The invite link is encoded whole rather than taken apart, so there is still one invite link
 * and this is a wrapper around it and not a second way of writing it down.
 */
export const agentLink = (inviteUrl: string): string =>
    `alavez://watch?url=${encodeURIComponent(inviteUrl)}`;
