/**
 * Saying things.
 *
 * `t('key', params)` looks a key up, picks a plural form if the entry has them and fills in
 * `{braces}`. A missing key comes back as the key itself rather than as an empty space, so a
 * gap in a catalogue is visible instead of invisible.
 */

import { catalogueFor, type Catalogue, type Entry, type Language } from './catalogue.js';

/** The values a string interpolates. */
export type Params = Readonly<Record<string, string | number>>;

/** Something the room says: a key, and what it interpolates. */
export interface Phrase {
    readonly key: string;
    readonly params?: Params;
}

/** Looks keys up in one language. */
export interface Speaker {
    /** Which language this is. */
    readonly language: Language;
    /** One key, with its values. */
    readonly t: (key: string, params?: Params) => string;
    /** One phrase, as the room's own modules build them. */
    readonly say: (phrase: Phrase) => string;
}

const fill = (template: string, params: Params | undefined): string => {
    if (params === undefined) return template;
    return template.replace(/\{(\w+)\}/g, (whole, name: string) => {
        const value = params[name];
        return value === undefined ? whole : String(value);
    });
};

const pick = (entry: Entry, language: Language, params: Params | undefined): string => {
    if (typeof entry === 'string') return entry;
    const count = params?.['count'];
    if (typeof count !== 'number') return entry.other;
    const form = new Intl.PluralRules(language).select(count);
    return form === 'one' ? entry.one : entry.other;
};

/** Makes a speaker for one language. */
export const speakerFor = (language: Language, catalogue: Catalogue = catalogueFor(language)): Speaker => {
    const t = (key: string, params?: Params): string => {
        const entry = catalogue[key];
        // A key with nothing behind it reads as the key. Silence would hide the gap; this
        // shows it, in the one place somebody is looking.
        if (entry === undefined) return key;
        return fill(pick(entry, language, params), params);
    };
    return { language, t, say: (phrase) => t(phrase.key, phrase.params) };
};

export { catalogueFor, chooseLanguage, LANGUAGES, LANGUAGE_NAMES } from './catalogue.js';
export type { Catalogue, Entry, Language } from './catalogue.js';
