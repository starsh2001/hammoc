/**
 * RU-11.3 v2 verify11 #38 — the "excluded" secrets policy keeps every line
 * ending. It used to split on `\r?\n` and re-join with `\n`, so a CRLF file
 * left the export as LF even with no secret in it, and the import preview
 * called the same file `overwrite` (byte comparison) — a Windows project's
 * commands, agents, skills and CLAUDE.md all looked changed.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { applyPolicyToText } from '../../utils/applySecretsPolicy.js';
import { harnessBundleService } from '../harnessBundleService.js';
import { projectService } from '../projectService.js';
import { harnessPluginService } from '../harnessPluginService.js';

const SECRET = 'Bearer abc123def456ghi789jkl012mno345pqr';

function excluded(text: string) {
  return applyPolicyToText({ policy: 'excluded', domain: 'agent', cardName: 'qa', text });
}

describe('#38 — "excluded" keeps line endings', () => {
  it('a CRLF text without secrets comes back byte-for-byte', () => {
    const text = '---\r\nname: qa\r\n---\r\nBody line.\r\n';
    expect(excluded(text)).toEqual({ text, removedCount: 0, replacedCount: 0 });
  });

  it('mixed endings without secrets come back byte-for-byte', () => {
    const text = 'a\r\nb\nc\r\nd';
    expect(excluded(text).text).toBe(text);
  });

  it('only the secret line changes; its own and the other endings stay', () => {
    const r = excluded(`first\r\nuse ${SECRET}\r\nlast\n`);
    expect(r.removedCount).toBe(1);
    expect(r.text).toBe('first\r\n<< SECRET REMOVED >>\r\nlast\n');
  });
});

describe('#38 — bundle round-trip into the same project', () => {
  let tmpHome: string;
  let project: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ru113v11-home-'));
    project = await fs.mkdtemp(path.join(os.tmpdir(), 'ru113v11-proj-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(project);
    vi.spyOn(harnessPluginService, 'listCards').mockResolvedValue({
      cards: [],
      enabledPluginsFormat: 'object',
      settingsMtime: '',
    });
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(project, { recursive: true, force: true });
  });

  it('CRLF command and CLAUDE.md exported with the default policy preview as `same`', async () => {
    await fs.mkdir(path.join(project, '.claude', 'commands'), { recursive: true });
    await fs.writeFile(path.join(project, '.claude', 'commands', 'greet.md'), '---\r\n---\r\nGreet the user.\r\n');
    await fs.writeFile(path.join(project, 'CLAUDE.md'), '# Memory\r\nNo secrets.\r\n');

    const exp = await harnessBundleService.export({
      projectSlug: 'p',
      includes: ['claude-md', 'commands'],
      secretsPolicy: 'excluded',
    });
    const res = await harnessBundleService.import({ projectSlug: 'p', zipBuffer: exp.zipBuffer, dryRun: true });

    expect(res.preview.items.length).toBeGreaterThanOrEqual(2);
    for (const item of res.preview.items) expect(item.status, `${item.domain}:${item.identity}`).toBe('same');
  });
});
