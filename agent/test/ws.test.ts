/**
 * The WebSocket framing the stub serves.
 *
 * The stub exists so the agent needs no dependency to be tested, and this file is what makes
 * that claim honest: the handshake value is the one RFC 6455 gives as an example, and the frame
 * reader is checked against masked frames, split frames, fragmented frames and frames at the
 * three payload-length boundaries.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptKey, frame, OPCODE, parseFrame } from '../src/stub/ws.ts';

/** A client frame: masked, as a client must send them. */
function clientFrame(opcode: number, payload: Buffer, mask = Buffer.from([1, 2, 3, 4])): Buffer {
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] = (masked[i] as number) ^ (mask[i % 4] as number);
    const length = masked.length;
    let header: Buffer;
    if (length < 126) {
        header = Buffer.alloc(2);
        header[1] = 0x80 | length;
    } else if (length < 65536) {
        header = Buffer.alloc(4);
        header[1] = 0x80 | 126;
        header.writeUInt16BE(length, 2);
    } else {
        header = Buffer.alloc(10);
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(length), 2);
    }
    header[0] = 0x80 | opcode;
    return Buffer.concat([header, mask, masked]);
}

test('the handshake value is the one in the RFC', () => {
    assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('a masked client frame is unmasked', () => {
    const parsed = parseFrame(clientFrame(OPCODE.text, Buffer.from('hola', 'utf8')));
    assert.ok(parsed);
    assert.equal(parsed.payload.toString('utf8'), 'hola');
    assert.equal(parsed.opcode, OPCODE.text);
    assert.equal(parsed.fin, true);
});

test('the three payload-length forms all read back', () => {
    for (const size of [0, 1, 125, 126, 127, 65535, 65536, 70000]) {
        const payload = Buffer.alloc(size, 0x61);
        const parsed = parseFrame(clientFrame(OPCODE.text, payload));
        assert.ok(parsed, `size ${size}`);
        assert.equal(parsed.payload.length, size, `size ${size}`);
        assert.equal(parsed.size, clientFrame(OPCODE.text, payload).length);
    }
});

test('half a frame is not a frame yet', () => {
    const whole = clientFrame(OPCODE.text, Buffer.from('a thirty character payload ok!', 'utf8'));
    for (let cut = 0; cut < whole.length; cut++) {
        assert.equal(parseFrame(whole.subarray(0, cut)), null, `cut at ${cut}`);
    }
    assert.ok(parseFrame(whole));
});

test('a frame says how much of the buffer it took, so the next one can be read', () => {
    const a = clientFrame(OPCODE.text, Buffer.from('one', 'utf8'));
    const b = clientFrame(OPCODE.text, Buffer.from('two', 'utf8'));
    const both = Buffer.concat([a, b]);
    const first = parseFrame(both);
    assert.ok(first);
    assert.equal(first.payload.toString(), 'one');
    const second = parseFrame(both.subarray(first.size));
    assert.ok(second);
    assert.equal(second.payload.toString(), 'two');
});

test('a server frame is not masked, which is what a client expects', () => {
    const built = frame(OPCODE.text, Buffer.from('hola', 'utf8'));
    assert.equal(built[0], 0x81, 'FIN and the text opcode');
    assert.equal(built[1], 4, 'the length, with no mask bit');
    assert.equal(built.subarray(2).toString('utf8'), 'hola');
});

test('a frame that claims more than a buffer can hold is refused rather than believed', () => {
    const header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 2);
    assert.throws(() => parseFrame(header), /too large/);
});

test('control frames are told apart from data', () => {
    assert.equal(parseFrame(clientFrame(OPCODE.ping, Buffer.alloc(0)))?.opcode, OPCODE.ping);
    assert.equal(parseFrame(clientFrame(OPCODE.close, Buffer.alloc(0)))?.opcode, OPCODE.close);
    const continuation = clientFrame(OPCODE.continuation, Buffer.from('rest'));
    continuation[0] = OPCODE.continuation; // no FIN: there is more coming
    const parsed = parseFrame(continuation);
    assert.equal(parsed?.fin, false);
    assert.equal(parsed?.opcode, OPCODE.continuation);
});
