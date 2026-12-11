/**
 * Story 28.4: Harness Hook list / read / create / update / copy / delete controller.
 *
 * Mirrors the inline error-mapping pattern from harnessMcpController — each
 * handler walks the shared HARNESS_ERRORS table to emit
 * `{ error: { code, message, details? } }` envelopes. Two new mapped codes for
 * this story: HARNESS_HOOK_NOT_FOUND and HARNESS_HOOK_INVALID_EVENT.
 *
 * Route surface (mounted at /api/harness from routes/harness.ts):
 *   GET    /hooks?projectSlug=<slug>?
 *   GET    /hooks/:event/:groupIndex/:hookIndex?scope=<project|user|local|plugin>&projectSlug?&pluginKey?&disabledByBackup?
 *   POST   /hooks
 *   PUT    /hooks/:event/:groupIndex/:hookIndex?scope=<project|user|local>&projectSlug?&disabledByBackup?
 *   POST   /hooks/copy
 *   DELETE /hooks/:event/:groupIndex/:hookIndex?scope=<project|user|local>&projectSlug?
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import {
  HARNESS_ERRORS,
  HARNESS_HOOK_EVENTS,
  type HarnessHookCopyRequest,
  type HarnessHookCreateRequest,
  type HarnessHookEvent,
} from '@hammoc/shared';
import {
  harnessHookService,
  resolveSourceLocation,
} from '../services/harnessHookService.js';
import {
  editableHookScopeSchema,
  hookConfigSchema,
  hookEventSchema,
  hookLocationScopeSchema,
  hookMatcherSchema,
  hookScopeSchema,
  hookUpdateBodySchema,
} from '../utils/harnessRequestSchemas.js';
import { LOCAL_BACKUP_NOT_OWNED_CAUSE } from '../utils/harnessPaths.js';

const listQuery = z.object({
  projectSlug: z.string().min(1).optional(),
});

const readQuery = z.object({
  scope: hookScopeSchema,
  projectSlug: z.string().min(1).optional(),
  pluginKey: z.string().min(1).optional(),
  disabledByBackup: z
    .union([z.literal('true'), z.literal('false'), z.boolean()])
    .optional()
    .transform((v) => v === true || v === 'true'),
});

const updateQuery = z.object({
  scope: hookLocationScopeSchema,
  projectSlug: z.string().min(1).optional(),
  disabledByBackup: z
    .union([z.literal('true'), z.literal('false'), z.boolean()])
    .optional()
    .transform((v) => v === true || v === 'true'),
});

const deleteQuery = z.object({
  scope: hookLocationScopeSchema,
  projectSlug: z.string().min(1).optional(),
  // A turned-off hook is deleted from the backup file it lives in (RU-11.1.2 #25).
  disabledByBackup: z
    .union([z.literal('true'), z.literal('false'), z.boolean()])
    .optional()
    .transform((v) => v === true || v === 'true'),
});

const copyBody = z
  .object({
    sourceScope: hookScopeSchema,
    sourceProjectSlug: z.string().min(1).optional(),
    sourcePluginKey: z.string().min(1).optional(),
    sourceEvent: hookEventSchema,
    sourceGroupIndex: z.number().int().min(0),
    sourceHookIndex: z.number().int().min(0),
    sourceDisabledByBackup: z.boolean().optional(),
    targetScope: editableHookScopeSchema,
    targetProjectSlug: z.string().min(1).optional(),
    onConflict: z.enum(['overwrite', 'skip', 'duplicate']),
    acknowledgedWarning: z.boolean(),
  })
  .refine(
    (v) => (v.sourceScope !== 'project' && v.sourceScope !== 'local') || !!v.sourceProjectSlug,
    { message: 'sourceProjectSlug is required when sourceScope is project or local' },
  )
  .refine(
    (v) => v.sourceScope !== 'plugin' || !!v.sourcePluginKey,
    { message: 'sourcePluginKey is required when sourceScope is plugin' },
  )
  .refine(
    (v) => v.sourceScope !== 'plugin' || v.sourceDisabledByBackup !== true,
    { message: 'a plugin hook is never turned off into a backup file' },
  )
  .refine(
    (v) => v.targetScope !== 'project' || !!v.targetProjectSlug,
    { message: 'targetProjectSlug is required when targetScope is project' },
  );

const createBody = z
  .object({
    // The hook editor's "Add as a new hook" appends to the file its hook lived in — a local
    // or turned-off one included, and the hook as typed in Raw (RU-11.1.2 #11).
    scope: hookLocationScopeSchema,
    projectSlug: z.string().min(1).optional(),
    event: hookEventSchema,
    matcher: hookMatcherSchema.optional(),
    config: hookConfigSchema.optional(),
    raw: z.string().optional(),
    disabledByBackup: z.boolean().optional(),
    expectedMtime: z.string().optional(),
    expectedVersion: z.string().optional(),
  })
  .refine(
    (v) => (v.config !== undefined) !== (v.raw !== undefined),
    { message: 'exactly one of config / raw is required' },
  )
  .refine(
    (v) => v.scope === 'user' || !!v.projectSlug,
    { message: 'projectSlug is required when scope is project or local' },
  );

const deleteBody = z
  .object({
    expectedMtime: z.string().optional(),
    // RU-15.1 v2 #3: the content version beside the mtime.
    expectedVersion: z.string().optional(),
  })
  .optional();

const MAPPED_CODES = [
  'HARNESS_PATH_DENIED',
  'HARNESS_FORBIDDEN',
  'HARNESS_PLUGIN_SCOPE_DENIED',
  'HARNESS_FILE_NOT_FOUND',
  'HARNESS_NOT_A_FILE',
  'HARNESS_ROOT_MISSING',
  'HARNESS_PARENT_NOT_FOUND',
  'HARNESS_PLUGIN_NOT_FOUND',
  'HARNESS_SKILL_NOT_FOUND',
  'HARNESS_MCP_NOT_FOUND',
  'HARNESS_HOOK_NOT_FOUND',
  'HARNESS_HOOK_INVALID_EVENT',
  'HARNESS_STALE_WRITE',
  'HARNESS_SKILL_NAME_CONFLICT',
  'HARNESS_MCP_NAME_CONFLICT',
  'HARNESS_PARSE_ERROR',
  'HARNESS_ENGINE_UNREADABLE',
  'HARNESS_RECORD_HELD',
  'HARNESS_SECRET_ON_SHARED',
] as const;

const MESSAGE_KEY: Record<typeof MAPPED_CODES[number], string> = {
  HARNESS_PATH_DENIED: 'harness.error.pathDenied',
  HARNESS_FORBIDDEN: 'harness.error.forbidden',
  HARNESS_PLUGIN_SCOPE_DENIED: 'harness.error.pluginScopeDenied',
  HARNESS_FILE_NOT_FOUND: 'harness.error.fileNotFound',
  HARNESS_NOT_A_FILE: 'harness.error.notAFile',
  HARNESS_ROOT_MISSING: 'harness.error.rootMissing',
  HARNESS_PARENT_NOT_FOUND: 'harness.error.parentNotFound',
  HARNESS_PLUGIN_NOT_FOUND: 'harness.error.pluginNotFound',
  HARNESS_SKILL_NOT_FOUND: 'harness.error.skillNotFound',
  HARNESS_MCP_NOT_FOUND: 'harness.error.mcpNotFound',
  HARNESS_HOOK_NOT_FOUND: 'harness.error.hookNotFound',
  HARNESS_HOOK_INVALID_EVENT: 'harness.error.hookInvalidEvent',
  HARNESS_STALE_WRITE: 'harness.error.staleWrite',
  HARNESS_SKILL_NAME_CONFLICT: 'harness.error.skillNameConflict',
  HARNESS_MCP_NAME_CONFLICT: 'harness.error.mcpNameConflict',
  HARNESS_PARSE_ERROR: 'harness.error.parseError',
  HARNESS_ENGINE_UNREADABLE: 'harness.error.engineUnreadable',
  HARNESS_RECORD_HELD: 'harness.error.recordHeld',
  HARNESS_SECRET_ON_SHARED: 'harness.error.secretOnShared',
};

function handleError(req: Request, res: Response, error: unknown): void {
  const nodeError = error as NodeJS.ErrnoException & {
    currentMtime?: string;
    currentVersion?: string;
    cause?: string;
    staleFile?: 'main' | 'backup';
    details?: Record<string, unknown>;
    relativePath?: string;
    lines?: number[];
    paths?: string[];
    localSiblingExists?: boolean;
  };
  for (const key of MAPPED_CODES) {
    const entry = HARNESS_ERRORS[key];
    if (nodeError.code === entry.code) {
      const body: { code: string; message: string; details?: Record<string, unknown> } = {
        code: entry.code,
        message: req.t ? req.t(MESSAGE_KEY[key]) : entry.code,
      };
      // The turned-off local items' folder is not known to be this project's: the owner record
      // to repair, not an unfinished move (RU-10.1.2 v2 verify16 new-A).
      if (key === 'HARNESS_RECORD_HELD' && nodeError.cause === LOCAL_BACKUP_NOT_OWNED_CAUSE) {
        body.message = req.t ? req.t('harness.error.recordNotOwned') : entry.code;
        body.details = { cause: nodeError.cause, ...(nodeError.details ?? {}) };
      }
      if (key === 'HARNESS_STALE_WRITE') {
        body.details = {
          currentMtime: nodeError.currentMtime ?? '',
          ...(nodeError.currentVersion !== undefined ? { currentVersion: nodeError.currentVersion } : {}),
          ...(nodeError.staleFile ? { staleFile: nodeError.staleFile } : {}),
        };
      }
      if (key === 'HARNESS_FORBIDDEN' && typeof nodeError.cause === 'string') {
        body.details = { cause: nodeError.cause, ...(nodeError.details ?? {}) };
      }
      if (key === 'HARNESS_SECRET_ON_SHARED') {
        body.details = {
          relativePath: nodeError.relativePath ?? '',
          ...(nodeError.lines ? { lines: nodeError.lines } : {}),
          ...(nodeError.paths ? { paths: nodeError.paths } : {}),
          ...(nodeError.localSiblingExists !== undefined ? { localSiblingExists: nodeError.localSiblingExists } : {}),
        };
      }
      res.status(entry.httpStatus).json({ error: body });
      return;
    }
  }
  // Fall-through: surface as HARNESS_WRITE_ERROR but preserve `cause` so the
  // client can route to specific toasts.
  const body: { code: string; message: string; details?: Record<string, unknown> } = {
    code: HARNESS_ERRORS.HARNESS_WRITE_ERROR.code,
    message: req.t ? req.t('harness.error.writeError') : HARNESS_ERRORS.HARNESS_WRITE_ERROR.code,
  };
  if (typeof nodeError.cause === 'string') {
    body.details = { cause: nodeError.cause };
  }
  res.status(HARNESS_ERRORS.HARNESS_WRITE_ERROR.httpStatus).json({ error: body });
}

function parsePathParams(req: Request): {
  event: HarnessHookEvent;
  groupIndex: number;
  hookIndex: number;
} {
  const event = (req.params.event ?? '') as HarnessHookEvent;
  if (!HARNESS_HOOK_EVENTS.includes(event)) {
    const err = new Error(`unknown event: ${event}`) as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_HOOK_INVALID_EVENT.code;
    throw err;
  }
  const groupIndex = Number.parseInt(req.params.groupIndex ?? '', 10);
  const hookIndex = Number.parseInt(req.params.hookIndex ?? '', 10);
  if (!Number.isFinite(groupIndex) || groupIndex < 0 || !Number.isFinite(hookIndex) || hookIndex < 0) {
    const err = new Error('groupIndex / hookIndex must be non-negative integers') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_HOOK_INVALID_EVENT.code;
    throw err;
  }
  return { event, groupIndex, hookIndex };
}

export const harnessHookController = {
  /** GET /hooks */
  async list(req: Request, res: Response): Promise<void> {
    const parsed = listQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'invalid query' },
      });
      return;
    }
    try {
      const result = await harnessHookService.listCards(parsed.data.projectSlug);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** GET /hooks/:event/:groupIndex/:hookIndex */
  async read(req: Request, res: Response): Promise<void> {
    const query = readQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: query.error.issues[0]?.message ?? 'invalid query' },
      });
      return;
    }
    try {
      const { event, groupIndex, hookIndex } = parsePathParams(req);
      const source = await resolveSourceLocation({
        scope: query.data.scope,
        event,
        groupIndex,
        hookIndex,
        projectSlug: query.data.projectSlug,
        pluginKey: query.data.pluginKey,
        disabledByBackup: query.data.disabledByBackup,
      });
      const result = await harnessHookService.readHook(source);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** POST /hooks */
  async create(req: Request, res: Response): Promise<void> {
    const body = createBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: body.error.issues[0]?.message ?? 'invalid body' },
      });
      return;
    }
    try {
      const result = await harnessHookService.createHook(body.data as HarnessHookCreateRequest);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** PUT /hooks/:event/:groupIndex/:hookIndex */
  async update(req: Request, res: Response): Promise<void> {
    const query = updateQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: query.error.issues[0]?.message ?? 'invalid query' },
      });
      return;
    }
    const body = hookUpdateBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: body.error.issues[0]?.message ?? 'invalid body' },
      });
      return;
    }
    try {
      const { event, groupIndex, hookIndex } = parsePathParams(req);
      // Story 30.7 (Task A.3): { scope: 'local' } on a shared project card moves
      // that hook to this PC's local file — the saved hook lands in
      // `.claude/settings.local.json` and the original at the path params
      // leaves the shared file, guarded by the card file's generation
      // (RU-11.3 v2 #5). A `config` save keeps the original's fields outside
      // the form (RU-10.1.2 #5). A card that already lives in the local file
      // (query scope=local, RU-10.1.2 #9) is saved where it is by the normal
      // path below; a new hook goes to local through POST /hooks.
      if (body.data.scope === 'local' && query.data.scope !== 'local') {
        if (query.data.scope !== 'project' || !query.data.projectSlug) {
          res.status(400).json({
            error: { code: 'INVALID_REQUEST', message: "scope='local' requires project scope with projectSlug" },
          });
          return;
        }
        if (!body.data.expectedMtime) {
          res.status(400).json({
            error: { code: 'INVALID_REQUEST', message: "scope='local' requires expectedMtime (the moved hook leaves the shared file)" },
          });
          return;
        }
        const local = await harnessHookService.moveToLocal({
          source: await resolveSourceLocation({
            scope: 'project',
            event,
            groupIndex,
            hookIndex,
            projectSlug: query.data.projectSlug,
            disabledByBackup: query.data.disabledByBackup,
          }),
          expectedMtime: body.data.expectedMtime,
          expectedVersion: body.data.expectedVersion,
          ...(body.data.raw !== undefined
            ? { raw: body.data.raw }
            : { config: body.data.config, matcher: body.data.matcher === null ? undefined : body.data.matcher }),
        });
        // The response surfaces the new location so the editor can reseat its cursor.
        res.json(local);
        return;
      }
      const source = await resolveSourceLocation({
        scope: query.data.scope,
        event,
        groupIndex,
        hookIndex,
        projectSlug: query.data.projectSlug,
        disabledByBackup: query.data.disabledByBackup,
      });
      // "Move to local" of a local card: its form or raw save, in place — the
      // matcher it carries is the card's own, which a form save leaves as it is.
      const update = body.data.scope === 'local'
        ? {
            ...(body.data.raw !== undefined ? { raw: body.data.raw } : { config: body.data.config }),
            expectedMtime: body.data.expectedMtime,
            expectedVersion: body.data.expectedVersion,
          }
        : body.data;
      const result = await harnessHookService.updateHook(source, update);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** POST /hooks/copy */
  async copy(req: Request, res: Response): Promise<void> {
    const body = copyBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: body.error.issues[0]?.message ?? 'invalid body' },
      });
      return;
    }
    try {
      const result = await harnessHookService.copyHook(body.data as HarnessHookCopyRequest);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** DELETE /hooks/:event/:groupIndex/:hookIndex */
  async delete(req: Request, res: Response): Promise<void> {
    const query = deleteQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: query.error.issues[0]?.message ?? 'invalid query' },
      });
      return;
    }
    const body = deleteBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: body.error.issues[0]?.message ?? 'invalid body' },
      });
      return;
    }
    try {
      const { event, groupIndex, hookIndex } = parsePathParams(req);
      const result = await harnessHookService.deleteHook({
        scope: query.data.scope,
        projectSlug: query.data.projectSlug,
        event,
        groupIndex,
        hookIndex,
        expectedMtime: body.data?.expectedMtime,
        expectedVersion: body.data?.expectedVersion,
        disabledByBackup: query.data.disabledByBackup,
      });
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },
};
