import { exec } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CodexStatusResponse,
  CodexModelsResponse,
  CodexModelEntry,
  CodexServiceTierOption,
  CodexRateLimitSnapshot,
  CodexRateLimitWindow,
  CodexUsageResponse,
  CodexResetCredits,
  CodexResetCreditsResponse,
  CodexResetCreditConsumeResponse,
} from '@hammoc/shared';
import { CodexAppServerClient } from './codexAppServerClient.js';
import { codexInstallService, MANAGED_CODEX_VERSION } from './codexInstallService.js';
import { createLogger } from '../utils/logger.js';
import { fileKeyedProbe, signatureOf } from '../utils/fileKeyedProbe.js';
import { codexHomeDir } from '../utils/codexHome.js';

const execAsync = promisify(exec);
const log = createLogger('codexCliService');

// Timeout setting (5 seconds — same budget as the Claude CLI probe)
const CODEX_TIMEOUT = 5000;
/** Longest a `codex login status` answer is reused with its files unchanged — the
 *  bound for a credential kept in the OS keyring, which no file reflects. Long
 *  enough to absorb the bursts (every consumer on a screen change or window focus,
 *  a codex send's pre-block), short enough that a terminal login shows promptly. */
const LOGIN_STATUS_MAX_AGE_MS = 15_000;

// The CLI's own home (CODEX_HOME, else ~/.codex) — resolved per call; every file below
// follows it (RU-08 v2 #3). Lives in a dependency-free module (RU-09.1.2 v2 #54).
export { codexHomeDir };

/** `<codex home>/auth.json` — the credential store the CLI owns (when it keeps a file
 *  at all — it can be the OS keyring). Read-only here: display identity, never
 *  refresh/rotate/delete. */
export function codexAuthJsonPath(): string {
  return path.join(codexHomeDir(), 'auth.json');
}

/**
 * `<codex home>/models_cache.json` — the CLI's remote-fetched, ACCOUNT-AWARE model
 * catalog (official docs: "The exact model list varies by account and rollout.
 * Check your local cache: ~/.codex/models_cache.json"). The CLI itself
 * refreshes it (300s TTL, ETag) whenever a codex process resolves models —
 * including the very `model/list` spawn this service makes. Read-only here.
 */
function codexModelsCachePath(): string {
  return path.join(codexHomeDir(), 'models_cache.json');
}

/** The OpenAI id_token namespace claim carrying `chatgpt_plan_type` (41.6 probe [observed]). */
const OPENAI_AUTH_CLAIM = 'https://api.openai.com/auth';

/**
 * ChatGPT backend endpoints backing the reset-credit surface. These are the
 * SAME endpoints the CLI's own `/usage` → "redeem/reset limit" flow drives;
 * Hammoc calls them directly because the app-server's
 * `account/rateLimits/read` carries usage windows only — the credit stock is
 * absent from that payload (2026-09-07 probe [observed]).
 *
 * Undocumented internal API: shapes can change without notice, so every read
 * is defensive and a parse miss degrades to a stated reason, never a throw.
 */
const CHATGPT_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const CHATGPT_RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
const CHATGPT_RESET_CREDIT_CONSUME_URL =
  'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume';

/** HTTP budget for the two credit calls (the app-server usage read costs ~2.6 s; these are plain HTTP). */
const CHATGPT_HTTP_TIMEOUT_MS = 10_000;

/**
 * Display-only identity parse of an auth.json document (Story 41.6 Task 2.2).
 *
 * Extracts `authMode` from `auth_mode` and, in ChatGPT mode, `account` from the
 * `tokens.id_token` JWT payload via base64url decode — NO signature verification
 * (display only) and NO token logging. `auth_mode:"apikey"` yields no `account`:
 * identity claims describe a ChatGPT account, and the UI's honesty note (API
 * credits, not subscription) is keyed off `authMode` alone.
 *
 * Defensive on every step: malformed JSON / missing tokens / malformed JWT ⇒
 * the affected fields are simply absent, never a thrown error.
 */
export function parseCodexIdentity(rawAuthJson: string): Pick<CodexStatusResponse, 'authMode' | 'account'> {
  const result: Pick<CodexStatusResponse, 'authMode' | 'account'> = {};
  let auth: unknown;
  try {
    auth = JSON.parse(rawAuthJson);
  } catch {
    return result;
  }
  if (!auth || typeof auth !== 'object') return result;
  const doc = auth as { auth_mode?: unknown; tokens?: { id_token?: unknown } };

  if (doc.auth_mode === 'chatgpt' || doc.auth_mode === 'apikey') {
    result.authMode = doc.auth_mode;
  }
  if (result.authMode === 'apikey') return result;

  const idToken = doc.tokens?.id_token;
  if (typeof idToken !== 'string') return result;
  try {
    const payloadPart = idToken.split('.')[1];
    if (!payloadPart) return result;
    const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf-8')) as {
      email?: unknown;
      [OPENAI_AUTH_CLAIM]?: { chatgpt_plan_type?: unknown };
    };
    const account: { email?: string; planType?: string } = {};
    if (typeof payload.email === 'string' && payload.email) account.email = payload.email;
    const planType = payload[OPENAI_AUTH_CLAIM]?.chatgpt_plan_type;
    if (typeof planType === 'string' && planType) account.planType = planType;
    if (account.email !== undefined || account.planType !== undefined) result.account = account;
  } catch {
    // Malformed JWT — identity fields stay absent (never log the token or payload)
  }
  return result;
}

// model/list cache TTL — the list changes only with CLI upgrades / account
// changes, so a spawn-per-request would be pure waste (Story 41.4 Task 3.4). The
// config model beside it is keyed on the config files instead (configModelCache).
const MODEL_LIST_TTL_MS = 10 * 60 * 1000;

/** What a model-less / level-less turn runs for one config scope (`config/read`). */
interface CodexConfigDefaults {
  model?: string;
  effort?: string;
  /** `windows.sandbox` (`unelevated` / `elevated`) — unset means Codex has no Windows sandbox to run. */
  windowsSandbox?: string;
  /** `config/read` failed — the fields above are unknown, not unset. */
  unread?: true;
}

/**
 * The Windows sandbox Hammoc names for a turn when the user's Codex config names none.
 * With no `windows.sandbox`, Codex on Windows runs a write sandbox as `readOnly` with no
 * warning ([observed] 0.164.0 and 0.177.4: `windowsSandbox/readiness` = `notConfigured`,
 * the thread echoes `readOnly`, writes fail). `unelevated` needs no administrator rights,
 * is what the engine's own `windowsSandbox/setupStart {mode:'unelevated'}` writes into
 * `config.toml`, and as a spawn override reads `ready` and runs `workspaceWrite` while
 * leaving `config.toml` alone ([observed] 0.177.4, throwaway CODEX_HOME).
 */
export const CODEX_WINDOWS_SANDBOX_OVERRIDE = 'windows.sandbox="unelevated"';

/** Every sub-agent source kind of `thread/list` (schema 0.164.0 ThreadSourceKind). */
const SUB_AGENT_SOURCE_KINDS = ['subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther'];
/** Pages of 100 read when looking for a thread's sub-agent threads in its working folder. */
const THREAD_LIST_MAX_PAGES = 50;

/**
 * Defensive wire→snapshot mapping shared by the REST live read and the
 * per-turn `account/rateLimits/updated` notification (Story 44.5 — the 44.5
 * probe [observed] both carry the SAME camelCase `rateLimits` object:
 * `{limitId, primary?, secondary?, credits, planType, …}`).
 *
 * Only the Codex bucket is displayed: other limit IDs (e.g. gpt-reserve's
 * base_model_inference) must not overwrite it. Missing IDs remain compatible
 * with legacy responses. Unknown fields are ignored; a window without a numeric
 * `usedPercent` is dropped (rateLimitProbeService.parseUsageResponse's defensive spirit);
 * either slot can be null on the wire (idle account: weekly-only primary).
 * Returns null when nothing usable is present.
 */
export function parseCodexRateLimits(raw: unknown): CodexRateLimitSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const doc = raw as { limitId?: unknown; primary?: unknown; secondary?: unknown; planType?: unknown };
  if (doc.limitId != null && doc.limitId !== 'codex') return null;
  const snapshot: CodexRateLimitSnapshot = {};
  const primary = parseCodexRateLimitWindow(doc.primary);
  if (primary) snapshot.primary = primary;
  const secondary = parseCodexRateLimitWindow(doc.secondary);
  if (secondary) snapshot.secondary = secondary;
  if (typeof doc.planType === 'string' && doc.planType) snapshot.planType = doc.planType;
  return Object.keys(snapshot).length > 0 ? snapshot : null;
}

/** One window slot: wire `windowDurationMins` → `windowMinutes` (44.5 probe [observed]). */
function parseCodexRateLimitWindow(raw: unknown): CodexRateLimitWindow | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const w = raw as { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown };
  if (typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) return undefined;
  const window: CodexRateLimitWindow = { usedPercent: w.usedPercent };
  if (typeof w.windowDurationMins === 'number' && Number.isFinite(w.windowDurationMins)) {
    window.windowMinutes = w.windowDurationMins;
  }
  if (typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt)) {
    window.resetsAt = w.resetsAt;
  }
  return window;
}

/**
 * Defensive `wham/usage` → reset-credit stock mapping (2026-09-07 probe
 * [observed]: `rate_limit_reset_credits:{available_count, applicable_available_count}`
 * alongside `rate_limit:{limit_reached}` and `plan_type`).
 *
 * The applicable count is advisory, not a redemption gate: users may reset
 * before reaching a usage limit. An unreadable count defaults to zero; only
 * the available stock gates a request, with eligibility decided upstream.
 * A missing credit block yields null rather than a fabricated zero stock.
 */
export function parseCodexResetCredits(raw: unknown): CodexResetCredits | null {
  if (!raw || typeof raw !== 'object') return null;
  const doc = raw as {
    rate_limit_reset_credits?: { available_count?: unknown; applicable_available_count?: unknown };
    rate_limit?: { limit_reached?: unknown };
    plan_type?: unknown;
  };
  const block = doc.rate_limit_reset_credits;
  if (!block || typeof block !== 'object') return null;
  if (typeof block.available_count !== 'number' || !Number.isFinite(block.available_count)) return null;

  const credits: CodexResetCredits = {
    availableCount: block.available_count,
    applicableCount:
      typeof block.applicable_available_count === 'number' &&
      Number.isFinite(block.applicable_available_count)
        ? block.applicable_available_count
        : 0,
    limitReached: doc.rate_limit?.limit_reached === true,
  };
  if (typeof doc.plan_type === 'string' && doc.plan_type) credits.planType = doc.plan_type;
  return credits;
}

// Resolve a known-good shell on Windows (full path, works from any parent shell)
function getWin32Shell(): string {
  if (process.env.COMSPEC) return process.env.COMSPEC;
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return path.join(systemRoot, 'System32', 'cmd.exe');
}

/** Transport surface listModels drives (subset of CodexAppServerClient) — DI seam for tests. */
export type CodexModelListClient = Pick<CodexAppServerClient, 'start' | 'request' | 'shutdown'>;

/** DI hooks — production default spawns the real app-server transport. */
export interface CodexCliServiceDeps {
  appServerClientFactory?: (opts: { binaryPath: string; cwd: string }) => CodexModelListClient;
}

/**
 * What `deleteThreads` did: deleted, or kept because another thread still reads its history — a
 * fork (RU-09.1.2 v2 #44) or an attached side chat.
 */
export interface CodexThreadDeleteResult {
  deleted: Set<string>;
  stillReferenced: Set<string>;
}

/**
 * The engine's refusal to delete a thread another thread still depends on: a fork's history points
 * into it [observed 0.164.0: -32600 `forked history still references it`], or an attached side chat
 * (the Codex app's `attachToSource`, hidden from the default `thread/list`) hangs off it [0.177.4
 * binary: `cannot delete thread while attached thread (…) exists; delete the attached thread first`].
 */
function isStillReferencedRefusal(err: unknown): boolean {
  return err instanceof Error && /forked history still references|delete the attached thread first/i.test(err.message);
}

/**
 * Availability probe for the OpenAI Codex CLI (Epic 41, Story 41.3).
 *
 * Mirrors CliService's structure: resolve the `codex` binary, then probe
 * `codex --version` (installed + version) and `codex login status`
 * (authenticated). This service is the SINGLE binary-resolution point — the
 * Codex adapter's spawn must take the path from here, not re-implement
 * resolution.
 *
 * Story BS-41: the binary is the Hammoc-managed copy of the pinned version
 * (`~/.hammoc/bin/codex/<version>/`, installed by codexInstallService) and
 * nothing else — a `codex` on PATH or in the npm global prefix is never looked
 * at, so the version that runs is the version Hammoc was verified against.
 */
export class CodexCliService {
  private readonly appServerClientFactory: (opts: { binaryPath: string; cwd: string }) => CodexModelListClient;

  constructor(deps: CodexCliServiceDeps = {}) {
    this.appServerClientFactory = deps.appServerClientFactory ?? ((opts) => new CodexAppServerClient(opts));
  }

  /**
   * Absolute path of the managed `codex` executable, or null when the pinned
   * copy is not installed (or still installing — the executable only appears
   * through the install's final rename). Uncached: an existence check is cheap,
   * and an install must show up on the very next call.
   */
  resolveCodexPath(): string | null {
    return codexInstallService.installedPath();
  }

  /**
   * Probe `codex --version`.
   * @returns version string (e.g. "codex-cli 0.107.0") or null when not installed / probe fails
   */
  async checkVersion(): Promise<string | null> {
    if (!this.resolveCodexPath()) return null;
    return (await this.versionProbe()) ?? null;
  }

  /**
   * Probe `codex login status`. Judged by exit code, as the upstream contract
   * says (codex-upstream-contract.md: machine truth = exit code): exit 0 ⇒ true,
   * whatever the line on stderr — observed on 0.164.0: "Logged in using ChatGPT"
   * (ChatGPT) and "API key configured - sk-***" + "Authentication is checked when
   * you send a request." (API key). Exit 1 with "Not logged in" ⇒ false. A
   * timeout, spawn failure or other exit is not a definite answer ⇒ false, not kept.
   */
  async checkAuthentication(): Promise<boolean> {
    if (!this.resolveCodexPath()) return false;
    return (await this.loginProbe()) ?? false;
  }

  /**
   * The file whose change can change what the codex binary answers: the managed
   * executable itself (an install or a version bump replaces it). Keys for
   * fileKeyedProbe.
   */
  private binaryFiles(): string[] {
    const codexPath = this.resolveCodexPath();
    return codexPath ? [codexPath] : [];
  }

  /**
   * `codex --version` / `codex login status`, each a node process start, reused
   * while the binary — and for the login, auth.json and config.toml — is unchanged
   * (fileKeyedProbe). They answered every status request (every screen change and
   * window focus, per consumer) and every codex send's availability pre-block. An
   * install, update, login or logout changes those files and re-probes on the next
   * call; only definite answers are kept, and a login answer for at most
   * LOGIN_STATUS_MAX_AGE_MS.
   */
  private readonly versionProbe = fileKeyedProbe(
    () => this.binaryFiles(),
    async () => {
      const codexPath = this.resolveCodexPath();
      if (!codexPath) return undefined;
      try {
        const shell = process.platform === 'win32' ? getWin32Shell() : undefined;
        const { stdout } = await execAsync(`"${codexPath}" --version`, {
          timeout: CODEX_TIMEOUT,
          ...(shell && { shell }),
        });
        return stdout.trim().split(/\r?\n/)[0] || undefined;
      } catch {
        // Not a definite answer (timeout, spawn failure) — not kept, probed again next call.
        return undefined;
      }
    },
  );

  /**
   * Drop the kept login answer — for flows that just changed the login and must
   * read the truth (in-app login completion, logout verification).
   */
  forgetLoginStatus(): void {
    this.loginProbe.forget();
  }

  // Keyed on auth.json + config.toml (the file-backed default store answers at once),
  // and never older than LOGIN_STATUS_MAX_AGE_MS: the store can be the OS keyring,
  // chosen by layers Hammoc does not read, where a login leaves every file untouched.
  private readonly loginProbe = fileKeyedProbe(
    () => [...this.binaryFiles(), codexAuthJsonPath(), path.join(codexHomeDir(), 'config.toml')],
    async () => {
      const codexPath = this.resolveCodexPath();
      if (!codexPath) return undefined;
      let output: string;
      try {
        const shell = process.platform === 'win32' ? getWin32Shell() : undefined;
        const { stdout, stderr } = await execAsync(`"${codexPath}" login status`, {
          timeout: CODEX_TIMEOUT,
          ...(shell && { shell }),
        });
        output = `${stdout}\n${stderr}`;
      } catch (error) {
        // codex exits 1 when not logged in — that output is a definite answer. A
        // timeout, spawn failure or anything else is not: false for now, not kept.
        const e = error as { stdout?: string; stderr?: string; killed?: boolean };
        return !e.killed && /not logged in/i.test(`${e.stdout ?? ''}\n${e.stderr ?? ''}`) ? false : undefined;
      }
      // Exit 0 is the login (codex-upstream-contract.md: machine truth = exit code).
      // The human-readable line differs per auth mode and version — 0.164.0 prints
      // "Logged in using ChatGPT" or, for an API key, "API key configured - …" — so
      // only an explicit "not logged in" overrides it, never a missing success phrase.
      return !/not logged in/i.test(output);
    },
    { maxAgeMs: LOGIN_STATUS_MAX_AGE_MS },
  );

  // ---- model/list (Story 41.4 Task 3.4) ----------------------------------

  // The catalog is account-level — one cache, entries with the catalog's own
  // `isDefault`; the config-model anchor is applied per response (composeModelList).
  private modelListCache: {
    models: CodexModelEntry[];
    hiddenModels: CodexModelEntry[];
    fetchedAt: number;
  } | null = null;
  // The config `model` is per project (RU-08 v2 verify23 new-A): Codex layers a trusted
  // project's `.codex/config.toml` over the home config, and the engine opens the thread
  // with the project folder as `cwd`. Keyed by project dir ('' = home scope).
  // Kept while the config files Codex layers for that scope are unchanged, not for the
  // catalog TTL (RU-08 v2 verify34 new-A): a person edits `model` at any time and a
  // model-less turn reads it live, so a timed copy shows a default the turn won't run.
  private configModelCache = new Map<string, { config: CodexConfigDefaults; signature: string }>();
  private modelListInFlight = new Map<string, Promise<CodexModelsResponse>>();

  /**
   * Codex model catalog via a short-lived `codex app-server`
   * (initialize → `model/list` → shutdown), cached in-process with a TTL.
   *
   * Live-measured (41.4 UI-premise probe + 2026-07-16 follow-up): the raw
   * response merges the bundled static catalog with the account-aware remote
   * list, so on ChatGPT auth it is cross-filtered against
   * `models_cache.json` (see filterToAccountModels) — account-rejected
   * bundled leftovers (e.g. `gpt-5.3-codex`) no longer reach the selector.
   * The config-default path (model omitted) can still hit an account
   * rejection at turn time — that stays surfaced by the engine's error path
   * (+ the codexModelRejectedHint).
   * Failure ⇒ graceful `{models: [], error}` (HTTP 200 at the endpoint —
   * client falls back to the default-only option).
   *
   * `projectDir` (RU-08 v2 verify23 new-A): the config model — and the default
   * mark anchored to it — is read for that project (`config/read {cwd}`), the
   * scope the engine opens the conversation's thread in; omitted ⇒ the home
   * config (screens with no conversation project).
   */
  async listModels(projectDir?: string): Promise<CodexModelsResponse> {
    const key = projectDir ?? '';
    const catalog = this.freshCatalog();
    const config = this.configModelCache.get(key);
    // Taken BEFORE any read, so a file changed while the config is being read fails the
    // next comparison and is read again.
    const signature = await signatureOf(this.configFiles(projectDir));
    if (catalog && config && config.signature === signature) {
      return this.composeModelList(catalog, config.config);
    }
    const inFlight = this.modelListInFlight.get(key);
    if (inFlight) return inFlight;

    const fetch = this.fetchModelList(signature, projectDir).finally(() => {
      this.modelListInFlight.delete(key);
    });
    this.modelListInFlight.set(key, fetch);
    return fetch;
  }

  private freshCatalog(): { models: CodexModelEntry[]; hiddenModels: CodexModelEntry[] } | null {
    return this.modelListCache && Date.now() - this.modelListCache.fetchedAt < MODEL_LIST_TTL_MS
      ? this.modelListCache
      : null;
  }

  /**
   * The config files Codex layers for a scope: the user `config.toml` in CODEX_HOME and,
   * for a project, the `.codex/config.toml` of the project folder and of every folder
   * above it (Codex layers each one from the project root down — the root is found by
   * markers Hammoc does not read, so every ancestor is signed; a missing file signs as
   * absent, so creating one counts as a change).
   */
  private configFiles(projectDir?: string): string[] {
    const files = [path.join(codexHomeDir(), 'config.toml')];
    if (!projectDir) return files;
    for (let dir = path.resolve(projectDir); ; ) {
      files.push(path.join(dir, '.codex', 'config.toml'));
      const parent = path.dirname(dir);
      if (parent === dir) return files;
      dir = parent;
    }
  }

  /**
   * One config scope's response. model/list's own isDefault marks OpenAI's recommended
   * model, NOT the user's config `model` that a model-less turn actually runs [observed
   * 0.159.3: isDefault=gpt-6.1-sol while config.toml model=gpt-6-astra]. Re-anchor the
   * flag to the effective config value; config unreadable or `model` unset ⇒ keep the
   * catalog flag (Codex then runs that one). The config model also rides along on its
   * own (RU-08 v2 #32): one outside the catalog (a custom provider's) anchors no entry,
   * so the flag alone can't tell the selector which model a model-less first turn runs.
   * The config level rides along the same way (RU-08 v2 #48): a level-less turn runs it.
   */
  private composeModelList(
    catalog: { models: CodexModelEntry[]; hiddenModels: CodexModelEntry[] },
    config: CodexConfigDefaults,
  ): CodexModelsResponse {
    const configEffort = config.effort ? { configEffort: config.effort } : {};
    const configModel = config.model;
    if (!configModel) return { models: catalog.models, hiddenModels: catalog.hiddenModels, ...configEffort };
    const anchor = (list: CodexModelEntry[]) =>
      list.map(({ isDefault: _catalogDefault, ...m }) => (m.id === configModel ? { ...m, isDefault: true } : m));
    return { models: anchor(catalog.models), hiddenModels: anchor(catalog.hiddenModels), configModel, ...configEffort };
  }

  private async fetchModelList(configSignature: string, projectDir?: string): Promise<CodexModelsResponse> {
    const binaryPath = this.resolveCodexPath();
    if (!binaryPath) {
      return { models: [], error: 'Codex CLI binary not found.' };
    }
    // model/list is account/CLI-level, not project-level — any stable cwd works; the
    // config read takes the project scope through its own `cwd` param.
    const client = this.appServerClientFactory({ binaryPath, cwd: os.homedir() });
    try {
      await client.start();
      const catalog = this.freshCatalog() ?? (await this.fetchCatalog(client));
      const config = await this.readConfigDefaults(client, projectDir);
      this.configModelCache.set(projectDir ?? '', { config, signature: configSignature });
      return this.composeModelList(catalog, config);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Codex model list fetch failed.';
      log.warn('Codex model/list failed:', message);
      return { models: [], error: message };
    } finally {
      await client.shutdown().catch(() => {
        /* best-effort teardown */
      });
    }
  }

  /** `model/list` → the account-filtered catalog, stored in the TTL cache. Throws on failure. */
  private async fetchCatalog(
    client: CodexModelListClient,
  ): Promise<{ models: CodexModelEntry[]; hiddenModels: CodexModelEntry[] }> {
    // Hidden models included (RU-08 v2 verify20 new-A): a config `model` may name one, and
    // the engine judges a turn's tier against the catalog WITH hidden models — the selector
    // must resolve the running model against the same set, or it reads a hidden model as
    // "outside the catalog" and clears a tier the engine applies.
    const result = (await client.request('model/list', { includeHidden: true })) as {
      data?: Array<{
        id?: string;
        model?: string;
        displayName?: string;
        description?: string;
        hidden?: boolean;
        isDefault?: boolean;
        // BS-13 [observed] 0.144.5: ReasoningEffortOption[] objects, open vocabulary
        supportedReasoningEfforts?: Array<{ reasoningEffort?: unknown; description?: unknown }>;
        defaultReasoningEffort?: unknown;
        // BS-31 [observed] 0.159.3: {id,name,description}[]; the deprecated
        // `additionalSpeedTiers` is ignored (its `fast` alias is dropped upstream)
        serviceTiers?: Array<{ id?: unknown; name?: unknown; description?: unknown }>;
      }>;
    };
    const rows = (result.data ?? []).filter((m) => typeof (m.id ?? m.model) === 'string');
    const project = (m: (typeof rows)[number]): CodexModelEntry => {
      // Level strings projected in catalog order; entries without level
      // data (older CLIs) omit the fields entirely.
      const efforts = Array.isArray(m.supportedReasoningEfforts)
        ? m.supportedReasoningEfforts
            .map((o) => o?.reasoningEffort)
            .filter((e): e is string => typeof e === 'string' && e.length > 0)
        : [];
      // Same projection rule for speed tiers: catalog order, malformed rows
      // dropped, field omitted when the model advertises none.
      const tiers: CodexServiceTierOption[] = Array.isArray(m.serviceTiers)
        ? m.serviceTiers.flatMap((t) =>
            typeof t?.id === 'string' && t.id && typeof t.name === 'string' && t.name
              ? [{
                  id: t.id,
                  name: t.name,
                  ...(typeof t.description === 'string' && t.description ? { description: t.description } : {}),
                }]
              : [],
          )
        : [];
      return {
        id: (m.id ?? m.model) as string,
        displayName: m.displayName || ((m.id ?? m.model) as string),
        ...(m.description ? { description: m.description } : {}),
        ...(m.isDefault ? { isDefault: true } : {}),
        ...(efforts.length > 0 ? { supportedReasoningEfforts: efforts } : {}),
        ...(typeof m.defaultReasoningEffort === 'string' && m.defaultReasoningEffort
          ? { defaultReasoningEffort: m.defaultReasoningEffort }
          : {}),
        ...(tiers.length > 0 ? { serviceTiers: tiers } : {}),
      };
    };
    // Each list filtered on its own so the visible list keeps its fail-open rule unchanged.
    // The catalog's own isDefault is kept here; composeModelList re-anchors it per scope.
    const models = this.filterToAccountModels(rows.filter((m) => m.hidden !== true).map(project));
    const hiddenModels = this.filterToAccountModels(rows.filter((m) => m.hidden === true).map(project));
    this.modelListCache = { models, hiddenModels, fetchedAt: Date.now() };
    log.info(`Codex model/list fetched: ${models.length} models (+${hiddenModels.length} hidden)`);
    return { models, hiddenModels };
  }

  /**
   * Effective config `model` and `model_reasoning_effort` via `config/read` — for
   * `projectDir` when given (Codex layers a trusted project's config over the home one, as
   * `thread/start {cwd}` does), else the home config. Best-effort — any failure ⇒ empty.
   */
  private async readConfigDefaults(client: CodexModelListClient, projectDir?: string): Promise<CodexConfigDefaults> {
    try {
      const result = (await client.request('config/read', projectDir ? { cwd: projectDir } : {})) as
        | { config?: { model?: unknown; model_reasoning_effort?: unknown; windows?: { sandbox?: unknown } | null } }
        | undefined;
      const model = result?.config?.model;
      const effort = result?.config?.model_reasoning_effort;
      const windowsSandbox = result?.config?.windows?.sandbox;
      return {
        ...(typeof model === 'string' && model ? { model } : {}),
        ...(typeof effort === 'string' && effort ? { effort } : {}),
        ...(typeof windowsSandbox === 'string' && windowsSandbox ? { windowsSandbox } : {}),
      };
    } catch (error) {
      log.debug('Codex config/read failed:', error instanceof Error ? error.message : error);
      return { unread: true };
    }
  }

  /**
   * The spawn override that gives a turn in `projectDir` a Windows sandbox — only when the
   * effective config (home + project layers, `config/read {cwd}`) names none, so a user's own
   * `elevated` (or `unelevated`) choice is never overridden. Undefined when one is named, or
   * when the config could not be read (no guess over a choice Hammoc cannot see). Shares the
   * config-file-signed cache with the model list, so a warm selector costs no extra process.
   */
  async windowsSandboxOverride(projectDir?: string): Promise<string | undefined> {
    const key = projectDir ?? '';
    const signature = await signatureOf(this.configFiles(projectDir));
    let config = this.configModelCache.get(key);
    if (!config || config.signature !== signature || config.config.unread) {
      const binaryPath = this.resolveCodexPath();
      if (!binaryPath) return undefined;
      const client = this.appServerClientFactory({ binaryPath, cwd: os.homedir() });
      try {
        await client.start();
        config = { config: await this.readConfigDefaults(client, projectDir), signature };
        if (!config.config.unread) this.configModelCache.set(key, config);
      } catch (error) {
        log.debug('Codex config read for the Windows sandbox failed:', error instanceof Error ? error.message : error);
        return undefined;
      } finally {
        await client.shutdown().catch(() => {
          /* best-effort teardown */
        });
      }
    }
    return config.config.unread || config.config.windowsSandbox ? undefined : CODEX_WINDOWS_SANDBOX_OVERRIDE;
  }

  // ---- account/rateLimits/read — live usage (Story 44.5 Task 2.2) --------

  private rateLimitsInFlight: Promise<CodexUsageResponse> | null = null;
  private rateLimitsBroadcast: ((snapshot: CodexRateLimitSnapshot) => void) | null = null;

  /**
   * Live Codex usage/rate-limit read via a short-lived `codex app-server`
   * (initialize → `account/rateLimits/read` → shutdown; cwd = home — the
   * query is account-level, not project-level; ~2.6 s full cycle [observed]).
   *
   * LIVE-ONLY by design (AC3 / SM Decision 2): NO TTL cache and NO stored
   * snapshot — unlike listModels' modelListCache, usage has no background
   * refresher here, so any server-side memory could serve unboundedly stale
   * values. In-flight dedup only: concurrent callers share the SAME live
   * read (that is sharing a query, not serving a cache).
   *
   * Pre-checks answer WITHOUT spawning an app-server: unresolved binary →
   * 'cli-missing'; no auth.json and `codex login status` says logged out →
   * 'not-authenticated' (a keyring login keeps no file). Spawn/RPC/parse
   * failure → 'probe-failed' (+ message). Always a graceful shape — the
   * endpoint stays HTTP 200 and the client localizes the reason enum.
   */
  async readRateLimits(): Promise<CodexUsageResponse> {
    if (this.rateLimitsInFlight) return this.rateLimitsInFlight;
    this.rateLimitsInFlight = this.fetchRateLimits().finally(() => {
      this.rateLimitsInFlight = null;
    });
    return this.rateLimitsInFlight;
  }

  private async fetchRateLimits(): Promise<CodexUsageResponse> {
    const binaryPath = this.resolveCodexPath();
    if (!binaryPath) return { unavailableReason: 'cli-missing' };
    // auth.json present → logged in (the file-backed store). Absent is NOT proof of
    // logged-out: the store can be the OS keyring, which leaves no file — ask the
    // CLI then (RU-08 v2 #6).
    if (!fs.existsSync(codexAuthJsonPath()) && !(await this.checkAuthentication())) {
      return { unavailableReason: 'not-authenticated' };
    }

    const client = this.appServerClientFactory({ binaryPath, cwd: os.homedir() });
    try {
      await client.start();
      const result = (await client.request('account/rateLimits/read', {})) as {
        rateLimits?: unknown;
        rateLimitsByLimitId?: Record<string, unknown> | null;
      };
      // The single snapshot can describe a different bucket; prefer the indexed Codex value.
      const snapshot = parseCodexRateLimits(result?.rateLimitsByLimitId?.codex ?? result?.rateLimits);
      if (!snapshot) {
        return { unavailableReason: 'probe-failed', errorMessage: 'Unrecognized rateLimits response shape.' };
      }
      return { rateLimits: snapshot };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Codex usage read failed.';
      log.warn('Codex account/rateLimits/read failed:', message);
      return { unavailableReason: 'probe-failed', errorMessage: message };
    } finally {
      await client.shutdown().catch(() => {
        /* best-effort teardown */
      });
    }
  }

  /**
   * Delete threads from the engine's own store through a short-lived `codex app-server`
   * (RU-09.1.2 v2 #43). `thread/delete` removes the thread's rollout and its state rows
   * (thread row with first prompt and title, read receipt, auto-review feedback, history
   * rows) — it needs no loaded thread — but not the sub-agent threads the engine made for it
   * (auto-review threads, spawned agents): those are found by their parent and deleted first
   * [observed 0.164.0, isolated CODEX_HOME + scripted model]. Resolves with the ids whose own
   * delete succeeded; a failure is logged and leaves that id out (the caller falls back).
   *
   * A thread a fork still reads its history from is refused (`forked history still references
   * it` — a fork's rollout holds only a cut into its source's, so the source is the fork's
   * earlier conversation). Those ids come back in `stillReferenced`, apart from the failures:
   * the caller must keep them, and they delete once the last fork referencing them is gone
   * (RU-09.1.2 v2 #44 — observed 0.164.0, a fresh app-server, a fork of a fork included). A
   * thread with an attached side chat (0.177.4) is refused the same way and kept the same way —
   * the fallback must not unlink the rollout the side chat still reads.
   */
  async deleteThreads(threadIds: readonly string[]): Promise<CodexThreadDeleteResult> {
    const deleted = new Set<string>();
    const stillReferenced = new Set<string>();
    if (threadIds.length === 0) return { deleted, stillReferenced };
    const binaryPath = this.resolveCodexPath();
    if (!binaryPath) return { deleted, stillReferenced };
    const client = this.appServerClientFactory({ binaryPath, cwd: os.homedir() });
    try {
      await client.start();
      for (const threadId of threadIds) {
        try {
          const children = await this.findSubAgentThreads(client, threadId).catch((err) => {
            log.warn(`Codex sub-agent threads of ${threadId} not found: ${err instanceof Error ? err.message : String(err)}`);
            return [];
          });
          for (const child of children) {
            await client.request('thread/delete', { threadId: child }).catch((err) => {
              log.warn(`Codex thread/delete failed for sub-agent thread ${child} of ${threadId}: ${err instanceof Error ? err.message : String(err)}`);
            });
          }
          await client.request('thread/delete', { threadId });
          deleted.add(threadId);
        } catch (err) {
          if (isStillReferencedRefusal(err)) {
            stillReferenced.add(threadId);
            log.info(`Codex thread ${threadId} kept: another thread still reads its history`);
            continue;
          }
          log.warn(`Codex thread/delete failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      log.warn(`Codex app-server unavailable for thread delete: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      await client.shutdown().catch(() => {
        /* best-effort teardown */
      });
    }
    return { deleted, stillReferenced };
  }

  /**
   * The sub-agent threads under `threadId`, deepest first. They share the parent's working
   * folder, so the listing is narrowed to it; `parentThreadId` is filled only when the list
   * reads the rollouts (not with `useStateDbOnly` [observed 0.164.0]).
   */
  private async findSubAgentThreads(client: CodexModelListClient, threadId: string): Promise<string[]> {
    const read = (await client.request('thread/read', { threadId })) as { thread?: { cwd?: unknown } } | null;
    const cwd = read?.thread?.cwd;
    if (typeof cwd !== 'string' || !cwd) return [];
    const childrenOf = new Map<string, string[]>();
    let cursor: string | undefined;
    for (let page = 0; page < THREAD_LIST_MAX_PAGES; page++) {
      const list = (await client.request('thread/list', {
        sourceKinds: SUB_AGENT_SOURCE_KINDS,
        cwd,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      })) as { data?: Array<{ id?: unknown; parentThreadId?: unknown }>; nextCursor?: unknown } | null;
      for (const t of list?.data ?? []) {
        if (typeof t?.id !== 'string' || typeof t.parentThreadId !== 'string') continue;
        childrenOf.set(t.parentThreadId, [...(childrenOf.get(t.parentThreadId) ?? []), t.id]);
      }
      if (typeof list?.nextCursor !== 'string' || !list.nextCursor) break;
      cursor = list.nextCursor;
    }
    const found: string[] = [];
    const seen = new Set([threadId]);
    const queue = [threadId];
    while (queue.length > 0) {
      for (const child of childrenOf.get(queue.shift()!) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        found.push(child);
        queue.push(child);
      }
    }
    return found.reverse();
  }

  /**
   * Register the socket emit for turn-driven usage pushes (websocket init —
   * mirrors rateLimitProbeService's broadcastFn registration; Story 44.5
   * Task 3.2).
   */
  setRateLimitsBroadcast(fn: (snapshot: CodexRateLimitSnapshot) => void): void {
    this.rateLimitsBroadcast = fn;
  }

  /**
   * Pass-through broadcast of a turn's `account/rateLimits/updated` payload
   * (called by codexChatEngine — the engine maps params defensively and stays
   * IO-free). MEMORYLESS by design (SM Decision 2): the snapshot is emitted
   * and dropped — the server never stores it (REST stays always-live; no
   * connect-time replay either, since with no refresher a stored snapshot
   * could grow unboundedly stale).
   */
  noteRateLimitsUpdate(snapshot: CodexRateLimitSnapshot, turnAccountId?: string | null): void {
    // SR-A v2 #20: a turn that started before a login to another account (or a logout) keeps
    // running on the previous account and pushes THAT account's usage. Clients store a push as
    // the current account's, with no refresher to correct it, so it is dropped here unless the
    // turn's account is still the signed-in one.
    if (turnAccountId !== undefined && turnAccountId !== this.currentAccountId()) {
      log.debug('Dropping a usage push from a turn of a no-longer-signed-in Codex account');
      return;
    }
    this.rateLimitsBroadcast?.(snapshot);
  }

  /**
   * The ChatGPT account the Codex credential on disk belongs to (`auth.json` → tokens.account_id),
   * or null — signed out, API-key mode, or unreadable. Read fresh: logins replace the file.
   */
  currentAccountId(): string | null {
    try {
      const doc = JSON.parse(fs.readFileSync(codexAuthJsonPath(), 'utf-8')) as { tokens?: { account_id?: unknown } };
      const id = doc?.tokens?.account_id;
      return typeof id === 'string' && id ? id : null;
    } catch {
      return null;
    }
  }

  // ---- rate-limit reset credits (ChatGPT backend, direct HTTP) ------------

  /**
   * Credentials for the credit calls, read fresh off disk EVERY time.
   * Token refresh belongs to the CLI, so a cached copy here would go stale
   * exactly when it matters; an expired bearer surfaces as 401 and is reported
   * as 'not-authenticated' so the UI can point at re-login. Never logged.
   */
  private readResetCreditAuth():
    | { accessToken: string; accountId: string }
    | { reason: 'not-authenticated' | 'apikey-mode' } {
    let doc: { auth_mode?: unknown; tokens?: { access_token?: unknown; account_id?: unknown } };
    try {
      if (!fs.existsSync(codexAuthJsonPath())) return { reason: 'not-authenticated' };
      doc = JSON.parse(fs.readFileSync(codexAuthJsonPath(), 'utf-8'));
    } catch {
      return { reason: 'not-authenticated' };
    }
    // API-key billing draws on API credits, not the ChatGPT subscription — there
    // is no subscription window for a reset credit to act on.
    if (doc?.auth_mode === 'apikey') return { reason: 'apikey-mode' };
    const accessToken = doc?.tokens?.access_token;
    const accountId = doc?.tokens?.account_id;
    if (typeof accessToken !== 'string' || !accessToken) return { reason: 'not-authenticated' };
    if (typeof accountId !== 'string' || !accountId) return { reason: 'not-authenticated' };
    return { accessToken, accountId };
  }

  /** One authenticated ChatGPT-backend call; transport/HTTP failures come back as data, never thrown. */
  private async chatgptFetch(
    url: string,
    auth: { accessToken: string; accountId: string },
    init?: { method: string; body: string }
  ): Promise<{ ok: true; json: unknown } | { ok: false; status: number; message: string }> {
    try {
      const res = await fetch(url, {
        method: init?.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          'ChatGPT-Account-ID': auth.accountId,
          ...(init ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(init ? { body: init.body } : {}),
        signal: AbortSignal.timeout(CHATGPT_HTTP_TIMEOUT_MS),
      });
      if (!res.ok) return { ok: false, status: res.status, message: `HTTP ${res.status}` };
      return { ok: true, json: await res.json() };
    } catch (error) {
      // Network error / timeout — status 0 marks "never reached the server".
      return { ok: false, status: 0, message: error instanceof Error ? error.message : 'request failed' };
    }
  }

  /**
   * Live reset-credit stock read. Like the usage read this is LIVE-ONLY (no
   * TTL cache): the stock is a spendable balance, and a stale count is exactly
   * the wrong thing to render next to a spend button.
   */
  async readResetCredits(): Promise<CodexResetCreditsResponse> {
    const auth = this.readResetCreditAuth();
    if ('reason' in auth) return { unavailableReason: auth.reason };

    const res = await this.chatgptFetch(CHATGPT_USAGE_URL, auth);
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) return { unavailableReason: 'not-authenticated' };
      log.warn('Codex reset-credit read failed:', res.message);
      return { unavailableReason: 'probe-failed', errorMessage: res.message };
    }
    const credits = parseCodexResetCredits(res.json);
    if (!credits) {
      return { unavailableReason: 'probe-failed', errorMessage: 'Unrecognized usage response shape.' };
    }
    // Details are display-only: their failure must not replace the live usage gate.
    const details = await this.chatgptFetch(CHATGPT_RESET_CREDITS_URL, auth);
    if (details.ok && details.json && typeof details.json === 'object') {
      const rows = (details.json as { credits?: unknown }).credits;
      if (Array.isArray(rows)) {
        credits.items = rows.flatMap((row: unknown) => {
          if (!row || typeof row !== 'object') return [];
          const item = row as { id?: unknown; status?: unknown; expires_at?: unknown };
          if (item.status !== 'available' || typeof item.id !== 'string' || !item.id) return [];
          const expiresAt = typeof item.expires_at === 'string'
            && Number.isFinite(Date.parse(item.expires_at))
            ? new Date(item.expires_at).toISOString() : undefined;
          return [{ id: item.id, ...(expiresAt ? { expiresAt } : {}) }];
        }).sort((a, b) => (a.expiresAt ? Date.parse(a.expiresAt) : Infinity)
          - (b.expiresAt ? Date.parse(b.expiresAt) : Infinity));
      }
    }
    return { credits };
  }

  /**
   * Spend one reset credit — irreversible, so it is bracketed by two live reads.
   *
   * BEFORE: stock is re-read server-side. Users may request a reset before
   * reaching a limit; upstream decides whether a usage window can be reset.
   *
   * AFTER: success is decided by re-reading, not by the 2xx. Upstream
   * codex#34865 reports consume calls that answer "applied" while the cap stays
   * in place; when that happens the credit may already be gone, so the fresh
   * stock is returned with the failure so the UI can state what it actually
   * cost.
   *
   * `expectedAvailable`: the stock the caller confirmed — a spend whose BEFORE
   * read shows another stock is refused ('stock-changed'). Spends run one at a
   * time, so two calls confirming the same stock spend one credit, not two
   * (RU-05.3 v2 #3).
   */
  consumeResetCredit(expectedAvailable?: number): Promise<CodexResetCreditConsumeResponse> {
    const spend = this.resetCreditSpend.then(() => this.consumeResetCreditNow(expectedAvailable));
    this.resetCreditSpend = spend.catch(() => undefined);
    return spend;
  }

  /** The tail of the previous spend — the next one starts after it settles. */
  private resetCreditSpend: Promise<unknown> = Promise.resolve();

  private async consumeResetCreditNow(expectedAvailable: number | undefined): Promise<CodexResetCreditConsumeResponse> {
    const auth = this.readResetCreditAuth();
    if ('reason' in auth) return { applied: false, failureReason: auth.reason };

    const before = await this.readResetCredits();
    if (!before.credits) {
      return {
        applied: false,
        failureReason:
          before.unavailableReason === 'not-authenticated' ? 'not-authenticated' : 'request-failed',
        ...(before.errorMessage ? { errorMessage: before.errorMessage } : {}),
      };
    }
    if (expectedAvailable !== undefined && before.credits.availableCount !== expectedAvailable) {
      return { applied: false, credits: before.credits, failureReason: 'stock-changed' };
    }
    if (before.credits.availableCount <= 0) {
      return { applied: false, credits: before.credits, failureReason: 'not-applicable' };
    }

    const res = await this.chatgptFetch(CHATGPT_RESET_CREDIT_CONSUME_URL, auth, {
      method: 'POST',
      // `redeem_request_id` is the caller-supplied idempotency key for the redemption.
      body: JSON.stringify({ redeem_request_id: randomUUID() }),
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        return { applied: false, credits: before.credits, failureReason: 'not-authenticated' };
      }
      log.warn('Codex reset-credit consume failed:', res.message);
      return {
        applied: false,
        credits: before.credits,
        failureReason: 'request-failed',
        errorMessage: res.message,
      };
    }

    const after = await this.readResetCredits();
    if (!after.credits) {
      // The spend went through but the outcome is unverifiable — report it as
      // unconfirmed rather than claiming a reset that may not have landed.
      return {
        applied: false,
        failureReason: 'not-effective',
        errorMessage: after.errorMessage ?? 'Post-consume verification read failed.',
      };
    }
    if (after.credits.limitReached || after.credits.availableCount >= before.credits.availableCount) {
      return { applied: false, credits: after.credits, failureReason: 'not-effective' };
    }
    log.info(
      `Codex reset credit consumed (stock ${before.credits.availableCount} → ${after.credits.availableCount})`
    );
    return { applied: true, credits: after.credits };
  }

  /**
   * Cross-filter `model/list` output against the account-aware remote catalog
   * (`models_cache.json`) — live-measured 2026-07-16: on codex-cli 0.107.0
   * `model/list` MERGES the bundled static catalog (stale entries the account
   * may reject, e.g. `gpt-5.3-codex` on ChatGPT auth) with the remote-fetched
   * account list, so the raw response is not account-accurate. Upstream's own
   * rule (codex-rs models-manager): the remote list is the source of truth
   * when it has ≥1 non-hidden model AND auth is ChatGPT — mirrored here.
   *
   * Fail-open on every uncertain path (apikey auth, cache absent/malformed/
   * empty, empty intersection): return the unfiltered list — this filter must
   * never make the selector WORSE than the raw response. Newer CLIs apply the
   * source-of-truth rule inside `model/list` itself, making this a no-op
   * (intersection = identity).
   */
  private filterToAccountModels(models: CodexModelEntry[]): CodexModelEntry[] {
    if (this.readIdentity().authMode !== 'chatgpt') return models;
    const slugs = this.readRemoteCatalogSlugs();
    if (!slugs || slugs.size === 0) return models;
    const verified = models.filter((m) => slugs.has(m.id));
    if (verified.length === 0) return models;
    if (verified.length < models.length) {
      const dropped = models.filter((m) => !slugs.has(m.id)).map((m) => m.id);
      log.info(`Codex model/list account filter: dropped ${dropped.length} non-account entries (${dropped.join(', ')})`);
    }
    return verified;
  }

  /** Slug set from the remote-fetched account catalog; null when absent/unreadable/malformed. */
  private readRemoteCatalogSlugs(): Set<string> | null {
    try {
      if (!fs.existsSync(codexModelsCachePath())) return null;
      const doc = JSON.parse(fs.readFileSync(codexModelsCachePath(), 'utf-8')) as {
        models?: Array<{ slug?: unknown }>;
      };
      if (!Array.isArray(doc.models)) return null;
      const slugs = new Set<string>();
      for (const m of doc.models) {
        if (typeof m.slug === 'string' && m.slug) slugs.add(m.slug);
      }
      return slugs;
    } catch {
      return null;
    }
  }

  /** Read + parse auth.json identity fields; absent file / any failure ⇒ `{}` (Story 41.6). */
  private readIdentity(): Pick<CodexStatusResponse, 'authMode' | 'account'> {
    try {
      if (!fs.existsSync(codexAuthJsonPath())) return {};
      return parseCodexIdentity(fs.readFileSync(codexAuthJsonPath(), 'utf-8'));
    } catch {
      return {};
    }
  }

  /**
   * Complete Codex availability status.
   * Probe failure ⇒ populated `error` field with `cliInstalled:false`
   * (HTTP 200 at the endpoint — same graceful shape as the Claude probe).
   */
  async getStatus(): Promise<CodexStatusResponse> {
    // The managed copy's install state rides every answer (Story BS-41): while it
    // installs the executable does not exist yet, so `cliInstalled` is false and
    // `install` carries the phase and progress the screens show.
    const managed = {
      pinnedVersion: MANAGED_CODEX_VERSION,
      platformSupported: codexInstallService.isSupported(),
      install: codexInstallService.getState(),
    };
    const response: CodexStatusResponse = {
      cliInstalled: false,
      authenticated: false,
      ...managed,
    };

    try {
      const version = await this.checkVersion();
      if (version) {
        response.cliInstalled = true;
        response.version = version;
        // Only probe login when the binary answered the version probe
        response.authenticated = await this.checkAuthentication();
        if (response.authenticated) {
          // Identity is display-only auth.json parsing — only attempted when authenticated
          Object.assign(response, this.readIdentity());
        }
      }
      return response;
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error &&
        'killed' in error &&
        (error as NodeJS.ErrnoException & { killed?: boolean }).killed
          ? 'Codex CLI probe timed out.'
          : 'Codex CLI probe failed.';
      return {
        cliInstalled: false,
        authenticated: false,
        ...managed,
        error: errorMessage,
      };
    }
  }
}

// Export singleton instance
export const codexCliService = new CodexCliService();
