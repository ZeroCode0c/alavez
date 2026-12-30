/**
 * What is remembered between runs.
 *
 * The one rule with teeth: a member id belongs to the room that minted it and to no other.
 * §8.5.2 of docs/coordinator.md — inheriting a stranger's place would be the one way a room
 * could lie about who is in it.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    configPath,
    loadConfig,
    memberFor,
    rememberMember,
    saveConfig,
    suggestedName,
    updateConfig,
} from '../src/config.ts';

async function withHome<T>(body: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-config-'));
    try {
        return await body({ XDG_CONFIG_HOME: dir });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

test('nothing saved is an empty config, not an error', async () => {
    await withHome(async env => {
        assert.deepEqual(await loadConfig(env), {});
    });
});

test('a member id is filed under its own room and nowhere else', async () => {
    await withHome(async env => {
        await rememberMember('tok-one', 'm-1', env);
        await rememberMember('tok-two', 'm-9', env);
        const config = await loadConfig(env);
        assert.equal(memberFor(config, 'tok-one'), 'm-1');
        assert.equal(memberFor(config, 'tok-two'), 'm-9');
        assert.equal(memberFor(config, 'tok-three'), null, 'a room this agent has never been in');
    });
});

test('remembering one room does not forget the others', async () => {
    await withHome(async env => {
        await rememberMember('a', 'm-1', env);
        await updateConfig({ name: 'alguien' }, env);
        await rememberMember('b', 'm-2', env);
        const config = await loadConfig(env);
        assert.equal(config.name, 'alguien');
        assert.equal(memberFor(config, 'a'), 'm-1');
        assert.equal(memberFor(config, 'b'), 'm-2');
    });
});

test('the file is written for its owner alone', async () => {
    await withHome(async env => {
        await saveConfig({ name: 'alguien' }, env);
        const info = await stat(configPath(env));
        assert.equal(info.mode & 0o777, 0o600);
    });
});

test('an unreadable config does not take the agent down with it', async () => {
    await withHome(async env => {
        await saveConfig({}, env);
        await (await import('node:fs/promises')).writeFile(configPath(env), '{ not json');
        await assert.rejects(() => loadConfig(env));
    });
});

test('a config that is not an object is treated as no config', async () => {
    await withHome(async env => {
        await saveConfig({}, env);
        await (await import('node:fs/promises')).writeFile(configPath(env), '["a list"]');
        assert.deepEqual(await loadConfig(env), {});
    });
});

test('an undefined value removes a setting rather than storing a null', async () => {
    await withHome(async env => {
        await updateConfig({ name: 'alguien', mpv: '/usr/bin/mpv' }, env);
        await updateConfig({ mpv: undefined }, env);
        const text = await readFile(configPath(env), 'utf8');
        assert.ok(!text.includes('mpv'), text);
    });
});

test('a suggested name says nothing about this machine or whose it is', () => {
    const name = suggestedName({});
    assert.match(name, /^mpv-[0-9a-f]{4}$/);
    const hostname = (process.env.HOSTNAME ?? '').toLowerCase();
    if (hostname) assert.ok(!name.toLowerCase().includes(hostname));
    assert.equal(suggestedName({ ALAVEZ_NAME: 'quien sea' }), 'quien sea');
});

test('there is nowhere to put a token, because there is no token', async () => {
    await withHome(async env => {
        await updateConfig({ name: 'alguien' }, env);
        const text = await readFile(configPath(env), 'utf8');
        assert.ok(!/token|password|secret/i.test(text), text);
    });
});
