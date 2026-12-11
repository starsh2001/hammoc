/**
 * Story 30.2: static harness lint — implements the 7 quality rules consumed by
 * HarnessWorkbenchSection. Single-source-of-truth for the rule evaluators so
 * the section nav count badges, the per-card inline markers, and the detail
 * list panel all key off the same `LintIssue[]`.
 *
 * Rule-by-rule scope (and their default ON/OFF state) live in
 * `LINT_RULE_DEFAULTS` (shared types). Spike #1 (2026-05-11) settled the
 * `agent/tools-non-standard` policy as the (b) "uncertain" branch — MCP-tool
 * direct references (`mcp__server__tool`) trigger `warn`, never `error`.
 * Spike #2 (2026-05-11) settled `mcp/command-not-on-path` as opt-in (default
 * OFF) given the ~67% server-vs-CLI PATH match rate.
 */

import * as serverPathResolver from '../utils/serverPathResolver.js';
import { pluginNamespace } from '../utils/commandSlashName.js';
import { harnessSkillService } from './harnessSkillService.js';
import { harnessMcpService } from './harnessMcpService.js';
import { harnessHookService } from './harnessHookService.js';
import { harnessCommandService } from './harnessCommandService.js';
import { harnessAgentService } from './harnessAgentService.js';
import { preferencesService } from './preferencesService.js';
import {
  LINT_RULE_DEFAULTS,
  type HarnessAgentCard,
  type HarnessAgentListResponse,
  type HarnessCommandCard,
  type HarnessCommandListResponse,
  type HarnessHookCard,
  type HarnessHookEvent,
  type HarnessHookListResponse,
  type HarnessLintResponse,
  type HarnessMcpCard,
  type HarnessMcpListResponse,
  type HarnessSkillCard,
  type HarnessSkillListResponse,
  type LintCardDomain,
  type LintIssue,
  type LintRuleId,
} from '@hammoc/shared';

export interface EvaluateLintRequest {
  scope: 'user' | 'project';
  /** Required when `scope === 'project'`. Ignored otherwise. */
  projectSlug?: string;
  /** Effective rule preferences after defaults are applied. */
  rulePreferences: Record<LintRuleId, boolean>;
}

/**
 * Built-in tool names of the bundled Claude engine. Any agent `tools` entry
 * that is not in this list — and not undefined (which means "all tools
 * allowed" per the 3-state model) — generates a warn.
 *
 * Source (RU-10.2.1 #16): the `tools` list of the engine's `system/init`
 * message, measured with `scripts/probe-engine-tools.mjs` (engine 2.1.310 /
 * Agent SDK 0.3.310, 2026-10-26), plus the built-ins that only appear in
 * some sessions (plan mode, interactive questions, MCP resources, LSP — the
 * tool names the SDK bundle itself refers to), plus the older names agent
 * files still carry from spike #1 (2026-05-11). The SDK update checklist
 * (tests/integration/TEST_PLAN.md §6) re-runs the probe so the list follows
 * the engine instead of going stale again.
 *
 * MCP tool references (`mcp__<server>__<tool>`) are intentionally **not** in
 * the list — spike #1 settled the (b) "uncertain" branch (no official
 * subagent-frontmatter example shows them). We surface them as warn so users
 * still notice, but never block as error.
 */
const STANDARD_AGENT_TOOLS = new Set<string>([
  // system/init of engine 2.1.310
  'Task',
  'Bash',
  'CronCreate',
  'CronDelete',
  'CronList',
  'DesignSync',
  'Edit',
  'EnterWorktree',
  'ExitWorktree',
  'Glob',
  'Grep',
  'ListAgents',
  'Monitor',
  'NotebookEdit',
  'PowerShell',
  'PushNotification',
  'Read',
  'RemoteTrigger',
  'ReportFindings',
  'ScheduleWakeup',
  'SendMessage',
  'Skill',
  'TaskStop',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
  'Workflow',
  'Write',
  // session-dependent built-ins
  'Agent',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'ListMcpResourcesTool',
  'LSP',
  'MultiEdit',
  'ReadMcpResourceTool',
  'TodoWrite',
  // older names still found in agent files
  'BashOutput',
  'KillShell',
  'SlashCommand',
]);

/**
 * Environment variables that always pass `hook/env-var-undefined` even if the
 * Hammoc server's `process.env` doesn't define them — these are universally
 * available on the user's interactive shell and a missing entry on the server
 * is a near-100% false positive.
 */
const STANDARD_ENV_VARS = new Set<string>([
  'HOME',
  'USER',
  'USERNAME',
  'USERPROFILE',
  'PATH',
  'PWD',
  'CD',
  'TMP',
  'TEMP',
  'SHELL',
  'COMSPEC',
  'CLAUDE_PROJECT_DIR',
  'CLAUDE_PLUGIN_ROOT',
]);

/** Allowed URL protocols for `mcp/url-invalid`. */
const ALLOWED_URL_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);

/** Apply user preferences on top of defaults. Missing keys fall back to defaults. */
export function resolveRulePreferences(
  user: Partial<Record<LintRuleId, boolean>> | undefined,
): Record<LintRuleId, boolean> {
  const out = { ...LINT_RULE_DEFAULTS } as Record<LintRuleId, boolean>;
  if (!user) return out;
  for (const [key, value] of Object.entries(user)) {
    if (typeof value === 'boolean' && key in out) {
      out[key as LintRuleId] = value;
    }
  }
  return out;
}

class HarnessLintService {
  /**
   * Evaluate the 7 rules across the 5 domains in one pass. Each domain's
   * `listCards()` is invoked once and the results are fanned out to the
   * relevant evaluators. Disabled rules are skipped entirely (they do not
   * contribute to the count badges, per AC1.c).
   */
  async evaluate(req: EvaluateLintRequest): Promise<HarnessLintResponse> {
    const projectSlug = req.scope === 'project' ? req.projectSlug : undefined;

    // Fan out the 5 domain reads in parallel. Failures collapse to empty
    // responses so a single broken sub-section can't blank out the rest of
    // the lint surface.
    const [skills, mcps, hooks, commands, agents] = await Promise.all([
      safeListCards(() => harnessSkillService.listCards(projectSlug), emptySkillResponse()),
      safeListCards(() => harnessMcpService.listCards(projectSlug), emptyMcpResponse()),
      safeListCards(() => harnessHookService.listCards(projectSlug), emptyHookResponse()),
      safeListCards(() => harnessCommandService.listCards(projectSlug), emptyCommandResponse()),
      safeListCards(() => harnessAgentService.listCards(projectSlug), emptyAgentResponse()),
    ]);

    const issues: LintIssue[] = [];

    if (req.rulePreferences['naming/duplicate-across-sources']) {
      issues.push(...evaluateNamingDuplicates({ skills, mcps, hooks, commands, agents }));
    }
    if (req.rulePreferences['hook/matcher-regex-invalid']) {
      issues.push(...evaluateHookMatcherRegex(hooks));
    }
    if (req.rulePreferences['parse/yaml-json-error']) {
      issues.push(...evaluateParseErrors({ skills, mcps, hooks, commands, agents }));
    }
    if (req.rulePreferences['mcp/command-not-on-path']) {
      issues.push(...(await evaluateMcpCommandOnPath(mcps)));
    }
    if (req.rulePreferences['mcp/url-invalid']) {
      issues.push(...evaluateMcpUrl(mcps));
    }
    if (req.rulePreferences['agent/tools-non-standard']) {
      issues.push(...evaluateAgentToolsStandard(agents));
    }
    if (req.rulePreferences['hook/env-var-undefined']) {
      issues.push(...evaluateHookEnvVars(hooks));
    }

    return {
      issues,
      rulePreferences: req.rulePreferences,
      evaluatedAt: new Date().toISOString(),
    };
  }
}

// ---------------------------------------------------------------------------
// Rule 1 — naming/duplicate-across-sources (warn)
// ---------------------------------------------------------------------------

interface DomainBundle {
  skills: HarnessSkillListResponse;
  mcps: HarnessMcpListResponse;
  hooks: HarnessHookListResponse;
  commands: HarnessCommandListResponse;
  agents: HarnessAgentListResponse;
}

interface NamingEntry {
  name: string;
  scope: 'project' | 'user' | 'local' | 'plugin';
  domain: LintCardDomain;
  /**
   * Plugin-scope entries only: the `<plugin>@<marketplace>` key of the plugin
   * that declares the item. The engine namespaces plugin agents / skills as
   * `<plugin>:<name>` and plugin MCP servers as `plugin:<plugin>:<server>`, so
   * two different plugins never shadow each other — only declarations inside
   * the same plugin namespace can collide.
   */
  pluginKey?: string;
}

export function evaluateNamingDuplicates(bundle: DomainBundle): LintIssue[] {
  const issues: LintIssue[] = [];

  const skillEntries = bundle.skills.cards.flatMap<NamingEntry>((card) =>
    card.sources.map((src) => ({
      name: card.name,
      scope: src.scope,
      domain: 'skill' as const,
      pluginKey: src.pluginKey,
    })),
  );
  issues.push(...findDuplicates(skillEntries, 'skill'));

  const mcpEntries = bundle.mcps.cards.flatMap<NamingEntry>((card) =>
    card.sources.map((src) => ({
      name: card.name,
      scope: src.scope,
      domain: 'mcp' as const,
      pluginKey: src.pluginKey,
    })),
  );
  issues.push(...findDuplicates(mcpEntries, 'mcp'));

  // Commands — every card is itself one source (no per-card sources[]). The
  // plugin namespace is already part of `slashName` (`/<plugin>:<name>`); the
  // plugin key still rides along so each issue names its own card — the same
  // plugin installed from two marketplaces is one namespace with two cards
  // (RU-10.2.1 v2 verify13 new-A).
  const commandEntries = bundle.commands.cards.map<NamingEntry>((card) => ({
    name: card.slashName,
    scope: card.scope,
    domain: 'command' as const,
    pluginKey: card.pluginKey,
  }));
  issues.push(...findDuplicates(commandEntries, 'command'));

  // Agents — similar to commands, but keyed by frontmatter name.
  const agentEntries = bundle.agents.cards.map<NamingEntry>((card) => ({
    name: card.name,
    scope: card.scope,
    domain: 'agent' as const,
    pluginKey: card.pluginKey,
  }));
  issues.push(...findDuplicates(agentEntries, 'agent'));

  // Hooks — name = `command || prompt body excerpt`. Hooks rarely share names
  // because the matcher + event grouping carries identity. We skip hook
  // duplicates from this rule (matcher invalidity has its own dedicated rule).

  return issues;
}

/**
 * Same-scope duplicates ONLY — the same name declared twice within one scope
 * (e.g. one plugin declaring the same MCP server in both its `.mcp.json` and
 * the `mcpServers` of its `plugin.json`), where one copy silently wins with no
 * visible signal.
 *
 * For the plugin scope, "one scope" means one plugin namespace: the engine
 * addresses plugin items as `<plugin>:<name>` (MCP: `plugin:<plugin>:<server>`),
 * so the same name from two different plugins is two distinct items and is
 * not flagged.
 *
 * The same name across DIFFERENT scopes is deliberately not an issue: scope
 * precedence (project > user > plugin) is Claude Code's designed
 * override/fallback mechanism — identical copies can be intentional
 * distribution (global for me everywhere, project for teammates), and the
 * active scope is already surfaced on the cards themselves (highlighted scope
 * badges, dimmed shadowed cards). 2026-07-12 owner decision.
 */
function findDuplicates(entries: NamingEntry[], domain: LintCardDomain): LintIssue[] {
  const issues: LintIssue[] = [];
  const groups = new Map<string, NamingEntry[]>();
  for (const e of entries) {
    const list = groups.get(e.name);
    if (list) list.push(e);
    else groups.set(e.name, [e]);
  }
  for (const [name, group] of groups) {
    if (group.length < 2) continue;
    const sameScope = new Map<string, NamingEntry[]>();
    for (const e of group) {
      const key =
        e.scope === 'plugin' && e.pluginKey !== undefined
          ? `plugin:${pluginNamespace(e.pluginKey)}`
          : e.scope;
      const list = sameScope.get(key);
      if (list) list.push(e);
      else sameScope.set(key, [e]);
    }
    for (const [, sg] of sameScope) {
      if (sg.length >= 2) {
        for (const dup of sg) {
          issues.push({
            ruleId: 'naming/duplicate-across-sources',
            severity: 'warn',
            cardScope: dup.scope,
            ...withPluginKey(dup.pluginKey),
            cardName: name,
            cardDomain: domain,
            location: { kind: 'path', path: ['name'] },
            messageI18nKey: 'harness.tools.lint.rule.namingDuplicate.message',
            messageI18nVars: { name, scope: dup.scope },
          });
        }
      }
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Rule 2 — hook/matcher-regex-invalid (error)
// ---------------------------------------------------------------------------

export function evaluateHookMatcherRegex(hooks: HarnessHookListResponse): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const event of Object.keys(hooks.cardsByEvent) as HarnessHookEvent[]) {
    const list = hooks.cardsByEvent[event];
    for (const card of list) {
      const m = card.matcher;
      if (m === undefined || m === '' || m === '*') continue;
      try {
        new RegExp(m);
      } catch (err) {
        issues.push({
          ruleId: 'hook/matcher-regex-invalid',
          severity: 'error',
          cardScope: card.scope,
          ...withPluginKey(card.pluginKey),
          cardName: hookCardName(card),
          cardDomain: 'hook',
          hookEvent: event,
          location: { kind: 'path', path: ['matcher'] },
          messageI18nKey: 'harness.tools.lint.rule.hookMatcherRegexInvalid.message',
          messageI18nVars: { matcher: m, reason: (err as Error).message },
        });
      }
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Rule 3 — parse/yaml-json-error (error) — surfaces malformed[] from each domain
// ---------------------------------------------------------------------------

export function evaluateParseErrors(bundle: DomainBundle): LintIssue[] {
  const issues: LintIssue[] = [];

  for (const m of bundle.skills.malformed) {
    issues.push({
      ruleId: 'parse/yaml-json-error',
      severity: 'error',
      cardScope: m.scope,
      ...withPluginKey(m.pluginKey),
      cardName: malformedCardName(m.absoluteRoot),
      cardDomain: 'skill',
      location: { kind: 'line', line: 1 },
      messageI18nKey: 'harness.tools.lint.rule.parseYamlJsonError.message',
      messageI18nVars: { reason: m.reason },
    });
  }
  for (const m of bundle.mcps.malformed) {
    issues.push({
      ruleId: 'parse/yaml-json-error',
      severity: 'error',
      cardScope: m.scope,
      ...withPluginKey(m.pluginKey),
      cardName: m.serverName,
      cardDomain: 'mcp',
      location: { kind: 'line', line: 1 },
      messageI18nKey: 'harness.tools.lint.rule.parseYamlJsonError.message',
      messageI18nVars: { reason: m.reason },
    });
  }
  for (const m of bundle.hooks.malformed) {
    // A hook record names a whole settings file, never a card: the issue carries
    // that file so each row opens its own, and shows the file's name the way the
    // other domains show theirs. A folder in the file's place has nothing to open
    // or fix — the issue says so instead of carrying the server's English reason
    // (RU-11.3 v2 verify21 신규-A).
    issues.push({
      ruleId: 'parse/yaml-json-error',
      severity: 'error',
      cardScope: m.scope,
      ...withPluginKey(m.pluginKey),
      cardName: malformedCardName(m.absoluteFile),
      cardDomain: 'hook',
      hookEvent: m.event,
      file: m.absoluteFile,
      location: { kind: 'line', line: 1 },
      ...(m.notAFile
        ? {
            notAFile: true,
            messageI18nKey: 'harness.tools.lint.rule.parseYamlJsonError.notAFile',
          }
        : {
            messageI18nKey: 'harness.tools.lint.rule.parseYamlJsonError.message',
            messageI18nVars: { reason: m.reason },
          }),
    });
  }
  for (const m of bundle.commands.malformed) {
    issues.push({
      ruleId: 'parse/yaml-json-error',
      severity: 'error',
      cardScope: m.scope,
      ...withPluginKey(m.pluginKey),
      cardName: malformedCardName(m.absoluteFile),
      cardDomain: 'command',
      location: { kind: 'line', line: 1 },
      messageI18nKey: 'harness.tools.lint.rule.parseYamlJsonError.message',
      messageI18nVars: { reason: m.reason },
    });
  }
  for (const m of bundle.agents.malformed) {
    issues.push({
      ruleId: 'parse/yaml-json-error',
      severity: 'error',
      cardScope: m.scope,
      ...withPluginKey(m.pluginKey),
      cardName: malformedCardName(m.absoluteFile),
      cardDomain: 'agent',
      location: { kind: 'line', line: 1 },
      messageI18nKey: 'harness.tools.lint.rule.parseYamlJsonError.message',
      messageI18nVars: { reason: m.reason, detail: m.detail ?? '' },
    });
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Rule 4 — mcp/command-not-on-path (warn, opt-in)
// ---------------------------------------------------------------------------

/**
 * Async PATH lookups, each distinct command resolved once and all of them in
 * parallel — the synchronous `where`/`which` per card stalled the whole
 * server for the length of the lint (RU-10.2.1 #15).
 */
export async function evaluateMcpCommandOnPath(mcps: HarnessMcpListResponse): Promise<LintIssue[]> {
  const targets: Array<{ card: HarnessMcpCard; scope: LintIssue['cardScope']; pluginKey?: string; cmd: string }> = [];
  for (const card of mcps.cards) {
    const active = card.sources.find((s) => s.scope === card.activeScope);
    if (!active) continue;
    const cfg = active.config;
    const type = cfg.type ?? 'stdio';
    if (type !== 'stdio') continue;
    const cmd = cfg.command;
    if (!cmd) continue;
    targets.push({ card, scope: active.scope, pluginKey: active.pluginKey, cmd });
  }
  const lookups = new Map<string, Promise<serverPathResolver.ResolveCommandResult>>();
  for (const { cmd } of targets) {
    if (!lookups.has(cmd)) lookups.set(cmd, serverPathResolver.resolveCommandOnServerPathAsync(cmd));
  }
  const issues: LintIssue[] = [];
  for (const { card, scope, pluginKey, cmd } of targets) {
    const result = await lookups.get(cmd)!;
    if (result.resolved) continue;
    issues.push({
      ruleId: 'mcp/command-not-on-path',
      severity: 'warn',
      cardScope: scope,
      ...withPluginKey(pluginKey),
      cardName: card.name,
      cardDomain: 'mcp',
      location: { kind: 'path', path: ['mcpServers', card.name, 'command'] },
      messageI18nKey: 'harness.tools.lint.rule.mcpCommandNotOnPath.message',
      messageI18nVars: { name: card.name, command: cmd },
    });
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Rule 5 — mcp/url-invalid (error)
// ---------------------------------------------------------------------------

export function evaluateMcpUrl(mcps: HarnessMcpListResponse): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const card of mcps.cards) {
    const active = card.sources.find((s) => s.scope === card.activeScope);
    if (!active) continue;
    const type = active.config.type;
    if (type !== 'sse' && type !== 'http' && type !== 'ws') continue;
    const url = active.config.url;
    if (!url) {
      issues.push({
        ruleId: 'mcp/url-invalid',
        severity: 'error',
        cardScope: active.scope,
        ...withPluginKey(active.pluginKey),
        cardName: card.name,
        cardDomain: 'mcp',
        location: { kind: 'path', path: ['mcpServers', card.name, 'url'] },
        messageI18nKey: 'harness.tools.lint.rule.mcpUrlInvalid.message',
        messageI18nVars: { name: card.name, reason: 'missing' },
      });
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      issues.push({
        ruleId: 'mcp/url-invalid',
        severity: 'error',
        cardScope: active.scope,
        ...withPluginKey(active.pluginKey),
        cardName: card.name,
        cardDomain: 'mcp',
        location: { kind: 'path', path: ['mcpServers', card.name, 'url'] },
        messageI18nKey: 'harness.tools.lint.rule.mcpUrlInvalid.message',
        messageI18nVars: { name: card.name, reason: 'unparseable', url },
      });
      continue;
    }
    if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) {
      issues.push({
        ruleId: 'mcp/url-invalid',
        severity: 'error',
        cardScope: active.scope,
        ...withPluginKey(active.pluginKey),
        cardName: card.name,
        cardDomain: 'mcp',
        location: { kind: 'path', path: ['mcpServers', card.name, 'url'] },
        messageI18nKey: 'harness.tools.lint.rule.mcpUrlInvalid.message',
        messageI18nVars: { name: card.name, reason: 'protocol', protocol: parsed.protocol },
      });
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Rule 6 — agent/tools-non-standard (warn)
// ---------------------------------------------------------------------------

export function evaluateAgentToolsStandard(agents: HarnessAgentListResponse): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const card of agents.cards) {
    if (card.toolsState !== 'populated') continue;
    for (let i = 0; i < card.tools.length; i++) {
      const tool = card.tools[i];
      if (STANDARD_AGENT_TOOLS.has(tool)) continue;
      issues.push({
        ruleId: 'agent/tools-non-standard',
        severity: 'warn',
        cardScope: card.scope,
        ...withPluginKey(card.pluginKey),
        cardName: card.name,
        cardDomain: 'agent',
        location: { kind: 'path', path: ['tools', String(i)] },
        messageI18nKey: 'harness.tools.lint.rule.agentToolsNonStandard.message',
        messageI18nVars: { tool, agent: card.name },
      });
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Rule 7 — hook/env-var-undefined (warn)
// ---------------------------------------------------------------------------

const ENV_VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function evaluateHookEnvVars(hooks: HarnessHookListResponse): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const event of Object.keys(hooks.cardsByEvent) as HarnessHookEvent[]) {
    const list = hooks.cardsByEvent[event];
    for (const card of list) {
      const body = card.config.command ?? card.config.prompt ?? '';
      if (!body.includes('${')) continue;
      const seen = new Set<string>();
      let m: RegExpExecArray | null;
      ENV_VAR_RE.lastIndex = 0;
      while ((m = ENV_VAR_RE.exec(body)) !== null) {
        const varName = m[1];
        if (seen.has(varName)) continue;
        seen.add(varName);
        if (STANDARD_ENV_VARS.has(varName)) continue;
        if (process.env[varName] !== undefined) continue;
        issues.push({
          ruleId: 'hook/env-var-undefined',
          severity: 'warn',
          cardScope: card.scope,
          ...withPluginKey(card.pluginKey),
          cardName: hookCardName(card),
          cardDomain: 'hook',
          hookEvent: event,
          location: {
            kind: 'path',
            path: [card.config.type === 'prompt' ? 'prompt' : 'command'],
          },
          messageI18nKey: 'harness.tools.lint.rule.hookEnvVarUndefined.message',
          messageI18nVars: { variable: varName, hook: hookCardName(card) },
        });
      }
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The plugin identity of an issue's item — set for plugin-scope items only, so
 * the screen can tell apart same-name cards of different plugins
 * (RU-10.2.1 v2 #20). Absent otherwise, keeping non-plugin issues unchanged.
 */
function withPluginKey(pluginKey: string | undefined): { pluginKey?: string } {
  return pluginKey === undefined ? {} : { pluginKey };
}

function hookCardName(card: HarnessHookCard): string {
  if (card.config.type === 'command') {
    const cmd = card.config.command ?? '';
    return cmd.length > 80 ? `${cmd.slice(0, 77)}…` : cmd;
  }
  const prompt = card.config.prompt ?? '';
  return prompt.length > 80 ? `${prompt.slice(0, 77)}…` : prompt;
}

function malformedCardName(absolutePath: string): string {
  // Skills/commands/agents — surface the leaf segment so the issue list isn't
  // dominated by absolute paths. Skills pass their directory root (leaf =
  // skill name); commands/agents pass the .md file itself, so strip the
  // extension: LintIssue.cardName must follow the card-name contract
  // (name = file stem) that every panel lookup matches against.
  const segs = absolutePath.split(/[\\/]/);
  const leaf = segs[segs.length - 1] || absolutePath;
  return leaf.replace(/\.md$/i, '');
}

async function safeListCards<T>(load: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await load();
  } catch {
    return fallback;
  }
}

function emptySkillResponse(): HarnessSkillListResponse {
  return { cards: [], malformed: [] };
}
function emptyMcpResponse(): HarnessMcpListResponse {
  return {
    cards: [],
    malformed: [],
    userFileKind: null,
    disableStrategy: 'flag',
  };
}
function emptyHookResponse(): HarnessHookListResponse {
  return {
    cardsByEvent: {
      PreToolUse: [],
      PostToolUse: [],
      Stop: [],
      SubagentStop: [],
      SessionStart: [],
      SessionEnd: [],
      UserPromptSubmit: [],
      PreCompact: [],
      Notification: [],
    },
    malformed: [],
    promptTypeSupport: 'unknown',
    backupMtimeByScope: {},
  };
}
function emptyCommandResponse(): HarnessCommandListResponse {
  return { cards: [], malformed: [], paletteVisibleCount: 0 };
}
function emptyAgentResponse(): HarnessAgentListResponse {
  return { cards: [], malformed: [] };
}

// Re-export types needed by tests.
export type { HarnessAgentCard, HarnessCommandCard, HarnessHookCard, HarnessMcpCard, HarnessSkillCard };

export const harnessLintService = new HarnessLintService();

/**
 * Story 61.10: the lint route's whole read — the stored rule toggles merged on the defaults,
 * then the evaluation — shared by GET /api/harness/lint and the Hammoc MCP lint tool.
 */
export async function evaluateHarnessLint(req: { scope: 'user' | 'project'; projectSlug?: string }): Promise<HarnessLintResponse> {
  const prefs = await preferencesService.readPreferences();
  const rulePreferences = resolveRulePreferences(prefs.harnessLintRules);
  return harnessLintService.evaluate({ scope: req.scope, projectSlug: req.projectSlug, rulePreferences });
}

/**
 * Story 61.10: the value a rule toggle saves — the effective toggles with the changed rules on
 * top (the screen's `harnessLintStore.toggleRule` merge), so every rule is stored explicitly.
 */
export function mergeLintRulePreferences(
  stored: Partial<Record<LintRuleId, boolean>> | undefined,
  changes: Partial<Record<LintRuleId, boolean>>,
): Record<LintRuleId, boolean> {
  return { ...resolveRulePreferences(stored), ...changes } as Record<LintRuleId, boolean>;
}
