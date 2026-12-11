/**
 * Story BS-40: Codex project hook approval controller.
 *
 * `GET /api/harness/codex-hooks` reads Codex's verdict on the project's hooks —
 * always 200 with an `availability` once the project resolves. The three POSTs
 * each record ONE confirmed item (a hook approval, its removal, the project
 * trust) through Codex's own config API. There is no batch form. Of these
 * writes only the revoke has an MCP tool (`hammoc_harness_codex_hook_revoke`,
 * R4 — Story 61.14) on the same service function; no other surface (snippets ·
 * runner) reaches them, and approval and project trust stay the screen's.
 *
 * Error mapping mirrors `harnessOnboardingController`: inline `HARNESS_*` codes
 * in the common `{ error: { code, message, details? } }` envelope.
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { codexHookTrustService } from '../services/codexHookTrustService.js';

const querySchema = z
  .object({ projectSlug: z.string().min(1), summary: z.enum(['1', 'true']).optional() })
  .strict();

const approveSchema = z
  .object({
    projectSlug: z.string().min(1),
    key: z.string().min(1).max(4096),
    expectedHash: z.string().min(1).max(256),
    // Checked by the service so a missing flag answers 403 not-acknowledged, not 400.
    acknowledged: z.boolean().optional(),
  })
  .strict();

const revokeSchema = z.object({ projectSlug: z.string().min(1), key: z.string().min(1).max(4096) }).strict();

const trustSchema = z.object({ projectSlug: z.string().min(1), trustTarget: z.string().min(1).max(4096) }).strict();

const MAPPED_CODES = [
  'HARNESS_ROOT_MISSING',
  'HARNESS_PATH_DENIED',
  'HARNESS_FORBIDDEN',
  'HARNESS_HOOK_NOT_FOUND',
  'HARNESS_CODEX_HOOK_CHANGED',
  'HARNESS_STALE_WRITE',
  'HARNESS_CODEX_UNAVAILABLE',
  'HARNESS_WRITE_ERROR',
] as const;

const MESSAGE_KEY: Record<typeof MAPPED_CODES[number], string> = {
  HARNESS_ROOT_MISSING: 'harness.error.rootMissing',
  HARNESS_PATH_DENIED: 'harness.error.pathDenied',
  HARNESS_FORBIDDEN: 'harness.error.forbidden',
  HARNESS_HOOK_NOT_FOUND: 'harness.error.codexHookNotFound',
  HARNESS_CODEX_HOOK_CHANGED: 'harness.error.codexHookChanged',
  HARNESS_STALE_WRITE: 'harness.error.codexConfigStale',
  HARNESS_CODEX_UNAVAILABLE: 'harness.error.codexUnavailable',
  HARNESS_WRITE_ERROR: 'harness.error.codexWriteError',
};

function badRequest(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: { code: 'INVALID_REQUEST', message: error.issues[0]?.message ?? 'invalid request' } });
}

function handleError(req: Request, res: Response, error: unknown): void {
  const nodeError = error as NodeJS.ErrnoException & { cause?: unknown; details?: Record<string, unknown> };
  for (const key of MAPPED_CODES) {
    const entry = HARNESS_ERRORS[key];
    if (nodeError.code !== entry.code) continue;
    const details: Record<string, unknown> = {
      ...(typeof nodeError.cause === 'string' ? { cause: nodeError.cause } : {}),
      ...(nodeError.details ?? {}),
    };
    res.status(entry.httpStatus).json({
      error: {
        code: entry.code,
        message: req.t!(MESSAGE_KEY[key]),
        ...(Object.keys(details).length > 0 ? { details } : {}),
      },
    });
    return;
  }
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('error.internal') } });
}

export const harnessCodexHookController = {
  /** GET /api/harness/codex-hooks?projectSlug=<slug>[&summary=1] */
  async state(req: Request, res: Response): Promise<void> {
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) return badRequest(res, parsed.error);
    try {
      res.json(await codexHookTrustService.getState(parsed.data.projectSlug, { summary: parsed.data.summary !== undefined }));
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** POST /api/harness/codex-hooks/approve { projectSlug, key, expectedHash, acknowledged: true } */
  async approve(req: Request, res: Response): Promise<void> {
    const parsed = approveSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    try {
      res.json(await codexHookTrustService.approve(parsed.data));
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** POST /api/harness/codex-hooks/revoke { projectSlug, key } */
  async revoke(req: Request, res: Response): Promise<void> {
    const parsed = revokeSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    try {
      res.json(await codexHookTrustService.revoke(parsed.data));
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** POST /api/harness/codex-hooks/trust-project { projectSlug, trustTarget } */
  async trustProject(req: Request, res: Response): Promise<void> {
    const parsed = trustSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    try {
      res.json(await codexHookTrustService.trustProject(parsed.data));
    } catch (error) {
      handleError(req, res, error);
    }
  },
};
