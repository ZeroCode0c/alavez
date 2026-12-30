/**
 * The two things that are too big for a WebSocket frame, over HTTP on the same port.
 *
 * A representative frame is a few kilobytes of JPEG and a feature track is about 1.1 MB for a
 * two-hour film. Both are uploaded once and referred to afterwards: the frame by the
 * `ThumbnailId` the coordinator answers with, the track by the entry it belongs to.
 *
 * The room token travels in the `Alavez-Room` header rather than in the query, so it does not
 * end up in an access log — the coordinator accepts either and documents the header for exactly
 * that reason. There is nothing else to authenticate with and nothing else to check: holding
 * the token is the whole of membership, and no member id is sent because the coordinator does
 * not ask for one.
 */
import type { EntryId, ThumbnailId } from './proto.ts';

/** What `fetch` will take as a body here, without dragging the DOM library in for one name. */
type FetchBody = NonNullable<NonNullable<Parameters<typeof fetch>[1]>['body']>;

/** The header the coordinator reads the room token from. Its own `http::ROOM_HEADER`. */
export const ROOM_HEADER = 'alavez-room';

export interface UploadTarget {
    baseUrl: string;
    token: string;
}

/** A base URL with or without its trailing slash is the same base URL. */
function at(target: UploadTarget, path: string): string {
    return `${target.baseUrl.replace(/\/+$/, '')}${path}`;
}

function headers(target: UploadTarget, contentType: string): Record<string, string> {
    return {
        'content-type': contentType,
        [ROOM_HEADER]: target.token,
    };
}

/** Uploads a frame and returns the id the room will refer to it by. */
export async function uploadThumbnail(
    target: UploadTarget,
    jpeg: Uint8Array,
    fetchImpl: typeof fetch = fetch,
): Promise<ThumbnailId> {
    const response = await fetchImpl(at(target, '/thumb'), {
        method: 'POST',
        headers: headers(target, 'image/jpeg'),
        body: jpeg as unknown as FetchBody,
    });
    if (!response.ok) throw new Error(`POST /thumb answered ${response.status}`);
    // The answer is JSON: `{ "Thumbnail": "<id>" }`, the same PascalCase as the wire.
    const body: unknown = await response.json();
    const id =
        body && typeof body === 'object' && typeof (body as { Thumbnail?: unknown }).Thumbnail === 'string'
            ? (body as { Thumbnail: string }).Thumbnail.trim()
            : '';
    if (!id) throw new Error('POST /thumb answered with no id');
    return id;
}

/** Turns a feature track into the bytes that go on the wire: raw f32, little-endian. */
export function trackBytes(features: Float32Array): Uint8Array {
    const out = new Uint8Array(features.length * 4);
    const view = new DataView(out.buffer);
    for (let i = 0; i < features.length; i++) view.setFloat32(i * 4, features[i] as number, true);
    return out;
}

/**
 * Uploads the complete feature track of an entry.
 *
 * Only the member whose copy defines that entry's timeline has anything to upload: everybody
 * else is measured *against* this. Until it arrives the entry is not `alignable` and members
 * with a different copy wait, rather than failing.
 */
export async function uploadFeatureTrack(
    target: UploadTarget,
    entry: EntryId,
    features: Float32Array,
    fetchImpl: typeof fetch = fetch,
): Promise<void> {
    const response = await fetchImpl(at(target, `/track/${encodeURIComponent(entry)}`), {
        method: 'POST',
        headers: headers(target, 'application/octet-stream'),
        body: trackBytes(features) as unknown as FetchBody,
    });
    // 204, with nothing to say: the entry is alignable now and the room will announce it.
    if (!response.ok) throw new Error(`POST /track answered ${response.status}`);
}
