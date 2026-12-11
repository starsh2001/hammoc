/**
 * Story 50.4: Prompt-schedule HTTP handlers (Epic 50) — the ledger's HUMAN entrance.
 *
 * ## What this layer does, and refuses to do
 *
 * The server side of Epic 50 is already complete: `promptScheduleService` owns every
 * judgment (recurrence domain, permission clamp, past-fire rejection, active cap) and
 * answers with discriminated results. This controller only MAPS those results onto
 * HTTP statuses — no validation or clamp logic is duplicated here, so the screen can
 * never disagree with the ledger.
 *
 * ## Authority is server-resolved (the security axis)
 *
 * `POST /` deliberately ignores any `authorityMode` a client might ship: the 50.1
 * Decision 2 ladder runs HERE — for an existing conversation the fire-time ladder
 * (live stream mode, else its remembered mode, else the project's effective mode), for a
 * new session the project's effective mode — because a client that self-reports its
 * authority would render the creation-time clamp meaningless. The same rule keeps
 * `workingDirectory` out of the request body: it is resolved from the registered
 * project, never accepted from the wire.
 *
 * ## No ownership check on cancel (SM Decision 8)
 *
 * REST sits behind the single-owner web auth, and hard constraint 2 requires the
 * owner to be able to cancel EVERY reservation, including MCP-created ones.
 * Ownership is the 50.2 MCP tool layer's policy, not this surface's.
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import { ERROR_CODES, type PermissionMode, type PromptScheduleCreateRequest } from '@hammoc/shared';
import { promptScheduleService } from '../services/promptScheduleService.js';
import { autoResumeDecisionFor } from '../services/autoResumeDecisionView.js';
import { projectService } from '../services/projectService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('promptScheduleController');

/**
 * The four recurrence shapes, mirrored structurally (bounds themselves are the
 * service's `invalidRecurrenceReason` — this schema only rejects malformed JSON,
 * so the 400 body's `kind` still comes from the ledger's own judgment).
 */
const recurrenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('once'), at: z.number() }),
  z.object({ kind: z.literal('daily'), hour: z.number(), minute: z.number() }),
  z.object({ kind: z.literal('weekly'), day: z.number(), hour: z.number(), minute: z.number() }),
  z.object({ kind: z.literal('interval'), hours: z.number() }),
]);

/**
 * The human entrance's target shapes. `runner-resume` (Story 55.4) is
 * structurally absent — the limit trigger's private entrance (the same seal
 * 50.2 applied to MCP) — and `workingDirectory` is likewise absent
 * (server-resolved).
 */
const targetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId: z.string().min(1), projectSlug: z.string().min(1) }),
  z.object({ kind: z.literal('new-session'), projectSlug: z.string().min(1) }),
]);

const createSchema = z.object({
  prompt: z.string().min(1),
  target: targetSchema,
  recurrence: recurrenceSchema,
  // Every mode the schedule dialog offers — the permission chip's set. `dontAsk` stays out: it is
  // internal (no screen emits it). RU-03.2.3 v2 verify16 신규-A: `auto` (classifier) was missing.
  requestedMode: z.enum(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']).optional(),
});

const decisionQuerySchema = z.object({
  sessionId: z.string().optional(),
  projectSlug: z.string().optional(),
});

/** Express 4 does not catch rejections from async handlers — the backup controller's wrap. */
function guard(
  fn: (req: Request, res: Response) => Promise<void>,
): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      log.error(`prompt-schedule request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) {
        res.status(500).json({
          error: {
            code: 'PROMPT_SCHEDULE_ERROR',
            message: req.t ? req.t('promptSchedule.error') : 'Prompt schedule request failed',
          },
        });
      }
    }
  };
}

const handlers = {
  /**
   * GET /api/prompt-schedules — the one-round-trip panel summary.
   * `serverTimezone` is the CURRENT server timezone for the panel-header label (AC4);
   * per-entry `timezone` stays what it is — creation-time evidence.
   */
  async list(_req: Request, res: Response): Promise<void> {
    const summary = await promptScheduleService.list();
    res.json({
      ...summary,
      serverTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  },

  /**
   * POST /api/prompt-schedules — creation (SM Decision 1, PO-approved).
   * Discriminated refusals map to 4xx with the `kind` in `details` — the client
   * turns kinds into copy; nothing is judged twice here.
   */
  async create(req: Request, res: Response): Promise<void> {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: req.t!('promptSchedule.invalidRequest') },
      });
      return;
    }
    const body = parsed.data as PromptScheduleCreateRequest;

    // Target project must be a registered one; its path is resolved HERE — the wire
    // never carries a workingDirectory.
    const info = await projectService.resolveProjectInfo(body.target.projectSlug);
    if (!info) {
      res.status(404).json({
        error: { code: 'PROJECT_NOT_FOUND', message: req.t!('promptSchedule.projectNotFound') },
      });
      return;
    }

    // Authority ladder (50.1 Decision 2): for an existing conversation, the fire-time
    // ladder itself — live stream mode, else its remembered mode, else the project's
    // effective mode (RU-05.2 v2 verify3 신규-1: a reservation recorded broader than its
    // firing reads would be refused every time); a new session gets what its firing's spawn
    // runs with — the project's mode, or its Codex defaults in a Codex project (RU-13.3 v2 #41).
    // Server-resolved on purpose — any client-shipped authority claim is ignored by the schema above.
    const authorityMode: PermissionMode =
      body.target.kind === 'session'
        ? await promptScheduleService.sessionAuthorityNow(info.originalPath, body.target.sessionId, info.projectSlug)
        : await promptScheduleService.newSessionAuthorityNow(info.originalPath);

    const result = await promptScheduleService.create({
      prompt: body.prompt,
      target:
        body.target.kind === 'session'
          ? {
              kind: 'session',
              sessionId: body.target.sessionId,
              projectSlug: body.target.projectSlug,
              workingDirectory: info.originalPath,
            }
          : {
              kind: 'new-session',
              projectSlug: body.target.projectSlug,
              workingDirectory: info.originalPath,
            },
      recurrence: body.recurrence,
      ...(body.requestedMode ? { requestedMode: body.requestedMode } : {}),
      authorityMode,
      origin: 'user',
      // No createdBySessionId: the human entrance has no session context (the shared
      // type's "other entrances carry no recording obligation" wording, verbatim).
    });

    if (!result.ok) {
      // Story BS-35 (AC10): the target project is mid-relocation — its own code, so a
      // client can say "try again after the move" instead of "invalid request".
      if (result.kind === 'relocating') {
        res.status(409).json({
          error: { code: ERROR_CODES.PROJECT_RELOCATING, message: req.t!('promptSchedule.projectRelocating') },
        });
        return;
      }
      const status = result.kind === 'cap' ? 409 : 400;
      res.status(status).json({
        error: {
          code: 'SCHEDULE_CREATE_REFUSED',
          message: req.t!('promptSchedule.createRefused'),
          details:
            result.kind === 'cap'
              ? { kind: result.kind, limit: result.limit, activeCount: result.activeCount }
              : result.kind === 'clamp-rejected'
                ? {
                    // The English `reason` addresses the model (and stays for older
                    // clients and diagnosis); the dialog translates `code` and names the
                    // two modes with its own chip labels (RU-13.3 v2 verify28 신규-A).
                    kind: result.kind,
                    reason: result.reason,
                    code: result.code,
                    currentMode: authorityMode,
                    ...(body.requestedMode ? { requestedMode: body.requestedMode } : {}),
                  }
                : {
                    kind: result.kind,
                    ...('reason' in result && result.reason ? { reason: result.reason } : {}),
                  },
        },
      });
      return;
    }
    res.json({ entry: result.entry });
  },

  /**
   * POST /api/prompt-schedules/:id/cancel — the discriminated result, mapped
   * verbatim: ok → 200, not-found → 404, not-active → 409. No ownership check
   * (SM Decision 8).
   */
  async cancel(req: Request, res: Response): Promise<void> {
    const result = await promptScheduleService.cancel(req.params.id);
    if (!result.ok) {
      if (result.kind === 'not-found') {
        res.status(404).json({
          error: { code: 'SCHEDULE_NOT_FOUND', message: req.t!('promptSchedule.notFound') },
        });
      } else if (result.kind === 'relocating') {
        res.status(409).json({
          error: { code: ERROR_CODES.PROJECT_RELOCATING, message: req.t!('promptSchedule.projectRelocating') },
        });
      } else {
        res.status(409).json({
          error: { code: 'SCHEDULE_NOT_ACTIVE', message: req.t!('promptSchedule.notActive') },
        });
      }
      return;
    }
    res.json({ ok: true });
  },

  /**
   * GET /api/prompt-schedules/auto-resume-decision?sessionId=&projectSlug=
   * The 50.3 banner's data source (SM Decision 5). Session-keyed lookup only
   * since Story 55.5 (the `queue:<slug>` fallback retired with the queue
   * system's decision axis).
   *
   * Contract note: judgments are MEMORY-ONLY, but the answer is checked against
   * the ledger — autoResumeDecisionFor (shared with hammoc_schedule_auto_resume_status,
   * Story 61.8) says how.
   */
  async autoResumeDecision(req: Request, res: Response): Promise<void> {
    const parsed = decisionQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: req.t!('promptSchedule.invalidRequest') },
      });
      return;
    }
    res.json({
      decision: await autoResumeDecisionFor(parsed.data.sessionId),
      serverTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  },
};

/** Wrapped once, here — a new handler cannot be added unwrapped by accident. */
export const promptScheduleController = Object.fromEntries(
  Object.entries(handlers).map(([name, fn]) => [name, guard(fn)]),
) as { [K in keyof typeof handlers]: (req: Request, res: Response) => Promise<void> };
