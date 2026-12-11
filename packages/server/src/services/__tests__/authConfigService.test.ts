import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  AuthConfig,
  AuthConfigError,
  MIN_PASSWORD_LENGTH,
} from '@hammoc/shared';

// Mutable mock state - must be a simple object without const values in vi.mock
const mockState = {
  existsSync: false,
  readFileSync: '',
  writeFileCalled: false,
  writeFileContent: '',
  writeFileOptions: undefined as unknown,
  chmodMode: undefined as number | undefined,
  /** Where the last temp file was renamed to (the atomic write's final step). */
  renamedTo: undefined as string | undefined,
  writeFilePath: undefined as string | undefined,
  mkdirCalled: false,
  mkdirOptions: undefined as unknown,
  /** mtime of config.json as statSync reports it; null = file missing. */
  statMtimeMs: null as number | null,
  bcryptCompareResult: true,
};

// Mock modules before imports
vi.mock('node:os', () => ({
  homedir: () => '/mock/home',
}));

vi.mock('node:fs', () => ({
  existsSync: () => mockState.existsSync,
  readFileSync: () => mockState.readFileSync,
  writeFileSync: (filePath: string, content: string, options?: unknown) => {
    mockState.writeFileCalled = true;
    mockState.writeFilePath = filePath;
    mockState.writeFileContent = content;
    mockState.writeFileOptions = options;
  },
  chmodSync: (_path: string, mode: number) => {
    mockState.chmodMode = mode;
  },
  renameSync: (_from: string, to: string) => {
    mockState.renamedTo = to;
  },
  rmSync: () => {},
  mkdirSync: (_path: string, options?: unknown) => {
    mockState.mkdirCalled = true;
    mockState.mkdirOptions = options;
  },
  statSync: () => {
    if (mockState.statMtimeMs === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return { mtimeMs: mockState.statMtimeMs, size: mockState.readFileSync.length };
  },
}));

vi.mock('bcrypt', () => ({
  default: {
    hash: vi.fn().mockResolvedValue('$2b$10$mockedhashvalue'),
    compare: vi.fn().mockImplementation(() => Promise.resolve(mockState.bcryptCompareResult)),
  },
}));

// Import after mocks
import {
  AuthConfigService,
  getCurrentSecretVersion,
  onSecretVersionChange,
  resetSecretVersionCacheForTests,
} from '../authConfigService.js';

describe('AuthConfigService', () => {
  let service: AuthConfigService;

  const mockHashedPassword = '$2b$10$mockedhashvalue';
  const mockConfig: AuthConfig = {
    passwordHash: mockHashedPassword,
    createdAt: '2026-01-31T12:00:00.000Z',
    updatedAt: '2026-01-31T12:00:00.000Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    service = new AuthConfigService();

    // Reset mock state
    mockState.existsSync = false;
    mockState.readFileSync = '';
    mockState.writeFileCalled = false;
    mockState.writeFileContent = '';
    mockState.writeFileOptions = undefined;
    mockState.chmodMode = undefined;
    mockState.renamedTo = undefined;
    mockState.writeFilePath = undefined;
    mockState.mkdirCalled = false;
    mockState.mkdirOptions = undefined;
    mockState.statMtimeMs = null;
    mockState.bcryptCompareResult = true;
    resetSecretVersionCacheForTests();
  });

  describe('getConfigPath', () => {
    it('should return correct config path', () => {
      const result = service.getConfigPath();
      expect(result).toContain('.hammoc');
      expect(result).toContain('config.json');
    });
  });

  describe('ensureConfigDirectory', () => {
    it('should create directory if it does not exist', () => {
      mockState.existsSync = false;
      service.ensureConfigDirectory();
      expect(mockState.mkdirCalled).toBe(true);
    });

    it('should not create directory if it exists', () => {
      mockState.existsSync = true;
      service.ensureConfigDirectory();
      expect(mockState.mkdirCalled).toBe(false);
    });
  });

  describe('isPasswordConfigured', () => {
    it('should return false when config file does not exist', () => {
      mockState.existsSync = false;
      const result = service.isPasswordConfigured();
      expect(result).toBe(false);
    });

    it('should return true when config file exists with passwordHash', () => {
      mockState.existsSync = true;
      mockState.readFileSync = JSON.stringify(mockConfig);
      const result = service.isPasswordConfigured();
      expect(result).toBe(true);
    });

    it('should return false when config file exists but passwordHash is empty', () => {
      mockState.existsSync = true;
      mockState.readFileSync = JSON.stringify({ ...mockConfig, passwordHash: '' });
      const result = service.isPasswordConfigured();
      expect(result).toBe(false);
    });

    it('should return false when config file is invalid JSON', () => {
      mockState.existsSync = true;
      mockState.readFileSync = 'invalid json';
      const result = service.isPasswordConfigured();
      expect(result).toBe(false);
    });
  });

  describe('validatePassword', () => {
    it('should return valid for password with 12 or more characters', () => {
      const result = service.validatePassword('twelve-chars');
      expect(result.valid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should return valid for password with more than 12 characters', () => {
      const result = service.validatePassword('correct-horse-battery-staple');
      expect(result.valid).toBe(true);
    });

    it('should return invalid for password shorter than 12 characters', () => {
      // The old 4-character minimum no longer passes
      const result = service.validatePassword('password123');
      expect(result.valid).toBe(false);
      expect(result.error).toBe('PASSWORD_TOO_SHORT');
    });

    it('should return invalid for empty string', () => {
      const result = service.validatePassword('');
      expect(result.valid).toBe(false);
      expect(result.error).toBe('PASSWORD_EMPTY');
    });

    it('should respect MIN_PASSWORD_LENGTH constant', () => {
      const shortPassword = 'a'.repeat(MIN_PASSWORD_LENGTH - 1);
      const validPassword = 'a'.repeat(MIN_PASSWORD_LENGTH);

      expect(service.validatePassword(shortPassword).valid).toBe(false);
      expect(service.validatePassword(validPassword).valid).toBe(true);
    });
  });

  describe('setPassword', () => {
    it('should hash and save password successfully', async () => {
      mockState.existsSync = false;

      await service.setPassword('correct-horse-battery');

      expect(mockState.mkdirCalled).toBe(true);
      expect(mockState.writeFileCalled).toBe(true);

      const savedConfig = JSON.parse(mockState.writeFileContent);
      expect(savedConfig.passwordHash).toBe(mockHashedPassword);
      expect(savedConfig.createdAt).toBeDefined();
      expect(savedConfig.updatedAt).toBeDefined();
    });

    it('should throw error for password too short', async () => {
      await expect(service.setPassword('abc')).rejects.toThrow(AuthConfigError);
      await expect(service.setPassword('abc')).rejects.toThrow(
        `패스워드는 최소 ${MIN_PASSWORD_LENGTH}자 이상이어야 합니다.`
      );
    });

    it('should throw error for empty password', async () => {
      await expect(service.setPassword('')).rejects.toThrow(AuthConfigError);
      await expect(service.setPassword('')).rejects.toThrow(
        '패스워드를 입력해주세요.'
      );
    });
  });

  describe('verifyPassword', () => {
    it('should return true for correct password', async () => {
      mockState.existsSync = true;
      mockState.readFileSync = JSON.stringify(mockConfig);
      mockState.bcryptCompareResult = true;

      const result = await service.verifyPassword('password123');
      expect(result).toBe(true);
    });

    it('should return false for incorrect password', async () => {
      mockState.existsSync = true;
      mockState.readFileSync = JSON.stringify(mockConfig);
      mockState.bcryptCompareResult = false;

      const result = await service.verifyPassword('wrongpassword');
      expect(result).toBe(false);
    });

    it('should return false when config does not exist', async () => {
      mockState.existsSync = false;

      const result = await service.verifyPassword('password123');
      expect(result).toBe(false);
    });
  });

  describe('resetPassword', () => {
    it('should reset password successfully', async () => {
      mockState.existsSync = true;
      mockState.readFileSync = JSON.stringify(mockConfig);

      await service.resetPassword('new-password-long');

      expect(mockState.writeFileCalled).toBe(true);

      const savedConfig = JSON.parse(mockState.writeFileContent);
      expect(savedConfig.passwordHash).toBe(mockHashedPassword);
      expect(savedConfig.createdAt).toBe(mockConfig.createdAt);
      expect(savedConfig.updatedAt).not.toBe(mockConfig.updatedAt);
    });

    it('should throw error when config does not exist', async () => {
      mockState.existsSync = false;

      await expect(service.resetPassword('new-password-long')).rejects.toThrow(
        AuthConfigError
      );
      await expect(service.resetPassword('new-password-long')).rejects.toThrow(
        '설정 파일을 찾을 수 없습니다.'
      );
    });

    it('should throw error for invalid new password', async () => {
      mockState.existsSync = true;
      mockState.readFileSync = JSON.stringify(mockConfig);

      await expect(service.resetPassword('abc')).rejects.toThrow(AuthConfigError);
    });
  });

  describe('getConfig', () => {
    it('should return config when file exists', () => {
      mockState.existsSync = true;
      mockState.readFileSync = JSON.stringify(mockConfig);

      const result = service.getConfig();
      expect(result).toEqual(mockConfig);
    });

    it('should return null when file does not exist', () => {
      mockState.existsSync = false;

      const result = service.getConfig();
      expect(result).toBeNull();
    });

    it('should return null when file is invalid JSON', () => {
      mockState.existsSync = true;
      mockState.readFileSync = 'invalid json';

      const result = service.getConfig();
      expect(result).toBeNull();
    });
  });

  // Story 2.4 - Session Secret Tests
  describe('getSessionSecret', () => {
    it('[HIGH] should return existing session secret when present', async () => {
      const configWithSecret = {
        ...mockConfig,
        sessionSecret: 'existing-secret-key',
        secretVersion: 1,
      };
      mockState.existsSync = true;
      mockState.readFileSync = JSON.stringify(configWithSecret);

      const result = await service.getSessionSecret();
      expect(result).toBe('existing-secret-key');
    });

    it('[HIGH] should generate and save new secret when not present', async () => {
      mockState.existsSync = true;
      mockState.readFileSync = JSON.stringify(mockConfig);

      const result = await service.getSessionSecret();

      expect(result).toBeDefined();
      expect(result.length).toBe(64); // 32 bytes = 64 hex chars
      expect(mockState.writeFileCalled).toBe(true);

      const savedConfig = JSON.parse(mockState.writeFileContent);
      expect(savedConfig.sessionSecret).toBe(result);
      expect(savedConfig.secretVersion).toBe(1);
    });
  });

  describe('rotateSessionSecret', () => {
    it('[HIGH] should generate new secret and increment version', async () => {
      const configWithSecret = {
        ...mockConfig,
        sessionSecret: 'old-secret',
        secretVersion: 1,
      };
      mockState.existsSync = true;
      mockState.readFileSync = JSON.stringify(configWithSecret);

      const result = await service.rotateSessionSecret();

      expect(result).toBeDefined();
      expect(result.length).toBe(64);
      expect(result).not.toBe('old-secret');
      expect(mockState.writeFileCalled).toBe(true);

      const savedConfig = JSON.parse(mockState.writeFileContent);
      expect(savedConfig.sessionSecret).toBe(result);
      expect(savedConfig.secretVersion).toBe(2);
    });

    it('[HIGH] should throw error when config does not exist', async () => {
      mockState.existsSync = false;

      await expect(service.rotateSessionSecret()).rejects.toThrow(
        AuthConfigError
      );
    });
  });

  describe('resetPassword with session invalidation', () => {
    it('[HIGH] should regenerate session secret when password is reset', async () => {
      const configWithSecret = {
        ...mockConfig,
        sessionSecret: 'old-secret',
        secretVersion: 1,
      };
      mockState.existsSync = true;
      mockState.readFileSync = JSON.stringify(configWithSecret);

      const result = await service.resetPassword('new-password-long');

      expect(result.requireRestart).toBe(true);
      expect(mockState.writeFileCalled).toBe(true);

      const savedConfig = JSON.parse(mockState.writeFileContent);
      expect(savedConfig.sessionSecret).not.toBe('old-secret');
      expect(savedConfig.sessionSecret.length).toBe(64);
      expect(savedConfig.secretVersion).toBe(2);
    });
  });

  // config.json holds the session signing key — readable by its owner only.
  describe('owner-only config file', () => {
    it('writes config.json through an owner-only temp file renamed over it', async () => {
      mockState.existsSync = false;

      await service.setPassword('correct-horse-battery');

      // The temp file is always freshly created, so its creation mode is the final mode.
      expect(mockState.writeFileOptions).toEqual({ mode: 0o600 });
      expect(mockState.writeFilePath).not.toBe(service.getConfigPath());
      expect(mockState.renamedTo).toBe(service.getConfigPath());
      expect(mockState.mkdirOptions).toEqual({ recursive: true, mode: 0o700 });
    });
  });

  describe('secret version tracking', () => {
    const configAt = (secretVersion: number) =>
      JSON.stringify({ ...mockConfig, sessionSecret: 'secret', secretVersion });

    it('picks up a version written by another process (CLI --reset-password)', () => {
      mockState.existsSync = true;
      mockState.readFileSync = configAt(1);
      mockState.statMtimeMs = 1000;
      expect(getCurrentSecretVersion()).toBe(1);

      // Another process rewrites the file: new mtime, bumped version
      mockState.readFileSync = configAt(2);
      mockState.statMtimeMs = 2000;
      expect(getCurrentSecretVersion()).toBe(2);
    });

    it('does not re-read while the file is unchanged', () => {
      mockState.existsSync = true;
      mockState.readFileSync = configAt(1);
      mockState.statMtimeMs = 1000;
      expect(getCurrentSecretVersion()).toBe(1);

      // Same stamp → cached value, even if the content mock changes underneath
      mockState.readFileSync = configAt(5);
      mockState.statMtimeMs = 1000;
      expect(getCurrentSecretVersion()).toBe(1);
    });

    it('notifies listeners when the version moves, not when other fields change', () => {
      const listener = vi.fn();
      const unsubscribe = onSecretVersionChange(listener);
      try {
        mockState.existsSync = true;
        mockState.readFileSync = configAt(1);
        mockState.statMtimeMs = 1000;
        getCurrentSecretVersion();
        expect(listener).not.toHaveBeenCalled();

        // e.g. an API key saved: file changes, version does not
        mockState.readFileSync = JSON.stringify({ ...JSON.parse(configAt(1)), anthropicApiKey: 'sk-ant-x' });
        mockState.statMtimeMs = 1500;
        getCurrentSecretVersion();
        expect(listener).not.toHaveBeenCalled();

        mockState.readFileSync = configAt(2);
        mockState.statMtimeMs = 2000;
        getCurrentSecretVersion();
        expect(listener).toHaveBeenCalledTimes(1);
      } finally {
        unsubscribe();
      }
    });

    it('notifies listeners on an in-process password change', async () => {
      mockState.existsSync = true;
      mockState.readFileSync = configAt(1);
      mockState.statMtimeMs = 1000;
      getCurrentSecretVersion();

      const listener = vi.fn();
      const unsubscribe = onSecretVersionChange(listener);
      try {
        await service.resetPassword('new-password-long');
        expect(listener).toHaveBeenCalledTimes(1);
        expect(getCurrentSecretVersion()).toBe(2);
      } finally {
        unsubscribe();
      }
    });
  });
});
