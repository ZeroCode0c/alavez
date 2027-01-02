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

test('the link the room hands out is a link to the room', () => {
    // This is the one a person is actually given: the room's own address, with the token in
    // the path, as the "copy" button beside it writes it. It used to be refused outright --
    // "it carries no room token" -- so the invitation did not work on the half that needs it
    // most, and you had to rewrite it by hand into ?room=. There is one invite link now.
    const invite = parseRoomLink('http://192.0.2.10:8787/n/tok-9');
    assert.equal(invite.token, 'tok-9');
    assert.equal(invite.socketUrl, 'ws://192.0.2.10:8787/ws?room=tok-9');
    assert.equal(invite.baseUrl, 'http://192.0.2.10:8787');

    // A trailing slash is the same link; browsers add one.
    assert.equal(parseRoomLink('http://192.0.2.10:8787/n/tok-9/').socketUrl, invite.socketUrl);
});

test('a link copied out of a browser works, scheme and all', () => {
    // What somebody copies is an address, not a scheme they chose.
    const plain = parseRoomLink('http://192.0.2.10:8787/n/tok-9?room=tok-9');
    // The socket is at /ws and nowhere else: /n/<token> is where the *room* lives, and a
    // coordinator answers an upgrade there with the page, not with a socket. Asserting the
    // path through to the socket, as this once did, pinned a URL that could not connect.
    assert.equal(plain.socketUrl, 'ws://192.0.2.10:8787/ws?room=tok-9');
    assert.equal(plain.baseUrl, 'http://192.0.2.10:8787');

    const secure = parseRoomLink('https://example.invalid/?room=tok-9');
    assert.equal(secure.socketUrl, 'wss://example.invalid/ws?room=tok-9');
    assert.equal(secure.baseUrl, 'https://example.invalid');

    // A path that is neither the room's nor the root is somebody's reverse proxy: kept.
    assert.equal(
        parseRoomLink('https://example.invalid/alavez/ws?room=tok-9').socketUrl,
        'wss://example.invalid/alavez/ws?room=tok-9',
    );
});

test('a link with no token is not a link to a room', () => {
    assert.throws(() => parseRoomLink('ws://host:8787/ws'), /no room token/);
    assert.throws(() => parseRoomLink('ws://host:8787/ws?room='), /no room token/);
    assert.throws(() => parseRoomLink('not a url'), /not a URL/);
    assert.throws(() => parseRoomLink('ftp://host/?room=a'), /not one of/);
});

test('the link a browser hands over is the same link, and reads as the same room', () => {
    // A browser cannot run a command, so without this the only way into a room was to copy the
    // invite link out of the page and write `alavez-agent watch` in front of it in a terminal.
    // The Jellyfin fork this project replaced had already solved that with a scheme handler and
    // the mechanism was lost on the way here. The only thing `alavez://` must do is disappear.
    const invite = 'http://192.0.2.10:8347/n/tok-9';
    const handed = parseRoomLink(`alavez://watch?url=${encodeURIComponent(invite)}`);
    assert.deepEqual(handed, parseRoomLink(invite));

    // Some desktops hand the link over without the slashes, which puts `watch` in the path
    // instead of the host. Same link.
    assert.deepEqual(parseRoomLink(`alavez:watch?url=${encodeURIComponent(invite)}`), handed);

    // And an https room keeps its scheme through the wrapper, rather than coming out as ws://.
    const secure = parseRoomLink(`alavez://watch?url=${encodeURIComponent('https://example.invalid/n/tok-9')}`);
    assert.equal(secure.socketUrl, 'wss://example.invalid/ws?room=tok-9');
    assert.equal(secure.baseUrl, 'https://example.invalid');
});

test('a handed-over link that carries nothing to join says so', () => {
    // `alavez://` is a door anything on the web can knock on, so what it does not understand it
    // refuses rather than guesses -- and a wrapper around a wrapper would otherwise recurse.
    assert.throws(() => parseRoomLink('alavez://watch'), /wraps no link/);
    assert.throws(() => parseRoomLink('alavez://watch?url='), /wraps no link/);
    assert.throws(() => parseRoomLink('alavez://quit?url=http%3A%2F%2Fh%2Fn%2Ft'), /not something this does/);
    assert.throws(
        () => parseRoomLink(`alavez://watch?url=${encodeURIComponent('alavez://watch?url=x')}`),
        /wraps another alavez/,
    );
});

/**
 * Who the agent is the other half of.
 *
 * The bug this pins cost a week of looking in the wrong place. A member of a room has two
 * halves -- the room in a browser and the agent on a machine -- and the coordinator joins an
 * agent to a member that already exists only when the agent names one. The handover link named
 * nobody, so the agent arrived as a stranger and the coordinator did the only thing it could:
 * it made a *second* member. The browser's own row then said mpv was shut, for ever, "Add
 * videos" never came out of its disabled state, and the file dialog -- which worked perfectly
 * the whole time -- was never so much as asked for.
 *
 * The Jellyfin fork this replaced got this right and it was lost on the way here: its handover
 * was `syncplay-mpv://join?invite=...&handover=1`, and the invite "redeems into a session for
 * that same user's own account". Identity crossed the handover. Now it does here too.
 */
test('the handover says which member this agent is the other half of', () => {
    const invite = 'http://host:8347/n/tok-9';
    const handover = `alavez://watch?url=${encodeURIComponent(invite)}&member=m-7c4e`;
    const link = parseRoomLink(handover);
    assert.equal(link.member, 'm-7c4e');
    assert.equal(link.token, 'tok-9');
    assert.equal(link.socketUrl, 'ws://host:8347/ws?room=tok-9');
});

test('an invite link names nobody, because an invite is given to other people', () => {
    // The hazard this forbids: a member id inside a shared link would let somebody else's
    // agent claim your place in the room.
    for (const invite of [
        'http://host:8347/n/tok-9',
        'http://host:8347/?room=tok-9',
        'http://host:8347/n/tok-9?member=m-someone-else',
        'ws://host:8347/ws?room=tok-9&member=m-someone-else',
    ]) {
        assert.equal(parseRoomLink(invite).member, null, `${invite} should name nobody`);
    }
});

test('a handover without a member is still a room, and still names nobody', () => {
    const handover = `alavez://watch?url=${encodeURIComponent('http://host:8347/n/tok-9')}`;
    assert.equal(parseRoomLink(handover).member, null);
    assert.equal(parseRoomLink(handover).token, 'tok-9');
});

test('--member is read off the command line', () => {
    const args = parseCli(['watch', 'http://host:8347/n/tok-9', '--member', 'm-7c4e']);
    assert.equal(args.cmd, 'watch');
    assert.equal(args.cmd === 'watch' ? args.member : null, 'm-7c4e');
});

test('the run is written down unless it is told not to be', () => {
    // The default, and the reason this exists: a night nobody thought to ask about is the one
    // that has to be readable afterwards.
    const plain = parseCli(['watch', 'http://host:8347/n/tok-9']);
    assert.ok(plain.cmd === 'watch');
    assert.equal(plain.withLog, true);
    assert.equal(plain.logFile, undefined);

    const elsewhere = parseCli(['watch', 'http://host:8347/n/tok-9', '--log-file', '/tmp/sala.log']);
    assert.ok(elsewhere.cmd === 'watch');
    assert.equal(elsewhere.withLog, true);
    assert.equal(elsewhere.logFile, '/tmp/sala.log');

    const none = parseCli(['watch', 'http://host:8347/n/tok-9', '--no-log']);
    assert.ok(none.cmd === 'watch');
    assert.equal(none.withLog, false);

    // Writing it down and saying it out loud are two different questions.
    const quietButWritten = parseCli(['watch', 'http://host:8347/n/tok-9']);
    assert.ok(quietButWritten.cmd === 'watch');
    assert.equal(quietButWritten.verbose, false);
    assert.equal(quietButWritten.withLog, true);

    const loudAndUnwritten = parseCli(['watch', 'http://host:8347/n/tok-9', '-v', '--no-log']);
    assert.ok(loudAndUnwritten.cmd === 'watch');
    assert.equal(loudAndUnwritten.verbose, true);
    assert.equal(loudAndUnwritten.withLog, false);
});

test('--log-file wants a path, and the last word on logging wins', () => {
    assert.throws(() => parseCli(['watch', 'http://h/n/t', '--log-file']), (err: unknown) => {
        assert.ok(err instanceof UsageError);
        assert.equal(err.vars.option, '--log-file');
        return true;
    });

    // Naming a file after --no-log is asking for that file; --no-log after naming one is not
    // asking for any. Either way the last thing said is the thing meant.
    const named = parseCli(['watch', 'http://h/n/t', '--no-log', '--log-file', '/tmp/a.log']);
    assert.ok(named.cmd === 'watch');
    assert.equal(named.withLog, true);
    assert.equal(named.logFile, '/tmp/a.log');

    const dropped = parseCli(['watch', 'http://h/n/t', '--log-file', '/tmp/a.log', '--no-log']);
    assert.ok(dropped.cmd === 'watch');
    assert.equal(dropped.withLog, false);
});
