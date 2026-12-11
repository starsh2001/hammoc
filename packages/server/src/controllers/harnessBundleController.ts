/**
 * Story 30.5 (Task B): Harness Export/Import bundle controller.
 *
 * Four endpoints in `routes/harness.ts` mount onto this controller:
 *   - POST /api/harness/bundle/export
 *   - POST /api/harness/bundle/import/preview   (multipart/form-data)
 *   - POST /api/harness/bundle/import/apply
 *   - GET  /api/harness/bundle/plugin-deps
 *
 * Validation:
 *   - Request bodies / query strings flow through the Zod schemas in
 *     `harnessBundleSchema.ts` (Task 4 prerequisite). The schemas reject
 *     `included-explicit` without `acknowledgedSecretInclusion: true` via
 *     refine (AC2.d-2).
 *   - The import preview path refuses non-multipart requests with 415 so the
 *     client clearly distinguishes "you sent JSON instead of a file".
 *   - Apply against a non-compatible bundle (future / invalid / malformed)
 *     surfaces 422 with the original compatibility detail (AC5).
 *   - ZIP-slip / path-traversal entries surface as 400 carrying
 *     `HARNESS_BUNDLE_UNSAFE_PATH` (AC9).
 *   - A bundle that inflates past the server's ceiling surfaces as 413
 *     `HARNESS_BUNDLE_TOO_LARGE`; an apply whose targets changed after the
 *     preview surfaces as 409 `HARNESS_BUNDLE_STALE` (RU-10.2.1 #9 · #12).
 *   - An apply into a `settings.json` / `.mcp.json` that is not JSONC
 *     surfaces as 422 `HARNESS_PARSE_ERROR` naming the file.
 *
 * Response envelopes match the existing harness controllers — error path
 * uses `{ error: { code, message, details? } }`. The client shows `message`
 * as-is, so every message a user can reach goes through `req.t()` in the
 * request's language (`harness.bundle.error.*`); a 500's internal cause
 * travels in `details.cause` (RU-10.2.1 #17).
 */

import { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  exportBundleRequestSchema,
  importApplyRequestSchema,
  pluginDepsQuerySchema,
} from '../utils/harnessBundleSchema.js';
import {
  BundleTooLargeError,
  harnessBundleService,
  StaleBundleTargetError,
  type ImportInput,
  type UnparseableSettingsError,
} from '../services/harnessBundleService.js';
import { UnsafeBundlePathError } from '../utils/assertSafeBundlePath.js';
import { HARNESS_ERRORS, type ImportItemAction } from '@hammoc/shared';

// ----- multer middleware (memory storage; ZIP small enough to keep in RAM) -

const MAX_BUNDLE_BYTES = 50 * 1024 * 1024; // 50MB hard ceiling

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BUNDLE_BYTES, files: 1 },
  defParamCharset: 'utf8', // UTF-8 filenames (multer defaults to latin1)
});

const megabytes = (bytes: number): string => `${bytes / (1024 * 1024)}MB`;

function msg(req: Request, key: string, options?: Record<string, unknown>): string {
  return req.t!(`harness.bundle.error.${key}`, options);
}

export function handleBundleUpload(req: Request, res: Response, next: NextFunction): void {
  const contentType = req.headers['content-type'] ?? '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    res.status(415).json({
      error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: msg(req, 'notMultipart') },
    });
    return;
  }
  upload.single('file')(req, res, (err: unknown) => {
    if (err && err instanceof Error && 'code' in err) {
      const code = (err as Error & { code: string }).code;
      if (code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({
          error: {
            code: 'UPLOAD_TOO_LARGE',
            message: msg(req, 'uploadTooLarge', { limit: megabytes(MAX_BUNDLE_BYTES) }),
          },
        });
        return;
      }
      if (code === 'LIMIT_UNEXPECTED_FILE') {
        res.status(400).json({
          error: { code: 'UPLOAD_UNEXPECTED_FIELD', message: msg(req, 'uploadUnexpectedField') },
        });
        return;
      }
    }
    if (err) {
      res.status(500).json({
        error: {
          code: 'UPLOAD_ERROR',
          message: msg(req, 'uploadFailed'),
          details: { cause: (err as Error).message },
        },
      });
      return;
    }
    next();
  });
}

/**
 * Errors the service throws with a user-facing meaning, shared by preview and
 * apply. Returns false for anything else so the caller sends its own 500.
 */
function sendKnownImportError(req: Request, res: Response, error: unknown): boolean {
  if (error instanceof UnsafeBundlePathError) {
    res.status(400).json({
      error: {
        code: error.code,
        message: msg(req, 'unsafePath', { path: error.relativePath }),
        details: { relativePath: error.relativePath },
      },
    });
    return true;
  }
  if (error instanceof BundleTooLargeError) {
    res.status(413).json({
      error: { code: error.code, message: msg(req, 'tooLarge', { limit: megabytes(error.limitBytes) }) },
    });
    return true;
  }
  if (error instanceof StaleBundleTargetError) {
    res.status(409).json({
      error: {
        code: error.code,
        message: msg(req, 'stale', { path: error.relativePath }),
        details: { relativePath: error.relativePath },
      },
    });
    return true;
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (code === HARNESS_ERRORS.HARNESS_PARSE_ERROR.code) {
    const { fileName } = error as UnparseableSettingsError;
    res.status(HARNESS_ERRORS.HARNESS_PARSE_ERROR.httpStatus).json({
      error: {
        code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
        message: msg(req, 'settingsParse', { file: fileName }),
        details: { fileName },
      },
    });
    return true;
  }
  if (code === 'PROJECT_NOT_FOUND') {
    res.status(404).json({
      error: { code: 'PROJECT_NOT_FOUND', message: msg(req, 'projectNotFound') },
    });
    return true;
  }
  return false;
}

// ----- Zod request schemas (server-side refine for the export endpoint) ----

const exportBodySchema = exportBundleRequestSchema
  .extend({
    acknowledgedSecretInclusion: z.boolean().optional(),
  })
  .refine(
    (v) => v.secretsPolicy !== 'included-explicit' || v.acknowledgedSecretInclusion === true,
    {
      message: 'acknowledgedSecretInclusion must be true when secretsPolicy === "included-explicit"',
      path: ['acknowledgedSecretInclusion'],
    },
  );

const applyBodySchema = importApplyRequestSchema.extend({
  projectSlug: z.string().min(1),
});

const previewMultipartSchema = z.object({
  projectSlug: z.string().min(1),
});

// ----- Controller surface ---------------------------------------------------

export const harnessBundleController = {
  /** POST /api/harness/bundle/export */
  async export(req: Request, res: Response): Promise<void> {
    const parsed = exportBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: parsed.error.issues[0]?.message ?? 'invalid body',
          details: { issues: parsed.error.issues },
        },
      });
      return;
    }
    try {
      const result = await harnessBundleService.export({
        projectSlug: parsed.data.projectSlug,
        includes: parsed.data.includes,
        secretsPolicy: parsed.data.secretsPolicy,
        acknowledgedSecretInclusion: parsed.data.acknowledgedSecretInclusion,
      });

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${result.filename}"`,
      );
      res.setHeader('X-Hammoc-Secrets-Removed', String(result.secretsRemovedCount));
      res.setHeader('X-Hammoc-Secrets-Replaced', String(result.secretsReplacedCount));
      res.setHeader('X-Hammoc-Has-Plaintext-Secrets', String(result.hadPlaintextSecrets));
      res.status(200).send(result.zipBuffer);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'HARNESS_SECRET_ACK_MISSING') {
        res.status(400).json({
          error: { code: 'HARNESS_SECRET_ACK_MISSING', message: msg(req, 'secretAckMissing') },
        });
        return;
      }
      if (code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: msg(req, 'projectNotFound') },
        });
        return;
      }
      res.status(500).json({
        error: {
          code: 'HARNESS_BUNDLE_EXPORT_ERROR',
          message: msg(req, 'exportFailed'),
          details: { cause: (error as Error).message },
        },
      });
    }
  },

  /** POST /api/harness/bundle/import/preview (multipart/form-data) */
  async importPreview(req: Request, res: Response): Promise<void> {
    const file = (req as Request & { file?: { buffer: Buffer; size: number } }).file;
    if (!file || !file.buffer) {
      res.status(400).json({
        error: { code: 'MISSING_FILE', message: msg(req, 'missingFile') },
      });
      return;
    }
    const parsed = previewMultipartSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: parsed.error.issues[0]?.message ?? 'invalid form fields',
        },
      });
      return;
    }
    try {
      const result = await harnessBundleService.import({
        projectSlug: parsed.data.projectSlug,
        zipBuffer: file.buffer,
        dryRun: true,
      });

      // Stash the bundle behind a one-time token so a follow-up apply call can
      // re-resolve the exact same bytes.
      const bundleToken = harnessBundleService.storeBundle(
        parsed.data.projectSlug,
        file.buffer,
        result.manifest,
        result.targetFingerprints ?? {},
      );

      res.status(200).json({
        bundleToken,
        manifest: result.manifest,
        preview: result.preview,
        compatibility: result.compatibility,
        compatibilityDetail: result.compatibilityDetail,
      });
    } catch (error) {
      if (sendKnownImportError(req, res, error)) return;
      res.status(500).json({
        error: {
          code: 'HARNESS_BUNDLE_PREVIEW_ERROR',
          message: msg(req, 'previewFailed'),
          details: { cause: (error as Error).message },
        },
      });
    }
  },

  /** POST /api/harness/bundle/import/apply */
  async importApply(req: Request, res: Response): Promise<void> {
    const parsed = applyBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: parsed.error.issues[0]?.message ?? 'invalid body',
          details: { issues: parsed.error.issues },
        },
      });
      return;
    }

    const entry = harnessBundleService.consumeBundle(parsed.data.bundleToken);
    if (!entry) {
      res.status(404).json({
        error: { code: 'HARNESS_BUNDLE_TOKEN_NOT_FOUND', message: msg(req, 'tokenNotFound') },
      });
      return;
    }
    if (entry.projectSlug !== parsed.data.projectSlug) {
      res.status(400).json({
        error: { code: 'HARNESS_BUNDLE_TOKEN_MISMATCH', message: msg(req, 'tokenMismatch') },
      });
      return;
    }

    try {
      const input: ImportInput = {
        projectSlug: parsed.data.projectSlug,
        zipBuffer: entry.zipBuffer,
        dryRun: false,
        itemActions: parsed.data.itemActions as Record<string, ImportItemAction>,
        expectedTargets: entry.targetFingerprints,
      };
      const result = await harnessBundleService.import(input);
      if (result.compatibility !== 'compatible') {
        res.status(422).json({
          error: {
            code: 'HARNESS_BUNDLE_INCOMPATIBLE',
            message: msg(
              req,
              result.compatibility === 'future' ? 'incompatibleFuture' : 'incompatibleInvalid',
            ),
            details: {
              compatibility: result.compatibility,
              compatibilityDetail: result.compatibilityDetail,
            },
          },
        });
        return;
      }
      // Token already consumed (deleted) by consumeBundle above.
      res.status(200).json({ appliedSummary: result.appliedSummary });
    } catch (error) {
      if (sendKnownImportError(req, res, error)) return;
      res.status(500).json({
        error: {
          code: 'HARNESS_BUNDLE_APPLY_ERROR',
          message: msg(req, 'applyFailed'),
          details: { cause: (error as Error).message },
        },
      });
    }
  },

  /** GET /api/harness/bundle/plugin-deps?projectSlug=<slug> */
  async pluginDeps(req: Request, res: Response): Promise<void> {
    const parsed = pluginDepsQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: parsed.error.issues[0]?.message ?? 'invalid query',
        },
      });
      return;
    }
    try {
      const pluginDependencies = await harnessBundleService.collectPluginDependencies(
        parsed.data.projectSlug,
      );
      res.status(200).json({ pluginDependencies });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: msg(req, 'projectNotFound') },
        });
        return;
      }
      res.status(500).json({
        error: {
          code: 'HARNESS_BUNDLE_PLUGIN_DEPS_ERROR',
          message: msg(req, 'pluginDepsFailed'),
          details: { cause: (error as Error).message },
        },
      });
    }
  },
};
