/**
 * Story 54.3: Script-runner hub controller — `/api/projects/:projectSlug/runner/*`,
 * plus the one cross-project read `/api/runner/runs`.
 *
 * Every runner operation goes through the hub service (SM Decision 2); this
 * layer only validates input (zod → 400 INVALID_REQUEST) and maps errors onto
 * the `{ error: { code, message, details? } }` envelope:
 *   · PROJECT_NOT_FOUND → 404, instance not found → 404, invalid args / label → 400;
 *   · runner errors: SCRIPT_RUNNER_INVALID_STATE → 409, every other
 *     SCRIPT_RUNNER_* → 400 with the code kept (the client identifies
 *     SCRIPT_RUNNER_ISOLATION_UNAVAILABLE by it);
 *   · script asset errors reuse the HARNESS_ERRORS code→HTTP table
 *     (HARNESS_STALE_WRITE carries details.currentMtime and details.currentVersion).
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import { HARNESS_ERRORS, RUNNER_RUN_LEVELS, type RunnerResumeResponse, type RunnerRunLevel } from '@hammoc/shared';
import { HUB_ERRORS, HubError, scriptRunnerHub } from '../services/scriptRunnerHubService.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS, type ScriptRunnerRefusal } from '../services/scriptRunner/errors.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('scriptRunnerController');

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

// Saved-script args are checked against the declaration by the hub; ad-hoc
// args must be a JSON object (Story 54.5, SM Decision 10). A dry run takes
// the same input — its args reach the preview's api.args.
const savedLaunch = z.object({ scriptName: z.string().min(1), args: z.unknown().optional() }).strict();
const sourceLaunch = { source: z.string().min(1), args: z.record(z.string(), z.unknown()).optional() };
const launchSchema = z.union([savedLaunch, z.object(sourceLaunch).strict()]);
// Only create takes `label`, the display base of an unsaved run ("label #N"
// — the hub checks its content). A dry run names nothing.
// …and the run level a person picked when the project's permission would leave
// the run waiting for approvals (absent = take it from that setting, or refuse).
const runLevelField = { runLevel: z.enum(RUNNER_RUN_LEVELS as unknown as [RunnerRunLevel, ...RunnerRunLevel[]]).optional() };
const createSchema = z.union([
  savedLaunch.extend(runLevelField).strict(),
  z.object({ ...sourceLaunch, label: z.string().optional(), ...runLevelField }).strict(),
]);

const resumeSchema = z.object({ source: z.string().min(1).optional() }).strict();

const releaseSessionSchema = z.object({ sessionId: z.string().min(1) });
const createScriptSchema = z.object({ name: z.string().min(1), source: z.string() });
const updateScriptSchema = z.object({ source: z.string(), expectedMtime: z.string().optional(), expectedVersion: z.string().optional() });

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

const ASSET_MESSAGE_KEY: Record<string, string> = {
  [HARNESS_ERRORS.HARNESS_PATH_DENIED.code]: 'runner.error.invalidScriptName',
  [HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code]: 'runner.error.scriptNotFound',
  [HARNESS_ERRORS.HARNESS_FILE_EXISTS.code]: 'runner.error.scriptExists',
  [HARNESS_ERRORS.HARNESS_STALE_WRITE.code]: 'runner.error.staleWrite',
};

type ErrorBody = { code: string; message: string; details?: Record<string, unknown> };

function send(res: Response, status: number, error: ErrorBody): void {
  res.status(status).json({ error });
}

type Translate = NonNullable<Request['t']>;

/** A lifecycle state named for a person (the six public states + 'created'). */
function stateName(t: Translate, state: string): string {
  const key = `runner.state.${state}`;
  const named = t(key);
  return named === key ? state : named;
}

/**
 * The person's wording of a refusal the server writes itself (RU-15.1 v2
 * verify13 신규-A). The hub and the runner refuse with English sentences for
 * the log and the MCP tools — ids, slugs, internal state names — so the REST
 * reply is picked from the error's machine-readable reason instead, and a
 * refusal without one gets the generic line. The English sentence goes to the
 * server log, never into the reply.
 */
function invalidStateMessage(t: Translate, refusal: ScriptRunnerRefusal | undefined): string {
  switch (refusal?.reason) {
    case 'not-restore-failure':
      return t('runner.error.refusal.notRestoreFailure');
    case 'not-pausable':
      return t('runner.error.refusal.notPausable', { state: stateName(t, refusal.state) });
    case 'not-resumable':
      return t('runner.error.refusal.notResumable', { state: stateName(t, refusal.state) });
    case 'edited-resume-not-stopped':
      return t('runner.error.refusal.editedResumeNotStopped', { state: stateName(t, refusal.state) });
    case 'session-not-held':
      return t('runner.error.refusal.sessionNotHeld');
    case 'child-not-deletable':
      return t('runner.error.refusal.childNotDeletable');
    case 'tree-not-ended':
      return t('runner.error.refusal.treeNotEnded');
    default:
      return t('runner.error.invalidState');
  }
}

/** The person's wording of a hub argument / label refusal, from its details. */
function hubRequestMessage(t: Translate, error: HubError): string {
  const d = error.details ?? {};
  const name = typeof d.name === 'string' ? d.name : '';
  switch (d.reason) {
    case 'args-not-object':
      return t('runner.error.args.notObject');
    case 'unknown-parameter':
      return t('runner.error.args.unknownParameter', { name });
    case 'missing-parameter':
      return t('runner.error.args.missingParameter', { name });
    case 'parameter-type':
      return t('runner.error.args.parameterType', { name, type: String(d.type ?? '') });
    case 'label-empty':
      return t('runner.error.label.empty');
    case 'label-too-long':
      return t('runner.error.label.tooLong', { max: Number(d.max) });
    case 'label-multiline':
      return t('runner.error.label.multiline');
    default:
      return t(error.code === HUB_ERRORS.INVALID_LABEL ? 'runner.error.invalidRequest' : 'runner.error.invalidArgs');
  }
}

function handleError(req: Request, res: Response, error: unknown): void {
  const t = req.t!;
  if (error instanceof HubError) {
    if (error.code === HUB_ERRORS.PROJECT_NOT_FOUND) {
      send(res, 404, { code: error.code, message: t('runner.error.projectNotFound', { value: req.params.projectSlug }) });
    } else if (error.code === HUB_ERRORS.INSTANCE_NOT_FOUND) {
      send(res, 404, { code: error.code, message: t('runner.error.instanceNotFound', { value: req.params.instanceId }) });
    } else if (error.code === HUB_ERRORS.PROJECT_RELOCATING) {
      // Story BS-35 (AC10): a start / resume refused while the project is being moved.
      send(res, 409, { code: error.code, message: t('runner.error.projectRelocating') });
    } else if (error.code === HUB_ERRORS.RUN_LEVEL_REQUIRED) {
      send(res, 409, { code: error.code, message: t('runner.error.runLevelRequired'), ...(error.details ? { details: error.details } : {}) });
    } else if (error.code === HUB_ERRORS.INVALID_LABEL || error.code === HUB_ERRORS.INVALID_ARGS) {
      log.info(`runner request refused (${error.code}): ${error.message}`);
      send(res, 400, { code: error.code, message: hubRequestMessage(t, error) });
    } else if (error.code === HUB_ERRORS.STOP_CHANGED) {
      send(res, 400, { code: error.code, message: t('runner.error.stopChanged') });
    } else {
      // CHILD_PROJECT_MISMATCH — a run launched from a conversation another project's run holds.
      log.info(`runner request refused (${error.code}): ${error.message}`);
      send(res, 400, { code: error.code, message: t('runner.error.childProjectMismatch') });
    }
    return;
  }
  if (error instanceof ScriptRunnerError) {
    if (error.code === SCRIPT_RUNNER_ERRORS.INVALID_STATE) {
      log.info(`runner request refused (${error.code}): ${error.message}`);
      send(res, 409, { code: error.code, message: invalidStateMessage(t, error.refusal) });
    } else if (error.code === SCRIPT_RUNNER_ERRORS.ISOLATION_UNAVAILABLE) {
      send(res, 400, { code: error.code, message: t('runner.error.isolationUnavailable', { detail: error.message }) });
    } else {
      send(res, 400, { code: error.code, message: t('runner.error.rejected', { detail: error.message }) });
    }
    return;
  }
  const nodeError = error as NodeJS.ErrnoException & { currentMtime?: string; currentVersion?: string };
  const assetKey = nodeError?.code !== undefined ? ASSET_MESSAGE_KEY[nodeError.code] : undefined;
  if (assetKey !== undefined) {
    const entry = Object.values(HARNESS_ERRORS).find((e) => e.code === nodeError.code)!;
    send(res, entry.httpStatus, {
      code: entry.code,
      message: t(assetKey),
      ...(entry.code === HARNESS_ERRORS.HARNESS_STALE_WRITE.code ? { details: { currentMtime: nodeError.currentMtime ?? '', ...(nodeError.currentVersion !== undefined ? { currentVersion: nodeError.currentVersion } : {}) } } : {}),
    });
    return;
  }
  log.error(`runner hub request failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  send(res, 500, { code: 'INTERNAL_ERROR', message: t('runner.error.internal') });
}

function parseBody<T>(req: Request, res: Response, schema: z.ZodType<T>): T | undefined {
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    log.info(`runner request body refused: ${parsed.error.issues[0]?.message ?? 'invalid body'}`);
    send(res, 400, {
      code: 'INVALID_REQUEST',
      // The zod sentence is for the log, not the person (RU-15.1 v2 verify13 신규-A).
      message: req.t!('runner.error.invalidRequest'),
    });
    return undefined;
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

type Handler = (req: Request, res: Response) => Promise<void>;

/** Wrap a handler so every failure goes through handleError. */
const guarded = (fn: Handler): Handler => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    handleError(req, res, error);
  }
};

export const scriptRunnerController = {
  listInstances: guarded(async (req, res) => {
    res.json(await scriptRunnerHub.list(req.params.projectSlug));
  }),

  /** Every project's runs in three groups — Hami's runs page (`GET /api/runner/runs`). */
  listRuns: guarded(async (_req, res) => {
    res.json(await scriptRunnerHub.listRuns());
  }),

  lastLogs: guarded(async (req, res) => {
    res.json({ lastLogs: await scriptRunnerHub.lastLogs(req.params.projectSlug) });
  }),

  getInstance: guarded(async (req, res) => {
    res.json(await scriptRunnerHub.detail(req.params.projectSlug, req.params.instanceId));
  }),

  createInstance: guarded(async (req, res) => {
    const body = parseBody(req, res, createSchema);
    if (!body) return;
    const { runLevel: requested, ...launch } = body;
    // A run never waits for an approval: its level is the person's pick, or the
    // project's setting when that already is Auto / Bypass (else a 409 the client
    // answers by asking). The level is also the run's ceiling — a script cannot
    // pin a session wider than what the person confirmed.
    const runLevel = await scriptRunnerHub.resolveLaunchRunLevel(req.params.projectSlug, requested);
    res.status(201).json({
      instance: await scriptRunnerHub.create(req.params.projectSlug, { ...launch, runLevel, permissionModeCeiling: runLevel }),
    });
  }),

  dryRun: guarded(async (req, res) => {
    const body = parseBody(req, res, launchSchema);
    if (!body) return;
    res.json(await scriptRunnerHub.dryRun(req.params.projectSlug, body));
  }),

  pause: guarded(async (req, res) => {
    res.json({ instance: await scriptRunnerHub.pause(req.params.projectSlug, req.params.instanceId) });
  }),

  getInstanceSource: guarded(async (req, res) => {
    res.json(await scriptRunnerHub.instanceSource(req.params.projectSlug, req.params.instanceId));
  }),

  resume: guarded(async (req, res) => {
    const body = parseBody(req, res, resumeSchema);
    if (!body) return;
    // Story 59.2 (AC13): a person's resume — also names the members below it
    // left stopped because an interjection holds them.
    const result = await scriptRunnerHub.resumeDetailed(
      req.params.projectSlug,
      req.params.instanceId,
      body.source !== undefined ? { source: body.source } : {},
    );
    const answer: RunnerResumeResponse = { instance: result.row, skippedHeld: result.skippedHeld };
    res.json(answer);
  }),

  abort: guarded(async (req, res) => {
    res.json({ instance: await scriptRunnerHub.abort(req.params.projectSlug, req.params.instanceId) });
  }),

  deleteInstance: guarded(async (req, res) => {
    await scriptRunnerHub.deleteInstance(req.params.projectSlug, req.params.instanceId);
    res.json({ success: true });
  }),

  releaseSession: guarded(async (req, res) => {
    const body = parseBody(req, res, releaseSessionSchema);
    if (!body) return;
    await scriptRunnerHub.releaseSession(req.params.projectSlug, req.params.instanceId, body.sessionId);
    res.json({ success: true });
  }),

  releaseRestoreFailure: guarded(async (req, res) => {
    const releasedSessionIds = await scriptRunnerHub.releaseRestoreFailureLocks(req.params.projectSlug, req.params.instanceId);
    res.json({ releasedSessionIds });
  }),

  listScripts: guarded(async (req, res) => {
    res.json({ scripts: await scriptRunnerHub.listScripts(req.params.projectSlug) });
  }),

  readScript: guarded(async (req, res) => {
    res.json(await scriptRunnerHub.readScript(req.params.projectSlug, req.params.name));
  }),

  createScript: guarded(async (req, res) => {
    const body = parseBody(req, res, createScriptSchema);
    if (!body) return;
    res.status(201).json(await scriptRunnerHub.createScript(req.params.projectSlug, body.name, body.source));
  }),

  updateScript: guarded(async (req, res) => {
    const body = parseBody(req, res, updateScriptSchema);
    if (!body) return;
    res.json(await scriptRunnerHub.updateScript(req.params.projectSlug, req.params.name, body.source, {
      ...(body.expectedMtime !== undefined ? { expectedMtime: body.expectedMtime } : {}),
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
    }));
  }),

  deleteScript: guarded(async (req, res) => {
    res.json(await scriptRunnerHub.deleteScript(req.params.projectSlug, req.params.name));
  }),
};
