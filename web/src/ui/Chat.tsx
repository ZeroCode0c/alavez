/**
 * The chat, which is the only text field in the room.
 *
 * A line the room wrote about itself arrives with `From: null` and a catalogue key for its
 * text. **Only such a line is ever looked up**: if a line somebody typed were looked up too,
 * anybody could type `room.memberLeft` and have the room appear to say it.
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import type { Actions } from './actions.js';
import type { Speaker } from '../i18n/index.js';
import type { MemberId } from '../wire/ids.js';
import type { ChatLine, MemberInfo } from '../wire/types.js';

export interface ChatProps {
    readonly lines: readonly ChatLine[];
    readonly members: readonly MemberInfo[];
    readonly me: MemberId | null;
    /** Whether there is a socket to say anything on. */
    readonly live: boolean;
    readonly speaker: Speaker;
    readonly actions: Actions;
}

/** Who a line is from, and what it says. */
export const readLine = (
    line: ChatLine,
    members: readonly MemberInfo[],
    me: MemberId | null,
    speaker: Speaker,
): { readonly who: string; readonly text: string; readonly fromRoom: boolean } => {
    if (line.From === null) {
        return { who: speaker.t('chat.roomSays'), text: speaker.t(line.Text), fromRoom: true };
    }
    const member = members.find((m) => m.Id === line.From);
    const name = member?.Name ?? (line.From as string);
    return {
        who: line.From === me ? speaker.t('member.you', { name }) : name,
        text: line.Text,
        fromRoom: false,
    };
};

export const Chat = ({ lines, members, me, live, speaker, actions }: ChatProps) => {
    const { t } = speaker;
    const [draft, setDraft] = useState('');
    const bottom = useRef<HTMLDivElement>(null);

    useEffect(() => {
        bottom.current?.scrollTo({ top: bottom.current.scrollHeight });
    }, [lines.length]);

    const send = (event: Event): void => {
        event.preventDefault();
        const text = draft.trim();
        if (text === '') return;
        actions.say(text);
        setDraft('');
    };

    return (
        <section class="panel chat">
            <h2>{t('chat.title')}</h2>
            <div class="chat__lines" ref={bottom}>
                {lines.map((line, index) => {
                    const read = readLine(line, members, me, speaker);
                    return (
                        <div
                            key={`${line.At}-${index}`}
                            class={`chat__line${read.fromRoom ? ' chat__line--room' : ''}`}
                        >
                            <span class="chat__who">{read.who}</span>
                            <span class="chat__text">{read.text}</span>
                        </div>
                    );
                })}
            </div>
            <form class="chat__form" onSubmit={send}>
                <label class="visually-hidden" for="chat-field">
                    {t('chat.label')}
                </label>
                <input
                    id="chat-field"
                    class="chat__field"
                    type="text"
                    value={draft}
                    placeholder={t('chat.placeholder')}
                    disabled={!live}
                    onInput={(event) => setDraft((event.target as HTMLInputElement).value)}
                />
                <button type="submit" class="chip" disabled={!live || draft.trim() === ''}>
                    {t('chat.send')}
                </button>
            </form>
        </section>
    );
};
