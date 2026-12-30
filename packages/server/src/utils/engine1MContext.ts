/**
 * Whether the bundled Claude engine runs with 1M context turned off
 * (`CLAUDE_CODE_DISABLE_1M_CONTEXT`) — RU-01.1.2 v2 verify9 신규-A.
 *
 * With it on the engine rejects every `[1m]` alias on a model switch (`alias_1m_disabled`)
 * and caps every model at 200K, so the engine-boundary name rule must neither add the
 * suffix nor floor the context meter at 1M (`resolveEffectiveModel` / `effectiveModelIs1M`
 * take the answer as `engine1MDisabled`).
 *
 * Judged from the sources the engine reads the variable from: the environment it inherits
 * (this server's — both engines are spawned with `{ ...process.env }`) overlaid by the `env`
 * blocks of the settings it loads (user → project → local, the later one winning — the SDK
 * engine is given exactly these `settingSources`, the CLI engine loads them by default).
 * Project / local settings are read at `projectPath`, the root the engine starts in.
 *
 * Those files are not the whole of it — the engine also reads a policy tier (remote / MDM /
 * managed-settings.json + drop-ins / HKCU / WSL host) and, on POSIX, the local settings at the
 * canonical git root. Those are not mirrored here (owner answer 2026-11-06, RU-01.1.2 v2 verify12
 * 신규-A ②·③): the engine is the authority, so a session whose engine answers "1M is off" is
 * learned from that answer instead — a model switch refused with `alias_1m_disabled`
 * ({@link isEngine1MOffRefusal}), or a turn sent at 1M whose answering model reports a smaller
 * window ({@link engineRan1MOff}). Learned per session, in memory: after a restart the first such
 * answer teaches it again. The CLI engine has no answer channel of its own (its `--model` start
 * accepts `[1m]` silently and the transcript carries no window), so it only reads what the
 * session already learned.
 *
 * A full model id's `[1m]` form refused on a switch: with 1M off entirely the 0.3.357 engine
 * answers `alias_1m_disabled` like an alias (handled above; the 0.3.322 engine answered
 * `unavailable_for_account`, measured 2026-12-23). Otherwise the refusal is the code it also
 * uses for "not available for your account" (`unavailable_for_account`) — that model family's
 * 1M missing for the account, or the account unable to use the model at all (RU-01.1.2 v2
 * verify16 신규-A ②). The engine's acceptance of the bare id on the same engine is what tells
 * them apart from a model the account cannot use at all; it is learned per model
 * ({@link learnModel1MUnavailable}), since the answer says nothing about another family's 1M.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parse as parseJsonc } from 'jsonc-parser';
import { stripNative1MSuffix, type Engine1MOptions } from '@hammoc/shared';

const DISABLE_1M_ENV = 'CLAUDE_CODE_DISABLE_1M_CONTEXT';

/** The engine's env-flag reading: `1` / `true` / `yes` / `on`, case- and space-insensitive. */
function isTruthyEnvValue(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value !== 'string') return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** The settings file's `env` value for the flag; `undefined` when the file or key is absent. */
function settingsEnvValue(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    return undefined;
  }
  const parsed = parseJsonc(text) as { env?: Record<string, unknown> } | undefined;
  const env = parsed && typeof parsed === 'object' ? parsed.env : undefined;
  if (!env || typeof env !== 'object' || !(DISABLE_1M_ENV in env)) return undefined;
  return env[DISABLE_1M_ENV];
}

/** Sessions whose engine answered that 1M context is off for it (see the module comment). */
const sessionsAnswered1MOff = new Set<string>();

/** Record that `sessionId`'s engine answered "1M is off" — every later judgment for it says so. */
export function learnEngine1MDisabled(sessionId: string | undefined): void {
  if (sessionId) sessionsAnswered1MOff.add(sessionId);
}

/** Per session, the models (bare, lower-cased) whose `[1m]` form the engine refused while it took the bare id. */
const sessionModels1MUnavailable = new Map<string, Set<string>>();

const modelKey = (model: string) => stripNative1MSuffix(model).trim().toLowerCase();

/** Record that `sessionId`'s engine refused `model` at 1M but runs it bare (see the module comment). */
export function learnModel1MUnavailable(sessionId: string | undefined, model: string | undefined): void {
  if (!sessionId || !model) return;
  let models = sessionModels1MUnavailable.get(sessionId);
  if (!models) sessionModels1MUnavailable.set(sessionId, (models = new Set()));
  models.add(modelKey(model));
}

/** True when `sessionId`'s engine answered that `model` has no 1M form for it. */
export function isModel1MUnavailable(sessionId: string | undefined, model: string | undefined): boolean {
  if (!sessionId || !model) return false;
  return sessionModels1MUnavailable.get(sessionId)?.has(modelKey(model)) ?? false;
}

/**
 * True for the engine's refusal of a model switch as not available for the account
 * (`unavailable_for_account`) — for a `[1m]` id it may be the 1M form only (module comment).
 */
export function isUnavailableForAccountRefusal(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { errorCode?: unknown }).errorCode === 'unavailable_for_account';
}

/**
 * True for the engine's refusal of a model switch because 1M context is off for it. Read from the
 * code the SDK attaches to a failed control request (`errorCode` = the response's `error_code`),
 * not from the wording.
 */
export function isEngine1MOffRefusal(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { errorCode?: unknown }).errorCode === 'alias_1m_disabled';
}

/**
 * True when a turn Hammoc sent at 1M came back from a model running below it: the result's
 * window for the model that answered (its bare and `[1m]` usage keys) is known and under 1M.
 * The engine reports that window honestly (2.1.310, measured 2026-11-06: 1,000,000 with 1M on,
 * 200,000 with it off — for `[1m]` ids and natively-1M bare ones alike). Other models in the
 * table (title generation, an earlier model of the session) say nothing about this turn.
 */
export function engineRan1MOff(
  modelUsage: Record<string, { contextWindow?: number }> | undefined,
  answeredModel: string | undefined,
): boolean {
  if (!modelUsage || !answeredModel) return false;
  const windows = [answeredModel, `${answeredModel}[1m]`]
    .map((key) => modelUsage[key]?.contextWindow)
    .filter((w): w is number => typeof w === 'number' && w > 0);
  return windows.length > 0 && Math.max(...windows) < 1_000_000;
}

/** `sessionId`: the session the engine runs as — a learned engine answer for it wins. */
export function isEngine1MContextDisabled(projectPath?: string, sessionId?: string): boolean {
  if (sessionId && sessionsAnswered1MOff.has(sessionId)) return true;
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const settingsFiles = [path.join(configDir, 'settings.json')];
  if (projectPath) {
    settingsFiles.push(
      path.join(projectPath, '.claude', 'settings.json'),
      path.join(projectPath, '.claude', 'settings.local.json'),
    );
  }
  let value: unknown = process.env[DISABLE_1M_ENV];
  for (const file of settingsFiles) {
    const fromSettings = settingsEnvValue(file);
    if (fromSettings !== undefined) value = fromSettings;
  }
  return isTruthyEnvValue(value);
}

/**
 * The engine-boundary options for the 1M name rule, judged for `projectPath` and `sessionId` —
 * and, given `model`, for that model: one the session learned has no 1M form is judged like 1M off.
 */
export function engine1MOptions(projectPath?: string, sessionId?: string, model?: string): Engine1MOptions {
  return {
    engine1MDisabled: isModel1MUnavailable(sessionId, model) || isEngine1MContextDisabled(projectPath, sessionId),
  };
}
