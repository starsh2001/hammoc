/**
 * Story 28.3: Harness MCP list / read / update / copy / delete controller.
 *
 * Mirrors the inline error-mapping pattern from `harnessSkillController` —
 * each handler catches and walks the shared `HARNESS_ERRORS` table to emit
 * the common `{ error: { code, message, details? } }` envelope.
 *
 * Route surface (mounted at /api/harness from routes/harness.ts):
 *   GET    /mcps?projectSlug=<slug>?
 *   GET    /mcps/:name?scope=<project|user|local|plugin>&projectSlug?&pluginKey?&fileKind?
 *   PUT    /mcps/:name?scope=<project|user|local>&projectSlug?
 *   POST   /mcps/copy
 *   DELETE /mcps/:name?scope=<project|user|local>&projectSlug?
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import {
  HARNESS_ERRORS,
  type HarnessMcpCopyRequest,
} from '@hammoc/shared';
import {
  harnessMcpService,
  resolveSourceLocation,
} from '../services/harnessMcpService.js';
import {
  MCP_RESERVED_NAME_RE,
  editableMcpScopeSchema,
  mcpFileKindSchema,
  mcpLocalConfigOf,
  mcpLocationScopeSchema,
  mcpScopeSchema,
  mcpUpdateBodySchema,
  validateMcpName,
} from '../utils/harnessRequestSchemas.js';
import { LOCAL_BACKUP_NOT_OWNED_CAUSE } from '../utils/harnessPaths.js';

const listQuery = z.object({
  projectSlug: z.string().min(1).optional(),
});

const readQuery = z.object({
  scope: mcpScopeSchema,
  projectSlug: z.string().min(1).optional(),
  pluginKey: z.string().min(1).optional(),
  fileKind: mcpFileKindSchema.optional(),
});

const updateQuery = z.object({
  scope: mcpLocationScopeSchema,
  projectSlug: z.string().min(1).optional(),
});

const copyBody = z
  .object({
    sourceScope: mcpScopeSchema,
    sourceProjectSlug: z.string().min(1).optional(),
    sourcePluginKey: z.string().min(1).optional(),
    sourceFileKind: mcpFileKindSchema.optional(),
    sourceName: z.string().min(1),
    targetScope: editableMcpScopeSchema,
    targetProjectSlug: z.string().min(1).optional(),
    targetName: z.string().min(1),
    onConflict: z.enum(['overwrite', 'skip', 'rename']),
    acknowledgedSecret: z.boolean().optional(),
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
    (v) => v.targetScope !== 'project' || !!v.targetProjectSlug,
    { message: 'targetProjectSlug is required when targetScope is project' },
  )
  .refine(
    (v) => !MCP_RESERVED_NAME_RE.test(v.targetName),
    { message: 'targetName contains reserved characters' },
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
    details?: Record<string, unknown>;
    relativePath?: string;
    lines?: number[];
    paths?: string[];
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
        };
      }
      res.status(entry.httpStatus).json({ error: body });
      return;
    }
  }
  // Fall-through: surface as HARNESS_WRITE_ERROR but preserve `cause` so the
  // client can route to the cross-device toast (Risk Mitigation #2 from 28.2).
  const body: { code: string; message: string; details?: Record<string, unknown> } = {
    code: HARNESS_ERRORS.HARNESS_WRITE_ERROR.code,
    message: req.t ? req.t('harness.error.writeError') : HARNESS_ERRORS.HARNESS_WRITE_ERROR.code,
  };
  if (typeof nodeError.cause === 'string') {
    body.details = { cause: nodeError.cause };
  }
  res.status(HARNESS_ERRORS.HARNESS_WRITE_ERROR.httpStatus).json({ error: body });
}

export const harnessMcpController = {
  /** GET /mcps */
  async list(req: Request, res: Response): Promise<void> {
    const parsed = listQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'invalid query' },
      });
      return;
    }
    try {
      const result = await harnessMcpService.listCards(parsed.data.projectSlug);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** GET /mcps/:name */
  async read(req: Request, res: Response): Promise<void> {
    const query = readQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: query.error.issues[0]?.message ?? 'invalid query' },
      });
      return;
    }
    const name = req.params.name ?? ''; // Express already URL-decoded the param — a second decode threw on literal '%' names and corrupted '%xx' ones
    if (!name) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'name is required' } });
      return;
    }
    try {
      validateMcpName(name);
      const source = await resolveSourceLocation({
        scope: query.data.scope,
        name,
        projectSlug: query.data.projectSlug,
        pluginKey: query.data.pluginKey,
        fileKind: query.data.fileKind,
      });
      const result = await harnessMcpService.readServer(source, name);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** PUT /mcps/:name */
  async update(req: Request, res: Response): Promise<void> {
    const query = updateQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: query.error.issues[0]?.message ?? 'invalid query' },
      });
      return;
    }
    const body = mcpUpdateBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: body.error.issues[0]?.message ?? 'invalid body' },
      });
      return;
    }
    const name = req.params.name ?? ''; // Express already URL-decoded the param — a second decode threw on literal '%' names and corrupted '%xx' ones
    if (!name) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'name is required' } });
      return;
    }
    try {
      validateMcpName(name);
      // Story 30.7 (Task A.3): { scope: 'local' } reroutes a project save to
      // this project's local scope in `~/.claude.json` (RU-10.1.2 #7). Only the
      // project scope has a local counterpart — the user scope is private
      // already. `config` (or `raw` parsed back to config) is required.
      if (body.data.scope === 'local') {
        if (query.data.scope !== 'project' || !query.data.projectSlug) {
          res.status(400).json({
            error: { code: 'INVALID_REQUEST', message: "scope='local' requires project scope with projectSlug" },
          });
          return;
        }
        const local = mcpLocalConfigOf(body.data);
        if (!local.ok) {
          res.status(400).json({
            error: { code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, message: local.message },
          });
          return;
        }
        const config = local.config;
        if (!config) {
          res.status(400).json({
            error: { code: 'INVALID_REQUEST', message: "scope='local' requires config or raw payload" },
          });
          return;
        }
        const written = await harnessMcpService.writeLocalSibling({
          projectSlug: query.data.projectSlug,
          name,
          config,
          expectedMtime: body.data.expectedMtime,
          expectedVersion: body.data.expectedVersion,
        });
        res.json(written);
        return;
      }
      const source = await resolveSourceLocation({
        scope: query.data.scope,
        name,
        projectSlug: query.data.projectSlug,
      });
      const result = await harnessMcpService.updateServer(source, name, body.data);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** POST /mcps/copy */
  async copy(req: Request, res: Response): Promise<void> {
    const body = copyBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: body.error.issues[0]?.message ?? 'invalid body' },
      });
      return;
    }
    try {
      const result = await harnessMcpService.copyServer(body.data as HarnessMcpCopyRequest);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** DELETE /mcps/:name */
  async delete(req: Request, res: Response): Promise<void> {
    const query = updateQuery.safeParse(req.query);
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
    const name = req.params.name ?? ''; // Express already URL-decoded the param — a second decode threw on literal '%' names and corrupted '%xx' ones
    if (!name) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'name is required' } });
      return;
    }
    try {
      validateMcpName(name);
      const source = await resolveSourceLocation({
        scope: query.data.scope,
        name,
        projectSlug: query.data.projectSlug,
      });
      const result = await harnessMcpService.deleteServer(source, name, {
        scope: query.data.scope,
        projectSlug: query.data.projectSlug,
        expectedMtime: body.data?.expectedMtime,
        expectedVersion: body.data?.expectedVersion,
      });
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },
};
