/** One decode at a time, in the order asked for, whatever any of them does. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { oneAtATime } from '../src/queue.ts';

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

test('two jobs never run at the same time, however many are queued', async () => {
    const queue = oneAtATime();
    let running = 0;
    let most = 0;
    const order: number[] = [];

    const job = (n: number) => async (): Promise<number> => {
        running += 1;
        most = Math.max(most, running);
        order.push(n);
        await tick();
        await tick();
        running -= 1;
        return n;
    };

    // Twenty-six, which is a season: what the agent used to start all at once.
    const all = await Promise.all(Array.from({ length: 26 }, (_, i) => queue(job(i))));

    assert.equal(most, 1, 'something ran beside something else');
    assert.deepEqual(order, [...Array(26).keys()], 'and the order asked for is the order run');
    assert.deepEqual(all, [...Array(26).keys()], 'each caller gets its own answer back');
});

test('a job that throws does not take the queue with it', async () => {
    // The one that matters in the agent: a file ffmpeg cannot read is ordinary, and it must not
    // stop every fingerprint behind it in the queue for the rest of the night.
    const queue = oneAtATime();
    const ran: string[] = [];

    const bad = queue(async () => {
        ran.push('bad');
        throw new Error('ffmpeg said no');
    });
    const good = queue(async () => {
        ran.push('good');
        return 'fine';
    });

    await assert.rejects(() => bad, /ffmpeg said no/);
    assert.equal(await good, 'fine');
    assert.deepEqual(ran, ['bad', 'good']);
});

test('a job is not started before its turn', async () => {
    const queue = oneAtATime();
    let release = (): void => {};
    const held = new Promise<void>(resolve => {
        release = resolve;
    });
    let secondStarted = false;

    const first = queue(() => held);
    const second = queue(async () => {
        secondStarted = true;
    });

    await tick();
    await tick();
    assert.equal(secondStarted, false, 'it started while the one before it was still running');
    release();
    await first;
    await second;
    assert.equal(secondStarted, true);
});
