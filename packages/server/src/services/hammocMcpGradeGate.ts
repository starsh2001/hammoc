/**
 * Story 61.1: the one gate every Epic 61 graded tool registers through. A tool declares
 * its grade and how to read its target from the input; the gate checks the declaration
 * against the grade roster when the tool is registered, and before every call reads the
 * calling session's ceiling and applies the grade judgment (utils/mcpGradePolicy) ahead
 * of the handler. A refused call never reaches the handler. Handlers never judge grades
 * themselves — so no story can forget the check or grow its own variant of it.
 *
 * Story 64.3: two refusals become a person's question when a person is behind the call — a
 * change only a Bypass conversation may make (`needs-bypass`) raises a tool-call card, and a
 * launch with no run level raises a run-level card once the judgment passes. The person's
 * approval runs THIS handler with the same input (no second implementation), judged again as
 * the person: the ceiling's thresholds drop out, `confirm` / not-yourself stay.
 *
 * Story 64.4: a working-tree change refused because other work runs in its project raises a
 * tool-call card too, listing that work. The person's approval re-counts it: work the card did
 * not show asks again, work that ended does not; then the call runs without the in-progress
 * threshold (the person saw the list). The call's own target conversation answering is no
 * card — the screen refuses that too.
 *
 * The 36 tools that predate Epic 61 (`existing` in the roster) do not pass through here
 * and are refused if they try (hard constraint 6).
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type {
  HammocScreenPlace,
  HumanConfirmationCard,
  PermissionMode,
  RunLevelConfirmationContent,
  RunLevelConfirmationLaunch,
  RunnerRunLevel,
  ToolCallConfirmationBusy,
  ToolCallConfirmationContent,
  ToolCallConfirmationEffect,
  ToolCallConfirmationReason,
} from '@hammoc/shared';
import {
  BOARD_CARD_ACTION_TOOL_NAME,
  HAMMOC_MCP_PREFIX,
  METHODOLOGY_ACTION_TOOL_NAME,
  RUNNER_LAUNCH_TOOL_NAMES,
  SESSION_FORK_TOOL_NAME,
  classifyHammocMcpTool,
  confirmationInputItems,
  confirmationPendingResult,
  deferredResultOf,
  gradeOf,
  HAMMOC_CONFIRMATION_STATUS_TOOL,
  mcpToolError,
  stableJson,
  toolResult,
  takeLaunchRunLevel,
  type McpToolGrade,
} from '../utils/mcpToolPolicy.js';
import {
  HAMMOC_SCREEN_PLACE_TEXT,
  UNKNOWN_CEILING,
  ceilingText,
  judgeGrade,
  type GradeTarget,
  type GradeVerdict,
  type McpCallCeiling,
  type TargetActivity,
} from '../utils/mcpGradePolicy.js';
import { contextFromExtra, type McpSessionContext } from '../utils/mcpSessionRegistry.js';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';
import { callerHasPerson, getActiveStreamMetaByProject, getCallerPermissionMode, getSessionCeiling } from '../handlers/websocket.js';
import { runLevelCallKeyOf, takeRunLevelGrant } from '../utils/runLevelGrants.js';
import { runningRunnerTrees } from './dashboardService.js';
import type { ConfirmationRequestInput, ConfirmationRequestResult, DeferredCall, DeferredCallView } from './humanConfirmationService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('hammocMcpGrade');

type ToolExtra = Parameters<typeof contextFromExtra>[0];

export interface GradedToolSpec<Shape extends z.ZodRawShape> {
  name: string;
  grade: McpToolGrade;
  title: string;
  description: string;
  inputSchema: Shape;
  annotations?: ToolAnnotations;
  /**
   * What the call acts on, read from its input — the gate judges this, the handler never does.
   * May read state (Story 61.4 — an effective setting, a project's real folder); throwing
   * GradeTargetError refuses the call with its message, any other throw refuses it too.
   */
  target: (input: z.infer<z.ZodObject<Shape>>, caller: McpSessionContext | undefined) => GradeTarget | Promise<GradeTarget>;
  /** The tool also reaches a Bypass-only surface — require Bypass on top of its grade. */
  alsoRequireBypass?: boolean;
  /**
   * Deletes or reverts a working tree — while other work runs in the target project, refused
   * (no person behind the call) or a card listing that work (Story 64.4).
   */
  worktreeDestructive?: boolean;
  /**
   * The handler refuses while a script run is live in the target project, as the screen does (a
   * project delete) — its card says to stop the run first (Story 64.4).
   */
  refusedWhileRunsLive?: boolean;
  /**
   * Starts a run — must be one of RUNNER_LAUNCH_TOOL_NAMES (its approval card asks for a run
   * level). The gate takes the call's run level before the grade judgment and hands it to the
   * handler (Story 61.3).
   */
  launchesRun?: boolean;
  /** Where in Hammoc's screen a person makes this change (named in R3 / R4 refusals and cards). */
  screen?: HammocScreenPlace;
}

/** What the gate took for a `launchesRun` tool's call (undefined for every other tool). */
export interface GradedLaunch {
  runLevel: RunnerRunLevel;
  /**
   * A call a person's card held: the calling conversation's mode and Codex policy cap as the call
   * read them — its completion report's envelope when they no longer read at approval (RU-05.2 v2
   * 신규-1). Absent on a call run at once, or when the call read them as unknown.
   */
  callerEnvelope?: { permissionMode: PermissionMode; codexPolicyCap: McpCallCeiling['codex'] };
  /**
   * The call ran on a person's card approval — it was a person's turn's call, decided when it was
   * made: at approval the turn is over and a conversation a run holds reads as the run's (SR-B v2 #6).
   */
  byPerson?: true;
}

export type GradedToolHandler<Shape extends z.ZodRawShape> = (
  input: z.infer<z.ZodObject<Shape>>,
  caller: McpSessionContext | undefined,
  extra: ToolExtra,
  launch: GradedLaunch | undefined,
) => CallToolResult | Promise<CallToolResult>;

export interface GradeGateDeps {
  gradeOf(toolName: string): McpToolGrade | 'existing' | undefined;
  /** READ_TOOLS membership (bare name). */
  isReadTool(toolName: string): boolean;
  /** RUNNER_LAUNCH_TOOL_NAMES membership (`mcp__hammoc__` name). */
  isRunLaunchTool(prefixedName: string): boolean;
  ceilingOf(sessionId: string): McpCallCeiling;
  /** Sessions with a running turn in the project (memory only). */
  runningTurnSessions(projectSlug: string): string[];
  /** Running script-run trees in the project, each as its root (memory only — never triggers a restore). */
  runningRunnerTrees(projectSlug: string): Array<{ instanceId: string; displayName: string }>;
  /** The calling session's mode (getCallerPermissionMode, read from ceilingOf's source) — a launch's run level when it is Auto / Bypass; undefined = unknown. */
  getSessionPermissionMode(sessionId: string): PermissionMode | undefined;
  /** The run level a person picked on this call's approval card, consumed. */
  takeRunLevelGrant(sessionId: string, callKey?: string): RunnerRunLevel | undefined;
  /** Story 64.3: a person is behind a call from this conversation (websocket callerHasPerson). Absent = nobody — the refusals stand. */
  callerHasPerson?(sessionId: string): boolean;
  /** Story 64.3: raise a human confirmation card — the ledger's raise only; answering is the person's. */
  requestConfirmation?(input: ConfirmationRequestInput): Promise<ConfirmationRequestResult>;
  /** Story 64.3: a conversation's title for a card (hub conversationTitle); undefined = unknown. */
  conversationTitle?(projectSlug: string, sessionId: string): Promise<string | undefined>;
}

/**
 * Thrown by a tool's `target` when what the call names cannot be acted on (no such project, a
 * project the list leaves out, nothing to change) — the call is refused with this message and
 * the handler never runs (Story 61.4).
 */
export class GradeTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GradeTargetError';
  }
}

function defaultDeps(): GradeGateDeps {
  // Bindings referenced inside the function body only (40.3/40.4 import-cycle discipline).
  return {
    gradeOf,
    isReadTool: (toolName) => classifyHammocMcpTool(toolName) === 'read',
    isRunLaunchTool: (prefixedName) => RUNNER_LAUNCH_TOOL_NAMES.has(prefixedName),
    ceilingOf: (sessionId) => getSessionCeiling(sessionId),
    runningTurnSessions: (projectSlug) => getActiveStreamMetaByProject(projectSlug).map((m) => m.sessionId),
    runningRunnerTrees: (projectSlug) => runningRunnerTrees(projectSlug),
    getSessionPermissionMode: (sessionId) => getCallerPermissionMode(sessionId),
    takeRunLevelGrant: (sessionId, callKey) => takeRunLevelGrant(sessionId, callKey),
    callerHasPerson: (sessionId) => callerHasPerson(sessionId),
    // Loaded when a card is raised, not with the gate: every registrar loads the gate, and the
    // ledger brings the runner hub's service graph with it (the registrar tests stub the gate's
    // runtime bindings to keep that graph out).
    requestConfirmation: async (input) => (await import('./humanConfirmationService.js')).humanConfirmationLedger.request(input),
    conversationTitle: async (projectSlug, sessionId) => (await import('./scriptRunnerHubService.js')).scriptRunnerHub.conversationTitle(projectSlug, sessionId),
  };
}

/**
 * Story 64.3 (AC 6): a person's click is the screen's own change — no ceiling stands over it
 * (epic decision 5). Judging with this drops exactly the ceiling's thresholds (unknown,
 * read-only, global target, needs Bypass); `confirm` and not-yourself still apply. Work in
 * progress is the approval's own re-count (Story 64.4).
 */
const PERSON_CEILING: McpCallCeiling = {
  provider: 'claude',
  mode: 'bypassPermissions',
  codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' },
};

/**
 * Story 64.3 (AC 11): where an AI reads the outcome of each card-capable tool's change (the read
 * tool of the same value). A tool missing here falls back to a generic hint.
 */
export const CONFIRMATION_STATUS_TOOLS: Readonly<Record<string, string>> = {
  hammoc_project_permission_settings_update: 'hammoc_project_settings_read',
  hammoc_session_permission_mode: 'hammoc_session_status',
  hammoc_settings_permission_update: 'hammoc_settings_read',
  hammoc_harness_permissions_update: 'hammoc_harness_permissions_read',
  hammoc_harness_tool_bundles_update: 'hammoc_harness_tool_bundles_read',
  hammoc_settings_cli_path: 'hammoc_settings_read',
  hammoc_backup_binary_path: 'hammoc_backup_status',
  hammoc_harness_item_write: 'hammoc_harness_item_read',
  hammoc_harness_item_copy: 'hammoc_harness_items_list',
  hammoc_harness_skill_file_write: 'hammoc_harness_item_read',
  hammoc_harness_hook_write: 'hammoc_harness_hooks_read',
  hammoc_harness_hook_copy: 'hammoc_harness_hooks_read',
  hammoc_harness_hook_delete: 'hammoc_harness_hooks_read',
  hammoc_harness_mcp_server_write: 'hammoc_harness_mcp_servers_read',
  hammoc_harness_mcp_server_copy: 'hammoc_harness_mcp_servers_read',
  hammoc_harness_mcp_server_delete: 'hammoc_harness_mcp_servers_read',
  hammoc_harness_plugin_toggle: 'hammoc_harness_plugins_list',
  hammoc_harness_context_builder_write: 'hammoc_harness_context_builder_read',
  hammoc_harness_codex_hook_revoke: 'hammoc_harness_codex_hooks_read',
  hammoc_session_rewind_files: 'hammoc_session_history',
  // Story 64.4: the working-tree changes a card can stand for while other work runs.
  hammoc_project_delete: 'hammoc_project_list',
  hammoc_project_archive: 'hammoc_project_archive_list',
  hammoc_codex_image_cleanup: 'hammoc_codex_image_cleanup_preview',
  hammoc_project_methodology_transition: 'hammoc_methodology_status',
  hammoc_session_cleanup_phantom: 'hammoc_session_list',
  hammoc_board_issues_migrate: 'hammoc_board_list',
};

/** Story 64.4: the conversations and runs a card lists, each list at most this many. */
export const BUSY_LIST_CAP = 5;

function isRequired(schema: z.ZodType | undefined): boolean {
  return schema !== undefined && !schema.safeParse(undefined).success;
}

/** Registration-time checks: a mismatch throws, so server start and the unit tests catch it. */
function assertDeclaration<Shape extends z.ZodRawShape>(spec: GradedToolSpec<Shape>, deps: GradeGateDeps): void {
  const listed = deps.gradeOf(spec.name);
  const fail = (why: string): never => {
    throw new Error(`Graded tool "${spec.name}": ${why}`);
  };
  if (listed === undefined) fail('not in the grade roster (HAMMOC_MCP_TOOL_GRADES)');
  if (listed === 'existing') fail('is an existing tool — existing tools keep their own checks and do not pass through the grade gate');
  if (listed !== spec.grade) fail(`declared ${spec.grade} but the roster says ${listed}`);

  const isRead = deps.isReadTool(spec.name);
  if ((spec.grade === 'R1') !== isRead) fail('R1 ⇔ READ_TOOLS must hold');
  if ((spec.annotations?.readOnlyHint === true) !== isRead) fail('readOnlyHint must be true exactly for R1 (READ_TOOLS)');
  if (spec.grade === 'R5') {
    if (spec.annotations?.destructiveHint !== true) fail('R5 needs destructiveHint: true');
    if (!isRequired(spec.inputSchema.confirm as z.ZodType | undefined)) fail('R5 needs a required `confirm` input');
  }
  if (spec.launchesRun && !deps.isRunLaunchTool(`${HAMMOC_MCP_PREFIX}${spec.name}`)) {
    fail('launches a run but is not in RUNNER_LAUNCH_TOOL_NAMES');
  }
}

/** The work running in a target's projects, the calling session's own turn left out. */
interface TargetWork {
  turns: Array<{ projectSlug: string; sessionId: string }>;
  runs: Array<{ projectSlug: string; instanceId: string; displayName: string }>;
}

/** undefined = no project to count in — judged as "could not be checked". */
function workIn(target: GradeTarget, caller: McpSessionContext | undefined, deps: GradeGateDeps): TargetWork | undefined {
  const slugs = target.projectSlugs ?? [];
  if (slugs.length === 0) return undefined;
  const work: TargetWork = { turns: [], runs: [] };
  for (const projectSlug of slugs) {
    for (const sessionId of deps.runningTurnSessions(projectSlug)) if (sessionId !== caller?.sessionId) work.turns.push({ projectSlug, sessionId });
    for (const run of deps.runningRunnerTrees(projectSlug)) work.runs.push({ projectSlug, ...run });
  }
  return work;
}

const NO_WORK: TargetActivity = { otherTurns: 0, runnerRuns: 0 };

/** Story 64.4 (AC 2): the call's own target conversation is answering — the screen refuses that too. */
const targetAnswering = (work: TargetWork, target: GradeTarget) => work.turns.some((t) => target.sessionIds?.includes(t.sessionId));

/** Story 64.4 (AC 4): the work a card lists — its target conversation's own turn is a refusal, not work it affects. */
const affectedOf = (work: TargetWork | undefined, target: GradeTarget): TargetWork => ({
  turns: (work?.turns ?? []).filter((t) => !target.sessionIds?.includes(t.sessionId)),
  runs: work?.runs ?? [],
});

const idsOf = (w: TargetWork) => ({ sessions: w.turns.map((t) => t.sessionId), runs: w.runs.map((r) => r.instanceId) });

/** Story 64.3 (AC 8) / 64.4 (AC 4): what a tool-call card says the call applies. */
function effectOf(spec: { grade: McpToolGrade; worktreeDestructive?: boolean }, target: GradeTarget, needsBypass: boolean): ToolCallConfirmationEffect {
  if (spec.grade === 'R3') {
    const c = target.change;
    return c && (c.kind === 'permission-mode' || c.kind === 'codex-policy') ? c : { kind: 'opaque' };
  }
  if (spec.grade === 'R4') return { kind: 'code-surface' };
  if (spec.worktreeDestructive) return needsBypass ? { kind: 'rewind' } : { kind: 'worktree' };
  // ISSUE-170: an R2 / plain R5 call reaches a card only through `narrow-sandbox`.
  if (spec.grade === 'R2') return { kind: 'change' };
  return needsBypass ? { kind: 'delete-surface' } : { kind: 'delete' };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

/** Register a graded tool: roster + annotation checks now, the grade judgment before every call. */
export function registerGradedTool<Shape extends z.ZodRawShape>(
  server: McpServer,
  spec: GradedToolSpec<Shape>,
  handler: GradedToolHandler<Shape>,
  deps: GradeGateDeps = defaultDeps(),
): void {
  assertDeclaration(spec, deps);
  type Input = z.infer<z.ZodObject<Shape>>;

  const readTarget = async (
    input: Input,
    caller: McpSessionContext | undefined,
  ): Promise<{ ok: true; target: GradeTarget } | { ok: false; gone: boolean; message: string }> => {
    try {
      return { ok: true, target: await spec.target(input, caller) };
    } catch (err) {
      if (err instanceof GradeTargetError) return { ok: false, gone: true, message: err.message };
      // Fail-closed: a target that cannot be read is never judged as "nothing".
      log.warn(`target of ${spec.name} could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, gone: false, message: 'Refused: what this call acts on could not be read, so it cannot be checked. Nothing was changed — try again shortly.' };
    }
  };

  const workOf = (target: GradeTarget, caller: McpSessionContext | undefined) => (spec.worktreeDestructive ? workIn(target, caller, deps) : undefined);

  /**
   * `idle`: judge as if nothing ran there (the next threshold, or a person's approved list) — never when it cannot be counted.
   * `globalTargetAsked`: a person is asked about the global target (ISSUE-170) — judge the rest.
   */
  const judge = (input: Input, caller: McpSessionContext | undefined, ceiling: McpCallCeiling, target: GradeTarget, work: TargetWork | undefined, idle = false, globalTargetAsked = false): GradeVerdict =>
    judgeGrade({
      grade: spec.grade,
      caller: caller ? { sessionId: caller.sessionId, projectPath: caller.projectPath } : undefined,
      ceiling,
      target,
      confirm: (input as { confirm?: unknown }).confirm,
      alsoRequireBypass: spec.alsoRequireBypass,
      worktreeDestructive: spec.worktreeDestructive,
      activity: work && (idle ? NO_WORK : { otherTurns: work.turns.length, runnerRuns: work.runs.length }),
      screenHint: spec.screen && HAMMOC_SCREEN_PLACE_TEXT[spec.screen],
      globalTargetAsked,
    });

  const titleOf = async (projectSlug: string | undefined, sessionId: string): Promise<string | undefined> => {
    if (!projectSlug || !deps.conversationTitle) return undefined;
    return deps.conversationTitle(projectSlug, sessionId).catch(() => undefined);
  };

  /**
   * Story 64.3 (SM decision 2): the call, kept to run on the person's approval — re-read the
   * target (gone / unreadable end the card; `view` says what the card shows now — the ledger
   * asks again when its snapshot moved), judge it as the person, then this handler with the
   * same input and caller. `extra` belonged to the request that is long over: the handler gets
   * an empty one (no R2+ handler reads it). Work in progress was the re-read's to judge (Story
   * 64.4), so the judgment here does not count it again.
   */
  const deferred = (
    input: Input,
    caller: McpSessionContext,
    first: GradeTarget,
    view: (t: GradeTarget) => Promise<{ content: ToolCallConfirmationContent | RunLevelConfirmationContent; snapshot: string }>,
    drawn: { content: ToolCallConfirmationContent | RunLevelConfirmationContent; snapshot: string },
    key: string,
    folded: Record<string, string>,
  ): DeferredCall => {
    let latest = first;
    // Read now, while the call's turn is running: a launch's report envelope (GradedLaunch).
    const mode = spec.launchesRun ? deps.getSessionPermissionMode(caller.sessionId) : undefined;
    const callerEnvelope = mode !== undefined ? { permissionMode: mode, codexPolicyCap: deps.ceilingOf(caller.sessionId).codex } : undefined;
    return {
      key,
      content: drawn.content,
      snapshot: drawn.snapshot,
      folded,
      async reread(): Promise<DeferredCallView> {
        const read = await readTarget(input, caller);
        if (!read.ok) return { ok: false, status: read.gone ? 'gone' : 'failed', reason: read.message };
        latest = read.target;
        return { ok: true, ...(await view(read.target)) };
      },
      async execute(runLevel) {
        const verdict = judge(input, caller, PERSON_CEILING, latest, workOf(latest, caller), true);
        if (!verdict.ok) return { ok: false, reason: verdict.reason };
        if (spec.launchesRun && !runLevel) return { ok: false, reason: 'No run level was picked for this launch.' };
        log.info(`confirmation approved: running ${spec.name} for ${caller.sessionId}${runLevel ? ` at ${runLevel}` : ''}`);
        const result = await handler(input, caller, {} as ToolExtra, runLevel ? { runLevel, ...(callerEnvelope ? { callerEnvelope } : {}), byPerson: true } : undefined);
        return deferredResultOf(result, runLevel);
      },
    };
  };

  const pending = (raised: ConfirmationRequestResult, caller: McpSessionContext, asked: string, statusTool: string, target: Record<string, unknown>) => {
    log.info(`MCP ${spec.name}: confirmation card ${raised.card.id} (${raised.card.action}, duplicate=${raised.duplicate}) for ${caller.sessionId}`);
    return confirmationPendingResult({
      cardId: raised.card.id,
      action: raised.card.action,
      target,
      asked,
      shownInSessionId: raised.card.callerSessionId,
      callerSessionId: caller.sessionId,
      duplicate: raised.duplicate,
      statusTool,
    });
  };

  /**
   * Story 64.3 (AC 5–8): a change only a Bypass conversation may make — a person is asked
   * instead. Story 64.4: or a working-tree change while other work runs there; `needsBypass`
   * says whether Bypass is wanted too (one card, both reasons). ISSUE-170: or a change of
   * something that belongs to no project from a Codex conversation without full access
   * (`narrowSandbox`, alone or with the others).
   */
  const raiseToolCall = async (
    input: Input,
    caller: McpSessionContext,
    ceiling: McpCallCeiling,
    target: GradeTarget,
    needsBypass: boolean,
    request: NonNullable<GradeGateDeps['requestConfirmation']>,
    narrowSandbox = false,
  ): Promise<CallToolResult> => {
    const { items, folded } = confirmationInputItems(input as Record<string, unknown>);
    const callerTitle = await titleOf(caller.projectSlug, caller.sessionId);
    const draw = async (t: GradeTarget) => {
      const titleSlug = t.projectSlugs?.[0] ?? str((input as { projectSlug?: unknown }).projectSlug) ?? caller.projectSlug;
      const affected = affectedOf(workOf(t, caller), t);
      const inProgress = affected.turns.length + affected.runs.length > 0;
      const reasons: ToolCallConfirmationReason[] = [
        ...(narrowSandbox ? ['narrow-sandbox' as const] : []),
        ...(inProgress ? ['in-progress' as const] : []),
        ...(needsBypass ? ['needs-bypass' as const] : []),
      ];
      let busy: ToolCallConfirmationBusy | undefined;
      if (inProgress) {
        busy = {
          sessions: await Promise.all(
            affected.turns.slice(0, BUSY_LIST_CAP).map(async ({ projectSlug, sessionId }) => {
              const title = await titleOf(projectSlug, sessionId);
              return title ? { projectSlug, sessionId, title } : { projectSlug, sessionId };
            }),
          ),
          runs: affected.runs.slice(0, BUSY_LIST_CAP).map(({ projectSlug, instanceId, displayName }) => ({ projectSlug, instanceId, name: displayName })),
          moreSessions: Math.max(0, affected.turns.length - BUSY_LIST_CAP),
          moreRuns: Math.max(0, affected.runs.length - BUSY_LIST_CAP),
        };
      }
      const content: ToolCallConfirmationContent = {
        toolName: spec.name,
        toolTitle: spec.title,
        grade: spec.grade as ToolCallConfirmationContent['grade'],
        global: t.global === true,
        projectSlugs: t.projectSlugs ?? [],
        sessions: await Promise.all(
          (t.sessionIds ?? []).map(async (sessionId) => {
            const title = await titleOf(titleSlug, sessionId);
            return title ? { sessionId, title } : { sessionId };
          }),
        ),
        effect: effectOf(spec, t, needsBypass),
        callerCeiling: ceilingText(ceiling),
        // RU-05.1 v2 #18: the values themselves, so the card names them as the chips do.
        ...(ceiling.provider === 'codex' ? { callerCodex: { approvalPolicy: ceiling.codex.approvalPolicy, sandboxPolicy: ceiling.codex.sandboxPolicy } } : {}),
        items,
        ...(spec.screen ? { screen: spec.screen, screenHint: HAMMOC_SCREEN_PLACE_TEXT[spec.screen] } : {}),
        ...(callerTitle ? { callerTitle } : {}),
        reasons,
        ...(busy ? { busy } : {}),
        ...(spec.refusedWhileRunsLive && affected.runs.length > 0 ? { runsBlock: true as const } : {}),
      };
      const ids = idsOf(affected);
      return { content, snapshot: stableJson({ target: t, ...ids }), targetJson: stableJson(t), ids, affected };
    };
    let shown = await draw(target);
    const drawn = { content: shown.content, snapshot: shown.snapshot };
    /**
     * Story 64.4 (AC 5, 7; SM decision 2): at approval — the same target and no work the card
     * does not show → the card as it stands (it runs; work that ended meanwhile is within what
     * the person accepted); anything else → redrawn as it is now, which the ledger asks again
     * with and which is what the card shows from then on.
     */
    const view = async (t: GradeTarget) => {
      const now = idsOf(affectedOf(workOf(t, caller), t));
      const within = now.sessions.every((id) => shown.ids.sessions.includes(id)) && now.runs.every((id) => shown.ids.runs.includes(id));
      if (stableJson(t) !== shown.targetJson || !within) shown = await draw(t);
      return { content: shown.content, snapshot: shown.snapshot };
    };
    // The same input means the same request only in the same project: input without
    // `projectSlug` is read in the calling conversation's (SM decision 2).
    const key = `${spec.name}\0${projectSlugKey(caller.projectSlug ?? '')}\0${stableJson(input)}`;
    let raised: ConfirmationRequestResult;
    try {
      raised = await request({
        action: 'tool-call',
        call: deferred(input, caller, target, view, drawn, key, folded),
        callerSessionId: caller.sessionId,
        callerProjectSlug: caller.projectSlug ?? '',
      });
    } catch (err) {
      return mcpToolError(`No confirmation card could be raised (${err instanceof Error ? err.message : String(err)}). Nothing was changed — try again shortly.`);
    }
    const effect = shown.content.effect;
    // A target may name projects and a setting of no project together (a plugin toggle that
    // cascades from a project file into the user file) — the phrase says both, as the card does.
    const inProjects = target.projectSlugs?.length ? ` in project "${target.projectSlugs.join('", "')}"` : '';
    const where = target.global ? (inProjects ? `${inProjects} and a setting of no project` : ' (a setting of no project)') : inProjects;
    const change =
      effect.kind === 'permission-mode'
        ? ` — permission mode ${effect.current} → ${effect.next}`
        : effect.kind === 'codex-policy'
          ? ` — ${effect.current.approvalPolicy} × ${effect.current.sandboxPolicy} → ${effect.next.approvalPolicy} × ${effect.next.sandboxPolicy}`
          : '';
    const { turns, runs } = shown.affected;
    const working = turns.length + runs.length > 0 ? ` while ${turns.length} other conversation turn(s) and ${runs.length} script run(s) are in progress` : '';
    return pending(
      raised,
      caller,
      `approve ${spec.name} ("${spec.title}")${working ? '' : ' as requested'}${where}${change}${working}`,
      CONFIRMATION_STATUS_TOOLS[spec.name] ?? 'the matching read tool',
      { tool: spec.name, ...(target.projectSlugs?.length ? { projectSlugs: target.projectSlugs } : {}), ...(target.global ? { global: true } : {}) },
    );
  };

  /** Story 64.3 (AC 9, 10): a launch with no run level — a person picks Auto or Bypass for this one call. */
  const raiseRunLevel = async (input: Input, caller: McpSessionContext, callerMode: PermissionMode, target: GradeTarget, request: NonNullable<GradeGateDeps['requestConfirmation']>): Promise<CallToolResult> => {
    const { items, folded } = confirmationInputItems(input as Record<string, unknown>);
    const projectSlug = str((input as { projectSlug?: unknown }).projectSlug) ?? caller.projectSlug ?? '';
    const prefixed = `${HAMMOC_MCP_PREFIX}${spec.name}`;
    const any = input as Record<string, unknown>;
    let launch: RunLevelConfirmationLaunch;
    if (prefixed === BOARD_CARD_ACTION_TOOL_NAME) launch = { kind: 'board', itemId: String(any.itemId), action: String(any.action) };
    else if (prefixed === METHODOLOGY_ACTION_TOOL_NAME) launch = { kind: 'methodology', action: String(any.action) };
    else if (prefixed === SESSION_FORK_TOOL_NAME) {
      const title = await titleOf(projectSlug, String(any.sessionId));
      launch = { kind: 'fork', sessionId: String(any.sessionId), ...(title ? { title } : {}) };
    } else launch = { kind: 'ad-hoc' };
    const callerTitle = await titleOf(caller.projectSlug, caller.sessionId);
    const content: RunLevelConfirmationContent = { toolName: spec.name, launch, projectSlug, callerMode, items, ...(callerTitle ? { callerTitle } : {}) };
    // A launch reports to, and starts beside, the calling conversation — its own request (SM decision 2).
    const key = `${spec.name}\0${caller.sessionId}\0${stableJson(input)}`;
    const view = async () => ({ content, snapshot: '' });
    let raised: ConfirmationRequestResult;
    try {
      raised = await request({
        action: 'run-level',
        call: deferred(input, caller, target, view, { content, snapshot: '' }, key, folded),
        callerSessionId: caller.sessionId,
        callerProjectSlug: caller.projectSlug ?? '',
      });
    } catch (err) {
      return mcpToolError(`No confirmation card could be raised (${err instanceof Error ? err.message : String(err)}). Nothing was started — try again shortly.`);
    }
    return pending(
      raised,
      caller,
      `pick a run level (Auto or Bypass) for ${spec.name} in project "${projectSlug}"`,
      'hammoc_session_list',
      { tool: spec.name, projectSlug },
    );
  };

  const gated = async (input: Input, extra: ToolExtra): Promise<CallToolResult> => {
    const caller = contextFromExtra(extra);
    const person = caller !== undefined && deps.callerHasPerson?.(caller.sessionId) === true;
    const request = person ? deps.requestConfirmation : undefined;
    // A launch takes its run level FIRST — before the judgment, so a refused call (here or in
    // the handler) still uses up its own pick and never leaves it for the conversation's next
    // launch. No level: refused right here (hammoc_session_start's order) — unless a person is
    // behind the call, who picks one on a card once the judgment below passes (Story 64.3).
    let launch: GradedLaunch | undefined;
    let pickFor: PermissionMode | undefined;
    if (spec.launchesRun) {
      const level = takeLaunchRunLevel(caller?.sessionId, deps, runLevelCallKeyOf(extra));
      if (level.ok) launch = { runLevel: level.runLevel };
      else if (level.callerMode !== undefined && request) pickFor = level.callerMode;
      else return level.error;
    }
    const read = await readTarget(input, caller);
    if (!read.ok) return mcpToolError(read.message);
    const ceiling = caller ? deps.ceilingOf(caller.sessionId) : UNKNOWN_CEILING;
    const work = workOf(read.target, caller);
    /** The card a refusal becomes when a person is behind the call, or undefined (it stays refused). */
    const cardFor = (refused: Extract<GradeVerdict, { ok: false }>, narrowSandbox: boolean): Promise<CallToolResult> | undefined => {
      if (!caller || !request) return undefined;
      if (refused.kind === 'needs-bypass') return raiseToolCall(input, caller, ceiling, read.target, true, request, narrowSandbox);
      // Story 64.4 (AC 1–3): work in progress, counted, and not the target conversation's own
      // turn — a card, carrying the next threshold's reason too when that one wants Bypass.
      if (refused.kind === 'in-progress' && work && !targetAnswering(work, read.target)) {
        const next = judge(input, caller, ceiling, read.target, work, true, narrowSandbox);
        if (next.ok || next.kind === 'needs-bypass') return raiseToolCall(input, caller, ceiling, read.target, !next.ok, request, narrowSandbox);
      }
      return undefined;
    };
    let verdict = judge(input, caller, ceiling, read.target, work);
    let narrowSandbox = false;
    // ISSUE-170: a Codex conversation without full access changes something of no project — a
    // person is asked when everything else would let the call through or ask too. A call that is
    // wrong in itself (`confirm`, not-yourself) keeps that refusal.
    if (!verdict.ok && verdict.kind === 'global-target' && caller && request) {
      narrowSandbox = true;
      verdict = judge(input, caller, ceiling, read.target, work, false, true);
      if (verdict.ok) return raiseToolCall(input, caller, ceiling, read.target, false, request, true);
    }
    if (!verdict.ok) {
      const card = cardFor(verdict, narrowSandbox);
      if (card) return card;
      log.debug(`refused ${spec.name} (${spec.grade}): ${verdict.kind}`);
      return mcpToolError(verdict.reason);
    }
    if (pickFor !== undefined && caller && request) return raiseRunLevel(input, caller, pickFor, read.target, request);
    return handler(input, caller, extra, launch);
  };

  server.registerTool(
    spec.name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.inputSchema,
      ...(spec.annotations ? { annotations: spec.annotations } : {}),
    },
    gated as never,
  );
}

// ── RU-05.1 v2 #13: how a confirmation card ended ─────────────────────────────────────────

/** Reads a card as a conversation that was handed its id may (the ledger's `readFor`). */
export type ConfirmationCardReader = (sessionId: string, cardId: string) => Promise<HumanConfirmationCard | null>;

const defaultCardReader: ConfirmationCardReader = async (sessionId, cardId) =>
  // Loaded on call, as requestConfirmation is (the ledger brings the runner hub's service graph).
  (await import('./humanConfirmationService.js')).humanConfirmationLedger.readFor(sessionId, cardId);

/** What the AI does next, by how the card stands. */
const CARD_NEXT_STEP: Readonly<Record<HumanConfirmationCard['status'], string>> = {
  open: 'Still waiting for a person — do not send the same request again; read this again later.',
  settling: 'A person approved it and it is running now — read this again shortly.',
  approved: "A person approved it and it ran — the result line says what it did; check the value with the target's own read tool.",
  denied: 'A person denied it — nothing was done. Call the tool again only if the person asks for it again (a new card is raised).',
  'already-handled': 'Someone handled the target first (on the screen, or another card) — nothing ran from this card. Read the target to see where it stands.',
  gone: 'What it named was deleted or ended before it could run — nothing was done.',
  failed: 'It was approved, but the action was refused (the reason says why) — read the target to see where it stands; call again only if the person still wants it.',
  replaced: 'A newer request for the same target replaced it — follow the newer card.',
};

/**
 * RU-05.1 v2 #13: the read the "Awaiting a person" result points at — how a card ended, by the
 * id that result carries. Before this the only reads were each target's own value (which cannot
 * tell a denied card from one still open), so the model kept a denied card as "awaiting approval"
 * and refused the person's own retry. Reads only cards the calling conversation was handed;
 * another conversation's card and a card this server no longer knows (memory only — a restart,
 * or pushed out of the kept ended ones) answer alike.
 */
export function registerConfirmationStatusTool(
  server: McpServer,
  readCard: ConfirmationCardReader = defaultCardReader,
  deps?: GradeGateDeps,
): void {
  registerGradedTool(
    server,
    {
      name: HAMMOC_CONFIRMATION_STATUS_TOOL,
      grade: 'R1',
      title: 'Read how a confirmation card ended',
      description:
        'Read a human confirmation card raised for this conversation, by the `cardId` of the result that raised it ' +
        '("Awaiting a person …"): `open` (still waiting), `settling` (approved, running), or how it ended — `approved` ' +
        '(with the result line), `denied`, `already-handled`, `gone`, `failed` (with the reason), `replaced`. A card this ' +
        'server does not know (cards live in server memory only — a restart or an older ended card forgets it) answers ' +
        '`unknown`: read the target to see whether it was done.',
      inputSchema: {
        cardId: z.string().min(1).describe('The `confirmation.cardId` of the result that raised the card.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      if (!caller) {
        return mcpToolError('This call is not bound to a Hammoc conversation, so it has no confirmation cards. Call it from the conversation that raised the card.');
      }
      const card = await readCard(caller.sessionId, args.cardId);
      if (!card) {
        return toolResult(
          `This server does not know card "${args.cardId}" for this conversation — cards live in server memory only, so a restart or older ended cards ` +
            'forget it (and a card raised for another conversation is not shown). Read the target to see whether it was done; if the person still wants it, call the tool again.',
          { cardId: args.cardId, status: 'unknown' },
        );
      }
      const outcome = card.outcome;
      const resultLine = outcome?.summary ?? outcome?.reason;
      const iso = (ms: number) => new Date(ms).toISOString();
      return toolResult(`Card "${card.id}" is ${card.status}${resultLine ? `: ${resultLine}` : '.'} ${CARD_NEXT_STEP[card.status]}`, {
        cardId: card.id,
        status: card.status,
        action: card.action,
        ...('toolName' in card.content && typeof card.content.toolName === 'string' ? { tool: card.content.toolName } : {}),
        createdAt: iso(card.createdAt),
        ...(card.settledAt !== undefined ? { settledAt: iso(card.settledAt) } : {}),
        ...(card.reasked ? { reasked: true } : {}),
        ...(outcome ? { outcome: { ...outcome } } : {}),
      });
    },
    deps,
  );
}
