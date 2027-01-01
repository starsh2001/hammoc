import { randomUUID } from 'crypto';
import { promises as fsp } from 'fs';
import path from 'path';
import { isDeepStrictEqual } from 'util';
import type { CanUseTool, RewindFilesResult } from '@anthropic-ai/claude-agent-sdk';
import type {
  StreamCallbacks,
  ChatOptions,
  ChatResponse,
  ChatUsage,
  ChatServiceConfig,
  PermissionMode,
  EngineCapabilities,
  TrackedToolCall,
  ToolResult,
  ImageRef,
  CodexApprovalPolicy,
  EngineNotice,
} from '@hammoc/shared';
import { DEFAULT_CODEX_APPROVAL_POLICY, DEFAULT_CODEX_SANDBOX_POLICY, formatCodexAnswer } from '@hammoc/shared';
import type { ChatEngine } from './chatEngine.js';
import {
  CodexAppServerClient,
  type CodexRpcNotification,
  type CodexRpcServerRequest,
} from './codexAppServerClient.js';
import { codexCliService, parseCodexRateLimits } from './codexCliService.js';
import { sessionService } from './sessionService.js';
import { answerWithheldNotice, readCodexTurnToolCalls, type CodexRecordedToolCall } from './codexHistoryParser.js';
import { existingRolloutForm, rolloutTextSize } from './codexRolloutFile.js';
import { projectService } from './projectService.js';
import { preferencesService } from './preferencesService.js';
import { codexImageRefFromBase64, codexImageRefFromDataUrl, codexImageRefFromFile } from '../utils/codexImageRef.js';
import { buildCodexInstructions, resolveTemplateVariables } from './workspaceContext.js';
import { codexToolFailureReason, parseCodexError } from '../utils/codexErrors.js';
import { SDKError, SDKErrorCode, AbortedError } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('codexChatEngine');

// Thread policies are per-call ChatOptions since Story 41.4 (the user-facing
// sandbox/approval controls). Absent ⇒ the 41.3 pinned defaults from shared
// (`untrusted` × `workspace-write` — the live-proven combo, SM decision 6).
// The per-turn process lifecycle re-asserts them on every turn's thread/resume,
// so mid-session switching needs no extra mechanism ([observed] param echo).

/** Fallback settle window after `turn/interrupt` when the expected
 *  `status:"interrupted"` turn/completed never arrives. */
const ABORT_SETTLE_FALLBACK_MS = 5000;

/** thread/resume + thread/fork load the WHOLE rollout from disk before
 *  answering — a screenshot-heavy transcript of hundreds of MB takes codex
 *  tens of seconds just to read (observed ~40s at 537MB, 2026-09-13). The
 *  default 30s RPC timeout made every resume of such a session fail into the
 *  fresh-thread fallback (context silently lost), so these two calls get a
 *  window sized to the disk load, not to a wedged-process probe. */
const THREAD_LOAD_TIMEOUT_MS = 180_000;
/** RU-08 v2 #51: how long a mid-turn death waits on the rollout read before
 *  treating the turn as one that may have run a tool. */
const ROLLOUT_TOOL_READ_LIMIT_MS = 2000;
/** Bound on `model/list` pages read for the speed-tier check (RU-08 v2 #31). */
const MODEL_CATALOG_MAX_PAGES = 10;

// THREAD_ECHO_EXCLUDED: thread/resume and thread/fork are sent with
// `excludeTurns: true`. Without it the answer echoes the WHOLE thread
// (`thread.turns`) as one JSON line, which Hammoc never reads — only
// thread.id, model and reasoningEffort. Measured 2026-10-07 on a 1.06GB
// rollout with codex 0.159.3: a 462MB line, a 1.76s event-loop stall and the
// server growing to 3.2GB on EVERY turn of that session; with the flag the
// same resume answers in a few KB, 16ms worst stall, no growth. An older
// codex that predates the field ignores it (unknown params are dropped —
// `persistExtendedHistory` above is not in 0.159.3's schema either), and its
// giant echo still lands on the worker parse in codexAppServerClient.

/** Observed notification param shapes (run5/run6 live captures + generated schema). */
interface CodexItem {
  type: string; // 'userMessage' | 'agentMessage' | 'commandExecution' | 'fileChange' | 'mcpToolCall' | 'imageGeneration' | …
  id: string;
  text?: string; // agentMessage
  phase?: string; // agentMessage: 'final_answer' | 'commentary' …
  /** agentMessage: 'async' marks a non-blocking question (request_user_input_async). */
  delivery?: string | null;
  /** agentMessage (0.177+): `display.mode` hide / block withholds the answer — see answerWithheldNotice. */
  moderation?: unknown;
  /** agentMessage (delivery 'async'): the question payload ([observed] 0.159.3 {title, options?: string[]}). */
  questions?: Array<{ title?: string; options?: string[] | null }> | null;
  command?: string; // commandExecution
  cwd?: string; // commandExecution
  status?: string;
  aggregatedOutput?: string | null; // commandExecution (null on some Windows runs — deltas are the fallback)
  exitCode?: number | null;
  /** fileChange: the patch payload ([observed] {path, kind:{type:'add'|…}, diff}) */
  changes?: Array<{ path?: string; kind?: { type?: string } | string; diff?: string }>;
  /** mcpToolCall: MCP result envelope — `content` is the MCP content-block array. */
  result?: unknown;
  /** mcpToolCall: {code?, message?} when the call failed. */
  error?: unknown;
  /** dynamicToolCall: the tool's output blocks (inputText / inputImage). */
  contentItems?: unknown;
  /** imageView: the local absolute path the model looked at — the item's ONLY
   *  payload besides type/id (probe [observed] 0.153.4, plain path, no URI). */
  path?: string;
  /** imageGeneration: the absolute path the CLI already wrote the PNG to. */
  savedPath?: string | null;
  /** imageGeneration: the model's rewritten prompt. */
  revisedPrompt?: string | null;
  [key: string]: unknown;
}

/**
 * ThreadItem types that are NOT tool activity. Everything else becomes a tool
 * card.
 *
 * Deliberately a DENYLIST. The v2 item union is 18 variants wide at codex
 * 0.144.5 and grows upstream; the original three-type allowlist meant every
 * tool Codex shipped after `mcpToolCall` was invisible in Hammoc — image
 * generation, web search, image view, dynamic (plugin) tools, sub-agent
 * activity, all of it silently dropped with no card and no trace. Inverting the
 * rule changes the failure mode for an unknown future item from "renders not at
 * all" to "renders generically", which is the one a user can actually report.
 *
 * The members here each have their own channel or no display meaning:
 * userMessage is the prompt echo, agentMessage/reasoning stream as text and
 * thinking, hookPrompt is injected context, and the review/compaction markers
 * are turn lifecycle rather than actions. `plan` is the one honest gap — it is
 * message-shaped (a text body, not a call) and has no channel yet.
 */
const NON_TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  'userMessage',
  'agentMessage',
  'hookPrompt',
  'reasoning',
  'plan',
  'enteredReviewMode',
  'exitedReviewMode',
  'contextCompaction',
]);

/** Whether an item/started|completed payload should surface as a tool card. */
function isToolItem(item: CodexItem): boolean {
  return typeof item.type === 'string' && !NON_TOOL_ITEM_TYPES.has(item.type);
}

/** An agentMessage that carries a request_user_input_async question payload. */
function isAsyncQuestion(item: CodexItem): boolean {
  return item.delivery === 'async' && Array.isArray(item.questions) && item.questions.length > 0;
}

/**
 * The message an async-question answer is sent as (the card answers by question
 * text). The shared format tells Codex what is being answered and is how the
 * restored transcript tells a card answer from an unrelated message. '' = unanswered.
 */
function formatAsyncAnswer(questions: Array<{ title: string }>, byText: Record<string, unknown>): string {
  return formatCodexAnswer(
    questions.map((q) => q.title),
    questions.map((q) => {
      const a = byText[q.title];
      return Array.isArray(a) ? a.map(String).join(', ') : typeof a === 'string' ? a : '';
    }),
  );
}

interface CodexTokenUsageBlock {
  totalTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
}

interface CodexTokenUsage {
  total?: CodexTokenUsageBlock;
  last?: CodexTokenUsageBlock;
  modelContextWindow?: number;
}

/** One `model/list` row as the engine uses it (fetchModelCatalog). */
interface CodexCatalogEntry {
  id: string;
  isDefault: boolean;
  /** Speed tier ids the model advertises (RU-08 v2 #31). */
  tiers: Set<string>;
  /** Reasoning levels the model lists — empty when the row lists none. */
  efforts: Set<string>;
  defaultEffort?: string;
}

/** Test seam: the transport surface the engine drives (subset of CodexAppServerClient). */
export interface CodexClientLike {
  start(): Promise<void>;
  request(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  respond(id: number | string, result: unknown): void;
  onNotification(handler: (n: CodexRpcNotification) => void): void;
  setServerRequestHandler(handler: (req: CodexRpcServerRequest) => boolean): void;
  shutdown(): Promise<void>;
  /** Resolves when the app-server process exits (immediately if already exited). */
  waitForExit(timeoutMs?: number): Promise<boolean>;
  /** Exit code/signal once exited (null before). */
  getExitInfo(): { code: number | null; signal: NodeJS.Signals | null } | null;
  /** Resolves once the exited process's stdout has been read to its end (bounded). */
  outputSettled?(): Promise<void>;
}

/** DI hooks — production defaults spawn the real transport / resolve the real binary. */
export interface CodexChatEngineDeps {
  clientFactory?: (opts: { binaryPath: string; cwd: string; configOverrides?: string[] }) => CodexClientLike;
  resolveBinary?: () => string | null;
  /** Effective concurrent sub-agent limit for a working directory (project override > global > absent). */
  resolveMaxAgentThreads?: (cwd: string) => Promise<number | undefined>;
  /** Whether Codex asks without waiting (`codexAsyncQuestions`); false = questions wait for their answer. */
  resolveAsyncQuestions?: () => Promise<boolean>;
  /** The spawn override giving Windows a sandbox when the user's Codex config names none (undefined = none). */
  resolveWindowsSandboxOverride?: (cwd: string | undefined) => Promise<string | undefined>;
  /** BS-38: the context builder's `additionalContext` for a new thread (null = none / failed). */
  resolveSessionStartContext?: (cwd: string) => Promise<string | null>;
  /** BS-38: deployed Hammoc-owned Codex skill folders, one per skill. */
  resolveBundledSkillDirs?: () => Promise<string[]>;
  /** RU-08 v2 #51: a thread's rollout file when its binding did not name it (null = not found). */
  resolveRolloutPath?: (projectSlug: string, threadId: string) => Promise<string | null>;
}

/** BS-38: the Hammoc MCP server's name inside a Codex thread (same as the Claude side). */
const HAMMOC_MCP_SERVER = 'hammoc';

/**
 * The under-development Codex feature that offers the blocking `request_user_input`
 * in Default mode. Under development upstream — re-measure it on every bump of the
 * pinned Codex (codex-upstream-contract.md, "Blocking questions in Default mode").
 */
const BLOCKING_QUESTION_FEATURE = 'default_mode_request_user_input';

/**
 * BS-38: the thread `config` override that attaches Hammoc's MCP server to ONE
 * thread binding ([observed] 0.159.3: thread/start|resume|fork all take it;
 * nothing is persisted, so every turn re-sends it). Not `required` — a failed
 * connection must never fail the turn.
 */
function hammocMcpThreadConfig(hammocMcp: { url: string; token: string }): Record<string, unknown> {
  return {
    [`mcp_servers.${HAMMOC_MCP_SERVER}`]: {
      url: hammocMcp.url,
      http_headers: { Authorization: `Bearer ${hammocMcp.token}` },
      required: false,
    },
  };
}

/**
 * BS-44: the one place a Hammoc approval policy becomes Codex's pair. `auto`
 * is `on-request` with the approval auto-review answering; every other value
 * goes out as itself with the human as reviewer — named on every binding so a
 * thread that ran Auto never keeps the reviewer after a switch (the field is
 * sticky across turns: "this thread and subsequent turns", schema 0.159.3).
 */
export function codexApprovalWire(policy: CodexApprovalPolicy): {
  approvalPolicy: Exclude<CodexApprovalPolicy, 'auto'>;
  approvalsReviewer: 'user' | 'auto_review';
} {
  return policy === 'auto'
    ? { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' }
    : { approvalPolicy: policy, approvalsReviewer: 'user' };
}

const AUTO_REVIEW_TARGET_MAX = 160;

/** What an auto-review judged, as one short line (schema 0.159.3 GuardianApprovalReviewAction). */
function autoReviewTarget(action: Record<string, unknown>): string {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  let target: string;
  switch (action.type) {
    case 'mcpToolCall':
      target = str(action.server) && action.server !== HAMMOC_MCP_SERVER
        ? `${str(action.server)}/${str(action.toolName)}`
        : str(action.toolName);
      break;
    case 'command':
      target = str(action.command);
      break;
    case 'execve':
      target = Array.isArray(action.argv) && action.argv.length > 0 ? action.argv.map(String).join(' ') : str(action.program);
      break;
    case 'applyPatch':
      target = Array.isArray(action.files) ? action.files.map((f) => String(f).split(/[\\/]/).pop()).join(', ') : '';
      break;
    case 'networkAccess':
      target = str(action.target) || str(action.host);
      break;
    case 'requestPermissions':
      target = str(action.reason);
      break;
    default:
      target = '';
  }
  target = target.replace(/\s+/g, ' ').trim() || str(action.type) || '-';
  return target.length > AUTO_REVIEW_TARGET_MAX ? `${target.slice(0, AUTO_REVIEW_TARGET_MAX - 1)}…` : target;
}

/** BS-44: an `item/autoApprovalReview/completed` payload as an engine status line. */
export function autoReviewNotice(p: Record<string, unknown>): Extract<EngineNotice, { kind: 'auto_review' }> {
  const review = (p.review ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return {
    kind: 'auto_review',
    status: str(review.status) ?? 'unknown',
    ...(str(review.riskLevel) && { riskLevel: str(review.riskLevel) }),
    ...(str(review.userAuthorization) && { userAuthorization: str(review.userAuthorization) }),
    target: autoReviewTarget((p.action ?? {}) as Record<string, unknown>),
    ...(str(review.rationale) && { rationale: str(review.rationale) }),
  };
}

/**
 * CodexChatEngine — the Codex domain adapter behind the ChatEngine seam
 * (Epic 41, Story 41.3).
 *
 * Transmission surface: `codex app-server` (SM decision 1 — the only surface
 * with the approval request/response channel, streaming deltas, and
 * `turn/interrupt`). Lifecycle: PER-TURN process (SM decision 2 — the shape the
 * CLI PTY engine already proved behind this seam): spawn → handshake →
 * `thread/start` (new) or `thread/resume` (resume) → `turn/start` → consume
 * notifications → turn end → shutdown. Rollout JSONL carries cross-turn state.
 *
 * Event translation (AC1): v2 typed notifications → the existing
 * `StreamCallbacks` fan-out; the Hammoc sessionId for a Codex session IS the
 * Codex threadId (SM decision 3), delivered via `onSessionInit` into the
 * existing rekey/buffer machinery unchanged.
 *
 * Codex has NO background-task concept (41.1 [observed]) — this engine never
 * touches `backgroundTracker`, and turn end is unambiguous (`turn/completed`
 * + process exit 0, the dual gate).
 */
export class CodexChatEngine implements ChatEngine {
  /**
   * Story 41.3 (Task 5.6) — the Codex capability vector, pinned from the 41.1
   * measured contract + SM decisions. Per-field rationale lives in the story's
   * Dev Notes ("Codex capability vector"); the engineCapabilities.test.ts
   * cross-check enforces declaration ⇔ optional-member consistency (no
   * `interrupt?`/`setModel?`/`setResident?`/`isLive?` members here, so
   * turnInterrupt/runtimeModelSwitch/residency MUST be false).
   */
  readonly capabilities: EngineCapabilities = {
    backgroundTasks: false,
    forkFidelity: 'partial',
    rewindTail: false,
    interactiveApproval: true,
    turnInterrupt: false,
    runtimeModelSwitch: false,
    residency: false,
  };

  /** Always null — Codex has no inline rewind-before-send path (blocked upstream in 41.3). */
  rewindWarning: string | null = null;

  private readonly workingDirectory?: string;
  /**
   * Stored WITHOUT engine effect (honestly inert — Task 5.7): Codex's input
   * controls are the sandbox × approval-policy axes (pinned above), not
   * Claude's permission-mode axis. Story 41.4 designs the Codex-native
   * controls; conflating the two vocabularies is explicitly forbidden.
   */
  private permissionMode: PermissionMode;
  private readonly deps: Required<CodexChatEngineDeps>;
  /**
   * Live-turn steering delegate — bound inside sendMessageWithCallbacks (it
   * closes over that turn's client/threadId/turnId locals) and cleared in its
   * finally, so `steer()` can only ever reach a turn that is actually running
   * on this per-turn process. Null between turns ⇒ steer() rejects and the
   * caller falls back to a next-turn path.
   */
  private activeSteer: ((text: string) => Promise<void>) | null = null;

  constructor(config: ChatServiceConfig = {}, deps: CodexChatEngineDeps = {}) {
    this.workingDirectory = config.workingDirectory;
    this.permissionMode = config.permissionMode ?? 'default';
    this.deps = {
      clientFactory: deps.clientFactory ?? ((opts) => new CodexAppServerClient(opts)),
      resolveBinary: deps.resolveBinary ?? (() => codexCliService.resolveCodexPath()),
      resolveMaxAgentThreads: deps.resolveMaxAgentThreads
        ?? ((cwd) => projectService.getEffectiveCodexMaxAgentThreads(cwd)),
      resolveAsyncQuestions: deps.resolveAsyncQuestions
        ?? (async () => (await preferencesService.readPreferences()).codexAsyncQuestions === true),
      resolveWindowsSandboxOverride: deps.resolveWindowsSandboxOverride
        ?? (async (cwd) => (process.platform === 'win32' ? codexCliService.windowsSandboxOverride(cwd) : undefined)),
      // Lazy imports: both services sit in the harness/MCP module graph, which
      // reaches back into the websocket handler that constructs this engine.
      resolveSessionStartContext: deps.resolveSessionStartContext
        ?? (async (cwd) => (await import('./contextBuilderService.js')).contextBuilderService.runSessionStartScript(cwd)),
      resolveBundledSkillDirs: deps.resolveBundledSkillDirs
        ?? (async () => (await import('./bundledSkillsSyncService.js')).bundledSkillsSyncService.listCodexSkillDirs()),
      resolveRolloutPath: deps.resolveRolloutPath
        ?? ((projectSlug, threadId) => sessionService.getCodexRolloutPath(projectSlug, threadId)),
    };
  }

  /**
   * BS-38: the thread `config` carrying Hammoc's MCP server — or undefined when the
   * user's own Codex config already defines `mcp_servers.hammoc`. Codex MERGES the
   * thread config into a same-named entry ([observed]: a stdio entry then fails the
   * whole request with "url is not supported for stdio"), so on a clash Hammoc steps
   * aside; an unreadable config is treated the same way (the safe side).
   */
  private async hammocMcpConfig(
    client: CodexClientLike,
    hammocMcp: { url: string; token: string },
    sessionLabel: string,
  ): Promise<Record<string, unknown> | undefined> {
    try {
      const read = (await client.request('config/read', { cwd: this.workingDirectory })) as {
        config?: { mcp_servers?: Record<string, unknown> | null };
      };
      if (read?.config?.mcp_servers && Object.prototype.hasOwnProperty.call(read.config.mcp_servers, HAMMOC_MCP_SERVER)) {
        log.warn(`Hammoc MCP not attached to codex session ${sessionLabel}: the user's Codex config already defines mcp_servers.${HAMMOC_MCP_SERVER}`);
        return undefined;
      }
    } catch (err) {
      log.warn(`Hammoc MCP not attached to codex session ${sessionLabel}: config/read failed (${err instanceof Error ? err.message : String(err)})`);
      return undefined;
    }
    return hammocMcpThreadConfig(hammocMcp);
  }

  /**
   * This process's model catalog, by model id — or null when it cannot be read
   * (then nothing is known and callers send what they would have sent).
   * Hidden models are included (a config may name one); pages are followed.
   *
   * RU-08 v2 #31 reads the speed tiers: upstream silently runs an unadvertised
   * tier as `unset` ([observed] BS-31 (e) · G-3 batch 25: a model outside the
   * catalog ran `priority` as `unset`), so the engine — the one place every
   * tier is sent from, selector, runner, schedule and chain alike — must know.
   * RU-08 v2 #48 reads Codex's own default model and each model's levels (see
   * resolveConfigDefaultOverrides).
   */
  private async fetchModelCatalog(client: CodexClientLike): Promise<Map<string, CodexCatalogEntry> | null> {
    const catalog = new Map<string, CodexCatalogEntry>();
    let cursor: string | undefined;
    try {
      for (let page = 0; page < MODEL_CATALOG_MAX_PAGES; page++) {
        const result = (await client.request('model/list', { includeHidden: true, ...(cursor ? { cursor } : {}) })) as {
          data?: unknown;
          nextCursor?: unknown;
        } | null;
        if (!Array.isArray(result?.data)) return null;
        for (const raw of result.data) {
          const m = raw as {
            id?: unknown; model?: unknown; serviceTiers?: unknown; isDefault?: unknown;
            supportedReasoningEfforts?: unknown; defaultReasoningEffort?: unknown;
          } | null;
          const ids = (list: unknown, key: string) => new Set(
            (Array.isArray(list) ? list : [])
              .map((t) => (t as Record<string, unknown> | null)?.[key])
              .filter((id): id is string => typeof id === 'string' && id.length > 0),
          );
          const name = typeof m?.id === 'string' && m.id ? m.id : typeof m?.model === 'string' && m.model ? m.model : '';
          if (!name) continue;
          const entry: CodexCatalogEntry = {
            id: name,
            isDefault: m?.isDefault === true,
            tiers: ids(m?.serviceTiers, 'id'),
            efforts: ids(m?.supportedReasoningEfforts, 'reasoningEffort'),
            ...(typeof m?.defaultReasoningEffort === 'string' && m.defaultReasoningEffort
              ? { defaultEffort: m.defaultReasoningEffort } : {}),
          };
          for (const id of [m?.id, m?.model]) if (typeof id === 'string' && id) catalog.set(id, entry);
        }
        if (typeof result.nextCursor !== 'string' || !result.nextCursor) return catalog;
        cursor = result.nextCursor;
      }
      return null; // more pages than any real catalog — treat as unknown
    } catch (err) {
      log.debug(`Codex model/list unavailable: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * RU-08 v2 #48 — what "Default (Codex config)" means on a RESUMED thread.
   *
   * A turn/start model or effort override is sticky per thread and survives a
   * resume, and nothing resets it ([observed] BS-13 run11 on 0.144.5 and again
   * on 0.164.0, 2026-12-09: a `model:null, effort:null` turn kept the pinned
   * `gpt-6.1-sol/low`; a turn naming the config's `gpt-6-astra/xhigh` moved the
   * pin there). So omission alone runs a thread that once had an explicit pick
   * on that old pick forever. For each axis the turn leaves at Default, this
   * reads what Codex's config resolves to NOW — `config/read {cwd}` in this
   * turn's own process (the project layer included), the catalog's default
   * model when the config names none, the config's `model_reasoning_effort`
   * (else the turn model's catalog default level; a level the turn model does
   * not list falls back to that default) — and returns it when the thread's pin
   * (the resume echo) differs. A thread that never had an override resolves the
   * config on resume, so its echo matches and nothing is sent (unchanged).
   * Nothing is stored: the value is read for this turn and re-read next turn.
   * Unreadable config or catalog: nothing is re-asserted (no guessed value).
   */
  private async resolveConfigDefaultOverrides(
    client: CodexClientLike,
    selection: { model?: string; effort?: string },
    pinned: { model?: string; effort?: string },
    catalog: () => Promise<Map<string, CodexCatalogEntry> | null>,
  ): Promise<{ model?: string; effort?: string }> {
    if (selection.model && selection.effort) return {};
    let config: { model?: unknown; model_reasoning_effort?: unknown } | undefined;
    try {
      const result = (await client.request('config/read', { cwd: this.workingDirectory })) as
        | { config?: { model?: unknown; model_reasoning_effort?: unknown } }
        | undefined;
      config = result?.config;
    } catch (err) {
      log.warn(`Codex config/read failed — a Default axis keeps the thread's pinned value this turn (${err instanceof Error ? err.message : String(err)})`);
      return {};
    }
    const configModel = typeof config?.model === 'string' && config.model ? config.model : undefined;
    const configEffort = typeof config?.model_reasoning_effort === 'string' && config.model_reasoning_effort
      ? config.model_reasoning_effort : undefined;

    let defaultModel = configModel;
    if (!selection.model && !defaultModel) {
      const cat = await catalog();
      defaultModel = cat ? [...cat.values()].find((e) => e.isDefault)?.id : undefined;
      if (!defaultModel) log.warn('Codex default model unknown — a Default model keeps the thread\'s pinned value this turn');
    }
    const out: { model?: string; effort?: string } = {};
    if (!selection.model && defaultModel && defaultModel !== pinned.model) out.model = defaultModel;

    if (!selection.effort) {
      const turnModel = selection.model ?? out.model ?? pinned.model;
      // The catalog is read only when it can change the answer — an unpinned
      // thread whose echo already matches the config costs one config read. A
      // turn model other than the pinned one (re-asserted, or picked for this
      // turn) needs its own level list: the config level may not be on it
      // (RU-08 v2 verify48 신규-B).
      const needsCatalog = !configEffort || configEffort !== pinned.effort || turnModel !== pinned.model;
      const entry = needsCatalog && turnModel ? (await catalog())?.get(turnModel) : undefined;
      const configFits = configEffort && (!entry || entry.efforts.size === 0 || entry.efforts.has(configEffort));
      const target = configFits ? configEffort : entry?.defaultEffort;
      if (target && target !== pinned.effort) out.effort = target;
    }
    return out;
  }

  /**
   * BS-38: register the Hammoc-owned skill folders for this process
   * (`skills/extraRoots/set` — process-scoped, nothing written to disk, so every
   * per-turn process re-registers). One root per skill, so a skill whose name the
   * user or the project already provides is left out ([observed]: Codex lists both
   * copies side by side otherwise) — the user's own copy wins.
   */
  private async registerBundledSkills(client: CodexClientLike): Promise<void> {
    try {
      const dirs = await this.deps.resolveBundledSkillDirs();
      if (dirs.length === 0) return;
      const listed = (await client.request('skills/list', { cwds: [this.workingDirectory] })) as {
        data?: Array<{ skills?: Array<{ name?: string }> }>;
      };
      const taken = new Set((listed?.data ?? []).flatMap((e) => e.skills ?? []).map((s) => s.name));
      const roots = dirs.filter((dir) => !taken.has(path.basename(dir)));
      if (roots.length === 0) return;
      await client.request('skills/extraRoots/set', { extraRoots: roots });
    } catch (err) {
      log.warn(`Hammoc skills not registered for codex turn: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    // Inert by design — see the field doc-comment.
    this.permissionMode = mode;
  }

  /** Mid-turn steering (ChatEngine.steer) — see the activeSteer field doc. */
  async steer(content: string): Promise<void> {
    if (!this.activeSteer) {
      throw new Error('steer: no active codex turn');
    }
    await this.activeSteer(content);
  }

  async rewindFiles(_params: { sessionId: string; messageUuid: string; dryRun?: boolean }): Promise<RewindFilesResult> {
    // Codex has no file-checkpoint mechanism: `thread/rollback` trims
    // conversation turns and explicitly does NOT revert disk files
    // (codex-upstream-contract.md AC3). capabilities.rewindTail = false.
    return {
      canRewind: false,
      error: 'Codex sessions have no file-checkpoint mechanism — file rewind is not supported.',
    };
  }

  async sendMessageWithCallbacks(
    content: string,
    callbacks: StreamCallbacks,
    options: ChatOptions = {},
    canUseTool?: CanUseTool,
    onRawMessage?: (messageType: string) => void
    // CLI-only presentation callbacks (onGenerationProgress/onPhase/onScreenFrame/
    // screenFrameThrottleMs) and backgroundTracker/onPermissionModeSync are
    // deliberately not consumed: token streaming is real (no progress counter
    // needed), there is no PTY screen, and Codex has no background tasks.
    // Story 46.3: stopGuard is likewise not consumed — no SDK hook channel here.
  ): Promise<ChatResponse> {
    if (!this.workingDirectory) {
      throw new SDKError('CodexChatEngine requires a workingDirectory', SDKErrorCode.INVALID_REQUEST);
    }
    const binaryPath = this.deps.resolveBinary();
    if (!binaryPath) {
      throw new SDKError(
        'Codex is not installed — install it from Settings > Account > Codex',
        SDKErrorCode.SERVICE_UNAVAILABLE
      );
    }
    const abortSignal = options.abortController?.signal;
    if (abortSignal?.aborted) throw new AbortedError();

    // Manual compaction. The app-server has no slash commands: `/compact` — what
    // the context gauge sends, and the Codex TUI's own name for it — maps to
    // `thread/compact/start`, which runs the compaction as a turn of its own
    // ([observed] 0.159.3: turn/started → contextCompaction item started →
    // completed → turn/completed, no user message recorded). Only an existing
    // thread has anything to compact; on a new one the text goes to the model.
    const compactOnly = content.trim() === '/compact' && !!options.resume && !options.forkSession;

    // Story 41.4: Codex-native policy axes ride ChatOptions (absent ⇒ pinned defaults).
    const approvalPolicy = options.codexApprovalPolicy ?? DEFAULT_CODEX_APPROVAL_POLICY;
    const sandboxPolicy = options.codexSandboxPolicy ?? DEFAULT_CODEX_SANDBOX_POLICY;
    const approvalWire = codexApprovalWire(approvalPolicy);

    // Runtime config rides the spawn as `-c` overrides, so it applies to every
    // turn (new, resume, fork) — thread/start params would only reach new threads.
    // A settings read failure must not block the turn: fall back to codex's own config.
    const maxAgentThreads = await this.deps.resolveMaxAgentThreads(this.workingDirectory).catch((err) => {
      log.warn('codex sub-agent limit unresolved — using codex config', err);
      return undefined;
    });
    // Questions wait for their answer (the blocking request_user_input, as a
    // Claude question does) unless the user chose async questions. Default mode
    // offers the blocking tool only behind an under-development feature
    // ([observed] 0.159.3: without it the call fails "request_user_input is
    // unavailable in Default mode"), so the feature rides the spawn too — with
    // its startup warning suppressed. Async leaves both out: Codex asks with
    // request_user_input_async and keeps working.
    const asyncQuestions = await this.deps.resolveAsyncQuestions().catch((err) => {
      log.warn('codex question mode unresolved — questions wait for their answer', err);
      return false;
    });
    // A write sandbox on Windows needs `windows.sandbox` in Codex's config; without one Codex
    // silently runs it read-only. Named on the spawn only when the user's config names none
    // (codexCliService.windowsSandboxOverride) — their config.toml stays untouched.
    const windowsSandbox = await this.deps.resolveWindowsSandboxOverride(this.workingDirectory).catch((err) => {
      log.warn('codex Windows sandbox unresolved — none named for this turn', err);
      return undefined;
    });
    const configOverrides = [
      ...(maxAgentThreads !== undefined ? [`agents.max_concurrent_threads_per_session=${maxAgentThreads}`] : []),
      ...(asyncQuestions ? [] : [`features.${BLOCKING_QUESTION_FEATURE}=true`, 'suppress_unstable_features_warning=true']),
      ...(windowsSandbox ? [windowsSandbox] : []),
    ];

    // The account this turn's process authenticates as — it reads the credential once at start.
    // Its usage pushes describe that account, not whichever one is signed in later (SR-A v2 #20).
    const turnAccountId = codexCliService.currentAccountId();
    const client = this.deps.clientFactory({ binaryPath, cwd: this.workingDirectory, configOverrides });

    let threadId = '';
    let turnId = '';
    let effectiveModel = options.model;
    // BS-13: the level this turn EFFECTIVELY runs at — the explicit selection
    // when present (the turn/start override wins and becomes the thread's new
    // sticky binding), else the thread-binding response echo (`reasoningEffort`
    // — sticky-aware on resume, config-resolved on start/fork [observed
    // 2026-07-17]). Rides ChatUsage so the client can display the truth even
    // after a cleared selection (the engine has no reset carrier).
    let effectiveEffort = options.codexEffort;
    /** The model / level turn/start carries: the explicit selection, else — on a
     *  resumed thread pinned elsewhere — the config default that releases the pin
     *  (RU-08 v2 #48). Undefined = omitted (the engine's own resolution). */
    let turnModel = options.model;
    let turnEffort = options.codexEffort;
    /** BS-31 tier this turn runs at — the selection, cleared when the turn's
     *  model does not advertise it (RU-08 v2 #31). `''` = default. */
    let appliedServiceTier = options.codexServiceTier ?? '';
    let settled = false;
    let lastTokenUsage: CodexTokenUsage | null = null;
    /** Ordered final agent message texts (authoritative full text from item/completed). */
    const agentTexts: string[] = [];
    /** Fallback: accumulated deltas per agentMessage item (when no completed text arrives). */
    const agentDeltas = new Map<string, string>();
    /** Accumulated tool output deltas per item id (completed item may carry aggregatedOutput:null). */
    const toolOutputs = new Map<string, string>();
    /**
     * Tool items by id, cached from item/started. The fileChange approval
     * request carries NO patch content — its params are ONLY
     * {threadId, turnId, itemId, reason?, grantRoot?} (41.4 probe [observed],
     * matching the generated schema). The changes array ({path, kind, diff})
     * rides the PRECEDING item/started fileChange item; the approval's itemId
     * equals the item id (the 41.1 correlation key), so this cache is the
     * approval bridge's input source.
     */
    const startedItems = new Map<string, CodexItem>();
    /**
     * RU-08 v2 #51: what a mid-turn death needs to tell whether the turn already
     * ran a tool — the thread's rollout (the binding's `thread.path`), its size
     * before this Hammoc turn's first Codex turn started (undefined = no Codex
     * turn started), and every Codex turn id this Hammoc turn ran.
     */
    let rolloutPath: string | null = null;
    let turnStartByte: number | undefined;
    const codexTurnIds = new Set<string>();
    let terminalError: SDKError | null = null;
    let abortTimer: NodeJS.Timeout | null = null;

    /**
     * Turns tool-produced image bytes into URLs the client can fetch. Bound to
     * the LIVE threadId (read at call time — items only arrive after the thread
     * is bound), so a picture lands in the same session image directory an
     * attachment would, and dedupes against one if it is the same bytes.
     */
    const projectSlug = sessionService.encodeProjectPath(this.workingDirectory);
    const projectDir = sessionService.getProjectDir(projectSlug);
    const imageSink: CodexImageSink = {
      fromBase64: (data, mimeType, name) =>
        threadId ? codexImageRefFromBase64(data, mimeType, name, { projectSlug, projectDir }, threadId) : null,
      fromDataUrl: (dataUrl, name) =>
        threadId ? codexImageRefFromDataUrl(dataUrl, name, { projectSlug, projectDir }, threadId) : null,
      fromFile: (filePath, name) =>
        threadId ? codexImageRefFromFile(filePath, name, { projectSlug, projectDir }, threadId) : null,
    };

    let settleResolve!: (r: ChatResponse) => void;
    let settleReject!: (e: Error) => void;
    const turnDone = new Promise<ChatResponse>((resolve, reject) => {
      settleResolve = resolve;
      settleReject = reject;
    });

    // Mid-turn steering (ChatEngine.steer): `turn/steer` injects extra user
    // input into the ACTIVE turn — `expectedTurnId` is the protocol's own
    // precondition (the request fails if that turn is no longer the active
    // one), so a lost race here surfaces as a rejection, never a stray new
    // turn. Bound before turn/start; the ids are closure-read at call time,
    // so a steer that arrives before turn/started resolves the ids rejects.
    //
    // Async questions (request_user_input_async) extend this: the Hammoc turn
    // stays open while one is unanswered, so between Codex turns `deliver`
    // starts the NEXT Codex turn on this thread instead — the answer (or any
    // message typed meanwhile) reaches Codex the way it expects: as the user's
    // next message.
    /** True from turn/start until our turn/completed. */
    let turnActive = false;
    /** Async question item ids still awaiting the user. */
    const pendingQuestions = new Set<string>();
    /** Set when a Codex turn completed while questions were pending — the deferred finish. */
    let heldFinish: (() => void) | null = null;
    /**
     * Answers that could not be steered in: the Codex turn already ended but its
     * turn/completed is not processed yet, the next turn is still starting, or
     * the rejection came after the Hammoc turn already settled. Sent as the next Codex turn when the current one completes; when the Hammoc
     * turn ends any other way (interrupted, failed, Stop) they are handed back to
     * the user undelivered instead (owner decision RU-08 v2 #9) — delivered or
     * returned, never silently dropped. `id` is the question card's request id.
     */
    const outbox: Array<{ id: string; text: string }> = [];
    /**
     * Answer steers still awaiting their `turn/steer` response. Codex can end the
     * turn (interrupted, failed, Stop) before it answers a steer it then rejects —
     * so a settle waits for them and a late rejection still lands in the outbox
     * (RU-08 v2 #9). Bounded: every request times out, and process exit rejects it.
     */
    let answerSteersInFlight = 0;
    let settleAfterSteers: (() => void) | null = null;
    const whenAnswersLand = (settle: () => void) => {
      if (answerSteersInFlight === 0) settle();
      else settleAfterSteers = settle;
    };
    /** The settle-time half of the outbox contract: whatever is still queued never reached Codex. */
    const returnUndelivered = () => {
      if (outbox.length === 0) return;
      const answers = outbox.splice(0).map(({ id, text }) => ({ id, content: text }));
      log.info(`Codex turn ended with ${answers.length} async answer(s) undelivered — returning them to the user`);
      callbacks.onAnswersUndelivered?.(answers);
    };
    const textInput = (text: string) => ({ type: 'text', text, text_elements: [] });
    /** Report the prompt's own turn id once — follow-up turns (async-question
     * answers) are not the prompt's. */
    let turnIdReported = false;
    const reportTurnId = () => {
      if (turnIdReported || !turnId) return;
      turnIdReported = true;
      callbacks.onTurnStarted?.(turnId);
    };

    const startTurn = async (input: Array<Record<string, unknown>>) => {
      // Stop can arrive while thread binding is still awaiting its RPC response.
      // Never dispatch an initial or follow-up turn after cancellation/settlement.
      if (abortSignal?.aborted) {
        failAborted();
        return;
      }
      if (settled) return;
      if (turnStartByte === undefined) {
        // The rollout before anything this Hammoc turn asks for (RU-08 v2 #51).
        turnStartByte = await rolloutSize();
        if (abortSignal?.aborted) {
          failAborted();
          return;
        }
        if (settled) return;
      }
      turnActive = true;
      turnId = '';
      const resp = (await client.request('turn/start', {
        threadId,
        // Per-turn model override wins over config-default resolution
        // (Task 1 probe [observed]) — pass it every turn when set.
        ...(turnModel && { model: turnModel }),
        // BS-13: reasoning-effort override, same per-turn re-assert seam
        // ([observed] 2026-07-17: turn/start.effort is the ONLY carrier —
        // thread/start|resume|fork have no effort field; the override wins
        // over the config pin and is sticky per thread, so re-asserting the
        // explicit value every turn is the correct idiom; omission keeps the
        // thread's resolution — which on a resumed thread is its last
        // override, so a Default axis there carries the config default
        // instead: resolveConfigDefaultOverrides, RU-08 v2 #48).
        ...(turnEffort && { effort: turnEffort }),
        // BS-31: service tier on the per-turn, NON-sticky carrier ([observed]
        // 2026-10-03: `serviceTierForTurn` applies to this turn only and an
        // omitted field reverts to the thread/config tier — so "기본" is plain
        // omission; the sticky `serviceTier` is never written). Unadvertised ids
        // are silently dropped upstream with no warning on any channel, so the
        // tier is checked against the model's catalog entry before it is sent
        // (appliedServiceTier — RU-08 v2 #31).
        ...(appliedServiceTier && { serviceTierForTurn: appliedServiceTier }),
        input,
      })) as { turn?: { id?: string } };
      if (!turnId && resp.turn?.id) turnId = resp.turn.id;
      if (turnId) codexTurnIds.add(turnId);
      reportTurnId();
    };

    /** startTurn for a FOLLOW-UP turn: a failure ends the Hammoc turn (no turn will ever complete). */
    const continueTurn = async (input: Array<Record<string, unknown>>) => {
      try {
        await startTurn(input);
      } catch (e) {
        // The process died under the request: the turn may have run a tool already.
        if (client.getExitInfo() !== null) await surfaceRecordedToolCalls();
        fail(e instanceof SDKError ? e : parseCodexError(e));
        throw e;
      }
    };

    /**
     * Hand text to Codex as the user's next message: steer into the active
     * turn, or start the next turn when held. A question answer (`answerId` —
     * its card's request id) that misses the steer while the turn is still open
     * is queued in the outbox instead of being dropped; typed text keeps the
     * steer contract (rejection → the caller's next-turn fallback).
     */
    const deliver = async (text: string, answerId?: string) => {
      if (settled || !threadId) throw new Error('steer: no active codex turn');
      const isAnswer = answerId !== undefined;
      // An answer is the user's next message: surfaced where Codex takes it (a
      // typed steer is surfaced by the chat:steer handler instead).
      const handedOver = () => { if (isAnswer) callbacks.onUserInput?.(text); };
      if (turnActive && turnId) {
        if (isAnswer) answerSteersInFlight++;
        try {
          await client.request('turn/steer', { threadId, expectedTurnId: turnId, input: [textInput(text)] });
          handedOver();
          return;
        } catch (e) {
          // The Hammoc turn already settled while this steer was in flight —
          // its settle is waiting on us, so queue the answer to be returned.
          if (answerId !== undefined && settled) {
            outbox.push({ id: answerId, text });
            return;
          }
          if (!heldFinish && !(isAnswer && turnActive)) throw e;
        } finally {
          if (isAnswer && --answerSteersInFlight === 0 && settleAfterSteers) {
            const settle = settleAfterSteers;
            settleAfterSteers = null;
            settle();
          }
        }
      }
      if (heldFinish) {
        heldFinish = null;
        // Before the turn starts, so it precedes the output it causes.
        handedOver();
        await continueTurn([textInput(text)]);
        return;
      }
      if (answerId !== undefined && turnActive) {
        outbox.push({ id: answerId, text });
        return;
      }
      throw new Error('steer: no active codex turn');
    };
    this.activeSteer = (text) => deliver(text);

    /**
     * Park an async question on the AskUserQuestion seam (card, notifications,
     * question badge, runner park — all unchanged), then deliver the picked
     * answer as the user's next message. An empty answer is a settle (Stop,
     * stream end) — nothing is sent. The last answer releases a held turn.
     */
    const askAsync = (item: CodexItem) => {
      const questions = (item.questions ?? []).map((q) => ({ title: q.title ?? '', options: q.options ?? [] }));
      pendingQuestions.add(item.id);
      // Inside a .then so even a synchronous throw lands in the chain (and its finally).
      void Promise.resolve().then(() => canUseTool!(
        'AskUserQuestion',
        {
          questions: questions.map((q) => ({
            question: q.title,
            header: '',
            options: q.options.map((o) => ({ label: o, description: '' })),
            multiSelect: false,
          })),
          codexAsync: true,
        },
        { signal: abortSignal ?? new AbortController().signal, toolUseID: item.id, requestId: item.id }
      ))
        .then((result) => {
          const byText = result?.behavior === 'allow'
            ? ((result.updatedInput as { answers?: Record<string, unknown> })?.answers ?? {})
            : {};
          const text = formatAsyncAnswer(questions, byText);
          if (text && !settled && !abortSignal?.aborted) return deliver(text, item.id);
        })
        .catch((e) => log.warn('Async question answer not delivered:', e instanceof Error ? e.message : String(e)))
        .finally(() => {
          pendingQuestions.delete(item.id);
          if (pendingQuestions.size === 0 && heldFinish) {
            const release = heldFinish;
            heldFinish = null;
            release();
          }
        });
    };

    const mapUsage = (): ChatUsage | undefined => {
      if (!lastTokenUsage) return undefined;
      // Approximation note: `last` is the final API call of the turn — its
      // inputTokens reflect the full context of that call (the number that
      // matters for context-window tracking). Per-turn output across a
      // multi-call tool loop is not directly exposed by the v2 protocol.
      const src = lastTokenUsage.last ?? lastTokenUsage.total ?? {};
      const cached = src.cachedInputTokens ?? 0;
      return {
        inputTokens: Math.max(0, (src.inputTokens ?? 0) - cached),
        outputTokens: src.outputTokens ?? 0,
        cacheReadInputTokens: cached,
        cacheCreationInputTokens: 0,
        totalCostUSD: 0, // ChatGPT subscription pool — no per-call dollar cost (41.1 AC5)
        contextWindow: lastTokenUsage.modelContextWindow ?? 0,
        ...(effectiveModel && { model: effectiveModel }),
        ...(effectiveEffort && { codexEffort: effectiveEffort }),
      };
    };

    const finish = (response: ChatResponse) => {
      if (settled) return;
      settled = true;
      if (abortTimer) clearTimeout(abortTimer);
      whenAnswersLand(() => {
        returnUndelivered();
        callbacks.onComplete?.(response);
        settleResolve(response);
      });
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      if (abortTimer) clearTimeout(abortTimer);
      whenAnswersLand(() => {
        returnUndelivered();
        callbacks.onError?.(err);
        settleReject(err);
      });
    };

    /** Abort settles WITHOUT onError — caller-initiated, the caller's catch owns
     *  the UX (same contract as the CLI engine's onAbort). */
    const failAborted = () => {
      if (settled) return;
      settled = true;
      if (abortTimer) clearTimeout(abortTimer);
      whenAnswersLand(() => {
        returnUndelivered();
        settleReject(new AbortedError());
      });
    };

    const onAbort = () => {
      if (settled) return;
      if (threadId && turnId && turnActive) {
        // Clean cancel: turn/interrupt → the turn ends with status "interrupted"
        // (the status transition is the signal, not the ack — 41.1 [observed]).
        client.request('turn/interrupt', { threadId, turnId }).catch(() => {
          /* ack is empty; a failed interrupt falls through to the timer below */
        });
        abortTimer = setTimeout(failAborted, ABORT_SETTLE_FALLBACK_MS);
      } else {
        // No turn to interrupt yet — Stop during spawn or thread binding (a big
        // resume/fork can load for minutes). Settle now and tear the process
        // down, which releases the pending binding RPC (RU-08 v2 #8).
        failAborted();
        void client.shutdown().catch(() => {
          /* best-effort teardown — the finally repeats it */
        });
      }
    };

    /** Open the card for a tool item. The item id doubles as the tool call id
     *  (approval itemId == call_id — the 41.1 correlation key). */
    const openToolCard = (item: CodexItem) => {
      startedItems.set(item.id, item);
      const tracked: TrackedToolCall = {
        id: item.id,
        name: codexToolName(item.type),
        input: toolInputOf(item),
        status: 'pending',
        startedAt: Date.now(),
      };
      callbacks.onToolUse?.(tracked);
    };

    /** The thread's rollout size now (0 when it is not there yet or cannot be found). */
    const rolloutSize = async (): Promise<number> => {
      rolloutPath ??= await this.deps.resolveRolloutPath(projectSlug, threadId).catch(() => null);
      if (!rolloutPath) return 0;
      // ISSUE-198: in whichever form it is now (Codex unpacks a compressed rollout on resume).
      return rolloutTextSize(existingRolloutForm(rolloutPath) ?? rolloutPath).catch(() => 0);
    };

    /**
     * RU-08 v2 #51 — before a mid-turn death settles the turn, announce the tool
     * calls the turn had already set going through the tool-start channel.
     * [observed] 0.164.0 sends a shell command's `item/started` only ~0.15s after
     * the command starts (a short command: after it ends), so a death in that gap
     * left no tool start — and the engine fallback and the queue's resend, which
     * read the turn's tool count, sent the message again. The rollout records a
     * call before its command starts, so the calls it holds for this turn's
     * Codex turns are announced (by call id — the card the turn-end reload draws)
     * unless a live card already opened them. When that cannot be told (rollout
     * unknown, gone after a turn started, unreadable, a line cut off, or the read
     * outlives its limit) one generic tool start says the turn may have acted.
     * Nothing is read when no Codex turn was started. Runs once per Hammoc turn.
     */
    let recordedCallsSurfaced: Promise<void> | null = null;
    const surfaceRecordedToolCalls = (): Promise<void> => (recordedCallsSurfaced ??= (async () => {
      const fromByte = turnStartByte;
      if (fromByte === undefined || !threadId) return;
      const read = async (): Promise<CodexRecordedToolCall[] | null> => {
        // Notifications still in the pipe come first — a card they open is not repeated.
        await client.outputSettled?.();
        const recorded = rolloutPath ?? (await this.deps.resolveRolloutPath(projectSlug, threadId).catch(() => null));
        if (!recorded) return null;
        const file = existingRolloutForm(recorded) ?? recorded; // ISSUE-198: either form
        const present = await fsp.stat(file).then(
          () => true,
          (e: NodeJS.ErrnoException) => (e?.code === 'ENOENT' ? false : null),
        );
        // Gone although Codex took a turn (it writes the turn's start first): cannot be told.
        // Not there and no turn id yet: Codex recorded nothing, so no call was made.
        if (present === false) return codexTurnIds.size === 0 ? [] : null;
        if (present === null) return null;
        return readCodexTurnToolCalls(file, fromByte, codexTurnIds, threadId);
      };
      let timer: NodeJS.Timeout | undefined;
      const calls = await Promise.race([
        read().catch(() => null),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ROLLOUT_TOOL_READ_LIMIT_MS); }),
      ]);
      if (timer) clearTimeout(timer);
      const announce = (id: string, name: string, input: Record<string, unknown>) =>
        callbacks.onToolUse?.({ id, name, input, status: 'pending', startedAt: Date.now() });
      if (calls === null) {
        log.warn(`Codex thread ${threadId} died mid-turn and its rollout could not tell whether a tool ran — counted as one that may have`);
        announce(randomUUID(), 'tool', {});
        return;
      }
      const unannounced = calls.filter((call) => !startedItems.has(call.id));
      if (unannounced.length > 0) {
        log.info(`Codex thread ${threadId} died mid-turn after ${unannounced.length} recorded tool call(s) its live stream had not reported`);
      }
      for (const call of unannounced) announce(call.id, call.name, call.input);
    })());

    const emitToolResult = (item: CodexItem) => {
      const { text, images, failed } = toolOutcomeOf(item, toolOutputs.get(item.id) ?? '', imageSink);
      const success = !failed;
      // Same contract as the other engines: a success carries `output` only, a
      // failure `error` only. Every reader picks `output ?? error`, so a failure
      // that also set `output: ''` hid its own error text and the card fell
      // back to "unknown error" (RU-08 v2 #33).
      const result: ToolResult = {
        success,
        ...(success ? { output: text } : { error: text || codexToolFailureReason(item) }),
        ...(images.length > 0 ? { images } : {}),
      };
      callbacks.onToolResult?.(item.id, result);
    };

    const handleNotification = (n: CodexRpcNotification) => {
      onRawMessage?.(n.method);
      callbacks.onActivity?.(n.method);
      const p = (n.params ?? {}) as Record<string, unknown>;

      // Spawned sub-agents run their own turns and items on this connection
      // (the same app-server — their usage and errors already arrive here,
      // [observed] 2026-10-13). Their turn and item notifications belong to their
      // thread: streamed into this one they would mix a child's text into the
      // parent's answer, and a child's turn/started|completed would be taken for
      // this turn's boundary (RU-08 v2 #2). Activity above still counts — the
      // parent is alive while its children work.
      if (
        threadId &&
        typeof p.threadId === 'string' &&
        p.threadId !== threadId &&
        (n.method.startsWith('turn/') || n.method.startsWith('item/'))
      ) {
        return;
      }

      switch (n.method) {
        case 'turn/started': {
          if (!turnId) {
            const turn = p.turn as { id?: string } | undefined;
            if (turn?.id) turnId = turn.id;
          }
          if (turnId) codexTurnIds.add(turnId);
          reportTurnId();
          break;
        }
        case 'item/agentMessage/delta': {
          const delta = typeof p.delta === 'string' ? p.delta : '';
          const itemId = typeof p.itemId === 'string' ? p.itemId : 'agent';
          if (delta) {
            agentDeltas.set(itemId, (agentDeltas.get(itemId) ?? '') + delta);
            callbacks.onTextChunk?.({ sessionId: threadId, messageId: itemId, content: delta, done: false });
          }
          break;
        }
        case 'item/reasoning/textDelta':
        case 'item/reasoning/summaryTextDelta': {
          const delta = typeof p.delta === 'string' ? p.delta : '';
          const itemId = typeof p.itemId === 'string' ? p.itemId : undefined;
          if (delta) callbacks.onThinking?.(delta, undefined, itemId);
          break;
        }
        case 'item/commandExecution/outputDelta':
        case 'item/fileChange/outputDelta': {
          const itemId = typeof p.itemId === 'string' ? p.itemId : '';
          const delta = typeof p.delta === 'string' ? p.delta : '';
          if (itemId && delta) toolOutputs.set(itemId, (toolOutputs.get(itemId) ?? '') + delta);
          break;
        }
        case 'item/started': {
          const item = p.item as CodexItem | undefined;
          if (!item) break;
          // Codex streams its compaction through the item lifecycle — surface the
          // begin as an accurate "compacting now" signal (phase 'start', no token
          // counts; the next tokenUsage update corrects the ring). 'manual' only
          // when this turn IS the gauge's compaction; mid-turn it is Codex's own.
          if (item.type === 'contextCompaction') {
            callbacks.onCompact?.({ trigger: compactOnly ? 'manual' : 'auto', preTokens: 0, phase: 'start' });
            break;
          }
          if (isToolItem(item)) openToolCard(item);
          break;
        }
        case 'item/completed': {
          const item = p.item as CodexItem | undefined;
          if (!item) break;
          if (item.type === 'contextCompaction') {
            // The boundary — the compaction has finished. Manual: the compaction
            // was the whole turn. Automatic: it ends mid-turn and the reply carries
            // on after it — the end is still said (the same boundary shape Claude
            // sends), so the screen stops saying "compacting" while the reply is
            // being rebuilt; the turn itself goes on (RU-03.2.1 v2 verify45 신규-A).
            callbacks.onCompact?.({ trigger: compactOnly ? 'manual' : 'auto', preTokens: 0 });
          } else if (item.type === 'agentMessage' && isAsyncQuestion(item) && canUseTool) {
            askAsync(item);
          } else if (item.type === 'agentMessage' && answerWithheldNotice(item.moderation)) {
            // The engine marked this answer hidden or blocked (0.177+): it is not the
            // turn's answer, and the notice stands in its place. Text already streamed is
            // replaced by the turn-end canonical, which the history parser builds the same way.
            agentDeltas.delete(item.id);
            callbacks.onEngineNotice?.(answerWithheldNotice(item.moderation)!);
          } else if (item.type === 'agentMessage' && typeof item.text === 'string') {
            agentTexts.push(item.text);
          } else if (isToolItem(item)) {
            // A result for an id that never opened a card would land on nothing
            // — the client binds results to segments by id. Open one first if
            // this item type skipped item/started.
            const started = startedItems.get(item.id);
            if (!started) {
              openToolCard(item);
            } else {
              // Some request fields are only settled by completion — a web
              // search starts with an empty query and completes with `query`
              // and `action` (RU-08 v2 #37). Refresh the card's input through
              // the channel the other engines use, before the result, so the
              // live card reads what the restored one does.
              const input = toolInputOf(item);
              if (!isDeepStrictEqual(input, toolInputOf(started))) callbacks.onToolInputUpdate?.(item.id, input);
            }
            emitToolResult(item);
          }
          break;
        }
        case 'thread/tokenUsage/updated': {
          // App-server also sends usage for spawned agents. Only this thread
          // can update its context ring and completion usage. A manual
          // compaction's report is the context it just compacted away — the
          // ring takes the new size from the next real turn.
          if (p.threadId !== threadId || compactOnly) break;
          const usage = p.tokenUsage as CodexTokenUsage | undefined;
          if (usage) {
            lastTokenUsage = usage;
            const src = usage.last ?? usage.total;
            if (src) {
              const cached = src.cachedInputTokens ?? 0;
              // Estimate FIRST (it carries the window and rides the client's
              // grow-only guard), exact split SECOND — so the resting state is
              // always the real breakdown, never the folded estimate.
              if (usage.modelContextWindow) {
                callbacks.onContextEstimate?.((src.inputTokens ?? 0) + (src.outputTokens ?? 0), usage.modelContextWindow);
              }
              callbacks.onAssistantUsage?.({
                inputTokens: Math.max(0, (src.inputTokens ?? 0) - cached),
                outputTokens: src.outputTokens ?? 0,
                cacheCreationInputTokens: 0,
                cacheReadInputTokens: cached,
              });
            }
          }
          break;
        }
        case 'mcpServer/startupStatus/updated': {
          // BS-38: a Hammoc MCP connection failure is logged, never fatal (required: false).
          if (p.name === HAMMOC_MCP_SERVER && p.status === 'failed') {
            log.warn(`Hammoc MCP failed to start in codex session ${threadId || '(new)'}: ${typeof p.error === 'string' ? p.error : 'no reason given'}`);
          }
          break;
        }
        case 'hook/completed': {
          // BS-40: one line per hook run — the observable trace that an approved
          // Codex hook actually ran. Output `entries` stay out of the log.
          const run = (p.run ?? {}) as Record<string, unknown>;
          const sourceFile = typeof run.sourcePath === 'string' ? run.sourcePath.split(/[\\/]/).pop() || '-' : '-';
          log.info(
            `codex hook ran in session ${threadId || '(new)'}: event=${String(run.eventName ?? '-')} source=${String(run.source ?? '-')} file=${sourceFile} status=${String(run.status ?? '-')} durationMs=${typeof run.durationMs === 'number' ? run.durationMs : '-'}`,
          );
          break;
        }
        case 'item/autoApprovalReview/completed': {
          // BS-44: the auto-review's verdict — a status line in the conversation
          // and one log line (the rationale stays out of the log). `started` and
          // `guardianWarning` carry the same content and are not shown.
          const notice = autoReviewNotice(p);
          callbacks.onEngineNotice?.(notice);
          const ms = typeof p.completedAtMs === 'number' && typeof p.startedAtMs === 'number' ? p.completedAtMs - p.startedAtMs : '-';
          log.info(
            `codex auto-review in session ${threadId || '(new)'}: target=${notice.target} status=${notice.status} risk=${notice.riskLevel ?? '-'} userAuthorization=${notice.userAuthorization ?? '-'} durationMs=${ms}`,
          );
          break;
        }
        case 'account/rateLimits/updated': {
          // Per-turn live usage push (Story 44.5) — defensive map, then hand
          // off to the service's pass-through broadcast (engine stays IO-free;
          // malformed params drop harmlessly, same posture as tokenUsage).
          const snapshot = parseCodexRateLimits(p.rateLimits);
          if (snapshot) codexCliService.noteRateLimitsUpdate(snapshot, turnAccountId);
          break;
        }
        case 'error': {
          const willRetry = p.willRetry === true;
          const parsed = parseCodexError(p.error, { willRetry });
          if (willRetry) {
            log.warn('Codex transient error (willRetry=true):', parsed.message);
            break;
          }
          // Spawned agents report their own failures on this connection too. A
          // child's terminal error ends only the child — the parent hears about
          // it through its agent tools — so it must not tear down this turn and
          // every sibling with it ([observed] 2026-10-13: one sub-agent's
          // server_overloaded interrupted the parent and two working siblings).
          if (threadId && typeof p.threadId === 'string' && p.threadId !== threadId) {
            log.warn(`Codex sub-agent error in thread ${p.threadId} (turn continues):`, parsed.message);
            break;
          }
          terminalError = parsed;
          // app-server keeps the connection open and fails only the turn —
          // settle now instead of waiting for a turn/completed that may not come.
          fail(parsed);
          break;
        }
        case 'turn/completed': {
          const turn = p.turn as { id?: string; status?: string; error?: unknown } | undefined;
          if (turnId && turn?.id && turn.id !== turnId) break; // not our turn
          turnActive = false;
          const status = turn?.status ?? 'completed';
          const finishWithContent = () => {
            const texts = agentTexts.length > 0 ? agentTexts.filter(Boolean) : [...agentDeltas.values()];
            const usage = mapUsage();
            finish({
              id: turnId || randomUUID(),
              sessionId: threadId,
              content: texts.join('\n\n'),
              lastMessage: texts[texts.length - 1],
              done: true,
              isError: false,
              ...(usage && { usage }),
            });
          };
          if (status === 'interrupted') {
            if (abortSignal?.aborted) {
              // Our own turn/interrupt (Stop / timeout) — surface as ABORTED.
              failAborted();
            } else {
              // Upstream interruption WITHOUT a local abort: the v2 approval
              // channel's only negative decision is "cancel", which cancels the
              // WHOLE turn ([observed] live 2026-07-13 — availableDecisions on
              // the request are accept/cancel only, no deny-and-continue; an
              // MCP tool reject interrupts the turn itself — elicitation bridge).
              // A user's deny is a user-initiated clean stop, not an engine error:
              // resolve with the partial content; the rejected command's
              // tool:result already carries the visible outcome.
              finishWithContent();
            }
          } else if (status === 'failed') {
            fail(terminalError ?? parseCodexError(turn?.error ?? 'Codex turn failed'));
          } else if (outbox.length > 0) {
            // Answers that missed the steer — they become the next Codex turn.
            const answers = outbox.splice(0).map((a) => a.text);
            answers.forEach((text) => callbacks.onUserInput?.(text));
            void continueTurn(answers.map(textInput)).catch(() => {
              /* continueTurn already failed the turn */
            });
          } else if (pendingQuestions.size > 0) {
            // Codex ended its turn on an unanswered async question — hold the
            // Hammoc turn open in the input-wait state (askAsync releases it).
            heldFinish = finishWithContent;
          } else {
            finishWithContent();
          }
          break;
        }
        default:
          break;
      }
    };

    /** Approval bridge (Task 5.3): ServerRequest → canUseTool → decision answer. */
    const handleServerRequest = (req: CodexRpcServerRequest): boolean => {
      const p = (req.params ?? {}) as Record<string, unknown>;

      // v2 approval channel — respond {decision:"accept"|"cancel"}
      if (req.method === 'item/commandExecution/requestApproval' || req.method === 'item/fileChange/requestApproval') {
        const isCommand = req.method === 'item/commandExecution/requestApproval';
        const itemId = typeof p.itemId === 'string' ? p.itemId : String(req.id);
        // fileChange: the request carries NO patch content ([observed] — params
        // are {threadId,turnId,itemId,reason?,grantRoot?} only). Join by itemId
        // to the cached item/started fileChange item, whose `changes` array
        // ({path, kind:{type}, diff}) is the real payload the approval UI shows.
        const startedItem = startedItems.get(itemId);
        void this.bridgeApproval(client, req, canUseTool, {
          toolName: isCommand ? 'command_execution' : 'file_change',
          input: isCommand
            ? { command: p.command, cwd: p.cwd }
            : {
                changes: startedItem?.changes ?? null,
                ...(typeof p.reason === 'string' && p.reason ? { reason: p.reason } : {}),
                ...(typeof p.grantRoot === 'string' && p.grantRoot ? { grantRoot: p.grantRoot } : {}),
              },
          toolUseID: itemId,
          allowResult: { decision: 'accept' },
          denyResult: { decision: 'cancel' },
          abortSignal,
        });
        return true;
      }

      // Legacy-shaped approval requests (schema-documented ReviewDecision vocabulary)
      if (req.method === 'execCommandApproval' || req.method === 'applyPatchApproval') {
        void this.bridgeApproval(client, req, canUseTool, {
          toolName: req.method === 'execCommandApproval' ? 'command_execution' : 'file_change',
          input: { command: p.command, cwd: p.cwd },
          toolUseID: typeof p.call_id === 'string' ? p.call_id : String(req.id),
          allowResult: { decision: 'approved' },
          denyResult: { decision: 'denied' },
          abortSignal,
        });
        return true;
      }

      // BS-38: MCP tool approval. Codex asks through an MCP elicitation tagged
      // `codex_approval_kind: "mcp_tool_call"` ([observed] 0.159.3: untrusted /
      // on-request ask before a tool without readOnlyHint; `never` asks nothing).
      // The request names no item, so it joins to the tool card it follows — the
      // latest started mcpToolCall on that server (its tool also appears in the
      // message text). The name takes the Claude-side `mcp__<server>__<tool>`
      // form so mcpReadFreeGate and the side-effect flow judge it unchanged.
      // Other elicitations (real MCP forms) stay unhandled → auto-error.
      // A person's reject (canUseTool deny with interrupt) stops the turn, the
      // same as a command / file-change reject: `decline` alone only fails
      // this call and the model carries on ([observed] 2026-11-04 U-13-02), so
      // the turn is interrupted right after the answer. Policy denies (run
      // level, unattended) keep deny-and-continue. RU-03.2.3 v2 #15.
      if (req.method === 'mcpServer/elicitation/request') {
        const meta = (p._meta ?? {}) as Record<string, unknown>;
        if (meta.codex_approval_kind !== 'mcp_tool_call') return false;
        const serverName = typeof p.serverName === 'string' ? p.serverName : '';
        const namedTool = /tool "([^"]+)"/.exec(typeof p.message === 'string' ? p.message : '')?.[1];
        const item = [...startedItems.values()].reverse().find(
          (i) => i.type === 'mcpToolCall' && i.server === serverName && (!namedTool || i.tool === namedTool),
        );
        const tool = (typeof item?.tool === 'string' ? item.tool : undefined) ?? namedTool ?? 'unknown';
        void this.bridgeApproval(client, req, canUseTool, {
          toolName: `mcp__${serverName}__${tool}`,
          input: (meta.tool_params ?? item?.arguments ?? {}) as Record<string, unknown>,
          toolUseID: item?.id ?? String(req.id),
          allowResult: { action: 'accept', content: null },
          denyResult: { action: 'decline', content: null },
          abortSignal,
          onInterruptingDeny: () => {
            if (settled || abortSignal?.aborted || !threadId || !turnId || !turnActive) return;
            // Ends as status "interrupted" without a local abort → the clean
            // user-deny stop in the turn/completed handler.
            client.request('turn/interrupt', { threadId, turnId }).catch(() => {
              /* ack is empty; a failed interrupt leaves the turn running */
            });
          },
        });
        return true;
      }

      // Blocking user-input questions: bridged through the same AskUserQuestion
      // seam the Claude engines use, so the question card, notifications and
      // the parked-wait rules all apply unchanged.
      if (req.method === 'item/tool/requestUserInput') {
        void this.bridgeUserInput(client, req, canUseTool, abortSignal);
        return true;
      }

      // Everything else (account/chatgptAuthTokens/refresh, item/tool/call, …):
      // let the transport auto-answer with a JSON-RPC error — never pending.
      return false;
    };

    try {
      // Stop is honoured from the first moment, not after the thread binding.
      abortSignal?.addEventListener('abort', onAbort);
      if (abortSignal?.aborted) {
        onAbort();
        return await turnDone;
      }
      client.onNotification(handleNotification);
      client.setServerRequestHandler(handleServerRequest);
      await client.start();

      // Second gate of the dual turn boundary — the class doc has promised
      // "turn/completed + process exit" since 41.3, but only the first gate was
      // wired. The turn rides the notification stream alone (turn/start answers
      // immediately with a handle), and the transport's exit handler rejects
      // pending REQUESTS only — so when the app-server died MID-TURN the stream
      // just went silent and nothing ever settled turnDone. Production
      // 2026-09-07: three such turns hung ([STOP] liveness=absent) until the
      // browser's inactivity timeout reaped them five minutes late. Watch the
      // exit directly: a mid-turn death settles the turn NOW. After settle this
      // is a no-op — the finally's shutdown() makes exit the NORMAL end of
      // every turn, and fail/failAborted are settled-guarded.
      void client.waitForExit().then(async () => {
        if (settled) return;
        if (abortSignal?.aborted) {
          // Interrupt path: the process died before the "interrupted"
          // turn/completed could arrive — still a caller-initiated stop.
          failAborted();
          return;
        }
        // RU-08 v2 #51: tools the turn set going before it died count as run.
        await surfaceRecordedToolCalls();
        if (settled) return;
        if (abortSignal?.aborted) {
          failAborted();
          return;
        }
        const info = client.getExitInfo();
        fail(
          new SDKError(
            `codex app-server exited mid-turn (code=${info?.code ?? 'unknown'}${info?.signal ? `, signal=${info.signal}` : ''})`,
            SDKErrorCode.UNKNOWN,
          ),
        );
      });

      // BS-38: Hammoc provisions for this process — the MCP server rides every
      // thread binding below as `config` (never persisted upstream, so resume and
      // fork need it as much as start), and the bundled skills are registered.
      const sessionLabel = options.resume ?? options.sessionId ?? '(new)';
      const threadConfig = options.hammocMcp
        ? await this.hammocMcpConfig(client, options.hammocMcp, sessionLabel)
        : undefined;
      const configParam = threadConfig ? { config: threadConfig } : {};
      await this.registerBundledSkills(client);
      // One catalog read per process, shared by the tier check and the Default
      // re-assert (it never rejects — an unreadable catalog resolves null).
      let catalogRead: Promise<Map<string, CodexCatalogEntry> | null> | null = null;
      const modelCatalog = () => (catalogRead ??= this.fetchModelCatalog(client));
      // RU-08 v2 #31: read the catalog beside the binding, decided once the model is known.
      const tierCatalog = options.codexServiceTier ? modelCatalog() : null;

      // Thread binding: cwd scoping + pinned policies on ALL paths (the resume
      // cwd rebind + per-turn model override are 41.3 Task 1 [observed] facts).
      if (options.forkSession && options.resume) {
        // HEAD fork (Story 41.5): thread/fork loads the source thread from disk
        // and continues ALL its turns in a NEW thread — the fresh-process
        // composition is 41.5 Task 1 [observed] (run9 probe). Since cli 0.159.3
        // the fork's rollout no longer copies the source: it records a cut into
        // the source file and the history restore prepends that prefix
        // (resolveCodexForkAncestry — RU-08 v2 #1). The fork re-reads
        // the config-default model (does NOT inherit the source's runtime
        // override), so the per-turn model re-assert on turn/start below is
        // what makes the forked turn run the right model ([observed] to win).
        // cwd + policies ride the fork binding like start/resume (same
        // schema-declared fields — ThreadForkParams).
        const fk = (await client.request('thread/fork', {
          threadId: options.resume,
          cwd: this.workingDirectory,
          ...approvalWire,
          sandbox: sandboxPolicy,
          persistExtendedHistory: true,
          excludeTurns: true, // see THREAD_ECHO_EXCLUDED
          ...configParam,
        }, THREAD_LOAD_TIMEOUT_MS)) as { thread?: { id?: string; path?: string }; model?: string; reasoningEffort?: string };
        if (!fk.thread?.id || fk.thread.id === options.resume) {
          throw new SDKError('Codex thread/fork returned no new thread id', SDKErrorCode.UNKNOWN);
        }
        threadId = fk.thread.id;
        rolloutPath = fk.thread.path || null;
        if (!effectiveModel && typeof fk.model === 'string') effectiveModel = fk.model;
        if (!effectiveEffort && typeof fk.reasoningEffort === 'string') effectiveEffort = fk.reasoningEffort;
      } else if (options.resume) {
        const rs = (await client.request('thread/resume', {
          threadId: options.resume,
          cwd: this.workingDirectory,
          ...approvalWire,
          sandbox: sandboxPolicy,
          excludeTurns: true, // see THREAD_ECHO_EXCLUDED
          ...configParam,
        }, THREAD_LOAD_TIMEOUT_MS)) as { thread?: { id?: string; path?: string }; model?: string; reasoningEffort?: string };
        threadId = rs.thread?.id ?? options.resume;
        rolloutPath = rs.thread?.path || null;
        // RU-08 v2 #48: a Default axis releases the thread's pin when it differs
        // from the config default (compaction has no model/effort carrier — its
        // turn runs on the pin, and the echo below reports that truthfully).
        if (!compactOnly) {
          const released = await this.resolveConfigDefaultOverrides(
            client,
            { model: options.model, effort: options.codexEffort },
            {
              ...(typeof rs.model === 'string' && rs.model ? { model: rs.model } : {}),
              ...(typeof rs.reasoningEffort === 'string' && rs.reasoningEffort ? { effort: rs.reasoningEffort } : {}),
            },
            modelCatalog,
          );
          if (released.model || released.effort) {
            log.info(`Codex thread ${threadId} pinned to ${rs.model ?? '?'}/${rs.reasoningEffort ?? '?'} — Default re-asserted as ${released.model ?? '(model kept)'}/${released.effort ?? '(level kept)'}`);
          }
          if (released.model) turnModel = effectiveModel = released.model;
          if (released.effort) turnEffort = effectiveEffort = released.effort;
        }
        if (!effectiveModel && typeof rs.model === 'string') effectiveModel = rs.model;
        if (!effectiveEffort && typeof rs.reasoningEffort === 'string') effectiveEffort = rs.reasoningEffort;
      } else {
        // Story 44.6: Hammoc identity + user custom instructions ride the NEW
        // thread's `developerInstructions` slot (run14 [observed]: the text
        // lands inside codex's own composite developer message; the parser
        // already skips developer-role items). Creation-time IMMUTABLE
        // upstream — resume/fork re-asserts are ignored and rollout history
        // replay carries the original — so this is the ONLY injection point;
        // the resume/fork bindings above inherit via history. The identity
        // section is always injected; the user area only when set.
        // BS-38: the context builder's SessionStart output joins here — the
        // same generated script the Claude hook runs, executed once per new
        // thread ([observed] 0.159.3: a fork re-assert is still not recorded,
        // so resume/fork keep the start-time text and never re-run it).
        const baseInstructions = await resolveTemplateVariables(
          buildCodexInstructions(options.isBmadProject ?? false, options.codexCustomInstructions, asyncQuestions),
          this.workingDirectory,
          options.displayName,
        );
        const builderContext = await this.deps.resolveSessionStartContext(this.workingDirectory).catch((err) => {
          log.warn('context builder output unavailable — injection skipped', err);
          return null;
        });
        const developerInstructions = builderContext ? `${baseInstructions}\n\n${builderContext}` : baseInstructions;
        const ts = (await client.request('thread/start', {
          cwd: this.workingDirectory,
          ...(options.model && { model: options.model }),
          ...approvalWire,
          sandbox: sandboxPolicy,
          experimentalRawEvents: false,
          persistExtendedHistory: true,
          developerInstructions,
          ...configParam,
        })) as { thread?: { id?: string; path?: string }; model?: string; reasoningEffort?: string };
        if (!ts.thread?.id) {
          throw new SDKError('Codex thread/start returned no thread id', SDKErrorCode.UNKNOWN);
        }
        threadId = ts.thread.id;
        rolloutPath = ts.thread.path || null;
        if (!effectiveModel && typeof ts.model === 'string') effectiveModel = ts.model;
        if (!effectiveEffort && typeof ts.reasoningEffort === 'string') effectiveEffort = ts.reasoningEffort;
      }

      // RU-08 v2 #31: a tier the turn's model does not advertise is never sent
      // (upstream would run it as `unset` without a word), and the echo below
      // reports the tier APPLIED — so the speed shown is the speed run.
      // Unknown model or unreadable catalog: nothing is known, sent as selected.
      if (tierCatalog && effectiveModel) {
        const catalog = await tierCatalog;
        if (catalog && !catalog.get(effectiveModel)?.tiers.has(appliedServiceTier)) {
          log.info(`Codex speed tier "${appliedServiceTier}" not advertised by model ${effectiveModel} — sent as default`);
          appliedServiceTier = '';
        }
      }

      // Hammoc sessionId for a Codex session IS the threadId — fires the
      // existing rekey/buffer machinery (SM decision 3).
      // Stopped while the binding answered: the turn is already settled as aborted.
      if (settled) return await turnDone;
      callbacks.onSessionInit?.(threadId, {
        ...(effectiveModel && { model: effectiveModel }),
        cwd: this.workingDirectory,
        codexSettings: {
          ...(effectiveModel && { model: effectiveModel }),
          ...(effectiveEffort && { effort: effectiveEffort }),
          serviceTier: appliedServiceTier,
          approvalPolicy,
          sandboxPolicy,
          // RU-08 v2 #48: what the person picked, apart from what ran — an axis
          // sent at Default stays Default on reopen (the config re-assert above
          // is the engine's, not a pick).
          selected: {
            ...(options.model && { model: options.model }),
            ...(options.codexEffort && { effort: options.codexEffort }),
          },
        },
      });

      if (compactOnly) {
        // The compaction turn's id arrives with its turn/started — from then
        // on Stop reaches it through turn/interrupt like any turn.
        if (!settled) {
          turnActive = true;
          await client.request('thread/compact/start', { threadId });
        }
        return await turnDone;
      }

      // BS-14: attachments ride as `localImage` items beside the text item —
      // the measured local-path carrier ([observed] 2026-07-17: upstream
      // reads the file itself and inlines it as an input_image data URL at
      // API-request time; png/jpeg/gif/webp decode, several images per turn
      // work). Paths come pre-stored from imageStorageService — the same
      // by-reference passthrough the CLI engine uses; no base64 on the RPC.
      // An attachment-only send (RU-03.3 v2 #27) carries the images alone, as
      // the Codex TUI's own image-only submit does — no empty text item.
      const imageItems = (options.attachedImagePaths ?? []).map((path) => ({ type: 'localImage' as const, path }));
      await startTurn([
        ...(content.trim() || imageItems.length === 0 ? [{ type: 'text' as const, text: content, text_elements: [] }] : []),
        ...imageItems,
      ]);

      return await turnDone;
    } catch (err) {
      // RU-08 v2 #51: the process died under the turn's start request — the turn
      // may have run a tool already (a no-op when no Codex turn was started).
      if (!settled && client.getExitInfo() !== null) await surfaceRecordedToolCalls();
      if (!settled) {
        // Pre-turn failures (spawn/handshake/thread-start) arrive here directly.
        settled = true;
        returnUndelivered();
        const parsed = err instanceof SDKError ? err : parseCodexError(err);
        callbacks.onError?.(parsed);
        throw parsed;
      }
      // A Stop before the turn tore the process down under the pending binding
      // RPC — that rejection is the teardown; the outcome is the abort.
      if (abortSignal?.aborted) return await turnDone;
      throw err;
    } finally {
      this.activeSteer = null;
      abortSignal?.removeEventListener('abort', onAbort);
      if (abortTimer) clearTimeout(abortTimer);
      // Per-turn lifecycle: always tear the process down. A clean exit after
      // turn/completed is the second gate of the unambiguous turn boundary.
      await client.shutdown().catch(() => {
        /* best-effort teardown */
      });
    }
  }

  /** Await the canUseTool decision and answer the approval ServerRequest. */
  private async bridgeApproval(
    client: CodexClientLike,
    req: CodexRpcServerRequest,
    canUseTool: CanUseTool | undefined,
    spec: {
      toolName: string;
      input: Record<string, unknown>;
      toolUseID: string;
      /** The ServerRequest's answer payload for allow / deny (vocabulary differs per request). */
      allowResult: Record<string, unknown>;
      denyResult: Record<string, unknown>;
      abortSignal?: AbortSignal;
      /** Called after answering a deny that asks to stop the turn (`interrupt`) —
       *  for requests whose deny answer does not end the turn by itself. */
      onInterruptingDeny?: () => void;
    }
  ): Promise<void> {
    if (!canUseTool) {
      // No approval channel upstream (should not happen on the WS path) —
      // deny rather than silently executing.
      client.respond(req.id, spec.denyResult);
      return;
    }
    try {
      const signal = spec.abortSignal ?? new AbortController().signal;
      // Codex approval bridged through the Claude permission seam: there is no SDK
      // control_request envelope here, so requestId reuses the unique toolUseID.
      const result = await canUseTool(spec.toolName, spec.input, {
        signal,
        toolUseID: spec.toolUseID,
        requestId: spec.toolUseID,
      });
      // `null` = consumer answered out-of-band (we never do) — fail closed to deny.
      client.respond(req.id, result?.behavior === 'allow' ? spec.allowResult : spec.denyResult);
      if (result?.behavior === 'deny' && result.interrupt) spec.onInterruptingDeny?.();
    } catch (e) {
      log.warn(`Approval bridge failed for ${spec.toolName} — denying:`, e instanceof Error ? e.message : String(e));
      client.respond(req.id, spec.denyResult);
    }
  }

  /**
   * `item/tool/requestUserInput` → AskUserQuestion → `{answers: {[qid]: {answers}}}`.
   * The card answers by question TEXT (the AskUserQuestion contract); the
   * protocol wants question IDS — mapped back here. Any failure or a missing
   * channel answers with empty answers (the schema's decline shape), so the
   * request never hangs.
   */
  private async bridgeUserInput(
    client: CodexClientLike,
    req: CodexRpcServerRequest,
    canUseTool: CanUseTool | undefined,
    abortSignal?: AbortSignal
  ): Promise<void> {
    const p = (req.params ?? {}) as Record<string, unknown>;
    const questions = (Array.isArray(p.questions) ? p.questions : []) as Array<{
      id?: string;
      header?: string;
      question?: string;
      options?: Array<{ label?: string; description?: string }> | null;
    }>;
    const answered = (byText: Record<string, unknown>) => {
      const answers: Record<string, { answers: string[] }> = {};
      for (const q of questions) {
        if (typeof q.id !== 'string') continue;
        const a = byText[q.question ?? ''];
        answers[q.id] = { answers: Array.isArray(a) ? a.map(String) : typeof a === 'string' && a ? [a] : [] };
      }
      return { answers };
    };
    if (!canUseTool || questions.length === 0) {
      client.respond(req.id, answered({}));
      return;
    }
    const itemId = typeof p.itemId === 'string' ? p.itemId : String(req.id);
    try {
      const result = await canUseTool(
        'AskUserQuestion',
        {
          questions: questions.map((q) => ({
            question: q.question ?? '',
            header: q.header ?? '',
            options: (q.options ?? []).map((o) => ({ label: o.label ?? '', description: o.description ?? '' })),
            multiSelect: false,
          })),
        },
        { signal: abortSignal ?? new AbortController().signal, toolUseID: itemId, requestId: itemId }
      );
      const byText =
        result?.behavior === 'allow' ? ((result.updatedInput as { answers?: Record<string, unknown> })?.answers ?? {}) : {};
      client.respond(req.id, answered(byText));
    } catch (e) {
      log.warn('User-input bridge failed — answering empty:', e instanceof Error ? e.message : String(e));
      client.respond(req.id, answered({}));
    }
  }
}

/**
 * Codex v2 item type → Hammoc tool name.
 *
 * Derived rather than enumerated: the v2 types are camelCase, the tool-card
 * vocabulary is snake_case, and every mapping the switch used to spell out was
 * exactly that transliteration (`commandExecution` → `command_execution`,
 * `mcpToolCall` → `mcp_tool_call`). Deriving it means a tool type added
 * upstream arrives with a stable, readable name instead of a camelCase leak.
 */
function codexToolName(itemType: string): string {
  return itemType.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/**
 * Item fields that describe the OUTCOME, not the request. They are stripped
 * from the tool card's input and read by the result mapper instead — an
 * `imageGeneration.result` is a megabyte of base64 and must never ride a card's
 * input, and duplicating an MCP payload on both sides just doubles the noise.
 */
const RESULT_SIDE_FIELDS: ReadonlySet<string> = new Set([
  'result',
  'error',
  'contentItems',
  'aggregatedOutput',
  'exitCode',
  'durationMs',
  'success',
  'savedPath',
  // imageGeneration: the model's rewritten prompt is shown in the result body.
  'revisedPrompt',
]);

/** Materialization seam for tool-produced pictures — injected so the pure
 *  mappers below stay free of filesystem and session knowledge. */
export interface CodexImageSink {
  fromBase64(data: string, mimeType: string, name: string): ImageRef | null;
  fromDataUrl(dataUrl: string, name: string): ImageRef | null;
  fromFile(filePath: string, name: string): ImageRef | null;
}

/** What a completed tool item actually produced, before ToolResult shaping. */
interface CodexToolOutcome {
  text: string;
  images: ImageRef[];
  failed: boolean;
}

/** Read `{code?, message?}`-ish error envelopes without trusting their shape. */
function errorTextOf(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error;
  const e = error as { message?: unknown; code?: unknown };
  if (typeof e.message === 'string') return e.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * MCP content blocks (`result.content[]`) → text + pictures.
 * Text blocks read out; image blocks (base64 + mimeType) become stored refs;
 * anything else is summarized compactly rather than dropped, so an unfamiliar
 * block type still leaves a trace on the card.
 */
function readMcpContent(content: unknown, sink: CodexImageSink | null): { texts: string[]; images: ImageRef[] } {
  const texts: string[] = [];
  const images: ImageRef[] = [];
  if (!Array.isArray(content)) return { texts, images };
  for (const raw of content) {
    const b = raw as { type?: string; text?: unknown; data?: unknown; mimeType?: unknown } | null;
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      texts.push(b.text);
      continue;
    }
    if (b.type === 'image' && typeof b.data === 'string') {
      const mimeType = typeof b.mimeType === 'string' ? b.mimeType : 'image/png';
      const ref = sink?.fromBase64(b.data, mimeType, `image-${images.length + 1}`);
      if (ref) images.push(ref);
      continue;
    }
    try {
      texts.push(JSON.stringify(b));
    } catch {
      /* unserializable block — nothing useful to show */
    }
  }
  return { texts, images };
}

/**
 * What a completed tool item produced, per item type.
 *
 * Only commandExecution and fileChange stream their output through the delta
 * channel; every other tool carries its outcome INSIDE the completed item, in a
 * field that differs per type. Reading `aggregatedOutput` for all of them — the
 * previous behaviour — meant an MCP call, a dynamic tool and an image
 * generation all resolved to the empty string, so their cards completed with a
 * blank body no matter what the tool returned.
 */
function toolOutcomeOf(item: CodexItem, accumulated: string, sink: CodexImageSink | null): CodexToolOutcome {
  const failedByStatus = item.status === 'failed';

  switch (item.type) {
    case 'commandExecution': {
      const output =
        typeof item.aggregatedOutput === 'string' && item.aggregatedOutput.length > 0
          ? item.aggregatedOutput
          : accumulated;
      return { text: output, images: [], failed: (item.exitCode ?? null) !== 0 };
    }

    case 'fileChange':
      return { text: accumulated, images: [], failed: failedByStatus };

    case 'mcpToolCall': {
      const errorText = errorTextOf(item.error);
      const content = (item.result as { content?: unknown } | null | undefined)?.content;
      const { texts, images } = readMcpContent(content, sink);
      if (errorText) texts.push(errorText);
      return { text: texts.join('\n'), images, failed: failedByStatus || !!errorText };
    }

    case 'dynamicToolCall': {
      const texts: string[] = [];
      const images: ImageRef[] = [];
      if (Array.isArray(item.contentItems)) {
        for (const raw of item.contentItems) {
          const b = raw as { type?: string; text?: unknown; imageUrl?: unknown } | null;
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'inputText' && typeof b.text === 'string') texts.push(b.text);
          else if (b.type === 'inputImage' && typeof b.imageUrl === 'string') {
            const ref = sink?.fromDataUrl(b.imageUrl, `image-${images.length + 1}`);
            if (ref) images.push(ref);
          }
        }
      }
      return { text: texts.join('\n'), images, failed: item.success === false || failedByStatus };
    }

    case 'imageGeneration': {
      // `result` is the raw base64 PNG and `savedPath` the file the CLI already
      // wrote ([observed] — both present on the completed item). The bytes
      // become a served ref; the path is worth showing because the user may
      // want the original outside Hammoc.
      const images: ImageRef[] = [];
      if (typeof item.result === 'string' && item.result.length > 0) {
        const ref = sink?.fromBase64(item.result, 'image/png', 'generated-image.png');
        if (ref) images.push(ref);
      }
      const lines: string[] = [];
      if (typeof item.revisedPrompt === 'string' && item.revisedPrompt) lines.push(item.revisedPrompt);
      if (typeof item.savedPath === 'string' && item.savedPath) lines.push(`Saved to ${item.savedPath}`);
      return { text: lines.join('\n\n'), images, failed: failedByStatus };
    }

    case 'imageView': {
      // The live item carries a local PATH and no bytes — the actual image
      // appears only in the rollout after the turn, which is why viewed images
      // used to preview only once streaming ended. Codex runs on this machine,
      // so the path is readable NOW: materialize it into the session image
      // directory and put the picture on the live card.
      const images: ImageRef[] = [];
      if (typeof item.path === 'string' && item.path) {
        const name = item.path.split(/[\\/]/).pop() || 'image';
        const ref = sink?.fromFile(item.path, name);
        if (ref) images.push(ref);
      }
      return { text: '', images, failed: failedByStatus };
    }

    default:
      // webSearch / sleep / sub-agent activity / anything shipped upstream
      // after this was written: the request fields already ride the card's
      // input, and the item declares no result payload to read.
      return { text: '', images: [], failed: failedByStatus };
  }
}

/**
 * The request side of a tool item, as the card's input.
 *
 * commandExecution keeps its hand-built shape because the card's primary-line
 * resolver keys off `command`. Everything else hands over its own declared
 * fields minus the envelope and the outcome — so an MCP call finally arrives
 * with its `server` / `tool` / `arguments` instead of the placeholder
 * `{itemType}` that made every MCP card read "MCP Tool" and nothing more.
 */
function toolInputOf(item: CodexItem): Record<string, unknown> {
  if (item.type === 'commandExecution') {
    return { command: item.command ?? '', cwd: item.cwd ?? '' };
  }
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item)) {
    if (key === 'type' || key === 'id' || key === 'status') continue;
    if (RESULT_SIDE_FIELDS.has(key)) continue;
    if (value === null || value === undefined) continue;
    input[key] = value;
  }
  return input;
}
