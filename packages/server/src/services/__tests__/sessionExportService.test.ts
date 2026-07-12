/**
 * Session Export Service Tests
 * Verifies JSONL → Markdown conversion preserves ALL conversation branches.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RawJSONLMessage, ContentBlock } from '@hammoc/shared';
import { renderSessionMarkdown } from '../sessionExportService.js';

// Suppress messageTree warnings during tree building
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn(),
  }),
}));

let counter = 0;
beforeEach(() => { counter = 0; });

function msg(
  uuid: string,
  parentUuid: string | null,
  type: RawJSONLMessage['type'],
  content: string | ContentBlock[],
  extra?: Partial<RawJSONLMessage>,
): RawJSONLMessage {
  counter++;
  return {
    uuid,
    parentUuid: parentUuid ?? undefined,
    type,
    message: type === 'user' || type === 'assistant'
      ? { role: type === 'user' ? 'user' : 'assistant', content }
      : undefined,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, counter)).toISOString(),
    ...extra,
  } as RawJSONLMessage;
}

const META = { sessionId: 'sess-1', projectSlug: 'proj-1' };

describe('renderSessionMarkdown', () => {
  it('renders a linear conversation with user and assistant blocks', () => {
    const md = renderSessionMarkdown([
      msg('a', null, 'user', 'hello there'),
      msg('b', 'a', 'assistant', 'hi, how can I help?'),
    ], META);

    expect(md).toContain('## 👤 User');
    expect(md).toContain('hello there');
    expect(md).toContain('## 🤖 Assistant');
    expect(md).toContain('hi, how can I help?');
    // header metadata
    expect(md).toContain('`sess-1`');
    expect(md).toContain('`proj-1`');
    expect(md).toContain('**Messages**: 2');
  });

  it('includes ALL branches with dividers when the conversation forks', () => {
    // a → (b1 → c1) and (b2 → c2): user edited their message, creating 2 branches
    const md = renderSessionMarkdown([
      msg('a', null, 'assistant', 'ask me anything'),
      msg('b1', 'a', 'user', 'first attempt question'),
      msg('c1', 'b1', 'assistant', 'answer to first attempt'),
      msg('b2', 'a', 'user', 'second attempt question'),
      msg('c2', 'b2', 'assistant', 'answer to second attempt'),
    ], META);

    // Both branches' content must be present — nothing dropped
    expect(md).toContain('first attempt question');
    expect(md).toContain('answer to first attempt');
    expect(md).toContain('second attempt question');
    expect(md).toContain('answer to second attempt');
    // Branch dividers present
    expect(md).toContain('Branch 1/2');
    expect(md).toContain('Branch 2/2');
    // Last branch marked as latest
    expect(md).toMatch(/Branch 2\/2 · latest/);
  });

  it('renders tool_use with its tool_result merged by id', () => {
    const md = renderSessionMarkdown([
      msg('a', null, 'user', 'read the file'),
      msg('b', 'a', 'assistant', [
        { type: 'text', text: 'Reading now.' },
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: { path: 'x.ts' } },
      ] as ContentBlock[]),
      msg('c', 'b', 'user', [
        { type: 'tool_result', tool_use_id: 'tool-1', content: 'file contents here' },
      ] as ContentBlock[]),
    ], META);

    expect(md).toContain('### 🔧 Read');
    expect(md).toContain('x.ts');
    // tool_result labelled with the tool name resolved from the id map
    expect(md).toContain('Result · Read');
    expect(md).toContain('file contents here');
  });

  it('renders thinking blocks inside a collapsible section', () => {
    const md = renderSessionMarkdown([
      msg('a', null, 'user', 'question'),
      msg('b', 'a', 'assistant', [
        { type: 'thinking', thinking: 'let me reason about this', signature: 'sig' },
        { type: 'text', text: 'the answer' },
      ] as ContentBlock[]),
    ], META);

    expect(md).toContain('💭 Thinking');
    expect(md).toContain('let me reason about this');
    expect(md).toContain('the answer');
  });

  it('neutralizes details/summary tags inside thinking so the collapsible cannot break', () => {
    const md = renderSessionMarkdown([
      msg('a', null, 'user', 'q'),
      msg('b', 'a', 'assistant', [
        { type: 'thinking', thinking: 'about </details> and <details open> and <summary>x', signature: 's' },
        { type: 'text', text: 'the answer' },
      ] as ContentBlock[]),
    ], META);

    // Raw tags in the prose body are neutralized to entities…
    expect(md).toContain('&lt;/details');
    expect(md).toContain('&lt;details open');
    expect(md).toContain('&lt;summary');
    // …so exactly ONE real opener/closer pair survives — the wrapper's own.
    expect(md.match(/<details>/g)).toHaveLength(1);
    expect(md.match(/<\/details>/g)).toHaveLength(1);
  });

  it('renders a compact boundary divider', () => {
    const md = renderSessionMarkdown([
      msg('a', null, 'user', 'before'),
      msg('b', 'a', 'assistant', 'reply'),
      msg('c', 'b', 'system', '', { subtype: 'compact_boundary', content: 'Conversation compacted' }),
    ], META);

    expect(md).toContain('🗜️');
    expect(md).toContain('Conversation compacted');
  });

  it('escapes embedded code fences so they cannot break out', () => {
    const md = renderSessionMarkdown([
      msg('a', null, 'user', 'run it'),
      msg('b', 'a', 'assistant', [
        { type: 'tool_use', id: 't1', name: 'Bash', input: { cmd: 'echo hi' } },
      ] as ContentBlock[]),
      msg('c', 'b', 'user', [
        { type: 'tool_result', tool_use_id: 't1', content: 'output with ```backticks``` inside' },
      ] as ContentBlock[]),
    ], META);

    // The result content is preserved
    expect(md).toContain('output with ```backticks``` inside');
    // and wrapped in a longer fence (4+ backticks) so it does not break rendering
    expect(md).toMatch(/````+/);
  });

  it('skips isMeta messages', () => {
    const md = renderSessionMarkdown([
      msg('a', null, 'user', 'visible question'),
      msg('b', 'a', 'user', 'hidden meta content', { isMeta: true }),
      msg('c', 'a', 'assistant', 'visible answer'),
    ], META);

    expect(md).toContain('visible question');
    expect(md).toContain('visible answer');
    expect(md).not.toContain('hidden meta content');
  });

  it('handles an empty session gracefully', () => {
    const md = renderSessionMarkdown([], META);
    expect(md).toContain('# Claude Code Session');
    expect(md).toContain('**Messages**: 0');
  });
});
