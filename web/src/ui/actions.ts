/**
 * What a person can do in a room, which is everything.
 *
 * There is no owner, no admin and no permission, so nothing here takes a "may I": anybody can
 * add, reorder, remove, play, pause and invite. If a button ever needs to be hidden from
 * somebody, the feature is wrong rather than the button (`PHILOSOPHY.md`, *zero bureaucracy*).
 */

import type { EntryId } from '../wire/ids.js';

/** Everything the interface can ask for. */
export interface Actions {
    /** Start this entry, from the top. Whether or not everybody has it. */
    readonly watch: (entry: EntryId) => void;
    /** Hold everybody here. */
    readonly pause: () => void;
    /** Carry on from where it was held. */
    readonly resume: () => void;
    /** Take an entry out of the playlist. */
    readonly remove: (entry: EntryId) => void;
    /** Move an entry, counted from the start of the playlist. */
    readonly move: (entry: EntryId, to: number) => void;
    /** Say something to the room. */
    readonly say: (text: string) => void;
    /** Type over the name you were given. */
    readonly rename: (name: string) => void;
    /** Names the room, or clears the name with an empty string. Anybody may do either. */
    readonly renameRoom: (name: string) => void;
    /** Open this machine's own file dialog, through the agent. */
    readonly addVideos: () => void;
    /**
     * Say which of your files this entry is, through the same dialog.
     *
     * Not the same as [`addVideos`]: the answer is a copy declared against an entry that
     * already exists, never a new one. It is the only way to bring a *different rip* of
     * something already in the playlist, which is what this whole program is for -- and until
     * it existed, the only way to say it was `give <n> <path>` at the agent's terminal.
     */
    readonly claimCopy: (entry: EntryId) => void;
    /**
     * Shift your own copy of an entry, in whole milliseconds, absolute and not a delta.
     *
     * Yours alone: it changes where *your* player sits on the room's timeline and nobody
     * else's picture moves. It outlives every measurement, which is the point -- it is your
     * standing opinion about your own file. Until it was here the only way to set one was
     * `Alt`-arrows over mpv's own window.
     */
    readonly nudge: (entry: EntryId, ms: number) => void;
    /**
     * How far out of step you will put up with on this machine, in whole milliseconds.
     *
     * `null` hands it back to the measurement. A number only ever buys *more* room: the
     * coordinator keeps the larger of it and what your line measures, because being held closer
     * than your own measurement error is what makes a picture stutter.
     */
    readonly setSlack: (ms: number | null) => void;
    /**
     * Fluency over being in step, on your own machine: nothing moves your picture while it runs.
     *
     * Not a bigger tolerance. A tolerance is how far out is worth correcting; this is the answer
     * that no correction is, which is the only setting that can promise a picture nothing will
     * happen to. The room carries it so everybody can see whose row is drifting on purpose.
     */
    readonly setSmooth: (on: boolean) => void;
    /** Go, on purpose. Off the list at once. */
    readonly leave: () => void;
}
