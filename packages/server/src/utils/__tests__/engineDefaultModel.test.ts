/**
 * RU-03.3 v2 verify14 #33 — the server reads the model the engine runs a turn at when Hammoc sends
 * none, in the engine's own order (measured 2026-11-18 on the 0.3.322 engine): `ANTHROPIC_MODEL`
 * (inherited env overlaid by the settings `env` blocks) → the settings `model` (user → project →
 * local, the later one winning) → `ANTHROPIC_DEFAULT_MODEL`. Nothing set = no answer.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveEngineDefaultModel } from '../engineDefaultModel.js';

const KEYS = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_MODEL'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let tmp: string;
let configDir: string;
let projectDir: string;

function writeSettings(file: string, settings: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings));
}
const userSettings = () => path.join(configDir, 'settings.json');
const projectSettings = () => path.join(projectDir, '.claude', 'settings.json');
const localSettings = () => path.join(projectDir, '.claude', 'settings.local.json');

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-default-model-'));
  configDir = path.join(tmp, 'config');
  projectDir = path.join(tmp, 'project');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = configDir;
  delete process.env.ANTHROPIC_MODEL;
  delete process.env.ANTHROPIC_DEFAULT_MODEL;
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('resolveEngineDefaultModel', () => {
  it('names nothing when neither the environment nor the settings do (the engine\'s own default)', () => {
    expect(resolveEngineDefaultModel(projectDir)).toBeUndefined();
  });

  it('reads ANTHROPIC_MODEL from the inherited environment', () => {
    process.env.ANTHROPIC_MODEL = 'claude-sonnet-4-5';
    expect(resolveEngineDefaultModel(projectDir)).toBe('claude-sonnet-4-5');
  });

  it('reads the settings `model`, the later file winning (user → project → local)', () => {
    writeSettings(userSettings(), { model: 'claude-haiku-4-5' });
    expect(resolveEngineDefaultModel(projectDir)).toBe('claude-haiku-4-5');
    writeSettings(projectSettings(), { model: 'claude-sonnet-4-5' });
    expect(resolveEngineDefaultModel(projectDir)).toBe('claude-sonnet-4-5');
    writeSettings(localSettings(), { model: 'claude-opus-4-6' });
    expect(resolveEngineDefaultModel(projectDir)).toBe('claude-opus-4-6');
  });

  it('ANTHROPIC_MODEL beats the settings `model`, and a settings `env` value beats the inherited one', () => {
    process.env.ANTHROPIC_MODEL = 'claude-sonnet-4-5';
    writeSettings(userSettings(), { model: 'claude-haiku-4-5' });
    expect(resolveEngineDefaultModel(projectDir)).toBe('claude-sonnet-4-5');
    writeSettings(projectSettings(), { env: { ANTHROPIC_MODEL: 'claude-opus-4-6' } });
    expect(resolveEngineDefaultModel(projectDir)).toBe('claude-opus-4-6');
  });

  it('ANTHROPIC_DEFAULT_MODEL counts only when no ANTHROPIC_MODEL or settings `model` names one', () => {
    process.env.ANTHROPIC_DEFAULT_MODEL = 'claude-sonnet-4-5';
    expect(resolveEngineDefaultModel(projectDir)).toBe('claude-sonnet-4-5');
    writeSettings(userSettings(), { model: 'claude-haiku-4-5' });
    expect(resolveEngineDefaultModel(projectDir)).toBe('claude-haiku-4-5');
  });

  it('reads ANTHROPIC_DEFAULT_MODEL from a settings `env` block too', () => {
    writeSettings(userSettings(), { env: { ANTHROPIC_DEFAULT_MODEL: 'claude-sonnet-4-5' } });
    expect(resolveEngineDefaultModel(projectDir)).toBe('claude-sonnet-4-5');
  });

  it('a later `model: "default"` puts the engine back on its own default', () => {
    writeSettings(userSettings(), { model: 'claude-haiku-4-5' });
    writeSettings(localSettings(), { model: 'default' });
    expect(resolveEngineDefaultModel(projectDir)).toBeUndefined();
  });

  it('reads the project files only when given the project root', () => {
    writeSettings(localSettings(), { model: 'claude-opus-4-6' });
    expect(resolveEngineDefaultModel()).toBeUndefined();
  });
});
