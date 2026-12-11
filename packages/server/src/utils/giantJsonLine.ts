/**
 * Off-loop JSON parsing for oversized NDJSON lines (2026-09-13 outage, part 2).
 *
 * `thread/resume` / `thread/fork` echo the ENTIRE restored thread in their
 * response (`thread.turns` — upstream contract [observed]); on a rollout of
 * hundreds of MB that is one JSON line of comparable size. Parsing it on the
 * main thread blocks the event loop for seconds, and Hammoc never reads the
 * echoed history anyway. So a giant line is parsed in a throwaway worker
 * thread and its oversized leaves are PRUNED there — the main thread receives
 * only the small remainder (ids, model names, scalar fields) via structured
 * clone. (Both calls now ask for `excludeTurns`, so this is the net for a codex
 * build that ignores the field — see THREAD_ECHO_EXCLUDED in codexChatEngine.)
 *
 * Pruning rules (applied in the worker, recorded per path):
 * - arrays longer than 100 entries   → replaced with `[]`
 * - strings longer than 1MB          → truncated to a 4KB head + marker
 * Only RESPONSES (an `id` and no `method`) are pruned — that is where the
 * history echo lives. A giant notification or server request (a multi-MB
 * generated image's base64 in `item/completed`, a big tool output) carries
 * data Hammoc does read, so it is parsed off-loop but delivered intact
 * (RU-08 v2 #7). Small lines never come here (the transport's size gate), so
 * ordinary responses — model lists, rate limits, turn handles — are never pruned.
 */

import { Worker } from 'worker_threads';

/** Self-contained classic-script worker (eval) — no file resolution issues
 *  across tsc dist output and vitest's TS source execution. */
const WORKER_SOURCE = `
const { parentPort } = require('worker_threads');
const MAX_ARRAY_ENTRIES = 100;
const MAX_STRING_CHARS = 1024 * 1024;
parentPort.once('message', (m) => {
  try {
    const value = JSON.parse(Buffer.from(m.buf).toString('utf-8'));
    const pruned = [];
    const visit = (obj, path) => {
      for (const key of Object.keys(obj)) {
        const v = obj[key];
        if (typeof v === 'string' && v.length > MAX_STRING_CHARS) {
          obj[key] = v.slice(0, 4096) + '…[pruned ' + v.length + ' chars]';
          pruned.push(path + key + ':string(' + v.length + ')');
        } else if (Array.isArray(v) && v.length > MAX_ARRAY_ENTRIES) {
          obj[key] = [];
          pruned.push(path + key + ':array(' + v.length + ')');
        } else if (v && typeof v === 'object') {
          visit(v, path + key + '.');
        }
      }
    };
    const isResponse =
      value && typeof value === 'object' && value.id !== undefined && typeof value.method !== 'string';
    if (isResponse) visit(value, '');
    parentPort.postMessage({ ok: true, value, pruned });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: String((e && e.message) || e) });
  }
});
`;

export interface GiantJsonParseResult {
  value: unknown;
  /** Dot paths of pruned leaves, e.g. `result.thread.turns:array(1042)`. */
  pruned: string[];
}

export function parseGiantJsonLine(buf: Buffer): Promise<GiantJsonParseResult> {
  return new Promise((resolve, reject) => {
    // Transfer the bytes zero-copy when the Buffer owns its ArrayBuffer
    // exclusively (Buffer.concat results do); copy otherwise (pooled slices).
    const exclusive = buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength;
    const ab = exclusive ? buf.buffer : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

    const worker = new Worker(WORKER_SOURCE, { eval: true });
    const settle = (fn: () => void) => {
      void worker.terminate();
      fn();
    };
    worker.once('message', (m: { ok: boolean; value?: unknown; pruned?: string[]; error?: string }) =>
      settle(() =>
        m.ok
          ? resolve({ value: m.value, pruned: m.pruned ?? [] })
          : reject(new Error(m.error ?? 'giant JSON parse failed'))
      )
    );
    worker.once('error', (e) => settle(() => reject(e)));
    worker.postMessage({ buf: ab }, [ab as ArrayBuffer]);
  });
}
