/**
 * Whether this machine is on battery, which costs a member a little in the room's score.
 *
 * Read from sysfs, because every other way of asking on Linux means a D-Bus round trip to a
 * service that may not be running. A desktop has no battery and says so by answering nothing:
 * `null` is "there is nothing to report", which is different from "it is plugged in".
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const ROOT = '/sys/class/power_supply';

export function readOnBattery(root = ROOT): boolean | null {
    let entries: string[];
    try {
        entries = readdirSync(root);
    } catch {
        return null;
    }
    let sawBattery = false;
    for (const name of entries) {
        try {
            const dir = path.join(root, name);
            const type = readFileSync(path.join(dir, 'type'), 'utf8').trim();
            if (type === 'Mains' && readFileSync(path.join(dir, 'online'), 'utf8').trim() === '1') return false;
            if (type !== 'Battery') continue;
            sawBattery = true;
            if (readFileSync(path.join(dir, 'status'), 'utf8').trim() === 'Discharging') return true;
        } catch {
            // An unreadable entry is not an answer; the next one may be.
        }
    }
    return sawBattery ? false : null;
}

/** The same, read at most every `ttlMs`: the metrics loop asks every five seconds. */
export function cachedOnBattery(ttlMs = 30_000, read = readOnBattery): () => boolean | null {
    let at = -Infinity;
    let value: boolean | null = null;
    return () => {
        const now = Date.now();
        if (now - at > ttlMs) {
            value = read();
            at = now;
        }
        return value;
    };
}
