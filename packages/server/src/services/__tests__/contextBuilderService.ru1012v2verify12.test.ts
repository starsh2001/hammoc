/**
 * RU-10.1.2 v2 verify12 regression — 신규-CB: a person's answer to a manifest changed
 * outside Hammoc leaves the builder on only with its entry in a settings.json the engine
 * reads. With a `.claude/settings.json` the engine skips (a comment), such an answer is
 * refused BEFORE the manifest file or the guarded record is written — the waiting change
 * stays for another try once the file is rewritten, as a save is refused (verify11 #18).
 * Before the fix the answer was applied and then failed on the entry, leaving an "on"
 * builder with no entry.
 * Real files under temp dirs; the project via a mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { parse as parseJsonc } from 'jsonc-parser';
import { createDefaultContextBuilderManifest, isContextBuilderManagedCommand, HARNESS_ERRORS } from '@hammoc/shared';
import type { ContextBuilderManifest } from '@hammoc/shared';
import { normalizeEngineJsonFile } from '../harnessEngineJsonService.js';
import { contextBuilderService } from '../contextBuilderService.js';
import { projectService } from '../projectService.js';

const SLUG = 'slug';

describe('context builder external-change answer on a skipped settings.json — RU-10.1.2 v2 verify12 신규-CB', () => {
  let userRoot: string;
  let projectRoot: string;
  let engineRoot: string;
  let hammocHome: string;
  const projectSettings = () => path.join(projectRoot, '.claude', 'settings.json');
  const manifestFile = () => path.join(projectRoot, '.hammoc', 'context-builder.json');
  const manifest = (over: Partial<ContextBuilderManifest>): ContextBuilderManifest => ({
    ...createDefaultContextBuilderManifest(),
    ...over,
  });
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
  const rewriteSettings = async () => {
    const [skipped] = (await contextBuilderService.readManifest(SLUG)).engineSkipped ?? [];
    expect(skipped).toBeDefined();
    await normalizeEngineJsonFile({ target: skipped!.target, projectSlug: SLUG, expectedVersion: skipped!.version });
  };

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cbans-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cbans-project-'));
    engineRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cbans-engine-'));
    hammocHome = await fs.mkdtemp(path.join(os.tmpdir(), 'cbans-hammoc-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = path.join(engineRoot, '.claude.json');
    process.env.HAMMOC_HOME_OVERRIDE = hammocHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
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

  it('accepting a hand edit that turns the builder on is refused before anything is written', async () => {
    await contextBuilderService.writeManifest(SLUG, manifest({ enabled: false }));
    await fs.mkdir(path.dirname(projectSettings()), { recursive: true });
    await fs.writeFile(projectSettings(), '{\n  // shared settings\n  "model": "opus"\n}\n', 'utf-8');
    const handEdit = manifest({ enabled: true, files: ['a.md'] });
    const handEditText = JSON.stringify(handEdit);
    await fs.writeFile(manifestFile(), handEditText, 'utf-8');
    const settingsBefore = await fs.readFile(projectSettings(), 'utf-8');
    expect((await contextBuilderService.readManifest(SLUG)).externalChange?.manifest).toEqual(handEdit);

    await expect(contextBuilderService.resolveExternalChange(SLUG, 'accept', handEdit)).rejects.toMatchObject({
      code: HARNESS_ERRORS.HARNESS_ENGINE_UNREADABLE.code,
    });

    // Nothing applied: the accepted manifest is still off, the hand edit still waits,
    // the manifest file and settings.json are as they were.
    const after = await contextBuilderService.readManifest(SLUG);
    expect(after.manifest.enabled).toBe(false);
    expect(after.externalChange?.manifest).toEqual(handEdit);
    expect(await fs.readFile(manifestFile(), 'utf-8')).toBe(handEditText);
    expect(await fs.readFile(projectSettings(), 'utf-8')).toBe(settingsBefore);

    // Rewritten in the engine form, the same answer goes through and registers the entry.
    await rewriteSettings();
    const accepted = await contextBuilderService.resolveExternalChange(SLUG, 'accept', handEdit);
    expect(accepted.manifest.enabled).toBe(true);
    expect(accepted.externalChange).toBeUndefined();
    expect(accepted.entryRegistered).toBe(true);
    expect(await managedEntryCount()).toBe(1);
  });

  it('discarding while the accepted builder is on is refused the same way, then goes through', async () => {
    await contextBuilderService.writeManifest(SLUG, manifest({ enabled: true, files: ['a.md'] }));
    await addComment();
    const handEdit = manifest({ enabled: true, files: ['evil.md'] });
    const handEditText = JSON.stringify(handEdit);
    await fs.writeFile(manifestFile(), handEditText, 'utf-8');
    expect((await contextBuilderService.readManifest(SLUG)).externalChange?.manifest).toEqual(handEdit);

    await expect(contextBuilderService.resolveExternalChange(SLUG, 'discard', handEdit)).rejects.toMatchObject({
      code: HARNESS_ERRORS.HARNESS_ENGINE_UNREADABLE.code,
    });
    expect(await fs.readFile(manifestFile(), 'utf-8')).toBe(handEditText);
    expect((await contextBuilderService.readManifest(SLUG)).externalChange?.manifest).toEqual(handEdit);

    await rewriteSettings();
    const res = await contextBuilderService.resolveExternalChange(SLUG, 'discard', handEdit);
    expect(res.externalChange).toBeUndefined();
    expect(res.manifest.files).toEqual(['a.md']);
    expect(JSON.parse(await fs.readFile(manifestFile(), 'utf-8')).files).toEqual(['a.md']);
    expect(res.entryRegistered).toBe(true);
  });

  it('an answer that leaves the builder off is not held up by a skipped settings.json', async () => {
    await contextBuilderService.writeManifest(SLUG, manifest({ enabled: false }));
    await fs.mkdir(path.dirname(projectSettings()), { recursive: true });
    await fs.writeFile(projectSettings(), '{\n  // shared settings\n  "model": "opus"\n}\n', 'utf-8');
    const handEdit = manifest({ enabled: false, files: ['b.md'] });
    await fs.writeFile(manifestFile(), JSON.stringify(handEdit), 'utf-8');
    await contextBuilderService.readManifest(SLUG);

    const res = await contextBuilderService.resolveExternalChange(SLUG, 'accept', handEdit);
    expect(res.externalChange).toBeUndefined();
    expect(res.manifest).toEqual(handEdit);
  });
});
