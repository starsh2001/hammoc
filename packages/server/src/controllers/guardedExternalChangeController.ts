/**
 * Story 62.2 (Epic 62 decision 3): a person's answer to a protected value changed outside
 * Hammoc, given on the screen that shows that value.
 *
 * Mounts at:
 *   POST /api/projects/:projectSlug/settings/external-change                       → accept / discard protected settings fields
 *   GET  /api/projects/:projectSlug/sessions/:sessionId/permission-external-change → a conversation's remembered mode + waiting hand edit
 *   POST /api/projects/:projectSlug/sessions/:sessionId/permission-external-change → accept / discard it
 * (The context-builder manifest's answer lives with its panel's routes — contextBuilderController.)
 *
 * These are the ONLY ways a waiting change is accepted. No MCP tool opens them (the coverage
 * ledger marks them `excluded('decision', …)` — a person's acceptance itself), and no other
 * save accepts on the person's behalf.
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import { PROTECTED_PROJECT_SETTINGS_KEYS, type PermissionMode } from '@hammoc/shared';
import { projectService } from '../services/projectService.js';
import { EXTERNAL_CHANGE_STALE } from '../services/guardedBaselineService.js';
import { resolveProjectSettingsExternalChange } from '../services/projectAdminService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('guardedExternalChangeController');

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// `expected` = the waiting value(s) the screen showed; the service refuses (409) when the
// file changed again since, so a person accepts only what they saw (QA PROT-622-1).
const settingsBodySchema = z
  .object({
    action: z.enum(['accept', 'discard']),
    keys: z.array(z.enum(PROTECTED_PROJECT_SETTINGS_KEYS)).min(1),
    expected: z.partialRecord(z.enum(PROTECTED_PROJECT_SETTINGS_KEYS), z.unknown()),
  })
  .refine((body) => body.keys.every((key) => key in body.expected), {
    message: 'expected must carry the shown value of every key',
  });

const sessionBodySchema = z.object({
  action: z.enum(['accept', 'discard']),
  expected: z.string().nullable(),
});

/** The screen that made the change (excluded from the multi-device broadcast). */
function originSocketIdOf(req: Request): string | undefined {
  const raw = req.header('x-hammoc-socket-id');
  return raw && raw.trim() ? raw.trim() : undefined;
}

function badRequest(res: Response, message: string): void {
  res.status(400).json({ error: { code: 'INVALID_REQUEST', message } });
}

function handleError(req: Request, res: Response, error: unknown, failureCode: string): void {
  if ((error as NodeJS.ErrnoException).code === EXTERNAL_CHANGE_STALE) {
    res.status(409).json({ error: { code: EXTERNAL_CHANGE_STALE, message: req.t!('project.error.externalChangeStale') } });
    return;
  }
  if ((error as NodeJS.ErrnoException).code === 'PROJECT_NOT_FOUND') {
    res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
    return;
  }
  log.error(`${failureCode}: ${error instanceof Error ? error.message : String(error)}`);
  res.status(500).json({ error: { code: failureCode, message: req.t!('project.error.settingsSaveFailed') } });
}

export const guardedExternalChangeController = {
  /** POST /api/projects/:projectSlug/settings/external-change — body { action, keys, expected }. */
  async resolveSettings(req: Request, res: Response): Promise<void> {
    const { projectSlug } = req.params;
    if (!projectSlug) {
      badRequest(res, req.t!('project.validation.slugRequired'));
      return;
    }
    const parsed = settingsBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      badRequest(res, parsed.error.issues[0]?.message ?? 'invalid body');
      return;
    }
    try {
      const updated = await resolveProjectSettingsExternalChange(
        projectSlug,
        parsed.data.action,
        parsed.data.keys,
        parsed.data.expected,
        { originSocketId: originSocketIdOf(req) },
      );
      res.json(updated);
    } catch (error) {
      handleError(req, res, error, 'SETTINGS_EXTERNAL_CHANGE_ERROR');
    }
  },

  /** GET /api/projects/:projectSlug/sessions/:sessionId/permission-external-change */
  async readSessionPermission(req: Request, res: Response): Promise<void> {
    const { projectSlug, sessionId } = req.params;
    if (!projectSlug) {
      badRequest(res, req.t!('project.validation.slugRequired'));
      return;
    }
    if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
      badRequest(res, req.t!('project.validation.invalidSessionId'));
      return;
    }
    try {
      res.json(await projectService.getSessionPermissionExternalChange(projectSlug, sessionId));
    } catch (error) {
      handleError(req, res, error, 'SESSION_PERMISSION_EXTERNAL_CHANGE_ERROR');
    }
  },

  /** POST /api/projects/:projectSlug/sessions/:sessionId/permission-external-change — body { action, expected }. */
  async resolveSessionPermission(req: Request, res: Response): Promise<void> {
    const { projectSlug, sessionId } = req.params;
    if (!projectSlug) {
      badRequest(res, req.t!('project.validation.slugRequired'));
      return;
    }
    if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
      badRequest(res, req.t!('project.validation.invalidSessionId'));
      return;
    }
    const parsed = sessionBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      badRequest(res, parsed.error.issues[0]?.message ?? 'invalid body');
      return;
    }
    try {
      res.json(await projectService.resolveSessionPermissionExternalChange(
        projectSlug,
        sessionId,
        parsed.data.action,
        parsed.data.expected as PermissionMode | null,
      ));
    } catch (error) {
      handleError(req, res, error, 'SESSION_PERMISSION_EXTERNAL_CHANGE_ERROR');
    }
  },
};
