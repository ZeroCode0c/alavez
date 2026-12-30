/**
 * What the agent remembers between runs, which is almost nothing.
 *
 * There are no accounts, so there is no token to store and nothing to log out of. What is kept
 * is the name the person chose, their language, and **one member id per room** — because an id
 * means something only inside the room that minted it (§8.5.2 of `docs/coordinator.md`).
 * Presenting last night's id to a new room would be asking for a stranger's place, so ids are
 * filed under the room they came from and never reused anywhere else.
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface Config {
    /** What to call yourself, until you type over it. */
    name?: string;
    lang?: string;
    /** The mpv binary, when it is not on the path. */
    mpv?: string;
    /** Where your copies live: where the file dialog opens. */
    mediaDir?: string;
    /** Member ids, keyed by the room id that minted them. */
    members?: Record<string, string>;
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
    const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
        ? env.XDG_CONFIG_HOME
        : path.join(env.HOME ?? os.homedir(), '.config');
    return path.join(base, 'alavez');
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
    return path.join(configDir(env), 'agent.json');
}

export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<Config> {
    try {
        const parsed: unknown = JSON.parse(await readFile(configPath(env), 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Config) : {};
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
        throw err;
    }
}

/** Written to a temporary file in the same directory and renamed over, so it is never half written. */
export async function saveConfig(config: Config, env: NodeJS.ProcessEnv = process.env): Promise<void> {
    const dir = configDir(env);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = configPath(env);
    const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
}

export async function updateConfig(
    patch: Partial<Config>,
    env: NodeJS.ProcessEnv = process.env,
): Promise<Config> {
    const config = { ...(await loadConfig(env)), ...patch };
    for (const key of Object.keys(config) as (keyof Config)[]) {
        if (config[key] === undefined) delete config[key];
    }
    await saveConfig(config, env);
    return config;
}

/** The id this room knows you by, if this room has ever known you. */
export function memberFor(config: Config, room: string): string | null {
    return config.members?.[room] ?? null;
}

/** Files the id the room minted, under that room and nowhere else. */
export async function rememberMember(
    room: string,
    member: string,
    env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
    const config = await loadConfig(env);
    await saveConfig({ ...config, members: { ...config.members, [room]: member } }, env);
}

/** A name to arrive with. Nobody is asked for one; they type over it if they care. */
export function suggestedName(env: NodeJS.ProcessEnv = process.env): string {
    const fromEnv = env.ALAVEZ_NAME?.trim();
    if (fromEnv) return fromEnv;
    return `mpv-${randomBytes(2).toString('hex')}`;
}
