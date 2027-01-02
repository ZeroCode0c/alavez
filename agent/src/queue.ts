/**
 * One at a time.
 *
 * The agent runs `ffmpeg` over whole films: a fingerprint of every copy somebody brings, and a
 * thirty-second window of every copy the room is still measuring. Asked for them as they come,
 * it started one process per entry *at once* -- a season in a playlist is twenty-six of them,
 * decoding twenty-six films on the machine that is also trying to play one. Nothing in a room
 * waits on a fingerprint (an unaligned copy waits as `NeedsAlignment` and says so), and no disk
 * is faster for being asked twenty-six things at the same time, so the only thing that
 * parallelism bought was a player starved of the machine it needs.
 *
 * Deliberately not a pool of two or four: the number of cores free is not knowable from here,
 * and the one job that must have the machine is the one nobody queued, which is mpv.
 */
export type Queue = <T>(job: () => Promise<T>) => Promise<T>;

export function oneAtATime(): Queue {
    // What the queue is waiting on. Never rejects and never holds a job's result, so one job's
    // failure cannot break the chain and nothing is kept alive by having been queued.
    let tail: Promise<void> = Promise.resolve();
    return <T>(job: () => Promise<T>): Promise<T> => {
        const mine = tail.then(job);
        tail = mine.then(
            () => undefined,
            () => undefined,
        );
        return mine;
    };
}
