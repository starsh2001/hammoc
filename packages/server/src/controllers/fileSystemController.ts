/**
 * File System Controller
 * HTTP handlers for file system read and write endpoints.
 * [Source: Story 11.1 - Task 5, Story 11.2 - Task 4]
 */

import { Request, Response } from 'express';
import { FILE_SYSTEM_ERRORS } from '@hammoc/shared';
import { projectService } from '../services/projectService.js';
import { fileSystemService } from '../services/fileSystemService.js';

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
      const result = await fileSystemService.searchFiles(projectRoot, query.trim(), 100, includeHidden);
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
   * Body: { content: string; expectedMtime?: string }
   *   expectedMtime — the ISO 8601 mtime the client last observed. When supplied and the
   *   file has been modified on disk since, the controller returns 409 STALE_WRITE
   *   (with the current mtime) so the UI can surface a conflict dialog.
   */
  async writeFile(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const filePath = req.query.path as string;
      const { content, expectedMtime } = req.body || {};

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

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.writeFile(projectRoot, filePath, content, expectedMtime);
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException & { currentMtime?: string };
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
            details: { currentMtime: nodeError.currentMtime ?? '' },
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
   */
  async htmlPreview(req: Request, res: Response): Promise<void> {
    const content = req.body?.content;
    if (typeof content !== 'string') {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'content field required' } });
      return;
    }

    let result = content;
    if (/<head[^>]*>/i.test(result)) {
      result = result.replace(/(<head[^>]*>)/i, '$1<base target="_blank">');
    }

    result += `<script>
document.addEventListener('click', function(e) {
  var el = e.target;
  while (el && el.tagName !== 'A') el = el.parentElement;
  if (!el || !el.href) return;
  if (el.protocol === location.protocol && el.hostname === location.hostname
      && el.pathname === location.pathname) return;
  e.preventDefault();
  e.stopPropagation();
  window.open(el.href, '_blank', 'noopener');
}, true);
</script>`;

    res.setHeader('Content-Security-Policy',
      "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; " +
      "font-src * data:; style-src * 'unsafe-inline'; " +
      "img-src * data: blob:; script-src * 'unsafe-inline' 'unsafe-eval'");
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(result);
  },
};
