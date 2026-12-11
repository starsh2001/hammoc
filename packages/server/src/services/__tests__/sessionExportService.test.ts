/**
 * Session Export Service Tests
 * Verifies JSONL → Markdown conversion preserves ALL conversation branches.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RawJSONLMessage, ContentBlock, HistoryMessage, ImageRef } from '@hammoc/shared';
import { TEXT_ATTACHMENT_MIME } from '@hammoc/shared';
import { renderSessionMarkdown, renderCodexSessionMarkdown } from '../sessionExportService.js';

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
    // Document order: each divider precedes its own branch, branches in order
    const order = ['ask me anything', 'Branch 1/2', 'first attempt question', 'answer to first attempt',
      'Branch 2/2', 'second attempt question', 'answer to second attempt'].map((s) => md.indexOf(s));
    expect(order).toEqual([...order].sort((x, y) => x - y));
  });

  it('exports a 50,000-message chain without overflowing the call stack', () => {
    // A long session is one parent chain thousands deep; a recursive walk
    // overflowed from about 8,000 messages.
    const raw: RawJSONLMessage[] = [];
    for (let i = 0; i < 50_000; i++) {
      raw.push(msg(`m${i}`, i === 0 ? null : `m${i - 1}`, i % 2 === 0 ? 'user' : 'assistant', `text ${i}`));
    }
    const md = renderSessionMarkdown(raw, META);
    expect(md.split('## 👤 User').length - 1).toBe(25_000);
    expect(md).toContain('text 49999');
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

  it('RU-09.1.2 v2 #53: an array tool_result exports text as text and images/documents as a count, never as JSON', () => {
    // The parser drops image/document bytes from tool results (f423651be), so the
    // old JSON copy left "base64 image without data" fragments in the export.
    const md = renderSessionMarkdown([
      msg('a', null, 'user', 'look at it'),
      msg('b', 'a', 'assistant', [
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'x.png' } },
      ] as ContentBlock[]),
      msg('c', 'b', 'user', [
        { type: 'tool_result', tool_use_id: 'tool-1', content: [
          { type: 'text', text: 'read ok' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png' } },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo' } },
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf' } },
        ] },
      ] as unknown as ContentBlock[]),
    ], META);

    expect(md).toContain('Result · Read');
    expect(md).toContain('read ok');
    expect(md).toContain('🖼️ _[2 image(s) produced]_');
    expect(md).toContain('📄 _[1 document(s) produced]_');
    expect(md).not.toContain('"type":"text"');
    expect(md).not.toContain('"type":"image"');
    expect(md).not.toContain('iVBORw0KGgo');
  });

  it('RU-09.1.2 v2 #53: an image-only tool_result still exports its count', () => {
    const md = renderSessionMarkdown([
      msg('a', null, 'user', 'screenshot'),
      msg('b', 'a', 'assistant', [
        { type: 'tool_use', id: 'tool-1', name: 'take_screenshot', input: {} },
      ] as ContentBlock[]),
      msg('c', 'b', 'user', [
        { type: 'tool_result', tool_use_id: 'tool-1', content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png' } },
        ] },
      ] as unknown as ContentBlock[]),
    ], META);

    expect(md).toContain('Result · take_screenshot');
    expect(md).toContain('🖼️ _[1 image(s) produced]_');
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

  // ── Story 47.4 (AC2, AC5 column ②c) ──────────────────────────────────────
  //
  // The export is the fifth consumer of the notification parser and the epic
  // never named it. Both shapes below used to come out WRONG in the same way
  // the history view did: the parser rejected them, so they fell through to the
  // user branch and their raw XML was exported as something the user said.
  //
  // Two conditions, not one — see the parser call in sessionExportService.
  const KILLED = '<task-notification>\n<task-id>task_k1</task-id>\n<tool-use-id>toolu_01K</tool-use-id>\n<status>killed</status>\n<summary>Background command was killed</summary>\n</task-notification>';
  const MONITOR_PROGRESS = '<task-notification>\n<task-id>task_m1</task-id>\n<event>STEP: waiting for the daemon to come up</event>\n</task-notification>';

  it('exports an unknown status (killed) as a notification line, not as user speech', () => {
    const md = renderSessionMarkdown([
      msg('a', null, 'user', 'kick it off'),
      msg('b', 'a', 'user', KILLED),
    ], META);

    expect(md).toContain('🔔 **Background task killed**');
    expect(md).toContain('Background command was killed');
    expect(md).not.toContain('<task-notification>');
  });

  it('exports NOTHING for a status-less notification — no "undefined" line, and no user block either', () => {
    const md = renderSessionMarkdown([
      msg('a', null, 'user', 'kick it off'),
      msg('b', 'a', 'user', MONITOR_PROGRESS),
    ], META);

    // The line interpolates the status; letting a status-less shape through
    // would export the literal word "undefined".
    expect(md).not.toContain('Background task undefined');
    expect(md).not.toContain('🔔');
    // …and skipping it must not mean "fall through to the user branch": the raw
    // XML reappearing as user speech is the very defect this closes.
    expect(md).not.toContain('<task-notification>');
    expect(md).not.toContain('STEP: waiting for the daemon');
    // The rest of the conversation is untouched.
    expect(md).toContain('kick it off');
  });

  // RU-01.1.2 v2 #15: the engine's record of a model switch is not user speech.
  it('exports a model switch as one model-switch line, not as a user block', () => {
    const SWITCH = '<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>claude-sonnet-4-6[1m]</command-args>';
    for (const content of [SWITCH, [{ type: 'text', text: SWITCH }] as ContentBlock[]]) {
      const md = renderSessionMarkdown([
        msg('a', null, 'user', 'hello'),
        msg('b', 'a', 'user', content),
        msg('c', 'b', 'user', '<local-command-stdout>Set model to `Sonnet 4.6 (1M context)`</local-command-stdout>'),
        msg('d', 'c', 'user', 'next'),
      ], META);

      expect(md).toContain('> 🔀 **Model switched** — `claude-sonnet-4-6[1m]`');
      expect(md.split('## 👤 User').length - 1).toBe(2);
      expect(md).not.toContain('/model');
    }
  });
});

describe('renderCodexSessionMarkdown', () => {
  function hm(partial: Partial<HistoryMessage> & Pick<HistoryMessage, 'id' | 'type' | 'content'>): HistoryMessage {
    counter++;
    return {
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, counter)).toISOString(),
      ...partial,
    };
  }

  it('renders a linear codex transcript with user, assistant, and tool blocks', () => {
    const md = renderCodexSessionMarkdown([
      hm({ id: 'u1', type: 'user', content: 'list the files' }),
      hm({ id: 'a1', type: 'assistant', content: 'Listing now.' }),
      hm({
        id: 'call_1', type: 'tool_use', content: '',
        toolName: 'shell_command',
        toolInput: { command: 'ls -la' },
        toolResult: { success: true, output: 'Exit code: 0\ntotal 4\nREADME.md' },
      }),
      hm({ id: 'a2', type: 'assistant', content: 'One file: README.md' }),
    ], META);

    expect(md).toContain('## 👤 User');
    expect(md).toContain('list the files');
    expect(md).toContain('## 🤖 Assistant');
    expect(md).toContain('### 🔧 shell_command');
    expect(md).toContain('ls -la');
    expect(md).toContain('README.md');
    expect(md).toContain('↳ Result');
    // header: only user/assistant count as messages, default codex title
    expect(md).toContain('# Codex Session');
    expect(md).toContain('**Messages**: 3');
    // linear transcript — no branch machinery
    expect(md).not.toContain('Branch');
  });

  it('marks a failed tool result as an error and uses the error text', () => {
    const md = renderCodexSessionMarkdown([
      hm({
        id: 'call_1', type: 'tool_use', content: '',
        toolName: 'shell_command',
        toolInput: { command: 'false' },
        toolResult: { success: false, error: 'Exit code: 1' },
      }),
    ], META);

    expect(md).toContain('↳ Result ⚠️ error');
    expect(md).toContain('Exit code: 1');
  });

  it('notes attached and produced images instead of dropping them', () => {
    const imgRef = (url: string): ImageRef => ({ url, mimeType: 'image/png', name: 'img.png' });
    const md = renderCodexSessionMarkdown([
      hm({
        id: 'u1', type: 'user', content: 'what is in this picture?',
        images: [imgRef('/api/images/x.png')],
      }),
      hm({
        id: 'call_1', type: 'tool_use', content: '',
        toolName: 'imagegen',
        toolInput: { prompt: 'a cat' },
        toolResult: { success: true, output: 'Generated images are saved', images: [imgRef('/api/images/y.png')] },
      }),
    ], META);

    expect(md).toContain('🖼️ _[1 image(s) attached]_');
    expect(md).toContain('🖼️ _[1 image(s) produced]_');
  });

  // RU-08 v2 verify12 B: the rollout parser rebuilds text-attachment chips into
  // `images` next to real image refs — the export must not count them as images.
  it('names text-attachment chips instead of counting them as images (RU-08 v2 verify12 B)', () => {
    const textChip = (name: string): ImageRef => ({ url: '', mimeType: TEXT_ATTACHMENT_MIME, name });
    const md = renderCodexSessionMarkdown([
      hm({ id: 'u1', type: 'user', content: '', images: [textChip('notes.md')] }),
      hm({
        id: 'u2', type: 'user', content: 'Compare these',
        images: [
          { url: '/api/images/x.png', mimeType: 'image/png', name: 'x.png' },
          textChip('cx.py'),
          textChip('notes.md'),
        ],
      }),
    ], META);

    const [onlyText, mixed] = md.split('## 👤 User').slice(1);
    expect(onlyText).not.toContain('image(s) attached');
    expect(onlyText).toContain('📎 _[Attached file(s): notes.md]_');
    expect(mixed).toContain('🖼️ _[1 image(s) attached]_');
    expect(mixed).toContain('📎 _[Attached file(s): cx.py, notes.md]_');
    expect(mixed).toContain('Compare these');
  });

  it('exports an answered question card once, at its answer — an open one stays a tool call', () => {
    const md = renderCodexSessionMarkdown([
      hm({
        id: 'call_Q', type: 'tool_use', content: '',
        toolName: 'request_user_input_async',
        toolInput: { questions: [{ title: 'Adopt the proposal?', options: ['Adopt (recommended)'] }] },
      }),
      hm({ id: 'a1', type: 'assistant', content: 'Waiting for your pick.' }),
      hm({ id: 'u1', type: 'user', content: 'Adopt the proposal? → Adopt (recommended)' }),
      hm({ id: 'u2', type: 'user', content: 'typed by hand' }),
      hm({
        id: 'call_Open', type: 'tool_use', content: '',
        toolName: 'request_user_input_async',
        toolInput: { questions: [{ title: 'Still open?', options: ['Yes'] }] },
      }),
    ], META);

    const card = '## 👤 User · answered a question card\n\n> Adopt the proposal?\n\n☑️ Adopt (recommended)';
    expect(md).toContain(card);
    expect(md.indexOf('Waiting for your pick.')).toBeLessThan(md.indexOf(card));
    expect(md.match(/Adopt the proposal\?/g)).toHaveLength(1);
    expect(md).toContain('## 👤 User\n\ntyped by hand');
    expect(md).toContain('Still open?');
  });

  it('quotes an answered card question with its line structure kept, questions apart', () => {
    const plan = '**Pick a plan** for Widget:\n\n| Option | Cost |\n| --- | --- |\n| Red | 1 |\n\n- a\n  - nested';
    const md = renderCodexSessionMarkdown([
      hm({
        id: 'call_Q', type: 'tool_use', content: '',
        toolName: 'request_user_input_async',
        toolInput: { questions: [{ title: plan, options: ['Red'] }, { title: 'Second?', options: ['Y'] }] },
      }),
      hm({
        id: 'u1', type: 'user',
        content: '**Pick a plan** for Widget: | Option | Cost | | --- | --- | | Red | 1 | - a - nested → Red\nSecond? → Y',
      }),
    ], META);

    const quote = [
      '> **Pick a plan** for Widget:',
      '>',
      '> | Option | Cost |',
      '> | --- | --- |',
      '> | Red | 1 |',
      '>',
      '> - a',
      '>   - nested',
      '>',
      '> Second?',
    ].join('\n');
    expect(md).toContain(`## 👤 User · answered a question card\n\n${quote}\n\n☑️ Red | Y`);
  });

  it('uses the session name as the title when present', () => {
    const md = renderCodexSessionMarkdown([], { ...META, sessionName: 'My Codex Run' });
    expect(md).toContain('# My Codex Run');
    expect(md).toContain('**Messages**: 0');
  });

  it('escapes embedded code fences in tool output so they cannot break out', () => {
    const md = renderCodexSessionMarkdown([
      hm({
        id: 'call_1', type: 'tool_use', content: '',
        toolName: 'shell_command',
        toolInput: { command: 'cat doc.md' },
        toolResult: { success: true, output: 'text with ```fences``` inside' },
      }),
    ], META);

    expect(md).toContain('text with ```fences``` inside');
    expect(md).toMatch(/````+/);
  });
});
