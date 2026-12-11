/**
 * Story 62.2 (AC 7, AC 10 ⑹, SM decision 4): a project moved with the bundled
 * agent-repo-move keeps its guarded baseline — values that matched before the move still
 * match (no "changed outside" notice caused by the move itself), and a hand edit that was
 * waiting before the move is still waiting after it (a move never accepts a change).
 * Real tool, real services, a sandboxed home.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createDefaultContextBuilderManifest } from '@hammoc/shared';
import { loadAgentRepoMove } from '../agentRepoMoveBundle.js';
import { guardedBaselineService } from '../guardedBaselineService.js';
import { projectService } from '../projectService.js';
import { contextBuilderService } from '../contextBuilderService.js';
import { realpathSync } from 'fs';
import { encodeClaudeProjectSlug, projectSlugKey } from '../../utils/claudeProjectSlug.js';
import { resolveMethodologyArchiveRoot } from '../../utils/harnessPaths.js';
import { getScriptRunnerRoot } from '../scriptRunner/paths.js';

let base: string;
let home: string;
let from: string;
let to: string;
let prevHome: string | undefined;

async function write(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf-8');
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-move-'));
  base = await fs.realpath(base);
  home = path.join(base, 'home');
  from = path.join(base, 'repos', 'App');
  to = path.join(base, 'moved', 'app');
  prevHome = process.env.HAMMOC_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = home;
  await fs.mkdir(path.join(home, '.hammoc'), { recursive: true });
  await write(path.join(from, 'README.txt'), 'hello');
  await write(path.join(from, 'NOTE.md'), 'MARKER-MOVED');
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHome;
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('guarded baseline × project move', () => {
  it('matches stay matched and waiting changes keep waiting', async () => {
    // Before the move: accepted values (adopted from the files), one hand edit waiting.
    await write(path.join(from, '.hammoc', 'settings.json'), { permissionModeOverride: 'default', pinned: true });
    await write(path.join(from, '.hammoc', 'session-permissions.json'), { 'sess-a': 'plan', 'sess-b': 'default' });
    await write(path.join(from, '.hammoc', 'context-builder.json'), { ...createDefaultContextBuilderManifest(), enabled: true, files: ['NOTE.md'] });
    expect(await guardedBaselineService.ensure(from)).toBe(true);
    await write(path.join(from, '.hammoc', 'session-permissions.json'), { 'sess-a': 'plan', 'sess-b': 'bypassPermissions' });
    expect((await projectService.readSessionPermissions(from))['sess-b']).toBe('default');

    const tool = await loadAgentRepoMove();
    // The tool journals the move in its home — the OS home Hammoc reads moves from to tell the
    // moved project's baseline from another path's (os.homedir() is the suite's sandbox).
    const plan = await tool.planMove({ from, to, home: os.homedir(), hammocHome: path.join(home, '.hammoc') });
    expect(plan.blocked).toBe(false);
    expect(plan.ops.some((o) => o.provider === 'hammoc' && o.kind === 'rename' && String(o.to).endsWith(path.join('guarded', path.basename(guardedBaselineService.dirFor(to)))))).toBe(true);
    await tool.applyMove(plan);

    expect(await guardedBaselineService.exists(from)).toBe(false);
    expect(await guardedBaselineService.exists(to)).toBe(true);

    // The move itself raises no notice: settings and manifest still match.
    expect(await projectService.getEffectivePermissionMode(to)).toBe('default');
    expect((await guardedBaselineService.read(to, 'settings'))?.pending).toEqual({});
    expect(await contextBuilderService.runSessionStartScript(to)).toContain('MARKER-MOVED');
    expect((await guardedBaselineService.read(to, 'context-builder'))?.pending).toBeNull();

    // The hand edit made before the move is still a waiting change, not accepted.
    const perms = await projectService.readSessionPermissions(to);
    expect(perms['sess-a']).toBe('plan');
    expect(perms['sess-b']).toBe('default');
    expect((await guardedBaselineService.read(to, 'session-permissions'))?.pending['sess-b']?.value).toBe('bypassPermissions');
  }, 30_000);

  // RU-09.1.1 v2 verify43 new-A (#38): the bundle names a destination whose slug is over 200
  // characters the engine's way (shortened). Hammoc used to look for its records under the whole
  // name — the baseline was "none" there, so the next read adopted the files as they are (a
  // waiting change accepted by the move alone), and the runner records and archive vanished.
  it('a move to a path whose name the engine shortens keeps the baseline and the records', async () => {
    const root = realpathSync.native(base);
    const src = path.join(root, 'repos', 'App');
    const dst = path.join(root, 'moved', 'd'.repeat(60), 'e'.repeat(60), 'f'.repeat(60), 'app');
    const dstSlug = encodeClaudeProjectSlug(dst);
    expect(dst.replace(/[^a-zA-Z0-9-]/g, '-').length).toBeGreaterThan(200);
    expect(dstSlug.length).toBeLessThanOrEqual(208);
    await write(path.join(src, 'NOTE.md'), 'MARKER-MOVED');
    await write(path.join(src, '.hammoc', 'settings.json'), { permissionModeOverride: 'default', pinned: true });
    await write(path.join(src, '.hammoc', 'session-permissions.json'), { 'sess-a': 'plan', 'sess-b': 'default' });
    await write(path.join(src, '.hammoc', 'context-builder.json'), { ...createDefaultContextBuilderManifest(), enabled: true, files: ['NOTE.md'] });
    expect(await guardedBaselineService.ensure(src)).toBe(true);
    await write(path.join(src, '.hammoc', 'session-permissions.json'), { 'sess-a': 'plan', 'sess-b': 'bypassPermissions' });
    const srcSlug = encodeClaudeProjectSlug(src);
    await write(path.join(getScriptRunnerRoot(), srcSlug, 'inst1', 'meta.json'), { state: 'paused' });
    await write(path.join(resolveMethodologyArchiveRoot(srcSlug), 'archived.md'), 'kept');

    const tool = await loadAgentRepoMove();
    const plan = await tool.planMove({ from: src, to: dst, home: os.homedir(), hammocHome: path.join(home, '.hammoc') });
    expect(plan.blocked).toBe(false);
    // The bundle's name for the destination is Hammoc's (#38 new-move).
    expect(plan.slug.to).toBe(dstSlug);
    const renames = plan.ops.filter((o) => o.provider === 'hammoc' && o.kind === 'rename');
    expect(renames.length).toBeGreaterThanOrEqual(3);
    for (const op of renames) expect(projectSlugKey(path.basename(String(op.to)))).toBe(projectSlugKey(dstSlug));
    await tool.applyMove(plan);

    expect(await guardedBaselineService.exists(dst)).toBe(true);
    expect(await projectService.getEffectivePermissionMode(dst)).toBe('default');
    expect((await guardedBaselineService.read(dst, 'settings'))?.pending).toEqual({});
    expect(await contextBuilderService.runSessionStartScript(dst)).toContain('MARKER-MOVED');
    // The change waiting before the move is still waiting — the move accepted nothing.
    const perms = await projectService.readSessionPermissions(dst);
    expect(perms['sess-b']).toBe('default');
    expect((await guardedBaselineService.read(dst, 'session-permissions'))?.pending['sess-b']?.value).toBe('bypassPermissions');
    // The runner records and the methodology archive are where Hammoc reads them.
    expect(realpathSync(path.join(getScriptRunnerRoot(), dstSlug, 'inst1', 'meta.json'))).toBeTruthy();
    expect(await fs.readFile(path.join(resolveMethodologyArchiveRoot(dstSlug), 'archived.md'), 'utf-8')).toBe('kept');
  }, 60_000);
});
