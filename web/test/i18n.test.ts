/**
 * English and Spanish, with identical keys.
 *
 * Two kinds of drift are worth catching, and neither is visible by reading: a key that exists
 * in one language and not the other, and a key the code asks for that no catalogue has. The
 * second is the common one, because adding a string is two files away from using it.
 *
 * The shared catalogues at the repository root are read, not copied, so a string cannot differ
 * between the room and the rest of the project. What the room adds is an overlay beside it.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    LANGUAGES,
    LANGUAGE_NAMES,
    SHARED,
    catalogueFor,
    chooseLanguage,
} from '../src/i18n/catalogue.js';
import { speakerFor } from '../src/i18n/index.js';

const keysOf = (c: Record<string, unknown>): string[] => Object.keys(c).sort();

describe('the catalogues', () => {
    it('say the same things in both languages', () => {
        expect(keysOf(SHARED.es)).toEqual(keysOf(SHARED.en));
    });

    it('are one file per language, with nothing layered over them', () => {
        // One string, one place. The room's strings were merged into the shared catalogues
        // rather than kept as an overlay, so there is no second source for a key to come from
        // and nothing that can quietly override anything.
        expect(catalogueFor('en')).toEqual(SHARED.en);
        expect(catalogueFor('es')).toEqual(SHARED.es);
    });

    it('agree about which entries have plural forms', () => {
        for (const language of LANGUAGES) {
            const catalogue = catalogueFor(language);
            for (const [key, entry] of Object.entries(catalogue)) {
                const other = catalogueFor(language === 'en' ? 'es' : 'en')[key];
                expect(typeof entry, key).toBe(typeof other);
                if (typeof entry !== 'string') {
                    expect(Object.keys(entry).sort(), key).toEqual(['one', 'other']);
                }
            }
        }
    });

    it('leave nothing empty', () => {
        for (const language of LANGUAGES) {
            for (const [key, entry] of Object.entries(catalogueFor(language))) {
                const forms = typeof entry === 'string' ? [entry] : [entry.one, entry.other];
                for (const form of forms) expect(form.trim(), `${language}:${key}`).not.toBe('');
            }
        }
    });

    it('name themselves', () => {
        expect(LANGUAGE_NAMES).toEqual({ en: 'English', es: 'Español' });
    });
});

/** Every key the sources ask for by name. */
const keysUsedInCode = (): Set<string> => {
    const found = new Set<string>();
    const walk = (dir: string): void => {
        for (const item of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, item.name);
            if (item.isDirectory()) {
                walk(path);
                continue;
            }
            if (!/\.tsx?$/.test(item.name)) continue;
            // Comments mention keys as examples, and an example is not a use.
            const source = readFileSync(path, 'utf8')
                .replace(/\/\*[\s\S]*?\*\//g, '')
                .replace(/(^|[^:])\/\/.*$/gm, '$1');
            for (const match of source.matchAll(/\bt\(\s*'([a-z][\w.]+)'/gi)) found.add(match[1]!);
            for (const match of source.matchAll(/\bkey:\s*'([a-z][\w.]+)'/gi)) found.add(match[1]!);
        }
    };
    walk('src');
    walk('stub');
    return found;
};

/**
 * Keys the code builds rather than writes out: the narration the room sends as text, and the
 * two it assembles from an enum.
 */
const BUILT_AT_RUNTIME = [
    'now.playing',
    'now.paused',
    'now.waiting',
    'now.idle',
    'link.over.left',
    'link.over.unknownRoom',
    'link.over.superseded',
    'member.abandoned',
    'member.reference',
    'member.mpvClosed',
    'member.buffering',
    'member.sittingOut',
    'member.aligning',
    'member.synced',
    'member.here',
    'room.memberJoined',
    'room.memberReturned',
    'room.memberAbandoned',
    'room.memberLeft',
];

describe('what the code asks for', () => {
    it('exists in both languages', () => {
        const asked = [...keysUsedInCode(), ...BUILT_AT_RUNTIME].sort();
        expect(asked.length).toBeGreaterThan(30);
        for (const language of LANGUAGES) {
            const catalogue = catalogueFor(language);
            const missing = asked.filter((key) => catalogue[key] === undefined);
            expect(missing, language).toEqual([]);
        }
    });
});

describe('saying one thing', () => {
    const en = speakerFor('en');
    const es = speakerFor('es');

    it('fills in what it is given', () => {
        expect(en.t('member.you', { name: 'Pilar' })).toBe('Pilar · you');
        expect(es.t('member.you', { name: 'Pilar' })).toBe('Pilar · tú');
    });

    it('chooses a plural form by the count', () => {
        expect(en.t('availability.toAlign', { count: 1 })).toBe('1 to align');
        expect(en.t('availability.toAlign', { count: 3 })).toBe('3 to align');
        expect(es.t('availability.missingOthers', { count: 1 })).toBe('al otro le falta');
        expect(es.t('availability.missingOthers', { count: 3 })).toBe('a los otros 3 les falta');
    });

    it('says a phrase the room built', () => {
        expect(en.say({ key: 'availability.some', params: { have: 3, total: 4 } })).toBe('3 of 4');
    });

    it('shows a gap instead of hiding it', () => {
        expect(en.t('nothing.like.this')).toBe('nothing.like.this');
    });

    it('leaves a brace alone when nothing fills it', () => {
        expect(en.t('availability.missing', {})).toBe('{names} do not have it');
    });
});

describe('which language to speak', () => {
    it('is whatever the browser already asked for', () => {
        expect(chooseLanguage(['es-419', 'en-US'])).toBe('es');
        expect(chooseLanguage(['en-GB'])).toBe('en');
        expect(chooseLanguage(['fr-FR', 'es-ES'])).toBe('es');
    });

    it('is English when the browser wants something nobody has written', () => {
        expect(chooseLanguage(['ja-JP'])).toBe('en');
        expect(chooseLanguage([])).toBe('en');
    });

    it('can be overridden, for looking at the other one', () => {
        expect(chooseLanguage(['en-GB'], 'es')).toBe('es');
        expect(chooseLanguage(['en-GB'], 'zz')).toBe('en');
    });
});
