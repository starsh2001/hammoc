/**
 * Logger Tests (Story 47.5 — Task 5)
 *
 * The logger writes to logs/server-<date>.log relative to cwd, and vitest runs with the SAME cwd as
 * the dev server — so every test run appended to the file forensics reads as "what the server did".
 * These tests pin the suppression and pin that nothing else about the logger moved.
 *
 * Each test runs in a throwaway cwd and re-imports the module, because the log directory is resolved
 * once at module load.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { LogLevel } from '@hammoc/shared';

describe('logger', () => {
  let tempCwd: string;
  let originalCwd: string;
  let originalLogLevel: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalLogLevel = process.env.LOG_LEVEL;
    tempCwd = mkdtempSync(path.join(tmpdir(), 'hammoc-logger-'));
    process.chdir(tempCwd);
    vi.resetModules();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(tempCwd, { recursive: true, force: true });
    if (originalLogLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = originalLogLevel;
    vi.restoreAllMocks();
  });

  describe('file output under a test run', () => {
    it('writes no log file when logs/ already exists — the real layout, where a dev server made it', async () => {
      // This is the case that matters: on a developer machine packages/server/logs/ is already
      // there, so "the write fails because the directory is missing" is NOT what protects the
      // production log — the write must be skipped outright.
      const logsDir = path.join(tempCwd, 'logs');
      mkdirSync(logsDir);

      const { createLogger } = await import('../logger.js');
      const log = createLogger('probe');

      log.error('MARKER-ERROR');
      log.warn('MARKER-WARN');
      log.info('MARKER-INFO');

      expect(readdirSync(logsDir)).toEqual([]);
    });

    it('does not create the logs directory on module load', async () => {
      const { createLogger } = await import('../logger.js');
      createLogger('probe').error('MARKER-ERROR');

      expect(existsSync(path.join(tempCwd, 'logs'))).toBe(false);
      expect(readdirSync(tempCwd)).toEqual([]);
    });

    it('still writes to the console, so the vitest reporter loses nothing', async () => {
      // The console methods are captured at module load, so the spies must exist before the import.
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      process.env.LOG_LEVEL = 'INFO';

      const { createLogger } = await import('../logger.js');
      const log = createLogger('probe');

      log.error('boom', { code: 1 });
      log.warn('careful');
      log.info('fyi');

      expect(errorSpy).toHaveBeenCalledWith('[probe] boom', { code: 1 });
      expect(warnSpy).toHaveBeenCalledWith('[probe] careful');
      expect(logSpy).toHaveBeenCalledWith('[probe] fyi');
    });

    it('mutation guard: the same call DOES write a file when the test-run signal is absent', async () => {
      const saved = process.env.VITEST;
      delete process.env.VITEST;
      try {
        vi.resetModules();
        const { createLogger } = await import('../logger.js');
        createLogger('probe').error('MARKER-ERROR');

        expect(existsSync(path.join(tempCwd, 'logs'))).toBe(true);
        expect(readdirSync(path.join(tempCwd, 'logs'))).toHaveLength(1);
      } finally {
        if (saved === undefined) delete process.env.VITEST;
        else process.env.VITEST = saved;
      }
    });
  });

  // RU-13.1 v2 #2: nearly every server module imports the logger, so a logs/ directory that
  // cannot be created (unwritable cwd) must cost the file log only — never the boot.
  describe('unwritable working directory', () => {
    afterEach(() => {
      vi.doUnmock('fs');
    });

    it('loads and keeps logging to the console when logs/ cannot be created', async () => {
      const saved = process.env.VITEST;
      delete process.env.VITEST;
      try {
        vi.resetModules();
        vi.doMock('fs', async (importOriginal) => {
          const actual = await importOriginal<typeof import('fs')>();
          const mkdirSync = () => {
            throw Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' });
          };
          return { ...actual, mkdirSync, default: { ...actual, mkdirSync } };
        });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        const { createLogger } = await import('../logger.js');
        expect(() => createLogger('probe').error('still here')).not.toThrow();

        expect(errorSpy).toHaveBeenCalledWith('[probe] still here');
        expect(existsSync(path.join(tempCwd, 'logs'))).toBe(false);
      } finally {
        if (saved === undefined) delete process.env.VITEST;
        else process.env.VITEST = saved;
      }
    });
  });

  describe('file format', () => {
    it('writes an Error argument as its stack — JSON.stringify wrote it as {}', async () => {
      // An Error's fields are non-enumerable, so a session load failure was logged
      // as `failed to load JSONL …: {}` and its cause had to be reproduced by hand.
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const saved = process.env.VITEST;
      delete process.env.VITEST;
      try {
        vi.resetModules();
        const { createLogger } = await import('../logger.js');
        createLogger('probe').warn('load failed:', new RangeError('Maximum call stack size exceeded'), { code: 1 });

        const logsDir = path.join(tempCwd, 'logs');
        const written = readFileSync(path.join(logsDir, readdirSync(logsDir)[0]), 'utf-8');
        expect(written).toContain('[probe] load failed: RangeError: Maximum call stack size exceeded\n');
        expect(written).toMatch(/\n\s+at .+\{"code":1\}\n$/);
        expect(written).not.toContain('{}');
      } finally {
        if (saved === undefined) delete process.env.VITEST;
        else process.env.VITEST = saved;
      }
    });
  });

  describe('level handling (unchanged)', () => {
    it('honors LOG_LEVEL and filters anything below it', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      process.env.LOG_LEVEL = 'WARN';

      const { createLogger, getEffectiveLogLevel } = await import('../logger.js');
      const log = createLogger('probe');

      expect(getEffectiveLogLevel()).toBe(LogLevel.WARN);

      log.warn('kept');
      log.info('dropped');
      log.debug('dropped');

      expect(warnSpy).toHaveBeenCalledWith('[probe] kept');
      expect(logSpy).not.toHaveBeenCalled();
    });

    it('setLogLevel takes effect immediately for already-created loggers', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      process.env.LOG_LEVEL = 'WARN';

      const { createLogger, setLogLevel, getEffectiveLogLevel } = await import('../logger.js');
      const log = createLogger('probe');

      log.debug('dropped');
      expect(logSpy).not.toHaveBeenCalled();

      setLogLevel(LogLevel.DEBUG);
      expect(getEffectiveLogLevel()).toBe(LogLevel.DEBUG);

      log.debug('kept');
      expect(logSpy).toHaveBeenCalledWith('[probe] kept');
    });

    // RU-13.1 v2 #10·#11: the stored preference is authoritative once set, LOG_LEVEL is the level
    // without one — the save's after-step and the boot both apply the stored value through here.
    it('applyLogLevelPreference: a level name sets it, null returns to LOG_LEVEL, anything else is ignored without a throw', async () => {
      process.env.LOG_LEVEL = 'WARN';
      const { applyLogLevelPreference, getEffectiveLogLevel } = await import('../logger.js');

      applyLogLevelPreference('DEBUG');
      expect(getEffectiveLogLevel()).toBe(LogLevel.DEBUG);
      for (const junk of [5, { a: 1 }, 'FOO', undefined, true]) {
        expect(() => applyLogLevelPreference(junk)).not.toThrow();
        expect(getEffectiveLogLevel()).toBe(LogLevel.DEBUG);
      }
      applyLogLevelPreference(null);
      expect(getEffectiveLogLevel()).toBe(LogLevel.WARN);
    });
  });
});
