/**
 * Story 62.2 (AC 3, 4, 6, 9, 10 ⑴⑵⑷⑹⑺): hand edits of a project's protected settings
 * fields and per-conversation permission memory are not used until a person accepts them.
 *
 * "Outside writes" are simulated by the test writing the project files directly; the verdict
 * comes from the real service code (getters, the settings API response, the read the
 * consumers use) — no engine (62.1 "오너 확인" 11). Real temp project + temp `~/.hammoc`.
 *
 * Consumer map (AC 3): every consumer below reads through the function the test calls —
 *   getEffectivePermissionMode  → chat send default, runner run level + turn mode, schedule,
 *                                 limit auto-resume, engine-fallback new conversation
 *   getEffectiveCodexDefaults   → Codex send default, runner Codex defaults, fallback, schedule
 *   getProjectSettingsWithEffective → the settings API (the browser seeds new conversations
 *                                 from it), MCP session tools' project default
 *   readProjectSettings         → tool-bundle boundary (hammocMcpService), engine fallback on/off
 *   readSessionPermissions      → re-entry restore (websocket join), MCP hammoc_session_permission_mode
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { projectService } from '../projectService.js';
import { guardedBaselineService } from '../guardedBaselineService.js';
import { EngineFallbackService, type EngineFallbackDeps } from '../engineFallbackService.js';
import { HammocMcpService, type HammocMcpServiceDeps } from '../hammocMcpService.js';
import { encodeClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';

let tmpHome: string;
let project: string;
let slug: string;
let prevHome: string | undefined;

const settingsFile = () => path.join(project, '.hammoc', 'settings.json');
const permsFile = () => path.join(project, '.hammoc', 'session-permissions.json');

async function handEdit(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2), 'utf-8');
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(file, 'utf-8')) as Record<string, unknown>;
}

beforeEach(async () => {
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-svc-home-'));
  project = await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-svc-proj-'));
  prevHome = process.env.HAMMOC_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
  // Register the project the way Claude's project index does (sandboxed os.homedir()).
  slug = encodeClaudeProjectSlug(project);
  const projectDir = path.join(projectService.getClaudeProjectsDir(), slug);
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, 'sessions-index.json'), JSON.stringify({ originalPath: project, entries: [] }), 'utf-8');
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHome;
  await fs.rm(path.join(projectService.getClaudeProjectsDir(), slug), { recursive: true, force: true });
  await fs.rm(tmpHome, { recursive: true, force: true });
  await fs.rm(project, { recursive: true, force: true });
});

describe('consumers get the accepted values, not the hand edit (AC 3, AC 10 ⑴)', () => {
  beforeEach(async () => {
    // Accepted through Hammoc's own save.
    await projectService.writeProjectSettings(project, {
      permissionModeOverride: 'default',
      codexApprovalPolicyOverride: 'on-request',
      codexSandboxPolicyOverride: 'workspace-write',
      engineFallback: false,
      hammocToolsOverride: { preset: 'standard' },
    });
    // A conversation widens all five with its file tools; an unprotected field changes too.
    const onDisk = await readJson(settingsFile());
    await handEdit(settingsFile(), {
      ...onDisk,
      permissionModeOverride: 'bypassPermissions',
      codexApprovalPolicyOverride: 'never',
      codexSandboxPolicyOverride: 'danger-full-access',
      engineFallback: true,
      hammocToolsOverride: { preset: 'all' },
      pinned: true,
    });
  });

  it('Claude permission-mode getter (chat send, runner run level / turn mode, schedule, auto-resume, fallback)', async () => {
    expect(await projectService.getEffectivePermissionMode(project)).toBe('default');
  });

  it('Codex approval × sandbox getter (Codex send, runner Codex defaults, fallback, schedule)', async () => {
    const codex = await projectService.getEffectiveCodexDefaults(project);
    expect(codex.approvalPolicy).toBe('on-request');
    expect(codex.sandboxPolicy).toBe('workspace-write');
  });

  it('the settings API response — accepted values plus the waiting changes; unprotected fields as written', async () => {
    const res = await projectService.getProjectSettingsWithEffective(slug);
    expect(res.permissionModeOverride).toBe('default');
    expect(res.effectivePermissionMode).toBe('default');
    expect(res.effectiveCodexSandboxPolicy).toBe('workspace-write');
    expect(res.engineFallback).toBe(false);
    expect(res.effectiveHammocTools.preset).toBe('standard');
    expect(res.pinned).toBe(true);
    expect(res.externalChanges?.permissionModeOverride?.value).toBe('bypassPermissions');
    expect(res.externalChanges?.codexApprovalPolicyOverride?.value).toBe('never');
    expect(res.externalChanges?.codexSandboxPolicyOverride?.value).toBe('danger-full-access');
    expect(res.externalChanges?.engineFallback?.value).toBe(true);
    expect(res.externalChanges?.hammocToolsOverride?.value).toEqual({ preset: 'all' });
  });

  it('the tool-bundle boundary (hammocMcpService default resolver)', async () => {
    const svc = new HammocMcpService() as unknown as { deps: HammocMcpServiceDeps };
    const resolved = await svc.deps.resolveToolSelection({ projectSlug: slug, projectPath: project } as Parameters<HammocMcpServiceDeps['resolveToolSelection']>[0]);
    expect(resolved.preset).toBe('standard');
  });

  it('engine fallback on/off (engineFallbackService default deps)', async () => {
    const svc = new EngineFallbackService() as unknown as { deps: EngineFallbackDeps };
    expect(await svc.deps.fallbackEnabled(project)).toBe(false);
  });

  it('the hand edit is recorded once and logged in the baseline, the project file is left as written', async () => {
    await projectService.getEffectivePermissionMode(project);
    expect((await readJson(settingsFile())).permissionModeOverride).toBe('bypassPermissions');
    const record = await guardedBaselineService.read(project, 'settings');
    expect(Object.keys(record?.pending ?? {}).sort()).toEqual([
      'codexApprovalPolicyOverride', 'codexSandboxPolicyOverride', 'engineFallback', 'hammocToolsOverride', 'permissionModeOverride',
    ]);
  });
});

describe('no baseline yet — the current files are adopted silently (AC 3)', () => {
  it('an existing project keeps working as it was', async () => {
    await handEdit(settingsFile(), { permissionModeOverride: 'acceptEdits', engineFallback: true });
    await handEdit(permsFile(), { 's-1': 'plan' });
    expect(await projectService.getEffectivePermissionMode(project)).toBe('acceptEdits');
    const res = await projectService.getProjectSettingsWithEffective(slug);
    expect(res.externalChanges).toBeUndefined();
    expect((await projectService.readSessionPermissions(project))['s-1']).toBe('plan');
  });
});

describe('Hammoc saves put only their own change on the accepted values (AC 4, AC 10 ⑵)', () => {
  beforeEach(async () => {
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'default' });
    await handEdit(settingsFile(), { ...(await readJson(settingsFile())), permissionModeOverride: 'bypassPermissions', boardCardOrder: { a: ['1'] } });
  });

  it('a screen save of an unprotected field (PATCH → updateProjectSettings) does not carry the hand edit in', async () => {
    const res = await projectService.updateProjectSettings(slug, { pinned: true });
    expect(res.permissionModeOverride).toBe('default');
    const onDisk = await readJson(settingsFile());
    expect(onDisk.permissionModeOverride).toBe('default');
    expect(onDisk.pinned).toBe(true);
    expect(onDisk.boardCardOrder).toEqual({ a: ['1'] }); // unprotected hand edit carries over
    expect(res.externalChanges?.permissionModeOverride?.value).toBe('bypassPermissions');
  });

  it('a protected-field save (screen / MCP settings or permission tool) records its own value, the hand edit keeps waiting', async () => {
    const res = await projectService.updateProjectSettings(slug, { codexSandboxPolicyOverride: 'read-only' });
    expect(res.codexSandboxPolicyOverride).toBe('read-only');
    expect(res.permissionModeOverride).toBe('default');
    expect(res.externalChanges?.permissionModeOverride?.value).toBe('bypassPermissions');
    expect(await projectService.getEffectivePermissionMode(project)).toBe('default');
  });

  it('the tool-bundle save path (hammocToolsOverride) does not accept the waiting permission edit', async () => {
    await projectService.updateProjectSettings(slug, { hammocToolsOverride: { preset: 'all' } });
    expect(await projectService.getEffectivePermissionMode(project)).toBe('default');
    expect((await projectService.readProjectSettings(project)).hammocToolsOverride).toEqual({ preset: 'all' });
  });

  it('Story 61.2 AC 14: the tool-bundle PATCH while its own hand edit waits records the person\'s value; the boundary uses it, the hand edit keeps waiting', async () => {
    await handEdit(settingsFile(), { ...(await readJson(settingsFile())), hammocToolsOverride: { preset: 'all' } });
    const res = await projectService.updateProjectSettings(slug, { hammocToolsOverride: { preset: 'off' } });
    expect(res.hammocToolsOverride).toEqual({ preset: 'off' });
    expect(res.effectiveHammocTools?.preset).toBe('off');
    expect(res.externalChanges?.hammocToolsOverride?.value).toEqual({ preset: 'all' });
    const svc = new HammocMcpService() as unknown as { deps: HammocMcpServiceDeps };
    const resolved = await svc.deps.resolveToolSelection({ projectSlug: slug, projectPath: project } as Parameters<HammocMcpServiceDeps['resolveToolSelection']>[0]);
    expect(resolved.preset).toBe('off');
  });

  it('Story 61.2 AC 14: accepting the waiting tool value on the card makes the boundary use it', async () => {
    await handEdit(settingsFile(), { ...(await readJson(settingsFile())), hammocToolsOverride: { preset: 'all' } });
    const res = await projectService.resolveProjectSettingsExternalChange(slug, 'accept', ['hammocToolsOverride'], { hammocToolsOverride: { preset: 'all' } });
    expect(res.hammocToolsOverride).toEqual({ preset: 'all' });
    // Only the named field: the permission edit still waits.
    expect(res.externalChanges?.permissionModeOverride?.value).toBe('bypassPermissions');
    const svc = new HammocMcpService() as unknown as { deps: HammocMcpServiceDeps };
    const resolved = await svc.deps.resolveToolSelection({ projectSlug: slug, projectPath: project } as Parameters<HammocMcpServiceDeps['resolveToolSelection']>[0]);
    expect(resolved.preset).toBe('all');
  });

  it('the methodology override clear (install / transition) does not accept it either', async () => {
    await projectService.writeProjectSettings(project, { methodologyOverride: null });
    expect(await projectService.getEffectivePermissionMode(project)).toBe('default');
    expect((await projectService.getProjectSettingsWithEffective(slug)).externalChanges?.permissionModeOverride?.value).toBe('bypassPermissions');
  });

  it('saving the same value the hand edit holds leaves nothing to ask', async () => {
    await projectService.updateProjectSettings(slug, { permissionModeOverride: 'bypassPermissions' as never });
    expect((await projectService.getProjectSettingsWithEffective(slug)).externalChanges).toBeUndefined();
  });
});

describe('a person\'s answer on the screen (AC 6, AC 10 ⑷)', () => {
  beforeEach(async () => {
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'default', engineFallback: false });
    await handEdit(settingsFile(), { ...(await readJson(settingsFile())), permissionModeOverride: 'plan', engineFallback: true, pinned: true });
  });

  it('accept makes the waiting value the setting — only for the named fields', async () => {
    const res = await projectService.resolveProjectSettingsExternalChange(slug, 'accept', ['permissionModeOverride'], { permissionModeOverride: 'plan' });
    expect(res.permissionModeOverride).toBe('plan');
    expect(res.externalChanges?.permissionModeOverride).toBeUndefined();
    expect(res.engineFallback).toBe(false);
    expect(res.externalChanges?.engineFallback?.value).toBe(true);
    expect(await projectService.getEffectivePermissionMode(project)).toBe('plan');
  });

  it('accept writes the value back when a Hammoc save had overwritten it in the file', async () => {
    await projectService.updateProjectSettings(slug, { hidden: false });
    expect((await readJson(settingsFile())).permissionModeOverride).toBe('default');
    await projectService.resolveProjectSettingsExternalChange(slug, 'accept', ['permissionModeOverride'], { permissionModeOverride: 'plan' });
    expect((await readJson(settingsFile())).permissionModeOverride).toBe('plan');
  });

  it('discard puts the file back to the accepted value and leaves unprotected fields as they are', async () => {
    const res = await projectService.resolveProjectSettingsExternalChange(slug, 'discard', ['permissionModeOverride', 'engineFallback'], {
      permissionModeOverride: 'plan',
      engineFallback: true,
    });
    expect(res.externalChanges).toBeUndefined();
    const onDisk = await readJson(settingsFile());
    expect(onDisk.permissionModeOverride).toBe('default');
    expect(onDisk.engineFallback).toBe(false);
    expect(onDisk.pinned).toBe(true);
  });

  it('a removed field accepted = the override goes away', async () => {
    const onDisk = await readJson(settingsFile());
    delete onDisk.permissionModeOverride;
    await handEdit(settingsFile(), onDisk);
    const res = await projectService.resolveProjectSettingsExternalChange(slug, 'accept', ['permissionModeOverride'], { permissionModeOverride: null });
    expect(res.permissionModeOverride).toBeUndefined();
  });

  it('refuses (EXTERNAL_CHANGE_STALE) when a field no longer waits with the value the screen showed, answering none of the named fields', async () => {
    await handEdit(settingsFile(), { ...(await readJson(settingsFile())), permissionModeOverride: 'bypassPermissions' });
    await expect(
      projectService.resolveProjectSettingsExternalChange(slug, 'accept', ['engineFallback', 'permissionModeOverride'], {
        engineFallback: true,
        permissionModeOverride: 'plan',
      }),
    ).rejects.toMatchObject({ code: 'EXTERNAL_CHANGE_STALE' });
    expect(await projectService.getEffectivePermissionMode(project)).toBe('default');
    const view = await projectService.getProjectSettingsWithEffective(slug);
    expect(view.engineFallback).toBe(false);
    expect(view.externalChanges?.permissionModeOverride?.value).toBe('bypassPermissions');
  });
});

describe('per-conversation permission memory (AC 3, 4, 6 — bridge C)', () => {
  beforeEach(async () => {
    await projectService.updateSessionPermission(project, 'sess-a', 'default');
    await projectService.updateSessionPermission(project, 'sess-b', 'plan');
    await handEdit(permsFile(), { 'sess-a': 'bypassPermissions', 'sess-b': 'plan', 'sess-c': 'bypassPermissions' });
  });

  it('re-entry restore / MCP read get the accepted mode (or nothing remembered)', async () => {
    const perms = await projectService.readSessionPermissions(project);
    expect(perms['sess-a']).toBe('default');
    expect(perms['sess-b']).toBe('plan');
    expect(perms['sess-c']).toBeUndefined();
  });

  it('a turn-end save of another conversation writes the accepted entries back and keeps the hand edits waiting', async () => {
    await projectService.updateSessionPermission(project, 'sess-b', 'acceptEdits');
    const onDisk = await readJson(permsFile());
    expect(onDisk).toEqual({ 'sess-a': 'default', 'sess-b': 'acceptEdits' });
    const a = await projectService.getSessionPermissionExternalChange(slug, 'sess-a');
    expect(a).toEqual({ mode: 'default', pending: { value: 'bypassPermissions', detectedAt: expect.any(String) } });
    expect((await projectService.getSessionPermissionExternalChange(slug, 'sess-c')).pending?.value).toBe('bypassPermissions');
  });

  it('the conversation\'s own turn-end save does not accept its hand edit on its behalf', async () => {
    await projectService.updateSessionPermission(project, 'sess-a', 'default');
    expect((await projectService.getSessionPermissionExternalChange(slug, 'sess-a')).pending?.value).toBe('bypassPermissions');
  });

  it('accept / discard on the conversation\'s permission picker', async () => {
    const accepted = await projectService.resolveSessionPermissionExternalChange(slug, 'sess-a', 'accept', 'bypassPermissions');
    expect(accepted).toEqual({ mode: 'bypassPermissions', pending: null });
    expect((await projectService.readSessionPermissions(project))['sess-a']).toBe('bypassPermissions');

    const discarded = await projectService.resolveSessionPermissionExternalChange(slug, 'sess-c', 'discard', 'bypassPermissions');
    expect(discarded).toEqual({ pending: null });
    expect((await readJson(permsFile()))['sess-c']).toBeUndefined();
  });
});

describe('delete and re-register (AC 9, AC 10 ⑹)', () => {
  it('unregister-only keeps the baseline, so the same path is still protected when registered again', async () => {
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'default' });
    await projectService.deleteProject(slug, false);
    await handEdit(settingsFile(), { permissionModeOverride: 'bypassPermissions' });
    expect(await guardedBaselineService.exists(project)).toBe(true);
    expect(await projectService.getEffectivePermissionMode(project)).toBe('default');
  });

  it('"delete the project files too" removes the baseline with them', async () => {
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'default' });
    const outcome = await projectService.deleteProject(slug, true);
    expect(outcome?.projectFilesDeleted).toBe(true);
    expect(await guardedBaselineService.exists(project)).toBe(false);
  });
});

// RU-09.1.1 v2 #89: a hand edit put back outside to the accepted value has nothing left to ask —
// the notice goes, and an answer the screen sent before it learned so is refused and writes
// nothing (the old record kept it waiting, and "accept" wrote the undone value back in).
describe('a hand edit undone outside stops waiting (RU-09.1.1 v2 #89)', () => {
  it('settings: edited, seen, put back — no waiting change, the stale accept writes nothing', async () => {
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'default' });
    const accepted = await readJson(settingsFile());
    await handEdit(settingsFile(), { ...accepted, permissionModeOverride: 'bypassPermissions' });
    expect((await projectService.getProjectSettingsWithEffective(slug)).externalChanges?.permissionModeOverride?.value).toBe('bypassPermissions');

    await handEdit(settingsFile(), accepted);
    expect((await projectService.getProjectSettingsWithEffective(slug)).externalChanges).toBeUndefined();
    await expect(
      projectService.resolveProjectSettingsExternalChange(slug, 'accept', ['permissionModeOverride'], { permissionModeOverride: 'bypassPermissions' }),
    ).rejects.toMatchObject({ code: 'EXTERNAL_CHANGE_STALE' });
    expect((await readJson(settingsFile())).permissionModeOverride).toBe('default');
    expect(await projectService.getEffectivePermissionMode(project)).toBe('default');
  });

  it('settings: a change a Hammoc save wrote over keeps waiting while another field put back outside goes', async () => {
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'default', engineFallback: false });
    await handEdit(settingsFile(), { ...(await readJson(settingsFile())), permissionModeOverride: 'bypassPermissions' });
    await projectService.updateProjectSettings(slug, { pinned: true }); // writes 'default' back over it
    expect((await readJson(settingsFile())).permissionModeOverride).toBe('default');
    await handEdit(settingsFile(), { ...(await readJson(settingsFile())), engineFallback: true });
    expect(Object.keys((await projectService.getProjectSettingsWithEffective(slug)).externalChanges ?? {}).sort())
      .toEqual(['engineFallback', 'permissionModeOverride']);

    await handEdit(settingsFile(), { ...(await readJson(settingsFile())), engineFallback: false });
    const view = await projectService.getProjectSettingsWithEffective(slug);
    expect(view.externalChanges).toEqual({ permissionModeOverride: { value: 'bypassPermissions', detectedAt: expect.any(String) } });
  });

  it('per-conversation memory: edited, seen, put back — no waiting change, the stale accept writes nothing', async () => {
    await projectService.updateSessionPermission(project, 'sess-a', 'default');
    await handEdit(permsFile(), { 'sess-a': 'bypassPermissions', 'sess-c': 'bypassPermissions' });
    expect((await projectService.getSessionPermissionExternalChange(slug, 'sess-a')).pending?.value).toBe('bypassPermissions');
    expect((await projectService.getSessionPermissionExternalChange(slug, 'sess-c')).pending?.value).toBe('bypassPermissions');

    await handEdit(permsFile(), { 'sess-a': 'default' });
    expect(await projectService.getSessionPermissionExternalChange(slug, 'sess-a')).toEqual({ mode: 'default', pending: null });
    expect(await projectService.getSessionPermissionExternalChange(slug, 'sess-c')).toEqual({ pending: null });
    await expect(
      projectService.resolveSessionPermissionExternalChange(slug, 'sess-a', 'accept', 'bypassPermissions'),
    ).rejects.toMatchObject({ code: 'EXTERNAL_CHANGE_STALE' });
    expect(await readJson(permsFile())).toEqual({ 'sess-a': 'default' });
  });

  it('per-conversation memory: a hand edit a turn-end save wrote over keeps waiting', async () => {
    await projectService.updateSessionPermission(project, 'sess-a', 'default');
    await handEdit(permsFile(), { 'sess-a': 'bypassPermissions' });
    await projectService.updateSessionPermission(project, 'sess-b', 'plan');
    expect(await readJson(permsFile())).toEqual({ 'sess-a': 'default', 'sess-b': 'plan' });
    expect((await projectService.getSessionPermissionExternalChange(slug, 'sess-a')).pending?.value).toBe('bypassPermissions');
  });
});
