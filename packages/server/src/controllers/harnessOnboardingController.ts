/**
 * Story BS-29: harness onboarding status controller.
 *
 * `GET /api/harness/onboarding-status?projectSlug=<slug>` returns the four-axis
 * onboarding verdict. Error mapping mirrors `harnessLintController`: inline
 * `HARNESS_*` codes in the common `{ error: { code, message } }` envelope.
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { harnessOnboardingService } from '../services/harnessOnboardingService.js';

// `engine` omitted = the project's effective default engine (Story BS-33).
const querySchema = z
  .object({ projectSlug: z.string().min(1), engine: z.enum(['claude', 'codex']).optional() })
  .strict();

const MAPPED_CODES = ['HARNESS_ROOT_MISSING', 'HARNESS_PATH_DENIED'] as const;

const MESSAGE_KEY: Record<typeof MAPPED_CODES[number], string> = {
  HARNESS_ROOT_MISSING: 'harness.error.rootMissing',
  HARNESS_PATH_DENIED: 'harness.error.pathDenied',
};

export const harnessOnboardingController = {
  /** GET /api/harness/onboarding-status?projectSlug=<slug>[&engine=claude|codex] */
  async status(req: Request, res: Response): Promise<void> {
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) {
      const msg = parsed.error.issues[0]?.message ?? 'invalid query';
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: msg } });
      return;
    }

    try {
      res.json(await harnessOnboardingService.getStatus(parsed.data.projectSlug, parsed.data.engine));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      for (const key of MAPPED_CODES) {
        const entry = HARNESS_ERRORS[key];
        if (code === entry.code) {
          res.status(entry.httpStatus).json({
            error: { code: entry.code, message: req.t!(MESSAGE_KEY[key]) },
          });
          return;
        }
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('error.internal') } });
    }
  },
};
