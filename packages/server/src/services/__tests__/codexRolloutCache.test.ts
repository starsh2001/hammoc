/**
 * codexRolloutCache — incremental parsed-transcript cache (2026-09-13 outage fix).
 *
 * The proofs of the incremental property are structural, not timing-based:
 * once a byte range is consumed, the tests CORRUPT that range in place
 * (same length, so the size-only shrink guard stays silent) and assert the
 * restored messages do not change — a re-parse from byte 0 would either lose
 * messages or throw, an incremental parse never looks at those bytes again.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, existsSync, readFileSync, openSync, writeSync, closeSync, promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import { buildTextAttachmentNote, TEXT_ATTACHMENT_MIME } from '@hammoc/shared';
import { CodexRolloutCache, readRolloutTailLines } from '../codexRolloutCache.js';

const SID = 'thread-cache-test';

let baseDir: string;
let projectDir: string;
let rolloutPath: string;

beforeEach(() => {
  baseDir = mkdtempSync(path.join(os.tmpdir(), 'codex-cache-'));
  projectDir = path.join(baseDir, 'project');
  rolloutPath = path.join(baseDir, 'rollout.jsonl');
});

afterEach(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

const ts = (n: number) => new Date(1700000000000 + n * 60_000).toISOString();
const jl = (o: unknown) => `${JSON.stringify(o)}\n`;

/** One full turn: user_message event + user response_item + assistant reply. */
function turn(n: number, ordinalBase?: number): string {
  const ord = (k: number) => (ordinalBase === undefined ? {} : { ordinal: ordinalBase + k });
  return (
    jl({ timestamp: ts(n), ...ord(0), type: 'event_msg', payload: { type: 'user_message', message: `prompt ${n}` } }) +
    jl({
      timestamp: ts(n),
      ...ord(1),
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `prompt ${n}` }] },
    }) +
    jl({
      timestamp: ts(n),
      ...ord(2),
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `answer ${n}` }] },
    })
  );
}

function functionCall(callId: string, n: number): string {
  return jl({
    timestamp: ts(n),
    type: 'response_item',
    payload: { type: 'function_call', call_id: callId, name: 'shell_command', arguments: '{"command":"ls"}' },
  });
}

function functionCallOutput(callId: string, n: number): string {
  return jl({
    timestamp: ts(n),
    type: 'response_item',
    payload: { type: 'function_call_output', call_id: callId, output: 'Exit code: 0\nOutput:\nok' },
  });
}

/** Overwrite already-consumed bytes IN PLACE (same length) with junk. */
function corruptConsumedHead(filePath: string, bytes: number): void {
  const fd = openSync(filePath, 'r+');
  try {
    writeSync(fd, Buffer.alloc(bytes, 0x78 /* 'x' */), 0, bytes, 0);
  } finally {
    closeSync(fd);
  }
}

function request(cacheOpts: { waitComplete?: boolean } = {}) {
  return { sessionId: SID, rolloutPath, projectDir, ...cacheOpts };
}

const cachePath = () => path.join(projectDir, 'history-cache', `${SID}.json`);

describe('codexRolloutCache — cold build', () => {
  it('parses a small file inline, marks it complete, and persists to disk', async () => {
    writeFileSync(rolloutPath, turn(1) + turn(2), 'utf-8');
    const cache = new CodexRolloutCache();

    const { messages, complete } = await cache.getMessages(request());

    expect(complete).toBe(true);
    expect(messages.map((m) => [m.type, m.content])).toEqual([
      ['user', 'prompt 1'],
      ['assistant', 'answer 1'],
      ['user', 'prompt 2'],
      ['assistant', 'answer 2'],
    ]);
    await vi.waitFor(() => expect(existsSync(cachePath())).toBe(true));
    const doc = JSON.parse(readFileSync(cachePath(), 'utf-8'));
    expect(doc.complete).toBe(true);
    expect(doc.rolloutPath).toBe(rolloutPath);
  });

  it('rebuilds caches produced before prompt and native-outcome restoration changed', async () => {
    writeFileSync(rolloutPath, turn(1), 'utf-8');
    await fsp.mkdir(path.dirname(cachePath()), { recursive: true });
    writeFileSync(cachePath(), JSON.stringify({
      version: 1, rolloutPath, byteOffset: Buffer.byteLength(turn(1)), complete: true,
      lineIndex: 3, hasUserMessageEvents: true, realUserPrompts: ['prompt 1'], messages: [],
    }));

    const cache = new CodexRolloutCache();
    const restored = await cache.getMessages(request());
    expect(restored.messages.map((m) => m.content)).toEqual(['prompt 1', 'answer 1']);
    await cache.invalidate(SID, projectDir);
  });
});

describe('codexRolloutCache — invalidation', () => {
  it('waits for an in-flight atomic writer before removing memory, disk and temporary caches', async () => {
    writeFileSync(rolloutPath, turn(1), 'utf-8');
    const cache = new CodexRolloutCache();
    const rename = fsp.rename.bind(fsp);
    let notifyRename!: () => void;
    let releaseRename!: () => void;
    const renameEntered = new Promise<void>((resolve) => { notifyRename = resolve; });
    const renameAllowed = new Promise<void>((resolve) => { releaseRename = resolve; });
    const delayedRename = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (to === cachePath()) {
        notifyRename();
        await renameAllowed;
      }
      return rename(from, to);
    });
    try {
      await cache.getMessages(request());
      await renameEntered;
      let invalidated = false;
      const invalidation = cache.invalidate(SID, projectDir).then(() => { invalidated = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(invalidated).toBe(false);
      releaseRename();
      await invalidation;
      expect(existsSync(cachePath())).toBe(false);
      expect(existsSync(`${cachePath()}.tmp`)).toBe(false);
      rmSync(rolloutPath);
      expect((await cache.getMessages(request())).messages).toEqual([]);
    } finally {
      releaseRename();
      delayedRename.mockRestore();
    }
  });
});

describe('codexRolloutCache — incremental consumption', () => {
  it('persists messages and the byte offset from the same snapshot while new bytes arrive', async () => {
    writeFileSync(rolloutPath, turn(1), 'utf-8');
    const cache = new CodexRolloutCache();
    const mkdir = fsp.mkdir.bind(fsp);
    let notifyWriter!: () => void;
    let releaseWriter!: () => void;
    const writerEntered = new Promise<void>((resolve) => { notifyWriter = resolve; });
    const writerAllowed = new Promise<void>((resolve) => { releaseWriter = resolve; });
    const delayedMkdir = vi.spyOn(fsp, 'mkdir').mockImplementation((async (...args: Parameters<typeof fsp.mkdir>) => {
      if (args[0] === path.dirname(cachePath())) {
        notifyWriter();
        await writerAllowed;
      }
      return mkdir(...args);
    }) as typeof fsp.mkdir);
    try {
      await cache.getMessages(request());
      await writerEntered;
      appendFileSync(rolloutPath, turn(2));
      await cache.getMessages(request());
      releaseWriter();
      await vi.waitFor(() => expect(existsSync(cachePath())).toBe(true));
      const restarted = new CodexRolloutCache();
      const restored = await restarted.getMessages(request());
      expect(restored.messages.map((m) => m.content)).toEqual(['prompt 1', 'answer 1', 'prompt 2', 'answer 2']);
      await restarted.invalidate(SID, projectDir);
    } finally {
      releaseWriter();
      delayedMkdir.mockRestore();
      await cache.invalidate(SID, projectDir);
    }
  });

  it('restores a wrapper-shaped prompt confirmed after a disk-cache restart in its original position', async () => {
    const prompt = '<environment_context>\n<cwd>D:/real-prompt</cwd>\n</environment_context>';
    writeFileSync(rolloutPath, turn(1) + jl({ type: 'response_item', timestamp: ts(2), payload: {
      type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }],
    } }) + jl({ type: 'response_item', timestamp: ts(2), payload: {
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'following answer' }],
    } }), 'utf-8');
    const first = new CodexRolloutCache();
    await first.getMessages(request());
    await vi.waitFor(() => expect(existsSync(cachePath())).toBe(true));
    corruptConsumedHead(rolloutPath, Buffer.byteLength(readFileSync(rolloutPath, 'utf-8')));
    appendFileSync(rolloutPath, jl({ type: 'event_msg', timestamp: ts(2), payload: { type: 'item_completed', item: {
      type: 'UserMessage', id: 'confirmed', content: [{ type: 'text', text: prompt }],
    } } }));
    const second = new CodexRolloutCache();
    const restored = await second.getMessages(request());
    expect(restored.messages.map((m) => m.content)).toEqual(['prompt 1', 'answer 1', prompt, 'following answer']);
    await second.invalidate(SID, projectDir);
  });

  it('parses only appended bytes and merges a tool output onto a call from an earlier chunk', async () => {
    writeFileSync(rolloutPath, turn(1) + functionCall('c1', 2), 'utf-8');
    const consumedBytes = Buffer.byteLength(readFileSync(rolloutPath, 'utf-8'));
    const cache = new CodexRolloutCache();

    const first = await cache.getMessages(request());
    const toolBefore = first.messages.find((m) => m.type === 'tool_use');
    expect(toolBefore).toBeDefined();
    expect(toolBefore?.toolResult).toBeUndefined();

    // Corrupt the consumed range — an incremental parser never re-reads it.
    corruptConsumedHead(rolloutPath, consumedBytes);
    appendFileSync(rolloutPath, functionCallOutput('c1', 3) + turn(4), 'utf-8');

    const second = await cache.getMessages(request());
    expect(second.complete).toBe(true);
    // Old content is intact (nothing re-read), new content appended.
    expect(second.messages.map((m) => [m.type, m.content])).toEqual([
      ['user', 'prompt 1'],
      ['assistant', 'answer 1'],
      ['tool_use', ''],
      ['user', 'prompt 4'],
      ['assistant', 'answer 4'],
    ]);
    // The output landed on the tool_use parsed in the PREVIOUS call.
    const tool = second.messages.find((m) => m.type === 'tool_use');
    expect(tool?.toolResult).toMatchObject({ success: true });
  });

  it('continues incrementally from the disk cache after a restart (new instance)', async () => {
    writeFileSync(rolloutPath, turn(1), 'utf-8');
    const consumedBytes = Buffer.byteLength(readFileSync(rolloutPath, 'utf-8'));

    const cacheA = new CodexRolloutCache();
    await cacheA.getMessages(request());
    await vi.waitFor(() => expect(existsSync(cachePath())).toBe(true));

    corruptConsumedHead(rolloutPath, consumedBytes);
    appendFileSync(rolloutPath, turn(2), 'utf-8');

    const cacheB = new CodexRolloutCache(); // fresh memory — must load from disk
    const { messages, complete } = await cacheB.getMessages(request());
    expect(complete).toBe(true);
    expect(messages.map((m) => m.content)).toEqual(['prompt 1', 'answer 1', 'prompt 2', 'answer 2']);
  });

  it('rebuilds when the rollout shrinks below the consumed offset', async () => {
    writeFileSync(rolloutPath, turn(1) + turn(2) + turn(3), 'utf-8');
    const cache = new CodexRolloutCache();
    await cache.getMessages(request());

    writeFileSync(rolloutPath, turn(9), 'utf-8'); // rotation/truncate

    const { messages, complete } = await cache.getMessages(request());
    expect(complete).toBe(true);
    expect(messages.map((m) => m.content)).toEqual(['prompt 9', 'answer 9']);
  });
});

describe('codexRolloutCache — tail-first cold open of a large file', () => {
  const tuning = { tailThresholdBytes: 512, tailWindowsBytes: [700, 100_000], tailTargetMessages: 2 };

  it('answers from the end window immediately and completes in the background', async () => {
    let content = '';
    for (let n = 1; n <= 20; n++) content += turn(n, (n - 1) * 3); // ordinals → position-independent ids
    writeFileSync(rolloutPath, content, 'utf-8');
    const cache = new CodexRolloutCache(tuning);

    const first = await cache.getMessages(request());
    expect(first.complete).toBe(false);
    expect(first.messages.length).toBeGreaterThan(0);
    expect(first.messages.length).toBeLessThan(40); // tail window, not the whole file
    // The newest turn is the one the tail serves.
    expect(first.messages[first.messages.length - 1].content).toBe('answer 20');
    const tailIdByContent = new Map(first.messages.map((m) => [m.content, m.id]));

    const full = await cache.getMessages(request({ waitComplete: true }));
    expect(full.complete).toBe(true);
    expect(full.messages.length).toBe(40);
    expect(full.messages[0].content).toBe('prompt 1');
    // Ordinal-derived ids: the tail parse and the full parse agree.
    for (const m of full.messages) {
      const tailId = tailIdByContent.get(m.content);
      if (tailId !== undefined) expect(m.id).toBe(tailId);
    }
  });

  it('keeps consuming appended turns while incomplete', async () => {
    let content = '';
    for (let n = 1; n <= 20; n++) content += turn(n);
    writeFileSync(rolloutPath, content, 'utf-8');
    const cache = new CodexRolloutCache(tuning);

    const first = await cache.getMessages(request());
    expect(first.complete).toBe(false);

    appendFileSync(rolloutPath, turn(21), 'utf-8');
    const second = await cache.getMessages(request());
    expect(second.messages[second.messages.length - 1].content).toBe('answer 21');

    const full = await cache.getMessages(request({ waitComplete: true }));
    expect(full.complete).toBe(true);
    // Full sweep + catch-up: every turn exactly once.
    expect(full.messages.filter((m) => m.type === 'user').length).toBe(21);
    expect(full.messages[full.messages.length - 1].content).toBe('answer 21');
  });
});

describe('codexRolloutCache — read progress (Story 66.4)', () => {
  it('counts the bytes each call reads: the whole file cold, only the appended bytes after', async () => {
    writeFileSync(rolloutPath, turn(1) + turn(2), 'utf-8');
    const cache = new CodexRolloutCache();

    const cold = { bytesRead: 0 };
    await cache.getMessages({ ...request(), progress: cold });
    expect(cold.bytesRead).toBe(Buffer.byteLength(turn(1) + turn(2)));

    appendFileSync(rolloutPath, turn(3), 'utf-8');
    const warm = { bytesRead: 0 };
    const after = await cache.getMessages({ ...request(), progress: warm });
    expect(warm.bytesRead).toBe(Buffer.byteLength(turn(3)));
    expect(after.messages[after.messages.length - 1].content).toBe('answer 3');

    const idle = { bytesRead: 0 };
    await cache.getMessages({ ...request(), progress: idle });
    expect(idle.bytesRead).toBe(0);
    await cache.invalidate(SID, projectDir);
  });

  it('counts the tail windows a large cold open reads, not the background full build after it', async () => {
    let content = '';
    for (let n = 1; n <= 20; n++) content += turn(n, (n - 1) * 3);
    writeFileSync(rolloutPath, content, 'utf-8');
    const cache = new CodexRolloutCache({ tailThresholdBytes: 512, tailWindowsBytes: [700, 100_000], tailTargetMessages: 2 });

    const tail = { bytesRead: 0 };
    const first = await cache.getMessages({ ...request(), progress: tail });
    expect(first.complete).toBe(false);
    const counted = tail.bytesRead;
    expect(counted).toBeGreaterThan(0);
    expect(counted).toBeLessThan(Buffer.byteLength(content));

    const full = await cache.getMessages(request({ waitComplete: true }));
    expect(full.complete).toBe(true);
    // The background sweep read the whole file, but not on the tail call's count.
    expect(tail.bytesRead).toBe(counted);
    await cache.invalidate(SID, projectDir);
  });
});

describe('readRolloutTailLines', () => {
  it('drops the partial first line and reports window coverage', async () => {
    writeFileSync(rolloutPath, 'aaaa\nbbbb\ncccc\n', 'utf-8');

    const partial = await readRolloutTailLines(rolloutPath, 12); // cuts into "aaaa" or "bbbb"
    expect(partial.coveredStart).toBe(false);
    expect(partial.lines).toEqual(['bbbb', 'cccc']);

    const whole = await readRolloutTailLines(rolloutPath, 1024);
    expect(whole.coveredStart).toBe(true);
    expect(whole.lines).toEqual(['aaaa', 'bbbb', 'cccc']);
  });
});

describe('codexRolloutCache — background build retry (RU-08 v2 #11)', () => {
  const tuning = { tailThresholdBytes: 512, tailWindowsBytes: [700, 100_000], tailTargetMessages: 2 };

  it('restarts a failed full build on the next open instead of serving the tail window for good', async () => {
    let content = '';
    for (let n = 1; n <= 20; n++) content += turn(n, (n - 1) * 3);
    writeFileSync(rolloutPath, content, 'utf-8');
    const cache = new CodexRolloutCache(tuning);
    const stat = fsp.stat.bind(fsp);
    let statCalls = 0;
    // Call 1 = the open's size read; call 2 = the background build's — that one fails (EBUSY).
    const flaky = vi.spyOn(fsp, 'stat').mockImplementation((async (...args: Parameters<typeof fsp.stat>) => {
      statCalls++;
      if (statCalls === 2) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      return stat(...args);
    }) as typeof fsp.stat);
    try {
      const first = await cache.getMessages(request());
      expect(first.complete).toBe(false);
      await vi.waitFor(() => expect(statCalls).toBeGreaterThanOrEqual(2));
      await new Promise((r) => setTimeout(r, 20)); // the failure settles

      const full = await cache.getMessages(request({ waitComplete: true }));
      expect(full.complete).toBe(true);
      expect(full.messages[0].content).toBe('prompt 1');
      await cache.settlePersists();
    } finally {
      flaky.mockRestore();
    }
  });
});

describe('codexRolloutCache — forked rollouts (RU-08 v2 #1)', () => {
  const SRC = 'src-thread';
  let sourcePath: string;
  const meta = (ordinal: number, id: string, fork?: { from: string; cut: number; endByte: number }) =>
    jl({
      timestamp: ts(0),
      ordinal,
      type: 'session_meta',
      payload: {
        id,
        ...(fork && {
          forked_from_id: fork.from,
          forked_from_ordinal_exclusive: fork.cut,
          history_base: { thread_id: fork.from, end_ordinal_exclusive: fork.cut, end_byte_offset: fork.endByte },
        }),
      },
    });

  /** Source with 10 exchanges before the cut and one after; the fork adds exchange 99. */
  function writeFork(): void {
    sourcePath = path.join(baseDir, 'source.jsonl');
    let before = meta(0, SRC);
    for (let n = 1; n <= 10; n++) before += turn(n, 1 + (n - 1) * 3);
    writeFileSync(sourcePath, before + turn(50, 31), 'utf-8');
    writeFileSync(rolloutPath, meta(31, SID, { from: SRC, cut: 31, endByte: Buffer.byteLength(before) }) + turn(99, 32), 'utf-8');
  }
  // Like the store walk: a deleted rollout is not found.
  const locate = (threadId: string) => Promise.resolve(threadId === SRC && existsSync(sourcePath) ? sourcePath : null);
  const prompts = (messages: Array<{ type: string; content: string }>) =>
    messages.filter((m) => m.type === 'user').map((m) => m.content);
  const expected = [...Array.from({ length: 10 }, (_, i) => `prompt ${i + 1}`), 'prompt 99'];

  it('a small fork whose window covers its own file is not complete until the source prefix is in', async () => {
    writeFork();
    const cache = new CodexRolloutCache({ tailThresholdBytes: 512, tailWindowsBytes: [100_000], tailTargetMessages: 2 });

    const first = await cache.getMessages({ ...request(), locateRollout: locate });
    expect(first.complete).toBe(false); // the fork's file alone is not the transcript
    const full = await cache.getMessages({ ...request({ waitComplete: true }), locateRollout: locate });
    expect(full.complete).toBe(true);
    expect(prompts(full.messages)).toEqual(expected);
    await cache.settlePersists();
  });

  it('persists the lineage and rebuilds when the source no longer holds the inherited bytes', async () => {
    writeFork();
    const first = new CodexRolloutCache();
    expect(prompts((await first.getMessages({ ...request(), locateRollout: locate })).messages)).toEqual(expected);
    await vi.waitFor(() => expect(existsSync(cachePath())).toBe(true));
    expect(JSON.parse(readFileSync(cachePath(), 'utf-8')).ancestry).toEqual([
      { path: sourcePath, endByte: expect.any(Number) },
    ]);

    rmSync(sourcePath); // the source rollout was deleted
    const second = new CodexRolloutCache();
    expect(prompts((await second.getMessages({ ...request(), locateRollout: locate })).messages)).toEqual(['prompt 99']);
    await Promise.all([first.settlePersists(), second.settlePersists()]);
  });

  it('an unreadable store serves the fork turns without persisting, and resolves again next open', async () => {
    writeFork();
    const cache = new CodexRolloutCache();
    const failing = () => Promise.reject(new Error('codex rollout store unreadable'));

    const degraded = await cache.getMessages({ ...request(), locateRollout: failing });
    expect(prompts(degraded.messages)).toEqual(['prompt 99']);
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(cachePath())).toBe(false);

    const healed = await cache.getMessages({ ...request(), locateRollout: locate });
    expect(prompts(healed.messages)).toEqual(expected);
    await cache.settlePersists();
  });
});

describe('codexRolloutCache — whenComplete (RU-01.1.2 v2 #2)', () => {
  const tuning = { tailThresholdBytes: 512, tailWindowsBytes: [700, 100_000], tailTargetMessages: 2 };

  it('resolves true once the background full build of a tail-first open has swapped in', async () => {
    let content = '';
    for (let n = 1; n <= 20; n++) content += turn(n, (n - 1) * 3);
    writeFileSync(rolloutPath, content, 'utf-8');
    const cache = new CodexRolloutCache(tuning);

    const first = await cache.getMessages(request());
    expect(first.complete).toBe(false);

    expect(await cache.whenComplete(SID)).toBe(true);
    // The next plain open (no waitComplete) now answers with the whole transcript.
    const after = await cache.getMessages(request());
    expect(after.complete).toBe(true);
    expect(after.messages).toHaveLength(40);
    await cache.settlePersists();
  });

  it('resolves true at once for a file built inline, false for a session it never opened', async () => {
    writeFileSync(rolloutPath, turn(1), 'utf-8');
    const cache = new CodexRolloutCache(tuning);
    await cache.getMessages(request());
    expect(await cache.whenComplete(SID)).toBe(true);
    expect(await cache.whenComplete('never-opened')).toBe(false);
    await cache.settlePersists();
  });

  it('resolves false when the background build fails — the caller keeps its window', async () => {
    let content = '';
    for (let n = 1; n <= 20; n++) content += turn(n, (n - 1) * 3);
    writeFileSync(rolloutPath, content, 'utf-8');
    const cache = new CodexRolloutCache(tuning);
    const stat = fsp.stat.bind(fsp);
    let statCalls = 0;
    // Call 2 = the background build's size read.
    const flaky = vi.spyOn(fsp, 'stat').mockImplementation((async (...args: Parameters<typeof fsp.stat>) => {
      statCalls++;
      if (statCalls === 2) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      return stat(...args);
    }) as typeof fsp.stat);
    try {
      const first = await cache.getMessages(request());
      expect(first.complete).toBe(false);
      expect(await cache.whenComplete(SID)).toBe(false);
      await cache.settlePersists();
    } finally {
      flaky.mockRestore();
    }
  });
});

describe('codexRolloutCache — text-attachment replay change (RU-08 v2 #21)', () => {
  it('discards a version-5 cache that still holds the attachment note as text and rebuilds with chips', async () => {
    const engineCopy = 'Read this file' + buildTextAttachmentNote(['/root/proj/.hammoc/uploads/cx.py']);
    const content =
      jl({ timestamp: ts(1), type: 'event_msg', payload: { type: 'user_message', message: engineCopy } }) +
      jl({
        timestamp: ts(1),
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: engineCopy }] },
      });
    writeFileSync(rolloutPath, content, 'utf-8');
    // What the pre-fix parser persisted: the note as the bubble text, no chip.
    await fsp.mkdir(path.dirname(cachePath()), { recursive: true });
    writeFileSync(cachePath(), JSON.stringify({
      version: 5, rolloutPath, byteOffset: Buffer.byteLength(content), complete: true, ancestry: [],
      lineIndex: 2, hasUserMessageEvents: true, realUserPrompts: [engineCopy], pendingUserMessages: [],
      messages: [{ id: `${SID}-ri-1`, type: 'user', content: engineCopy, timestamp: ts(1) }],
    }));

    const cache = new CodexRolloutCache();
    const { messages } = await cache.getMessages(request());
    expect(messages.map((m) => [m.content, m.images])).toEqual([
      ['Read this file', [{ url: '', mimeType: TEXT_ATTACHMENT_MIME, name: 'cx.py' }]],
    ]);
    await cache.settlePersists();
  });
});

describe('codexRolloutCache — 0.164.0 restore changes (RU-08 v2 #23 · #24 · #25 · #27)', () => {
  it('discards a version-6 cache that still holds the stop row as a bubble and rebuilds without it', async () => {
    const stopRow = '<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>';
    const content =
      jl({ timestamp: ts(1), type: 'event_msg', payload: { type: 'user_message', message: 'hello' } }) +
      jl({ timestamp: ts(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } }) +
      jl({ timestamp: ts(2), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: stopRow }] } });
    writeFileSync(rolloutPath, content, 'utf-8');
    // What the pre-fix parser persisted: the stop row as someone's message.
    await fsp.mkdir(path.dirname(cachePath()), { recursive: true });
    writeFileSync(cachePath(), JSON.stringify({
      version: 6, rolloutPath, byteOffset: Buffer.byteLength(content), complete: true, ancestry: [],
      lineIndex: 3, hasUserMessageEvents: true, realUserPrompts: ['hello'], pendingUserMessages: [],
      messages: [
        { id: `${SID}-ri-2`, type: 'user', content: 'hello', timestamp: ts(1) },
        { id: `${SID}-ri-3`, type: 'user', content: stopRow, timestamp: ts(2) },
      ],
    }));

    const cache = new CodexRolloutCache();
    const { messages } = await cache.getMessages(request());
    expect(messages.map((m) => m.content)).toEqual(['hello']);
    await cache.settlePersists();
  });

  it('discards a version-7 cache that still holds a yielded command twice (verify15 #24)', async () => {
    const out = (callId: string, text: string) =>
      jl({ timestamp: ts(3), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: callId, output: [{ type: 'input_text', text: 'Script completed\nWall time 0.4 seconds\nOutput:\n' }, { type: 'input_text', text }] } });
    const content =
      jl({ timestamp: ts(1), type: 'event_msg', payload: { type: 'user_message', message: 'hello' } }) +
      jl({ timestamp: ts(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } }) +
      jl({ timestamp: ts(2), type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_a', input: 'text(await tools.exec_command({cmd:"npm test"}));' } }) +
      out('call_a', '{"chunk_id":"a1","wall_time_seconds":10.0,"session_id":9,"output":""}') +
      jl({ timestamp: ts(3), type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_b', input: 'text(await tools.exec_command({cmd:"ls"}));' } }) +
      jl({ timestamp: ts(4), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'exec-x', command: ['bash', '-lc', 'npm test'], status: 'completed', exit_code: 0, aggregated_output: 'ok' } } }) +
      out('call_b', 'a.ts');
    writeFileSync(rolloutPath, content, 'utf-8');
    // What the pre-fix parser persisted: A's "still running" card beside X's own.
    await fsp.mkdir(path.dirname(cachePath()), { recursive: true });
    writeFileSync(cachePath(), JSON.stringify({
      version: 7, rolloutPath, byteOffset: Buffer.byteLength(content), complete: true, ancestry: [],
      lineIndex: 7, hasUserMessageEvents: true, realUserPrompts: ['hello'], pendingUserMessages: [],
      messages: [
        { id: `${SID}-ri-2`, type: 'user', content: 'hello', timestamp: ts(1) },
        { id: 'call_a', type: 'tool_use', content: '', timestamp: ts(2), toolName: 'shell_command', toolInput: { command: 'npm test' } },
        { id: 'exec-x', type: 'tool_use', content: '', timestamp: ts(4), toolName: 'command_execution', toolInput: { command: 'npm test' } },
      ],
    }));

    const cache = new CodexRolloutCache();
    const { messages } = await cache.getMessages(request());
    expect(messages.filter((m) => m.type === 'tool_use').map((m) => m.id)).toEqual(['call_b', 'exec-x']);
    await cache.settlePersists();
  });

  it('discards a version-8 cache whose bubble lost the attachment the engine dropped (RU-08 v2 #28)', async () => {
    const dropped = path.join(baseDir, 'dropped.png');
    const content =
      jl({ timestamp: ts(1), type: 'event_msg', payload: { type: 'user_message', message: 'hello' } }) +
      jl({ timestamp: ts(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'hello' },
        { type: 'input_text', text: `<image name=[Image #1] path="${dropped}">` },
        { type: 'input_text', text: 'image content omitted because it could not be processed' },
        { type: 'input_text', text: '</image>' },
      ] } });
    writeFileSync(rolloutPath, content, 'utf-8');
    // What the pre-fix parser persisted: the bubble with no chip at all.
    await fsp.mkdir(path.dirname(cachePath()), { recursive: true });
    writeFileSync(cachePath(), JSON.stringify({
      version: 8, rolloutPath, byteOffset: Buffer.byteLength(content), complete: true, ancestry: [],
      lineIndex: 2, hasUserMessageEvents: true, realUserPrompts: ['hello'], pendingUserMessages: [],
      messages: [{ id: `${SID}-ri-2`, type: 'user', content: 'hello', timestamp: ts(1) }],
    }));

    const cache = new CodexRolloutCache();
    const { messages } = await cache.getMessages({ ...request(), imageContext: { projectSlug: 'p', projectDir } });
    expect(messages[0].images).toEqual([{ url: '', mimeType: 'image/png', name: 'dropped.png', unreadableByEngine: true }]);
    await cache.settlePersists();
  });

  it('discards a version-13 cache restored without the stop card and rebuilds with it (RU-03.1 v2 #31)', async () => {
    const content =
      jl({ timestamp: ts(1), type: 'event_msg', payload: { type: 'user_message', message: 'hello' } }) +
      jl({ timestamp: ts(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } }) +
      jl({ timestamp: ts(2), type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't1', reason: 'interrupted' } });
    writeFileSync(rolloutPath, content, 'utf-8');
    // What the pre-fix parser persisted: the turn with no sign it was stopped.
    await fsp.mkdir(path.dirname(cachePath()), { recursive: true });
    writeFileSync(cachePath(), JSON.stringify({
      version: 13, rolloutPath, byteOffset: Buffer.byteLength(content), complete: true, ancestry: [],
      lineIndex: 3, hasUserMessageEvents: true, realUserPrompts: ['hello'], pendingUserMessages: [],
      messages: [{ id: `${SID}-ri-2`, type: 'user', content: 'hello', timestamp: ts(1) }],
    }));

    const cache = new CodexRolloutCache();
    const { messages } = await cache.getMessages(request());
    expect(messages.map((m) => [m.type, m.subtype])).toEqual([['user', undefined], ['system', 'abort']]);
    await cache.settlePersists();
  });

  it('discards a version-14 cache that put a late command card below the stop card (RU-03.1 v2 verify24 신규-A)', async () => {
    const content =
      jl({ timestamp: ts(1), type: 'event_msg', payload: { type: 'user_message', message: 'hello' } }) +
      jl({ timestamp: ts(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } }) +
      jl({ timestamp: ts(2), type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't1', reason: 'interrupted' } }) +
      jl({ timestamp: ts(3), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'exec-b', command: 'sleep 30', status: 'failed', exit_code: -1, aggregated_output: '' } } });
    writeFileSync(rolloutPath, content, 'utf-8');
    // What the pre-fix parser persisted: the stopped command below the card.
    await fsp.mkdir(path.dirname(cachePath()), { recursive: true });
    writeFileSync(cachePath(), JSON.stringify({
      version: 14, rolloutPath, byteOffset: Buffer.byteLength(content), complete: true, ancestry: [],
      lineIndex: 4, hasUserMessageEvents: true, realUserPrompts: ['hello'], pendingUserMessages: [],
      messages: [
        { id: `${SID}-ri-2`, type: 'user', content: 'hello', timestamp: ts(1) },
        { id: `${SID}-ri-3`, type: 'system', subtype: 'abort', content: 'Response was interrupted.', timestamp: ts(2), abortFromTranscript: true },
        { id: 'exec-b', type: 'tool_use', content: '', timestamp: ts(3), toolName: 'command_execution', toolInput: { command: 'sleep 30' }, toolResult: { success: false, error: 'x' } },
      ],
    }));

    const cache = new CodexRolloutCache();
    const { messages } = await cache.getMessages(request());
    expect(messages.map((m) => [m.type, m.subtype])).toEqual([['user', undefined], ['tool_use', undefined], ['system', 'abort']]);
    await cache.settlePersists();
  });
});
