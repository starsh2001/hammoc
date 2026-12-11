/**
 * RU-10.2.2 v2 verify14 신규-A — a skill card whose leading source is a turned-off plugin
 * still counts through a later enabled plugin source of the same skill name (the same
 * plugin installed from two marketplaces with only one turned on). A card whose plugin
 * sources are all off has no row.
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
  tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), 'tok-ru1022v14-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmp);
  process.env.ANTHROPIC_API_KEY = 'test-key';
  countTokensMock.mockReset();
  countTokensMock.mockResolvedValue({ input_tokens: 7 });
  enabled = new Set();
  vi.mocked(claudeMdService.read).mockRejectedValue(Object.assign(new Error('nf'), { code: 'HARNESS_FILE_NOT_FOUND' }));
  vi.mocked(contextBuilderService.readManifest).mockRejectedValue(new Error('none'));
  vi.mocked(harnessPluginService.enabledResolver).mockImplementation(async () => (key: string) => enabled.has(key));
  const fromA = skillDir('foo-a-review', 'review skill (market a)');
  const fromB = skillDir('foo-b-review', 'review skill (market b)');
  vi.mocked(harnessSkillService.listCards).mockResolvedValue({
    cards: [
      {
        name: 'review',
        activeScope: 'plugin',
        sources: [
          { scope: 'plugin', pluginKey: 'foo@a', absoluteRoot: fromA },
          { scope: 'plugin', pluginKey: 'foo@b', absoluteRoot: fromB },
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

describe('RU-10.2.2 v2 verify14 신규-A — the first loaded source of a card is counted', () => {
  it('[off plugin, on plugin] → one row from the enabled source', async () => {
    enabled.add('foo@b');
    const items = await tokenCountService.listTokenAttribution('p');
    const skills = items.filter((i) => i.kind === 'skill');
    expect(skills.map((i) => i.label)).toEqual(['skill: review']);
    expect(skills[0].path).toBe(skillPath('foo-b-review'));
  });

  it('[off plugin, on plugin] → exact count of the enabled source succeeds; the off one fails', async () => {
    enabled.add('foo@b');
    const ok = await tokenCountService.exactCount('p', { kind: 'skill', path: skillPath('foo-b-review') });
    expect(ok).toMatchObject({ tokens: 7 });
    const off = await tokenCountService.exactCount('p', { kind: 'skill', path: skillPath('foo-a-review') });
    expect(off.failed).toBe(true);
  });

  it('[off plugin, off plugin] → no row', async () => {
    const items = await tokenCountService.listTokenAttribution('p');
    expect(items.filter((i) => i.kind === 'skill')).toEqual([]);
  });

  it('[on plugin, on plugin] → only the leading source is counted', async () => {
    enabled.add('foo@a');
    enabled.add('foo@b');
    const items = await tokenCountService.listTokenAttribution('p');
    const skills = items.filter((i) => i.kind === 'skill');
    expect(skills).toHaveLength(1);
    expect(skills[0].path).toBe(skillPath('foo-a-review'));
  });
});
