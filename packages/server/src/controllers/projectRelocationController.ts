/**
 * Story BS-35: project relocation endpoints.
 *
 *   POST   /api/projects/:projectSlug/relocate/plan   { to }                       → RelocationPlanResponse
 *   POST   /api/projects/:projectSlug/relocate        { to, confirmRecentWrites? } → RelocationStartResponse
 *   GET    /api/relocations?state=unfinished | ?projectSlug=<slug>                 → RelocationListResponse
 *   GET    /api/relocations/events?epoch=<e>&after=<n>                             → RelocationEventsResponse
 *   POST   /api/relocations/:journalId/undo                                        → RelocationStartResponse
 *   DELETE /api/relocations/:journalId/backup                                      → RelocationForgetResponse
 *
 * Refusals the request itself can fix (a blocker, a bad destination…) answer 200 with
 * `rejected` + `details` — the backup run/restore shape — so the dialog renders them
 * as guidance, not as a failed request. Only a malformed body is a 400.
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { RelocationListResponse } from '@hammoc/shared';
import { getProjectRelocationService } from '../services/projectRelocationService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('projectRelocationController');

const planSchema = z.object({ to: z.string().min(1) });
const applySchema = z.object({ to: z.string().min(1), confirmRecentWrites: z.boolean().optional() });
const listSchema = z.object({ state: z.literal('unfinished').optional(), projectSlug: z.string().min(1).optional() });
const eventsSchema = z.object({ epoch: z.string().min(1).optional(), after: z.coerce.number().int().min(0).optional() });

function invalid(req: Request, res: Response): void {
  res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('project.relocation.invalidRequest') } });
}

function failed(req: Request, res: Response, error: unknown): void {
  log.error(`relocation request failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  res.status(500).json({ error: { code: 'RELOCATION_ERROR', message: req.t!('project.relocation.failed') } });
}

export const projectRelocationController = {
  async plan(req: Request, res: Response): Promise<void> {
    const parsed = planSchema.safeParse(req.body);
    if (!parsed.success) return invalid(req, res);
    try {
      const service = await getProjectRelocationService();
      res.json(await service.plan(req.params.projectSlug, parsed.data.to));
    } catch (error) {
      failed(req, res, error);
    }
  },

  async apply(req: Request, res: Response): Promise<void> {
    const parsed = applySchema.safeParse(req.body);
    if (!parsed.success) return invalid(req, res);
    try {
      const service = await getProjectRelocationService();
      res.json(await service.apply(req.params.projectSlug, parsed.data));
    } catch (error) {
      failed(req, res, error);
    }
  },

  async list(req: Request, res: Response): Promise<void> {
    const parsed = listSchema.safeParse(req.query);
    if (!parsed.success) return invalid(req, res);
    try {
      const service = await getProjectRelocationService();
      const response: RelocationListResponse = { relocations: await service.list(parsed.data) };
      res.json(response);
    } catch (error) {
      failed(req, res, error);
    }
  },

  async events(req: Request, res: Response): Promise<void> {
    const parsed = eventsSchema.safeParse(req.query);
    if (!parsed.success) return invalid(req, res);
    try {
      const service = await getProjectRelocationService();
      const { epoch, after } = parsed.data;
      res.json(service.finishedSince(epoch !== undefined && after !== undefined ? { epoch, after } : undefined));
    } catch (error) {
      failed(req, res, error);
    }
  },

  async undo(req: Request, res: Response): Promise<void> {
    try {
      const service = await getProjectRelocationService();
      res.json(await service.undo(req.params.journalId));
    } catch (error) {
      failed(req, res, error);
    }
  },

  async forgetBackup(req: Request, res: Response): Promise<void> {
    try {
      const service = await getProjectRelocationService();
      const result = await service.forgetBackup(req.params.journalId);
      if ('rejected' in result) {
        const status = result.rejected === 'not-found' ? 404 : 409;
        res.status(status).json({
          error: { code: `RELOCATION_${result.rejected.toUpperCase().replace(/-/g, '_')}`, message: req.t!(`project.relocation.forget.${result.rejected}`) },
        });
        return;
      }
      res.json(result);
    } catch (error) {
      failed(req, res, error);
    }
  },
};
