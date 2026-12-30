/**
 * Story 61.3: Hammoc MCP board tools — what a person does on the project board, as tools: read
 * the board and one issue, create / edit / delete issues, change a story's status, delete an
 * attachment, migrate legacy issue files, and run a card menu action.
 *
 * Every tool registers through the grade gate (registerGradedTool — Story 61.1): R1 reads, R2
 * changes within the calling session's ceiling, R5 deletes / renames with `confirm`. The card
 * action decision and its prompt come from @hammoc/shared (`boardCardActionsFor` /
 * `boardCardActionPlan`) — the same functions the board screen uses — and the new conversation
 * starts through hammoc_session_start's own body (prepareConversationStart →
 * launchConversationRun: run level = the run's ceiling, child joining, isolation, cap,
 * completion watch). Issues, stories, attachments and migration go through the same
 * issueService functions the board REST routes use; the column placement reads the same board
 * layout (boardService).
 *
 * Deps are injectable so unit tests cover every handler judgment with fakes; production
 * defaults dereference service bindings ONLY inside function bodies (request time) — the
 * 40.3/40.4 cyclic-import discipline.
 */

import path from 'node:path';
import { access } from 'node:fs/promises';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  BOARD_BADGE_IDS,
  BOARD_CARD_ACTION_IDS,
  BOARD_FALLBACK_BADGE_ID,
  BOARD_ISSUE_SEVERITIES,
  BOARD_ISSUE_TYPES,
  BOARD_SETTABLE_STATUSES,
  boardCardActionPlan,
  boardCardActionsFor,
  boardIssueFile,
  resolveBoardBadgeId,
  type BoardCardAction,
  type BoardItem,
  type BoardResponse,
  type CreateIssueRequest,
  type IssueAttachment,
  type Methodology,
  type UpdateIssueRequest,
} from '@hammoc/shared';
import type { McpSessionContext } from '../utils/mcpSessionRegistry.js';
import { CROSS_PROJECT_NOTICE, isCrossProject, mcpToolError, toolResult } from '../utils/mcpToolPolicy.js';
import { registerGradedTool, type GradeGateDeps } from './hammocMcpGradeGate.js';
import { resolveTargetProject } from './hammocMcpSessionTools.js';
import {
  defaultRunnerToolDeps,
  launchConversationRun,
  NEW_CONVERSATION_MODEL_NOTE,
  prepareConversationStart,
  type RunnerToolDeps,
} from './hammocMcpRunnerTools.js';
import { boardService, type BoardLayout } from './boardService.js';
import { issueService } from './issueService.js';
import { projectService } from './projectService.js';
import { relocationGate } from './projectRelocationGate.js';
import { resolveMethodology } from './methodologyRegistry.js';
import { resolveSnippet } from '../utils/snippetResolver.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('hammocMcpBoard');

export const HAMMOC_BOARD_LIST_TOOL = 'hammoc_board_list';
export const HAMMOC_BOARD_ISSUE_READ_TOOL = 'hammoc_board_issue_read';
export const HAMMOC_BOARD_ISSUE_CREATE_TOOL = 'hammoc_board_issue_create';
export const HAMMOC_BOARD_UPDATE_TOOL = 'hammoc_board_update';
export const HAMMOC_BOARD_STORY_STATUS_TOOL = 'hammoc_board_story_status';
export const HAMMOC_BOARD_CARD_ACTION_TOOL = 'hammoc_board_card_action';
export const HAMMOC_BOARD_ISSUE_DELETE_TOOL = 'hammoc_board_issue_delete';
export const HAMMOC_BOARD_ATTACHMENT_DELETE_TOOL = 'hammoc_board_attachment_delete';
export const HAMMOC_BOARD_ISSUES_MIGRATE_TOOL = 'hammoc_board_issues_migrate';

/** Bounds of what the board tools return (hard constraint 8). */
export const BOARD_TOOL_LIMITS = {
  /** Rows of hammoc_board_list (also its largest `limit`). */
  listRows: 200,
  /** Characters of an item title. */
  titleChars: 200,
  /** Characters of an issue description (hammoc_board_issue_read). */
  descriptionChars: 4_000,
  /** Attachments listed by hammoc_board_issue_read. */
  attachments: 20,
} as const;

/** Injectable dependencies (production defaults = the real modules, resolved at call time). */
export interface BoardToolDeps
  extends Pick<
    RunnerToolDeps,
    | 'resolveProjectBySlug'
    | 'canonicalProjectSlug'
    | 'judgeCallingSession'
    | 'isRunnerTurn'
    | 'userSpawnMode'
    | 'hubCreate'
    | 'hubAdopt'
    | 'getSessionPermissionMode'
    | 'getSessionCodexPolicyCap'
    | 'registerRunnerWatch'
    | 'evaluateRunnerWatchNow'
    | 'getEffectiveProvider'
  > {
  /** issueService.getBoard — the list the board screen shows (`storyScanError`: stories/epics unread). */
  getBoard(
    projectPath: string,
  ): Promise<Pick<BoardResponse, 'items' | 'storyScanError' | 'packageScanError' | 'weavedocScanError' | 'weavedocConflictsUnknown'>>;
  /** boardService.readBoardLayout — columns and badge → column mapping. */
  readBoardLayout(projectPath: string): Promise<BoardLayout>;
  countLegacyIssues(projectPath: string): Promise<number>;
  getNextNum(projectPath: string, type: 'BS' | 'epic'): Promise<number>;
  listAttachments(projectPath: string, issueId: string): Promise<IssueAttachment[]>;
  createIssue(projectPath: string, data: CreateIssueRequest): Promise<BoardItem>;
  /** `expectedStatus`: refused (ISSUE_STATUS_CONFLICT) unless the issue's status is still that. */
  updateIssue(projectPath: string, issueId: string, data: UpdateIssueRequest, opts?: { expectedStatus?: string }): Promise<BoardItem>;
  /** `expectedStatus`: refused (STORY_STATUS_CONFLICT) unless the story's status is still that. */
  updateStoryStatus(projectPath: string, storyId: string, status: string, expectedStatus?: string): Promise<void>;
  deleteIssue(projectPath: string, issueId: string): Promise<void>;
  removeAttachment(projectPath: string, issueId: string, filename: string): Promise<void>;
  migrateIssues(projectPath: string): Promise<Array<{ from: string; to: string }>>;
  resolveIssuesDir(projectPath: string): Promise<string>;
  pathExists(absolutePath: string): Promise<boolean>;
  /** The project's methodology (settings override, else detection) — the screen's `methodology`. */
  resolveMethodology(projectPath: string): Promise<Methodology>;
  /** snippetResolver.resolveSnippet — the screen's chat:send expansion. */
  resolveSnippet(text: string, projectPath: string): Promise<string[]>;
}

function defaultDeps(): BoardToolDeps {
  // Cyclic-import discipline: dereference bindings only when invoked.
  return {
    ...defaultRunnerToolDeps(),
    getBoard: (p) => issueService.getBoard(p),
    readBoardLayout: (p) => boardService.readBoardLayout(p),
    countLegacyIssues: (p) => issueService.countLegacyIssues(p),
    getNextNum: (p, type) => issueService.getNextNum(p, type),
    listAttachments: (p, id) => issueService.listAttachments(p, id),
    createIssue: (p, data) => issueService.createIssue(p, data),
    updateIssue: (p, id, data, opts) => issueService.updateIssue(p, id, data, opts),
    updateStoryStatus: (p, id, status, expected) => issueService.updateStoryStatus(p, id, status, expected),
    deleteIssue: (p, id) => issueService.deleteIssue(p, id),
    removeAttachment: (p, id, f) => issueService.removeAttachment(p, id, f),
    migrateIssues: (p) => issueService.migrateIssuesWithNames(p),
    resolveIssuesDir: (p) => issueService.resolveIssuesDir(p),
    pathExists: (abs) => access(abs).then(() => true, () => false),
    resolveMethodology: async (p) => resolveMethodology(p, await projectService.readProjectSettings(p)),
    resolveSnippet: (text, p) => resolveSnippet(text, p),
  };
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────

function cut(text: string, max: number): { text: string; truncated: boolean } {
  return text.length <= max ? { text, truncated: false } : { text: `${text.slice(0, max)}…`, truncated: true };
}

/** A board-service failure as a defined tool error, with the next step. */
function boardServiceError(err: unknown, subject: string): ReturnType<typeof mcpToolError> {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ISSUE_NOT_FOUND') return mcpToolError(`${subject}: the issue does not exist. List issue ids with ${HAMMOC_BOARD_LIST_TOOL}.`);
  if (code === 'INVALID_ISSUE_ID') return mcpToolError(`${subject}: not a valid issue id (issues are named ISSUE-<number>). List ids with ${HAMMOC_BOARD_LIST_TOOL}.`);
  if (code === 'STORY_NOT_FOUND') return mcpToolError(`${subject}: the story is not on the board. List story ids with ${HAMMOC_BOARD_LIST_TOOL} (type "story").`);
  if (code === 'INVALID_FILENAME') return mcpToolError(`${subject}: not a valid attachment file name. Use the stored \`filename\` ${HAMMOC_BOARD_ISSUE_READ_TOOL} lists.`);
  return mcpToolError(`${subject}: ${err instanceof Error ? err.message : String(err)}`);
}

/** A board whose story scan failed (issueService.getBoard's `storyScanError`) — the clause naming it. */
function storyScanUnread(e: { code: string }): string {
  return `stories and epics could not be read (${e.code}) — only issues are listed`;
}

/**
 * SR-B v2 #17: every MCP write into a project asks the relocation window first — the gate module's
 * rule for every entry point that could write into a moving project (the REST guard covers only
 * `/api/projects/:slug`, which MCP does not go through). A write that passes counts as in flight
 * until it lands (the HTTP guard's trackRequest), so a move entering its window meanwhile waits for
 * it — and for a launch's status undo — before the folder moves.
 * Returns the release (call it once the write and anything that undoes it are done), or null when
 * the project is being moved and nothing may be written into it.
 */
export function beginProjectWrite(scope: { projectSlug: string; projectPath: string }): (() => void) | null {
  if (relocationGate.blocksProject(scope.projectSlug, scope.projectPath)) return null;
  return relocationGate.trackRequest(scope.projectSlug);
}

/** The refusal of a write into a project that is being moved (`what` = what did not happen). */
export function projectRelocatingError(projectSlug: string, what = 'nothing was changed'): ReturnType<typeof mcpToolError> {
  return mcpToolError(`Project "${projectSlug}" is being moved — ${what}. Try again once the move is done.`);
}

/**
 * Where a WeaveDoc card is ruled on (Story BS-57) — spelled here, not imported: the methodology
 * tools import this module. A ruling takes arguments (ruling, candidate, answer, fill or accept),
 * which a card action has no room for.
 */
const METHODOLOGY_ACTION_RUN_TOOL = 'hammoc_methodology_action_run';

function actionRows(actions: readonly BoardCardAction[]): Array<Record<string, unknown>> {
  return actions.map((a) => ({ id: a.id, enabled: a.enabled, ...(a.reason ? { reason: a.reason } : {}) }));
}

function columnLabel(layout: BoardLayout, badge: string): string | undefined {
  const { columns, badgeToColumn } = layout.config;
  const id = badgeToColumn[badge] ?? columns[0]?.id;
  return (columns.find((c) => c.id === id) ?? columns[0])?.label;
}

/** One board item as a bounded row (no description — hammoc_board_issue_read carries that). */
function itemRow(item: BoardItem, layout: BoardLayout | undefined, methodology: Methodology): Record<string, unknown> {
  const badge = resolveBoardBadgeId(item);
  const title = cut(item.title, BOARD_TOOL_LIMITS.titleChars);
  const column = layout ? columnLabel(layout, badge) : undefined;
  const file = item.type === 'issue' ? boardIssueFile(item) : item.type === 'weavedoc' ? item.weavedoc?.file : item.filePath;
  return {
    id: item.id,
    type: item.type,
    title: title.text,
    ...(title.truncated ? { titleTruncated: true } : {}),
    status: item.status,
    badge,
    ...(column !== undefined ? { column } : {}),
    ...(item.severity ? { severity: item.severity } : {}),
    ...(item.issueType ? { issueType: item.issueType } : {}),
    ...(item.epicNumber !== undefined ? { epicNumber: item.epicNumber } : {}),
    ...(item.storyProgress ? { storyProgress: item.storyProgress } : {}),
    // A WeaveDoc card's id is its methodology action id — say so, and what kind of ruling it is.
    ...(item.weavedoc ? { weavedocKind: item.weavedoc.kind, methodologyActionId: item.id } : {}),
    ...(item.linkedStory ? { linkedStory: item.linkedStory } : {}),
    ...(item.linkedEpic ? { linkedEpic: item.linkedEpic } : {}),
    ...(item.linkedGrovespecNodes?.length ? { linkedGrovespecNodes: item.linkedGrovespecNodes } : {}),
    ...(item.gateResult ? { gateResult: item.gateResult } : {}),
    ...(item.gateFixState ? { gateFixState: item.gateFixState } : {}),
    ...(file ? { file } : {}),
    ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
    actions: actionRows(boardCardActionsFor(item, { methodology })),
  };
}

const projectSlugArg = z
  .string()
  .optional()
  .describe("Project whose board this is (default: the calling session's project). See hammoc_project_list.");

const issueIdArg = z.string().describe(`Issue id as ${HAMMOC_BOARD_LIST_TOOL} shows it (ISSUE-<number>).`);

const BADGE_FILTER_VALUES: [string, ...string[]] = [BOARD_FALLBACK_BADGE_ID, ...BOARD_BADGE_IDS];

/** The target-project slug a graded call names (for the gate's in-progress check / confirm). */
function slugOf(input: { projectSlug?: string }, caller: McpSessionContext | undefined): string | undefined {
  return input.projectSlug ?? caller?.projectSlug;
}

// ── Registrar ────────────────────────────────────────────────────────────────────────────

/**
 * Register the Story 61.3 board tools on an McpServer. Called per MCP session by
 * `hammocMcpService.buildServer()` (the bundle-guarded server — all nine are the `board`
 * bundle's). `gateDeps` overrides the grade gate's deps in unit tests.
 */
export function registerBoardTools(server: McpServer, deps: BoardToolDeps = defaultDeps(), gateDeps?: GradeGateDeps): void {
  const projectTarget = (input: { projectSlug?: string }, caller: McpSessionContext | undefined) => {
    const slug = slugOf(input, caller);
    return slug ? { projectSlugs: [slug] } : {};
  };

  // ── R1: hammoc_board_list ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BOARD_LIST_TOOL,
      grade: 'R1',
      title: 'List the Hammoc project board',
      description:
        "List a project's board items — issues, in BMad projects stories and epics, in GroveSpec 1.0 projects the work " +
        'packages and the works of live ones (read-only: they offer no card action), in WeaveDoc projects the items a ' +
        'person rules on (open conflicts, waiting questions, open gaps, open human-queue entries — type "weavedoc"; ' +
        `no card action: rule on one with ${METHODOLOGY_ACTION_RUN_TOOL} and the row's \`methodologyActionId\`) — most recently changed first, ` +
        'as the board screen places them: each row has its badge, its column, and the card actions it offers right now ' +
        `(run one with ${HAMMOC_BOARD_CARD_ACTION_TOOL}). Filter by \`type\` or \`badge\`. Also returns the number of ` +
        `legacy issue files waiting for ${HAMMOC_BOARD_ISSUES_MIGRATE_TOOL} and, on a BMad board, the next free numbers ` +
        `for a standalone story (BS) and an epic. Read one issue in full with ${HAMMOC_BOARD_ISSUE_READ_TOOL}.`,
      inputSchema: {
        projectSlug: projectSlugArg,
        type: z.enum(['issue', 'story', 'epic', 'package', 'work', 'weavedoc']).optional().describe('Only items of this kind.'),
        badge: z.enum(BADGE_FILTER_VALUES).optional().describe('Only items showing this badge (e.g. "open", "in-progress", "qa-failed").'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(BOARD_TOOL_LIMITS.listRows)
          .optional()
          .describe(`Most rows to return (default and maximum ${BOARD_TOOL_LIMITS.listRows}).`),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, 'reading a board');
      if (!scope.ok) return scope.error;
      let items: BoardItem[];
      let storyScanError: BoardResponse['storyScanError'];
      let packageScanError: BoardResponse['packageScanError'];
      let weavedocScanError: BoardResponse['weavedocScanError'];
      let weavedocConflictsUnknown: BoardResponse['weavedocConflictsUnknown'];
      let layout: BoardLayout;
      let methodology: Methodology;
      let legacyIssueCount: number;
      try {
        [{ items, storyScanError, packageScanError, weavedocScanError, weavedocConflictsUnknown }, layout, methodology, legacyIssueCount] = await Promise.all([
          deps.getBoard(scope.projectPath),
          deps.readBoardLayout(scope.projectPath),
          deps.resolveMethodology(scope.projectPath),
          deps.countLegacyIssues(scope.projectPath),
        ]);
      } catch (err) {
        return boardServiceError(err, `Could not read project "${scope.projectSlug}"'s board`);
      }
      const matching = items
        .filter((i) => !args.type || i.type === args.type)
        .filter((i) => !args.badge || resolveBoardBadgeId(i) === args.badge)
        .sort((a, b) => (b.updatedAt ?? -Infinity) - (a.updatedAt ?? -Infinity));
      const limit = args.limit ?? BOARD_TOOL_LIMITS.listRows;
      const rows = matching.slice(0, limit).map((i) => itemRow(i, layout, methodology));
      let nextNumbers: { bs: number; epic: number } | undefined;
      if (methodology === 'bmad') {
        try {
          const [bs, epic] = await Promise.all([deps.getNextNum(scope.projectPath, 'BS'), deps.getNextNum(scope.projectPath, 'epic')]);
          nextNumbers = { bs, epic };
        } catch {
          // Optional readout — the list stands without it.
        }
      }
      const cross = isCrossProject(caller?.projectSlug, scope.projectSlug);
      const truncated = matching.length > rows.length;
      return toolResult(
        `${rows.length} of ${matching.length} item(s) on project "${scope.projectSlug}"'s board` +
          `${truncated ? ' (cut — narrow with `type` / `badge`)' : ''}.` +
          // The board stands on its issues when the story scan fails — say so, or zero stories reads as none.
          (storyScanError ? ` Its ${storyScanUnread(storyScanError)}.` : '') +
          // Likewise a GroveSpec 1.0 project's packages when its runtime does not answer (Story BS-55).
          (packageScanError ? ` Its work packages could not be read: ${packageScanError.message}.` : '') +
          // And a WeaveDoc mine's items (Story BS-57) — with conflicts.json unread, zero conflict rows is not "no conflicts".
          (weavedocScanError ? ` Its WeaveDoc items could not be read: ${weavedocScanError.message}.` : '') +
          (weavedocConflictsUnknown
            ? ' Its WeaveDoc conflicts could not be read (.weavedoc-state/conflicts.json) — the open-conflict count is unknown, not zero.'
            : ''),
        {
          projectSlug: scope.projectSlug,
          methodology,
          items: rows,
          total: matching.length,
          truncated,
          legacyIssueCount,
          ...(storyScanError ? { storyScanError } : {}),
          ...(packageScanError ? { packageScanError } : {}),
          ...(weavedocScanError ? { weavedocScanError } : {}),
          ...(weavedocConflictsUnknown ? { weavedocConflictsUnknown } : {}),
          ...(nextNumbers ? { nextNumbers } : {}),
          ...(cross ? { notice: CROSS_PROJECT_NOTICE } : {}),
        },
      );
    },
    gateDeps,
  );

  // ── R1: hammoc_board_issue_read ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BOARD_ISSUE_READ_TOOL,
      grade: 'R1',
      title: 'Read a Hammoc board issue',
      description:
        'Read one board issue in full: title, status, badge, description, severity, type, linked story / epic / GroveSpec ' +
        'nodes, the QA gate result, its attachments (with their paths in the project) and the card actions it offers right ' +
        `now (run one with ${HAMMOC_BOARD_CARD_ACTION_TOOL}).`,
      inputSchema: { issueId: issueIdArg, projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, 'reading an issue');
      if (!scope.ok) return scope.error;
      let item: BoardItem | undefined;
      let methodology: Methodology;
      let attachments: IssueAttachment[];
      try {
        // The board's item, not the bare issue file: it carries the gate result the badge reads.
        const [board, m, a] = await Promise.all([
          deps.getBoard(scope.projectPath),
          deps.resolveMethodology(scope.projectPath),
          deps.listAttachments(scope.projectPath, args.issueId),
        ]);
        item = board.items.find((i) => i.type === 'issue' && i.id === args.issueId);
        methodology = m;
        attachments = a;
      } catch (err) {
        return boardServiceError(err, `Could not read issue "${args.issueId}"`);
      }
      if (!item) {
        return mcpToolError(
          `Issue "${args.issueId}" is not on project "${scope.projectSlug}"'s board. List issue ids with ${HAMMOC_BOARD_LIST_TOOL} (type "issue").`,
        );
      }
      const description = cut(item.description ?? '', BOARD_TOOL_LIMITS.descriptionChars);
      const attachDir = path.posix.join(path.posix.dirname(boardIssueFile(item)), 'attachments', item.id);
      const shown = attachments.slice(0, BOARD_TOOL_LIMITS.attachments).map((a) => ({
        filename: a.filename,
        originalName: a.originalName,
        mimeType: a.mimeType,
        size: a.size,
        path: `${attachDir}/${a.filename}`,
      }));
      const cross = isCrossProject(caller?.projectSlug, scope.projectSlug);
      return toolResult(`Issue ${item.id} on project "${scope.projectSlug}".`, {
        projectSlug: scope.projectSlug,
        ...itemRow(item, undefined, methodology),
        description: description.text,
        ...(description.truncated ? { descriptionTruncated: true } : {}),
        attachments: shown,
        ...(attachments.length > shown.length ? { attachmentsTruncated: true, attachmentCount: attachments.length } : {}),
        ...(cross ? { notice: CROSS_PROJECT_NOTICE } : {}),
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_board_issue_create ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BOARD_ISSUE_CREATE_TOOL,
      grade: 'R2',
      title: 'Create a Hammoc board issue',
      description:
        'Create an issue on a project board (an ISSUE-<number> file in its issues folder), as the board\'s "Add issue" ' +
        'does. Returns the new issue\'s row.',
      inputSchema: {
        title: z.string().describe('One-line title.'),
        description: z.string().optional().describe('Details (markdown).'),
        severity: z.enum(BOARD_ISSUE_SEVERITIES).optional(),
        issueType: z.enum(BOARD_ISSUE_TYPES).optional(),
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: projectTarget,
    },
    async (args, caller) => {
      if (!args.title.trim()) return mcpToolError('`title` is empty — give the issue a one-line title.');
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, 'creating an issue');
      if (!scope.ok) return scope.error;
      const release = beginProjectWrite(scope);
      if (!release) return projectRelocatingError(scope.projectSlug, 'no issue was created');
      let item: BoardItem;
      try {
        item = await deps.createIssue(scope.projectPath, {
          title: args.title.trim(),
          description: args.description,
          severity: args.severity,
          issueType: args.issueType,
        });
      } catch (err) {
        return boardServiceError(err, 'Could not create the issue');
      } finally {
        release();
      }
      log.info(`MCP board_issue_create: project="${scope.projectSlug}", issue=${item.id}`);
      const methodology = await deps.resolveMethodology(scope.projectPath).catch((): Methodology => 'none');
      const cross = isCrossProject(caller?.projectSlug, scope.projectSlug);
      return toolResult(`Created ${item.id} on project "${scope.projectSlug}"'s board.`, {
        projectSlug: scope.projectSlug,
        ...itemRow(item, undefined, methodology),
        ...(cross ? { notice: CROSS_PROJECT_NOTICE } : {}),
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_board_update ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BOARD_UPDATE_TOOL,
      grade: 'R2',
      title: 'Edit a Hammoc board issue',
      description:
        "Edit an issue's title, description, severity, type, status or linked story / epic, as the board's edit dialog " +
        "and its close / reopen / mark-done items do. Only the fields given change. To start work on it (which also moves " +
        `its status), use ${HAMMOC_BOARD_CARD_ACTION_TOOL}; a story's status changes with ${HAMMOC_BOARD_STORY_STATUS_TOOL}.`,
      inputSchema: {
        issueId: issueIdArg,
        title: z.string().optional(),
        description: z.string().optional(),
        severity: z.enum(BOARD_ISSUE_SEVERITIES).optional(),
        issueType: z.enum(BOARD_ISSUE_TYPES).optional(),
        status: z.enum(BOARD_SETTABLE_STATUSES).optional(),
        linkedStory: z.string().optional().describe('Story id the issue became (e.g. "61.3").'),
        linkedEpic: z.string().optional().describe('Epic the issue became (e.g. "61").'),
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: projectTarget,
    },
    async (args, caller) => {
      const { issueId, projectSlug, ...fields } = args;
      const data: UpdateIssueRequest = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
      if (Object.keys(data).length === 0) {
        return mcpToolError('Nothing to change — give at least one of title, description, severity, issueType, status, linkedStory, linkedEpic.');
      }
      if (data.title !== undefined && !data.title.trim()) return mcpToolError('`title` is empty — omit it to keep the current title.');
      const scope = await resolveTargetProject(caller, deps, projectSlug, 'editing an issue');
      if (!scope.ok) return scope.error;
      const release = beginProjectWrite(scope);
      if (!release) return projectRelocatingError(scope.projectSlug);
      let item: BoardItem;
      try {
        item = await deps.updateIssue(scope.projectPath, issueId, data);
      } catch (err) {
        return boardServiceError(err, `Could not edit issue "${issueId}"`);
      } finally {
        release();
      }
      log.info(`MCP board_update: project="${scope.projectSlug}", issue=${issueId}, fields=${Object.keys(data).join(',')}`);
      const methodology = await deps.resolveMethodology(scope.projectPath).catch((): Methodology => 'none');
      const cross = isCrossProject(caller?.projectSlug, scope.projectSlug);
      return toolResult(`Updated ${issueId} (${Object.keys(data).join(', ')}).`, {
        projectSlug: scope.projectSlug,
        ...itemRow(item, undefined, methodology),
        ...(cross ? { notice: CROSS_PROJECT_NOTICE } : {}),
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_board_story_status ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BOARD_STORY_STATUS_TOOL,
      grade: 'R2',
      title: "Change a story's status on the Hammoc board",
      description:
        "Set a BMad story's status (the Status line of its story file), as the board's status change does. " +
        `To start, resume or review a story, use ${HAMMOC_BOARD_CARD_ACTION_TOOL} instead.`,
      inputSchema: {
        storyId: z.string().describe(`Story id as ${HAMMOC_BOARD_LIST_TOOL} shows it ("story-<number>").`),
        status: z.enum(BOARD_SETTABLE_STATUSES),
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: projectTarget,
    },
    async (args, caller) => {
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, "changing a story's status");
      if (!scope.ok) return scope.error;
      const release = beginProjectWrite(scope);
      if (!release) return projectRelocatingError(scope.projectSlug);
      try {
        await deps.updateStoryStatus(scope.projectPath, args.storyId, args.status);
      } catch (err) {
        return boardServiceError(err, `Could not change story "${args.storyId}"'s status`);
      } finally {
        release();
      }
      log.info(`MCP board_story_status: project="${scope.projectSlug}", story=${args.storyId}, status=${args.status}`);
      return toolResult(`Story ${args.storyId} is now "${args.status}".`, {
        projectSlug: scope.projectSlug,
        storyId: args.storyId,
        status: args.status,
      });
    },
    gateDeps,
  );

  // ── R2 · launches a run: hammoc_board_card_action ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BOARD_CARD_ACTION_TOOL,
      grade: 'R2',
      title: 'Run a Hammoc board card action',
      description:
        "Run one action from a board card's menu — the same status change and the same first message the board screen " +
        "sends — in a NEW conversation of that project: quick-fix, grovespec-work, promote-to-story / promote-to-epic, " +
        'resume-dev, commit-and-done (issues); validate-and-fix, validate-only, start-dev, resume-dev, commit-and-done, ' +
        'mark-done, apply-qa-fixes, qa-review (stories); create-next-story (epics). Only an action the card offers right ' +
        `now runs (its \`actions\` in ${HAMMOC_BOARD_LIST_TOOL}). Returns at once; when the new conversation finishes, a ` +
        'completion report with its last reply arrives in THIS conversation as a new turn — end your turn after calling ' +
        "(`wait: false` = no report). Like hammoc_session_start, the conversation works at this conversation's run level " +
        `and its approval and question cards are answered by a person. ${NEW_CONVERSATION_MODEL_NOTE}`,
      inputSchema: {
        itemId: z.string().describe(`Board item id as ${HAMMOC_BOARD_LIST_TOOL} shows it (ISSUE-<n>, story-<n>, epic-<n>).`),
        action: z.enum(BOARD_CARD_ACTION_IDS),
        projectSlug: projectSlugArg,
        engine: z
          .enum(['claude', 'codex'])
          .optional()
          .describe("Engine of the new conversation (default: the target project's engine for new conversations)."),
        wait: z
          .boolean()
          .optional()
          .describe('Default true: the completion report comes to this conversation. false = start it without a report.'),
      },
      annotations: { openWorldHint: false },
      target: projectTarget,
      launchesRun: true,
    },
    async (args, caller, _extra, launch) => {
      // The gate took the run level before judging (launchesRun) — it is always here.
      if (!launch) return mcpToolError('Internal: the run level of this launch was not taken.');
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, 'a board card action');
      if (!scope.ok) return scope.error;
      // RU-05 #10: the binding slug can differ in case from the project folder; the run records
      // the canonical one (resolveSpawnProject's rule) so the runner screen's live updates reach it.
      const launchSlug =
        args.projectSlug !== undefined ? scope.projectSlug : ((await deps.canonicalProjectSlug(scope.projectSlug)) ?? scope.projectSlug);

      let item: BoardItem | undefined;
      let storyScanError: BoardResponse['storyScanError'];
      let methodology: Methodology;
      try {
        const [board, m] = await Promise.all([deps.getBoard(scope.projectPath), deps.resolveMethodology(scope.projectPath)]);
        item = board.items.find((i) => i.id === args.itemId);
        storyScanError = board.storyScanError;
        methodology = m;
      } catch (err) {
        return boardServiceError(err, `Could not read project "${scope.projectSlug}"'s board`);
      }
      if (!item) {
        return mcpToolError(
          `"${args.itemId}" is not on project "${scope.projectSlug}"'s board` +
            (storyScanError ? `: its ${storyScanUnread(storyScanError)}.` : `. List item ids with ${HAMMOC_BOARD_LIST_TOOL}.`),
        );
      }
      const offered = boardCardActionsFor(item, { methodology });
      const chosen = offered.find((a) => a.id === args.action);
      if (!chosen || !chosen.enabled) {
        const now = offered.filter((a) => a.enabled).map((a) => a.id);
        const why = chosen ? ` (${chosen.reason ?? 'blocked'})` : '';
        return mcpToolError(
          `Nothing was started: "${args.action}" is not an action ${item.id} offers now${why} — badge "${resolveBoardBadgeId(item)}". ` +
            (now.length > 0 ? `Actions it offers now: ${now.join(', ')}.` : 'It offers no card action now.'),
        );
      }
      const plan = boardCardActionPlan(item, args.action)!;

      // Everything that can refuse comes before the status change (SM 결정 4).
      const prepared = await prepareConversationStart(caller, deps, launchSlug, { engine: args.engine, wait: args.wait, callerEnvelope: launch.callerEnvelope, byPerson: launch.byPerson });
      if (!prepared.ok) return prepared.error;
      let messages: string[];
      try {
        // The screen's chat:send expansion, against the target project.
        messages = await deps.resolveSnippet(plan.message, scope.projectPath);
      } catch (err) {
        return mcpToolError(
          `Nothing was changed or started: "${plan.message}" could not be expanded (${err instanceof Error ? err.message : String(err)}).`,
        );
      }

      const setStatus = (to: string, expected?: string) => {
        const { projectPath } = scope;
        if (item!.type === 'story') {
          return expected === undefined ? deps.updateStoryStatus(projectPath, item!.id, to) : deps.updateStoryStatus(projectPath, item!.id, to, expected);
        }
        return expected === undefined
          ? deps.updateIssue(projectPath, item!.id, { status: to })
          : deps.updateIssue(projectPath, item!.id, { status: to }, { expectedStatus: expected });
      };
      const statusChanged = plan.statusChange !== undefined ? { from: item.status, to: plan.statusChange } : undefined;
      // SR-B v2 #17: the status change, the launch and the undo all land before a move starts.
      const release = beginProjectWrite(scope);
      if (!release) return projectRelocatingError(scope.projectSlug, 'nothing was changed or started');
      let run: Awaited<ReturnType<typeof launchConversationRun>>;
      let undo = '';
      try {
        if (statusChanged) {
          try {
            // SR-B v2 #18: compare-and-set on the status this call judged the action on — a status
            // somebody set since (a second start, the board screen) refuses the write and nothing starts.
            await setStatus(statusChanged.to, statusChanged.from);
          } catch (err) {
            return boardServiceError(err, `Nothing was started: could not set ${item.id} to "${statusChanged.to}"`);
          }
        }

        run = await launchConversationRun(caller, deps, prepared.plan, launchSlug, messages, launch.runLevel, `board-${args.action}`);
        if (!run.ok && statusChanged) {
          try {
            // RU-05.3 v2 #7: only this call's own change is undone — a status somebody set
            // meanwhile stays (the write is refused unless the status is still the one set here).
            await setStatus(statusChanged.from, statusChanged.to);
            undo = ` Its status change was undone (back to "${statusChanged.from}").`;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (code === 'ISSUE_STATUS_CONFLICT' || code === 'STORY_STATUS_CONFLICT') {
              undo = ` Its status was changed meanwhile by someone else, so it was left as it is now (${err instanceof Error ? err.message : String(err)}) — not set back to "${statusChanged.from}".`;
            } else {
              undo = ` Its status change could NOT be undone — ${item.id} stays "${statusChanged.to}" (${err instanceof Error ? err.message : String(err)}); set it back with ${item.type === 'story' ? HAMMOC_BOARD_STORY_STATUS_TOOL : HAMMOC_BOARD_UPDATE_TOOL}.`;
            }
          }
        }
      } finally {
        release();
      }
      if (!run.ok) return mcpToolError(`${run.error.content[0].text}${undo}`);
      const { row, head, tail, payload, logDetail } = run.started;
      log.info(
        `MCP board_card_action: action=${args.action}, item=${item.id}, instanceId="${row.instanceId}", project="${launchSlug}", ` +
          `engine=${prepared.plan.engine}, state=${row.state}${statusChanged ? `, status ${statusChanged.from} → ${statusChanged.to}` : ''}` +
          logDetail,
      );
      const statusNote = statusChanged ? ` ${item.id} moved from "${statusChanged.from}" to "${statusChanged.to}".` : '';
      return toolResult(`${args.action} on ${item.id}: ${head}${statusNote}${tail}`, {
        ...payload,
        action: args.action,
        itemId: item.id,
        ...(statusChanged ? { statusChanged } : {}),
      });
    },
    gateDeps,
  );

  // ── R5: hammoc_board_issue_delete ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BOARD_ISSUE_DELETE_TOOL,
      grade: 'R5',
      title: 'Delete a Hammoc board issue',
      description:
        'Delete an issue from a project board — its file, its attachments and its review file — as the board\'s delete ' +
        'does. Cannot be undone. `confirm` must restate the issue id exactly.',
      inputSchema: {
        issueId: issueIdArg,
        confirm: z.string().describe('The issue id again, exactly — confirms the deletion.'),
        projectSlug: projectSlugArg,
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      target: (input, caller) => ({ ...projectTarget(input, caller), confirm: input.issueId }),
    },
    async (args, caller) => {
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, 'deleting an issue');
      if (!scope.ok) return scope.error;
      const release = beginProjectWrite(scope);
      if (!release) return projectRelocatingError(scope.projectSlug, 'nothing was deleted');
      let attachmentCount: number;
      let reviewFile: boolean;
      try {
        const issuesDir = await deps.resolveIssuesDir(scope.projectPath);
        [attachmentCount, reviewFile] = await Promise.all([
          deps.listAttachments(scope.projectPath, args.issueId).then((a) => a.length),
          deps.pathExists(path.join(issuesDir, 'reviews', `${args.issueId}-review.yml`)),
        ]);
        await deps.deleteIssue(scope.projectPath, args.issueId);
      } catch (err) {
        return boardServiceError(err, `Could not delete issue "${args.issueId}"`);
      } finally {
        release();
      }
      log.info(`MCP board_issue_delete: project="${scope.projectSlug}", issue=${args.issueId}`);
      return toolResult(
        `Deleted ${args.issueId} from project "${scope.projectSlug}" with ${attachmentCount} attachment(s)` +
          `${reviewFile ? ' and its review file' : ''}.`,
        { projectSlug: scope.projectSlug, deleted: args.issueId, attachmentsDeleted: attachmentCount, reviewFileDeleted: reviewFile },
      );
    },
    gateDeps,
  );

  // ── R5: hammoc_board_attachment_delete ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BOARD_ATTACHMENT_DELETE_TOOL,
      grade: 'R5',
      title: "Delete a Hammoc board issue's attachment",
      description:
        `Delete one attachment of an issue (its file and its line in the issue), as the board's edit dialog does. ` +
        `\`filename\` is the stored name ${HAMMOC_BOARD_ISSUE_READ_TOOL} lists. Cannot be undone. \`confirm\` must ` +
        'restate "<issueId>/<filename>" exactly.',
      inputSchema: {
        issueId: issueIdArg,
        filename: z.string().describe(`Stored attachment file name (\`filename\` in ${HAMMOC_BOARD_ISSUE_READ_TOOL}).`),
        confirm: z.string().describe('"<issueId>/<filename>" exactly — confirms the deletion.'),
        projectSlug: projectSlugArg,
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      target: (input, caller) => ({ ...projectTarget(input, caller), confirm: `${input.issueId}/${input.filename}` }),
    },
    async (args, caller) => {
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, 'deleting an attachment');
      if (!scope.ok) return scope.error;
      const release = beginProjectWrite(scope);
      if (!release) return projectRelocatingError(scope.projectSlug, 'nothing was deleted');
      try {
        const attachments = await deps.listAttachments(scope.projectPath, args.issueId);
        const match = attachments.find((a) => a.filename === args.filename);
        if (!match) {
          return mcpToolError(
            `Issue "${args.issueId}" has no attachment "${args.filename}"` +
              (attachments.length > 0 ? ` — its attachments: ${attachments.map((a) => a.filename).join(', ')}.` : ' — it has no attachments.'),
          );
        }
        await deps.removeAttachment(scope.projectPath, args.issueId, args.filename);
        log.info(`MCP board_attachment_delete: project="${scope.projectSlug}", issue=${args.issueId}`);
        return toolResult(`Deleted attachment "${match.originalName}" (${args.filename}) from ${args.issueId}.`, {
          projectSlug: scope.projectSlug,
          issueId: args.issueId,
          deleted: args.filename,
          originalName: match.originalName,
        });
      } catch (err) {
        return boardServiceError(err, `Could not delete attachment "${args.filename}" of issue "${args.issueId}"`);
      } finally {
        release();
      }
    },
    gateDeps,
  );

  // ── R5 · working tree: hammoc_board_issues_migrate ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BOARD_ISSUES_MIGRATE_TOOL,
      grade: 'R5',
      title: 'Migrate legacy Hammoc board issue files',
      description:
        'Rename every legacy issue file of a project (one not named ISSUE-<number>) to the next free ISSUE-<number>, with ' +
        "its attachments folder and review file, as the board's migration banner does. While another conversation " +
        "or a script run is working in that project (they may be reading those files), a confirmation card asks a person — " +
        'do not send it again while that card is open. `confirm` must restate the project ' +
        "slug exactly (the calling session's own slug when `projectSlug` is omitted). Returns old name → new name.",
      inputSchema: {
        confirm: z.string().describe('The target project slug, exactly — confirms the renaming.'),
        projectSlug: projectSlugArg,
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      target: (input, caller) => {
        const slug = slugOf(input, caller);
        return slug ? { projectSlugs: [slug], confirm: slug } : {};
      },
      worktreeDestructive: true,
    },
    async (args, caller) => {
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, 'migrating issues');
      if (!scope.ok) return scope.error;
      const release = beginProjectWrite(scope);
      if (!release) return projectRelocatingError(scope.projectSlug, 'nothing was renamed');
      let renamed: Array<{ from: string; to: string }>;
      try {
        renamed = await deps.migrateIssues(scope.projectPath);
      } catch (err) {
        return boardServiceError(err, `Could not migrate project "${scope.projectSlug}"'s issues`);
      } finally {
        release();
      }
      log.info(`MCP board_issues_migrate: project="${scope.projectSlug}", migrated=${renamed.length}`);
      return toolResult(
        renamed.length === 0
          ? `Project "${scope.projectSlug}" has no legacy issue files — nothing was renamed.`
          : `Renamed ${renamed.length} legacy issue file(s) on project "${scope.projectSlug}".`,
        { projectSlug: scope.projectSlug, migrated: renamed.length, renamed },
      );
    },
    gateDeps,
  );
}
