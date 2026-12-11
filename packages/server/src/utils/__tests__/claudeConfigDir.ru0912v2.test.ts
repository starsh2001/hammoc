/**
 * RU-09.1.2 v2 #55 — Hammoc reads and writes Claude's config folder where the engine does:
 * CLAUDE_CONFIG_DIR when set (every engine Hammoc spawns inherits it), else ~/.claude. A fixed
 * ~/.claude left the project list and conversation history empty, read and wrote a credential
 * the engine never used, and showed a user-scope harness the engine does not load, on a server
 * run with CLAUDE_CONFIG_DIR set.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

import { claudeConfigDir, claudeGlobalConfigPath } from '../claudeConfigDir.js';
import {
  CLAUDE_KEYCHAIN_SERVICE,
  claudeCredentialsPath,
  claudeKeychainService,
  readLiveClaudeCredential,
} from '../claudeCredentialStore.js';
import { getEngineConfigPath, getUserHarnessRoot } from '../harnessPaths.js';
import { hammocOwnedRoots } from '../hammocSelfRoots.js';
import { projectService } from '../../services/projectService.js';
import { SessionService } from '../../services/sessionService.js';

const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'HAMMOC_HARNESS_HOME_OVERRIDE', 'HAMMOC_ENGINE_CONFIG_OVERRIDE'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let tmpRoot: string;
let homeDir: string;
let configDir: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-claude-config-'));
  homeDir = path.join(tmpRoot, 'home');
  configDir = path.join(tmpRoot, 'claude-alt');
  mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  mkdirSync(configDir, { recursive: true });
  vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.CLAUDE_CONFIG_DIR = configDir;
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('Claude config folder follows CLAUDE_CONFIG_DIR (RU-09.1.2 v2 #55)', () => {
  it('resolves the folder and the global config file inside CLAUDE_CONFIG_DIR', () => {
    expect(claudeConfigDir()).toBe(configDir);
    expect(claudeGlobalConfigPath()).toBe(path.join(configDir, '.claude.json'));
  });

  it('falls back to ~/.claude and ~/.claude.json when CLAUDE_CONFIG_DIR is unset', () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    expect(claudeConfigDir()).toBe(path.join(homeDir, '.claude'));
    expect(claudeGlobalConfigPath()).toBe(path.join(homeDir, '.claude.json'));
  });

  it('the project list and the session service read the engine’s records folder', () => {
    expect(projectService.getClaudeProjectsDir()).toBe(path.join(configDir, 'projects'));
    const service = new SessionService();
    expect(service.getSessionFilePath('D-proj', 'abc')).toBe(path.join(configDir, 'projects', 'D-proj', 'abc.jsonl'));
  });

  it('the session service resolves per read — a change after construction is followed', () => {
    const service = new SessionService();
    const later = path.join(tmpRoot, 'claude-later');
    process.env.CLAUDE_CONFIG_DIR = later;
    expect(service.getProjectDir('D-proj')).toBe(path.join(later, 'projects', 'D-proj'));
  });

  it('a test-supplied records folder still wins', () => {
    const supplied = path.join(tmpRoot, 'supplied');
    expect(new SessionService({ claudeProjectsDir: supplied }).getProjectDir('D-proj')).toBe(path.join(supplied, 'D-proj'));
  });

  it('the live credential is the file in the config folder', () => {
    const doc = JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-alt' } });
    writeFileSync(path.join(configDir, '.credentials.json'), doc);
    writeFileSync(path.join(homeDir, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'stale' } }));

    expect(claudeCredentialsPath()).toBe(path.join(configDir, '.credentials.json'));
    expect(readLiveClaudeCredential()).toEqual({ text: doc, source: 'file' });
  });

  it('the keychain item carries the engine’s config-folder suffix only for a custom folder', () => {
    const expected = `${CLAUDE_KEYCHAIN_SERVICE}-${createHash('sha256').update(configDir.normalize('NFC')).digest('hex').substring(0, 8)}`;
    expect(claudeKeychainService()).toBe(expected);

    delete process.env.CLAUDE_CONFIG_DIR;
    expect(claudeKeychainService()).toBe(CLAUDE_KEYCHAIN_SERVICE);
  });

  it('CLAUDE_SECURESTORAGE_CONFIG_DIR decides the keychain suffix when present, as in the engine', () => {
    const secure = path.join(tmpRoot, 'secure');
    process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = secure;
    expect(claudeKeychainService()).toBe(
      `${CLAUDE_KEYCHAIN_SERVICE}-${createHash('sha256').update(secure.normalize('NFC')).digest('hex').substring(0, 8)}`,
    );
    process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = '';
    expect(claudeKeychainService()).toBe(CLAUDE_KEYCHAIN_SERVICE);
  });

  it('the user-scope harness and the engine config file are the engine’s', () => {
    expect(getUserHarnessRoot()).toBe(configDir);
    expect(getEngineConfigPath()).toBe(path.join(configDir, '.claude.json'));
  });

  it('the engine’s config folder is one of Hammoc’s own protected roots', () => {
    expect(hammocOwnedRoots()).toContain(configDir);
  });
});
