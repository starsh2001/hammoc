/**
 * RU-06.1 v2 verify15 new-A — the disposable login PTY inherited the server's `ANTHROPIC_API_KEY`.
 * On a home where that key had not been answered yet, the engine painted a "use this API key?"
 * choice right after the folder trust prompt; the boot sequence read its `❯` cursor as the input
 * box, typed `/login` + Enter into it (silently recording "No" for the user's key) and then waited
 * five minutes for a method menu that never came. The login spawn must drop the key so the engine
 * has no reason to ask at all.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({ spawn: vi.fn() }));
vi.mock('child_process', () => ({ execSync: vi.fn(() => ''), exec: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));

const h = vi.hoisted(() => ({
  spawnOpts: undefined as { extraEnv?: Record<string, string>; removeEnv?: readonly string[] } | undefined,
  disposer: null as (() => void) | null,
}));

vi.mock('../../utils/claudeCredentialStore.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/claudeCredentialStore.js')>()),
  readLiveClaudeAccessToken: () => null,
}));
vi.mock('../cliSessionPool.js', () => ({
  cliSessionPool: {
    spawnClaude: (opts: { extraEnv?: Record<string, string>; removeEnv?: readonly string[] }) => {
      h.spawnOpts = opts;
      return {
        handle: 'login-pty',
        pty: { onData: () => {}, onExit: () => {}, write: () => {}, kill: () => {} },
      };
    },
    registerDisposer: (_handle: string, fn: () => void) => { h.disposer = fn; },
    dispose: () => h.disposer?.(),
  },
}));
vi.mock('../accountInfoService.js', () => ({ accountInfoService: { refresh: () => Promise.resolve(null) } }));
vi.mock('../rateLimitProbeService.js', () => ({ rateLimitProbeService: { invalidateTokenCache: vi.fn() } }));

import { ClaudeLoginSession, type ClaudeLoginCallbacks } from '../claudeLoginService.js';

function callbacks() {
  return {
    onMethodPrompt: vi.fn(),
    onUrl: vi.fn(),
    onCodePrompt: vi.fn(),
    onLoginFinished: vi.fn(),
    onComplete: vi.fn(),
    onError: vi.fn(),
  } satisfies ClaudeLoginCallbacks;
}

describe('ClaudeLoginSession spawn environment (RU-06.1 v2 verify15 new-A)', () => {
  let session: ClaudeLoginSession | null = null;
  const saved = process.env.ANTHROPIC_API_KEY;

  afterEach(() => {
    session?.dispose();
    session = null;
    h.spawnOpts = undefined;
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  });

  it('asks the pool to drop ANTHROPIC_API_KEY when the server environment carries one', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-server-key';
    session = new ClaudeLoginSession(callbacks(), 60_000);
    session.start();

    expect(h.spawnOpts?.removeEnv).toContain('ANTHROPIC_API_KEY');
    // The key is dropped, not blanked — no override may put it back.
    expect(h.spawnOpts?.extraEnv ?? {}).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(h.spawnOpts?.extraEnv?.BROWSER).toBe('none');
  });
});
