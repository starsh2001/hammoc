/**
 * RU-11.3 v2 #22 — the hard block tells whether the blocked file's `*.local.*`
 * sibling is already on disk, so the dialog says "a new file is created" only
 * when it is not.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fsSync from 'node:fs';
import path from 'node:path';
import { assertNoSecretOnShared } from '../assertNoSecretOnShared.js';
import { harnessShareScopeService } from '../../services/harnessShareScopeService.js';
import { projectService } from '../../services/projectService.js';

let root: string;

beforeEach(() => {
  root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'secret-sibling-'));
  fsSync.mkdirSync(path.join(root, '.claude'));
  vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(root);
  vi.spyOn(harnessShareScopeService, 'evaluate').mockResolvedValue({
    mode: 'A',
    cards: { '.claude/settings.json': 'shared' },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fsSync.rmSync(root, { recursive: true, force: true });
});

const block = () =>
  assertNoSecretOnShared({
    scope: 'project',
    projectSlug: 'slug',
    relativePath: '.claude/settings.json',
    secretDetected: true,
  });

describe('RU-11.3 v2 #22 — localSiblingExists on the hard block', () => {
  it('false when settings.local.json is not there', async () => {
    await expect(block()).rejects.toMatchObject({ code: 'HARNESS_SECRET_ON_SHARED', localSiblingExists: false });
  });

  it('true when settings.local.json already exists', async () => {
    fsSync.writeFileSync(path.join(root, '.claude', 'settings.local.json'), '{}');
    await expect(block()).rejects.toMatchObject({ code: 'HARNESS_SECRET_ON_SHARED', localSiblingExists: true });
  });

  it('left out when the project cannot be resolved', async () => {
    vi.mocked(projectService.resolveOriginalPath).mockRejectedValueOnce(new Error('unknown project'));
    const err = await block().catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'HARNESS_SECRET_ON_SHARED' });
    expect(err).not.toHaveProperty('localSiblingExists');
  });
});
