/**
 * RU-01.1.2 v2 #2 — a large Codex transcript's first entry answers from the
 * rollout cache's tail window; that window must not stay the buffer's canonical.
 * Once the background full read lands, the buffer holds the whole transcript and
 * the canonical-replaced listener (the socket layer) is told.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HistoryMessage } from '@hammoc/shared';

vi.mock('../sessionService.js', () => ({
  sessionService: {
    getSessionFilePath: vi.fn(),
    getSessionProvider: vi.fn().mockResolvedValue('codex'),
    getSessionMessages: vi.fn(),
  },
}));
vi.mock('../codexRolloutCache.js', () => ({
  codexRolloutCache: { whenComplete: vi.fn() },
}));

import { SessionBufferManager } from '../sessionBufferManager.js';
import { sessionService } from '../sessionService.js';
import { codexRolloutCache } from '../codexRolloutCache.js';

const mockGetMessages = vi.mocked(sessionService.getSessionMessages);
const mockWhenComplete = vi.mocked(codexRolloutCache.whenComplete);

const msg = (id: string): HistoryMessage => ({ id, type: 'assistant', content: id, timestamp: '2026-10-27T00:00:00.000Z' });
const FULL = Array.from({ length: 10 }, (_, i) => msg(`m${i}`));
const TAIL = FULL.slice(7);

function answer(messages: HistoryMessage[], hasMore: boolean, total = messages.length) {
  return {
    messages: messages.map((m) => ({ ...m })),
    pagination: { total, limit: 100000, offset: 0, hasMore },
    lastAgentCommand: null,
    branchPoints: {},
  };
}

/** A whenComplete the test resolves by hand. */
function deferredComplete(): (complete: boolean) => Promise<void> {
  let resolve!: (v: boolean) => void;
  mockWhenComplete.mockReturnValueOnce(new Promise<boolean>((r) => { resolve = r; }));
  return async (complete: boolean) => {
    resolve(complete);
    await vi.waitFor(() => Promise.resolve());
    await new Promise((r) => setTimeout(r, 0));
  };
}

describe('RU-01.1.2 v2 #2: Codex tail window → whole transcript', () => {
  let manager: SessionBufferManager;
  let listener: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new SessionBufferManager();
    listener = vi.fn();
    manager.setCanonicalReplacedListener(listener);
  });

  it('swaps the whole transcript in once the background read completes and tells the listener', async () => {
    manager.create('c1');
    mockGetMessages.mockResolvedValueOnce(answer(TAIL, true) as never);
    const finish = deferredComplete();
    const placed = await manager.reloadFromJSONL('c1', 'p');
    expect(manager.get('c1')!.messages.map((m) => m.id)).toEqual(['m7', 'm8', 'm9']);

    mockGetMessages.mockResolvedValueOnce(answer(FULL, false) as never);
    await finish(true);

    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    expect(manager.get('c1')!.messages.map((m) => m.id)).toEqual(FULL.map((m) => m.id));
    expect(listener).toHaveBeenCalledWith('c1', placed);
  });

  it('does not wait on a reload that already got the whole transcript', async () => {
    manager.create('c1');
    mockGetMessages.mockResolvedValueOnce(answer(FULL, false) as never);
    await manager.reloadFromJSONL('c1', 'p');
    expect(mockWhenComplete).not.toHaveBeenCalled();
  });

  it('keeps the window when the background read fails — no re-read, no push', async () => {
    manager.create('c1');
    mockGetMessages.mockResolvedValueOnce(answer(TAIL, true) as never);
    const finish = deferredComplete();
    await manager.reloadFromJSONL('c1', 'p');
    await finish(false);
    expect(mockGetMessages).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();
    expect(manager.get('c1')!.messages).toHaveLength(3);
  });

  it('leaves a canonical a turn now owns alone (turn running, or a later reload replaced it)', async () => {
    manager.create('c1');
    mockGetMessages.mockResolvedValueOnce(answer(TAIL, true) as never);
    const finishRunning = deferredComplete();
    await manager.reloadFromJSONL('c1', 'p');
    manager.setStreaming('c1', true);
    await finishRunning(true);
    expect(listener).not.toHaveBeenCalled();
    expect(manager.get('c1')!.messages).toHaveLength(3);

    manager.setStreaming('c1', false);
    mockGetMessages.mockResolvedValueOnce(answer(TAIL, true) as never);
    const finishReplaced = deferredComplete();
    await manager.reloadFromJSONL('c1', 'p');
    const later = [msg('later')];
    manager.setMessages('c1', later);
    await finishReplaced(true);
    expect(listener).not.toHaveBeenCalled();
    expect(manager.get('c1')!.messages).toBe(later);
  });

  it('a transcript cut only by the reload limit is not a tail window (no swap is waited on)', async () => {
    manager.create('c1');
    mockGetMessages.mockResolvedValueOnce(answer(FULL, true, 200000) as never);
    await manager.reloadFromJSONL('c1', 'p');
    expect(mockWhenComplete).not.toHaveBeenCalled();
  });
});
