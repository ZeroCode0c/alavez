/**
 * The agent: it holds the files, it holds mpv, and it obeys the room.
 *
 * Everything it sends is either a measurement (where mpv is, how steady the network has been,
 * what a file hashes to, what its audio looks like) or something the person at this keyboard
 * asked for. It decides nothing: it never pauses the room, never waits for anybody, never
 * chooses who keeps the time, and never picks what plays. If a command names an entry this
 * member has no copy of, it sits that one out and stays in the room.
 */
import { cachedOnBattery } from './battery.ts';
import { RoomClock } from './clock.ts';
import type { Connection } from './connection.ts';
import { Follower, type FollowHost } from './follow.ts';
import { FRAME_RATE, Spfp1Stream } from './features/spfp1.ts';
import { oneAtATime, type Queue } from './queue.ts';
import { t } from './i18n.ts';
import type { Logger } from './log.ts';
import { decodeWindow, extractFeatureTrack, toolsFrom, type FfmpegTools } from './media/ffmpeg.ts';
import { looksLikeTheSameFilm } from './media/alike.ts';
import { frameFor, inspect, type LocalFile } from './media/entry.ts';
import type { MpvPlayer, UserAction } from './mpv/player.ts';
import { chatText, holderText, statusText } from './osd.ts';
import {
    entryOf,
    holderOf,
    type ClientFrame,
    type Command,
    type EntryId,
    type EntryInfo,
    type Holder,
    type MemberId,
    type NewEntry,
    type Playback,
    type RoomSnapshot,
    type ServerFrame,
} from './proto.ts';
import {
    contentTicks,
    IDENTITY_MAP,
    localTicks,
    TICKS_PER_MS,
    toContent,
    type ContentTicks,
    type LocalTicks,
    type SourceMap,
} from './ticks.ts';
import { uploadFeatureTrack, uploadThumbnail, type UploadTarget } from './upload.ts';

/** Thirty seconds of features: 1 200 of them, which is what the protocol documents. */
export const SAMPLE_SECONDS = 30;

/** How often the leader says where it is. */
export const HEARTBEAT_MS = 1000;

/** How often steadiness is reported. */
export const METRICS_MS = 5000;

/**
 * A step in the room's clock big enough that somebody will see it being followed.
 *
 * Only a note in the log: the coordinator's `RESYNC_THRESHOLD` is what decides whether to step
 * at all, and this is a quarter of a second, which is where a step stops being arithmetic and
 * starts being a tug on every player in the room.
 */
export const RESYNC_NOTICEABLE_MS = 250;

/**
 * How often the measured gap is written to the log, with `--verbose`.
 *
 * It is measured four times a second, which is far too often to write down, and it is also the
 * number every question about a room that tugs begins with. Once a second, with what the room
 * allows and what the clock is doing beside it: a gap that tracks the offset being walked in is
 * a different complaint from a gap that tracks the film.
 */
export const BEHIND_LOG_MS = 1000;
/**
 * How long before the same entry is sampled again.
 *
 * Short, because the coordinator times an attempt out after a minute and only allows three.
 * Long enough that one state change seen twice does not decode the same audio twice.
 */
export const SAMPLE_COOLDOWN_MS = 5000;
/**
 * How often every entry is checked for a sample that still needs sending.
 *
 * Well inside the minute the coordinator allows an attempt, so a sample missed for any reason
 * is sent before that attempt gives up rather than after the third one does.
 */
export const SAMPLE_SWEEP_MS = 10_000;
/**
 * Where successive samples of the same entry are taken from, as a fraction of its length.
 *
 * Three, because the coordinator allows three attempts. A tenth of the way in first — past the
 * logos, before the credits — then a third, then over half.
 */
export const SAMPLE_WINDOWS = [0.1, 0.34, 0.58] as const;
/**
 * How long a declaration may go unanswered before the person is told it went nowhere.
 *
 * Long enough to cover a correlation on a busy coordinator and the attempts it is allowed,
 * short enough that somebody who picked the wrong file finds out in the same sitting.
 */
export const DECLARE_PATIENCE_MS = 30_000;

/** The window buffering events are counted over. */
export const BUFFERING_WINDOW_MS = 10 * 60 * 1000;

export interface AgentDeps {
    connection: Connection;
    /** mpv, or null when the agent was started without it. */
    player: MpvPlayer | null;
    token: string;
    name: string;
    /** The id this room already knows, when it has known this member before. */
    knownMember: string | null;
    baseUrl: string;
    logger: Logger;
    /**
     * Fluency over obedience: the gap is measured and reported, and the player is never moved
     * for it. Everything the room *says* is still obeyed. See `FollowHost.smooth`.
     */
    smooth?: boolean;
    /** Shown on the video and on the terminal. */
    notify(text: string, durationMs?: number): void;
    /**
     * Opens the desktop file dialog, because the other half of this member asked for it.
     *
     * The room cannot name a file and never learns a path it was not shown in a snapshot; all
     * it can do is ask, and all this does is open the dialog.
     */
    onPick?(): void | Promise<void>;
    /**
     * Opens the same dialog to answer about one entry: "this file of mine is that one".
     *
     * Separate from [`onPick`] because what is done with the answer is different -- one copy
     * declared against an entry that exists, never a new entry -- and because the dialog can
     * start in a better place when the film is known.
     */
    onPickFor?(entry: EntryId): void | Promise<void>;
    /** Called with the id the room minted, so it can be filed under this room. */
    onIdentified?(room: string, member: MemberId): void | Promise<void>;
    /**
     * The room this agent was handed is gone: everybody left, or everybody's rest ran out.
     *
     * There is nothing to come back to and nothing to obey, so the agent stops rather than
     * retrying a token that opens nothing. What that costs -- the mpv window closing with it --
     * is the point: a player with no room is not part of a party.
     */
    onRoomGone?(): void;
    tools?: FfmpegTools;
    onBattery?(): boolean | null;
    now?(): number;
    fetchImpl?: typeof fetch;
    clock?: RoomClock;
    /** How often samples and declarations are swept. Only a test wants this shorter. */
    sweepMs?: number;
    /** How long a copy may go uncounted before the person is told. A test wants this shorter. */
    declarePatienceMs?: number;
}

export class Agent {
    readonly clock: RoomClock;
    private readonly deps: AgentDeps;
    private readonly tools: FfmpegTools;
    private readonly onBattery: () => boolean | null;
    private readonly now: () => number;
    private readonly follower: Follower;

    private me: MemberId | null = null;
    private snapshot: RoomSnapshot | null = null;

    /** The local file this member has for each entry, once it has said so. */
    private readonly copies = new Map<EntryId, LocalFile>();
    /** Every file this member has read, by its quick hash: a new entry may already be here. */
    private readonly known = new Map<string, LocalFile>();
    private readonly uploadingTrack = new Set<EntryId>();
    private readonly uploadedTrack = new Set<EntryId>();
    private readonly samplingEntry = new Set<EntryId>();
    /** When each entry was last sampled, so one state change seen twice is sampled once. */
    private readonly sampledAt = new Map<EntryId, number>();
    /** How many samples have gone for each entry, which picks the next window. */
    private readonly sampleAttempts = new Map<EntryId, number>();
    /** Declarations the room has not answered yet, and when they were sent. */
    private readonly awaitingStatus = new Map<EntryId, number>();
    private readonly manualOffsets = new Map<EntryId, ContentTicks>();
    private bufferingAt: number[] = [];

    private lastBehindLog = -Infinity;

    private timers: NodeJS.Timeout[] = [];
    private timeTimer: NodeJS.Timeout | null = null;
    private loadingEntry: EntryId | null = null;
    private stopped = false;

    constructor(deps: AgentDeps) {
        this.deps = deps;
        this.tools = deps.tools ?? toolsFrom();
        this.onBattery = deps.onBattery ?? cachedOnBattery();
        this.now = deps.now ?? (() => Date.now());
        this.clock = deps.clock ?? new RoomClock(this.now);

        const host: FollowHost = {
            mapFor: entry => this.mapFor(entry),
            toleranceMs: () => this.myInfo()?.ToleranceMs ?? 0,
            isLeader: () => this.isLeader(),
            isBuffering: () => this.myInfo()?.Buffering ?? false,
            onLanded: (entry, position) => this.reportReady(entry, position),
            onStopped: () => {
                void this.deps.player?.unload();
            },
            // The room's word, because the switch is in the room: the person watching can turn
            // it on from the page with mpv already running, and that is the whole point of it
            // living there. `--smooth` only says what to arrive asking for.
            smooth: () => this.myInfo()?.Smooth ?? this.deps.smooth ?? false,
            onBehind: ms => this.noteBehind(ms),
            onMoved: (fromMs, toMs, why) => {
                this.deps.logger.debug(
                    `the player was moved ${Math.round(toMs - fromMs) > 0 ? '+' : ''}` +
                        `${Math.round(toMs - fromMs)} ms (${why}): ` +
                        `${(fromMs / 1000).toFixed(2)}s -> ${(toMs / 1000).toFixed(2)}s`,
                );
            },
            onCorrection: what => this.deps.logger.debug('correction', what),
            onResync: stepMs => this.noteResync(stepMs),
        };
        this.follower = new Follower({
            player: {
                getPosition: () => this.deps.player?.getPosition() ?? localTicks(0),
                isPlaying: () => this.deps.player?.isPlaying() ?? false,
                isBuffering: () => this.deps.player?.isBuffering() ?? false,
                play: async () => {
                    await this.deps.player?.play();
                },
                pause: async () => {
                    await this.deps.player?.pause();
                },
                seek: async position => {
                    await this.deps.player?.seek(position);
                },
                setRate: rate => this.deps.player?.setRate(rate),
            },
            host,
            clock: {
                toOwn: roomMs => this.clock.toOwn(roomMs),
                toRoom: localMs => this.clock.toRoom(localMs),
            },
            now: this.now,
        });
    }

    // ---------- the room as this member sees it ----------

    get member(): MemberId | null {
        return this.me;
    }

    get room(): RoomSnapshot | null {
        return this.snapshot;
    }

    /**
     * Whether the room wants this member playing, as the agent currently understands it.
     *
     * This is what a player should consult before deciding that a resume was somebody pressing
     * a key, rather than the room's own `Play` arriving. Reading `Playback.State` instead gets
     * it wrong for the second between a `Play` being commanded and the moment it names: the
     * agent re-pauses its own start, reports it upwards as a pause, and the room obliges — a
     * loop that is invisible against anything that answers instantly, and that this had against
     * the real coordinator until the predicate was moved here.
     */
    get wantsPlaying(): boolean {
        return this.follower.wantsPlaying;
    }

    /** How far behind the reference this member is, in milliseconds; negative is ahead. */
    get behindMs(): number | null {
        return this.follower.behindMs;
    }

    private wasLeading = false;

    /**
     * The queue that keeps this agent from competing with its own player for the machine.
     *
     * Adding a season to a room used to start **one `ffmpeg` per entry, all at once**: twenty-six
     * processes decoding twenty-six films while mpv, on the same machine, tried to play one of
     * them. A log of that reads as twenty-six `Extracting the audio fingerprint of …` lines
     * inside forty milliseconds, and what it looks like on screen is a film that will not run
     * smoothly however well the room is keeping time -- the decoder is starved of the cores it
     * needs, frames arrive late, and the agent's own timing loop, which has to answer a heartbeat
     * once a second and read a position four times a second, is starved with it. (The same log
     * reported 819 ms of jitter on a link whose round trip was 176 ms: that is not the network,
     * that is this.)
     *
     * Fingerprints are not urgent. Nothing in a room waits on one except the alignment of a copy
     * somebody may not play for an hour, and one at a time is as fast as a disk wants to be asked
     * anyway. So every whole-file decode goes through here, in the order it was asked for, one at
     * a time -- and a film plays while they happen rather than in spite of them.
     */
    private readonly queueDecode: Queue = oneAtATime();

    private myInfo() {
        return this.snapshot?.Members.find(m => m.Id === this.me) ?? null;
    }

    private isLeader(): boolean {
        const leading = this.me !== null && this.snapshot?.Leader?.Member === this.me;
        // Written down on the way through, because leadership that flaps is invisible from
        // here otherwise: the follower simply stops measuring a gap for a moment, and the log
        // of a room whose reference keeps changing hands reads like a player that cannot hold
        // a position. Whoever the room follows is also whose clock everybody else steps to.
        if (leading !== this.wasLeading) {
            this.wasLeading = leading;
            this.deps.logger.debug(leading ? 'the room follows this player now' : 'the room follows somebody else now');
        }
        return leading;
    }

    /**
     * A `Sync` moved the reference: how far, and which way.
     *
     * This is the room changing its own mind about where the film is, not this player drifting.
     * A room that does it every few seconds turns every follower into one that is forever being
     * corrected, and from inside a follower the two look identical -- hence the line.
     */
    private noteResync(stepMs: number): void {
        const step = Math.round(stepMs);
        if (step === 0) return;
        this.deps.logger.debug(
            `the room stepped its clock ${step > 0 ? '+' : ''}${step} ms` +
                `${Math.abs(step) >= RESYNC_NOTICEABLE_MS ? ' -- which everybody has to follow' : ''}`,
        );
    }

    /** This member's mapping for an entry: what the room measured, or a shift set by hand. */
    mapFor(entry: EntryId): SourceMap {
        const details = this.snapshot ? entryOf(this.snapshot.Details, entry) : null;
        const mine = details && this.me ? holderOf(details, this.me) : null;
        if (mine?.Map) return mine.Map;
        const manual = this.manualOffsets.get(entry);
        return manual === undefined ? IDENTITY_MAP : { Scale: 1, Offset: manual };
    }

    nameOf(id: MemberId): string {
        return this.snapshot?.Members.find(m => m.Id === id)?.Name ?? id;
    }

    statusText(): string {
        return statusText(this.snapshot, this.me, this.follower.behindMs);
    }

    // ---------- the connection ----------

    /** The first frame on the connection, and the whole of joining or coming back. */
    hello(): void {
        this.clock.beGreedy();
        this.deps.connection.send({
            Type: 'Hello',
            Data: {
                Room: this.deps.token,
                Member: this.me ?? this.deps.knownMember,
                Kind: 'Agent',
                Name: this.deps.name,
            },
        });
        this.askTheTime();
    }

    handle(frame: ServerFrame): void {
        switch (frame.Type) {
            case 'Welcome': {
                const first = this.me === null;
                this.me = frame.Data.Member;
                this.applySnapshot(frame.Data.Snapshot);
                void this.deps.onIdentified?.(frame.Data.Snapshot.Room, frame.Data.Member);
                if (first) this.deps.notify(t('agent.connected', { name: this.deps.name }));
                // `--smooth` on the command line is a wish to arrive with it on, and the room is
                // where it is kept -- so it is said once, on arrival, and from then on the room's
                // answer is the one that counts. Only when asking for it: a terminal that said
                // nothing must not turn off what somebody set from the page last night.
                if (this.deps.smooth && this.myInfo()?.Smooth === false) {
                    this.deps.connection.send({ Type: 'SetSmooth', Data: { On: true } });
                }
                this.startTimers();
                return;
            }
            case 'Snapshot':
                this.applySnapshot(frame.Data.Snapshot);
                return;
            case 'Ping':
                this.deps.connection.send({ Type: 'Pong' });
                return;
            case 'TimeReply':
                this.clock.add({
                    sent: frame.Data.Sent,
                    received: frame.Data.Received,
                    replied: frame.Data.Replied,
                    returned: this.now(),
                });
                return;
            case 'MemberChanged': {
                if (!this.snapshot) return;
                const members = this.snapshot.Members.filter(m => m.Id !== frame.Data.Member.Id);
                members.push(frame.Data.Member);
                this.snapshot = { ...this.snapshot, Members: members };
                return;
            }
            case 'MemberGone':
                if (!this.snapshot) return;
                this.snapshot = {
                    ...this.snapshot,
                    Members: this.snapshot.Members.filter(m => m.Id !== frame.Data.Member),
                };
                return;
            case 'PlaylistChanged':
                if (!this.snapshot) return;
                this.snapshot = {
                    ...this.snapshot,
                    Entries: frame.Data.Entries,
                    Details: frame.Data.Details,
                };
                this.afterPlaylist();
                return;
            case 'EntryChanged': {
                if (!this.snapshot) return;
                const details = this.snapshot.Details.map(e =>
                    e.Id === frame.Data.Entry.Id ? frame.Data.Entry : e,
                );
                if (!details.some(e => e.Id === frame.Data.Entry.Id)) details.push(frame.Data.Entry);
                this.snapshot = { ...this.snapshot, Details: details };
                this.afterPlaylist();
                return;
            }
            case 'SourceStatus': {
                this.mergeHolder(frame.Data.Entry, frame.Data.Holder);
                if (frame.Data.Holder.Member === this.me) {
                    this.deps.notify(
                        `${this.titleOf(frame.Data.Entry)}: ${holderText(frame.Data.Holder)}`,
                        3000,
                    );
                    this.follower.mappingChanged(frame.Data.Entry);
                    void this.considerSampling(frame.Data.Entry);
                }
                return;
            }
            case 'LeaderChanged':
                if (!this.snapshot) return;
                this.snapshot = { ...this.snapshot, Leader: frame.Data.Leader };
                return;
            case 'Act':
                void this.act(frame);
                return;
            case 'Pick':
                // The other half of this member pressed Add videos. Opening the dialog is the
                // whole of it: nothing reaches the room until somebody picks a file in it.
                void this.deps.onPick?.();
                return;
            case 'PickFor':
                // The same dialog, a different question: not what to add, but which of this
                // person's files is the entry they pointed at. The answer is a `Declare`, so a
                // second rip of a film already in the playlist becomes a copy of it rather
                // than a second entry -- which, before this, could only be said by typing
                // `give <n> <path>` at this agent's terminal.
                void this.deps.onPickFor?.(frame.Data.Entry);
                return;
            case 'Said':
                this.deps.notify(
                    chatText(frame.Data.Line, id => this.nameOf(id)),
                    4000,
                );
                return;
            case 'Rejected':
                this.deps.logger.warn('rejected', frame.Data.Reason);
                if (frame.Data.Reason === 'UnknownRoom') {
                    // Not a room being difficult: a room that has ceased to exist. Its token
                    // opens nothing and no amount of retrying can make it exist again, so an
                    // agent that stays is a player nobody is watching with and a process nobody
                    // started on purpose -- which is exactly what was found running for eight
                    // hours beside an mpv window after a room had been wiped.
                    this.deps.connection.stop();
                    this.deps.onRoomGone?.();
                    return;
                }
                this.deps.notify(t('agent.rejected', { reason: frame.Data.Reason }), 4000);
                return;
        }
    }

    private applySnapshot(snapshot: RoomSnapshot): void {
        this.snapshot = snapshot;
        this.afterPlaylist();
        // A snapshot is the whole truth, playback included: an agent that joined mid-film has
        // to catch up to wherever the room already is.
        const playback = snapshot.Playback;
        if (playback.State === 'Playing') {
            void this.act(
                {
                    Type: 'Act',
                    Data: { Command: 'Play', Entry: playback.Entry, Position: playback.Position, At: playback.At },
                },
                'shown',
            );
        } else if (playback.State === 'Paused' || playback.State === 'Waiting') {
            void this.act(
                {
                    Type: 'Act',
                    Data: { Command: 'Pause', Entry: playback.Entry, Position: playback.Position },
                },
                'shown',
            );
        }
    }

    private mergeHolder(entry: EntryId, holder: Holder): void {
        if (!this.snapshot) return;
        const details = this.snapshot.Details.map(e => {
            if (e.Id !== entry) return e;
            const holders = e.Holders.filter(h => h.Member !== holder.Member);
            holders.push(holder);
            return { ...e, Holders: holders };
        });
        this.snapshot = { ...this.snapshot, Details: details };
    }

    /** What an entry is called, for anything outside this class that has to name one. */
    titleOfEntry(entry: EntryId): string {
        return this.titleOf(entry);
    }

    private titleOf(entry: EntryId): string {
        return (this.snapshot ? entryOf(this.snapshot.Details, entry)?.Title : null) ?? entry;
    }

    // ---------- obeying ----------

    private async act(
        frame: Extract<ServerFrame, { Type: 'Act' }>,
        how: 'said' | 'shown' = 'said',
    ): Promise<void> {
        const command = frame.Data;
        // Every command the room gives, written down as it arrives. Four of the five can move
        // the picture, and a log that showed a player jumping with nothing beside it to say who
        // had asked for the jump was a log that could not answer the only question about one.
        //
        // The two are not the same sentence, because they are not the same event: the room
        // *said* something, or the five-second snapshot still *shows* it. A log that called
        // both of them the room speaking read like a coordinator shouting Play twelve times a
        // minute, which is how long it took to find out that it was not.
        this.deps.logger.debug(
            `the room ${how === 'said' ? 'says' : 'still shows'} ${command.Command}` +
                (command.Command === 'Stop'
                    ? ''
                    : ` at ${(command.Position / TICKS_PER_MS / 1000).toFixed(2)}s of ${this.titleOf(command.Entry)}`),
        );
        // A command *is* the news that playback changed: there is no separate frame for it, so
        // the local view of what the room is doing is kept from here.
        this.rememberPlayback(command);
        if (command.Command === 'Stop') {
            await this.follower.apply(command);
            return;
        }
        const file = this.copies.get(command.Entry);
        if (!file || !this.deps.player) {
            // No copy of this one: sit it out, stay in the room, keep reporting.
            return;
        }
        if (this.deps.player.file !== file.path && this.loadingEntry !== command.Entry) {
            this.loadingEntry = command.Entry;
            const start = this.startFor(command.Entry, command.Position);
            try {
                await this.deps.player.load(file.path, start);
                this.deps.notify(t('agent.playing', { title: this.titleOf(command.Entry) }), 2000);
            } catch (err) {
                // Whether a file plays is answered by playing it. This is the answer.
                this.deps.logger.warn('could not load', file.path, err);
                this.deps.notify(
                    t('agent.loadFailed', { path: file.path, message: (err as Error).message }),
                    6000,
                );
                this.loadingEntry = null;
                return;
            }
            this.loadingEntry = null;
        }
        await this.follower.apply(command);
    }

    private rememberPlayback(command: Command): void {
        if (!this.snapshot) return;
        const playback: Playback =
            command.Command === 'Stop'
                ? { State: 'Idle' }
                : command.Command === 'Pause'
                  ? { State: 'Paused', Entry: command.Entry, Position: command.Position }
                  : command.Command === 'Seek'
                    ? { State: 'Waiting', Entry: command.Entry, Position: command.Position }
                    : { State: 'Playing', Entry: command.Entry, Position: command.Position, At: command.At };
        this.snapshot = { ...this.snapshot, Playback: playback };
    }

    private startFor(entry: EntryId, position: ContentTicks): LocalTicks {
        const map = this.mapFor(entry);
        const local = Math.round((position - map.Offset) / map.Scale);
        return localTicks(Math.max(0, local));
    }

    // ---------- reporting ----------

    private startTimers(): void {
        if (this.timers.length > 0) return;
        const heartbeat = setInterval(() => this.sendHeartbeat(), HEARTBEAT_MS);
        const metrics = setInterval(() => this.sendMetrics(), METRICS_MS);
        // Nothing asks for an alignment sample, so nothing will notice one that was not sent.
        // A frame can be missed, a decode can fail, and a sample can be suppressed by its own
        // cooldown moments before the room moves on; without a sweep, any of those costs
        // somebody their copy. It is a cheap check: almost always nothing to do.
        const sweepMs = this.deps.sweepMs ?? SAMPLE_SWEEP_MS;
        const sampling = setInterval(() => this.sweepSampling(), sweepMs);
        const declarations = setInterval(() => this.sweepDeclarations(), sweepMs);
        heartbeat.unref?.();
        metrics.unref?.();
        sampling.unref?.();
        declarations.unref?.();
        this.timers.push(heartbeat, metrics, sampling, declarations);

        const player = this.deps.player;
        if (player) {
            player.on('timeupdate', () => this.follower.tick());
            player.on('waiting', () => this.reportBuffering());
            player.on('playing', () => this.reportReadyHere(true));
            player.on('pause', () => this.reportReadyHere(false));
            player.onUserAction(action => this.forward(action));
        }
    }

    /** The gap, rate limited to {@link BEHIND_LOG_MS}, for somebody reading the log. */
    private noteBehind(ms: number): void {
        const now = this.now();
        if (now - this.lastBehindLog < BEHIND_LOG_MS) return;
        this.lastBehindLog = now;
        const tolerance = Math.round(this.myInfo()?.ToleranceMs ?? 0);
        const pending = Math.round(this.clock.pendingOffsetMs);
        const trim = Math.round(this.follower.trimFraction * 1e6);
        this.deps.logger.debug(
            `behind ${Math.round(ms)} ms of ${tolerance} allowed;` +
                ` rtt ${Math.round(this.clock.rttMs)} ms, jitter ${Math.round(this.clock.jitterMs)} ms,` +
                ` offset ${Math.round(this.clock.offsetMs)} ms${pending === 0 ? '' : ` (${pending} to go)`};` +
                ` trim ${trim > 0 ? '+' : ''}${trim} ppm`
        );
    }

    private askTheTime(): void {
        if (this.stopped) return;
        this.deps.connection.send({ Type: 'TimeRequest', Data: { Sent: this.now() } });
        if (this.timeTimer) clearTimeout(this.timeTimer);
        this.timeTimer = setTimeout(() => this.askTheTime(), this.clock.nextIntervalMs);
        this.timeTimer.unref?.();
    }

    /**
     * Where this member's player actually is, when the room follows this member's clock.
     *
     * The coordinator re-anchors the whole room to this position when it is more than a
     * quarter of a second from what the room extrapolated, and then tells everybody to sync.
     * So this is not a report, it is the room's time: it must be read off the player, never
     * worked out from where playback was supposed to be by now. `Position` and `At` are
     * sampled from the same instant, because the coordinator compares one against the other.
     *
     * Only the member the room follows has anything to say here, and only at the election it
     * believes is current: a heartbeat at an older epoch is answered `Rejected { StaleEpoch }`.
     *
     * And only while the player is settled. A player that is loading or seeking reports the
     * position it last stood at, which is not where it is going; the room would anchor to that
     * and drag everybody back to it. Measured against the real coordinator: a heartbeat sent
     * mid-seek moved a room that had been told to start twenty seconds in back to 0.7 s, and
     * every member then got a `Sync` to that. Saying nothing is right here — the room keeps
     * extrapolating from the last moment it was sure of, which is exactly what it is for.
     */
    private sendHeartbeat(): void {
        const leader = this.snapshot?.Leader;
        if (!leader || leader.Member !== this.me) return;
        const entry = this.follower.entry;
        const player = this.deps.player;
        if (!entry || !player) return;
        if (player.isBuffering()) return;
        const at = this.clock.roomNow();
        this.deps.connection.send({
            Type: 'Heartbeat',
            Data: {
                Epoch: leader.Epoch,
                Entry: entry,
                Position: toContent(this.mapFor(entry), player.getPosition()),
                IsPlaying: player.isPlaying(),
                At: at,
            },
        });
    }

    private sendMetrics(): void {
        const since = this.now() - BUFFERING_WINDOW_MS;
        this.bufferingAt = this.bufferingAt.filter(at => at >= since);
        this.deps.connection.send({
            Type: 'Report',
            Data: {
                RttMs: this.clock.rttMs,
                JitterMs: this.clock.jitterMs,
                BufferingEvents: this.bufferingAt.length,
                OnBattery: this.onBattery() === true,
                // Read off the player's actual position and subtracted from the reference,
                // never worked out from where it was expected to be. Zero when nothing is
                // playing, which is what the field means.
                // Negated: behind is positive here, ahead is positive on the wire.
                DriftMs: -(this.follower.behindMs ?? 0),
            },
        });
    }

    private reportBuffering(): void {
        const entry = this.follower.entry;
        if (!entry || !this.deps.player) return;
        this.bufferingAt.push(this.now());
        this.deps.connection.send({
            Type: 'Buffering',
            Data: { Entry: entry, Position: this.follower.contentPosition(entry) },
        });
    }

    private reportReadyHere(isPlaying: boolean): void {
        const entry = this.follower.entry;
        if (!entry || !this.deps.player) return;
        this.deps.connection.send({
            Type: 'Ready',
            Data: { Entry: entry, Position: this.follower.contentPosition(entry), IsPlaying: isPlaying },
        });
    }

    private reportReady(entry: EntryId, position: ContentTicks): void {
        this.deps.connection.send({
            Type: 'Ready',
            Data: { Entry: entry, Position: position, IsPlaying: this.deps.player?.isPlaying() ?? false },
        });
    }

    /** What somebody did in mpv becomes what they asked the room for. The room decides. */
    private forward(action: UserAction): void {
        switch (action.type) {
            case 'pause':
                this.deps.connection.send({ Type: 'Pause' });
                return;
            case 'resume':
                this.deps.connection.send({ Type: 'Resume' });
                return;
            case 'seek': {
                const entry = this.follower.entry;
                if (!entry) return;
                const map = this.mapFor(entry);
                const position = contentTicks(Math.round(action.position * map.Scale) + map.Offset);
                // This is the only frame in the whole program that can move the room's picture
                // without anybody in the room asking, and it is sent because a player did
                // something the agent did not ask it to. When it is wrong -- a restored
                // position, a seek of the agent's own that was not recognised as one -- the
                // room jumps and the log has to be able to say that this is where it came from.
                this.deps.logger.debug(
                    `mpv was moved from outside to ${(position / TICKS_PER_MS / 1000).toFixed(2)}s ` +
                        `of ${this.titleOf(entry)}; telling the room, which will move everybody`,
                );
                this.deps.connection.send({ Type: 'Seek', Data: { Position: position } });
            }
        }
    }

    // ---------- the files ----------

    /**
     * Says something to this member's own room page, and to nobody else.
     *
     * The OSD and the terminal are where this used to say everything, which are the two places
     * a person is not looking when they have just pressed a button in the room.
     */
    tell(text: string): void {
        if (text) this.deps.connection.send({ Type: 'Notice', Data: { Text: text } });
    }

    /** Reads files somebody picked and brings them to the room. */
    async bring(paths: string[]): Promise<void> {
        const fresh: NewEntry[] = [];
        for (const path of paths) {
            let file: LocalFile;
            this.deps.notify(t('agent.inspecting', { path }), 2000);
            try {
                file = await inspect(path, { tools: this.tools });
            } catch (err) {
                const said = t('agent.unreadable', { path, message: (err as Error).message });
                this.deps.notify(said, 6000);
                this.tell(said);
                continue;
            }
            this.known.set(file.quickHash, file);

            // A copy of something already in the playlist is a copy, not a second entry.
            const existing = this.snapshot?.Details.find(e => e.QuickHash === file.quickHash);
            if (existing) {
                this.declare(existing.Id, file);
                continue;
            }

            // The hash only ever matches a byte-identical copy, and the point of this program
            // is that it usually will not: a different rip of a film already in the playlist
            // comes through here and becomes a *second entry*, silently, which is the worst
            // thing the playlist can do. The duration is the one cheap signal there is -- the
            // same rule the coordinator uses to refuse a declaration -- so when it lines up
            // with something already there, say so instead of pretending nothing happened.
            // Not decided here: picking for somebody would be guessing, and two episodes of
            // the same length would be guessed wrong.
            const alike = this.snapshot?.Details.find(e =>
                looksLikeTheSameFilm(file.duration, e.Duration),
            );
            if (alike) {
                this.tell(t('agent.maybeACopy', { title: alike.Title }));
                this.deps.notify(t('agent.maybeACopy', { title: alike.Title }), 8000);
            }

            const thumbnail = await this.uploadFrame(file);
            fresh.push({
                Title: file.title,
                Duration: contentTicks(file.duration ?? 0),
                QuickHash: file.quickHash,
                Path: file.path,
                Thumbnail: thumbnail,
            });
            this.deps.notify(
                t('agent.inspected', {
                    title: file.title,
                    duration: file.duration === null ? '?' : `${Math.round(file.duration / TICKS_PER_MS / 1000)}s`,
                    hash: file.quickHash,
                }),
                4000,
            );
            // Remembered by hash so the entry the room answers with can be matched to it.
            this.pendingByHash.set(file.quickHash, file);
        }
        if (fresh.length > 0) {
            this.deps.connection.send({ Type: 'AddEntries', Data: { Entries: fresh } });
        }
    }

    private readonly pendingByHash = new Map<string, LocalFile>();

    /** Says this member has a copy of an entry, and what it is. */
    declare(entry: EntryId, file: LocalFile): void {
        this.copies.set(entry, file);
        this.known.set(file.quickHash, file);
        this.deps.connection.send({
            Type: 'Declare',
            Data: {
                Entry: entry,
                QuickHash: file.quickHash,
                Duration: file.duration ?? localTicks(0),
                Path: file.path,
            },
        });
        // What this says is what this agent did, not what the room decided. The room answers
        // with a `SourceStatus`, which may well say it will not take this copy — so claiming
        // "you have it" here would be the agent speaking for the room about the one case where
        // the room disagrees.
        this.deps.notify(t('agent.offered', { title: this.titleOf(entry) }), 2000);
        this.awaitingStatus.set(entry, this.now());
    }

    /**
     * Says so when a copy this member offered went nowhere at all.
     *
     * A copy the coordinator refuses — the wrong film by its duration, or audio that would not
     * correlate after every attempt — now says which: it stays among the entry's holders as
     * `DurationMismatch` or `AlignmentFailed`, and that reaches the person through the ordinary
     * `SourceStatus` line, with the reason in it. This used to read the holder's *absence*
     * instead, because absence was all the wire had, and a guess dressed as a message is worse
     * than either: it could not say why, and it fired for any copy the room dropped for any
     * reason at all.
     *
     * So what is left here is silence, which is a different thing: a declaration nothing ever
     * answered, because the frame was lost or the room never got to it. Said once per copy;
     * offering the file again, or picking a different one, starts the question over.
     */
    private sweepDeclarations(): void {
        if (this.stopped || !this.snapshot || !this.me) return;
        for (const [entry, at] of this.awaitingStatus) {
            const found = entryOf(this.snapshot.Details, entry);
            // The entry is gone, or the room has answered — with a verdict of its own, whichever
            // one. Either way the question this was waiting on has been settled by somebody
            // better placed to settle it.
            if (!found || holderOf(found, this.me)) {
                this.awaitingStatus.delete(entry);
                continue;
            }
            if (this.now() - at < (this.deps.declarePatienceMs ?? DECLARE_PATIENCE_MS)) continue;
            this.awaitingStatus.delete(entry);
            this.deps.notify(t('agent.notTaken', { title: this.titleOf(entry) }), 8000);
            this.deps.logger.warn('nothing ever answered this copy', entry, this.copies.get(entry)?.path);
        }
    }

    /** Reads a file and declares it for one entry: somebody else's entry, this member's copy. */
    async give(entry: EntryId, path: string): Promise<void> {
        this.deps.notify(t('agent.inspecting', { path }), 2000);
        try {
            const file = await inspect(path, { tools: this.tools });
            this.declare(entry, file);
        } catch (err) {
            this.deps.notify(t('agent.unreadable', { path, message: (err as Error).message }), 6000);
        }
    }

    /** A shift the person set by hand, for when the audio cannot settle it. */
    shift(entry: EntryId, byMs: number): void {
        const current = this.manualOffsets.get(entry) ?? contentTicks(0);
        const offset = contentTicks(byMs === 0 ? 0 : current + byMs * TICKS_PER_MS);
        this.manualOffsets.set(entry, offset);
        this.deps.connection.send({ Type: 'SetManualOffset', Data: { Entry: entry, Offset: offset } });
        this.follower.mappingChanged(entry);
        this.deps.notify(t('source.manual', { offset: Math.round(offset / TICKS_PER_MS) }), 2000);
    }

    say(text: string): void {
        this.deps.connection.send({ Type: 'Say', Data: { Text: text } });
    }

    send(frame: ClientFrame): void {
        this.deps.connection.send(frame);
    }

    stop(): void {
        this.stopped = true;
        for (const timer of this.timers.splice(0)) clearInterval(timer);
        if (this.timeTimer) clearTimeout(this.timeTimer);
        this.timeTimer = null;
        this.follower.reset();
    }

    // ---------- what the room needs from this member's files ----------

    /**
     * After any change to the playlist: declare copies this member turns out to have, and
     * upload the feature track of an entry whose timeline is this member's copy.
     */
    private afterPlaylist(): void {
        if (!this.snapshot || !this.me) return;
        for (const entry of this.snapshot.Details) {
            if (!this.copies.has(entry.Id)) {
                const waiting = this.pendingByHash.get(entry.QuickHash);
                const seen = waiting ?? this.known.get(entry.QuickHash);
                if (seen) {
                    this.pendingByHash.delete(entry.QuickHash);
                    this.copies.set(entry.Id, seen);
                    if (entry.AddedBy !== this.me) this.declare(entry.Id, seen);
                }
            }
            void this.considerTrack(entry);
            void this.considerSampling(entry.Id);
        }
    }

    /**
     * The entry's timeline is whoever added it, so that member — and only that member — has a
     * feature track to upload. Until it is there the entry is not `alignable` and everybody
     * with another rip waits as `NeedsAlignment` rather than failing.
     */
    private async considerTrack(entry: EntryInfo): Promise<void> {
        if (entry.AddedBy !== this.me) return;
        if (entry.Alignable || this.uploadedTrack.has(entry.Id) || this.uploadingTrack.has(entry.Id)) return;
        const file = this.copies.get(entry.Id);
        const target = this.target();
        if (!file || !target) return;

        this.uploadingTrack.add(entry.Id);
        try {
            const features = await this.queueDecode(async () => {
                // Said here and not above: with a season in the playlist, what is wanted is a
                // line per fingerprint as it is taken, not twenty-six at once and then silence.
                this.deps.notify(t('agent.trackUploading', { title: entry.Title }), 4000);
                return extractFeatureTrack(file.path, { tools: this.tools });
            });
            await uploadFeatureTrack(target, entry.Id, features, this.deps.fetchImpl ?? fetch);
            this.uploadedTrack.add(entry.Id);
            this.deps.notify(
                t('agent.trackUploaded', { title: entry.Title, frames: features.length }),
                4000,
            );
        } catch (err) {
            this.deps.logger.warn('feature track', entry.Id, err);
            this.deps.notify(
                t('agent.trackFailed', { title: entry.Title, message: (err as Error).message }),
                6000,
            );
        } finally {
            this.uploadingTrack.delete(entry.Id);
        }
    }

    /**
     * Thirty seconds of this copy's own audio, sent of the agent's own accord.
     *
     * Nothing in the wire lets the coordinator ask for a sample, and it does not wait to be
     * given one: it moves a copy to `Aligning` the moment the entry becomes alignable, times
     * the attempt out after a minute, and after three of those calls the copy incompatible. So
     * the sample has to be volunteered, and volunteered again every time the room says it is
     * measuring, or a perfectly good copy is thrown out in about three minutes.
     *
     * Hence both states count:
     *
     * - `NeedsAlignment` — nothing has been measured yet, and sending now means the first
     *   attempt has its sample before it starts, instead of waiting out its minute.
     * - `Aligning` — the room *is* measuring and has nothing to measure with. This is the
     *   state a timed-out attempt comes back to, and the one a ten-minute re-measurement of an
     *   already-aligned copy starts in.
     *
     * `Exact` needs nothing and `Aligned` is done; sampling either would be noise. The short
     * cooldown is so that one state change arriving twice — as a `SourceStatus` and again in a
     * snapshot — does not decode the same thirty seconds twice.
     */
    /** Every entry, every few seconds: whatever still needs a sample gets one. */
    private sweepSampling(): void {
        if (this.stopped || !this.snapshot) return;
        for (const entry of this.snapshot.Details) void this.considerSampling(entry.Id);
    }

    private async considerSampling(entryId: EntryId): Promise<void> {
        if (!this.snapshot || !this.me) return;
        const entry = entryOf(this.snapshot.Details, entryId);
        const mine = entry && holderOf(entry, this.me);
        if (!entry || !mine) return;
        if (mine.Holding !== 'NeedsAlignment' && mine.Holding !== 'Aligning') {
            // Settled, so a re-measurement ten minutes from now starts from the first window
            // again rather than from wherever the last round happened to stop.
            this.sampleAttempts.delete(entryId);
            return;
        }
        if (!entry.Alignable || this.samplingEntry.has(entryId)) return;
        const since = this.sampledAt.get(entryId);
        if (since !== undefined && this.now() - since < SAMPLE_COOLDOWN_MS) return;
        const file = this.copies.get(entryId);
        if (!file) return;

        this.samplingEntry.add(entryId);
        this.sampledAt.set(entryId, this.now());
        this.deps.notify(t('agent.sampling', { title: entry.Title }), 4000);
        try {
            const attempt = this.sampleAttempts.get(entryId) ?? 0;
            this.sampleAttempts.set(entryId, attempt + 1);
            const start = this.sampleStart(file, attempt);
            const pcm = await this.queueDecode(() =>
                decodeWindow(file.path, start, SAMPLE_SECONDS + 0.5, this.tools),
            );
            if (pcm.length < 8000) throw new Error('less than a second of audio came back');
            const stream = new Spfp1Stream();
            stream.push(pcm);
            const all = stream.finish();
            const features = Array.from(all.subarray(0, SAMPLE_SECONDS * FRAME_RATE));
            this.deps.connection.send({
                Type: 'AlignmentSample',
                Data: { Entry: entryId, LocalStart: start, Features: features },
            });
        } catch (err) {
            this.deps.logger.warn('alignment sample', entryId, err);
            this.deps.notify(
                t('agent.sampleFailed', { title: entry.Title, message: (err as Error).message }),
                6000,
            );
        } finally {
            this.samplingEntry.delete(entryId);
        }
    }

    /**
     * Where to take the sample from.
     *
     * The protocol does not say, and the coordinator looks within ±90 s of where it expects the
     * sample to land, so the window has to be somewhere both copies are likely to be showing the
     * same thing: a tenth of the way in, past the logos and well before the credits, and never
     * so close to the end that thirty seconds do not fit.
     *
     * Each further attempt for the same entry moves to a different window. The coordinator
     * allows three attempts and then calls the copy incompatible, and thirty seconds of audio
     * that failed to correlate will fail the same way however many times it is sent: a silent
     * stretch, a different dub on that scene, a periodic bit of score that matches everywhere
     * and so matches nowhere. Moving the window is the only thing that makes a second attempt
     * worth having.
     */
    private sampleStart(file: LocalFile, attempt: number): LocalTicks {
        const duration = file.duration;
        if (duration === null || duration <= 0) return localTicks(0);
        const sample = SAMPLE_SECONDS * 1000 * TICKS_PER_MS;
        const at = SAMPLE_WINDOWS[attempt % SAMPLE_WINDOWS.length] as number;
        return localTicks(Math.max(0, Math.min(duration * at, duration - sample)));
    }

    private async uploadFrame(file: LocalFile): Promise<string | null> {
        const target = this.target();
        if (!target) return null;
        const jpeg = await frameFor(file, { tools: this.tools });
        if (!jpeg) {
            this.deps.notify(t('agent.noThumbnail', { path: file.path }), 4000);
            return null;
        }
        try {
            return await uploadThumbnail(target, jpeg, this.deps.fetchImpl ?? fetch);
        } catch (err) {
            this.deps.logger.warn('thumbnail', err);
            return null;
        }
    }

    private target(): UploadTarget | null {
        // Not before the room has answered Hello: an upload before then has no entry to belong
        // to. The token is all the coordinator asks for; it never wants a member id.
        if (!this.me) return null;
        return { baseUrl: this.deps.baseUrl, token: this.deps.token };
    }
}
