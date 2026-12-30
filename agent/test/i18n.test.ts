/** Both catalogues, and what happens to a key that is in neither. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { available, BASE_LANG, catalogs, matchLang, resolveLang, setLang, t } from '../src/i18n.ts';

test('every key in the base catalogue is in every other one', () => {
    const base = Object.keys(catalogs[BASE_LANG] as Record<string, unknown>).sort();
    for (const code of available()) {
        if (code === BASE_LANG) continue;
        const other = Object.keys(catalogs[code] as Record<string, unknown>).sort();
        assert.deepEqual(other, base, `${code} does not have the same keys`);
    }
});

test('the placeholders in a translation are the ones in the original', () => {
    const placeholders = (text: string): string[] =>
        [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1] as string).sort();
    const base = catalogs[BASE_LANG] as Record<string, string>;
    for (const code of available()) {
        if (code === BASE_LANG) continue;
        for (const [key, value] of Object.entries(catalogs[code] as Record<string, string>)) {
            if (typeof value !== 'string' || typeof base[key] !== 'string') continue;
            assert.deepEqual(
                placeholders(value),
                placeholders(base[key]),
                `${code} ${key}: different placeholders`,
            );
        }
    }
});

test('a locale becomes a language, and nonsense becomes nothing', () => {
    assert.equal(matchLang('es_AR.UTF-8'), 'es');
    assert.equal(matchLang('ES'), 'es');
    assert.equal(matchLang('en-GB'), 'en');
    assert.equal(matchLang('C'), '');
    assert.equal(matchLang('POSIX'), '');
    assert.equal(matchLang('qq'), '');
    assert.equal(matchLang(undefined), '');
});

test('the environment wins, then the saved choice, then the system, then English', () => {
    assert.deepEqual(resolveLang({ ALAVEZ_LANG: 'es', LANG: 'en_GB' }, 'en'), {
        code: 'es',
        origin: 'env',
    });
    assert.deepEqual(resolveLang({ LANG: 'en_GB' }, 'es'), { code: 'es', origin: 'config' });
    assert.deepEqual(resolveLang({ LC_ALL: 'es_MX.UTF-8' }), { code: 'es', origin: 'system' });
    assert.deepEqual(resolveLang({}), { code: 'en', origin: 'default' });
});

test('a key that is nowhere is itself, rather than nothing', () => {
    setLang('es');
    assert.equal(t('this.key.does.not.exist'), 'this.key.does.not.exist');
    setLang('en');
});

test('only the variables that were passed are filled in', () => {
    setLang('en');
    assert.equal(t('agent.connecting', { url: 'ws://host/ws' }), 'Connecting to ws://host/ws…');
    assert.equal(t('agent.connecting'), 'Connecting to {url}…', 'a missing one is left alone');
});

test('Spanish is Spanish and English is English', () => {
    setLang('es');
    assert.equal(t('member.reference'), 'lleva el tiempo');
    setLang('en');
    assert.equal(t('member.reference'), 'keeps the time');
});
