/**
 * SR-D v2 #5 — the failed conversation's history shows where the engine fallback sent
 * its message. Before: the outcome reached only the screens viewing at that moment
 * (`session:engine-fallback`), and nothing of it was in the history — a screen that was
 * asleep, another device, or one opened later saw only the failed turn and sent the same
 * message again. Now every history the buffer builds carries a "moved to" notice at the
 * moment each message moved, from the per-session record.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HistoryMessage } from '@hammoc/shared';
import type { SessionHandoffRecord } from '../sessionHandoffStore.js';

vi.mock('../historyParser.js', () => ({
  parseJSONLFile: vi.fn(),
  transformToHistoryMessages: vi.fn(),
  judgeModelSwitch1M: vi.fn(),
}));
vi.mock('../sessionService.js', () => ({
  sessionService: {
    getSessionFilePath: vi.fn(),
    getSessionProvider: vi.fn().mockResolvedValue('claude'),
    getSessionMessages: vi.fn(),
  },
}));
vi.mock('../../utils/messageTree.js', () => ({
  buildRawMessageTree: vi.fn(),
  getActiveRawBranch: vi.fn(),
  getDefaultRawBranchSelections: vi.fn(),
  repairPostCompactParenting: vi.fn(),
  strandedPostCompactUuids: vi.fn(() => new Set()),
}));
vi.mock('../sessionHandoffStore.js', () => ({
  sessionHandoffStore: { read: vi.fn(async () => []), remember: vi.fn(async () => {}) },
}));

import { SessionBufferManager, withHandoffNotices } from '../sessionBufferManager.js';
import { parseJSONLFile, transformToHistoryMessages } from '../historyParser.js';
import { sessionService } from '../sessionService.js';
import { sessionHandoffStore } from '../sessionHandoffStore.js';
import {
  buildRawMessageTree, getActiveRawBranch, getDefaultRawBranchSelections, repairPostCompactParenting, strandedPostCompactUuids,
} from '../../utils/messageTree.js';

const ts = (s: number) => new Date(Date.UTC(2026, 10, 2, 3, 0, s)).toISOString();
const msg = (id: string, type: HistoryMessage['type'], s: number): HistoryMessage => ({ id, type, content: id, timestamp: ts(s) });

const moved: SessionHandoffRecord = { at: ts(5), fromProvider: 'claude', toProvider: 'codex', toSessionId: 'codex-new', reason: 'limit' };

/** The failed turn (sent at 1, failed at 2), then a later message the person sent here at 9. */
const failedConversation = (): HistoryMessage[] => [msg('u1', 'user', 1), msg('a1', 'assistant', 2), msg('u2', 'user', 9)];

function claudeReloadReturns(messages: HistoryMessage[]): void {
  const raw = [{ uuid: 'r1', type: 'user' }];
  vi.mocked(sessionService.getSessionFilePath).mockReturnValue('/p/s.jsonl');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  vi.mocked(parseJSONLFile).mockResolvedValue(raw as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  vi.mocked(buildRawMessageTree).mockReturnValue({ roots: [{ message: raw[0], children: [] }], nodeMap: new Map() } as any);
  vi.mocked(getDefaultRawBranchSelections).mockReturnValue({});
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  vi.mocked(getActiveRawBranch).mockReturnValue({ messages: raw, branchPoints: {} } as any);
  vi.mocked(transformToHistoryMessages).mockReturnValue(messages);
}

const ids = (messages: HistoryMessage[]) => messages.map((m) => (m.notice?.kind === 'engine_handoff' ? `→${m.notice.toSessionId}` : m.id));

describe('SR-D v2 #5 — "moved to" notices in the failed conversation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(sessionHandoffStore.read).mockResolvedValue([]);
    vi.mocked(sessionService.getSessionProvider).mockResolvedValue('claude');
  });

  it('places each notice right after the failed turn, before anything sent later', () => {
    const out = withHandoffNotices(failedConversation(), [moved]);
    expect(ids(out)).toEqual(['u1', 'a1', '→codex-new', 'u2']);
    expect(out[2]).toMatchObject({
      type: 'system',
      subtype: 'engine-notice',
      timestamp: moved.at,
      notice: { kind: 'engine_handoff', fromProvider: 'claude', toProvider: 'codex', toSessionId: 'codex-new', reason: 'limit' },
    });
  });

  it('leaves the array itself when no record is missing (a sent canonical keeps its edition)', () => {
    const messages = failedConversation();
    expect(withHandoffNotices(messages, [])).toBe(messages);
    const once = withHandoffNotices(messages, [moved]);
    expect(withHandoffNotices(once, [moved])).toBe(once);
    expect(ids(messages)).toEqual(['u1', 'a1', 'u2']);
  });

  it('a Claude history carries the notice on every reload — a later open, another device, a restart', async () => {
    const manager = new SessionBufferManager();
    manager.create('claude-1');
    claudeReloadReturns(failedConversation());
    vi.mocked(sessionHandoffStore.read).mockImplementation(async (id) => (id === 'claude-1' ? [moved] : []));
    const result = await manager.reloadFromJSONL('claude-1', 'slug');
    expect(ids(result)).toEqual(['u1', 'a1', '→codex-new', 'u2']);
    expect(manager.get('claude-1')!.messages).toBe(result);
  });

  it('a Codex history carries it too (X→C)', async () => {
    const manager = new SessionBufferManager();
    manager.create('codex-1');
    vi.mocked(sessionService.getSessionProvider).mockResolvedValue('codex');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(sessionService.getSessionMessages).mockResolvedValue({ messages: failedConversation(), pagination: { total: 3, limit: 100000, offset: 0, hasMore: false } } as any);
    vi.mocked(sessionHandoffStore.read).mockResolvedValue([{ ...moved, fromProvider: 'codex', toProvider: 'claude', toSessionId: 'claude-new' }]);
    const result = await manager.reloadFromJSONL('codex-1', 'slug');
    expect(ids(result)).toEqual(['u1', 'a1', '→claude-new', 'u2']);
    expect(manager.get('codex-1')!.messages).toBe(result);
  });

  it('an idle buffer built before the record gets the notice as a new array; a streaming one is left to its turn end', async () => {
    const manager = new SessionBufferManager();
    manager.create('s-idle');
    const built = failedConversation();
    manager.setMessages('s-idle', built);
    vi.mocked(sessionHandoffStore.read).mockResolvedValue([moved]);
    await manager.applySessionHandoffs('s-idle');
    const now = manager.get('s-idle')!.messages;
    expect(ids(now)).toEqual(['u1', 'a1', '→codex-new', 'u2']);
    expect(now).not.toBe(built);
    expect(ids(built)).toEqual(['u1', 'a1', 'u2']);

    manager.create('s-live', true);
    const live = failedConversation();
    manager.setMessages('s-live', live);
    await manager.applySessionHandoffs('s-live');
    expect(manager.get('s-live')!.messages).toBe(live);
  });
});

/**
 * SR-D v2 verify4 N-1 — a record names no message, and the notice went into every branch
 * by time alone: after editing the failed message (or summarizing and continuing) the new
 * branch showed "this message moved" after an answered message. Now only a branch through
 * the point the conversation had reached when the message moved shows it.
 */
describe('SR-D v2 verify4 N-1 — the notice only on the branch the message moved from', () => {
  const raw = (uuid: string, type: 'user' | 'assistant', s: number) => ({ uuid, type, timestamp: ts(s) });
  // M (u1) failed at 3–4 and moved at 5; later the person edited it (u1-edited at 9).
  const u0 = raw('u0', 'user', 0);
  const a0 = raw('a0', 'assistant', 0);
  const u1 = raw('u1', 'user', 3);
  const a1 = raw('a1', 'assistant', 4);
  const u1e = raw('u1-edited', 'user', 9);
  const a1e = raw('a1-edited', 'assistant', 10);
  const all = [u0, a0, u1, a1, u1e, a1e];
  const history = (branch: typeof all) => branch.map((r) => msg(r.uuid, r.type, Number(r.timestamp.slice(17, 19))));

  function reloadShows(branch: typeof all): void {
    vi.mocked(sessionService.getSessionFilePath).mockReturnValue('/p/s.jsonl');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(parseJSONLFile).mockResolvedValue(all as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(buildRawMessageTree).mockReturnValue({ roots: [], nodeMap: new Map() } as any);
    vi.mocked(getDefaultRawBranchSelections).mockReturnValue({});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(getActiveRawBranch).mockReturnValue({ messages: branch, branchPoints: {} } as any);
    vi.mocked(transformToHistoryMessages).mockReturnValue(history(branch));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(sessionService.getSessionProvider).mockResolvedValue('claude');
    vi.mocked(sessionHandoffStore.read).mockResolvedValue([moved]);
  });

  it('the branch holding the failed turn shows it right after that turn', async () => {
    reloadShows([u0, a0, u1, a1]);
    const result = await new SessionBufferManager().reloadFromJSONL('s', 'slug', { a0: 0 });
    expect(ids(result)).toEqual(['u0', 'a0', 'u1', 'a1', '→codex-new']);
  });

  it('the branch of the edited message does not — nothing on it moved', async () => {
    reloadShows([u0, a0, u1e, a1e]);
    const manager = new SessionBufferManager();
    manager.create('s');
    const result = await manager.reloadFromJSONL('s', 'slug');
    expect(ids(result)).toEqual(['u0', 'a0', 'u1-edited', 'a1-edited']);
    // A screen coming back to that buffer does not get it either.
    await manager.applySessionHandoffs('s');
    expect(ids(manager.get('s')!.messages)).toEqual(['u0', 'a0', 'u1-edited', 'a1-edited']);
  });

  it('a summarize-and-continue branch, all later than the move, does not get it at its front', async () => {
    const s1 = raw('summary', 'user', 20);
    const s2 = raw('s-answer', 'assistant', 21);
    reloadShows([s1, s2]);
    vi.mocked(parseJSONLFile).mockResolvedValue([...all, s1, s2] as never);
    const result = await new SessionBufferManager().reloadFromJSONL('s', 'slug', { __root__: 1 });
    expect(ids(result)).toEqual(['summary', 's-answer']);
  });

  it('a move recorded after the reload built the buffer is still added — it moved on that branch', async () => {
    reloadShows([u0, a0, u1, a1]);
    vi.mocked(sessionHandoffStore.read).mockResolvedValue([]);
    const manager = new SessionBufferManager();
    manager.create('s');
    await manager.reloadFromJSONL('s', 'slug');
    vi.mocked(sessionHandoffStore.read).mockResolvedValue([moved]);
    await manager.applySessionHandoffs('s');
    expect(ids(manager.get('s')!.messages)).toEqual(['u0', 'a0', 'u1', 'a1', '→codex-new']);
  });
});

describe('SR-D v2 verify5 N-2 — a move right after a manual /compact keeps its notice', () => {
  // The real tree code (build, compact repair, branch choice); only the file read and
  // the history transform are stubbed. The records are the SDK's shape after /compact
  // (messageTree.test.ts "Real SDK structure"): the command echo and its stdout stay in
  // the pre-compact tree, later than the boundary. M is sent after the compact.
  const at = (hms: string) => `2026-07-04T${hms}Z`;
  const rec = (uuid: string, parentUuid: string | undefined, type: 'user' | 'assistant' | 'system', time: string, extra = {}) =>
    ({ uuid, parentUuid, type, timestamp: at(time), message: { role: type === 'user' ? 'user' : 'assistant', content: uuid }, ...extra });
  const compacted = [
    rec('r1', undefined, 'user', '11:00:00'),
    rec('a1', 'r1', 'assistant', '11:01:00'),
    rec('cmd-compact', 'a1', 'user', '23:20:22'),
    rec('cmd-stdout', 'cmd-compact', 'user', '23:22:58'),
    rec('cb', undefined, 'system', '23:22:57', { subtype: 'compact_boundary' }),
    rec('summary', 'cb', 'user', '23:22:57'),
  ];
  const movedAfterCompact: SessionHandoffRecord = { at: at('23:25:00'), fromProvider: 'claude', toProvider: 'codex', toSessionId: 'codex-new', reason: 'error' };

  async function reloadOf(records: object[]): Promise<string[]> {
    const real = await vi.importActual<typeof import('../../utils/messageTree.js')>('../../utils/messageTree.js');
    vi.mocked(buildRawMessageTree).mockImplementation(real.buildRawMessageTree);
    vi.mocked(repairPostCompactParenting).mockImplementation(real.repairPostCompactParenting);
    vi.mocked(getDefaultRawBranchSelections).mockImplementation(real.getDefaultRawBranchSelections);
    vi.mocked(getActiveRawBranch).mockImplementation(real.getActiveRawBranch);
    vi.mocked(strandedPostCompactUuids).mockImplementation(real.strandedPostCompactUuids);
    vi.mocked(sessionService.getSessionFilePath).mockReturnValue('/p/compacted.jsonl');
    vi.mocked(parseJSONLFile).mockResolvedValue(records as never);
    vi.mocked(transformToHistoryMessages).mockImplementation((branch) => branch
      .filter((r) => r.type === 'user' || r.type === 'assistant')
      .map((r) => ({ id: r.uuid, type: r.type as HistoryMessage['type'], content: r.uuid, timestamp: r.timestamp })));
    return ids(await new SessionBufferManager().reloadFromJSONL('s', 'slug'));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(sessionService.getSessionProvider).mockResolvedValue('claude');
    vi.mocked(sessionHandoffStore.read).mockResolvedValue([movedAfterCompact]);
  });

  it('the failed turn wrote nothing — the /compact stdout is no point, the compact epoch shows the notice', async () => {
    expect(await reloadOf(compacted)).toEqual(['summary', '→codex-new']);
  });

  it('only M was written, hung on the pre-compact tail — it is no point either', async () => {
    expect(await reloadOf([...compacted, rec('M', 'cmd-stdout', 'user', '23:24:00')])).toEqual(['summary', '→codex-new']);
  });

  it('M and its error answer were written — the repair moves them into the epoch, the notice follows them', async () => {
    const records = [...compacted, rec('M', 'cmd-stdout', 'user', '23:24:00'), rec('E', 'M', 'assistant', '23:24:30')];
    expect(await reloadOf(records)).toEqual(['summary', 'M', 'E', '→codex-new']);
  });
});
