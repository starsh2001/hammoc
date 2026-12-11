/**
 * RU-10.1.2 v2 #18: POST /api/harness/engine-json/normalize — rewrite a file the
 * engine skips (comments / trailing commas) in the engine's format. Errors map
 * the way the other settings-file writers' do.
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import { HARNESS_ENGINE_JSON_TARGETS } from '@hammoc/shared';
import { normalizeEngineJsonFile } from '../services/harnessEngineJsonService.js';
import { handleError } from './harnessOutputStyleController.js';

const normalizeBodySchema = z
  .object({
    target: z.enum(HARNESS_ENGINE_JSON_TARGETS as unknown as [string, ...string[]]),
    projectSlug: z.string().min(1).optional(),
    expectedVersion: z.string().optional(),
  })
  .refine((b) => b.target === 'user-settings' || b.projectSlug !== undefined, {
    message: 'projectSlug is required for a project file',
  });

export const harnessEngineJsonController = {
  async normalize(req: Request, res: Response): Promise<void> {
    const body = normalizeBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: body.error.issues[0]?.message ?? 'invalid body' } });
      return;
    }
    try {
      res.json(await normalizeEngineJsonFile(body.data as Parameters<typeof normalizeEngineJsonFile>[0]));
    } catch (error) {
      handleError(req, res, error);
    }
  },
};
