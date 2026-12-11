import { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { BOARD_ISSUE_SEVERITIES, BOARD_ISSUE_TYPES, BOARD_SETTABLE_STATUSES } from '@hammoc/shared';
import { projectService } from '../services/projectService.js';
import { issueService } from '../services/issueService.js';
import { boardService } from '../services/boardService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('boardController');

const rawUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  defParamCharset: 'utf8', // UTF-8 filenames (multer defaults to latin1)
}).single('file');

/** Wraps multer middleware to catch MulterError and return structured JSON */
export function attachmentUpload(req: Request, res: Response, next: NextFunction): void {
  rawUpload(req, res, (err: unknown) => {
    if (err) {
      if ((err as { code?: string }).code === 'LIMIT_FILE_SIZE') {
        res.status(400).json({ error: { code: 'FILE_TOO_LARGE', message: req.t!('board.validation.fileTooLarge') } });
        return;
      }
      res.status(400).json({ error: { code: 'UPLOAD_ERROR', message: (err as Error).message || 'Upload failed' } });
      return;
    }
    next();
  });
}

// Story 61.3: the input vocabularies are shared with the Hammoc board tools' schemas.
const VALID_SEVERITIES: readonly string[] = BOARD_ISSUE_SEVERITIES;
const VALID_ISSUE_TYPES: readonly string[] = BOARD_ISSUE_TYPES;
const VALID_STATUSES: readonly string[] = BOARD_SETTABLE_STATUSES;

export const boardController = {
  async getBoard(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const { config, cardOrder } = await boardService.readBoardLayout(projectRoot);
      const result = await issueService.getBoard(projectRoot);
      res.json({ ...result, config, ...(cardOrder && { cardOrder }) });
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('board.error.projectNotFound', { value: req.params.projectSlug }) } });
        return;
      }
      log.warn(`Board load failed for ${req.params.projectSlug} (${nodeError.code ?? 'no code'}):`, nodeError.message);
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },

  async getNextNum(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const type = req.query.type as string;
      if (type !== 'BS' && type !== 'epic') {
        res.status(400).json({ error: { code: 'INVALID_TYPE', message: 'type must be BS or epic' } });
        return;
      }
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const nextNum = await issueService.getNextNum(projectRoot, type);
      res.json({ nextNum });
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('board.error.projectNotFound', { value: req.params.projectSlug }) } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },

  async listIssues(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const issues = await issueService.listIssues(projectRoot);
      res.json({ issues });
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('board.error.projectNotFound', { value: req.params.projectSlug }) } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },

  async createIssue(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const { title, description, severity, issueType } = req.body;

      if (!title || typeof title !== 'string' || !title.trim()) {
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: req.t!('board.validation.titleRequired') } });
        return;
      }

      if (severity && !VALID_SEVERITIES.includes(severity)) {
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: req.t!('board.validation.invalidSeverity', { value: severity }) } });
        return;
      }

      if (issueType && !VALID_ISSUE_TYPES.includes(issueType)) {
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: req.t!('board.validation.invalidIssueType', { value: issueType }) } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const item = await issueService.createIssue(projectRoot, { title: title.trim(), description, severity, issueType });
      res.status(201).json(item);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('board.error.projectNotFound', { value: req.params.projectSlug }) } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },

  async updateIssue(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug, issueId } = req.params;
      const { severity, issueType, status } = req.body;

      if (severity && !VALID_SEVERITIES.includes(severity)) {
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: req.t!('board.validation.invalidSeverity', { value: severity }) } });
        return;
      }

      if (issueType && !VALID_ISSUE_TYPES.includes(issueType)) {
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: req.t!('board.validation.invalidIssueType', { value: issueType }) } });
        return;
      }

      if (status && !VALID_STATUSES.includes(status)) {
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: req.t!('board.validation.invalidStatus', { value: status }) } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const item = await issueService.updateIssue(projectRoot, issueId, req.body);
      res.json(item);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('board.error.projectNotFound', { value: req.params.projectSlug }) } });
        return;
      }
      if (nodeError.code === 'ISSUE_NOT_FOUND') {
        res.status(404).json({ error: { code: 'ISSUE_NOT_FOUND', message: req.t!('board.error.issueNotFound', { value: req.params.issueId }) } });
        return;
      }
      if (nodeError.code === 'INVALID_ISSUE_ID') {
        res.status(400).json({ error: { code: 'INVALID_ISSUE_ID', message: req.t!('board.validation.invalidIssueId') } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },

  async updateStoryStatus(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug, storyId } = req.params;
      const { status, expectedStatus } = req.body;

      if (!status || !VALID_STATUSES.includes(status)) {
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: req.t!('board.validation.invalidStatus', { value: status }) } });
        return;
      }
      if (expectedStatus !== undefined && typeof expectedStatus !== 'string') {
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: req.t!('board.validation.invalidStatus', { value: String(expectedStatus) }) } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      await issueService.updateStoryStatus(projectRoot, storyId, status, expectedStatus);
      res.json({ message: 'Story status updated' });
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('board.error.projectNotFound', { value: req.params.projectSlug }) } });
        return;
      }
      if (nodeError.code === 'STORY_NOT_FOUND') {
        res.status(404).json({ error: { code: 'STORY_NOT_FOUND', message: req.t!('board.error.storyNotFound', { value: req.params.storyId }) } });
        return;
      }
      if (nodeError.code === 'STORY_STATUS_CONFLICT') {
        res.status(409).json({ error: { code: 'STORY_STATUS_CONFLICT', message: req.t!('board.error.storyStatusConflict', { value: req.params.storyId }) } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },

  async deleteIssue(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug, issueId } = req.params;
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      await issueService.deleteIssue(projectRoot, issueId);
      res.json({ message: req.t!('board.success.issueDeleted') });
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('board.error.projectNotFound', { value: req.params.projectSlug }) } });
        return;
      }
      if (nodeError.code === 'ISSUE_NOT_FOUND') {
        res.status(404).json({ error: { code: 'ISSUE_NOT_FOUND', message: req.t!('board.error.issueNotFound', { value: req.params.issueId }) } });
        return;
      }
      if (nodeError.code === 'INVALID_ISSUE_ID') {
        res.status(400).json({ error: { code: 'INVALID_ISSUE_ID', message: req.t!('board.validation.invalidIssueId') } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },

  async legacyIssueCount(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const count = await issueService.countLegacyIssues(projectRoot);
      res.json({ count });
    } catch {
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },

  async migrateIssues(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const migrated = await issueService.migrateIssues(projectRoot);
      res.json({ migrated });
    } catch {
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },

  async uploadAttachment(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug, issueId } = req.params;
      if (!req.file) {
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: req.t!('board.validation.fileRequired') } });
        return;
      }
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const attachment = await issueService.addAttachment(projectRoot, issueId, {
        originalname: req.file.originalname,
        buffer: req.file.buffer,
        mimetype: req.file.mimetype,
        size: req.file.size,
      });
      res.status(201).json({ attachment });
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('board.error.projectNotFound', { value: req.params.projectSlug }) } });
        return;
      }
      if (nodeError.code === 'ISSUE_NOT_FOUND') {
        res.status(404).json({ error: { code: 'ISSUE_NOT_FOUND', message: req.t!('board.error.issueNotFound', { value: req.params.issueId }) } });
        return;
      }
      if (nodeError.code === 'INVALID_ISSUE_ID') {
        res.status(400).json({ error: { code: 'INVALID_ISSUE_ID', message: req.t!('board.validation.invalidIssueId') } });
        return;
      }
      if (nodeError.code === 'INVALID_FILE_TYPE') {
        res.status(400).json({ error: { code: 'INVALID_FILE_TYPE', message: req.t!('board.validation.invalidFileType') } });
        return;
      }
      if (nodeError.code === 'FILE_TOO_LARGE') {
        res.status(400).json({ error: { code: 'FILE_TOO_LARGE', message: req.t!('board.validation.fileTooLarge') } });
        return;
      }
      if (nodeError.code === 'MAX_ATTACHMENTS') {
        res.status(400).json({ error: { code: 'MAX_ATTACHMENTS', message: req.t!('board.validation.maxAttachments') } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },

  async listAttachments(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug, issueId } = req.params;
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const attachments = await issueService.listAttachments(projectRoot, issueId);
      res.json({ attachments });
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('board.error.projectNotFound', { value: req.params.projectSlug }) } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },

  async serveAttachment(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug, issueId, filename } = req.params;
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const filePath = await issueService.resolveAttachmentPath(projectRoot, issueId, filename);
      if (!filePath) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Attachment not found' } });
        return;
      }
      // The /fs/raw guard (RU-13 #14): a repo-controlled .html/.svg in the attachments folder,
      // opened top-level here, must not run as a Hammoc-origin document. Attachments are shown
      // through <img>, which the sandbox does not affect (RU-09.1.2 v2 #2).
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', 'sandbox');
      res.sendFile(filePath);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('board.error.projectNotFound', { value: req.params.projectSlug }) } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },

  async deleteAttachment(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug, issueId, filename } = req.params;
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      await issueService.removeAttachment(projectRoot, issueId, filename);
      res.json({ message: 'Attachment deleted' });
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('board.error.projectNotFound', { value: req.params.projectSlug }) } });
        return;
      }
      if (nodeError.code === 'ISSUE_NOT_FOUND') {
        res.status(404).json({ error: { code: 'ISSUE_NOT_FOUND', message: req.t!('board.error.issueNotFound', { value: req.params.issueId }) } });
        return;
      }
      if (nodeError.code === 'INVALID_ISSUE_ID') {
        res.status(400).json({ error: { code: 'INVALID_ISSUE_ID', message: req.t!('board.validation.invalidIssueId') } });
        return;
      }
      if (nodeError.code === 'INVALID_FILENAME') {
        res.status(400).json({ error: { code: 'INVALID_FILENAME', message: req.t!('board.validation.invalidFilename') } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: req.t!('board.error.internal') } });
    }
  },
};
