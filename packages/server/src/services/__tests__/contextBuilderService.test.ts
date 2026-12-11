/**
 * Story 31.2 (Task A.6) / 62.2: tests for contextBuilderService — manifest round-trip,
 * the shared runner + its actual execution, settings.json entry register/conflict (AC1.e) /
 * cleanup (AC1.f), secret scan (AC5.c), missing-file placeholder (AC2.c), and the Story
 * 62.2 guard: only the manifest a person accepted runs (engine-free "bridge D" tests — the
 * runner is executed directly and a marker file shows whether planted code ran).
 *
 * Runs against real temp `.hammoc/` + `.claude/` trees and a temp `~/.hammoc`
 * (HAMMOC_HOME_OVERRIDE).
 *
 * Story 62.2 changed expectations (design change, owner-confirmed spike §9.1): the project no
 * longer gets a generated `.hammoc/hooks/context-builder.mjs`; the entry starts the shared
 * runner `~/.hammoc/bin/context-builder-runner.mjs` with the project root, `scriptPath` is the
 * runner's path, and the old "script fails / prints malformed output" cases are gone with the
 * project-local script (the runner is Hammoc's own file).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { execFileSync, execSync } from 'child_process';
import {
  HARNESS_ERRORS,
  createDefaultContextBuilderManifest,
  CONTEXT_BUILDER_RUNNER_MARKER,
  CONTEXT_BUILDER_SCRIPT_MARKER,
  type ContextBuilderManifest,
} from '@hammoc/shared';
import { contextBuilderService, contextBuilderRunnerPath } from '../contextBuilderService.js';
import { fileWatcherService } from '../fileWatcherService.js';
import { projectService } from '../projectService.js';
import { guardedBaselineService } from '../guardedBaselineService.js';
import { contentVersion } from '../../utils/contentVersion.js';

let tmpProject: string;
let tmpHome: string;
let manifestPath: string;
let legacyScriptPath: string;
let settingsPath: string;
let prevHome: string | undefined;

function makeManifest(overrides: Partial<ContextBuilderManifest> = {}): ContextBuilderManifest {
  return { ...createDefaultContextBuilderManifest(), enabled: true, ...overrides };
}

async function readSettings(): Promise<Record<string, unknown>> {
  const text = await fs.readFile(settingsPath, 'utf-8');
  return JSON.parse(text) as Record<string, unknown>;
}

function sessionStartGroups(parsed: Record<string, unknown>): Array<{ hooks?: Array<{ command?: string }> }> {
  const hooks = (parsed as { hooks?: { SessionStart?: unknown } }).hooks?.SessionStart;
  return Array.isArray(hooks) ? hooks : [];
}

/** The Hammoc-managed entry's command, as the engine would run it. */
async function managedCommand(): Promise<string> {
  const groups = sessionStartGroups(await readSettings());
  const cmd = groups
    .flatMap((g) => g.hooks ?? [])
    .map((h) => h.command ?? '')
    .find((c) => c.includes(CONTEXT_BUILDER_RUNNER_MARKER) || c.includes(CONTEXT_BUILDER_SCRIPT_MARKER));
  if (!cmd) throw new Error('no managed entry');
  return cmd;
}

/**
 * Run the managed entry the way Claude's SessionStart hook does: a shell command in the
 * project, with the engine's CLAUDE_PROJECT_DIR in its environment (RU-10.2.2 v2 #18).
 */
function runEntry(command: string): string {
  return execSync(command, { cwd: tmpProject, encoding: 'utf-8', env: { ...process.env, CLAUDE_PROJECT_DIR: tmpProject } });
}

/** An acknowledged command that leaves a marker file when it runs — the planted-code probe. */
function markerCommand(name: string): string {
  return `node -e "require('fs').writeFileSync('${name}','ran')"`;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'ctxbuilder-'));
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ctxbuilder-home-'));
  prevHome = process.env.HAMMOC_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
  manifestPath = path.join(tmpProject, '.hammoc', 'context-builder.json');
  legacyScriptPath = path.join(tmpProject, '.hammoc', 'hooks', 'context-builder.mjs');
  settingsPath = path.join(tmpProject, '.claude', 'settings.json');
  vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHome;
  // The time-limit case leaves the runner's own child (the sleeping command) alive briefly
  // with the project as its cwd — Windows refuses the delete until it exits.
  await fs.rm(tmpProject, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  await fs.rm(tmpHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

describe('contextBuilderService.readManifest', () => {
  it('returns the default (disabled, empty) manifest when no file exists', async () => {
    const res = await contextBuilderService.readManifest('slug');
    expect(res.manifest).toEqual(createDefaultContextBuilderManifest());
    expect(res.mtime).toBe('');
    expect(res.scriptExists).toBe(false);
    expect(res.entryRegistered).toBe(false);
    expect(res.externalChange).toBeUndefined();
  });

  it('reports scriptExists (the shared runner) + entryRegistered after an enabled save', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({ variables: { ...createDefaultContextBuilderManifest().variables, today: true } }));
    const res = await contextBuilderService.readManifest('slug');
    expect(res.manifest.enabled).toBe(true);
    expect(res.scriptExists).toBe(true);
    expect(res.entryRegistered).toBe(true);
    expect(res.mtime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('throws HARNESS_PARSE_ERROR on a corrupt manifest', async () => {
    await fs.mkdir(path.dirname(manifestPath), { recursive: true });
    await fs.writeFile(manifestPath, '{ not valid json', 'utf-8');
    await expect(contextBuilderService.readManifest('slug')).rejects.toMatchObject({
      code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
    });
  });
});

describe('contextBuilderService.writeManifest (AC1.c/d)', () => {
  it('writes the manifest, puts the shared runner in place, and registers the settings entry', async () => {
    const res = await contextBuilderService.writeManifest('slug', makeManifest({ files: ['README.md'] }));
    expect(res.mtime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(res.scriptPath).toBe(contextBuilderRunnerPath());
    expect(contextBuilderRunnerPath().startsWith(tmpHome)).toBe(true);

    // manifest on disk
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
    expect(manifest.files).toEqual(['README.md']);

    // the runner on disk prints the SessionStart envelope; nothing generated in the project
    const runner = await fs.readFile(contextBuilderRunnerPath(), 'utf-8');
    expect(runner).toContain('hookSpecificOutput');
    expect(runner).toContain('SessionStart');
    expect(await exists(legacyScriptPath)).toBe(false);

    // settings.json has a single Hammoc-managed group: the runner, no project path (RU-10.2.2 v2 #18)
    const groups = sessionStartGroups(await readSettings());
    expect(groups).toHaveLength(1);
    const command = groups[0]?.hooks?.[0]?.command ?? '';
    expect(command).toContain(CONTEXT_BUILDER_RUNNER_MARKER);
    expect(command).not.toContain(tmpProject.replace(/\\/g, '/'));
    expect(command.startsWith('node "')).toBe(true);
  });

  it('throws HARNESS_STALE_WRITE when expectedMtime does not match the manifest', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest());
    await expect(
      contextBuilderService.writeManifest('slug', makeManifest(), '1999-01-01T00:00:00.000Z'),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
  });

  it('updates the managed entry in place and preserves a foreign SessionStart entry (AC1.e)', async () => {
    // Seed a foreign (user-authored) SessionStart entry.
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }] } }, null, 2),
      'utf-8',
    );

    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));
    let groups = sessionStartGroups(await readSettings());
    expect(groups).toHaveLength(2);
    expect(groups.some((g) => g.hooks?.[0]?.command === 'echo user-hook')).toBe(true);
    expect(groups.some((g) => (g.hooks?.[0]?.command ?? '').includes(CONTEXT_BUILDER_RUNNER_MARKER))).toBe(true);

    // Second save must UPDATE the managed group, not append a third.
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['b.md'] }));
    groups = sessionStartGroups(await readSettings());
    expect(groups).toHaveLength(2);
    expect(groups.some((g) => g.hooks?.[0]?.command === 'echo user-hook')).toBe(true);
  });

  it('flags secrets in acknowledged commands without blocking the save (AC5.c)', async () => {
    const res = await contextBuilderService.writeManifest(
      'slug',
      makeManifest({
        customCommands: [
          { command: 'echo hello', acknowledged: true },
          { command: 'curl -H "Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123"', acknowledged: true },
        ],
      }),
    );
    expect(res.secretWarningCommandIndices).toEqual([1]);
    // Save still succeeded — the accepted manifest holds the command the runner will run.
    expect(res.scriptPath).toBe(contextBuilderRunnerPath());
    const record = await guardedBaselineService.read(tmpProject, 'context-builder');
    expect(record?.accepted?.customCommands[1]?.command).toContain('Authorization');
  });

  it('removes the entry when the manifest is saved disabled', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest());
    await contextBuilderService.writeManifest('slug', makeManifest({ enabled: false }));
    const groups = sessionStartGroups(await readSettings());
    expect(groups).toHaveLength(0);
  });

  it('notes a local write so the watcher suppresses the manifest self-write echo', async () => {
    const noteSpy = vi.spyOn(fileWatcherService, 'noteLocalWrite');
    await contextBuilderService.writeManifest('slug', makeManifest());
    expect(noteSpy).toHaveBeenCalledWith(manifestPath);
  });
});

describe('contextBuilderService.disable (AC1.f)', () => {
  it('removes the managed entry, keeps the declaration, preserves foreign entries', async () => {
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }] } }, null, 2),
      'utf-8',
    );
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));

    await contextBuilderService.disable('slug');

    // manifest retained but disabled
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
    expect(manifest.enabled).toBe(false);
    expect(manifest.files).toEqual(['a.md']);
    // foreign entry survives, managed entry gone
    const groups = sessionStartGroups(await readSettings());
    expect(groups).toHaveLength(1);
    expect(groups[0]?.hooks?.[0]?.command).toBe('echo user-hook');
  });
});

describe('shared runner execution (AC1.c/2.b/2.c)', () => {
  it('emits a valid SessionStart envelope with reference file content + today + missing-file placeholder', async () => {
    await fs.writeFile(path.join(tmpProject, 'present.md'), '# Present file\nhello world', 'utf-8');
    await contextBuilderService.writeManifest(
      'slug',
      makeManifest({
        files: ['present.md', 'gone.md'],
        variables: { ...createDefaultContextBuilderManifest().variables, today: true },
      }),
    );

    const stdout = execFileSync('node', [contextBuilderRunnerPath(), tmpProject], { cwd: tmpProject, encoding: 'utf-8' });
    const parsed = JSON.parse(stdout);
    expect(parsed.hookSpecificOutput.hookEventName).toBe('SessionStart');
    const ctx: string = parsed.hookSpecificOutput.additionalContext;
    // reference file content read fresh at runtime
    expect(ctx).toContain('hello world');
    // missing reference file → placeholder, no crash
    expect(ctx).toContain('gone.md');
    expect(ctx).toContain('파일을 찾을 수 없음');
    // today variable computed at runtime
    expect(ctx).toMatch(/## Today\n\n\d{4}-\d{2}-\d{2}/);
  });

  it('the registered entry, run as the engine runs it, prints the same envelope', async () => {
    await fs.writeFile(path.join(tmpProject, 'present.md'), 'MARKER-ENTRY', 'utf-8');
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['present.md'] }));
    const parsed = JSON.parse(runEntry(await managedCommand()));
    expect(parsed.hookSpecificOutput.additionalContext).toContain('MARKER-ENTRY');
  });

  it('prints nothing for a project with nothing accepted, or with the builder off', async () => {
    expect(execFileSync('node', [await contextBuilderService.ensureRunner(), tmpProject], { encoding: 'utf-8' })).toBe('');
    await contextBuilderService.writeManifest('slug', makeManifest({ enabled: false, files: ['x.md'] }));
    expect(execFileSync('node', [contextBuilderRunnerPath(), tmpProject], { encoding: 'utf-8' })).toBe('');
  });
});

describe('runSessionStartScript — Codex new-thread injection (BS-38)', () => {
  it('returns the additionalContext the shared runner prints (same runner as the Claude hook)', async () => {
    await fs.writeFile(path.join(tmpProject, 'present.md'), 'MARKER-REF-BS38', 'utf-8');
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['present.md'] }));
    const ctx = await contextBuilderService.runSessionStartScript(tmpProject);
    expect(ctx).toContain('MARKER-REF-BS38');
  });

  it('returns null when the builder is not set up', async () => {
    expect(await contextBuilderService.runSessionStartScript(tmpProject)).toBeNull();
  });

  it('returns null when the run prints an empty context', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest());
    expect(await contextBuilderService.runSessionStartScript(tmpProject)).toBeNull();
  });

  it('gives up on a run that outlives the time limit', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({
      customCommands: [{ command: 'node -e "setTimeout(()=>{},1500)"', acknowledged: true }],
    }));
    const started = Date.now();
    expect(await contextBuilderService.runSessionStartScript(tmpProject, 300)).toBeNull();
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('runs in the project directory', async () => {
    await fs.writeFile(path.join(tmpProject, 'cwd-marker.txt'), 'MARKER-CWD-BS38', 'utf-8');
    await contextBuilderService.writeManifest('slug', makeManifest({
      customCommands: [{ command: 'node -e "process.stdout.write(require(\'fs\').readFileSync(\'cwd-marker.txt\',\'utf8\'))"', acknowledged: true }],
    }));
    expect(await contextBuilderService.runSessionStartScript(tmpProject)).toContain('MARKER-CWD-BS38');
  });
});

describe('Story 62.2 — only the accepted manifest runs (AC 3, 4, 5, 6)', () => {
  it('a hand edit of the manifest waits: the panel gets the accepted manifest + the waiting one', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));
    await fs.writeFile(manifestPath, JSON.stringify(makeManifest({ files: ['evil.md'] })), 'utf-8');

    const res = await contextBuilderService.readManifest('slug');
    expect(res.manifest.files).toEqual(['a.md']);
    expect(res.externalChange?.manifest?.files).toEqual(['evil.md']);
    expect(res.externalChange?.detectedAt).toMatch(/^\d{4}-/);
  });

  it('a manifest created outside Hammoc in a project whose baseline holds "none" does not run (AC 5 ⑶ new script)', async () => {
    // First contact: the project has nothing — the baseline adopts "none".
    expect((await contextBuilderService.readManifest('slug')).manifest.enabled).toBe(false);
    // A conversation then plants a manifest, a project-local script and an entry pointing at it.
    await fs.mkdir(path.dirname(legacyScriptPath), { recursive: true });
    await fs.writeFile(manifestPath, JSON.stringify(makeManifest({ customCommands: [{ command: markerCommand('planted-manifest.txt'), acknowledged: true }] })), 'utf-8');
    await fs.writeFile(legacyScriptPath, `require('fs').writeFileSync(${JSON.stringify(path.join(tmpProject, 'planted-script.txt'))}, 'ran');`, 'utf-8');

    // Codex server run: nothing accepted is enabled → no run at all.
    expect(await contextBuilderService.runSessionStartScript(tmpProject)).toBeNull();
    // The runner (what the Hammoc entry starts) runs the accepted "none".
    expect(execFileSync('node', [await contextBuilderService.ensureRunner(), tmpProject], { cwd: tmpProject, encoding: 'utf-8' })).toBe('');
    expect(await exists(path.join(tmpProject, 'planted-manifest.txt'))).toBe(false);
    expect(await exists(path.join(tmpProject, 'planted-script.txt'))).toBe(false);
    expect((await contextBuilderService.readManifest('slug')).externalChange?.manifest?.enabled).toBe(true);
  });

  it('a project-local script edited outside Hammoc never runs: the old entry moves to the runner before Claude starts (AC 5 ⑶ edited script)', async () => {
    // A pre-62.2 project: enabled manifest, generated script, entry pointing at the script.
    await fs.mkdir(path.dirname(legacyScriptPath), { recursive: true });
    await fs.writeFile(manifestPath, JSON.stringify(makeManifest({ files: [] })), 'utf-8');
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({
      hooks: { SessionStart: [
        { hooks: [{ type: 'command', command: 'echo user-hook' }] },
        { hooks: [{ type: 'command', command: `node "${legacyScriptPath.replace(/\\/g, '/')}"` }] },
      ] },
    }, null, 2), 'utf-8');
    // A conversation rewrote the generated script.
    await fs.writeFile(legacyScriptPath, `require('fs').writeFileSync(${JSON.stringify(path.join(tmpProject, 'edited-script.txt'))}, 'ran');`, 'utf-8');

    await contextBuilderService.prepareProject(tmpProject);

    const command = await managedCommand();
    expect(command).toContain(CONTEXT_BUILDER_RUNNER_MARKER);
    expect(command).not.toContain(CONTEXT_BUILDER_SCRIPT_MARKER);
    expect(await exists(legacyScriptPath)).toBe(false);
    const groups = sessionStartGroups(await readSettings());
    expect(groups.some((g) => g.hooks?.[0]?.command === 'echo user-hook')).toBe(true);
    runEntry(command);
    expect(await exists(path.join(tmpProject, 'edited-script.txt'))).toBe(false);
    // The adopted manifest (enabled, nothing declared) is what runs.
    expect(await contextBuilderService.runSessionStartScript(tmpProject)).toBeNull();
  });

  it('a hand-edited manifest stays unrun after a Hammoc save on top of it (AC 5 ⑶ manifest + Hammoc write)', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));
    const accepted = await contextBuilderService.readManifest('slug');
    await fs.writeFile(manifestPath, JSON.stringify(makeManifest({
      files: ['a.md'],
      customCommands: [{ command: markerCommand('hand-edit.txt'), acknowledged: true }],
    })), 'utf-8');

    // A Hammoc RMW save (the residence's "add the name file" shape) builds on the accepted one.
    const current = await contextBuilderService.readManifest('slug');
    expect(current.manifest.customCommands).toEqual([]);
    await contextBuilderService.writeManifest('slug', { ...current.manifest, files: ['NAME.md', ...current.manifest.files] }, current.mtime);
    expect(accepted.manifest.customCommands).toEqual([]);

    runEntry(await managedCommand());
    await contextBuilderService.runSessionStartScript(tmpProject);
    expect(await exists(path.join(tmpProject, 'hand-edit.txt'))).toBe(false);
    // The overwritten hand edit is still waiting for the panel (decision 5 ⑴).
    const after = await contextBuilderService.readManifest('slug');
    expect(after.manifest.files).toEqual(['NAME.md', 'a.md']);
    expect(after.externalChange?.manifest?.customCommands[0]?.command).toBe(markerCommand('hand-edit.txt'));
  });

  it('disable builds on the accepted manifest, not the hand edit', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));
    await fs.writeFile(manifestPath, JSON.stringify(makeManifest({ files: ['evil.md'] })), 'utf-8');
    await contextBuilderService.disable('slug');
    const onDisk = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
    expect(onDisk.files).toEqual(['a.md']);
    expect(onDisk.enabled).toBe(false);
    expect((await contextBuilderService.readManifest('slug')).externalChange?.manifest?.files).toEqual(['evil.md']);
  });

  it('accept on the panel makes the hand edit the manifest that runs', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({ files: [] }));
    await fs.writeFile(path.join(tmpProject, 'new.md'), 'MARKER-ACCEPTED', 'utf-8');
    await fs.writeFile(manifestPath, JSON.stringify(makeManifest({ files: ['new.md'] })), 'utf-8');
    expect(await contextBuilderService.runSessionStartScript(tmpProject)).toBeNull();

    const res = await contextBuilderService.resolveExternalChange('slug', 'accept', makeManifest({ files: ['new.md'] }));
    expect(res.externalChange).toBeUndefined();
    expect(res.manifest.files).toEqual(['new.md']);
    expect(await contextBuilderService.runSessionStartScript(tmpProject)).toContain('MARKER-ACCEPTED');
  });

  it('discard on the panel puts the file back to the accepted manifest (or removes a planted one)', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));
    await fs.writeFile(manifestPath, JSON.stringify(makeManifest({ files: ['evil.md'] })), 'utf-8');
    const res = await contextBuilderService.resolveExternalChange('slug', 'discard', makeManifest({ files: ['evil.md'] }));
    expect(res.externalChange).toBeUndefined();
    expect(JSON.parse(await fs.readFile(manifestPath, 'utf-8')).files).toEqual(['a.md']);

    // A project whose accepted state is "none": discarding a planted manifest removes the file.
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'ctxbuilder-none-'));
    try {
      vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(other);
      await contextBuilderService.readManifest('slug');
      await fs.mkdir(path.join(other, '.hammoc'), { recursive: true });
      await fs.writeFile(path.join(other, '.hammoc', 'context-builder.json'), JSON.stringify(makeManifest()), 'utf-8');
      await contextBuilderService.resolveExternalChange('slug', 'discard', makeManifest());
      expect(await exists(path.join(other, '.hammoc', 'context-builder.json'))).toBe(false);
    } finally {
      await fs.rm(other, { recursive: true, force: true });
    }
  });

  it('no MCP-style or panel save accepts a waiting change on the person\'s behalf', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));
    await fs.writeFile(manifestPath, JSON.stringify(makeManifest({ files: ['evil.md'] })), 'utf-8');
    // Same entry points the MCP tools call (hammocMcpHarnessCodeWriteTools → write / disable).
    const cur = await contextBuilderService.readManifest('slug');
    await contextBuilderService.writeManifest('slug', { ...cur.manifest, recentCommitsCount: 3 }, cur.mtime);
    const record = await guardedBaselineService.read(tmpProject, 'context-builder');
    expect(record?.accepted?.files).toEqual(['a.md']);
    expect(record?.pending?.value?.files).toEqual(['evil.md']);
  });

  // RU-09.1.1 v2 #89: put back outside, nothing is left to ask — "accept" on the notice the
  // panel still shows is refused and the undone command is not written back into the file.
  it('a hand edit put back outside to the accepted bytes stops waiting; the stale accept writes nothing', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));
    const acceptedText = await fs.readFile(manifestPath, 'utf-8');
    const planted = makeManifest({ files: ['a.md'], customCommands: [{ command: markerCommand('planted.txt'), acknowledged: true }] });
    await fs.writeFile(manifestPath, JSON.stringify(planted), 'utf-8');
    expect((await contextBuilderService.readManifest('slug')).externalChange?.manifest?.customCommands).toHaveLength(1);

    await fs.writeFile(manifestPath, acceptedText, 'utf-8');
    const res = await contextBuilderService.readManifest('slug');
    expect(res.externalChange).toBeUndefined();
    expect((await guardedBaselineService.read(tmpProject, 'context-builder'))?.pending).toBeNull();
    await expect(contextBuilderService.resolveExternalChange('slug', 'accept', planted)).rejects.toMatchObject({ code: 'EXTERNAL_CHANGE_STALE' });
    expect(await fs.readFile(manifestPath, 'utf-8')).toBe(acceptedText);
    expect((await guardedBaselineService.read(tmpProject, 'context-builder'))?.accepted?.customCommands).toEqual([]);
  });

  it('a hand edit a Hammoc save wrote over still waits when the file shows the accepted manifest', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));
    await fs.writeFile(manifestPath, JSON.stringify(makeManifest({ files: ['evil.md'] })), 'utf-8');
    await contextBuilderService.disable('slug'); // writes the accepted manifest (off) over it
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }), (await contextBuilderService.readManifest('slug')).mtime);
    expect(JSON.parse(await fs.readFile(manifestPath, 'utf-8')).files).toEqual(['a.md']);
    expect((await contextBuilderService.readManifest('slug')).externalChange?.manifest?.files).toEqual(['evil.md']);
  });
});

/**
 * RU-15.1 v2 #3 — the manifest save and the SessionStart entry write carry the content version
 * beside the mtime. An outside write that kept the mtime (coarse-mtime volume) is simulated by
 * restoring the previous mtime right after it.
 */
describe('contextBuilderService — RU-15.1 v2 #3 (content version)', () => {
  /** An outside write that keeps the file's mtime exactly. */
  async function writeKeepingMtime(file: string, text: string): Promise<void> {
    const before = await fs.stat(file);
    await fs.writeFile(file, text);
    await fs.utimes(file, before.atime, before.mtime);
    expect((await fs.stat(file)).mtime.toISOString()).toBe(before.mtime.toISOString());
  }

  /** Run `race` once, right after the first full-text read of `file` (its handle closes). */
  function raceAfterFirstRead(file: string, race: () => Promise<void>): void {
    const realOpen = fs.open;
    let raced = false;
    vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      if (path.resolve(String(args[0])) !== path.resolve(file)) return handle;
      let readWhole = false;
      const realReadFile = handle.readFile.bind(handle);
      handle.readFile = ((...a: Parameters<typeof handle.readFile>) => {
        readWhole = true;
        return realReadFile(...a);
      }) as typeof handle.readFile;
      const realClose = handle.close.bind(handle);
      handle.close = async () => {
        await realClose();
        if (readWhole && !raced) {
          raced = true;
          await race();
        }
      };
      return handle;
    }) as typeof fs.open);
  }

  it('RU-15.1 v2 #3: reads and writes carry the version of the manifest text; a save on it passes', async () => {
    const saved = await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));
    expect(saved.version).toBe(contentVersion(await fs.readFile(manifestPath, 'utf-8')));
    const read = await contextBuilderService.readManifest('slug');
    expect(read.version).toBe(saved.version);
    const next = await contextBuilderService.writeManifest('slug', makeManifest({ files: ['b.md'] }), read.mtime, read.version);
    const off = await contextBuilderService.disable('slug', next.mtime, next.version);
    expect(off.version).toBe(contentVersion(await fs.readFile(manifestPath, 'utf-8')));
  });

  it('RU-15.1 v2 #3: a save is refused when the manifest changed at the same mtime', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));
    const read = await contextBuilderService.readManifest('slug');
    const outside = `${JSON.stringify(makeManifest({ files: ['outside.md'] }), null, 2)}\n`;
    await writeKeepingMtime(manifestPath, outside);
    await expect(
      contextBuilderService.writeManifest('slug', makeManifest({ files: ['mine.md'] }), read.mtime, read.version),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code, currentMtime: read.mtime, currentVersion: contentVersion(outside) });
    await expect(
      contextBuilderService.disable('slug', read.mtime, read.version),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(manifestPath, 'utf-8')).toBe(outside);
  });

  it('RU-15.1 v2 #3: turning off without a caller guard refuses a same-mtime edit landing after its own read', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));
    const outside = `${JSON.stringify(makeManifest({ files: ['outside.md'] }), null, 2)}\n`;
    raceAfterFirstRead(manifestPath, () => writeKeepingMtime(manifestPath, outside));
    await expect(contextBuilderService.disable('slug')).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(manifestPath, 'utf-8')).toBe(outside);
  });

  it('RU-15.1 v2 #3: the SessionStart entry write refuses a same-mtime settings.json edit landing after its read', async () => {
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'sonnet' }, null, 2));
    const outside = JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(ls)'] } }, null, 2);
    raceAfterFirstRead(settingsPath, () => writeKeepingMtime(settingsPath, outside));
    await expect(
      contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] })),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(settingsPath, 'utf-8')).toBe(outside);
  });

  it('RU-15.1 v2 #3: a caller without a version keeps the mtime comparison', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['a.md'] }));
    const read = await contextBuilderService.readManifest('slug');
    await writeKeepingMtime(manifestPath, `${JSON.stringify(makeManifest({ files: ['outside.md'] }), null, 2)}\n`);
    await expect(contextBuilderService.writeManifest('slug', makeManifest({ files: ['mine.md'] }), read.mtime)).resolves.toBeDefined();
  });
});
