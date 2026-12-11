/**
 * Story 61.10: the fifteen harness-workbench changes as Hammoc MCP tools, plus Story 61.15's
 * transcript retention change (sixteen) — on the dependencies and helpers of
 * `hammocMcpHarnessTools.ts`, which registers the reads.
 *
 * Grades (the highest surface each reaches — epic decision 2):
 *   · R2 — CLAUDE.md, a skill / command / agent BODY (frontmatter kept; refused when the file has
 *     no frontmatter, the body starts with `---`, a skill / command body carries a shell-exec
 *     marker, or the frontmatter pre-grants tools), secrets → env references, bundled-skill switch, output style, the screen's one
 *     .gitignore pattern, core-config, tokenizer, lint rule toggles.
 *   · R3 — the `permissions` sub-keys of a settings file (narrowing an existing
 *     `permissions.defaultMode` is the one judgeable change), the Hammoc tool bundles (always
 *     opaque — Bypass only).
 *   · R4 — anything that can set frontmatter (skills, commands and agents all accept `hooks`;
 *     agents `mcpServers`): create / frontmatter / raw writes, copies, skill-folder files.
 *   · R5 — deleting a command / agent (`confirm` restates it); the transcript retention (a shorter
 *     value deletes Claude transcripts at the next engine start — `confirm` restates the new value).
 * A project-scope write reaches only listed projects that are not being relocated; a user-scope
 * (~/.claude) write is a global target (a Codex caller needs danger-full-access).
 */

import { z } from 'zod';
import { parseDocument } from 'yaml';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CLAUDE_TRANSCRIPT_RETENTION_DEFAULT_DAYS,
  HARNESS_REQUIRED_LOCAL_PATTERN,
  LINT_RULE_IDS,
  OBSERVABILITY_TOKENIZER_OPTIONS,
  normalizeHammocToolSelection,
  type HammocToolSelection,
  type HarnessAgentFrontmatter,
  type HarnessAgentSourceLocation,
  type HarnessCommandSourceLocation,
  type HarnessPathRef,
  type HarnessSkillSourceLocation,
  type HarnessStructuredPatchOp,
  type HarnessTranscriptRetentionResponse,
  type LintRuleId,
  type ObservabilityTokenizer,
  type PermissionMode,
  type UpdateProjectSettingsRequest,
  type UserPreferences,
} from '@hammoc/shared';
import { mcpToolError, toolResult } from '../utils/mcpToolPolicy.js';
import type { GradeChange, GradeTarget } from '../utils/mcpGradePolicy.js';
import type { McpSessionContext } from '../utils/mcpSessionRegistry.js';
import { validateProjectSettingsPatch } from '../utils/projectSettingsPatch.js';
import {
  SKILL_RESERVED_NAME_RE,
  agentFrontmatterSchema,
  agentNameSchema,
  agentToolsStateSchema,
  commandDirectoryPathSchema,
  commandFrontmatterSchema,
  commandRelativePathSchema,
  skillFrontmatterPatchSchema,
  PERMISSION_SUB_KEYS,
  transcriptRetentionDaysSchema,
  type PermissionSubKey,
} from '../utils/harnessRequestSchemas.js';
import { splitFrontmatterAndBody } from './utils/applyYamlFrontmatterPatch.js';
import { GradeTargetError, registerGradedTool, type GradeGateDeps } from './hammocMcpGradeGate.js';
import {
  HAMMOC_HARNESS_BODY_UPDATE_TOOL,
  HAMMOC_HARNESS_BUNDLED_SKILL_TOGGLE_TOOL,
  HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL,
  HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL,
  HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL,
  HAMMOC_HARNESS_ITEM_COPY_TOOL,
  HAMMOC_HARNESS_ITEM_DELETE_TOOL,
  HAMMOC_HARNESS_ITEM_WRITE_TOOL,
  HAMMOC_HARNESS_LINT_RULES_UPDATE_TOOL,
  HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL,
  HAMMOC_HARNESS_OUTPUT_STYLES_LIST_TOOL,
  HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL,
  HAMMOC_HARNESS_SECRET_ENV_REF_TOOL,
  HAMMOC_HARNESS_SKILL_FILE_WRITE_TOOL,
  HAMMOC_HARNESS_TOKENIZER_SET_TOOL,
  HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL,
  HAMMOC_HARNESS_TRANSCRIPT_RETENTION_READ_TOOL,
  HAMMOC_HARNESS_TRANSCRIPT_RETENTION_SET_TOOL,
  HARNESS_KINDS,
  assertNoMask,
  defaultHarnessDeps,
  errText,
  harnessErrorText,
  identifierOf,
  projectSlugArg,
  requireWritableProject,
  resolveHarnessProject,
  resolvePluginSourceProject,
  type HarnessKind,
  type HarnessToolDeps,
} from './hammocMcpHarnessTools.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('hammocMcpHarness');

const PERMISSION_MODES = ['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan', 'dontAsk'] as const satisfies readonly PermissionMode[];

/** The shell-exec markers the engine runs before a skill / command reaches the model (bundled CLI 2.1.286). */
const SHELL_BLOCK_RE = /```!\s*\n?[\s\S]*?\n?```/;
const SHELL_INLINE_RE = /(?:^|\s)!`[^`]+`/m;

export function hasShellExecMarker(body: string): boolean {
  return SHELL_BLOCK_RE.test(body) || SHELL_INLINE_RE.test(body);
}

/** The body would open a frontmatter block (leading whitespace / BOM ignored). */
export function bodyStartsWithFence(body: string): boolean {
  return body.replace(/^\uFEFF/, '').trimStart().startsWith('---');
}

/**
 * RU-05.4 #2: the frontmatter key that lets the item's turn act WITHOUT asking — a skill's or
 * command's `allowed-tools` (granted for the turn that uses it), an agent's `permissionMode`
 * other than `default` / `plan`. Rewriting the body under such a key rewrites the instructions
 * the model follows while those tools need no confirmation — the same unconfirmed-execution
 * surface the shell-marker refusal closes (SM decision 4). An agent's `tools` only narrows what
 * the agent may call (asking still applies), so it is not one. Unparsable frontmatter counts as
 * one (fail-closed). Returns the key, or null.
 */
export function preGrantKeyOf(kind: HarnessKind, frontmatterRaw: string): string | null {
  const doc = parseDocument(frontmatterRaw);
  if (doc.errors.length > 0) return 'frontmatter (unparsable)';
  const fm: unknown = doc.toJS();
  if (!fm || typeof fm !== 'object') return null;
  const value = (key: string) => (fm as Record<string, unknown>)[key];
  const present = (v: unknown) => (Array.isArray(v) ? v.length > 0 : typeof v === 'string' ? v.trim() !== '' : v != null && v !== false);
  if (kind === 'agent') {
    const mode = value('permissionMode');
    return mode != null && mode !== 'default' && mode !== 'plan' ? 'permissionMode' : null;
  }
  return present(value('allowed-tools')) ? 'allowed-tools' : null;
}

type ItemArgs = { kind: HarnessKind; scope: 'project' | 'user'; projectSlug?: string; name?: string; relativePath?: string };

interface ResolvedItem {
  kind: HarnessKind;
  scope: 'project' | 'user';
  projectSlug?: string;
  id: string;
  /** The editable file holding the frontmatter (SKILL.md / the command / the agent). */
  ref: HarnessPathRef;
  skill?: HarnessSkillSourceLocation;
  command?: HarnessCommandSourceLocation;
  agent?: HarnessAgentSourceLocation;
}

/** Each R2+ call's gate target: the project (writable) or the user scope (global). */
async function scopeTarget(
  scope: 'project' | 'user',
  caller: McpSessionContext | undefined,
  deps: HarnessToolDeps,
  argSlug: string | undefined,
  purpose: string,
): Promise<{ target: GradeTarget; projectSlug?: string }> {
  if (scope === 'user') return { target: { global: true } };
  const p = await requireWritableProject(caller, deps, argSlug, purpose);
  return { target: { projectSlugs: [p.projectSlug] }, projectSlug: p.projectSlug };
}

/** A skill / command / agent named by the call, with the file that holds its frontmatter. */
async function resolveItem(deps: HarnessToolDeps, args: ItemArgs, projectSlug: string | undefined): Promise<ResolvedItem> {
  const id = identifierOf(args.kind, args);
  const base = { kind: args.kind, scope: args.scope, projectSlug, id };
  const editable = (relativePath: string): HarnessPathRef =>
    args.scope === 'project' ? { scope: 'project', projectSlug, relativePath } : { scope: 'user', relativePath };
  if (args.kind === 'skill') {
    const skill = await deps.skills.resolveSource({ scope: args.scope, name: id, projectSlug });
    return { ...base, skill, ref: (await deps.skills.bundleRef(skill, 'SKILL.md')).ref };
  }
  if (args.kind === 'command') {
    const command = await deps.commands.resolveSource({ scope: args.scope, relativePath: id, projectSlug });
    return { ...base, command, ref: editable(`commands/${command.relativePath}`) };
  }
  const agent = await deps.agents.resolveSource({ scope: args.scope, name: id, projectSlug });
  return { ...base, agent, ref: editable(`agents/${id}.md`) };
}

/** A resolution failure inside a gate target refuses the call with a defined line. */
async function targetItem(deps: HarnessToolDeps, args: ItemArgs, projectSlug: string | undefined): Promise<ResolvedItem> {
  try {
    return await resolveItem(deps, args, projectSlug);
  } catch (err) {
    if (err instanceof GradeTargetError) throw err;
    throw new GradeTargetError(`Refused: ${harnessErrorText(err)} Nothing was changed.`);
  }
}

function displayPath(item: Pick<ResolvedItem, 'scope' | 'ref'>): string {
  return `${item.scope === 'user' ? '~/.claude' : '.claude'}/${item.ref.relativePath}`;
}

const itemIdArgs = {
  name: z.string().optional().describe('Skill / agent name.'),
  relativePath: z.string().optional().describe('Command path under .claude/commands/ (e.g. "BMad/agents/sm.md").'),
};

/** RU-15.1 v2 #3: the content version beside `expectedMtime` on the harness item / settings tools. */
const expectedVersionArg = z
  .string()
  .optional()
  .describe('The `version` the read returned — refuses the change if the content changed since, even when the modified time did not.');

// ── R3 judgments ─────────────────────────────────────────────────────────────────────────

/**
 * What a permission-rules call changes, for the gate's R3 judgment: only `defaultMode` alone, to
 * a real mode, in a file that HAS a `permissions.defaultMode` now is ranked (`permission-mode`
 * against that value — narrowing a file's value cannot widen the effective one). Anything else —
 * no value there yet (an empty slot read as 'default' could override a narrower lower-precedence
 * file), the rule lists, the switch, null, several keys — is `opaque` (Bypass only).
 */
export function permissionsChangeOf(given: Partial<Record<PermissionSubKey, unknown>>, current: Record<string, unknown> | undefined): GradeChange {
  const keys = Object.keys(given).filter((k) => given[k as PermissionSubKey] !== undefined);
  const next = given.defaultMode;
  const now = current?.defaultMode;
  const isMode = (v: unknown): v is PermissionMode => typeof v === 'string' && (PERMISSION_MODES as readonly string[]).includes(v);
  if (keys.length === 1 && keys[0] === 'defaultMode' && isMode(next) && isMode(now)) {
    return { kind: 'permission-mode', current: now, next };
  }
  return { kind: 'opaque' };
}

/**
 * RU-05.4 #3: the settings-file version the R3 judgment read, by call input (the gate hands the
 * same input object to the target and the handler — a confirmed card re-reads first). The save
 * is bound to it, so a file changed between the judgment and the save is refused as a stale
 * write instead of being written over with a change judged against the older value. The version
 * is the mtime plus the content version (RU-15.1 v2 #3): a change that kept the mtime (a
 * coarse-mtime volume) is refused too.
 */
interface JudgedVersion {
  mtime: string;
  version?: string;
}
const judgedPermissionsVersion = new WeakMap<object, JudgedVersion>();

/**
 * RU-05.4 #2: the item-file version whose frontmatter the body-update judgment read (no pre-grant
 * key), by call input — same contract as above. The service puts the new body under the
 * frontmatter it reads at save time, so without this a pre-grant saved between the judgment and
 * the save would carry the model's body; bound to the judged version, that save is refused as stale.
 */
const judgedBodyVersion = new WeakMap<object, JudgedVersion>();

// ── Registrar ────────────────────────────────────────────────────────────────────────────

/**
 * Register the Story 61.10 harness change tools on an McpServer. Called per MCP session by
 * `hammocMcpService.buildServer()` (the bundle-guarded server — all sixteen are the `harness`
 * bundle's). `gateDeps` overrides the grade gate's deps in unit tests.
 */
export function registerHarnessWriteTools(server: McpServer, deps: HarnessToolDeps = defaultHarnessDeps(), gateDeps?: GradeGateDeps): void {
  const kindArg = z.enum(HARNESS_KINDS);
  const editableScope = z.enum(['project', 'user']).describe("'project' (.claude/ of the project) or 'user' (~/.claude/ — global).");

  const done = (tool: string, detail: string) => log.info(`MCP ${tool.replace(/^hammoc_/, '')}: ${detail}`);
  const failure = (tool: string, what: string, err: unknown) => {
    log.warn(`MCP ${tool.replace(/^hammoc_/, '')} failed: ${errText(err)}`);
    return mcpToolError(`Nothing was changed — could not ${what}: ${harnessErrorText(err)}`);
  };

  // ── R2: hammoc_harness_claude_md_write ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL,
      grade: 'R2',
      title: 'Write a CLAUDE.md (project or global)',
      description:
        "Write the project root's CLAUDE.md (`scope: 'project'`) or the global ~/.claude/CLAUDE.md (`scope: 'user'` — " +
        'every project reads it; a Codex session needs the danger-full-access sandbox) with the whole new `content`, as ' +
        'the harness workbench editor saves it. Pass the `mtime` and `version` of the last read as `expectedMtime` and ' +
        '`expectedVersion` so a change made meanwhile is not overwritten. `create: true` creates the file when there is ' +
        'none (refused when it exists).',
      inputSchema: {
        scope: z.enum(['project', 'user']),
        content: z.string(),
        expectedMtime: z.string().optional(),
        expectedVersion: z.string().optional().describe('The `version` the read returned — refuses the write if the content changed since, even when the modified time did not.'),
        create: z.literal(true).optional(),
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        assertNoMask(input.content);
        return (await scopeTarget(input.scope, caller, deps, input.projectSlug, 'writing CLAUDE.md')).target;
      },
      screen: 'harness',
    },
    async (args, caller) => {
      let ref: { scope: 'user' | 'project'; projectSlug?: string } = { scope: 'user' };
      if (args.scope === 'project') {
        const p = await resolveHarnessProject(caller, deps, args.projectSlug, 'writing CLAUDE.md');
        if (!p.ok) return mcpToolError(p.message);
        ref = { scope: 'project', projectSlug: p.projectSlug };
      }
      try {
        let res;
        if (args.create) {
          res = await deps.claudeMd.create(ref);
          if (args.content.length > 0) res = await deps.claudeMd.write(ref, { content: args.content, expectedMtime: res.mtime, expectedVersion: res.version });
        } else {
          res = await deps.claudeMd.write(ref, {
            content: args.content,
            ...(args.expectedMtime !== undefined ? { expectedMtime: args.expectedMtime } : {}),
            ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}),
          });
        }
        done(HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL, `scope=${args.scope}${ref.projectSlug ? ` project=${ref.projectSlug}` : ''}${args.create ? ' create' : ''}`);
        return toolResult(`${args.create ? 'Created' : 'Saved'} the ${args.scope === 'user' ? 'global' : `project "${ref.projectSlug}"`} CLAUDE.md.`, {
          scope: args.scope,
          ...(ref.projectSlug ? { projectSlug: ref.projectSlug } : {}),
          ...res,
        });
      } catch (err) {
        return failure(HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL, 'write CLAUDE.md', err);
      }
    },
    gateDeps,
  );

  // ── R2: hammoc_harness_body_update ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_BODY_UPDATE_TOOL,
      grade: 'R2',
      title: "Change a skill's, command's or agent's body",
      description:
        'Replace only the BODY of a skill (SKILL.md), command or agent — the text after its frontmatter, which stays ' +
        'exactly as it is (the editor\'s body form). Refused when the file has no frontmatter, when the new body starts ' +
        'with `---`, when a skill / command body carries a shell-exec marker (!`…` or a ```! block — the engine runs ' +
        'those before the model sees the text), or when the frontmatter lets the item run tools without asking (a ' +
        "skill's / command's `allowed-tools`, an agent's `permissionMode` other than default / plan). " +
        `Frontmatter, shell execution or such an item needs ${HAMMOC_HARNESS_ITEM_WRITE_TOOL} ` +
        '(a Bypass session) or a person in the harness workbench. Pass the read `mtime` and `version` as `expectedMtime` and ' +
        '`expectedVersion`. A user-scope item is global (a Codex session needs danger-full-access).',
      inputSchema: {
        kind: kindArg,
        scope: editableScope,
        ...itemIdArgs,
        body: z.string(),
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg,
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        assertNoMask(input.body);
        const R4 = `If that is needed, use ${HAMMOC_HARNESS_ITEM_WRITE_TOOL} (a Bypass session) or a person changes it in the harness workbench. Nothing was changed.`;
        if (bodyStartsWithFence(input.body)) throw new GradeTargetError(`Refused: the new body starts with \`---\`, which would become frontmatter. ${R4}`);
        if (input.kind !== 'agent' && hasShellExecMarker(input.body)) {
          throw new GradeTargetError(`Refused: the new body carries a shell-exec marker (!\`…\` or a \`\`\`! block) that the engine runs when the ${input.kind} is used. ${R4}`);
        }
        const { target, projectSlug } = await scopeTarget(input.scope, caller, deps, input.projectSlug, `changing a ${input.kind}`);
        const item = await targetItem(deps, input, projectSlug);
        let text: string;
        let judged: JudgedVersion;
        try {
          const read = await deps.readFile(item.ref);
          text = read.content ?? '';
          judged = { mtime: read.mtime, ...(read.version !== undefined ? { version: read.version } : {}) };
        } catch (err) {
          throw new GradeTargetError(`Refused: ${harnessErrorText(err)} Nothing was changed.`);
        }
        const { frontmatterRaw } = splitFrontmatterAndBody(text);
        if (frontmatterRaw === null) {
          throw new GradeTargetError(`Refused: ${displayPath(item)} has no frontmatter, so its body is the whole file and could become frontmatter. ${R4}`);
        }
        const preGrant = preGrantKeyOf(input.kind, frontmatterRaw);
        if (preGrant) {
          throw new GradeTargetError(
            `Refused: the frontmatter of ${displayPath(item)} sets ${preGrant}, so the ${input.kind}'s turn runs tools without asking — changing its instructions is not a body-only change. ${R4}`,
          );
        }
        judgedBodyVersion.set(input, judged);
        return target;
      },
      screen: 'harness',
    },
    async (args, caller) => {
      const p = args.scope === 'project' ? await resolveHarnessProject(caller, deps, args.projectSlug, `changing a ${args.kind}`) : undefined;
      if (p && !p.ok) return mcpToolError(p.message);
      try {
        const item = await resolveItem(deps, args, p?.projectSlug);
        const judged = judgedBodyVersion.get(args);
        const body = {
          body: args.body,
          expectedMtime: args.expectedMtime ?? judged?.mtime,
          expectedVersion: args.expectedVersion ?? judged?.version,
        };
        const res =
          item.skill ? await deps.skills.updateSkill(item.skill, body)
          : item.command ? await deps.commands.update(item.command, body)
          : await deps.agents.update(item.agent!, body);
        done(HAMMOC_HARNESS_BODY_UPDATE_TOOL, `kind=${args.kind} scope=${args.scope} item=${item.id}`);
        return toolResult(`Saved the body of ${args.kind} "${item.id}" (frontmatter unchanged).`, { kind: args.kind, scope: args.scope, path: displayPath(item), ...res });
      } catch (err) {
        return failure(HAMMOC_HARNESS_BODY_UPDATE_TOOL, `change the ${args.kind}`, err);
      }
    },
    gateDeps,
  );

  // ── R2: hammoc_harness_secret_env_ref ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_SECRET_ENV_REF_TOOL,
      grade: 'R2',
      title: "Replace a command's or agent's secrets with environment references",
      description:
        'Rewrite every value that looks like a secret in a command\'s or agent\'s file — frontmatter and body — as an ' +
        'environment reference (`${NAME}`), keeping the rest as written — the "replace with env reference" action of ' +
        'the secret dialog. A frontmatter value that cannot take a reference safely is left and still blocked. The real ' +
        "values are NOT stored anywhere: a person sets those environment variables (settings.json's env is not changed). " +
        'Pass the read `mtime` and `version` as `expectedMtime` and `expectedVersion`. ' +
        'A user-scope item is global (a Codex session needs danger-full-access).',
      inputSchema: {
        kind: z.enum(['command', 'agent']),
        scope: editableScope,
        ...itemIdArgs,
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg,
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        identifierOf(input.kind, input);
        return (await scopeTarget(input.scope, caller, deps, input.projectSlug, `changing a ${input.kind}`)).target;
      },
      screen: 'harness',
    },
    async (args, caller) => {
      const p = args.scope === 'project' ? await resolveHarnessProject(caller, deps, args.projectSlug, `changing a ${args.kind}`) : undefined;
      if (p && !p.ok) return mcpToolError(p.message);
      const id = identifierOf(args.kind, args);
      try {
        const res =
          args.kind === 'command'
            ? await deps.commands.replaceSecretWithEnvRef({ scope: args.scope, projectSlug: p?.projectSlug, relativePath: id, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion })
            : await deps.agents.replaceSecretWithEnvRef({ scope: args.scope, projectSlug: p?.projectSlug, name: id, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion });
        done(HAMMOC_HARNESS_SECRET_ENV_REF_TOOL, `kind=${args.kind} scope=${args.scope} item=${id} replaced=${String(res.replacedCount)}`);
        return toolResult(`Replaced ${String(res.replacedCount)} secret value(s) in ${args.kind} "${id}" with environment references.`, {
          kind: args.kind,
          scope: args.scope,
          ...res,
          notice: 'The real values are set by a person as environment variables — settings.json `env` was not changed.',
        });
      } catch (err) {
        return failure(HAMMOC_HARNESS_SECRET_ENV_REF_TOOL, `rewrite the ${args.kind}`, err);
      }
    },
    gateDeps,
  );

  // ── R2: hammoc_harness_bundled_skill_toggle ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_BUNDLED_SKILL_TOGGLE_TOOL,
      grade: 'R2',
      title: 'Turn a Hammoc bundled skill on or off',
      description:
        'Turn one of the skills Hammoc bundles on or off for every project, as the skills panel does (records it in ' +
        '~/.claude/settings.json `skillOverrides` and redeploys the bundled skills). Only bundled skills — the names ' +
        'listed as plugin `hammoc` skills or in `bundledDisabled` of hammoc_harness_items_list. Pass its `settingsMtime` and ' +
        '`settingsVersion` as `expectedMtime` and `expectedVersion`. Global: a Codex session needs danger-full-access.',
      inputSchema: {
        name: z.string().min(1),
        disabled: z.boolean(),
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg.describe('The `settingsVersion` the list returned — refuses the change if ~/.claude/settings.json changed since, even when its modified time did not.'),
      },
      annotations: { openWorldHint: false },
      target: (input) => {
        if (SKILL_RESERVED_NAME_RE.test(input.name)) throw new GradeTargetError('Refused: the skill name contains reserved characters. Nothing was changed.');
        return { global: true };
      },
      screen: 'harness',
    },
    async (args) => {
      try {
        const res = await deps.skills.toggleBundled({ name: args.name, disabled: args.disabled, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion });
        done(HAMMOC_HARNESS_BUNDLED_SKILL_TOGGLE_TOOL, `skill=${args.name} disabled=${args.disabled}`);
        return toolResult(`Turned the bundled skill "${args.name}" ${args.disabled ? 'off' : 'on'}.`, { name: args.name, disabled: args.disabled, ...res });
      } catch (err) {
        return failure(HAMMOC_HARNESS_BUNDLED_SKILL_TOGGLE_TOOL, 'switch the bundled skill', err);
      }
    },
    gateDeps,
  );

  // ── R2: hammoc_harness_output_style_apply ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL,
      grade: 'R2',
      title: 'Apply an output style',
      description:
        'Set the `outputStyle` of one settings file as the output style panel does: `target` \'local\' ' +
        "(.claude/settings.local.json), 'project' (.claude/settings.json) or 'user' (~/.claude/settings.json — every " +
        "project; a Codex session needs danger-full-access). `style` is a name from ${HAMMOC_HARNESS_OUTPUT_STYLES_LIST_TOOL}; " +
        'null (or "default") removes the value. Pass that file\'s listed `mtime` and `version` as `expectedMtime` and ' +
        '`expectedVersion`. Takes effect in new conversations.',
      inputSchema: {
        target: z.enum(['local', 'project', 'user']),
        style: z.string().min(1).nullable(),
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg,
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        const p = await requireWritableProject(caller, deps, input.projectSlug, 'applying an output style');
        return input.target === 'user' ? { global: true } : { projectSlugs: [p.projectSlug] };
      },
      screen: 'harness',
    },
    async (args, caller) => {
      const p = await resolveHarnessProject(caller, deps, args.projectSlug, 'applying an output style');
      if (!p.ok) return mcpToolError(p.message);
      try {
        if (args.style !== null && args.style !== 'default') {
          // The service does not check the name; the screen only offers listed ones.
          const list = await deps.outputStyles.list(p.projectSlug);
          const names = new Set([...list.cards.map((c) => c.name), ...(list.engine.ok ? list.engine.availableOutputStyles : [])]);
          if (!names.has(args.style)) {
            return mcpToolError(`Nothing was changed: "${args.style}" is not an output style of project "${p.projectSlug}" — pick one of ${[...names].map((n) => `"${n}"`).join(', ')} (${HAMMOC_HARNESS_OUTPUT_STYLES_LIST_TOOL}).`);
          }
        }
        const res = await deps.outputStyles.apply({ target: args.target, style: args.style, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion }, p.projectSlug);
        done(HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL, `target=${args.target} style=${args.style ?? 'cleared'}`);
        return toolResult(args.style === null || args.style === 'default' ? `Removed the ${args.target} output style value.` : `Applied output style "${args.style}" (${args.target}).`, {
          projectSlug: p.projectSlug,
          style: args.style,
          ...res,
        });
      } catch (err) {
        return failure(HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL, 'apply the output style', err);
      }
    },
    gateDeps,
  );

  // ── R2: hammoc_harness_gitignore_local_pattern ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL,
      grade: 'R2',
      title: "Keep a project's local harness files out of git",
      description:
        `Add the one pattern the harness workbench adds — \`${HARNESS_REQUIRED_LOCAL_PATTERN}\` — to the project's .gitignore ` +
        '(created when missing), so .claude/**/*.local.* files (where a secret can move instead of a shared file) are ' +
        'not shared through git. No other pattern is taken. Idempotent: `appended: false` when it is already there.',
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { idempotentHint: true, openWorldHint: false },
      target: async (input, caller) => ({ projectSlugs: [(await requireWritableProject(caller, deps, input.projectSlug, 'changing .gitignore')).projectSlug] }),
      screen: 'harness',
    },
    async (args, caller) => {
      const p = await resolveHarnessProject(caller, deps, args.projectSlug, 'changing .gitignore');
      if (!p.ok) return mcpToolError(p.message);
      try {
        const res = await deps.shareScope.appendGitignore(p.projectSlug, HARNESS_REQUIRED_LOCAL_PATTERN);
        done(HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL, `project=${p.projectSlug} appended=${res.appended}`);
        return toolResult(res.appended ? `Added ${HARNESS_REQUIRED_LOCAL_PATTERN} to the .gitignore of project "${p.projectSlug}".` : 'The pattern is already in .gitignore — nothing to add.', {
          projectSlug: p.projectSlug,
          pattern: HARNESS_REQUIRED_LOCAL_PATTERN,
          ...res,
        });
      } catch (err) {
        return failure(HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL, 'change .gitignore', err);
      }
    },
    gateDeps,
  );

  // ── R2: hammoc_harness_bmad_config_update ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL,
      grade: 'R2',
      title: "Change a BMad project's core-config.yaml",
      description:
        "Change a BMad project's .bmad-core/core-config.yaml as the core-config editor does — exactly one of: `ops` " +
        '(set keys by path, comments and order kept; an op without `value` removes the key, `value: null` stores null) or ' +
        '`content` (overwrite the whole file, the raw mode). Pass the read `mtime` and `version` as `expectedMtime` and ' +
        '`expectedVersion`.',
      inputSchema: {
        ops: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])).min(1), value: z.unknown().optional() })).min(1).optional(),
        content: z.string().optional(),
        expectedMtime: z.string().optional(),
        expectedVersion: z.string().optional().describe('The `version` the read returned — refuses the change if the content changed since, even when the modified time did not.'),
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        if ((input.ops === undefined) === (input.content === undefined)) throw new GradeTargetError('Give exactly one of `ops` (key patches) or `content` (the whole file). Nothing was changed.');
        assertNoMask(input.content, input.ops && JSON.stringify(input.ops));
        return { projectSlugs: [(await requireWritableProject(caller, deps, input.projectSlug, 'changing the BMad core-config')).projectSlug] };
      },
      screen: 'harness',
    },
    async (args, caller) => {
      const p = await resolveHarnessProject(caller, deps, args.projectSlug, 'changing the BMad core-config');
      if (!p.ok) return mcpToolError(p.message);
      try {
        const res = args.ops
          ? await deps.coreConfig.patchKey(p.projectSlug, args.ops as HarnessStructuredPatchOp[], args.expectedMtime, args.expectedVersion)
          : await deps.coreConfig.writeRaw(p.projectSlug, args.content!, args.expectedMtime, args.expectedVersion);
        done(HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL, `project=${p.projectSlug} ${args.ops ? `ops=${args.ops.length}` : 'raw'}`);
        return toolResult(`Saved core-config.yaml of project "${p.projectSlug}".`, { projectSlug: p.projectSlug, ...res });
      } catch (err) {
        return failure(HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL, 'change core-config.yaml', err);
      }
    },
    gateDeps,
  );

  // ── R2: hammoc_harness_tokenizer_set ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_TOKENIZER_SET_TOOL,
      grade: 'R2',
      title: 'Set the observability approximation tokenizer',
      description:
        "Set the global tokenizer the observability panel's approximate token counts use (a display setting). Global: " +
        'a Codex session needs danger-full-access.',
      inputSchema: { tokenizer: z.enum(OBSERVABILITY_TOKENIZER_OPTIONS as unknown as [ObservabilityTokenizer, ...ObservabilityTokenizer[]]) },
      annotations: { idempotentHint: true, openWorldHint: false },
      target: () => ({ global: true }),
      screen: 'harness',
    },
    async (args) => {
      try {
        const res = await deps.observability.saveTokenizer(args.tokenizer);
        done(HAMMOC_HARNESS_TOKENIZER_SET_TOOL, `tokenizer=${args.tokenizer}`);
        return toolResult(`Set the approximation tokenizer to "${args.tokenizer}".`, { ...res });
      } catch (err) {
        return failure(HAMMOC_HARNESS_TOKENIZER_SET_TOOL, 'save the tokenizer', err);
      }
    },
    gateDeps,
  );

  // ── R2: hammoc_harness_lint_rules_update ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_LINT_RULES_UPDATE_TOOL,
      grade: 'R2',
      title: 'Turn harness lint rules on or off',
      description:
        "Turn harness lint rules on or off for every project, as the lint panel's toggles do (warnings only — nothing is " +
        `blocked). \`rules\` maps rule ids (${LINT_RULE_IDS.join(', ')}) to on / off; the others keep their value. Global: a ` +
        'Codex session needs danger-full-access.',
      inputSchema: {
        rules: z.object(Object.fromEntries(LINT_RULE_IDS.map((id) => [id, z.boolean().optional()])) as Record<LintRuleId, z.ZodOptional<z.ZodBoolean>>).strict(),
      },
      annotations: { openWorldHint: false },
      target: (input) => {
        if (Object.values(input.rules).every((v) => v === undefined)) throw new GradeTargetError(`Nothing to change — give at least one of ${LINT_RULE_IDS.join(', ')}.`);
        return { global: true };
      },
      screen: 'harness',
    },
    async (args) => {
      const changes = Object.fromEntries(Object.entries(args.rules).filter(([, v]) => v !== undefined)) as Partial<Record<LintRuleId, boolean>>;
      try {
        const prefs = await deps.readPreferences();
        const merged = await deps.lint.mergeRules(prefs.harnessLintRules, changes);
        await deps.applyPreferencesPatch({ harnessLintRules: merged });
        done(HAMMOC_HARNESS_LINT_RULES_UPDATE_TOOL, `rules=${Object.keys(changes).join(',')}`);
        return toolResult(`Updated ${Object.keys(changes).length} lint rule(s).`, { changed: changes, rulePreferences: merged });
      } catch (err) {
        return failure(HAMMOC_HARNESS_LINT_RULES_UPDATE_TOOL, 'save the lint rules', err);
      }
    },
    gateDeps,
  );

  // ── R3: hammoc_harness_permissions_update ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL,
      grade: 'R3',
      title: 'Change the permission rules of a Claude Code settings file',
      description:
        "Change sub-keys of the `permissions` object of one settings file — `scope` 'user' (~/.claude/settings.json, " +
        "global), 'project' (.claude/settings.json) or 'local' (.claude/settings.local.json): `defaultMode`, `allow`, " +
        '`deny`, `ask`, `additionalDirectories`, `disableBypassPermissionsMode` ("disable"). Each given key is replaced ' +
        'whole; `null` removes it; every other key of the file stays (comments kept). A missing file is created. Lowering ' +
        "a file's existing `permissions.defaultMode` (e.g. acceptEdits → plan) is allowed from any non-read-only session; " +
        'anything else (raising it, setting it where the file has none, rule lists, the switch, null, several keys) only ' +
        'from a Bypass session; a confirmation card asks a person from any other session — do not send it again while that card is open. Pass the read `mtime` and `version` as `expectedMtime` and `expectedVersion`.',
      inputSchema: {
        scope: z.enum(['user', 'project', 'local']),
        permissions: z
          .object({
            defaultMode: z.enum(PERMISSION_MODES).nullable().optional(),
            allow: z.array(z.string()).nullable().optional(),
            deny: z.array(z.string()).nullable().optional(),
            ask: z.array(z.string()).nullable().optional(),
            additionalDirectories: z.array(z.string()).nullable().optional(),
            disableBypassPermissionsMode: z.literal('disable').nullable().optional(),
          })
          .strict(),
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg,
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        const given = Object.fromEntries(Object.entries(input.permissions).filter(([, v]) => v !== undefined)) as Partial<Record<PermissionSubKey, unknown>>;
        if (Object.keys(given).length === 0) throw new GradeTargetError(`Nothing to change — give one of ${PERMISSION_SUB_KEYS.join(', ')}.`);
        assertNoMask(JSON.stringify(given));
        let target: GradeTarget;
        let projectSlug: string | undefined;
        if (input.scope === 'user') target = { global: true };
        else {
          projectSlug = (await requireWritableProject(caller, deps, input.projectSlug, 'changing permission rules')).projectSlug;
          target = { projectSlugs: [projectSlug] };
        }
        const file = await deps.permissions.readOne(input.scope, projectSlug);
        judgedPermissionsVersion.set(input, { mtime: file.mtime, version: file.version });
        return { ...target, change: permissionsChangeOf(given, file.permissions) };
      },
      screen: 'settings-file',
    },
    async (args, caller) => {
      let projectSlug: string | undefined;
      if (args.scope !== 'user') {
        const p = await resolveHarnessProject(caller, deps, args.projectSlug, 'changing permission rules');
        if (!p.ok) return mcpToolError(p.message);
        projectSlug = p.projectSlug;
      }
      const given = Object.fromEntries(Object.entries(args.permissions).filter(([, v]) => v !== undefined)) as Partial<Record<PermissionSubKey, unknown>>;
      try {
        const judged = judgedPermissionsVersion.get(args);
        const expectedMtime = args.expectedMtime ?? judged?.mtime;
        const expectedVersion = args.expectedVersion ?? judged?.version;
        const res = await deps.permissions.patch({ scope: args.scope, projectSlug, permissions: given, expectedMtime, expectedVersion });
        done(HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL, `scope=${args.scope}${projectSlug ? ` project=${projectSlug}` : ''} keys=${Object.keys(given).join(',')}`);
        return toolResult(`Saved permissions.${Object.keys(given).join(' / permissions.')} in ${String(res.path)}.`, { ...(projectSlug ? { projectSlug } : {}), changed: Object.keys(given), ...res });
      } catch (err) {
        return failure(HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL, 'change the permission rules', err);
      }
    },
    gateDeps,
  );

  // ── R3: hammoc_harness_tool_bundles_update ──
  const selectionSchema = z
    .union([
      z.object({ preset: z.enum(['all', 'standard', 'off']) }).strict(),
      z.object({ preset: z.literal('custom'), bundles: z.array(z.string().min(1)).max(64), allowIrreversible: z.boolean() }).strict(),
    ])
    .nullable();
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL,
      grade: 'R3',
      title: 'Change which Hammoc tool bundles are on',
      description:
        "Change the Hammoc tool bundles as the harness workbench card does: `scope: 'project'` = one project's value " +
        "(null = follow the global default again), `scope: 'global'` = the default of every project without its own value " +
        "(null = back to standard). `selection`: { preset: 'all' | 'standard' | 'off' } or { preset: 'custom', bundles: " +
        '[ids], allowIrreversible }. Open conversations of the project see their tool list change at once. This decides ' +
        'what future sessions may do, so only a Bypass session may change it; a confirmation card asks a person from any other session — do not send it again while that card is open.',
      inputSchema: { scope: z.enum(['project', 'global']), selection: selectionSchema, projectSlug: projectSlugArg },
      annotations: { openWorldHint: false },
      target: async (input, caller) =>
        input.scope === 'global'
          ? { global: true, change: { kind: 'opaque' } }
          : { projectSlugs: [(await requireWritableProject(caller, deps, input.projectSlug, 'changing tool bundles')).projectSlug], change: { kind: 'opaque' } },
      screen: 'tool-bundles',
    },
    async (args, caller) => {
      if (args.scope === 'global') {
        let value: HammocToolSelection | null = null;
        if (args.selection !== null) {
          const normalized = normalizeHammocToolSelection(args.selection);
          if (!normalized) return mcpToolError('Nothing was changed: `selection` is not a valid tool-bundle selection.');
          value = normalized;
        }
        try {
          await deps.applyPreferencesPatch({ hammocToolsDefault: value } as unknown as Partial<UserPreferences>);
        } catch (err) {
          return failure(HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL, 'save the global tool bundles', err);
        }
        done(HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL, `scope=global ${value ? value.preset : 'cleared'}`);
        return toolResult(value ? `Set the global Hammoc tool bundles to ${value.preset}.` : 'Cleared the global Hammoc tool bundles — projects without their own value use standard.', {
          scope: 'global',
          globalDefault: value,
        });
      }
      const p = await resolveHarnessProject(caller, deps, args.projectSlug, 'changing tool bundles');
      if (!p.ok) return mcpToolError(p.message);
      const check = validateProjectSettingsPatch({ hammocToolsOverride: args.selection } as UpdateProjectSettingsRequest);
      if (!check.ok) return mcpToolError('Nothing was changed: `selection` is not a valid tool-bundle selection.');
      try {
        const s = await deps.toolBundles.saveProject(p.projectSlug, check.patch);
        done(HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL, `scope=project project=${p.projectSlug} ${args.selection ? args.selection.preset : 'cleared'}`);
        return toolResult(`Saved the Hammoc tool bundles of project "${p.projectSlug}" — now ${s.effectiveHammocTools.preset}.`, {
          scope: 'project',
          projectSlug: p.projectSlug,
          override: s.hammocToolsOverride ?? null,
          effective: s.effectiveHammocTools,
        });
      } catch (err) {
        return failure(HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL, "save the project's tool bundles", err);
      }
    },
    gateDeps,
  );

  // ── R4: hammoc_harness_item_write ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_ITEM_WRITE_TOOL,
      grade: 'R4',
      title: 'Create a command or agent, or change any frontmatter',
      description:
        "Write a skill, command or agent as its editor's frontmatter / raw forms do — the writes that can set " +
        'frontmatter (hooks, allowed tools, MCP servers…), so only a Bypass session may make them; a confirmation card asks a person from any other session — do not send it again while that card is open. ' +
        "`form`: 'create' (a new command — `relativePath`, optional `frontmatter` / `body`; or a " +
        "new agent — `name`, `frontmatter` { name, description, model?, color?, tools? }, optional `body`, `toolsState`; " +
        "skills are not created here — copy one with hammoc_harness_item_copy), 'frontmatter' (replace the frontmatter " +
        "fields the editor has: skill { name?, description?, version? }, command { description?, argument-hint?, " +
        "allowed-tools?, model? }, agent { name, description, model?, color?, tools? } + `toolsState` — `model` is an alias or a full model ID, an omitted `model` / `color` is removed (the engine's default)), 'raw' (the whole " +
        `file as \`raw\`). Pass the read \`mtime\` and \`version\` as \`expectedMtime\` and \`expectedVersion\`. A body-only change is ${HAMMOC_HARNESS_BODY_UPDATE_TOOL}.`,
      inputSchema: {
        kind: kindArg,
        scope: editableScope,
        form: z.enum(['create', 'frontmatter', 'raw']),
        ...itemIdArgs,
        frontmatter: z.record(z.string(), z.unknown()).optional(),
        body: z.string().optional(),
        raw: z.string().optional(),
        toolsState: agentToolsStateSchema.optional(),
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg,
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        assertNoMask(input.body, input.raw, ...Object.values(input.frontmatter ?? {}).filter((v): v is string => typeof v === 'string'));
        if (input.form === 'create' && input.kind === 'skill') {
          throw new GradeTargetError('Refused: skills are not created here (there is no create route) — copy an existing skill with hammoc_harness_item_copy. Nothing was changed.');
        }
        identifierOf(input.kind, input);
        return (await scopeTarget(input.scope, caller, deps, input.projectSlug, `writing a ${input.kind}`)).target;
      },
      screen: 'harness',
    },
    async (args, caller) => {
      const p = args.scope === 'project' ? await resolveHarnessProject(caller, deps, args.projectSlug, `writing a ${args.kind}`) : undefined;
      if (p && !p.ok) return mcpToolError(p.message);
      const projectSlug = p?.projectSlug;
      const id = identifierOf(args.kind, args);
      const invalid = (why: string) => mcpToolError(`Nothing was changed: ${why}`);
      try {
        let res: Record<string, unknown>;
        if (args.form === 'raw') {
          if (args.raw === undefined) return invalid("the 'raw' form needs `raw` (the whole file).");
          const item = await resolveItem(deps, args, projectSlug);
          const guard = { expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion };
          res =
            item.skill ? await deps.skills.updateSkill(item.skill, { raw: args.raw, ...guard })
            : item.command ? await deps.commands.update(item.command, { raw: args.raw, ...guard })
            : await deps.agents.update(item.agent!, { raw: args.raw, ...guard });
        } else if (args.form === 'frontmatter') {
          if (args.frontmatter === undefined) return invalid("the 'frontmatter' form needs `frontmatter`.");
          const item = await resolveItem(deps, args, projectSlug);
          if (item.skill) {
            const fm = skillFrontmatterPatchSchema.strict().safeParse(args.frontmatter);
            if (!fm.success) return invalid(`skill frontmatter: ${fm.error.issues[0]?.message ?? 'invalid'} (fields: name, description, version).`);
            res = await deps.skills.updateSkill(item.skill, { frontmatter: fm.data, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion });
          } else if (item.command) {
            const fm = commandFrontmatterSchema.safeParse(args.frontmatter);
            if (!fm.success) return invalid(`command frontmatter: ${fm.error.issues[0]?.message ?? 'invalid'} (fields: description, argument-hint, allowed-tools, model).`);
            res = await deps.commands.update(item.command, { frontmatter: fm.data, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion });
          } else {
            const fm = agentFrontmatterSchema.safeParse(args.frontmatter);
            if (!fm.success) return invalid(`agent frontmatter: ${fm.error.issues[0]?.message ?? 'invalid'} (fields: name, description, model, color, tools).`);
            res = await deps.agents.update(item.agent!, { frontmatter: fm.data as HarnessAgentFrontmatter, toolsState: args.toolsState, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion });
          }
        } else if (args.kind === 'command') {
          const rel = commandRelativePathSchema.safeParse(id);
          if (!rel.success) return invalid(`relativePath: ${rel.error.issues[0]?.message ?? 'invalid'}.`);
          const fm = args.frontmatter === undefined ? undefined : commandFrontmatterSchema.safeParse(args.frontmatter);
          if (fm && !fm.success) return invalid(`command frontmatter: ${fm.error.issues[0]?.message ?? 'invalid'}.`);
          res = await deps.commands.create({ scope: args.scope, projectSlug, relativePath: id, frontmatter: fm?.data, body: args.body });
        } else {
          const name = agentNameSchema.safeParse(id);
          if (!name.success) return invalid(`name: ${name.error.issues[0]?.message ?? 'invalid'}.`);
          const fm = agentFrontmatterSchema.safeParse(args.frontmatter ?? {});
          if (!fm.success) return invalid(`agent frontmatter: ${fm.error.issues[0]?.message ?? 'invalid'} (needs name, description; model?, color?, tools?).`);
          if (fm.data.name !== id) return invalid('frontmatter.name must equal name.');
          res = await deps.agents.create({ scope: args.scope, projectSlug, name: id, frontmatter: fm.data as HarnessAgentFrontmatter, body: args.body, toolsState: args.toolsState });
        }
        done(HAMMOC_HARNESS_ITEM_WRITE_TOOL, `kind=${args.kind} scope=${args.scope} form=${args.form} item=${id}`);
        return toolResult(`${args.form === 'create' ? 'Created' : 'Saved'} ${args.kind} "${id}".`, { kind: args.kind, scope: args.scope, form: args.form, ...(projectSlug ? { projectSlug } : {}), ...res });
      } catch (err) {
        return failure(HAMMOC_HARNESS_ITEM_WRITE_TOOL, `write the ${args.kind}`, err);
      }
    },
    gateDeps,
  );

  // ── R4: hammoc_harness_item_copy ──
  /** The source project of a copy — a plugin source's is the one its list was read for (verify21). */
  const copySourceProject = (caller: McpSessionContext | undefined, scope: 'project' | 'user' | 'plugin', argSlug: string | undefined, purpose: string) =>
    scope === 'project'
      ? resolveHarnessProject(caller, deps, argSlug, purpose)
      : scope === 'plugin'
        ? resolvePluginSourceProject(caller, deps, argSlug, purpose)
        : Promise.resolve(undefined);
  const copyEnd = {
    projectSlug: z
      .string()
      .optional()
      .describe("For scope 'project', and the project whose list a 'plugin' source came from (default: the calling session's project)."),
    name: z.string().optional(),
    relativePath: z.string().optional(),
    directoryPath: z.string().optional().describe('A command folder (copies every command in it).'),
  };
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_ITEM_COPY_TOOL,
      grade: 'R4',
      title: 'Copy a skill, command or agent to another scope',
      description:
        'Copy a skill (its whole folder), a command (or a command folder — `directoryPath`) or an agent between the ' +
        "project, user and plugin scopes, as the workbench's copy dialog does — from `source` { scope 'project' | 'user' | " +
        "'plugin', projectSlug?, pluginKey?, name / relativePath / directoryPath } to `target` { scope 'project' | 'user', " +
        'projectSlug?, name / relativePath / directoryPath (default: the same) }. The copy carries frontmatter (hooks, ' +
        'tools…), so only a Bypass session may make it; a confirmation card asks a person from any other session — do not send it again while that card is open. `onConflict`: overwrite / skip / rename (a folder: overwrite-all / ' +
        'skip-all / per-file with `perFileChoices`, `perFileRenames`). A source that looks like it holds a secret needs ' +
        '`acknowledgedSecret: true`.',
      inputSchema: {
        kind: kindArg,
        source: z.object({ scope: z.enum(['project', 'user', 'plugin']), pluginKey: z.string().optional(), ...copyEnd }).strict(),
        target: z.object({ scope: z.enum(['project', 'user']), ...copyEnd }).strict(),
        onConflict: z.enum(['overwrite', 'skip', 'rename', 'overwrite-all', 'skip-all', 'per-file']),
        perFileChoices: z.record(z.string(), z.enum(['overwrite', 'skip', 'rename'])).optional(),
        perFileRenames: z.record(z.string(), z.string()).optional(),
        acknowledgedSecret: z.boolean().optional(),
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        if (input.source.directoryPath !== undefined && input.kind !== 'command') throw new GradeTargetError('`directoryPath` copies a command folder — commands only.');
        const src = await copySourceProject(caller, input.source.scope, input.source.projectSlug, `copying a ${input.kind}`);
        if (src && !src.ok) throw new GradeTargetError(src.message);
        return (await scopeTarget(input.target.scope, caller, deps, input.target.projectSlug, `copying a ${input.kind}`)).target;
      },
      screen: 'harness',
    },
    async (args, caller) => {
      const src = await copySourceProject(caller, args.source.scope, args.source.projectSlug, `copying a ${args.kind}`);
      if (src && !src.ok) return mcpToolError(src.message);
      const dst = args.target.scope === 'project' ? await resolveHarnessProject(caller, deps, args.target.projectSlug, `copying a ${args.kind}`) : undefined;
      if (dst && !dst.ok) return mcpToolError(dst.message);
      const invalid = (why: string) => mcpToolError(`Nothing was changed: ${why}`);
      const fileConflict = ['overwrite', 'skip', 'rename'].includes(args.onConflict);
      const where = {
        sourceScope: args.source.scope,
        sourceProjectSlug: src?.projectSlug,
        sourcePluginKey: args.source.pluginKey,
        targetScope: args.target.scope,
        targetProjectSlug: dst?.projectSlug,
      };
      if (args.source.scope === 'plugin' && !args.source.pluginKey) return invalid("a 'plugin' source needs `pluginKey`.");
      try {
        let res: Record<string, unknown>;
        let what: string;
        if (args.kind === 'command' && args.source.directoryPath !== undefined) {
          if (fileConflict) return invalid("a folder copy takes `onConflict` 'overwrite-all', 'skip-all' or 'per-file'.");
          for (const d of [args.source.directoryPath, args.target.directoryPath]) {
            if (d !== undefined && !commandDirectoryPathSchema.safeParse(d).success) return invalid(`"${d}" is not a valid command folder path.`);
          }
          what = args.source.directoryPath;
          res = await deps.commands.copyDirectory({
            ...where,
            sourceDirectoryPath: args.source.directoryPath,
            targetDirectoryPath: args.target.directoryPath,
            onConflict: args.onConflict as 'overwrite-all' | 'skip-all' | 'per-file',
            perFileChoices: args.perFileChoices,
            perFileRenames: args.perFileRenames,
            acknowledgedSecret: args.acknowledgedSecret,
          });
        } else {
          if (!fileConflict) return invalid("a single item takes `onConflict` 'overwrite', 'skip' or 'rename'.");
          const onConflict = args.onConflict as 'overwrite' | 'skip' | 'rename';
          if (args.kind === 'skill') {
            const sourceName = identifierOf('skill', args.source);
            const targetName = args.target.name ?? sourceName;
            if (SKILL_RESERVED_NAME_RE.test(targetName)) return invalid('the target skill name contains reserved characters.');
            what = sourceName;
            res = await deps.skills.copySkill({ ...where, sourceName, targetName, onConflict });
          } else if (args.kind === 'command') {
            const sourceRelativePath = identifierOf('command', args.source);
            for (const r of [sourceRelativePath, args.target.relativePath]) {
              if (r !== undefined && !commandRelativePathSchema.safeParse(r).success) return invalid(`"${r}" is not a valid command path.`);
            }
            what = sourceRelativePath;
            res = await deps.commands.copy({ ...where, sourceRelativePath, targetRelativePath: args.target.relativePath, onConflict, acknowledgedSecret: args.acknowledgedSecret });
          } else {
            const sourceName = identifierOf('agent', args.source);
            for (const n of [sourceName, args.target.name]) {
              if (n !== undefined && !agentNameSchema.safeParse(n).success) return invalid(`"${n}" is not a valid agent name.`);
            }
            what = sourceName;
            res = await deps.agents.copy({ ...where, sourceName, targetName: args.target.name, onConflict, acknowledgedSecret: args.acknowledgedSecret });
          }
        }
        done(HAMMOC_HARNESS_ITEM_COPY_TOOL, `kind=${args.kind} ${args.source.scope}→${args.target.scope} item=${what}`);
        return toolResult(`Copied ${args.kind} "${what}" to the ${args.target.scope} scope.`, { kind: args.kind, ...res });
      } catch (err) {
        return failure(HAMMOC_HARNESS_ITEM_COPY_TOOL, `copy the ${args.kind}`, err);
      }
    },
    gateDeps,
  );

  // ── R4: hammoc_harness_skill_file_write ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_SKILL_FILE_WRITE_TOOL,
      grade: 'R4',
      title: "Write a file in a skill's folder",
      description:
        "Write one file inside a skill's folder (SKILL.md itself, a script, a reference…) with the whole `content`, as " +
        'the skill editor\'s file view does. The engine reads and may run these, so only a Bypass session may write them; ' +
        'a confirmation card asks a person from any other session — do not send it again while that card is open. The folder the file goes in must exist. Pass the read `mtime` ' +
        'and `version` as `expectedMtime` and `expectedVersion`.',
      inputSchema: {
        scope: editableScope,
        name: z.string().min(1).describe('Skill name.'),
        file: z.string().min(1).describe('Path inside the skill folder (e.g. "SKILL.md", "scripts/run.sh").'),
        content: z.string(),
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg,
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        assertNoMask(input.content);
        return (await scopeTarget(input.scope, caller, deps, input.projectSlug, 'writing a skill file')).target;
      },
      screen: 'harness',
    },
    async (args, caller) => {
      const p = args.scope === 'project' ? await resolveHarnessProject(caller, deps, args.projectSlug, 'writing a skill file') : undefined;
      if (p && !p.ok) return mcpToolError(p.message);
      try {
        const source = await deps.skills.resolveSource({ scope: args.scope, name: args.name, projectSlug: p?.projectSlug });
        const { ref } = await deps.skills.bundleRef(source, args.file);
        const res = await deps.writeFile(ref, { content: args.content, expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion });
        done(HAMMOC_HARNESS_SKILL_FILE_WRITE_TOOL, `scope=${args.scope} skill=${args.name} file=${args.file}`);
        return toolResult(`Saved "${args.file}" of skill "${args.name}".`, { scope: args.scope, name: args.name, file: args.file, ...res });
      } catch (err) {
        return failure(HAMMOC_HARNESS_SKILL_FILE_WRITE_TOOL, 'write the skill file', err);
      }
    },
    gateDeps,
  );

  // ── R5: hammoc_harness_item_delete ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_ITEM_DELETE_TOOL,
      grade: 'R5',
      title: 'Delete a command or agent',
      description:
        "Delete a command or an agent file, as the workbench's delete button does (skills are not deleted here). " +
        '`confirm` must restate it exactly — the `relativePath` of a command, the `name` of an agent. A user-scope item is ' +
        'global (a Codex session needs danger-full-access). Pass the read `mtime` and `version` as `expectedMtime` and ' +
        '`expectedVersion` to refuse if it changed.',
      inputSchema: {
        kind: z.enum(['command', 'agent']),
        scope: editableScope,
        ...itemIdArgs,
        confirm: z.string().describe('The relativePath (command) or name (agent) again.'),
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg,
        projectSlug: projectSlugArg,
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      target: async (input, caller) => {
        const id = identifierOf(input.kind, input);
        return { ...(await scopeTarget(input.scope, caller, deps, input.projectSlug, `deleting a ${input.kind}`)).target, confirm: id };
      },
      screen: 'harness',
    },
    async (args, caller) => {
      const p = args.scope === 'project' ? await resolveHarnessProject(caller, deps, args.projectSlug, `deleting a ${args.kind}`) : undefined;
      if (p && !p.ok) return mcpToolError(p.message);
      const id = identifierOf(args.kind, args);
      try {
        const guard = { expectedMtime: args.expectedMtime, expectedVersion: args.expectedVersion };
        if (args.kind === 'command') await deps.commands.delete({ scope: args.scope, projectSlug: p?.projectSlug, relativePath: id, ...guard });
        else await deps.agents.delete({ scope: args.scope, projectSlug: p?.projectSlug, name: id, ...guard });
        const path = `${args.scope === 'user' ? '~/.claude' : '.claude'}/${args.kind === 'command' ? `commands/${id}` : `agents/${id}.md`}`;
        done(HAMMOC_HARNESS_ITEM_DELETE_TOOL, `kind=${args.kind} scope=${args.scope} item=${id}`);
        return toolResult(`Deleted ${args.kind} "${id}".`, {
          kind: args.kind,
          deleted: { scope: args.scope, ...(p?.projectSlug ? { projectSlug: p.projectSlug } : {}), path },
        });
      } catch (err) {
        return failure(HAMMOC_HARNESS_ITEM_DELETE_TOOL, `delete the ${args.kind}`, err);
      }
    },
    gateDeps,
  );

  // ── R5: hammoc_harness_transcript_retention_set (Story 61.15) ──
  const DEFAULT_DAYS = CLAUDE_TRANSCRIPT_RETENTION_DEFAULT_DAYS;
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_TRANSCRIPT_RETENTION_SET_TOOL,
      grade: 'R5',
      title: 'Change how long Claude conversation transcripts are kept',
      description:
        "Set Claude Code's transcript retention — the user-scope `cleanupPeriodDays` of ~/.claude/settings.json, for " +
        "every project (a Codex session needs danger-full-access) — as the harness workbench's transcript retention " +
        `panel saves it. \`days\`: whole days to keep (1–36500), or null to remove the value (engine default, ${DEFAULT_DAYS} days). ` +
        'Nothing is deleted right away: from the next engine start, Claude Code deletes transcripts whose last activity is ' +
        "older than that — in any project, since cleanup is not limited to one project's transcripts — and they disappear " +
        "from Hammoc's conversation list; a deleted transcript cannot be brought back. `confirm` must restate the new " +
        'value: the number as a string (e.g. "14"), or "default" for null. A project\'s .claude/settings.json / ' +
        'settings.local.json value still wins for engines started there. Codex has no such setting. Pass the read ' +
        `\`mtime\` and \`version\` as \`expectedMtime\` and \`expectedVersion\` (${HAMMOC_HARNESS_TRANSCRIPT_RETENTION_READ_TOOL}); from the representative's ` +
        'residence, name a project hammoc_project_list shows as `projectSlug`.',
      inputSchema: {
        days: transcriptRetentionDaysSchema.describe(`Days to keep (1–36500); null = the engine default (${DEFAULT_DAYS}).`),
        confirm: z.string().describe('The new value again: "14" for 14 days, "default" for null.'),
        expectedMtime: z.string().optional(),
        expectedVersion: expectedVersionArg,
        projectSlug: projectSlugArg,
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      target: async (input, caller) => {
        await requireWritableProject(caller, deps, input.projectSlug, 'changing the transcript retention');
        return { global: true, confirm: input.days === null ? 'default' : String(input.days) };
      },
      screen: 'harness',
    },
    async (args, caller) => {
      const p = await resolveHarnessProject(caller, deps, args.projectSlug, 'changing the transcript retention');
      if (!p.ok) return mcpToolError(p.message);
      let before: HarnessTranscriptRetentionResponse;
      try {
        before = await deps.transcriptRetention.get(p.projectSlug);
      } catch (err) {
        return failure(HAMMOC_HARNESS_TRANSCRIPT_RETENTION_SET_TOOL, 'read the transcript retention first', err);
      }
      if (before.userFileInvalid) {
        // The panel blocks saving the same way; the engine skips cleanup meanwhile.
        return mcpToolError(
          'Nothing was changed: ~/.claude/settings.json cannot be parsed, so Hammoc does not rewrite it (the harness workbench panel ' +
            'refuses too). A person fixes that file, then call again.',
        );
      }
      const previous = before.userDays ?? DEFAULT_DAYS;
      const next = args.days ?? DEFAULT_DAYS;
      let mtime: string;
      let version: string | undefined;
      try {
        // Without the caller's mtime / version, the read above is the base — a change in between is a stale write
        // (the version also catches one that kept the mtime — RU-15.1 v2 #3).
        ({ mtime, version } = await deps.transcriptRetention.update(
          {
            days: args.days,
            expectedMtime: args.expectedMtime ?? before.mtime,
            expectedVersion: args.expectedVersion ?? before.version,
          },
          p.projectSlug,
        ));
      } catch (err) {
        return failure(HAMMOC_HARNESS_TRANSCRIPT_RETENTION_SET_TOOL, 'change the transcript retention', err);
      }
      const shortened = next < previous;
      done(HAMMOC_HARNESS_TRANSCRIPT_RETENTION_SET_TOOL, `days=${args.days ?? 'default'} previous=${before.userDays ?? 'default'}`);
      const lines = [
        `Transcript retention: ${previous}${before.userDays === undefined ? ' (engine default)' : ''} → ${next} days${args.days === null ? ' (engine default)' : ''}.`,
        shortened
          ? `From the next engine start, Claude transcripts whose last activity is older than ${next} days are deleted and disappear from Hammoc's conversation list.`
          : 'Nothing more is deleted than before.',
        ...before.overrides.map(
          (o) => `In project "${p.projectSlug}" the ${o.target} settings file sets ${o.days} days, which wins for engines started there.`,
        ),
      ];
      return toolResult(lines.join(' '), {
        projectSlug: p.projectSlug,
        previousDays: before.userDays ?? null,
        days: args.days,
        defaultDays: DEFAULT_DAYS,
        mtime,
        ...(version !== undefined ? { version } : {}),
        shortened,
        overrides: before.overrides,
      });
    },
    gateDeps,
  );
}
