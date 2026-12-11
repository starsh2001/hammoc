/**
 * RU-01.1.2 v2 verify25 신규-A — a person message steered into a running background
 * follow-up (recorded as a non-notification `queued_command` attachment after the tool
 * result) opens its own flow: the reply to it stays unmarked, while the notification's
 * own tool call keeps the mark and a notification-carrying attachment still passes.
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
const ts = () => `2026-12-09T11:00:${String(clock++).padStart(2, '0')}Z`;

const user = (uuid: string, parentUuid: string | null, content: unknown) =>
  ({ uuid, parentUuid, type: 'user', message: { role: 'user', content }, timestamp: ts() });
const toolCall = (uuid: string, parentUuid: string) =>
  ({
    uuid, parentUuid, type: 'assistant', timestamp: ts(),
    message: { role: 'assistant', content: [{ type: 'tool_use', id: `t-${uuid}`, name: 'Read', input: { file_path: '/tmp/tasks/b1.output' } }] },
  });
const toolResult = (uuid: string, parentUuid: string, toolUuid: string) =>
  user(uuid, parentUuid, [{ type: 'tool_result', tool_use_id: `t-${toolUuid}`, content: '[exited with code 1]' }]);
const queued = (uuid: string, parentUuid: string, prompt: unknown) =>
  ({ uuid, parentUuid, type: 'attachment', timestamp: ts(), attachment: { type: 'queued_command', prompt } });
const reply = (uuid: string, parentUuid: string) =>
  ({ uuid, parentUuid, type: 'assistant', timestamp: ts(), message: { role: 'assistant', content: [{ type: 'text', text: 'Disk usage is at 41%.' }] } });

/** Background-flow mark of each assistant fragment, by its row id. */
function marks(rows: object[]): Record<string, boolean> {
  const out = transformToHistoryMessages(rows as unknown as RawJSONLMessage[]);
  const byId: Record<string, boolean> = {};
  for (const m of out) if (m.type === 'assistant' || m.type === 'tool_use') byId[m.id] = m.isBackgroundFlow === true;
  return byId;
}

describe('RU-01.1.2 v2 verify25 신규-A — steered person message inside a background flow', () => {
  it('leaves the reply to a person message steered into the follow-up unmarked', () => {
    const got = marks([
      user('n', null, NOTIFICATION),
      toolCall('a1', 'n'),
      toolResult('r1', 'a1', 'a1'),
      queued('q', 'r1', 'also check the disk space'),
      reply('a2', 'q'),
    ]);
    expect(got.a1).toBe(true);
    expect(got.a2).toBe(false);
  });

  it('reads a content-block prompt the same way as a string prompt', () => {
    const got = marks([
      user('n', null, NOTIFICATION),
      toolCall('a1', 'n'),
      toolResult('r1', 'a1', 'a1'),
      queued('q', 'r1', [{ type: 'text', text: 'also check the disk space' }]),
      reply('a2', 'q'),
    ]);
    expect(got.a2).toBe(false);
  });

  it('keeps marking the follow-up when the queued attachment is itself a notification', () => {
    const got = marks([
      user('n', null, NOTIFICATION),
      toolCall('a1', 'n'),
      toolResult('r1', 'a1', 'a1'),
      queued('q', 'r1', NOTIFICATION),
      reply('a2', 'q'),
    ]);
    expect(got.a2).toBe(true);
  });
});
