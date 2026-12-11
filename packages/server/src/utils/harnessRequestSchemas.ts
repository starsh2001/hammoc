/**
 * Story 61.10: the input checks of the harness workbench's skill, command and agent routes —
 * moved out of their controllers (Stories 28.2 / 28.5 / 28.6) so the REST routes and the Hammoc
 * MCP harness tools check names, paths and frontmatter by the same schemas (hard constraint 4) —
 * and the permission-rule keys the harness tools write. Pure definitions (no service imports, so
 * the MCP tool modules can use them without joining the service graph); behavior unchanged.
 * Story 61.14 moved the hook, MCP server and context builder route checks here the same way,
 * Story 61.15 the transcript retention `days` check.
 */

import { z } from 'zod';
import {
  CLAUDE_TRANSCRIPT_RETENTION_RANGE,
  HARNESS_ERRORS,
  HARNESS_HOOK_EVENTS,
  type HarnessHookEvent,
  type HarnessMcpServerConfig,
} from '@hammoc/shared';

// ── skills (Story 28.2) ──────────────────────────────────────────────────────────────────

// OS-reserved characters and trailing dot/space — blocked at validation time so
// the rename UI can rely on inline errors. Also catches path-traversal segments
// like `..` (trailing dot), `/foo`, `\foo`. Applied to both copy bodies (Zod
// .refine) and read/update name params (validateSkillName).
// eslint-disable-next-line no-control-regex
export const SKILL_RESERVED_NAME_RE = /[\\/<>:"|?*\x00-\x1F]|[. ]$/;

/** The frontmatter fields a SKILL.md frontmatter-form update patches. */
export const skillFrontmatterPatchSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  version: z.string().optional(),
});

// ── commands (Story 28.5) ────────────────────────────────────────────────────────────────

/**
 * A model the engine takes — an alias (the editor offers `inherit`/`sonnet`/
 * `opus`/`haiku`; `fable` and newer ones are as valid) or a full model ID, so a
 * file's own value saves back as written (RU-10.1.1 verify6 #19·new-19b).
 */
export const commandModelSchema = z.string().min(1).max(128);

export const commandFrontmatterSchema = z
  .object({
    description: z.string().max(2048).optional(),
    'argument-hint': z.string().max(256).optional(),
    'allowed-tools': z.string().max(2048).optional(),
    model: commandModelSchema.optional(),
  })
  .strict();

export const commandRelativePathSchema = z
  .string()
  .min(3)
  .max(512)
  .refine((v) => v.endsWith('.md'), { message: 'must end in .md' })
  .refine((v) => !v.includes('..'), { message: 'path traversal denied' })
  .refine(
    (v) =>
      v
        .replace(/\\/g, '/')
        .split('/')
        .every(
          (seg) =>
            seg.length > 0 &&
            // eslint-disable-next-line no-control-regex
            !/[\\<>:"|?*\x00-\x1F]/.test(seg) &&
            !/[. ]$/.test(seg),
        ),
    { message: 'OS-reserved characters or empty/trailing-dot segments not allowed' },
  );

export const commandDirectoryPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => !v.includes('..'), { message: 'path traversal denied' })
  .refine(
    (v) =>
      v
        .replace(/\\/g, '/')
        .replace(/\/+$/, '')
        .split('/')
        .every(
          (seg) =>
            seg.length > 0 &&
            // eslint-disable-next-line no-control-regex
            !/[\\<>:"|?*\x00-\x1F]/.test(seg) &&
            !/[. ]$/.test(seg),
        ),
    { message: 'OS-reserved characters or empty/trailing-dot segments not allowed' },
  );

// ── agents (Story 28.6) ──────────────────────────────────────────────────────────────────

/** Same rule as `commandModelSchema`; absent = the engine's default sub-agent model (#19). */
export const agentModelSchema = z.string().min(1).max(128);
/** A screen color the engine does not read — the editor offers six; a file's own name saves back (#19). */
export const agentColorSchema = z.string().min(1).max(64);
export const agentToolsStateSchema = z.enum(['omitted', 'empty', 'populated']);

/**
 * The agent names the engine takes (RU-10.1.1 verify26 new-A — the engine's agent-file
 * check): not empty, not starting with `-`, at most 256 characters, and no `:` after NFKC
 * normalization (reserved for plugin namespacing). Letter case, a leading digit and
 * non-ASCII letters are all fine — the old "3–50 lowercase" rule was not the engine's.
 */
export function isEngineAgentName(name: string): boolean {
  return (
    name.length > 0
    && name.length <= 256
    && !name.startsWith('-')
    && !name.normalize('NFKC').includes(':')
  );
}

/**
 * An engine agent name that is also a safe file stem for `<name>.md`: no OS-reserved
 * character (`/`, `\`, `:` …), no trailing dot or space, no `..`.
 */
export function isAgentFileName(name: string): boolean {
  return isEngineAgentName(name) && !SKILL_RESERVED_NAME_RE.test(name) && !name.includes('..');
}

export const agentNameSchema = z.string().refine(isAgentFileName, {
  message:
    "name must be 1-256 characters, must not start with '-', and must not hold ':', '/', '\\' or another character a file name cannot (nor end with '.' or a space, nor contain '..')",
});

export const agentFrontmatterSchema = z
  .object({
    name: agentNameSchema,
    description: z.string().min(1).max(8192),
    model: agentModelSchema.optional(),
    color: agentColorSchema.optional(),
    tools: z.array(z.string().min(1).max(64)).max(64).optional(),
  })
  .strict();

// ── permission rules (Story 61.10) ───────────────────────────────────────────────────────

/** The Claude Code settings files whose `permissions` object the harness tools read and write. */
export const PERMISSION_SETTINGS_SCOPES = ['user', 'project', 'local'] as const;
export type PermissionSettingsScope = (typeof PERMISSION_SETTINGS_SCOPES)[number];

/** The `permissions` sub-keys the tools read and write (`defaultMode` is one — never top-level). */
export const PERMISSION_SUB_KEYS = ['defaultMode', 'allow', 'deny', 'ask', 'additionalDirectories', 'disableBypassPermissionsMode'] as const;
export type PermissionSubKey = (typeof PERMISSION_SUB_KEYS)[number];

// ── hooks (Story 28.4 — moved out for Story 61.14) ───────────────────────────────────────

export const hookScopeSchema = z.enum(['project', 'user', 'local', 'plugin']);
/** Copy and create targets. */
export const editableHookScopeSchema = z.enum(['project', 'user']);
/** Where an existing hook card is edited or deleted — the local scope too (RU-10.1.2 #9). */
export const hookLocationScopeSchema = z.enum(['project', 'user', 'local']);
export const hookEventSchema = z.enum(HARNESS_HOOK_EVENTS as unknown as readonly [HarnessHookEvent, ...HarnessHookEvent[]]);
const hookTypeSchema = z.enum(['command', 'prompt']);

export const hookConfigSchema = z
  .object({
    type: hookTypeSchema,
    command: z.string().optional(),
    prompt: z.string().optional(),
    timeout: z.number().int().min(0).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.type === 'command' && !v.command) {
      ctx.addIssue({ code: 'custom', message: 'command is required for type=command', path: ['command'] });
    }
    if (v.type === 'prompt' && !v.prompt) {
      ctx.addIssue({ code: 'custom', message: 'prompt is required for type=prompt', path: ['prompt'] });
    }
    if (v.type === 'command' && v.prompt) {
      ctx.addIssue({ code: 'custom', message: 'prompt forbidden for type=command', path: ['prompt'] });
    }
    if (v.type === 'prompt' && v.command) {
      ctx.addIssue({ code: 'custom', message: 'command forbidden for type=prompt', path: ['command'] });
    }
  });

export const hookMatcherSchema = z.string().refine(
  (v) => {
    if (v === '') return true;
    try {
      new RegExp(v);
      return true;
    } catch {
      return false;
    }
  },
  { message: 'matcher must be a valid regex (pipes and wildcards allowed)' },
);

export const hookUpdateBodySchema = z
  .object({
    config: hookConfigSchema.optional(),
    matcher: z.union([hookMatcherSchema, z.null()]).optional(),
    raw: z.string().optional(),
    enabled: z.boolean().optional(),
    expectedMtime: z.string().optional(),
    expectedBackupMtime: z.string().optional(),
    // RU-15.1 v2 #3: content versions beside the mtimes (same-mtime external writes).
    expectedVersion: z.string().optional(),
    expectedBackupVersion: z.string().optional(),
    splitFromGroup: z.boolean().optional(),
    /**
     * Story 30.7 (Task A.3): when present and equal to `'local'`, the
     * workbench controller moves the shared project hook at the path params
     * to `.claude/settings.local.json` via `harnessHookService.moveToLocal()`
     * — the original leaves the shared `settings.json` (RU-11.3 v2 #5), so
     * `expectedMtime` is required there. Valid alongside exactly one of
     * `config` (a form save — merged into that hook so its fields outside the
     * form stay) or `raw` (written as typed); the matcher-only and enabled
     * paths are not honored. A card that already is local (query
     * `scope=local`) is saved where it is. The MCP hook tool's `local: true`
     * saves through `writeLocalSibling()` (append).
     */
    scope: z.literal('local').optional(),
  })
  .refine(
    (v) =>
      v.scope === 'local'
        ? (v.config !== undefined) !== (v.raw !== undefined)
        : [v.config, v.matcher !== undefined ? 1 : undefined, v.raw, v.enabled].filter(
            (x) => x !== undefined,
          ).length === 1,
    { message: "exactly one of config / matcher / raw / enabled is required (scope='local' requires config or raw)" },
  )
  .refine(
    (v) => v.splitFromGroup === undefined || v.matcher !== undefined,
    { message: 'splitFromGroup may only be set together with matcher', path: ['splitFromGroup'] },
  );

// ── MCP servers (Story 28.3 — moved out for Story 61.14) ─────────────────────────────────

export const mcpScopeSchema = z.enum(['project', 'user', 'local', 'plugin']);
/** Copy targets. */
export const editableMcpScopeSchema = z.enum(['project', 'user']);
/** Where an existing MCP server is edited or deleted — the local scope too (RU-10.1.2 #7). */
export const mcpLocationScopeSchema = z.enum(['project', 'user', 'local']);
export const mcpFileKindSchema = z.enum(['mcp.json', 'settings.json', 'plugin.json', 'claude.json']);
const mcpServerTypeSchema = z.enum(['stdio', 'sse', 'http', 'ws']);

export const mcpConfigSchema = z
  .object({
    type: mcpServerTypeSchema.optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    url: z.string().min(1).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    const type = v.type ?? 'stdio';
    if (type === 'stdio' && !v.command) {
      ctx.addIssue({ code: 'custom', message: 'command is required for stdio', path: ['command'] });
    }
    if (type !== 'stdio' && !v.url) {
      ctx.addIssue({ code: 'custom', message: 'url is required for ' + type, path: ['url'] });
    }
    // The engine sends headers on http and sse servers (RU-11.1.2 #7).
    if (type !== 'http' && type !== 'sse' && v.headers && Object.keys(v.headers).length > 0) {
      ctx.addIssue({ code: 'custom', message: 'headers only allowed for http and sse types', path: ['headers'] });
    }
  });

export const mcpUpdateBodySchema = z
  .object({
    config: mcpConfigSchema.optional(),
    raw: z.string().optional(),
    enabled: z.boolean().optional(),
    expectedMtime: z.string().optional(),
    // RU-15.1 v2 #3: the content version beside the mtime (same-mtime external writes).
    expectedVersion: z.string().optional(),
    /**
     * Story 30.7 (Task A.3): when present and equal to `'local'`, the
     * controller routes the save to this project's local scope —
     * `projects[<projectRoot>].mcpServers` of `~/.claude.json`, the one the
     * engine reads (RU-10.1.2 #7) — via `harnessMcpService.writeLocalSibling()`
     * instead of the main `.mcp.json`. Only valid alongside `config` or `raw` —
     * sibling save does not honor the enabled toggle path.
     */
    scope: z.literal('local').optional(),
  })
  .refine(
    (v) => [v.config, v.raw, v.enabled].filter((x) => x !== undefined).length === 1,
    { message: 'exactly one of config / raw / enabled is required' },
  )
  .refine(
    (v) => v.scope !== 'local' || v.enabled === undefined,
    { message: "scope='local' is incompatible with enabled toggle" },
  );

// OS-reserved characters and trailing dot/space — blocked at validation time so
// the rename UI can rely on inline errors. Matches the SkillCopyConflictDialog
// regex one-for-one.
// eslint-disable-next-line no-control-regex
export const MCP_RESERVED_NAME_RE = /[\\/<>:"|?*\x00-\x1F]|[. ]$/;

/** Throws HARNESS_PATH_DENIED for a server name with reserved or path-traversal characters. */
export function validateMcpName(name: string): void {
  if (MCP_RESERVED_NAME_RE.test(name)) {
    const err = new Error('mcp name contains reserved or path-traversal characters') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
}

/**
 * The local-scope save takes a config; a `raw` entry text is parsed back to one
 * (Story 30.7). A failure carries the message the route answers with HARNESS_PARSE_ERROR.
 */
export function mcpLocalConfigOf(body: {
  config?: HarnessMcpServerConfig;
  raw?: string;
}): { ok: true; config: HarnessMcpServerConfig | undefined } | { ok: false; message: string } {
  if (body.config || body.raw === undefined) return { ok: true, config: body.config };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.raw);
  } catch (cause) {
    return { ok: false, message: `raw payload is not valid JSON: ${(cause as Error).message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'raw payload must be an object' };
  }
  return { ok: true, config: parsed as HarnessMcpServerConfig };
}

// ── context builder (Story 31.2 — moved out for Story 61.14) ─────────────────────────────

export const contextBuilderManifestSchema = z.object({
  version: z.literal(1).optional(),
  enabled: z.boolean(),
  files: z.array(z.string()),
  variables: z.record(z.string(), z.boolean()),
  recentCommitsCount: z.number().optional(),
  customCommands: z.array(
    z.object({ command: z.string(), acknowledged: z.boolean() }),
  ),
});

// ── transcript retention (moved out for Story 61.15) ─────────────────────────────────────

/** `cleanupPeriodDays` as the panel saves it; null removes the key (engine default). */
export const transcriptRetentionDaysSchema = z
  .number()
  .int()
  .min(CLAUDE_TRANSCRIPT_RETENTION_RANGE.min)
  .max(CLAUDE_TRANSCRIPT_RETENTION_RANGE.max)
  .nullable();
