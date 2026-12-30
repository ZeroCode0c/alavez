/// <reference types="vitest/config" />
import { defineConfig } from 'vite';

/**
 * The coordinator serves this, so the build is a folder of static files and nothing else:
 * one thing to deploy (`PHILOSOPHY.md`, *one repository*).
 *
 * `base` is absolute because a room lives at `/n/<token>`: a relative base would look for
 * `/n/assets/…`. The dev server proxies the wire and the thumbnails to the stub coordinator,
 * so `npm run dev` talks to the same paths the real one will serve.
 */
const STUB = process.env['ALAVEZ_STUB'] ?? 'http://127.0.0.1:8787';

export default defineConfig({
    base: '/',
    build: {
        outDir: 'dist',
        target: 'es2022',
        assetsDir: 'assets',
        sourcemap: true,
    },
    esbuild: {
        jsx: 'automatic',
        jsxImportSource: 'preact',
    },
    server: {
        port: 5273,
        // The shared catalogues live at the repository root, one level above this package.
        fs: { allow: ['..'] },
        proxy: {
            '/ws': { target: STUB, ws: true },
            '/thumb': { target: STUB },
            '/pick': { target: STUB },
        },
    },
    test: {
        include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
        // Pure by default. The one test that draws the room asks for a document itself, with
        // an `@vitest-environment` line of its own.
        environment: 'node',
    },
});
