/**
 * The colour rule, which is the one piece of reasoning this room owns outright.
 *
 * The snapshot is the same for everybody: an entry carries `Holders`, and **each client
 * derives its own colours from its own `MemberId`.** The coordinator never sends a per-client
 * colour, and if it ever did, fan-out would stop being one serialisation.
 *
 * | Colour | Meaning | Who acts |
 * | --- | --- | --- |
 * | Red | **You** do not have it | You |
 * | Yellow | **Somebody else** does not have it | Them, or nobody |
 * | Green | Everybody has it | Nobody |
 *
 * A file **only you** have is yellow, not red: nothing is wrong on your side, so nothing is
 * urgent for you. Counting holders instead of asking whose problem it is gets that one case
 * backwards, which is why the question the code asks is `whoseProblem`, not `howMany`.
 *
 * An `Abandoned` member still counts. They are listed, they keep their place and their source
 * states for as long as the room lasts, and a copy they are missing is no more your problem
 * when their wifi drops than it was a minute earlier. Dropping them from the count would make
 * an entry flicker between yellow and green as people's routers come and go, which is noise
 * about something nobody has to act on.
 */

import { TICKS_PER_MS, type ContentTicks, type MemberId } from '../wire/ids.js';
import type { EntryInfo, Holding, MemberInfo, SourceMap } from '../wire/types.js';

/**
 * Whether a holder can actually play the entry.
 *
 * A holder whose copy was refused is **listed** — so the person can be told why the file they
 * picked was not taken, which is the one case where they can do something about it — but it is
 * not a holder for any purpose that counts. Mistaking "listed" for "holds it" would paint an
 * entry green while somebody in the room cannot play a frame of it.
 */
export const canPlay = (holding: Holding): boolean =>
    holding === 'Exact' ||
    holding === 'NeedsAlignment' ||
    holding === 'Aligning' ||
    holding === 'Aligned';

/** Whose problem an entry is. The outline's colour is a presentation of this and nothing else. */
export type Whose = 'you' | 'them' | 'nobody';

/** What the outline is painted. */
export type Outline = 'red' | 'yellow' | 'green';

/** The colour each answer is drawn in. Nothing else in the room maps a colour. */
export const OUTLINE: Readonly<Record<Whose, Outline>> = {
    you: 'red',
    them: 'yellow',
    nobody: 'green',
};

/** Something the room says, as a catalogue key and the values it interpolates. */
export interface Phrase {
    readonly key: string;
    readonly params?: Readonly<Record<string, string | number>>;
}

/** Everything a playlist row needs to say about who can play it. */
export interface Availability {
    /** Whose problem it is. */
    readonly whose: Whose;
    /** What its outline is painted. */
    readonly outline: Outline;
    /** Whether a copy somewhere is a different rip, which the outline draws as a dash. */
    readonly dashed: boolean;
    /** Whether you can play it. */
    readonly youHold: boolean;
    /** Whether you are the only one who brought it. */
    readonly onlyYou: boolean;
    /** How many members can play it. */
    readonly held: number;
    /** How many members there are. */
    readonly total: number;
    /** How many copies are a different rip and not yet lined up. */
    readonly pending: number;
    /** Who cannot play it, in roster order. */
    readonly missing: readonly MemberInfo[];
    /** The headline, which says the same thing the colour does, in words. */
    readonly headline: Phrase;
    /** The second line, which names who is missing or what is still being aligned. */
    readonly note: Phrase;
}

/** How many names are spelled out before the room counts them instead. */
const NAMES_BEFORE_COUNTING = 2;

const namesOf = (members: readonly MemberInfo[]): string => members.map((m) => m.Name).join(', ');

/**
 * Works out whose problem an entry is, from the entry's holders and your own id.
 *
 * `me` is `null` only before `Welcome` has arrived, when the room has nothing to colour yet;
 * it answers `you` then, because an entry you cannot be shown to hold is not one you can play.
 */
export const describeAvailability = (
    entry: EntryInfo,
    members: readonly MemberInfo[],
    me: MemberId | null,
): Availability => {
    const holding = new Set(
        entry.Holders.filter((h) => canPlay(h.Holding)).map((h) => h.Member),
    );
    // A holder who has since left the room is not a member any more, so it cannot be counted
    // towards "everybody has it". The roster is what decides who "everybody" is.
    const holders = members.filter((m) => holding.has(m.Id));
    const missing = members.filter((m) => !holding.has(m.Id));
    const youHold = me !== null && holding.has(me);
    const onlyYou = youHold && holders.length === 1;
    const dashed = entry.Holders.some((h) => canPlay(h.Holding) && h.Holding !== 'Exact');
    const pending = entry.Holders.filter(
        (h) => h.Holding === 'NeedsAlignment' || h.Holding === 'Aligning',
    ).length;

    const whose: Whose = !youHold ? 'you' : missing.length > 0 ? 'them' : 'nobody';

    let headline: Phrase;
    let note: Phrase;
    if (whose === 'you') {
        headline = { key: 'availability.missingYou' };
        note =
            holders.length === 0
                ? { key: 'availability.nobodyHasIt' }
                : { key: 'availability.othersHaveIt', params: { count: holders.length } };
    } else if (whose === 'nobody') {
        headline = { key: 'availability.everyone', params: { count: members.length } };
        note =
            pending > 0
                ? { key: 'availability.toAlign', params: { count: pending } }
                : dashed
                  ? { key: 'availability.aligned' }
                  : { key: 'availability.sameCopy' };
    } else if (onlyYou) {
        headline = { key: 'availability.onlyYou' };
        note = { key: 'availability.missingOthers', params: { count: missing.length } };
    } else {
        headline = {
            key: 'availability.some',
            params: { have: holders.length, total: members.length },
        };
        note =
            missing.length <= NAMES_BEFORE_COUNTING
                ? { key: 'availability.missing', params: { names: namesOf(missing) } }
                : { key: 'availability.missingOthers', params: { count: missing.length } };
    }

    return {
        whose,
        outline: OUTLINE[whose],
        dashed,
        youHold,
        onlyYou,
        held: holders.length,
        total: members.length,
        pending,
        missing,
        headline,
        note,
    };
};

/**
 * The copy you matched for this entry: the path on your own disk, and how it lines up.
 *
 * Showing the path is a decision, not a leak to design around. It is the only way to see
 * which copy each member brought, and seeing it is what makes a mismatch noticeable instead of
 * mysterious. `Holder.Path` carries it for every holder, so the row shows yours and the member
 * list could show anybody's.
 *
 * When you do not hold the entry there is no path to show, and the row says that instead: you
 * sit this one out, and nobody is blocked by it.
 */
export interface MatchedCopy {
    /** The path on your disk, or `null` when you do not have a copy. */
    readonly path: string | null;
    /** SPQH1 of the entry's content reference: 16 lowercase hex characters. */
    readonly quickHash: string;
    /** How your copy relates to the content reference, or `null` when you do not have one. */
    readonly holding: Holding | null;
    /** Where your copy sits on the content timeline, once that has been measured. */
    readonly map: SourceMap | null;
    /** The shift you set by hand, which no measurement overrules. `null` when you set none. */
    readonly manual: ContentTicks | null;
}

/** What to show in the row's second line: your copy of this entry. */
export const matchedCopy = (entry: EntryInfo, me: MemberId | null): MatchedCopy => {
    const mine = me === null ? undefined : entry.Holders.find((h) => h.Member === me);
    return {
        path: mine?.Path ?? null,
        quickHash: entry.QuickHash,
        holding: mine?.Holding ?? null,
        map: mine?.Map ?? null,
        manual: mine?.Manual ?? null,
    };
};

/** The shift as whole milliseconds, which is the unit a person nudges in. Unset is none. */
export const nudgedBy = (manual: ContentTicks | null): number =>
    manual === null ? 0 : Math.round(manual / TICKS_PER_MS);

/**
 * The shift, written out, including when there is none.
 *
 * Said even at zero, because a control with nothing beside it does not say what it does. The
 * sign is always there on anything but zero: "120 ms" alone says how far and not which way.
 */
export const shiftTextMs = (
    ms: number,
    t: (key: string, vars?: Record<string, string | number>) => string,
): string => (ms === 0 ? t('playlist.nudgeNone') : t('playlist.nudgeBy', { ms: ms > 0 ? `+${ms}` : ms }));

/** The same, for a shift still in ticks. */
export const shiftText = (
    manual: ContentTicks | null,
    t: (key: string, vars?: Record<string, string | number>) => string,
): string => shiftTextMs(nudgedBy(manual), t);

/** The copy one member matched, for anywhere the room names somebody else's file. */
export const copyOf = (entry: EntryInfo, member: MemberId): string | null =>
    entry.Holders.find((h) => h.Member === member)?.Path ?? null;
