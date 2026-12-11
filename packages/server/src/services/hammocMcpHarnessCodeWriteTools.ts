/**
 * Story 61.14: the harness workbench's hook / MCP server / plugin / context builder / Codex hook
 * changes as Hammoc MCP tools — on the dependencies and helpers of `hammocMcpHarnessCodeTools.ts`,
 * which registers the reads.
 *
 * Grades (the highest surface each reaches — epic decision 2):
 *   · R4 — every change here: a hook runs code and can also block tool use (a guard), so making,
 *     editing, turning on OR off and copying one all widen what later sessions can do; an MCP
 *     server runs a program; a plugin brings hooks and MCP servers; the context builder's script
 *     runs at every session start (turning it off removes that SessionStart entry); revoking a
 *     Codex hook approval makes Codex skip that hook silently. Bypass only.
 *   · R5 + Bypass — deleting a hook (addressed by position, so `expectedMtime` is required) or an
 *     MCP server; `confirm` restates it.
 * Approving a Codex hook and trusting a Codex project have no tool (decision 3 — the person's), but
 * Codex itself trusts a git project when a Codex session first opens there with a writable sandbox.
 * A project-scope write reaches only listed projects that are not being relocated; a user-scope
 * (~/.claude) write is a global target, and so is the Codex revoke (it writes Codex's user config).
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { HARNESS_ERRORS, type HarnessHookUpdateRequest } from '@hammoc/shared';
import { mcpToolError, toolResult } from '../utils/mcpToolPolicy.js';
import type { GradeTarget } from '../utils/mcpGradePolicy.js';
import type { McpSessionContext } from '../utils/mcpSessionRegistry.js';
import {
  MCP_RESERVED_NAME_RE,
  contextBuilderManifestSchema,
  editableHookScopeSchema,
  editableMcpScopeSchema,
  hookConfigSchema,
  hookEventSchema,
  hookMatcherSchema,
  hookUpdateBodySchema,
  mcpConfigSchema,
  mcpFileKindSchema,
  mcpLocalConfigOf,
  mcpUpdateBodySchema,
} from '../utils/harnessRequestSchemas.js';
import { GradeTargetError, registerGradedTool, type GradeGateDeps } from './hammocMcpGradeGate.js';
import { errCode, errText, projectSlugArg, requireWritableProject, resolveHarnessProject, resolvePluginSourceProject } from './hammocMcpHarnessTools.js';
import {
  HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL,
  HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL,
  HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL,
  HAMMOC_HARNESS_HOOK_COPY_TOOL,
  HAMMOC_HARNESS_HOOK_DELETE_TOOL,
  HAMMOC_HARNESS_HOOK_WRITE_TOOL,
  HAMMOC_HARNESS_HOOKS_READ_TOOL,
  HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL,
  HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL,
  HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL,
  HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL,
  HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL,
  HAMMOC_HARNESS_PLUGINS_LIST_TOOL,
  assertNoCodeMask,
  checkedMcpName,
  defaultHarnessCodeDeps,
  harnessCodeErrorText,
  maskCodexHookCard,
  maskMcpConfig,
  type HarnessCodeToolDeps,
} from './hammocMcpHarnessCodeTools.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('hammocMcpHarness');

const refused = (why: string) => new GradeTargetError(`Refused: ${why} Nothing was changed.`);

/** Each call's gate target: the project (listed, not being moved) or the user scope (global). */
async function scopeTarget(
  scope: 'project' | 'user' | 'local',
  caller: McpSessionContext | undefined,
  deps: HarnessCodeToolDeps,
  argSlug: string | undefined,
  purpose: string,
): Promise<{ target: GradeTarget; projectSlug?: string }> {
  if (scope === 'user') return { target: { global: true } };
  const p = await requireWritableProject(caller, deps, argSlug, purpose);
  return { target: { projectSlugs: [p.projectSlug] }, projectSlug: p.projectSlug };
}

/**
 * The listed source project of a copy (read, not written — not relocation-guarded). A plugin
 * source's is the project its list was read for, so the copy takes the install it showed (verify21).
 */
async function sourceProject(caller: McpSessionContext | undefined, deps: HarnessCodeToolDeps, scope: string, argSlug: string | undefined, purpose: string) {
  if (scope === 'user') return undefined;
  const p = scope === 'plugin' ? await resolvePluginSourceProject(caller, deps, argSlug, purpose) : await resolveHarnessProject(caller, deps, argSlug, purpose);
  if (p && !p.ok) throw new GradeTargetError(p.message);
  return p?.projectSlug;
}

/**
 * MCP config / raw writes replace the fields they carry — a raw (and local) write the whole entry,
 * a config write the form fields where the hidden values (env, headers) sit (AC 5): refuse when the
 * entry now in the file the write goes to has fields a read tool hides — leaving them out would
 * erase them silently.
 */
async function assertNoHiddenMcpFields(deps: HarnessCodeToolDeps, scope: 'project' | 'user' | 'local', projectSlug: string | undefined, name: string, local: boolean): Promise<void> {
  let config;
  try {
    config = (local ? await deps.mcp.readLocalServer(projectSlug!, name) : await deps.mcp.readServer(await deps.mcp.resolveSource({ scope, name, projectSlug }), name)).config;
  } catch (err) {
    if (errCode(err) === HARNESS_ERRORS.HARNESS_MCP_NOT_FOUND.code) return; // a new name — nothing to erase
    throw refused(harnessCodeErrorText(err));
  }
  const hidden = maskMcpConfig(config).maskedPaths;
  if (hidden.length > 0) {
    throw refused(
      `MCP server "${name}" has values a read tool hides (${hidden.join(', ')}), and a config / raw write replaces the fields that hold them, ` +
        'so it would erase them. A person edits this server in the harness workbench; turning it on / off (`enabled`), copying and deleting still work.',
    );
  }
}

const hookPosition = (h: { event: string; groupIndex: number; hookIndex: number }) => `${h.event}/${h.groupIndex}/${h.hookIndex}`;

// ── Registrar ────────────────────────────────────────────────────────────────────────────

/**
 * Register the Story 61.14 harness change tools on an McpServer. Called per MCP session by
 * `hammocMcpService.buildServer()` (the bundle-guarded server — all nine are the `harness`
 * bundle's). `gateDeps` overrides the grade gate's deps in unit tests.
 */
export function registerHarnessCodeWriteTools(server: McpServer, deps: HarnessCodeToolDeps = defaultHarnessCodeDeps(), gateDeps?: GradeGateDeps): void {
  const done = (tool: string, detail: string) => log.info(`MCP ${tool.replace(/^hammoc_/, '')}: ${detail}`);
  const failure = (tool: string, what: string, err: unknown, hint = '') => {
    log.warn(`MCP ${tool.replace(/^hammoc_/, '')} failed: ${errText(err)}`);
    return mcpToolError(`Nothing was changed — could not ${what}: ${harnessCodeErrorText(err)}${hint}`);
  };
  const editableScope = (what: string, local: string) => z.enum(['project', 'user', 'local']).describe(`'project' (the project's ${what}), 'local' (this project's ${local} — this PC only) or 'user' (~/.claude — global; a Codex session needs danger-full-access).`);
  // RU-15.1 v2 #3: the content version beside each modified time — a change that kept the time is still refused.
  const expectedVersionArg = (from: string) =>
    z.string().optional().describe(`The ${from} the read returned — refuses the write if the content changed since, even when the modified time did not.`);

  // ── R4: hammoc_harness_hook_write ──
  const hookUpdateArg = z
    .object({
      event: hookEventSchema,
      groupIndex: z.number().int().min(0),
      hookIndex: z.number().int().min(0),
      disabledByBackup: z.boolean().optional().describe('The hook is turned off (from its card).'),
      config: hookConfigSchema.optional().describe('The whole new hook { type, command | prompt, timeout? }.'),
      matcher: z.union([hookMatcherSchema, z.null()]).optional().describe("The group's matcher regex (null = none). Every hook of the group shares it unless `splitFromGroup: true`."),
      splitFromGroup: z.boolean().optional(),
      raw: z.string().optional().describe('The raw `{ matcher?, hooks: [<this hook>] }` JSON text.'),
      enabled: z.boolean().optional().describe('Turn the hook on / off (moves it between settings.json and hooks.disabled.json).'),
      local: z.literal(true).optional().describe("With `config` or `raw`: save to the project's .claude/settings.local.json as a new group instead (a `config` save keeps this hook's other fields)."),
    })
    .strict();
  type HookGuards = { expectedMtime?: string; expectedVersion?: string; expectedBackupMtime?: string; expectedBackupVersion?: string };
  const hookUpdateBody = (u: z.infer<typeof hookUpdateArg>, g: HookGuards) => ({
    config: u.config,
    matcher: u.matcher,
    raw: u.raw,
    enabled: u.enabled,
    expectedMtime: g.expectedMtime,
    expectedBackupMtime: g.expectedBackupMtime,
    expectedVersion: g.expectedVersion,
    expectedBackupVersion: g.expectedBackupVersion,
    splitFromGroup: u.splitFromGroup,
    ...(u.local ? { scope: 'local' as const } : {}),
  });
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_HOOK_WRITE_TOOL,
      grade: 'R4',
      title: 'Make, edit or turn on / off a Claude hook',
      description:
        'Change a Claude Code hook as the harness workbench does. `create` { event, matcher?, config } adds one; `update` ' +
        `{ event, groupIndex, hookIndex, disabledByBackup? } (a card's position from ${HAMMOC_HARNESS_HOOKS_READ_TOOL}) with ` +
        'exactly one of `config`, `matcher` (+ `splitFromGroup`), `raw` or `enabled` edits or turns one on / off; `local: true` ' +
        "with `config` or `raw` saves it to the project's .claude/settings.local.json instead. A hook runs code and can block tool use, " +
        'so only a Bypass session may change it — turning one off too; a confirmation card asks a person from any other session — do not send it again while that card is open. Pass the read ' +
        '`mtime` and `version` as `expectedMtime` and `expectedVersion` (and `backupMtimeByScope` / `backupVersionByScope` as `expectedBackupMtime` / ' +
        '`expectedBackupVersion` when turning on / off). Hidden secret lines cannot be written back.',
      inputSchema: {
        scope: editableScope('.claude/settings.json', '.claude/settings.local.json'),
        projectSlug: projectSlugArg,
        create: z.object({ event: hookEventSchema, matcher: hookMatcherSchema.optional(), config: hookConfigSchema }).strict().optional(),
        update: hookUpdateArg.optional(),
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg("card's `version`"),
        expectedBackupMtime: z.string().optional(),
        expectedBackupVersion: expectedVersionArg('`backupVersionByScope` value of the scope'),
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        if ([input.create, input.update].filter((x) => x !== undefined).length !== 1) throw refused('pass exactly one of `create` or `update`.');
        if (input.update) {
          if (input.update.local && input.scope !== 'project') throw refused("`local: true` saves to the project's .claude/settings.local.json — project scope only.");
          const parsed = hookUpdateBodySchema.safeParse(hookUpdateBody(input.update, input));
          if (!parsed.success) throw refused(`${parsed.error.issues[0]?.message ?? 'invalid update'}.`);
          assertNoCodeMask(input.update.config, input.update.raw);
        } else {
          if (input.scope === 'local') throw refused("`create` adds to the project's or the user's settings — create in 'project' and save it with `local: true`.");
          assertNoCodeMask(input.create?.config);
        }
        return (await scopeTarget(input.scope, caller, deps, input.projectSlug, 'changing a hook')).target;
      },
      screen: 'harness-code',
    },
    async (args, caller) => {
      const p = args.scope !== 'user' ? await resolveHarnessProject(caller, deps, args.projectSlug, 'changing a hook') : undefined;
      if (p && !p.ok) return mcpToolError(p.message);
      const projectSlug = p?.projectSlug;
      const where = { scope: args.scope, ...(projectSlug ? { projectSlug } : {}) };
      try {
        if (args.create) {
          const c = args.create;
          const res = await deps.hooks.createHook({ scope: args.scope as 'project' | 'user', projectSlug, event: c.event, matcher: c.matcher, config: c.config, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion });
          done(HAMMOC_HARNESS_HOOK_WRITE_TOOL, `scope=${args.scope}${projectSlug ? ` project=${projectSlug}` : ''} create event=${c.event}`);
          return toolResult(`Created a ${c.config.type} hook for ${c.event} at ${hookPosition({ event: c.event, groupIndex: res.newGroupIndex, hookIndex: res.newHookIndex })}.`, { ...where, event: c.event, ...res });
        }
        const u = args.update!;
        if (u.local) {
          // A form save keeps the edited hook's fields outside { type, command | prompt, timeout } (RU-10.1.2 #5).
          const res = await deps.hooks.writeLocalSibling({
            projectSlug: projectSlug!,
            event: u.event,
            matcher: u.matcher === null ? undefined : u.matcher,
            ...(u.raw !== undefined
              ? { raw: u.raw }
              : { config: u.config!, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion, source: await deps.hooks.resolveSource({ scope: 'project', event: u.event, groupIndex: u.groupIndex, hookIndex: u.hookIndex, projectSlug, disabledByBackup: u.disabledByBackup }) }),
          });
          done(HAMMOC_HARNESS_HOOK_WRITE_TOOL, `scope=local project=${projectSlug} event=${u.event}`);
          return toolResult(`Saved the hook to .claude/settings.local.json of project "${projectSlug}".`, { ...where, event: u.event, ...res });
        }
        const loc = await deps.hooks.resolveSource({ scope: args.scope, event: u.event, groupIndex: u.groupIndex, hookIndex: u.hookIndex, projectSlug, disabledByBackup: u.disabledByBackup });
        const { scope: _local, ...body } = hookUpdateBody(u, args);
        const res = await deps.hooks.updateHook(loc, body as HarnessHookUpdateRequest);
        const op = u.enabled !== undefined ? (u.enabled ? 'turned on' : 'turned off') : u.config ? 'edited' : u.raw !== undefined ? 'rewrote' : 'changed the matcher of';
        done(HAMMOC_HARNESS_HOOK_WRITE_TOOL, `scope=${args.scope}${projectSlug ? ` project=${projectSlug}` : ''} hook=${hookPosition(u)} ${op}`);
        return toolResult(`${op[0].toUpperCase()}${op.slice(1)} hook ${hookPosition(u)}.`, { ...where, event: u.event, groupIndex: u.groupIndex, hookIndex: u.hookIndex, ...res });
      } catch (err) {
        return failure(HAMMOC_HARNESS_HOOK_WRITE_TOOL, 'change the hook', err);
      }
    },
    gateDeps,
  );

  // ── R4: hammoc_harness_hook_copy ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_HOOK_COPY_TOOL,
      grade: 'R4',
      title: 'Copy a Claude hook to another scope',
      description:
        "Copy one hook (from a card's position) between the project, local, user and plugin scopes into the project's or the user's " +
        "settings, as the workbench's copy dialog does. `onConflict`: overwrite / skip / duplicate (a same-matcher, same-body hook " +
        'at the target). The copied hook runs at the target from then on — `acknowledgedWarning: true` states that was confirmed ' +
        '(the dialog asks the person). Only a Bypass session may copy; a confirmation card asks a person from any other session — do not send it again while that card is open.',
      inputSchema: {
        source: z
          .object({
            scope: z.enum(['project', 'user', 'local', 'plugin']),
            projectSlug: z.string().optional().describe("For scope 'project' or 'local', and the project whose list a 'plugin' source came from (default: the calling session's project)."),
            pluginKey: z.string().min(1).optional(),
            event: hookEventSchema,
            groupIndex: z.number().int().min(0),
            hookIndex: z.number().int().min(0),
            disabledByBackup: z.boolean().optional().describe("The card's `disabledByBackup` — a hook turned off into the backup file (project / user)."),
          })
          .strict(),
        targetScope: editableHookScopeSchema,
        targetProjectSlug: z.string().optional().describe("For targetScope 'project' (default: the calling session's project)."),
        onConflict: z.enum(['overwrite', 'skip', 'duplicate']),
        acknowledgedWarning: z.boolean().describe('The copy runs at the target from then on — true once that is confirmed.'),
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        if (input.source.scope === 'plugin' && !input.source.pluginKey) throw refused("a 'plugin' source needs `pluginKey`.");
        if (input.source.scope === 'plugin' && input.source.disabledByBackup) throw refused('a plugin hook is never turned off into a backup file.');
        await sourceProject(caller, deps, input.source.scope, input.source.projectSlug, 'copying a hook');
        return (await scopeTarget(input.targetScope, caller, deps, input.targetProjectSlug, 'copying a hook')).target;
      },
      screen: 'harness-code',
    },
    async (args, caller) => {
      try {
        const src = await sourceProject(caller, deps, args.source.scope, args.source.projectSlug, 'copying a hook');
        const dst = args.targetScope === 'project' ? await requireWritableProject(caller, deps, args.targetProjectSlug, 'copying a hook') : undefined;
        const res = await deps.hooks.copyHook({
          sourceScope: args.source.scope,
          sourceProjectSlug: src,
          sourcePluginKey: args.source.pluginKey,
          sourceEvent: args.source.event,
          sourceGroupIndex: args.source.groupIndex,
          sourceHookIndex: args.source.hookIndex,
          sourceDisabledByBackup: args.source.disabledByBackup,
          targetScope: args.targetScope,
          targetProjectSlug: dst?.projectSlug,
          onConflict: args.onConflict,
          acknowledgedWarning: args.acknowledgedWarning,
        });
        done(HAMMOC_HARNESS_HOOK_COPY_TOOL, `${args.source.scope}→${args.targetScope} hook=${hookPosition(args.source)}${res.skipped ? ' skipped' : ''}`);
        return toolResult(res.skipped ? 'The same hook already exists at the target — skipped.' : `Copied hook ${hookPosition(args.source)} to the ${args.targetScope} scope.`, {
          targetScope: args.targetScope,
          ...(dst ? { targetProjectSlug: dst.projectSlug } : {}),
          ...res,
        });
      } catch (err) {
        if (err instanceof GradeTargetError) return mcpToolError(err.message);
        return failure(HAMMOC_HARNESS_HOOK_COPY_TOOL, 'copy the hook', err);
      }
    },
    gateDeps,
  );

  // ── R4: hammoc_harness_mcp_server_write ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL,
      grade: 'R4',
      title: 'Make, edit or turn on / off an MCP server',
      description:
        "Change an MCP server by name as the harness workbench does — the project's .mcp.json, or the user's or this project's local servers in ~/.claude.json. Exactly one of " +
        '`config` (the form fields { type?, command, args, url, headers, env } — they replace those fields, the entry\'s other ' +
        'fields stay), `raw` (the entry\'s JSON text — it replaces the whole entry) or `enabled` ' +
        '(turn it on / off). A new name is created. `local: true` with `config` / `raw` saves the whole entry to this project\'s local scope in ~/.claude.json (this PC only) ' +
        'instead. An MCP server runs a program, so only a Bypass session may change it; a confirmation card asks a person from any other session — do not send it again while that card is open. A config / raw write ' +
        `is refused for a server with values ${HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL} hides (a person edits those) and for ` +
        'content that carries a mask. Pass the read `mtime` and `version` as `expectedMtime` and `expectedVersion`.',
      inputSchema: {
        scope: editableScope('.mcp.json', 'servers in ~/.claude.json'),
        projectSlug: projectSlugArg,
        name: z.string().min(1),
        config: mcpConfigSchema.optional(),
        raw: z.string().optional(),
        enabled: z.boolean().optional(),
        local: z.literal(true).optional(),
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg("source's `version`"),
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        checkedMcpName(input.name);
        const parsed = mcpUpdateBodySchema.safeParse({ config: input.config, raw: input.raw, enabled: input.enabled, expectedMtime: input.expectedMtime, expectedVersion: input.expectedVersion, ...(input.local ? { scope: 'local' } : {}) });
        if (!parsed.success) throw refused(`${parsed.error.issues[0]?.message ?? 'invalid request'}.`);
        if (input.local && input.scope !== 'project') throw refused("`local: true` saves to this project's local scope in ~/.claude.json — from the project scope only.");
        assertNoCodeMask(input.config, input.raw);
        const t = await scopeTarget(input.scope, caller, deps, input.projectSlug, 'changing an MCP server');
        if (input.enabled === undefined) await assertNoHiddenMcpFields(deps, input.scope, t.projectSlug, input.name, input.local === true);
        return t.target;
      },
      screen: 'harness-code',
    },
    async (args, caller) => {
      const p = args.scope !== 'user' ? await resolveHarnessProject(caller, deps, args.projectSlug, 'changing an MCP server') : undefined;
      if (p && !p.ok) return mcpToolError(p.message);
      const projectSlug = p?.projectSlug;
      const where = { scope: args.scope, ...(projectSlug ? { projectSlug } : {}), name: args.name };
      try {
        if (args.local) {
          const local = mcpLocalConfigOf(args);
          if (!local.ok) return mcpToolError(`Nothing was changed — the raw entry could not be parsed: ${local.message}.`);
          const res = await deps.mcp.writeLocalSibling({ projectSlug: projectSlug!, name: args.name, config: local.config!, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion });
          done(HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, `scope=local project=${projectSlug} server=${args.name}`);
          return toolResult(`Saved MCP server "${args.name}" to the local scope (~/.claude.json) of project "${projectSlug}".`, { ...where, ...res });
        }
        const source = await deps.mcp.resolveSource({ scope: args.scope, name: args.name, projectSlug });
        const res = await deps.mcp.updateServer(source, args.name, { config: args.config, raw: args.raw, enabled: args.enabled, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion });
        const op = args.enabled !== undefined ? (args.enabled ? 'Turned on' : 'Turned off') : 'Saved';
        done(HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, `scope=${args.scope}${projectSlug ? ` project=${projectSlug}` : ''} server=${args.name} ${op.toLowerCase()}`);
        return toolResult(`${op} MCP server "${args.name}".`, { ...where, ...res });
      } catch (err) {
        return failure(HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, 'change the MCP server', err);
      }
    },
    gateDeps,
  );

  // ── R4: hammoc_harness_mcp_server_copy ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL,
      grade: 'R4',
      title: 'Copy an MCP server to another scope',
      description:
        "Copy one MCP server between the project, user, local and plugin scopes into the project's .mcp.json or the user's servers in ~/.claude.json, as " +
        "the workbench's copy dialog does — the server reads the source itself, hidden values included. `targetName` names the " +
        'copy; `onConflict`: overwrite / skip / rename. A source that looks like it holds a secret needs `acknowledgedSecret: true` ' +
        '(the dialog asks the person). Only a Bypass session may copy; a confirmation card asks a person from any other session — do not send it again while that card is open.',
      inputSchema: {
        source: z
          .object({
            scope: z.enum(['project', 'user', 'local', 'plugin']),
            projectSlug: z.string().optional().describe("For scope 'project' or 'local', and the project whose list a 'plugin' source came from (default: the calling session's project)."),
            pluginKey: z.string().min(1).optional(),
            fileKind: mcpFileKindSchema.optional().describe("A plugin source's file (from its card's `sourceFileKind`)."),
            name: z.string().min(1),
          })
          .strict(),
        targetScope: editableMcpScopeSchema,
        targetProjectSlug: z.string().optional().describe("For targetScope 'project' (default: the calling session's project)."),
        targetName: z.string().min(1),
        onConflict: z.enum(['overwrite', 'skip', 'rename']),
        acknowledgedSecret: z.boolean().optional().describe('The source holds what looks like a secret and copying it as it is was confirmed.'),
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        checkedMcpName(input.source.name);
        if (MCP_RESERVED_NAME_RE.test(input.targetName)) throw refused('`targetName` contains reserved characters.');
        if (input.source.scope === 'plugin' && !input.source.pluginKey) throw refused("a 'plugin' source needs `pluginKey`.");
        await sourceProject(caller, deps, input.source.scope, input.source.projectSlug, 'copying an MCP server');
        return (await scopeTarget(input.targetScope, caller, deps, input.targetProjectSlug, 'copying an MCP server')).target;
      },
      screen: 'harness-code',
    },
    async (args, caller) => {
      try {
        const src = await sourceProject(caller, deps, args.source.scope, args.source.projectSlug, 'copying an MCP server');
        const dst = args.targetScope === 'project' ? await requireWritableProject(caller, deps, args.targetProjectSlug, 'copying an MCP server') : undefined;
        const res = await deps.mcp.copyServer({
          sourceScope: args.source.scope,
          sourceProjectSlug: src,
          sourcePluginKey: args.source.pluginKey,
          sourceFileKind: args.source.fileKind,
          sourceName: args.source.name,
          targetScope: args.targetScope,
          targetProjectSlug: dst?.projectSlug,
          targetName: args.targetName,
          onConflict: args.onConflict,
          acknowledgedSecret: args.acknowledgedSecret,
        });
        done(HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL, `${args.source.scope}→${args.targetScope} server=${args.source.name}→${res.finalName}${res.skipped ? ' skipped' : ''}`);
        return toolResult(res.skipped ? `"${args.targetName}" already exists at the target — skipped.` : `Copied MCP server "${args.source.name}" as "${res.finalName}".`, {
          targetScope: args.targetScope,
          ...(dst ? { targetProjectSlug: dst.projectSlug } : {}),
          ...res,
        });
      } catch (err) {
        if (err instanceof GradeTargetError) return mcpToolError(err.message);
        return failure(HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL, 'copy the MCP server', err);
      }
    },
    gateDeps,
  );

  // ── R4: hammoc_harness_plugin_toggle ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL,
      grade: 'R4',
      title: 'Turn an installed plugin on or off',
      description:
        "Turn an installed plugin on or off by its key (\"<name>@<marketplace>\"), as the workbench's switch does — it writes " +
        `\`enabledPlugins\` in the settings file its card names (\`settingsScope\` in ${HAMMOC_HARNESS_PLUGINS_LIST_TOOL}: the user's ` +
        "is global, the project's or its `settings.local.json` is that project). A plugin brings hooks and MCP servers, so only a Bypass session may switch it; a confirmation card asks a person from any other session — do not send it again while that card is open. " +
        "Pass the card's `settingsMtime` and `settingsVersion` as `expectedMtime` and `expectedVersion`. Installing is done from the marketplace on the screen.",
      inputSchema: {
        key: z.string().min(1),
        enabled: z.boolean(),
        projectSlug: projectSlugArg,
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg("card's `settingsVersion`"),
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        const p = await resolveHarnessProject(caller, deps, input.projectSlug, 'switching a plugin');
        if (!p.ok) throw new GradeTargetError(p.message);
        // Judged by the files the toggle writes (RU-05.4 #9, v2 verify6 #11): the project's
        // `settings.json` or `settings.local.json` is that project; the user's is global — and
        // turning off in a list-format file can write the files below it too.
        let writes;
        try {
          writes = await deps.plugins.toggleWrites({ key: input.key, enabled: input.enabled }, p.projectSlug);
        } catch (err) {
          throw refused(harnessCodeErrorText(err));
        }
        if (!writes.some((layer) => layer !== 'user')) return { global: true };
        const projectSlugs = [(await requireWritableProject(caller, deps, input.projectSlug, 'switching a plugin')).projectSlug];
        return writes.includes('user') ? { projectSlugs, global: true } : { projectSlugs };
      },
      screen: 'harness-code',
    },
    async (args, caller) => {
      const p = await resolveHarnessProject(caller, deps, args.projectSlug, 'switching a plugin');
      if (!p.ok) return mcpToolError(p.message);
      try {
        const res = await deps.plugins.toggle({ key: args.key, enabled: args.enabled, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion }, p.projectSlug);
        done(HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, `plugin=${args.key} ${args.enabled ? 'on' : 'off'} project=${p.projectSlug}`);
        return toolResult(`Turned plugin "${args.key}" ${args.enabled ? 'on' : 'off'}.`, { key: args.key, enabled: args.enabled, ...res });
      } catch (err) {
        return failure(HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, 'switch the plugin', err);
      }
    },
    gateDeps,
  );

  // ── R4: hammoc_harness_context_builder_write ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL,
      grade: 'R4',
      title: "Save or turn off a project's context builder",
      description:
        "Save the project's SessionStart context builder as its panel does — `manifest` (the whole manifest: enabled, files, " +
        'variables, recentCommitsCount?, customCommands [{ command, acknowledged }]) writes .hammoc/context-builder.json and, ' +
        "when enabled, regenerates its script and the SessionStart entry in .claude/settings.json (off removes them); `disable: true` " +
        'keeps the declaration but turns it off. A user command runs at every session start and is written into the script only ' +
        'with `acknowledged: true` (the panel asks the person). Only a Bypass session may change it; a confirmation card asks a person from any other session — do not send it again while that card is open. Pass the read `mtime` and `version` as ' +
        '`expectedMtime` and `expectedVersion`. Hidden secret lines cannot be written back.',
      inputSchema: {
        projectSlug: projectSlugArg,
        manifest: contextBuilderManifestSchema.optional(),
        disable: z.literal(true).optional(),
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg('`version`'),
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        if ([input.manifest, input.disable].filter((x) => x !== undefined).length !== 1) throw refused('pass exactly one of `manifest` or `disable: true`.');
        assertNoCodeMask(input.manifest?.customCommands.map((c) => c.command));
        return { projectSlugs: [(await requireWritableProject(caller, deps, input.projectSlug, 'changing the context builder')).projectSlug] };
      },
      screen: 'harness-code',
    },
    async (args, caller) => {
      const p = await resolveHarnessProject(caller, deps, args.projectSlug, 'changing the context builder');
      if (!p.ok) return mcpToolError(p.message);
      try {
        if (args.disable) {
          const res = await deps.contextBuilder.disable(p.projectSlug, args.expectedMtime, args.expectedVersion);
          done(HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL, `project=${p.projectSlug} disable`);
          return toolResult(`Turned off the context builder of project "${p.projectSlug}" (script and SessionStart entry removed).`, { projectSlug: p.projectSlug, success: true, ...res });
        }
        const res = await deps.contextBuilder.write(p.projectSlug, args.manifest, args.expectedMtime, args.expectedVersion);
        done(HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL, `project=${p.projectSlug} save enabled=${args.manifest!.enabled}`);
        return toolResult(`Saved the context builder of project "${p.projectSlug}"${args.manifest!.enabled ? ' and regenerated its script' : ' (off)'}.`, { projectSlug: p.projectSlug, ...res });
      } catch (err) {
        return failure(HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL, 'change the context builder', err);
      }
    },
    gateDeps,
  );

  // ── R4: hammoc_harness_codex_hook_revoke ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL,
      grade: 'R4',
      title: "Revoke a Codex project hook's approval",
      description:
        `Remove one approved Codex project hook's approval record (its \`key\` from ${HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL}), as the ` +
        "screen's revoke does — through a short-lived Codex app-server writing Codex's user config, re-read afterwards. Codex then " +
        'skips that hook silently, which can drop a guard, so only a Bypass session may revoke; a confirmation card asks a person from any other session — do not send it again while that card is open. Approving a hook and trusting a ' +
        "project stay the person's.",
      inputSchema: { projectSlug: projectSlugArg, key: z.string().min(1).max(4096) },
      annotations: { openWorldHint: false },
      target: async (input, caller) => ({
        projectSlugs: [(await requireWritableProject(caller, deps, input.projectSlug, 'revoking a Codex hook approval')).projectSlug],
        global: true,
      }),
      screen: 'harness-code',
    },
    async (args, caller) => {
      const p = await resolveHarnessProject(caller, deps, args.projectSlug, 'revoking a Codex hook approval');
      if (!p.ok) return mcpToolError(p.message);
      try {
        const state = await deps.codexHooks.revoke({ projectSlug: p.projectSlug, key: args.key });
        done(HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL, `project=${p.projectSlug} revoked one hook approval`);
        return toolResult(`Revoked the Codex approval of that hook in project "${p.projectSlug}".`, { projectSlug: p.projectSlug, ...state, hooks: state.hooks.map(maskCodexHookCard) });
      } catch (err) {
        return failure(HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL, 'revoke the Codex hook approval', err);
      }
    },
    gateDeps,
  );

  // ── R5 + Bypass: hammoc_harness_hook_delete ──
  const turnedOffHint = ` A turned-off hook (\`disabledByBackup\`) is not deleted here: turn it on with ${HAMMOC_HARNESS_HOOK_WRITE_TOOL} first, read again, then delete.`;
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_HOOK_DELETE_TOOL,
      grade: 'R5',
      title: 'Delete a Claude hook',
      description:
        "Delete one hook by its card's position, as the workbench's delete button does (an emptied group goes too). `confirm` must " +
        'restate the position as "<event>/<groupIndex>/<hookIndex>". Positions shift when hooks change, so `expectedMtime` (the ' +
        `card's \`mtime\` from ${HAMMOC_HARNESS_HOOKS_READ_TOOL}, with its \`version\` as \`expectedVersion\`) is required — a changed file is refused rather than deleting ` +
        'another hook. Only a Bypass session may delete; a confirmation card asks a person from any other session — do not send it again while that card is open. Turned-off hooks are deleted after turning them on.',
      inputSchema: {
        scope: editableScope('.claude/settings.json', '.claude/settings.local.json'),
        projectSlug: projectSlugArg,
        event: hookEventSchema,
        groupIndex: z.number().int().min(0),
        hookIndex: z.number().int().min(0),
        expectedMtime: z.string().describe("The card's `mtime` (required)."),
        expectedVersion: expectedVersionArg("card's `version`"),
        confirm: z.string().describe('"<event>/<groupIndex>/<hookIndex>" again.'),
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      alsoRequireBypass: true,
      target: async (input, caller) => ({
        ...(await scopeTarget(input.scope, caller, deps, input.projectSlug, 'deleting a hook')).target,
        confirm: hookPosition(input),
      }),
      screen: 'harness-code',
    },
    async (args, caller) => {
      const p = args.scope !== 'user' ? await resolveHarnessProject(caller, deps, args.projectSlug, 'deleting a hook') : undefined;
      if (p && !p.ok) return mcpToolError(p.message);
      const projectSlug = p?.projectSlug;
      try {
        const hook = await deps.hooks.readHook(await deps.hooks.resolveSource({ scope: args.scope, event: args.event, groupIndex: args.groupIndex, hookIndex: args.hookIndex, projectSlug }));
        await deps.hooks.deleteHook({ scope: args.scope, projectSlug, event: args.event, groupIndex: args.groupIndex, hookIndex: args.hookIndex, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion });
        done(HAMMOC_HARNESS_HOOK_DELETE_TOOL, `scope=${args.scope}${projectSlug ? ` project=${projectSlug}` : ''} hook=${hookPosition(args)}`);
        return toolResult(`Deleted hook ${hookPosition(args)}.`, {
          deleted: {
            scope: args.scope,
            ...(projectSlug ? { projectSlug } : {}),
            event: args.event,
            groupIndex: args.groupIndex,
            hookIndex: args.hookIndex,
            type: hook.config.type,
            ...(hook.matcher !== undefined ? { matcher: hook.matcher } : {}),
          },
        });
      } catch (err) {
        const code = errCode(err);
        const stale = code === HARNESS_ERRORS.HARNESS_STALE_WRITE.code || code === HARNESS_ERRORS.HARNESS_HOOK_NOT_FOUND.code;
        return failure(HAMMOC_HARNESS_HOOK_DELETE_TOOL, 'delete the hook', err, stale ? turnedOffHint : '');
      }
    },
    gateDeps,
  );

  // ── R5 + Bypass: hammoc_harness_mcp_server_delete ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL,
      grade: 'R5',
      title: 'Delete an MCP server',
      description:
        "Delete one MCP server from the project's .mcp.json, or the user's or this project's local servers in ~/.claude.json, as the workbench's delete button does. `confirm` " +
        `must restate its \`name\`. Only a Bypass session may delete; a confirmation card asks a person from any other session — do not send it again while that card is open. Pass the read \`mtime\` (from ${HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL}) ` +
        'and `version` as `expectedMtime` and `expectedVersion` to refuse if the file changed.',
      inputSchema: {
        scope: editableScope('.mcp.json', 'servers in ~/.claude.json'),
        projectSlug: projectSlugArg,
        name: z.string().min(1),
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg("source's `version`"),
        confirm: z.string().describe('The server name again.'),
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      alsoRequireBypass: true,
      target: async (input, caller) => ({
        ...(await scopeTarget(input.scope, caller, deps, input.projectSlug, 'deleting an MCP server')).target,
        confirm: checkedMcpName(input.name),
      }),
      screen: 'harness-code',
    },
    async (args, caller) => {
      const p = args.scope !== 'user' ? await resolveHarnessProject(caller, deps, args.projectSlug, 'deleting an MCP server') : undefined;
      if (p && !p.ok) return mcpToolError(p.message);
      const projectSlug = p?.projectSlug;
      try {
        const source = await deps.mcp.resolveSource({ scope: args.scope, name: args.name, projectSlug });
        await deps.mcp.deleteServer(source, args.name, { scope: args.scope, projectSlug, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion });
        done(HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL, `scope=${args.scope}${projectSlug ? ` project=${projectSlug}` : ''} server=${args.name}`);
        return toolResult(`Deleted MCP server "${args.name}".`, { deleted: { scope: args.scope, ...(projectSlug ? { projectSlug } : {}), name: args.name } });
      } catch (err) {
        return failure(HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL, 'delete the MCP server', err);
      }
    },
    gateDeps,
  );
}
