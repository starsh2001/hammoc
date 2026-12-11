/**
 * The model the bundled Claude engine runs a turn at when Hammoc sends none — RU-03.3 v2
 * verify14 #33. Hammoc leaves `model` off a turn whose model chain (project override → global
 * default) is empty, and the engine then picks one itself. The screen needs that pick to draw
 * the effort bars before the first turn reports the model.
 *
 * Mirrors the engine's own order (measured 2026-11-18 on the pinned 0.3.322 engine in an
 * isolated home, reading the model of the turn's init message):
 *   1. `ANTHROPIC_MODEL` — the environment both engines inherit (this server's, spawned with
 *      `{ ...process.env }`) overlaid by the `env` blocks of the settings it loads
 *      (user → project → local, the later one winning; a settings value beats the inherited one).
 *   2. The settings files' `model` (user → project → local, the later one winning).
 *   3. `ANTHROPIC_DEFAULT_MODEL` — the same overlay as 1.
 * Nothing set = `undefined`: the pinned engine's own plan-based default (a Claude 5 model),
 * which the screen floors to.
 *
 * Not mirrored, as for 1M context (engine1MContext.ts — owner answer 2026-11-06): the policy tier
 * (server-managed / MDM / managed-settings.json / registry) and an organization's served default.
 * The engine is the authority there — the model it reports with the first turn wins over this
 * on the screen.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parse as parseJsonc } from 'jsonc-parser';

interface EngineSettingsFile {
  model?: unknown;
  env?: Record<string, unknown>;
}

function readSettings(file: string): EngineSettingsFile | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    return undefined;
  }
  const parsed = parseJsonc(text) as unknown;
  return parsed && typeof parsed === 'object' ? (parsed as EngineSettingsFile) : undefined;
}

/** A model name, or `undefined` for an empty value or the engine's own `default`. */
function modelName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  return name && name.toLowerCase() !== 'default' ? name : undefined;
}

/** `projectPath`: the root the engine starts in (its project / local settings live there). */
export function resolveEngineDefaultModel(projectPath?: string): string | undefined {
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const files = [path.join(configDir, 'settings.json')];
  if (projectPath) {
    files.push(
      path.join(projectPath, '.claude', 'settings.json'),
      path.join(projectPath, '.claude', 'settings.local.json'),
    );
  }
  const env: Record<string, unknown> = {
    ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL,
    ANTHROPIC_DEFAULT_MODEL: process.env.ANTHROPIC_DEFAULT_MODEL,
  };
  let settingsModel: unknown;
  for (const file of files) {
    const settings = readSettings(file);
    if (!settings) continue;
    if (settings.model !== undefined) settingsModel = settings.model;
    if (settings.env && typeof settings.env === 'object') {
      for (const key of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_MODEL']) {
        if (key in settings.env) env[key] = settings.env[key];
      }
    }
  }
  return modelName(env.ANTHROPIC_MODEL) ?? modelName(settingsModel) ?? modelName(env.ANTHROPIC_DEFAULT_MODEL);
}
