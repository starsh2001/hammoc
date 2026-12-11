/**
 * File System Controller
 * HTTP handlers for file system read and write endpoints.
 * [Source: Story 11.1 - Task 5, Story 11.2 - Task 4]
 */

import { Request, Response } from 'express';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { FILE_SYSTEM_ERRORS } from '@hammoc/shared';
import { projectService } from '../services/projectService.js';
import { fileSystemService } from '../services/fileSystemService.js';
import { grantHtmlPreviewFolder, htmlPreviewAssetBase } from '../services/htmlPreviewAssetService.js';
import { validateReadPathOnDisk } from '../middleware/pathGuard.js';

export const fileSystemController = {
  /**
   * GET /api/projects/:projectSlug/fs/read?path=
   * Read file content within a project.
   */
  async readFile(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const filePath = req.query.path as string;

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!filePath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.readFile(projectRoot, filePath);
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code, message: req.t!('fs.error.fileNotFound') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/fs/raw?path=
   * Serve raw file content with appropriate Content-Type header.
   */
  async readFileRaw(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const filePath = req.query.path as string;

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!filePath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const { stream, size, mimeType } = await fileSystemService.readFileRaw(projectRoot, filePath);

      res.setHeader('Content-Type', mimeType);
      res.setHeader('Content-Length', size);
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      // Scriptable document types get a sandbox CSP: a repo-controlled
      // .html/.svg opened top-level on this URL would otherwise execute with
      // the Hammoc origin's cookies and could call every authenticated API.
      // `sandbox` puts the document in a unique origin with scripts disabled;
      // it does not affect <img>/<video>/fetch consumers of the same bytes.
      const scriptableTypes = ['text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/xml', 'application/xml'];
      if (scriptableTypes.some((t) => mimeType.toLowerCase().startsWith(t))) {
        res.setHeader('Content-Security-Policy', 'sandbox');
      }

      // Support download mode with Content-Disposition header (RFC 5987)
      if (req.query.download === 'true') {
        const fileName = filePath.split('/').pop() || 'download';
        // Escape backslashes and quotes for the ASCII fallback filename
        const asciiName = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/[\\"]/g, '_');
        const encodedName = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
        res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`);
      }

      stream.on('error', (err) => {
        stream.destroy();
        if (!res.headersSent && !res.destroyed) {
          // Clear file-specific headers before sending JSON error
          res.removeHeader('Content-Disposition');
          res.removeHeader('Content-Length');
          res.setHeader('Content-Type', 'application/json');
          res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
            error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
          });
        } else if (!res.destroyed) {
          // Headers already sent — force-close the socket so client sees a network error
          res.destroy(err);
        }
        // If res is already destroyed (client disconnected), do nothing
      });
      // Clean up the file stream if the client disconnects mid-download
      res.on('close', () => { if (!stream.destroyed) stream.destroy(); });
      stream.pipe(res);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code, message: req.t!('fs.error.fileNotFound') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/fs/list?path=
   * List directory entries within a project.
   */
  async listDirectory(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const dirPath = (req.query.path as string) || '.';

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.listDirectory(projectRoot, dirPath);
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code, message: req.t!('fs.error.directoryNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.code) {
        res.status(FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.code, message: req.t!('fs.error.notADirectory') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/fs/tree?path=
   * Get full recursive directory tree within a project.
   */
  async listDirectoryTree(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const dirPath = (req.query.path as string) || '.';

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.listDirectoryTree(projectRoot, dirPath);
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code, message: req.t!('fs.error.directoryNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.code) {
        res.status(FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.code, message: req.t!('fs.error.notADirectory') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/fs/search?query=
   * Search files and directories by name within a project.
   */
  async searchFiles(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const query = req.query.query as string;

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!query || !query.trim()) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.queryRequired') } });
        return;
      }

      const includeHidden = req.query.includeHidden === 'true';
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      // A client that typed on aborts the request; stop walking the tree for it.
      const abort = new AbortController();
      res.on('close', () => { if (!res.writableFinished) abort.abort(); });
      const result = await fileSystemService.searchFiles(projectRoot, query.trim(), 100, includeHidden, abort.signal);
      if (abort.signal.aborted) return;
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
      });
    }
  },

  /**
   * PUT /api/projects/:projectSlug/fs/write?path=
   * Write content to a file within a project.
   * Body: { content: string; expectedMtime?: string; expectedVersion?: string }
   *   expectedMtime / expectedVersion — the ISO 8601 mtime and the content version the
   *   client last observed. When supplied and the file has been modified on disk since
   *   (the version also catches a write that kept the mtime — RU-15.1 v2 #3), the
   *   controller returns 409 STALE_WRITE (with the current mtime and version) so the
   *   UI can surface a conflict dialog.
   */
  async writeFile(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const filePath = req.query.path as string;
      const { content, expectedMtime, expectedVersion } = req.body || {};

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!filePath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }
      if (content === undefined || content === null || typeof content !== 'string') {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.contentRequired') } });
        return;
      }
      if (expectedMtime !== undefined && typeof expectedMtime !== 'string') {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.expectedMtimeType') } });
        return;
      }
      if (expectedVersion !== undefined && typeof expectedVersion !== 'string') {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('auth.validation.invalidRequest') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const originSocketId = req.header('x-hammoc-socket-id')?.trim() || undefined;
      const result = await fileSystemService.writeFile(
        projectRoot,
        filePath,
        content,
        {
          ...(expectedMtime !== undefined ? { expectedMtime } : {}),
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        },
        originSocketId,
      );
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException & { currentMtime?: string; currentVersion?: string };
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === 'INVALID_FILE_NAME') {
        res.status(400).json({ error: { code: 'INVALID_FILE_NAME', message: req.t!('fs.error.invalidFileName') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code, message: req.t!('fs.error.parentNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.STALE_WRITE.code) {
        res.status(FILE_SYSTEM_ERRORS.STALE_WRITE.httpStatus).json({
          error: {
            code: FILE_SYSTEM_ERRORS.STALE_WRITE.code,
            message: req.t!('fs.error.staleWrite'),
            details: {
              currentMtime: nodeError.currentMtime ?? '',
              ...(nodeError.currentVersion !== undefined ? { currentVersion: nodeError.currentVersion } : {}),
            },
          },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.code, message: req.t!('fs.error.writeError') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/fs/create?path=
   * Create a file or directory within a project.
   */
  async createEntry(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const entryPath = req.query.path as string;
      const { type } = req.body || {};
      const entryType = type || 'file';

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!entryPath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }
      if (type !== undefined && type !== 'file' && type !== 'directory') {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.typeRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.createEntry(projectRoot, entryPath, entryType);
      res.status(201).json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === 'INVALID_FILE_NAME') {
        res.status(400).json({ error: { code: 'INVALID_FILE_NAME', message: req.t!('fs.error.invalidFileName') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_ALREADY_EXISTS.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_ALREADY_EXISTS.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_ALREADY_EXISTS.code, message: req.t!('fs.error.fileAlreadyExists') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code, message: req.t!('fs.error.parentNotFound') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.code, message: req.t!('fs.error.writeError') },
      });
    }
  },

  /**
   * DELETE /api/projects/:projectSlug/fs/delete?path=&force=
   * Delete a file or directory within a project.
   */
  async deleteEntry(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const entryPath = req.query.path as string;
      const force = req.query.force === 'true';

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!entryPath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.deleteEntry(projectRoot, entryPath, force);
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code, message: req.t!('fs.error.fileNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PROTECTED_PATH.code) {
        res.status(FILE_SYSTEM_ERRORS.PROTECTED_PATH.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PROTECTED_PATH.code, message: req.t!('fs.error.protectedPath') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.code, message: req.t!('fs.error.writeError') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/fs/copy?sourcePath=&destinationPath=
   * Copy a file or directory within a project.
   */
  async copyEntry(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const sourcePath = req.query.sourcePath as string;
      const destinationPath = req.query.destinationPath as string;

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!sourcePath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }
      if (!destinationPath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.newPathRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.copyEntry(projectRoot, sourcePath, destinationPath);
      res.status(201).json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === 'INVALID_FILE_NAME') {
        res.status(400).json({ error: { code: 'INVALID_FILE_NAME', message: req.t!('fs.error.invalidFileName') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code, message: req.t!('fs.error.fileNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.COPY_TARGET_EXISTS.code) {
        res.status(FILE_SYSTEM_ERRORS.COPY_TARGET_EXISTS.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.COPY_TARGET_EXISTS.code, message: req.t!('fs.error.copyTargetExists') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.COPY_TOO_LARGE.code) {
        res.status(FILE_SYSTEM_ERRORS.COPY_TOO_LARGE.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.COPY_TOO_LARGE.code, message: req.t!('fs.error.copyTooLarge') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code, message: req.t!('fs.error.parentNotFound') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.code, message: req.t!('fs.error.writeError') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/fs/upload?path=
   * Upload files to a directory within a project.
   */
  async uploadFiles(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const targetDir = (req.query.path as string) || '.';

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }

      const files = req.files as Express.Multer.File[] | undefined;
      if (!files || files.length === 0) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.filesRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.uploadFiles(projectRoot, targetDir, files);
      res.status(201).json(result);
    } catch (error) {
      // Multer already wrote the temp files before this handler ran; the
      // service's own cleanup only runs when it is reached. An error before
      // or inside the service must not strand up to 10×10MB in the OS temp
      // dir — unlink best-effort (ENOENT after the service's cleanup is fine).
      const uploaded = (req.files as Express.Multer.File[] | undefined) ?? [];
      await Promise.allSettled(
        uploaded.filter((f) => f.path).map((f) => fsPromises.unlink(f.path).catch(() => {})),
      );
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === 'INVALID_FILE_NAME') {
        res.status(400).json({ error: { code: 'INVALID_FILE_NAME', message: req.t!('fs.error.invalidFileName') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_ALREADY_EXISTS.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_ALREADY_EXISTS.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_ALREADY_EXISTS.code, message: req.t!('fs.error.fileAlreadyExists') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code, message: req.t!('fs.error.directoryNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.code) {
        res.status(FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.code, message: req.t!('fs.error.notADirectory') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.UPLOAD_ERROR.code) {
        res.status(FILE_SYSTEM_ERRORS.UPLOAD_ERROR.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.UPLOAD_ERROR.code, message: req.t!('fs.error.uploadError') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.code, message: req.t!('fs.error.writeError') },
      });
    }
  },

  /**
   * PATCH /api/projects/:projectSlug/fs/rename?path=&newPath=
   * Rename a file or directory within a project.
   */
  async renameEntry(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const entryPath = req.query.path as string;
      const newPath = req.query.newPath as string;

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!entryPath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }
      if (!newPath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.newPathRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.renameEntry(projectRoot, entryPath, newPath);
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === 'INVALID_FILE_NAME') {
        res.status(400).json({ error: { code: 'INVALID_FILE_NAME', message: req.t!('fs.error.invalidFileName') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code, message: req.t!('fs.error.fileNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.RENAME_TARGET_EXISTS.code) {
        res.status(FILE_SYSTEM_ERRORS.RENAME_TARGET_EXISTS.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.RENAME_TARGET_EXISTS.code, message: req.t!('fs.error.renameTargetExists') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code, message: req.t!('fs.error.parentNotFound') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.code, message: req.t!('fs.error.writeError') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/fs/html-preview
   * Echo HTML content back with a relaxed CSP so external resources
   * (Google Fonts, CDN scripts/stylesheets) load inside a sandboxed iframe.
   * With the previewed file's `path`, relative references (`./style.css`,
   * `./logo.png`) resolve against a short-lived, read-only token for that file's
   * folder (RU-12.2 v2 #22) — the sandbox has no origin, so no cookie would let
   * them through.
   */
  async htmlPreview(req: Request, res: Response): Promise<void> {
    const content = req.body?.content;
    if (typeof content !== 'string') {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'content field required' } });
      return;
    }

    let assetBase: string | null = null;
    const filePath = req.body?.path;
    if (typeof filePath === 'string' && filePath) {
      try {
        const projectRoot = await projectService.resolveOriginalPath(req.params.projectSlug);
        // Same rules as reading the file itself.
        const absolutePath = await validateReadPathOnDisk(projectRoot, filePath);
        assetBase = htmlPreviewAssetBase(grantHtmlPreviewFolder(path.dirname(absolutePath)));
      } catch {
        // Unknown project or a refused path — the preview still renders, without local assets.
      }
    }

    const baseTag = assetBase ? `<base href="${assetBase}" target="_blank">` : '<base target="_blank">';
    let result = content;
    // `<head>` only — not `<header>`, which lives in the body.
    const headTag = /<head(?:\s[^>]*)?>/i;
    if (headTag.test(result)) {
      result = result.replace(headTag, (tag) => tag + baseTag);
    } else if (assetBase) {
      // `<head>` may be omitted: the parser opens the implied head for a <base>.
      // Insert it after the prolog (BOM, comments, doctype) and the <html> start tag —
      // anything ahead of the doctype would put the preview in quirks mode.
      const prolog = /^\uFEFF?(?:\s|<!--[\s\S]*?-->)*(?:<!doctype[^>]*>)?(?:\s|<!--[\s\S]*?-->)*(?:<html(?:\s[^>]*)?>)?/i;
      const at = prolog.exec(result)![0].length;
      result = result.slice(0, at) + baseTag + result.slice(at);
    }

    result += `<script>
document.addEventListener('click', function(e) {
  var el = e.target;
  while (el && el.tagName !== 'A') el = el.parentElement;
  if (!el || !el.href) return;
  var raw = el.getAttribute('href') || '';
  if (raw.charAt(0) === '#') {
    // In-page link: the base URL points at the asset folder, so let it scroll here instead.
    e.preventDefault();
    var id = decodeURIComponent(raw.slice(1));
    var target = id ? (document.getElementById(id) || document.getElementsByName(id)[0]) : document.body;
    if (target) target.scrollIntoView();
    return;
  }
  if (el.protocol === location.protocol && el.hostname === location.hostname
      && el.pathname === location.pathname) return;
  e.preventDefault();
  e.stopPropagation();
  window.open(el.href, '_blank', 'noopener');
}, true);
</script>`;

    // The response carries its own sandbox (same flags as the editor's iframe, never
    // allow-same-origin): the iframe's sandbox only holds if the response lands in that iframe,
    // and the previewed document can hand the iframe's name to another same-origin window
    // (RU-12.2 v2 verify13 #31).
    res.setHeader('Content-Security-Policy',
      'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms; ' +
      "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; " +
      "font-src * data:; style-src * 'unsafe-inline'; " +
      "img-src * data: blob:; script-src * 'unsafe-inline' 'unsafe-eval'");
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(result);
  },
};
