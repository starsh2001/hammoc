/**
 * Codex 0.177.4 rollout records the restore has to read (pinned-engine bump, 2026-12-14):
 * an answer the engine withheld (moderation hide / block) and the bare global AGENTS.md
 * block. Record shapes from isolated 0.177.4 runs and the 0.177.4 app-server schema.
 */

import { describe, it, expect } from 'vitest';
import {
  answerWithheldNotice,
  createCodexParseAccumulator,
  createCodexParseState,
  parseCodexRolloutChunk,
} from '../codexHistoryParser.js';

const timestamp = '2026-12-14T00:00:00Z';
const SID = 'thread-v177';
const item = (payload: Record<string, unknown>) => ({ type: 'response_item', timestamp, payload });
const event = (payload: Record<string, unknown>) => ({ type: 'event_msg', timestamp, payload });
const prompt = (text: string) => event({ type: 'user_message', message: text });
const user = (text: string) => item({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const answer = (id: string, text: string) =>
  item({ type: 'message', id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] });
const answerCompleted = (id: string, text: string, moderation?: unknown) =>
  event({ type: 'item_completed', item: { type: 'AgentMessage', id, content: [{ type: 'Text', text }], phase: 'final_answer', ...(moderation !== undefined && { moderation }) } });

function parse(chunks: unknown[][]) {
  const acc = createCodexParseAccumulator();
  const state = createCodexParseState();
  for (const records of chunks) parseCodexRolloutChunk(records.map((r) => JSON.stringify(r)), state, acc, SID);
  return acc.messages;
}
const shape = (messages: ReturnType<typeof parse>) =>
  messages.map((m) => (m.type === 'system' ? ['notice', m.notice] : [m.type, m.content]));

const HIDE = { moderated: true, display: { mode: 'hide', replacement: { kind: 'wellbeingPromptHelpline' }, version: 1 } };
const BLOCK_CYBER = { moderated: true, display: { mode: 'block', reason: { kind: 'cyber', trustedAccess: false }, version: 1 } };
const SHOW = { moderated: true, display: { mode: 'show', trustedContacts: {}, version: 1 } };

describe('answerWithheldNotice', () => {
  it('reads hide and block (with its reason kind), and leaves show or no moderation alone', () => {
    expect(answerWithheldNotice(HIDE)).toEqual({ kind: 'answer_withheld', mode: 'hide' });
    expect(answerWithheldNotice(BLOCK_CYBER)).toEqual({ kind: 'answer_withheld', mode: 'block', reason: 'cyber' });
    expect(answerWithheldNotice({ moderated: true, display: { mode: 'block', reason: { kind: 'protection', protectionType: 'x' }, version: 1 } }))
      .toEqual({ kind: 'answer_withheld', mode: 'block', reason: 'protection' });
    expect(answerWithheldNotice(SHOW)).toBeNull();
    expect(answerWithheldNotice({ moderated: false })).toBeNull();
    expect(answerWithheldNotice(null)).toBeNull();
    expect(answerWithheldNotice(undefined)).toBeNull();
  });
});

describe('a withheld answer restores as its notice, not its text', () => {
  it('hide and block replace the answer; an unmoderated or shown answer stays', () => {
    const messages = parse([[
      prompt('q1'), user('q1'), answerCompleted('msg_a', 'secret one', HIDE), answer('msg_a', 'secret one'),
      prompt('q2'), user('q2'), answerCompleted('msg_b', 'secret two', BLOCK_CYBER), answer('msg_b', 'secret two'),
      prompt('q3'), user('q3'), answerCompleted('msg_c', 'fine', SHOW), answer('msg_c', 'fine'),
      prompt('q4'), user('q4'), answerCompleted('msg_d', 'plain'), answer('msg_d', 'plain'),
    ]]);
    expect(shape(messages)).toEqual([
      ['user', 'q1'], ['notice', { kind: 'answer_withheld', mode: 'hide' }],
      ['user', 'q2'], ['notice', { kind: 'answer_withheld', mode: 'block', reason: 'cyber' }],
      ['user', 'q3'], ['assistant', 'fine'],
      ['user', 'q4'], ['assistant', 'plain'],
    ]);
    expect(messages.some((m) => m.content.includes('secret'))).toBe(false);
  });

  it('holds across a chunk boundary between the event and the answer', () => {
    const messages = parse([
      [prompt('q'), user('q'), answerCompleted('msg_a', 'secret', HIDE)],
      [answer('msg_a', 'secret'), answer('msg_z', 'a later answer')],
    ]);
    expect(shape(messages)).toEqual([
      ['user', 'q'], ['notice', { kind: 'answer_withheld', mode: 'hide' }], ['assistant', 'a later answer'],
    ]);
  });
});

describe('the global AGENTS.md block is injected context, not a prompt', () => {
  it('the bare block (no "for <path>") and its "no longer apply" successor stay out of the bubbles', () => {
    const messages = parse([[
      user('# AGENTS.md instructions\n\n<INSTRUCTIONS>\nAlways end every answer with the word PINEAPPLE.\n</INSTRUCTIONS>'),
      prompt('Say hi'), user('Say hi'), answer('msg_1', 'Hi PINEAPPLE'),
      user('# AGENTS.md instructions\n\n<INSTRUCTIONS>\nThe previously provided AGENTS.md instructions no longer apply.\n</INSTRUCTIONS>'),
      prompt('Again'), user('Again'), answer('msg_2', 'Hi'),
    ]]);
    expect(shape(messages)).toEqual([['user', 'Say hi'], ['assistant', 'Hi PINEAPPLE'], ['user', 'Again'], ['assistant', 'Hi']]);
  });

  it('a person who typed that text still sees it — the prompt event confirms it', () => {
    const typed = '# AGENTS.md instructions\n\n<INSTRUCTIONS>\nmine\n</INSTRUCTIONS>';
    expect(shape(parse([[prompt(typed), user(typed)]]))).toEqual([['user', typed]]);
  });
});
