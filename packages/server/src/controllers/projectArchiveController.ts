/**
 * ISSUE-195: project archive REST surface — preview and archive a project (under
 * /api/projects/:projectSlug), and the archive list, restore and delete (under
 * /api/project-archives, as an archive outlives its project's place on the list).
 */
import type { Request, Response } from 'express';
import type { ProjectArchiveErrorCode } from '@hammoc/shared';
import {
  archiveProject,
  deleteArchive,
  listArchives,
  previewArchive,
  ProjectArchiveError,
  restoreArchive,
} from '../services/projectArchiveService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('projectArchiveController');

const STATUS: Readonly<Record<ProjectArchiveErrorCode, number>> = {
  'not-found': 404,
  'runner-active': 409,
  'self-protected': 409,
  'nested-project': 409,
  relocation: 409,
  busy: 409,
  changed: 409,
  'target-exists': 409,
  'verify-failed': 500,
  corrupt: 500,
};

function sendError(req: Request, res: Response, err: unknown, fallbackKey: string): void {
  if (err instanceof ProjectArchiveError) {
    res.status(STATUS[err.code]).json({
      error: {
        code: err.code,
        message: req.t!(`projectArchive.error.${err.code}`, { path: err.path ?? '' }),
        ...(err.path ? { path: err.path } : {}),
      },
    });
    return;
  }
  log.error(`${fallbackKey}:`, err);
  res.status(500).json({ error: { code: 'ARCHIVE_ERROR', message: req.t!(`projectArchive.error.${fallbackKey}`) } });
}

export const projectArchiveController = {
  /** GET /api/projects/:projectSlug/archive/preview */
  async preview(req: Request, res: Response): Promise<void> {
    try {
      res.json(await previewArchive(req.params.projectSlug));
    } catch (err) {
      sendError(req, res, err, 'previewFailed');
    }
  },

  /** POST /api/projects/:projectSlug/archive */
  async archive(req: Request, res: Response): Promise<void> {
    try {
      res.json(await archiveProject(req.params.projectSlug));
    } catch (err) {
      sendError(req, res, err, 'archiveFailed');
    }
  },

  /** GET /api/project-archives */
  async list(req: Request, res: Response): Promise<void> {
    try {
      res.json(await listArchives());
    } catch (err) {
      sendError(req, res, err, 'listFailed');
    }
  },

  /** POST /api/project-archives/:archiveId/restore */
  async restore(req: Request, res: Response): Promise<void> {
    try {
      res.json(await restoreArchive(req.params.archiveId));
    } catch (err) {
      sendError(req, res, err, 'restoreFailed');
    }
  },

  /** DELETE /api/project-archives/:archiveId */
  async remove(req: Request, res: Response): Promise<void> {
    try {
      res.json(await deleteArchive(req.params.archiveId));
    } catch (err) {
      sendError(req, res, err, 'deleteFailed');
    }
  },
};
