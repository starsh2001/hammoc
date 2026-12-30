/**
 * Story 61.4: the project-management steps the REST controller used to run inline, as server
 * functions — so the project settings screen (through projectController) and the Hammoc MCP
 * project-admin tools run the same code (hard constraint 4):
 *
 *   · applyProjectSettingsPatch  — save → re-match open MCP tool lists (tool-bundle field) →
 *                                  rewrite Hami's capability guide (tool-bundle field; the
 *                                  residence service decides whether this is the residence) →
 *                                  tell other screens (project:settings-changed)
 *   · broadcastProjectSettings   — the same notice after a methodology install / transition
 *   · createProjectAndAnnounce   — create (REST, MCP register, the residence's first creation)
 *                                  → tell every screen when it is a new registration
 *   · deleteProjectWithRecords   — refuse while a script run is live → stop the project's
 *                                  conversations, close its engines and terminals → delete →
 *                                  tell Hami news, clear the unread marks a kept folder holds
 *                                  (RU-05.2 v2 #18) → drop the project's runner records →
 *                                  tell every screen
 *   · buildInstructionsPreview   — the Claude system prompt / Codex instructions preview
 *
 * Service and websocket bindings are dereferenced only inside function bodies (40.3/40.4
 * cyclic-import discipline — the MCP service imports the tool registrar that imports this).
 */

import type {
  CreateProjectRequest,
  CreateProjectResponse,
  ProjectSettingsApiResponse,
  ProtectedProjectSettingsKey,
  UpdateProjectSettingsRequest,
} from '@hammoc/shared';
import { projectService, PROJECT_SELF_PROTECTED, type DeleteProjectOutcome, type ProjectPermissionValues } from './projectService.js';
import { scriptRunnerHub } from './scriptRunnerHubService.js';
import { sessionService } from './sessionService.js';
import { forgetSessionHomeRecords } from './sessionTidyService.js';
import { observabilityService } from './observabilityService.js';
import { promptScheduleService } from './promptScheduleService.js';
import { hammocMcpService } from './hammocMcpService.js';
import { preferencesService } from './preferencesService.js';
import { representativeService } from './representativeService.js';
import { representativeNewsService } from './representativeNewsService.js';
import { humanConfirmationLedger } from './humanConfirmationService.js';
import { ptyService } from './ptyService.js';
import { relocationGate } from './projectRelocationGate.js';
import { broadcastProjectListChange, broadcastProjectSettingsChange, stopProjectConversations } from '../handlers/websocket.js';
import {
  SECTION_BMAD,
  SECTION_CLI,
  SECTION_COMMON,
  SECTION_SDK,
  TEMPLATE_VARIABLES,
  buildCodexInstructions,
  buildSystemPrompt,
  resolveTemplateVariables,
} from './workspaceContext.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('projectAdminService');

/**
 * Save a checked settings patch (validateProjectSettingsPatch first), then re-match open MCP
 * sessions' visible tools when the tool-bundle field changed, then notify other screens.
 * `originSocketId` excludes the screen that made the change; a tool has none.
 */
export async function applyProjectSettingsPatch(
  projectSlug: string,
  patch: UpdateProjectSettingsRequest,
  options: { originSocketId?: string; expectPermissionValues?: ProjectPermissionValues } = {},
): Promise<ProjectSettingsApiResponse> {
  // expectPermissionValues: projectService.updateProjectSettings's — saved only while they hold.
  const updated = options.expectPermissionValues
    ? await projectService.updateProjectSettings(projectSlug, patch, { expectPermissionValues: options.expectPermissionValues })
    : await projectService.updateProjectSettings(projectSlug, patch);
  // Told first: `updated` is the state this save left, and waiting for the tool re-match
  // (it reads settings per open session) would let a later save's notice land before this
  // older one and turn other screens back (RU-09.1.1 v2 #17).
  broadcastProjectSettingsChange(projectSlug, updated, options.originSocketId);
  // Story 61.2: open MCP sessions re-match their visible tools to the new value.
  if (patch.hammocToolsOverride !== undefined) {
    await hammocMcpService.refreshToolVisibility();
    refreshCapabilityGuide(projectSlug);
  }
  return updated;
}

/**
 * Story 61.11: the tool-bundle value changed — Hami's capability guide follows. Only the
 * residence service knows whether this project is the residence (Epic 60 hard constraint 1);
 * the save already succeeded, so a failed rewrite is logged, not returned (BS-45's shape).
 */
function refreshCapabilityGuide(projectSlug: string): void {
  void representativeService.refreshCapabilities(projectSlug).catch((err) => {
    log.warn('Representative capability guide not refreshed:', err);
  });
}

/**
 * Story 62.2: a person's accept / discard of protected settings changed outside Hammoc,
 * made on the screen that shows them — then the same follow-ups as a saved patch (tool
 * visibility and Hami's capability guide when the tool-bundle field was answered, multi-device sync).
 */
export async function resolveProjectSettingsExternalChange(
  projectSlug: string,
  action: 'accept' | 'discard',
  keys: readonly ProtectedProjectSettingsKey[],
  expected: Partial<Record<ProtectedProjectSettingsKey, unknown>>,
  options: { originSocketId?: string } = {},
): Promise<ProjectSettingsApiResponse> {
  const updated = await projectService.resolveProjectSettingsExternalChange(projectSlug, action, keys, expected);
  // Told before the tool re-match, like a saved patch (RU-09.1.1 v2 #17).
  broadcastProjectSettingsChange(projectSlug, updated, options.originSocketId);
  if (keys.includes('hammocToolsOverride')) {
    await hammocMcpService.refreshToolVisibility();
    refreshCapabilityGuide(projectSlug);
  }
  return updated;
}

/**
 * Multi-device sync after a methodology install / transition (it rewrites the effective
 * methodology and may clear methodologyOverride). Best-effort: the change itself already
 * succeeded, so a failure here is swallowed.
 */
export async function broadcastProjectSettings(projectSlug: string, originSocketId?: string): Promise<void> {
  try {
    const settingsView = await projectService.getProjectSettingsWithEffective(projectSlug);
    broadcastProjectSettingsChange(projectSlug, settingsView, originSocketId);
  } catch {
    /* sync is best-effort */
  }
}

/**
 * Create a project, then tell every screen when it is a new registration (RU-09.1.1 v2 #29) —
 * an existing path answered again changes no project set. The REST create, the MCP register
 * tool and the residence's first creation all come through here.
 */
export async function createProjectAndAnnounce(request: CreateProjectRequest): Promise<CreateProjectResponse> {
  const result = await projectService.createProject(request);
  if (!result.isExisting) broadcastProjectListChange(result.project.projectSlug, 'created');
  return result;
}

export type DeleteProjectResult =
  | {
      ok: true;
      removed: DeleteProjectOutcome;
      runnerRecords: 'deleted' | 'kept' | 'failed';
      /** RU-09.1.1 v2 #27·#30: turns still answering that the delete stopped, terminals it closed. */
      stoppedTurns: number;
      closedTerminals: number;
      /** RU-13.3 v2 #31: the project's reservations that ended with it. */
      cancelledSchedules: number;
    }
  | { ok: false; reason: 'runner-active' | 'not-found' }
  | { ok: false; reason: 'self-protected'; protectedPath: string };

/**
 * Delete a project: refused while a script run is live there (ISSUE-162 — its records go with
 * the project), and — with its files — while its folder holds Hammoc's own (RU-09.1.1 v2 #6);
 * then the project delete, which first stops the project's conversations still answering and
 * closes its resident engines and terminals (RU-09.1.1 v2 #27·#30, owner answer ⓐ — stopped,
 * not refused: an engine or a turn ended later writes its record back as it exits, a shell
 * left running outlives the project and holds its folder), then what its sessions
 * left outside the record folder and their MCP-call log (RU-09.1.1 v2 #31), then its runner records (a failure in
 * either is logged, never undoes the delete), then its prompt reservations (RU-13.3 v2 #31), then
 * the notice to every screen (RU-09.1.1 v2 #29).
 */
export async function deleteProjectWithRecords(
  projectSlug: string,
  deleteFiles: boolean,
  options: {
    /** ISSUE-195 (archive): its Codex threads stay in the engine's store — see sessionService.forgetDeletedProjectSessions. */
    keepCodexThreads?: boolean;
  } = {},
): Promise<DeleteProjectResult> {
  // RU-09.1.1 v2 #72·#78: the project's names — the card's and the other end of each unfinished
  // move it is split by. The live-run refusal, the reservations and the runner records all go
  // by every one of them (a move renames the runner folder; a cut-off undo leaves it under the
  // other name). Asked before the delete: an other name is told apart by its own record folder,
  // not by the card's, so the answer is the same before and after.
  const names = [projectSlug, ...(await splitNamesOf(projectSlug))];
  if (names.some((slug) => scriptRunnerHub.liveRunCount(slug) > 0)) return { ok: false, reason: 'runner-active' };
  let removed: DeleteProjectOutcome | null;
  let sessions: Awaited<ReturnType<typeof sessionService.listProjectSessions>> = [];
  let stoppedTurns = 0;
  let closedTerminals = 0;
  try {
    removed = await projectService.deleteProject(projectSlug, deleteFiles, {
      beforeRemove: async () => {
        const [conversations, terminals] = await Promise.all([
          stopProjectConversations(projectSlug),
          ptyService.closeProjectSessions(projectSlug),
        ]);
        stoppedTurns = conversations.stoppedTurns;
        closedTerminals = terminals;
        if (stoppedTurns > 0 || closedTerminals > 0) {
          log.info(`Deleting project ${projectSlug}: stopped ${stoppedTurns} turn(s), closed ${closedTerminals} terminal(s)`);
        }
        // RU-09.1.1 v2 #31: known only from the record folder about to go.
        sessions = await sessionService.listProjectSessions(projectSlug).catch(() => []);
      },
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { protectedPath?: string };
    if (e.code === PROJECT_SELF_PROTECTED) return { ok: false, reason: 'self-protected', protectedPath: e.protectedPath ?? '' };
    throw err;
  }
  if (!removed) return { ok: false, reason: 'not-found' };
  // RU-05.2 v2 #18: Hami news learns of a delete from no unread write, so it is told here —
  // after the record folder went (told earlier, a turn end during the delete could re-read the
  // project back in) and before the cleanup below, whose failures never undo the delete. A
  // folder left in place loses the marks of the conversations that went with the records.
  representativeNewsService.forgetProject(projectSlug);
  // RU-05.1 v2 #15 / #17: the confirmation cards its conversations raised, and those other
  // conversations raised about it, end with it — by every name of the project, so they go even
  // when its session list could not be read below.
  humanConfirmationLedger.forgetDeleted({ projectSlugs: names });
  if (removed.projectPath && !removed.projectFilesDeleted) {
    await projectService
      .forgetDeletedSessionsUnread(projectSlug, removed.projectPath, sessions.map((s) => s.sessionId))
      .catch((err) => log.warn(`Failed to clear the unread marks of deleted project ${projectSlug}: ${String(err)}`));
  }
  // RU-09.1.1 v2 #31: the sessions went with the record folder, so what a session delete also
  // removes outside it goes now — the home-folder records under each id, and Codex rollouts.
  try {
    await forgetSessionHomeRecords(sessions.map((s) => s.sessionId));
    await sessionService.forgetDeletedProjectSessions(projectSlug, sessions, { keepCodexThreads: options.keepCodexThreads });
  } catch (err) {
    log.warn(`Failed to remove the session records of deleted project ${projectSlug}: ${String(err)}`);
  }
  // RU-09.1.1 v2 #31: the MCP-call log of those sessions goes with them, in both branches.
  await observabilityService.forgetProject(projectSlug).catch((err) => {
    log.warn(`Failed to remove the MCP-call log of deleted project ${projectSlug}: ${String(err)}`);
  });
  // RU-13.3 v2 #31: its reservations end with it — left active, each cycle failed and told.
  // RU-09.1.1 v2 #72: under each of its names — an unfinished move's two ends are one project's
  // split records, and the reservations under the other end were deferred with it.
  let cancelledSchedules = 0;
  for (const slug of names) {
    cancelledSchedules += await promptScheduleService.cancelForDeletedTarget({ projectSlug: slug });
  }
  // RU-09.1.1 v2 #78: one name left behind is enough to report the records kept / failed.
  let runnerRecords: 'deleted' | 'kept' | 'failed' = 'deleted';
  for (const slug of names) {
    try {
      if (!scriptRunnerHub.deleteProjectRecords(slug)) {
        if (runnerRecords === 'deleted') runnerRecords = 'kept';
        log.warn(`Runner records of deleted project ${projectSlug} under ${slug} kept — a run started during the delete`);
      }
    } catch (err) {
      runnerRecords = 'failed';
      log.warn(`Failed to delete runner records of deleted project ${projectSlug} under ${slug}: ${String(err)}`);
    }
  }
  // RU-09.1.1 v2 #80: the unfinished moves its names were split by close with it — nothing is
  // left for a person to finish, so their notice and the hold on both names go. Before the notice
  // below, which makes the list screens read the unfinished moves again. Never throws.
  await relocationGate.closeUnfinishedOf(names);
  // RU-09.1.1 v2 #29: sent once the delete finished — a status read that starts after this
  // finds no project, so nothing brings the row back.
  broadcastProjectListChange(projectSlug, 'deleted');
  return { ok: true, removed, runnerRecords, stoppedTurns, closedTerminals, cancelledSchedules };
}

/**
 * RU-09.1.1 v2 #72: the project's other name in each unfinished move it is part of — the other
 * end when it is the moving project, the other slug of its pair when the move took it along
 * inside (both are one project's records, split by the move — AC12). An other name that still
 * has its own record folder is a project of its own on the list, whose reservations are its own.
 * RU-09.1.1 v2 #77: the unfinished set is first brought in line with the journals — it is
 * otherwise read only at boot, before a move and on the schedule tick, so a move the tool's
 * command line left unfinished a moment ago would not be in it yet. The refresh never throws
 * (unread, the set stays) and changes nothing while a move of Hammoc's own runs.
 */
async function splitNamesOf(projectSlug: string): Promise<string[]> {
  await relocationGate.refreshUnfinished();
  const names: string[] = [];
  for (const other of relocationGate.otherNamesOf(projectSlug)) {
    if ((await projectService.canonicalProjectSlug(other)) === null) names.push(other);
  }
  return names;
}

export interface ClaudeInstructionsPreview {
  sections: { common: string; engineSpecific: string; bmad?: string };
  engineType: 'sdk' | 'cli';
  isBmadProject: boolean;
  assembled: string;
  resolved: string;
  variables: typeof TEMPLATE_VARIABLES;
}

export interface CodexInstructionsPreview {
  isBmadProject: boolean;
  assembled: string;
  resolved: string;
  variables: typeof TEMPLATE_VARIABLES;
}

/**
 * What a new conversation of the project is told: the Claude system prompt (engine mode → its
 * transmission section) or the Codex developer instructions (no engine-mode lookup — the
 * assembly is provider-fixed). null = no such project.
 */
export async function buildInstructionsPreview(projectSlug: string, engine: 'claude'): Promise<ClaudeInstructionsPreview | null>;
export async function buildInstructionsPreview(projectSlug: string, engine: 'codex'): Promise<CodexInstructionsPreview | null>;
export async function buildInstructionsPreview(
  projectSlug: string,
  engine: 'claude' | 'codex',
): Promise<ClaudeInstructionsPreview | CodexInstructionsPreview | null> {
  const projectPath = await projectService.resolveProjectPath(projectSlug);
  if (!projectPath) return null;

  if (engine === 'codex') {
    const [prefs, isBmadProject] = await Promise.all([
      preferencesService.readPreferences(),
      projectService.checkBmadProject(projectPath),
    ]);
    const assembled = buildCodexInstructions(isBmadProject, prefs.codexCustomInstructions, prefs.codexAsyncQuestions === true);
    const resolved = await resolveTemplateVariables(assembled, projectPath, prefs.displayName);
    return { isBmadProject, assembled, resolved, variables: TEMPLATE_VARIABLES };
  }

  const [prefs, isBmadProject, engineType] = await Promise.all([
    preferencesService.readPreferences(),
    projectService.checkBmadProject(projectPath),
    projectService.getEffectiveEngineMode(projectPath) as Promise<'sdk' | 'cli'>,
  ]);
  const sections: ClaudeInstructionsPreview['sections'] = {
    common: SECTION_COMMON,
    engineSpecific: engineType === 'sdk' ? SECTION_SDK : SECTION_CLI,
  };
  if (isBmadProject) sections.bmad = SECTION_BMAD;
  const assembled = buildSystemPrompt(engineType, isBmadProject, prefs.customSystemPrompt);
  const resolved = await resolveTemplateVariables(assembled, projectPath, prefs.displayName);
  return { sections, engineType, isBmadProject, assembled, resolved, variables: TEMPLATE_VARIABLES };
}
