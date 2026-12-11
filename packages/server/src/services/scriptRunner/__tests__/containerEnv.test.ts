/**
 * Container environment boundary (2026-09-25 hardening — RU-14 follow-up).
 *
 * The script container must NOT inherit the server's environment: every
 * secret the operator started Hammoc with used to be readable from any
 * script via `process.env`. The fork now passes only the OS-essential
 * allowlist (policy.ts CONTAINER_ENV_ALLOWLIST) plus the host-composed
 * NODE_OPTIONS memory cap.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { CONTAINER_ENV_ALLOWLIST } from '../policy.js';
import { makeRunner, useTempHammocHome } from './testUtils.js';

// Story 54.4 (SM Decision 8): a script can no longer read any environment —
// the isolate has no `process` — so the container Node's own boundary is
// observed where the host hands it over: the env passed to the fork.
const forkEnvs = vi.hoisted(() => [] as Array<NodeJS.ProcessEnv | undefined>);
const forkExecArgvs = vi.hoisted(() => [] as Array<string[] | undefined>);
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    fork: (...args: Parameters<typeof actual.fork>) => {
      const opts = args[2] as { env?: NodeJS.ProcessEnv; execArgv?: string[] } | undefined;
      forkEnvs.push(opts?.env);
      forkExecArgvs.push(opts?.execArgv);
      return actual.fork(...args);
    },
  };
});

useTempHammocHome();

const LONG = 60_000;

describe('container env allowlist', () => {
  beforeEach(() => {
    process.env.HS_ENV_PROBE_SECRET = 'operator-api-key';
    process.env.HS_ENV_PROBE_NODE_OPTIONS_SENTINEL = 'x';
  });
  afterEach(() => {
    delete process.env.HS_ENV_PROBE_SECRET;
    delete process.env.HS_ENV_PROBE_NODE_OPTIONS_SENTINEL;
  });

  it('a script cannot read server env vars outside the allowlist', { timeout: LONG }, async () => {
    forkEnvs.length = 0;
    const { runner } = makeRunner('env-boundary', new MockScriptEngine());
    const out = await runner.start(`
      return {
        process: typeof process,
        viaGlobal: typeof globalThis.process,
        viaCtor: (() => { try { (function () {}).constructor('return typeof process')(); return 'reached'; } catch (e) { return e.code; } })(),
      };`);
    expect(out.status).toBe('completed');
    // The script has no environment to read at all (54.4 — no process; the
    // constructor route cannot mint code at all since RU-14 12th pass).
    expect(out.status === 'completed' ? out.value : null).toEqual({
      process: 'undefined',
      viaGlobal: 'undefined',
      viaCtor: 'SCRIPT_RUNNER_CODE_GENERATION_UNAVAILABLE',
    });
    // The container fork carries the isolate node flags (RU-14 12th #6).
    expect(forkExecArgvs[0]).toContain('--no-node-snapshot');
    // The container Node's own env is still the allowlist (double defense).
    expect(forkEnvs).toHaveLength(1);
    const env = forkEnvs[0] ?? {};
    // The planted "secret" never crosses the fork boundary.
    expect(env.HS_ENV_PROBE_SECRET).toBeUndefined();
    // NODE_OPTIONS is host-composed (memory cap only), never inherited.
    expect(env.NODE_OPTIONS).toContain('--max-old-space-size=');
    expect(env.NODE_OPTIONS).not.toContain('HS_ENV_PROBE');
    // Every key is either allowlisted or the composed NODE_OPTIONS.
    const allowed = new Set([...CONTAINER_ENV_ALLOWLIST.map((k) => k.toUpperCase()), 'NODE_OPTIONS']);
    const leaked = Object.keys(env).filter((k) => !allowed.has(k.toUpperCase()));
    expect(leaked).toEqual([]);
  });

  it('the container still functions on OS essentials alone (isolate boot + a session turn)', { timeout: LONG }, async () => {
    forkEnvs.length = 0;
    const { runner } = makeRunner('env-essentials', new MockScriptEngine());
    const out = await runner.start(`
      const s = await api.session();
      const answer = await s.prompt('hello');
      return { answer, uuid: crypto.randomUUID().length, now: typeof performance.now() };`);
    expect(out.status).toBe('completed');
    const value = (out.status === 'completed' ? out.value : null) as { answer: string; uuid: number; now: string };
    expect(value.answer).toContain('hello');
    expect(value.uuid).toBe(36);
    expect(value.now).toBe('number');
    // …and it did so under the allowlist-only environment.
    const allowed = new Set([...CONTAINER_ENV_ALLOWLIST.map((k) => k.toUpperCase()), 'NODE_OPTIONS']);
    expect(Object.keys(forkEnvs[0] ?? {}).filter((k) => !allowed.has(k.toUpperCase()))).toEqual([]);
  });
});
