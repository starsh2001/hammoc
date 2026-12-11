/**
 * Story BS-35 (AC25): Hammoc MCP project relocation — the eighth domain registrar,
 * kept in its own file (the 58.2 project_ask precedent) so the project registrar's
 * three-tool catalog assertion stays untouched. One tool:
 *
 *   · hammoc_project_relocate (side-effect) — move a registered project to a new
 *        folder with its Claude Code / Codex / Hammoc records, or undo such a move.
 *        Dry run by default; `apply: true` runs the same service path as the UI
 *        (pre-checks → window → tool → cleanup) and waits for it, bounded like
 *        hammoc_project_ask; `relocationId` reads a run's state; `undoJournalId`
 *        reverts a move.
 *
 * The calling session's own project can never be moved from that session: the call
 * itself is a running turn there, which the relocation refuses (AC7).
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RelocationBlocker, RelocationPlanView, RelocationRejection, RelocationRejectionDetails } from '@hammoc/shared';
import { mcpToolError, toolResult } from '../utils/mcpToolPolicy.js';
import { getProjectRelocationService, type ProjectRelocationService } from './projectRelocationService.js';
import { HAMMOC_PROJECT_LIST_TOOL } from './hammocMcpProjectTools.js';

export const HAMMOC_PROJECT_RELOCATE_TOOL = 'hammoc_project_relocate';

/**
 * Same upper bound as hammoc_project_ask (PROJECT_ASK_LIMITS.timeoutMs — stays under the
 * calling turn's inactivity timer). Restated, not imported: the registrars sit in an
 * import cycle with the MCP service, and a top-level read of another registrar's
 * constant would see it undefined.
 */
export const PROJECT_RELOCATE_WAIT_MS = 240_000;

export interface ProjectRelocateToolDeps {
  service(): Promise<Pick<ProjectRelocationService, 'plan' | 'apply' | 'undo' | 'status' | 'waitFor'>>;
  waitMs: number;
}

function defaultDeps(): ProjectRelocateToolDeps {
  return { service: () => getProjectRelocationService(), waitMs: PROJECT_RELOCATE_WAIT_MS };
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[u]}`;
}

const BLOCKER_TEXT: Record<RelocationBlocker['reason'], string> = {
  'active-turns':
    'turns are running in this project (including permission waits) — let them finish or stop them; a call from a session of this ' +
    "project is one of them, so move it from another project's session, or a person uses Move location… in the project card's ⋮ menu after that turn ends",
  'chain-items': 'queued chain items wait in this project — let them run or clear the queue',
  'terminals': 'terminals are open in this project — close them',
  'runner-instances': 'script-runner instances are running or waiting for children — pause or stop them',
  'background-tasks': 'background tasks of this project\'s sessions are still alive — stop them from the session\'s background-task bar',
  'backup-running': 'a backup or restore is running — wait for it to finish',
  'relocation-running': 'another relocation is running — wait for it to finish',
  'unfinished-relocation': 'an earlier relocation of this project did not finish — undo it first',
  'disk-space': 'the home volume lacks room for the undo backup — free some space',
  'tool-blocked': 'the relocation tool refuses this move — the code and message say why; fix that and run the dry run again',
};

/**
 * Why each refusal happened and what to do next (Story 64.1 AC 7). The service only returns the
 * code — the REST dialog words it itself — so the next step for a tool caller is added here.
 * Built at call time: HAMMOC_PROJECT_LIST_TOOL comes from another registrar (import cycle).
 */
const rejectionText = (): Record<RelocationRejection, string> => ({
  'invalid-path': 'the destination breaks a path rule (code below) — give an absolute path whose parent folder exists and which does not exist yet',
  'self-protected':
    "the move would carry, enter or leave a folder of Hammoc's own server or data (path below), which Hammoc cannot do while it runs from there — it cannot be moved from Hammoc; tell the person",
  blocked: 'something in this project must finish first (listed below, each with what to do) — clear it and try again',
  'confirmation-required': 'a recent outside write needs confirming (below)',
  'plan-failed': 'the relocation tool could not plan the move (code below) — fix the cause it names and run the dry run again',
  'not-found': `no such project or move journal — find slugs with ${HAMMOC_PROJECT_LIST_TOOL}; a journal id comes from a successful move`,
  'not-undoable':
    'that move has nothing left to undo, or its undo backup was deleted — the project stays where it is; to put it back, make a new move to the old folder',
});

function describeBlocker(b: RelocationBlocker): string {
  const parts = [`- ${b.reason}`];
  if (b.count !== undefined) parts.push(`(${b.count})`);
  parts.push(`— ${BLOCKER_TEXT[b.reason]}`);
  if (b.code) parts.push(`[${b.code}] ${b.message ?? ''}`.trim());
  if (b.journalId) parts.push(`journal ${b.journalId}`);
  if (b.requiredBytes !== undefined) parts.push(`needs ${formatBytes(b.requiredBytes)}, ${formatBytes(b.availableBytes ?? 0)} free`);
  return parts.join(' ');
}

function describeRejection(rejected: string, details?: RelocationRejectionDetails): string {
  const why: string | undefined = rejectionText()[rejected as RelocationRejection];
  const lines = [`Refused: ${rejected}${why ? ` — ${why}` : ''}.`];
  if (details?.code) lines.push(`code: ${details.code}${details.message ? ` — ${details.message}` : ''}`);
  if (details?.path) lines.push(`protected path inside the project folder: ${details.path} (Hammoc's own server or data)`);
  for (const b of details?.blockers ?? []) lines.push(describeBlocker(b));
  if (rejected === 'confirmation-required') {
    lines.push('A session of this project was written in the last minutes outside Hammoc (another terminal or the Codex app). Close it, or pass confirmRecentWrites: true.');
  }
  return lines.join('\n');
}

function describePlan(view: RelocationPlanView): string {
  const lines = [
    `Dry run — nothing changed. ${view.fromPath} → ${view.toPath}`,
    `slug: ${view.fromSlug} → ${view.toSlug}${view.merge ? ' (merged into an existing project folder)' : ''}`,
    `undo backup: about ${formatBytes(view.backupBytes)}`,
  ];
  for (const p of view.providers) {
    lines.push(`${p.provider}: ${p.files} change(s), ${p.replacements} replacement(s)${p.summary ? ` — ${p.summary}` : ''}`);
  }
  for (const n of view.notes) lines.push(`${n.level}: [${n.code}] ${n.message}`);
  if (view.residentEngines > 0) {
    lines.push(`Applying shuts down ${view.residentEngines} idle engine(s) of this project${view.residentEnginesEndBackgroundWork ? ' — "keep background processes" is off, so their processes end too' : ''}.`);
  }
  if (view.blockers.length > 0) {
    lines.push('Cannot apply yet:');
    for (const b of view.blockers) lines.push(describeBlocker(b));
  } else if (view.needsConfirmation) {
    lines.push('Applying needs confirmRecentWrites: true (a session was written in the last minutes outside Hammoc).');
  } else {
    lines.push('Ready: call again with apply: true.');
  }
  return lines.join('\n');
}

type RunRecord = NonNullable<Awaited<ReturnType<ProjectRelocationService['status']>>>;

function describeRun(run: RunRecord) {
  if (run.status === 'running') {
    return toolResult(
      `The ${run.kind === 'undo' ? 'undo' : 'move'} is still running (it continues in the background). Check again with relocationId.`,
      { inProgress: true, relocationId: run.relocationId },
    );
  }
  if (run.status === 'succeeded' && run.result) {
    const r = run.result;
    return toolResult(
      `${run.kind === 'undo' ? 'Undone' : 'Moved'}: ${r.fromPath} → ${r.toPath}. The project's slug is now ${r.toSlug}. Undo with undoJournalId: ${r.journalId}.`,
      {
        relocationId: r.relocationId,
        toSlug: r.toSlug,
        toPath: r.toPath,
        journalId: r.journalId,
        backupBytes: r.backupBytes,
        warnings: r.warnings,
      },
    );
  }
  const f = run.failure;
  return mcpToolError(
    `The ${run.kind === 'undo' ? 'undo' : 'move'} failed [${f?.code ?? 'UNKNOWN'}]: ${f?.message ?? ''}` +
      (f?.rollbackIncomplete
        ? `\nThe rollback was incomplete — retry the undo with undoJournalId: ${f.journalId}.`
        : '\nEverything was rolled back.'),
  );
}

export function registerProjectRelocateTools(server: McpServer, deps: ProjectRelocateToolDeps = defaultDeps()): void {
  server.registerTool(
    HAMMOC_PROJECT_RELOCATE_TOOL,
    {
      title: 'Move a Hammoc project to another folder',
      description:
        'Move (or rename) a registered project\'s folder together with every record that points at it — ' +
        'Claude Code and Codex session histories, Hammoc runner/schedule records, absolute paths in the ' +
        'project\'s agent config, git worktree links — as one journaled, undoable operation. ' +
        'Without `apply` it is a dry run: per-tool change counts, notes, the undo-backup size and anything ' +
        'blocking the move. `apply: true` performs it and waits for the result (at most ' +
        `${PROJECT_RELOCATE_WAIT_MS / 1000} s; a longer move keeps running and returns \`inProgress\` + ` +
        '`relocationId` — call again with `relocationId` for its state). `undoJournalId` reverts a move. ' +
        'The calling session\'s own project cannot be moved from that session: this call is a running turn ' +
        `there, and a project with a running turn is refused. Find slugs with ${HAMMOC_PROJECT_LIST_TOOL}; ` +
        'the project gets a new slug after the move.',
      inputSchema: {
        projectSlug: z.string().min(1).describe(`Slug of the project to move (see ${HAMMOC_PROJECT_LIST_TOOL}).`),
        to: z.string().optional().describe('New absolute folder path (its parent must exist, the folder itself must not).'),
        apply: z.boolean().optional().describe('true = perform the move; omitted/false = dry run only.'),
        confirmRecentWrites: z
          .boolean()
          .optional()
          .describe('Proceed although a session of the project was written in the last minutes outside Hammoc.'),
        undoJournalId: z.string().optional().describe('Undo the move with this journal id (returned by a successful move).'),
        relocationId: z.string().optional().describe('Report the state or result of a move started earlier.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args: { projectSlug: string; to?: string; apply?: boolean; confirmRecentWrites?: boolean; undoJournalId?: string; relocationId?: string }) => {
      // The cap covers the whole call — the pre-response stages (lock wait, quiesce,
      // re-plan) included — so it stays under the caller's inactivity timer.
      const deadline = Date.now() + deps.waitMs;
      const remaining = () => Math.max(0, deadline - Date.now());
      const service = await deps.service();

      if (args.relocationId) {
        const run = service.status(args.relocationId);
        if (!run) {
          return mcpToolError(
            `No relocation "${args.relocationId}" is known to this server (only recent runs are kept, and not across a restart) — ` +
              `check where the project is now with ${HAMMOC_PROJECT_LIST_TOOL} (a finished move shows the new path); undo a move with the undoJournalId it returned.`,
          );
        }
        return describeRun(run);
      }

      if (args.undoJournalId) {
        const started = await service.undo(args.undoJournalId);
        if (!started.started || !started.relocationId) return mcpToolError(describeRejection(started.rejected ?? 'refused', started.details));
        const run = await service.waitFor(started.relocationId, remaining());
        return run ? describeRun(run) : toolResult('The undo started.', { inProgress: true, relocationId: started.relocationId });
      }

      if (!args.to) return mcpToolError('`to` (the new absolute folder path) is required for a move or a dry run.');

      if (args.apply !== true) {
        const planned = await service.plan(args.projectSlug, args.to);
        if (!planned.plan) return mcpToolError(describeRejection(planned.rejected ?? 'refused', planned.details));
        return toolResult(describePlan(planned.plan), {
          canApply: planned.plan.canApply,
          needsConfirmation: planned.plan.needsConfirmation,
          toSlug: planned.plan.toSlug,
          backupBytes: planned.plan.backupBytes,
          blockers: planned.plan.blockers,
        });
      }

      const started = await service.apply(args.projectSlug, {
        to: args.to,
        ...(args.confirmRecentWrites !== undefined ? { confirmRecentWrites: args.confirmRecentWrites } : {}),
      });
      if (!started.started || !started.relocationId) return mcpToolError(describeRejection(started.rejected ?? 'refused', started.details));
      const run = await service.waitFor(started.relocationId, remaining());
      return run ? describeRun(run) : toolResult('The move started.', { inProgress: true, relocationId: started.relocationId });
    },
  );
}
