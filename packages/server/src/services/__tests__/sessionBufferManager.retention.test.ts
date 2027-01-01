/**
 * Story 66.2 (AC 7, 9): a session buffer outlives the last screen on it for a few minutes, and
 * a screen coming back (or a turn starting on it) gets it only while its source — the Claude
 * transcript, the Codex rollout — is as the read that built it found it. Real files, the real
 * transcript cache; the Codex transcript answer is mocked (its cache has its own suite).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { HistoryMessage } from '@hammoc/shared';

const h = vi.hoisted(() => ({ dir: '', rollout: '' as string | null }));

vi.mock('../sessionService.js', () => ({
  sessionService: {
    getSessionProvider: vi.fn(async () => 'claude'),
    getSessionFilePath: vi.fn((_slug: string, id: string) => `${h.dir}/${id}.jsonl`),
    getCodexRolloutPath: vi.fn(async () => h.rollout),
    getSessionMessages: vi.fn(),
  },
}));
vi.mock('../codexRolloutCache.js', () => ({
  codexRolloutCache: { whenComplete: vi.fn(async () => false) },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));
vi.mock('sharp', () => ({ default: vi.fn() }));

import { SessionBufferManager, approximateBufferWeight } from '../sessionBufferManager.js';
import { sessionService } from '../sessionService.js';
import { codexRolloutCache } from '../codexRolloutCache.js';
import { claudeTranscriptCache } from '../claudeTranscriptCache.js';

const SLUG = 'proj';
const FIVE_MINUTES = 5 * 60_000;

let tsCounter = 0;
const ts = () => new Date(Date.UTC(2026, 11, 31, 0, 0, tsCounter++)).toISOString();
const user = (uuid: string, parent: string | null, text = `u-${uuid}`) =>
  JSON.stringify({ uuid, parentUuid: parent, type: 'user', timestamp: ts(), message: { role: 'user', content: text } });
const asst = (uuid: string, parent: string | null, text = `a-${uuid}`) =>
  JSON.stringify({ uuid, parentUuid: parent, type: 'assistant', timestamp: ts(), message: { role: 'assistant', content: [{ type: 'text', text }] } });
const lines = (...ls: string[]) => ls.map((l) => `${l}\n`).join('');
const transcript = (id: string) => `${h.dir}/${id}.jsonl`; // the same spelling the mocked lookup gives
const contents = (mgr: SessionBufferManager, id: string) => mgr.get(id)?.messages.map((m) => m.content);

const codexMsg = (id: string): HistoryMessage => ({ id, type: 'assistant', content: `codex ${id}`, timestamp: '2026-12-31T00:00:00.000Z' });
const codexAnswer = (messages: HistoryMessage[], hasMore = false) => ({
  messages: messages.map((m) => ({ ...m })),
  pagination: { total: messages.length, limit: 100000, offset: 0, hasMore },
  lastAgentCommand: null,
  branchPoints: {},
});

/** Fill a session the way a join does — the one first load. */
async function open(mgr: SessionBufferManager, id: string): Promise<void> {
  const load = mgr.loadOnce(id, SLUG);
  if (load) await load.done;
}

/** A screen coming back: the retained buffer checked, then the first load when it went. */
async function rejoin(mgr: SessionBufferManager, id: string): Promise<void> {
  await mgr.reclaim(id, SLUG);
  await open(mgr, id);
}

describe('SessionBufferManager — retention past the last screen (Story 66.2)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(sessionService.getSessionProvider).mockResolvedValue('claude');
    // Queued answers must not leak from one test into the next.
    vi.mocked(sessionService.getSessionMessages).mockReset();
    vi.mocked(codexRolloutCache.whenComplete).mockReset().mockResolvedValue(false);
    tsCounter = 0;
    h.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-retain-'));
    h.rollout = path.join(h.dir, 'rollout-codex.jsonl');
    await fs.writeFile(h.rollout, '{"type":"session_meta"}\n');
    for (const id of ['s0', 's1', 's2', 's3', 's4']) {
      await fs.writeFile(transcript(id), lines(user(`${id}-u1`, null), asst(`${id}-a1`, `${id}-u1`)));
    }
    // Timers only — the file reads and the cache's event-loop yields stay real.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const id of ['s0', 's1', 's2', 's3', 's4']) void claudeTranscriptCache.invalidate(transcript(id));
    await fs.rm(h.dir, { recursive: true, force: true });
  });

  it('keeps a released buffer five minutes, then drops it', async () => {
    const mgr = new SessionBufferManager();
    await open(mgr, 's0');
    const buffer = mgr.get('s0');
    expect(buffer?.stamp).toMatchObject({ path: transcript('s0') });
    mgr.release('s0');
    expect(mgr.get('s0')).toBe(buffer);
    expect(mgr.isRetained('s0')).toBe(true);
    vi.advanceTimersByTime(FIVE_MINUTES - 1);
    expect(mgr.get('s0')).toBe(buffer);
    vi.advanceTimersByTime(1);
    expect(mgr.get('s0')).toBeUndefined();
    expect(mgr.isRetained('s0')).toBe(false);
  });

  it('holds four at most — the one left first goes', async () => {
    const mgr = new SessionBufferManager();
    for (const id of ['s0', 's1', 's2', 's3', 's4']) await open(mgr, id);
    for (const id of ['s0', 's1', 's2', 's3', 's4']) mgr.release(id);
    expect(mgr.get('s0')).toBeUndefined();
    for (const id of ['s1', 's2', 's3', 's4']) expect(mgr.isRetained(id)).toBe(true);
  });

  it('holds them within the weight budget — the ones left first go; one heavier than it all is not kept', async () => {
    const probe = new SessionBufferManager();
    await open(probe, 's0');
    const weight = approximateBufferWeight(probe.get('s0')!.messages);
    expect(weight).toBeGreaterThan(0);

    const mgr = new SessionBufferManager({ budgetChars: weight * 2 + 1 });
    for (const id of ['s0', 's1', 's2']) await open(mgr, id);
    for (const id of ['s0', 's1', 's2']) mgr.release(id);
    expect(mgr.get('s0')).toBeUndefined();
    expect(mgr.isRetained('s1')).toBe(true);
    expect(mgr.isRetained('s2')).toBe(true);

    const tight = new SessionBufferManager({ budgetChars: weight - 1 });
    await open(tight, 's3');
    tight.release('s3');
    expect(tight.get('s3')).toBeUndefined();
  });

  it('weighs the message text without serializing', () => {
    expect(approximateBufferWeight([
      { id: 'a', type: 'assistant', content: 'abc', thinking: 'de', timestamp: '' },
      { id: 't', type: 'tool_use', content: '', timestamp: '', toolResult: { success: true, output: 'fgh', error: 'i' } } as HistoryMessage,
    ])).toBe(9);
  });

  it('drops at once a buffer no reload placed, or whose source could not be measured', async () => {
    const mgr = new SessionBufferManager();
    mgr.create('seeded');
    mgr.setMessages('seeded', [codexMsg('m1')]);
    mgr.release('seeded');
    expect(mgr.get('seeded')).toBeUndefined();

    vi.mocked(sessionService.getSessionFilePath).mockImplementationOnce(() => {
      throw new Error('injected');
    });
    await open(mgr, 's0');
    expect(mgr.get('s0')?.stamp).toBeNull();
    mgr.release('s0');
    expect(mgr.get('s0')).toBeUndefined();
  });

  it('drops at once a Codex tail window the full read has not replaced; keeps it once replaced', async () => {
    vi.mocked(sessionService.getSessionProvider).mockResolvedValue('codex');
    const full = Array.from({ length: 6 }, (_, i) => codexMsg(`m${i}`));
    const mgr = new SessionBufferManager();

    vi.mocked(sessionService.getSessionMessages).mockResolvedValueOnce(codexAnswer(full.slice(4), true) as never);
    await open(mgr, 'c1');
    expect(mgr.get('c1')?.tailWindow).toBe(true);
    mgr.release('c1');
    expect(mgr.get('c1')).toBeUndefined();
    // That open's background full read asks once (answered "not complete") — let it, so the
    // pending answer below goes to the second open's.
    await vi.waitFor(() => expect(codexRolloutCache.whenComplete).toHaveBeenCalledTimes(1));

    let complete!: (done: boolean) => void;
    vi.mocked(codexRolloutCache.whenComplete).mockReturnValueOnce(new Promise<boolean>((resolve) => {
      complete = resolve;
    }));
    vi.mocked(sessionService.getSessionMessages)
      .mockResolvedValueOnce(codexAnswer(full.slice(4), true) as never)
      .mockResolvedValueOnce(codexAnswer(full) as never);
    await open(mgr, 'c1');
    await vi.waitFor(() => expect(codexRolloutCache.whenComplete).toHaveBeenCalledTimes(2));
    complete(true);
    await vi.waitFor(() => expect(mgr.get('c1')?.messages).toHaveLength(6));
    expect(mgr.get('c1')?.tailWindow).toBeUndefined();
    expect(mgr.get('c1')?.stamp).toMatchObject({ path: h.rollout });
    mgr.release('c1');
    expect(mgr.isRetained('c1')).toBe(true);
  });

  it('a screen coming back to an unchanged source gets the buffer as it was — no read', async () => {
    const mgr = new SessionBufferManager();
    await open(mgr, 's0');
    const buffer = mgr.get('s0');
    mgr.release('s0');
    const reads = vi.spyOn(claudeTranscriptCache, 'getRecords');
    await rejoin(mgr, 's0');
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(mgr.get('s0')).toBe(buffer);
    expect(mgr.isRetained('s0')).toBe(false);
    vi.advanceTimersByTime(FIVE_MINUTES);
    expect(mgr.get('s0')).toBe(buffer); // viewed again — no longer on the clock
  });

  describe('a source that moved on: the buffer goes and the first load reads it again (AC 9)', () => {
    it('a Claude transcript appended to outside Hammoc', async () => {
      const mgr = new SessionBufferManager();
      await open(mgr, 's0');
      const buffer = mgr.get('s0');
      mgr.release('s0');
      await fs.appendFile(transcript('s0'), lines(user('s0-u2', 's0-a1', 'written while nobody watched')));
      await rejoin(mgr, 's0');
      expect(mgr.get('s0')).not.toBe(buffer);
      expect(contents(mgr, 's0')).toContain('written while nobody watched');
    });

    it('a deleted transcript', async () => {
      const mgr = new SessionBufferManager();
      await open(mgr, 's0');
      mgr.release('s0');
      await fs.rm(transcript('s0'));
      await rejoin(mgr, 's0');
      expect(mgr.get('s0')?.messages).toEqual([]);
    });

    it.each([
      ['a Codex rollout appended to', async () => {
        await fs.appendFile(h.rollout!, '{"type":"event_msg"}\n');
      }],
      ['a Codex rollout packed to .jsonl.zst (ISSUE-198)', async () => {
        const packed = `${h.rollout}.zst`;
        await fs.rename(h.rollout!, packed);
        h.rollout = packed;
      }],
    ])('%s', async (_label, change) => {
      vi.mocked(sessionService.getSessionProvider).mockResolvedValue('codex');
      const mgr = new SessionBufferManager();
      vi.mocked(sessionService.getSessionMessages).mockResolvedValueOnce(codexAnswer([codexMsg('m0')]) as never);
      await open(mgr, 'c1');
      mgr.release('c1');
      expect(mgr.isRetained('c1')).toBe(true);
      await change();
      vi.mocked(sessionService.getSessionMessages).mockResolvedValueOnce(codexAnswer([codexMsg('m0'), codexMsg('m1')]) as never);
      await rejoin(mgr, 'c1');
      expect(mgr.get('c1')?.messages.map((m) => m.id)).toEqual(['m0', 'm1']);
      expect(sessionService.getSessionMessages).toHaveBeenCalledTimes(2);
    });

    it('two screens coming back together share one read', async () => {
      const mgr = new SessionBufferManager();
      await open(mgr, 's0');
      mgr.release('s0');
      await fs.appendFile(transcript('s0'), lines(user('s0-u2', 's0-a1', 'new')));
      const reads = vi.spyOn(claudeTranscriptCache, 'getRecords');
      await Promise.all([rejoin(mgr, 's0'), rejoin(mgr, 's0')]);
      expect(reads).toHaveBeenCalledTimes(1);
      reads.mockRestore();
      expect(contents(mgr, 's0')).toContain('new');
    });

    it('without a project to find the source by, nothing vouches for it', async () => {
      const mgr = new SessionBufferManager();
      await open(mgr, 's0');
      mgr.release('s0');
      await mgr.reclaim('s0', undefined);
      expect(mgr.get('s0')).toBeUndefined();
    });
  });

  it('a screen leaving again while its check is still measuring leaves the buffer retained — not held with no screen and no clock', async () => {
    const mgr = new SessionBufferManager();
    await open(mgr, 's0');
    const buffer = mgr.get('s0');
    mgr.release('s0');
    let answer!: () => void;
    const measuring = new Promise<void>((resolve) => {
      answer = resolve;
    });
    vi.mocked(sessionService.getSessionProvider).mockImplementationOnce(async () => {
      await measuring;
      return 'claude';
    });
    const check = mgr.reclaim('s0', SLUG); // a screen comes back …
    mgr.release('s0'); // … and its room is empty again before the check answers
    answer();
    await check;
    expect(mgr.get('s0')).toBe(buffer);
    expect(mgr.isRetained('s0')).toBe(true);
    vi.advanceTimersByTime(FIVE_MINUTES);
    expect(mgr.get('s0')).toBeUndefined();
  });

  describe('a turn starting on a retained buffer', () => {
    it('ends the retention; its hydration finds an unchanged source and keeps the buffer', async () => {
      const mgr = new SessionBufferManager();
      await open(mgr, 's0');
      const buffer = mgr.get('s0');
      mgr.release('s0');
      expect(mgr.create('s0', true)).toBe(buffer);
      expect(mgr.isRetained('s0')).toBe(false);
      expect(buffer?.unverified).toBe(true);
      vi.advanceTimersByTime(FIVE_MINUTES);
      expect(mgr.get('s0')).toBe(buffer); // the stream holds it
      await expect(mgr.verifyTakenOver('s0', SLUG)).resolves.toBe(true);
      expect(buffer?.unverified).toBeUndefined();
    });

    it('a source that moved on is reported, and the reload that follows clears the mark', async () => {
      const mgr = new SessionBufferManager();
      await open(mgr, 's0');
      mgr.release('s0');
      await fs.appendFile(transcript('s0'), lines(user('s0-u2', 's0-a1', 'a background follow-up')));
      const buffer = mgr.create('s0', true);
      await expect(mgr.verifyTakenOver('s0', SLUG)).resolves.toBe(false);
      expect(buffer.unverified).toBe(true); // joiners keep waiting until the reload lands
      await mgr.reloadFromJSONL('s0', SLUG);
      expect(buffer.unverified).toBeUndefined();
      expect(contents(mgr, 's0')).toContain('a background follow-up');
    });

    it('a buffer that was never retained needs no check', async () => {
      const mgr = new SessionBufferManager();
      await open(mgr, 's0');
      mgr.create('s0', true);
      const stat = vi.spyOn(fs, 'stat');
      await expect(mgr.verifyTakenOver('s0', SLUG)).resolves.toBe(true);
      expect(stat).not.toHaveBeenCalled();
      stat.mockRestore();
    });
  });

  it('dropIdle, destroy and rekey clear the retention timer', async () => {
    const mgr = new SessionBufferManager();
    for (const id of ['s0', 's1', 's2']) await open(mgr, id);
    for (const id of ['s0', 's1', 's2']) mgr.release(id);
    expect(vi.getTimerCount()).toBe(3);
    mgr.destroy('s0');
    expect(mgr.isRetained('s0')).toBe(false);
    expect(vi.getTimerCount()).toBe(2);
    expect(mgr.dropIdle()).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(mgr.isRetained('s1') || mgr.isRetained('s2')).toBe(false);

    await open(mgr, 's3');
    mgr.release('s3');
    const stream = mgr.create('pending-1', true);
    mgr.rekey('pending-1', 's3');
    expect(mgr.isRetained('s3')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(FIVE_MINUTES);
    expect(mgr.get('s3')).toBe(stream);
  });
});
