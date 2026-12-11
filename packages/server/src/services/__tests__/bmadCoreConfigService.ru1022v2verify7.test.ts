/**
 * RU-10.2.2 v2 verify7 regression #26 — a core-config.yaml that cannot be read as a config
 * (malformed YAML, or a top level that is not a mapping) is reported by the editor read as
 * `parseError` instead of looking like a file with no keys, and a key patch on it is refused as
 * HARNESS_PARSE_ERROR (422) rather than an uncoded write error (500).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { bmadCoreConfigService } from '../bmadCoreConfigService.js';
import { projectService } from '../projectService.js';

const BROKEN: Array<[string, string, number | undefined]> = [
  ['an unclosed flow list', 'devStoryLocation: docs/stories\nbad: [unclosed\n', 3],
  ['a merge conflict marker', 'devStoryLocation: docs/stories\n<<<<<<< HEAD\nslashPrefix: A\n=======\nslashPrefix: B\n>>>>>>> other\n', undefined],
  ['broken indentation', 'qa:\n  qaLocation: docs/qa\n   prdFile: x\n', undefined],
  ['a duplicate key', 'slashPrefix: A\nslashPrefix: B\n', 2],
  ['tab indentation', 'qa:\n\tqaLocation: docs/qa\n', undefined],
];
const NOT_A_MAP: Array<[string, string]> = [
  ['a top-level list', '- devStoryLocation: docs/stories\n- slashPrefix: BMad\n'],
  ['a key line missing its colon (a scalar)', 'devStoryLocation docs/stories\n'],
];
const NO_KEYS: Array<[string, string]> = [
  ['an empty file', ''],
  ['a comment-only file', '# BMad core config\n# nothing yet\n'],
];

describe('RU-10.2.2 v2 verify7 #26 — core-config that is not a config', () => {
  let tmpProject: string;
  let configPath: string;

  beforeEach(async () => {
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'bmadcfg-ru1022v7-'));
    await fs.mkdir(path.join(tmpProject, '.bmad-core'), { recursive: true });
    configPath = path.join(tmpProject, '.bmad-core', 'core-config.yaml');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  for (const [label, content, line] of BROKEN) {
    it(`${label}: the read carries parseError (raw text kept), a key patch is 422 and the file is untouched`, async () => {
      await fs.writeFile(configPath, content, 'utf-8');
      const view = await bmadCoreConfigService.readView('p');
      expect(view.content).toBe(content);
      expect(view.knownKeys).toEqual({});
      expect(view.unknownKeys).toEqual({});
      expect(view.parseError?.message).toMatch(/^failed to parse core-config\.yaml: /);
      expect(view.parseError?.message).not.toContain('\n');
      if (line !== undefined) expect(view.parseError?.line).toBe(line);
      await expect(
        bmadCoreConfigService.patchKey('p', [{ path: ['slashPrefix'], value: 'X' }]),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
      expect(await fs.readFile(configPath, 'utf-8')).toBe(content);
    });
  }

  for (const [label, content] of NOT_A_MAP) {
    it(`${label}: parses but is not a mapping — parseError on read, 422 (not 500) on a key patch`, async () => {
      await fs.writeFile(configPath, content, 'utf-8');
      const view = await bmadCoreConfigService.readView('p');
      expect(view.knownKeys).toEqual({});
      expect(view.parseError?.message).toMatch(/not a key: value mapping/);
      await expect(
        bmadCoreConfigService.patchKey('p', [{ path: ['devStoryLocation'], value: 'docs/x' }]),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
      expect(await fs.readFile(configPath, 'utf-8')).toBe(content);
    });
  }

  for (const [label, content] of NO_KEYS) {
    it(`${label}: a valid config with no keys — no parseError, and a key patch writes the key`, async () => {
      await fs.writeFile(configPath, content, 'utf-8');
      const view = await bmadCoreConfigService.readView('p');
      expect(view).not.toHaveProperty('parseError');
      expect(view.knownKeys).toEqual({});
      await bmadCoreConfigService.patchKey('p', [{ path: ['slashPrefix'], value: 'X' }]);
      expect((await bmadCoreConfigService.readView('p')).knownKeys).toEqual({ slashPrefix: 'X' });
    });
  }

  it('a normal config: no parseError', async () => {
    await fs.writeFile(configPath, 'devStoryLocation: docs/stories\ncustom: 1\n', 'utf-8');
    const view = await bmadCoreConfigService.readView('p');
    expect(view).not.toHaveProperty('parseError');
    expect(view.knownKeys).toEqual({ devStoryLocation: 'docs/stories' });
    expect(view.unknownKeys).toEqual({ custom: 1 });
  });
});
