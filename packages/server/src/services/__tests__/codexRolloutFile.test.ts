/**
 * ISSUE-198: reading a Codex rollout in either form — `.jsonl`, or the `.jsonl.zst` Codex swaps an
 * idle thread's rollout for — as the same text with the same byte offsets.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, unlinkSync, appendFileSync } from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import {
  existingRolloutForm,
  openRolloutStream,
  rolloutTextSize,
  sameRollout,
} from '../codexRolloutFile.js';
import { CodexRolloutCache } from '../codexRolloutCache.js';
import { readCodexForkBase, readCodexTurnToolCalls } from '../codexHistoryParser.js';

const zstdOk = typeof (zlib as { zstdCompressSync?: unknown }).zstdCompressSync === 'function';
const SID = 'thread-zst-test';

let dir: string;
let plain: string;
let zst: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'codex-zst-'));
  plain = path.join(dir, `rollout-2026-12-01T00-00-00-${SID}.jsonl`);
  zst = `${plain}.zst`;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ts = (n: number) => new Date(1700000000000 + n * 60_000).toISOString();
const jl = (o: unknown) => `${JSON.stringify(o)}\n`;
function turn(n: number): string {
  return (
    jl({ timestamp: ts(n), ordinal: n * 3, type: 'event_msg', payload: { type: 'user_message', message: `prompt ${n}` } }) +
    jl({ timestamp: ts(n), ordinal: n * 3 + 1, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `prompt ${n}` }] } }) +
    jl({ timestamp: ts(n), ordinal: n * 3 + 2, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `answer ${n} — 한글` }] } })
  );
}
const turns = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => turn(from + i)).join('');
const compress = (text: string | Buffer) => writeFileSync(zst, zlib.zstdCompressSync(Buffer.from(text)));
async function readAll(file: string, range?: { start?: number; end?: number }): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of openRolloutStream(file, range)) parts.push(c as Buffer);
  return Buffer.concat(parts);
}

describe('rollout names', () => {
  it('treats the two forms of one rollout as the same and finds whichever exists', () => {
    expect(sameRollout(plain, zst)).toBe(true);
    expect(sameRollout(plain, path.join(dir, 'other.jsonl'))).toBe(false);
    expect(existingRolloutForm(plain)).toBeNull();
    writeFileSync(zst, '');
    expect(existingRolloutForm(plain)).toBe(zst);
    unlinkSync(zst);
    writeFileSync(plain, '');
    expect(existingRolloutForm(zst)).toBe(plain);
  });
});

describe.skipIf(!zstdOk)('compressed rollout text', () => {
  it('reads any byte range and the size of the decompressed text', async () => {
    const text = Buffer.from(turns(1, 50));
    writeFileSync(plain, text);
    compress(text);
    expect(await rolloutTextSize(zst)).toBe(text.length);
    expect(await rolloutTextSize(plain)).toBe(text.length);
    expect((await readAll(zst)).equals(text)).toBe(true);
    for (const [start, end] of [[0, 9], [123, 4567], [text.length - 10, text.length - 1], [700, undefined]] as const) {
      const want = text.subarray(start, end === undefined ? undefined : end + 1);
      expect((await readAll(zst, { start, end })).equals(want)).toBe(true);
      expect((await readAll(plain, { start, end })).equals(want)).toBe(true);
    }
  });

  it('reads a fork cut and a turn\'s tool calls at the same offsets as the plain file', async () => {
    const meta = jl({ type: 'session_meta', payload: { id: SID, forked_from_id: 'src-thread', history_base: { thread_id: 'src-thread', end_byte_offset: 42 } } });
    const call = jl({ timestamp: ts(9), type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'shell_command', arguments: '{"command":"ls"}' } });
    const head = meta + turn(1);
    compress(head + call);
    expect(await readCodexForkBase(zst)).toEqual({ threadId: 'src-thread', endByte: 42 });
    const calls = await readCodexTurnToolCalls(zst, Buffer.byteLength(head), new Set(), SID);
    expect(calls?.map((c) => c.id)).toEqual(['c1']);
  });
});

describe.skipIf(!zstdOk)('history cache over a compressed rollout', () => {
  const projectDir = () => path.join(dir, 'project');
  const req = (rolloutPath: string, extra: { waitComplete?: boolean } = {}) => ({ sessionId: SID, rolloutPath, projectDir: projectDir(), ...extra });

  it('restores the same messages as the plain file, also through a tail-first open', async () => {
    const text = turns(1, 20);
    writeFileSync(plain, text);
    const fromPlain = new CodexRolloutCache();
    const want = (await fromPlain.getMessages(req(plain))).messages.map((m) => [m.id, m.content]);
    await fromPlain.settlePersists();
    unlinkSync(plain);
    compress(text);
    rmSync(projectDir(), { recursive: true, force: true });

    const whole = new CodexRolloutCache();
    expect((await whole.getMessages(req(zst))).messages.map((m) => [m.id, m.content])).toEqual(want);
    await whole.settlePersists();
    rmSync(projectDir(), { recursive: true, force: true }); // no saved cache: a real cold open
    const tailFirst = new CodexRolloutCache({ tailThresholdBytes: 512, tailWindowsBytes: [700, 100_000], tailTargetMessages: 2 });
    const first = await tailFirst.getMessages(req(zst));
    expect(first.complete).toBe(false);
    expect(first.messages.at(-1)?.content).toBe('answer 20 — 한글');
    const full = await tailFirst.getMessages(req(zst, { waitComplete: true }));
    expect(full.complete).toBe(true);
    expect(full.messages.map((m) => [m.id, m.content])).toEqual(want);
    await tailFirst.settlePersists();
  });

  it('keeps the cache across the swap: compressed — not re-read; unpacked and appended — only the new turn read', async () => {
    const text = turns(1, 3);
    writeFileSync(plain, text);
    const cache = new CodexRolloutCache();
    const before = (await cache.getMessages(req(plain))).messages.map((m) => m.content);

    // Compressed with its consumed bytes overwritten (same length): a re-parse would lose turns.
    unlinkSync(plain);
    compress('x'.repeat(Buffer.byteLength(text) - 1) + '\n');
    expect((await cache.getMessages(req(zst))).messages.map((m) => m.content)).toEqual(before);
    await cache.settlePersists(); // the saved copy the next instance reads
    expect((await new CodexRolloutCache().getMessages(req(zst))).messages.map((m) => m.content)).toEqual(before); // from disk

    // Unpacked on resume, then a turn appended.
    writeFileSync(plain, zlib.zstdDecompressSync(readFileSync(zst)));
    unlinkSync(zst);
    appendFileSync(plain, turn(4));
    expect((await cache.getMessages(req(plain))).messages.map((m) => m.content)).toEqual([...before, 'prompt 4', 'answer 4 — 한글']);
    await cache.settlePersists();
  });
});
