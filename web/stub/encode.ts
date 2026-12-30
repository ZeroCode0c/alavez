/**
 * Writing a server frame the way `serde` writes it.
 *
 * A variant that carries nothing is the tag alone: `{"Type":"Ping"}`, never
 * `{"Type":"Ping","Data":null}`. Getting that wrong would make the stub more forgiving than
 * the coordinator, which is the one way a stub is worse than no stub at all.
 */

import { SERVER_UNIT_FRAMES, type ServerFrame } from '../src/wire/frames.js';

const UNIT: ReadonlySet<string> = new Set(SERVER_UNIT_FRAMES);

/** One frame, as text. */
export const encodeServerFrame = (frame: ServerFrame): string =>
    UNIT.has(frame.Type) ? JSON.stringify({ Type: frame.Type }) : JSON.stringify(frame);
