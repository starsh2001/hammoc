/// <reference types="vitest" />
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

/**
 * Test-worker fan-out cap (mirrors packages/server/vitest.config.ts).
 *
 * Vitest defaults to (cores - 1) workers and each worker is a separate Node
 * process with its own V8 heap — plus a jsdom environment here, which is not
 * cheap. On a many-core box that fan-out is enough commit charge to overrun the
 * machine's limit, at which point workers are killed mid-run ("Worker exited
 * unexpectedly" / fatal OOM) no matter what the tests contain. Half the cores,
 * hard-capped at 8; the floor of 2 keeps small CI boxes parallel.
 *
 * `minWorkers` must be set alongside it: vitest defaults BOTH bounds to
 * (cores - 1), so lowering only the ceiling makes min > max and the pool
 * refuses to start (RangeError: minThreads and maxThreads must not conflict).
 */
const maxWorkers = Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2)));

interface ViteManifestChunk {
  file: string;
  imports?: string[];
  css?: string[];
}

/**
 * Precache only the app shell (Story BS-28): everything outside assets/ (index.html, icons,
 * the web manifest) plus the entry chunk, its static-import closure and their CSS. Page,
 * overlay, grammar, diagram, PDF and non-English locale chunks are left to the service
 * worker's runtime asset cache, filled the first time each one is actually used.
 *
 * File-name globs cannot draw this line (`index-*.js` names many non-entry chunks too), so
 * the closure is walked from the Vite build manifest.
 */
const precacheAppShellOnly = async (entries: Array<{ url: string; size: number }>) => {
  const manifestPath = fileURLToPath(new URL('./dist/.vite/manifest.json', import.meta.url));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, ViteManifestChunk>;
  const shell = new Set<string>();
  const seen = new Set<string>();
  const stack = ['index.html'];
  while (stack.length) {
    const key = stack.pop()!;
    const chunk = manifest[key];
    if (seen.has(key) || !chunk) continue;
    seen.add(key);
    shell.add(chunk.file);
    for (const css of chunk.css ?? []) shell.add(css);
    stack.push(...(chunk.imports ?? []));
  }
  return { manifest: entries.filter((e) => !e.url.startsWith('assets/') || shell.has(e.url)), warnings: [] };
};

/**
 * pdf.js's predefined Adobe CMaps, globbed by the PDF viewer. A glob takes a path or an
 * alias — not a package name — and the package is hoisted to the workspace root.
 */
const pdfjsCmapsDir = path
  .join(path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'cmaps')
  .replace(/\\/g, '/');

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const serverPort = env.VITE_SERVER_PORT || '3001';
  const serverTarget = `http://localhost:${serverPort}`;

  return {
    plugins: [
      react(),
      VitePWA({
        strategies: 'injectManifest',
        srcDir: 'src',
        filename: 'sw.ts',
        // The app registers sw.js itself (utils/serviceWorkerUpdate) to decide when a new version
        // reloads the tab — the plugin's auto-update register reloads even over unsaved edits.
        injectRegister: false,
        includeAssets: ['favicon.png', 'favicon-192.png', 'favicon-512.png', 'logo-header.png', 'logo-splash.png'],
        manifest: {
          name: 'Hammoc',
          short_name: 'Hammoc',
          description: 'Hammoc - AI Development Studio',
          theme_color: '#0f172a',
          background_color: '#0f172a',
          display: 'standalone',
          orientation: 'portrait',
          start_url: '/',
          icons: [
            {
              src: '/favicon-192.png',
              sizes: '192x192',
              type: 'image/png',
            },
            {
              src: '/favicon-512.png',
              sizes: '512x512',
              type: 'image/png',
            },
            {
              src: '/favicon-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        injectManifest: {
          // No size override: the app shell is well under Workbox's 2 MiB default, and keeping the
          // default means an entry chunk that ever grows past it fails loudly with a build warning.
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
          manifestTransforms: [precacheAppShellOnly],
        },
      }),
    ],
    appType: 'spa',
    resolve: {
      alias: {
        '@pdfjs-cmaps': pdfjsCmapsDir,
        // A staged build (server stagedBuild.ts, Story BS-53) bundles the shared package it
        // just built beside the running one, not the one the running server uses.
        ...(process.env.HAMMOC_SHARED_ENTRY ? { '@hammoc/shared': process.env.HAMMOC_SHARED_ENTRY } : {}),
      },
    },
    build: {
      // The manifest maps every chunk to its static `imports`, so scripts/measure-bundle.mjs can
      // walk the chat route's initial closure and the SW precache can be scoped to the app shell.
      manifest: true,
      rollupOptions: {
        output: {
          // Lazy locale chunks would all be named after their namespace (`chat-*.js` for every
          // language); name them `locale-<lng>-<ns>-*.js` so a network log shows which language
          // was fetched.
          chunkFileNames: (chunk) => {
            const locale = chunk.facadeModuleId?.match(/[\\/]locales[\\/]([^\\/]+)[\\/]([^\\/]+)\.json$/);
            return locale ? `assets/locale-${locale[1]}-${locale[2]}-[hash].js` : 'assets/[name]-[hash].js';
          },
        },
      },
    },
    server: {
      watch: {
        ignored: ['**/.qlaude/**', '**/.gemini/**', '**/.plan/**', '**/cookies.txt'],
      },
      host: true,
      port: parseInt(env.VITE_CLIENT_PORT || '5173'),
      proxy: {
        '/api': {
          target: serverTarget,
          changeOrigin: true,
        },
        '/health': {
          target: serverTarget,
          changeOrigin: true,
        },
      },
    },
    test: {
      globals: true,
      environment: 'jsdom',
      minWorkers: 1,
      maxWorkers,
      setupFiles: ['./src/test-utils/setup.ts'],
      // Vitest blanks CSS modules by default; let the raw index.css import through so the
      // theme-surface-token guard can read the token definitions (plain CSS imports stay blank).
      css: { include: [/index\.css\?raw$/] },
      include: ['src/**/*.test.{ts,tsx}'],
      env: {
        NODE_ENV: 'test',
      },
    },
  };
});
