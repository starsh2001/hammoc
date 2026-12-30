/**
 * ProjectService Settings Tests
 * Story 10.3: Project settings with effective values and null handling
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import realFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectService } from '../projectService.js';
import { preferencesService } from '../preferencesService.js';
import type { UserPreferences } from '@hammoc/shared';

// Spy on fs methods
vi.spyOn(fs, 'readFile');
vi.spyOn(fs, 'writeFile');
vi.spyOn(fs, 'mkdir');
// RU-09.1.1 v2 #10: settings.json is written to a temp file and renamed into place.
vi.spyOn(fs, 'rename').mockResolvedValue(undefined);
// stat drives methodology disk detection (Epic 43) inside _buildEffectiveResponse
vi.spyOn(fs, 'stat');

// Mock preferencesService
vi.spyOn(preferencesService, 'getEffectivePreferences');

/** The settings.json write (its temp file) — creating .hammoc/ writes the folder's own .gitignore first. */
const settingsWrite = (): string =>
  vi.mocked(fs.writeFile).mock.calls.find(([file]) => /settings\.json(\.[^\\/]*\.tmp)?$/.test(String(file)))![1] as string;

const mockGlobalPrefs: UserPreferences = {
  defaultModel: 'sonnet',
  permissionMode: 'default',
  theme: 'system',
  chatTimeoutMs: 300000,
};

describe('ProjectService Settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue(mockGlobalPrefs);
  });

  describe('readProjectSettings', () => {
    it('returns empty object when settings file does not exist', async () => {
      vi.mocked(fs.readFile).mockRejectedValueOnce(new Error('ENOENT'));
      const result = await projectService.readProjectSettings('/tmp/test-project');
      expect(result).toEqual({});
    });

    it('reads existing settings correctly', async () => {
      const stored = { hidden: true, modelOverride: 'opus' };
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(stored));
      const result = await projectService.readProjectSettings('/tmp/test-project');
      expect(result).toEqual(stored);
    });
  });

  describe('writeProjectSettings', () => {
    it('TC-S3: null values delete the corresponding field', async () => {
      const existing = { hidden: false, modelOverride: 'opus', permissionModeOverride: 'plan' as const };
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(existing));
      vi.mocked(fs.mkdir).mockResolvedValueOnce(undefined);
      vi.mocked(fs.writeFile).mockResolvedValueOnce(undefined); // .hammoc/.gitignore
      vi.mocked(fs.writeFile).mockResolvedValueOnce(undefined); // settings.json

      await projectService.writeProjectSettings('/tmp/test-project', {
        modelOverride: null,
        hidden: true,
      });

      const writtenData = JSON.parse(settingsWrite());
      // modelOverride should be removed (null -> delete)
      expect(writtenData.modelOverride).toBeUndefined();
      // hidden should be updated
      expect(writtenData.hidden).toBe(true);
      // permissionModeOverride should remain (not in update request)
      expect(writtenData.permissionModeOverride).toBe('plan');
    });

    it('preserves existing values when field is undefined in update', async () => {
      const existing = { hidden: false, modelOverride: 'opus' };
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(existing));
      vi.mocked(fs.mkdir).mockResolvedValueOnce(undefined);
      vi.mocked(fs.writeFile).mockResolvedValueOnce(undefined); // .hammoc/.gitignore
      vi.mocked(fs.writeFile).mockResolvedValueOnce(undefined); // settings.json

      await projectService.writeProjectSettings('/tmp/test-project', {
        hidden: true,
      });

      const writtenData = JSON.parse(settingsWrite());
      expect(writtenData.modelOverride).toBe('opus');
      expect(writtenData.hidden).toBe(true);
    });
  });

  describe('_buildEffectiveResponse', () => {
    it('TC-S1: returns global values as effective when no overrides', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      // Access private method via the public getProjectSettingsWithEffective
      // We'll test through the mock parseSessionsIndex path
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveModel).toBe('sonnet');
      expect(result.effectivePermissionMode).toBe('default');
      expect(result._overrides).toEqual([]);
    });

    it('TC-S2: returns overridden values when project has overrides', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({
        modelOverride: 'opus',
      }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveModel).toBe('opus');
      expect(result.effectivePermissionMode).toBe('default'); // No permission override
      expect(result._overrides).toEqual(['modelOverride']);
    });

    // RU-03.3 v2 verify14 #33: the screen needs to know what the engine runs at when no model is
    // sent — the response names the model the engine's environment / settings pick, and leaves
    // the field out when they pick none (the pinned engine's own default).
    describe('#33 engineDefaultModel', () => {
      const KEYS = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_MODEL'] as const;
      const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
      let tmp: string;
      beforeEach(() => {
        tmp = realFs.mkdtempSync(path.join(os.tmpdir(), 'ps-engine-default-'));
        process.env.CLAUDE_CONFIG_DIR = tmp;
        delete process.env.ANTHROPIC_MODEL;
        delete process.env.ANTHROPIC_DEFAULT_MODEL;
      });
      afterEach(() => {
        for (const k of KEYS) {
          if (saved[k] === undefined) delete process.env[k];
          else process.env[k] = saved[k];
        }
        realFs.rmSync(tmp, { recursive: true, force: true });
      });

      it('leaves the field out when nothing names a model', async () => {
        vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');
        expect(result).not.toHaveProperty('engineDefaultModel');
      });

      it('names ANTHROPIC_MODEL over the settings `model`', async () => {
        realFs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({ model: 'claude-haiku-4-5' }));
        vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');
        expect(result.engineDefaultModel).toBe('claude-haiku-4-5');

        process.env.ANTHROPIC_MODEL = 'claude-sonnet-4-5';
        vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');
        expect(result.engineDefaultModel).toBe('claude-sonnet-4-5');
      });
    });

    it('TC-S5: _overrides array only includes overridden fields', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({
        hidden: true,
        permissionModeOverride: 'plan',
      }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result._overrides).toEqual(['permissionModeOverride']);
      expect(result._overrides).not.toContain('hidden');
      expect(result.effectivePermissionMode).toBe('plan');
    });
  });

  // Story 61.2: Hammoc tool bundles — project value → global default → standard, plus the catalog.
  describe('_buildEffectiveResponse — Hammoc tool bundles', () => {
    const build = async (project: object, global: Partial<UserPreferences> = {}) => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, ...global });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(project));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (projectService as any)._buildEffectiveResponse('/tmp/test-project');
    };

    it('no value anywhere → standard, not an override; the catalog counts the 36 tools + 61.3 board 9 + 61.4 project-admin 14 + BS-52 project-admin 1 + BS-54 project-admin 1 + ISSUE-195 project-admin 5 + 61.5 session-tidy 12 / conversation-flow 1 + 61.6 conversation-flow 7 + 61.12 fork 1 + 61.7 git-read 3 + 61.8 runner 12 / snippet 4 / schedule 2 + 61.9 settings 16 / backup 9 + ISSUE-196 settings 3 + 61.10 harness 28 + 61.13 methodology-read 5 + 61.14 harness 14 + 61.15 harness 2 + 61.11 status-read 1 + RU-05.1 v2 #13 status-read 1', async () => {
      const r = await build({});
      expect(r.effectiveHammocTools).toMatchObject({ preset: 'standard', allowIrreversible: false, source: 'default' });
      expect(r._overrides).not.toContain('hammocToolsOverride');
      expect(r.hammocToolCatalog.totalTools).toBe(190);
      expect(r.hammocToolCatalog.bundles.board).toEqual({ toolCount: 9, irreversibleCount: 3 });
      expect(r.hammocToolCatalog.bundles['project-admin']).toEqual({ toolCount: 21, irreversibleCount: 5 });
      expect(r.hammocToolCatalog.bundles['session-tidy']).toEqual({ toolCount: 14, irreversibleCount: 4 });
      expect(r.hammocToolCatalog.bundles['conversation-flow']).toEqual({ toolCount: 9, irreversibleCount: 1 });
      expect(r.hammocToolCatalog.bundles['git-read']).toEqual({ toolCount: 3, irreversibleCount: 0 });
      expect(r.hammocToolCatalog.bundles.runner).toEqual({ toolCount: 18, irreversibleCount: 2 });
      expect(r.hammocToolCatalog.bundles.snippet).toEqual({ toolCount: 8, irreversibleCount: 1 });
      expect(r.hammocToolCatalog.bundles.schedule).toEqual({ toolCount: 5, irreversibleCount: 1 });
      expect(r.hammocToolCatalog.bundles.backup).toEqual({ toolCount: 17, irreversibleCount: 1 });
      expect(r.hammocToolCatalog.bundles.settings).toEqual({ toolCount: 19, irreversibleCount: 2 });
      expect(r.hammocToolCatalog.bundles.harness).toEqual({ toolCount: 44, irreversibleCount: 4 });
      expect(r.hammocToolCatalog.bundles['methodology-read']).toEqual({ toolCount: 5, irreversibleCount: 0 });
    });

    it('follows the global default, and the project value wins over it', async () => {
      expect((await build({}, { hammocToolsDefault: { preset: 'off' } })).effectiveHammocTools).toMatchObject({ preset: 'off', source: 'global' });
      const own = await build({ hammocToolsOverride: { preset: 'all' } }, { hammocToolsDefault: { preset: 'off' } });
      expect(own.effectiveHammocTools).toMatchObject({ preset: 'all', allowIrreversible: true, source: 'project' });
      expect(own._overrides).toContain('hammocToolsOverride');
    });
  });

  // BS-46: Claude effort — project override > global defaultEffort > absent
  describe('Claude effort (BS-46)', () => {
    it('effectiveEffort: project override wins, then the global default, else absent', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ effortOverride: 'low' }));
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, defaultEffort: 'high' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');
      expect(result.effectiveEffort).toBe('low');
      expect(result._overrides).toContain('effortOverride');

      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');
      expect(result.effectiveEffort).toBe('high');

      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue(mockGlobalPrefs);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');
      expect(result).not.toHaveProperty('effectiveEffort');
    });

    it('getEffectiveClaudeDefaults: what a new conversation would send', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ modelOverride: 'haiku', effortOverride: 'medium' }));
      expect(await projectService.getEffectiveClaudeDefaults('/tmp/test-project')).toEqual({ model: 'haiku', effort: 'medium' });

      // Story 63.5: '' ("engine default") falls to the global default model, as the chat
      // client's chain does (it used to be read as "no model")
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ modelOverride: '' }));
      expect(await projectService.getEffectiveClaudeDefaults('/tmp/test-project')).toEqual({ model: 'sonnet' });

      // '' and no global default model → no model; no effort anywhere → none
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, defaultModel: undefined });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ modelOverride: '' }));
      expect(await projectService.getEffectiveClaudeDefaults('/tmp/test-project')).toEqual({});
    });
  });

  // effectiveEngineMode precedence: per-project override > global > default (Epic 33)
  describe('_buildEffectiveResponse — effectiveEngineMode', () => {
    // ISSUE-132: a stored 'cli' is READ BACK as 'sdk' while the mode is blocked.
    // The stored value itself survives — `_overrides` still reports the override —
    // so un-blocking restores the user's original choice untouched.
    it('project override cli → effectiveEngineMode sdk, override still recorded', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ engineModeOverride: 'cli' }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveEngineMode).toBe('sdk');
      expect(result._overrides).toContain('engineModeOverride');
    });

    it('no override + global engineMode cli → effectiveEngineMode sdk', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, engineMode: 'cli' });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveEngineMode).toBe('sdk');
      expect(result._overrides).not.toContain('engineModeOverride');
    });

    it('no override + no global → effectiveEngineMode defaults to sdk', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveEngineMode).toBe('sdk');
      expect(result._overrides).not.toContain('engineModeOverride');
    });

    it('project override sdk wins over a global cli preference', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, engineMode: 'cli' });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ engineModeOverride: 'sdk' }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveEngineMode).toBe('sdk');
      expect(result._overrides).toContain('engineModeOverride');
    });
  });

  // getEffectiveEngineMode is the engine-side resolver. It shares computeEffectiveEngineMode
  // with _buildEffectiveResponse, so the same precedence must hold on the bare resolved mode
  // (this is what the engine factory consumes).
  describe('getEffectiveEngineMode', () => {
    // ISSUE-132: both legs of the precedence chain resolve to 'sdk' while CLI is
    // blocked, so the engine factory is never handed a 'cli' it would refuse.
    it('project override cli → sdk (blocked)', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ engineModeOverride: 'cli' }));

      const mode = await projectService.getEffectiveEngineMode('/tmp/test-project');
      expect(mode).toBe('sdk');
    });

    it('no override + global engineMode cli → sdk (blocked)', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, engineMode: 'cli' });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      const mode = await projectService.getEffectiveEngineMode('/tmp/test-project');
      expect(mode).toBe('sdk');
    });

    it('no override + no global → sdk (default)', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      const mode = await projectService.getEffectiveEngineMode('/tmp/test-project');
      expect(mode).toBe('sdk');
    });
  });

  // Story 44.2: effectiveProvider precedence — providerOverride > global defaultProvider > 'claude'
  describe('_buildEffectiveResponse — effectiveProvider', () => {
    it('no override + no global → claude (back-compat default)', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveProvider).toBe('claude');
      expect(result._overrides).not.toContain('providerOverride');
    });

    it('no override + global defaultProvider codex → codex', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, defaultProvider: 'codex' });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveProvider).toBe('codex');
      expect(result._overrides).not.toContain('providerOverride');
    });

    it('project override codex → codex and listed in _overrides', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ providerOverride: 'codex' }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveProvider).toBe('codex');
      expect(result._overrides).toContain('providerOverride');
    });

    it('project override claude wins over a global codex preference', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, defaultProvider: 'codex' });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ providerOverride: 'claude' }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveProvider).toBe('claude');
      expect(result._overrides).toContain('providerOverride');
    });
  });

  // getEffectiveProvider is the creation-path resolver (queue bare @new / MCP spawn).
  // It shares computeEffectiveProvider with _buildEffectiveResponse — same precedence.
  describe('getEffectiveProvider', () => {
    it('project override codex → codex', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ providerOverride: 'codex' }));

      const provider = await projectService.getEffectiveProvider('/tmp/test-project');
      expect(provider).toBe('codex');
    });

    it('no override + global defaultProvider codex → codex', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, defaultProvider: 'codex' });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      const provider = await projectService.getEffectiveProvider('/tmp/test-project');
      expect(provider).toBe('codex');
    });

    it('no override + no global → claude (default)', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      const provider = await projectService.getEffectiveProvider('/tmp/test-project');
      expect(provider).toBe('claude');
    });
  });

  // getEffectivePermissionMode is the chat-send fallback resolver — consumed when the
  // client omits permissionMode (the overview/board "run" launchers create a session with
  // no chat input, so no mode rides the payload). It shares resolvePermissionMode with
  // _buildEffectiveResponse: project override > global permissionMode ('latest' expanded via
  // lastPermissionMode) > 'default'. Regression guard for the reported bug — a Bypass user's
  // launched session must NOT silently fall back to Ask.
  describe('getEffectivePermissionMode', () => {
    it('project override bypassPermissions → bypassPermissions', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ permissionModeOverride: 'bypassPermissions' }));

      const mode = await projectService.getEffectivePermissionMode('/tmp/test-project');
      expect(mode).toBe('bypassPermissions');
    });

    it('no override + global permissionMode bypassPermissions → bypassPermissions (the reported bug)', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, permissionMode: 'bypassPermissions' });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      const mode = await projectService.getEffectivePermissionMode('/tmp/test-project');
      expect(mode).toBe('bypassPermissions');
    });

    it('no override + no global → built-in auto', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, permissionMode: undefined });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      const mode = await projectService.getEffectivePermissionMode('/tmp/test-project');
      expect(mode).toBe('auto');
    });

    it("global 'latest' expands to lastPermissionMode", async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, permissionMode: 'latest', lastPermissionMode: 'bypassPermissions' });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      const mode = await projectService.getEffectivePermissionMode('/tmp/test-project');
      expect(mode).toBe('bypassPermissions');
    });

    it("global 'latest' with no lastPermissionMode → built-in auto", async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, permissionMode: 'latest' });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      const mode = await projectService.getEffectivePermissionMode('/tmp/test-project');
      expect(mode).toBe('auto');
    });

    it('project override wins over a global bypassPermissions preference', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs, permissionMode: 'bypassPermissions' });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ permissionModeOverride: 'acceptEdits' }));

      const mode = await projectService.getEffectivePermissionMode('/tmp/test-project');
      expect(mode).toBe('acceptEdits');
    });
  });

  // effectiveMethodology precedence: override > disk detection > 'none' (Epic 43, Story 43.1)
  describe('_buildEffectiveResponse — effectiveMethodology', () => {
    it('reflects methodologyOverride and lists it in _overrides', async () => {
      // Override present → detection is not consulted (stat not needed)
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ methodologyOverride: 'grovespec' }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveMethodology).toBe('grovespec');
      expect(result._overrides).toContain('methodologyOverride');
    });

    it('override wins even when disk detection would return none', async () => {
      vi.mocked(fs.stat).mockRejectedValue(new Error('ENOENT')); // no marker on disk
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ methodologyOverride: 'bmad' }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveMethodology).toBe('bmad');
      expect(result._overrides).toContain('methodologyOverride');
    });

    it('falls back to disk detection when no override is set (null-cleared)', async () => {
      // .bmad-core present on disk, no override → effectiveMethodology 'bmad'
      vi.mocked(fs.stat).mockImplementation(async (p) => {
        if (p.toString().includes('.bmad-core')) {
          return { isDirectory: () => true } as import('fs').Stats;
        }
        throw new Error('ENOENT');
      });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveMethodology).toBe('bmad');
      expect(result._overrides).not.toContain('methodologyOverride');
    });

    it('resolves none when neither override nor marker is present', async () => {
      vi.mocked(fs.stat).mockRejectedValue(new Error('ENOENT'));
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveMethodology).toBe('none');
      expect(result._overrides).not.toContain('methodologyOverride');
    });
  });

  // Story 44.3: codex runtime-defaults chain — per axis: project codex*Override >
  // global codexDefault* > floor (pinned constants for the policy axes; ABSENCE
  // for model/effort — never reified as '').
  describe('_buildEffectiveResponse — effectiveCodex* (Story 44.3)', () => {
    it('all four axes unset → policies at pinned floor, model/effort ABSENT (regression pin)', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveCodexApprovalPolicy).toBe('auto'); // BS-44 floor
      expect(result.effectiveCodexSandboxPolicy).toBe('workspace-write');
      // Absence propagates as absence — the field must not exist, not be ''
      expect('effectiveCodexModel' in result).toBe(false);
      expect('effectiveCodexEffort' in result).toBe(false);
      expect('effectiveCodexServiceTier' in result).toBe(false);
      expect(result._overrides).toEqual([]);
    });

    it('global codexDefault* set → all four ride effective values', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        ...mockGlobalPrefs,
        codexDefaultModel: 'gpt-5.6-codex',
        codexDefaultEffort: 'high',
        codexDefaultServiceTier: 'priority',
        codexDefaultApprovalPolicy: 'on-request',
        codexDefaultSandboxPolicy: 'read-only',
      });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveCodexModel).toBe('gpt-5.6-codex');
      expect(result.effectiveCodexEffort).toBe('high');
      expect(result.effectiveCodexServiceTier).toBe('priority');
      expect(result.effectiveCodexApprovalPolicy).toBe('on-request');
      expect(result.effectiveCodexSandboxPolicy).toBe('read-only');
      expect(result._overrides).toEqual([]);
    });

    it('project overrides win over globals on every axis and register in _overrides', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        ...mockGlobalPrefs,
        codexDefaultModel: 'gpt-5.6-codex',
        codexDefaultEffort: 'high',
        codexDefaultApprovalPolicy: 'on-request',
        codexDefaultSandboxPolicy: 'read-only',
      });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({
        codexModelOverride: 'gpt-5.6-sol',
        codexEffortOverride: 'max',
        codexServiceTierOverride: 'ultrafast',
        codexApprovalPolicyOverride: 'never',
        codexSandboxPolicyOverride: 'danger-full-access',
      }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveCodexModel).toBe('gpt-5.6-sol');
      expect(result.effectiveCodexEffort).toBe('max');
      expect(result.effectiveCodexServiceTier).toBe('ultrafast');
      expect(result.effectiveCodexApprovalPolicy).toBe('never');
      expect(result.effectiveCodexSandboxPolicy).toBe('danger-full-access');
      expect(result._overrides).toEqual(expect.arrayContaining([
        'codexModelOverride', 'codexEffortOverride', 'codexServiceTierOverride', 'codexApprovalPolicyOverride', 'codexSandboxPolicyOverride',
      ]));
    });

    it("'' stored on model/effort links (hand-edited) is treated as absent — falls through", async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        ...mockGlobalPrefs,
        codexDefaultModel: 'gpt-5.6-codex',
        codexDefaultServiceTier: 'priority',
      });
      // '' override must NOT shadow the global (the Claude modelOverride trap
      // is explicitly not replicated on the codex axes)
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({
        codexModelOverride: '',
        codexEffortOverride: '',
        codexServiceTierOverride: '',
      }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveCodexModel).toBe('gpt-5.6-codex');
      expect('effectiveCodexEffort' in result).toBe(false);
      expect(result.effectiveCodexServiceTier).toBe('priority');
    });

    it('out-of-vocabulary policy values (hand-edited) degrade that link, not the server', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        ...mockGlobalPrefs,
        codexDefaultApprovalPolicy: 'on-request',
        codexDefaultSandboxPolicy: 'garbage-value' as never,
      });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({
        codexApprovalPolicyOverride: 'not-a-policy',
      }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      // invalid override link absent → global wins; invalid global link absent → pinned floor
      expect(result.effectiveCodexApprovalPolicy).toBe('on-request');
      expect(result.effectiveCodexSandboxPolicy).toBe('workspace-write');
    });

    // The policy axes had no memory: every session entry recomputed the chain
    // and discarded whatever the user had cycled to in chat. 'latest' is the
    // Claude permissionMode mirror that gives them one.
    it("global 'latest' resolves to the policy the user last picked in chat", async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        ...mockGlobalPrefs,
        codexDefaultApprovalPolicy: 'latest',
        codexDefaultSandboxPolicy: 'latest',
        lastCodexApprovalPolicy: 'never',
        lastCodexSandboxPolicy: 'danger-full-access',
      });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveCodexApprovalPolicy).toBe('never');
      expect(result.effectiveCodexSandboxPolicy).toBe('danger-full-access');
    });

    it("'latest' with nothing remembered yet falls through to the pinned floor", async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        ...mockGlobalPrefs,
        codexDefaultApprovalPolicy: 'latest',
        codexDefaultSandboxPolicy: 'latest',
      });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveCodexApprovalPolicy).toBe('auto'); // BS-44 floor
      expect(result.effectiveCodexSandboxPolicy).toBe('workspace-write');
    });

    it("a project override still outranks a global 'latest'", async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        ...mockGlobalPrefs,
        codexDefaultApprovalPolicy: 'latest',
        lastCodexApprovalPolicy: 'never',
      });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({
        codexApprovalPolicyOverride: 'untrusted',
      }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');

      expect(result.effectiveCodexApprovalPolicy).toBe('untrusted');
    });
  });

  // getEffectiveCodexDefaults is the engine-side resolver (queue codex segments /
  // MCP codex spawn) — shares computeEffectiveCodexDefaults with the response builder.
  describe('getEffectiveCodexDefaults (Story 44.3)', () => {
    it('unset everywhere → pinned policies, model/effort undefined', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      const defaults = await projectService.getEffectiveCodexDefaults('/tmp/test-project');

      expect(defaults).toEqual({ approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' });
      expect(defaults.model).toBeUndefined();
      expect(defaults.effort).toBeUndefined();
    });

    it('project override > global on every axis', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        ...mockGlobalPrefs,
        codexDefaultModel: 'gpt-5.6-codex',
        codexDefaultApprovalPolicy: 'on-request',
      });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({
        codexModelOverride: 'gpt-5.6-sol',
        codexSandboxPolicyOverride: 'read-only',
      }));

      const defaults = await projectService.getEffectiveCodexDefaults('/tmp/test-project');

      expect(defaults.model).toBe('gpt-5.6-sol');       // override wins
      expect(defaults.effort).toBeUndefined();           // nothing set on this axis
      expect(defaults.approvalPolicy).toBe('on-request'); // global fills the gap
      expect(defaults.sandboxPolicy).toBe('read-only');   // override wins
    });

    it('global-only chain resolves globals', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        ...mockGlobalPrefs,
        codexDefaultEffort: 'medium',
        codexDefaultSandboxPolicy: 'read-only',
      });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));

      const defaults = await projectService.getEffectiveCodexDefaults('/tmp/test-project');

      expect(defaults.effort).toBe('medium');
      expect(defaults.sandboxPolicy).toBe('read-only');
      expect(defaults.approvalPolicy).toBe('auto'); // BS-44 floor
    });

    it('service tier (BS-31): project override > global; absent when unset', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        ...mockGlobalPrefs,
        codexDefaultServiceTier: 'priority',
      });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ codexServiceTierOverride: 'ultrafast' }));
      expect((await projectService.getEffectiveCodexDefaults('/tmp/test-project')).serviceTier).toBe('ultrafast');

      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));
      expect((await projectService.getEffectiveCodexDefaults('/tmp/test-project')).serviceTier).toBe('priority');

      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));
      expect('serviceTier' in (await projectService.getEffectiveCodexDefaults('/tmp/test-project'))).toBe(false);
    });
  });

  describe('getEffectiveCodexMaxAgentThreads', () => {
    it('project override > global > absent', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        ...mockGlobalPrefs,
        codexMaxAgentThreads: 4,
      });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ codexMaxAgentThreadsOverride: 6 }));
      expect(await projectService.getEffectiveCodexMaxAgentThreads('/tmp/test-project')).toBe(6);

      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));
      expect(await projectService.getEffectiveCodexMaxAgentThreads('/tmp/test-project')).toBe(4);

      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));
      expect(await projectService.getEffectiveCodexMaxAgentThreads('/tmp/test-project')).toBeUndefined();
    });

    it('a hand-edited out-of-range or non-integer link falls through', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        ...mockGlobalPrefs,
        codexMaxAgentThreads: 3,
      });
      for (const bad of [0, 999, 2.5, '5']) {
        vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ codexMaxAgentThreadsOverride: bad }));
        expect(await projectService.getEffectiveCodexMaxAgentThreads('/tmp/test-project')).toBe(3);
      }
    });

    it('rides the settings API response with its override marker', async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...mockGlobalPrefs });
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ codexMaxAgentThreadsOverride: 5 }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const res = await (projectService as any)._buildEffectiveResponse('/tmp/test-project');
      expect(res.effectiveCodexMaxAgentThreads).toBe(5);
      expect(res._overrides).toContain('codexMaxAgentThreadsOverride');
    });
  });

  // Story 44.3: the codex override fields ride the generic merge loop (null=delete)
  describe('writeProjectSettings — codex overrides (Story 44.3)', () => {
    it('null clears each codex override and leaves others intact', async () => {
      const existing = {
        codexModelOverride: 'gpt-5.6-codex',
        codexEffortOverride: 'high',
        codexApprovalPolicyOverride: 'never',
        codexSandboxPolicyOverride: 'read-only',
      };
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(existing));
      vi.mocked(fs.mkdir).mockResolvedValueOnce(undefined);
      vi.mocked(fs.writeFile).mockResolvedValueOnce(undefined); // .hammoc/.gitignore
      vi.mocked(fs.writeFile).mockResolvedValueOnce(undefined); // settings.json

      await projectService.writeProjectSettings('/tmp/test-project', {
        codexModelOverride: null,
        codexApprovalPolicyOverride: null,
      });

      const writtenData = JSON.parse(settingsWrite());
      expect(writtenData.codexModelOverride).toBeUndefined();
      expect(writtenData.codexApprovalPolicyOverride).toBeUndefined();
      expect(writtenData.codexEffortOverride).toBe('high');
      expect(writtenData.codexSandboxPolicyOverride).toBe('read-only');
    });
  });

  // methodologyOverride rides the generic merge loop (null=delete, value=set) — Story 43.1 Task 3.2
  describe('writeProjectSettings — methodologyOverride', () => {
    it('null clears methodologyOverride and leaves other fields intact', async () => {
      const existing = { methodologyOverride: 'grovespec', modelOverride: 'opus' };
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(existing));
      vi.mocked(fs.mkdir).mockResolvedValueOnce(undefined);
      vi.mocked(fs.writeFile).mockResolvedValueOnce(undefined); // .hammoc/.gitignore
      vi.mocked(fs.writeFile).mockResolvedValueOnce(undefined); // settings.json

      await projectService.writeProjectSettings('/tmp/test-project', { methodologyOverride: null });

      const writtenData = JSON.parse(settingsWrite());
      expect(writtenData.methodologyOverride).toBeUndefined();
      expect(writtenData.modelOverride).toBe('opus');
    });

    it('sets methodologyOverride when a value is provided', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({}));
      vi.mocked(fs.mkdir).mockResolvedValueOnce(undefined);
      vi.mocked(fs.writeFile).mockResolvedValueOnce(undefined); // .hammoc/.gitignore
      vi.mocked(fs.writeFile).mockResolvedValueOnce(undefined); // settings.json

      await projectService.writeProjectSettings('/tmp/test-project', { methodologyOverride: 'weavedoc' });

      const writtenData = JSON.parse(settingsWrite());
      expect(writtenData.methodologyOverride).toBe('weavedoc');
    });
  });
});

/**
 * Story 63.5: the run settings a server-started Hami conversation gets equal what Hami's
 * conversation screen sends (client pinnedRunSettings — chatStore.test.ts holds the same
 * table). Inputs are the residence after ensureResidence filled its permission keys.
 */
const HAMI_RUN_SETTINGS_TABLE: Array<{
  name: string;
  settings: Record<string, unknown>;
  prefs: Partial<UserPreferences>;
  expected: Record<string, unknown>;
}> = [
  {
    name: 'Claude Auto, model and effort picked',
    settings: { providerOverride: 'claude', permissionModeOverride: 'auto', codexApprovalPolicyOverride: 'auto', codexSandboxPolicyOverride: 'workspace-write', modelOverride: 'opus', effortOverride: 'high' },
    prefs: { defaultModel: 'sonnet' },
    expected: { permissionMode: 'auto', model: 'opus', effort: 'high' },
  },
  {
    name: 'Claude Bypass, "engine default" model with a global default model',
    settings: { providerOverride: 'claude', permissionModeOverride: 'bypassPermissions', codexApprovalPolicyOverride: 'never', codexSandboxPolicyOverride: 'danger-full-access', modelOverride: '' },
    prefs: { defaultModel: 'sonnet', defaultEffort: 'low' },
    expected: { permissionMode: 'bypassPermissions', model: 'sonnet', effort: 'low' },
  },
  {
    name: 'Claude Auto, "engine default" model and no global default model',
    settings: { providerOverride: 'claude', permissionModeOverride: 'auto', codexApprovalPolicyOverride: 'auto', codexSandboxPolicyOverride: 'workspace-write', modelOverride: '' },
    prefs: {},
    expected: { permissionMode: 'auto' },
  },
  {
    name: 'Codex Auto, model and effort picked',
    settings: { providerOverride: 'codex', permissionModeOverride: 'auto', codexApprovalPolicyOverride: 'auto', codexSandboxPolicyOverride: 'workspace-write', codexModelOverride: 'gpt-5.5', codexEffortOverride: 'high' },
    prefs: { codexDefaultModel: 'gpt-5' },
    expected: { model: 'gpt-5.5', codexEffort: 'high', codexApprovalPolicy: 'auto', codexSandboxPolicy: 'workspace-write' },
  },
  {
    name: 'Codex Bypass, model left empty → global default, no effort',
    settings: { providerOverride: 'codex', permissionModeOverride: 'bypassPermissions', codexApprovalPolicyOverride: 'never', codexSandboxPolicyOverride: 'danger-full-access', codexModelOverride: '' },
    prefs: { codexDefaultModel: 'gpt-5', codexDefaultServiceTier: 'fast' },
    expected: { model: 'gpt-5', codexServiceTier: 'fast', codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access' },
  },
];

describe('Story 63.5: a server-started Hami conversation resolves what Hami’s screen sends', () => {
  it.each(HAMI_RUN_SETTINGS_TABLE.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(c.settings));
    vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ permissionMode: 'default', ...c.prefs } as UserPreferences);
    const provider = await projectService.getEffectiveProvider('/tmp/res');
    expect(provider).toBe(c.settings.providerOverride);
    let resolved: Record<string, unknown>;
    if (provider === 'codex') {
      const d = await projectService.getEffectiveCodexDefaults('/tmp/res');
      resolved = {
        ...(d.model ? { model: d.model } : {}),
        ...(d.effort ? { codexEffort: d.effort } : {}),
        ...(d.serviceTier ? { codexServiceTier: d.serviceTier } : {}),
        codexApprovalPolicy: d.approvalPolicy,
        codexSandboxPolicy: d.sandboxPolicy,
      };
    } else {
      resolved = {
        permissionMode: await projectService.getEffectivePermissionMode('/tmp/res'),
        ...(await projectService.getEffectiveClaudeDefaults('/tmp/res')),
      };
    }
    expect(resolved).toEqual(c.expected);
  });
});
