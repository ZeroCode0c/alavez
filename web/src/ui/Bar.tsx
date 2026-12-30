/** The bar at the top: which room, who is in it, the invite link and your own name. */

import { useEffect, useState } from 'preact/hooks';
import { LinkIcon } from './icons.js';
import { chipFor, initialOf } from './people.js';
import type { Actions } from './actions.js';
import type { Speaker } from '../i18n/index.js';
import type { MemberInfo, RoomSnapshot } from '../wire/types.js';

/** How long the invite chip says it has copied. */
const COPIED_FOR_MS = 1600;

export interface BarProps {
    readonly snapshot: RoomSnapshot;
    readonly me: MemberInfo | null;
    readonly inviteUrl: string;
    /** Whether this is a first arrival, which is when the room asks who you are. */
    readonly asking: boolean;
    readonly speaker: Speaker;
    readonly actions: Actions;
}

export const Bar = ({ snapshot, me, inviteUrl, asking, speaker, actions }: BarProps) => {
    const { t } = speaker;
    const [editing, setEditing] = useState(asking);
    const [draft, setDraft] = useState(me?.Name ?? '');
    const [copied, setCopied] = useState(false);

    // A new room asks who you are and a reload never does: the field opens by itself exactly
    // once, already filled in, and typing over it is optional.
    useEffect(() => {
        if (asking) {
            setEditing(true);
            setDraft(me?.Name ?? '');
        }
    }, [asking, me?.Name]);

    useEffect(() => {
        if (!copied) return undefined;
        const handle = setTimeout(() => setCopied(false), COPIED_FOR_MS);
        return () => clearTimeout(handle);
    }, [copied]);

    const copy = (): void => {
        void navigator.clipboard?.writeText(inviteUrl).then(
            () => setCopied(true),
            () => setCopied(false),
        );
    };

    const keep = (event: Event): void => {
        event.preventDefault();
        const name = draft.trim();
        if (name !== '' && name !== me?.Name) actions.rename(name);
        setEditing(false);
    };

    return (
        <header class="bar">
            <div class="bar__who">
                <h1 class="bar__title">{t('room.heading', { room: snapshot.Room })}</h1>
                <span class="bar__count">{t('room.members', { count: snapshot.Members.length })}</span>
            </div>
            <div class="bar__actions">
                <button type="button" class="chip" onClick={copy}>
                    <LinkIcon />
                    <span>{inviteUrl.replace(/^https?:\/\//, '')}</span>
                    <span class="chip__hint">
                        {copied ? t('room.invite.copied') : t('room.invite.copy')}
                    </span>
                </button>

                {editing ? (
                    <form class="name-form" onSubmit={keep}>
                        <label class="visually-hidden" for="your-name">
                            {t('name.label')}
                        </label>
                        <input
                            id="your-name"
                            class="name-form__field"
                            type="text"
                            value={draft}
                            placeholder={t('name.prompt')}
                            autoFocus
                            onInput={(event) => setDraft((event.target as HTMLInputElement).value)}
                        />
                        <button type="submit" class="chip">
                            {t('name.save')}
                        </button>
                    </form>
                ) : (
                    <button type="button" class="chip" onClick={() => setEditing(true)}>
                        <span class="initial" style={{ background: chipFor(me?.Id ?? null) }}>
                            {initialOf(me?.Name ?? '')}
                        </span>
                        <span>{me?.Name ?? ''}</span>
                        <span class="chip__hint">{t('room.name.edit')}</span>
                    </button>
                )}

                <button type="button" class="chip" onClick={actions.leave}>
                    {t('room.leave')}
                </button>
            </div>
        </header>
    );
};
