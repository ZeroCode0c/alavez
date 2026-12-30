/**
 * mpv, as the agent sees it. Every position here is a {@link LocalTicks}: mpv knows about one
 * file, its own, and nothing about rooms, entries or content time.
 *
 * The hard-won part is telling *our* changes from *the person's*. mpv reports a pause the same
 * way whether the room asked for it or somebody pressed space, so every programmatic change
 * leaves an expectation behind — a value and a short window — and a change that matches one is
 * ours. Anything else is the person, and gets reported to the room as a request rather than
 * swallowed. Two of the fork's bugs lived in this paragraph: `keep-open=yes` pauses at the end
 * of a file and that is not a user pause, and mpv starts unpaused, so it reports an unpause
 * before the room has said anything at all.
 */
import { localFromSeconds, localTicks, localToSeconds, type LocalTicks } from '../ticks.ts';
import type { MpvEvent, MpvIpc } from './ipc.ts';

/**
 * What the player says happened.
 *
 * `waiting` means *stalled*: this member cannot play and the room will be told so. A seek is
 * `seeking`/`seeked` instead — it is on its way somewhere, which is not the same thing and must
 * not make a room wait.
 */
export type PlayerEvent =
    | 'timeupdate'
    | 'playing'
    | 'pause'
    | 'waiting'
    | 'seeking'
    | 'seeked'
    | 'ended'
    | 'error';

/** What somebody did in mpv themselves, with its keyboard, its mouse or its OSC. */
export type UserAction =
    | { type: 'pause' }
    | { type: 'resume' }
    | { type: 'seek'; position: LocalTicks };

export type PlayerIpc = Pick<MpvIpc, 'command' | 'getProperty' | 'setProperty' | 'observe' | 'on' | 'waitFor'>;

export interface PlayerOptions {
    now?(): number;
    /** How long a change of ours waits for its echo from mpv. */
    echoWindowMs?: number;
    /** A seek of ours is recognised if mpv lands within this of the target. */
    seekToleranceMs?: number;
    seekTimeoutMs?: number;
    timeupdateIntervalMs?: number;
    loadTimeoutMs?: number;
    /** Whether a local resume should be held until the room says to play. */
    holdResume?(): boolean;
    /** Whether what somebody does in mpv is nobody's business yet. */
    holdActions?(): boolean;
    onHeldAction?(action: UserAction): void;
    /** mpv loaded the file but never showed a frame: the picture is broken, the room is not. */
    onNoFirstFrame?(): void;
}

interface Expectation<T> {
    value: T;
    until: number;
}

export class MpvPlayer {
    private position: LocalTicks = localTicks(0);
    private positionAt = 0;
    private paused = true;
    private pausedForCache = false;
    private seeking = false;
    private eof = false;
    private durationValue: LocalTicks | null = null;
    private speed = 1;
    private loading = false;
    private lastTimeupdate = 0;
    private loadedFile: string | null = null;

    private expectPause: Expectation<boolean> | null = null;
    private expectSeek: Expectation<LocalTicks> | null = null;
    private seekWasOurs = false;
    private seekWaiters: Array<() => void> = [];

    private readonly listeners = new Map<PlayerEvent, Set<() => void>>();
    private readonly userListeners = new Set<(action: UserAction) => void>();
    private readonly unsubscribers: Array<() => void> = [];

    private readonly ipc: PlayerIpc;
    private readonly now: () => number;
    private readonly echoWindowMs: number;
    private readonly seekToleranceMs: number;
    private readonly seekTimeoutMs: number;
    private readonly timeupdateIntervalMs: number;
    private readonly loadTimeoutMs: number;
    private readonly holdResume: () => boolean;
    private readonly holdActions: () => boolean;
    private readonly onHeldAction: (action: UserAction) => void;
    private readonly onNoFirstFrame: () => void;

    constructor(ipc: PlayerIpc, options: PlayerOptions = {}) {
        this.ipc = ipc;
        this.now = options.now ?? (() => performance.now());
        this.echoWindowMs = options.echoWindowMs ?? 1500;
        this.seekToleranceMs = options.seekToleranceMs ?? 1000;
        this.seekTimeoutMs = options.seekTimeoutMs ?? 5000;
        this.timeupdateIntervalMs = options.timeupdateIntervalMs ?? 250;
        this.loadTimeoutMs = options.loadTimeoutMs ?? 30_000;
        this.holdResume = options.holdResume ?? (() => true);
        this.holdActions = options.holdActions ?? (() => false);
        this.onHeldAction = options.onHeldAction ?? (() => {});
        this.onNoFirstFrame = options.onNoFirstFrame ?? (() => {});
    }

    async init(): Promise<void> {
        const ipc = this.ipc;
        this.unsubscribers.push(
            await ipc.observe('time-pos', v => this.onTimePos(v)),
            await ipc.observe('pause', v => this.onPause(v)),
            await ipc.observe('paused-for-cache', v => this.onPausedForCache(v)),
            await ipc.observe('seeking', v => {
                this.seeking = v === true;
            }),
            await ipc.observe('eof-reached', v => this.onEof(v)),
            await ipc.observe('duration', v => {
                this.durationValue = typeof v === 'number' ? localFromSeconds(v) : null;
            }),
            await ipc.observe('speed', v => {
                if (typeof v === 'number') this.speed = v;
            }),
            ipc.on('seek', () => this.onSeekStart()),
            ipc.on('playback-restart', () => {
                void this.onPlaybackRestart();
            }),
            ipc.on('end-file', e => {
                if (e.reason === 'error') this.emit('error');
            }),
        );
    }

    dispose(): void {
        for (const off of this.unsubscribers.splice(0)) off();
        this.listeners.clear();
        this.userListeners.clear();
    }

    // ---------- what the agent asks it ----------

    /** Where mpv is now, extrapolated between the positions it reports. */
    getPosition(): LocalTicks {
        if (this.paused || this.pausedForCache || this.seeking || this.loading || this.eof) {
            return this.position;
        }
        const elapsed = (this.now() - this.positionAt) * this.speed;
        const extrapolated = this.position + localFromSeconds(elapsed / 1000);
        return localTicks(this.durationValue === null ? extrapolated : Math.min(extrapolated, this.durationValue));
    }

    getDuration(): LocalTicks | null {
        return this.durationValue;
    }

    get file(): string | null {
        return this.loadedFile;
    }

    isPlaying(): boolean {
        return !this.paused && !this.eof && !this.loading;
    }

    isBuffering(): boolean {
        return this.pausedForCache || this.seeking || this.loading;
    }

    get isLoading(): boolean {
        return this.loading;
    }

    async play(): Promise<void> {
        if (!this.paused) return;
        this.expectPause = { value: false, until: this.now() + this.echoWindowMs };
        await this.ipc.setProperty('pause', false);
    }

    async pause(): Promise<void> {
        if (this.paused) return;
        this.expectPause = { value: true, until: this.now() + this.echoWindowMs };
        await this.ipc.setProperty('pause', true);
    }

    async seek(position: LocalTicks): Promise<void> {
        const target = localTicks(Math.max(0, position));
        this.expectSeek = { value: target, until: this.now() + this.echoWindowMs };
        const landed = new Promise<void>(resolve => {
            const timer = setTimeout(resolve, this.seekTimeoutMs);
            this.seekWaiters.push(() => {
                clearTimeout(timer);
                resolve();
            });
        });
        this.position = target;
        this.positionAt = this.now();
        await this.ipc.command('seek', localToSeconds(target), 'absolute+exact');
        await landed;
    }

    setRate(rate: number): void {
        if (!Number.isFinite(rate) || rate <= 0 || Math.abs(rate - this.speed) < 1e-4) return;
        // Re-anchor, so what has played so far is counted at the old speed.
        this.position = this.getPosition();
        this.positionAt = this.now();
        this.speed = rate;
        this.ipc.setProperty('speed', rate).catch(() => undefined);
    }

    /**
     * Loads a file, paused, at a position.
     *
     * Whether a file plays is answered here and only here: if mpv says `end-file` with
     * `reason=error`, it does not play, and no table of codecs was consulted to find that out.
     */
    async load(file: string, start: LocalTicks): Promise<void> {
        this.beginLoad();
        try {
            const loaded = this.waitLoaded(this.loadTimeoutMs);
            const restarted = this.ipc.waitFor('playback-restart', this.loadTimeoutMs);
            restarted.catch(() => undefined);
            try {
                // Global options rather than loadfile's per-file list: the index argument before
                // it only exists since mpv 0.38 and long-term distributions ship older builds.
                await this.ipc.command('set_property', 'start', localToSeconds(start).toFixed(3));
                await this.ipc.command('set_property', 'pause', true);
                await this.ipc.command('loadfile', file, 'replace');
            } catch (err) {
                loaded.cancel();
                throw err;
            }
            await loaded.promise;
            await this.waitForDuration(this.loadTimeoutMs);
            /*
             * playback-restart is the first frame, which is the moment to seek from. A broken
             * video output never gets there — on Wayland with some drivers the compositor drops
             * mpv's window outright — and the file is loaded all the same, so the room can still
             * be followed by the clock. Worth waiting for, not worth dying for.
             */
            await restarted.catch(() => this.onNoFirstFrame());
            this.loadedFile = file;
        } finally {
            await this.endLoad();
        }
    }

    async unload(): Promise<void> {
        this.loadedFile = null;
        await this.ipc.command('stop').catch(() => undefined);
    }

    /** Shows a line on top of the video, and nowhere else. */
    async showText(text: string, durationMs = 3000): Promise<void> {
        await this.ipc.command('show-text', text, durationMs).catch(() => undefined);
    }

    on(event: PlayerEvent, listener: () => void): () => void {
        let set = this.listeners.get(event);
        if (!set) this.listeners.set(event, (set = new Set()));
        set.add(listener);
        return () => {
            set.delete(listener);
        };
    }

    onUserAction(listener: (action: UserAction) => void): () => void {
        this.userListeners.add(listener);
        return () => {
            this.userListeners.delete(listener);
        };
    }

    // ---------- loading ----------

    private beginLoad(): void {
        this.loading = true;
        this.eof = false;
        this.expectPause = null;
        this.expectSeek = null;
    }

    private async endLoad(): Promise<void> {
        try {
            const [position, paused, duration] = await Promise.all([
                this.ipc.getProperty<number>('time-pos').catch(() => null),
                this.ipc.getProperty<boolean>('pause').catch(() => null),
                this.ipc.getProperty<number>('duration').catch(() => null),
            ]);
            if (typeof position === 'number') {
                this.position = localFromSeconds(position);
                this.positionAt = this.now();
            }
            if (typeof paused === 'boolean') this.paused = paused;
            if (typeof duration === 'number') this.durationValue = localFromSeconds(duration);
        } finally {
            this.loading = false;
        }
    }

    private waitLoaded(timeoutMs: number): { promise: Promise<void>; cancel(): void } {
        let cancel = (): void => {};
        const promise = new Promise<void>((resolve, reject) => {
            const offs: Array<() => void> = [];
            const done = (settle: () => void): void => {
                clearTimeout(timer);
                offs.forEach(off => off());
                settle();
            };
            offs.push(this.ipc.on('file-loaded', () => done(resolve)));
            offs.push(
                this.ipc.on('end-file', (e: MpvEvent) => {
                    if (e.reason === 'error') {
                        done(() =>
                            reject(new Error(`mpv could not open it (${String(e.file_error ?? 'error')})`)),
                        );
                    }
                }),
            );
            const timer = setTimeout(() => done(() => reject(new Error('timed out loading the file'))), timeoutMs);
            cancel = () => done(resolve);
        });
        return { promise, cancel };
    }

    private async waitForDuration(timeoutMs: number): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const duration = await this.ipc.getProperty('duration').catch(() => null);
            if (typeof duration === 'number' && duration > 0) return;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }

    // ---------- what mpv reports ----------

    private emit(event: PlayerEvent): void {
        for (const listener of [...(this.listeners.get(event) ?? [])]) {
            try {
                listener();
            } catch {
                // A listener that throws must not stop the next event being dispatched.
            }
        }
    }

    private user(action: UserAction): void {
        if (this.holdActions()) {
            this.onHeldAction(action);
            return;
        }
        for (const listener of [...this.userListeners]) listener(action);
    }

    private ours<T>(expectation: Expectation<T> | null, matches: (value: T) => boolean): boolean {
        return expectation !== null && this.now() <= expectation.until && matches(expectation.value);
    }

    private onTimePos(value: unknown): void {
        if (typeof value !== 'number') return;
        this.position = localFromSeconds(value);
        this.positionAt = this.now();
        if (this.positionAt - this.lastTimeupdate >= this.timeupdateIntervalMs) {
            this.lastTimeupdate = this.positionAt;
            this.emit('timeupdate');
        }
    }

    private onPause(value: unknown): void {
        if (typeof value !== 'boolean' || value === this.paused) return;
        this.paused = value;
        // Re-anchor, so resuming does not jump by however long it was paused.
        this.positionAt = this.now();
        const expected = this.ours(this.expectPause, v => v === value);
        const programmatic = this.loading || expected;
        if (expected) this.expectPause = null;
        this.emit(value ? 'pause' : 'playing');
        if (programmatic) return;
        if (value) {
            // keep-open=yes pauses at the end of the file. Nobody pressed anything.
            if (!this.eof) this.user({ type: 'pause' });
        } else {
            if (this.holdResume()) {
                // Stay paused: the room starts everybody at one announced moment, or nobody.
                this.expectPause = { value: true, until: this.now() + this.echoWindowMs };
                this.ipc.setProperty('pause', true).catch(() => undefined);
            }
            this.user({ type: 'resume' });
        }
    }

    private onPausedForCache(value: unknown): void {
        const stalled = value === true;
        if (stalled === this.pausedForCache) return;
        this.pausedForCache = stalled;
        if (stalled) this.emit('waiting');
        else if (!this.paused) this.emit('playing');
    }

    private onEof(value: unknown): void {
        const ended = value === true;
        if (ended === this.eof) return;
        this.eof = ended;
        if (ended) this.emit('ended');
    }

    /**
     * A seek is not a stall.
     *
     * `isBuffering()` stays true across it, so nothing measures drift against a player that is
     * on its way somewhere — but no `waiting` is emitted, because `waiting` is what the agent
     * reports to the room as *this member is holding everybody up*, and the room makes everybody
     * wait for it. Obeying a `Play` means seeking, so emitting it here told the room to wait for
     * a member that was doing exactly what it asked: measured against the real coordinator, a
     * `Play` produced a seek, the seek reported buffering, the room waited and then paused, and
     * the pause produced the next `Play`. It cycled for as long as anybody watched.
     *
     * A genuine stall — mpv's own `paused-for-cache` — still reports, in `onPausedForCache`.
     */
    private onSeekStart(): void {
        this.seekWasOurs = this.loading || this.ours(this.expectSeek, () => true);
        this.emit('seeking');
    }

    private async onPlaybackRestart(): Promise<void> {
        let position: LocalTicks | null = null;
        try {
            const seconds = await this.ipc.getProperty<number>('time-pos');
            if (typeof seconds === 'number') position = localFromSeconds(seconds);
        } catch {
            // No file loaded; there is no position to read.
        }
        if (position !== null) {
            this.position = position;
            this.positionAt = this.now();
        }
        const expectation = this.expectSeek;
        const tolerance = localFromSeconds(this.seekToleranceMs / 1000);
        const programmatic =
            this.loading ||
            (this.seekWasOurs &&
                expectation !== null &&
                (position === null || Math.abs(position - expectation.value) <= tolerance));
        this.seekWasOurs = false;
        if (programmatic) {
            this.expectSeek = null;
            for (const waiter of this.seekWaiters.splice(0)) waiter();
        }
        this.emit('seeked');
        // Like a <video>: playback coming back after a seek is 'playing'.
        if (!this.paused && !this.pausedForCache && !this.loading) this.emit('playing');
        if (!programmatic && !this.loading && position !== null) {
            this.user({ type: 'seek', position });
        }
    }
}
