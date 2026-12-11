/**
 * Story BS-27: Harness output style list / apply controller.
 *
 * Thin Express handlers on top of `harnessOutputStyleService`, with the same
 * inline error mapping as the plugin controller (no global error middleware).
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import { HARNESS_ERRORS, HARNESS_OUTPUT_STYLE_TARGETS } from '@hammoc/shared';
import { harnessOutputStyleService } from '../services/harnessOutputStyleService.js';

const projectSlugQuery = z.object({
  projectSlug: z.string().min(1),
});

const applyBodySchema = z.object({
  target: z.enum(HARNESS_OUTPUT_STYLE_TARGETS as unknown as [string, ...string[]]),
  style: z.string().min(1).nullable(),
  expectedMtime: z.string().optional(),
  expectedVersion: z.string().optional(),
});

const MAPPED_CODES = [
  'HARNESS_PATH_DENIED',
  'HARNESS_FORBIDDEN',
  'HARNESS_FILE_NOT_FOUND',
  'HARNESS_NOT_A_FILE',
  'HARNESS_ROOT_MISSING',
  'HARNESS_PARENT_NOT_FOUND',
  'HARNESS_STALE_WRITE',
  'HARNESS_PARSE_ERROR',
  'HARNESS_ENGINE_UNREADABLE',
  'HARNESS_SECRET_ON_SHARED',
] as const;

const MESSAGE_KEY: Record<typeof MAPPED_CODES[number], string> = {
  HARNESS_PATH_DENIED: 'harness.error.pathDenied',
  HARNESS_FORBIDDEN: 'harness.error.forbidden',
  HARNESS_FILE_NOT_FOUND: 'harness.error.fileNotFound',
  HARNESS_NOT_A_FILE: 'harness.error.notAFile',
  HARNESS_ROOT_MISSING: 'harness.error.rootMissing',
  HARNESS_PARENT_NOT_FOUND: 'harness.error.parentNotFound',
  HARNESS_STALE_WRITE: 'harness.error.staleWrite',
  HARNESS_PARSE_ERROR: 'harness.error.parseError',
  HARNESS_ENGINE_UNREADABLE: 'harness.error.engineUnreadable',
  HARNESS_SECRET_ON_SHARED: 'harness.error.secretOnShared',
};

/** Also maps the transcript retention panel's errors (the same settings-file writes). */
export function handleError(req: Request, res: Response, error: unknown): void {
  const nodeError = error as NodeJS.ErrnoException & {
    currentMtime?: string;
    currentVersion?: string;
    relativePath?: string;
    lines?: number[];
    localSiblingExists?: boolean;
  };
  for (const key of MAPPED_CODES) {
    const entry = HARNESS_ERRORS[key];
    if (nodeError.code === entry.code) {
      const body: { code: string; message: string; details?: Record<string, unknown> } = {
        code: entry.code,
        message: req.t ? req.t(MESSAGE_KEY[key]) : entry.code,
      };
      if (key === 'HARNESS_STALE_WRITE') {
        body.details = {
          currentMtime: nodeError.currentMtime ?? '',
          ...(nodeError.currentVersion !== undefined ? { currentVersion: nodeError.currentVersion } : {}),
        };
      }
      if (key === 'HARNESS_SECRET_ON_SHARED') {
        body.details = {
          relativePath: nodeError.relativePath ?? '',
          ...(nodeError.lines ? { lines: nodeError.lines } : {}),
          ...(nodeError.localSiblingExists !== undefined ? { localSiblingExists: nodeError.localSiblingExists } : {}),
        };
      }
      res.status(entry.httpStatus).json({ error: body });
      return;
    }
  }
  res.status(HARNESS_ERRORS.HARNESS_WRITE_ERROR.httpStatus).json({
    error: {
      code: HARNESS_ERRORS.HARNESS_WRITE_ERROR.code,
      message: req.t ? req.t('harness.error.writeError') : HARNESS_ERRORS.HARNESS_WRITE_ERROR.code,
    },
  });
}

function badRequest(res: Response, message: string | undefined, fallback: string): void {
  res.status(400).json({ error: { code: 'INVALID_REQUEST', message: message ?? fallback } });
}

export const harnessOutputStyleController = {
  /** GET /api/harness/output-styles?projectSlug= */
  async list(req: Request, res: Response): Promise<void> {
    const query = projectSlugQuery.safeParse(req.query);
    if (!query.success) {
      badRequest(res, query.error.issues[0]?.message, 'invalid query');
      return;
    }
    try {
      res.json(await harnessOutputStyleService.list(query.data.projectSlug));
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** PUT /api/harness/output-styles/active?projectSlug= */
  async apply(req: Request, res: Response): Promise<void> {
    const query = projectSlugQuery.safeParse(req.query);
    if (!query.success) {
      badRequest(res, query.error.issues[0]?.message, 'invalid query');
      return;
    }
    const body = applyBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      badRequest(res, body.error.issues[0]?.message, 'invalid body');
      return;
    }
    try {
      const result = await harnessOutputStyleService.apply(
        body.data as Parameters<typeof harnessOutputStyleService.apply>[0],
        query.data.projectSlug,
      );
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },
};
