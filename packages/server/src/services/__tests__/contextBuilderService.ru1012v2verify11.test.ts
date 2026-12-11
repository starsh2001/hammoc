/**
 * RU-10.1.2 v2 verify11 regression — #18 (remaining branch): the context builder's
 * "SessionStart entry registered" is judged the engine's way. The engine skips a
 * `.claude/settings.json` with a comment or a trailing comma whole, so an entry
 * there runs in no Claude session — the read no longer reports it as registered and
 * lists the file as `engineSkipped` (the panel offers the rewrite). A strict file
 * reads as before, and turning the builder off still removes the entry.
 * Real files under temp dirs; the project via a mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { parse as parseJsonc } from 'jsonc-parser';
import { createDefaultContextBuilderManifest, isContextBuilderManagedCommand } from '@hammoc/shared';
import { normalizeEngineJsonFile } from '../harnessEngineJsonService.js';
import { contextBuilderService } from '../contextBuilderService.js';
import { projectService } from '../projectService.js';

const SLUG = 'slug';

describe('context builder "registered" — RU-10.1.2 v2 verify11 #18', () => {
  let userRoot: string;
  let projectRoot: string;
  let engineRoot: string;
  let hammocHome: string;
  const projectSettings = () => path.join(projectRoot, '.claude', 'settings.json');
  /** A hand edit the engine skips: a comment line put in after the opening brace. */
  const addComment = async () => {
    const text = await fs.readFile(projectSettings(), 'utf-8');
    await fs.writeFile(projectSettings(), text.replace('{', '{\n  // shared settings'), 'utf-8');
  };
  const managedEntryCount = async () => {
    const settings = parseJsonc(await fs.readFile(projectSettings(), 'utf-8')) as {
      hooks?: { SessionStart?: Array<{ hooks?: Array<{ command?: string }> }> };
    };
    return (settings.hooks?.SessionStart ?? [])
      .flatMap((group) => group.hooks ?? [])
      .filter((h) => typeof h.command === 'string' && isContextBuilderManagedCommand(h.command)).length;
  };

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cbreg-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cbreg-project-'));
    engineRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cbreg-engine-'));
    hammocHome = await fs.mkdtemp(path.join(os.tmpdir(), 'cbreg-hammoc-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(engineRoot, '.claude.json');
    process.env.HAMMOC_HOME_OVERRIDE = hammocHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
    await contextBuilderService.writeManifest(SLUG, { ...createDefaultContextBuilderManifest(), enabled: true });
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    delete process.env.HAMMOC_HOME_OVERRIDE;
    vi.restoreAllMocks();
    for (const dir of [userRoot, projectRoot, engineRoot, hammocHome]) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('a strict settings.json with the entry reads as registered, nothing skipped', async () => {
    const res = await contextBuilderService.readManifest(SLUG);
    expect(res.manifest.enabled).toBe(true);
    expect(res.entryRegistered).toBe(true);
    expect(res.engineSkipped).toBeUndefined();
  });

  it('a comment put in after registering: not registered, the file is listed as skipped', async () => {
    await addComment();
    const res = await contextBuilderService.readManifest(SLUG);
    expect(res.manifest.enabled).toBe(true);
    expect(res.entryRegistered).toBe(false);
    expect(res.engineSkipped).toEqual([
      expect.objectContaining({ target: 'project-settings', projectSlug: SLUG, absoluteFile: projectSettings() }),
    ]);
    // The entry is still in the file — only the engine does not read it.
    expect(await managedEntryCount()).toBe(1);
  });

  it('rewriting the file in the engine form makes the entry registered again', async () => {
    await addComment();
    const [skipped] = (await contextBuilderService.readManifest(SLUG)).engineSkipped ?? [];
    await normalizeEngineJsonFile({ target: skipped!.target, projectSlug: SLUG, expectedVersion: skipped!.version });
    const res = await contextBuilderService.readManifest(SLUG);
    expect(res.entryRegistered).toBe(true);
    expect(res.engineSkipped).toBeUndefined();
  });

  it('turning the builder off still removes the entry from a skipped file', async () => {
    await addComment();
    await contextBuilderService.disable(SLUG);
    expect(await managedEntryCount()).toBe(0);
    const res = await contextBuilderService.readManifest(SLUG);
    expect(res.manifest.enabled).toBe(false);
    expect(res.entryRegistered).toBe(false);
  });
});
