/**
 * Script-runner product wiring (Story 54.1) — the server's side of the
 * runner, kept OUTSIDE services/scriptRunner/ (the runnerOwnerSurface
 * precedent): this module imports the runner; the runner never knows it.
 *
 *  · boot restore (AC1): lock preregistration BEFORE the server accepts
 *    input, instance loading after listen without blocking the boot;
 *  · restore-failure query (AC3): the failures + the sessions each holds —
 *    the material the hub's failure row (54.3) renders;
 *  · product runner options (AC4, SM Decision 5): the provider read point,
 *    the load-target check and (Story 54.2) the saved-script resolver,
 *    registered as the shared registry's defaults so no product path can
 *    build a runner without them.
 *
 * Enumeration unit = the project directories under the runner root (SM
 * Decision 1): a project with nothing to restore has no directory, and a
 * home without the root costs one existence check.
 */
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { getActiveStreamMetaByProject } from '../handlers/websocket.js';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';
import { createLogger } from '../utils/logger.js';
import { projectService } from './projectService.js';
import { notificationService } from './notificationService.js';
import { resolveScriptSource } from './scriptAssetService.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './scriptRunner/errors.js';
import { getScriptRunnerRoot } from './scriptRunner/paths.js';
import {
  sharedScriptRunnerRegistry,
  type RestoreFailureView,
  type ScriptRunnerRegistry,
} from './scriptRunner/scriptRunnerRegistry.js';
import { sharedSessionOwnershipLedger, type SessionOwnershipLedger } from './scriptRunner/sessionOwnership.js';
import { sessionService } from './sessionService.js';

const log = createLogger('scriptRunnerWiring');

/** Project slugs with a runner directory; [] when the root does not exist. */
function runnerProjects(): string[] {
  const root = getScriptRunnerRoot();
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

/** Project roots of runner projects (Story 54.2, SM Decision 3) — resolved
 * ahead of time because the runner's resolver is synchronous. Keyed by
 * projectSlugKey like the registry and the trace store (RU-15.1 v2 #7): a
 * case variant of a Windows slug is the same project, and a raw key let a
 * move's forget miss it and keep handing out the pre-move root. */
const runnerProjectRoots = new Map<string, string>();

/**
 * Resolve and cache the project's root for the saved-script resolver. Every
 * product path that builds a runner awaits this first: the boot load below
 * and the hub's instance creation (54.3). Never rejects — a failure is not
 * cached and leaves run(name) to fail as UNKNOWN_SCRIPT_NAME.
 */
export async function ensureRunnerProjectRoot(projectSlug: string): Promise<string | undefined> {
  const cached = runnerProjectRoots.get(projectSlugKey(projectSlug));
  if (cached !== undefined) return cached;
  try {
    const root = await projectService.resolveOriginalPath(projectSlug);
    runnerProjectRoots.set(projectSlugKey(projectSlug), root);
    return root;
  } catch (err) {
    log.warn(`project root for ${projectSlug} unresolved — saved-script calls will fail: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/** Story BS-35: forget a project's cached root (its folder moved). */
export function forgetRunnerProjectRoot(projectSlug: string): void {
  runnerProjectRoots.delete(projectSlugKey(projectSlug));
}

/**
 * Story BS-35 (AC14): load ONE project's runners the way the boot does — lock
 * preregistration, project root, instance restore, then the post-restore hook (the
 * hub's list broadcast) — but in one go, for a project whose records just moved to
 * this slug while the server was running. A project with no runner folder is a
 * no-op apart from the hook. Never throws.
 */
export async function reloadRunnerProject(
  projectSlug: string,
  registry: ScriptRunnerRegistry = sharedScriptRunnerRegistry,
  onProjectRestored?: (projectSlug: string) => void,
): Promise<void> {
  try {
    if (existsSync(path.join(getScriptRunnerRoot(), projectSlug))) {
      const lockFailures = registry.preregisterLocks(projectSlug);
      if (lockFailures.length > 0) {
        log.warn(`runner lock preregistration for ${projectSlug}: ${lockFailures.map((f) => `${f.instanceId}: ${f.reason}`).join('; ')}`);
      }
      await ensureRunnerProjectRoot(projectSlug);
      registry.restore(projectSlug);
      const failures = registry.restoreFailures(projectSlug);
      if (failures.length > 0) {
        log.warn(`runner reload for ${projectSlug}: ${failures.length} instance(s) not restored — ${failures.map((f) => f.instanceId).join(', ')}`);
      }
    }
  } catch (err) {
    log.warn(`runner reload failed for ${projectSlug}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    onProjectRestored?.(projectSlug);
  } catch (err) {
    log.warn(`post-reload hook failed for ${projectSlug}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Boot step ⑴ — SYNCHRONOUS, before listen (AC1): re-register every
 * project's persisted session locks so no input can reach a stopped
 * instance's session in the restart window. Failures are isolated per
 * project.
 */
export function preregisterRunnerLocks(registry: ScriptRunnerRegistry = sharedScriptRunnerRegistry): void {
  let projects: string[];
  try {
    projects = runnerProjects();
  } catch (err) {
    log.warn(`runner lock preregistration skipped: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const projectSlug of projects) {
    try {
      const failures = registry.preregisterLocks(projectSlug);
      if (failures.length > 0) {
        log.warn(`runner lock preregistration for ${projectSlug}: ${failures.map((f) => `${f.instanceId}: ${f.reason}`).join('; ')}`);
      }
    } catch (err) {
      log.warn(`runner lock preregistration failed for ${projectSlug}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Boot step ⑵ — after listen, fire-and-forget: load every project's instance
 * list, yielding the event loop between projects. Never rejects.
 * `onProjectRestored` (Story 54.3) runs after each project's load — the hub's
 * list broadcast and retention pass (a restore writes no state, so the state
 * chokepoint does not announce it); its failure is logged, never thrown.
 */
export async function restoreRunnerInstances(
  registry: ScriptRunnerRegistry = sharedScriptRunnerRegistry,
  onProjectRestored?: (projectSlug: string) => void,
  notifyRestoreFailed: (input: { projectSlug: string; count: number }) => Promise<void> = (input) =>
    notificationService.notifyRunnerRestoreFailed(input),
): Promise<void> {
  let projects: string[];
  try {
    projects = runnerProjects();
  } catch (err) {
    log.warn(`runner instance restore skipped: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const projectSlug of projects) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Before the restore (54.2): a restored instance's run(name) resolves
    // against this root. A failure still restores — locks and the list do
    // not need it.
    await ensureRunnerProjectRoot(projectSlug);
    try {
      registry.restore(projectSlug);
      const failures = registry.restoreFailures(projectSlug);
      if (failures.length > 0) {
        log.warn(`runner restore for ${projectSlug}: ${failures.length} instance(s) not restored — ${failures.map((f) => f.instanceId).join(', ')}`);
      }
      // RU-13.3 v2 #27 (notification matrix N-28): a run left unrestored stays stopped
      // until a person releases it — tell them, once per project per restart. (The
      // '(session-locks)' row is the lock table, not a run.) Only runs a person still has
      // locks to release count (RU-14.2 v2 #9) — the notice points at the hub panel,
      // which shows exactly those.
      const runs = registry.pendingRestoreFailures(projectSlug).filter((f) => f.instanceId !== '(session-locks)').length;
      if (runs > 0) {
        void notifyRestoreFailed({ projectSlug, count: runs }).catch((err) =>
          log.warn(`restore-failure notice failed for ${projectSlug}: ${err instanceof Error ? err.message : String(err)}`),
        );
      }
    } catch (err) {
      log.warn(`runner restore failed for ${projectSlug}: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      onProjectRestored?.(projectSlug);
    } catch (err) {
      log.warn(`post-restore hook failed for ${projectSlug}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export type { RestoreFailureView };

/** The project's restore failures a person can still act on, with the
 * sessions each one's release would free (AC3, RU-14.2 v2 #9 — the
 * registry's one judgment). */
export function listRestoreFailures(
  projectSlug: string,
  registry: ScriptRunnerRegistry = sharedScriptRunnerRegistry,
  ledger: SessionOwnershipLedger = sharedSessionOwnershipLedger,
): RestoreFailureView[] {
  return registry.pendingRestoreFailures(projectSlug, ledger);
}

export interface LoadTargetDeps {
  sessionFileExists(projectSlug: string, sessionId: string): boolean;
  /** Running streams of the project (a first turn's session has no file yet). */
  activeStreamSessionIds(projectSlug: string): string[];
  /** Another project holding the session — only for the refusal message. */
  otherProjectOf(projectSlug: string, sessionId: string): string | undefined;
  /** Membership signal for sessions with no Claude JSONL in the project dir
   * (Story 55.3): a codex session's rollout lives OUTSIDE the project
   * (`~/.codex/sessions/…`), so its project membership is the project's
   * sessions-index entry — the same record the provider read point answers
   * from. Optional: absent (test deps) = the pre-55.3 sync judgment. */
  sessionIndexEntryExists?(projectSlug: string, sessionId: string): Promise<boolean> | boolean;
}

const productLoadTargetDeps: LoadTargetDeps = {
  sessionFileExists: (projectSlug, sessionId) => sessionService.sessionFileExists(projectSlug, sessionId),
  activeStreamSessionIds: (projectSlug) => getActiveStreamMetaByProject(projectSlug).map((s) => s.sessionId),
  otherProjectOf: (projectSlug, sessionId) => {
    try {
      const projectsDir = path.dirname(sessionService.getProjectDir(projectSlug));
      return readdirSync(projectsDir, { withFileTypes: true }).find(
        (entry) => entry.isDirectory() && entry.name !== projectSlug && existsSync(path.join(projectsDir, entry.name, `${sessionId}.jsonl`)),
      )?.name;
    } catch {
      return undefined;
    }
  },
  sessionIndexEntryExists: async (projectSlug, sessionId) => {
    try {
      return (await sessionService.getSessionIndexEntry(projectSlug, sessionId)) !== null;
    } catch {
      return false;
    }
  },
};

/**
 * The product load-target check (AC4 — the RU-14 10th-pass handover): a
 * session({id}) must name a session of THIS project. Membership is the
 * transcript's location — `~/.claude/projects/<slug>/<id>.jsonl` — so one
 * existence check answers both "exists" and "belongs here"; a first turn
 * still in flight (no file yet) passes as a running stream of the project.
 * Since Story 55.3 a session with no Claude JSONL can still belong here
 * through the project's sessions-index entry (codex sessions — their rollout
 * lives outside the project tree). Anything else is UNKNOWN_SESSION_ID:
 * loading another project's session id would lock that project's user out
 * of it. The runner awaits the verifier, so the index branch may answer
 * asynchronously; the Claude signals stay synchronous (test deps without
 * the index dep keep the pre-55.3 sync behavior).
 */
export function makeLoadTargetVerifier(
  projectSlug: string,
  deps: LoadTargetDeps = productLoadTargetDeps,
): (sessionId: string) => void | Promise<void> {
  const refuse = (sessionId: string): never => {
    const other = sessionService.isValidPathParam(sessionId) ? deps.otherProjectOf(projectSlug, sessionId) : undefined;
    if (other !== undefined) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.UNKNOWN_SESSION_ID,
        `session ${sessionId} belongs to another project (${other}) — a script can only load sessions of its own project`,
      );
    }
    throw new ScriptRunnerError(
      SCRIPT_RUNNER_ERRORS.UNKNOWN_SESSION_ID,
      `no session ${JSON.stringify(sessionId)} exists in this project`,
    );
  };
  return (sessionId) => {
    if (sessionService.isValidPathParam(sessionId)) {
      if (deps.sessionFileExists(projectSlug, sessionId)) return;
      if (deps.activeStreamSessionIds(projectSlug).includes(sessionId)) return;
      const indexed = deps.sessionIndexEntryExists?.(projectSlug, sessionId);
      if (indexed !== undefined) {
        return Promise.resolve(indexed).then((found) => {
          if (!found) refuse(sessionId);
        });
      }
    }
    refuse(sessionId);
  };
}

/** Register the product runner options on the shared registry (AC4, boot). */
export function installProductRunnerOptions(registry: ScriptRunnerRegistry = sharedScriptRunnerRegistry): void {
  registry.setRunnerOptionsFactory((projectSlug) => ({
    // The 52.5 provider read point ("the wiring epic injects").
    resolveSessionProvider: (sessionId) => sessionService.getSessionProvider(projectSlug, sessionId),
    verifyLoadTarget: makeLoadTargetVerifier(projectSlug),
    // ISSUE-144 — readProjectFile's root. The runner copies this at BUILD
    // time, and every product path awaits ensureRunnerProjectRoot before
    // building, so the cache is populated here; a resolution failure leaves
    // it undefined and readProjectFile keeps its loud PROJECT_ROOT_UNAVAILABLE.
    projectRoot: runnerProjectRoots.get(projectSlugKey(projectSlug)),
    // Story 54.2 — the root is read at CALL time, so a root resolved after
    // the runner was built still counts.
    resolveScript: (name) => {
      const root = runnerProjectRoots.get(projectSlugKey(projectSlug));
      if (root === undefined) {
        log.warn(`run(${JSON.stringify(name)}) in ${projectSlug}: project root not resolved`);
        return undefined;
      }
      return resolveScriptSource(root, name);
    },
  }));
}
