/**
 * Story 61.14: the harness workbench's code-run and guard surface as Hammoc MCP tools — Claude
 * hooks, MCP servers, plugins, the Codex project hooks' approval state and the SessionStart
 * context builder. This module holds the dependencies, the secret masking and the error lines
 * and registers the five R1 reads; `hammocMcpHarnessCodeWriteTools.ts` registers the seven R4
 * changes and the two R5 deletes on the same dependencies. Both sit on the Story 61.10 harness
 * helpers (project resolution, bounds, the line mask).
 *
 * Every tool registers through the grade gate (registerGradedTool — Story 61.1) and is in the
 * `harness` bundle (an admin bundle — not part of the standard features). Each calls the service
 * function its screen route calls (hard constraint 4).
 *
 * Read results carry no secret value: an MCP server's `env` / `headers` values are always
 * replaced with HARNESS_VALUE_MASK (keys stay; a value that is only a `${NAME}` reference stays),
 * its other strings and the hook / Codex hook commands and context-builder commands are masked
 * where the secret heuristic flags them. The write tools refuse content that still carries a
 * mask, and an MCP server whose current entry has masked fields cannot be rewritten by config /
 * raw at all (that write replaces the whole entry — dropping the masked fields would erase them).
 *
 * Deps are injectable so unit tests cover every handler judgment with fakes; production
 * defaults load the services only when a tool runs (dynamic import — the 61.9 / 61.10 lesson).
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  HARNESS_ERRORS,
  type CodexHookCard,
  type CodexHookState,
  type ContextBuilderGenerateResponse,
  type ContextBuilderManifest,
  type ContextBuilderReadResponse,
  type HarnessHookCard,
  type HarnessHookConfig,
  type HarnessHookCopyRequest,
  type HarnessHookCopyResponse,
  type HarnessHookCreateRequest,
  type HarnessHookCreateResponse,
  type HarnessHookDeleteRequest,
  type HarnessHookEvent,
  type HarnessHookListResponse,
  type HarnessHookReadResponse,
  type HarnessHookSourceLocation,
  type HarnessHookSourceScope,
  type HarnessHookUpdateRequest,
  type HarnessHookUpdateResponse,
  type HarnessMcpCopyRequest,
  type HarnessMcpCopyResponse,
  type HarnessMcpDeleteRequest,
  type HarnessMcpListResponse,
  type HarnessMcpReadResponse,
  type HarnessMcpServerConfig,
  type HarnessMcpSourceFileKind,
  type HarnessMcpSourceLocation,
  type HarnessMcpSourceScope,
  type HarnessMcpUpdateRequest,
  type HarnessMcpUpdateResponse,
  type HarnessPluginListResponse,
  type HarnessPluginSettingsLayer,
  type HarnessPluginToggleRequest,
  type HarnessPluginToggleResponse,
} from '@hammoc/shared';
import { mcpToolError, toolResult } from '../utils/mcpToolPolicy.js';
import { detectSecretsInValue } from '../utils/secretHeuristic.js';
import { hookEventSchema, mcpFileKindSchema, validateMcpName } from '../utils/harnessRequestSchemas.js';
import { GradeTargetError, registerGradedTool, type GradeGateDeps } from './hammocMcpGradeGate.js';
import {
  HARNESS_SECRET_MASK,
  HARNESS_TOOL_LIMITS,
  defaultHarnessDeps,
  errCode,
  harnessErrorText,
  maskSecrets,
  noticeOf,
  projectSlugArg,
  resolveHarnessProject,
  type HarnessProjectDeps,
} from './hammocMcpHarnessTools.js';

export const HAMMOC_HARNESS_HOOKS_READ_TOOL = 'hammoc_harness_hooks_read';
export const HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL = 'hammoc_harness_mcp_servers_read';
export const HAMMOC_HARNESS_PLUGINS_LIST_TOOL = 'hammoc_harness_plugins_list';
export const HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL = 'hammoc_harness_codex_hooks_read';
export const HAMMOC_HARNESS_CONTEXT_BUILDER_READ_TOOL = 'hammoc_harness_context_builder_read';
// The changes (registered by hammocMcpHarnessCodeWriteTools.ts) — named here so descriptions can point at them.
export const HAMMOC_HARNESS_HOOK_WRITE_TOOL = 'hammoc_harness_hook_write';
export const HAMMOC_HARNESS_HOOK_COPY_TOOL = 'hammoc_harness_hook_copy';
export const HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL = 'hammoc_harness_mcp_server_write';
export const HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL = 'hammoc_harness_mcp_server_copy';
export const HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL = 'hammoc_harness_plugin_toggle';
export const HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL = 'hammoc_harness_context_builder_write';
export const HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL = 'hammoc_harness_codex_hook_revoke';
export const HAMMOC_HARNESS_HOOK_DELETE_TOOL = 'hammoc_harness_hook_delete';
export const HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL = 'hammoc_harness_mcp_server_delete';

/** Bounds of what these read tools return (hard constraint 8); card lists use HARNESS_TOOL_LIMITS.listRows. */
export const HARNESS_CODE_TOOL_LIMITS = {
  /** Hook cards per event. */
  hooksPerEvent: 100,
  /** Characters of one hook command / prompt or context-builder command. */
  commandChars: 20_000,
} as const;

/**
 * The one marker an MCP server's `env` / `headers` value (and a flagged string) is replaced with
 * in read results. A write tool refuses content that carries it.
 */
export const HARNESS_VALUE_MASK = '[Hammoc: value hidden — it may be a secret]';

/**
 * RU-05.4 #6: what ends a command / prompt cut at HARNESS_CODE_TOOL_LIMITS.commandChars. A read
 * value that is not the real value is marked like a masked one, so a write tool refuses it —
 * writing the cut text back would save it as the whole hook and drop the tail.
 */
export const HARNESS_CUT_MARK = '[Hammoc: cut here — the rest of this text is not shown]';

// ── dependencies ─────────────────────────────────────────────────────────────────────────

export interface HookSourceInput {
  scope: HarnessHookSourceScope;
  event: HarnessHookEvent;
  groupIndex: number;
  hookIndex: number;
  projectSlug?: string;
  pluginKey?: string;
  disabledByBackup?: boolean;
}

export interface McpSourceInput {
  scope: HarnessMcpSourceScope;
  name: string;
  projectSlug?: string;
  pluginKey?: string;
  fileKind?: HarnessMcpSourceFileKind;
}

/** Injectable dependencies (production defaults = the real modules, loaded at call time). */
export interface HarnessCodeToolDeps extends HarnessProjectDeps {
  hooks: {
    listCards(projectSlug: string): Promise<HarnessHookListResponse>;
    resolveSource(input: HookSourceInput): Promise<HarnessHookSourceLocation>;
    readHook(loc: HarnessHookSourceLocation): Promise<HarnessHookReadResponse>;
    createHook(req: HarnessHookCreateRequest): Promise<HarnessHookCreateResponse>;
    writeLocalSibling(input: { projectSlug: string; event: HarnessHookEvent; matcher?: string; config?: HarnessHookConfig; source?: HarnessHookSourceLocation; expectedMtime?: string; expectedVersion?: string; raw?: string }): Promise<Record<string, unknown>>;
    updateHook(loc: HarnessHookSourceLocation, body: HarnessHookUpdateRequest): Promise<HarnessHookUpdateResponse>;
    copyHook(req: HarnessHookCopyRequest): Promise<HarnessHookCopyResponse>;
    deleteHook(req: HarnessHookDeleteRequest): Promise<{ success: true }>;
  };
  mcp: {
    listCards(projectSlug: string): Promise<HarnessMcpListResponse>;
    resolveSource(input: McpSourceInput): Promise<HarnessMcpSourceLocation>;
    readServer(source: HarnessMcpSourceLocation, name: string): Promise<HarnessMcpReadResponse>;
    /** The entry of this project's local scope in `~/.claude.json` (where a `local` save writes). */
    readLocalServer(projectSlug: string, name: string): Promise<HarnessMcpReadResponse>;
    updateServer(source: HarnessMcpSourceLocation, name: string, body: HarnessMcpUpdateRequest): Promise<HarnessMcpUpdateResponse>;
    writeLocalSibling(input: { projectSlug: string; name: string; config: HarnessMcpServerConfig; expectedMtime?: string; expectedVersion?: string }): Promise<Record<string, unknown>>;
    copyServer(req: HarnessMcpCopyRequest): Promise<HarnessMcpCopyResponse>;
    deleteServer(source: HarnessMcpSourceLocation, name: string, body: HarnessMcpDeleteRequest): Promise<{ success: true }>;
  };
  plugins: {
    listCards(projectSlug: string): Promise<HarnessPluginListResponse>;
    toggle(req: HarnessPluginToggleRequest, projectSlug: string): Promise<HarnessPluginToggleResponse>;
    /** harnessPluginService.toggleWrites — the settings files that toggle writes, the deciding one first. */
    toggleWrites(req: { key: string; enabled: boolean }, projectSlug: string): Promise<HarnessPluginSettingsLayer[]>;
    /** harnessBundleService.collectPluginDependencies — the enabled plugins' name / marketplace / version. */
    dependencies(projectSlug: string): Promise<Array<{ name: string; marketplace: string; version?: string }>>;
  };
  codexHooks: {
    state(projectSlug: string, opts: { summary?: boolean }): Promise<CodexHookState>;
    revoke(input: { projectSlug: string; key: string }): Promise<CodexHookState>;
  };
  contextBuilder: {
    read(projectSlug: string): Promise<ContextBuilderReadResponse>;
    /** `expectedMtime` / `expectedVersion`: the manifest file as last read (RU-15.1 v2 #3). */
    write(projectSlug: string, manifest: unknown, expectedMtime?: string, expectedVersion?: string): Promise<ContextBuilderGenerateResponse>;
    disable(projectSlug: string, expectedMtime?: string, expectedVersion?: string): Promise<{ mtime: string; version?: string }>;
  };
}

export function defaultHarnessCodeDeps(): HarnessCodeToolDeps {
  // Loaded on call (dynamic import) — the harness service graph stays out of the MCP module graph.
  const base = defaultHarnessDeps();
  const hookMod = () => import('./harnessHookService.js');
  const mcpMod = () => import('./harnessMcpService.js');
  const pluginSvc = async () => (await import('./harnessPluginService.js')).harnessPluginService;
  const codexSvc = async () => (await import('./codexHookTrustService.js')).codexHookTrustService;
  const cbSvc = async () => (await import('./contextBuilderService.js')).contextBuilderService;
  return {
    resolveProjectBySlug: base.resolveProjectBySlug,
    canonicalProjectSlug: base.canonicalProjectSlug,
    isRelocating: base.isRelocating,
    hooks: {
      listCards: async (slug) => (await hookMod()).harnessHookService.listCards(slug),
      resolveSource: async (input) => (await hookMod()).resolveSourceLocation(input),
      readHook: async (loc) => (await hookMod()).harnessHookService.readHook(loc),
      createHook: async (req) => (await hookMod()).harnessHookService.createHook(req),
      writeLocalSibling: async (input) => (await hookMod()).harnessHookService.writeLocalSibling(input),
      updateHook: async (loc, body) => (await hookMod()).harnessHookService.updateHook(loc, body),
      copyHook: async (req) => (await hookMod()).harnessHookService.copyHook(req),
      deleteHook: async (req) => (await hookMod()).harnessHookService.deleteHook(req),
    },
    mcp: {
      listCards: async (slug) => (await mcpMod()).harnessMcpService.listCards(slug),
      resolveSource: async (input) => (await mcpMod()).resolveSourceLocation(input),
      readServer: async (source, name) => (await mcpMod()).harnessMcpService.readServer(source, name),
      readLocalServer: async (slug, name) => {
        // The scope harnessMcpService.writeLocalSibling writes: this project's servers in ~/.claude.json.
        const mod = await mcpMod();
        return mod.harnessMcpService.readServer(await mod.resolveSourceLocation({ scope: 'local', name, projectSlug: slug }), name);
      },
      updateServer: async (source, name, body) => (await mcpMod()).harnessMcpService.updateServer(source, name, body),
      writeLocalSibling: async (input) => (await mcpMod()).harnessMcpService.writeLocalSibling(input),
      copyServer: async (req) => (await mcpMod()).harnessMcpService.copyServer(req),
      deleteServer: async (source, name, body) => (await mcpMod()).harnessMcpService.deleteServer(source, name, body),
    },
    plugins: {
      listCards: async (slug) => (await pluginSvc()).listCards(slug),
      toggle: async (req, slug) => (await pluginSvc()).toggleEnabled(req, slug),
      toggleWrites: async (req, slug) => (await pluginSvc()).toggleWrites(req, slug),
      dependencies: async (slug) => (await import('./harnessBundleService.js')).harnessBundleService.collectPluginDependencies(slug),
    },
    codexHooks: {
      state: async (slug, opts) => (await codexSvc()).getState(slug, opts),
      revoke: async (input) => (await codexSvc()).revoke(input),
    },
    contextBuilder: {
      read: async (slug) => (await cbSvc()).readManifest(slug),
      write: async (slug, manifest, mtime, version) => (await cbSvc()).writeManifest(slug, manifest, mtime, version),
      disable: async (slug, mtime, version) => (await cbSvc()).disable(slug, mtime, version),
    },
  };
}

// ── masking ──────────────────────────────────────────────────────────────────────────────

/** A value that is nothing but an environment reference (`${NAME}`) holds no secret. */
const WHOLE_ENV_REF_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

/** A command / prompt text with the flagged lines masked and bounded. */
export function maskCommandText(text: string | undefined): string | undefined {
  if (typeof text !== 'string') return text;
  const masked = maskSecrets(text).text;
  const max = HARNESS_CODE_TOOL_LIMITS.commandChars;
  return masked.length <= max ? masked : `${masked.slice(0, max)}${HARNESS_CUT_MARK}`;
}

export function maskHookConfig(config: HarnessHookConfig): HarnessHookConfig {
  return {
    ...config,
    ...(config.command !== undefined ? { command: maskCommandText(config.command) } : {}),
    ...(config.prompt !== undefined ? { prompt: maskCommandText(config.prompt) } : {}),
  };
}

/**
 * An MCP server config as a read tool returns it (AC 5): every `env` / `headers` value replaced
 * with HARNESS_VALUE_MASK except a whole `${NAME}` reference, every other string the secret
 * heuristic flags (command, args, url, any extra field) replaced too. `maskedPaths` lists them.
 */
export function maskMcpConfig(config: HarnessMcpServerConfig): { config: HarnessMcpServerConfig; maskedPaths: string[] } {
  const maskedPaths: string[] = [];
  const walk = (value: unknown, path: string[]): unknown => {
    const top = path[0];
    if (typeof value === 'string') {
      const always = path.length === 2 && (top === 'env' || top === 'headers');
      const hide = always ? !WHOLE_ENV_REF_RE.test(value) : detectSecretsInValue(value).matched;
      if (!hide) return value;
      maskedPaths.push(path.join('.'));
      return HARNESS_VALUE_MASK;
    }
    if (Array.isArray(value)) return value.map((v, i) => walk(v, [...path, String(i)]));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, walk(v, [...path, k])]));
    }
    return value;
  };
  return { config: walk(config, []) as HarnessMcpServerConfig, maskedPaths };
}

export function maskCodexHookCard(card: CodexHookCard): CodexHookCard {
  return card.command !== undefined ? { ...card, command: maskCommandText(card.command) } : card;
}

export function maskContextBuilderManifest(manifest: ContextBuilderManifest): ContextBuilderManifest {
  return { ...manifest, customCommands: manifest.customCommands.map((c) => ({ ...c, command: maskCommandText(c.command) ?? '' })) };
}

/** Write tools: refuse content that carries either read-tool mask (AC 5). */
export function assertNoCodeMask(...contents: unknown[]): void {
  const carries = contents.some((c) => {
    if (c === undefined || c === null) return false;
    const text = typeof c === 'string' ? c : JSON.stringify(c);
    return text.includes(HARNESS_SECRET_MASK) || text.includes(HARNESS_VALUE_MASK);
  });
  if (carries) {
    throw new GradeTargetError(
      `Refused: the content still carries a mask a read tool put in place of what looks like a secret ("${HARNESS_SECRET_MASK}" / "${HARNESS_VALUE_MASK}"). ` +
        'Writing it back would erase the real value. A person edits that value in the harness workbench; turning it on / off, copying or deleting ' +
        'sends no content and still works. Nothing was changed.',
    );
  }
  const cutText = contents.some((c) => c !== undefined && c !== null && (typeof c === 'string' ? c : JSON.stringify(c)).includes(HARNESS_CUT_MARK));
  if (cutText) {
    throw new GradeTargetError(
      `Refused: the content still carries "${HARNESS_CUT_MARK}" — a read tool cut a text longer than ` +
        `${String(HARNESS_CODE_TOOL_LIMITS.commandChars)} characters there. Writing it back would drop the rest. A person edits that text in the ` +
        'harness workbench; turning it on / off, copying or deleting sends no content and still works. Nothing was changed.',
    );
  }
}

// ── errors ───────────────────────────────────────────────────────────────────────────────

/**
 * A hook / MCP server / plugin / Codex hook / context-builder error as one English line with the
 * next step (AC 8). Codes and causes this surface adds come first; the rest is the 61.10 table.
 */
export function harnessCodeErrorText(err: unknown): string {
  const e = err as NodeJS.ErrnoException & { cause?: unknown; staleFile?: string; currentMtime?: string };
  const E = HARNESS_ERRORS;
  switch (errCode(err)) {
    case E.HARNESS_STALE_WRITE.code:
      // RU-15.1 v2 #3: a change is caught by the modified time or the content version.
      if (e.staleFile === 'backup') {
        return (
          `hooks.disabled.json changed since it was read. Read the hooks again with ${HAMMOC_HARNESS_HOOKS_READ_TOOL} and pass its ` +
          '`backupMtimeByScope` and `backupVersionByScope` values as `expectedBackupMtime` and `expectedBackupVersion`.'
        );
      }
      return (
        `the file changed on disk since it was read${e.currentMtime ? ` (now modified ${e.currentMtime})` : ' (or it is gone)'}. ` +
        'Read it again and call with its `mtime` and `version` as `expectedMtime` and `expectedVersion`.'
      );
    case E.HARNESS_HOOK_NOT_FOUND.code:
      return `there is no hook at that position — read them again with ${HAMMOC_HARNESS_HOOKS_READ_TOOL} (positions shift when a hook is added or removed; a turned-off hook is addressed with \`disabledByBackup: true\`).`;
    case E.HARNESS_HOOK_INVALID_EVENT.code:
      return 'unknown hook event or position (groupIndex / hookIndex are non-negative integers).';
    case E.HARNESS_MCP_NOT_FOUND.code:
      return `there is no MCP server with that name there — list them with ${HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL}.`;
    case E.HARNESS_MCP_NAME_CONFLICT.code:
      return 'an MCP server with that name already exists at the target — choose `onConflict` (overwrite / skip / rename) or another `targetName`.';
    case E.HARNESS_PLUGIN_NOT_FOUND.code:
      return `that plugin is not installed — see the plugin keys in ${HAMMOC_HARNESS_PLUGINS_LIST_TOOL}.`;
    case E.HARNESS_PLUGIN_SCOPE_DENIED.code:
      return `that plugin is installed for another project — call with the \`projectSlug\` of the project it is installed in (see ${HAMMOC_HARNESS_PLUGINS_LIST_TOOL}).`;
    case E.HARNESS_CODEX_HOOK_CHANGED.code:
      return `the Codex hook changed since it was read — read it again with ${HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL}.`;
    case E.HARNESS_CODEX_UNAVAILABLE.code:
      return 'Codex could not be reached (the CLI is missing or did not answer) — check the engine with hammoc_engine_status; nothing was read or written.';
    case E.HARNESS_FORBIDDEN.code:
      switch (e.cause) {
        case 'secret-not-acknowledged':
          return 'the source looks like it holds a secret. If a person confirmed copying it as it is, call again with `acknowledgedSecret: true`.';
        case 'type-warning-not-acknowledged':
          return 'a copied hook runs at the target from then on — call with `acknowledgedWarning: true` once that is confirmed.';
        case 'split-noop':
          return '`splitFromGroup` does nothing for a group with one hook — call without it.';
        case 'not-approved':
          return `only an approved Codex hook (trustStatus 'trusted') can be revoked — see ${HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL}.`;
        case 'project-untrusted':
          return (
            'Codex does not trust this project yet, so it has no hook approvals to revoke — there is nothing to undo. Codex trusts a git ' +
            'project on its own when a Codex session first opens there with a sandbox that can write (Write or Full); until then, or ' +
            'when only read-only sessions opened there, a person trusts it on the screen (Project settings › Harness workbench › Hooks, ' +
            "Codex side). Approving its hooks is always a person's — tell a person if that is wanted."
          );
        case 'not-actionable':
          return (
            'that hook is a user, plugin or Codex-managed hook, and Hammoc changes only unmanaged project hooks (`actionable: true` in ' +
            `${HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL}). Those hooks are managed with \`/hooks\` in the Codex CLI — tell a person.`
          );
        case undefined:
          return (
            'not allowed here — plugin hooks and MCP servers are read-only (copy them to the project or user scope to change them), ' +
            'or the operating system denied access to the file (a person checks its file permissions on disk).'
          );
        default:
          return harnessErrorText(err);
      }
    case E.HARNESS_WRITE_ERROR.code:
      if (e.cause === 'not-in-user-config') return 'that approval is recorded in a Codex config layer Hammoc does not write — a person removes it there.';
      if (e.cause === 'not-applied') return `Codex did not apply the change — read the state again with ${HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL}.`;
      return harnessErrorText(err);
    default:
      return harnessErrorText(err);
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────

function rows<T>(list: readonly T[] | undefined, max: number): { rows: T[]; total: number; truncated: boolean } {
  const all = list ?? [];
  return { rows: all.slice(0, max), total: all.length, truncated: all.length > max };
}

/** An MCP server name checked as the screen route checks it; a GradeTargetError otherwise. */
export function checkedMcpName(name: string): string {
  try {
    validateMcpName(name);
  } catch (err) {
    throw new GradeTargetError(`Refused: ${harnessCodeErrorText(err)} Nothing was changed.`);
  }
  return name;
}

// ── Registrar ────────────────────────────────────────────────────────────────────────────

/**
 * Register the Story 61.14 harness read tools on an McpServer. Called per MCP session by
 * `hammocMcpService.buildServer()` (the bundle-guarded server — all five are the `harness`
 * bundle's). `gateDeps` overrides the grade gate's deps in unit tests.
 */
export function registerHarnessCodeReadTools(server: McpServer, deps: HarnessCodeToolDeps = defaultHarnessCodeDeps(), gateDeps?: GradeGateDeps): void {
  const L = { ...HARNESS_CODE_TOOL_LIMITS, listRows: HARNESS_TOOL_LIMITS.listRows };
  const readFailure = (what: string, err: unknown) => mcpToolError(`Could not read ${what}: ${harnessCodeErrorText(err)}`);

  // ── R1: hammoc_harness_hooks_read ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_HOOKS_READ_TOOL,
      grade: 'R1',
      title: 'Read the Claude hooks of a project',
      description:
        "List the Claude Code hooks the harness workbench shows — the project's (.claude/settings.json), its local ones " +
        "(.claude/settings.local.json), the user's (~/.claude/settings.json) and the installed plugins' — by event, turned-off ones included (`enabled: false`, " +
        '`disabledByBackup: true`). Each card gives its position (`scope`, `event`, `groupIndex`, `hookIndex`, `pluginKey`) ' +
        `and \`mtime\` + \`version\` for ${HAMMOC_HARNESS_HOOK_WRITE_TOOL} / ${HAMMOC_HARNESS_HOOK_DELETE_TOOL}, and \`backupMtimeByScope\` ` +
        '+ `backupVersionByScope` go with turning one on / off. Pass `hook` to read one hook. Command / prompt lines that look like a secret are hidden.',
      inputSchema: {
        projectSlug: projectSlugArg,
        hook: z
          .object({
            scope: z.enum(['project', 'user', 'local', 'plugin']),
            event: hookEventSchema,
            groupIndex: z.number().int().min(0),
            hookIndex: z.number().int().min(0),
            pluginKey: z.string().min(1).optional().describe("The plugin's key (scope 'plugin')."),
            disabledByBackup: z.boolean().optional().describe('The hook is turned off (it lives in hooks.disabled.json).'),
          })
          .strict()
          .optional()
          .describe('One hook to read (from a card) instead of the list.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'reading hooks');
      if (!scope.ok) return mcpToolError(scope.message);
      if (args.hook) {
        const h = args.hook;
        let res: HarnessHookReadResponse;
        try {
          res = await deps.hooks.readHook(await deps.hooks.resolveSource({ ...h, projectSlug: h.scope === 'user' ? undefined : scope.projectSlug }));
        } catch (err) {
          return readFailure('the hook', err);
        }
        return toolResult(`Hook ${h.event}/${h.groupIndex}/${h.hookIndex} (${h.scope}).`, {
          projectSlug: scope.projectSlug,
          source: res.source,
          ...(res.matcher !== undefined ? { matcher: res.matcher } : {}),
          config: maskHookConfig(res.config),
          mtime: res.mtime,
          ...(res.version !== undefined ? { version: res.version } : {}),
          disabledByBackup: res.disabledByBackup,
          ...noticeOf(scope.cross),
        });
      }
      let list: HarnessHookListResponse;
      try {
        list = await deps.hooks.listCards(scope.projectSlug);
      } catch (err) {
        return readFailure('the hooks', err);
      }
      let total = 0;
      let truncated = false;
      const cardsByEvent: Record<string, HarnessHookCard[]> = {};
      for (const [event, cards] of Object.entries(list.cardsByEvent)) {
        const r = rows(cards, L.hooksPerEvent);
        total += r.total;
        truncated ||= r.truncated;
        if (r.rows.length > 0) cardsByEvent[event] = r.rows.map((c) => ({ ...c, config: maskHookConfig(c.config) }));
      }
      const malformed = rows(list.malformed, L.listRows);
      return toolResult(`${total} hook(s) for project "${scope.projectSlug}" and the user / plugins${truncated ? ' (cut)' : ''}.`, {
        projectSlug: scope.projectSlug,
        cardsByEvent,
        total,
        truncated,
        malformed: malformed.rows,
        promptTypeSupport: list.promptTypeSupport,
        backupMtimeByScope: list.backupMtimeByScope,
        backupVersionByScope: list.backupVersionByScope ?? {},
        // Settings files the engine skips whole — comments / trailing commas (RU-10.1.2 v2 #18).
        engineSkipped: list.engineSkipped ?? [],
        ...noticeOf(scope.cross),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_mcp_servers_read ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL,
      grade: 'R1',
      title: 'Read the MCP servers of a project',
      description:
        "List the MCP servers the harness workbench shows — the project's (.mcp.json), the user's and this project's local ones (~/.claude.json) and the installed plugins' — " +
        'turned-off ones included, each with its sources (scope, file, config, `mtime`, `version`). Pass `server` to read one. `env` and ' +
        `\`headers\` values are always hidden ("${HARNESS_VALUE_MASK}" — keys stay; a value that is only a \`\${NAME}\` reference ` +
        'stays), other strings that look like a secret too (`maskedPaths`). A server with hidden fields cannot be rewritten ' +
        `by config with ${HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL} — a person edits those values; turning it on / off, copying ` +
        'and deleting still work.',
      inputSchema: {
        projectSlug: projectSlugArg,
        server: z
          .object({
            scope: z.enum(['project', 'user', 'local', 'plugin']),
            name: z.string().min(1),
            pluginKey: z.string().min(1).optional().describe("The plugin's key (scope 'plugin')."),
            fileKind: mcpFileKindSchema.optional().describe("A plugin source's file (from its card's `sourceFileKind`)."),
          })
          .strict()
          .optional()
          .describe('One server to read (from a card) instead of the list.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'reading MCP servers');
      if (!scope.ok) return mcpToolError(scope.message);
      if (args.server) {
        const s = args.server;
        let res: HarnessMcpReadResponse;
        try {
          checkedMcpName(s.name);
          res = await deps.mcp.readServer(await deps.mcp.resolveSource({ ...s, projectSlug: s.scope === 'user' ? undefined : scope.projectSlug }), s.name);
        } catch (err) {
          if (err instanceof GradeTargetError) return mcpToolError(err.message);
          return readFailure(`MCP server "${s.name}"`, err);
        }
        const masked = maskMcpConfig(res.config);
        return toolResult(`MCP server "${s.name}" (${s.scope}).`, {
          projectSlug: scope.projectSlug,
          name: s.name,
          source: res.source,
          config: masked.config,
          maskedPaths: masked.maskedPaths,
          mtime: res.mtime,
          ...(res.version !== undefined ? { version: res.version } : {}),
          disabledByBackup: res.disabledByBackup,
          ...noticeOf(scope.cross),
        });
      }
      let list: HarnessMcpListResponse;
      try {
        list = await deps.mcp.listCards(scope.projectSlug);
      } catch (err) {
        return readFailure('the MCP servers', err);
      }
      const cards = rows(list.cards, L.listRows);
      const malformed = rows(list.malformed, L.listRows);
      return toolResult(`${cards.rows.length} of ${cards.total} MCP server(s) for project "${scope.projectSlug}" and the user / plugins${cards.truncated ? ' (cut)' : ''}.`, {
        projectSlug: scope.projectSlug,
        cards: cards.rows.map((c) => ({
          ...c,
          sources: c.sources.map((src) => {
            const masked = maskMcpConfig(src.config);
            return { ...src, config: masked.config, maskedPaths: masked.maskedPaths };
          }),
        })),
        total: cards.total,
        truncated: cards.truncated,
        malformed: malformed.rows,
        userFileKind: list.userFileKind,
        disableStrategy: list.disableStrategy,
        // The project .mcp.json when the engine skips it whole — comments / trailing commas (RU-10.1.2 v2 #18).
        engineSkipped: list.engineSkipped ?? [],
        ...noticeOf(scope.cross),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_plugins_list ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_PLUGINS_LIST_TOOL,
      grade: 'R1',
      title: 'List the installed plugins',
      description:
        'List the installed Claude Code plugins as the harness workbench shows them: key ("<name>@<marketplace>"), version, ' +
        'install scope, whether it is on, the components it brings (skills, commands, agents, hooks, MCP servers) and which ' +
        `settings file its switch writes (\`settingsScope\`, with \`settingsMtime\` and \`settingsVersion\` for ${HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL}). ` +
        '`dependencies` is the enabled plugins\' name / marketplace / version list the bundle export records.',
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'listing plugins');
      if (!scope.ok) return mcpToolError(scope.message);
      let list: HarnessPluginListResponse;
      let dependencies: Awaited<ReturnType<HarnessCodeToolDeps['plugins']['dependencies']>>;
      try {
        list = await deps.plugins.listCards(scope.projectSlug);
        dependencies = await deps.plugins.dependencies(scope.projectSlug);
      } catch (err) {
        return readFailure('the plugins', err);
      }
      const cards = rows(list.cards, L.listRows);
      return toolResult(`${cards.total} installed plugin(s)${cards.truncated ? ` (first ${cards.rows.length} shown)` : ''}.`, {
        projectSlug: scope.projectSlug,
        cards: cards.rows,
        total: cards.total,
        truncated: cards.truncated,
        enabledPluginsFormat: list.enabledPluginsFormat,
        ...(list.currentProjectPath !== undefined ? { currentProjectPath: list.currentProjectPath } : {}),
        settingsMtime: list.settingsMtime,
        ...(list.settingsVersion !== undefined ? { settingsVersion: list.settingsVersion } : {}),
        dependencies: rows(dependencies, L.listRows).rows,
        // Settings files the engine skips whole — comments / trailing commas (RU-10.1.2 v2 #18).
        engineSkipped: list.engineSkipped ?? [],
        ...noticeOf(scope.cross),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_codex_hooks_read ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL,
      grade: 'R1',
      title: "Read Codex's approval state of a project's hooks",
      description:
        "Read Codex's own verdict on the project's Codex hooks (.codex/hooks.json, a hooks table in .codex/config.toml): " +
        'whether Codex trusts the project, each hook\'s approval (`trustStatus`), whether Hammoc can act on it (`actionable`) ' +
        'and how many wait for approval. Starts a short-lived Codex app-server to ask (it changes nothing); without Codex it ' +
        `answers with \`availability\`. \`summary: true\` drops the hook list. Codex trusts a git project on its own when a ` +
        'Codex session first opens there with a sandbox that can write (Write or Full); before that, or when only read-only ' +
        "sessions opened there, a person trusts it on the screen. Approving a hook is always the person's, on the screen; an " +
        `approved one can be revoked with ${HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL}.`,
      inputSchema: { projectSlug: projectSlugArg, summary: z.boolean().optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'reading Codex hook approvals');
      if (!scope.ok) return mcpToolError(scope.message);
      let state: CodexHookState;
      try {
        state = await deps.codexHooks.state(scope.projectSlug, { summary: args.summary === true });
      } catch (err) {
        return readFailure('the Codex hook state', err);
      }
      const hooks = rows(state.hooks, L.listRows);
      return toolResult(`Codex hook state of project "${scope.projectSlug}" — ${state.availability}, project ${state.projectTrust}.`, {
        projectSlug: scope.projectSlug,
        ...state,
        hooks: hooks.rows.map(maskCodexHookCard),
        hooksTotal: hooks.total,
        hooksTruncated: hooks.truncated,
        ...noticeOf(scope.cross),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_context_builder_read ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_CONTEXT_BUILDER_READ_TOOL,
      grade: 'R1',
      title: "Read a project's SessionStart context builder",
      description:
        "Read the project's context builder as its panel shows it: the manifest (on / off, reference files, the built-in " +
        'variables, the user commands it runs at every session start) with `mtime` and `version`, and whether its generated script and ' +
        'SessionStart entry exist — an entry in a `.claude/settings.json` the engine skips (comments / trailing commas) is not ' +
        `registered and the file is listed in \`engineSkipped\`. A project without one reads the default (off, empty) manifest with \`mtime: ''\`. User ` +
        `command lines that look like a secret are hidden. Change it with ${HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL}.`,
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'reading the context builder');
      if (!scope.ok) return mcpToolError(scope.message);
      let res: ContextBuilderReadResponse;
      try {
        res = await deps.contextBuilder.read(scope.projectSlug);
      } catch (err) {
        return readFailure('the context builder', err);
      }
      return toolResult(`Context builder of project "${scope.projectSlug}" — ${res.manifest.enabled ? 'on' : 'off'}.`, {
        projectSlug: scope.projectSlug,
        manifest: maskContextBuilderManifest(res.manifest),
        mtime: res.mtime,
        ...(res.version !== undefined ? { version: res.version } : {}),
        scriptExists: res.scriptExists,
        entryRegistered: res.entryRegistered,
        // settings.json when the engine skips it whole — the entry there runs nowhere (RU-10.1.2 v2 #18).
        engineSkipped: res.engineSkipped ?? [],
        ...noticeOf(scope.cross),
      });
    },
    gateDeps,
  );
}
