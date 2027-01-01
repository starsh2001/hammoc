/**
 * Dashboard Service
 * Aggregates per-project status for the dashboard overview.
 * [Source: Story 20.1 - Task 2]
 */

import type {
  DashboardProjectStatus,
  DashboardStatusResponse,
} from '@hammoc/shared';
import { ptyService } from './ptyService.js';
import { projectService } from './projectService.js';
import {
  getActiveSessionCountsByProject,
  getPendingInteractionCountsByProject,
  getPendingQuestionCountsByProject,
} from '../handlers/websocket.js';
import { sharedScriptRunnerRegistry } from './scriptRunner/scriptRunnerRegistry.js';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';
import { markRequestStage, timeRequestStage } from '../utils/requestTiming.js';

const NO_UNREAD = { unread: 0, unreadError: 0 } as const;

/**
 * A project's unread marks (`.hammoc/unread-sessions.json`) and, of those, the conversations whose
 * last unseen turn ended in an error or timed out (Story 66.6 — the details sidecar's outcome). The
 * sidecar is read only when something is unread, and only marked ids count: mark-all-read leaves
 * the details behind. A missing or unreadable file counts as zero (the badge is best-effort).
 */
function readUnreadCounts(originalPath: string): Promise<{ unread: number; unreadError: number }> {
  return projectService.readUnreadSessions(originalPath)
    .then(async (ids) => {
      if (ids.length === 0) return NO_UNREAD;
      const details = await projectService.readUnreadDetails(originalPath);
      let unreadError = 0;
      for (const id of ids) {
        const outcome = details[id]?.outcome;
        if (outcome === 'error' || outcome === 'timeout') unreadError++;
      }
      return { unread: ids.length, unreadError };
    })
    .catch(() => NO_UNREAD);
}

/**
 * The project card's runner axis: every runner INSTANCE (children included) counted by its
 * own state — running, paused, error-paused. An awaiting-children parent is not counted:
 * its body is done and its children are counted on their own. Each field is emitted only
 * when > 0. The in-memory list is sufficient: the boot restore loads every project's
 * instances (disk-only ones restore stopped, never running).
 */
function runnerStatusFields(projectSlug: string): Pick<DashboardProjectStatus, 'runnerRunningCount' | 'runnerPausedCount' | 'runnerErrorPausedCount'> {
  let running = 0;
  let paused = 0;
  let errorPaused = 0;
  for (const d of sharedScriptRunnerRegistry.list(projectSlug)) {
    if (d.state === 'running') running++;
    else if (d.state === 'paused') paused++;
    else if (d.state === 'error-paused') errorPaused++;
  }
  return {
    ...(running > 0 && { runnerRunningCount: running }),
    ...(paused > 0 && { runnerPausedCount: paused }),
    ...(errorPaused > 0 && { runnerErrorPausedCount: errorPaused }),
  };
}

/**
 * Instance TREES with ANY running/awaiting-children member, each as its root (Story 64.4 — a confirmation card lists them): the root's
 * id and display name (a member's when the root is not in memory).
 */
export function runningRunnerTrees(projectSlug: string): Array<{ instanceId: string; displayName: string }> {
  const all = sharedScriptRunnerRegistry.list(projectSlug);
  const roots = new Map<string, string>();
  for (const d of all) {
    if (d.state !== 'running' && d.state !== 'awaiting-children') continue;
    const rootId = d.rootInstanceId ?? d.instanceId;
    if (!roots.has(rootId)) roots.set(rootId, all.find((r) => r.instanceId === rootId)?.displayName ?? d.displayName);
  }
  return [...roots].map(([instanceId, displayName]) => ({ instanceId, displayName }));
}

class DashboardService {
  private statusCache: { data: DashboardStatusResponse; timestamp: number } | null = null;
  private static readonly CACHE_TTL_MS = 5000;
  /** Bumped by every change to what getStatus counts — a read only caches what it read under one generation. */
  private generation = 0;

  /**
   * Something getStatus counts changed (a project created, deleted or moved, a row's counts).
   * Screens re-read right after the change's broadcast and take the answer as the state after
   * their request (RU-09.1.2 verify11 new-A), so this runs before that broadcast goes out.
   */
  invalidate(): void {
    this.generation++;
    this.statusCache = null;
  }

  /**
   * Aggregate status across all registered projects — cached for 5s while nothing changes
   * (`invalidate` drops it). Uses in-memory active session counts — no per-project file I/O
   * for session listing.
   */
  async getStatus(): Promise<DashboardStatusResponse> {
    const now = Date.now();
    if (this.statusCache && now - this.statusCache.timestamp < DashboardService.CACHE_TTL_MS) {
      return this.statusCache.data;
    }
    const generation = this.generation;

    // Story 60.1: the representative's residence is not a project the owner lists.
    const projects = (await timeRequestStage('cards.scan', () => projectService.scanProjects())).filter((p) => !p.isRepresentativeResidence);
    const activeCounts = getActiveSessionCountsByProject();
    const pendingQuestionCounts = getPendingQuestionCountsByProject();
    const pendingInteractionCounts = getPendingInteractionCountsByProject();

    // Unread marks live in each project's sidecar file. Read by the scan's own
    // originalPath: going by slug re-read and re-parsed every project's sessions
    // index (megabytes) just to learn that path again.
    const unreadCounts = await timeRequestStage('cards.unread', () => Promise.all(
      projects.map((project) => readUnreadCounts(project.originalPath))
    ), projects.length);

    const rowsStarted = performance.now();
    const statuses: DashboardProjectStatus[] = projects.map((project, i) => {
      const slug = project.projectSlug;
      // The count maps are keyed by the case-folded slug (Windows drive-letter
      // casing can differ between the registered slug and a live stream's slug).
      const pqCount = pendingQuestionCounts.get(projectSlugKey(slug)) ?? 0;
      const piCount = pendingInteractionCounts.get(projectSlugKey(slug)) ?? 0;
      const { unread, unreadError } = unreadCounts[i];
      return {
        projectSlug: slug,
        activeSessionCount: activeCounts.get(projectSlugKey(slug)) ?? 0,
        totalSessionCount: project.sessionCount,
        terminalCount: ptyService.getSessionsByProject(slug).length,
        ...(pqCount > 0 && { pendingQuestionCount: pqCount }),
        ...(piCount > 0 && { pendingInteractionCount: piCount }),
        ...(unread > 0 && { unreadSessionCount: unread }),
        ...(unreadError > 0 && { unreadErrorCount: unreadError }),
        ...runnerStatusFields(slug),
      };
    });
    markRequestStage('cards.runner', performance.now() - rowsStarted);

    const response = { projects: statuses };
    // A change during this read may be missing from it: answer this request, keep nothing.
    if (generation === this.generation) this.statusCache = { data: response, timestamp: now };
    return response;
  }

  /**
   * Get status for a single project (used for status change events).
   * Uses in-memory lookup — no listSessionsBySlug I/O.
   */
  async getProjectStatus(projectSlug: string): Promise<DashboardProjectStatus> {
    // One sessions-index read answers the existence check, the count and the path —
    // this runs on every status-change event, and each read parses the project's
    // whole index (it used to happen three times per event).
    const project = await projectService.resolveProjectInfo(projectSlug);
    // Not logged here: the only caller (the debounced dashboard broadcast) treats a
    // removed project as a normal "nothing to send" outcome and owns the logging.
    if (!project) {
      throw Object.assign(new Error(`Project not found: ${projectSlug}`), { code: 'PROJECT_NOT_FOUND' });
    }

    const activeCount = getActiveSessionCountsByProject().get(projectSlugKey(projectSlug)) ?? 0;
    const pqCount = getPendingQuestionCountsByProject().get(projectSlugKey(projectSlug)) ?? 0;
    const piCount = getPendingInteractionCountsByProject().get(projectSlugKey(projectSlug)) ?? 0;
    const terminalCount = ptyService.getSessionsByProject(projectSlug).length;
    const totalSessionCount = project.sessionCount;
    const { unread, unreadError } = await readUnreadCounts(project.originalPath);

    return {
      projectSlug,
      activeSessionCount: activeCount,
      totalSessionCount,
      terminalCount,
      ...(pqCount > 0 && { pendingQuestionCount: pqCount }),
      ...(piCount > 0 && { pendingInteractionCount: piCount }),
      ...(unread > 0 && { unreadSessionCount: unread }),
      ...(unreadError > 0 && { unreadErrorCount: unreadError }),
      ...runnerStatusFields(projectSlug),
    };
  }
}

export const dashboardService = new DashboardService();
