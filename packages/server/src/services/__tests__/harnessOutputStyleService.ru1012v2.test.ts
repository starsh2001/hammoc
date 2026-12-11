/**
 * RU-10.1.2 v2 verdict regressions for the output style writer (#16 #17). `apply` never starts
 * the engine; the SDK is mocked only so importing the service stays inert.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

import { harnessOutputStyleService } from '../harnessOutputStyleService.js';
import { harnessService } from '../harnessService.js';
import { projectService } from '../projectService.js';

const SLUG = 'proj';

describe('harnessOutputStyleService — RU-10.1.2 v2', () => {
  let tmpHome: string;
  let tmpProject: string;
  const userFile = () => path.join(tmpHome, 'settings.json');

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hos1012-user-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'hos1012-project-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  it('#17: an unreadable (UTF-16) settings file is never rewritten', async () => {
    const utf16 = Buffer.from('\uFEFF{ "model": "opus", "hooks": {} }', 'utf16le');
    await fs.writeFile(userFile(), utf16);
    await expect(
      harnessOutputStyleService.apply({ target: 'user', style: 'Concise' }, SLUG),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
    expect(Buffer.compare(await fs.readFile(userFile()), utf16)).toBe(0);
  });

  it('#16: a settings file another writer creates after the read is not overwritten', async () => {
    const realWrite = harnessService.write.bind(harnessService);
    vi.spyOn(harnessService, 'write').mockImplementation(async (ref, body, options) => {
      await fs.writeFile(userFile(), '{ "model": "opus" }');
      return realWrite(ref, body, options);
    });
    await expect(
      harnessOutputStyleService.apply({ target: 'user', style: 'Concise', expectedMtime: '' }, SLUG),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(userFile(), 'utf-8')).toBe('{ "model": "opus" }');
  });
});
