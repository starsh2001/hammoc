import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import {
  CodexLoginSession,
  codexLogout,
  extractDeviceAuthSurface,
  CODEX_DEVICE_AUTH_URL_RE,
  CODEX_DEVICE_AUTH_CODE_RE,
  type CodexLoginCallbacks,
  type CodexLoginDeps,
} from '../codexLoginService.js';

// The exact --device-auth instruction block captured live (41.6 Task 1 probe,
// codex-cli 0.107.0, run10-login-probe.jsonl) — user code replaced by a same-shape fake.
const PROBE_OUTPUT =
  '\nWelcome to Codex [v\x1b[90m0.107.0\x1b[0m]\n' +
  "\x1b[90mOpenAI's command-line coding agent\x1b[0m\n\n" +
  'Follow these steps to sign in with ChatGPT using device code authorization:\n\n' +
  '1. Open this link in your browser and sign in to your account\n' +
  '   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n' +
  '2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n' +
  '   \x1b[94m99AB-CDE9F\x1b[0m\n\n' +
  '\x1b[90mDevice codes are a common phishing target. Never share this code.\x1b[0m\n\n';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid = 4242;
  kill = vi.fn(() => true);
}

function makeCallbacks() {
  return {
    onUrl: vi.fn(),
    onComplete: vi.fn(),
    onError: vi.fn(),
  } satisfies CodexLoginCallbacks;
}

function makeDeps(overrides: Partial<CodexLoginDeps> = {}) {
  const child = new FakeChild();
  const deps: CodexLoginDeps & { child: FakeChild; killChildTree: ReturnType<typeof vi.fn>; spawnChild: ReturnType<typeof vi.fn> } = {
    child,
    resolveBinaryPath: () => 'C:\\Users\\test\\AppData\\Roaming\\npm\\codex.cmd',
    spawnChild: vi.fn(() => child as unknown as ChildProcess),
    killChildTree: vi.fn(),
    ...overrides,
  };
  return deps;
}

describe('extractDeviceAuthSurface (probe-captured fixture)', () => {
  it('extracts the verification URL and user code from the ANSI-wrapped block', () => {
    expect(extractDeviceAuthSurface(PROBE_OUTPUT)).toEqual({
      url: 'https://auth.openai.com/codex/device',
      userCode: '99AB-CDE9F',
    });
  });

  it('returns null until BOTH url and code are present', () => {
    expect(extractDeviceAuthSurface('')).toBeNull();
    expect(extractDeviceAuthSurface('open https://auth.openai.com/codex/device please')).toBeNull();
    expect(extractDeviceAuthSurface('code: 99AB-CDE9F')).toBeNull();
  });

  it('the code regex cannot match inside the (lowercase) URL', () => {
    const urlOnly = 'https://auth.openai.com/codex/device';
    expect(urlOnly.match(CODEX_DEVICE_AUTH_URL_RE)?.[0]).toBe(urlOnly);
    expect(urlOnly.match(CODEX_DEVICE_AUTH_CODE_RE)).toBeNull();
  });
});

describe('CodexLoginSession', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fails fast (no spawn attempted) when the binary path resolves null', () => {
    const cb = makeCallbacks();
    const deps = makeDeps({ resolveBinaryPath: () => null });
    const session = new CodexLoginSession(cb, 1000, deps);

    session.start();

    expect(cb.onError).toHaveBeenCalledWith('Codex CLI binary not found', 'binary-missing');
    expect(deps.spawnChild).not.toHaveBeenCalled();
  });

  it('emits onUrl once with the parsed surface when the instruction chunk arrives', () => {
    const cb = makeCallbacks();
    const deps = makeDeps();
    const session = new CodexLoginSession(cb, 60000, deps);
    session.start();

    deps.child.stdout.emit('data', Buffer.from(PROBE_OUTPUT));
    deps.child.stdout.emit('data', Buffer.from(PROBE_OUTPUT)); // duplicate chunk — still once

    expect(cb.onUrl).toHaveBeenCalledTimes(1);
    expect(cb.onUrl).toHaveBeenCalledWith({ url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });
    session.dispose();
  });

  it('completes on child exit 0 alone (no token change)', () => {
    const cb = makeCallbacks();
    const deps = makeDeps();
    const session = new CodexLoginSession(cb, 60000, deps);
    session.start();

    deps.child.exitCode = 0;
    deps.child.emit('exit', 0, null);

    expect(cb.onComplete).toHaveBeenCalledTimes(1);
    expect(cb.onError).not.toHaveBeenCalled();
  });

  it('drops the kept login answer before reporting completion (the status read then is the truth)', async () => {
    const { codexCliService } = await import('../codexCliService.js');
    const forget = vi.spyOn(codexCliService, 'forgetLoginStatus');
    try {
      const cb = makeCallbacks();
      const deps = makeDeps();
      const session = new CodexLoginSession(cb, 60000, deps);
      session.start();

      deps.child.exitCode = 0;
      deps.child.emit('exit', 0, null);

      expect(forget).toHaveBeenCalledTimes(1);
      expect(forget.mock.invocationCallOrder[0]).toBeLessThan(cb.onComplete.mock.invocationCallOrder[0]);
    } finally {
      forget.mockRestore();
    }
  });

  // RU-06.1 v2 #16 — auth.json is shared: a resident Codex refreshing its id_token, or another
  // tab's login, rewrites it while this child is still waiting for its user. That change used to
  // read as "this attempt finished" and killed the child. The child's own exit is the only signal.
  // (The token source is planted untyped: before the fix it was a dependency the session polled.)
  it('does NOT complete (or kill the polling child) when auth.json changes under it (RU-06.1 v2 #16)', () => {
    const cb = makeCallbacks();
    let token: string | null = 'prior-token';
    const deps = makeDeps();
    (deps as unknown as Record<string, unknown>).readIdToken = () => token;
    const session = new CodexLoginSession(cb, 60000, deps);
    session.start();

    token = 'refreshed-by-the-resident-engine';
    vi.advanceTimersByTime(2000);

    expect(cb.onComplete).not.toHaveBeenCalled();
    expect(deps.killChildTree).not.toHaveBeenCalled();

    // The attempt's own success still completes it.
    deps.child.exitCode = 0;
    deps.child.emit('exit', 0, null);
    expect(cb.onComplete).toHaveBeenCalledTimes(1);
  });

  it('fails with the exit code (and stderr tail) on non-zero exit', () => {
    const cb = makeCallbacks();
    const deps = makeDeps();
    const session = new CodexLoginSession(cb, 60000, deps);
    session.start();

    deps.child.stderr.emit('data', Buffer.from('ERROR: device authorization failed\n'));
    deps.child.exitCode = 1;
    deps.child.emit('exit', 1, null);

    expect(cb.onError).toHaveBeenCalledTimes(1);
    expect(cb.onError.mock.calls[0][0]).toContain('code 1');
    expect(cb.onError.mock.calls[0][0]).toContain('device authorization failed');
    // The kind travels with the CLI's stderr line so the client words it (RU-06.2 v2 new-Codex).
    expect(cb.onError.mock.calls[0][1]).toBe('exited');
  });

  it('times out with onError and kills the child', () => {
    const cb = makeCallbacks();
    const deps = makeDeps();
    const session = new CodexLoginSession(cb, 5000, deps);
    session.start();

    vi.advanceTimersByTime(5001);

    expect(cb.onError).toHaveBeenCalledWith('Login timed out', 'timeout');
    expect(deps.killChildTree).toHaveBeenCalledTimes(1);
  });

  it('dispose() never surfaces the intentional kill as an error (settled-first)', () => {
    const cb = makeCallbacks();
    const deps = makeDeps();
    const session = new CodexLoginSession(cb, 60000, deps);
    session.start();

    session.dispose();
    // The tree-kill makes the child exit — the handler must treat it as intentional
    deps.child.exitCode = 1;
    deps.child.emit('exit', 1, 'SIGKILL');

    expect(deps.killChildTree).toHaveBeenCalledTimes(1);
    expect(cb.onError).not.toHaveBeenCalled();
    expect(cb.onComplete).not.toHaveBeenCalled();
  });

  it('completion stops the timeout (no late spurious error)', () => {
    const cb = makeCallbacks();
    const deps = makeDeps();
    const session = new CodexLoginSession(cb, 5000, deps);
    session.start();

    deps.child.exitCode = 0;
    deps.child.emit('exit', 0, null);
    vi.advanceTimersByTime(10000);

    expect(cb.onComplete).toHaveBeenCalledTimes(1);
    expect(cb.onError).not.toHaveBeenCalled();
  });
});

describe('codexLogout', () => {
  it('returns true when the status re-probe reports logged-out', async () => {
    const runLogout = vi.fn(async () => {});
    const result = await codexLogout({
      resolveBinaryPath: () => 'C:\\codex.cmd',
      runLogout,
      checkAuthentication: async () => false,
    });
    expect(result).toBe(true);
    expect(runLogout).toHaveBeenCalledWith('C:\\codex.cmd');
  });

  it('returns false when the CLI still reports logged-in afterward', async () => {
    const result = await codexLogout({
      resolveBinaryPath: () => 'C:\\codex.cmd',
      runLogout: async () => {},
      checkAuthentication: async () => true,
    });
    expect(result).toBe(false);
  });

  it('reports logged-out without running anything when the binary is missing', async () => {
    const runLogout = vi.fn(async () => {});
    const result = await codexLogout({
      resolveBinaryPath: () => null,
      runLogout,
      checkAuthentication: async () => true,
    });
    expect(result).toBe(true);
    expect(runLogout).not.toHaveBeenCalled();
  });
});
