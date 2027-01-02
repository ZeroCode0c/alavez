/**
 * Obeying the room.
 *
 * The room says what to play and when. This turns one of its commands into the three things
 * mpv understands — pause, seek, play — at the moment the room announced, and then keeps the
 * player at the position the room last gave. It decides nothing: it never pauses on its own,
 * never waits for anybody, never chooses who leads and never picks an entry.
 *
 * Positions arrive on the content timeline and are handed to the player on the local one,
 * through the entry's map and nothing else.
 *
 * Drift correction is obedience, not policy: staying at the announced position is the whole of
 * what was asked. How far is too far is the room's number — `MemberInfo.ToleranceMs` — and the
 * constants below only say *how* the correction is made, by nudging the speed when the gap is
 * small enough to be absorbed and by seeking when it is not.
 *
 * That sentence used to be half true. The seek threshold was the room's number, but the nudge
 * had a hard floor of sixty milliseconds under it, so a member the room had explicitly allowed
 * half a second of drift was still being bent back from sixty. On a line where the measurement
 * error alone is tens of milliseconds — a phone's hotspot — the floor is crossed by *noise*,
 * and because one correction is allowed every {@link CORRECTION.settleMs}, the noise comes out
 * as a tug on a timer. The room's number is now the only threshold there is.
 *
 * Two more things follow from the same idea, that a correction should never be louder than the
 * thing it is correcting:
 *
 * - **Nothing is done about a gap that has been seen once.** The median of the last few
 *   measurements is what a correction is decided from. A single reading is what a stalled
 *   frame, a late snapshot or a freshly re-measured clock looks like, and believing one costs
 *   a seek in the middle of a film.
 * - **A nudge closes the gap in about {@link CORRECTION.nudgeMs}, as gently as that needs.** The
 *   old shape was the other way round — whatever rate it takes, for one second — which closed a
 *   three-second gap by playing at four times speed. That is not a correction, it is a lurch. So
 *   the bend grows with the gap and the time it takes stays roughly the same, which is the
 *   sentence the other way round: *the further out you are, the more abrupt this may be.*
 *
 * And above all of it, the thing that makes the rest rarely run at all:
 *
 * **The drift is not corrected over and over, it is measured and taken out of the rate.** Two
 * copies of a film, aligned to the millisecond, still come apart: a sound card's clock is a
 * crystal and runs tens to hundreds of parts per million off anybody else's, the scale the
 * correlator measured has a residual error of its own, and the room's clock is somebody else's
 * player. None of that is noise — it is a gap that grows *linearly*, and correcting a position
 * does nothing about a rate. Left alone it walks out to the room's tolerance, gets nudged back,
 * and starts walking again: a tug every few minutes, for ever, and the only one of these
 * complaints that no amount of filtering can touch. So the slope of the gap over a clean stretch
 * is read off and folded into the playback rate, where it cancels the cause. In the steady state
 * corrections do not get smaller, they stop.
 *
 * `SourceMap.Scale` is the difference between two *copies*, measured from their audio by the
 * coordinator. The trim is the difference between two *clocks*, measured from the gap by the
 * agent. Neither is guessed; the second one is simply not visible in a file.
 */
import type { Command, EntryId } from './proto.ts';
import {
    baseRate,
    contentTicks,
    localTicks,
    toContent,
    toLocal,
    TICKS_PER_MS,
    type ContentTicks,
    type LocalTicks,
    type SourceMap,
    type WireTime,
} from './ticks.ts';

/** How the gap is closed. Milliseconds of content time. */
export const CORRECTION = {
    /**
     * The least gap worth touching, for a room that has not said what it allows.
     *
     * A floor under the room's `ToleranceMs`, not a threshold of its own: it applies for the
     * moment before the first snapshot lands, and never once the room has spoken.
     */
    floorMs: 60,
    /**
     * How long a nudge aims to take.
     *
     * The bend is then whatever closes the gap in about this long, which is how *the further out
     * you are, the firmer the correction* falls out of one division instead of a table.
     */
    nudgeMs: 10_000,
    /**
     * The gentlest bend worth making, at the near edge of the range.
     *
     * A smaller one would take longer than {@link CORRECTION.nudgeMs} and buy nothing: five per
     * cent is already under what a person can hear with the pitch corrected.
     */
    gentleNudge: 0.05,
    /**
     * The firmest, at the far edge.
     *
     * With {@link CORRECTION.nudgeMs} this is also how big a gap speed can absorb at all — two
     * seconds — and therefore where seeking takes over. One number decides both, so the two
     * cannot drift apart into a gap too big to nudge and too small to seek.
     */
    firmNudge: 0.2,
    /** A seek is never used for less than this, whatever the room's tolerance says. */
    minSeekMs: 400,
    /** How long the player is left alone after a correction, before the next is considered. */
    settleMs: 1500,
    /** How many measurements of the gap must agree before anything is done about it. */
    agreeing: 3,
    /** How many are kept; the median of them is what a correction is decided from. */
    tracked: 5,
    /**
     * How long a stretch with nobody touching the player must be before its slope is believed.
     *
     * Three minutes of the gap written down once a second. The drift being looked for is a few
     * tens of milliseconds a minute, which over a shorter stretch is indistinguishable from the
     * measurement wobbling: see {@link CORRECTION.trimFloorMsPerMin}.
     */
    trimWindowMs: 180_000,
    /** How often the gap is written down for the slope. */
    trimSampleMs: 1000,
    /**
     * The least drift, in milliseconds a minute, that is taken for real.
     *
     * Under this the slope is within what three minutes of measurement can tell apart from zero,
     * and a rate trimmed by noise is worse than a rate left alone.
     */
    trimFloorMsPerMin: 5,
    /**
     * The most the rate is ever trimmed, as a fraction.
     *
     * Ten times any crystal's error and five times any residual in a measured scale, and still a
     * fifth of the gentlest nudge: if the gap needs more than this, it is not drift and the
     * position loop is the thing that should answer it.
     */
    maxTrim: 0.002,
} as const;

/**
 * The gap at which the rate gives up and a seek takes over: more than one nudge can absorb.
 *
 * Derived, never declared. The rate is bent by at most {@link CORRECTION.maxNudge} for at most
 * {@link CORRECTION.maxNudgeMs}, so anything past their product cannot be closed by speed
 * however long it is given, and pretending otherwise is what made a three-second gap come out
 * as four times speed.
 */
export function seekableFrom(): number {
    return Math.max(CORRECTION.minSeekMs, CORRECTION.firmNudge * CORRECTION.nudgeMs);
}

/**
 * The bend that closes `gapMs` in about {@link CORRECTION.nudgeMs}, within what is bearable.
 *
 * One division and two bounds. The gentle end is there because a correction nobody can hear is
 * still a correction and may as well finish; the firm end is where a seek becomes the kinder of
 * the two, and past it {@link seekableFrom} sends the gap there instead.
 */
export function bendFor(gapMs: number): number {
    const wanted = Math.abs(gapMs) / CORRECTION.nudgeMs;
    const size = Math.min(CORRECTION.firmNudge, Math.max(CORRECTION.gentleNudge, wanted));
    return gapMs < 0 ? -size : size;
}

/** The slope of a gap over time, in milliseconds of gap per millisecond of clock. */
export function slopeOf(points: readonly TrailPoint[]): number {
    const n = points.length;
    if (n < 2) return 0;
    const meanAt = points.reduce((sum, p) => sum + p.at, 0) / n;
    const meanGap = points.reduce((sum, p) => sum + p.gapMs, 0) / n;
    let across = 0;
    let along = 0;
    for (const point of points) {
        const from = point.at - meanAt;
        across += from * (point.gapMs - meanGap);
        along += from * from;
    }
    return along === 0 ? 0 : across / along;
}

/** One written-down gap, with the moment it was measured. */
export interface TrailPoint {
    readonly at: number;
    readonly gapMs: number;
}

/** The middle value, which is the one a single bad measurement cannot move. */
function median(values: readonly number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
    return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

export interface Scheduler {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}

export const realScheduler: Scheduler = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
};

/** What the follower needs from the player: nothing about rooms. */
export interface FollowPlayer {
    getPosition(): LocalTicks;
    isPlaying(): boolean;
    isBuffering(): boolean;
    play(): Promise<void>;
    pause(): Promise<void>;
    seek(position: LocalTicks): Promise<void>;
    setRate(rate: number): void;
}

export interface FollowHost {
    /** The map for the entry being followed. Identity when the room has not said otherwise. */
    mapFor(entry: EntryId): SourceMap;
    /** How far this member may drift before the room corrects it; 0 when the room has not said. */
    toleranceMs(): number;
    /** Whether the room is following this member's clock. The reference does not correct itself. */
    isLeader(): boolean;
    /** Whether the room has this member down as buffering. */
    isBuffering(): boolean;
    /** Told after a Seek has landed, so the agent can report Ready. */
    onLanded(entry: EntryId, position: ContentTicks): void;
    /** Told whenever a Stop takes the player off an entry. */
    onStopped(): void;
    /** The measured gap, reference minus local, in milliseconds of content time. */
    /**
     * Called when a `Sync` moves the reference out from under the player.
     *
     * `stepMs` is how far the room's idea of the position jumped, measured at the same instant
     * against the old reference and the new one: positive means the room moved forward. A step
     * is not drift and it is not this member's doing, and without it in the log a room whose
     * clock is being re-anchored every few seconds is indistinguishable from a player that
     * cannot hold a position -- the gap series looks the same from here either way.
     */
    /**
     * Whether this machine has asked for smoothness over obedience.
     *
     * With this on, the gap is still measured, still reported and still shown to the room --
     * and then nothing whatever is done about it while the player is running. No bend, no seek,
     * no matter how far out it gets. The room's commands are still obeyed: play, pause, seek,
     * a change of entry, the position to start at. What is given up is *staying* at the
     * announced position, which is the only part of following a room that can ever move a
     * picture that is already playing.
     *
     * Not the same as a huge tolerance. A tolerance is a number the room keeps and may raise of
     * its own accord on your behalf, and it still leaves every other path that moves the player
     * in place. This is the person in front of the screen saying: nothing touches this.
     */
    smooth(): boolean;
    onResync(stepMs: number): void;
    /**
     * Called whenever the player is *moved*: the one thing a person sees as the picture jumping.
     *
     * Every seek in here goes through one function so that every one of them is announced.
     * Before this, only a correction said anything, and a seek the room asked for went by in
     * silence -- so a log could show a player that had plainly jumped backwards with nothing in
     * it to say who had moved it, which is the one question worth answering about a jump.
     */
    onMoved(fromMs: number, toMs: number, why: string): void;
    /** Called with how far behind this member is, in milliseconds; negative is ahead. */
    onBehind(ms: number): void;
    /** What the follower is doing about the gap, for the OSD. */
    onCorrection(what: string): void;
}

/** The two directions of the room's clock. {@link RoomClock} is one of these. */
export interface ClockView {
    /** A moment on the coordinator's clock, as a moment on this machine's. */
    toOwn(roomMs: WireTime): number;
    /** A moment on this machine's clock, as a moment on the coordinator's. */
    toRoom(localMs: number): WireTime;
}

export interface FollowDeps {
    player: FollowPlayer;
    host: FollowHost;
    clock: ClockView;
    now(): number;
    scheduler?: Scheduler;
}

/** The position the room last announced, and whether it is running. */
interface Reference {
    entry: EntryId;
    position: ContentTicks;
    at: WireTime;
    running: boolean;
}

export const NO_CORRECTION = 'none';

/**
 * Why a correction stopped, said out loud.
 *
 * `none` on its own was true and useless: a nudge that ran its ten seconds and a nudge cut off
 * after three hundred milliseconds both printed it, and those are opposite events -- the first
 * is the loop working, the second is the loop being overruled by something that moved the
 * player. Telling them apart in a log is the difference between "it corrected" and "it lurched".
 */
/** Who moved the player. There are only these, and each one is somebody else's decision. */
export const MOVED = {
    seeked: 'the room said Seek',
    paused: 'the room said Pause',
    starting: 'playback is starting here',
    corrected: 'the gap was too big for the rate to absorb',
} as const;

export const ENDED = {
    ranOut: 'ran its course',
    calledOff: 'called off, the gap is not the kind a nudge can close',
    overruled: 'cut short, the room moved the player',
    replaced: 'cut short by another correction',
    landed: 'the seek landed',
} as const;

export class Follower {
    private reference: Reference | null = null;
    private scheduled: unknown = null;
    private correctionTimer: unknown = null;
    private correcting = false;
    private nudging = false;
    private lastCorrectionAt = -Infinity;
    private rate = 1;
    private drift: number | null = null;
    /** The last few measured gaps, newest last. Cleared whenever the player is moved. */
    private readonly gaps: number[] = [];
    /** The gap written down once a second, as though nobody had touched the player. */
    private trail: TrailPoint[] = [];
    /** Content the follower has deliberately added since the trail began, in milliseconds. */
    private credited = 0;
    /** The nudge in flight, for crediting it as it goes. */
    private nudgeFrom: { at: number; bend: number } | null = null;
    /** What this copy's clock does against the room's, as a factor on the rate. */
    private trim = 1;
    /** The base rate the trim was learned against: a new measurement of the copy invalidates it. */
    private knownBase = 1;

    private readonly player: FollowPlayer;
    private readonly host: FollowHost;
    private readonly clock: ClockView;
    private readonly now: () => number;
    private readonly scheduler: Scheduler;

    constructor(deps: FollowDeps) {
        this.player = deps.player;
        this.host = deps.host;
        this.clock = deps.clock;
        this.now = deps.now;
        this.scheduler = deps.scheduler ?? realScheduler;
    }

    /** The entry the room has this member on, or null. */
    get entry(): EntryId | null {
        return this.reference?.entry ?? null;
    }

    /**
     * Whether the room wants this member playing right now.
     *
     * Not the same as the snapshot's `Playback.State`. A `Play` names the moment it starts and
     * the room stays `Waiting` until it arrives, so a snapshot read in between says `Waiting`
     * about playback that has been commanded and, by the time anybody looks, started.
     */
    get wantsPlaying(): boolean {
        const reference = this.reference;
        return reference !== null && reference.running && this.clock.toRoom(this.now()) >= reference.at;
    }

    /** The last measured gap, reference minus local, in milliseconds of content time. */
    /**
     * How far this member is *behind* the reference, in milliseconds. Null when there is no
     * reference to be behind.
     *
     * The wire's `DriftMs` is the other sign — positive there means ahead — so it is negated
     * at the boundary and nowhere else. The name carries the sign on purpose: this is the
     * number corrections are decided from, and getting it backwards would chase drift.
     *
     * The median of the last few measurements, for the same reason corrections are: a number
     * that jumps about tells the person watching nothing except that it jumps about.
     */
    get behindMs(): number | null {
        return this.drift;
    }

    get playbackRate(): number {
        return this.rate;
    }

    /**
     * The standing trim on the rate, as a fraction: `0.0004` is four parts in ten thousand fast.
     *
     * Not a correction and not reported as one. It is this machine's clock against the room's,
     * and the reason a steady room stops needing corrections at all.
     */
    get trimFraction(): number {
        return this.trim - 1;
    }

    /** Where the player is, on the content timeline. */
    contentPosition(entry: EntryId): ContentTicks {
        return toContent(this.host.mapFor(entry), this.player.getPosition());
    }

    /** Where the room's reference is now, on the content timeline, or null. */
    referencePosition(nowLocal = this.now()): ContentTicks | null {
        const reference = this.reference;
        if (!reference) return null;
        if (!reference.running) return reference.position;
        // The reference moves at one tick of content per tick of wall clock, by definition.
        const elapsedMs = this.clock.toRoom(nowLocal) - reference.at;
        return contentTicks(reference.position + elapsedMs * TICKS_PER_MS);
    }

    async apply(command: Command): Promise<void> {
        if (this.alreadyThere(command)) {
            await this.agree(command.Command === 'Play');
            return;
        }
        switch (command.Command) {
            case 'Sync': {
                // What the old reference said about this instant, before it is replaced: the
                // difference between the two is the step, and one reading of `now` for both so
                // that the step is the room's and not the clock's.
                const now = this.now();
                const was = this.reference;
                const before = was && was.running && was.entry === command.Entry
                    ? this.referencePosition(now)
                    : null;
                // A fresh reference and nothing else: this is what keeps a room in step instead
                // of lurching once a second.
                this.reference = {
                    entry: command.Entry,
                    position: command.Position,
                    at: command.At,
                    running: true,
                };
                if (before !== null) {
                    const after = this.referencePosition(now);
                    if (after !== null) {
                        const stepMs = (after - before) / TICKS_PER_MS;
                        this.host.onResync(stepMs);
                        // **Nothing is decided from a window that straddles a step.**
                        //
                        // This is the whole of why a room that re-anchors often feels like a
                        // player that cannot hold a position. The measurements taken before the
                        // step are about a reference that no longer exists, and the median of
                        // five that mixes them with the ones after reads neither: it reads the
                        // step, once, as a gap the size of the step. That phantom is what
                        // crosses the tolerance and starts a nudge -- and a moment later the
                        // window has filled with fresh readings, the gap is back to what it
                        // always was, and the bend is taken off again. The rate steps in and out
                        // inside a second, which is *exactly* the tug: not the drift, not the
                        // correction, but a correction decided from arithmetic about a reference
                        // that had already moved. So the window is emptied, and the quiet period
                        // a real correction gets is given to a step as well, because a step the
                        // room took back is not worth touching the player for.
                        if (stepMs !== 0) {
                            this.gaps.length = 0;
                            // The quiet period is for the small steps only -- the ones the size
                            // of a measurement error, which is the size that comes back. A step
                            // bigger than any nudge could absorb is the room genuinely somewhere
                            // else, and waiting it out would be 1.5 s of watching the wrong part
                            // of the film to avoid a tug that a seek is going to cause anyway.
                            if (Math.abs(stepMs) < seekableFrom()) this.lastCorrectionAt = now;
                        }
                    }
                }
                // And not a correction, which is why a nudge already in flight is left alone.
                // Turning correction back on under one used to let a second nudge start while
                // the first was still running, and the first one's timer would then put the
                // rate back in the middle of it.
                if (!this.nudging) this.correcting = true;
                // The room re-anchored its own clock: the stretch being measured for drift is
                // about a line that has just moved under it, and a step is not a slope.
                this.restartTrail();
                return;
            }
            case 'Play':
                this.clearScheduled();
                this.reference = {
                    entry: command.Entry,
                    position: command.Position,
                    at: command.At,
                    running: true,
                };
                this.schedulePlay(command.Entry, command.Position, command.At);
                return;
            case 'Pause':
                this.clearScheduled();
                this.reference = {
                    entry: command.Entry,
                    position: command.Position,
                    at: this.roomNow(),
                    running: false,
                };
                await this.player.pause();
                await this.seekContent(command.Entry, command.Position, MOVED.paused);
                return;
            case 'Seek':
                this.clearScheduled();
                this.reference = {
                    entry: command.Entry,
                    position: command.Position,
                    at: command.At,
                    running: false,
                };
                this.at(command.At, async () => {
                    await this.player.pause();
                    await this.seekContent(command.Entry, command.Position, MOVED.seeked);
                    this.host.onLanded(command.Entry, command.Position);
                });
                return;
            case 'Stop':
                this.clearScheduled();
                this.reference = null;
                this.drift = null;
                await this.player.pause();
                this.host.onStopped();
                return;
        }
    }

    /** Called on every position mpv reports. This is where the gap is measured and closed. */
    tick(): void {
        const reference = this.reference;
        if (!reference || !reference.running) return;
        if (this.host.isBuffering() || this.player.isBuffering()) return;

        if (this.host.isLeader()) {
            // The room follows this member's clock; there is nothing to be behind. And nothing
            // to correct either: a nudge that outlives being handed the room's clock does not
            // catch this player up, it drags everybody else along with it.
            if (this.nudging) this.callOff(reference.entry);
            this.drift = 0;
            this.restart();
            this.host.onBehind(0);
            return;
        }

        const now = this.now();
        const target = this.referencePosition(now);
        if (target === null) return;
        const here = this.contentPosition(reference.entry);
        this.gaps.push((target - here) / TICKS_PER_MS);
        if (this.gaps.length > CORRECTION.tracked) this.gaps.shift();

        const gapMs = median(this.gaps);
        this.drift = gapMs;
        this.host.onBehind(gapMs);

        // Written down once a second while nobody is touching the player, with whatever a nudge
        // has moved it by added back on: what the gap would be if nobody ever had.
        //
        // The credit runs whether or not a point is written, which is what lets the stretches
        // either side of a nudge sit on one line. The points themselves stop for the nudge,
        // because the median above lags the player by half a second and the credit does not, and
        // the two disagree by exactly the bend while one is in flight.
        this.credit(now);
        if (this.correcting && !this.nudging && this.player.isPlaying()) {
            const last = this.trail[this.trail.length - 1];
            if (last === undefined || now - last.at >= CORRECTION.trimSampleMs) {
                this.trail.push({ at: now, gapMs: gapMs + this.credited });
                this.learnTrim(reference.entry, now);
            }
        }

        // Smoothness over obedience, if that is what this machine asked for: measured, reported,
        // and left alone. Above this line is measurement, below it is the only code in the agent
        // that moves a player which is already playing.
        if (this.host.smooth()) {
            if (this.nudging) this.callOff(reference.entry);
            return;
        }

        // Measured every time, acted on rarely: everything below this line is about whether
        // the player should be touched at all, and the answer is usually no.
        const gap = Math.abs(gapMs);

        // A nudge is a bet that the gap is small, and it runs for as long as the gap takes. If
        // the gap turns out to be the other kind — the room re-anchored, somebody seeked — the
        // bet is called off rather than waited out, which is the only thing keeping a ten-second
        // nudge from being ten seconds of ignoring the room.
        if (this.nudging) {
            if (gap < seekableFrom()) return;
            this.callOff(reference.entry);
        }

        if (!this.correcting || !this.player.isPlaying()) return;
        if (this.gaps.length < CORRECTION.agreeing) return;
        if (now - this.lastCorrectionAt < CORRECTION.settleMs) return;

        // The room's number, and nothing of this module's own invention.
        const threshold = Math.max(CORRECTION.floorMs, this.host.toleranceMs());
        if (gap < threshold) return;

        if (gap < seekableFrom()) this.nudge(reference.entry, gapMs);
        else this.jump(reference.entry, target);
    }

    /**
     * Absorbs the gap into the rate: {@link bendFor} firmly, for however long that takes.
     *
     * A person watching a film notices 4x for a second and does not notice 1.05x at all, so the
     * bend is what the gap chooses and the time it takes is roughly fixed.
     */
    private nudge(entry: EntryId, gapMs: number): void {
        this.clearCorrectionTimer(ENDED.replaced);
        const bend = bendFor(gapMs);
        const duration = Math.abs(gapMs / bend);
        const factor = 1 + bend;
        this.setRate(entry, factor);
        this.nudgeFrom = { at: this.now(), bend };
        this.nudging = true;
        this.correcting = false;
        this.host.onCorrection(`speed x${factor.toFixed(3)} for ${Math.round(duration)} ms`);
        this.correctionTimer = this.scheduler.setTimeout(() => {
            this.endNudge();
            this.resetRate(entry);
            this.corrected(ENDED.ranOut);
        }, duration);
    }

    /**
     * Reads the drift off a clean stretch of measurements and takes it out of the rate.
     *
     * Folded rather than set: the stretch was measured with the current trim already applied, so
     * what the slope says is whatever is *left*, and each fold leaves less. Two or three windows
     * and the gap stops growing at all.
     */
    private learnTrim(entry: EntryId, now: number): void {
        const first = this.trail[0];
        if (first === undefined || now - first.at < CORRECTION.trimWindowMs) return;

        const perMinute = slopeOf(this.trail) * 60_000;
        this.restartTrail();
        if (Math.abs(perMinute) < CORRECTION.trimFloorMsPerMin) return;

        const folded = this.trim * (1 + perMinute / 60_000);
        this.trim = Math.min(1 + CORRECTION.maxTrim, Math.max(1 - CORRECTION.maxTrim, folded));
        if (!this.nudging) this.resetRate(entry);
    }

    /**
     * Everything measured is about where the player was, and it is about to be somewhere else.
     *
     * For a *discontinuity* only — a seek, a command, a re-anchored room. A nudge is not one:
     * it is a known bend for a known time and the trail carries it as a credit instead.
     */
    private restart(): void {
        this.gaps.length = 0;
        this.restartTrail();
    }

    /** The drift trail and the credit that belongs to it, which only mean anything together. */
    private restartTrail(): void {
        this.trail = [];
        this.credited = 0;
    }

    /**
     * Adds what the nudge in flight has moved the player by, so far.
     *
     * The trail is the gap *as though nobody had touched it*, so a nudge is accounted for rather
     * than thrown away. Without this the drift could only ever be learned in a room that was not
     * being corrected, which is the one room that does not need it: at a tenth of a second of
     * tolerance and a minute of drift, a nudge lands every two and a half minutes and would clear
     * the trail for ever.
     *
     * Idempotent: the mark moves with each call, so crediting twice adds nothing twice.
     */
    private credit(now: number): void {
        const nudge = this.nudgeFrom;
        if (nudge === null) return;
        this.credited += nudge.bend * (now - nudge.at);
        this.nudgeFrom = { at: now, bend: nudge.bend };
    }

    /** The nudge is over, however it ended: take the last of its credit and forget it. */
    private endNudge(): void {
        this.credit(this.now());
        this.nudgeFrom = null;
    }

    /** Stops a nudge where it stands, because the reason for it has gone. */
    private callOff(entry: EntryId): void {
        this.clearCorrectionTimer(ENDED.calledOff);
        this.resetRate(entry);
        this.correcting = true;
    }

    /** Closes the gap the only other way there is, when the rate cannot reach it. */
    private jump(entry: EntryId, target: ContentTicks): void {
        this.clearCorrectionTimer(ENDED.replaced);
        // Unlike a nudge, this one cannot be credited: where the player actually lands is mpv's
        // answer and not the follower's, so the trail starts again from here.
        this.restartTrail();
        void this.seekContent(entry, target, MOVED.corrected);
        this.correcting = false;
        this.host.onCorrection('seek');
        this.correctionTimer = this.scheduler.setTimeout(() => this.corrected(ENDED.landed), CORRECTION.settleMs);
    }

    /**
     * A correction is over: the player is where it was put, and the measurements taken while it
     * was being moved are about a position it has left.
     *
     * The quiet window starts here rather than when the correction began, so a nudge that took
     * eight seconds is not followed instantly by another.
     */
    private corrected(why: string): void {
        this.endNudge();
        this.correctionTimer = null;
        this.nudging = false;
        this.correcting = true;
        this.lastCorrectionAt = this.now();
        // The median window only: it is about a position the player has just left. The trail
        // survives, because what the nudge did to it is written down in the credit.
        this.gaps.length = 0;
        this.host.onCorrection(`${NO_CORRECTION} (${why})`);
    }

    /** The room changed this member's map: the base rate may have changed with it. */
    mappingChanged(entry: EntryId): void {
        const base = baseRate(this.host.mapFor(entry));
        if (base !== this.knownBase) {
            // The copy has been measured again. What the trim had learned was partly a
            // correction to the scale that measurement replaced, so it is learned again from
            // nothing rather than carried over as a correction to a number that moved.
            this.knownBase = base;
            this.trim = 1;
        }
        this.restartTrail();
        if (!this.nudging) this.resetRate(entry);
    }

    /**
     * Whether a command says exactly what is already being followed.
     *
     * The room sends its whole state every five seconds, and the agent reads the playback in
     * that snapshot as the command that would have produced it, so that somebody who joined
     * mid-film catches up to a room already watching. For everybody *else* it repeats an
     * anchor they are already on -- and obeying the repetition meant seeking the picture back
     * onto the room's arithmetic every five seconds, throwing away whatever the tolerance was
     * deliberately allowing and never once consulting it.
     *
     * On the member keeping the time it was worse than a jump, because it was a loop: the seek
     * put that player a third of a second behind the room's own arithmetic, its next heartbeat
     * reported exactly that, the coordinator re-anchored the room's clock backwards onto it
     * (`RESYNC_THRESHOLD` is 250 ms and the seek cost more than that), and five seconds later
     * the next snapshot did it again. The logs show it plainly: a `Sync` stepping the room back
     * 300-500 ms, six tenths of a second after every single `Play`, for as long as the room was
     * open. Nobody had asked for any of it.
     *
     * Identical, not close. A `Seek` whose frame went missing leaves an anchor that differs,
     * and is obeyed. What the picture should do about a *gap* is the tick's decision, with the
     * tolerance and the smoothness switch in hand; it was never a snapshot's.
     */
    private alreadyThere(command: Command): boolean {
        const held = this.reference;
        if (!held) return false;
        if (command.Command === 'Play') {
            return (
                held.running &&
                held.entry === command.Entry &&
                held.position === command.Position &&
                held.at === command.At
            );
        }
        if (command.Command === 'Pause') {
            // A paused anchor carries no moment -- `Pause` has no `At`, because a thing that is
            // not moving is where it is whenever you look -- so entry and position are all of it.
            return !held.running && held.entry === command.Entry && held.position === command.Position;
        }
        return false;
    }

    /**
     * The anchor has not moved, so the picture must not either -- but whether it is *running*
     * still has to agree.
     *
     * A player stopped by something outside the room, or whose start was lost, used to be put
     * back in motion by the next repeated command, as a side effect of obeying it. That is
     * worth keeping and costs nothing, because starting a player that is already playing is
     * the one thing here that does not move the picture. A start already arranged for a moment
     * still to come is not overtaken, and a player filling its buffer is left alone: it is
     * doing the right thing and the room can wait.
     */
    private async agree(running: boolean): Promise<void> {
        if (this.scheduled !== null || this.player.isBuffering()) return;
        if (running && !this.player.isPlaying()) await this.player.play();
        if (!running && this.player.isPlaying()) await this.player.pause();
    }

    /** Everything forgotten: a new entry, a new room, a reconnection. */
    reset(): void {
        this.clearScheduled();
        this.reference = null;
        this.drift = null;
        this.lastCorrectionAt = -Infinity;
        // The trim is not forgotten here: a reconnection does not change what this machine's
        // clock does, and relearning it costs three minutes of being pulled about again.
    }

    private roomNow(): WireTime {
        return this.clock.toRoom(this.now());
    }

    private schedulePlay(entry: EntryId, position: ContentTicks, at: WireTime): void {
        const whenLocal = this.clock.toOwn(at);
        const now = this.now();
        if (whenLocal > now) {
            // Get to the position first, so that starting is only an unpause.
            const gapMs = Math.abs(this.contentPosition(entry) - position) / TICKS_PER_MS;
            if (gapMs > CORRECTION.minSeekMs) void this.seekContent(entry, position, MOVED.starting);
            this.scheduled = this.scheduler.setTimeout(() => {
                this.scheduled = null;
                void this.player.play();
                this.enableCorrectionIn(CORRECTION.settleMs);
            }, whenLocal - now);
            return;
        }
        // The announced moment has already gone by: start, then land where it would be by now.
        void (async () => {
            await this.player.play();
            const target = this.referencePosition();
            if (target !== null) await this.seekContent(entry, target, MOVED.starting);
        })();
        this.enableCorrectionIn(CORRECTION.settleMs);
    }

    private at(when: WireTime, run: () => Promise<void>): void {
        const whenLocal = this.clock.toOwn(when);
        const now = this.now();
        if (whenLocal > now) {
            this.scheduled = this.scheduler.setTimeout(() => {
                this.scheduled = null;
                void run();
            }, whenLocal - now);
        } else {
            void run();
        }
    }

    private enableCorrectionIn(ms: number): void {
        this.clearCorrectionTimer(ENDED.overruled);
        this.correctionTimer = this.scheduler.setTimeout(() => {
            this.correctionTimer = null;
            this.correcting = true;
        }, ms);
    }

    private clearScheduled(): void {
        if (this.scheduled !== null) {
            this.scheduler.clearTimeout(this.scheduled);
            this.scheduled = null;
        }
        this.clearCorrectionTimer(ENDED.overruled);
        this.correcting = false;
        // The player is about to be put somewhere: what was measured about where it was is
        // not about where it will be.
        this.restart();
        if (this.reference) this.resetRate(this.reference.entry);
    }

    private clearCorrectionTimer(why: string): void {
        if (this.correctionTimer !== null) {
            this.scheduler.clearTimeout(this.correctionTimer);
            this.correctionTimer = null;
        }
        if (this.nudging) {
            this.endNudge();
            this.nudging = false;
            this.host.onCorrection(`${NO_CORRECTION} (${why})`);
        }
    }

    private resetRate(entry: EntryId): void {
        this.setRate(entry, 1);
    }

    /**
     * `factor` is how much faster than the room's pace; the map and the trim decide the rest.
     *
     * Three things multiplied, and they answer three different questions: the map is what the
     * *copy* is, the trim is what the *clock* is, and the factor is what is being done about the
     * gap right now. Only the last one goes away.
     */
    private setRate(entry: EntryId, factor: number): void {
        const rate = baseRate(this.host.mapFor(entry)) * this.trim * factor;
        if (rate === this.rate) return;
        this.rate = rate;
        this.player.setRate(rate);
    }

    private async seekContent(entry: EntryId, position: ContentTicks, why: string): Promise<void> {
        const local = toLocal(this.host.mapFor(entry), position);
        const to = local < 0 ? localTicks(0) : local;
        this.host.onMoved(this.player.getPosition() / TICKS_PER_MS, to / TICKS_PER_MS, why);
        await this.player.seek(to);
    }
}
