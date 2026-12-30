/**
 * What the person watching is told, on top of the video and on the terminal.
 *
 * The room is in the browser; mpv is not a second room. What belongs here is only what somebody
 * staring at a film needs to know without looking away: who keeps the time, whether their copy
 * lines up, who came and went, and what was said.
 */
import { t } from './i18n.ts';
import type {
    ChatLine,
    EntryInfo,
    Holder,
    MemberId,
    MemberInfo,
    Playback,
    RoomSnapshot,
} from './proto.ts';
import { TICKS_PER_MS } from './ticks.ts';

export interface Osd {
    /** Shows a line. */
    say(text: string, durationMs?: number): void;
}

export function holderText(holder: Holder): string {
    switch (holder.Holding) {
        case 'Exact':
            return t('source.exact');
        case 'NeedsAlignment':
            return t('source.needsAlignment');
        case 'Aligning':
            return t('source.aligning');
        case 'Aligned':
            return t('source.aligned', {
                offset: Math.round((holder.Map?.Offset ?? 0) / TICKS_PER_MS),
                scale: (holder.Map?.Scale ?? 1).toFixed(4),
            });
        // Not holding it, and said so rather than left unsaid. Both are the room's verdict on
        // this copy, and both are actionable: the file to play this entry with is another one.
        case 'DurationMismatch':
            return t('source.durationMismatch');
        case 'AlignmentFailed':
            return t('source.alignmentFailed');
    }
}

export function memberText(member: MemberInfo, me: MemberId | null, entry: EntryInfo | null): string {
    const holder = entry?.Holders.find(h => h.Member === member.Id) ?? null;
    const notes: string[] = [];
    if (member.Presence === 'Abandoned') notes.push(t('member.abandoned'));
    else if (!member.HasAgent) notes.push(t('member.noAgent'));
    if (entry && !holder) notes.push(t('member.sittingOut'));
    else if (holder) notes.push(holderText(holder));
    if (member.OnBattery) notes.push(t('member.onBattery'));
    const name = member.Id === me ? t('member.you', { name: member.Name }) : member.Name;
    return `${name} — ${notes.join(', ')}`;
}

/** A length, said the way a person says one: 1:47:30, or 3:02 when it is under an hour. */
function minutesAndSeconds(ticks: number): string {
    const total = Math.round(ticks / TICKS_PER_MS / 1000);
    const seconds = String(total % 60).padStart(2, '0');
    const minutes = Math.floor(total / 60) % 60;
    const hours = Math.floor(total / 3600);
    return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

/**
 * Whether a holding means this member can watch the entry with everybody else.
 *
 * Two of the six mean *not holding it*: they are listed so the person can be told why their
 * file was not taken, and counting them among the holders would paint an entry as everybody's
 * when somebody cannot play a frame of it.
 */
function canPlay(holding: Holder['Holding']): boolean {
    return holding === 'Exact' || holding === 'Aligned' || holding === 'NeedsAlignment' || holding === 'Aligning';
}

function playbackText(playback: Playback, details: readonly EntryInfo[]): string {
    if (playback.State === 'Idle') return t('status.playback', { state: 'idle' });
    const entry = details.find(e => e.Id === playback.Entry);
    const where = Math.round(playback.Position / TICKS_PER_MS / 1000);
    return t('status.playback', {
        state: `${playback.State} · ${entry?.Title ?? playback.Entry} · ${where}s`,
    });
}

/** The whole room, for the status key. Several lines; mpv shows them stacked. */
export function statusText(
    snapshot: RoomSnapshot | null,
    me: MemberId | null,
    behindMs: number | null,
): string {
    if (!snapshot) return t('status.none');
    const playing = snapshot.Playback;
    const current =
        playing.State === 'Idle' ? null : (snapshot.Details.find(e => e.Id === playing.Entry) ?? null);
    const lines = [
        // Its name when somebody gave it one; otherwise its id, which is all there is.
        t('status.title', { room: snapshot.Name ?? snapshot.Room }),
        playbackText(snapshot.Playback, snapshot.Details),
        snapshot.Leader
            ? t('now.reference', {
                  name: snapshot.Members.find(m => m.Id === snapshot.Leader?.Member)?.Name ?? snapshot.Leader.Member,
              })
            : t('now.nobody'),
    ];
    // The playlist, numbered, because `give <n> <path>` names an entry by its number and until
    // now nothing showed the numbers. Found by running the real thing: a member with a copy of
    // somebody else's film had no way to learn which number to offer it against.
    if (snapshot.Details.length > 0) {
        lines.push(t('status.playlist'));
        for (const [index, item] of snapshot.Details.entries()) {
            const mine = me ? (item.Holders.find(h => h.Member === me) ?? null) : null;
            lines.push(
                t('status.entry', {
                    number: index + 1,
                    marker: current?.Id === item.Id ? '>' : ' ',
                    title: item.Title,
                    length: minutesAndSeconds(item.Duration),
                    held: mine ? holderText(mine) : t('status.notYours'),
                    holders: item.Holders.filter(h => canPlay(h.Holding)).length,
                    members: snapshot.Members.length,
                }),
            );
        }
    }
    for (const member of snapshot.Members) {
        lines.push(
            t('status.member', {
                marker: member.Id === snapshot.Leader?.Member ? '*' : ' ',
                name: memberText(member, me, current),
                status: member.Presence,
                score: Math.round(member.Score),
                buffering: member.Buffering ? ' · buffering' : '',
            }),
        );
    }
    if (behindMs !== null && Math.abs(behindMs) >= 1) {
        lines.push(
            behindMs < 0
                ? t('now.driftAhead', { ms: Math.round(-behindMs) })
                : t('now.driftBehind', { ms: Math.round(behindMs) }),
        );
    }
    return lines.join('\n');
}

/**
 * A chat line.
 *
 * The room narrates its own comings and goings, and it does it by putting a key in the text
 * rather than a sentence, so every member reads it in their own language. A key with no
 * translation here is shown as it came: better an unfamiliar word than a swallowed line.
 *
 * A narration line may or may not name the member it is about — `ChatLine.From` is documented
 * as "who said it, or nobody when the room is narrating", so `room.memberLeft` with no `From`
 * cannot say whose leaving it was. Both are rendered: with the name when there is one, without
 * when there is not.
 */
/**
 * One line of chat, as it should be read out.
 *
 * The catalogue is consulted **only** for a line with no `From`. A member's own line is shown
 * exactly as they typed it, however much it looks like a key — otherwise anybody could type
 * `room.memberLeft` and the room would appear to have said it. The room names its subject in
 * `About`, which is a field a member's line cannot reach.
 */
export function chatText(line: ChatLine, nameOf: (id: MemberId) => string): string {
    if (line.From === null) {
        const name = line.About === null ? '' : nameOf(line.About);
        return t(line.Text, { name })
            .replace(/\s{2,}/g, ' ')
            .trim();
    }
    return t('chat.said', { name: nameOf(line.From), text: line.Text });
}
