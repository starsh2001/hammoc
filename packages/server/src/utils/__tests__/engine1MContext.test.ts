/**
 * RU-01.1.2 v2 verify9 신규-A — the server judges `CLAUDE_CODE_DISABLE_1M_CONTEXT` from the
 * sources the engine reads it from: its inherited environment overlaid by the `env` blocks of
 * the user → project → local settings (the later one winning). The re-entry usage seed follows it,
 * judged at the project root the engine starts in (verify10 신규-A ①).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  isEngine1MContextDisabled,
  engine1MOptions,
  learnEngine1MDisabled,
  isEngine1MOffRefusal,
  engineRan1MOff,
  learnModel1MUnavailable,
  isModel1MUnavailable,
  isUnavailableForAccountRefusal,
} from '../engine1MContext.js';
import { SessionService } from '../../services/sessionService.js';

const ENV = 'CLAUDE_CODE_DISABLE_1M_CONTEXT';
let tmp: string;
let configDir: string;
let projectDir: string;
const saved = { flag: process.env[ENV], configDir: process.env.CLAUDE_CONFIG_DIR };

function writeSettings(file: string, env: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ env }));
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engine1m-'));
  configDir = path.join(tmp, 'config');
  projectDir = path.join(tmp, 'project');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = configDir;
  delete process.env[ENV];
});

afterEach(() => {
  if (saved.flag === undefined) delete process.env[ENV];
  else process.env[ENV] = saved.flag;
  if (saved.configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = saved.configDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('isEngine1MContextDisabled', () => {
  it('is off when nothing sets the flag', () => {
    expect(isEngine1MContextDisabled(projectDir)).toBe(false);
  });

  it('reads the environment the engine inherits, with the engine\'s truthy values', () => {
    for (const value of ['1', 'true', 'YES', ' on ']) {
      process.env[ENV] = value;
      expect(isEngine1MContextDisabled(projectDir)).toBe(true);
    }
    process.env[ENV] = '0';
    expect(isEngine1MContextDisabled(projectDir)).toBe(false);
  });

  it('reads the user, project and local settings env', () => {
    writeSettings(path.join(configDir, 'settings.json'), { [ENV]: '1' });
    expect(isEngine1MContextDisabled(projectDir)).toBe(true);
    fs.rmSync(path.join(configDir, 'settings.json'));
    writeSettings(path.join(projectDir, '.claude', 'settings.json'), { [ENV]: '1' });
    expect(isEngine1MContextDisabled(projectDir)).toBe(true);
    fs.rmSync(path.join(projectDir, '.claude', 'settings.json'));
    writeSettings(path.join(projectDir, '.claude', 'settings.local.json'), { [ENV]: 'true' });
    expect(isEngine1MContextDisabled(projectDir)).toBe(true);
  });

  it('lets the later source win', () => {
    process.env[ENV] = '1';
    writeSettings(path.join(projectDir, '.claude', 'settings.local.json'), { [ENV]: '0' });
    expect(isEngine1MContextDisabled(projectDir)).toBe(false);
    writeSettings(path.join(configDir, 'settings.json'), { [ENV]: '0' });
    writeSettings(path.join(projectDir, '.claude', 'settings.json'), { [ENV]: '1' });
    fs.rmSync(path.join(projectDir, '.claude', 'settings.local.json'));
    expect(isEngine1MContextDisabled(projectDir)).toBe(true);
  });

  it('ignores another project\'s settings and unreadable files', () => {
    writeSettings(path.join(projectDir, '.claude', 'settings.json'), { [ENV]: '1' });
    expect(isEngine1MContextDisabled(path.join(tmp, 'other'))).toBe(false);
    fs.writeFileSync(path.join(configDir, 'settings.json'), '{ not json');
    expect(isEngine1MContextDisabled(path.join(tmp, 'other'))).toBe(false);
  });
});

describe('re-entry usage seed with 1M turned off', () => {
  const usageLine = (cwd: string) => JSON.stringify({
    type: 'assistant',
    cwd,
    message: { model: 'claude-opus-5-5', usage: { input_tokens: 150_000, output_tokens: 10 } },
  });
  const SLUG = 'seed-project';
  const SESSION = '11111111-2222-3333-4444-555555555555';
  const seed = async (lines: string[], projectPath?: string) => {
    const projectsDir = path.join(tmp, 'projects');
    fs.mkdirSync(path.join(projectsDir, SLUG), { recursive: true });
    fs.writeFileSync(path.join(projectsDir, SLUG, `${SESSION}.jsonl`), lines.join('\n') + '\n');
    const usage = await new SessionService({ claudeProjectsDir: projectsDir }).getLastContextUsage(SLUG, SESSION, projectPath);
    return usage?.contextWindow;
  };

  it('seeds the 200K window the engine runs at', async () => {
    writeSettings(path.join(projectDir, '.claude', 'settings.json'), { [ENV]: '1' });
    expect(await seed([usageLine(projectDir)], projectDir)).toBe(200_000);
  });

  it('keeps the 1M window otherwise', async () => {
    expect(await seed([usageLine(projectDir)], projectDir)).toBe(1_000_000);
  });

  // verify10 신규-A ①: a line's cwd follows the agent's `cd` into a subfolder, but the engine
  // reads project / local settings from the root it started in.
  it('judges at the project root, not the subfolder the last line\'s cwd moved to', async () => {
    const subfolder = path.join(projectDir, 'packages', 'server');
    fs.mkdirSync(subfolder, { recursive: true });
    writeSettings(path.join(projectDir, '.claude', 'settings.local.json'), { [ENV]: '1' });
    expect(await seed([usageLine(projectDir), usageLine(subfolder)], projectDir)).toBe(200_000);
  });

  it('does not take a subfolder\'s settings the engine never reads', async () => {
    const subfolder = path.join(projectDir, 'packages', 'server');
    writeSettings(path.join(subfolder, '.claude', 'settings.json'), { [ENV]: '1' });
    expect(await seed([usageLine(subfolder)], projectDir)).toBe(1_000_000);
  });
});

// verify12 신규-A (owner answer ⓐ): a source Hammoc does not read (the policy tier, POSIX git
// root) can turn 1M off; the session then learns it from the engine's own answer.
describe('learned engine answer (verify12 신규-A)', () => {
  it('turns the judgment off for that session only', () => {
    expect(isEngine1MContextDisabled(projectDir, 'learn-a')).toBe(false);
    learnEngine1MDisabled('learn-a');
    expect(isEngine1MContextDisabled(projectDir, 'learn-a')).toBe(true);
    expect(engine1MOptions(projectDir, 'learn-a')).toEqual({ engine1MDisabled: true });
    expect(isEngine1MContextDisabled(projectDir, 'learn-b')).toBe(false);
    expect(isEngine1MContextDisabled(projectDir)).toBe(false);
    learnEngine1MDisabled(undefined);
    expect(isEngine1MContextDisabled(projectDir)).toBe(false);
  });

  it('reads the refusal code the SDK attaches, not the wording', () => {
    const refusal = Object.assign(new Error("1M context is turned off here (CLAUDE_CODE_DISABLE_1M_CONTEXT is set), so 'sonnet[1m]' isn't available."), { errorCode: 'alias_1m_disabled' });
    expect(isEngine1MOffRefusal(refusal)).toBe(true);
    // The Plan-mode alias refusal is a different answer (#14), and so is any other failure.
    expect(isEngine1MOffRefusal(Object.assign(new Error("'haiku[1m]' isn't available"), { errorCode: 'alias_1m_unsupported' }))).toBe(false);
    expect(isEngine1MOffRefusal(new Error('1M context is turned off here'))).toBe(false);
    expect(isEngine1MOffRefusal(undefined)).toBe(false);
  });

  it('reads the window of the model that answered (2.1.310 reports 1M on, 200K off)', () => {
    // 1M off: the answering model's bare and [1m] keys both report 200K.
    expect(engineRan1MOff({ 'claude-haiku-5-5': { contextWindow: 200_000 }, 'claude-haiku-5-5[1m]': { contextWindow: 200_000 } }, 'claude-haiku-5-5')).toBe(true);
    expect(engineRan1MOff({ 'claude-opus-5-5': { contextWindow: 200_000 } }, 'claude-opus-5-5')).toBe(true);
    // 1M on.
    expect(engineRan1MOff({ 'claude-haiku-5-5': { contextWindow: 1_000_000 } }, 'claude-haiku-5-5')).toBe(false);
    // Another model of the table (title generation, an earlier model) says nothing about this turn.
    expect(engineRan1MOff({ 'claude-sonnet-4-6': { contextWindow: 200_000 }, 'claude-opus-5-5': { contextWindow: 1_000_000 } }, 'claude-opus-5-5')).toBe(false);
    expect(engineRan1MOff({ 'claude-sonnet-4-6': { contextWindow: 200_000 } }, 'claude-opus-5-5')).toBe(false);
    // Nothing known.
    expect(engineRan1MOff(undefined, 'claude-opus-5-5')).toBe(false);
    expect(engineRan1MOff({ 'claude-opus-5-5': { contextWindow: 0 } }, 'claude-opus-5-5')).toBe(false);
    expect(engineRan1MOff({ 'claude-opus-5-5': { contextWindow: 200_000 } }, undefined)).toBe(false);
  });

  it('seeds the re-entry ring with the 200K the session\'s engine answered', async () => {
    const projectsDir = path.join(tmp, 'projects');
    const session = '99999999-2222-3333-4444-555555555555';
    fs.mkdirSync(path.join(projectsDir, 'learn-project'), { recursive: true });
    fs.writeFileSync(path.join(projectsDir, 'learn-project', `${session}.jsonl`), JSON.stringify({
      type: 'assistant',
      cwd: projectDir,
      message: { model: 'claude-opus-5-5', usage: { input_tokens: 150_000, output_tokens: 10 } },
    }) + '\n');
    const service = new SessionService({ claudeProjectsDir: projectsDir });
    expect((await service.getLastContextUsage('learn-project', session, projectDir))?.contextWindow).toBe(1_000_000);
    learnEngine1MDisabled(session);
    expect((await service.getLastContextUsage('learn-project', session, projectDir))?.contextWindow).toBe(200_000);
  });
});

// verify16 신규-A ②: a full id's `[1m]` form refused as `unavailable_for_account` while the bare
// id is taken — learned for that model of that session only.
describe('learned model without 1M (verify16 신규-A ②)', () => {
  it('judges that model of that session like 1M off, and nothing else', () => {
    learnModel1MUnavailable('model-a', 'claude-sonnet-4-6[1m]');
    expect(isModel1MUnavailable('model-a', 'claude-sonnet-4-6')).toBe(true);
    expect(isModel1MUnavailable('model-a', 'Claude-Sonnet-4-6[1m]')).toBe(true);
    expect(engine1MOptions(projectDir, 'model-a', 'claude-sonnet-4-6[1m]')).toEqual({ engine1MDisabled: true });
    expect(engine1MOptions(projectDir, 'model-a', 'claude-opus-5-5')).toEqual({ engine1MDisabled: false });
    expect(engine1MOptions(projectDir, 'model-a')).toEqual({ engine1MDisabled: false });
    expect(engine1MOptions(projectDir, 'model-b', 'claude-sonnet-4-6')).toEqual({ engine1MDisabled: false });
    learnModel1MUnavailable(undefined, 'claude-opus-5-5');
    expect(isModel1MUnavailable(undefined, 'claude-opus-5-5')).toBe(false);
  });

  it('reads the unavailable_for_account code the SDK attaches', () => {
    expect(isUnavailableForAccountRefusal(Object.assign(new Error('Sonnet with 1M context is not available for your account'), { errorCode: 'unavailable_for_account' }))).toBe(true);
    expect(isUnavailableForAccountRefusal(Object.assign(new Error('x'), { errorCode: 'alias_1m_disabled' }))).toBe(false);
    expect(isUnavailableForAccountRefusal(new Error('not available for your account'))).toBe(false);
  });

  it('seeds the re-entry ring with 200K for the learned model only', async () => {
    const projectsDir = path.join(tmp, 'projects');
    const session = '88888888-2222-3333-4444-555555555555';
    const write = (model: string) => {
      fs.mkdirSync(path.join(projectsDir, 'model-project'), { recursive: true });
      fs.writeFileSync(path.join(projectsDir, 'model-project', `${session}.jsonl`), JSON.stringify({
        type: 'assistant',
        cwd: projectDir,
        message: { model, usage: { input_tokens: 150_000, output_tokens: 10 } },
      }) + '\n');
    };
    const service = new SessionService({ claudeProjectsDir: projectsDir });
    learnModel1MUnavailable(session, 'claude-opus-5-5[1m]');
    write('claude-opus-5-5');
    expect((await service.getLastContextUsage('model-project', session, projectDir))?.contextWindow).toBe(200_000);
    write('claude-opus-4-8');
    expect((await service.getLastContextUsage('model-project', session, projectDir))?.contextWindow).toBe(1_000_000);
  });
});
