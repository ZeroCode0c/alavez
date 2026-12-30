/**
 * Runs the stub coordinator.
 *
 * `npm run stub`, then `npm run dev` beside it: the dev server proxies `/ws`, `/thumb` and
 * `/pick` here, so the room talks to the same paths the real coordinator will serve. Open
 * `http://127.0.0.1:5273/n/demo`.
 */

import { startStub } from './server.js';

const port = Number(process.env['ALAVEZ_STUB_PORT'] ?? 8787);
const token = process.env['ALAVEZ_STUB_ROOM'] ?? 'demo';

const stub = await startStub({ port, tokens: [token], theatre: true });
process.stdout.write(
    `alavez stub coordinator on http://127.0.0.1:${stub.port} — the room is /n/${token}\n`,
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
        void stub.stop().then(() => process.exit(0));
    });
}
