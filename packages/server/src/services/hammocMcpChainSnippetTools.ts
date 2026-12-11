/**
 * Story 40.4: Hammoc MCP chain + snippet tools — the "schedule your own follow-up turns"
 * building block of Epic 40.
 *
 * Domain registrar module (`registerChainSnippetTools`) that `hammocMcpService.buildServer()`
 * calls right after `registerQueueTools` (this is the second instance of the 40.3 registrar
 * pattern; 40.5 session tools follow). Four tools, all THIN wrappers over existing Epic-24 /
 * BS-2 / 29.2 machinery — zero duplicated logic:
 *
 *   · hammoc_chain_push     (side-effect) — websocket `pushChainItems`, the chain store's MCP
 *                                           entry point: store add + broadcast + inherited
 *                                           item cap; optional cross-session, into another
 *                                           project too via `projectSlug` (Story 60.2).
 *   · hammoc_snippet_read   (read)        — snippetService.read + a derived argument schema
 *                                           ({argN} max index, {context} presence, `---` count)
 *                                           of the body as sent (nested %name% expanded)
 *   · hammoc_snippet_inject (side-effect) — resolveSnippet (the SAME resolver chat `%name`
 *                                           uses) → the SAME push path as hammoc_chain_push
 *   · hammoc_snippet_create (side-effect) — snippetService.create (project/user only; bundled
 *                                           is schema-excluded AND service-guarded read-only)
 *
 * Story 40.2 safety envelope (the TRAC-001 chain axis closes here):
 *   · approval gate — NOT in this module (registration is enough): side-effect tools fall
 *     through `mcpReadFreeGate` to the existing canUseTool flow; `hammoc_snippet_read` is
 *     classified read and runs free. All four are pre-registered in mcpToolPolicy (40.2).
 *   · escalation clamp — `permissionMode` on push/inject is clamped against the CALLING
 *     session's live mode even for a cross-session target: the autonomy envelope the user
 *     approved belongs to the calling session, and an idle target has no live mode at all.
 *     A target in another project (Story 60.2) is clamped by the same code: its items run
 *     in the target's folder under the calling session's ceiling.
 *   · inherited cap — the existing chain item cap surfaces as `capExceededError('chain', …)`
 *     (this story is that contract's first consumer). No new cap at the MCP layer.
 *
 * Story 60.2 (decision 7): into a conversation whose run has a step in progress there, a
 * push lands only with `interruptRun: true` — otherwise it is refused before anything is
 * recorded (the check rides the interjection record's own synchronous span).
 *
 * Concurrency: unlike the 40.3 queue start (four awaits before `_isRunning` → in-flight
 * marker), `pushChainItems` is FULLY SYNCHRONOUS — check-and-push is atomic on the JS thread,
 * so parallel tool_use double-pushes serialize and the second call sees the updated count.
 * This module's side of that contract: every async validation (snippet resolution, session
 * existence, clamp source read) completes BEFORE the push call.
 *
 * Deps are injectable so unit tests cover every handler judgment with fakes (no socket/fs
 * harness); production defaults dereference websocket/service bindings ONLY inside function
 * bodies (request time) — the 40.3 cyclic-import discipline. No top-level evaluation.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PermissionMode, ProjectInfo, RunnerInterjectionSource, SnippetReadResponse, SnippetWriteResponse } from '@hammoc/shared';
import { CHAIN_MAX_ITEMS } from '@hammoc/shared';
import { contextFromExtra } from '../utils/mcpSessionRegistry.js';
import {
  capExceededError,
  clampCodexPolicy,
  clampPermissionMode,
  codexCapForMode,
  CROSS_PROJECT_NOTICE,
  isCrossProject,
  mcpToolError,
  PERMISSION_MODE_VALUES,
  toolResult,
  UNKNOWN_CALLER_PERMISSION_REFUSAL,
  type CodexPolicyCap,
  type McpToolErrorResult,
} from '../utils/mcpToolPolicy.js';
import { expandSnippetBody, resolveSnippet, SnippetError, SEPARATOR_RE } from '../utils/snippetResolver.js';
import { validateSnippetName, type SnippetPathRef, type SnippetScope } from '../utils/snippetPaths.js';
import { snippetService } from './snippetService.js';
import { sessionService } from './sessionService.js';
import { projectService } from './projectService.js';
// Story 60.2: the session tools' explicit-target resolver, reused as is.
import { resolveTargetProject } from './hammocMcpSessionTools.js';
import {
  pushChainItems,
  checkChainPush,
  generateChainItemId,
  recordQueuedInterjections,
  withdrawInterjections,
  isRunnerOwnTurnInFlight,
  isSessionStreamingInProject,
  getCallerPermissionMode,
  getSessionCeiling,
  type ChainTurnSettings,
  type InterjectionRecordResult,
  type PushChainItemsResult,
} from '../handlers/websocket.js';
// Story 53.1 / 59.4: which run (tree root) holds the caller and the target.
import { sharedSessionOwnershipLedger } from './scriptRunner/sessionOwnership.js';
// Story 53.2: denial labels ride the shared display-name resolution ladder.
import { sessionOwnerLabel } from './runnerOwnerSurface.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('hammocMcpChainSnippet');

export const HAMMOC_CHAIN_PUSH_TOOL = 'hammoc_chain_push';
export const HAMMOC_SNIPPET_READ_TOOL = 'hammoc_snippet_read';
export const HAMMOC_SNIPPET_INJECT_TOOL = 'hammoc_snippet_inject';
export const HAMMOC_SNIPPET_CREATE_TOOL = 'hammoc_snippet_create';

/**
 * Mirror of websocket.ts UUID_RE — chain disk persistence requires UUID session ids, so a
 * cross-session target must be one (a self-push keeps whatever id the binding carries).
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Mirror of snippetService/snippetResolver `MAX_FILE_SIZE` (bytes) — NOT a new cap: an
 * oversized creation would be a dead file that read/inject reject with SIZE_EXCEEDED, so
 * create pre-reflects the existing limit instead of writing garbage. (The per-PROMPT 100KB
 * chain limit is enforced inside `pushChainItems` itself — no mirror needed here.)
 */
const MAX_SNIPPET_BYTES = 102_400;

/** Injectable dependencies (production defaults = the real modules, resolved at call time). */
export interface ChainSnippetToolDeps {
  /** Synchronous chain-store entry point (websocket `pushChainItems` — atomicity contract). */
  pushChain(
    sessionId: string,
    prompts: string[],
    opts: {
      workingDirectory: string;
      permissionMode?: PermissionMode;
      lang?: string;
      codexPolicyCap?: CodexPolicyCap;
      itemIds?: readonly string[];
      runnerTree?: string;
      interjectionSource?: RunnerInterjectionSource;
      turn?: ChainTurnSettings;
    },
  ): PushChainItemsResult;
  /** The push's refusals without pushing (websocket `checkChainPush`) — run
   * before an interjection record, so a refused push never stops a run. */
  checkPush(sessionId: string, prompts: string[], workingDirectory: string): PushChainItemsResult;
  /** Mint a chain item id (the cause id its interjection record carries). */
  newItemId(): string;
  /** Story 59.4: record the items as interjections into a run-held target
   * (ok:false = a record failed; the ones written are already withdrawn).
   * Story 60.2: `requireConsent` refuses, recording nothing, when a step is
   * in progress there (ok:false with `consentRequired`). */
  recordInterjections(
    sessionId: string,
    itemIds: readonly string[],
    source: RunnerInterjectionSource,
    opts?: { requireConsent?: boolean },
  ): Promise<InterjectionRecordResult>;
  /** Withdraw recorded causes whose items never reached the queue. */
  withdrawInterjections(sessionId: string, itemIds: readonly string[]): void;
  /** The calling session's turn in flight is its run's own (not a person's,
   * not one a person steered into) — websocket `isRunnerOwnTurnInFlight`. */
  isRunnerOwnTurn(sessionId: string): boolean;
  /** True when the target session has a running stream OF THIS PROJECT (existence
   * check, live axis — RU-05 #1: the project-blind check let a cross-project id
   * pass while it was running, planting items with the CALLER's cwd there). */
  isSessionStreamingInProject(sessionId: string, projectSlug: string): boolean;
  /** True when the target session exists in the project's sessions-index (idle axis). */
  sessionExists(projectPath: string, sessionId: string): Promise<boolean>;
  /** Explicit `projectSlug` resolution (Story 60.2 — the session tools' resolver input). */
  resolveProjectBySlug(projectSlug: string): Promise<ProjectInfo | null>;
  /** The calling session's mode (getCallerPermissionMode — clamp source; undefined = unknown, refused). */
  getSessionPermissionMode(sessionId: string): PermissionMode | undefined;
  /** The calling session's Codex policy cap — the bound a pushed item keeps if it runs on Codex. */
  getSessionCodexPolicyCap(sessionId: string): CodexPolicyCap;
  /** Resolve a `%name` invocation text to prompt strings — the SAME resolver chat/chain use. */
  resolveSnippet(text: string, projectPath: string): Promise<string[]>;
  /** A snippet body with its nested `%name%` references expanded the way the resolver does
   * before splitting (no project = that scope skipped); throws the resolver's SnippetError. */
  expandSnippetBody(name: string, content: string, projectPath: string | undefined): Promise<string>;
  /** Scoped snippet read (snippetService.read). */
  readSnippet(ref: SnippetPathRef): Promise<SnippetReadResponse>;
  /** Scoped snippet create (snippetService.create). */
  createSnippet(ref: SnippetPathRef, body: { content: string }): Promise<SnippetWriteResponse>;
}

function defaultDeps(): ChainSnippetToolDeps {
  return {
    // Cyclic-import discipline: these arrows dereference websocket/service bindings only
    // when invoked (request time), never during module evaluation.
    pushChain: (sessionId, prompts, opts) => pushChainItems(sessionId, prompts, opts),
    checkPush: (sessionId, prompts, workingDirectory) => checkChainPush(sessionId, prompts, false, workingDirectory),
    newItemId: () => generateChainItemId(),
    recordInterjections: (sessionId, itemIds, source, opts) => recordQueuedInterjections(sessionId, itemIds, source, opts),
    withdrawInterjections: (sessionId, itemIds) => withdrawInterjections(sessionId, itemIds),
    isRunnerOwnTurn: (sessionId) => isRunnerOwnTurnInFlight(sessionId),
    isSessionStreamingInProject: (sessionId, projectSlug) => isSessionStreamingInProject(sessionId, projectSlug),
    sessionExists: (projectPath, sessionId) => sessionService.sessionExists(projectPath, sessionId),
    resolveProjectBySlug: (projectSlug) => projectService.resolveProjectInfo(projectSlug),
    getSessionPermissionMode: (sessionId) => getCallerPermissionMode(sessionId),
    getSessionCodexPolicyCap: (sessionId) => getSessionCeiling(sessionId).codex,
    resolveSnippet: (text, projectPath) => resolveSnippet(text, projectPath),
    expandSnippetBody: (name, content, projectPath) => expandSnippetBody(name, content, projectPath),
    readSnippet: (ref) => snippetService.read(ref),
    createSnippet: (ref, body) => snippetService.create(ref, body),
  };
}

// ── Pure helpers (exported for direct unit coverage) ─────────────────────────────────────

/** Derived argument schema of a snippet body (AC3 "content + arg schema"). */
export interface SnippetArgSchema {
  /** Highest `{argN}` placeholder index (`{arg1},{arg3}` → 3). 0 = takes no positional args. */
  argCount: number;
  /** Whether the body contains a literal `{context}` placeholder. */
  expectsContext: boolean;
  /** Nominal prompt count: `---` separator split of the body (before arg substitution). */
  promptCount: number;
}

// Only unpadded 1-based indices count — resolveSnippet substitutes the exact string
// `{arg1}`…`{argN}`, so `{arg0}` / `{arg01}` are never substituted and must not be counted.
const ARG_PLACEHOLDER_RE = /\{arg([1-9]\d*)\}/g;

/** Scan a snippet body for its derived argument schema (see {@link SnippetArgSchema}). */
export function deriveSnippetArgSchema(content: string): SnippetArgSchema {
  let argCount = 0;
  for (const m of content.matchAll(ARG_PLACEHOLDER_RE)) {
    const n = Number(m[1]);
    if (n > argCount) argCount = n;
  }
  return {
    argCount,
    expectsContext: content.includes('{context}'),
    // Same split + trim + filter the resolver applies — SEPARATOR_RE is the resolver's own.
    promptCount: content.split(SEPARATOR_RE).map((p) => p.trim()).filter(Boolean).length,
  };
}

/**
 * Rebuild the `%name` invocation text that `resolveSnippet` parses, ALWAYS double-quoting
 * args (`\` → `\\`, `"` → `\"`) so the resolver's tokenizer round-trips every arg exactly —
 * including empty strings and args containing spaces/quotes. `resolveSnippet`'s text-only
 * signature stays untouched (Hard Constraint: no existing-module signature changes).
 *
 * Callers must reject newline-containing args BEFORE calling this: the resolver extracts the
 * context block from the RAW text first, so a newline inside an arg could corrupt that
 * boundary. `context` is attached with the resolver's own `\n---context\n` marker.
 */
export function buildSnippetInvocation(name: string, args: readonly string[], context?: string): string {
  const quoted = args.map((a) => `"${a.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  const line = [`%${name}`, ...quoted].join(' ');
  return context !== undefined ? `${line}\n---context\n${context}` : line;
}

// ── Shared internals ─────────────────────────────────────────────────────────────────────

function errCode(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Where a person edits snippets in Hammoc's screen (named in refusals as the next step). */
const SNIPPETS_SCREEN_TEXT = "the project's Settings tab › Harness Workbench › Snippets";

/** Map a snippetService error (HARNESS_* code) to a clear, model-readable tool error. */
function mapSnippetServiceError(err: unknown, name: string): McpToolErrorResult {
  switch (errCode(err)) {
    case 'HARNESS_PATH_DENIED':
      return mcpToolError(`Invalid snippet name "${name}": ${errMessage(err)}`);
    case 'HARNESS_FILE_TOO_LARGE':
      return mcpToolError(
        `Snippet "${name}" exceeds the 100KB limit and cannot be read. Replace its body with hammoc_snippet_update (at most 100KB), or ask a person to shorten it in ${SNIPPETS_SCREEN_TEXT}.`,
      );
    case 'HARNESS_BUNDLED_READONLY':
      return mcpToolError(
        'Refused: bundled snippets are read-only. Copy it to the project or user scope with hammoc_snippet_copy and change the copy (a same-named copy takes precedence), or create a new one with scope \'project\' or \'user\'.',
      );
    default:
      return mcpToolError(`Snippet operation failed for "${name}": ${errMessage(err)}`);
  }
}

/** Map a resolver SnippetError to a clear tool error, by code. */
function mapSnippetResolverError(err: SnippetError, name: string): McpToolErrorResult {
  switch (err.code) {
    case 'NOT_FOUND':
      return mcpToolError(
        `Snippet "${name}" not found in any scope (project → user → bundled). Use ${HAMMOC_SNIPPET_READ_TOOL} or hammoc_snippet_list to see what exists.`,
      );
    case 'SIZE_EXCEEDED': {
      // The oversized file may be one the invoked snippet references with %other% —
      // name the file the resolver actually refused (RU-11.2 v2 verify4 new-2).
      const culprit = err.snippetName || name;
      const where = culprit === name ? `Snippet "${name}"` : `Snippet "${culprit}" (referenced as %${culprit}% from "${name}")`;
      return mcpToolError(
        `${where} exceeds the 100KB limit and cannot be resolved — nothing was pushed. Replace the body of "${culprit}" with hammoc_snippet_update (at most 100KB), or ask a person to shorten it in ${SNIPPETS_SCREEN_TEXT}.`,
      );
    }
    case 'PARSE_ERROR':
      return mcpToolError(`Snippet "${name}" failed to resolve: ${err.message}`);
  }
}

export interface PushOutcome {
  targetSessionId: string;
  chainLength: number;
  permissionMode: PermissionMode;
  /** A failure stopped the target's chain — the items wait for a person (RU-01.2.1 v2 #53). */
  halted?: true;
}

/** The ceiling a turn a tool call leaves behind runs under (Story 61.6 — extracted from the
 * push path so hammoc_session_send / _steer / _edit_branch use the very same clamp). */
export type CallerTurnCeiling =
  | { ok: true; permissionMode: PermissionMode; codexPolicyCap: CodexPolicyCap }
  | { ok: false; reason: string };

/**
 * Escalation clamp: the basis is ALWAYS the calling session's live mode — even for a cross-session target, so an Ask session cannot plant a
 * broader-mode turn elsewhere. The mode is always concrete (an omitted request inherits).
 * The same valve on the Codex axis: if the target turns out to be a Codex conversation, the
 * turn runs no wider than the calling conversation — nor than an explicitly narrower
 * requested mode.
 * Story 64.1: the mode is the caller reading (a resident engine's after its turn ended); an
 * unknown one is refused — it used to fall to Ask and run a Bypass conversation's push asking.
 */
export function callerTurnCeiling(
  deps: Pick<ChainSnippetToolDeps, 'getSessionPermissionMode' | 'getSessionCodexPolicyCap'>,
  callerSessionId: string,
  requested: PermissionMode | undefined,
  traceTag = 'chain_push',
): CallerTurnCeiling {
  const liveMode = deps.getSessionPermissionMode(callerSessionId);
  if (liveMode === undefined) {
    log.info(`[PERM-TRACE] mcp-clamp(${traceTag}): caller=${callerSessionId}, live=UNKNOWN, requested=${requested ?? 'none(inherit)'}, result=REJECTED`);
    return { ok: false, reason: UNKNOWN_CALLER_PERMISSION_REFUSAL };
  }
  const clamp = clampPermissionMode(liveMode, requested);
  log.info(`[PERM-TRACE] mcp-clamp(${traceTag}): caller=${callerSessionId}, live=${liveMode}, requested=${requested ?? 'none(inherit)'}, result=${clamp.ok ? clamp.mode : 'REJECTED'}`);
  if (!clamp.ok) return { ok: false, reason: clamp.reason };
  const callerCap = deps.getSessionCodexPolicyCap(callerSessionId);
  const codexPolicyCap = requested !== undefined ? clampCodexPolicy(callerCap, codexCapForMode(clamp.mode)) : callerCap;
  return { ok: true, permissionMode: clamp.mode, codexPolicyCap };
}

/** The project a push lands in. `cross` = another than the calling session's. */
interface PushProject {
  projectSlug: string;
  projectPath: string;
  cross: boolean;
}

/**
 * The project a push/inject targets (Story 60.2, AC3): an explicit `projectSlug` resolved
 * by the session tools' resolver; the calling project's own slug — or none — is the
 * calling project, exactly as before (SM 결정 5). `unboundError` keeps each tool's own
 * message for an unbound caller that named no project.
 */
async function resolvePushProject(
  deps: ChainSnippetToolDeps,
  ctx: { projectSlug?: string; projectPath?: string },
  argSlug: string | undefined,
  unboundError: string,
): Promise<{ ok: true; project: PushProject } | { ok: false; error: McpToolErrorResult }> {
  const own = (): { ok: true; project: PushProject } | { ok: false; error: McpToolErrorResult } =>
    ctx.projectPath && ctx.projectSlug
      ? { ok: true, project: { projectSlug: ctx.projectSlug, projectPath: ctx.projectPath, cross: false } }
      : { ok: false, error: mcpToolError(unboundError) };
  if (argSlug === undefined || !isCrossProject(ctx.projectSlug, argSlug)) return own();
  const resolved = await resolveTargetProject(undefined, deps, argSlug, 'a push into another project');
  if (!resolved.ok) return resolved;
  // The registered slug may differ from the argument (case on Windows): still the caller's.
  if (!isCrossProject(ctx.projectSlug, resolved.projectSlug)) return own();
  return { ok: true, project: { projectSlug: resolved.projectSlug, projectPath: resolved.projectPath, cross: true } };
}

/** The project whose project-scope snippets a snippet tool uses (RU-05.1 v2 #12). */
export interface SnippetProject {
  projectSlug: string;
  projectPath?: string;
  cross: boolean;
}

/** The `projectSlug` argument every snippet tool takes (RU-05.1 v2 #12). */
export const SNIPPET_PROJECT_ARG_DESCRIPTION =
  "Project slug (see hammoc_project_list) whose project-scope snippets to use. Omit for the calling session's project.";

/**
 * RU-05.1 v2 verify14 new-A: `projectSlug` on read / expand / create picks whose project scope
 * those tools use, but hammoc_snippet_inject always resolves in the CALLING session's project
 * (Story 60.2 AC3 — its `projectSlug` names the receiving session's project). So "what this shows
 * is what inject will use" holds only with `projectSlug` omitted; a result about another
 * project's snippet carries this line, and the way to send that body is expand + push.
 *
 * RU-05.1 v2 verify15 new-B: expand returns a display-bounded copy (prompt count and characters
 * per prompt — hard constraint 8, `truncated`), while inject / chat `%name` and push send whole
 * text. So expand + push sends the snippet intact only when the expansion is not truncated; a
 * truncated one would go out cut short, and the whole body then goes only through inject called
 * from a conversation of that project.
 */
const SNIPPET_INJECT_RESOLVES_IN_CALLER_HEAD =
  `${HAMMOC_SNIPPET_INJECT_TOOL} resolves a snippet in the CALLING session's project (then user → bundled), not in the project \`projectSlug\` names here — it may send a different body or find none.`;
const SNIPPET_SEND_WHOLE_FROM_THAT_PROJECT =
  `only ${HAMMOC_SNIPPET_INJECT_TOOL} called from a conversation of that project sends it whole`;
export const SNIPPET_INJECT_RESOLVES_IN_CALLER =
  `${SNIPPET_INJECT_RESOLVES_IN_CALLER_HEAD} ` +
  `To send this project's snippet, expand it with hammoc_snippet_expand (same \`projectSlug\`) and, if that expansion is not \`truncated\`, push the prompts it returns with ${HAMMOC_CHAIN_PUSH_TOOL}; ` +
  `a truncated expansion would be sent cut short — then ${SNIPPET_SEND_WHOLE_FROM_THAT_PROJECT}.`;
/** verify15 new-B: the line a TRUNCATED expansion of another project's snippet carries instead. */
export const SNIPPET_CROSS_EXPANSION_TRUNCATED =
  `${SNIPPET_INJECT_RESOLVES_IN_CALLER_HEAD} ` +
  `These prompts are TRUNCATED (\`truncated\`) — do not push them with ${HAMMOC_CHAIN_PUSH_TOOL}: it would send them cut short. ` +
  `This project's snippet cannot be sent intact this way; ${SNIPPET_SEND_WHOLE_FROM_THAT_PROJECT}.`;
/** verify15 new-B: the line a TRUNCATED expansion in the calling session's own project carries. */
export const SNIPPET_OWN_EXPANSION_TRUNCATED =
  `These prompts are TRUNCATED (\`truncated\`) — they are not the whole expansion, so do not push them with ${HAMMOC_CHAIN_PUSH_TOOL}; ` +
  `${HAMMOC_SNIPPET_INJECT_TOOL} sends the snippet whole.`;

/**
 * RU-05.1 v2 #12: the project a snippet tool's project scope means — an explicit `projectSlug`
 * resolved like every other tool's (`resolveTargetProject`: shape check → a registered project,
 * else a refusal), omitted = the calling session's project, or none when the session is bound to
 * no project (the tool then sees the user and bundled scopes only, as before). Before this the
 * snippet tools took no project argument, so a `projectSlug` the model sent was dropped and the
 * call quietly read or wrote the CALLING project's snippets.
 */
export async function resolveSnippetProject(
  ctx: { projectSlug?: string; projectPath?: string } | undefined,
  deps: Pick<ChainSnippetToolDeps, 'resolveProjectBySlug'>,
  argSlug: string | undefined,
): Promise<{ ok: true; project: SnippetProject | undefined } | { ok: false; error: McpToolErrorResult }> {
  if (argSlug === undefined) {
    return {
      ok: true,
      project: ctx?.projectSlug ? { projectSlug: ctx.projectSlug, ...(ctx.projectPath ? { projectPath: ctx.projectPath } : {}), cross: false } : undefined,
    };
  }
  const resolved = await resolveTargetProject(undefined, deps, argSlug, "another project's snippets");
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    project: { projectSlug: resolved.projectSlug, projectPath: resolved.projectPath, cross: isCrossProject(ctx?.projectSlug, resolved.projectSlug) },
  };
}

/** A user-scope write names no project — a `projectSlug` beside it would be silently meaningless. */
export const SNIPPET_USER_SCOPE_WITH_PROJECT =
  "`projectSlug` picks whose project scope to use, but scope 'user' belongs to no project — nothing was written. Omit `projectSlug`, or use scope 'project'.";

/**
 * Shared validate → clamp → push path for chain_push and snippet_inject (AC4 "same path"):
 * resolve the target session (in the target project — the caller's unless `projectSlug`
 * named another, Story 60.2), clamp the requested mode against the CALLING session's live
 * mode, then hand the prompts to the synchronous chain store. Every await here completes
 * before the push — the store's atomicity contract.
 */
async function validateTargetClampAndPush(
  deps: ChainSnippetToolDeps,
  ctx: { sessionId: string; projectSlug?: string },
  project: PushProject,
  prompts: string[],
  args: { sessionId?: string; permissionMode?: PermissionMode; interruptRun?: boolean; turn?: ChainTurnSettings },
): Promise<{ ok: true; outcome: PushOutcome } | { ok: false; error: McpToolErrorResult }> {
  // Another project has no "current session" (Story 60.2, SM 결정 5).
  if (project.cross && args.sessionId === undefined) {
    return {
      ok: false,
      error: mcpToolError(
        `\`sessionId\` is required when \`projectSlug\` names another project ("${project.projectSlug}") — there is no current session there. Find one with hammoc_session_list (projectSlug "${project.projectSlug}").`,
      ),
    };
  }
  const target = args.sessionId ?? ctx.sessionId;

  if (target !== ctx.sessionId || project.cross) {
    // Chain disk persistence requires UUID session ids (websocket chain:add contract).
    if (!UUID_RE.test(target)) {
      return {
        ok: false,
        error: mcpToolError(`Target sessionId "${target}" is not a valid session id (UUID expected).`),
      };
    }
    // Two-source existence check: a running stream OF THE TARGET PROJECT covers
    // the sessions-index lag of a first-turn session; the index covers idle
    // sessions. Checked in the target project — the chain item's
    // workingDirectory is the drain cwd, which must be that project's path.
    // (RU-05 #1: the streaming leg verifies the project too — a bare "is
    // running anywhere" let an id of another project slip past as this one's.)
    const exists =
      deps.isSessionStreamingInProject(target, project.projectSlug) ||
      (await deps.sessionExists(project.projectPath, target));
    if (!exists) {
      return {
        ok: false,
        error: mcpToolError(
          project.cross
            ? `Target session "${target}" was not found in project "${project.projectSlug}". Find its sessions with hammoc_session_list (projectSlug "${project.projectSlug}").`
            : `Target session "${target}" was not found in this project. Omit sessionId to push to the current session, or pass \`projectSlug\` if it belongs to another project.`,
        ),
      };
    }
  }

  // Story 59.4 (detail 11): a push from a run's OWN turn (the calling
  // conversation is held by a run and the turn is the runner's, not a person's
  // nor one a person steered into) is that run's input — marked with its tree.
  // Into a conversation the same tree holds (self-push included) it is refused
  // as before (contract ⑥ #4); anywhere else it is queued with the mark. Every
  // other push — a person's turn, a conversation no run holds — has no mark.
  // One judgment here covers hammoc_chain_push and hammoc_snippet_inject.
  const callerTree = sharedSessionOwnershipLedger.ownerOf(ctx.sessionId)?.instanceId;
  const runnerTree = callerTree !== undefined && deps.isRunnerOwnTurn(ctx.sessionId) ? callerTree : undefined;
  const targetTree = sharedSessionOwnershipLedger.ownerOf(target)?.instanceId;
  if (runnerTree !== undefined && targetTree === runnerTree) {
    return {
      ok: false,
      error: mcpToolError(
        `Target session "${target}" is held by script instance "${sessionOwnerLabel(target)}" — the run that is calling this tool owns it, so its own chain items cannot be pushed there while it holds the session: the run's script decides what runs there next. Nothing was queued. Put follow-up work in this step's answer for the script to act on, or push into a conversation this run does not hold.`,
      ),
    };
  }

  // Escalation clamp on both axes — the calling session's ceiling (callerTurnCeiling).
  const ceiling = callerTurnCeiling(deps, ctx.sessionId, args.permissionMode);
  if (!ceiling.ok) {
    return { ok: false, error: mcpToolError(ceiling.reason) };
  }
  const { codexPolicyCap } = ceiling;

  // Story 59.4 (AC2): into a conversation a run holds, the items are recorded
  // as interjections first — after every check that could refuse the push, so
  // a push that never happens does not stop the run. The source rides every
  // item (AC7): a target taken by a run after the push is re-recorded at drain.
  // A caller of another project rides along with its project — titled there (RU-15.1 v2 #13).
  // A same-project caller carries none: it follows the run's project, across a move too
  // (RU-15.1 v2 verify5 신규-A — a recorded slug goes stale when the project moves).
  const interjectionSource: RunnerInterjectionSource = {
    by: 'agent',
    via: 'queued',
    callerSessionId: ctx.sessionId,
    ...(project.cross && ctx.projectSlug !== undefined ? { callerProjectSlug: ctx.projectSlug } : {}),
  };
  let itemIds: string[] | undefined;
  if (targetTree !== undefined) {
    const precheck = deps.checkPush(target, prompts, project.projectPath);
    if (!precheck.ok) return { ok: false, error: pushRefusal(precheck, prompts.length) };
    itemIds = prompts.map(() => deps.newItemId());
    // Story 60.2 (AC6): a step in progress there is only interrupted on
    // explicit consent — the check runs inside the record itself, so no step
    // can start between a passed check and its record.
    const recorded = await deps.recordInterjections(target, itemIds, interjectionSource, {
      requireConsent: args.interruptRun !== true,
    });
    if (!recorded.ok) {
      if (recorded.consentRequired) {
        const { label, running } = recorded.consentRequired;
        const effect = running
          ? 'pushing now would stop that run (the step is asked again when it resumes)'
          : "that run is already stopped, but pushing now would void the step's answer there — it is asked again when the run resumes";
        return {
          ok: false,
          error: mcpToolError(
            `Target session "${target}" is held by script instance "${label}" and a step of that run is in progress there — ${effect}. Nothing was queued. ` +
              'Call again with `interruptRun: true` only if this instruction is worth that; to just check on the run, use hammoc_runner_status or hammoc_session_status instead.',
          ),
        };
      }
      return {
        ok: false,
        error: mcpToolError(
          `Target session "${target}" is held by script instance "${sessionOwnerLabel(target)}" and the interjection into its step could not be recorded — nothing was queued. Try again, or tell the user.`,
        ),
      };
    }
  }
  const push = deps.pushChain(target, prompts, {
    workingDirectory: project.projectPath,
    permissionMode: ceiling.permissionMode,
    codexPolicyCap,
    interjectionSource,
    ...(args.turn ? { turn: args.turn } : {}),
    ...(itemIds ? { itemIds } : {}),
    ...(runnerTree !== undefined ? { runnerTree } : {}),
  });
  if (!push.ok) {
    // The chain filled while the record awaited: the causes leave the run.
    if (itemIds) deps.withdrawInterjections(target, itemIds);
    return { ok: false, error: pushRefusal(push, prompts.length) };
  }
  return {
    ok: true,
    outcome: { targetSessionId: target, chainLength: push.chainLength, permissionMode: ceiling.permissionMode, ...(push.halted ? { halted: true as const } : {}) },
  };
}

/**
 * Story 61.6: queue prompts into ANOTHER conversation (of `project`) exactly as
 * hammoc_chain_push does — the same run checks, clamp, interjection record (`interruptRun`
 * consent) and push — with the model / effort hammoc_session_send picked. Production deps.
 */
export function queueIntoSession(
  caller: { sessionId: string; projectSlug?: string },
  project: { projectSlug: string; projectPath: string; cross: boolean },
  prompts: string[],
  args: { sessionId: string; permissionMode?: PermissionMode; interruptRun?: boolean; turn?: ChainTurnSettings },
): Promise<{ ok: true; outcome: PushOutcome } | { ok: false; error: McpToolErrorResult }> {
  return validateTargetClampAndPush(defaultDeps(), caller, project, prompts, args);
}

/** Description lines shared by push/inject (Story 60.2 — read by cheap models, so each
 * tool's own description carries when to use them). */
const PROJECT_SLUG_ARG_DESCRIPTION =
  'Target project slug (see hammoc_project_list) to push into a session of ANOTHER project — ' +
  '`sessionId` is then required. The items run in that project\'s folder, under this session\'s ' +
  'permission ceiling. Omit = this project.';
const INTERRUPT_RUN_ARG_DESCRIPTION =
  'Set true to push even when a script run holds the target session and a step of it is in ' +
  'progress there — the run stops (or, if already stopped, that step is asked again on resume). ' +
  'Without it such a push is refused and nothing is queued. Use it only for an instruction worth ' +
  'stopping the run for; to check on a run, use hammoc_runner_status / hammoc_session_status. ' +
  'No effect on a session no run is in the middle of.';

/** The tool error for a refused chain push (cap / content limit / a moving project). */
function pushRefusal(push: Exclude<PushChainItemsResult, { ok: true }>, requested: number): McpToolErrorResult {
  if (push.kind === 'relocating') {
    return mcpToolError(
      'The target project is being relocated right now — nothing was queued (an item queued now could not run in the moving folder). Try again after the move finishes.',
    );
  }
  if (push.kind === 'cap') {
    // Story 40.2 shared contract, first real consumer (TRAC-001 chain axis).
    return capExceededError('chain', `${push.currentCount} item(s) already queued, requested ${requested} more`, push.cap);
  }
  return mcpToolError(
    `Prompt at index ${push.index} exceeds the 100KB per-item limit (existing chain limit) — shorten it or split the work.`,
  );
}

/** Success-note suffix shared by push/inject — states the observable execution contract. */
const PUSH_TIMING_NOTE =
  'Items are visible in the chain banner and run sequentially, one per turn: after the current turn ends for a self-push, or immediately if the target session is idle.';

/** RU-01.2.1 v2 #53: what a push into a stopped chain is told instead of "runs next". */
export const CHAIN_HALTED_NOTE =
  'The chain of that conversation is STOPPED: an earlier turn failed, so the waiting items (these included) do not run until a person continues the chain or sends the failed item again on the chat screen.';

/** The timing note a push result ends with — the halted note when the chain is stopped. */
function pushTimingNote(outcome: PushOutcome): string {
  return outcome.halted ? CHAIN_HALTED_NOTE : PUSH_TIMING_NOTE;
}

// ── Registrar ────────────────────────────────────────────────────────────────────────────

/**
 * Register the Story 40.4 chain/snippet tools on an McpServer. Called per MCP session by
 * `hammocMcpService.buildServer()`; handlers read their per-request Hammoc context from
 * `extra.authInfo.extra.hammoc`, so no session identity is captured at registration time.
 */
export function registerChainSnippetTools(
  server: McpServer,
  deps: ChainSnippetToolDeps = defaultDeps(),
): void {
  server.registerTool(
    HAMMOC_SNIPPET_READ_TOOL,
    {
      title: 'Read a Hammoc snippet',
      description:
        'Read a %-snippet body plus its derived argument schema: argCount (highest {argN} ' +
        'placeholder), expectsContext (has a {context} placeholder), promptCount (how many ' +
        'prompts the `---` separators split it into) — counted on the body as it is sent: a `%other%` reference in it ' +
        'is first replaced by that snippet\'s body (same precedence), so its placeholders and prompts count too; ' +
        '`content` is the body as stored — ' +
        'and its last modified time and content version ' +
        '(`mtime` and `version` — pass them as `expectedMtime` and `expectedVersion` to hammoc_snippet_update ' +
        'or hammoc_snippet_delete). Omit `scope` to resolve with the SAME ' +
        "precedence chat %name uses (project → user → bundled). 'project' is the calling session's project, or the one `projectSlug` names. " +
        `With \`projectSlug\` omitted, what this shows is what ${HAMMOC_SNIPPET_INJECT_TOOL} will use; with another project's \`projectSlug\` it is not — ` +
        `${HAMMOC_SNIPPET_INJECT_TOOL} resolves in the calling session's project, so send another project's snippet with hammoc_snippet_expand + ${HAMMOC_CHAIN_PUSH_TOOL} when that expansion is not \`truncated\` ` +
        `(a truncated one would be sent cut short — then ${SNIPPET_SEND_WHOLE_FROM_THAT_PROJECT}).`,
      inputSchema: {
        name: z.string().describe('Snippet name (as listed by hammoc_snippet_list)'),
        scope: z
          .enum(['project', 'user', 'bundled'])
          .optional()
          .describe('Read from one specific scope. Omit for runtime precedence (project → user → bundled).'),
        projectSlug: z.string().optional().describe(SNIPPET_PROJECT_ARG_DESCRIPTION),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args: { name: string; scope?: SnippetScope; projectSlug?: string }, extra) => {
      const ctx = contextFromExtra(extra);
      try {
        validateSnippetName(args.name);
      } catch (err) {
        return mcpToolError(`Invalid snippet name "${args.name}": ${errMessage(err)}`);
      }
      const where = await resolveSnippetProject(ctx, deps, args.projectSlug);
      if (!where.ok) return where.error;
      const project = where.project;

      const readResult = async (res: SnippetReadResponse) => {
        // Count what is sent: nested %name% references pull in their bodies' placeholders
        // and `---` splits (RU-11.2 v2 verify4 new-1). A body that cannot expand still
        // reads — it is what someone repairs — counted as stored, with the refusal named.
        let sent = res.content;
        let expandNote = '';
        try {
          sent = await deps.expandSnippetBody(res.name, res.content, project?.projectPath);
        } catch (err) {
          if (!(err instanceof SnippetError)) throw err;
          expandNote = ` Its nested %name% references cannot be expanded (${err.message}), so ${HAMMOC_SNIPPET_INJECT_TOOL} and chat %name refuse it until that is fixed — the counts are of this body alone.`;
        }
        const argSchema = deriveSnippetArgSchema(sent);
        return toolResult(
          `Snippet "${res.name}" (scope ${res.scope}): takes ${argSchema.argCount} positional arg(s)` +
            `${argSchema.expectsContext ? ' + a context block' : ''}, splits into ${argSchema.promptCount} prompt(s).${expandNote}` +
            `${project?.cross ? ` ${SNIPPET_INJECT_RESOLVES_IN_CALLER}` : ''}`,
          {
            scope: res.scope,
            name: res.name,
            content: res.content,
            size: res.size,
            mtime: res.mtime,
            ...(res.version !== undefined ? { version: res.version } : {}),
            argSchema,
            ...(project ? { projectSlug: project.projectSlug } : {}),
            ...(project?.cross ? { notice: CROSS_PROJECT_NOTICE } : {}),
          },
        );
      };

      if (args.scope) {
        if (args.scope === 'project' && !project) {
          return mcpToolError(
            "scope 'project' requires a project-bound session — this session is not bound to a Hammoc project. Use scope 'user' or 'bundled', or name the project with `projectSlug`.",
          );
        }
        try {
          return readResult(await deps.readSnippet({ scope: args.scope, projectSlug: project?.projectSlug, name: args.name }));
        } catch (err) {
          if (errCode(err) === 'HARNESS_FILE_NOT_FOUND') {
            return mcpToolError(
              `Snippet "${args.name}" not found in scope '${args.scope}'. See hammoc_snippet_list, or omit \`scope\` to search every scope.`,
            );
          }
          return mapSnippetServiceError(err, args.name);
        }
      }

      // Scope omitted: first hit in project (when bound) → user → bundled — the runtime
      // %name precedence mirror, so read shows exactly what inject/`%name` would resolve.
      const scopes: SnippetScope[] = project ? ['project', 'user', 'bundled'] : ['user', 'bundled'];
      for (const scope of scopes) {
        try {
          return readResult(await deps.readSnippet({ scope, projectSlug: project?.projectSlug, name: args.name }));
        } catch (err) {
          if (errCode(err) === 'HARNESS_FILE_NOT_FOUND') continue; // fall to the next scope
          return mapSnippetServiceError(err, args.name);
        }
      }
      return mcpToolError(
        `Snippet "${args.name}" not found in any scope (${scopes.join(' → ')}). Use hammoc_snippet_list to see what exists.`,
      );
    },
  );

  server.registerTool(
    HAMMOC_CHAIN_PUSH_TOOL,
    {
      title: 'Push prompts onto a Hammoc chain',
      description:
        "Append one or more prompts to a session's prompt chain — each item runs as its own " +
        'future turn, in order. Omit `sessionId` to schedule follow-up work for the CURRENT ' +
        'session: items pushed mid-turn start after this turn ends (this is how to split big ' +
        'work across multiple turns). Set `sessionId` to another session to inject prompts there ' +
        '(they run immediately when that session is idle) — of this project, or of another with ' +
        '`projectSlug` (then `sessionId` is required). If a script run is in the middle of a step ' +
        'in the target session the push is refused unless `interruptRun: true` (that stops the run). ' +
        'A cross-session ' +
        'push returns immediately; to know when the target finished those turns, observe it ' +
        '(hammoc_session_status, or hammoc_session_list `streaming` flags), or have its final ' +
        'pushed prompt report back via chain_push targeting YOUR session id. (For orchestrating ' +
        'whole work units with completion wake-ups, use runner instances: hammoc_runner_spawn + ' +
        'hammoc_runner_wait.) The chain ' +
        `is capped (existing Hammoc limit — default ${CHAIN_MAX_ITEMS} items, user-configurable in Settings) ` +
        'and shown in the chain banner. Omit ' +
        "`permissionMode` to inherit the calling session's mode (recommended); requesting a " +
        'broader mode than the session is rejected.',
      inputSchema: {
        prompts: z
          .array(z.string())
          .min(1)
          .describe('Prompt texts to append, in order. Each becomes one future turn. One message = a one-item array.'),
        sessionId: z
          .string()
          .optional()
          .describe('Target session id. Omit = current session (self-scheduling); set = another session (of this project, or of `projectSlug`).'),
        permissionMode: z
          .enum(PERMISSION_MODE_VALUES)
          .optional()
          .describe("Permission mode for the pushed items' turns. Omit to inherit the session mode (recommended)."),
        projectSlug: z.string().optional().describe(PROJECT_SLUG_ARG_DESCRIPTION),
        interruptRun: z.boolean().optional().describe(INTERRUPT_RUN_ARG_DESCRIPTION),
      },
      annotations: { openWorldHint: false },
    },
    async (
      args: { prompts: string[]; sessionId?: string; permissionMode?: PermissionMode; projectSlug?: string; interruptRun?: boolean },
      extra,
    ) => {
      const ctx = contextFromExtra(extra);
      if (!ctx) {
        return mcpToolError(
          'This session is not bound to a Hammoc project, so there is no prompt chain to push to. Open the session from a project and retry.',
        );
      }
      // Chain items carry the drain working directory — an unbound session cannot hold a chain
      // of its own; another project's session can (Story 60.2: `projectSlug` + `sessionId`).
      const scope = await resolvePushProject(
        deps,
        ctx,
        args.projectSlug,
        'This session is not bound to a Hammoc project, so there is no prompt chain to push to. Open the session from a project and retry, or pass `projectSlug` + `sessionId` to push into a session of a registered project.',
      );
      if (!scope.ok) return scope.error;
      // Blank-prompt rejection with the offending index (chain:add mirror), before any push.
      const blankIdx = args.prompts.findIndex((p) => !p.trim());
      if (blankIdx !== -1) {
        return mcpToolError(
          `Prompt at index ${blankIdx} is empty or whitespace-only — every chain item needs content.`,
        );
      }

      const pushed = await validateTargetClampAndPush(deps, ctx, scope.project, args.prompts, args);
      if (!pushed.ok) return pushed.error;

      const { outcome } = pushed;
      log.info(
        `MCP chain_push: target="${outcome.targetSessionId}"${outcome.targetSessionId !== ctx.sessionId ? ' (cross-session)' : ''}${scope.project.cross ? ` (project ${scope.project.projectSlug})` : ''}, items=${args.prompts.length}, chainLength=${outcome.chainLength}, mode=${outcome.permissionMode}`,
      );
      return toolResult(
        `Pushed ${args.prompts.length} item(s) — the chain now has ${outcome.chainLength}. ${pushTimingNote(outcome)}`,
        {
          pushed: true,
          itemCount: args.prompts.length,
          chainLength: outcome.chainLength,
          targetSessionId: outcome.targetSessionId,
          projectSlug: scope.project.projectSlug,
          ...(outcome.halted ? { halted: true } : {}),
        },
      );
    },
  );

  server.registerTool(
    HAMMOC_SNIPPET_INJECT_TOOL,
    {
      title: 'Inject a Hammoc snippet into a chain',
      description:
        'Resolve a %-snippet (filling {arg1}..{argN} and {context}) and push the resulting ' +
        `prompt(s) onto a session's chain — a convenience wrapper over ${HAMMOC_CHAIN_PUSH_TOOL} ` +
        'using the exact resolver chat %name uses. `args` are positional and single-line; pass ' +
        'multi-line data via `context`. The snippet resolves in THIS project; the target may be a ' +
        'session of another project (`projectSlug` + `sessionId`). Target/permission semantics are ' +
        `identical to ${HAMMOC_CHAIN_PUSH_TOOL} (item cap (default ${CHAIN_MAX_ITEMS}), mode inherit/clamp, ` +
        'refused into a run\'s step in progress unless `interruptRun: true`).',
      inputSchema: {
        name: z.string().describe('Snippet name (as used after % in chat)'),
        args: z
          .array(z.string())
          .optional()
          .describe('Positional arguments filling {arg1}..{argN}. Single-line only — use `context` for multi-line data.'),
        context: z
          .string()
          .optional()
          .describe('Multi-line context block substituted into {context} placeholders.'),
        sessionId: z
          .string()
          .optional()
          .describe('Target session id — same semantics as hammoc_chain_push.'),
        permissionMode: z
          .enum(PERMISSION_MODE_VALUES)
          .optional()
          .describe("Permission mode for the injected items' turns. Omit to inherit (recommended)."),
        projectSlug: z.string().optional().describe(PROJECT_SLUG_ARG_DESCRIPTION),
        interruptRun: z.boolean().optional().describe(INTERRUPT_RUN_ARG_DESCRIPTION),
      },
      annotations: { openWorldHint: false },
    },
    async (
      args: {
        name: string;
        args?: string[];
        context?: string;
        sessionId?: string;
        permissionMode?: PermissionMode;
        projectSlug?: string;
        interruptRun?: boolean;
      },
      extra,
    ) => {
      const ctx = contextFromExtra(extra);
      // Snippets resolve against the CALLING project (Story 60.2, AC3) — an unbound session
      // has none to resolve in, whichever project it targets.
      if (!ctx?.projectPath || !ctx.projectSlug) {
        return mcpToolError(
          'This session is not bound to a Hammoc project — snippets resolve against the project and chain items need its working directory. ' +
            "Call it from a conversation opened from a project; to push plain prompts into a registered project's session from here, use hammoc_chain_push with `projectSlug` + `sessionId`.",
        );
      }
      const scope = await resolvePushProject(deps, ctx, args.projectSlug, '');
      if (!scope.ok) return scope.error;
      try {
        validateSnippetName(args.name);
      } catch (err) {
        return mcpToolError(`Invalid snippet name "${args.name}": ${errMessage(err)}`);
      }
      // Newline args would corrupt the context-block boundary the resolver extracts from the
      // RAW invocation text — reject BEFORE reconstruction.
      const snippetArgs = args.args ?? [];
      const nlIdx = snippetArgs.findIndex((a) => a.includes('\n'));
      if (nlIdx !== -1) {
        return mcpToolError(
          `Argument at index ${nlIdx} contains a newline — use \`context\` for multi-line content.`,
        );
      }

      let prompts: string[];
      try {
        prompts = await deps.resolveSnippet(
          buildSnippetInvocation(args.name, snippetArgs, args.context),
          ctx.projectPath,
        );
      } catch (err) {
        if (err instanceof SnippetError) {
          return mapSnippetResolverError(err, args.name);
        }
        throw err;
      }

      const pushed = await validateTargetClampAndPush(deps, ctx, scope.project, prompts, args);
      if (!pushed.ok) return pushed.error;

      const { outcome } = pushed;
      log.info(
        `MCP snippet_inject: snippet="${args.name}", target="${outcome.targetSessionId}"${scope.project.cross ? ` (project ${scope.project.projectSlug})` : ''}, resolved=${prompts.length}, chainLength=${outcome.chainLength}, mode=${outcome.permissionMode}`,
      );
      return toolResult(
        `Resolved "%${args.name}" to ${prompts.length} prompt(s) and pushed them — the chain now has ${outcome.chainLength}. ${pushTimingNote(outcome)}`,
        {
          pushed: true,
          resolvedPromptCount: prompts.length,
          chainLength: outcome.chainLength,
          targetSessionId: outcome.targetSessionId,
          projectSlug: scope.project.projectSlug,
          ...(outcome.halted ? { halted: true } : {}),
        },
      );
    },
  );

  server.registerTool(
    HAMMOC_SNIPPET_CREATE_TOOL,
    {
      title: 'Create a Hammoc snippet',
      description:
        'Create a new %-snippet on the fly. Body syntax: {arg1}..{argN} positional ' +
        'placeholders, {context} for a caller-supplied context block, `---` on its own line ' +
        'splits the body into multiple sequential prompts. Once created it is immediately ' +
        `usable via %name in chat or ${HAMMOC_SNIPPET_INJECT_TOOL}. Existing snippets are ` +
        "never overwritten; the bundled scope is read-only. `projectSlug` creates it in another project's project scope.",
      inputSchema: {
        name: z.string().describe('New snippet name ([A-Za-z0-9._-]+)'),
        content: z.string().describe('Snippet body (markdown, max 100KB).'),
        scope: z
          .enum(['project', 'user'])
          .optional()
          .describe("Where to create it: 'project' (default — this project's .hammoc/snippets/, or the `projectSlug` project's) or 'user' (global ~/.hammoc/snippets/)."),
        projectSlug: z.string().optional().describe(SNIPPET_PROJECT_ARG_DESCRIPTION),
      },
      annotations: { openWorldHint: false },
    },
    async (args: { name: string; content: string; scope?: 'project' | 'user'; projectSlug?: string }, extra) => {
      const ctx = contextFromExtra(extra);
      const scope = args.scope ?? 'project';
      try {
        validateSnippetName(args.name);
      } catch (err) {
        return mcpToolError(`Invalid snippet name "${args.name}": ${errMessage(err)}`);
      }
      // Pre-reflect the EXISTING 100KB file limit (bytes, like the on-disk stat the resolver
      // checks) — an oversized snippet would be unreadable/uninjectable dead weight.
      if (Buffer.byteLength(args.content, 'utf-8') > MAX_SNIPPET_BYTES) {
        return mcpToolError(
          'Snippet content exceeds the 100KB limit (existing snippet-file limit) — an oversized snippet could not be read or injected afterwards. Nothing was created; shorten it, or split it into several snippets.',
        );
      }
      if (scope === 'user' && args.projectSlug !== undefined) return mcpToolError(SNIPPET_USER_SCOPE_WITH_PROJECT);
      const where = await resolveSnippetProject(ctx, deps, args.projectSlug);
      if (!where.ok) return where.error;
      const project = scope === 'project' ? where.project : undefined;
      if (scope === 'project' && !project) {
        return mcpToolError(
          "This session is not bound to a Hammoc project — pass scope:'user' to create a global snippet instead, or name the project with `projectSlug`.",
        );
      }

      try {
        const res = await deps.createSnippet(
          { scope, projectSlug: project?.projectSlug, name: args.name },
          { content: args.content },
        );
        log.info(`MCP snippet_create: name="${args.name}", scope=${scope}${project?.cross ? ` (project ${project.projectSlug})` : ''}, size=${res.size}`);
        return toolResult(
          `Created snippet "${args.name}" (scope ${scope}${project ? `, project "${project.projectSlug}"` : ''}, ${res.size} bytes). It is immediately usable: %${args.name} in chat${project?.cross ? ` there, or ${HAMMOC_SNIPPET_INJECT_TOOL} called from a conversation of that project (it resolves in the calling session's project)` : `, or ${HAMMOC_SNIPPET_INJECT_TOOL}`}.`,
          { created: true, scope, name: args.name, size: res.size, ...(project ? { projectSlug: project.projectSlug } : {}) },
        );
      } catch (err) {
        if (errCode(err) === 'HARNESS_FILE_EXISTS') {
          return mcpToolError(
            `Snippet "${args.name}" already exists in scope '${scope}' — choose another name, or it may already serve your purpose (read it first with ${HAMMOC_SNIPPET_READ_TOOL}).`,
          );
        }
        return mapSnippetServiceError(err, args.name);
      }
    },
  );
}
