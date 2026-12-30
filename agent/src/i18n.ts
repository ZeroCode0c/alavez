/**
 * The agent speaks the language of the person at the keyboard.
 *
 * English is the base and every other catalogue falls back to it key by key, so a half
 * translated catalogue is still usable. The keys are the room's keys wherever one already
 * fits: the agent and the browser are two faces of the same room and should not invent two
 * words for the same thing.
 */
import en from '../i18n/en.json' with { type: 'json' };
import es from '../i18n/es.json' with { type: 'json' };

export type CatalogValue = string | { one: string; other: string };
export type Catalog = Record<string, CatalogValue>;
export type LangOrigin = 'env' | 'config' | 'system' | 'default';

export const catalogs: Record<string, Catalog> = { en, es };
export const BASE_LANG = 'en';

let current = BASE_LANG;

export function available(): string[] {
    return Object.keys(catalogs);
}

export function languageName(code: string): string {
    const name = catalogs[code]?.['_meta.name'];
    return typeof name === 'string' ? name : code;
}

/** `es_AR.UTF-8`, `es-MX`, `ES` become `es`; `C`, `POSIX` and anything unknown become nothing. */
export function matchLang(tag: string | undefined | null): string {
    if (!tag) return '';
    const code = tag.trim().toLowerCase().split(/[._@-]/)[0] ?? '';
    if (code === 'c' || code === 'posix') return '';
    return code in catalogs ? code : '';
}

/** `ALAVEZ_LANG`, then the saved choice, then `LC_ALL`/`LC_MESSAGES`/`LANG`, then English. */
export function resolveLang(env: NodeJS.ProcessEnv, saved?: string): { code: string; origin: LangOrigin } {
    const fromEnv = matchLang(env.ALAVEZ_LANG);
    if (fromEnv) return { code: fromEnv, origin: 'env' };
    const fromConfig = matchLang(saved);
    if (fromConfig) return { code: fromConfig, origin: 'config' };
    const fromSystem = matchLang([env.LC_ALL, env.LC_MESSAGES, env.LANG].find(v => v && v.length > 0));
    if (fromSystem) return { code: fromSystem, origin: 'system' };
    return { code: BASE_LANG, origin: 'default' };
}

export function setLang(code: string): void {
    current = code in catalogs ? code : BASE_LANG;
}

export function getLang(): string {
    return current;
}

function lookup(key: string, vars: Record<string, unknown>): string | undefined {
    for (const code of [current, BASE_LANG]) {
        const value = catalogs[code]?.[key];
        if (typeof value === 'string') return value;
        if (value && typeof value === 'object') return Number(vars.count) === 1 ? value.one : value.other;
    }
    return undefined;
}

/** Translates `key`, filling in only the `{vars}` that were passed. An unknown key is itself. */
export function t(key: string, vars: Record<string, unknown> = {}): string {
    const text = lookup(key, vars) ?? key;
    return text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name]) : whole));
}
