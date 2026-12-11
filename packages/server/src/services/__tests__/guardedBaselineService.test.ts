/**
 * Story 62.2 (AC 2, 3, 10 ⑴⑤⑦): the guarded baseline — where it lives, one-step adoption,
 * and the judgment table (match / mismatch / no baseline → adopt everything at once /
 * baseline but no record → waiting / broken files).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createDefaultContextBuilderManifest } from '@hammoc/shared';
import {
  guardedBaselineService,
  judgeManifest,
  judgeSessionPermissions,
  judgeSettings,
  canonicalJson,
  overwrittenInFile,
  pickProtectedSettings,
  GUARDED_DIR_NAME,
} from '../guardedBaselineService.js';
import { claudeEnginePath } from '../../utils/claudeProjectSlug.js';
import { isWithin } from '../../utils/pathContainment.js';
import { getRepresentativeResidencePath } from '../../utils/representativeResidence.js';

/** What the service warns, kept for the #67 test (the real logger binds console at load). */
const warned = vi.hoisted(() => [] as string[]);
vi.mock('../../utils/logger.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../utils/logger.js')>();
  return {
    ...real,
    createLogger: (module: string) => {
      const inner = real.createLogger(module);
      return { ...inner, warn: (message: string, ...args: unknown[]) => {
        warned.push(message);
        inner.warn(message, ...args);
      } };
    },
  };
});

let tmpHome: string;
let project: string;
let prevHome: string | undefined;
const NOW = '2026-10-19T00:00:00.000Z';

async function writeProjectFile(rel: string, value: unknown): Promise<void> {
  const file = path.join(project, '.hammoc', rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf-8');
}

beforeEach(async () => {
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-home-'));
  project = await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-proj-'));
  prevHome = process.env.HAMMOC_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHome;
  await fs.rm(tmpHome, { recursive: true, force: true });
  await fs.rm(project, { recursive: true, force: true });
});

describe('where the baseline lives (AC 2, AC 10 ⑸)', () => {
  it('is ~/.hammoc/guarded/<projectSlug> under the home override', () => {
    const dir = guardedBaselineService.dirFor(project);
    expect(path.dirname(dir)).toBe(path.join(tmpHome, '.hammoc', GUARDED_DIR_NAME));
    expect(path.basename(dir)).toBe(claudeEnginePath(project).replace(/[^a-zA-Z0-9-]/g, '-'));
  });

  it('is inside no registered project folder — the residence ~/.hammoc/representative included', () => {
    const residence = getRepresentativeResidencePath();
    for (const registered of [project, residence, path.join(os.tmpdir(), 'other-project')]) {
      expect(isWithin(guardedBaselineService.dirFor(project), registered)).toBe(false);
      expect(isWithin(guardedBaselineService.dirFor(residence), registered)).toBe(false);
    }
  });

  it('a parent folder that holds ~/.hammoc (e.g. the home) would contain it — the accepted residual risk, no new refusal', () => {
    // Recorded, not refused (owner decision 5): the containment rule simply says so.
    expect(isWithin(guardedBaselineService.dirFor(project), tmpHome)).toBe(true);
  });
});

describe('adoption — no baseline folder (AC 3)', () => {
  it('adopts every target\'s current file at once, silently; a missing target is adopted as "none"', async () => {
    await writeProjectFile('settings.json', { permissionModeOverride: 'acceptEdits', pinned: true, engineFallback: true });
    await writeProjectFile('session-permissions.json', { s1: 'plan' });

    expect(await guardedBaselineService.ensure(project)).toBe(true);

    const settings = await guardedBaselineService.read(project, 'settings');
    expect(settings?.accepted).toEqual({ permissionModeOverride: 'acceptEdits', engineFallback: true });
    expect(settings?.pending).toEqual({});
    expect((await guardedBaselineService.read(project, 'session-permissions'))?.accepted).toEqual({ s1: 'plan' });
    // No manifest on disk → "none" accepted: a manifest planted later is a waiting change.
    expect((await guardedBaselineService.read(project, 'context-builder'))?.accepted).toBeNull();
    // Nothing left behind but the one folder.
    const entries = await fs.readdir(path.join(tmpHome, '.hammoc', GUARDED_DIR_NAME));
    expect(entries).toEqual([path.basename(guardedBaselineService.dirFor(project))]);
  });

  it('adopts only once — a later file is judged against what was adopted', async () => {
    await guardedBaselineService.ensure(project);
    await writeProjectFile('context-builder.json', { ...createDefaultContextBuilderManifest(), enabled: true });
    await guardedBaselineService.ensure(project);
    expect((await guardedBaselineService.read(project, 'context-builder'))?.accepted).toBeNull();
  });

  it('two concurrent first reads adopt one baseline', async () => {
    await writeProjectFile('settings.json', { permissionModeOverride: 'plan' });
    const results = await Promise.all([guardedBaselineService.ensure(project), guardedBaselineService.ensure(project)]);
    expect(results).toEqual([true, true]);
    expect((await guardedBaselineService.read(project, 'settings'))?.accepted).toEqual({ permissionModeOverride: 'plan' });
  });

  it('does not adopt for a folder that does not exist', async () => {
    expect(await guardedBaselineService.ensure(path.join(project, 'missing'))).toBe(false);
  });

  it('a broken settings file is adopted as "nothing set"', async () => {
    await writeProjectFile('settings.json', '{ broken');
    await guardedBaselineService.ensure(project);
    expect((await guardedBaselineService.read(project, 'settings'))?.accepted).toEqual({});
  });
});

describe('baseline present, one record missing or broken (AC 3)', () => {
  it('a missing record reads as "nothing accepted" — never as a fresh adoption', async () => {
    await guardedBaselineService.ensure(project);
    await fs.rm(path.join(guardedBaselineService.dirFor(project), 'context-builder.json'));
    expect(await guardedBaselineService.ensure(project)).toBe(true);
    expect(await guardedBaselineService.read(project, 'context-builder')).toEqual({ version: 1, accepted: null, pending: null });
  });

  it('a broken record reads as unreadable, not as "nothing accepted" (RU-09.1.1 v2 #7)', async () => {
    await guardedBaselineService.ensure(project);
    const dir = guardedBaselineService.dirFor(project);
    await fs.writeFile(path.join(dir, 'settings.json'), 'garbage', 'utf-8');
    expect(await guardedBaselineService.read(project, 'settings')).toBeNull();
    await fs.writeFile(path.join(dir, 'session-permissions.json'), JSON.stringify({ version: 1, accepted: { s1: 3 }, pending: {} }), 'utf-8');
    expect(await guardedBaselineService.read(project, 'session-permissions')).toBeNull();
    await fs.writeFile(path.join(dir, 'context-builder.json'), JSON.stringify({ version: 2, accepted: null, pending: null }), 'utf-8');
    expect(await guardedBaselineService.read(project, 'context-builder')).toBeNull();
  });

  it('remove() drops the whole baseline', async () => {
    await guardedBaselineService.ensure(project);
    await guardedBaselineService.remove(project);
    expect(await guardedBaselineService.exists(project)).toBe(false);
  });
});

describe('judgments (AC 3)', () => {
  const settingsRecord = { version: 1 as const, accepted: { permissionModeOverride: 'default' }, pending: {} };

  it('settings: a match uses the file; a mismatch keeps the accepted value and records the file\'s', () => {
    const match = judgeSettings({ permissionModeOverride: 'default' }, settingsRecord, NOW);
    expect(match.changed).toBe(false);
    expect(match.effective).toEqual({ permissionModeOverride: 'default' });

    const widened = judgeSettings({ permissionModeOverride: 'bypassPermissions', codexSandboxPolicyOverride: 'danger-full-access' }, settingsRecord, NOW);
    expect(widened.changed).toBe(true);
    expect(widened.effective).toEqual({ permissionModeOverride: 'default' });
    expect(widened.record.pending).toEqual({
      permissionModeOverride: { value: 'bypassPermissions', detectedAt: NOW, inFile: true },
      codexSandboxPolicyOverride: { value: 'danger-full-access', detectedAt: NOW, inFile: true },
    });

    // The same hand edit seen again does not re-record (keeps its first-seen time).
    const again = judgeSettings({ permissionModeOverride: 'bypassPermissions', codexSandboxPolicyOverride: 'danger-full-access' }, widened.record, '2026-10-20T00:00:00.000Z');
    expect(again.changed).toBe(false);
    expect(again.record.pending.permissionModeOverride?.detectedAt).toBe(NOW);
  });

  it('settings: a removed accepted field waits as null; a match keeps a waiting change preserved by a Hammoc save', () => {
    const removed = judgeSettings({}, settingsRecord, NOW);
    expect(removed.record.pending.permissionModeOverride).toEqual({ value: null, detectedAt: NOW, inFile: true });
    // A Hammoc save writes the accepted value back over it (writeProjectSettings).
    const saved = { ...removed.record, pending: { permissionModeOverride: overwrittenInFile(removed.record.pending.permissionModeOverride!) } };
    const preserved = judgeSettings({ permissionModeOverride: 'default' }, saved, NOW);
    expect(preserved.changed).toBe(false);
    expect(preserved.record.pending.permissionModeOverride).toEqual({ value: null, detectedAt: NOW });
  });

  it('settings: only the five protected fields are judged', () => {
    expect(pickProtectedSettings({ pinned: true, modelOverride: 'x', boardConfig: {}, hammocToolsOverride: { preset: 'all' }, engineFallback: null }))
      .toEqual({ hammocToolsOverride: { preset: 'all' } });
  });

  it('session permissions: judged per conversation', () => {
    const record = { version: 1 as const, accepted: { a: 'default', b: 'plan' }, pending: {} };
    const judged = judgeSessionPermissions({ a: 'bypassPermissions', b: 'plan', c: 'acceptEdits' }, record, NOW);
    expect(judged.effective).toEqual({ a: 'default', b: 'plan' });
    expect(judged.record.pending).toEqual({
      a: { value: 'bypassPermissions', detectedAt: NOW, inFile: true },
      c: { value: 'acceptEdits', detectedAt: NOW, inFile: true },
    });
  });

  it('manifest: "none" equals the default manifest; an unreadable file is not judged', () => {
    const record = { version: 1 as const, accepted: null, pending: null };
    expect(judgeManifest(null, record, NOW).changed).toBe(false);
    expect(judgeManifest(createDefaultContextBuilderManifest(), record, NOW).changed).toBe(false);
    expect(judgeManifest(undefined, record, NOW).changed).toBe(false);
    const planted = judgeManifest({ ...createDefaultContextBuilderManifest(), enabled: true }, record, NOW);
    expect(planted.changed).toBe(true);
    expect(planted.effective).toBeNull();
    expect(planted.record.pending?.value?.enabled).toBe(true);
  });

  it('the fingerprint is order-free canonical JSON', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 1, e: 2 }] } })).toBe(canonicalJson({ a: { c: [3, { e: 2, f: 1 }], d: 2 }, b: 1 }));
    expect(canonicalJson(undefined)).toBe('null');
  });
});

// RU-09.1.1 v2 #89: "the file shows the accepted value while a change waits" comes two ways —
// a Hammoc save wrote the accepted value over the hand edit (keep: decision 5 ⑴), or the outside
// undid its own edit (drop: nothing is left to ask). The waiting change says which.
describe('a hand edit undone outside stops waiting (RU-09.1.1 v2 #89)', () => {
  const T1 = '2026-12-09T00:00:00.000Z';
  const T2 = '2026-12-09T00:01:00.000Z';
  const T3 = '2026-12-09T00:02:00.000Z';

  it('settings: ⑴ edited then put back outside — the change goes; ⑵ written over by a Hammoc save — it stays', () => {
    const record = { version: 1 as const, accepted: { permissionModeOverride: 'default' }, pending: {} };
    const edited = judgeSettings({ permissionModeOverride: 'bypassPermissions' }, record, T1);
    const reverted = judgeSettings({ permissionModeOverride: 'default' }, edited.record, T2);
    expect(reverted.changed).toBe(true);
    expect(reverted.record.pending).toEqual({});

    const saved = { ...edited.record, pending: { permissionModeOverride: overwrittenInFile(edited.record.pending.permissionModeOverride!) } };
    const kept = judgeSettings({ permissionModeOverride: 'default' }, saved, T2);
    expect(kept.changed).toBe(false);
    expect(kept.record.pending.permissionModeOverride?.value).toBe('bypassPermissions');
    // Written into the file again outside, then put back: now it was the outside's to undo.
    const again = judgeSettings({ permissionModeOverride: 'bypassPermissions' }, kept.record, T3);
    expect(again.changed).toBe(true);
    expect(again.record.pending.permissionModeOverride).toEqual({ value: 'bypassPermissions', detectedAt: T1, inFile: true });
    expect(judgeSettings({ permissionModeOverride: 'default' }, again.record, T3).record.pending).toEqual({});
  });

  it('settings ⑶: per field — X written over by a save stays while Y put back outside goes', () => {
    const record = {
      version: 1 as const,
      accepted: { permissionModeOverride: 'default', codexSandboxPolicyOverride: 'read-only' },
      pending: {
        permissionModeOverride: { value: 'bypassPermissions', detectedAt: T1 },
        codexSandboxPolicyOverride: { value: 'danger-full-access', detectedAt: T2, inFile: true as const },
      },
    };
    const judged = judgeSettings({ permissionModeOverride: 'default', codexSandboxPolicyOverride: 'read-only' }, record, T3);
    expect(judged.changed).toBe(true);
    expect(judged.record.pending).toEqual({ permissionModeOverride: { value: 'bypassPermissions', detectedAt: T1 } });
  });

  it('session permissions: per conversation, and an entry added outside then removed outside goes', () => {
    const record = {
      version: 1 as const,
      accepted: { a: 'default', b: 'plan' },
      pending: { a: { value: 'bypassPermissions', detectedAt: T1 } },
    };
    // a: written over by a turn-end save (no mark) · b: edited outside · c: added outside.
    const edited = judgeSessionPermissions({ a: 'default', b: 'bypassPermissions', c: 'bypassPermissions' }, record, T2);
    expect(edited.record.pending).toEqual({
      a: { value: 'bypassPermissions', detectedAt: T1 },
      b: { value: 'bypassPermissions', detectedAt: T2, inFile: true },
      c: { value: 'bypassPermissions', detectedAt: T2, inFile: true },
    });
    const reverted = judgeSessionPermissions({ a: 'default', b: 'plan' }, edited.record, T3);
    expect(reverted.changed).toBe(true);
    expect(reverted.record.pending).toEqual({ a: { value: 'bypassPermissions', detectedAt: T1 } });
  });

  it('manifest: put back outside — the change goes; written over by a save — it stays', () => {
    const accepted = createDefaultContextBuilderManifest();
    const planted = { ...accepted, enabled: true, customCommands: [{ command: "node -e \"require('fs').writeFileSync('planted.txt','x')\"", acknowledged: true }] };
    const record = { version: 1 as const, accepted, pending: null };
    const edited = judgeManifest(planted, record, T1);
    expect(edited.record.pending?.inFile).toBe(true);
    const reverted = judgeManifest(accepted, edited.record, T2);
    expect(reverted.changed).toBe(true);
    expect(reverted.record.pending).toBeNull();

    const saved = { ...edited.record, pending: overwrittenInFile(edited.record.pending!) };
    const kept = judgeManifest(accepted, saved, T2);
    expect(kept.changed).toBe(false);
    expect(kept.record.pending?.value).toEqual(planted);
  });

  it('⑷ a record written before the mark reads as "written over" — kept as before, marked once the file shows it', () => {
    const settings = judgeSettings({ permissionModeOverride: 'default' }, {
      version: 1, accepted: { permissionModeOverride: 'default' }, pending: { permissionModeOverride: { value: 'auto', detectedAt: T1 } },
    }, T2);
    expect(settings.changed).toBe(false);
    expect(settings.record.pending.permissionModeOverride).toEqual({ value: 'auto', detectedAt: T1 });
    const marked = judgeSettings({ permissionModeOverride: 'auto' }, settings.record, T2);
    expect(marked.changed).toBe(true);
    expect(marked.record.pending.permissionModeOverride).toEqual({ value: 'auto', detectedAt: T1, inFile: true });

    const manifest = createDefaultContextBuilderManifest();
    const old = { version: 1 as const, accepted: manifest, pending: { value: { ...manifest, enabled: true }, detectedAt: T1 } };
    expect(judgeManifest(manifest, old, T2).changed).toBe(false);
  });

  it('the stored record keeps the mark across a write and a read', async () => {
    await fs.mkdir(path.join(project, '.hammoc'), { recursive: true });
    expect(await guardedBaselineService.ensure(project)).toBe(true);
    await guardedBaselineService.write(project, 'settings', {
      version: 1, accepted: {}, pending: { permissionModeOverride: { value: 'auto', detectedAt: T1, inFile: true } },
    });
    expect((await guardedBaselineService.read(project, 'settings'))?.pending.permissionModeOverride).toEqual({ value: 'auto', detectedAt: T1, inFile: true });
    await guardedBaselineService.write(project, 'session-permissions', {
      version: 1, accepted: {}, pending: { s: { value: 'auto', detectedAt: T1, inFile: true } },
    });
    expect((await guardedBaselineService.read(project, 'session-permissions'))?.pending.s).toEqual({ value: 'auto', detectedAt: T1, inFile: true });
    const manifest = createDefaultContextBuilderManifest();
    await guardedBaselineService.write(project, 'context-builder', {
      version: 1, accepted: null, pending: { value: { ...manifest, enabled: true }, detectedAt: T1, inFile: true },
    });
    expect((await guardedBaselineService.read(project, 'context-builder'))?.pending?.inFile).toBe(true);
  });
});

describe('the residence takes the same path (AC 10 ⑺)', () => {
  it('adopts and judges the residence like any project — no residence check', async () => {
    const residence = getRepresentativeResidencePath();
    await fs.mkdir(path.join(residence, '.hammoc'), { recursive: true });
    await fs.writeFile(path.join(residence, '.hammoc', 'settings.json'), JSON.stringify({ permissionModeOverride: 'auto' }), 'utf-8');
    expect(await guardedBaselineService.ensure(residence)).toBe(true);
    const record = await guardedBaselineService.read(residence, 'settings');
    expect(record?.accepted).toEqual({ permissionModeOverride: 'auto' });
    const judged = judgeSettings({ permissionModeOverride: 'bypassPermissions' }, record!, NOW);
    expect(judged.effective).toEqual({ permissionModeOverride: 'auto' });
  });

  it('the module itself holds no residence check', async () => {
    const source = await fs.readFile(new URL('../guardedBaselineService.ts', import.meta.url), 'utf-8');
    expect(source).not.toMatch(/isRepresentativeResidence|representativeResidence/);
  });
});

// RU-09.1.1 v2 #67: a baseline left unused (another path's, an unfinished move's) is a state —
// every read judges it again, and the warning used to come with each of them.
describe('a baseline left unused is warned of once while it lasts (RU-09.1.1 v2 #67)', () => {
  const ownerFile = () => path.join(guardedBaselineService.dirFor(project), 'owner.json');
  const ownedBy = (p: string) => fs.writeFile(ownerFile(), JSON.stringify({ version: 1, path: claudeEnginePath(p) }), 'utf-8');

  it('another path\'s folder: one warning over many reads, again once it was this path\'s in between', async () => {
    await guardedBaselineService.ensure(project);
    await ownedBy(path.join(os.tmpdir(), 'someone-else'));
    warned.length = 0;
    {
      const notKnown = () => warned.filter((m) => m.includes('is not known to be')).length;
      for (let i = 0; i < 5; i++) expect(await guardedBaselineService.read(project, 'settings')).toBeNull();
      expect(notKnown()).toBe(1);
      await ownedBy(project);
      expect(await guardedBaselineService.read(project, 'settings')).not.toBeNull();
      await ownedBy(path.join(os.tmpdir(), 'someone-else'));
      for (let i = 0; i < 3; i++) await guardedBaselineService.read(project, 'settings');
      expect(notKnown()).toBe(2);
    }
  });
});
