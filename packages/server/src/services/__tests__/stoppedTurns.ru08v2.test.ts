/**
 * RU-08 v2 #43 · #44 · #45 (owner answer Q65 ⓑ) — a turn a person stopped keeps its stop
 * card and the text it showed on every re-read, whatever the engine record holds.
 *
 * Before: the turn end and every open rebuilt the conversation from the engine record
 * alone. A Codex record writes an answer only once it is complete, so a stopped answer's
 * text vanished at turn end and never came back (#43); a stop that closed the engine (a
 * steer still queued) or came before the model took the turn left no stop marker, so a
 * reload showed no stop card (#44 · #45). Now the turn end keeps the stop (stoppedTurnStore)
 * and the reload merges back what the record leaves out (withStoppedTurns).
 *
 * RU-08 v2 #46 (owner answer Q69 ⓑ, docs/code-review/RU-08.verify45.v2.md 신규-A) — before: the
 * merged card kept the neutral mark (`abortFromTranscript`), so a turn a person stopped read
 * "Response was interrupted." on every reload, exactly like a timeout; and the turn's card was
 * looked up from the span's END, so a background-completion turn (no person's message opens it)
 * let a stopped turn take the NEXT turn's card. Now a stored turn's card speaks as a person's
 * stop, a background completion notice ends the span, and the turn's card is its first.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { HistoryMessage } from '@hammoc/shared';

vi.mock('../sessionService.js', () => ({
  sessionService: {
    getSessionFilePath: vi.fn(),
    getSessionProvider: vi.fn().mockResolvedValue('codex'),
    getSessionMessages: vi.fn(),
  },
}));
vi.mock('../sessionHandoffStore.js', () => ({
  sessionHandoffStore: { read: vi.fn(async () => []) },
}));

import { SessionBufferManager, withStoppedTurns } from '../sessionBufferManager.js';
import { stoppedTurnStore, type StoppedTurnRecord } from '../stoppedTurnStore.js';
import { sessionService } from '../sessionService.js';

const SID = 'sess-1';
const ts = (s: number) => new Date(Date.UTC(2026, 11, 5, 3, 0, s)).toISOString();
const user = (id: string, s: number): HistoryMessage => ({ id, type: 'user', content: id, timestamp: ts(s) });
const said = (id: string, content: string, s: number): HistoryMessage => ({ id, type: 'assistant', content, timestamp: ts(s) });
const recordCard = (id: string, s: number): HistoryMessage => ({
  id, type: 'system', subtype: 'abort', content: 'Response was interrupted.', timestamp: ts(s), abortFromTranscript: true,
});
/** The stopped turn ran from 10 to 20; a later message (if any) was sent at 30. */
const stop = (texts?: string[]): StoppedTurnRecord => ({ startedAt: ts(10), endedAt: ts(20), ...(texts && { texts }) });

const shape = (messages: HistoryMessage[]) => messages.map((m) => (
  m.type === 'system' ? `card:${m.id}${m.abortFromTranscript ? ':neutral' : ''}` : m.type === 'assistant' ? `a:${m.content}` : `u:${m.id}`
));

const earlier = () => [user('u1', 1), said('a1', 'first answer', 2)];

describe('RU-08 v2 #43 · #44 · #45 — withStoppedTurns', () => {
  it('⑴ #43 a Codex stopped turn: the unfinished answer goes back right before the record\'s card', () => {
    const messages = [...earlier(), user('u2', 11), recordCard('codex-abort', 19)];
    const out = withStoppedTurns(messages, [stop(['Paragraph 1: alpha\n\nParagraph 2: be'])], SID);
    expect(shape(out)).toEqual(['u:u1', 'a:first answer', 'u:u2', 'a:Paragraph 1: alpha\n\nParagraph 2: be', 'card:codex-abort']);
    expect(out[3]).toMatchObject({ id: `stopped-${SID}-${ts(20)}-text-0`, timestamp: ts(19) });
  });

  it('⑴b only the block the record lacks comes back (a Codex record holds the finished blocks)', () => {
    const messages = [...earlier(), user('u2', 11), said('c1', 'Let me check.', 12), said('t1', '', 13), recordCard('codex-abort', 19)];
    const out = withStoppedTurns(messages, [stop(['Let me check.', 'The answer is'])], SID);
    expect(shape(out)).toEqual(['u:u1', 'a:first answer', 'u:u2', 'a:Let me check.', 'a:', 'a:The answer is', 'card:codex-abort']);
  });

  it('⑵ #44 · #45 a stop the record holds no marker for gets one card at the turn\'s end, before the next message', () => {
    const messages = [...earlier(), user('u2', 11), said('tool', '', 12), user('u3', 30), said('a3', 'later answer', 31)];
    const out = withStoppedTurns(messages, [stop()], SID);
    expect(shape(out)).toEqual(['u:u1', 'a:first answer', 'u:u2', 'a:', `card:stopped-${SID}-${ts(20)}`, 'u:u3', 'a:later answer']);
    expect(out[4]).toMatchObject({ type: 'system', subtype: 'abort', timestamp: ts(12) });
    // #46: the card a person's stop gets speaks as a person's stop, not neutrally.
    expect(out[4].abortFromTranscript).toBeUndefined();
  });

  it('⑵b a steer the engine took mid-turn stays inside the turn', () => {
    const messages = [...earlier(), user('u2', 11), said('a2', 'working', 12), user('steer', 15), said('a2b', 'still working', 16)];
    const out = withStoppedTurns(messages, [stop()], SID);
    expect(shape(out)).toEqual(['u:u1', 'a:first answer', 'u:u2', 'a:working', 'u:steer', 'a:still working', `card:stopped-${SID}-${ts(20)}`]);
  });

  it('⑶ a turn whose record already has its stop card gets no second one', () => {
    const messages = [...earlier(), user('u2', 11), said('a2', 'partial', 12), recordCard('claude-abort', 13)];
    expect(shape(withStoppedTurns(messages, [stop(['partial'])], SID))).toEqual(['u:u1', 'a:first answer', 'u:u2', 'a:partial', 'card:claude-abort']);
  });

  it('⑷ Claude\'s recorded partial answer a few characters short of the live text is not added again', () => {
    const messages = [...earlier(), user('u2', 11), said('a2', 'Paragraph 1: hello wor', 12), recordCard('claude-abort', 13)];
    expect(shape(withStoppedTurns(messages, [stop(['Paragraph 1: hello world'])], SID)))
      .toEqual(['u:u1', 'a:first answer', 'u:u2', 'a:Paragraph 1: hello wor', 'card:claude-abort']);
  });

  it('⑸ nothing lands on a turn that is not shown (rewound / another branch / outside the window)', () => {
    // The branch shown was edited after the stop: its first message is a later person's message.
    const rewound = [...earlier(), user('edited', 30), said('a-edit', 'answer', 31)];
    expect(withStoppedTurns(rewound, [stop(['gone'])], SID)).toBe(rewound);
    // A tail window that ends before the stopped turn.
    const before = earlier();
    expect(withStoppedTurns(before, [stop(['gone'])], SID)).toBe(before);
  });

  it('⑸b nothing lands on a turn before the auto-compaction the shown list begins with', () => {
    // A Claude reload shows only the newest compact epoch: its first message (the boundary)
    // comes after the stopped turn ended. Before, the span opened on it and the turn's whole
    // text was put in right after the boundary.
    const boundary: HistoryMessage = { id: 'boundary', type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', timestamp: ts(40) };
    const epoch = [boundary, user('summary', 39), said('a5', 'after compaction', 41)];
    expect(withStoppedTurns(epoch, [stop(['gone'])], SID)).toBe(epoch);
  });

  it('⑹ the same record builds the same list on every reload, and a merged list is left as it is', () => {
    const messages = () => [...earlier(), user('u2', 11), user('u3', 30)];
    const once = withStoppedTurns(messages(), [stop(['half'])], SID);
    const again = withStoppedTurns(messages(), [stop(['half'])], SID);
    expect(again).toEqual(once);
    expect(withStoppedTurns(once, [stop(['half'])], SID)).toBe(once);
    // A list whose record card was already turned into a person's stop is left as it is too.
    const carded = withStoppedTurns([...earlier(), user('u2', 11), recordCard('claude-abort', 13)], [stop()], SID);
    expect(withStoppedTurns(carded, [stop()], SID)).toBe(carded);
  });
});

describe('RU-08 v2 #46 — a stored turn\'s card speaks as a person\'s stop (owner answer Q69 ⓑ)', () => {
  /** A background task's completion notice — it opens a turn with no person's message. */
  const notice = (id: string, s: number): HistoryMessage => ({
    id, type: 'task_notification', content: 'done', timestamp: ts(s), taskStatus: 'completed', taskSummary: 'done',
  });
  const neutralOf = (out: HistoryMessage[], id: string) => out.find((m) => m.id === id)?.abortFromTranscript;

  it('① the record\'s own stop card (Claude marker / Codex turn_aborted) loses the neutral mark', () => {
    const messages = [...earlier(), user('u2', 11), said('a2', 'partial', 12), recordCard('claude-abort', 13)];
    const out = withStoppedTurns(messages, [stop(['partial'])], SID);
    expect(neutralOf(out, 'claude-abort')).toBeUndefined();
    // The input list is never changed in place.
    expect(messages[4].abortFromTranscript).toBe(true);
  });

  it('② the card the merge puts in carries no neutral mark', () => {
    const out = withStoppedTurns([...earlier(), user('u2', 11), said('tool', '', 12)], [stop()], SID);
    expect(shape(out).at(-1)).toBe(`card:stopped-${SID}-${ts(20)}`);
  });

  it('③ a timeout\'s card (no stored record) stays neutral', () => {
    const messages = [...earlier(), user('u2', 11), said('a2', 'partial', 12), recordCard('timeout-abort', 13)];
    expect(withStoppedTurns(messages, [], SID)).toBe(messages);
    // …also next to a stored stop of another turn.
    const later = [...messages, user('u3', 30), said('a3', 'cut', 31), recordCard('stop-abort', 32)];
    const out = withStoppedTurns(later, [{ startedAt: ts(30), endedAt: ts(33) }], SID);
    expect(neutralOf(out, 'timeout-abort')).toBe(true);
    expect(neutralOf(out, 'stop-abort')).toBeUndefined();
  });

  it('④ stop → background-completion turn → timeout: the timeout\'s card stays neutral, the stopped turn\'s does not', () => {
    const messages = [...earlier(), user('u2', 11), said('a2', 'partial', 12), recordCard('stop-abort', 13),
      notice('bg', 21), said('a-bg', 'background result', 22), recordCard('timeout-abort', 25)];
    const out = withStoppedTurns(messages, [stop()], SID);
    expect(neutralOf(out, 'stop-abort')).toBeUndefined();
    expect(neutralOf(out, 'timeout-abort')).toBe(true);
    // A stop the record holds no marker for: its card goes before the background turn, not on the timeout's.
    const unmarked = [...earlier(), user('u2', 11), said('tool', '', 12),
      notice('bg', 21), said('a-bg', 'background result', 22), recordCard('timeout-abort', 25)];
    const out2 = withStoppedTurns(unmarked, [stop()], SID);
    expect(shape(out2)).toEqual(['u:u1', 'a:first answer', 'u:u2', 'a:', `card:stopped-${SID}-${ts(20)}`,
      'u:bg', 'a:background result', 'card:timeout-abort:neutral']);
  });

  it('⑤ stop → background-completion turn → stop again: each stored turn takes its own card, both speak as a person\'s stop', () => {
    const messages = [...earlier(), user('u2', 11), said('a2', 'partial', 12), recordCard('first-abort', 13),
      notice('bg', 21), said('a-bg', 'cut', 22), recordCard('second-abort', 25)];
    const out = withStoppedTurns(messages, [stop(), { startedAt: ts(21), endedAt: ts(26) }], SID);
    expect(neutralOf(out, 'first-abort')).toBeUndefined();
    expect(neutralOf(out, 'second-abort')).toBeUndefined();
    expect(out.filter((m) => m.type === 'system')).toHaveLength(2);
  });
});

describe('RU-08 v2 #43 — the store and the reload', () => {
  let home: string;
  const saved = process.env.HAMMOC_HOME_OVERRIDE;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hammoc-stopped-turns-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    vi.clearAllMocks();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
    else process.env.HAMMOC_HOME_OVERRIDE = saved;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('keeps records in order, follows a confirmed id, and goes with a deleted session', async () => {
    await stoppedTurnStore.remember('tmp-1', stop(['a']));
    await stoppedTurnStore.remember('tmp-1', { startedAt: ts(40), endedAt: ts(50) });
    expect(await stoppedTurnStore.read('tmp-1')).toEqual([stop(['a']), { startedAt: ts(40), endedAt: ts(50) }]);

    await stoppedTurnStore.move('tmp-1', 'thread-1');
    expect(await stoppedTurnStore.read('tmp-1')).toEqual([]);
    expect(await stoppedTurnStore.read('thread-1')).toHaveLength(2);

    await stoppedTurnStore.forget('thread-1');
    expect(await stoppedTurnStore.read('thread-1')).toEqual([]);
    expect(fs.existsSync(path.join(home, '.hammoc', 'stopped-turns', 'thread-1.json'))).toBe(false);
  });

  it('refuses an id that is no file name', async () => {
    await stoppedTurnStore.remember('../escape', stop());
    expect(fs.existsSync(path.join(home, '.hammoc', 'escape.json'))).toBe(false);
  });

  it('a Codex reload — turn end, refresh, another tab — carries the stopped answer and its card', async () => {
    vi.mocked(sessionService.getSessionProvider).mockResolvedValue('codex');
    vi.mocked(sessionService.getSessionMessages).mockImplementation(async () => ({
      messages: [...earlier(), user('u2', 11), recordCard('codex-abort', 19)],
      pagination: { total: 4, limit: 100000, offset: 0, hasMore: false },
    }) as never);
    await stoppedTurnStore.remember(SID, stop(['Paragraph 1: alpha']));

    const manager = new SessionBufferManager();
    manager.create(SID);
    const first = await manager.reloadFromJSONL(SID, 'slug');
    const second = await manager.reloadFromJSONL(SID, 'slug');
    expect(shape(first)).toEqual(['u:u1', 'a:first answer', 'u:u2', 'a:Paragraph 1: alpha', 'card:codex-abort']);
    expect(second).toEqual(first);
    expect(manager.get(SID)?.messages).toBe(second);
  });
});
