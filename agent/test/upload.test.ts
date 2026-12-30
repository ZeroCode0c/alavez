/** The two uploads: what goes in the body, and what goes in the headers. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    ROOM_HEADER,
    trackBytes,
    uploadFeatureTrack,
    uploadThumbnail,
} from '../src/upload.ts';

const target = { baseUrl: 'http://127.0.0.1:1/', token: 'tok-9' };

function recorder(answer: Response): { calls: Array<[string, RequestInit]>; fetch: typeof fetch } {
    const calls: Array<[string, RequestInit]> = [];
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push([String(url), init ?? {}]);
        return answer;
    }) as unknown as typeof fetch;
    return { calls, fetch: impl };
}

test('a feature track is raw little-endian floats, four bytes each', () => {
    const bytes = trackBytes(Float32Array.from([0, 0.5, -0.25]));
    assert.equal(bytes.length, 12);
    const view = new DataView(bytes.buffer);
    assert.equal(view.getFloat32(0, true), 0);
    assert.equal(view.getFloat32(4, true), 0.5);
    assert.equal(view.getFloat32(8, true), -0.25);
});

test('a two-hour track is the 1.1 MB the design says it is', () => {
    assert.equal(trackBytes(new Float32Array(2 * 3600 * 40)).length, 1_152_000);
});

test('the frame goes to /thumb and comes back as the id the room will use', async () => {
    // The coordinator answers JSON in the wire's own PascalCase, not a bare id.
    const { calls, fetch: impl } = recorder(Response.json({ Thumbnail: 't-7' }));
    const id = await uploadThumbnail(target, new Uint8Array([0xff, 0xd8]), impl);
    assert.equal(id, 't-7');
    assert.equal(calls[0]?.[0], 'http://127.0.0.1:1/thumb', 'a trailing slash in the base is not a path');
    assert.equal(calls[0]?.[1].method, 'POST');
});

test('the track goes to the entry it belongs to, with the entry id escaped', async () => {
    const { calls, fetch: impl } = recorder(new Response(null, { status: 204 }));
    await uploadFeatureTrack(target, 'e/1 odd', Float32Array.from([1]), impl);
    assert.match(calls[0]?.[0] ?? '', /\/track\/e%2F1%20odd$/);
});

test('the room token travels in a header, not in the query, so a log does not keep it', async () => {
    const { calls, fetch: impl } = recorder(Response.json({ Thumbnail: 't-1' }));
    await uploadThumbnail(target, new Uint8Array([1]), impl);
    const headers = calls[0]?.[1].headers as Record<string, string>;
    assert.equal(headers[ROOM_HEADER], 'tok-9', 'the name the coordinator actually reads');
    assert.equal(ROOM_HEADER, 'alavez-room');
    assert.ok(!(calls[0]?.[0] ?? '').includes('tok-9'), calls[0]?.[0]);
    // And nothing else goes with it: the coordinator never asks who is uploading.
    assert.deepEqual(Object.keys(headers).sort(), ['alavez-room', 'content-type']);
});

test('a refusal is a refusal and says what the status was', async () => {
    const { fetch: impl } = recorder(new Response('no', { status: 413 }));
    await assert.rejects(() => uploadThumbnail(target, new Uint8Array([1]), impl), /413/);
    await assert.rejects(
        () => uploadFeatureTrack(target, 'e1', Float32Array.from([1]), impl),
        /413/,
    );
});

test('an answer with no id is not an id', async () => {
    for (const answer of [Response.json({ Thumbnail: '  ' }), Response.json({}), Response.json('t-1')]) {
        const { fetch: impl } = recorder(answer);
        await assert.rejects(() => uploadThumbnail(target, new Uint8Array([1]), impl), /no id/);
    }
});
