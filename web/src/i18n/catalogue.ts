/**
 * English and Spanish, from the start, with identical keys in both.
 *
 * The catalogues at the repository root are the room's too — one repository, one protocol,
 * one version — so they are read rather than copied, and the room's own strings were merged
 * into them rather than kept as an overlay beside this file. One file per language, no
 * duplicated string, nothing that can drift.
 *
 * Machine-facing text (the wire, logs) stays in English and is not here.
 */

import sharedEn from '../../../i18n/en.json';
import sharedEs from '../../../i18n/es.json';

/** A string, or the forms a count chooses between. */
export type Entry = string | { readonly one: string; readonly other: string };

/** Everything one language says. */
export type Catalogue = Readonly<Record<string, Entry>>;

/** The languages the room speaks. English is the base. */
export const LANGUAGES = ['en', 'es'] as const;

/** One of them. */
export type Language = (typeof LANGUAGES)[number];

const withoutMeta = (c: Record<string, unknown>): Catalogue => {
    const { _meta: _ignored, ...rest } = c;
    return rest as Catalogue;
};

/** What the repository shares with the agent and the coordinator. */
export const SHARED: Readonly<Record<Language, Catalogue>> = {
    en: withoutMeta(sharedEn as Record<string, unknown>),
    es: withoutMeta(sharedEs as Record<string, unknown>),
};

/** Everything one language says. */
export const catalogueFor = (language: Language): Catalogue => SHARED[language];

/** What each language calls itself. */
export const LANGUAGE_NAMES: Readonly<Record<Language, string>> = {
    en: (sharedEn as { _meta: { name: string } })._meta.name,
    es: (sharedEs as { _meta: { name: string } })._meta.name,
};

/**
 * Which language to speak, from what the browser asks for.
 *
 * Not a setting anybody has to find: the browser already knows, and a question the program can
 * answer itself is not worth asking (`PHILOSOPHY.md`, *the abstractions complete themselves*).
 */
export const chooseLanguage = (
    requested: readonly string[],
    override: string | null = null,
): Language => {
    const wanted = override === null ? requested : [override, ...requested];
    for (const tag of wanted) {
        const base = tag.toLowerCase().split('-')[0];
        const hit = LANGUAGES.find((l) => l === base);
        if (hit !== undefined) return hit;
    }
    return 'en';
};
