/**
 * Story 61.13: Hammoc MCP methodology tools — what a person reads and launches on the methodology
 * dashboards (the BMad / GroveSpec / WeaveDoc overview screens), as tools: the detail status the
 * asset map's summary leaves out, the BMad story catalog, one GroveSpec node's review evidence,
 * the dashboard's launch actions right now, and running one of them.
 *
 * Every tool registers through the grade gate (registerGradedTool — Story 61.1): four R1 reads
 * and one R2 launch. The status reads go through the same functions the routes use
 * (buildMethodologyStatus after resolveMethodology, buildStoryCatalog, the review-evidence
 * service); the action list and each action's messages come from @hammoc/shared
 * (`methodologyDashboardActions` / `methodologyDashboardActionPlan`) over the same judgments the
 * dashboard cards call, so the screen and the tools never recommend or send different things.
 * The new conversation starts through hammoc_session_start's own body
 * (prepareConversationStart → launchConversationRun), as the board card action does.
 *
 * Deps are injectable so unit tests cover every handler judgment with fakes; production
 * defaults dereference service bindings ONLY inside function bodies (request time) — the
 * 40.3/40.4 cyclic-import discipline.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  METHODOLOGY_ACTION_ARG_NAMES,
  methodologyDashboardActionPlan,
  methodologyDashboardActions,
  type BmadStatusResponse,
  type GrovespecReviewEvidence,
  isGrovespecV2,
  type GrovespecAnyStatusResponse,
  type GrovespecStatusResponse,
  type GrovespecStatusResponseV2,
  type Methodology,
  type MethodologyActionArgs,
  type MethodologyDashboardAction,
  type MethodologyStatusEnvelope,
  type WeavedocStatus,
} from '@hammoc/shared';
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
import { HAMMOC_BOARD_STORY_STATUS_TOOL, beginProjectWrite, projectRelocatingError } from './hammocMcpBoardTools.js';
import { issueService } from './issueService.js';
import { projectService } from './projectService.js';
import { resolveMethodology } from './methodologyRegistry.js';
import { buildMethodologyStatus } from './methodologyStatusProvider.js';
import { buildStoryCatalog, type StoryCatalogResult } from './storyCatalogService.js';
import { grovespecReviewEvidenceService } from './grovespecReviewEvidenceService.js';
// Status providers self-register on module load (the hammocMcpProjectTools precedent).
import './bmadStatusService.js';
import './grovespecStatusService.js';
import './weavedocStatusService.js';
import { resolveSnippet } from '../utils/snippetResolver.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('hammocMcpMethodology');

export const HAMMOC_METHODOLOGY_STATUS_TOOL = 'hammoc_methodology_status';
export const HAMMOC_METHODOLOGY_STORY_CATALOG_TOOL = 'hammoc_methodology_story_catalog';
export const HAMMOC_GROVESPEC_REVIEW_EVIDENCE_TOOL = 'hammoc_grovespec_review_evidence';
export const HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL = 'hammoc_methodology_next_steps';
export const HAMMOC_METHODOLOGY_ACTION_RUN_TOOL = 'hammoc_methodology_action_run';

const ASSET_LIST_TOOL = 'hammoc_project_asset_list';

/** Bounds of what the methodology tools return (hard constraint 8). */
export const METHODOLOGY_TOOL_LIMITS = {
  /** Rows of any list (stories, review cycles, questions, gaps, entries, catalog, actions, files). */
  rows: 200,
  /** Rows of a list nested in a row (a cycle's open issues, a conflict's candidates, a block's entries). */
  nestedRows: 20,
  /** Characters of a free text (a title, a question, a gap, a claim, an entry, an action target). */
  textChars: 400,
  /** Characters of an action's first message as listed (before snippet expansion). */
  messageChars: 2_000,
  /** Action ids named in a refusal. */
  refusalIds: 40,
} as const;

/** Detail sections per methodology (`section` picks one). */
export const METHODOLOGY_STATUS_SECTIONS = {
  bmad: ['stories', 'gateParseErrors'],
  grovespec: ['reviews', 'derived', 'recheck', 'milestone', 'nodes'],
  weavedoc: ['questions', 'gaps', 'humanQueue', 'changelog', 'conflicts', 'catalog'],
} as const;

const ALL_SECTIONS = [
  ...new Set(Object.values(METHODOLOGY_STATUS_SECTIONS).flat()),
] as [string, ...string[]];

/** Injectable dependencies (production defaults = the real modules, resolved at call time). */
export interface MethodologyToolDeps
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
  /** The project's methodology (settings override, else detection) — the routes' resolveMethodology. */
  resolveMethodology(projectPath: string): Promise<Methodology>;
  /** buildMethodologyStatus — the methodology-status route's envelope (may throw: BMad config). */
  buildMethodologyStatus(projectPath: string, methodology: Methodology): Promise<MethodologyStatusEnvelope>;
  /** storyCatalogService.buildStoryCatalog — the story-catalog route's computation. */
  buildStoryCatalog(projectPath: string): Promise<StoryCatalogResult>;
  /** grovespecReviewEvidenceService.getEvidence — the review-evidence route's answer. */
  getReviewEvidence(projectPath: string, nodeId: string): Promise<GrovespecReviewEvidence>;
  /**
   * issueService.updateStoryStatus — the dashboard's start-dev status change. `expectedStatus`:
   * refused (STORY_STATUS_CONFLICT) unless the story's status is still that (SR-B v2 #18).
   */
  updateStoryStatus(projectPath: string, storyId: string, status: string, expectedStatus: string): Promise<void>;
  /** snippetResolver.resolveSnippet — the screen's chat:send expansion. */
  resolveSnippet(text: string, projectPath: string): Promise<string[]>;
}

function defaultDeps(): MethodologyToolDeps {
  // Cyclic-import discipline: dereference bindings only when invoked.
  return {
    ...defaultRunnerToolDeps(),
    resolveMethodology: async (p) => resolveMethodology(p, await projectService.readProjectSettings(p)),
    buildMethodologyStatus: (p, m) => buildMethodologyStatus(p, m),
    buildStoryCatalog: (p) => buildStoryCatalog(p),
    getReviewEvidence: (p, nodeId) => grovespecReviewEvidenceService.getEvidence(p, nodeId),
    updateStoryStatus: (p, id, status, expected) => issueService.updateStoryStatus(p, id, status, expected),
    resolveSnippet: (text, p) => resolveSnippet(text, p),
  };
}

// ── bounding ─────────────────────────────────────────────────────────────────────────────

/** Clips texts and lists to METHODOLOGY_TOOL_LIMITS, remembering whether anything was cut. */
class Bounder {
  truncated = false;

  text(value: string | undefined, max: number = METHODOLOGY_TOOL_LIMITS.textChars): string | undefined {
    if (value === undefined || value.length <= max) return value;
    this.truncated = true;
    return `${value.slice(0, max)}…`;
  }

  list<T, U>(items: readonly T[] | undefined, project: (item: T) => U, max: number = METHODOLOGY_TOOL_LIMITS.rows): U[] {
    const source = items ?? [];
    if (source.length > max) this.truncated = true;
    return source.slice(0, max).map(project);
  }
}

/** Drop undefined-valued keys so the JSON stays compact. */
function compact<T extends Record<string, unknown>>(row: T): T {
  return Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)) as T;
}

// ── detail status (only what hammoc_project_asset_list's summary leaves out) ────────────────

type SectionRows = Record<string, unknown>;

function bmadDetail(status: BmadStatusResponse, b: Bounder): SectionRows {
  const stories = status.epics.flatMap((epic) =>
    epic.stories.map((story) => ({ epic: epic.number, story })),
  );
  return {
    stories: b.list(stories, ({ epic, story }) =>
      compact({
        epic,
        file: story.file,
        storyNum: story.file.match(/^(\d+\.\d+(?:\.\d+)?)/)?.[1],
        title: b.text(story.title),
        status: b.text(story.status),
        gateResult: story.gateResult,
        gateFixState: story.gateFixState,
      }),
    ),
    gateParseErrors: b.list(status.gateParseErrors, (e) => ({ file: e.file, storyId: e.storyId, message: b.text(e.message) })),
  };
}

function flattenNodes(roots: GrovespecStatusResponse['tree']): GrovespecStatusResponse['tree'] {
  const out: GrovespecStatusResponse['tree'] = [];
  const walk = (nodes: GrovespecStatusResponse['tree']) => {
    for (const node of nodes) {
      out.push(node);
      walk(node.children);
    }
  };
  walk(roots);
  return out;
}

function grovespecDetail(status: GrovespecStatusResponse, b: Bounder): SectionRows {
  const d = status.derived;
  const nested = METHODOLOGY_TOOL_LIMITS.nestedRows;
  return {
    reviews: b.list(status.reviews, (r) =>
      compact({
        nodeId: r.nodeId,
        kind: r.kind,
        round: r.round,
        maxRounds: r.maxRounds,
        consecutivePasses: r.consecutivePasses,
        status: r.status,
        approvedBy: r.approvedBy,
        treeEvidenceMode: r.treeEvidenceMode,
        openIssues: b.list(
          r.openIssues,
          (i) => compact({ category: i.category, severity: i.severity, where: b.text(i.where), what: b.text(i.what) }),
          nested,
        ),
        adjudications: b.list(
          r.adjudications,
          (a) => compact({ issue: b.text(a.issue), verdict: a.verdict, reason: b.text(a.reason) }),
          nested,
        ),
        followupsCount: r.followupsCount,
        reviewedCommit: r.reviewedCommit,
        lastTest: r.lastTest,
        recordPath: r.recordPath,
        testLogPath: r.testLogPath,
      }),
    ),
    derived: compact({
      fixNeededIds: d.fixNeededIds ? b.list(d.fixNeededIds, (id) => id) : undefined,
      pendingApprovals: d.pendingApprovals ? b.list(d.pendingApprovals, (p) => p) : undefined,
      machineApprovedCount: d.machineApprovedCount,
      followupsTotal: d.followupsTotal,
      escalated: b.list(d.escalated, (e) => e),
    }),
    recheck: status.recheck
      ? compact({
          state: status.recheck.state,
          path: status.recheck.path,
          broken: b.text(status.recheck.broken ?? undefined),
          waitProblems: status.recheck.waitProblems ? b.list(status.recheck.waitProblems, (p) => b.text(p), nested) : undefined,
          open: b.list(status.recheck.open, (c) => c, nested),
          armed: b.list(status.recheck.armed, (c) => c, nested),
          waiting: b.list(status.recheck.waiting, (c) => c, nested),
        })
      : null,
    milestone: status.milestone
      ? { records: b.list(status.milestone.records, (r) => r), owed: status.milestone.owed, broken: b.text(status.milestone.broken ?? undefined) ?? null }
      : null,
    // Only nodes that carry a dependency or a TDD setting — the summary's node index has neither.
    nodes: b.list(
      flattenNodes(status.tree).filter((n) => n.blockedBy.length > 0 || n.tdd !== undefined),
      (n) => compact({ id: n.id, blockedBy: n.blockedBy.length > 0 ? n.blockedBy : undefined, tdd: n.tdd, tddSkipReason: b.text(n.tddSkipReason) }),
    ),
  };
}

/**
 * GroveSpec 1.0 (format 2) detail: every gate record with its open items (the
 * package result cycles and the tree verify), the package files' works, and each
 * node's dependency. Scheduling itself is the runtime's answer, in the summary.
 */
function grovespecDetailV2(status: GrovespecStatusResponseV2, b: Bounder): SectionRows {
  const nested = METHODOLOGY_TOOL_LIMITS.nestedRows;
  return {
    reviews: b.list(status.reviews, (r) =>
      compact({
        target: r.nodeId,
        kind: r.kind,
        round: r.round,
        maxRounds: r.maxRounds,
        status: r.status,
        approvedBy: r.approvedBy,
        openIssues: b.list(
          r.openIssues,
          (i) => compact({ category: i.category, severity: i.severity, where: b.text(i.where), what: b.text(i.what) }),
          nested,
        ),
        adjudications: b.list(
          r.adjudications,
          (a) => compact({ issue: b.text(a.issue), verdict: a.verdict, reason: b.text(a.reason) }),
          nested,
        ),
        reviewedCommit: r.reviewedCommit,
        lastTest: r.lastTest,
        recordPath: r.recordPath,
        testLogPath: r.testLogPath,
      }),
    ),
    packages: b.list(status.packages, (p) =>
      compact({
        id: p.id,
        stage: p.stage,
        works: b.list(p.works, (w) => ({ id: w.id, title: b.text(w.title), status: w.status }), nested),
      }),
    ),
    next: status.next === null ? null : { lines: b.list(status.next.lines, (l) => b.text(l), nested) },
    step: status.step,
    packageProblems: b.list(status.packageProblems, (p) => b.text(p), nested),
    driftProblem: b.text(status.driftProblem ?? undefined) ?? null,
    nodes: b.list(
      flattenNodes(status.tree).filter((n) => n.blockedBy.length > 0 || n.tdd !== undefined),
      (n) => compact({ id: n.id, blockedBy: n.blockedBy.length > 0 ? n.blockedBy : undefined, tdd: n.tdd, tddSkipReason: b.text(n.tddSkipReason) }),
    ),
  };
}

function weavedocDetail(status: WeavedocStatus, b: Bounder): SectionRows {
  const nested = METHODOLOGY_TOOL_LIMITS.nestedRows;
  return {
    questions: b.list(status.questions, (q) => ({ status: q.status, waiting: q.waiting, unrecognized: q.unrecognized, text: b.text(q.text) })),
    gaps: b.list(status.gaps, (g) => compact({ section: g.section, kind: g.kind, conf: g.conf, malformed: g.malformed, text: b.text(g.text) })),
    humanQueue: b.list(status.verify.humanQueue, (e) =>
      compact({ state: e.state, ownership: e.ownership, untagged: e.untagged, file: e.file, text: b.text(e.text) }),
    ),
    changelog: {
      exists: status.changelog.exists,
      lastConfirmed: status.changelog.lastConfirmed,
      unconfirmedBlocks: b.list(status.changelog.unconfirmedBlocks, (block) =>
        compact({
          date: block.date,
          heading: b.text(block.heading),
          added: block.added,
          edited: block.edited,
          removed: block.removed,
          superseded: block.superseded,
          entries: b.list(block.entries, (e) => ({ kind: e.kind, text: b.text(e.text) }), nested),
        }),
      ),
    },
    conflicts: {
      conflictsState: status.machineState.conflictsState,
      entries: b.list(status.machineState.conflicts, (c) =>
        compact({
          id: c.id,
          targets: c.targets,
          created: c.created,
          note: b.text(c.note),
          candidates: b.list(
            c.candidates,
            (cand) =>
              compact({
                source: cand.source,
                claim: b.text(cand.claim),
                location: cand.location,
                quote: b.text(cand.quote),
                tags: cand.tags,
                note: b.text(cand.note),
              }),
            nested,
          ),
        }),
      ),
    },
    catalog: {
      exists: status.catalog.exists,
      rows: b.list(status.catalog.rows, (r) => compact({ id: r.id, title: b.text(r.title), role: r.role, origin: r.origin, status: r.status })),
    },
  };
}

function detailOf(envelope: MethodologyStatusEnvelope, b: Bounder): SectionRows | null {
  if (envelope.status === null) return null;
  switch (envelope.methodology) {
    case 'bmad':
      return bmadDetail(envelope.status as BmadStatusResponse, b);
    case 'grovespec': {
      const status = envelope.status as GrovespecAnyStatusResponse;
      return isGrovespecV2(status) ? grovespecDetailV2(status, b) : grovespecDetail(status, b);
    }
    case 'weavedoc':
      return weavedocDetail(envelope.status as WeavedocStatus, b);
    default:
      return null;
  }
}

// ── action rows ──────────────────────────────────────────────────────────────────────────

function actionRow(a: MethodologyDashboardAction, b: Bounder): Record<string, unknown> {
  return compact({
    id: a.id,
    kind: a.kind,
    primary: a.primary,
    messages: a.messages?.map((m) => b.text(m, METHODOLOGY_TOOL_LIMITS.messageChars)),
    statusChange: a.statusChange,
    args: a.args,
    target: b.text(a.target),
    file: a.file,
  });
}

const projectSlugArg = z
  .string()
  .optional()
  .describe("Project to read (default: the calling session's project). See hammoc_project_list.");

const statusErrorText = (err: unknown): string => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const message = err instanceof Error ? err.message : String(err);
  return code ? `${code}: ${message}` : message;
};

// ── Registrar ────────────────────────────────────────────────────────────────────────────

/**
 * Register the Story 61.13 methodology tools on an McpServer. Called per MCP session by
 * `hammocMcpService.buildServer()` (the bundle-guarded server — all five are the
 * `methodology-read` bundle's). `gateDeps` overrides the grade gate's deps in unit tests.
 */
export function registerMethodologyTools(
  server: McpServer,
  deps: MethodologyToolDeps = defaultDeps(),
  gateDeps?: GradeGateDeps,
): void {
  /** The envelope the methodology-status route returns for this project. */
  const readEnvelope = async (projectPath: string): Promise<MethodologyStatusEnvelope> =>
    deps.buildMethodologyStatus(projectPath, await deps.resolveMethodology(projectPath));

  // ── R1: hammoc_methodology_status ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_METHODOLOGY_STATUS_TOOL,
      grade: 'R1',
      title: "Read a project's methodology detail status",
      description:
        "Read the detail of a project's methodology status that the methodology dashboard shows and " +
        `${ASSET_LIST_TOOL}'s summary leaves out — BMad: each story's status and QA gate (sections stories, ` +
        'gateParseErrors); GroveSpec: review cycles with open issues and approvals, fix-needed / pending / ' +
        'escalated ids, recheck and milestone state, node dependencies and TDD (reviews, derived, recheck, ' +
        'milestone, nodes); WeaveDoc: questions, gaps, human-queue entries, the unconfirmed changelog, ' +
        'conflicts with their candidates, and the catalog (questions, gaps, humanQueue, changelog, conflicts, ' +
        `catalog). Documents, epics, node index and counts are in ${ASSET_LIST_TOOL}. Pass \`section\` for ` +
        'one part. Every list is capped (`truncated: true` marks a cut).',
      inputSchema: {
        projectSlug: projectSlugArg,
        section: z.enum(ALL_SECTIONS).optional().describe('One detail section of the project\'s methodology (see the description).'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, 'reading a methodology status');
      if (!scope.ok) return scope.error;
      let methodology: Methodology;
      try {
        methodology = await deps.resolveMethodology(scope.projectPath);
      } catch (err) {
        return mcpToolError(`Could not resolve project "${scope.projectSlug}"'s methodology: ${statusErrorText(err)}`);
      }
      const cross = isCrossProject(caller?.projectSlug, scope.projectSlug);
      const notice = cross ? { notice: CROSS_PROJECT_NOTICE } : {};
      if (methodology === 'none') {
        return toolResult(`Project "${scope.projectSlug}" uses no methodology — there is no methodology detail.`, {
          projectSlug: scope.projectSlug,
          methodology: 'none',
          ...notice,
        });
      }
      const sections = METHODOLOGY_STATUS_SECTIONS[methodology] as readonly string[];
      if (args.section !== undefined && !sections.includes(args.section)) {
        return mcpToolError(
          `"${args.section}" is not a ${methodology} detail section. Sections of project "${scope.projectSlug}": ${sections.join(', ')}.`,
        );
      }
      const b = new Bounder();
      let detail: SectionRows | null = null;
      let statusError: string | undefined;
      try {
        detail = detailOf(await deps.buildMethodologyStatus(scope.projectPath, methodology), b);
      } catch (err) {
        // A provider throw (not a BMad project / unreadable config) is reported, never thrown.
        statusError = b.text(statusErrorText(err));
      }
      if (detail && args.section !== undefined) detail = { [args.section]: detail[args.section] };
      return toolResult(
        `${methodology} detail of project "${scope.projectSlug}"${args.section ? ` (${args.section})` : ''}` +
          `${statusError ? ' — the status could not be read' : ''}${b.truncated ? ' (cut)' : ''}. ` +
          `Summary (documents, epics, nodes, counts): ${ASSET_LIST_TOOL}.`,
        {
          projectSlug: scope.projectSlug,
          methodology,
          detail,
          ...(statusError !== undefined ? { statusError } : {}),
          truncated: b.truncated,
          ...notice,
        },
      );
    },
    gateDeps,
  );

  // ── R1: hammoc_methodology_story_catalog ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_METHODOLOGY_STORY_CATALOG_TOOL,
      grade: 'R1',
      title: "Read a BMad project's story catalog",
      description:
        "List a BMad project's story catalog — every story number the PRD (and the backlog's BS-* story files) " +
        'plans, with its epic, its index and, for BS stories, the title — numbered epics first, then BE-*, then ' +
        `BS, as the runner's story picker reads it. Capped at ${METHODOLOGY_TOOL_LIMITS.rows} rows.`,
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, 'reading a story catalog');
      if (!scope.ok) return scope.error;
      let catalog: StoryCatalogResult;
      try {
        catalog = await deps.buildStoryCatalog(scope.projectPath);
      } catch (err) {
        return mcpToolError(`Could not read project "${scope.projectSlug}"'s story catalog: ${statusErrorText(err)}`);
      }
      if (catalog.kind === 'not-bmad') {
        return mcpToolError(
          `Project "${scope.projectSlug}" is not a BMad project (no .bmad-core/core-config.yaml) — it has no story catalog. ` +
            `See which methodology it uses with ${HAMMOC_METHODOLOGY_STATUS_TOOL}.`,
        );
      }
      if (catalog.kind === 'config-unreadable') {
        return mcpToolError(
          `Could not read project "${scope.projectSlug}"'s .bmad-core/core-config.yaml (${catalog.reason}) — ` +
            'the story catalog is built from it. Fix the file and try again.',
        );
      }
      const cross = isCrossProject(caller?.projectSlug, scope.projectSlug);
      const b = new Bounder();
      const stories = catalog.kind === 'ok' ? catalog.stories : [];
      const rows = b.list(stories, (s) => compact({ storyNum: s.storyNum, epicNum: s.epicNum, storyIndex: s.storyIndex, title: b.text(s.title) }));
      return toolResult(
        catalog.kind === 'no-prd'
          ? `Project "${scope.projectSlug}" has no PRD content and no BS stories — the catalog is empty.`
          : `${rows.length} of ${stories.length} catalog stor${stories.length === 1 ? 'y' : 'ies'} of project "${scope.projectSlug}"${b.truncated ? ' (cut)' : ''}.`,
        {
          projectSlug: scope.projectSlug,
          stories: rows,
          total: stories.length,
          ...(catalog.kind === 'no-prd' ? { error: 'No PRD content was found (and no BS-* story files).' } : {}),
          truncated: b.truncated,
          ...(cross ? { notice: CROSS_PROJECT_NOTICE } : {}),
        },
      );
    },
    gateDeps,
  );

  // ── R1: hammoc_grovespec_review_evidence ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_GROVESPEC_REVIEW_EVIDENCE_TOOL,
      grade: 'R1',
      title: 'Read GroveSpec review evidence',
      description:
        "Read the code-review evidence of one GroveSpec node — or, on a GroveSpec 1.0 project, one work package — " +
        'as the dashboard shows it: the reviewed commit and whether it is still the target, the commits and files ' +
        'in scope (a work package: from its start commit, its members\' SPEC commits and the hotfixes aligned in that ' +
        'window), what changed since, the current HEAD and the last test run against both. Expected failures come ' +
        'back as `reason` (invalid-node, not-grovespec, no-record, no-start, no-reviewed-commit, not-canonical, ' +
        'not-found, not-ancestor, not-repo, shallow, git-unavailable, runtime-unavailable). Commit and file lists ' +
        `are capped at ${METHODOLOGY_TOOL_LIMITS.rows}.`,
      inputSchema: {
        nodeId: z
          .string()
          .describe(
            'GroveSpec node id (TASK-<n>); on a GroveSpec 1.0 project the work package id (WP-<n>) instead — as ' +
              'hammoc_methodology_status / hammoc_project_asset_list show it.',
          ),
        projectSlug: projectSlugArg,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, 'reading review evidence');
      if (!scope.ok) return scope.error;
      let evidence: GrovespecReviewEvidence;
      try {
        const methodology = await deps.resolveMethodology(scope.projectPath);
        evidence =
          methodology === 'grovespec'
            ? await deps.getReviewEvidence(scope.projectPath, args.nodeId)
            : { nodeId: args.nodeId, reason: 'not-grovespec', previousCycleSeal: false, head: null, test: null };
      } catch (err) {
        return mcpToolError(`Could not read ${args.nodeId}'s review evidence in project "${scope.projectSlug}": ${statusErrorText(err)}`);
      }
      const b = new Bounder();
      const bounded: Record<string, unknown> = {
        ...evidence,
        ...(evidence.target ? { target: { ...evidence.target, subject: b.text(evidence.target.subject) } } : {}),
        ...(evidence.scope
          ? {
              scope: {
                commits: b.list(evidence.scope.commits, (c) => ({ commit: c.commit, subject: b.text(c.subject) })),
                files: b.list(evidence.scope.files, (f) => f),
              },
            }
          : {}),
        ...(evidence.current ? { current: { ...evidence.current, changedFiles: b.list(evidence.current.changedFiles, (f) => f) } } : {}),
      };
      const cross = isCrossProject(caller?.projectSlug, scope.projectSlug);
      return toolResult(
        evidence.reason === null
          ? `Review evidence of ${args.nodeId} in project "${scope.projectSlug}"${b.truncated ? ' (cut)' : ''}.`
          : `${args.nodeId}'s reviewed target did not resolve in project "${scope.projectSlug}": ${evidence.reason}.`,
        { projectSlug: scope.projectSlug, ...bounded, truncated: b.truncated, ...(cross ? { notice: CROSS_PROJECT_NOTICE } : {}) },
      );
    },
    gateDeps,
  );

  // ── R1: hammoc_methodology_next_steps ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL,
      grade: 'R1',
      title: "List a methodology dashboard's next steps",
      description:
        "List what a project's methodology dashboard offers to launch right now, in screen order — BMad's " +
        'recommended steps and missing-document creation, the GroveSpec next-step skills, the WeaveDoc offers ' +
        'and open-item actions (conflict rulings, human-queue entries, changelog confirmation, question ' +
        'answers, gap dispositions, the legacy re-attest). Each action has its `id` (run it with ' +
        `${HAMMOC_METHODOLOGY_ACTION_RUN_TOOL}), the first message it sends (before snippet expansion), the ` +
        'status it sets first, and the arguments it needs with their allowed values. Also returns the phase ' +
        'and, on BMad, the stories parked in an unrecognized status.',
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, 'reading dashboard next steps');
      if (!scope.ok) return scope.error;
      let envelope: MethodologyStatusEnvelope;
      try {
        envelope = await readEnvelope(scope.projectPath);
      } catch (err) {
        return mcpToolError(`Could not read project "${scope.projectSlug}"'s methodology status: ${statusErrorText(err)}`);
      }
      const list = methodologyDashboardActions(envelope);
      const b = new Bounder();
      const actions = b.list(list.actions, (a) => actionRow(a, b));
      const cross = isCrossProject(caller?.projectSlug, scope.projectSlug);
      return toolResult(
        list.methodology === 'none'
          ? `Project "${scope.projectSlug}" uses no methodology — there is no dashboard to act on.`
          : `${list.actions.length} action(s) on project "${scope.projectSlug}"'s ${list.methodology} dashboard` +
              `${list.phase ? ` (phase ${list.phase})` : ''}${list.unavailable ? ` — ${list.unavailable}` : ''}${b.truncated ? ' (cut)' : ''}.`,
        {
          projectSlug: scope.projectSlug,
          methodology: list.methodology,
          phase: list.phase,
          actions,
          ...(list.blockedStories
            ? { blockedStories: b.list(list.blockedStories, (s) => compact({ ...s, title: b.text(s.title), status: b.text(s.status) })) }
            : {}),
          ...(list.unavailable ? { unavailable: list.unavailable } : {}),
          truncated: b.truncated,
          ...(cross ? { notice: CROSS_PROJECT_NOTICE } : {}),
        },
      );
    },
    gateDeps,
  );

  // ── R2 · launches a run: hammoc_methodology_action_run ──
  const argText = (what: string) => z.string().optional().describe(what);
  registerGradedTool(
    server,
    {
      name: HAMMOC_METHODOLOGY_ACTION_RUN_TOOL,
      grade: 'R2',
      title: 'Run a methodology dashboard action',
      description:
        "Run one action the project's methodology dashboard offers now — the same first message (and, for " +
        "BMad start-dev, the same In Progress status change) the dashboard sends — in a NEW conversation of that project. " +
        `Take the \`action\` id and its arguments from ${HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL}; an id the dashboard ` +
        'does not offer now is refused with the current ids. Judgment arguments (`ruling`, `candidateSource`, ' +
        "`mode`, `disposition`, `text`) carry ONLY what the person said in this conversation — if you do not " +
        'know their judgment, ask them; never pick one yourself. Returns at once; when the new conversation ' +
        'finishes, a completion report with its last reply arrives in THIS conversation as a new turn — end ' +
        "your turn after calling (`wait: false` = no report). Like hammoc_session_start, the conversation works at this " +
        `conversation's run level and its approval and question cards are answered by a person. ${NEW_CONVERSATION_MODEL_NOTE}`,
      inputSchema: {
        action: z.string().describe(`Action id as ${HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL} lists it.`),
        ruling: argText('WeaveDoc conflict ruling the person gave (keep, adopt, sameFact, split, rejectAll).'),
        candidateSource: argText(
          `Winning candidate as ${HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL} lists it (its material id, or <id>#<n> when one material supplies several) — with adopt / sameFact only.`,
        ),
        mode: argText('WeaveDoc changelog confirmation the person chose (itemized, blanket).'),
        disposition: argText('WeaveDoc gap disposition the person chose (fill, accept).'),
        text: argText("The person's answer to a WeaveDoc question, in their words."),
        projectSlug: z
          .string()
          .optional()
          .describe("Project whose dashboard this is (default: the calling session's project). See hammoc_project_list."),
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
      target: (input, caller) => {
        const slug = input.projectSlug ?? caller?.projectSlug;
        return slug ? { projectSlugs: [slug] } : {};
      },
      launchesRun: true,
    },
    async (args, caller, _extra, launch) => {
      // The gate took the run level before judging (launchesRun) — it is always here.
      if (!launch) return mcpToolError('Internal: the run level of this launch was not taken.');
      const scope = await resolveTargetProject(caller, deps, args.projectSlug, 'a methodology dashboard action');
      if (!scope.ok) return scope.error;
      // RU-05 #10: the run records the canonical slug (hammoc_board_card_action's rule).
      const launchSlug =
        args.projectSlug !== undefined ? scope.projectSlug : ((await deps.canonicalProjectSlug(scope.projectSlug)) ?? scope.projectSlug);

      // Always a fresh read (SM 결정 8): an id whose target moved on since the list is refused.
      let envelope: MethodologyStatusEnvelope;
      try {
        envelope = await readEnvelope(scope.projectPath);
      } catch (err) {
        return mcpToolError(`Nothing was started: could not read project "${scope.projectSlug}"'s methodology status (${statusErrorText(err)}).`);
      }
      const actionArgs: MethodologyActionArgs = {};
      for (const name of METHODOLOGY_ACTION_ARG_NAMES) {
        if (args[name] !== undefined) actionArgs[name] = args[name];
      }
      const plan = methodologyDashboardActionPlan(envelope, args.action, actionArgs);
      if (!plan.ok) {
        if (plan.reason === 'unknown-action') {
          const ids = methodologyDashboardActions(envelope).actions.map((a) => a.id);
          const shown = ids.slice(0, METHODOLOGY_TOOL_LIMITS.refusalIds);
          return mcpToolError(
            `Nothing was started: ${plan.error} ` +
              (ids.length === 0
                ? `Project "${scope.projectSlug}"'s dashboard offers no action now.`
                : `Actions it offers now: ${shown.join(', ')}${ids.length > shown.length ? `, … (${ids.length} in all)` : ''}. ` +
                  `See ${HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL} for their arguments.`),
          );
        }
        return mcpToolError(`Nothing was started: ${plan.error} See ${HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL} for the action's arguments.`);
      }

      // Everything that can refuse comes before the status change.
      const prepared = await prepareConversationStart(caller, deps, launchSlug, { engine: args.engine, wait: args.wait, callerEnvelope: launch.callerEnvelope, byPerson: launch.byPerson });
      if (!prepared.ok) return prepared.error;
      const messages: string[] = [];
      try {
        // The screen's chat:send expansion, against the target project — one run, in order.
        for (const message of plan.messages) messages.push(...(await deps.resolveSnippet(message, scope.projectPath)));
      } catch (err) {
        return mcpToolError(
          `Nothing was changed or started: "${plan.messages.join(' / ')}" could not be expanded (${err instanceof Error ? err.message : String(err)}).`,
        );
      }

      // SR-B v2 #17: the status change, the launch and the undo all land before a move starts.
      const release = beginProjectWrite(scope);
      if (!release) return projectRelocatingError(scope.projectSlug, 'nothing was changed or started');
      let statusChange: { storyId: string; from: string; to: string; ok: boolean; error?: string } | undefined;
      let run: Awaited<ReturnType<typeof launchConversationRun>>;
      let undo = '';
      try {
        // The dashboard sends even when the status change fails (SM 결정 3) — the tool does too,
        // and says so in its result.
        if (plan.statusChange) {
          const { storyId, from, to } = plan.statusChange;
          try {
            // SR-B v2 #18: compare-and-set on the status the plan was judged on (the dashboard's
            // expectedStatus) — a second start or a screen that moved the story meanwhile wins.
            await deps.updateStoryStatus(scope.projectPath, storyId, to, from);
            statusChange = { storyId, from, to, ok: true };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if ((err as NodeJS.ErrnoException | undefined)?.code === 'STORY_STATUS_CONFLICT') {
              // The dashboard's conflict: nothing starts (its target moved on since it was judged).
              return mcpToolError(
                `Nothing was started: ${storyId} moved off "${from}" since this action was judged (${message}). ` +
                  `See ${HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL} for what the dashboard offers now.`,
              );
            }
            statusChange = { storyId, from, to, ok: false, error: message };
          }
        }

        const label = `methodology-${plan.action.kind}`;
        run = await launchConversationRun(caller, deps, prepared.plan, launchSlug, messages, launch.runLevel, label);
        if (!run.ok && statusChange?.ok) {
          try {
            // RU-05.4 #8 / SR-B v2 #18: undo only this tool's own change, in one compare-and-set —
            // a status a person or another conversation set meanwhile is theirs.
            await deps.updateStoryStatus(scope.projectPath, statusChange.storyId, statusChange.from, statusChange.to);
            undo = ` Its status change was undone (${statusChange.storyId} back to "${statusChange.from}").`;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            undo =
              code === 'STORY_STATUS_CONFLICT' || code === 'STORY_NOT_FOUND'
                ? ` Its status change was NOT undone — ${statusChange.storyId} changed since this call set "${statusChange.to}" ` +
                  `(${message}), so it was left as it is; check it with ${HAMMOC_BOARD_STORY_STATUS_TOOL} if needed.`
                : ` Its status change could NOT be undone — ${statusChange.storyId} stays "${statusChange.to}" ` +
                  `(${message}); set it back with ${HAMMOC_BOARD_STORY_STATUS_TOOL}.`;
          }
        }
      } finally {
        release();
      }
      if (!run.ok) return mcpToolError(`${run.error.content[0].text}${undo}`);
      const { row, head, tail, payload, logDetail } = run.started;
      log.info(
        `MCP methodology_action_run: action=${plan.action.id}, instanceId="${row.instanceId}", project="${launchSlug}", ` +
          `engine=${prepared.plan.engine}, state=${row.state}` +
          `${statusChange ? `, status ${statusChange.storyId} → ${statusChange.to} ${statusChange.ok ? 'ok' : 'FAILED'}` : ''}` +
          logDetail,
      );
      const statusNote = statusChange
        ? statusChange.ok
          ? ` ${statusChange.storyId} moved from "${statusChange.from}" to "${statusChange.to}".`
          : ` Setting ${statusChange.storyId} to "${statusChange.to}" FAILED (${statusChange.error}) — the conversation was started anyway, as the dashboard does; fix it with ${HAMMOC_BOARD_STORY_STATUS_TOOL} if needed.`
        : '';
      return toolResult(`${plan.action.id}: ${head}${statusNote}${tail}`, {
        ...payload,
        action: plan.action.id,
        ...(statusChange ? { statusChange } : {}),
      });
    },
    gateDeps,
  );
}
