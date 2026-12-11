/**
 * Transcript retention (`cleanupPeriodDays`) read / update controller — thin
 * handlers on top of `harnessTranscriptRetentionService`, mapping errors the
 * way the output style controller does (both write a settings.json key).
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import { harnessTranscriptRetentionService } from '../services/harnessTranscriptRetentionService.js';
import { transcriptRetentionDaysSchema } from '../utils/harnessRequestSchemas.js';
import { handleError } from './harnessOutputStyleController.js';

const projectSlugQuery = z.object({
  projectSlug: z.string().min(1),
});

const updateBodySchema = z.object({
  days: transcriptRetentionDaysSchema,
  expectedMtime: z.string().optional(),
  expectedVersion: z.string().optional(),
});

function badRequest(res: Response, message: string | undefined, fallback: string): void {
  res.status(400).json({ error: { code: 'INVALID_REQUEST', message: message ?? fallback } });
}

export const harnessTranscriptRetentionController = {
  /** GET /api/harness/transcript-retention?projectSlug= */
  async get(req: Request, res: Response): Promise<void> {
    const query = projectSlugQuery.safeParse(req.query);
    if (!query.success) {
      badRequest(res, query.error.issues[0]?.message, 'invalid query');
      return;
    }
    try {
      res.json(await harnessTranscriptRetentionService.get(query.data.projectSlug));
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** PUT /api/harness/transcript-retention?projectSlug= */
  async update(req: Request, res: Response): Promise<void> {
    const query = projectSlugQuery.safeParse(req.query);
    if (!query.success) {
      badRequest(res, query.error.issues[0]?.message, 'invalid query');
      return;
    }
    const body = updateBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      badRequest(res, body.error.issues[0]?.message, 'invalid body');
      return;
    }
    try {
      res.json(await harnessTranscriptRetentionService.update(body.data, query.data.projectSlug));
    } catch (error) {
      handleError(req, res, error);
    }
  },
};
