/**
 * RU-01.1.2 v2 verify24 신규-A (verdict #18) — the background-flow mark survives the
 * engine's own tool-result rows: a follow-up that uses a tool after a completion
 * notification keeps the mark on the reply after the tool, while a human turn (even one
 * that absorbed a queued notification) stays unmarked.
 */
import { describe, it, expect, vi } from 'vitest';
import type { RawJSONLMessage } from '@hammoc/shared';
import { transformToHistoryMessages } from '../historyParser.js';

vi.mock('fs/promises');
vi.mock('fs', () => ({ existsSync: vi.fn(), createReadStream: vi.fn() }));
vi.mock('../sessionService.js', () => ({
  sessionService: { getProjectDir: vi.fn((slug: string) => `/mock/projects/${slug}`) },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('sharp', () => ({ default: vi.fn() }));

const NOTIFICATION =
  '<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_bg</tool-use-id>\n' +
  '<output-file>/tmp/tasks/b1.output</output-file>\n<status>failed</status>\n' +
  '<summary>Background command "sleep 602" failed with exit code 1</summary>\n</task-notification>';

let clock = 0;
const ts = () => `2026-12-09T10:00:${String(clock++).padStart(2, '0')}Z`;

const user = (uuid: string, parentUuid: string | null, content: unknown, extra: object = {}) =>
  ({ uuid, parentUuid, type: 'user', message: { role: 'user', content }, timestamp: ts(), ...extra });
const toolCall = (uuid: string, parentUuid: string) =>
  ({
    uuid, parentUuid, type: 'assistant', timestamp: ts(),
    message: { role: 'assistant', content: [{ type: 'tool_use', id: `t-${uuid}`, name: 'Read', input: { file_path: '/tmp/tasks/b1.output' } }] },
  });
const toolResult = (uuid: string, parentUuid: string, toolUuid: string, extraBlocks: unknown[] = []) =>
  user(uuid, parentUuid, [{ type: 'tool_result', tool_use_id: `t-${toolUuid}`, content: '[exited with code 1]' }, ...extraBlocks]);
const reply = (uuid: string, parentUuid: string) =>
  ({ uuid, parentUuid, type: 'assistant', timestamp: ts(), message: { role: 'assistant', content: [{ type: 'text', text: 'The command exited with code 1.' }] } });

/** Background-flow mark of each assistant fragment, by its row id. */
function marks(rows: object[]): Record<string, boolean> {
  const out = transformToHistoryMessages(rows as unknown as RawJSONLMessage[]);
  const byId: Record<string, boolean> = {};
  for (const m of out) if (m.type === 'assistant' || m.type === 'tool_use') byId[m.id] = m.isBackgroundFlow === true;
  return byId;
}

describe('RU-01.1.2 v2 verify24 신규-A — background flow through tool results', () => {
  it('marks the reply after a tool call that follows a completion notification', () => {
    const got = marks([
      user('n', null, NOTIFICATION),
      toolCall('a1', 'n'),
      toolResult('r1', 'a1', 'a1'),
      reply('a2', 'r1'),
    ]);
    expect(got.a1).toBe(true);
    expect(got.a2).toBe(true);
  });

  it('passes through an engine meta row on the way up', () => {
    const got = marks([
      user('n', null, NOTIFICATION),
      user('meta', 'n', [{ type: 'text', text: 'Base directory for this skill: …' }], { isMeta: true }),
      reply('a1', 'meta'),
    ]);
    expect(got.a1).toBe(true);
  });

  it('leaves a human turn that absorbed a queued notification unmarked', () => {
    const got = marks([
      user('p', null, 'run the build'),
      toolCall('a1', 'p'),
      toolResult('r1', 'a1', 'a1'),
      {
        uuid: 'q', parentUuid: 'r1', type: 'attachment', timestamp: ts(),
        attachment: { type: 'queued_command', prompt: NOTIFICATION },
      },
      reply('a2', 'q'),
    ]);
    expect(got.a1).toBe(false);
    expect(got.a2).toBe(false);
  });

  it('leaves a plain human turn with a tool call unmarked', () => {
    const got = marks([
      user('p', null, 'read the log'),
      toolCall('a1', 'p'),
      toolResult('r1', 'a1', 'a1'),
      reply('a2', 'r1'),
    ]);
    expect(got.a1).toBe(false);
    expect(got.a2).toBe(false);
  });

  it('stops at a tool result that carries a person input steered in mid-flow', () => {
    const got = marks([
      user('n', null, NOTIFICATION),
      toolCall('a1', 'n'),
      toolResult('r1', 'a1', 'a1', [{ type: 'text', text: 'also check the disk space' }]),
      reply('a2', 'r1'),
    ]);
    expect(got.a1).toBe(true);
    expect(got.a2).toBe(false);
  });
});
