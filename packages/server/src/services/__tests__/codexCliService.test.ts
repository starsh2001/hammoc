import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the managed install (binary path resolution — Story BS-41) and execAsync (probes).
// vi.hoisted: the state object must exist before module-load-time mock hits
// (logger.ts calls fs.existsSync at import time).
const MANAGED = 'C:\\Users\\test\\.hammoc\\bin\\codex\\0.159.3\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe';
const state = vi.hoisted(() => ({
  // The pinned managed copy's executable when installed, null when not.
  managedPath: null as string | null,
  installState: { phase: 'idle' } as { phase: string; receivedBytes?: number; totalBytes?: number },
  execResults: [] as Array<{ stdout: string; stderr: string } | Error>,
  existsSync: true,
  // ~/.codex/auth.json contents for the identity parse (null = file absent).
  // Dedicated branch so getStatus tests never read the dev machine's REAL auth.json.
  authJson: null as string | null,
  authJsonReads: 0,
  // ~/.codex/models_cache.json contents for the account filter (null = file absent).
  // Dedicated branch so listModels tests never read the dev machine's REAL cache.
  modelsCache: null as string | null,
}));

vi.mock('child_process', () => ({
  exec: vi.fn(),
}));

vi.mock('../codexInstallService.js', () => ({
  MANAGED_CODEX_VERSION: '0.159.3',
  codexInstallService: {
    installedPath: () => state.managedPath,
    isSupported: () => true,
    getState: () => ({ ...state.installState }),
  },
}));

vi.mock('util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('util')>();
  return {
    ...actual,
    // Only override promisify (used for exec probes); logger.ts needs the rest of util
    promisify: () => {
      return async () => {
        const next = state.execResults.shift();
        if (!next) throw new Error('unexpected exec call');
        if (next instanceof Error) throw next;
        return next;
      };
    },
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const isAuthJson = (p: unknown) => /[/\\]\.codex[/\\]auth\.json$/.test(String(p));
  const isModelsCache = (p: unknown) => /[/\\]\.codex[/\\]models_cache\.json$/.test(String(p));
  return {
    ...actual,
    // Override existsSync (+ .codex file branches); logger.ts needs the rest of fs at import time
    existsSync: (p: unknown) =>
      isAuthJson(p) ? state.authJson !== null
      : isModelsCache(p) ? state.modelsCache !== null
      : state.existsSync,
    readFileSync: (p: unknown, ...rest: unknown[]) => {
      if (isAuthJson(p)) {
        state.authJsonReads++;
        if (state.authJson === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return state.authJson;
      }
      if (isModelsCache(p)) {
        if (state.modelsCache === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return state.modelsCache;
      }
      return (actual.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    },
  };
});

// Import after mocks
import {
  CodexCliService,
  parseCodexIdentity,
  parseCodexRateLimits,
  parseCodexResetCredits,
} from '../codexCliService.js';
import { CodexRpcError } from '../codexAppServerClient.js';

/** Build an unsigned fake JWT with the given payload (display-only decode — no signature check). */
function fakeJwt(payload: Record<string, unknown>): string {
  const b64 = (o: Record<string, unknown>) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.fake-signature`;
}

const CHATGPT_AUTH_JSON = JSON.stringify({
  auth_mode: 'chatgpt',
  OPENAI_API_KEY: null,
  tokens: {
    id_token: fakeJwt({
      email: 'dev@example.com',
      email_verified: true,
      'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'acct' },
    }),
    access_token: 'unused',
    refresh_token: 'unused',
    account_id: 'acct',
  },
  last_refresh: '2026-07-16T00:00:00Z',
});

describe('CodexCliService', () => {
  let service: CodexCliService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new CodexCliService();
    state.managedPath = MANAGED;
    state.installState = { phase: 'idle' };
    state.execResults = [];
    state.existsSync = true;
    state.authJson = null;
    state.authJsonReads = 0;
    state.modelsCache = null;
  });

  describe('resolveCodexPath', () => {
    it('answers the managed copy of the pinned version (never PATH / npm global)', () => {
      expect(service.resolveCodexPath()).toBe(MANAGED);
    });

    it('is null while the managed copy is absent, even with a codex on PATH', () => {
      // A PATH codex is not consulted at all: there is no where/which call to mock.
      state.managedPath = null;
      expect(service.resolveCodexPath()).toBeNull();
    });

    it('follows an install immediately — no miss cooldown', () => {
      state.managedPath = null;
      expect(service.resolveCodexPath()).toBeNull();
      state.managedPath = MANAGED;
      expect(service.resolveCodexPath()).toBe(MANAGED);
    });
  });

  describe('checkVersion', () => {
    it('returns the version line when installed', async () => {
      state.execResults = [{ stdout: 'codex-cli 0.107.0\n', stderr: '' }];

      const version = await service.checkVersion();
      expect(version).toBe('codex-cli 0.107.0');
    });

    it('returns null when the binary cannot be resolved', async () => {
      state.managedPath = null;

      const version = await service.checkVersion();
      expect(version).toBeNull();
    });

    it('returns null when the version probe fails (ENOENT)', async () => {
      state.execResults = [Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' })];

      const version = await service.checkVersion();
      expect(version).toBeNull();
    });

    it('returns null when the version probe times out', async () => {
      state.execResults = [Object.assign(new Error('Command timed out'), { killed: true, signal: 'SIGTERM' })];

      const version = await service.checkVersion();
      expect(version).toBeNull();
    });
  });

  describe('checkAuthentication', () => {
    it('returns true on "Logged in using ChatGPT" (observed output)', async () => {
      state.execResults = [{ stdout: 'Logged in using ChatGPT\n', stderr: '' }];

      expect(await service.checkAuthentication()).toBe(true);
    });

    it('returns false on "Not logged in" text even with exit 0', async () => {
      state.execResults = [{ stdout: 'Not logged in\n', stderr: '' }];

      expect(await service.checkAuthentication()).toBe(false);
    });

    it('returns false on non-zero exit (codex exits 1 when logged out)', async () => {
      state.execResults = [Object.assign(new Error('Command failed: codex login status'), { code: 1 })];

      expect(await service.checkAuthentication()).toBe(false);
    });

    it('returns false on timeout', async () => {
      state.execResults = [Object.assign(new Error('Command timed out'), { killed: true })];

      expect(await service.checkAuthentication()).toBe(false);
    });

    it('returns false when the binary cannot be resolved', async () => {
      state.managedPath = null;

      expect(await service.checkAuthentication()).toBe(false);
    });

    // RU-08 v2 #20 — exit code is the verdict (codex-upstream-contract.md: machine truth =
    // exit code); the real CLI writes its human-readable line to stderr.
    describe('RU-08 v2 #20 — judged by exit code, not a success phrase', () => {
      it('returns true on the 0.164.0 API key output (exit 0, stderr only)', async () => {
        state.execResults = [{
          stdout: '',
          stderr: 'API key configured - sk-***\nAuthentication is checked when you send a request.\n',
        }];

        expect(await service.checkAuthentication()).toBe(true);
      });

      it('returns true on exit 0 with a wording it does not know', async () => {
        state.execResults = [{ stdout: '', stderr: 'Signed in with a future auth mode\n' }];

        expect(await service.checkAuthentication()).toBe(true);
      });

      it('returns false on exit 1 with "Not logged in" on stderr', async () => {
        state.execResults = [
          Object.assign(new Error('Command failed: codex login status'), { code: 1, stdout: '', stderr: 'Not logged in\n' }),
        ];

        expect(await service.checkAuthentication()).toBe(false);
      });

      it('returns false on timeout and does not keep it (the next call probes again)', async () => {
        state.execResults = [
          Object.assign(new Error('Command timed out'), { killed: true, stdout: '', stderr: '' }),
          { stdout: '', stderr: 'API key configured - sk-***\nAuthentication is checked when you send a request.\n' },
        ];

        expect(await service.checkAuthentication()).toBe(false);
        expect(await service.checkAuthentication()).toBe(true);
        expect(state.execResults).toHaveLength(0);
      });

      it('getStatus reports an API key login as authenticated with apikey mode and no account', async () => {
        state.execResults = [
          { stdout: 'codex-cli 0.164.0\n', stderr: '' },
          { stdout: '', stderr: 'API key configured - sk-***\nAuthentication is checked when you send a request.\n' },
        ];
        state.authJson = JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test', tokens: null });

        const status = await service.getStatus();
        expect(status.authenticated).toBe(true);
        expect(status.authMode).toBe('apikey');
        expect(status).not.toHaveProperty('account');
      });
    });

    // The probe is a node process start answering every status request and every codex
    // send's pre-block; it is reused only while its answer lives in the files.
    describe('answer reuse', () => {
      const savedCodexHome = process.env.CODEX_HOME;
      let home = '';

      beforeEach(async () => {
        const { promises: fsp } = await import('fs');
        const os = await import('os');
        const path = await import('path');
        // Named `.codex` so the auth.json branch of the fs mock applies.
        home = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'codex-login-')), '.codex');
        await fsp.mkdir(home);
        process.env.CODEX_HOME = home;
      });

      afterEach(async () => {
        const { promises: fsp } = await import('fs');
        const path = await import('path');
        if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = savedCodexHome;
        await fsp.rm(path.dirname(home), { recursive: true, force: true });
      });

      it('reuses the answer while the files are unchanged', async () => {
        state.execResults = [{ stdout: 'Logged in using ChatGPT\n', stderr: '' }];

        expect(await service.checkAuthentication()).toBe(true);
        expect(await service.checkAuthentication()).toBe(true);
        expect(state.execResults).toHaveLength(0); // one probe served both
      });

      it('probes again when auth.json changes (file-backed login / logout)', async () => {
        const { promises: fsp } = await import('fs');
        const path = await import('path');
        state.execResults = [
          { stdout: 'Logged in using ChatGPT\n', stderr: '' },
          Object.assign(new Error('Command failed: codex login status'), { code: 1, stdout: 'Not logged in\n', stderr: '' }),
        ];

        await fsp.writeFile(path.join(home, 'auth.json'), '{"tokens":{}}');
        expect(await service.checkAuthentication()).toBe(true);
        await fsp.rm(path.join(home, 'auth.json')); // codex logout removes it
        expect(await service.checkAuthentication()).toBe(false);
      });

      it('probes again past the max age even with unchanged files (a keyring credential)', async () => {
        const { performance } = await import('perf_hooks');
        let elapsed = 1_000_000;
        const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
        try {
          state.execResults = [
            { stdout: 'Logged in using ChatGPT\n', stderr: '' },
            { stdout: 'Not logged in\n', stderr: '' }, // a keyring logout touched no file
          ];

          expect(await service.checkAuthentication()).toBe(true);
          elapsed += 16_000;
          expect(await service.checkAuthentication()).toBe(false);
        } finally {
          monotonic.mockRestore();
        }
      });

      it('forgetLoginStatus makes the next check probe (in-app login / logout verdicts)', async () => {
        state.execResults = [
          { stdout: 'Logged in using ChatGPT\n', stderr: '' },
          { stdout: 'Not logged in\n', stderr: '' },
        ];

        expect(await service.checkAuthentication()).toBe(true);
        service.forgetLoginStatus();
        expect(await service.checkAuthentication()).toBe(false);
      });
    });
  });

  describe('getStatus', () => {
    it('returns installed + authenticated + version when both probes pass', async () => {
      state.execResults = [
        { stdout: 'codex-cli 0.107.0\n', stderr: '' }, // --version
        { stdout: 'Logged in using ChatGPT\n', stderr: '' }, // login status
      ];

      const status = await service.getStatus();
      expect(status).toEqual({
        cliInstalled: true,
        authenticated: true,
        version: 'codex-cli 0.107.0',
        pinnedVersion: '0.159.3',
        platformSupported: true,
        install: { phase: 'idle' },
      });
      expect(status.error).toBeUndefined();
    });

    it('returns installed but not authenticated when logged out', async () => {
      state.execResults = [
        { stdout: 'codex-cli 0.107.0\n', stderr: '' },
        Object.assign(new Error('Command failed'), { code: 1 }),
      ];

      const status = await service.getStatus();
      expect(status.cliInstalled).toBe(true);
      expect(status.authenticated).toBe(false);
      expect(status.version).toBe('codex-cli 0.107.0');
    });

    it('returns not-installed shape when the binary is missing (no login probe)', async () => {
      state.managedPath = null;

      const status = await service.getStatus();
      expect(status.cliInstalled).toBe(false);
      expect(status.authenticated).toBe(false);
      expect(status.version).toBeUndefined();
      expect(status.pinnedVersion).toBe('0.159.3');
      expect(status.install).toEqual({ phase: 'idle' });
      expect(status).not.toHaveProperty('setupCommands');
    });

    it('reports the install in progress as not installed with its progress', async () => {
      state.managedPath = null;
      state.installState = { phase: 'downloading', receivedBytes: 1024, totalBytes: 4096 };

      const status = await service.getStatus();
      expect(status.cliInstalled).toBe(false);
      expect(status.install).toEqual({ phase: 'downloading', receivedBytes: 1024, totalBytes: 4096 });
    });

    it('returns not-installed shape when the version probe times out', async () => {
      state.execResults = [Object.assign(new Error('Command timed out'), { killed: true })];

      const status = await service.getStatus();
      expect(status.cliInstalled).toBe(false);
      expect(status.authenticated).toBe(false);
    });
  });

  describe('identity parse (Story 41.6 Task 2)', () => {
    it('parseCodexIdentity extracts authMode + email + planType from a chatgpt auth.json', () => {
      expect(parseCodexIdentity(CHATGPT_AUTH_JSON)).toEqual({
        authMode: 'chatgpt',
        account: { email: 'dev@example.com', planType: 'plus' },
      });
    });

    it('parseCodexIdentity yields authMode only (no account) for apikey mode', () => {
      const raw = JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test', tokens: null });
      expect(parseCodexIdentity(raw)).toEqual({ authMode: 'apikey' });
    });

    it('parseCodexIdentity survives a malformed JWT (authMode kept, account absent)', () => {
      const raw = JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: 'not.a-real*jwt' } });
      expect(parseCodexIdentity(raw)).toEqual({ authMode: 'chatgpt' });
    });

    it('parseCodexIdentity survives malformed JSON / unknown auth_mode / missing tokens', () => {
      expect(parseCodexIdentity('{oops')).toEqual({});
      expect(parseCodexIdentity(JSON.stringify({ auth_mode: 'future-mode' }))).toEqual({});
      expect(parseCodexIdentity(JSON.stringify({ auth_mode: 'chatgpt' }))).toEqual({ authMode: 'chatgpt' });
    });

    it('parseCodexIdentity omits account when the JWT payload lacks the identity claims', () => {
      const raw = JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { id_token: fakeJwt({ sub: 'user-1' }) },
      });
      expect(parseCodexIdentity(raw)).toEqual({ authMode: 'chatgpt' });
    });

    it('getStatus merges identity fields when authenticated and auth.json is readable', async () => {
      state.execResults = [
        { stdout: 'codex-cli 0.107.0\n', stderr: '' },
        { stdout: 'Logged in using ChatGPT\n', stderr: '' },
      ];
      state.authJson = CHATGPT_AUTH_JSON;

      const status = await service.getStatus();
      expect(status.authenticated).toBe(true);
      expect(status.authMode).toBe('chatgpt');
      expect(status.account).toEqual({ email: 'dev@example.com', planType: 'plus' });
    });

    it('getStatus attempts no auth.json read when unauthenticated', async () => {
      state.execResults = [
        { stdout: 'codex-cli 0.107.0\n', stderr: '' },
        Object.assign(new Error('Command failed'), { code: 1 }),
      ];
      state.authJson = CHATGPT_AUTH_JSON;

      const status = await service.getStatus();
      expect(status.authenticated).toBe(false);
      expect(status.authMode).toBeUndefined();
      expect(status.account).toBeUndefined();
      expect(state.authJsonReads).toBe(0);
    });

    it('getStatus stays clean (fields absent, no error) when auth.json is missing', async () => {
      state.execResults = [
        { stdout: 'codex-cli 0.107.0\n', stderr: '' },
        { stdout: 'Logged in using ChatGPT\n', stderr: '' },
      ];
      state.authJson = null;

      const status = await service.getStatus();
      expect(status.authenticated).toBe(true);
      expect(status.authMode).toBeUndefined();
      expect(status.account).toBeUndefined();
      expect(status.error).toBeUndefined();
    });

    it('reads the identity from CODEX_HOME, not ~/.codex (RU-08 v2 #3)', async () => {
      const { promises: fsp } = await import('fs');
      const os = await import('os');
      const path = await import('path');
      const saved = process.env.CODEX_HOME;
      // Not named `.codex`, so the fs mock passes it to the real disk.
      const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'codex-home-a-'));
      const accountA = JSON.parse(CHATGPT_AUTH_JSON) as { tokens: { id_token: string } };
      accountA.tokens.id_token = fakeJwt({
        email: 'a@example.com',
        'https://api.openai.com/auth': { chatgpt_plan_type: 'pro', chatgpt_account_id: 'acct-a' },
      });
      await fsp.writeFile(path.join(home, 'auth.json'), JSON.stringify(accountA));
      state.authJson = CHATGPT_AUTH_JSON; // ~/.codex holds ANOTHER account (dev@example.com)
      state.execResults = [
        { stdout: 'codex-cli 0.107.0\n', stderr: '' },
        { stdout: 'Logged in using ChatGPT\n', stderr: '' },
      ];
      process.env.CODEX_HOME = home;
      try {
        const status = await service.getStatus();
        expect(status.account).toEqual({ email: 'a@example.com', planType: 'pro' });
        expect(state.authJsonReads).toBe(0); // ~/.codex/auth.json never consulted
      } finally {
        if (saved === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = saved;
        await fsp.rm(home, { recursive: true, force: true });
      }
    });
  });

  describe('listModels (Story 41.4 Task 3.4)', () => {
    // Live-measured model/list data shape (41.4 UI-premise probe [observed])
    const LIVE_DATA = [
      { id: 'gpt-5.3-codex', model: 'gpt-5.3-codex', displayName: 'gpt-5.3-codex', description: 'default', hidden: false, isDefault: true },
      { id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', description: 'Latest', hidden: false, isDefault: false },
      { id: 'gpt-5.1', model: 'gpt-5.1', displayName: 'gpt-5.1', hidden: true, isDefault: false },
    ];

    function makeFakeClient(overrides?: { requestError?: Error; startError?: Error; data?: unknown[] }) {
      const calls: string[] = [];
      const client = {
        calls,
        start: vi.fn(async () => {
          if (overrides?.startError) throw overrides.startError;
        }),
        request: vi.fn(async (method: string) => {
          calls.push(method);
          if (overrides?.requestError) throw overrides.requestError;
          return { data: overrides?.data ?? LIVE_DATA };
        }),
        shutdown: vi.fn(async () => {}),
      };
      return client;
    }

    it('maps model/list data to entries, keeping hidden models out of the menu list', async () => {
      const client = makeFakeClient();
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      const result = await svc.listModels();

      expect(client.request).toHaveBeenCalledWith('model/list', { includeHidden: true });
      expect(client.request).toHaveBeenCalledWith('config/read', {});
      expect(result.error).toBeUndefined();
      expect(result.models).toEqual([
        { id: 'gpt-5.3-codex', displayName: 'gpt-5.3-codex', description: 'default', isDefault: true },
        { id: 'gpt-5.4', displayName: 'GPT-5.4', description: 'Latest' },
      ]);
      // Short-lived spawn: torn down after the fetch
      expect(client.shutdown).toHaveBeenCalledTimes(1);
    });

    it('projects reasoning-level data in catalog order and tolerates entries without it (BS-13)', async () => {
      // Live shape 0.144.5 (BS-13 effort probe [observed]): supportedReasoningEfforts
      // = ReasoningEffortOption[] objects {reasoningEffort, description}
      const client = makeFakeClient({
        data: [
          {
            id: 'gpt-5.6-sol', model: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', hidden: false, isDefault: true,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fast' },
              { reasoningEffort: 'medium', description: 'Balanced' },
              { reasoningEffort: 'xhigh', description: 'Extra high' },
              { reasoningEffort: 'ultra', description: 'Delegating' },
            ],
          },
          // Older-CLI entry: no level fields at all
          { id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', hidden: false, isDefault: false },
          // Malformed rows: non-string levels filtered, non-string default dropped
          {
            id: 'gpt-5.5', model: 'gpt-5.5', displayName: 'GPT-5.5', hidden: false, isDefault: false,
            defaultReasoningEffort: 42,
            supportedReasoningEfforts: [{ reasoningEffort: 7 }, { description: 'no level' }, { reasoningEffort: 'high' }],
          },
        ],
      });
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      const result = await svc.listModels();

      expect(result.models).toEqual([
        {
          id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', isDefault: true,
          supportedReasoningEfforts: ['low', 'medium', 'xhigh', 'ultra'],
          defaultReasoningEffort: 'low',
        },
        { id: 'gpt-5.4', displayName: 'GPT-5.4' },
        { id: 'gpt-5.5', displayName: 'GPT-5.5', supportedReasoningEfforts: ['high'] },
      ]);
    });

    it('projects speed-tier data in catalog order and ignores the deprecated alias list (BS-31)', async () => {
      // Live shape 0.159.3 (BS-31 tier probe [observed]): serviceTiers =
      // {id,name,description}[]; additionalSpeedTiers is deprecated
      const client = makeFakeClient({
        data: [
          {
            id: 'gpt-6-astra', model: 'gpt-6-astra', displayName: 'GPT-6-Astra', hidden: false, isDefault: true,
            defaultServiceTier: null,
            additionalSpeedTiers: ['fast'],
            serviceTiers: [
              { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
              { id: 'ultrafast', name: 'Ultrafast' },
            ],
          },
          // No tier data at all
          { id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', hidden: false, isDefault: false, additionalSpeedTiers: ['fast'] },
          // Malformed rows dropped; an all-malformed list omits the field
          {
            id: 'gpt-5.5', model: 'gpt-5.5', displayName: 'GPT-5.5', hidden: false, isDefault: false,
            serviceTiers: [{ id: 7, name: 'Bad' }, { id: 'priority' }, { name: 'Nameless' }],
          },
        ],
      });
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      const result = await svc.listModels();

      expect(result.models).toEqual([
        {
          id: 'gpt-6-astra', displayName: 'GPT-6-Astra', isDefault: true,
          serviceTiers: [
            { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
            { id: 'ultrafast', name: 'Ultrafast' },
          ],
        },
        { id: 'gpt-5.4', displayName: 'GPT-5.4' },
        { id: 'gpt-5.5', displayName: 'GPT-5.5' },
      ]);
    });

    it('re-anchors isDefault to the config model, not the catalog recommendation', async () => {
      // [observed 0.159.3] model/list flags gpt-6.1-sol while config.toml says gpt-6-astra —
      // a model-less turn runs the config value, so that is the "config default".
      const data = [
        { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', hidden: false, isDefault: true },
        { id: 'gpt-6-astra', model: 'gpt-6-astra', displayName: 'GPT-6-Astra', hidden: false, isDefault: false },
      ];
      const client = {
        start: vi.fn(async () => {}),
        request: vi.fn(async (method: string) =>
          method === 'config/read' ? { config: { model: 'gpt-6-astra' } } : { data },
        ),
        shutdown: vi.fn(async () => {}),
      };
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      const result = await svc.listModels();

      expect(result.models).toEqual([
        { id: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol' },
        { id: 'gpt-6-astra', displayName: 'GPT-6-Astra', isDefault: true },
      ]);
    });

    // Without `windows.sandbox` Codex on Windows runs a write sandbox read-only, silently
    // ([observed] 0.164.0 / 0.177.4) — Hammoc names `unelevated` on the spawn, never over
    // a choice the user's config makes, and never on a guess.
    describe('windowsSandboxOverride', () => {
      const configClient = (config: unknown) => ({
        start: vi.fn(async () => {}),
        request: vi.fn(async (method: string) => {
          if (method !== 'config/read') return { data: [] };
          if (config instanceof Error) throw config;
          return { config };
        }),
        shutdown: vi.fn(async () => {}),
      });

      it('names unelevated when the effective config has no Windows sandbox, read for the project', async () => {
        const client = configClient({ model: 'gpt-6.3-astra', windows: null });
        const svc = new CodexCliService({ appServerClientFactory: () => client as never });
        expect(await svc.windowsSandboxOverride('D:\\proj')).toBe('windows.sandbox="unelevated"');
        expect(client.request).toHaveBeenCalledWith('config/read', { cwd: 'D:\\proj' });
        expect(client.shutdown).toHaveBeenCalled();
      });

      it('leaves a sandbox the config names alone — elevated is never downgraded', async () => {
        for (const sandbox of ['elevated', 'unelevated']) {
          const svc = new CodexCliService({ appServerClientFactory: () => configClient({ windows: { sandbox } }) as never });
          expect(await svc.windowsSandboxOverride('D:\\proj')).toBeUndefined();
        }
      });

      it('names none when the config cannot be read', async () => {
        const svc = new CodexCliService({ appServerClientFactory: () => configClient(new Error('boom')) as never });
        expect(await svc.windowsSandboxOverride('D:\\proj')).toBeUndefined();
      });

      it('reads the config once while its files are unchanged, shared with the model list', async () => {
        const client = configClient({ windows: null });
        const factory = vi.fn(() => client as never);
        const svc = new CodexCliService({ appServerClientFactory: factory });
        await svc.windowsSandboxOverride('D:\\proj');
        await svc.windowsSandboxOverride('D:\\proj');
        expect(factory).toHaveBeenCalledTimes(1);
      });
    });

    // RU-08 v2 verify20 신규-A: the engine judges a turn's tier against the catalog WITH
    // hidden models, so the response carries them apart from the menu list.
    it('carries hidden models apart from the menu list, with their tiers and the config-default mark', async () => {
      const data = [
        { id: 'gpt-6-astra', model: 'gpt-6-astra', displayName: 'GPT-6-Astra', hidden: false, isDefault: true },
        {
          id: 'gpt-reserve', model: 'gpt-reserve', displayName: 'GPT-Reserve', hidden: true, isDefault: false,
          serviceTiers: [{ id: 'priority', name: 'Fast', description: 'reserve fast' }],
        },
      ];
      const client = {
        start: vi.fn(async () => {}),
        request: vi.fn(async (method: string) =>
          method === 'config/read' ? { config: { model: 'gpt-reserve' } } : { data },
        ),
        shutdown: vi.fn(async () => {}),
      };
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      const result = await svc.listModels();

      expect(client.request).toHaveBeenCalledWith('model/list', { includeHidden: true });
      expect(result.models).toEqual([{ id: 'gpt-6-astra', displayName: 'GPT-6-Astra' }]);
      expect(result.hiddenModels).toEqual([
        {
          id: 'gpt-reserve', displayName: 'GPT-Reserve', isDefault: true,
          serviceTiers: [{ id: 'priority', name: 'Fast', description: 'reserve fast' }],
        },
      ]);
      // The TTL cache serves the same shape
      expect((await svc.listModels()).hiddenModels).toEqual(result.hiddenModels);
    });

    it('keeps the catalog isDefault when config/read fails or sets no model', async () => {
      for (const configRead of [() => { throw new Error('unknown method'); }, () => ({ config: {} })]) {
        const client = {
          start: vi.fn(async () => {}),
          request: vi.fn(async (method: string) => (method === 'config/read' ? configRead() : { data: LIVE_DATA })),
          shutdown: vi.fn(async () => {}),
        };
        const svc = new CodexCliService({ appServerClientFactory: () => client as never });

        const result = await svc.listModels();

        expect(result.models.find((m) => m.isDefault)?.id).toBe('gpt-5.3-codex');
        // No config model to report (RU-08 v2 #32)
        expect(result).not.toHaveProperty('configModel');
      }
    });

    // RU-08 v2 #32: a model-less first turn runs the config model — the selector needs its id
    // before the engine echoes anything, including when it is outside the catalog.
    it('reports the config model — inside or outside the catalog — and serves it from the TTL cache', async () => {
      for (const configModel of ['gpt-5.4', 'gpt-5-mock']) {
        const client = {
          start: vi.fn(async () => {}),
          request: vi.fn(async (method: string) =>
            method === 'config/read' ? { config: { model: configModel } } : { data: LIVE_DATA },
          ),
          shutdown: vi.fn(async () => {}),
        };
        const svc = new CodexCliService({ appServerClientFactory: () => client as never });

        const result = await svc.listModels();

        expect(result.configModel).toBe(configModel);
        expect((await svc.listModels()).configModel).toBe(configModel);
      }
    });

    // RU-08 v2 #48: a level-less turn runs the config level (the engine re-asserts it on a
    // pinned thread) — the selector's Default level needs it, with or without a config model.
    it('reports the config level beside the config model, and alone when the config names no model', async () => {
      for (const config of [{ model: 'gpt-5.4', model_reasoning_effort: 'xhigh' }, { model_reasoning_effort: 'xhigh' }]) {
        const client = {
          start: vi.fn(async () => {}),
          request: vi.fn(async (method: string) => (method === 'config/read' ? { config } : { data: LIVE_DATA })),
          shutdown: vi.fn(async () => {}),
        };
        const svc = new CodexCliService({ appServerClientFactory: () => client as never });
        expect((await svc.listModels()).configEffort).toBe('xhigh');
        expect((await svc.listModels()).configEffort).toBe('xhigh');
      }
    });

    // RU-08 v2 verify23 신규-A [observed 0.164.0]: a trusted project's `.codex/config.toml`
    // layers over the home config — `config/read {}` gave gpt-5.5 while `config/read {cwd}`
    // and `thread/start {cwd}` gave gpt-6.1-sol. The selector must judge a model-less first
    // turn by the project-scoped value the engine actually opens the thread with.
    it('reads the config model for the given project dir, keeping the home scope apart', async () => {
      const data = [
        { id: 'gpt-5.5', model: 'gpt-5.5', displayName: 'GPT-5.5', hidden: false, isDefault: false },
        { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', hidden: false, isDefault: true },
      ];
      const PROJECT = 'D:\\work\\proj';
      const configReads: unknown[] = [];
      let spawns = 0;
      const svc = new CodexCliService({
        appServerClientFactory: () => {
          spawns++;
          return {
            start: vi.fn(async () => {}),
            request: vi.fn(async (method: string, params: { cwd?: string }) => {
              if (method !== 'config/read') return { data };
              configReads.push(params);
              return { config: { model: params?.cwd === PROJECT ? 'gpt-6.1-sol' : 'gpt-5.5' } };
            }),
            shutdown: vi.fn(async () => {}),
          } as never;
        },
      });

      const project = await svc.listModels(PROJECT);
      expect(configReads).toEqual([{ cwd: PROJECT }]);
      expect(project.configModel).toBe('gpt-6.1-sol');
      expect(project.models.find((m) => m.isDefault)?.id).toBe('gpt-6.1-sol');

      const home = await svc.listModels();
      expect(configReads).toEqual([{ cwd: PROJECT }, {}]);
      expect(home.configModel).toBe('gpt-5.5');
      expect(home.models.find((m) => m.isDefault)?.id).toBe('gpt-5.5');

      // Each scope served from the TTL cache afterwards — no new spawn, no cross-talk
      const spawnsBefore = spawns;
      expect((await svc.listModels(PROJECT)).configModel).toBe('gpt-6.1-sol');
      expect((await svc.listModels()).configModel).toBe('gpt-5.5');
      expect(spawns).toBe(spawnsBefore);
    });

    // RU-08 v2 verify34 신규-A (#39): the config `model` is a file a person edits at any
    // time, and a model-less turn reads it live — so the kept config model holds only while
    // the config files Codex layers are unchanged, not for the catalog's 10-minute TTL.
    describe('config model follows the config files', () => {
      const savedCodexHome = process.env.CODEX_HOME;
      let root = '';
      let home = '';
      let repo = '';
      let project = '';

      beforeEach(async () => {
        const { promises: fsp } = await import('fs');
        const os = await import('os');
        const path = await import('path');
        root = await fsp.mkdtemp(path.join(os.tmpdir(), 'codex-config-model-'));
        // Named `.codex` so the models_cache.json branch of the fs mock applies.
        home = path.join(root, '.codex');
        repo = path.join(root, 'repo');
        project = path.join(repo, 'pkg');
        await fsp.mkdir(home, { recursive: true });
        await fsp.mkdir(path.join(repo, '.codex'), { recursive: true });
        await fsp.mkdir(path.join(project, '.codex'), { recursive: true });
        process.env.CODEX_HOME = home;
      });

      afterEach(async () => {
        const { promises: fsp } = await import('fs');
        if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = savedCodexHome;
        await fsp.rm(root, { recursive: true, force: true });
      });

      /** A fake app-server whose config/read reads the files the way Codex layers them. */
      async function setup() {
        const { promises: fsp } = await import('fs');
        const path = await import('path');
        const modelIn = async (file: string) => {
          try {
            return /model\s*=\s*"([^"]+)"/.exec(await fsp.readFile(file, 'utf-8'))?.[1];
          } catch {
            return undefined;
          }
        };
        const calls = { modelList: 0, configRead: 0 };
        const svc = new CodexCliService({
          appServerClientFactory: () =>
            ({
              start: vi.fn(async () => {}),
              request: vi.fn(async (method: string, params: { cwd?: string }) => {
                if (method === 'model/list') {
                  calls.modelList++;
                  return {
                    data: ['gpt-5.5', 'gpt-6.1-sol', 'gpt-6-luna'].map((id) => ({ id, model: id, displayName: id })),
                  };
                }
                calls.configRead++;
                // home, then the parent folder's layer, then the project's own (last wins)
                const layers = [path.join(home, 'config.toml')];
                if (params?.cwd) layers.push(path.join(repo, '.codex', 'config.toml'), path.join(project, '.codex', 'config.toml'));
                let model: string | undefined;
                for (const file of layers) model = (await modelIn(file)) ?? model;
                return { config: { model } };
              }),
              shutdown: vi.fn(async () => {}),
            }) as never,
        });
        return { svc, calls, write: (file: string, model: string) => fsp.writeFile(file, `model = "${model}"\n`) };
      }

      it('re-reads the home config model once config.toml changes, without asking model/list again', async () => {
        const path = await import('path');
        const { svc, calls, write } = await setup();
        await write(path.join(home, 'config.toml'), 'gpt-5.5');

        expect((await svc.listModels()).configModel).toBe('gpt-5.5');
        await write(path.join(home, 'config.toml'), 'gpt-6.1-sol');

        const after = await svc.listModels();
        expect(after.configModel).toBe('gpt-6.1-sol');
        expect(after.models.find((m) => m.isDefault)?.id).toBe('gpt-6.1-sol');
        expect(calls).toEqual({ modelList: 1, configRead: 2 });
      });

      it('re-reads a project scope when its own or a parent folder\'s .codex/config.toml changes', async () => {
        const path = await import('path');
        const { svc, calls, write } = await setup();
        await write(path.join(home, 'config.toml'), 'gpt-5.5');

        expect((await svc.listModels(project)).configModel).toBe('gpt-5.5');
        expect((await svc.listModels()).configModel).toBe('gpt-5.5');

        // The project's own layer — a new file counts as a change
        await write(path.join(project, '.codex', 'config.toml'), 'gpt-6.1-sol');
        expect((await svc.listModels(project)).configModel).toBe('gpt-6.1-sol');
        // A parent folder's layer (Codex layers every `.codex` from the project root down)
        await write(path.join(repo, '.codex', 'config.toml'), 'gpt-6-luna');
        await write(path.join(project, '.codex', 'config.toml'), 'gpt-6-luna');
        expect((await svc.listModels(project)).configModel).toBe('gpt-6-luna');

        // The home scope does not read project layers — still served from the kept answer
        const readsBefore = calls.configRead;
        expect((await svc.listModels()).configModel).toBe('gpt-5.5');
        expect(calls.configRead).toBe(readsBefore);
        expect(calls.modelList).toBe(1);
      });

      it('keeps serving the kept config model while the files are unchanged', async () => {
        const path = await import('path');
        const { svc, calls, write } = await setup();
        await write(path.join(home, 'config.toml'), 'gpt-5.5');

        await svc.listModels(project);
        await svc.listModels(project);
        await svc.listModels();
        await svc.listModels();

        expect(calls).toEqual({ modelList: 1, configRead: 2 });
      });
    });

    it('serves the TTL cache on subsequent calls (no re-spawn)', async () => {
      let spawns = 0;
      const svc = new CodexCliService({
        appServerClientFactory: () => {
          spawns++;
          return makeFakeClient() as never;
        },
      });

      await svc.listModels();
      await svc.listModels();

      expect(spawns).toBe(1);
    });

    it('returns graceful {models: [], error} on request failure (still shuts down)', async () => {
      const client = makeFakeClient({ requestError: new Error('model/list not supported') });
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      const result = await svc.listModels();

      expect(result.models).toEqual([]);
      expect(result.error).toMatch(/not supported/);
      expect(client.shutdown).toHaveBeenCalledTimes(1);
    });

    it('does not cache failures — a later call retries the spawn', async () => {
      let spawns = 0;
      const svc = new CodexCliService({
        appServerClientFactory: () => {
          spawns++;
          return makeFakeClient(spawns === 1 ? { requestError: new Error('boom') } : undefined) as never;
        },
      });

      const first = await svc.listModels();
      const second = await svc.listModels();

      expect(first.error).toBeDefined();
      expect(second.error).toBeUndefined();
      expect(second.models.length).toBeGreaterThan(0);
      expect(spawns).toBe(2);
    });

    it('returns error shape without spawning when the binary is missing', async () => {
      state.managedPath = null;
      let spawns = 0;
      const svc = new CodexCliService({
        appServerClientFactory: () => {
          spawns++;
          return makeFakeClient() as never;
        },
      });

      const result = await svc.listModels();

      expect(result.models).toEqual([]);
      expect(result.error).toMatch(/not found/i);
      expect(spawns).toBe(0);
    });
  });

  describe('listModels account filter (models_cache.json cross-check)', () => {
    // model/list merges the bundled static catalog with the remote account list
    // (2026-07-16 live measurement) — the filter mirrors upstream's rule:
    // ChatGPT auth + non-empty remote cache ⇒ remote is the source of truth.
    const LIVE_DATA = [
      { id: 'gpt-5.3-codex', model: 'gpt-5.3-codex', displayName: 'gpt-5.3-codex', hidden: false, isDefault: true },
      { id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', hidden: false, isDefault: false },
      { id: 'gpt-5.4-mini', model: 'gpt-5.4-mini', displayName: 'GPT-5.4-Mini', hidden: false, isDefault: false },
    ];
    const CACHE_TWO_MODELS = JSON.stringify({
      fetched_at: '2026-07-16T12:46:32Z',
      client_version: '0.107.0',
      models: [{ slug: 'gpt-5.4' }, { slug: 'gpt-5.4-mini' }, { slug: 'codex-auto-review' }],
    });

    function makeClient() {
      return {
        start: vi.fn(async () => {}),
        request: vi.fn(async () => ({ data: LIVE_DATA })),
        shutdown: vi.fn(async () => {}),
      };
    }

    it('drops entries absent from the account catalog on ChatGPT auth', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      state.modelsCache = CACHE_TWO_MODELS;
      const svc = new CodexCliService({ appServerClientFactory: () => makeClient() as never });

      const result = await svc.listModels();

      expect(result.models.map((m) => m.id)).toEqual(['gpt-5.4', 'gpt-5.4-mini']);
    });

    it('keeps the raw list on apikey auth (bundled catalog IS valid for API accounts)', async () => {
      state.authJson = JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test', tokens: null });
      state.modelsCache = CACHE_TWO_MODELS;
      const svc = new CodexCliService({ appServerClientFactory: () => makeClient() as never });

      const result = await svc.listModels();

      expect(result.models.map((m) => m.id)).toEqual(['gpt-5.3-codex', 'gpt-5.4', 'gpt-5.4-mini']);
    });

    it('fails open when the cache is absent, malformed, empty, or disjoint', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const svc = () => new CodexCliService({ appServerClientFactory: () => makeClient() as never });

      // absent
      state.modelsCache = null;
      expect((await svc().listModels()).models).toHaveLength(3);
      // malformed
      state.modelsCache = '{broken';
      expect((await svc().listModels()).models).toHaveLength(3);
      // empty models array
      state.modelsCache = JSON.stringify({ models: [] });
      expect((await svc().listModels()).models).toHaveLength(3);
      // disjoint (intersection empty must NOT produce an empty selector)
      state.modelsCache = JSON.stringify({ models: [{ slug: 'gpt-9-future' }] });
      expect((await svc().listModels()).models).toHaveLength(3);
    });
  });

  describe('readRateLimits (Story 44.5)', () => {
    // Live wire shape (44.5 usage-read probe [observed], run13): all-camelCase v2,
    // `windowDurationMins` (NOT windowMinutes), resetsAt epoch-sec; extra fields
    // (limitName/credits/individualLimit/rateLimitReachedType) are ignorable;
    // limitId identifies the bucket and must be respected.
    const LIVE_RATE_LIMITS = {
      limitId: 'codex',
      limitName: null,
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1785284347 },
      secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: 1785284900 },
      credits: { hasCredits: false, unlimited: false, balance: '0' },
      individualLimit: null,
      planType: 'plus',
      rateLimitReachedType: null,
    };

    function makeUsageClient(overrides?: { requestError?: Error; result?: unknown; delayMs?: number }) {
      return {
        start: vi.fn(async () => {}),
        request: vi.fn(async () => {
          if (overrides?.delayMs) await new Promise((r) => setTimeout(r, overrides.delayMs));
          if (overrides?.requestError) throw overrides.requestError;
          return overrides?.result !== undefined
            ? overrides.result
            : { rateLimits: LIVE_RATE_LIMITS, rateLimitsByLimitId: { codex: LIVE_RATE_LIMITS } };
        }),
        shutdown: vi.fn(async () => {}),
      };
    }

    it('answers cli-missing WITHOUT spawning when the binary cannot be resolved', async () => {
      state.managedPath = null;
      let spawns = 0;
      const svc = new CodexCliService({
        appServerClientFactory: () => { spawns++; return makeUsageClient() as never; },
      });

      const res = await svc.readRateLimits();

      expect(res).toEqual({ unavailableReason: 'cli-missing' });
      expect(spawns).toBe(0);
    });

    it('answers not-authenticated WITHOUT spawning when auth.json is absent and the CLI says logged out', async () => {
      state.authJson = null;
      state.execResults = [{ stdout: 'Not logged in\n', stderr: '' }];
      let spawns = 0;
      const svc = new CodexCliService({
        appServerClientFactory: () => { spawns++; return makeUsageClient() as never; },
      });

      const res = await svc.readRateLimits();

      expect(res).toEqual({ unavailableReason: 'not-authenticated' });
      expect(spawns).toBe(0);
    });

    it('reads usage for a keyring login that keeps no auth.json (RU-08 v2 #6)', async () => {
      state.authJson = null;
      state.execResults = [{ stdout: 'Logged in using ChatGPT\n', stderr: '' }];
      const client = makeUsageClient();
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      const res = await svc.readRateLimits();

      expect(client.request).toHaveBeenCalledWith('account/rateLimits/read', {});
      expect(res.rateLimits?.planType).toBe('plus');
    });

    it('parses the live wire shape (windowDurationMins → windowMinutes) and shuts down', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const client = makeUsageClient();
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      const res = await svc.readRateLimits();

      expect(client.request).toHaveBeenCalledWith('account/rateLimits/read', {});
      expect(res).toEqual({
        rateLimits: {
          primary: { usedPercent: 12, windowMinutes: 300, resetsAt: 1785284347 },
          secondary: { usedPercent: 3, windowMinutes: 10080, resetsAt: 1785284900 },
          planType: 'plus',
        },
      });
      expect(client.shutdown).toHaveBeenCalledTimes(1);
    });

    it('tolerates a null window slot (idle account: weekly-only primary — run13)', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const client = makeUsageClient({
        result: {
          rateLimits: {
            ...LIVE_RATE_LIMITS,
            primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1785284347 },
            secondary: null,
          },
        },
      });
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      const res = await svc.readRateLimits();

      expect(res.rateLimits).toEqual({
        primary: { usedPercent: 0, windowMinutes: 10080, resetsAt: 1785284347 },
        planType: 'plus',
      });
    });

    it.each([12, 0])('prefers indexed Codex usage (%s%%) over a reserve snapshot', async (usedPercent) => {
      state.authJson = CHATGPT_AUTH_JSON;
      const client = makeUsageClient({
        result: {
          rateLimits: {
            ...LIVE_RATE_LIMITS,
            limitId: 'base_model_inference',
            limitName: 'gpt-reserve',
            primary: { usedPercent: 0, windowDurationMins: 10080 },
          },
          rateLimitsByLimitId: {
            codex: { ...LIVE_RATE_LIMITS, primary: { usedPercent, windowDurationMins: 300 } },
          },
        },
      });
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      expect((await svc.readRateLimits()).rateLimits).toEqual({
        primary: { usedPercent, windowMinutes: 300 },
        secondary: { usedPercent: 3, windowMinutes: 10080, resetsAt: 1785284900 },
        planType: 'plus',
      });
    });

    it('accepts a legacy single snapshot without a bucket ID', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const client = makeUsageClient({
        result: { rateLimits: { primary: { usedPercent: 20, windowDurationMins: 10080 } } },
      });
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      expect(await svc.readRateLimits()).toEqual({
        rateLimits: { primary: { usedPercent: 20, windowMinutes: 10080 } },
      });
    });

    it('does not report a reserve-only response as Codex usage', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const reserve = { ...LIVE_RATE_LIMITS, limitId: 'base_model_inference', limitName: 'gpt-reserve' };
      const client = makeUsageClient({
        result: { rateLimits: reserve, rateLimitsByLimitId: { base_model_inference: reserve } },
      });
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      const res = await svc.readRateLimits();
      expect(res.unavailableReason).toBe('probe-failed');
      expect(res.rateLimits).toBeUndefined();
    });

    it('drops windows without a numeric usedPercent; a fully unusable shape → probe-failed', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const client = makeUsageClient({
        result: { rateLimits: { primary: { usedPercent: 'lots' }, secondary: null } },
      });
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      const res = await svc.readRateLimits();

      expect(res.unavailableReason).toBe('probe-failed');
      expect(res.rateLimits).toBeUndefined();
    });

    it('returns probe-failed (+message) on RPC failure and still shuts down', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const client = makeUsageClient({ requestError: new Error('read not supported') });
      const svc = new CodexCliService({ appServerClientFactory: () => client as never });

      const res = await svc.readRateLimits();

      expect(res.unavailableReason).toBe('probe-failed');
      expect(res.errorMessage).toMatch(/not supported/);
      expect(client.shutdown).toHaveBeenCalledTimes(1);
    });

    it('NEVER caches: two sequential reads = two spawns (deliberate contrast to modelListCache)', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      let spawns = 0;
      const svc = new CodexCliService({
        appServerClientFactory: () => { spawns++; return makeUsageClient() as never; },
      });

      await svc.readRateLimits();
      await svc.readRateLimits();

      expect(spawns).toBe(2);
    });

    it('dedups concurrent callers onto ONE in-flight live read (query sharing, not caching)', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      let spawns = 0;
      const svc = new CodexCliService({
        appServerClientFactory: () => { spawns++; return makeUsageClient({ delayMs: 20 }) as never; },
      });

      const [a, b] = await Promise.all([svc.readRateLimits(), svc.readRateLimits()]);

      expect(spawns).toBe(1);
      expect(a).toEqual(b);
    });

    it('does not touch the model-list TTL cache (regression pin)', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const modelClient = {
        start: vi.fn(async () => {}),
        request: vi.fn(async (method: string) =>
          method === 'model/list'
            ? { data: [{ id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', hidden: false }] }
            : { rateLimits: LIVE_RATE_LIMITS },
        ),
        shutdown: vi.fn(async () => {}),
      };
      let spawns = 0;
      const svc = new CodexCliService({
        appServerClientFactory: () => { spawns++; return modelClient as never; },
      });

      await svc.listModels(); // spawn 1 — fills the model TTL cache
      await svc.readRateLimits(); // spawn 2 — live read
      const models = await svc.listModels(); // TTL cache hit — NO third spawn

      expect(spawns).toBe(2);
      expect(models.models.map((m) => m.id)).toEqual(['gpt-5.4']);
    });
  });

  describe('rate-limits pass-through broadcast (Story 44.5 Task 3.2)', () => {
    it('forwards the snapshot to the registered broadcast and stores NOTHING', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const svc = new CodexCliService();
      const emitted: unknown[] = [];
      svc.setRateLimitsBroadcast((s) => emitted.push(s));

      const snap = { primary: { usedPercent: 5, windowMinutes: 300 }, planType: 'plus' };
      svc.noteRateLimitsUpdate(snap);

      expect(emitted).toEqual([snap]);
      // Memoryless: nothing is replayable — the service exposes no snapshot getter,
      // and a REST read after the note still performs a LIVE read (spawn happens).
      let spawns = 0;
      const svc2 = new CodexCliService({
        appServerClientFactory: () => {
          spawns++;
          return {
            start: vi.fn(async () => {}),
            request: vi.fn(async () => ({ rateLimits: { primary: { usedPercent: 1, windowDurationMins: 300 } } })),
            shutdown: vi.fn(async () => {}),
          } as never;
        },
      });
      svc2.noteRateLimitsUpdate(snap);
      await svc2.readRateLimits();
      expect(spawns).toBe(1);
    });

    // SR-A v2 #20: a turn started on account A keeps pushing A's usage after a login to B.
    it('drops a push from a turn whose account is no longer the signed-in one', () => {
      state.authJson = CHATGPT_AUTH_JSON; // signed in as 'acct'
      const svc = new CodexCliService();
      const emitted: unknown[] = [];
      svc.setRateLimitsBroadcast((s) => emitted.push(s));
      const snap = { primary: { usedPercent: 90, windowMinutes: 300 }, planType: 'plus' };

      svc.noteRateLimitsUpdate(snap, 'previous-acct');
      expect(emitted).toEqual([]);

      svc.noteRateLimitsUpdate(snap, 'acct');
      expect(emitted).toEqual([snap]);

      state.authJson = null; // signed out meanwhile
      svc.noteRateLimitsUpdate(snap, 'acct');
      expect(emitted).toEqual([snap]);
    });

    it('is a safe no-op before a broadcast is registered', () => {
      const svc = new CodexCliService();
      expect(() => svc.noteRateLimitsUpdate({ planType: 'plus' })).not.toThrow();
    });
  });

  describe('parseCodexRateLimits (shared wire mapping)', () => {
    it('rejects another bucket even when its usage windows and plan are valid', () => {
      expect(parseCodexRateLimits({
        limitId: 'base_model_inference',
        limitName: 'gpt-reserve',
        primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1791740383 },
        planType: 'pro',
      })).toBeNull();
    });

    it('maps the notification params.rateLimits object (same shape as the read — run13)', () => {
      // Verbatim notification params.rateLimits from run13 (redacted fixture)
      const wire = {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1785284353 },
        secondary: null,
        credits: { hasCredits: false, unlimited: false, balance: '0' },
        individualLimit: null,
        planType: 'plus',
        rateLimitReachedType: null,
      };
      expect(parseCodexRateLimits(wire)).toEqual({
        primary: { usedPercent: 0, windowMinutes: 10080, resetsAt: 1785284353 },
        planType: 'plus',
      });
    });

    it('returns null for non-objects and empty/unusable shapes', () => {
      expect(parseCodexRateLimits(undefined)).toBeNull();
      expect(parseCodexRateLimits(null)).toBeNull();
      expect(parseCodexRateLimits('plus')).toBeNull();
      expect(parseCodexRateLimits({})).toBeNull();
      expect(parseCodexRateLimits({ primary: { windowDurationMins: 300 } })).toBeNull();
    });

    it('keeps a planType-only snapshot (windows may be absent on the wire)', () => {
      expect(parseCodexRateLimits({ planType: 'plus' })).toEqual({ planType: 'plus' });
    });
  });

  describe('reset credits (ChatGPT backend, direct HTTP)', () => {
    /** wham/usage fixture — the 2026-09-07 probe shape, trimmed to the fields the parser reads. */
    const usageDoc = (over?: { available?: number; applicable?: number; limitReached?: boolean }) => ({
      plan_type: 'prolite',
      rate_limit: { limit_reached: over?.limitReached ?? false },
      rate_limit_reset_credits: {
        available_count: over?.available ?? 3,
        applicable_available_count: over?.applicable ?? 0,
      },
    });
    const jsonOk = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('reads the stock with the bearer + account headers', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const fetchMock = vi
        .fn()
        .mockResolvedValue(jsonOk(usageDoc({ available: 3, applicable: 1, limitReached: true })));
      vi.stubGlobal('fetch', fetchMock);

      expect(await service.readResetCredits()).toEqual({
        credits: { availableCount: 3, applicableCount: 1, limitReached: true, planType: 'prolite' },
      });
      const [url, init] = fetchMock.mock.calls[0];
      expect(String(url)).toContain('/wham/usage');
      expect(init.headers.Authorization).toBe('Bearer unused');
      expect(init.headers['ChatGPT-Account-ID']).toBe('acct');
    });

    it('reports not-authenticated for a missing auth.json and for an expired token (401)', async () => {
      state.authJson = null;
      expect(await service.readResetCredits()).toEqual({ unavailableReason: 'not-authenticated' });

      state.authJson = CHATGPT_AUTH_JSON;
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401 }));
      expect(await service.readResetCredits()).toEqual({ unavailableReason: 'not-authenticated' });
    });

    it('reports apikey-mode without touching the network', async () => {
      state.authJson = JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test' });
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      expect(await service.readResetCredits()).toEqual({ unavailableReason: 'apikey-mode' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses to spend when no stock remains — the consume call never fires', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const fetchMock = vi.fn().mockResolvedValue(jsonOk(usageDoc({ available: 0, applicable: 1 })));
      vi.stubGlobal('fetch', fetchMock);

      const res = await service.consumeResetCredit();

      expect(res).toEqual({
        applied: false,
        credits: { availableCount: 0, applicableCount: 1, limitReached: false, planType: 'prolite' },
        failureReason: 'not-applicable',
      });
      expect(fetchMock.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
    });

    it.each([true, false])('spends one credit and verifies it (limit reached: %s)', async (limitReached) => {
      state.authJson = CHATGPT_AUTH_JSON;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(jsonOk(usageDoc({ available: 3, applicable: limitReached ? 1 : 0, limitReached })))
        .mockResolvedValueOnce(jsonOk({}))
        .mockResolvedValueOnce(jsonOk({ success: true }))
        .mockResolvedValueOnce(jsonOk(usageDoc({ available: 2, applicable: 0, limitReached: false })))
        .mockResolvedValueOnce(jsonOk({ credits: [{ id: 'remaining', status: 'available', expires_at: '2026-10-22T21:08:05Z' }] }));
      vi.stubGlobal('fetch', fetchMock);

      const res = await service.consumeResetCredit();

      expect(res.applied).toBe(true);
      expect(res.credits?.availableCount).toBe(2);
      expect(res.credits?.items).toEqual([{ id: 'remaining', expiresAt: '2026-10-22T21:08:05.000Z' }]);
      const [consumeUrl, consumeInit] = fetchMock.mock.calls[2];
      expect(String(consumeUrl)).toContain('/rate-limit-reset-credits/consume');
      expect(consumeInit.method).toBe('POST');
      expect(consumeInit.headers['Content-Type']).toBe('application/json');
      expect(JSON.parse(consumeInit.body).redeem_request_id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('two spends confirming the same stock spend one credit — the second is refused as stock-changed (RU-05.3 v2 #3)', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      let stock = 3;
      const fetchMock = vi.fn(async (url: string, init: { method: string }) => {
        if (init.method === 'POST') {
          await new Promise((resolve) => setTimeout(resolve, 5));
          stock -= 1;
          return jsonOk({ success: true });
        }
        return String(url).endsWith('/wham/usage') ? jsonOk(usageDoc({ available: stock })) : jsonOk({});
      });
      vi.stubGlobal('fetch', fetchMock);

      const [first, second] = await Promise.all([service.consumeResetCredit(3), service.consumeResetCredit(3)]);

      expect(first.applied).toBe(true);
      expect(second).toMatchObject({ applied: false, failureReason: 'stock-changed', credits: { availableCount: 2 } });
      expect(fetchMock.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
      expect(stock).toBe(2);
    });

    it('does not claim success for a no-op when usage was already below the limit', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(jsonOk(usageDoc()))
        .mockResolvedValueOnce(jsonOk({}))
        .mockResolvedValueOnce(jsonOk({ success: true }))
        .mockResolvedValueOnce(jsonOk(usageDoc()))
        .mockResolvedValueOnce(jsonOk({}));
      vi.stubGlobal('fetch', fetchMock);
      const result = await service.consumeResetCredit();
      expect(fetchMock.mock.calls[2][1].method).toBe('POST');
      expect(result.applied).toBe(false);
      expect(result.failureReason).toBe('not-effective');
      expect(result.credits?.availableCount).toBe(3);
    });

    it('calls out a consume that answered OK but left the cap in place (codex#34865)', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(jsonOk(usageDoc({ available: 3, applicable: 1, limitReached: true })))
          .mockResolvedValueOnce(jsonOk({}))
          .mockResolvedValueOnce(jsonOk({ success: true }))
          .mockResolvedValueOnce(jsonOk(usageDoc({ available: 2, applicable: 1, limitReached: true })))
          .mockResolvedValueOnce(jsonOk({}))
      );

      const res = await service.consumeResetCredit();

      expect(res.applied).toBe(false);
      expect(res.failureReason).toBe('not-effective');
      // The stock already dropped — reported as-is rather than hidden behind the failure.
      expect(res.credits?.availableCount).toBe(2);
    });

    it('returns available details sorted by expiration and ignores history and malformed rows', async () => {
      state.authJson = CHATGPT_AUTH_JSON;
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(jsonOk(usageDoc()))
        .mockResolvedValueOnce(jsonOk({ credits: [
          { id: 'later', status: 'available', expires_at: '2026-10-22T21:08:05Z' },
          { id: 'used', status: 'redeemed', expires_at: '2026-10-01T00:00:00Z' },
          { id: 'unknown', status: 'available', expires_at: 'invalid' },
          { id: 'first', status: 'available', expires_at: '2026-10-05T04:21:58.699519Z' },
          null, { status: 'available' },
        ] }));
      vi.stubGlobal('fetch', fetchMock);

      const res = await service.readResetCredits();
      expect(res.credits?.items).toEqual([
        { id: 'first', expiresAt: '2026-10-05T04:21:58.699Z' },
        { id: 'later', expiresAt: '2026-10-22T21:08:05.000Z' },
        { id: 'unknown' },
      ]);
      expect(fetchMock.mock.calls[1][0]).toBe('https://chatgpt.com/backend-api/wham/rate-limit-reset-credits');
      expect(fetchMock.mock.calls[1][1].method).toBe('GET');
      expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer unused');
    });

    it.each([jsonOk({}), { ok: false, status: 503 }])('keeps live stock and gate when details fail (%j)', async (details) => {
      state.authJson = CHATGPT_AUTH_JSON;
      vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(jsonOk(usageDoc({ applicable: 1, limitReached: true })))
        .mockResolvedValueOnce(details));
      expect(await service.readResetCredits()).toEqual({
        credits: { availableCount: 3, applicableCount: 1, limitReached: true, planType: 'prolite' },
      });
    });
  });

  describe('parseCodexResetCredits (wire mapping)', () => {
    it('fails closed on an unreadable applicable count', () => {
      expect(
        parseCodexResetCredits({
          rate_limit_reset_credits: { available_count: 3 },
          rate_limit: { limit_reached: true },
        })
      ).toEqual({ availableCount: 3, applicableCount: 0, limitReached: true });
    });

    it('returns null when the credit block is absent or unusable', () => {
      expect(parseCodexResetCredits(null)).toBeNull();
      expect(parseCodexResetCredits({})).toBeNull();
      expect(parseCodexResetCredits({ rate_limit_reset_credits: {} })).toBeNull();
    });
  });
});

// RU-09.1.2 v2 #43: a deleted codex session goes from the engine's own store through
// `thread/delete`, its sub-agent threads (auto-review, spawned agents — which the engine's
// delete leaves behind, measured on 0.164.0) first.
describe('CodexCliService.deleteThreads (RU-09.1.2 v2 #43)', () => {
  type FakeThread = { cwd: string; parentThreadId?: string };
  function makeStoreClient(threads: Record<string, FakeThread>, opts: { failDelete?: string; startError?: Error; pageSize?: number } = {}) {
    const deletes: string[] = [];
    const listCalls: Array<Record<string, unknown>> = [];
    const client = {
      deletes,
      listCalls,
      start: vi.fn(async () => {
        if (opts.startError) throw opts.startError;
      }),
      request: vi.fn(async (method: string, params: Record<string, unknown>) => {
        const id = params.threadId as string;
        if (method === 'thread/read') {
          if (!threads[id]) throw new Error(`no rollout found for thread id ${id}`);
          return { thread: { id, cwd: threads[id].cwd } };
        }
        if (method === 'thread/list') {
          listCalls.push(params);
          const kinds = params.sourceKinds as string[];
          const matching = Object.entries(threads)
            .filter(([, t]) => t.parentThreadId && kinds.includes('subAgentOther') && t.cwd === params.cwd)
            .map(([tid, t]) => ({ id: tid, parentThreadId: t.parentThreadId }));
          const size = opts.pageSize ?? 100;
          const start = params.cursor ? Number(params.cursor) : 0;
          const next = start + size < matching.length ? String(start + size) : null;
          return { data: matching.slice(start, start + size), nextCursor: next };
        }
        if (method === 'thread/delete') {
          if (!threads[id] || id === opts.failDelete) throw new Error(`no rollout found for thread id ${id}`);
          delete threads[id];
          deletes.push(id);
          return {};
        }
        throw new Error(`unexpected ${method}`);
      }),
      shutdown: vi.fn(async () => {}),
    };
    return client;
  }

  beforeEach(() => {
    state.managedPath = MANAGED;
  });

  it('deletes the thread after its sub-agent threads, deepest first, in one engine process', async () => {
    const threads: Record<string, FakeThread> = {
      parent: { cwd: 'D:\\proj' },
      review: { cwd: 'D:\\proj', parentThreadId: 'parent' },
      spawned: { cwd: 'D:\\proj', parentThreadId: 'parent' },
      nested: { cwd: 'D:\\proj', parentThreadId: 'spawned' },
      other: { cwd: 'D:\\proj' },
      otherReview: { cwd: 'D:\\proj', parentThreadId: 'other' },
    };
    const client = makeStoreClient(threads);
    let spawns = 0;
    const svc = new CodexCliService({ appServerClientFactory: () => { spawns++; return client as never; } });

    const { deleted } = await svc.deleteThreads(['parent']);

    expect([...deleted]).toEqual(['parent']);
    expect(client.deletes.at(-1)).toBe('parent');
    expect(client.deletes.indexOf('nested')).toBeLessThan(client.deletes.indexOf('spawned'));
    expect(client.deletes.sort()).toEqual(['nested', 'parent', 'review', 'spawned']);
    expect(Object.keys(threads).sort()).toEqual(['other', 'otherReview']); // another thread's sub-agents stay
    expect(client.listCalls[0]).toMatchObject({ cwd: 'D:\\proj' });
    expect(client.listCalls[0]).not.toHaveProperty('useStateDbOnly'); // that listing has no parentThreadId
    expect(spawns).toBe(1);
    expect(client.shutdown).toHaveBeenCalled();
  });

  it('follows the listing pages', async () => {
    const threads: Record<string, FakeThread> = { parent: { cwd: '/p' } };
    for (let i = 0; i < 5; i++) threads[`r${i}`] = { cwd: '/p', parentThreadId: 'parent' };
    const client = makeStoreClient(threads, { pageSize: 2 });
    const svc = new CodexCliService({ appServerClientFactory: () => client as never });

    expect([...(await svc.deleteThreads(['parent'])).deleted]).toEqual(['parent']);
    expect(Object.keys(threads)).toEqual([]);
  });

  it('leaves out a thread whose delete fails and still deletes the others', async () => {
    const threads: Record<string, FakeThread> = { a: { cwd: '/p' }, b: { cwd: '/p' } };
    const client = makeStoreClient(threads, { failDelete: 'a' });
    const svc = new CodexCliService({ appServerClientFactory: () => client as never });

    expect([...(await svc.deleteThreads(['a', 'b', 'missing'])).deleted]).toEqual(['b']);
  });

  // RU-09.1.2 v2 #44: the refusal a source gets while a fork reads its history is not a failure —
  // the caller keeps that thread instead of unlinking its rollout.
  it('reports a thread a fork still references apart from the failures', async () => {
    const threads: Record<string, FakeThread> = { src: { cwd: '/p' }, fork: { cwd: '/p' }, broken: { cwd: '/p' } };
    const client = makeStoreClient(threads, { failDelete: 'broken' });
    const request = client.request.getMockImplementation()!;
    client.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'thread/delete' && params.threadId === 'src' && threads.fork) {
        // the pinned engine's answer [observed 0.164.0]
        throw new CodexRpcError('thread/delete', { code: -32600, message: 'cannot delete thread src: forked history still references it' });
      }
      return request(method, params);
    });
    const svc = new CodexCliService({ appServerClientFactory: () => client as never });

    const result = await svc.deleteThreads(['src', 'broken']);
    expect([...result.deleted]).toEqual([]);
    expect([...result.stillReferenced]).toEqual(['src']);

    const after = await svc.deleteThreads(['fork', 'src']);
    expect([...after.deleted]).toEqual(['fork', 'src']);
    expect(after.stillReferenced.size).toBe(0);
  });

  // 0.177.4: a thread an attached side chat (the Codex app's attachToSource) hangs off is refused
  // too — kept like a fork source, so the caller's fallback never unlinks the rollout it reads.
  it('reports a thread an attached side chat still depends on apart from the failures', async () => {
    const threads: Record<string, FakeThread> = { src: { cwd: '/p' } };
    const client = makeStoreClient(threads);
    const request = client.request.getMockImplementation()!;
    client.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'thread/delete' && params.threadId === 'src') {
        throw new CodexRpcError('thread/delete', {
          code: -32600,
          message: 'cannot delete thread while attached thread (side-1) exists; delete the attached thread first',
        });
      }
      return request(method, params);
    });
    const svc = new CodexCliService({ appServerClientFactory: () => client as never });

    const result = await svc.deleteThreads(['src']);
    expect(result.deleted.size).toBe(0);
    expect([...result.stillReferenced]).toEqual(['src']);
  });

  it('deletes nothing — and starts nothing — when the engine is not installed', async () => {
    state.managedPath = null;
    const factory = vi.fn();
    const svc = new CodexCliService({ appServerClientFactory: factory as never });

    expect((await svc.deleteThreads(['a'])).deleted.size).toBe(0);
    expect(factory).not.toHaveBeenCalled();
  });

  it('deletes nothing when the engine does not start', async () => {
    const client = makeStoreClient({ a: { cwd: '/p' } }, { startError: new Error('spawn failed') });
    const svc = new CodexCliService({ appServerClientFactory: () => client as never });

    expect((await svc.deleteThreads(['a'])).deleted.size).toBe(0);
    expect(client.shutdown).toHaveBeenCalled();
  });
});
