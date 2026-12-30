/**
 * Whether two lengths could be the same film.
 *
 * This is the guard on the quietest way the playlist can be wrong: a second rip of something
 * already in it, turned into a second entry because its quick hash does not match. It answers
 * "could be" and never "is", which is the point -- nothing acts on it, it is said to the
 * person, who knows which film they picked.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { looksLikeTheSameFilm } from '../src/media/alike.ts';

const TICKS_PER_SECOND = 10_000_000;
const minutes = (n: number): number => n * 60 * TICKS_PER_SECOND;

test('two rips of a two-hour film match, even with different end credits', () => {
    assert.equal(looksLikeTheSameFilm(minutes(120), minutes(120)), true);
    // Within two per cent: a minute and a half out of two hours.
    assert.equal(looksLikeTheSameFilm(minutes(120) + minutes(1.5), minutes(120)), true);
});

test('ten seconds is allowed even when two per cent would not be', () => {
    // A trailer or a logo on the front of a short clip. Two per cent of three minutes is
    // under four seconds, which would refuse a copy that is obviously the same thing.
    assert.equal(looksLikeTheSameFilm(minutes(3) + 8 * TICKS_PER_SECOND, minutes(3)), true);
});

test('a PAL speed-up is the same film, which is the whole reason this program exists', () => {
    // 25 fps against 23.976: the same content, four per cent shorter. Flat tolerance refuses
    // it; the scale family does not.
    const pal = Math.round(minutes(120) * (23.976 / 25));
    assert.equal(Math.abs(pal - minutes(120)) > 0.02 * minutes(120), true, 'premise: too far for the flat rule');
    assert.equal(looksLikeTheSameFilm(pal, minutes(120)), true);
});

test('two different films of different lengths do not match', () => {
    assert.equal(looksLikeTheSameFilm(minutes(90), minutes(120)), false);
});

test('a length nobody has measured is not a match, because unknown is not equal', () => {
    assert.equal(looksLikeTheSameFilm(0, minutes(120)), false);
    assert.equal(looksLikeTheSameFilm(minutes(120), 0), false);
    assert.equal(looksLikeTheSameFilm(null, minutes(120)), false);
    assert.equal(looksLikeTheSameFilm(minutes(120), null), false);
    assert.equal(looksLikeTheSameFilm(-1, -1), false);
});

test('two episodes of the same length do match, and that is why nothing acts on this alone', () => {
    // Stated as a test because it is the reason the agent only *says* so: deciding here would
    // declare episode two as a copy of episode one and strand somebody's file.
    assert.equal(looksLikeTheSameFilm(minutes(42), minutes(42)), true);
});
