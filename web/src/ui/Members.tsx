/**
 * Who is in the room.
 *
 * Presence ("is the person attached at all") and readiness ("can they play this entry") are
 * different questions, and the room says which is which in words: *mpv closed* is not
 * *unreachable*, and an unreachable member keeps their place for as long as the room lasts.
 */

import { chipFor, initialOf } from './people.js';
import { Slack } from './Slack.js';
import type { Actions } from './actions.js';
import type { Speaker } from '../i18n/index.js';
import type { MemberId } from '../wire/ids.js';
import type { EntryInfo, MemberInfo, RoomSnapshot } from '../wire/types.js';

export interface MembersProps {
    readonly snapshot: RoomSnapshot;
    readonly me: MemberId | null;
    /** The entry the room is on, when it is on one. */
    readonly current: EntryInfo | null;
    readonly speaker: Speaker;
    readonly actions: Actions;
}

/** What one member is up to, as a catalogue key and the tone to say it in. */
export const stateOf = (
    member: MemberInfo,
    snapshot: RoomSnapshot,
    current: EntryInfo | null,
): { readonly key: string; readonly tone: '' | 'reference' | 'aligning' | 'synced' } => {
    // Unreachable comes first: nothing else is known about somebody the coordinator cannot
    // reach, and they are still a member.
    if (member.Presence === 'Abandoned') return { key: 'member.abandoned', tone: '' };
    if (snapshot.Leader?.Member === member.Id) return { key: 'member.reference', tone: 'reference' };
    if (!member.HasAgent) return { key: 'member.mpvClosed', tone: '' };
    if (member.Buffering) return { key: 'member.buffering', tone: '' };
    if (current !== null) {
        const holder = current.Holders.find((h) => h.Member === member.Id);
        if (holder === undefined) return { key: 'member.sittingOut', tone: '' };
        if (holder.Holding === 'NeedsAlignment' || holder.Holding === 'Aligning') {
            return { key: 'member.aligning', tone: 'aligning' };
        }
        return { key: 'member.synced', tone: 'synced' };
    }
    return { key: 'member.here', tone: '' };
};

export const Members = ({ snapshot, me, current, speaker, actions }: MembersProps) => {
    const { t } = speaker;
    return (
        <section class="panel">
            <h2>{t('room.members', { count: snapshot.Members.length })}</h2>
            {snapshot.Members.map((member) => {
                const state = stateOf(member, snapshot, current);
                const name = member.Id === me ? t('member.you', { name: member.Name }) : member.Name;
                return (
                    <div
                        key={member.Id}
                        class={`member${member.Presence === 'Abandoned' ? ' member--abandoned' : ''}`}
                    >
                        <span class="initial" style={{ background: chipFor(member.Id) }}>
                            {initialOf(member.Name)}
                        </span>
                        <span class="member__who">
                            <span class="member__name">{name}</span>
                            <span class={`member__state${state.tone === '' ? '' : ` member__state--${state.tone}`}`}>
                                {t(state.key)}
                                {member.OnBattery && member.Presence === 'Here'
                                    ? ` · ${t('member.onBattery')}`
                                    : ''}
                                {/*
                                 * Said on everybody's row, not just your own. A member who will
                                 * not be corrected drifts on purpose, and a row that drifts for
                                 * a reason should say so -- otherwise it reads exactly like an
                                 * agent that has stopped answering.
                                 */}
                                {member.Smooth && member.Presence === 'Here'
                                    ? ` · ${t('member.smooth')}`
                                    : ''}
                            </span>
                        </span>
                        <span class="member__ping">
                            {member.Presence === 'Here' && member.RttMs > 0
                                ? `${Math.round(member.RttMs)} ms`
                                : '—'}
                        </span>
                        {/*
                         * Only your own, and not because anybody is forbidden the rest: how much
                         * a correction is worth putting up with is the one thing in this room
                         * that cannot be judged from another screen.
                         */}
                        {member.Id === me ? (
                            <Slack
                                toleranceMs={member.ToleranceMs}
                                askedMs={member.ManualToleranceMs}
                                speaker={speaker}
                                onSlack={actions.setSlack}
                                smooth={member.Smooth}
                                onSmooth={actions.setSmooth}
                            />
                        ) : null}
                    </div>
                );
            })}
        </section>
    );
};
