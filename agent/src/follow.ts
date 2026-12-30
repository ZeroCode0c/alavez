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
    /** Below this, the gap is not worth touching. */
    minSpeedMs: 60,
    /** Above this, speed cannot close it in a reasonable time and a seek is the only way. */
    maxSpeedMs: 3000,
    /** How long a speed nudge lasts. */
    speedDurationMs: 1000,
    /** A seek is never used for less than this, whatever the room's tolerance says. */
    minSeekMs: 400,
    /** The slowest the player is ever asked to go while catching up. */
    minRate: 0.2,
} as const;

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

export class Follower {
    private reference: Reference | null = null;
    private scheduled: unknown = null;
    private correctionTimer: unknown = null;
    private correcting = false;
    private nudging = false;
    private lastCorrectionAt = -Infinity;
    private rate = 1;
    private drift: number | null = null;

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
     */
    get behindMs(): number | null {
        return this.drift;
    }

    get playbackRate(): number {
        return this.rate;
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
        switch (command.Command) {
            case 'Sync':
                // A fresh reference and nothing else: this is what keeps a room in step instead
                // of lurching once a second.
                this.reference = {
                    entry: command.Entry,
                    position: command.Position,
                    at: command.At,
                    running: true,
                };
                this.correcting = true;
                return;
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
                await this.seekContent(command.Entry, command.Position);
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
                    await this.seekContent(command.Entry, command.Position);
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
            // The room follows this member's clock; there is nothing to be behind.
            this.drift = 0;
            this.host.onBehind(0);
            return;
        }

        const now = this.now();
        const target = this.referencePosition(now);
        if (target === null) return;
        const here = this.contentPosition(reference.entry);
        const gapMs = (target - here) / TICKS_PER_MS;
        this.drift = gapMs;
        this.host.onBehind(gapMs);

        if (now - this.lastCorrectionAt < CORRECTION.maxSpeedMs / 2) return;
        this.lastCorrectionAt = now;
        if (!this.correcting || !this.player.isPlaying()) return;

        const gap = Math.abs(gapMs);
        const seekThreshold = Math.max(CORRECTION.minSeekMs, this.host.toleranceMs());

        if (gap >= CORRECTION.minSpeedMs && gap < CORRECTION.maxSpeedMs) {
            let duration = CORRECTION.speedDurationMs;
            if (gapMs <= -duration * CORRECTION.minRate) duration = gap / (1 - CORRECTION.minRate);
            const factor = 1 + gapMs / duration;
            this.setRate(reference.entry, factor);
            this.nudging = true;
            this.correcting = false;
            this.host.onCorrection(`speed x${factor.toFixed(2)}`);
            this.correctionTimer = this.scheduler.setTimeout(() => {
                this.correctionTimer = null;
                this.nudging = false;
                this.resetRate(reference.entry);
                this.correcting = true;
                this.host.onCorrection(NO_CORRECTION);
            }, duration);
        } else if (gap >= seekThreshold) {
            void this.seekContent(reference.entry, target);
            this.correcting = false;
            this.host.onCorrection('seek');
            this.correctionTimer = this.scheduler.setTimeout(() => {
                this.correctionTimer = null;
                this.correcting = true;
                this.host.onCorrection(NO_CORRECTION);
            }, CORRECTION.maxSpeedMs / 2);
        }
    }

    /** The room changed this member's map: the base rate may have changed with it. */
    mappingChanged(entry: EntryId): void {
        if (!this.nudging) this.resetRate(entry);
    }

    /** Everything forgotten: a new entry, a new room, a reconnection. */
    reset(): void {
        this.clearScheduled();
        this.reference = null;
        this.drift = null;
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
            if (gapMs > CORRECTION.minSeekMs) void this.seekContent(entry, position);
            this.scheduled = this.scheduler.setTimeout(() => {
                this.scheduled = null;
                void this.player.play();
                this.enableCorrectionIn(CORRECTION.maxSpeedMs / 2);
            }, whenLocal - now);
            return;
        }
        // The announced moment has already gone by: start, then land where it would be by now.
        void (async () => {
            await this.player.play();
            const target = this.referencePosition();
            if (target !== null) await this.seekContent(entry, target);
        })();
        this.enableCorrectionIn(CORRECTION.maxSpeedMs / 2);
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
        this.clearCorrectionTimer();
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
        this.clearCorrectionTimer();
        this.correcting = false;
        if (this.reference) this.resetRate(this.reference.entry);
    }

    private clearCorrectionTimer(): void {
        if (this.correctionTimer !== null) {
            this.scheduler.clearTimeout(this.correctionTimer);
            this.correctionTimer = null;
        }
        if (this.nudging) {
            this.nudging = false;
            this.host.onCorrection(NO_CORRECTION);
        }
    }

    private resetRate(entry: EntryId): void {
        this.setRate(entry, 1);
    }

    /** `factor` is how much faster than the room's pace; the map decides the rest. */
    private setRate(entry: EntryId, factor: number): void {
        const rate = baseRate(this.host.mapFor(entry)) * factor;
        if (rate === this.rate) return;
        this.rate = rate;
        this.player.setRate(rate);
    }

    private async seekContent(entry: EntryId, position: ContentTicks): Promise<void> {
        const local = toLocal(this.host.mapFor(entry), position);
        await this.player.seek(local < 0 ? localTicks(0) : local);
    }
}
