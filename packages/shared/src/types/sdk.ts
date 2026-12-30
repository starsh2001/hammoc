/**
 * SDK Types for ChatService
 * These types wrap the @anthropic-ai/claude-agent-sdk types for use in the application
 */

import type { ImageAttachment } from './message.js';

/**
 * Configuration for initializing ChatService
 */
export interface ChatServiceConfig {
  /** Working directory for the Claude session */
  workingDirectory?: string;
  /** Permission mode for tool usage */
  permissionMode?: PermissionMode;
  /**
   * Epic 33 (CLI mode): manual override for the `claude` binary path. Only the CLI
   * engine consumes it (passed through to the spawn → binary resolver). An empty
   * string or `undefined` means auto-detect. The SDK engine ignores this field.
   */
  cliBinaryPath?: string;
  /**
   * Epic 33 (CLI mode): when true (default), request Claude's thinking summaries by
   * injecting `--settings '{"showThinkingSummaries":true}'` into the interactive spawn.
   * Session-scoped — it never modifies the global ~/.claude/settings.json. The SDK engine
   * ignores this field (it sets `thinking.display` on the query directly instead).
   */
  cliShowThinkingSummaries?: boolean;
  /**
   * Epic 37.6 follow-up (CLI mode): auto-pick for claude's resume confirm menu shown when
   * resuming a large/old session ("Resume from summary" vs "Resume full session as-is").
   * 'ask' (default) routes the menu to the web card for the user to choose; 'summary'/'full'
   * auto-selects that option via the menu keys so the turn never blocks. SDK engine ignores it.
   */
  cliResumeChoice?: 'ask' | 'summary' | 'full';
  /**
   * Auto-compaction master switch — consumed by BOTH engines (unlike the cli* fields above).
   * Default true. When false, the engine is told not to auto-compact when the context fills:
   * the SDK engine passes `settings.autoCompactEnabled: false` on the query and the CLI engine
   * injects the same key into its `--settings` blob (the shared bundled engine honors it).
   * Mirrors the `autoCompactEnabled` user preference.
   */
  autoCompactEnabled?: boolean;
  /**
   * What to do when EnterPlanMode runs while the permission button is Bypass (CLI mode).
   *  - 'override' (default): force CLI back to Bypass so no permission prompts appear.
   *  - 'sync': let CLI stay in Plan and sync the Hammoc button to Plan.
   */
  planModeBypassBehavior?: 'override' | 'sync';
}

/**
 * Options for sending a chat message
 */
export interface ChatOptions {
  /** List of tools that are allowed to be used */
  allowedTools?: string[];
  /** List of tools that are disallowed */
  disallowedTools?: string[];
  /** Maximum number of turns before stopping */
  maxTurns?: number;
  /** Abort controller for cancellation */
  abortController?: AbortController;
  /** Model to use for the query */
  model?: string;
  /** Session ID to resume (pass the session ID string to resume) */
  resume?: string;
  /** Pre-allocated session ID for new sessions (must be a valid UUID) */
  sessionId?: string;
  /** Image attachments to include in the message (Story 5.5) */
  images?: ImageAttachment[];
  /** User-editable additions appended after fixed system prompt sections */
  customSystemPrompt?: string;
  /** Whether the project has .bmad-core (drives BMad section inclusion in system prompt) */
  isBmadProject?: boolean;
  /** User's preferred form of address (injected into system prompt) */
  displayName?: string;
  /** Max thinking tokens for reasoning */
  maxThinkingTokens?: number;
  /**
   * Caller-supplied prompt UUID for THIS turn's user message (HammocScript
   * runner, RU-14 verdict #5). The SDK round-trips the planted uuid into the
   * transcript's user record (Story 47.1 measured), which is the recovery
   * judge's PRIMARY matching basis — the runner must plant ITS OWN id or the
   * judgment silently degrades to content+occurrence fallback. Absent ⇒ the
   * engine mints one per turn (pre-fix behavior, all non-runner callers).
   */
  promptUuid?: string;
  /**
   * Ledger-hold inactivity watchdog (ms), resolved from the
   * `backgroundWatchdogMinutes` preference. Bounds how long a turn stays held
   * open for background work with NO stream activity (rolling window — any
   * yield re-arms it). Unset ⇒ streamHandler's LEDGER_HOLD_INACTIVITY_MS
   * default (120 min). SDK engine only.
   */
  backgroundWatchdogMs?: number;
  /** Max budget in USD per query */
  maxBudgetUsd?: number;
  /** Thinking effort level for the model */
  effort?: ThinkingEffort;
  /**
   * Explicit thinking configuration forwarded to the Anthropic SDK.
   * Preferred over `maxThinkingTokens` for adaptive-thinking models (Opus 4.7/4.6, Sonnet 4.6).
   * `display: 'summarized'` keeps thinking blocks visible in the UI; `'omitted'` hides them.
   */
  thinking?: {
    type: 'adaptive' | 'enabled' | 'disabled';
    display?: 'summarized' | 'omitted';
    budgetTokens?: number;
  };
  /**
   * Codex sessions only (Epic 41, Story 41.4): the Codex-native sandbox policy
   * for this send. Absent ⇒ the pinned default (`workspace-write`). Claude
   * sessions ignore this — never conflate with Claude's permission mode.
   */
  codexSandboxPolicy?: CodexSandboxPolicy;
  /**
   * Codex sessions only (Epic 41, Story 41.4): the Codex-native approval policy
   * for this send. Absent ⇒ the pinned default (`untrusted`). Claude sessions
   * ignore this.
   */
  codexApprovalPolicy?: CodexApprovalPolicy;
  /**
   * Codex sessions only (Story 44.6): the user-editable custom-instructions
   * area appended to the fixed Codex identity sections and delivered per NEW
   * thread via `thread/start {developerInstructions}` (creation-time immutable
   * upstream — run14 [observed], so resume/fork sends carry it without effect
   * by design). Claude's `customSystemPrompt` is NEVER reused as the carrier
   * (engine vocabulary separation); Claude sessions ignore this.
   */
  codexCustomInstructions?: string;
  /**
   * Codex sessions only (BS-13): reasoning-effort level for this send,
   * re-asserted on every `turn/start`. Deliberately NOT Claude's
   * `effort: ThinkingEffort` — Codex levels are an OPEN, catalog-driven
   * vocabulary (`max`/`ultra` arrived with the 5.6 generation; future levels
   * must not require a shared-type release). Absent ⇒ param omitted ⇒ the
   * engine keeps its config/thread resolution. Claude sessions ignore this.
   */
  codexEffort?: string;
  /**
   * Codex sessions only (BS-31): service-tier catalog id for this send (e.g.
   * `priority` = "Fast"), sent on every `turn/start` as the per-turn,
   * NON-sticky `serviceTierForTurn` (BS-31 spike). Open catalog vocabulary
   * like `codexEffort`. Absent ⇒ param omitted ⇒ the turn runs at the
   * thread's own (Codex config) tier. Claude sessions ignore this.
   */
  codexServiceTier?: string;
  /** When resuming, resume messages up to this assistant UUID — creates a new branch */
  resumeSessionAt?: string;
  /** When true, resumed sessions will fork to a new session ID rather than continuing the previous session. Use with `resume`. */
  forkSession?: boolean;
  /** Enable file checkpointing to track file changes during the session */
  enableFileCheckpointing?: boolean;
  /** User message UUID for rewindFiles call on server (restores files to that point) */
  rewindToMessageUuid?: string;
  /**
   * Story 40.1 (Epic 40): runtime-injected Hammoc MCP server binding for this session.
   * The server issues an opaque per-session token and the loopback endpoint URL; each engine
   * formats it into its own MCP config — the SDK engine as a `mcpServers.hammoc` HTTP entry
   * (Authorization: Bearer <token>), the CLI engine as an inline `--mcp-config` blob, the Codex
   * engine as the per-turn thread `config` `mcp_servers.hammoc` (BS-38). The
   * server reverses the token to the session/project so a tool call is bound to THIS session.
   * Absent → no Hammoc MCP server is injected (feature-off / graceful degradation).
   */
  hammocMcp?: {
    /** Loopback streamable-HTTP endpoint, e.g. `http://127.0.0.1:3000/mcp`. */
    url: string;
    /** Opaque session token carried in the Authorization header / mcp-config. */
    token: string;
  };
  /**
   * CLI + Codex engines: absolute filesystem paths of image attachments already
   * saved to disk — the by-reference alternative to SDK mode's inline base64
   * `images` blocks. The CLI engine grants read access via `--add-dir` and
   * appends an explicit "read these files" instruction to the injected prompt
   * (the PTY text channel cannot carry binary data). The Codex engine maps each
   * path to a `turn/start.input` `localImage` item — the measured wire carrier
   * (BS-14 [observed]): the upstream reads the file itself and inlines it at
   * API-request time. The SDK engine ignores this field.
   */
  attachedImagePaths?: string[];
}

/**
 * Response from a chat message
 */
export interface ChatResponse {
  /** Unique identifier for the response */
  id: string;
  /** Session ID */
  sessionId: string;
  /** Response content */
  content: string;
  /**
   * The turn's last assistant message — its last text block, the last bubble
   * the chat shows. The streaming engines join EVERY text block of the turn
   * into `content`, so its head is the turn's first message; the completion
   * notice quotes this instead.
   */
  lastMessage?: string;
  /** Whether the response is complete */
  done: boolean;
  /** Whether this is an error response */
  isError: boolean;
  /** Usage statistics */
  usage?: ChatUsage;
  /**
   * SDK API-error code when the turn ended on a failed API call (synthetic
   * assistant error — e.g. 'rate_limit' on the subscription usage limit).
   * Lets callers distinguish "the account hit a limit" (queue pauses with a
   * usage-limit reason) from an ordinary error result.
   */
  apiErrorCode?: string;
  /**
   * The engine refused to start this turn (its result carried a startup-failure
   * reason) — the engine process has exited, nothing ran, and `message` is the
   * engine's own explanation (e.g. which config file is broken and how to fix it).
   * Not a resume failure: retrying, with or without resume, meets the same refusal.
   */
  startupFailure?: { reason: string; message: string };
}

/**
 * Rate limit window info (for subscription users via OAuth beta header)
 */
interface RateLimitWindow {
  utilization: number;
  reset: string | null;
  status: string;
}

/**
 * Weekly window scoped to a single model. THE single representation for per-model caps:
 * the server parses them from the usage API's new-shape `limits[]` array
 * (`kind: "weekly_scoped"`) and, when that array carries none, folds the legacy
 * `seven_day_opus`/`seven_day_sonnet` keys into this same shape. The model set is
 * open-ended (e.g. "Fable") — presence is plan-dependent.
 */
export interface ScopedRateLimitWindow {
  /** Model display name as reported by the API scope (e.g. "Fable", "Opus"). */
  modelName: string;
  utilization: number;
  reset: string | null;
}

/**
 * Extra-usage credit standing from the usage API `spend`/`extra_usage` blocks
 * (read-only). Amounts are in minor currency units (`exponent` 2 → cents).
 */
export interface ExtraUsageCredit {
  /** Credits spent this month, in minor units. */
  usedMinor: number;
  /**
   * Remaining prepaid credit balance in minor units (negative = overdraft), from the
   * org-scoped prepaid-credits endpoint. Absent when that lookup fails or is unsupported —
   * the UI then falls back to the monthly-spend view.
   */
  balanceMinor?: number;
  /** Self-set monthly spend cap in minor units, when configured. */
  limitMinor: number | null;
  /** 0–1 fraction of the monthly cap consumed (absent when no cap is set). */
  utilization?: number;
  currency: string;
  /** Minor-unit exponent for formatting (2 → divide by 100). */
  exponent: number;
  /** Whether extra usage is currently active. Absent when neither raw block carried the
   *  flag — UNKNOWN must not be rendered as an affirmative "turned off" (and never
   *  triggers the credit alternation, which requires an explicit true). */
  enabled?: boolean;
  /** API-reported reason when disabled (e.g. "out_of_credits"). */
  disabledReason: string | null;
}

/**
 * True when the prepaid credit pool is depleted: balance known and at/below zero (negative =
 * overdraft). Single source for the "red alarm" rule shared by the status bar and settings.
 */
export function isCreditDepleted(credit: ExtraUsageCredit): boolean {
  return credit.balanceMinor !== undefined && credit.balanceMinor <= 0;
}

/**
 * Subscription rate limit info from anthropic-ratelimit-unified-* headers
 */
export interface SubscriptionRateLimit {
  fiveHour?: RateLimitWindow;
  sevenDay?: RateLimitWindow;
  /** Per-model weekly caps — the single representation (new-shape `limits[]`, with the legacy
   *  seven_day_opus/seven_day_sonnet raw keys folded in at parse time when the new shape is
   *  absent). There are deliberately no per-model fields here: one representation, enforced
   *  by the type. */
  scopedWeekly?: ScopedRateLimitWindow[];
  /** Extra-usage credit standing; only present when the account has any credit signal. */
  credit?: ExtraUsageCredit;
  overallStatus?: string;
  /**
   * How long ago (ms) the server last read these numbers from the usage API, measured when the
   * value was SENT — an elapsed time rather than a timestamp so a receiver whose clock differs
   * from the server's (a phone) can place it on its own clock. Lets a screen say when the value
   * was checked and tell a stale one (usage API throttled, unreachable) from a current one
   * (RU-06.2 v2 #26). Absent on values that never went through the server's probe service.
   */
  checkedAgoMs?: number;
}

/**
 * Freshness bound of a Claude usage value (two 2-min poll intervals): past it the server stops
 * serving its cached value as current, and screens mark the value they still show as possibly
 * stale. One constant so the two judgments cannot drift apart.
 */
export const USAGE_FRESHNESS_MS = 240_000;

/**
 * API health status from periodic probe
 */
export interface ApiHealthStatus {
  /** Whether the Anthropic API is reachable */
  healthy: boolean;
  /** ISO timestamp of last health check */
  lastCheckedAt: string;
  /** Human-readable error message if unhealthy */
  error?: string;
}

/**
 * Usage statistics for a chat response
 */
export interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  totalCostUSD: number;
  contextWindow: number;
  /** Primary model used (extracted from result modelUsage) */
  model?: string;
  /**
   * Codex sessions only (BS-13): the reasoning level this turn EFFECTIVELY ran
   * at — the explicit `codexEffort` when one was sent, else the engine's
   * thread-binding echo (sticky-aware: an earlier override persists on the
   * thread even when later sends omit the field). Display source for the
   * selector's "current level" hint. Claude engines never set it.
   */
  codexEffort?: string;
  /** Subscription rate limit info (optional, only available with OAuth) */
  rateLimit?: SubscriptionRateLimit;
  /**
   * True while the token-split breakdown (new/cache-read/cache-creation/output)
   * is a mid-turn estimate: a context:estimate update folds everything into
   * inputTokens, so the individual buckets are unknown (NOT zero). The display
   * shows "estimating" for them instead of misleading 0s. Cleared by the next
   * exact usage report. The TOTAL (and the ring %) stays accurate throughout.
   */
  estimatedSplit?: boolean;
  /**
   * True when this usage's source does not know the cost (the Claude re-entry
   * seed: the transcript records tokens, not `total_cost_usd`). `totalCostUSD`
   * is then a placeholder, NOT zero dollars — the display shows "—" and a
   * screen that already knows the cost keeps it. Cleared by the next usage
   * that carries the engine's cost. A field of its own (cost stays a number)
   * so an older screen still renders the number instead of breaking.
   */
  costUnknown?: boolean;
}

/**
 * Context usage thresholds for visual indicators (percentage)
 */
export const CONTEXT_USAGE_THRESHOLDS = {
  WARNING: 50,
  DANGER: 80,
  CRITICAL: 90,
} as const;

/**
 * Token reserves for effective context limit calculation.
 * effectiveLimit = contextWindow - OUTPUT_TOKEN_RESERVE - SAFETY_BUFFER
 */
export const CONTEXT_TOKEN_RESERVES = {
  OUTPUT_TOKEN_RESERVE: 20000,
  SAFETY_BUFFER: 13000,
} as const;

/**
 * Models whose native context window is 1M but SDK may under-report as 200K.
 * Capability gate — includes the Opus family (Opus 5.5/5 + 4.6/4.7/4.8; Opus 5.5
 * matches through the `claude-opus-5-` prefix rule, no separate entry), Sonnet
 * 5.5/5 (1M subscription-included, auto-upgraded like Opus; Sonnet 5.5 matches
 * through the `claude-sonnet-5-` prefix rule), Haiku 5.5 (the same native 1M entry
 * as Sonnet 5.5 in the 0.3.310 engine's model table), Sonnet 4.6 (1M via a paid
 * usage-credit opt-in), and the Mythos-class models (1M unconditional). Use this
 * to decide whether a model can run at 1M at all. Native 1M only actually engages
 * when the bundled engine binary also recognizes the id (see
 * bundledBinaryModelSupport). See: https://github.com/anthropics/claude-code/issues/24208
 */
const NATIVE_1M_MODELS = ['claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-5', 'claude-fable-5', 'opus', 'sonnet', 'haiku'];

/**
 * Models that auto-upgrade to 1M context for free on a Max subscription. The Opus
 * family (Opus 5.5/5 + 4.6/4.7/4.8 — Opus 5.5 via the prefix rule) qualifies, and
 * so does Sonnet 5.5/5 (Sonnet 5.5 via the `claude-sonnet-5-` prefix rule) — Sonnet
 * 5's 1M is subscription-included, verified 2026-07-12 on a Max account (1M engaged
 * with no usage-credit gate, unlike Sonnet 4.6), and Sonnet 5.5 is its same-price
 * successor in the same tier (1M native per the 2026-09-28 launch docs). Haiku 5.5 joins
 * with the 0.3.310 engine: measured 2026-10-24 on the owner's subscription — `haiku` and
 * `claude-haiku-5-5` both report a 1,000,000 context window, no usage-credit gate.
 *
 * The bare aliases are in: the engine dependency is pinned to an exact version, and
 * that binary's model table maps `opus` to claude-opus-5-6, `sonnet` to
 * claude-sonnet-5-6 and `haiku` to claude-haiku-5-5 (2.1.357 binary; Opus 5.6 / Sonnet 5.6
 * both report a 1,000,000 window, measured 2026-12-23) — so an alias resolves
 * to a Claude 5.x model whose 1M is included, not to an older one. `sonnet` used to be excluded on the theory that it might land
 * on Sonnet 4.6 and trip a "usage credits required for 1M context" gate; the pinned
 * table disproves that, and leaving it out meant "Latest Sonnet" quietly ran at 200K
 * while picking Sonnet 5 by name ran at 1M.
 *
 * Sonnet 4.6 stays OUT: its 1M genuinely bills to usage credits, so it remains an
 * explicit `[1m]` opt-in rather than a silent default.
 */
const AUTO_NATIVE_1M_MODELS = ['claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-5', 'claude-haiku-5', 'opus', 'sonnet', 'haiku'];

/**
 * Bare aliases the bundled engine runs as ANOTHER model in Plan mode (2.1.310: `haiku`
 * becomes `sonnet` there), which therefore have no `[1m]` form: a live switch to
 * `haiku[1m]` is refused ("the haiku setting switches models in plan mode and has no 1M
 * form" — RU-01.1.2 v2 #14). The alias already runs at 1M bare (Haiku 5.5 is natively 1M;
 * measured 2026-11-06 — bare `haiku` reports a 1,000,000 window), so it is sent without the
 * suffix and still counts as 1M ({@link effectiveModelIs1M}). `opusplan` is not listed: its
 * Plan pair `opus` has a 1M form, so the engine accepts `opusplan[1m]`.
 */
const MODE_DEPENDENT_ALIASES = ['haiku'];

/** True for a bare alias the engine swaps for another model in Plan mode ({@link MODE_DEPENDENT_ALIASES}). */
function isModeDependentAlias(model: string): boolean {
  return MODE_DEPENDENT_ALIASES.includes(stripNative1MSuffix(model).trim().toLowerCase());
}

/**
 * Mythos-class models (Fable 5 / Mythos 5). The bundled Claude engine always runs
 * them at their native 1M window from the bare id — no `[1m]` suffix needed, and
 * there is no 200K tier to fall back to. This is an *engine* property, orthogonal
 * to billing: {@link CREDIT_ONLY_MODELS} tracks which of them draw usage credits.
 * The UI hides the 1M toggle for these (the window isn't user-toggleable).
 */
const MYTHOS_CLASS_MODELS = ['claude-fable-5', 'claude-mythos-5', 'fable', 'mythos'];

/**
 * Models that ALWAYS bill to Anthropic usage credits, on every subscription tier.
 * Mythos 5 is not offered in the pickers at all (Project Glasswing is invitation-only
 * with no self-serve access — unusable even with credits), but the entry is kept so a
 * stored id still resolves correctly.
 */
const ALWAYS_CREDIT_ONLY_MODELS = ['claude-mythos-5', 'mythos'];

/**
 * Models whose billing depends on the subscription tier rather than the model alone.
 * Since 2026-07-20 Claude Fable 5 is part of the plan on Max and Team Premium (and
 * premium seats on legacy seat-based Enterprise) at 50% of the weekly limits, while
 * **Pro and Team Standard reach it only through usage credits** (a one-time $100
 * credit, then API rates). So "is Fable credit-billed?" is a function of
 * (model × tier) — see {@link subscriptionIncludesPlanGatedModels}.
 */
const PLAN_GATED_CREDIT_MODELS = ['claude-fable-5', 'fable'];

/**
 * True when the subscription tier includes the plan-gated Mythos-class models
 * (Max / Team Premium / premium Enterprise seats).
 *
 * Fails CLOSED on an unknown or missing tier: an un-flagged credit model silently
 * burns usage credits, whereas an over-flagged one only shows a Credit badge the
 * user can dismiss by enabling the credit-only preference. Matching is substring-based
 * because the tier string arrives in several shapes ("max", "Claude Max", "team premium").
 */
export function subscriptionIncludesPlanGatedModels(subscriptionType?: string | null): boolean {
  if (!subscriptionType) return false;
  const tier = subscriptionType.toLowerCase();
  return tier.includes('max') || tier.includes('premium');
}

/**
 * True for the engine's PLACEHOLDER model ids — angle-bracketed markers such as
 * `<synthetic>` that Claude Code writes into the model field of messages it
 * produced ITSELF, with no API call behind them (usage-limit notices, auth
 * failures, overload warnings). They name no model, so a caller that treats the
 * field as a real id shows nonsense — the marker leaked into the model selector's
 * "Default" hint and its button label, most visibly right after an account switch,
 * where the first call on fresh credentials is the one likely to come back refused.
 *
 * The angle brackets are the whole test. A real model id never contains them, so
 * this keeps holding for placeholders beyond the observed `<synthetic>` instead of
 * needing the marker list kept in sync with the engine.
 */
export function isPlaceholderModelId(model?: string): boolean {
  return !!model && /^<.*>$/.test(model.trim());
}

/** The model id when it names a real model, else undefined ({@link isPlaceholderModelId}). */
export function realModelId(model?: string): string | undefined {
  return isPlaceholderModelId(model) ? undefined : model;
}

/** True when the model id already carries the `[1m]` opt-in suffix. */
export function hasNative1MSuffix(model?: string): boolean {
  return !!model && /\[1m\]$/i.test(model);
}

/** Strip a trailing `[1m]` opt-in suffix, returning the bare model id. */
export function stripNative1MSuffix(model: string): string {
  return model.replace(/\[1m\]$/i, '');
}

/**
 * True when the model is known to natively support a 1M token context window
 * (capability check — includes Sonnet). Use to decide whether to offer 1M at all.
 */
export function isNative1MModel(model?: string): boolean {
  if (!model) return false;
  const base = stripNative1MSuffix(model);
  return NATIVE_1M_MODELS.some(m => base === m || base.startsWith(`${m}-`));
}

/**
 * True when the model auto-upgrades to 1M for free on a Max subscription (Opus
 * family + Sonnet 5). Sonnet 4.6 and the bare `sonnet` alias return false — their
 * 1M is a paid opt-in.
 */
export function isAutoNative1MModel(model?: string): boolean {
  if (!model) return false;
  const base = stripNative1MSuffix(model);
  return AUTO_NATIVE_1M_MODELS.some(m => base === m || base.startsWith(`${m}-`));
}

/**
 * True for Mythos-class models (Fable/Mythos): the bundled engine always runs
 * them at their native 1M window from the bare id. This is the *engine* gate
 * (always-1M, sent bare), independent of billing. See {@link MYTHOS_CLASS_MODELS}.
 */
export function isMythosClassModel(model?: string): boolean {
  if (!model) return false;
  const base = stripNative1MSuffix(model);
  return MYTHOS_CLASS_MODELS.some(m => base === m || base.startsWith(`${m}-`));
}

/**
 * True when the model bills to Anthropic usage credits instead of the subscription
 * **for this account's tier**. This is the *billing/UI* gate (picker visibility +
 * Credit badge); engine 1M behavior for Mythos-class models is {@link isMythosClassModel}.
 *
 * - Mythos 5 → always credit-billed ({@link ALWAYS_CREDIT_ONLY_MODELS}).
 * - Fable 5 → credit-billed on Pro / Team Standard, included on Max / Team Premium
 *   ({@link PLAN_GATED_CREDIT_MODELS} + {@link subscriptionIncludesPlanGatedModels}).
 * - Everything else → subscription-billed.
 *
 * Omitting `subscriptionType` (unknown tier) fails closed: Fable is reported as
 * credit-billed, so the cost signal is shown rather than silently skipped.
 */
export function isCreditOnlyModel(model?: string, subscriptionType?: string | null): boolean {
  if (!model) return false;
  const base = stripNative1MSuffix(model);
  const matches = (ids: string[]) => ids.some(m => base === m || base.startsWith(`${m}-`));
  if (matches(ALWAYS_CREDIT_ONLY_MODELS)) return true;
  if (matches(PLAN_GATED_CREDIT_MODELS)) return !subscriptionIncludesPlanGatedModels(subscriptionType);
  return false;
}

/** True when the model id belongs to the plan-gated set (Fable 5 and its alias). */
function isPlanGatedCreditModel(base: string): boolean {
  return PLAN_GATED_CREDIT_MODELS.some(m => base === m || base.startsWith(`${m}-`));
}

/**
 * Reduce a model id or a usage-API display name to a comparable key: lowercase, letters and
 * digits only, with the vendor prefix dropped. `claude-fable-5`, `Fable`, `Fable 5` and
 * `Claude Fable 5` all collapse toward the same shape, so matching survives the separators
 * and wording the two sides happen to use.
 */
function compactModelKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^claude/, '');
}

/**
 * True when this model's own scoped weekly allowance is spent. Plan-gated models carry a
 * dedicated sub-limit — Fable 5 gets up to 50% of the weekly limits on Max / Team Premium —
 * reported per model in {@link SubscriptionRateLimit.scopedWeekly}.
 *
 * The scope carries a display name ("Fable"), the caller a model id (`claude-fable-5`), and
 * neither side is contractually stable — so both are compacted before matching rather than
 * compared raw. A raw `id.includes(name)` test silently stops matching the day the API labels
 * the scope "Fable 5" (no hyphen in the display name), which would drop the credit warning
 * without any error. Dropping the vendor prefix also stops a generic "Claude" scope from
 * matching every model id.
 */
function scopedWeeklyExhausted(base: string, scopedWeekly?: ScopedRateLimitWindow[]): boolean {
  if (!scopedWeekly?.length) return false;
  const key = compactModelKey(base);
  return scopedWeekly.some((w) => {
    const name = compactModelKey(w.modelName ?? '');
    // A one- or two-character scope name would match almost anything — treat it as unusable
    // rather than let it flag an unrelated model as credit-billed.
    return name.length >= 3 && key.includes(name) && w.utilization >= 1;
  });
}

/**
 * True when using this model **right now** would draw Anthropic usage credits instead of the
 * subscription. Two distinct ways that happens:
 *
 * - The plan never covers the model ({@link isCreditOnlyModel}) — Fable 5 on Pro / Team
 *   Standard, Mythos 5 everywhere.
 * - The plan covers it, but its dedicated weekly allowance is already spent — Fable 5 past
 *   the 50% cap on Max / Team Premium. Anthropic's guidance at that point is to "keep using
 *   Fable 5 with usage credits, or switch to another Claude model", so the model flips to
 *   credit billing *while other models keep running inside the plan*. This asymmetry is why
 *   the check is scoped to plan-gated models: hitting the overall weekly limit affects every
 *   model equally and is not a per-model cost signal.
 *
 * Picker *visibility* stays on {@link isCreditOnlyModel} — a model must not vanish mid-week
 * because a quota flipped. This function drives the Credit badge (the cost signal).
 */
export function modelBillsToCreditsNow(
  model?: string,
  subscriptionType?: string | null,
  scopedWeekly?: ScopedRateLimitWindow[],
): boolean {
  if (!model) return false;
  if (isCreditOnlyModel(model, subscriptionType)) return true;
  const base = stripNative1MSuffix(model);
  return isPlanGatedCreditModel(base) && scopedWeeklyExhausted(base, scopedWeekly);
}

/**
 * Resolve the model id actually sent to an engine, applying the `[1m]` suffix
 * that opts into the native 1M context window. Without the suffix the SDK's
 * internal auto-compact logic caps the effective window at ~200K.
 *
 * - Mythos-class (Fable/Mythos): sent bare, suffix stripped if present — the
 *   engine runs them at 1M unconditionally, and Anthropic's own client never
 *   attaches the explicit-1M marker to them.
 * - Plan-mode-dependent alias (`haiku`): sent bare, suffix stripped if present — the
 *   engine has no `[1m]` form for it and runs it at 1M bare ({@link MODE_DEPENDENT_ALIASES}).
 * - Already suffixed (explicit opt-in): kept as-is, for any 1M-capable model.
 * - Opus family + Sonnet 5: auto-upgraded to 1M (subscription-included, free on Max).
 * - Sonnet 4.6 / bare `sonnet` alias / non-1M without opt-in: left bare (200K) —
 *   forcing Sonnet 4.6 to 1M would otherwise trigger a "usage credits required"
 *   gate for subscription users.
 *
 * This is the single source of truth for the suffix and must be called at the
 * engine boundary only; everywhere else the model id stays bare.
 *
 * `engine1MDisabled`: the engine runs with `CLAUDE_CODE_DISABLE_1M_CONTEXT` on. It then
 * rejects every `[1m]` alias on a model switch (`alias_1m_disabled`) and caps every model
 * at 200K, so the id is sent bare. Only the server can judge it (it reads the engine's
 * environment and settings) — see {@link Engine1MOptions}.
 */
export function resolveEffectiveModel(model?: string, options?: Engine1MOptions): string | undefined {
  if (!model) return model;
  if (options?.engine1MDisabled) return stripNative1MSuffix(model);
  if (isMythosClassModel(model)) return stripNative1MSuffix(model);
  if (isModeDependentAlias(model)) return stripNative1MSuffix(model);
  if (hasNative1MSuffix(model)) return model;
  if (isAutoNative1MModel(model)) return `${model}[1m]`;
  return model;
}

/**
 * How the engine treats 1M context, as judged by the server at the engine boundary.
 * `engine1MDisabled` — `CLAUDE_CODE_DISABLE_1M_CONTEXT` is on for the engine (its own
 * environment or a loaded settings file's `env`): every model runs at 200K.
 */
export interface Engine1MOptions {
  engine1MDisabled?: boolean;
}

/**
 * True when the effective sent model runs at 1M (opt-in suffix, Opus auto, or always-1M
 * Mythos-class) — never while the engine has 1M context turned off.
 */
export function effectiveModelIs1M(model?: string, options?: Engine1MOptions): boolean {
  if (options?.engine1MDisabled) return false;
  return hasNative1MSuffix(model) || isAutoNative1MModel(model) || isMythosClassModel(model);
}

/**
 * Correct the SDK-reported contextWindow. The SDK under-reports 1M models as
 * 200K, so when the request actually ran at 1M (`is1M`) bump the floor to 1M.
 * When it didn't (e.g. Sonnet at its 200K default) trust the report, keeping the
 * usage meter honest. `is1M` must be derived from the *effective sent* model
 * (see {@link effectiveModelIs1M}), not the SDK-reported usage key which is bare.
 */
export function correctContextWindow(reported: number, is1M: boolean): number {
  return is1M ? Math.max(reported, 1_000_000) : reported;
}

/**
 * Calculate effective context limit (usable input tokens after reserves)
 */
export function getEffectiveContextLimit(contextWindow: number): number {
  if (contextWindow <= 0) return 0;
  return Math.max(1, contextWindow - CONTEXT_TOKEN_RESERVES.OUTPUT_TOKEN_RESERVE - CONTEXT_TOKEN_RESERVES.SAFETY_BUFFER);
}

/**
 * Calculate context usage percentage based on effective limit
 */
export function getContextUsagePercent(totalInputTokens: number, contextWindow: number): number {
  if (contextWindow <= 0) return 0;
  const effectiveLimit = getEffectiveContextLimit(contextWindow);
  if (effectiveLimit <= 0) return 0;
  return Math.min(100, Math.round((totalInputTokens / effectiveLimit) * 100));
}

/**
 * Codex's own fixed context overhead. Mirrors codex-rs `BASELINE_TOKENS`
 * ([verified] rust-v0.153.4 protocol.rs): their context-left percentage
 * subtracts this from BOTH the used tokens and the window, so Hammoc's ring
 * matches what the Codex TUI itself would show for the same session.
 */
export const CODEX_BASELINE_TOKENS = 12_000;

/** Usable Codex context (window minus the codex-rs baseline). */
export function getCodexEffectiveContextLimit(contextWindow: number): number {
  return Math.max(0, contextWindow - CODEX_BASELINE_TOKENS);
}

/**
 * Codex-basis usage percentage — the used-side complement of codex-rs
 * `percent_of_context_window_remaining`:
 *   used% = clamp(round((tokens_in_context − BASELINE) / (window − BASELINE) × 100))
 * where tokens_in_context is the LAST call's total (input incl. cache + output).
 */
export function getCodexContextUsagePercent(totalTokens: number, contextWindow: number): number {
  const effectiveLimit = getCodexEffectiveContextLimit(contextWindow);
  if (effectiveLimit <= 0) return 0;
  const used = Math.max(0, totalTokens - CODEX_BASELINE_TOKENS);
  return Math.min(100, Math.round((used / effectiveLimit) * 100));
}

/**
 * Provider-aware ring percentage over a ChatUsage snapshot — the ONE formula
 * every context-ring surface should share. Claude divides input-side tokens by
 * the reserve-adjusted window; Codex mirrors its own TUI (last-call total
 * including output, baseline-adjusted on both sides).
 */
export function getContextRingPercent(
  usage: Pick<ChatUsage, 'inputTokens' | 'outputTokens' | 'cacheCreationInputTokens' | 'cacheReadInputTokens' | 'contextWindow'>,
  provider: EngineProvider = 'claude',
): number {
  const totalInput = usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens;
  return provider === 'codex'
    ? getCodexContextUsagePercent(totalInput + usage.outputTokens, usage.contextWindow)
    : getContextUsagePercent(totalInput, usage.contextWindow);
}


/**
 * Estimate token count from text content.
 * Uses ~4 chars/token for ASCII and ~2 chars/token for non-ASCII (CJK, etc.)
 */
export function estimateTokenCount(text: string): number {
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 127) {
      asciiChars++;
    } else {
      // Astral code points (emoji, etc.) use more bytes → weight as 2 non-ASCII units
      nonAsciiChars += cp > 0xFFFF ? 2 : 1;
    }
  }
  return Math.ceil(asciiChars / 4) + Math.ceil(nonAsciiChars / 2);
}

/** Approximate token cost per image attachment (~1600 tokens for typical image) */
export const IMAGE_TOKEN_ESTIMATE = 1600;

/**
 * Thinking effort level for the model's reasoning depth
 */
export type ThinkingEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Every ThinkingEffort, lowest first — the closed vocabulary API boundaries validate against (BS-46). */
export const THINKING_EFFORTS: readonly ThinkingEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Permission modes for tool usage. Mirrors claude's `--permission-mode` choices
 * (acceptEdits, auto, bypassPermissions, default, dontAsk, plan).
 *
 * `auto` is claude's classifier-driven mode (screen label "auto mode on"), DISTINCT from
 * `acceptEdits` ("accept edits on"). It is surfaced only by the CLI engine's permission
 * selector; the SDK selector keeps the abstract Plan/Ask/Auto(=acceptEdits)/Bypass set.
 */
export type PermissionMode = 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | 'dontAsk';

/**
 * Conversation engine implementation behind the ChatEngine seam (Epic 32).
 * `'sdk'` = Claude Agent SDK engine (current default). `'cli'` = Claude Code CLI
 * (PTY + session JSONL) engine, introduced in a follow-up story. Defined in shared
 * so the Epic 33 settings schema can reference it; the ChatEngine interface itself
 * lives server-side (it depends on the SDK `CanUseTool` type).
 */
export type EngineMode = 'sdk' | 'cli';

/**
 * Default conversation engine. Until Epic 33 wires mode selection into settings,
 * every conversation path passes this constant to the engine factory.
 */
export const DEFAULT_ENGINE_MODE: EngineMode = 'sdk';

/**
 * CLI transmission mode is BLOCKED at every entry point (ISSUE-132).
 *
 * WHY: the CLI engine was built in June 2026 to survive a Claude
 * subscription/billing policy change. That policy was reverted and has not
 * returned, so the mode lost its reason to exist while keeping its cost — it
 * shares code with the SDK engine (CLI-side edits have regressed SDK behaviour
 * before) and fork/rewind/summarize/checkpoint are only partially supported on
 * it. Blocking, not deleting: if the policy ever returns we want to restart
 * from this code.
 *
 * TO REVIVE: flip this to `false`. That re-opens the resolver below
 * (`resolveEngineMode`), the server factory guard
 * (`server/src/services/chatEngineFactory.ts`) and the settings pickers
 * (`client/src/components/settings/ClaudeGlobalSettingsSection.tsx`,
 * `ProjectSettingsSection.tsx`, `AdvancedSettingsSection.tsx`) and the in-app
 * Claude login's use of the CLI binary-path override
 * (`server/src/handlers/websocket.ts`, `auth:start`) — all of them
 * branch on this one constant. The CLI engine itself (`cliChatEngine.ts`, the
 * PTY mirror and the screen-parsing detectors) was never touched.
 */
// (annotated `boolean`, not inferred `true`, so the guarded branches below stay
// type-checked and reachable rather than being narrowed away as dead code.)
export const CLI_ENGINE_MODE_BLOCKED: boolean = true;

/**
 * Single source of truth for the effective Claude transmission mode.
 *
 * Precedence: project override > global preference > {@link DEFAULT_ENGINE_MODE}
 * — then, while {@link CLI_ENGINE_MODE_BLOCKED} holds, a resolved `'cli'` is
 * read as `'sdk'`.
 *
 * The coercion lives at READ time on purpose: an existing user's stored
 * `engineMode: 'cli'` / `engineModeOverride: 'cli'` stays on disk untouched, so
 * un-blocking restores their choice. Both the server resolver
 * (`projectService.getEffectiveEngineMode`) and every client-side "am I in CLI
 * mode?" derivation go through here, so the two sides can never disagree about
 * which engine a turn actually runs on.
 */
export function resolveEngineMode(
  override?: EngineMode | null,
  globalPreference?: EngineMode | null,
): EngineMode {
  const resolved = override ?? globalPreference ?? DEFAULT_ENGINE_MODE;
  return CLI_ENGINE_MODE_BLOCKED && resolved === 'cli' ? 'sdk' : resolved;
}

/**
 * Conversation engine PROVIDER — which AI engine powers a session (Epic 41).
 *
 * Two-axis vocabulary lock (do not conflate — these axes are orthogonal):
 * - `provider` (`'claude' | 'codex'`, THIS type) = birth-fixed session IDENTITY:
 *   which conversation engine the session was born on. A session never changes
 *   provider after creation.
 * - `engineMode` (`'sdk' | 'cli'`, {@link EngineMode}) = Claude-only TRANSMISSION
 *   mode: HOW Hammoc talks to Claude (Agent SDK persistent stream vs CLI PTY).
 *   It is a *setting* (global preference + per-project override), not an identity.
 *
 * The two axes never multiply: Codex has exactly one headless path, so the
 * sdk/cli sub-switch stays Claude-only. Never mix the two vocabularies in code
 * or docs — `engine`/`engineMode`/`EngineMode` always mean the transmission
 * axis; `provider`/`EngineProvider` always mean the provider-identity axis.
 *
 * NOTE (Story 41.2 scope): this fixes the VOCABULARY only (type + field name
 * `provider` + default). Persisting the field on the session record, the
 * "field absent ⇒ 'claude'" back-compat interpretation, and resume routing
 * are Story 41.3 (AC2).
 */
export type EngineProvider = 'claude' | 'codex';

/**
 * All engine providers (Story 44.2). The const array doubles as the server's
 * payload/PATCH validation source (same pattern as CODEX_SANDBOX_POLICIES).
 */
export const ENGINE_PROVIDERS = ['claude', 'codex'] as const;

/**
 * Default conversation engine provider — the TERMINAL of the default-provider
 * precedence chain (Story 44.2): project `providerOverride` > global
 * `defaultProvider` preference > this constant. Creation paths no longer pass
 * this directly; they resolve through the chain (`computeEffectiveProvider`)
 * and only land here when nothing is configured (back-compat: Claude).
 */
export const DEFAULT_ENGINE_PROVIDER: EngineProvider = 'claude';

/**
 * Codex-NATIVE sandbox policy axis (Epic 41, Story 41.4).
 *
 * These are the Codex engine's own input-control axes — never conflate with
 * Claude's {@link PermissionMode}. A Codex session's controls are sandbox ×
 * approval policy; a Claude session's control is permission mode. The two
 * vocabularies never mix (Epic 41 Hard Constraint: no forced commonization).
 *
 * Values are the exact `thread/start`/`thread/resume` param strings measured
 * live (codex-upstream-contract.md AC2 + 41.4 UI-premise probe): `read-only`
 * blocks file writes (measured: write fails, file absent), `workspace-write`
 * allows workspace file writes, `danger-full-access` lifts sandboxing.
 * The const array doubles as the server's payload-validation source.
 */
export const CODEX_SANDBOX_POLICIES = ['read-only', 'workspace-write', 'danger-full-access'] as const;
export type CodexSandboxPolicy = (typeof CODEX_SANDBOX_POLICIES)[number];

/**
 * Codex-NATIVE approval policy axis (Epic 41, Story 41.4).
 *
 * `untrusted` prompts for every non-trusted command/patch, `on-request` lets
 * the model decide when to ask, `auto` is `on-request` with Codex's approval
 * auto-review answering instead of the human (BS-44 — the Codex analog of
 * Claude's Auto), `never` skips ALL approvals (measured: zero approval
 * ServerRequests — the Codex analog of Claude's Bypass presentation).
 * The deprecated upstream value `on-failure` is deliberately excluded — it is
 * measured-deprecated and offering it would promise unmaintained semantics
 * (SM decision 4). The const array doubles as the validation source, and its
 * order is the breadth order (`clampCodexPolicy`).
 *
 * Every value is the string sent to Codex as `approvalPolicy` EXCEPT `auto`,
 * which only the Codex engine translates at the wire (`on-request` +
 * `approvalsReviewer: "auto_review"`). Everything else — validation, storage,
 * UI, session history, schedules, runner — handles the Hammoc value.
 */
export const CODEX_APPROVAL_POLICIES = ['untrusted', 'on-request', 'auto', 'never'] as const;
export type CodexApprovalPolicy = (typeof CODEX_APPROVAL_POLICIES)[number];

/** Last executed Codex turn settings; an empty tier explicitly means config default. */
export interface CodexSessionSettings {
  /** The model / level the engine actually ran — display truth, not a pick. */
  model?: string;
  effort?: string;
  /**
   * RU-08 v2 #48: the person's explicit pick per axis for that turn. An axis
   * left out was sent at "Default (Codex config)" and reopens at Default — the
   * selector is re-seeded from this, never from `model`/`effort`. Absent only
   * on records written before the field; the server's read path fills it from
   * the record's explicit-selection fields, so clients receive it on every echo.
   */
  selected?: { model?: string; effort?: string };
  serviceTier: string;
  approvalPolicy: CodexApprovalPolicy;
  sandboxPolicy: CodexSandboxPolicy;
}

/**
 * Default Codex sandbox policy — with DEFAULT_CODEX_APPROVAL_POLICY the
 * `workspace-write` × `auto` pair (2026-10-12 owner decision, BS-44; was the
 * 2026-10-02 `on-request` pair, before that the 41.3 pinned `untrusted`):
 * work inside the workspace runs freely, escalations (outside writes,
 * network, side-effect MCP tools) go to Codex's auto-review instead of the
 * human. The Claude-side counterpart is the `auto` permission-mode default.
 */
export const DEFAULT_CODEX_SANDBOX_POLICY: CodexSandboxPolicy = 'workspace-write';

/**
 * Default Codex approval policy — see {@link DEFAULT_CODEX_SANDBOX_POLICY}.
 */
export const DEFAULT_CODEX_APPROVAL_POLICY: CodexApprovalPolicy = 'auto';

/**
 * "Remember what I last picked" sentinel for the two closed-vocabulary Codex
 * policy axes — the mirror of Claude's `permissionMode: 'latest'`.
 *
 * Deliberately NOT a member of CODEX_APPROVAL_POLICIES / CODEX_SANDBOX_POLICIES:
 * those arrays are the RUNTIME vocabulary (what an engine turn can actually be
 * told), and the engine has no "latest" to run. The sentinel lives one layer
 * up, in the global-preference link of the defaults chain, and is unwrapped
 * into a real policy by {@link resolveCodexPolicyDefault} before the membership
 * filter ever sees it.
 */
export const CODEX_POLICY_LATEST = 'latest' as const;

/** A global Codex policy default: a runtime value, or the remember sentinel. */
export type CodexPolicyDefault<T extends string> = T | typeof CODEX_POLICY_LATEST;

/**
 * Unwrap the global link of a Codex policy chain (Claude `resolvePermissionMode`
 * mirror). `'latest'` stands for the last value the user picked in chat;
 * anything else passes straight through for the membership filter to accept or
 * discard. Returns undefined when the link should be treated as ABSENT — either
 * nothing is configured, or `'latest'` is configured but nothing has been
 * remembered yet — so the chain falls through to the pinned floor.
 *
 * Single-sourced because BOTH the server resolver
 * (`computeEffectiveCodexDefaults`) and its client seed mirror (ChatPage) have
 * to agree; a drift here shows up as a policy the user did not choose.
 */
export function resolveCodexPolicyDefault<T extends string>(
  configured: CodexPolicyDefault<T> | undefined,
  lastUsed: T | undefined,
): T | undefined {
  return configured === CODEX_POLICY_LATEST ? lastUsed : configured;
}

/**
 * Per-engine capability declaration (Epic 41, Story 41.2).
 *
 * Domain concepts whose support varies per engine implementation are declared
 * HERE by each adapter, so upstream (UI · feature wiring) can gate on a
 * truthful declaration instead of assuming Claude-SDK behavior. The field set
 * is drawn from the provider-divergent axes surfaced by the Story 41.1 Codex
 * contract measurement (tests/integration/codex-upstream-contract.md).
 *
 * SDK-independent by design — lives in shared so client-side gating (41.4+)
 * can import it; the ChatEngine interface itself stays server-side.
 *
 * SCOPE BOUNDARY (41.2): additive only. Nothing reads `capabilities` yet —
 * consumers arrive in 41.3 (availability), 41.4 (UI), 41.5 (fork gating).
 * The existing optional-member feature-detection (`engine.interrupt?.()`)
 * remains the runtime mechanism; this descriptor complements it and does NOT
 * replace it. Migrating `?.` checks to read `capabilities` is explicitly
 * deferred (behavior-churn risk).
 */
export interface EngineCapabilities {
  /**
   * Turn can end while spawned background work continues, and the engine keeps
   * the turn alive (tracker hold) until that work settles. Claude: true (the
   * dual-gate turn boundary exists because of this). Codex: false — 41.1
   * measured NO background-task concept (turn end = `turn.completed` + exit 0,
   * nothing survives the turn).
   */
  backgroundTasks: boolean;
  /**
   * Fidelity of forking a session into an independent branch. 'full' = fork
   * carries complete conversation state (Claude: session-JSONL canonical store
   * shared by both transmission modes). 'partial' = fork exists with caveats
   * (e.g. Codex app-server `thread/fork` does not inherit the runtime model
   * override — re-reads config default). 'none' = no fork surface (e.g. Codex
   * `exec --json`).
   */
  forkFidelity: 'full' | 'partial' | 'none';
  /**
   * Standalone file rewind to a message checkpoint (`rewindFiles`). Claude:
   * both engines implement it (Story 32.5 for CLI). Codex: surface-dependent
   * (app-server `thread/rollback` trims the thread; file restore semantics are
   * the 41.3 adapter's call).
   */
  rewindTail: boolean;
  /**
   * Mid-turn interactive tool approval via a server→client request/response
   * channel (the `canUseTool` seam). Claude: both engines (SDK callback / PTY
   * dialog bridge). Codex: app-server `requestApproval` yes / `exec --json` no.
   */
  interactiveApproval: boolean;
  /**
   * Turn-only interrupt: stop the CURRENT turn's generation while keeping the
   * persistent session alive (`interrupt?.()`). Claude SDK: true (persistent
   * stream control channel). Claude CLI: false (cancel = abortController → PTY
   * Ctrl+C, tears the per-turn process down). Codex: app-server
   * `turn/interrupt` yes / `exec --json` no.
   */
  turnInterrupt: boolean;
  /**
   * Switch the model on the LIVE session without recreating it
   * (`setModel?.()`). Claude SDK: true. Claude CLI: false (model rides the
   * next spawn payload). Codex: per-turn model parameter — the 41.3 adapter
   * decides how that maps.
   */
  runtimeModelSwitch: boolean;
  /**
   * Cross-turn process residency: the engine process can be kept alive between
   * turns and reused (`setResident?.()` + `isLive?.()`, Story 38.5). Claude
   * SDK: true. Claude CLI: false (per-turn PTY spawn). Codex: app-server is a
   * long-lived process — whether 41.3 opts into the residency registry is the
   * adapter's call.
   */
  residency: boolean;
}

/**
 * Claude Code authenticated account information.
 * Mirrors the SDK's AccountInfo type from the control-initialize response.
 */
export interface AccountInfo {
  email?: string;
  organization?: string;
  subscriptionType?: string;
  tokenSource?: string;
  apiKeySource?: string;
  // Mirrors the bundled SDK's AccountInfo.apiProvider union; `anthropicGoogleCloud`
  // arrived with agent-sdk 0.3.219 alongside the Claude 5 model generation.
  apiProvider?: 'firstParty' | 'bedrock' | 'vertex' | 'foundry' | 'anthropicAws' | 'mantle' | 'gateway' | 'anthropicGoogleCloud';
}

/**
 * In-memory account info snapshot.
 */
export interface AccountInfoResponse {
  account: AccountInfo | null;
  /** Unix ms when the value was last fetched from the SDK, or null if never */
  fetchedAt: number | null;
}

/**
 * Stream chunk for real-time message streaming
 */
export interface StreamChunk {
  sessionId: string;
  messageId: string;
  content: string;
  done: boolean;
  /**
   * Story 37.11 (AC4): true when this chunk is a PROVISIONAL screen-scrape (CLI grid card),
   * not yet replaced by the file-parsed authoritative copy. The client renders provisional
   * cards with a reduced opacity + a `live` text badge (color-independent a11y affordance) and
   * clears the distinction on the turn-end authoritative reload. Additive/optional — unset
   * (SDK mode, file-drain, reload) keeps the pre-37.11 behavior (authoritative render).
   */
  provisional?: boolean;
}

/**
 * Tool call information
 */
export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Server timestamp (ms) for timer preservation on reconnect */
  startedAt?: number;
  /**
   * Story 37.11 (AC4): true when this tool card is a PROVISIONAL screen-scrape (CLI grid).
   * A provisional tool card carries an EMPTY `input` (the screen truncates the tool input —
   * the authoritative reload supplies it), so it is the most visibly "not-yet-final" card —
   * the client renders it dimmed + `live`-badged until the reload replaces it. Additive/
   * optional — unset (SDK mode, file-drain, reload) keeps the authoritative render.
   */
  provisional?: boolean;
}

/**
 * Permission request for tool approval
 */
export interface PermissionRequest {
  id: string;
  sessionId: string;
  toolCall: ToolCall;
  requiresApproval: boolean;
  /**
   * When true, the client renders this permission as an INDEPENDENT card (like an
   * AskUserQuestion card) instead of attaching it to a preceding tool segment. Set by
   * the CLI engine path, which emits no `tool:call` event, so there is no tool card to
   * attach to. SDK mode leaves this unset (falsy) and keeps the tool-attached behavior.
   */
  standalone?: boolean;
  /**
   * A script-run launch (`hammoc_runner_spawn`, or `hammoc_session_start` — a new
   * conversation is a one-step run, Story 60.3) from a conversation whose permission
   * would leave the run waiting for approvals: the card offers the run level
   * (Auto / Bypass) instead of a plain allow, and the approval's `response` carries
   * the pick (a `RunnerRunLevel`).
   */
  runLevelChoice?: boolean;
}

/**
 * Message in a chat session
 */
export interface Message {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: Date;
  toolCalls?: ToolCall[];
  streaming?: boolean;
  /** Usage data included in message:complete for reliable delivery */
  usage?: ChatUsage;
}
