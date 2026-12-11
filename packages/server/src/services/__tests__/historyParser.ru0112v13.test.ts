/**
 * RU-01.1.2 v2 verify13 신규-B — a reloaded model-switch notice says "1M" only when its model
 * runs at 1M for the session's engine. The id alone cannot say: with 1M off (a settings file or
 * the session's learned engine answer) Hammoc sends the bare `sonnet`, which by name reads as 1M.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { RawJSONLMessage } from '@hammoc/shared';
import { transformToHistoryMessages, judgeModelSwitch1M } from '../historyParser.js';
import { learnEngine1MDisabled, learnModel1MUnavailable } from '../../utils/engine1MContext.js';

const roots = vi.hoisted(() => ({ on: '', off: '' }));
const resolveOriginalPath = vi.hoisted(() => vi.fn(async (slug: string) => (slug === 'off-proj' ? roots.off : roots.on)));

vi.mock('../projectService.js', () => ({ projectService: { resolveOriginalPath } }));
vi.mock('../sessionService.js', () => ({
  sessionService: { getProjectDir: vi.fn((slug: string) => `/mock/projects/${slug}`) },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('sharp', () => ({ default: vi.fn() }));

const ENV = 'CLAUDE_CODE_DISABLE_1M_CONTEXT';
let tmp: string;
const saved = { env: process.env[ENV], configDir: process.env.CLAUDE_CONFIG_DIR };

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ru0112v13-'));
  roots.on = path.join(tmp, 'on');
  roots.off = path.join(tmp, 'off');
  fs.mkdirSync(path.join(roots.on, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(roots.off, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(roots.off, '.claude', 'settings.json'), JSON.stringify({ env: { [ENV]: '1' } }));
  fs.mkdirSync(path.join(tmp, 'config'));
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'config');
  delete process.env[ENV];
});

afterAll(() => {
  if (saved.env === undefined) delete process.env[ENV]; else process.env[ENV] = saved.env;
  if (saved.configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.configDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => resolveOriginalPath.mockClear());

/** The engine's three records of a switch to `model` (caveat · command · output), between two turns. */
const switchTo = (model: string): RawJSONLMessage[] => [
  { uuid: 'u1', type: 'user', message: { role: 'user', content: 'hello' }, timestamp: '2026-11-06T10:00:00Z' },
  { uuid: 'a1', parentUuid: 'u1', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] }, timestamp: '2026-11-06T10:00:01Z' },
  {
    uuid: 'caveat', parentUuid: 'a1', type: 'user', isMeta: true, timestamp: '2026-11-06T10:00:02Z',
    message: { role: 'user', content: '<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user.</local-command-caveat>' },
  },
  {
    uuid: 'cmd', parentUuid: 'caveat', type: 'user', timestamp: '2026-11-06T10:00:02Z',
    message: { role: 'user', content: `<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>${model}</command-args>` },
  },
  { uuid: 'u2', parentUuid: 'cmd', type: 'user', message: { role: 'user', content: 'next' }, timestamp: '2026-11-06T10:00:03Z' },
] as unknown as RawJSONLMessage[];

async function switchNotice(model: string, projectSlug: string, sessionId: string) {
  const out = transformToHistoryMessages(switchTo(model), projectSlug, sessionId);
  await judgeModelSwitch1M(out, projectSlug, sessionId);
  return out.find((m) => m.subtype === 'engine-notice')?.notice;
}

describe('verify13 신규-B the model-switch notice carries the engine\'s 1M judgment', () => {
  it('is not 1M when the project root the engine starts in turns 1M off', async () => {
    expect(await switchNotice('sonnet', 'off-proj', 's-off')).toEqual({ kind: 'model_switch', model: 'sonnet', oneM: false });
    expect(resolveOriginalPath).toHaveBeenCalledWith('off-proj');
  });

  it('is not 1M for a session whose engine answered "1M is off"', async () => {
    learnEngine1MDisabled('s-learned');
    expect(await switchNotice('sonnet', 'on-proj', 's-learned')).toMatchObject({ oneM: false });
  });

  // verify16 신규-A ②: the session's engine refused that full id at 1M and took it bare.
  it('is not 1M for a model the session learned has no 1M form — another model still is', async () => {
    learnModel1MUnavailable('s-model', 'claude-opus-5-5[1m]');
    expect(await switchNotice('claude-opus-5-5', 'on-proj', 's-model')).toMatchObject({ oneM: false });
    expect(await switchNotice('claude-opus-4-8', 'on-proj', 's-model')).toMatchObject({ oneM: true });
  });

  it('is 1M where 1M is on — a `[1m]` id and the natively-1M bare `haiku` alike', async () => {
    expect(await switchNotice('sonnet[1m]', 'on-proj', 's-on')).toMatchObject({ oneM: true });
    expect(await switchNotice('haiku', 'on-proj', 's-on')).toMatchObject({ oneM: true });
    expect(await switchNotice('claude-sonnet-4-6', 'on-proj', 's-on')).toMatchObject({ oneM: false });
  });

  it('does not look up the project root when there is no switch to mark', async () => {
    const out = transformToHistoryMessages(switchTo('sonnet').filter((m) => m.uuid !== 'cmd'), 'off-proj', 's-off');
    await judgeModelSwitch1M(out, 'off-proj', 's-off');
    expect(resolveOriginalPath).not.toHaveBeenCalled();
  });
});
