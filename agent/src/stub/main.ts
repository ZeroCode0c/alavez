#!/usr/bin/env node
/**
 * The stub coordinator, on its own, so the room in the browser and the agent can both be
 * developed before the real one exists. It is not the coordinator; see `coordinator.ts`.
 */
import { startStub } from './coordinator.ts';

export async function main(argv: string[]): Promise<number> {
    const port = Number(argv.find(a => /^\d+$/.test(a)) ?? 8787);
    const stub = await startStub({
        port,
        pingMs: 10_000,
        syncMs: 1000,
        onLog: message => process.stderr.write(`stub: ${message}\n`),
    });
    process.stdout.write(`${stub.link}\n`);
    process.stderr.write(`stub coordinator on ${stub.baseUrl}, room ${stub.roomId}\n`);
    await new Promise<void>(resolve => {
        process.once('SIGINT', () => resolve());
        process.once('SIGTERM', () => resolve());
    });
    await stub.close();
    return 0;
}

if (import.meta.filename === process.argv[1]) {
    main(process.argv.slice(2)).then(
        code => {
            process.exitCode = code;
        },
        (error: unknown) => {
            process.stderr.write(`${(error as Error).stack ?? String(error)}\n`);
            process.exitCode = 1;
        },
    );
}
