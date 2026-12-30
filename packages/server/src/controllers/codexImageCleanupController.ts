/**
 * ISSUE-196: Codex image cleanup REST surface (mounted under /api): the preview, the round's
 * state, start and cancel. The round runs in the background; the screen polls the state.
 */
import type { Request, Response } from 'express';
import { codexImageCleanupService } from '../services/codexImageCleanupService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('codexImageCleanupController');

function idleDaysOf(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(n) ? n : undefined;
}

export const codexImageCleanupController = {
  /** GET /api/codex/image-cleanup/preview?idleDays= */
  async preview(req: Request, res: Response): Promise<void> {
    try {
      res.json(await codexImageCleanupService.preview(idleDaysOf(req.query.idleDays)));
    } catch (err) {
      log.error('preview failed:', err);
      res.status(500).json({ error: { code: 'CODEX_IMAGE_CLEANUP_ERROR', message: req.t!('codexImageCleanup.error.previewFailed') } });
    }
  },

  /** GET /api/codex/image-cleanup */
  state(_req: Request, res: Response): void {
    res.json(codexImageCleanupService.getState());
  },

  /** POST /api/codex/image-cleanup { idleDays? } */
  async start(req: Request, res: Response): Promise<void> {
    try {
      const started = await codexImageCleanupService.start(idleDaysOf((req.body as { idleDays?: unknown } | undefined)?.idleDays));
      if ('blocked' in started) {
        res.status(409).json({
          error: { code: started.blocked, message: req.t!(`codexImageCleanup.error.${started.blocked}`) },
        });
        return;
      }
      res.status(202).json(started.state);
    } catch (err) {
      log.error('start failed:', err);
      res.status(500).json({ error: { code: 'CODEX_IMAGE_CLEANUP_ERROR', message: req.t!('codexImageCleanup.error.startFailed') } });
    }
  },

  /** POST /api/codex/image-cleanup/cancel */
  cancel(_req: Request, res: Response): void {
    res.json(codexImageCleanupService.cancel());
  },
};
