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
 *
 * **It also carries who you are, and that is the whole point of it.** A member of this room has
 * two halves — the room in a browser and the agent on a machine — and the coordinator joins an
 * agent to a member that already exists when the agent says which one. Without that the agent
 * arrives as a stranger and the coordinator does the only thing it can: it makes a *second*
 * member. Then the row for the person sitting in the browser says mpv is shut for ever, "Add
 * videos" never comes out of its disabled state, and the dialog is never even asked for. The
 * file dialog was never the thing that was broken.
 *
 * This is also what the Jellyfin fork did and what was lost on the way here. Its handover was
 * `syncplay-mpv://join?invite=…&item=…&handover=1`, and in its own words the invite "redeems
 * into a session for that same user's own account": identity crossed the handover.
 *
 * It belongs in **this** link and in no other. A handover link never leaves the machine that
 * made it. An invite link is passed to other people, and their agents would read a member id
 * out of it and claim a place that is not theirs — see `agent-link.test.ts`, which pins that
 * the invite stays clean.
 */
export const agentLink = (inviteUrl: string, me: string | null): string => {
    const wrapped = `alavez://watch?url=${encodeURIComponent(inviteUrl)}`;
    return me === null ? wrapped : `${wrapped}&member=${encodeURIComponent(me)}`;
};

/**
 * The same handover, as a command for anybody who would rather type it.
 *
 * It carries the member for the same reason, and by the same rule: it is shown on your own
 * page, to be run on your own machine, and it is not the link you give anybody else.
 */
export const agentCommand = (inviteUrl: string, me: string | null): string =>
    me === null ? `alavez-agent watch ${inviteUrl}` : `alavez-agent watch ${inviteUrl} --member ${me}`;
