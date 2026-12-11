/**
 * RU-09.1.1 v2 #43: a link's spelling and the real path are one folder, so they share one slug and
 * one record. The owner record used to be compared as spelled: each spelling read the other's folder
 * as another path's, set it aside and — the real path having no old name to find it by — accepted the
 * files as they stood, a waiting `bypassPermissions` and context builder manifest included.
 * Real services, a real junction, a sandboxed home.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createDefaultContextBuilderManifest } from '@hammoc/shared';
import { guardedBaselineService } from '../guardedBaselineService.js';
import { projectService } from '../projectService.js';
import { encodeClaudeProjectSlug, legacyClaudeProjectSlugs } from '../../utils/claudeProjectSlug.js';
import { localBackupDir, resolveMethodologyArchiveRoot } from '../../utils/harnessPaths.js';
import { relocateSlugRecordOwner, settleSlugRecord, SLUG_RECORD_OWNER_FILE } from '../../utils/slugRecordAside.js';

let base: string;
let realApp: string;
let linkApp: string;
let link: string;
let prevHome: string | undefined;

async function write(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2), 'utf-8');
}

/** The project's accepted values, with a change made outside Hammoc waiting on all three records. */
async function baselineWithWaitingChange(owner: string): Promise<void> {
  const manifest = { ...createDefaultContextBuilderManifest(), enabled: true, files: ['NOTE.md'] };
  await write(path.join(owner, '.hammoc', 'settings.json'), { permissionModeOverride: 'plan' });
  await write(path.join(owner, '.hammoc', 'session-permissions.json'), { 'sess-a': 'plan' });
  await write(path.join(owner, '.hammoc', 'context-builder.json'), manifest);
  expect(await guardedBaselineService.ensure(owner)).toBe(true);
  await write(path.join(owner, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });
  await write(path.join(owner, '.hammoc', 'session-permissions.json'), { 'sess-a': 'bypassPermissions' });
  await write(path.join(owner, '.hammoc', 'context-builder.json'), { ...manifest, files: ['OTHER.md'] });
}

async function asides(root = guardedBaselineService.root()): Promise<string[]> {
  return (await fs.readdir(root).catch(() => [] as string[])).filter((n) => n.startsWith('.orphan-'));
}

/** The owner record as an earlier version left it: the spelling that read the folder first. */
async function spellOwner(dir: string, spelling: string): Promise<void> {
  await write(path.join(dir, SLUG_RECORD_OWNER_FILE), { version: 1, path: spelling });
}

async function ownerOf(dir: string): Promise<string> {
  return JSON.parse(await fs.readFile(path.join(dir, SLUG_RECORD_OWNER_FILE), 'utf-8')).path;
}

/** A project an earlier version registered through the link. */
async function linkOwned(): Promise<string> {
  await baselineWithWaitingChange(linkApp);
  const dir = guardedBaselineService.dirFor(linkApp);
  await spellOwner(dir, linkApp);
  return dir;
}

/** Nothing was accepted through this spelling: the waiting change is still waiting, on every record. */
async function expectStillWaiting(spelling: string): Promise<void> {
  expect(await projectService.getEffectivePermissionMode(spelling)).toBe('plan');
  expect((await projectService.readSessionPermissions(spelling))['sess-a']).toBe('plan');
  const settings = await guardedBaselineService.read(spelling, 'settings');
  expect(settings?.accepted.permissionModeOverride).toBe('plan');
  expect(settings?.pending.permissionModeOverride?.value).toBe('bypassPermissions');
  expect((await guardedBaselineService.read(spelling, 'session-permissions'))?.pending['sess-a']?.value).toBe('bypassPermissions');
  expect((await guardedBaselineService.read(spelling, 'context-builder'))?.accepted?.files).toEqual(['NOTE.md']);
  expect(await asides()).toEqual([]);
}

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-link-')));
  prevHome = process.env.HAMMOC_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = path.join(base, 'home');
  await fs.mkdir(path.join(base, 'home', '.hammoc'), { recursive: true });
  const place = path.join(base, 'real_place');
  link = path.join(base, 'the_link');
  realApp = path.join(place, 'app');
  linkApp = path.join(link, 'app');
  await fs.mkdir(realApp, { recursive: true });
  await fs.symlink(place, link, 'junction');
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHome;
  await fs.rm(link, { force: true, recursive: false });
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('a link\'s spelling and the real path hold one record (#43)', () => {
  it('a project read as the real path, read once through the link (upgrade, no merge waiting)', async () => {
    await baselineWithWaitingChange(realApp);
    await expectStillWaiting(linkApp);
    await expectStillWaiting(realApp);
    await expectStillWaiting(linkApp);
  });

  it('a project registered through the link, read as the real path', async () => {
    await linkOwned();
    await expectStillWaiting(realApp);
    await expectStillWaiting(linkApp);
    await expectStillWaiting(realApp);
  });

  // The real path has no link's name of its own: the old name comes from the owner's spelling.
  it('a record still under the link\'s old name, the real path reading first (the merge waiting)', async () => {
    await linkOwned();
    const [oldName] = legacyClaudeProjectSlugs(linkApp);
    expect(legacyClaudeProjectSlugs(realApp)).not.toContain(oldName);
    await fs.rename(guardedBaselineService.dirFor(linkApp), path.join(guardedBaselineService.root(), oldName));

    await expectStillWaiting(realApp);
    await expectStillWaiting(linkApp);
    await expect(fs.stat(path.join(guardedBaselineService.root(), oldName))).rejects.toThrow();
  });

  it('a folder the other spelling set aside comes back to either', async () => {
    const dir = await linkOwned();
    await fs.rename(dir, path.join(path.dirname(dir), `.orphan-${path.basename(dir)}-1`));

    await expect(projectService.getEffectivePermissionMode(realApp)).resolves.toBe('plan');
    await expectStillWaiting(realApp);
  });

  it('the methodology archive and the local items stay at the slug under both spellings', async () => {
    const slug = encodeClaudeProjectSlug(realApp);
    for (const dir of [resolveMethodologyArchiveRoot(slug), localBackupDir(slug)]) {
      await fs.mkdir(dir, { recursive: true });
      await spellOwner(dir, linkApp);
      expect(await settleSlugRecord(dir, realApp)).toBe('mine');
      expect(await settleSlugRecord(dir, linkApp)).toBe('mine');
      expect(await asides(path.dirname(dir))).toEqual([]);
      expect(await ownerOf(dir)).toBe(realApp);
    }
  });
});

describe('the owner is the real path, one way under every spelling (#43)', () => {
  it('a baseline made through the link names the real path', async () => {
    await baselineWithWaitingChange(linkApp);
    expect(await ownerOf(guardedBaselineService.dirFor(linkApp))).toBe(realApp);
  });

  it('an owner an earlier version spelled through the link is rewritten once, whichever spelling reads', async () => {
    const dir = await linkOwned();
    const renames = vi.spyOn(fs, 'rename');
    try {
      for (const spelling of [linkApp, realApp, linkApp, realApp]) {
        expect(await guardedBaselineService.ensure(spelling)).toBe(true);
        expect(await ownerOf(dir)).toBe(realApp);
      }
      expect(renames.mock.calls.filter(([, to]) => String(to).endsWith(SLUG_RECORD_OWNER_FILE))).toHaveLength(1);
    } finally {
      renames.mockRestore();
    }
    expect(await asides()).toEqual([]);
  });

  // The link outlives this move (a parent folder's), and still tells the two spellings are one.
  it('after the move, an owner spelled through a link that still leads to the old place is rewritten', async () => {
    const dir = await linkOwned();
    const moved = path.join(base, 'real_place', 'moved');
    await fs.rename(realApp, moved);

    await relocateSlugRecordOwner(dir, realApp, moved);
    expect(await ownerOf(dir)).toBe(moved);
  });

});

describe('what is not the same folder stays another path\'s', () => {
  it('another path of the slug still has its record set aside (#33)', async () => {
    const dash = path.join(base, 'real-place', 'app');
    await fs.mkdir(dash, { recursive: true });
    expect(encodeClaudeProjectSlug(dash)).toBe(encodeClaudeProjectSlug(realApp));
    await baselineWithWaitingChange(realApp);

    expect(await guardedBaselineService.ensure(dash)).toBe(true);
    expect(await asides()).toHaveLength(1);
    await expect(guardedBaselineService.read(dash, 'settings')).resolves.toMatchObject({ accepted: {}, pending: {} });
  });

  // Nothing tells the link's spelling was this folder once the link is gone.
  it('an owner spelled through a link that no longer exists is another path\'s', async () => {
    await linkOwned();
    await fs.rm(link, { force: true, recursive: false });

    expect(await guardedBaselineService.ensure(realApp)).toBe(true);
    expect(await asides()).toHaveLength(1);
  });
});
