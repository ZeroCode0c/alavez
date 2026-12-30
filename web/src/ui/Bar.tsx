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
    // The room's own name, which anybody may set and anybody may clear. Separate state from
    // the member's name above: they are two different things that happen to look alike.
    const [titling, setTitling] = useState(false);
    const [title, setTitle] = useState('');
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
                {titling ? (
                    <form
                        class="name-form"
                        onSubmit={(event) => {
                            event.preventDefault();
                            actions.renameRoom(title.trim());
                            setTitling(false);
                        }}
                    >
                        <input
                            class="name-form__field"
                            type="text"
                            value={title}
                            placeholder={t('room.name.prompt')}
                            autoFocus
                            onInput={(event) =>
                                setTitle((event.target as HTMLInputElement).value)
                            }
                        />
                        <button type="submit" class="chip">
                            {t('name.save')}
                        </button>
                    </form>
                ) : (
                    <h1 class="bar__title">
                        <button
                            type="button"
                            class="bar__rename"
                            title={t('room.name.edit')}
                            onClick={() => {
                                setTitle(snapshot.Name ?? '');
                                setTitling(true);
                            }}
                        >
                            {snapshot.Name ?? t('room.heading', { room: snapshot.Room })}
                        </button>
                    </h1>
                )}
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
                        <span class="chip__hint">{t('name.edit')}</span>
                    </button>
                )}

                <button type="button" class="chip" onClick={actions.leave}>
                    {t('room.leave')}
                </button>
            </div>
        </header>
    );
};
