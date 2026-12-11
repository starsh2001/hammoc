import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DEFAULT_SETUP_COMMANDS } from '@hammoc/shared';
import * as path from 'path';
import * as os from 'os';

// Store original env
const originalEnv = { ...process.env };

// Mock execAsync result
let mockExecResult: { stdout: string; stderr: string } | Error = {
  stdout: '1.0.23\n',
  stderr: '',
};

// Mock fs functions (an Error value makes existsSync throw — exercises catch branches)
let mockExistsSync: boolean | Error = true;
let mockReaddirSync: string[] = ['credentials.json'];

vi.mock('child_process', () => ({
  exec: vi.fn(),
}));

vi.mock('util', () => ({
  promisify: () => {
    return async () => {
      if (mockExecResult instanceof Error) {
        throw mockExecResult;
      }
      return mockExecResult;
    };
  },
}));

vi.mock('fs', () => ({
  existsSync: () => {
    if (mockExistsSync instanceof Error) throw mockExistsSync;
    return mockExistsSync;
  },
  readdirSync: () => mockReaddirSync,
  // The session-deadline read goes through the live credential store (RU-06.1 v2 #5).
  readFileSync: () => {
    if (mockCredentialFile instanceof Error) throw mockCredentialFile;
    return mockCredentialFile;
  },
}));

// Credential file contents behind the session-deadline read. Mocked so the suite never depends on
// the developer's real ~/.claude credential (an unmocked read makes the assertion machine-specific).
const MOCK_SESSION_DEADLINE = 1_800_000_000_000;
// The access token's own expiry — how much grace is left once the deadline above has passed.
const MOCK_ACCESS_EXPIRY = 1_800_007_200_000;
let mockCredentialFile: string | Error = JSON.stringify({
  claudeAiOauth: { refreshTokenExpiresAt: MOCK_SESSION_DEADLINE, expiresAt: MOCK_ACCESS_EXPIRY },
});

vi.mock('fs/promises', () => ({
  readFile: async () => {
    if (mockCredentialFile instanceof Error) throw mockCredentialFile;
    return mockCredentialFile;
  },
}));

// Import after mocks
import { CliService } from '../cliService.js';

describe('CliService', () => {
  let service: CliService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new CliService();
    process.env = { ...originalEnv };
    // Reset mock defaults
    mockExecResult = { stdout: '1.0.23\n', stderr: '' };
    mockExistsSync = true;
    mockReaddirSync = ['credentials.json'];
    mockCredentialFile = JSON.stringify({
      claudeAiOauth: { refreshTokenExpiresAt: MOCK_SESSION_DEADLINE, expiresAt: MOCK_ACCESS_EXPIRY },
    });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('checkCliInstalled', () => {
    it('should return true when CLI is installed', async () => {
      mockExecResult = { stdout: '1.0.23\n', stderr: '' };

      const result = await service.checkCliInstalled();
      expect(result).toBe(true);
    });

    it('should return false when CLI is not installed (ENOENT)', async () => {
      mockExecResult = Object.assign(new Error('spawn claude ENOENT'), {
        code: 'ENOENT',
      });

      const result = await service.checkCliInstalled();
      expect(result).toBe(false);
    });

    it('should return false when CLI execution times out', async () => {
      mockExecResult = Object.assign(new Error('Command timed out'), {
        killed: true,
        signal: 'SIGTERM',
      });

      const result = await service.checkCliInstalled();
      expect(result).toBe(false);
    });

    it('should return false for other execution errors', async () => {
      mockExecResult = new Error('Some other error');

      const result = await service.checkCliInstalled();
      expect(result).toBe(false);
    });
  });

  describe('checkAuthentication', () => {
    // checkAuthentication is a single-file existence check on ~/.claude/.credentials.json —
    // the old directory-listing semantics (readdirSync / "empty directory") no longer exist.
    it('should return true when the credentials file exists', async () => {
      mockExistsSync = true;

      const result = await service.checkAuthentication();
      expect(result).toBe(true);
    });

    it('should return false when the credentials file is missing', async () => {
      mockExistsSync = false;

      const result = await service.checkAuthentication();
      expect(result).toBe(false);
    });

    it('should return false when the filesystem check throws', async () => {
      mockExistsSync = new Error('EACCES: permission denied');

      const result = await service.checkAuthentication();
      expect(result).toBe(false);
    });
  });

  describe('checkApiKey', () => {
    it('should return true when ANTHROPIC_API_KEY is set', async () => {
      process.env.ANTHROPIC_API_KEY = 'sk-ant-xxx';

      const result = await service.checkApiKey();
      expect(result).toBe(true);
    });

    it('should return false when ANTHROPIC_API_KEY is not set', async () => {
      delete process.env.ANTHROPIC_API_KEY;

      const result = await service.checkApiKey();
      expect(result).toBe(false);
    });

    it('should return false when ANTHROPIC_API_KEY is empty string', async () => {
      process.env.ANTHROPIC_API_KEY = '';

      const result = await service.checkApiKey();
      expect(result).toBe(false);
    });
  });

  describe('checkAvailability (Story 44.4)', () => {
    it('covers the credentials-file × env matrix (shared predicate composition)', async () => {
      // file present, no key
      mockExistsSync = true;
      delete process.env.ANTHROPIC_API_KEY;
      expect(await service.checkAvailability()).toBe(true);

      // no file, key set
      mockExistsSync = false;
      process.env.ANTHROPIC_API_KEY = 'sk-ant-xxx';
      expect(await service.checkAvailability()).toBe(true);

      // both present
      mockExistsSync = true;
      expect(await service.checkAvailability()).toBe(true);

      // neither
      mockExistsSync = false;
      delete process.env.ANTHROPIC_API_KEY;
      expect(await service.checkAvailability()).toBe(false);
    });

    it('never calls checkCliInstalled — the send path pays fs stat + env only (AC6 latency pin)', async () => {
      const installedSpy = vi.spyOn(service, 'checkCliInstalled');
      mockExistsSync = true;
      process.env.ANTHROPIC_API_KEY = 'sk-ant-xxx';

      await service.checkAvailability();
      mockExistsSync = false;
      delete process.env.ANTHROPIC_API_KEY;
      await service.checkAvailability();

      expect(installedSpy).not.toHaveBeenCalled();
    });

    it('returns false when the filesystem check throws (conservative, matches checkAuthentication)', async () => {
      mockExistsSync = new Error('EACCES: permission denied');
      delete process.env.ANTHROPIC_API_KEY;

      expect(await service.checkAvailability()).toBe(false);
    });
  });

  describe('getStatus', () => {
    it('should return complete status when all checks pass', async () => {
      mockExecResult = { stdout: '1.0.23\n', stderr: '' };
      mockExistsSync = true;
      mockReaddirSync = ['credentials.json'];
      process.env.ANTHROPIC_API_KEY = 'sk-ant-xxx';

      const result = await service.getStatus();

      expect(result).toEqual({
        cliInstalled: true,
        authenticated: true,
        apiKeySet: true,
        sessionExpiresAt: MOCK_SESSION_DEADLINE,
        accessTokenExpiresAt: MOCK_ACCESS_EXPIRY,
        setupCommands: DEFAULT_SETUP_COMMANDS,
      });
    });

    it('carries the OAuth session deadline so a re-login can be prompted before it is hit', async () => {
      // The access token renews itself silently; this deadline is the one that cannot be renewed
      // past, and crossing it kills whatever turn is running. Status has to carry it or nothing
      // in the UI can warn ahead of time.
      const result = await service.getStatus();
      expect(result.sessionExpiresAt).toBe(MOCK_SESSION_DEADLINE);
    });

    it('reports an unknown deadline as null rather than guessing', async () => {
      // A credential written before the field existed, or an API-key-only setup: absence must not
      // be read as "expiring now" (that would cry wolf on every poll).
      mockCredentialFile = JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-x' } });
      expect((await service.getStatus()).sessionExpiresAt).toBeNull();
      expect((await service.getStatus()).accessTokenExpiresAt).toBeNull();

      mockCredentialFile = new Error('ENOENT: no such file or directory');
      expect((await service.getStatus()).sessionExpiresAt).toBeNull();
      expect((await service.getStatus()).accessTokenExpiresAt).toBeNull();
    });

    it('carries the access token expiry too, so a passed deadline can state when the grace ends', async () => {
      // Past the refresh deadline the conversation keeps working until the token in hand runs out.
      // Without this axis the banner can only say "expired" to someone who is visibly still using
      // it, which reads as a false alarm and teaches the user to ignore the real warning.
      const result = await service.getStatus();
      expect(result.accessTokenExpiresAt).toBe(MOCK_ACCESS_EXPIRY);
    });

    it('should check authentication independently when CLI is not installed', async () => {
      mockExecResult = Object.assign(new Error('spawn claude ENOENT'), {
        code: 'ENOENT',
      });
      mockExistsSync = true;
      mockReaddirSync = ['credentials.json'];
      delete process.env.ANTHROPIC_API_KEY;

      const result = await service.getStatus();

      expect(result.cliInstalled).toBe(false);
      // Authentication is checked independently via filesystem, not CLI
      expect(result.authenticated).toBe(true);
      expect(result.apiKeySet).toBe(false);
    });

    it('should include setupCommands in response', async () => {
      mockExecResult = Object.assign(new Error('spawn claude ENOENT'), {
        code: 'ENOENT',
      });
      mockExistsSync = false;
      delete process.env.ANTHROPIC_API_KEY;

      const result = await service.getStatus();

      expect(result.setupCommands).toEqual(DEFAULT_SETUP_COMMANDS);
      expect(result.setupCommands.install).toBe(
        'npm install -g @anthropic-ai/claude-code'
      );
      expect(result.setupCommands.login).toBe(
        'claude (then type /login in interactive mode)'
      );
      expect(result.setupCommands.apiKey).toBe(
        'export ANTHROPIC_API_KEY=<your-api-key>'
      );
    });

    it('should check API key regardless of CLI installation status', async () => {
      mockExecResult = Object.assign(new Error('spawn claude ENOENT'), {
        code: 'ENOENT',
      });
      mockExistsSync = false;
      process.env.ANTHROPIC_API_KEY = 'sk-ant-xxx';

      const result = await service.getStatus();

      expect(result.cliInstalled).toBe(false);
      expect(result.apiKeySet).toBe(true);
    });
  });
});

describe('Cross-Platform Credential Path', () => {
  it('should use os.homedir for credentials path', () => {
    const homedir = os.homedir();
    const credentialsPath = path.join(homedir, '.claude');
    expect(credentialsPath).toContain('.claude');
  });

  it('should use path.join for cross-platform compatibility', () => {
    const testPath = path.join('home', 'user', '.claude');
    expect(testPath.split(path.sep)).toEqual(['home', 'user', '.claude']);
  });
});
