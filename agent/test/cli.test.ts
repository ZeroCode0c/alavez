/** Reading the command line, and reading an invite link. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCli, UsageError } from '../src/cli.ts';
import { parseRoomLink } from '../src/link.ts';

test('watching a room needs only the link', () => {
    const args = parseCli(['watch', 'ws://host:8787/ws?room=abc']);
    assert.ok(args.cmd === 'watch');
    assert.equal(args.link, 'ws://host:8787/ws?room=abc');
    assert.equal(args.withMpv, true);
    assert.deepEqual(args.files, []);
});

test('the options are read, and repeat where repeating makes sense', () => {
    const args = parseCli([
        'watch', 'ws://host/ws?room=abc',
        '--name', 'alguien',
        '--file', '/media/a.mkv',
        '--file', '/media/b.mkv',
        '--mpv', '/usr/bin/mpv',
        '--mpv-arg', '--fullscreen',
        '--mpv-arg', '--vo=gpu',
        '--verbose',
    ]);
    assert.ok(args.cmd === 'watch');
    assert.equal(args.name, 'alguien');
    assert.deepEqual(args.files, ['/media/a.mkv', '/media/b.mkv']);
    assert.equal(args.mpv, '/usr/bin/mpv');
    assert.deepEqual(args.mpvArgs, ['--fullscreen', '--vo=gpu']);
    assert.equal(args.verbose, true);
});

test('an option with no value says which option, rather than taking the next one', () => {
    assert.throws(() => parseCli(['watch', 'ws://h/ws?room=a', '--name', '--verbose']), (err: unknown) => {
        assert.ok(err instanceof UsageError);
        assert.equal(err.key, 'cli.missingValue');
        assert.equal(err.vars.option, '--name');
        return true;
    });
});

test('no arguments is help, and so is asking for it', () => {
    assert.equal(parseCli([]).cmd, 'help');
    assert.equal(parseCli(['help']).cmd, 'help');
    assert.equal(parseCli(['--help']).cmd, 'help');
    assert.equal(parseCli(['watch', 'ws://h/ws?room=a', '--help']).cmd, 'help');
    assert.equal(parseCli(['version']).cmd, 'version');
});

test('a command that is not one, or a second link, is refused', () => {
    assert.throws(() => parseCli(['dance']), UsageError);
    assert.throws(() => parseCli(['watch', 'ws://a/ws?room=1', 'ws://b/ws?room=2']), UsageError);
    assert.throws(() => parseCli(['watch', 'ws://a/ws?room=1', '--nope']), UsageError);
    assert.throws(() => parseCli(['watch']), UsageError);
});

test('a link carries the coordinator and the token and nothing else', () => {
    const link = parseRoomLink('ws://192.0.2.10:8787/ws?room=tok-9');
    assert.equal(link.token, 'tok-9');
    assert.equal(link.socketUrl, 'ws://192.0.2.10:8787/ws?room=tok-9');
    assert.equal(link.baseUrl, 'http://192.0.2.10:8787');
});

test('a link copied out of a browser works, scheme and all', () => {
    // What somebody copies is an address, not a scheme they chose.
    const plain = parseRoomLink('http://192.0.2.10:8787/n/tok-9?room=tok-9');
    assert.equal(plain.socketUrl, 'ws://192.0.2.10:8787/n/tok-9?room=tok-9');
    assert.equal(plain.baseUrl, 'http://192.0.2.10:8787');

    const secure = parseRoomLink('https://example.invalid/?room=tok-9');
    assert.equal(secure.socketUrl, 'wss://example.invalid/ws?room=tok-9');
    assert.equal(secure.baseUrl, 'https://example.invalid');
});

test('a link with no token is not a link to a room', () => {
    assert.throws(() => parseRoomLink('ws://host:8787/ws'), /no room token/);
    assert.throws(() => parseRoomLink('ws://host:8787/ws?room='), /no room token/);
    assert.throws(() => parseRoomLink('not a url'), /not a URL/);
    assert.throws(() => parseRoomLink('ftp://host/?room=a'), /not one of/);
});
