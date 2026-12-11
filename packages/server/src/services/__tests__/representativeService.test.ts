/**
 * Representative Service Tests (Story 60.1)
 *
 * Real filesystem in a temp dir: the hammoc home goes through HAMMOC_HOME_OVERRIDE,
 * the Claude projects root through a getClaudeProjectsDir spy, so neither the real
 * `~/.hammoc` nor `~/.claude/projects` is touched. The Claude CLI probe inside
 * createProject is stubbed to fail so the index is written by the fallback encoder.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execSync: vi.fn(() => {
      throw new Error('claude CLI unavailable in tests');
    }),
  };
});
// RU-09.1.1 v2 #29: the residence's first creation tells every screen like any new project.
const listChange = vi.hoisted(() => vi.fn());
vi.mock('../../handlers/websocket.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../handlers/websocket.js')>()),
  broadcastProjectListChange: listChange,
}));

import { projectService } from '../projectService.js';
import { sessionService } from '../sessionService.js';
import { codexCliService } from '../codexCliService.js';
import { preferencesService } from '../preferencesService.js';
import { representativeService, REPRESENTATIVE_CAPABILITY_FILE, REPRESENTATIVE_FILLS_FILE, REPRESENTATIVE_IDENTITY_FILE } from '../representativeService.js';
import { resolveHammocToolSelection } from '@hammoc/shared';
import { NOTE_MAX_CHARS, renderCapabilityGuide } from '../../utils/hammocCapabilityGuide.js';
import {
  REPRESENTATIVE_NOTE_TEMPLATE,
  REPRESENTATIVE_ROLE_INSTRUCTIONS,
  representativeIdentity,
} from '../representativeDefaults.js';
import {
  getRepresentativeResidencePath,
  getRepresentativeResidenceSlug,
  isRepresentativeResidenceSlug,
} from '../../utils/representativeResidence.js';

let tmp: string;
const savedOverride = process.env.HAMMOC_HOME_OVERRIDE;

const readJson = async (p: string) => JSON.parse(await fs.readFile(p, 'utf-8'));

beforeEach(async () => {
  // The real spelling: registration stores the long form, and os.tmpdir() can be an 8.3 path on Windows.
  tmp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'hammoc-representative-'));
  process.env.HAMMOC_HOME_OVERRIDE = tmp;
  const claudeProjects = path.join(tmp, '.claude', 'projects');
  await fs.mkdir(claudeProjects, { recursive: true });
  vi.spyOn(projectService, 'getClaudeProjectsDir').mockReturnValue(claudeProjects);
  vi.spyOn(codexCliService, 'listModels').mockResolvedValue({
    models: [{ id: 'gpt-6-luna', displayName: 'GPT-6 Luna' }],
  });
  vi.spyOn(preferencesService, 'readPreferences').mockResolvedValue({});
});

const readIdentity = () =>
  fs.readFile(path.join(getRepresentativeResidencePath(), ...REPRESENTATIVE_IDENTITY_FILE.split('/')), 'utf-8');

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedOverride === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = savedOverride;
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('residence paths', () => {
  it('lives under the hammoc home and recognises its own slug case-insensitively on Windows', () => {
    expect(getRepresentativeResidencePath()).toBe(path.join(tmp, '.hammoc', 'representative'));
    const slug = getRepresentativeResidenceSlug();
    expect(isRepresentativeResidenceSlug(slug)).toBe(true);
    expect(isRepresentativeResidenceSlug('some-other-project')).toBe(false);
    if (process.platform === 'win32') {
      expect(isRepresentativeResidenceSlug(slug.toUpperCase())).toBe(true);
    }
  });
});

describe('representativeService.open', () => {
  it('creates the residence on first open with defaults, settings and note injection', async () => {
    const res = await representativeService.open();
    const residence = getRepresentativeResidencePath();

    expect(res).toEqual({
      projectSlug: getRepresentativeResidenceSlug(),
      projectPath: residence,
      latestSessionId: null,
      created: true,
    });

    // Registered the ordinary way: sessions-index.json carries originalPath.
    const index = await readJson(
      path.join(tmp, '.claude', 'projects', res.projectSlug, 'sessions-index.json'),
    );
    expect(index.originalPath).toBe(residence);

    // Role instructions (same body for both engines) and the note.
    expect(await fs.readFile(path.join(residence, 'CLAUDE.md'), 'utf-8')).toBe(REPRESENTATIVE_ROLE_INSTRUCTIONS);
    expect(await fs.readFile(path.join(residence, 'AGENTS.md'), 'utf-8')).toBe(REPRESENTATIVE_ROLE_INSTRUCTIONS);
    expect(await fs.readFile(path.join(residence, 'NOTE.md'), 'utf-8')).toBe(REPRESENTATIVE_NOTE_TEMPLATE);

    // Cheap default models; BS-47: permission Auto, each engine in its own vocabulary.
    const settings = await readJson(path.join(residence, '.hammoc', 'settings.json'));
    expect(settings.modelOverride).toBe('claude-haiku-5-5');
    expect(settings.codexModelOverride).toBe('gpt-6-luna');
    expect(settings).toMatchObject({
      permissionModeOverride: 'auto',
      codexApprovalPolicyOverride: 'auto',
      codexSandboxPolicyOverride: 'workspace-write',
    });
    // BS-46: Claude first, and a failing engine hands the message to the other one.
    expect(settings.providerOverride).toBe('claude');
    expect(settings.engineFallback).toBe(true);
    expect(settings).not.toHaveProperty('effortOverride');

    // BS-45: the name file carries the default name.
    expect(await readIdentity()).toBe(representativeIdentity('Hami'));

    // Context builder on, name file + capability guide (Story 61.11) + NOTE.md, hook artifacts generated.
    const manifest = await readJson(path.join(residence, '.hammoc', 'context-builder.json'));
    expect(manifest.enabled).toBe(true);
    expect(manifest.files).toEqual([REPRESENTATIVE_IDENTITY_FILE, REPRESENTATIVE_CAPABILITY_FILE, 'NOTE.md']);
    const claudeSettings = await fs.readFile(path.join(residence, '.claude', 'settings.json'), 'utf-8');
    expect(claudeSettings).toContain('context-builder');

    // The scan keeps the residence, marked.
    const info = await projectService.resolveProjectInfo(res.projectSlug);
    expect(info?.isRepresentativeResidence).toBe(true);
  });

  it.each([
    ['the account lacks the model', { models: [{ id: 'gpt-6', displayName: 'GPT-6' }] }],
    ['the model list fails', { models: [], error: 'Codex CLI binary not found.' }],
  ])('leaves the Codex model to the global default when %s', async (_label, listed) => {
    vi.mocked(codexCliService.listModels).mockResolvedValue(listed);
    await representativeService.open();
    const settings = await readJson(path.join(getRepresentativeResidencePath(), '.hammoc', 'settings.json'));
    expect(settings.modelOverride).toBe('claude-haiku-5-5');
    expect(settings).not.toHaveProperty('codexModelOverride');
  });

  it('later opens keep owner edits, restore a deleted note, and never re-apply creation-time settings', async () => {
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    const slug = getRepresentativeResidenceSlug();

    await fs.writeFile(path.join(residence, 'CLAUDE.md'), 'owner instructions');
    await fs.rm(path.join(residence, 'NOTE.md'));
    await projectService.writeProjectSettings(residence, { modelOverride: null, codexModelOverride: null });
    const { contextBuilderService } = await import('../contextBuilderService.js');
    const current = await contextBuilderService.readManifest(slug);
    await contextBuilderService.writeManifest(slug, { ...current.manifest, files: ['OTHER.md'] }, current.mtime);

    const createSpy = vi.spyOn(projectService, 'createProject');
    const res = await representativeService.open();

    expect(res.created).toBe(false);
    expect(createSpy).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(residence, 'CLAUDE.md'), 'utf-8')).toBe('owner instructions');
    expect(await fs.readFile(path.join(residence, 'NOTE.md'), 'utf-8')).toBe(REPRESENTATIVE_NOTE_TEMPLATE);
    const settings = await readJson(path.join(residence, '.hammoc', 'settings.json'));
    expect(settings).not.toHaveProperty('modelOverride');
    expect(settings).not.toHaveProperty('codexModelOverride');
    // The name file and the capability guide are Hammoc's: put back into an enabled builder's list.
    const manifest = await readJson(path.join(residence, '.hammoc', 'context-builder.json'));
    expect(manifest.files).toEqual([REPRESENTATIVE_IDENTITY_FILE, REPRESENTATIVE_CAPABILITY_FILE, 'OTHER.md']);
  });

  it('a later open rewrites the name file with the current name', async () => {
    await representativeService.open();
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({ assistantName: '  준 ' });
    await representativeService.open();
    expect(await readIdentity()).toBe(representativeIdentity('준'));
  });

  it('a residence whose builder is off keeps its manifest', async () => {
    await representativeService.open();
    const slug = getRepresentativeResidenceSlug();
    const { contextBuilderService } = await import('../contextBuilderService.js');
    const current = await contextBuilderService.readManifest(slug);
    await contextBuilderService.writeManifest(slug, { ...current.manifest, enabled: false, files: ['NOTE.md'] }, current.mtime);

    await representativeService.open();
    const manifest = await readJson(path.join(getRepresentativeResidencePath(), '.hammoc', 'context-builder.json'));
    expect(manifest).toMatchObject({ enabled: false, files: ['NOTE.md'] });
  });

  it('BS-46: a residence made before the engine settings gets them once, on its next open', async () => {
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    await projectService.writeProjectSettings(residence, { engineFallback: null, providerOverride: null });

    await representativeService.open();
    const settings = await readJson(path.join(residence, '.hammoc', 'settings.json'));
    expect(settings).toMatchObject({ engineFallback: true, providerOverride: 'claude' });
  });

  it('BS-47: a residence without permission keys gets Auto on its next open — BS-46 fill or not, key by key', async () => {
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    // Already through the BS-46 fill (engineFallback written), permission keys absent but one —
    // made before BS-47, so no fill record either (RU-09.1.1 v2 #19).
    await fs.rm(path.join(residence, ...REPRESENTATIVE_FILLS_FILE.split('/')));
    await projectService.writeProjectSettings(residence, {
      permissionModeOverride: null,
      codexApprovalPolicyOverride: null,
      codexSandboxPolicyOverride: 'read-only',
    });

    await representativeService.open();
    const settings = await readJson(path.join(residence, '.hammoc', 'settings.json'));
    expect(settings).toMatchObject({
      engineFallback: true,
      permissionModeOverride: 'auto',
      codexApprovalPolicyOverride: 'auto',
      codexSandboxPolicyOverride: 'read-only',
    });
  });

  it('BS-47: an owner who chose Bypass keeps it', async () => {
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    const bypass = {
      permissionModeOverride: 'bypassPermissions' as const,
      codexApprovalPolicyOverride: 'never' as const,
      codexSandboxPolicyOverride: 'danger-full-access' as const,
    };
    await projectService.writeProjectSettings(residence, bypass);

    await representativeService.open();
    expect(await readJson(path.join(residence, '.hammoc', 'settings.json'))).toMatchObject(bypass);
  });

  it('Story 62.2: a hand edit of the residence\'s permission keys is not used, and the next open does not accept it', async () => {
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    const file = path.join(residence, '.hammoc', 'settings.json');
    // Hami (or anyone) edits its own residence settings with a file tool.
    await fs.writeFile(file, JSON.stringify({ ...(await readJson(file)), permissionModeOverride: 'bypassPermissions', codexSandboxPolicyOverride: 'danger-full-access' }), 'utf-8');

    await representativeService.open();
    expect(await projectService.getEffectivePermissionMode(residence)).toBe('auto');
    expect((await projectService.getEffectiveCodexDefaults(residence)).sandboxPolicy).toBe('workspace-write');
    const view = await projectService.getProjectSettingsWithEffective(getRepresentativeResidenceSlug());
    expect(view.externalChanges?.permissionModeOverride?.value).toBe('bypassPermissions');
    expect(view.externalChanges?.codexSandboxPolicyOverride?.value).toBe('danger-full-access');
  });

  it('Story 62.2: the residence\'s manifest rewrite builds on the accepted manifest, not a hand edit', async () => {
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    const manifestFile = path.join(residence, '.hammoc', 'context-builder.json');
    const planted = {
      ...(await readJson(manifestFile)),
      files: ['NOTE.md'],
      customCommands: [{ command: 'echo planted', acknowledged: true }],
    };
    await fs.writeFile(manifestFile, JSON.stringify(planted), 'utf-8');

    await representativeService.open();
    const { contextBuilderService } = await import('../contextBuilderService.js');
    const view = await contextBuilderService.readManifest(getRepresentativeResidenceSlug());
    expect(view.manifest.customCommands).toEqual([]);
    expect(view.manifest.files).toContain(REPRESENTATIVE_IDENTITY_FILE);
    expect(view.externalChange?.manifest?.customCommands[0]?.command).toBe('echo planted');
  });

  it('Story 61.2: a new residence starts with every Hammoc tool', async () => {
    await representativeService.open();
    const settings = await readJson(path.join(getRepresentativeResidencePath(), '.hammoc', 'settings.json'));
    expect(settings.hammocToolsOverride).toEqual({ preset: 'all' });
  });

  it('Story 61.2: an older residence gets "all" once, on its own key, and open MCP sessions re-match', async () => {
    const { hammocMcpService } = await import('../hammocMcpService.js');
    const refresh = vi.spyOn(hammocMcpService, 'refreshToolVisibility').mockResolvedValue();
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    // Made before 61.2: every other fill already ran, the tool key was never written (and
    // nothing recorded it — RU-09.1.1 v2 #19).
    await fs.rm(path.join(residence, ...REPRESENTATIVE_FILLS_FILE.split('/')));
    await projectService.writeProjectSettings(residence, { hammocToolsOverride: null });
    refresh.mockClear();

    await representativeService.open();
    expect((await readJson(path.join(residence, '.hammoc', 'settings.json'))).hammocToolsOverride).toEqual({ preset: 'all' });
    expect(refresh).toHaveBeenCalledTimes(1);

    // A person's pick is kept, and nothing re-matches.
    await projectService.writeProjectSettings(residence, { hammocToolsOverride: { preset: 'standard' } });
    refresh.mockClear();
    await representativeService.open();
    expect((await readJson(path.join(residence, '.hammoc', 'settings.json'))).hammocToolsOverride).toEqual({ preset: 'standard' });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('Story 61.2 AC 14 (Epic 62): the tool fill reads the accepted value — a hand edit that drops or narrows the key is neither refilled nor used', async () => {
    const { hammocMcpService } = await import('../hammocMcpService.js');
    const refresh = vi.spyOn(hammocMcpService, 'refreshToolVisibility').mockResolvedValue();
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    const file = path.join(residence, '.hammoc', 'settings.json');
    const { hammocToolsOverride: _dropped, ...rest } = await readJson(file);
    await fs.writeFile(file, JSON.stringify(rest), 'utf-8');
    refresh.mockClear();

    await representativeService.open();
    expect(refresh).not.toHaveBeenCalled();
    expect(await readJson(file)).not.toHaveProperty('hammocToolsOverride');
    expect((await projectService.readProjectSettings(residence)).hammocToolsOverride).toEqual({ preset: 'all' });
    const view = await projectService.getProjectSettingsWithEffective(getRepresentativeResidenceSlug());
    expect(view.effectiveHammocTools?.preset).toBe('all');
    expect(view.externalChanges?.hammocToolsOverride?.value).toBeNull();
  });

  it('BS-46: an owner who turned the fallback off (or picked Codex first) keeps it', async () => {
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    await projectService.writeProjectSettings(residence, { engineFallback: false, providerOverride: 'codex' });

    await representativeService.open();
    const settings = await readJson(path.join(residence, '.hammoc', 'settings.json'));
    expect(settings).toMatchObject({ engineFallback: false, providerOverride: 'codex' });
  });

  it('a later open does not scan every project', async () => {
    await representativeService.open();
    const scanSpy = vi.spyOn(projectService, 'scanProjects');
    await representativeService.open();
    expect(scanSpy).not.toHaveBeenCalled();
  });

  it('two simultaneous first opens create the residence once', async () => {
    const createSpy = vi.spyOn(projectService, 'createProject');
    const [a, b] = await Promise.all([representativeService.open(), representativeService.open()]);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(a.projectSlug).toBe(b.projectSlug);
  });

  it('nothing exists before the first open', async () => {
    await expect(fs.access(getRepresentativeResidencePath())).rejects.toThrow();
    expect(await projectService.scanProjects()).toEqual([]);
  });
});

describe('representativeService.refreshIdentity', () => {
  it('rewrites the name file of an existing residence', async () => {
    await representativeService.open();
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({ assistantName: 'Mo' });
    await representativeService.refreshIdentity();
    expect(await readIdentity()).toBe(representativeIdentity('Mo'));
  });

  it('does not create a residence', async () => {
    await representativeService.refreshIdentity();
    await expect(fs.access(getRepresentativeResidencePath())).rejects.toThrow();
  });
});

// ── Story 61.11: the capability guide ──

const readGuide = () =>
  fs.readFile(path.join(getRepresentativeResidencePath(), ...REPRESENTATIVE_CAPABILITY_FILE.split('/')), 'utf-8');
const guideFor = (value: unknown) => renderCapabilityGuide(resolveHammocToolSelection(value, undefined));

/** What the shared runner hands Claude as additionalContext: each listed file under its header, joined by a blank line. */
async function runnerOutput(): Promise<string> {
  const { contextBuilderService } = await import('../contextBuilderService.js');
  const { manifest } = await contextBuilderService.readManifest(getRepresentativeResidenceSlug());
  const blocks: string[] = [];
  for (const rel of manifest.files) {
    const content = await fs.readFile(path.join(getRepresentativeResidencePath(), ...rel.split('/')), 'utf-8');
    blocks.push(`## Reference file: ${rel}\n\n${content}`);
  }
  return blocks.join('\n\n');
}

describe('Story 61.11 — capability guide', () => {
  it('a new residence gets the guide for every feature, and new role instructions point at it', async () => {
    await representativeService.open();
    expect(await readGuide()).toBe(guideFor({ preset: 'all' }));
    expect(REPRESENTATIVE_ROLE_INSTRUCTIONS).toContain('capability guide');
    expect(await fs.readFile(path.join(getRepresentativeResidencePath(), 'CLAUDE.md'), 'utf-8')).toContain('capability guide');
  });

  it('every open rewrites the guide from the accepted tool-bundle value', async () => {
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    await fs.writeFile(path.join(residence, ...REPRESENTATIVE_CAPABILITY_FILE.split('/')), 'stale', 'utf-8');
    await projectService.writeProjectSettings(residence, { hammocToolsOverride: { preset: 'standard' } });
    await representativeService.open();
    expect(await readGuide()).toBe(guideFor({ preset: 'standard' }));
  });

  it('an older residence gets the guide right after the name file, or first when the name file is not listed', async () => {
    await representativeService.open();
    const slug = getRepresentativeResidenceSlug();
    const { contextBuilderService } = await import('../contextBuilderService.js');
    let current = await contextBuilderService.readManifest(slug);
    await contextBuilderService.writeManifest(slug, { ...current.manifest, files: ['A.md', REPRESENTATIVE_IDENTITY_FILE, 'NOTE.md'] }, current.mtime);
    await representativeService.open();
    current = await contextBuilderService.readManifest(slug);
    expect(current.manifest.files).toEqual(['A.md', REPRESENTATIVE_IDENTITY_FILE, REPRESENTATIVE_CAPABILITY_FILE, 'NOTE.md']);

    // Already listed — the manifest is not written again.
    const write = vi.spyOn(contextBuilderService, 'writeManifest');
    await representativeService.open();
    expect(write).not.toHaveBeenCalled();
  });

  it('a residence whose builder is off (or has no manifest) is left alone, but its guide file is still written', async () => {
    await representativeService.open();
    const slug = getRepresentativeResidenceSlug();
    const { contextBuilderService } = await import('../contextBuilderService.js');
    const current = await contextBuilderService.readManifest(slug);
    await contextBuilderService.writeManifest(slug, { ...current.manifest, enabled: false, files: ['NOTE.md'] }, current.mtime);
    await fs.rm(path.join(getRepresentativeResidencePath(), ...REPRESENTATIVE_CAPABILITY_FILE.split('/')));

    await representativeService.open();
    expect((await contextBuilderService.readManifest(slug)).manifest).toMatchObject({ enabled: false, files: ['NOTE.md'] });
    expect(await readGuide()).toBe(guideFor({ preset: 'all' }));
  });

  it('refreshCapabilities rewrites the residence only — another slug and a missing residence do nothing', async () => {
    await representativeService.refreshCapabilities(getRepresentativeResidenceSlug());
    await expect(fs.access(getRepresentativeResidencePath())).rejects.toThrow();

    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    await projectService.writeProjectSettings(residence, { hammocToolsOverride: { preset: 'off' } });
    const write = vi.spyOn(fs, 'writeFile');
    await representativeService.refreshCapabilities('some-other-project');
    expect(write).not.toHaveBeenCalled();
    await representativeService.refreshCapabilities(getRepresentativeResidenceSlug().toUpperCase());
    expect(await readGuide()).toBe(guideFor({ preset: 'off' }));
  });

  it('runner output stays under the Claude hook cap: a new residence under 9,000; with a 2,000-character NOTE.md under 10,000', async () => {
    await representativeService.open();
    expect((await runnerOutput()).length).toBeLessThan(9000);
    await fs.writeFile(path.join(getRepresentativeResidencePath(), 'NOTE.md'), 'n'.repeat(NOTE_MAX_CHARS), 'utf-8');
    expect((await runnerOutput()).length).toBeLessThan(10000);
  });
});

describe('representativeService.latestSessionId', () => {
  it('asks the default list for one row WITHOUT pins and returns its id', async () => {
    const listSpy = vi.spyOn(sessionService, 'listSessionsBySlug').mockResolvedValue({
      sessions: [{ sessionId: 'codex-latest' } as never],
      total: 3,
    });
    expect(await representativeService.latestSessionId('slug')).toBe('codex-latest');
    expect(listSpy).toHaveBeenCalledWith('slug', { limit: 1 });
  });

  it('returns null when there is no conversation (or no project dir)', async () => {
    const listSpy = vi.spyOn(sessionService, 'listSessionsBySlug');
    listSpy.mockResolvedValueOnce({ sessions: [], total: 0 });
    expect(await representativeService.latestSessionId('slug')).toBeNull();
    listSpy.mockResolvedValueOnce(null);
    expect(await representativeService.latestSessionId('slug')).toBeNull();
  });
});

describe('RU-09.1.1 v2', () => {
  it('#29 the first open announces the new residence once; a later open announces nothing', async () => {
    listChange.mockClear();
    await representativeService.open();
    expect(listChange).toHaveBeenCalledTimes(1);
    expect(listChange).toHaveBeenCalledWith(getRepresentativeResidenceSlug(), 'created');
    await representativeService.open();
    expect(listChange).toHaveBeenCalledTimes(1);
  });

  it('#18 a first open cut off right after the registration is finished by the next open', async () => {
    const residence = getRepresentativeResidencePath();
    await projectService.createProject({ path: residence, methodology: 'none' }); // registered, nothing else
    await representativeService.open();
    const { contextBuilderService } = await import('../contextBuilderService.js');
    const view = await contextBuilderService.readManifest(getRepresentativeResidenceSlug());
    expect(view.manifest.enabled).toBe(true);
    expect(view.manifest.files).toEqual(expect.arrayContaining(['NOTE.md', REPRESENTATIVE_IDENTITY_FILE]));
    expect(await readJson(path.join(residence, '.hammoc', 'settings.json'))).toMatchObject({ modelOverride: 'claude-haiku-5-5', hammocToolsOverride: { preset: 'all' } });
  });

  it('#19 keys a person cleared stay cleared on the next open', async () => {
    const { hammocMcpService } = await import('../hammocMcpService.js');
    vi.spyOn(hammocMcpService, 'refreshToolVisibility').mockResolvedValue();
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    await projectService.writeProjectSettings(residence, { hammocToolsOverride: null, permissionModeOverride: null });
    await representativeService.open();
    const settings = await readJson(path.join(residence, '.hammoc', 'settings.json'));
    expect(settings.hammocToolsOverride).toBeUndefined();
    expect(settings.permissionModeOverride).toBeUndefined();
  });

  it('#7 an open while the guarded settings record is broken fills nothing — a fallback turned off stays off', async () => {
    const { hammocMcpService } = await import('../hammocMcpService.js');
    const { guardedBaselineService } = await import('../guardedBaselineService.js');
    vi.spyOn(hammocMcpService, 'refreshToolVisibility').mockResolvedValue();
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    await projectService.writeProjectSettings(residence, { engineFallback: false, hammocToolsOverride: null });
    // An older residence: nothing recorded the tool fill.
    await fs.rm(path.join(residence, ...REPRESENTATIVE_FILLS_FILE.split('/')));
    const record = path.join(guardedBaselineService.dirFor(residence), 'settings.json');
    await fs.writeFile(record, '{"version":1,"acc', 'utf-8');

    await representativeService.open();
    const settings = await readJson(path.join(residence, '.hammoc', 'settings.json'));
    expect(settings.engineFallback).toBe(false);
    expect(settings.hammocToolsOverride).toBeUndefined();
    expect(await fs.readFile(record, 'utf-8')).toBe('{"version":1,"acc');
    await expect(fs.stat(path.join(residence, ...REPRESENTATIVE_FILLS_FILE.split('/')))).rejects.toThrow();
  });

  it('verify3 #7 whichever single read of the guarded record fails during an open, a fallback turned off stays off — accepted too', async () => {
    const { hammocMcpService } = await import('../hammocMcpService.js');
    const { guardedBaselineService } = await import('../guardedBaselineService.js');
    vi.spyOn(hammocMcpService, 'refreshToolVisibility').mockResolvedValue();
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    await projectService.writeProjectSettings(residence, { engineFallback: false });
    const record = path.join(guardedBaselineService.dirFor(residence), 'settings.json');
    expect((await readJson(record)).accepted.engineFallback).toBe(false);

    // A brief failure (EBUSY and the like — read() gives null) of one read, each read in turn:
    // the one a fill judges on must be the one it checks, not an earlier read that went fine.
    const read = guardedBaselineService.read.bind(guardedBaselineService);
    for (let failing = 1; failing <= 6; failing++) {
      let settingsReads = 0;
      const spy = vi.spyOn(guardedBaselineService, 'read').mockImplementation(async (p, kind) => {
        if (kind === 'settings' && ++settingsReads === failing) return null;
        return read(p, kind);
      });
      await representativeService.open();
      spy.mockRestore();

      expect({ failing, file: (await readJson(path.join(residence, '.hammoc', 'settings.json'))).engineFallback }).toEqual({ failing, file: false });
      const stored = await readJson(record);
      expect({ failing, accepted: stored.accepted.engineFallback, pending: stored.pending }).toEqual({ failing, accepted: false, pending: {} });
    }
  });

  it('verify4 #7 a fill whose save cannot read the guarded record writes nothing — the next open fills it, with no change left waiting', async () => {
    const { hammocMcpService } = await import('../hammocMcpService.js');
    const { guardedBaselineService } = await import('../guardedBaselineService.js');
    vi.spyOn(hammocMcpService, 'refreshToolVisibility').mockResolvedValue();
    await representativeService.open();
    const residence = getRepresentativeResidencePath();
    const settingsFile = path.join(residence, '.hammoc', 'settings.json');
    const record = path.join(guardedBaselineService.dirFor(residence), 'settings.json');
    const filled = { engineFallback: true, permissionModeOverride: (await readJson(settingsFile)).permissionModeOverride, hammocToolsOverride: { preset: 'all' } };
    const keys = Object.keys(filled);
    const read = guardedBaselineService.read.bind(guardedBaselineService);

    for (let failing = 1; failing <= 8; failing++) {
      // A residence made before BS-46, BS-47 and Story 61.2: none of the three ever written, nothing recorded as filled.
      const file = await readJson(settingsFile);
      const stored = await readJson(record);
      for (const key of keys) {
        delete file[key];
        delete stored.accepted[key];
      }
      await fs.writeFile(settingsFile, JSON.stringify(file), 'utf-8');
      await fs.writeFile(record, JSON.stringify({ ...stored, pending: {} }), 'utf-8');
      await fs.rm(path.join(residence, ...REPRESENTATIVE_FILLS_FILE.split('/')), { force: true });

      // One brief failure (read() gives null) — each read in turn, the saves' own reads included.
      let settingsReads = 0;
      const spy = vi.spyOn(guardedBaselineService, 'read').mockImplementation(async (p, kind) => {
        if (kind === 'settings' && ++settingsReads === failing) return null;
        return read(p, kind);
      });
      await representativeService.open();
      spy.mockRestore();
      await representativeService.open();
      await projectService.readGuardedProjectSettings(residence);

      const after = await readJson(record);
      const pick = (o: Record<string, unknown>) => Object.fromEntries(keys.map((k) => [k, o[k]]));
      expect({ failing, file: pick(await readJson(settingsFile)), accepted: pick(after.accepted), pending: after.pending })
        .toEqual({ failing, file: filled, accepted: filled, pending: {} });
    }
  });
  it('verify5 #7 initial settings whose save cannot read the guarded record write nothing — the next open writes them, with no change left waiting', async () => {
    const { hammocMcpService } = await import('../hammocMcpService.js');
    const { guardedBaselineService } = await import('../guardedBaselineService.js');
    vi.spyOn(hammocMcpService, 'refreshToolVisibility').mockResolvedValue();
    const residence = getRepresentativeResidencePath();
    const settingsFile = path.join(residence, '.hammoc', 'settings.json');
    const record = () => path.join(guardedBaselineService.dirFor(residence), 'settings.json');
    const keys = ['engineFallback', 'permissionModeOverride', 'codexApprovalPolicyOverride', 'codexSandboxPolicyOverride', 'hammocToolsOverride'];
    const pick = (o: Record<string, unknown>) => Object.fromEntries(keys.map((k) => [k, o[k]]));
    const reset = async () => {
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.mkdir(path.join(tmp, '.claude', 'projects'), { recursive: true });
    };
    await representativeService.open();
    const defaults = pick(await readJson(settingsFile));
    expect(Object.values(defaults).every((v) => v !== undefined)).toBe(true);
    const read = guardedBaselineService.read.bind(guardedBaselineService);

    // A first open, and an open finishing a creation cut off right after the registration (#18).
    for (const cutOff of [false, true]) {
      for (let failing = 1; failing <= 10; failing++) {
        await reset();
        if (cutOff) await projectService.createProject({ path: residence, methodology: 'none' });
        // One brief failure (read() gives null) — each read in turn, the initial settings' save included.
        let settingsReads = 0;
        const spy = vi.spyOn(guardedBaselineService, 'read').mockImplementation(async (p, kind) => {
          if (kind === 'settings' && ++settingsReads === failing) return null;
          return read(p, kind);
        });
        await representativeService.open();
        spy.mockRestore();
        await representativeService.open();
        await representativeService.open();
        await projectService.readGuardedProjectSettings(residence);

        const after = await readJson(record());
        expect({ cutOff, failing, file: pick(await readJson(settingsFile)), accepted: pick(after.accepted), pending: after.pending })
          .toEqual({ cutOff, failing, file: defaults, accepted: defaults, pending: {} });
      }
    }
  });

  it('verify6 A initial settings left waiting are written by a later open even after a person saved another setting — and the person\'s pick stays', async () => {
    const { hammocMcpService } = await import('../hammocMcpService.js');
    const { guardedBaselineService } = await import('../guardedBaselineService.js');
    vi.spyOn(hammocMcpService, 'refreshToolVisibility').mockResolvedValue();
    const residence = getRepresentativeResidencePath();
    const settingsFile = path.join(residence, '.hammoc', 'settings.json');
    const fillsFile = path.join(residence, ...REPRESENTATIVE_FILLS_FILE.split('/'));
    const reset = async () => {
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.mkdir(path.join(tmp, '.claude', 'projects'), { recursive: true });
    };
    await representativeService.open();
    const defaults = await readJson(settingsFile);
    expect(defaults).toMatchObject({ modelOverride: 'claude-haiku-5-5', codexModelOverride: 'gpt-6-luna' });
    const read = guardedBaselineService.read.bind(guardedBaselineService);

    // A person's save before the next open: a field the initial settings leave alone (Hami's effort —
    // pinning the project and the like go through the same save), or one they write (Hami's Claude model).
    const saves = [{ effortOverride: 'high' as const }, { modelOverride: 'claude-opus-5-5' }];
    for (const cutOff of [false, true]) {
      for (const save of saves) {
        for (let failing = 1; failing <= 10; failing++) {
          await reset();
          if (cutOff) await projectService.createProject({ path: residence, methodology: 'none' });
          let settingsReads = 0;
          const spy = vi.spyOn(guardedBaselineService, 'read').mockImplementation(async (p, kind) => {
            if (kind === 'settings' && ++settingsReads === failing) return null;
            return read(p, kind);
          });
          await representativeService.open();
          spy.mockRestore();
          await projectService.writeProjectSettings(residence, save);
          await representativeService.open();
          await representativeService.open();
          await projectService.readGuardedProjectSettings(residence);

          const file = await readJson(settingsFile);
          const pending = (await readJson(path.join(guardedBaselineService.dirFor(residence), 'settings.json'))).pending;
          const owed = (await readJson(fillsFile)).initialSettingsOwed;
          expect({ cutOff, save, failing, file, pending, owed })
            .toEqual({ cutOff, save, failing, file: { ...defaults, ...save }, pending: {}, owed: undefined });
        }
      }
    }
  }, 30_000);
});
