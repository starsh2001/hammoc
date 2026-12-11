/**
 * RU-10.2.2 v2 #30 (verify13 신규-C) — token attribution counts only the skills that reach
 * the context: a turned-off plugin's skill has no row and no exact count; turning it on
 * brings the row back. A project skill that shadows a plugin skill still counts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fsSync from 'node:fs';
import path from 'node:path';

const countTokensMock = vi.fn();
vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn(() => ({ messages: { countTokens: countTokensMock } })),
}));
vi.mock('../claudeMdService.js', () => ({ claudeMdService: { read: vi.fn() } }));
vi.mock('../harnessSkillService.js', () => ({ harnessSkillService: { listCards: vi.fn() } }));
vi.mock('../harnessPluginService.js', () => ({ harnessPluginService: { enabledResolver: vi.fn() } }));
vi.mock('../contextBuilderService.js', () => ({ contextBuilderService: { readManifest: vi.fn() } }));
vi.mock('../projectService.js', () => ({ projectService: { resolveOriginalPath: vi.fn() } }));

import { tokenCountService } from '../tokenCountService.js';
import { claudeMdService } from '../claudeMdService.js';
import { harnessSkillService } from '../harnessSkillService.js';
import { harnessPluginService } from '../harnessPluginService.js';
import { contextBuilderService } from '../contextBuilderService.js';

let tmp: string;
let enabled: Set<string>;

function skillDir(name: string, body: string): string {
  const dir = path.join(tmp, name);
  fsSync.mkdirSync(dir, { recursive: true });
  fsSync.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf8');
  return dir;
}

const skillPath = (name: string) => path.join(tmp, name, 'SKILL.md');

beforeEach(() => {
  tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), 'tok-ru1022v13-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmp);
  process.env.ANTHROPIC_API_KEY = 'test-key';
  countTokensMock.mockReset();
  countTokensMock.mockResolvedValue({ input_tokens: 9 });
  enabled = new Set();
  vi.mocked(claudeMdService.read).mockRejectedValue(Object.assign(new Error('nf'), { code: 'HARNESS_FILE_NOT_FOUND' }));
  vi.mocked(contextBuilderService.readManifest).mockRejectedValue(new Error('none'));
  vi.mocked(harnessPluginService.enabledResolver).mockImplementation(async () => (key: string) => enabled.has(key));
  const pluginOnly = skillDir('plug-skill', 'plugin skill body');
  const shadowProject = skillDir('proj-shadow', 'project skill body');
  const shadowPlugin = skillDir('plug-shadow', 'shadowed plugin body');
  vi.mocked(harnessSkillService.listCards).mockResolvedValue({
    cards: [
      { name: 'plugskill', activeScope: 'plugin', sources: [{ scope: 'plugin', pluginKey: 'off@m', absoluteRoot: pluginOnly }] },
      {
        name: 'shadow',
        activeScope: 'project',
        sources: [
          { scope: 'project', projectSlug: 'p', absoluteRoot: shadowProject },
          { scope: 'plugin', pluginKey: 'off@m', absoluteRoot: shadowPlugin },
        ],
      },
    ],
    malformed: [],
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.ANTHROPIC_API_KEY;
  fsSync.rmSync(tmp, { recursive: true, force: true });
});

describe("RU-10.2.2 v2 #30 — a turned-off plugin's skills are not attributed", () => {
  it('plugin off → no row for its skill; the shadowing project skill still counts', async () => {
    const items = await tokenCountService.listTokenAttribution('p');
    expect(items.filter((i) => i.kind === 'skill').map((i) => i.label)).toEqual(['skill: shadow']);
    expect(items.find((i) => i.label === 'skill: shadow')?.path).toBe(skillPath('proj-shadow'));
  });

  it('plugin off → exact count of its skill path fails', async () => {
    const res = await tokenCountService.exactCount('p', { kind: 'skill', path: skillPath('plug-skill') });
    expect(res.failed).toBe(true);
    expect(countTokensMock).not.toHaveBeenCalled();
  });

  it('plugin on → the row comes back and the exact count runs', async () => {
    enabled.add('off@m');
    const items = await tokenCountService.listTokenAttribution('p');
    expect(items.filter((i) => i.kind === 'skill').map((i) => i.label).sort()).toEqual(['skill: plugskill', 'skill: shadow']);
    const res = await tokenCountService.exactCount('p', { kind: 'skill', path: skillPath('plug-skill') });
    expect(res).toMatchObject({ tokens: 9 });
  });
});
