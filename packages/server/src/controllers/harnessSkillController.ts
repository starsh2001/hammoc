/**
 * Story 28.2: Harness skill list / read / update / copy controller.
 *
 * Mirrors the inline error-mapping pattern from `harnessPluginController` —
 * each handler catches and walks the shared `HARNESS_ERRORS` table to emit
 * the common `{ error: { code, message, details? } }` envelope. There is no
 * global Express error middleware in this codebase.
 *
 * Route surface (mounted at /api/harness from routes/harness.ts):
 *   GET    /skills?projectSlug=<slug>?
 *   GET    /skills/:name?scope=<project|user|plugin>&projectSlug=...&pluginKey=...
 *   PUT    /skills/:name?scope=<project|user>&projectSlug=...
 *   DELETE /skills/:name?scope=<project|user>&projectSlug=...
 *   POST   /skills/copy
 *   GET    /skills/:name/bundle/<resourcePath>?scope=<project|user|plugin>&...
 *   PUT    /skills/:name/bundle/<resourcePath>?scope=<project|user>&...
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import {
  HARNESS_ERRORS,
  type HarnessSkillCopyRequest,
} from '@hammoc/shared';
import { harnessService } from '../services/harnessService.js';
import { harnessSkillService } from '../services/harnessSkillService.js';
import {
  readPluginSkillBundleFile,
  resolveSkillBundleRef as resolveBundleRef,
  resolveSkillSourceLocation as resolveSourceLocation,
} from '../services/harnessSkillLocation.js';
import {
  SKILL_RESERVED_NAME_RE as RESERVED_NAME_RE,
  skillFrontmatterPatchSchema,
} from '../utils/harnessRequestSchemas.js';
import { withoutBom } from '../utils/textEncoding.js';

const skillScopeSchema = z.enum(['project', 'user', 'plugin']);
const editableScopeSchema = z.enum(['project', 'user']);

const listQuery = z.object({
  projectSlug: z.string().min(1).optional(),
});

const readQuery = z.object({
  scope: skillScopeSchema,
  projectSlug: z.string().min(1).optional(),
  pluginKey: z.string().min(1).optional(),
});

const updateQuery = z.object({
  scope: editableScopeSchema,
  projectSlug: z.string().min(1).optional(),
});

const deleteQuery = updateQuery.refine(
  (v) => v.scope !== 'project' || !!v.projectSlug,
  { message: 'projectSlug is required when scope is project' },
);

const updateBody = z
  .object({
    frontmatter: skillFrontmatterPatchSchema.optional(),
    body: z.string().optional(),
    raw: z.string().optional(),
    expectedMtime: z.string().optional(),
    expectedVersion: z.string().optional(),
  })
  .refine(
    (v) => v.frontmatter !== undefined || v.body !== undefined || v.raw !== undefined,
    { message: 'one of frontmatter / body / raw is required' },
  );

const copyBody = z
  .object({
    sourceScope: skillScopeSchema,
    sourceProjectSlug: z.string().min(1).optional(),
    sourcePluginKey: z.string().min(1).optional(),
    sourceName: z.string().min(1),
    targetScope: editableScopeSchema, // plugin destinations are forbidden
    targetProjectSlug: z.string().min(1).optional(),
    targetName: z.string().min(1),
    onConflict: z.enum(['overwrite', 'skip', 'rename']),
  })
  .refine(
    (v) => v.sourceScope !== 'project' || !!v.sourceProjectSlug,
    { message: 'sourceProjectSlug is required when sourceScope is project' },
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
    (v) => !RESERVED_NAME_RE.test(v.targetName),
    { message: 'targetName contains reserved characters' },
  );

// The name screen (OS-reserved characters, trailing dot/space, traversal) lives in
// utils/harnessRequestSchemas.ts — shared with the Hammoc MCP harness tools (Story 61.10).

const bundleWriteBody = z.object({
  content: z.string(),
  expectedMtime: z.string().optional(),
  expectedVersion: z.string().optional(),
});

// Story 40.6 (AC5): bundled-skill toggle. Name shares the reserved-character
// screen used everywhere else; the service re-validates that the target is an
// actual bundled skill (this endpoint is NOT a general skillOverrides editor).
const bundledToggleBody = z
  .object({
    name: z.string().min(1),
    disabled: z.boolean(),
    expectedMtime: z.string().optional(),
    expectedVersion: z.string().optional(),
  })
  .refine((v) => !RESERVED_NAME_RE.test(v.name), {
    message: 'name contains reserved characters',
  });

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
  'HARNESS_STALE_WRITE',
  'HARNESS_SKILL_NAME_CONFLICT',
  'HARNESS_PARSE_ERROR',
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
  HARNESS_STALE_WRITE: 'harness.error.staleWrite',
  HARNESS_SKILL_NAME_CONFLICT: 'harness.error.skillNameConflict',
  HARNESS_PARSE_ERROR: 'harness.error.parseError',
};

function handleError(req: Request, res: Response, error: unknown): void {
  const nodeError = error as NodeJS.ErrnoException & {
    currentMtime?: string;
    currentVersion?: string;
    cause?: string;
  };
  for (const key of MAPPED_CODES) {
    const entry = HARNESS_ERRORS[key];
    if (nodeError.code === entry.code) {
      const body: { code: string; message: string; details?: Record<string, unknown> } = {
        code: entry.code,
        message: req.t ? req.t(MESSAGE_KEY[key]) : entry.code,
      };
      if (key === 'HARNESS_STALE_WRITE') {
        body.details = {
          currentMtime: nodeError.currentMtime ?? '',
          ...(nodeError.currentVersion !== undefined ? { currentVersion: nodeError.currentVersion } : {}),
        };
      }
      res.status(entry.httpStatus).json({ error: body });
      return;
    }
  }
  // Fall-through: surface as HARNESS_WRITE_ERROR but preserve `cause` so the
  // client can route to the cross-device toast (Risk Mitigation #2).
  const body: { code: string; message: string; details?: Record<string, unknown> } = {
    code: HARNESS_ERRORS.HARNESS_WRITE_ERROR.code,
    message: req.t ? req.t('harness.error.writeError') : HARNESS_ERRORS.HARNESS_WRITE_ERROR.code,
  };
  if (typeof nodeError.cause === 'string') {
    body.details = { cause: nodeError.cause };
  }
  res.status(HARNESS_ERRORS.HARNESS_WRITE_ERROR.httpStatus).json({ error: body });
}

export const harnessSkillController = {
  /** GET /skills */
  async list(req: Request, res: Response): Promise<void> {
    const parsed = listQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'invalid query' },
      });
      return;
    }
    try {
      const result = await harnessSkillService.listCards(parsed.data.projectSlug);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** GET /skills/:name */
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
      const source = await resolveSourceLocation({
        scope: query.data.scope,
        name,
        projectSlug: query.data.projectSlug,
        pluginKey: query.data.pluginKey,
      });
      const result = await harnessSkillService.readSkill(source);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** PUT /skills/:name */
  async update(req: Request, res: Response): Promise<void> {
    const query = updateQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: query.error.issues[0]?.message ?? 'invalid query' },
      });
      return;
    }
    const body = updateBody.safeParse(req.body ?? {});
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
      const source = await resolveSourceLocation({
        scope: query.data.scope,
        name,
        projectSlug: query.data.projectSlug,
      });
      const result = await harnessSkillService.updateSkill(source, body.data);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** DELETE /skills/:name — remove one project / user skill folder (RU-11.1.1 v2 verify29 신규-A). */
  async delete(req: Request, res: Response): Promise<void> {
    const query = deleteQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: query.error.issues[0]?.message ?? 'invalid query' },
      });
      return;
    }
    const name = req.params.name ?? ''; // Express already URL-decoded the param
    if (!name) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'name is required' } });
      return;
    }
    try {
      const source = await resolveSourceLocation({
        scope: query.data.scope,
        name,
        projectSlug: query.data.projectSlug,
      });
      res.json(await harnessSkillService.deleteSkill(source));
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** POST /skills/copy */
  async copy(req: Request, res: Response): Promise<void> {
    const body = copyBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: body.error.issues[0]?.message ?? 'invalid body' },
      });
      return;
    }
    try {
      const result = await harnessSkillService.copySkill(body.data as HarnessSkillCopyRequest);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** POST /skills/bundled-toggle (Story 40.6 AC5) */
  async bundledToggle(req: Request, res: Response): Promise<void> {
    const body = bundledToggleBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: body.error.issues[0]?.message ?? 'invalid body' },
      });
      return;
    }
    try {
      const result = await harnessSkillService.toggleBundledSkill(body.data);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** GET /skills/:name/bundle/<resourcePath> */
  async readBundle(req: Request, res: Response): Promise<void> {
    const query = readQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: query.error.issues[0]?.message ?? 'invalid query' },
      });
      return;
    }
    const name = req.params.name ?? ''; // Express already URL-decoded the param — a second decode threw on literal '%' names and corrupted '%xx' ones
    const resourcePath = req.params[0] ?? ''; // express splat
    if (!name || !resourcePath) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: 'name and resource path are required' },
      });
      return;
    }
    try {
      const source = await resolveSourceLocation({
        scope: query.data.scope,
        name,
        projectSlug: query.data.projectSlug,
        pluginKey: query.data.pluginKey,
      });
      // Plugin bundle reads are allowed (read-only); short-circuit to direct fs.
      const result = source.scope === 'plugin'
        ? await readPluginSkillBundleFile(source, resourcePath)
        : await harnessService.read(resolveBundleRef(source, resourcePath).ref);
      // The reference-file editor gets the text without the file's UTF-8 BOM —
      // the save puts it back; `version` stays the file's (RU-10.1.1 v2 #22).
      res.json(result.content === null ? result : { ...result, content: withoutBom(result.content) });
    } catch (error) {
      handleError(req, res, error);
    }
  },

  /** PUT /skills/:name/bundle/<resourcePath> */
  async writeBundle(req: Request, res: Response): Promise<void> {
    const query = updateQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: query.error.issues[0]?.message ?? 'invalid query' },
      });
      return;
    }
    const body = bundleWriteBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: body.error.issues[0]?.message ?? 'invalid body' },
      });
      return;
    }
    const name = req.params.name ?? ''; // Express already URL-decoded the param — a second decode threw on literal '%' names and corrupted '%xx' ones
    const resourcePath = req.params[0] ?? '';
    if (!name || !resourcePath) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: 'name and resource path are required' },
      });
      return;
    }
    try {
      const source = await resolveSourceLocation({
        scope: query.data.scope,
        name,
        projectSlug: query.data.projectSlug,
      });
      const { ref } = resolveBundleRef(source, resourcePath);
      const result = await harnessService.write(ref, body.data);
      res.json(result);
    } catch (error) {
      handleError(req, res, error);
    }
  },
};
