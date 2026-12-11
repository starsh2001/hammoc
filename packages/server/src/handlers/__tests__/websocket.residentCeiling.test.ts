/**
 * Story 64.1: a Hammoc tool call made after the calling conversation's turn ended (a background
 * task or follow-up generation on the resident engine) is judged by that engine's live mode, and
 * a person's permission change reaches that engine. The stream-present readings stay covered by
 * websocket.test.ts ("getSessionCeiling: …").
 *
 * The residency registry is the real class; its lookups are spied on the prototype so a case can
 * hand back a resident engine without running a turn.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  applySessionPermissionMode,
  getCallerPermissionMode,
  getSessionCeiling,
  getSessionPermissionMode,
} from '../websocket.js';
import { EngineResidencyRegistry } from '../../services/engineResidencyRegistry.js';
import type { ChatEngine } from '../../services/chatEngine.js';
import { sharedSessionOwnershipLedger } from '../../services/scriptRunner/sessionOwnership.js';
import { projectService } from '../../services/projectService.js';
import { UNKNOWN_CEILING } from '../../utils/mcpGradePolicy.js';
import { codexCapForMode } from '../../utils/mcpToolPolicy.js';
import type { PermissionMode } from '@hammoc/shared';

const SID = 'aaaabbbb-cccc-4ddd-8eee-000064010001';

function fakeEngine(mode: PermissionMode, opts: { live?: boolean; rejectSet?: boolean } = {}) {
  let current = mode;
  const setPermissionMode = vi.fn(async (next: PermissionMode) => {
    if (opts.rejectSet) throw new Error('engine refused');
    current = next;
  });
  const engine = {
    getPermissionMode: () => current,
    setPermissionMode,
    isLive: () => opts.live ?? true,
  } as unknown as ChatEngine;
  return { engine, setPermissionMode };
}

function residentIs(engine: ChatEngine | undefined) {
  vi.spyOn(EngineResidencyRegistry.prototype, 'peek').mockImplementation((id: string) => (id === SID ? engine : undefined));
}

afterEach(() => {
  vi.restoreAllMocks();
  sharedSessionOwnershipLedger.release(SID);
});

describe('getSessionCeiling — no stream (Story 64.1)', () => {
  it.each<PermissionMode>(['bypassPermissions', 'auto', 'plan'])('reads a live resident engine in %s as a Claude ceiling', (mode) => {
    residentIs(fakeEngine(mode).engine);
    expect(getSessionCeiling(SID)).toEqual({ provider: 'claude', mode, codex: codexCapForMode(mode) });
    expect(getCallerPermissionMode(SID)).toBe(mode);
  });

  it('is unknown when no engine is resident', () => {
    residentIs(undefined);
    expect(getSessionCeiling(SID)).toEqual(UNKNOWN_CEILING);
    expect(getCallerPermissionMode(SID)).toBeUndefined();
  });

  it('treats a resident engine that is no longer live as absent, without evicting it', () => {
    const remove = vi.spyOn(EngineResidencyRegistry.prototype, 'remove');
    const get = vi.spyOn(EngineResidencyRegistry.prototype, 'get');
    residentIs(fakeEngine('bypassPermissions', { live: false }).engine);
    expect(getSessionCeiling(SID)).toEqual(UNKNOWN_CEILING);
    expect(remove).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it('reads without touching the activity clock (peek, never get/touch)', () => {
    const get = vi.spyOn(EngineResidencyRegistry.prototype, 'get');
    const touch = vi.spyOn(EngineResidencyRegistry.prototype, 'touch');
    residentIs(fakeEngine('auto').engine);
    getSessionCeiling(SID);
    expect(get).not.toHaveBeenCalled();
    expect(touch).not.toHaveBeenCalled();
  });

  it('leaves the shared getSessionPermissionMode at "no stream ⇒ undefined" (AC 4)', () => {
    residentIs(fakeEngine('bypassPermissions').engine);
    expect(getSessionPermissionMode(SID)).toBeUndefined();
  });
});

describe('applySessionPermissionMode — no stream (Story 64.1 AC 3)', () => {
  it('applies the change to a live resident engine, saves the verified mode, and the ceiling follows it', async () => {
    const { engine, setPermissionMode } = fakeEngine('bypassPermissions');
    residentIs(engine);
    vi.spyOn(projectService, 'resolveProjectPath').mockResolvedValue('/p');
    const save = vi.spyOn(projectService, 'updateSessionPermission').mockResolvedValue(undefined);

    const result = await applySessionPermissionMode(SID, 'default', { projectSlug: 'slug', reason: 'test' });

    expect(setPermissionMode).toHaveBeenCalledWith('default');
    expect(result).toEqual({ ok: true, appliedMode: 'default', diverged: false, engineApplied: false });
    expect(save).toHaveBeenCalledWith('/p', SID, 'default');
    expect(getSessionCeiling(SID)).toMatchObject({ provider: 'claude', mode: 'default' });
  });

  it('leaves the engine of a runner-held conversation alone and only saves', async () => {
    const { engine, setPermissionMode } = fakeEngine('bypassPermissions');
    residentIs(engine);
    sharedSessionOwnershipLedger.own(SID, { instanceId: 'run-1', projectSlug: 'slug', hooks: {} as never });
    vi.spyOn(projectService, 'resolveProjectPath').mockResolvedValue('/p');
    const save = vi.spyOn(projectService, 'updateSessionPermission').mockResolvedValue(undefined);

    const result = await applySessionPermissionMode(SID, 'default', { projectSlug: 'slug', reason: 'test' });

    expect(setPermissionMode).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, appliedMode: 'default' });
    expect(save).toHaveBeenCalledWith('/p', SID, 'default');
  });

  it('with no resident engine behaves as before (save only)', async () => {
    residentIs(undefined);
    vi.spyOn(projectService, 'resolveProjectPath').mockResolvedValue('/p');
    const save = vi.spyOn(projectService, 'updateSessionPermission').mockResolvedValue(undefined);

    const result = await applySessionPermissionMode(SID, 'plan', { projectSlug: 'slug', reason: 'test' });

    expect(result).toEqual({ ok: true, appliedMode: 'plan', diverged: false, engineApplied: false });
    expect(save).toHaveBeenCalledWith('/p', SID, 'plan');
  });

  // RU-01.2.1 v2 verify36 #51: a refusal means "this engine cannot switch", not "this
  // conversation cannot use the mode" — the next send replaces a refusing resident engine.
  it('takes a wider mode the resident engine refuses as the conversation\'s, leaving the engine and the ceiling narrow', async () => {
    residentIs(fakeEngine('auto', { rejectSet: true }).engine);
    vi.spyOn(projectService, 'resolveProjectPath').mockResolvedValue('/p');
    const save = vi.spyOn(projectService, 'updateSessionPermission').mockResolvedValue(undefined);

    const result = await applySessionPermissionMode(SID, 'bypassPermissions', { projectSlug: 'slug', reason: 'test' });

    expect(result).toEqual({
      ok: true, appliedMode: 'bypassPermissions', diverged: false, engineApplied: false,
      deferred: { engineMode: 'auto', reason: 'engine refused', turnRunning: false },
    });
    expect(save).toHaveBeenCalledWith('/p', SID, 'bypassPermissions');
    expect(getSessionCeiling(SID)).toMatchObject({ provider: 'claude', mode: 'auto' });
  });

  it('keeps the conversation on the engine\'s mode when it refuses a narrower one (it cannot wait — the engine would stay wider)', async () => {
    residentIs(fakeEngine('bypassPermissions', { rejectSet: true }).engine);
    vi.spyOn(projectService, 'resolveProjectPath').mockResolvedValue('/p');
    const save = vi.spyOn(projectService, 'updateSessionPermission').mockResolvedValue(undefined);

    const result = await applySessionPermissionMode(SID, 'default', { projectSlug: 'slug', reason: 'test' });

    expect(result).toEqual({ ok: true, appliedMode: 'bypassPermissions', diverged: true, engineApplied: false });
    expect(save).toHaveBeenCalledWith('/p', SID, 'bypassPermissions');
  });
});
