/**
 * Story 61.4 (AC 5): the project-settings PATCH checks and methodology input checks moved out of
 * projectController — every value the controller refused stays refused with the same code and
 * i18n key, null clears, and the Claude / Codex '' rules differ as before.
 */
import { describe, expect, it } from 'vitest';
import { CODEX_MAX_AGENT_THREADS_RANGE, METHODOLOGY_LOOP_MAX_RANGE } from '@hammoc/shared';
import type { UpdateProjectSettingsRequest } from '@hammoc/shared';
import {
  checkArchivePaths,
  isBadArchivePath,
  isInstallableMethodology,
  isTransitionTarget,
  validateProjectSettingsPatch,
} from '../projectSettingsPatch.js';

const refused = (patch: Record<string, unknown>) => validateProjectSettingsPatch(patch as never);

describe('validateProjectSettingsPatch — refusals (code + i18n key / text)', () => {
  it.each([
    [{ permissionModeOverride: 'dontAsk' }, 'INVALID_PERMISSION_MODE', 'project.validation.invalidPermissionMode'],
    [{ providerOverride: 'gemini' }, 'INVALID_PROVIDER', 'project.validation.invalidProvider'],
    [{ effortOverride: 'huge' }, 'INVALID_EFFORT', 'project.validation.invalidEffort'],
    [{ engineFallback: 'yes' }, 'INVALID_ENGINE_FALLBACK', 'project.validation.invalidEngineFallback'],
    [{ modelOverride: 42 }, 'INVALID_MODEL', 'project.validation.invalidModelId'],
    [{ codexApprovalPolicyOverride: 'always' }, 'INVALID_CODEX_APPROVAL_POLICY', 'project.validation.invalidCodexApprovalPolicy'],
    [{ codexSandboxPolicyOverride: 'open' }, 'INVALID_CODEX_SANDBOX_POLICY', 'project.validation.invalidCodexSandboxPolicy'],
    [{ codexModelOverride: '' }, 'INVALID_CODEX_MODEL_OR_EFFORT', 'project.validation.invalidCodexModelOrEffort'],
    [{ codexEffortOverride: 3 }, 'INVALID_CODEX_MODEL_OR_EFFORT', 'project.validation.invalidCodexModelOrEffort'],
    [{ codexServiceTierOverride: '' }, 'INVALID_CODEX_SERVICE_TIER', 'project.validation.invalidCodexServiceTier'],
    [{ codexMaxAgentThreadsOverride: CODEX_MAX_AGENT_THREADS_RANGE.max + 1 }, 'INVALID_CODEX_MAX_AGENT_THREADS', 'project.validation.invalidCodexMaxAgentThreads'],
    [{ codexMaxAgentThreadsOverride: 1.5 }, 'INVALID_CODEX_MAX_AGENT_THREADS', 'project.validation.invalidCodexMaxAgentThreads'],
    [{ methodologyOverride: 'scrum' }, 'INVALID_REQUEST', 'project.validation.invalidMethodology'],
    [{ bmadLoopMax: METHODOLOGY_LOOP_MAX_RANGE.min - 1 }, 'INVALID_LOOP_MAX', 'project.validation.invalidLoopMax'],
    [{ grovespecLoopMax: 'ten' }, 'INVALID_LOOP_MAX', 'project.validation.invalidLoopMax'],
    [{ harnessOnboardingDismissed: 'true' }, 'INVALID_REQUEST', 'project.validation.invalidOnboardingDismissed'],
    [{ codexHookNoticeDismissed: 'x'.repeat(129) }, 'INVALID_REQUEST', 'project.validation.invalidCodexHookNoticeDismissed'],
    [{ hammocToolsOverride: { preset: 'everything' } }, 'INVALID_HAMMOC_TOOLS', 'project.validation.invalidHammocTools'],
  ])('%j → %s', (patch, code, i18nKey) => {
    expect(refused(patch)).toMatchObject({ ok: false, code, i18nKey });
  });

  it('carries the interpolation values the controller passed', () => {
    expect(refused({ permissionModeOverride: 'dontAsk' })).toMatchObject({ params: { value: 'dontAsk' } });
    expect(refused({ codexMaxAgentThreadsOverride: 99 })).toMatchObject({ params: { ...CODEX_MAX_AGENT_THREADS_RANGE } });
    expect(refused({ bmadLoopMax: 0 })).toMatchObject({ params: { ...METHODOLOGY_LOOP_MAX_RANGE } });
  });

  it('board validators answer with their own text', () => {
    expect(refused({ boardConfig: { columns: 'no' } })).toMatchObject({ ok: false, code: 'INVALID_BOARD_CONFIG', text: expect.any(String) });
    expect(refused({ boardCardOrder: { col: 'no' } })).toMatchObject({ ok: false, code: 'INVALID_BOARD_CARD_ORDER', text: expect.any(String) });
  });

  it('the first refused field answers (the controller order)', () => {
    expect(refused({ providerOverride: 'gemini', permissionModeOverride: 'nope' })).toMatchObject({ code: 'INVALID_PERMISSION_MODE' });
  });
});

describe('validateProjectSettingsPatch — accepted values', () => {
  it.each([
    [{ permissionModeOverride: null }],
    [{ permissionModeOverride: 'auto' }],
    [{ permissionModeOverride: 'bypassPermissions', codexApprovalPolicyOverride: 'never', codexSandboxPolicyOverride: 'danger-full-access' }], // Hami's Bypass (BS-47)
    [{ providerOverride: 'codex' }],
    [{ modelOverride: '' }], // Claude: '' = the CLI default
    [{ modelOverride: null }],
    [{ codexModelOverride: null }],
    [{ codexModelOverride: 'gpt-5' }],
    [{ methodologyOverride: 'none' }],
    [{ methodologyOverride: 'bmad' }],
    [{ engineModeOverride: 'anything' }], // not checked (pre-existing REST semantics)
    [{ hidden: true, pinned: false }],
    [{ bmadLoopMax: null }],
    [{ boardCardOrder: null }],
    [{}],
  ])('%j', (patch) => {
    expect(validateProjectSettingsPatch(patch as never).ok).toBe(true);
  });

  it('stores the clean tool-bundle copy (stray keys dropped)', () => {
    const r = validateProjectSettingsPatch({ hammocToolsOverride: { preset: 'custom', bundles: ['runner'], allowIrreversible: true, junk: 1 } } as never);
    expect(r).toEqual({ ok: true, patch: { hammocToolsOverride: { preset: 'custom', bundles: ['runner'], allowIrreversible: true } } });
  });
});

describe('RU-09.1.1 v2 #32 — only the request type\'s fields, in an object, are saved', () => {
  // Typed as the request's full key set: a field added to the type and not here fails typecheck.
  const EVERY_KEY: Record<keyof UpdateProjectSettingsRequest, null> = {
    hidden: null, pinned: null, modelOverride: null, effortOverride: null, engineFallback: null,
    permissionModeOverride: null, engineModeOverride: null, providerOverride: null,
    codexModelOverride: null, codexEffortOverride: null, codexServiceTierOverride: null,
    codexApprovalPolicyOverride: null, codexSandboxPolicyOverride: null, codexMaxAgentThreadsOverride: null,
    methodologyOverride: null, bmadLoopMax: null, grovespecLoopMax: null, boardConfig: null,
    boardCardOrder: null, harnessOnboardingDismissed: null, codexHookNoticeDismissed: null, hammocToolsOverride: null,
  };

  it('an unknown field (a misspelt one) is refused, naming it', () => {
    expect(refused({ permissionMode: 'plan' })).toEqual({
      ok: false, code: 'INVALID_REQUEST', i18nKey: 'project.validation.unknownSettingsKey', params: { key: 'permissionMode' },
    });
    expect(refused({ hidden: true, junk: 1 })).toMatchObject({ ok: false, params: { key: 'junk' } });
    expect(refused(JSON.parse('{"__proto__": {"hidden": true}}'))).toMatchObject({ ok: false, params: { key: '__proto__' } });
  });

  it.each([[['x']], [null], ['text'], [7]])('a body that is not a plain object (%j) is refused', (body) => {
    expect(validateProjectSettingsPatch(body as never)).toMatchObject({
      ok: false, code: 'INVALID_REQUEST', i18nKey: 'project.validation.invalidSettingsBody',
    });
  });

  it.each([[{ hidden: 'false' }, 'hidden'], [{ pinned: 1 }, 'pinned']])('%j is refused (a truthy non-boolean would hide / pin)', (patch, key) => {
    expect(refused(patch)).toEqual({
      ok: false, code: 'INVALID_REQUEST', i18nKey: 'project.validation.invalidProjectFlag', params: { key },
    });
  });

  it.each(Object.keys(EVERY_KEY))('every request field is known: %s', (key) => {
    expect(refused({ [key]: null }).ok).toBe(true);
  });

  it.each([
    // project settings tab: reset to global
    [{ modelOverride: null, permissionModeOverride: null, engineModeOverride: null, providerOverride: null, codexModelOverride: null,
      codexEffortOverride: null, codexServiceTierOverride: null, codexApprovalPolicyOverride: null, codexSandboxPolicyOverride: null,
      codexMaxAgentThreadsOverride: null, hidden: false }],
    [{ engineModeOverride: 'cli' }],
    [{ boardConfig: null }],
    [{ boardCardOrder: { todo: ['a', 'b'] } }],
    [{ harnessOnboardingDismissed: true }],
    [{ codexHookNoticeDismissed: 'sig' }],
    [{ hidden: true }],
    [{ pinned: false }],
  ])('what the screens send is accepted: %j', (patch) => {
    expect(refused(patch).ok).toBe(true);
  });
});

describe('methodology input checks', () => {
  it('install: a registered methodology only ("none" and unknown refused)', () => {
    expect(isInstallableMethodology('bmad')).toBe(true);
    expect(isInstallableMethodology('grovespec')).toBe(true);
    expect(isInstallableMethodology('none')).toBe(false);
    expect(isInstallableMethodology('scrum')).toBe(false);
    expect(isInstallableMethodology('')).toBe(false);
    expect(isInstallableMethodology(undefined)).toBe(false);
  });

  it('transition: "none" allowed (archive only), unknown refused', () => {
    expect(isTransitionTarget('none')).toBe(true);
    expect(isTransitionTarget('weavedoc')).toBe(true);
    expect(isTransitionTarget('scrum')).toBe(false);
    expect(isTransitionTarget(undefined)).toBe(false);
  });
});

describe('archivePaths checks', () => {
  it.each(['', '  ', '/etc', '\\x', 'C:\\x', 'c:/x', '../x', 'a/../b', 'a\\..\\b', '.', './', '.\\', './.'])('refuses %j', (p) => {
    expect(isBadArchivePath(p)).toBe(true);
  });

  it.each(['.bmad-core', '.claude/commands/BMad', 'docs\\old', './.grovespec'])('accepts %j', (p) => {
    expect(isBadArchivePath(p)).toBe(false);
  });

  it('refuses a non-string element', () => {
    expect(isBadArchivePath(3)).toBe(true);
  });

  it('container: omitted → [], not an array or a bad element → undefined', () => {
    expect(checkArchivePaths(undefined)).toEqual([]);
    expect(checkArchivePaths('.bmad-core')).toBeUndefined();
    expect(checkArchivePaths(['.bmad-core', '..'])).toBeUndefined();
    expect(checkArchivePaths(['.bmad-core'])).toEqual(['.bmad-core']);
  });
});
