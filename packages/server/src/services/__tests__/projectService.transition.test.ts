/**
 * Story 43.5: methodology transition + archive (isolation) tests.
 *
 * These exercise the archive/move/restore primitives, the transition preview,
 * the transition orchestration, and the CLAUDE.md managed-section helper against
 * a REAL filesystem (temp dirs + HAMMOC_HOME_OVERRIDE) — not fs mocks. The AC5
 * data-loss-0 round trip in particular MUST use real moves to be meaningful, so
 * this file is separate from projectService.test.ts (which mocks fs globally).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { projectService } from '../projectService.js';
import type { ProjectInfo } from '@hammoc/shared';

const SLUG = 'transition-test-slug';

let tmpRoot: string;
let projectDir: string;
let homeOverride: string;

/** Absolute archive dir for a methodology under the overridden ~/.hammoc. */
function archiveDir(methodology: string): string {
  return path.join(homeOverride, '.hammoc', 'methodology-archive', SLUG, methodology);
}

/** A ProjectInfo for parseSessionsIndex spies (only originalPath/slug matter here). */
function mockInfo(): ProjectInfo {
  return {
    originalPath: projectDir,
    projectSlug: SLUG,
    sessionCount: 0,
    lastModified: new Date(0).toISOString(),
    methodology: 'bmad',
    isBmadProject: true,
  };
}

async function seedBmadProject(): Promise<void> {
  await fs.mkdir(path.join(projectDir, '.bmad-core', 'tasks'), { recursive: true });
  await fs.writeFile(
    path.join(projectDir, '.bmad-core', 'core-config.yaml'),
    'markdownExploder: true\nslashPrefix: BMad\n',
    'utf-8',
  );
  await fs.writeFile(
    path.join(projectDir, '.bmad-core', 'tasks', 'create-doc.md'),
    '# Create Doc\n\nSome task body.\n',
    'utf-8',
  );
  // Nested slash-command subtree the methodology owns beyond its marker.
  await fs.mkdir(path.join(projectDir, '.claude', 'commands', 'BMad'), { recursive: true });
  await fs.writeFile(
    path.join(projectDir, '.claude', 'commands', 'BMad', 'dev.md'),
    '# dev command\n',
    'utf-8',
  );
  // Shared doc that must default to keep.
  await fs.mkdir(path.join(projectDir, 'docs'), { recursive: true });
  await fs.writeFile(path.join(projectDir, 'docs', 'prd.md'), '# PRD\n', 'utf-8');
}

/**
 * A skill-based methodology project (grovespec): marker dir + one owned skill
 * subtree matching the registry glob (`.claude/skills/grovespec-*`) + one
 * unrelated neighbor skill that must never be classified as methodology-owned.
 */
async function seedGrovespecProject(): Promise<void> {
  await fs.mkdir(path.join(projectDir, '.grovespec'), { recursive: true });
  await fs.writeFile(path.join(projectDir, '.grovespec', 'tree.yaml'), 'root: {}\n', 'utf-8');
  await fs.mkdir(path.join(projectDir, '.claude', 'skills', 'grovespec-planner'), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(projectDir, '.claude', 'skills', 'grovespec-planner', 'SKILL.md'),
    '# planner\n',
    'utf-8',
  );
  await fs.mkdir(path.join(projectDir, '.claude', 'skills', 'my-own-skill'), { recursive: true });
  await fs.writeFile(
    path.join(projectDir, '.claude', 'skills', 'my-own-skill', 'SKILL.md'),
    '# mine\n',
    'utf-8',
  );
}

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-transition-'));
  projectDir = path.join(tmpRoot, 'project');
  homeOverride = path.join(tmpRoot, 'home');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.mkdir(homeOverride, { recursive: true });
  process.env.HAMMOC_HOME_OVERRIDE = homeOverride;
});

afterEach(async () => {
  delete process.env.HAMMOC_HOME_OVERRIDE;
  vi.restoreAllMocks();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('archivePathsForMethodology', () => {
  it('moves existing paths into the archive and returns the moved list', async () => {
    await seedBmadProject();
    const moved = await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', [
      '.bmad-core',
      '.claude/commands/BMad',
    ]);
    expect(moved).toEqual(['.bmad-core', '.claude/commands/BMad']);
    // Gone from the project...
    await expect(fs.access(path.join(projectDir, '.bmad-core'))).rejects.toThrow();
    // ...present in the archive.
    await expect(
      fs.access(path.join(archiveDir('bmad'), '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
  });

  it('skips non-existent paths (idempotent) — not included in the moved list', async () => {
    await seedBmadProject();
    const moved = await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', [
      '.bmad-core',
      '.does-not-exist',
    ]);
    expect(moved).toEqual(['.bmad-core']);
  });

  it('rejects a path that escapes the project root (containment guard)', async () => {
    await seedBmadProject();
    await expect(
      projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['../escape']),
    ).rejects.toMatchObject({ code: 'ARCHIVE_MOVE_FAILED' });
  });

  it('rejects the project root itself — "" and "." must never move the whole project', async () => {
    await seedBmadProject();
    for (const rel of ['', '.']) {
      await expect(
        projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', [rel]),
      ).rejects.toMatchObject({ code: 'ARCHIVE_MOVE_FAILED' });
    }
    // Nothing moved — the project is intact.
    await expect(
      fs.access(path.join(projectDir, '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
  });

  it('a rejected batch is side-effect free — it does not rotate the existing archive', async () => {
    await seedBmadProject();
    // Seed a canonical archive, then recreate the marker so a colliding path exists.
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    await fs.mkdir(path.join(projectDir, '.bmad-core'), { recursive: true });
    // Batch mixes a colliding valid path with an escaping one: the guard must
    // fire BEFORE the collision rotation, leaving the canonical archive in place.
    await expect(
      projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', [
        '.bmad-core',
        '../escape',
      ]),
    ).rejects.toMatchObject({ code: 'ARCHIVE_MOVE_FAILED' });
    const siblings = await fs.readdir(path.dirname(archiveDir('bmad')));
    expect(siblings.filter((n) => n.startsWith('bmad.bak-'))).toEqual([]);
    await expect(
      fs.access(path.join(archiveDir('bmad'), '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
  });

  it('re-archiving over a colliding previous archive rotates it aside (switch → fresh install → switch)', async () => {
    // Leg 1: archive the original marker.
    await seedBmadProject();
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    // Fresh install recreates the marker with NEW content (install menu path).
    await fs.mkdir(path.join(projectDir, '.bmad-core'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.bmad-core', 'core-config.yaml'),
      'freshInstall: true\n',
      'utf-8',
    );

    // Leg 2: archiving again must NOT hard-fail on the existing archive — the
    // previous snapshot is rotated aside and the canonical dir gets the latest.
    const moved = await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', [
      '.bmad-core',
    ]);
    expect(moved).toEqual(['.bmad-core']);
    expect(
      await fs.readFile(path.join(archiveDir('bmad'), '.bmad-core', 'core-config.yaml'), 'utf-8'),
    ).toBe('freshInstall: true\n');
    // The old snapshot is preserved as a timestamped .bak sibling (data loss 0).
    const siblings = await fs.readdir(path.dirname(archiveDir('bmad')));
    const bak = siblings.find((n) => n.startsWith('bmad.bak-'));
    expect(bak).toBeDefined();
    expect(
      await fs.readFile(
        path.join(path.dirname(archiveDir('bmad')), bak!, '.bmad-core', 'core-config.yaml'),
        'utf-8',
      ),
    ).toBe('markdownExploder: true\nslashPrefix: BMad\n');
  });

  it('a partial re-run merges into the existing archive without rotating it (self-heal)', async () => {
    await seedBmadProject();
    // First pass archived only the marker (e.g. interrupted before the nested path).
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    // Re-run with both paths: `.bmad-core` no longer exists in the project (no
    // collision), so the nested subtree merges into the SAME archive.
    const moved = await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', [
      '.bmad-core',
      '.claude/commands/BMad',
    ]);
    expect(moved).toEqual(['.claude/commands/BMad']);
    await expect(
      fs.access(path.join(archiveDir('bmad'), '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(archiveDir('bmad'), '.claude', 'commands', 'BMad', 'dev.md')),
    ).resolves.toBeUndefined();
    // No rotation happened.
    const siblings = await fs.readdir(path.dirname(archiveDir('bmad')));
    expect(siblings.filter((n) => n.startsWith('bmad.bak-'))).toEqual([]);
  });

  it('orders ancestor before descendant regardless of caller order', async () => {
    await seedBmadProject();
    // Descendant listed FIRST: without ancestor-first ordering, moving
    // `.claude/commands/BMad` creates `<archive>/.claude/...`, and the later
    // `.claude` rename onto that existing dir fails mid-move.
    const moved = await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', [
      '.claude/commands/BMad',
      '.claude',
    ]);
    // Ancestor moved first carrying the descendant; descendant then skipped as absent.
    expect(moved).toEqual(['.claude']);
    await expect(fs.access(path.join(projectDir, '.claude'))).rejects.toThrow();
    await expect(
      fs.access(path.join(archiveDir('bmad'), '.claude', 'commands', 'BMad', 'dev.md')),
    ).resolves.toBeUndefined();
  });

  it('falls back to copy+rm when rename throws EXDEV (cross-volume archive)', async () => {
    await seedBmadProject();
    const realRename = fs.rename;
    const spy = vi.spyOn(fs, 'rename').mockRejectedValue(
      Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' }),
    );
    const moved = await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', [
      '.bmad-core',
    ]);
    spy.mockRestore();
    void realRename;
    expect(moved).toEqual(['.bmad-core']);
    // Fallback still moved the tree: gone from project, byte-identical in archive.
    await expect(fs.access(path.join(projectDir, '.bmad-core'))).rejects.toThrow();
    const archived = await fs.readFile(
      path.join(archiveDir('bmad'), '.bmad-core', 'tasks', 'create-doc.md'),
      'utf-8',
    );
    expect(archived).toBe('# Create Doc\n\nSome task body.\n');
  });

  it('rolls back already-moved entries when a later move fails — project left WHOLE, retryable', async () => {
    await seedBmadProject();
    // Fail the SECOND move (the nested commands subtree) — e.g. a Windows file
    // lock. Without rollback the marker is already archived, re-detection says
    // 'none', and the regular transition flow can never re-archive the leftovers.
    type MoveEntry = (srcAbs: string, destAbs: string) => Promise<void>;
    const svc = projectService as unknown as { moveEntry: MoveEntry };
    const realMove = svc.moveEntry.bind(projectService);
    let calls = 0;
    vi.spyOn(svc, 'moveEntry').mockImplementation(async (srcAbs, destAbs) => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      return realMove(srcAbs, destAbs);
    });

    await expect(
      projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', [
        '.bmad-core',
        '.claude/commands/BMad',
      ]),
    ).rejects.toMatchObject({ code: 'ARCHIVE_MOVE_FAILED' });

    // The marker (moved first) is BACK in the project — a plain retry can
    // re-archive everything through the normal flow.
    await expect(
      fs.access(path.join(projectDir, '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(projectDir, '.claude', 'commands', 'BMad', 'dev.md')),
    ).resolves.toBeUndefined();
  });
});

describe('restoreMethodologyFromArchive', () => {
  it('returns false when there is no archive to restore', async () => {
    expect(await projectService.restoreMethodologyFromArchive(projectDir, SLUG, 'bmad')).toBe(false);
  });

  it('moves archived entries back and removes the emptied archive dir', async () => {
    await seedBmadProject();
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    const restored = await projectService.restoreMethodologyFromArchive(projectDir, SLUG, 'bmad');
    expect(restored).toBe(true);
    await expect(
      fs.access(path.join(projectDir, '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
    // Archive dir emptied + removed.
    await expect(fs.access(archiveDir('bmad'))).rejects.toThrow();
  });

  it('does NOT overwrite a colliding FILE (user wins) yet still restores non-colliding siblings', async () => {
    await seedBmadProject();
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    // User re-created .bmad-core with a COLLIDING core-config.yaml (different content).
    // The nested tasks/create-doc.md is NOT re-created, so it does not collide.
    await fs.mkdir(path.join(projectDir, '.bmad-core'), { recursive: true });
    await fs.writeFile(path.join(projectDir, '.bmad-core', 'core-config.yaml'), 'mine\n', 'utf-8');

    const restored = await projectService.restoreMethodologyFromArchive(projectDir, SLUG, 'bmad');
    expect(restored).toBe(true);
    // Collision resolved per FILE: the user's file is preserved (not clobbered)...
    expect(await fs.readFile(path.join(projectDir, '.bmad-core', 'core-config.yaml'), 'utf-8')).toBe(
      'mine\n',
    );
    // ...its archived copy is kept (skipped at file granularity, not lost)...
    await expect(
      fs.access(path.join(archiveDir('bmad'), '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
    // ...but a non-colliding archived sibling IS restored (per-file merge, not top-level skip).
    expect(
      await fs.readFile(path.join(projectDir, '.bmad-core', 'tasks', 'create-doc.md'), 'utf-8'),
    ).toBe('# Create Doc\n\nSome task body.\n');
  });

  it('a TYPE collision (archived dir vs user FILE of the same name) skips, not throws — user wins', async () => {
    await seedBmadProject();
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    // User created a FILE named `.bmad-core` where the archived DIRECTORY wants to
    // return. Descend-and-merge cannot apply — the restore must skip it (user file
    // wins, archive kept) instead of exploding mid-restore and blocking the
    // transition until the user deletes their file.
    await fs.writeFile(path.join(projectDir, '.bmad-core'), 'user note\n', 'utf-8');

    const restored = await projectService.restoreMethodologyFromArchive(projectDir, SLUG, 'bmad');
    expect(restored).toBe(true);
    // The user's file is untouched...
    expect(await fs.readFile(path.join(projectDir, '.bmad-core'), 'utf-8')).toBe('user note\n');
    // ...and the archived subtree is fully preserved for a later restore.
    await expect(
      fs.access(path.join(archiveDir('bmad'), '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
  });
});

describe('isMethodologyArchived', () => {
  it('is true after archiving and false otherwise', async () => {
    await seedBmadProject();
    expect(await projectService.isMethodologyArchived(SLUG, 'bmad')).toBe(false);
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    expect(await projectService.isMethodologyArchived(SLUG, 'bmad')).toBe(true);
  });

  it('returns false for none (never archived, no throw)', async () => {
    expect(await projectService.isMethodologyArchived(SLUG, 'none')).toBe(false);
  });
});

describe('data loss 0 round trip (AC5)', () => {
  it('bmad → archive → restore preserves file bytes exactly', async () => {
    await seedBmadProject();
    const original = await fs.readFile(
      path.join(projectDir, '.bmad-core', 'core-config.yaml'),
    );

    // Archive out of the project.
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    await expect(fs.access(path.join(projectDir, '.bmad-core'))).rejects.toThrow();
    const archived = await fs.readFile(
      path.join(archiveDir('bmad'), '.bmad-core', 'core-config.yaml'),
    );
    expect(archived.equals(original)).toBe(true);

    // Restore back into the project.
    await projectService.restoreMethodologyFromArchive(projectDir, SLUG, 'bmad');
    const restored = await fs.readFile(
      path.join(projectDir, '.bmad-core', 'core-config.yaml'),
    );
    expect(restored.equals(original)).toBe(true);
  });

  it('restores a NESTED owned path sharing a kept top-level ancestor (ARCH-001 regression)', async () => {
    // The picker default archives BOTH the marker and the nested slash-command
    // subtree, while the project KEEPS its own shared `.claude/` (harness settings,
    // other skills). The bug: restore walked only top-level archive entries and
    // skipped `.claude` because the project keeps it, stranding
    // `.claude/commands/BMad` in the archive after a bmad→none→bmad round trip.
    await seedBmadProject();
    const nestedFile = path.join(projectDir, '.claude', 'commands', 'BMad', 'dev.md');
    const originalNested = await fs.readFile(nestedFile);

    // Archive out (owned marker + nested owned subtree), exactly as picker defaults.
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', [
      '.bmad-core',
      '.claude/commands/BMad',
    ]);
    await expect(fs.access(nestedFile)).rejects.toThrow();
    // The shared `.claude/` ancestor stays in the project (kept, not archived).
    await expect(fs.access(path.join(projectDir, '.claude'))).resolves.toBeUndefined();

    // Restore (the return leg). Must bring the nested leaf back, not skip on the
    // kept `.claude/` collision.
    const restored = await projectService.restoreMethodologyFromArchive(projectDir, SLUG, 'bmad');
    expect(restored).toBe(true);

    // Marker AND the nested slash-command leaf are back, byte-identical.
    await expect(
      fs.access(path.join(projectDir, '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
    expect((await fs.readFile(nestedFile)).equals(originalNested)).toBe(true);

    // Nothing stranded — the archive dir is fully emptied and removed.
    await expect(fs.access(archiveDir('bmad'))).rejects.toThrow();
  });
});

describe('buildTransitionPreview', () => {
  it('throws NO_ACTIVE_METHODOLOGY when the project has no methodology', async () => {
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    // projectDir has no marker → detectMethodology returns 'none'.
    await expect(projectService.buildTransitionPreview(SLUG, 'none')).rejects.toMatchObject({
      code: 'NO_ACTIVE_METHODOLOGY',
    });
  });

  it('throws INVALID_TRANSITION_TARGET when target equals the active methodology', async () => {
    await seedBmadProject();
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    await expect(projectService.buildTransitionPreview(SLUG, 'bmad')).rejects.toMatchObject({
      code: 'INVALID_TRANSITION_TARGET',
    });
  });

  it('classifies owned paths as archive and shared docs as keep; merges nested owned subtree', async () => {
    await seedBmadProject();
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    const preview = await projectService.buildTransitionPreview(SLUG, 'none');

    expect(preview.activeMethodology).toBe('bmad');
    expect(preview.targetMethodology).toBe('none');
    expect(preview.targetInArchive).toBe(false);

    const byPath = new Map(preview.entries.map((e) => [e.relativePath, e]));
    // Marker dir: owned → archive.
    expect(byPath.get('.bmad-core')).toMatchObject({ methodologyOwned: true, defaultAction: 'archive' });
    // Shared docs: keep. .claude itself (holds non-bmad harness) is NOT owned → keep.
    expect(byPath.get('docs')).toMatchObject({ methodologyOwned: false, defaultAction: 'keep' });
    expect(byPath.get('.claude')).toMatchObject({ methodologyOwned: false, defaultAction: 'keep' });
    // Nested owned subtree merged as its own archivable entry.
    expect(byPath.get('.claude/commands/BMad')).toMatchObject({
      methodologyOwned: true,
      defaultAction: 'archive',
    });
  });

  it('expands glob owned paths (.claude/skills/<m>-*) into concrete archivable entries', async () => {
    await seedGrovespecProject();
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    const preview = await projectService.buildTransitionPreview(SLUG, 'none');

    expect(preview.activeMethodology).toBe('grovespec');
    const byPath = new Map(preview.entries.map((e) => [e.relativePath, e]));
    expect(byPath.get('.grovespec')).toMatchObject({
      methodologyOwned: true,
      defaultAction: 'archive',
    });
    // Glob expanded against the disk → the concrete skill dir is a picker entry.
    expect(byPath.get('.claude/skills/grovespec-planner')).toMatchObject({
      methodologyOwned: true,
      defaultAction: 'archive',
      isDirectory: true,
    });
    // A neighbor skill not matching the glob is not listed as an owned entry;
    // the shared `.claude` ancestor stays a keep-by-default top-level entry.
    expect(byPath.has('.claude/skills/my-own-skill')).toBe(false);
    expect(byPath.get('.claude')).toMatchObject({ methodologyOwned: false, defaultAction: 'keep' });
  });

  it('reports targetInArchive=true when the target has a prior archive', async () => {
    await seedBmadProject();
    // Pre-seed a grovespec archive so the target-in-archive branch fires.
    await fs.mkdir(path.join(archiveDir('grovespec'), '.grovespec'), { recursive: true });
    await fs.writeFile(path.join(archiveDir('grovespec'), '.grovespec', 'x'), 'y', 'utf-8');
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());

    const preview = await projectService.buildTransitionPreview(SLUG, 'grovespec');
    expect(preview.targetInArchive).toBe(true);
  });
});

describe('transitionMethodology', () => {
  it('bmad → none: archives owned files, clears the override, and returns a coherent DTO', async () => {
    await seedBmadProject();
    // A stale override that the transition must clear.
    await projectService.writeProjectSettings(projectDir, { methodologyOverride: 'bmad' });
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());

    const res = await projectService.transitionMethodology(SLUG, 'none', undefined, ['.bmad-core']);

    expect(res.fromMethodology).toBe('bmad');
    expect(res.toMethodology).toBe('none');
    expect(res.restoredFromArchive).toBe(false);
    expect(res.installedVersion).toBeNull();
    expect(res.archivedPaths).toEqual(['.bmad-core']);
    expect(res.project.methodology).toBe('none');
    expect(res.project.isBmadProject).toBe(false);

    // Marker moved out → detection now reports none.
    await expect(fs.access(path.join(projectDir, '.bmad-core'))).rejects.toThrow();
    // Stale override cleared.
    const settings = await projectService.readProjectSettings(projectDir);
    expect(settings.methodologyOverride).toBeUndefined();
  });

  it('grovespec → none → grovespec: expanded skill subtree archives out and restores back', async () => {
    await seedGrovespecProject();
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());

    // The preview's expanded default-archive set is exactly what the dialog submits.
    const preview = await projectService.buildTransitionPreview(SLUG, 'none');
    const archiveSet = preview.entries
      .filter((e) => e.defaultAction === 'archive')
      .map((e) => e.relativePath);
    expect(archiveSet).toEqual(
      expect.arrayContaining(['.grovespec', '.claude/skills/grovespec-planner']),
    );

    const res = await projectService.transitionMethodology(SLUG, 'none', undefined, archiveSet);
    expect(res.project.methodology).toBe('none');
    // Owned skill subtree left the project; the neighbor skill stayed.
    await expect(
      fs.access(path.join(projectDir, '.claude', 'skills', 'grovespec-planner')),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(projectDir, '.claude', 'skills', 'my-own-skill', 'SKILL.md')),
    ).resolves.toBeUndefined();

    // Return leg: restore brings the skill subtree home (merge through the kept `.claude`).
    const back = await projectService.transitionMethodology(SLUG, 'grovespec', undefined, []);
    expect(back.restoredFromArchive).toBe(true);
    expect(back.project.methodology).toBe('grovespec');
    await expect(
      fs.access(path.join(projectDir, '.claude', 'skills', 'grovespec-planner', 'SKILL.md')),
    ).resolves.toBeUndefined();
  });

  it('throws NO_ACTIVE_METHODOLOGY when there is no methodology to switch from', async () => {
    // No marker seeded → detect none.
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    await expect(
      projectService.transitionMethodology(SLUG, 'none', undefined, []),
    ).rejects.toMatchObject({ code: 'NO_ACTIVE_METHODOLOGY' });
  });

  it('throws NO_METHODOLOGY_VERSION when a fresh install has no available version', async () => {
    await seedBmadProject();
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    // Spy forces the "no installable version" case; grovespec ships a real
    // bundle since Story 48.1, so the empty list has to come from the stub.
    vi.spyOn(projectService, 'getMethodologyVersions').mockResolvedValue([]);
    await expect(
      projectService.transitionMethodology(SLUG, 'grovespec', undefined, ['.bmad-core']),
    ).rejects.toMatchObject({ code: 'NO_METHODOLOGY_VERSION' });
    // Fail-fast pin: the version guard fired BEFORE any file was moved, so the
    // outgoing methodology is still fully in the project — not stranded in the
    // archive of a project that a failed transition left at 'none'.
    await expect(
      fs.access(path.join(projectDir, '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
    expect(await projectService.isMethodologyArchived(SLUG, 'bmad')).toBe(false);
  });

  it('round trip via the orchestration: bmad→none archives, none→bmad restores (AC5 end-to-end)', async () => {
    await seedBmadProject();
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    const original = await fs.readFile(path.join(projectDir, '.bmad-core', 'core-config.yaml'));
    const nestedFile = path.join(projectDir, '.claude', 'commands', 'BMad', 'dev.md');
    const originalNested = await fs.readFile(nestedFile);

    // Leg 1: bmad → none with the picker defaults (owned marker + nested subtree).
    await projectService.transitionMethodology(SLUG, 'none', undefined, [
      '.bmad-core',
      '.claude/commands/BMad',
    ]);
    await expect(fs.access(path.join(projectDir, '.bmad-core'))).rejects.toThrow();

    // Leg 2: none → bmad — a transition FROM a none project is valid (the return
    // leg); the target is RESTORED from its archive, not fresh-installed.
    const res = await projectService.transitionMethodology(SLUG, 'bmad', undefined, []);
    expect(res.fromMethodology).toBe('none');
    expect(res.toMethodology).toBe('bmad');
    expect(res.restoredFromArchive).toBe(true);
    expect(res.installedVersion).toBeNull();
    expect(res.archivedPaths).toEqual([]);
    expect(res.project.methodology).toBe('bmad');
    expect(res.project.isBmadProject).toBe(true);

    // Marker AND nested slash commands back, byte-identical.
    expect(
      (await fs.readFile(path.join(projectDir, '.bmad-core', 'core-config.yaml'))).equals(original),
    ).toBe(true);
    expect((await fs.readFile(nestedFile)).equals(originalNested)).toBe(true);
  });

  it('none → target with no archive falls back to a fresh install', async () => {
    // A none project with no prior archive (nothing seeded).
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    vi.spyOn(projectService, 'getMethodologyVersions').mockResolvedValue(['9.9.9']);
    const install = vi.spyOn(projectService, 'installMethodology').mockResolvedValue(undefined);

    const res = await projectService.transitionMethodology(SLUG, 'bmad', undefined, []);
    expect(install).toHaveBeenCalledWith(projectDir, 'bmad', '9.9.9');
    expect(res.fromMethodology).toBe('none');
    expect(res.restoredFromArchive).toBe(false);
    expect(res.installedVersion).toBe('9.9.9');
    expect(res.archivedPaths).toEqual([]);
  });

  it('DTO reports disk truth when the user KEEPS the outgoing marker (no flip-flop)', async () => {
    await seedBmadProject();
    await fs.writeFile(path.join(projectDir, 'CLAUDE.md'), '# My Project\n', 'utf-8');
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());

    // bmad → none, but the picker kept EVERYTHING (archivePaths empty): the
    // marker survives, so detection still reports bmad after the transition.
    const res = await projectService.transitionMethodology(SLUG, 'none', undefined, []);

    expect(res.toMethodology).toBe('none'); // the requested operation, echoed
    expect(res.archivedPaths).toEqual([]);
    // Disk truth wins in the DTO — the next scan would report bmad, so claiming
    // 'none' here would just flip-flop the card badge.
    expect(res.project.methodology).toBe('bmad');
    expect(res.project.isBmadProject).toBe(true);
    // CLAUDE.md's managed section states the effective methodology, not the claim.
    const claudeMd = await fs.readFile(path.join(projectDir, 'CLAUDE.md'), 'utf-8');
    expect(claudeMd).toContain('## Methodology');
    expect(claudeMd).toContain('`bmad`');
  });

  it('DTO re-enumerates markers so a resolved coexistence stops warning (Story 48.3)', async () => {
    // Two markers really on disk, and the pre-transition ProjectInfo carries the
    // matching (about to be stale) list — exactly what `...info` would spread out
    // of the DTO if the field were not re-derived after the moves.
    await seedBmadProject();
    await seedGrovespecProject();
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue({
      ...mockInfo(),
      detectedMethodologies: ['bmad', 'grovespec'],
    });

    // Archive the bmad side out; grovespec stays and becomes the only marker.
    const res = await projectService.transitionMethodology(SLUG, 'none', undefined, [
      '.bmad-core',
      '.claude/commands/BMad',
    ]);

    expect(res.project.methodology).toBe('grovespec');
    // The whole point of the operation: the coexistence warning must be gone,
    // not merely relabeled with a new active name.
    expect(res.project.detectedMethodologies).toBeUndefined();
    await expect(fs.access(path.join(projectDir, '.bmad-core'))).rejects.toThrow();
    await expect(fs.access(path.join(projectDir, '.grovespec'))).resolves.toBeUndefined();
  });

  it('does NOT create a settings file for a project without an override (write-gate)', async () => {
    await seedBmadProject();
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());

    await projectService.transitionMethodology(SLUG, 'none', undefined, [
      '.bmad-core',
      '.claude/commands/BMad',
    ]);

    // Step (4) is write-gated: no `.hammoc/settings.json` may appear as a
    // transition side effect when the project never had an override.
    await expect(fs.access(path.join(projectDir, '.hammoc', 'settings.json'))).rejects.toThrow();
  });

  it('serializes two CONCURRENT transitions on one project — loser rejected cleanly, one coherent archive', async () => {
    await seedBmadProject();
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());

    const paths = ['.bmad-core', '.claude/commands/BMad'];
    const results = await Promise.allSettled([
      projectService.transitionMethodology(SLUG, 'none', undefined, paths),
      projectService.transitionMethodology(SLUG, 'none', undefined, paths),
    ]);

    // Under the per-project mutex the loser re-runs its guards against the
    // winner's disk state (from re-detected as 'none') and is rejected — no
    // interleaved moves, no half-rotated archive.
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: 'NO_ACTIVE_METHODOLOGY' });
    await expect(
      fs.access(path.join(archiveDir('bmad'), '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
  });
});

describe('checkBmadProject (override-aware, Epic 43 review)', () => {
  it('honors a forced-none override over the on-disk marker', async () => {
    await seedBmadProject();
    await fs.mkdir(path.join(projectDir, '.hammoc'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.hammoc', 'settings.json'),
      JSON.stringify({ methodologyOverride: 'none' }),
      'utf-8',
    );
    // The system-prompt / queue gate must agree with the project list (which
    // resolves override > disk) — not stay on disk-only truth.
    expect(await projectService.checkBmadProject(projectDir)).toBe(false);
  });

  it('honors a bmad override when no marker exists on disk', async () => {
    await fs.mkdir(path.join(projectDir, '.hammoc'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.hammoc', 'settings.json'),
      JSON.stringify({ methodologyOverride: 'bmad' }),
      'utf-8',
    );
    expect(await projectService.checkBmadProject(projectDir)).toBe(true);
  });

  it('falls back to disk detection without an override (regression)', async () => {
    await seedBmadProject();
    expect(await projectService.checkBmadProject(projectDir)).toBe(true);
  });

  it('ignores a hand-edited INVALID override (null / unregistered) and uses disk detection', async () => {
    await seedBmadProject();
    await fs.mkdir(path.join(projectDir, '.hammoc'), { recursive: true });
    for (const bogus of ['null', '"martian-method"']) {
      await fs.writeFile(
        path.join(projectDir, '.hammoc', 'settings.json'),
        `{"methodologyOverride": ${bogus}}`,
        'utf-8',
      );
      expect(await projectService.checkBmadProject(projectDir)).toBe(true);
    }
  });
});

describe('updateMethodologyClaudeMdSection (Story 43.5, AC4)', () => {
  it('does not create CLAUDE.md when it is absent', async () => {
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'bmad');
    await expect(fs.access(path.join(projectDir, 'CLAUDE.md'))).rejects.toThrow();
  });

  it('adds a managed ## Methodology section while preserving preamble and other sections', async () => {
    const claudeMd = path.join(projectDir, 'CLAUDE.md');
    await fs.writeFile(claudeMd, '# My Project\n\nIntro text.\n\n## Language\n\nKorean.\n', 'utf-8');
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'bmad');
    const out = await fs.readFile(claudeMd, 'utf-8');
    expect(out).toContain('# My Project');
    expect(out).toContain('Intro text.');
    expect(out).toContain('## Language');
    expect(out).toContain('## Methodology');
    expect(out).toContain('`bmad`');
  });

  it('removes the managed section on transition to none', async () => {
    const claudeMd = path.join(projectDir, 'CLAUDE.md');
    await fs.writeFile(claudeMd, '# My Project\n\n## Language\n\nKorean.\n', 'utf-8');
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'bmad');
    expect(await fs.readFile(claudeMd, 'utf-8')).toContain('## Methodology');
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'none');
    const out = await fs.readFile(claudeMd, 'utf-8');
    expect(out).not.toContain('## Methodology');
    // Other content preserved.
    expect(out).toContain('# My Project');
    expect(out).toContain('## Language');
  });

  it('is idempotent — re-running with the same methodology does not duplicate the section', async () => {
    const claudeMd = path.join(projectDir, 'CLAUDE.md');
    await fs.writeFile(claudeMd, '# My Project\n', 'utf-8');
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'bmad');
    const once = await fs.readFile(claudeMd, 'utf-8');
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'bmad');
    const twice = await fs.readFile(claudeMd, 'utf-8');
    expect(twice).toBe(once);
    expect(twice.match(/## Methodology/g)?.length).toBe(1);
  });

  it('leaves a CRLF file byte-identical when nothing logically changes (no-op)', async () => {
    const claudeMd = path.join(projectDir, 'CLAUDE.md');
    const crlf = '# My Project\r\n\r\n## Language\r\n\r\nKorean.\r\n';
    await fs.writeFile(claudeMd, crlf, 'utf-8');
    // Removing an absent managed section must not rewrite (and LF-normalize) the file.
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'none');
    expect(await fs.readFile(claudeMd, 'utf-8')).toBe(crlf);
  });

  it('preserves user sections AFTER the managed section — an H1/H3 heading also ends the strip', async () => {
    const claudeMd = path.join(projectDir, 'CLAUDE.md');
    // The managed section sits at EOF, so a user adding a new section below it
    // is the natural editing pattern. The strip must stop at ANY heading level —
    // stopping only at H2 would silently swallow `# Appendix` and `### Notes`.
    await fs.writeFile(
      claudeMd,
      '# My Project\n\nIntro.\n\n## Methodology\n\nmanaged body\n\n# Appendix\n\nkeep me\n\n### Notes\n\nme too\n',
      'utf-8',
    );
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'none');
    const out = await fs.readFile(claudeMd, 'utf-8');
    expect(out).toContain('# Appendix');
    expect(out).toContain('keep me');
    expect(out).toContain('### Notes');
    expect(out).toContain('me too');
    expect(out).not.toContain('## Methodology');
    expect(out).not.toContain('managed body');
  });

  it('preserves an INDENTED (1–3 space) user heading right after the managed section (CommonMark)', async () => {
    const claudeMd = path.join(projectDir, 'CLAUDE.md');
    // CommonMark treats up to 3 leading spaces as a valid ATX heading — the
    // strip terminator must see it or the user section is silently swallowed.
    await fs.writeFile(
      claudeMd,
      '# My Project\n\n## Methodology\n\nmanaged body\n\n   ## User Notes\n\nkeep me\n',
      'utf-8',
    );
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'none');
    const out = await fs.readFile(claudeMd, 'utf-8');
    expect(out).toContain('   ## User Notes');
    expect(out).toContain('keep me');
    expect(out).not.toContain('managed body');
  });

  it('replaces a managed section sitting on line 1 of a BOM file exactly once — BOM preserved', async () => {
    const claudeMd = path.join(projectDir, 'CLAUDE.md');
    // fs.readFile('utf-8') keeps the BOM as U+FEFF glued to line 1; without BOM
    // handling the heading no longer matches and a duplicate accumulates.
    await fs.writeFile(claudeMd, '\uFEFF## Methodology\n\nold body\n', 'utf-8');
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'bmad');
    const out = await fs.readFile(claudeMd, 'utf-8');
    expect(out.startsWith('\uFEFF')).toBe(true);
    expect(out.match(/## Methodology/g)?.length).toBe(1);
    expect(out).not.toContain('old body');
    expect(out).toContain('`bmad`');
  });

  it('LF-normalizes and rewrites a CRLF file when the managed section ACTUALLY changes', async () => {
    const claudeMd = path.join(projectDir, 'CLAUDE.md');
    await fs.writeFile(
      claudeMd,
      '# T\r\n\r\n## Methodology\r\n\r\nold\r\n\r\n## Keep\r\n\r\nbody\r\n',
      'utf-8',
    );
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'none');
    const out = await fs.readFile(claudeMd, 'utf-8');
    // Documented tradeoff (markdownSections): a real change rewrites LF-normalized.
    expect(out).not.toContain('\r\n');
    expect(out).not.toContain('## Methodology');
    expect(out).toContain('## Keep');
    expect(out).toContain('body');
  });

  it('does NOT strip a "## Methodology" line sitting inside a code fence', async () => {
    const claudeMd = path.join(projectDir, 'CLAUDE.md');
    // The strip DELETES lines, so treating a fenced example as the managed
    // heading would swallow user content silently.
    const original =
      '# T\n\n## Example\n\n```md\n## Methodology\nfenced example, not managed\n```\n\n## Keep\n\nbody\n';
    await fs.writeFile(claudeMd, original, 'utf-8');
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'none');
    expect(await fs.readFile(claudeMd, 'utf-8')).toBe(original);
  });

  it('a ``` line inside a ```` fence does not desync the tracker (close needs >= open length)', async () => {
    const claudeMd = path.join(projectDir, 'CLAUDE.md');
    // 4-backtick fence containing a 3-backtick example pair AND a literal
    // managed-heading line: with naive 3-backtick toggling the tracker flips
    // "outside" mid-fence, mistakes the literal heading for the managed
    // section, and the real closing ```` re-opens a phantom fence that hides
    // every later user heading — the file is then truncated to EOF.
    const original =
      '# T\n\n## Example\n\n````md\n```\ninner\n```\n## Methodology\nstill fenced\n````\n\n## After\n\nkeep me\n';
    await fs.writeFile(claudeMd, original, 'utf-8');
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'none');
    expect(await fs.readFile(claudeMd, 'utf-8')).toBe(original);
  });

  it('a 4-space-indented ``` (indented code block) is not a fence delimiter', async () => {
    const claudeMd = path.join(projectDir, 'CLAUDE.md');
    // CommonMark: 4+ leading spaces make an indented code block, not a fence —
    // toggling on it would put the tracker "inside a fence" for the rest of the
    // file and protect a REAL managed section from removal.
    await fs.writeFile(
      claudeMd,
      '# T\n\nExample:\n\n    ```\n\n## Methodology\n\nmanaged body\n',
      'utf-8',
    );
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'none');
    const out = await fs.readFile(claudeMd, 'utf-8');
    expect(out).not.toContain('managed body');
    expect(out).toContain('    ```');
  });
});

describe('updateMethodologyClaudeMdSection — AGENTS.md (ISSUE-158)', () => {
  it('updates the managed section in AGENTS.md alongside CLAUDE.md', async () => {
    const agentsMd = path.join(projectDir, 'AGENTS.md');
    await fs.writeFile(agentsMd, '# Agents\n\n## Methodology\n\nold body\n', 'utf-8');
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'bmad');
    const out = await fs.readFile(agentsMd, 'utf-8');
    expect(out).toContain('# Agents');
    expect(out).not.toContain('old body');
    expect(out).toContain('`bmad`');
    expect(out.match(/## Methodology/g)?.length).toBe(1);
  });

  it('removes the AGENTS.md managed section on transition to none', async () => {
    const agentsMd = path.join(projectDir, 'AGENTS.md');
    await fs.writeFile(agentsMd, '# Agents\n\n## Methodology\n\nold body\n\n## Keep\n\nbody\n', 'utf-8');
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'none');
    const out = await fs.readFile(agentsMd, 'utf-8');
    expect(out).not.toContain('## Methodology');
    expect(out).toContain('## Keep');
  });

  it('leaves an AGENTS.md WITHOUT the managed section byte-identical', async () => {
    const agentsMd = path.join(projectDir, 'AGENTS.md');
    const original = '# Agents\r\n\r\n## Rules\r\n\r\nbe nice\r\n';
    await fs.writeFile(agentsMd, original, 'utf-8');
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'bmad');
    expect(await fs.readFile(agentsMd, 'utf-8')).toBe(original);
  });

  it('does not create AGENTS.md when it is absent', async () => {
    await fs.writeFile(path.join(projectDir, 'CLAUDE.md'), '# P\n', 'utf-8');
    await projectService.updateMethodologyClaudeMdSection(projectDir, 'bmad');
    await expect(fs.access(path.join(projectDir, 'AGENTS.md'))).rejects.toThrow();
  });
});

describe('archive-content semantics & failure hardening (Epic 43 review 4R)', () => {
  it('scaffolding-only archive (nested empty dirs) does NOT count as archived', async () => {
    await fs.mkdir(path.join(archiveDir('bmad'), '.claude', 'commands'), { recursive: true });
    expect(await projectService.isMethodologyArchived(SLUG, 'bmad')).toBe(false);
  });

  it('transition into a scaffolding-only archive fresh-installs instead of "restoring" nothing', async () => {
    // A rolled-back batch leaves mkdir scaffolding in the canonical archive dir;
    // treating it as restorable skipped the install and left the project with
    // NO methodology files at all.
    await fs.mkdir(path.join(archiveDir('bmad'), '.claude', 'commands'), { recursive: true });
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    vi.spyOn(projectService, 'getMethodologyVersions').mockResolvedValue(['9.9.9']);
    const install = vi.spyOn(projectService, 'installMethodology').mockResolvedValue(undefined);

    const res = await projectService.transitionMethodology(SLUG, 'bmad', undefined, []);
    expect(res.restoredFromArchive).toBe(false);
    expect(res.installedVersion).toBe('9.9.9');
    expect(install).toHaveBeenCalledWith(projectDir, 'bmad', '9.9.9');
  });

  it('rejects an EXPLICIT version missing from the bundle list BEFORE any file moves', async () => {
    await seedBmadProject();
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    vi.spyOn(projectService, 'getMethodologyVersions').mockResolvedValue(['9.9.9']);
    await expect(
      projectService.transitionMethodology(SLUG, 'grovespec', '1.2.3', ['.bmad-core']),
    ).rejects.toMatchObject({ code: 'NO_METHODOLOGY_VERSION' });
    // MEMBERSHIP fail-fast (3R): a typo'd/traversal version must fail before the
    // outgoing methodology is archived — the project is untouched.
    await expect(
      fs.access(path.join(projectDir, '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
    expect(await projectService.isMethodologyArchived(SLUG, 'bmad')).toBe(false);
  });

  it('un-rotates the previous archive when a mid-batch failure rolls the batch back', async () => {
    await seedBmadProject();
    // Snapshot 1 lands in the canonical archive dir.
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    // Fresh content back in the project → the re-archive below collides & rotates.
    await fs.mkdir(path.join(projectDir, '.bmad-core'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.bmad-core', 'core-config.yaml'),
      'freshInstall: true\n',
      'utf-8',
    );

    type MoveEntry = (srcAbs: string, destAbs: string) => Promise<void>;
    const svc = projectService as unknown as { moveEntry: MoveEntry };
    const realMove = svc.moveEntry.bind(projectService);
    let calls = 0;
    vi.spyOn(svc, 'moveEntry').mockImplementation(async (srcAbs, destAbs) => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      return realMove(srcAbs, destAbs);
    });

    await expect(
      projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', [
        '.bmad-core',
        '.claude/commands/BMad',
      ]),
    ).rejects.toMatchObject({ code: 'ARCHIVE_MOVE_FAILED' });

    // Project rolled back whole…
    expect(
      await fs.readFile(path.join(projectDir, '.bmad-core', 'core-config.yaml'), 'utf-8'),
    ).toBe('freshInstall: true\n');
    // …and the PREVIOUS snapshot is back at the canonical dir — not stranded at
    // a .bak name the restore flow never reads.
    expect(
      await fs.readFile(path.join(archiveDir('bmad'), '.bmad-core', 'core-config.yaml'), 'utf-8'),
    ).toBe('markdownExploder: true\nslashPrefix: BMad\n');
    const siblings = await fs.readdir(path.dirname(archiveDir('bmad')));
    expect(siblings.filter((n) => n.startsWith('bmad.bak-'))).toEqual([]);
  });

  it('mixed forward/backslash separators for the same path archive it exactly once', async () => {
    await seedBmadProject();
    const moved = await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', [
      '.claude\\commands\\BMad',
      '.claude/commands/BMad',
    ]);
    // String-identity dedup keeps both spellings, but resolution collapses them:
    // the first moves, the second is skipped as absent (idempotent).
    expect(moved).toHaveLength(1);
    await expect(
      fs.access(path.join(archiveDir('bmad'), '.claude', 'commands', 'BMad', 'dev.md')),
    ).resolves.toBeUndefined();
    await expect(fs.access(path.join(projectDir, '.claude', 'commands', 'BMad'))).rejects.toThrow();
  });

  it('rejects archiving THROUGH a symlinked directory pointing outside the project', async () => {
    await seedBmadProject();
    const outside = path.join(tmpRoot, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'secret.txt'), 'outside data\n', 'utf-8');
    // 'junction' creates without elevation on Windows and degrades to a plain
    // dir symlink elsewhere — the realpath re-check must catch both.
    await fs.symlink(outside, path.join(projectDir, 'linked'), 'junction');

    await expect(
      projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['linked/secret.txt']),
    ).rejects.toMatchObject({ code: 'ARCHIVE_MOVE_FAILED' });
    // The outside file was not smuggled into the archive.
    await expect(fs.access(path.join(outside, 'secret.txt'))).resolves.toBeUndefined();
  });
});

describe('override-divergent transitions (Epic 43 review 4R)', () => {
  it('override=none + bmad on disk: switching back to bmad re-adopts instead of dead-ending 400', async () => {
    await seedBmadProject();
    await fs.mkdir(path.join(projectDir, '.hammoc'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.hammoc', 'settings.json'),
      JSON.stringify({ methodologyOverride: 'none' }),
      'utf-8',
    );
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    vi.spyOn(projectService, 'getMethodologyVersions').mockResolvedValue(['9.9.9']);

    // The dialog offers 'bmad' because the EFFECTIVE methodology (override) is
    // none — a disk-only guard rejected this as target === active.
    const res = await projectService.transitionMethodology(SLUG, 'bmad', undefined, [
      '.bmad-core',
      '.claude/commands/BMad',
    ]);
    expect(res.project.methodology).toBe('bmad');
    // Round-tripped through the archive and back — files intact.
    await expect(
      fs.access(path.join(projectDir, '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
    // The divergent override is cleared — disk detection is the single truth again.
    const settings = await projectService.readProjectSettings(projectDir);
    expect(settings.methodologyOverride).toBeUndefined();
  });

  it('override=bmad + nothing on disk: "switch to None" drops the forced badge instead of 400', async () => {
    await fs.mkdir(path.join(projectDir, '.hammoc'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.hammoc', 'settings.json'),
      JSON.stringify({ methodologyOverride: 'bmad' }),
      'utf-8',
    );
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());

    const res = await projectService.transitionMethodology(SLUG, 'none', undefined, []);
    expect(res.fromMethodology).toBe('none'); // disk truth drives the mechanics
    expect(res.project.methodology).toBe('none');
    expect(res.archivedPaths).toEqual([]);
    const settings = await projectService.readProjectSettings(projectDir);
    expect(settings.methodologyOverride).toBeUndefined();
  });

  it('preview mirrors the override-aware guards (no dead-end 400 for the dialog)', async () => {
    await fs.mkdir(path.join(projectDir, '.hammoc'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.hammoc', 'settings.json'),
      JSON.stringify({ methodologyOverride: 'bmad' }),
      'utf-8',
    );
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    const preview = await projectService.buildTransitionPreview(SLUG, 'none');
    expect(preview.activeMethodology).toBe('none');
  });

  it('still rejects a target equal to BOTH disk and effective (unchanged behavior)', async () => {
    await seedBmadProject();
    vi.spyOn(projectService, 'parseSessionsIndex').mockResolvedValue(mockInfo());
    await expect(
      projectService.transitionMethodology(SLUG, 'bmad', undefined, []),
    ).rejects.toMatchObject({ code: 'INVALID_TRANSITION_TARGET' });
  });
});

describe('deleteProject — methodology archive lifecycle (Epic 43 review 4R)', () => {
  /** Register the slug under a fake ~/.claude/projects, optionally with a resolvable index. */
  async function seedClaudeProjectsDir(withIndex: boolean): Promise<string> {
    const claudeProjects = path.join(tmpRoot, 'claude-projects');
    await fs.mkdir(path.join(claudeProjects, SLUG), { recursive: true });
    if (withIndex) {
      await fs.writeFile(
        path.join(claudeProjects, SLUG, 'sessions-index.json'),
        JSON.stringify({ originalPath: projectDir, entries: [] }),
        'utf-8',
      );
    }
    vi.spyOn(
      projectService as unknown as { getClaudeProjectsDir: () => string },
      'getClaudeProjectsDir',
    ).mockReturnValue(claudeProjects);
    return claudeProjects;
  }

  it('a FULL delete (deleteFiles=true) removes the project files AND the per-slug archive', async () => {
    await seedBmadProject();
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    await seedClaudeProjectsDir(true);

    expect(await projectService.deleteProject(SLUG, true)).toMatchObject({ deleteFilesRequested: true, projectPath: projectDir, projectFilesDeleted: true, methodologyArchiveRemoved: true });
    // The project files actually went away…
    await expect(fs.access(projectDir)).rejects.toThrow();
    // …so the archive goes too: the slug is path-derived and a NEW project at
    // the same path would inherit the deleted project's archive as "restorable".
    await expect(
      fs.access(path.join(homeOverride, '.hammoc', 'methodology-archive', SLUG)),
    ).rejects.toThrow();
  });

  it('a FULL delete whose originalPath cannot be resolved KEEPS the archive (sole-copy guard)', async () => {
    await seedBmadProject();
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    // No sessions-index.json and no JSONL fallback → file deletion is skipped —
    // the project files (and possibly the archive's SOLE copy semantics) live on,
    // so destroying the archive would orphan the only copy of the methodology.
    await seedClaudeProjectsDir(false);

    expect(await projectService.deleteProject(SLUG, true)).toMatchObject({ projectFilesDeleted: false, projectFilesError: expect.stringMatching(/could not be resolved/), methodologyArchiveRemoved: false });
    await expect(fs.access(projectDir)).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(archiveDir('bmad'), '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
  });

  it('a FULL delete whose project-file removal FAILS keeps the archive', async () => {
    await seedBmadProject();
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    await seedClaudeProjectsDir(true);
    // Fail only the originalPath removal (e.g. a Windows lock); session-data and
    // any other rm calls run for real.
    const realRm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, opts) => {
      if (path.resolve(String(target)) === path.resolve(projectDir)) {
        const err = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      return realRm(target as never, opts as never);
    });

    expect(await projectService.deleteProject(SLUG, true)).toMatchObject({ projectFilesDeleted: false, projectFilesError: expect.stringMatching(/EBUSY/), methodologyArchiveRemoved: false });
    // Files survived the failed rm — the archive must survive with them: kept at the slug,
    // marked as this path's (another path of the slug sets it aside), and still this path's
    // to restore (RU-09.1.1 v2 verify18 #33 · verify19 new-A).
    await expect(fs.access(projectDir)).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(archiveDir('bmad'), '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
    expect(await projectService.isMethodologyArchived(SLUG, 'bmad', projectDir)).toBe(true);
  });

  it('RU-09.1.1 v2 #87: a removal failing deep in the tree gives a short reason — code and path inside the folder, not the error text', async () => {
    await seedClaudeProjectsDir(true);
    // A deep tree of long names (the r9-3 shape: 200-character names, 30 levels, ~6000 characters).
    const deep = path.join(projectDir, ...Array.from({ length: 30 }, (_, i) => `${String(i).padStart(3, '0')}${'n'.repeat(197)}`), 'x.txt');
    const realRm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, opts) => {
      if (path.resolve(String(target)) === path.resolve(projectDir)) {
        const err = new Error(`ENAMETOOLONG: name too long, unlink '${deep}'`) as NodeJS.ErrnoException;
        err.code = 'ENAMETOOLONG';
        err.syscall = 'unlink';
        err.path = deep;
        throw err;
      }
      return realRm(target as never, opts as never);
    });
    const r = await projectService.deleteProject(SLUG, true);
    expect(r).toMatchObject({ projectFilesDeleted: false, projectPath: projectDir });
    const reason = r!.projectFilesError!;
    expect(reason.length).toBeLessThanOrEqual(120);
    expect(reason).toMatch(/^ENAMETOOLONG: 000n+…n+[\\/]x\.txt$/);
    expect(reason).not.toContain(projectDir); // the notice's title already names the folder
  });

  it('Story 61.4: reports the removed conversation-record folder; an unknown slug is null', async () => {
    const claudeProjects = await seedClaudeProjectsDir(true);
    expect(await projectService.deleteProject('no-such-slug', false)).toBeNull();
    const removed = await projectService.deleteProject(SLUG, false);
    expect(removed).toEqual({ sessionDataDir: path.join(claudeProjects, SLUG), deleteFilesRequested: false, projectPath: projectDir, projectFilesDeleted: false, methodologyArchiveRemoved: false });
    await expect(fs.access(path.join(claudeProjects, SLUG))).rejects.toThrow();
  });

  it('an unregister-only delete (deleteFiles=false) whose path is unknown KEEPS the archive where it is', async () => {
    await seedBmadProject();
    await projectService.archivePathsForMethodology(projectDir, SLUG, 'bmad', ['.bmad-core']);
    const claudeProjects = path.join(tmpRoot, 'claude-projects');
    await fs.mkdir(path.join(claudeProjects, SLUG), { recursive: true });
    vi.spyOn(
      projectService as unknown as { getClaudeProjectsDir: () => string },
      'getClaudeProjectsDir',
    ).mockReturnValue(claudeProjects);

    expect(await projectService.deleteProject(SLUG, false)).toMatchObject({ deleteFilesRequested: false, projectFilesDeleted: false, methodologyArchiveRemoved: false });
    await expect(
      fs.access(path.join(archiveDir('bmad'), '.bmad-core', 'core-config.yaml')),
    ).resolves.toBeUndefined();
  });
});
