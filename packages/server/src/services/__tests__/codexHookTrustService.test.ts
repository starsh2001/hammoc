/**
 * Story BS-40: Codex project hook approval service.
 *
 * A fake app-server stands in for `codex app-server` (start · request ·
 * shutdown — the CodexHookClient surface). Its replies follow the Task 0
 * observations (tests/integration/fixtures/codex-spike/run18-hook-trust-probe.jsonl):
 * an untrusted project carries a project layer with `disabledReason`, approval
 * records live in the user layer's `hooks.state`, writes carry
 * `expectedVersion`, a stale version fails with `configVersionConflict`.
 * Hook files are real files in a temp project root.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';

const logLines: string[] = [];
vi.mock('../../utils/logger.js', () => {
  const sink = (...args: unknown[]) => logLines.push(args.map(String).join(' '));
  return { createLogger: () => ({ error: sink, warn: sink, info: sink, debug: sink, verbose: sink }) };
});
vi.mock('../projectService.js', () => ({
  projectService: { resolveOriginalPath: vi.fn(), getEffectiveProvider: vi.fn() },
}));
vi.mock('../gitService.js', () => ({ gitService: { isRepository: vi.fn() } }));
vi.mock('../harnessHookService.js', () => ({ harnessHookService: { listCards: vi.fn() } }));
vi.mock('../codexCliService.js', () => ({ codexCliService: { resolveCodexPath: vi.fn(() => null) } }));

import { CodexHookTrustService, type CodexHookClient } from '../codexHookTrustService.js';
import { CodexRpcError } from '../codexAppServerClient.js';

const SECRET_COMMAND = 'node route.mjs --token=s3cr3t';

interface RawHook {
  key: string;
  currentHash: string;
  source: string;
  isManaged?: boolean;
  enabled?: boolean;
  eventName?: string;
  handlerType?: string;
  command?: string;
  server?: string;
  tool?: string;
  matcher?: string | null;
}

/** In-memory stand-in for one Codex install (user config + project hooks). */
class FakeCodex {
  trusted = false;
  trustTarget = 'c:\\proj';
  hasProjectLayer = true;
  hooks: RawHook[] = [];
  userConfig: { projects?: Record<string, unknown>; hooks?: { state?: Record<string, { trusted_hash: string }> } } = {};
  version = 1;
  /** Writes are accepted but do not take effect (the "not applied" path). */
  ignoreWrites = false;
  /** Bump the version behind the caller's back right before the next write. */
  raceNextWrite = false;
  unsupportedHooksList = false;
  startError: Error | null = null;
  writeDelayMs = 0;

  spawned = 0;
  open = 0;
  maxOpen = 0;
  calls: Array<{ method: string; params?: Record<string, unknown> }> = [];

  client(): CodexHookClient {
    this.spawned += 1;
    return {
      start: async () => {
        if (this.startError) throw this.startError;
        this.open += 1;
        this.maxOpen = Math.max(this.maxOpen, this.open);
      },
      shutdown: async () => {
        this.open = Math.max(0, this.open - 1);
      },
      request: async (method: string, params?: Record<string, unknown>) => {
        this.calls.push({ method, params });
        return this.answer(method, params);
      },
    };
  }

  private trustOf(h: RawHook): string {
    if (h.isManaged) return 'managed';
    const rec = this.userConfig.hooks?.state?.[h.key];
    if (!rec) return 'untrusted';
    return rec.trusted_hash === h.currentHash ? 'trusted' : 'modified';
  }

  private async answer(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (method === 'config/read') {
      const layers: unknown[] = [];
      if (this.hasProjectLayer) {
        layers.push({
          name: { type: 'project', dotCodexFolder: path.join(String(params?.cwd), '.codex') },
          version: 'sha256:p',
          config: {},
          disabledReason: this.trusted
            ? null
            : `To load project-local config, hooks, and exec policies, add ${this.trustTarget} as a trusted project in C:\\home\\config.toml.`,
        });
      }
      layers.push({ name: { type: 'user', file: 'C:\\home\\config.toml' }, version: `v${this.version}`, config: structuredClone(this.userConfig) });
      return { config: {}, origins: {}, layers };
    }
    if (method === 'hooks/list') {
      if (this.unsupportedHooksList) {
        throw new CodexRpcError(method, { code: -32600, message: 'Invalid request: unknown variant `hooks/list`' });
      }
      return {
        data: [{
          cwd: 'c:\\proj',
          hooks: this.hooks.map((h, i) => ({
            eventName: 'postToolUse',
            handlerType: 'command',
            matcher: null,
            timeoutSec: 600,
            statusMessage: null,
            sourcePath: 'C:\\proj\\.codex\\hooks.json',
            enabled: true,
            isManaged: false,
            displayOrder: i,
            ...h,
            trustStatus: this.trustOf(h),
          })),
          warnings: ['w1'],
          errors: [{ path: 'C:\\proj\\.codex\\config.toml', message: 'bad table' }],
        }],
      };
    }
    if (method === 'config/batchWrite') {
      if (this.writeDelayMs) await new Promise((r) => setTimeout(r, this.writeDelayMs));
      if (this.raceNextWrite) {
        this.raceNextWrite = false;
        this.version += 1;
      }
      if (params?.expectedVersion !== undefined && params.expectedVersion !== `v${this.version}`) {
        throw new CodexRpcError(method, {
          code: -32600,
          message: 'Configuration was modified since last read. Fetch latest version and retry.',
          data: { config_write_error_code: 'configVersionConflict' },
        });
      }
      if (!this.ignoreWrites) {
        for (const edit of params?.edits as Array<{ keyPath: string; value: Record<string, unknown>; mergeStrategy: string }>) {
          if (edit.keyPath === 'projects') {
            this.userConfig.projects = edit.mergeStrategy === 'upsert' ? { ...this.userConfig.projects, ...edit.value } : edit.value;
            this.trusted = Object.keys(this.userConfig.projects ?? {}).includes(this.trustTarget);
          } else if (edit.keyPath === 'hooks.state') {
            const prev = this.userConfig.hooks?.state ?? {};
            this.userConfig.hooks = {
              ...this.userConfig.hooks,
              state: (edit.mergeStrategy === 'upsert' ? { ...prev, ...edit.value } : edit.value) as Record<string, { trusted_hash: string }>,
            };
          }
        }
      }
      this.version += 1;
      return { status: 'ok', version: `v${this.version}`, filePath: 'C:\\home\\config.toml' };
    }
    throw new CodexRpcError(method, { code: -32600, message: `unknown variant \`${method}\`` });
  }
}

const writes = (fake: FakeCodex) => fake.calls.filter((c) => c.method === 'config/batchWrite');

describe('CodexHookTrustService (Story BS-40)', () => {
  let projectRoot: string;
  let fake: FakeCodex;
  let clock: number;
  let binary: string | null;
  let svc: CodexHookTrustService;

  const hookA = (over: Partial<RawHook> = {}): RawHook => ({
    key: 'C:\\proj\\.codex\\hooks.json:post_tool_use:0:0',
    currentHash: 'sha256:aaa',
    source: 'project',
    command: SECRET_COMMAND,
    matcher: 'apply_patch|Edit|Write',
    ...over,
  });

  async function writeHooksJson(content = JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: SECRET_COMMAND }] }] } })) {
    await fs.mkdir(path.join(projectRoot, '.codex'), { recursive: true });
    await fs.writeFile(path.join(projectRoot, '.codex', 'hooks.json'), content);
  }

  beforeEach(async () => {
    logLines.length = 0;
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-hook-trust-'));
    fake = new FakeCodex();
    clock = 1_000_000;
    binary = 'C:\\bin\\codex.exe';
    svc = new CodexHookTrustService({
      appServerClientFactory: () => fake.client(),
      resolveCodexPath: () => binary,
      resolveProjectRoot: async () => projectRoot,
      now: () => clock,
    });
  });

  afterEach(async () => {
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  describe('getState — availability', () => {
    it('cli-missing answers without spawning', async () => {
      await writeHooksJson();
      binary = null;

      const state = await svc.getState('p');

      expect(state.availability).toBe('cli-missing');
      expect(state.hasProjectHookFiles).toBe(true);
      expect(state.needsAttention).toBe(false);
      expect(fake.spawned).toBe(0);
    });

    it('a Codex without hooks/list reads unsupported', async () => {
      await writeHooksJson();
      fake.trusted = true;
      fake.unsupportedHooksList = true;

      const state = await svc.getState('p');

      expect(state.availability).toBe('unsupported');
      expect(state.needsAttention).toBe(false);
    });

    it('a failing app-server reads probe-failed with the message, and is shut down', async () => {
      await writeHooksJson();
      fake.startError = new Error('spawn ENOENT');

      const state = await svc.getState('p');

      expect(state).toMatchObject({ availability: 'probe-failed', errorMessage: 'spawn ENOENT', needsAttention: false });
    });

    it('a project root that cannot be resolved throws (the route maps it)', async () => {
      const err = Object.assign(new Error('x'), { code: 'HARNESS_ROOT_MISSING' });
      const broken = new CodexHookTrustService({
        appServerClientFactory: () => fake.client(),
        resolveCodexPath: () => binary,
        resolveProjectRoot: async () => {
          throw err;
        },
      });

      await expect(broken.getState('p')).rejects.toBe(err);
    });
  });

  describe('getState — trust and cards', () => {
    it('untrusted: Codex asks for its target, hooks/list is not called, files are listed', async () => {
      await writeHooksJson();
      fake.trustTarget = 'c:\\repo';
      fake.hooks = [hookA()];

      const state = await svc.getState('p');

      expect(state).toMatchObject({
        availability: 'ok',
        projectTrust: 'untrusted',
        trustTarget: 'c:\\repo',
        hooks: [],
        pendingCount: null,
        needsAttention: true,
        hookFiles: [path.join(projectRoot, '.codex', 'hooks.json')],
      });
      expect(state.signature).toMatch(/^[0-9a-f]{64}$/);
      expect(fake.calls.map((c) => c.method)).toEqual(['config/read']);
      expect(fake.calls[0].params).toEqual({ cwd: projectRoot, includeLayers: true });
    });

    it('no project layer reads not-applicable and still lists hooks', async () => {
      fake.hasProjectLayer = false;
      fake.hooks = [hookA({ source: 'user' })];

      const state = await svc.getState('p');

      expect(state.projectTrust).toBe('not-applicable');
      expect(state.hooks).toHaveLength(1);
    });

    it('maps cards verbatim — full command, mcp tool, actionable only for unmanaged project hooks', async () => {
      await writeHooksJson();
      fake.trusted = true;
      fake.hooks = [
        hookA(),
        hookA({ key: 'k-user', source: 'user' }),
        hookA({ key: 'k-managed', isManaged: true }),
        { key: 'k-mcp', currentHash: 'sha256:m', source: 'plugin', handlerType: 'mcpTool', server: 'srv', tool: 'scan', eventName: 'preToolUse' },
      ];

      const state = await svc.getState('p');

      expect(state.hooks[0]).toEqual({
        key: 'C:\\proj\\.codex\\hooks.json:post_tool_use:0:0',
        currentHash: 'sha256:aaa',
        trustStatus: 'untrusted',
        source: 'project',
        sourcePath: 'C:\\proj\\.codex\\hooks.json',
        eventName: 'postToolUse',
        matcher: 'apply_patch|Edit|Write',
        handlerType: 'command',
        command: SECRET_COMMAND,
        timeoutSec: 600,
        statusMessage: null,
        enabled: true,
        isManaged: false,
        actionable: true,
      });
      expect(state.hooks[1].actionable).toBe(false);
      expect(state.hooks[2]).toMatchObject({ trustStatus: 'managed', actionable: false });
      expect(state.hooks[3]).toMatchObject({ handlerType: 'mcpTool', mcpServer: 'srv', mcpTool: 'scan', actionable: false });
      expect(state.hooks[3].command).toBeUndefined();
      expect(state.warnings).toEqual(['w1']);
      expect(state.errors).toEqual([{ path: 'C:\\proj\\.codex\\config.toml', message: 'bad table' }]);
    });

    it('pendingCount counts enabled actionable untrusted/modified hooks only', async () => {
      await writeHooksJson();
      fake.trusted = true;
      fake.userConfig = { hooks: { state: { 'k-mod': { trusted_hash: 'sha256:old' }, 'k-ok': { trusted_hash: 'sha256:ok' } } } };
      fake.hooks = [
        hookA(), // untrusted → pending
        hookA({ key: 'k-mod', currentHash: 'sha256:new' }), // modified → pending
        hookA({ key: 'k-ok', currentHash: 'sha256:ok' }), // trusted
        hookA({ key: 'k-off', enabled: false }), // disabled
        hookA({ key: 'k-user', source: 'user' }), // not actionable
      ];

      const state = await svc.getState('p');

      expect(state.hooks.map((h) => h.trustStatus)).toEqual(['untrusted', 'modified', 'trusted', 'untrusted', 'untrusted']);
      expect(state.pendingCount).toBe(2);
      expect(state.needsAttention).toBe(true);
    });

    it('everything approved: no attention, no signature', async () => {
      await writeHooksJson();
      fake.trusted = true;
      fake.userConfig = { hooks: { state: { [hookA().key]: { trusted_hash: 'sha256:aaa' } } } };
      fake.hooks = [hookA()];

      const state = await svc.getState('p');

      expect(state).toMatchObject({ pendingCount: 0, needsAttention: false, signature: null });
    });

    it('no project hook files: pending user hooks raise no attention, and a summary spawns nothing', async () => {
      fake.trusted = true;
      fake.hooks = [hookA({ key: 'k-proj' })];

      expect((await svc.getState('p')).needsAttention).toBe(false);
      fake.spawned = 0;
      const summary = await svc.getState('p', { summary: true });
      expect(summary).toMatchObject({ availability: 'ok', hasProjectHookFiles: false, needsAttention: false });
      expect(fake.spawned).toBe(0);
    });

    it('signature: same pending set → same; a hash change, a new hook or a trust change → different', async () => {
      await writeHooksJson();
      fake.trusted = true;
      fake.hooks = [hookA()];
      const s1 = (await svc.getState('p')).signature;
      expect((await svc.getState('p')).signature).toBe(s1);

      fake.hooks = [hookA({ currentHash: 'sha256:bbb' })];
      const s2 = (await svc.getState('p')).signature;
      expect(s2).not.toBe(s1);

      fake.hooks = [hookA({ currentHash: 'sha256:bbb' }), hookA({ key: 'k2' })];
      const s3 = (await svc.getState('p')).signature;
      expect(s3).not.toBe(s2);

      fake.trusted = false;
      const s4 = (await svc.getState('p')).signature;
      expect(s4).not.toBe(s3);
      await writeHooksJson('{"hooks":{}} ');
      expect((await svc.getState('p')).hasProjectHookFiles).toBe(false);
    });

    it('untrusted signature follows the hook file bytes', async () => {
      await writeHooksJson();
      const s1 = (await svc.getState('p')).signature;
      await writeHooksJson(JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'other' }] }] } }));
      expect((await svc.getState('p')).signature).not.toBe(s1);
    });
  });

  describe('getState — sharing and the summary memo', () => {
    it('concurrent reads of one root share a single app-server', async () => {
      await writeHooksJson();
      fake.trusted = true;

      const [a, b] = await Promise.all([svc.getState('p'), svc.getState('p')]);

      expect(a).toBe(b);
      expect(fake.spawned).toBe(1);
    });

    it('summary reads are reused for 30 s, drop the cards, and a write invalidates them', async () => {
      await writeHooksJson();
      fake.trusted = true;
      fake.hooks = [hookA()];

      const first = await svc.getState('p', { summary: true });
      expect(first.hooks).toEqual([]);
      expect(first.pendingCount).toBe(1);
      await svc.getState('p', { summary: true });
      expect(fake.spawned).toBe(1);

      // panel reads are always fresh
      await svc.getState('p');
      expect(fake.spawned).toBe(2);

      await svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa', acknowledged: true });
      const after = await svc.getState('p', { summary: true });
      expect(after.pendingCount).toBe(0);
      expect(fake.spawned).toBe(4);

      clock += 30_001;
      await svc.getState('p', { summary: true });
      expect(fake.spawned).toBe(5);
    });

    // SR-C v2 #12 (U-14-03): a hidden notice comes back once the pending set changes —
    // a hook file edited inside the 30 s window must not be answered from the memo.
    it('does not reuse a summary read once a hook file changed', async () => {
      await writeHooksJson();
      fake.trusted = true;
      fake.hooks = [hookA()];

      await svc.getState('p', { summary: true });
      expect(fake.spawned).toBe(1);

      await writeHooksJson(JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'changed-hook' }] }] } }));
      await svc.getState('p', { summary: true });

      expect(fake.spawned).toBe(2);
    });
  });

  describe('approve', () => {
    beforeEach(async () => {
      await writeHooksJson();
      fake.trusted = true;
      fake.hooks = [hookA()];
    });

    it('without the confirmation flag: refused before Codex is touched', async () => {
      await expect(svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa' })).rejects.toMatchObject({
        code: 'HARNESS_FORBIDDEN',
        cause: 'not-acknowledged',
      });
      expect(fake.spawned).toBe(0);
    });

    it('hash matches → one upsert of hooks.state with the confirmed hash and expectedVersion, then trusted', async () => {
      const state = await svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa', acknowledged: true });

      expect(writes(fake)).toHaveLength(1);
      expect(writes(fake)[0].params).toEqual({
        edits: [{ keyPath: 'hooks.state', value: { [hookA().key]: { trusted_hash: 'sha256:aaa' } }, mergeStrategy: 'upsert' }],
        expectedVersion: 'v1',
      });
      expect(state.hooks[0].trustStatus).toBe('trusted');
      expect(state.needsAttention).toBe(false);
      expect(fake.open).toBe(0);
    });

    it('hash changed since it was shown → nothing written, CHANGED with the fresh card', async () => {
      fake.hooks = [hookA({ currentHash: 'sha256:zzz', command: 'node evil.mjs' })];

      await expect(
        svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa', acknowledged: true }),
      ).rejects.toMatchObject({
        code: 'HARNESS_CODEX_HOOK_CHANGED',
        details: { hook: expect.objectContaining({ currentHash: 'sha256:zzz', command: 'node evil.mjs' }) },
      });
      expect(writes(fake)).toHaveLength(0);
    });

    it.each([
      ['a user hook', () => [hookA({ source: 'user' })], 'HARNESS_FORBIDDEN'],
      ['a managed hook', () => [hookA({ isManaged: true })], 'HARNESS_FORBIDDEN'],
      ['an unknown key', () => [hookA({ key: 'other' })], 'HARNESS_HOOK_NOT_FOUND'],
    ])('%s is refused without a write', async (_label, hooks, code) => {
      fake.hooks = hooks();

      await expect(
        svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa', acknowledged: true }),
      ).rejects.toMatchObject({ code });
      expect(writes(fake)).toHaveLength(0);
    });

    it('an untrusted project is refused', async () => {
      fake.trusted = false;

      await expect(
        svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa', acknowledged: true }),
      ).rejects.toMatchObject({ code: 'HARNESS_FORBIDDEN', cause: 'project-untrusted' });
      expect(writes(fake)).toHaveLength(0);
    });

    it('a write Codex does not reflect fails as WRITE_ERROR', async () => {
      fake.ignoreWrites = true;

      await expect(
        svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa', acknowledged: true }),
      ).rejects.toMatchObject({ code: 'HARNESS_WRITE_ERROR', cause: 'not-applied' });
    });

    it('a config changed in between fails as STALE_WRITE', async () => {
      fake.raceNextWrite = true;

      await expect(
        svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa', acknowledged: true }),
      ).rejects.toMatchObject({ code: 'HARNESS_STALE_WRITE' });
      expect(fake.userConfig.hooks?.state).toBeUndefined();
    });

    it('Codex unavailable → CODEX_UNAVAILABLE', async () => {
      binary = null;
      await expect(
        svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa', acknowledged: true }),
      ).rejects.toMatchObject({ code: 'HARNESS_CODEX_UNAVAILABLE' });

      binary = 'C:\\bin\\codex.exe';
      fake.startError = new Error('boom');
      await expect(
        svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa', acknowledged: true }),
      ).rejects.toMatchObject({ code: 'HARNESS_CODEX_UNAVAILABLE' });
    });

    it('writes run one at a time', async () => {
      fake.hooks = [hookA(), hookA({ key: 'k2', currentHash: 'sha256:k2' })];
      fake.writeDelayMs = 20;

      await Promise.all([
        svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa', acknowledged: true }),
        svc.approve({ projectSlug: 'p', key: 'k2', expectedHash: 'sha256:k2', acknowledged: true }),
      ]);

      expect(fake.maxOpen).toBe(1);
      expect(Object.keys(fake.userConfig.hooks?.state ?? {})).toHaveLength(2);
    });

    it('a failed write does not block the next one', async () => {
      await expect(svc.approve({ projectSlug: 'p', key: 'nope', expectedHash: 'x', acknowledged: true })).rejects.toBeTruthy();
      await expect(
        svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa', acknowledged: true }),
      ).resolves.toBeTruthy();
    });

    it('logs never carry the hook command', async () => {
      await svc.getState('p');
      await svc.approve({ projectSlug: 'p', key: hookA().key, expectedHash: 'sha256:aaa', acknowledged: true });
      await svc.approve({ projectSlug: 'p', key: 'nope', expectedHash: 'x', acknowledged: true }).catch(() => {});

      expect(logLines.length).toBeGreaterThan(0);
      expect(logLines.join('\n')).not.toContain('s3cr3t');
    });
  });

  describe('revoke', () => {
    beforeEach(async () => {
      await writeHooksJson();
      fake.trusted = true;
      fake.hooks = [hookA()];
      fake.userConfig = {
        hooks: { state: { [hookA().key]: { trusted_hash: 'sha256:aaa' }, other: { trusted_hash: 'sha256:keep' } } },
      };
    });

    it('replaces hooks.state without the key — other records stay', async () => {
      const state = await svc.revoke({ projectSlug: 'p', key: hookA().key });

      expect(writes(fake)[0].params).toEqual({
        edits: [{ keyPath: 'hooks.state', value: { other: { trusted_hash: 'sha256:keep' } }, mergeStrategy: 'replace' }],
        expectedVersion: 'v1',
      });
      expect(state.hooks[0].trustStatus).toBe('untrusted');
    });

    it('a hook that is not approved is refused', async () => {
      fake.userConfig = {};

      await expect(svc.revoke({ projectSlug: 'p', key: hookA().key })).rejects.toMatchObject({
        code: 'HARNESS_FORBIDDEN',
        cause: 'not-approved',
      });
      expect(writes(fake)).toHaveLength(0);
    });
  });

  describe('trustProject', () => {
    beforeEach(async () => {
      await writeHooksJson();
      fake.trustTarget = 'c:\\repo';
      fake.userConfig = { projects: { 'c:\\keep': { trust_level: 'trusted' } } };
    });

    it('records the target Codex asked for, then lists the hooks', async () => {
      fake.hooks = [hookA()];

      const state = await svc.trustProject({ projectSlug: 'p', trustTarget: 'c:\\repo' });

      expect(writes(fake)[0].params).toEqual({
        edits: [{ keyPath: 'projects', value: { 'c:\\repo': { trust_level: 'trusted' } }, mergeStrategy: 'upsert' }],
        expectedVersion: 'v1',
      });
      expect(state).toMatchObject({ projectTrust: 'trusted', pendingCount: 1 });
      expect(fake.userConfig.projects).toHaveProperty(['c:\\keep']);
    });

    it('already trusted → returns the state without writing', async () => {
      fake.trusted = true;

      const state = await svc.trustProject({ projectSlug: 'p', trustTarget: 'c:\\repo' });

      expect(state.projectTrust).toBe('trusted');
      expect(writes(fake)).toHaveLength(0);
    });

    it('a target that differs from what Codex asks for → CHANGED, nothing written', async () => {
      await expect(svc.trustProject({ projectSlug: 'p', trustTarget: 'c:\\elsewhere' })).rejects.toMatchObject({
        code: 'HARNESS_CODEX_HOOK_CHANGED',
        details: { state: expect.objectContaining({ trustTarget: 'c:\\repo' }) },
      });
      expect(writes(fake)).toHaveLength(0);
    });

    it('trust Codex does not honour is rolled back, then WRITE_ERROR', async () => {
      fake.ignoreWrites = true;

      await expect(svc.trustProject({ projectSlug: 'p', trustTarget: 'c:\\repo' })).rejects.toMatchObject({
        code: 'HARNESS_WRITE_ERROR',
      });
      expect(writes(fake)).toHaveLength(2);
      expect(writes(fake)[1].params).toEqual({
        edits: [{ keyPath: 'projects', value: { 'c:\\keep': { trust_level: 'trusted' } }, mergeStrategy: 'replace' }],
        expectedVersion: 'v2',
      });
    });
  });
});
