/**
 * File System Routes
 * Endpoints for file reading, writing, and management within projects.
 * [Source: Story 11.1 - Task 6, Story 11.2 - Task 5]
 */

import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import multer from 'multer';
import i18next from '../i18n.js';
import { fileSystemController } from '../controllers/fileSystemController.js';

const router = Router();

// Write body size limit: the editor saves any text file the user chose to open in full,
// however large (the read side never cuts it), so the body limit sits above what a
// JavaScript string can hold instead of at an editor-sized number.
const largeBodyParser = express.json({ limit: '1gb' });

// File upload middleware: 10MB per file, max 10 files
// Uses disk storage to avoid holding large buffers in memory
const upload = multer({
  storage: multer.diskStorage({}),
  limits: { fileSize: 10 * 1024 * 1024, files: 10 },
  // Browsers send multipart filenames as raw UTF-8; multer's latin1 default
  // stored "한글.txt" as mojibake. Decode as UTF-8.
  defParamCharset: 'utf8',
});

// Wrapper to convert multer errors to JSON responses
function handleUpload(req: Request, res: Response, next: NextFunction) {
  upload.array('files')(req, res, (err: unknown) => {
    if (err && err instanceof Error && 'code' in err) {
      const code = (err as Error & { code: string }).code;
      const t = i18next.getFixedT(req.language || 'en');
      const multerI18nKeys: Record<string, string> = {
        LIMIT_FILE_SIZE: 'fs.error.uploadLimitFileSize',
        LIMIT_FILE_COUNT: 'fs.error.uploadLimitFileCount',
        LIMIT_UNEXPECTED_FILE: 'fs.error.uploadLimitUnexpectedFile',
      };
      if (multerI18nKeys[code]) {
        res.status(400).json({
          error: { code: 'UPLOAD_ERROR', message: t(multerI18nKeys[code]) },
        });
        return;
      }
    }
    if (err) {
      const t = i18next.getFixedT(req.language || 'en');
      res.status(500).json({
        error: { code: 'UPLOAD_ERROR', message: t('fs.error.uploadError') },
      });
      return;
    }
    next();
  });
}

// HTML preview echo (returns posted content as text/html with relaxed CSP). The editor posts
// the whole text it holds — a file opened in full can be tens of MB (inlined media) — so the
// limit follows the write side's. An over-limit body would come back as a JSON 413 under the
// app-wide `frame-ancestors 'none'`, which the browser shows in the preview frame only as
// "localhost refused to connect".
router.post('/:projectSlug/fs/html-preview', express.urlencoded({ extended: false, limit: '1gb' }), fileSystemController.htmlPreview);

// Read routes (Story 11.1)
router.get('/:projectSlug/fs/read', fileSystemController.readFile);
router.get('/:projectSlug/fs/raw', fileSystemController.readFileRaw);
router.get('/:projectSlug/fs/list', fileSystemController.listDirectory);
router.get('/:projectSlug/fs/locate', fileSystemController.locatePath);
// Story BS-49: openings past a security block, after the person's warning dialog.
router.post('/:projectSlug/fs/network-grant', express.json(), fileSystemController.grantNetworkPath);
router.post('/:projectSlug/fs/html-preview/revoke', express.json(), fileSystemController.revokeHtmlPreview);
router.get('/:projectSlug/external-image', fileSystemController.relayExternalImage);
router.get('/:projectSlug/fs/tree', fileSystemController.listDirectoryTree);
router.get('/:projectSlug/fs/search', fileSystemController.searchFiles);

// Write routes (Story 11.2)
router.put('/:projectSlug/fs/write', largeBodyParser, fileSystemController.writeFile);
router.post('/:projectSlug/fs/create', largeBodyParser, fileSystemController.createEntry);
router.delete('/:projectSlug/fs/delete', fileSystemController.deleteEntry);
router.patch('/:projectSlug/fs/rename', fileSystemController.renameEntry);

// Copy and upload routes
router.post('/:projectSlug/fs/copy', fileSystemController.copyEntry);
router.post('/:projectSlug/fs/upload', handleUpload, fileSystemController.uploadFiles);

export default router;
