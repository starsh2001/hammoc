/**
 * Story 54.1 Tasks 2.4 / 3.1 / 5.5 — the runner's product wiring: boot
 * restore steps, the restore-failure query, and the product load-target
 * check. Story 54.2 Task 2.5 — the saved-script resolver injection. Runs on a
 * temp HAMMOC_HOME_OVERRIDE; the session store, the stream table and the
 * project-root lookup are stubbed.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  files: new Set<string>(),
  streams: new Map<string, string[]>(),
  roots: new Map<string, string>(),
  rootLookups: [] as string[],
  /** Project sessions-index entries `${slug}/${id}` — the 55.3 codex membership signal. */
  indexEntries: new Set<string>(),
}));
vi.mock('../projectService.js', () => ({
  projectService: {
    resolveOriginalPath: async (slug: string) => {
      stubs.rootLookups.push(slug);
      const root = stubs.roots.get(slug);
      if (root === undefined) throw new Error(`PROJECT_NOT_FOUND ${slug}`);
      return root;
    },
  },
}));
vi.mock('../../handlers/websocket.js', () => ({
  getActiveStreamMetaByProject: (slug: string) => (stubs.streams.get(slug) ?? []).map((sessionId) => ({ sessionId, firstPrompt: '' })),
}));
vi.mock('../sessionService.js', () => ({
  sessionService: {
    isValidPathParam: (p: string) => /^[a-zA-Z0-9_-]+$/.test(p),
    sessionFileExists: (slug: string, id: string) => stubs.files.has(`${slug}/${id}`),
    getSessionProvider: async () => 'claude',
    getProjectDir: (slug: string) => join('/nonexistent-claude-projects', slug),
    getSessionIndexEntry: async (slug: string, id: string) =>
      stubs.indexEntries.has(`${slug}/${id}`) ? { sessionId: id, provider: 'codex' } : null,
  },
}));

import { CheckpointStore } from '../scriptRunner/checkpointStore.js';
import { SCRIPT_RUNNER_ERRORS } from '../scriptRunner/errors.js';
import { ScriptRunnerRegistry } from '../scriptRunner/scriptRunnerRegistry.js';
import { MockScriptEngine } from '../scriptRunner/mockEngine.js';
import { judgeSessionInput, SessionOwnershipLedger, sharedSessionOwnershipLedger } from '../scriptRunner/sessionOwnership.js';
import {
  ensureRunnerProjectRoot,
  forgetRunnerProjectRoot,
  installProductRunnerOptions,
  listRestoreFailures,
  makeLoadTargetVerifier,
  preregisterRunnerLocks,
  restoreRunnerInstances,
} from '../scriptRunnerProductWiring.js';

let home = '';
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.HAMMOC_HOME_OVERRIDE;
  home = mkdtempSync(join(tmpdir(), 'hs-wiring-test-'));
  process.env.HAMMOC_HOME_OVERRIDE = home;
  stubs.files.clear();
  stubs.streams.clear();
  stubs.roots.clear();
  stubs.rootLookups.length = 0;
});
afterEach(() => {
  // The boot steps use the shared ledger — hand back what they took.
  for (const project of ['proj-a', 'proj-b']) {
    for (const { sessionId } of sharedSessionOwnershipLedger.entriesForProject(project)) {
      sharedSessionOwnershipLedger.release(sessionId);
    }
  }
  if (previous === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = previous;
  rmSync(home, { recursive: true, force: true });
});

const projectDir = (slug: string) => join(home, '.hammoc', 'script-runner', slug);

function pausedInstanceWithLock(slug: string, instanceId: string, sessionId: string): void {
  new CheckpointStore(slug, instanceId).init({
    scriptName: null,
    displayName: 'ad-hoc #1',
    createdAt: '2026-09-26T00:00:00.000Z',
    state: 'paused',
    initialSource: 'return 1;',
  });
  writeFileSync(
    join(projectDir(slug), 'session-locks.json'),
    JSON.stringify({ [sessionId]: { instanceId, memberInstanceId: instanceId } }),
    'utf8',
  );
}

describe('54.1 Task 2 — boot restore steps', () => {
  it('with no runner root both steps are no-ops', async () => {
    const registry = new ScriptRunnerRegistry();
    const result = preregisterRunnerLocks(registry);
    expect(result).toBeUndefined(); // synchronous — no Promise
    await restoreRunnerInstances(registry);
    expect(registry.list('proj-a')).toEqual([]);
    expect(stubs.rootLookups).toEqual([]); // 54.2: no runner project → no root lookup
  });

  it('preregistration locks every project synchronously; one failing project does not stop the others', async () => {
    pausedInstanceWithLock('proj-a', 'inst-a', 'sess-a');
    pausedInstanceWithLock('proj-b', 'inst-b', 'sess-b');
    const registry = new ScriptRunnerRegistry();
    const original = registry.preregisterLocks.bind(registry);
    registry.preregisterLocks = (slug, ledger) => {
      if (slug === 'proj-a') throw new Error('boom');
      return original(slug, ledger);
    };
    preregisterRunnerLocks(registry);
    expect(judgeSessionInput({ sessionId: 'sess-b', kind: 'turn' }).allowed).toBe(false);
    expect(judgeSessionInput({ sessionId: 'sess-a', kind: 'turn' }).allowed).toBe(true);
  });

  it('instance loading restores every project and isolates a throwing one', async () => {
    pausedInstanceWithLock('proj-a', 'inst-a', 'sess-a');
    pausedInstanceWithLock('proj-b', 'inst-b', 'sess-b');
    const registry = new ScriptRunnerRegistry();
    const original = registry.restore.bind(registry);
    registry.restore = (slug, ledger) => {
      if (slug === 'proj-a') throw new Error('boom');
      return original(slug, ledger);
    };
    await restoreRunnerInstances(registry);
    expect(registry.list('proj-b').map((d) => d.instanceId)).toEqual(['inst-b']);
    expect(registry.list('proj-a')).toEqual([]);
  });

  it('announces each loaded project to the post-restore hook (54.3); a throwing hook stops nothing', async () => {
    pausedInstanceWithLock('proj-a', 'inst-a', 'sess-a');
    pausedInstanceWithLock('proj-b', 'inst-b', 'sess-b');
    const registry = new ScriptRunnerRegistry();
    const seen: string[] = [];
    await restoreRunnerInstances(registry, (slug) => {
      seen.push(`${slug}:${registry.list(slug).length}`);
      if (slug === 'proj-a') throw new Error('hook boom');
    });
    expect(seen.sort()).toEqual(['proj-a:1', 'proj-b:1']);
  });

  it('RU-13.3 v2 #27: runs a restart could not restore are told — once per project, the lock-table row not counted', async () => {
    pausedInstanceWithLock('proj-a', 'inst-a', 'sess-a');
    writeFileSync(join(projectDir('proj-a'), 'inst-a', 'meta.json'), '{ torn', 'utf8');
    pausedInstanceWithLock('proj-b', 'inst-b', 'sess-b');
    const registry = new ScriptRunnerRegistry();
    const notices: Array<{ projectSlug: string; count: number }> = [];
    await restoreRunnerInstances(registry, undefined, async (input) => {
      notices.push(input);
    });
    expect(notices).toEqual([{ projectSlug: 'proj-a', count: 1 }]);
  });

  it('RU-14.2 v2 #9: no notice for a run with nothing to release — never locked, or released before the restart', async () => {
    pausedInstanceWithLock('proj-a', 'inst-a', 'sess-a');
    writeFileSync(join(projectDir('proj-a'), 'inst-a', 'meta.json'), '{ torn', 'utf8');
    writeFileSync(join(projectDir('proj-a'), 'session-locks.json'), '{}', 'utf8');
    const notices: Array<{ projectSlug: string; count: number }> = [];
    const notify = async (input: { projectSlug: string; count: number }) => {
      notices.push(input);
    };
    await restoreRunnerInstances(new ScriptRunnerRegistry(), undefined, notify);
    expect(notices).toEqual([]);

    pausedInstanceWithLock('proj-b', 'inst-b', 'sess-b');
    writeFileSync(join(projectDir('proj-b'), 'inst-b', 'meta.json'), '{ torn', 'utf8');
    const first = new ScriptRunnerRegistry();
    first.restore('proj-b');
    first.releaseRestoreFailureLocks('proj-b', 'inst-b');
    first.unloadProject('proj-b');
    await restoreRunnerInstances(new ScriptRunnerRegistry(), undefined, notify);
    expect(notices).toEqual([]);
  });
});

describe('54.1 Task 3.1 — restore-failure query', () => {
  it('each failure row carries the sessions its instance holds; the table row carries none', () => {
    pausedInstanceWithLock('proj-a', 'inst-a', 'sess-a');
    writeFileSync(join(projectDir('proj-a'), 'inst-a', 'meta.json'), '{ torn', 'utf8');
    const registry = new ScriptRunnerRegistry();
    registry.restore('proj-a');
    expect(listRestoreFailures('proj-a', registry)).toEqual([
      expect.objectContaining({ instanceId: 'inst-a', sessionIds: ['sess-a'] }),
    ]);

    mkdirSync(projectDir('proj-b'), { recursive: true });
    writeFileSync(join(projectDir('proj-b'), 'session-locks.json'), '{ torn', 'utf8');
    registry.restore('proj-b');
    const rows = listRestoreFailures('proj-b', registry);
    expect(rows).toHaveLength(1);
    expect(rows[0].instanceId).toBe('(session-locks)');
    expect(rows[0]).not.toHaveProperty('sessionIds');
  });

  it('no failures → empty', () => {
    expect(listRestoreFailures('proj-a', new ScriptRunnerRegistry())).toEqual([]);
  });

  it('RU-14.2 v2 #9: a released row leaves the list, a deleted record folder drops its row and its lock', () => {
    pausedInstanceWithLock('proj-a', 'inst-a', 'sess-a');
    writeFileSync(join(projectDir('proj-a'), 'inst-a', 'meta.json'), '{ torn', 'utf8');
    const registry = new ScriptRunnerRegistry();
    registry.restore('proj-a');
    expect(registry.releaseRestoreFailureLocks('proj-a', 'inst-a')).toEqual(['sess-a']);
    expect(listRestoreFailures('proj-a', registry)).toEqual([]);

    pausedInstanceWithLock('proj-b', 'inst-b', 'sess-b');
    writeFileSync(join(projectDir('proj-b'), 'inst-b', 'meta.json'), '{ torn', 'utf8');
    registry.restore('proj-b');
    rmSync(join(projectDir('proj-b'), 'inst-b'), { recursive: true, force: true });
    expect(listRestoreFailures('proj-b', registry)).toEqual([]);
    expect(sharedSessionOwnershipLedger.isOwned('sess-b')).toBe(false);
  });
});

describe('54.1 Task 5.3 — product load-target check', () => {
  const others = { theirs: 'proj-b' } as Record<string, string>;
  const verify = makeLoadTargetVerifier('proj-a', {
    sessionFileExists: (slug, id) => stubs.files.has(`${slug}/${id}`),
    activeStreamSessionIds: (slug) => stubs.streams.get(slug) ?? [],
    otherProjectOf: (_slug, id) => others[id],
  });

  it('passes a session whose transcript is in this project', () => {
    stubs.files.add('proj-a/mine');
    expect(() => verify('mine')).not.toThrow();
  });

  it('passes a first turn still streaming in this project (no file yet)', () => {
    stubs.streams.set('proj-a', ['fresh']);
    expect(() => verify('fresh')).not.toThrow();
  });

  it("refuses another project's session and a missing one — distinct messages, one code", () => {
    stubs.streams.set('proj-b', ['theirs']);
    expect(() => verify('theirs')).toThrow(
      expect.objectContaining({ code: SCRIPT_RUNNER_ERRORS.UNKNOWN_SESSION_ID, message: expect.stringContaining('another project (proj-b)') }),
    );
    expect(() => verify('nobody')).toThrow(
      expect.objectContaining({ code: SCRIPT_RUNNER_ERRORS.UNKNOWN_SESSION_ID, message: expect.stringContaining('no session') }),
    );
  });

  it('refuses a path-unsafe id without touching the store', () => {
    const probed: string[] = [];
    const guarded = makeLoadTargetVerifier('proj-a', {
      sessionFileExists: (_s, id) => (probed.push(id), true),
      activeStreamSessionIds: () => [],
      otherProjectOf: () => undefined,
    });
    expect(() => guarded('../proj-b/x')).toThrow(expect.objectContaining({ code: SCRIPT_RUNNER_ERRORS.UNKNOWN_SESSION_ID }));
    expect(probed).toEqual([]);
  });

  it('the default deps read the session store and the stream table', async () => {
    const productVerify = makeLoadTargetVerifier('proj-a');
    stubs.files.add('proj-a/on-disk');
    stubs.streams.set('proj-a', ['live']);
    expect(() => productVerify('on-disk')).not.toThrow();
    expect(() => productVerify('live')).not.toThrow();
    // Story 55.3: the miss consults the sessions-index (async) before refusing.
    await expect(Promise.resolve(productVerify('gone'))).rejects.toMatchObject({ code: SCRIPT_RUNNER_ERRORS.UNKNOWN_SESSION_ID });
  });

  it('a session with no Claude JSONL passes through the project sessions-index entry (55.3 — codex membership)', async () => {
    // A codex session's rollout lives outside the project tree, so its
    // membership signal is the project's sessions-index entry.
    stubs.indexEntries.add('proj-a/cx-thread');
    const productVerify = makeLoadTargetVerifier('proj-a');
    await expect(Promise.resolve(productVerify('cx-thread'))).resolves.toBeUndefined();
    await expect(Promise.resolve(productVerify('cx-unknown'))).rejects.toMatchObject({ code: SCRIPT_RUNNER_ERRORS.UNKNOWN_SESSION_ID });
    // Deps without the index signal (the pre-55.3 test shape) keep the sync refusal.
    const syncVerify = makeLoadTargetVerifier('proj-a', {
      sessionFileExists: () => false,
      activeStreamSessionIds: () => [],
      otherProjectOf: () => undefined,
    });
    expect(() => syncVerify('cx-thread')).toThrow(expect.objectContaining({ code: SCRIPT_RUNNER_ERRORS.UNKNOWN_SESSION_ID }));
  });
});

describe('54.2 Task 2.5 — saved-script resolver injection', () => {
  // The root cache is module state: every test uses its own project slug.
  let slugSeq = 0;
  const nextSlug = () => `assets-${++slugSeq}`;
  function projectWithScripts(slug: string, scripts: Record<string, string>): string {
    const root = join(home, `root-${slug}`);
    mkdirSync(join(root, '.hammoc-scripts'), { recursive: true });
    for (const [name, source] of Object.entries(scripts)) {
      writeFileSync(join(root, '.hammoc-scripts', `${name}.hm.js`), source, 'utf8');
    }
    stubs.roots.set(slug, root);
    return root;
  }
  function productOptions(slug: string) {
    const registry = new ScriptRunnerRegistry(join(home, 'runner-root'));
    installProductRunnerOptions(registry);
    const factory = (registry as unknown as { runnerOptionsFactory: (s: string) => { resolveScript?: (n: string) => string | undefined; projectRoot?: string } }).runnerOptionsFactory;
    return { registry, options: factory(slug) };
  }

  it('the product resolver reads the cached root at call time; a cache miss resolves nothing', async () => {
    const slug = nextSlug();
    projectWithScripts(slug, { child: 'return 7;' });
    const { options } = productOptions(slug);
    expect(options.resolveScript?.('child')).toBeUndefined(); // root not resolved yet
    await ensureRunnerProjectRoot(slug);
    expect(options.resolveScript?.('child')).toBe('return 7;'); // same options object, later root
    expect(options.resolveScript?.('ghost')).toBeUndefined();
  });

  it('ISSUE-144 — the factory injects the cached project root at build time; unresolved stays absent', async () => {
    const slug = nextSlug();
    const root = projectWithScripts(slug, {});
    // Built before the root is secured: absent, so readProjectFile keeps its
    // loud PROJECT_ROOT_UNAVAILABLE instead of a silent wrong root.
    expect(productOptions(slug).options.projectRoot).toBeUndefined();
    await ensureRunnerProjectRoot(slug);
    expect(productOptions(slug).options.projectRoot).toBe(root);
  });

  // RU-15.1 v2 #7 — the cache keyed the raw slug, so a move's forget of the
  // canonical spelling left a case variant's pre-move root behind.
  it('a case variant of a Windows slug shares one cache entry: forgetting either spelling drops it', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const slug = nextSlug();
      const variant = slug.toUpperCase();
      stubs.roots.set(variant, join(home, 'before-move'));
      expect(await ensureRunnerProjectRoot(variant)).toBe(join(home, 'before-move'));
      forgetRunnerProjectRoot(slug); // the move forgets the canonical spelling
      stubs.roots.set(variant, join(home, 'after-move'));
      expect(await ensureRunnerProjectRoot(variant)).toBe(join(home, 'after-move'));
      // One entry: the canonical spelling is served from the variant's lookup.
      expect(await ensureRunnerProjectRoot(slug)).toBe(join(home, 'after-move'));
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('a failed root lookup is not cached', async () => {
    const slug = nextSlug();
    expect(await ensureRunnerProjectRoot(slug)).toBeUndefined();
    projectWithScripts(slug, {});
    expect(await ensureRunnerProjectRoot(slug)).toBe(join(home, `root-${slug}`));
    expect(await ensureRunnerProjectRoot(slug)).toBe(join(home, `root-${slug}`));
    expect(stubs.rootLookups.filter((s) => s === slug)).toHaveLength(2);
  });

  it('run(name) spawns the ON-DISK .hammoc-scripts/<name>.hm.js as the child; args arrive as api.args; an unknown name is UNKNOWN_SCRIPT_NAME', { timeout: 60_000 }, async () => {
    const slug = nextSlug();
    projectWithScripts(slug, {
      child: `/* @hammoc-params { "x": { "type": "number", "required": true } } */
        return { doubled: api.args.x * 2 };`,
    });
    await ensureRunnerProjectRoot(slug);
    const { registry } = productOptions(slug);
    const src = `
      const kid = await api.run('child', { x: 21 });
      let ghost = null;
      try { await api.run('ghost', null); } catch (e) { ghost = e.code; }
      return { kid, ghost };
    `;
    const root = registry.create({
      projectSlug: slug,
      source: src,
      engine: new MockScriptEngine(),
      runnerOptions: { ownershipLedger: new SessionOwnershipLedger() },
    });
    const outcome = await root.runner.start(src);
    expect(outcome).toEqual({
      status: 'completed',
      value: { kid: { doubled: 42 }, ghost: SCRIPT_RUNNER_ERRORS.UNKNOWN_SCRIPT_NAME },
    });
    const child = registry.list(slug).find((d) => d.parentInstanceId === root.descriptor.instanceId);
    expect(child?.scriptName).toBe('child');
  });

  it('boot loading resolves each project root BEFORE its restore, and restores even when that fails', async () => {
    pausedInstanceWithLock('proj-a', 'inst-a', 'sess-a');
    pausedInstanceWithLock('proj-b', 'inst-b', 'sess-b');
    stubs.roots.set('proj-a', join(home, 'root-a')); // proj-b has no root → lookup fails
    const registry = new ScriptRunnerRegistry();
    const order: string[] = [];
    const original = registry.restore.bind(registry);
    registry.restore = (slug, ledger) => {
      order.push(`restore:${slug} lookups=${stubs.rootLookups.filter((s) => s === slug).length}`);
      return original(slug, ledger);
    };
    await restoreRunnerInstances(registry);
    expect(order.sort()).toEqual(['restore:proj-a lookups=1', 'restore:proj-b lookups=1']);
    expect(registry.list('proj-a').map((d) => d.instanceId)).toEqual(['inst-a']);
    expect(registry.list('proj-b').map((d) => d.instanceId)).toEqual(['inst-b']);
  });
});
