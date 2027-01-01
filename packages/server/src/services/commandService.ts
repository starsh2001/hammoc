/**
 * Command Service
 * Scans .bmad-core directory for agent and task commands
 * [Source: Story 5.1 - Task 1]
 */

import path from 'path';
import fs from 'fs/promises';
import yaml from 'js-yaml';
import type { SlashCommand, StarCommand, CommandsResponse } from '@hammoc/shared';
import type { SlashCommand as EngineSlashCommand } from '@anthropic-ai/claude-agent-sdk';
import { projectService } from './projectService.js';
import { lookupEngineCommands } from './chatService.js';
import { splitFrontmatterAndBody } from './utils/applyYamlFrontmatterPatch.js';
import { commandSlashName } from '../utils/commandSlashName.js';
import { claudeConfigDir } from '../utils/claudeConfigDir.js';

interface CoreConfig {
  slashPrefix?: string;
}

interface AgentYaml {
  agent?: {
    name?: string;
    id?: string;
    title?: string;
    icon?: string;
  };
  commands?: Array<Record<string, string>> | Record<string, string>;
}

interface InstalledPluginEntry {
  installPath?: string;
}

interface InstalledPluginsFile {
  plugins?: Record<string, InstalledPluginEntry[] | InstalledPluginEntry>;
}

/**
 * Fallback seed for the built-in category.
 *
 * The old comment here claimed built-ins "do NOT work through the SDK conversation
 * API". Story BS-19 measured otherwise (sdk-upstream-issues §25(b)): built-in SKILLS
 * (/security-review, /simplify, …) run fine over the conversation path, and the
 * direct-dispatch ones answer too — the old claim only ever held for the CLI's
 * screen-only commands. The engine roster (see `composeWithRoster`) is what supplies
 * built-ins now.
 *
 * This constant SURVIVES anyway, because it is the only source of built-ins on the
 * roster-lookup-FAILURE path, and its single element backs a real favorites chip.
 * Removing it is invisible while the lookup works (the roster puts /compact back)
 * and silently deletes that chip the moment the lookup fails.
 */
const BUILTIN_COMMANDS: SlashCommand[] = [
  { command: '/compact', name: 'compact', description: 'Compact conversation context', category: 'builtin' },
];

/**
 * Story BS-19 (AC3) — commands kept in the list but NOT offered in the palette.
 * TWO BRANCHES; the branch is part of the rule, because half the list does not fit
 * the other half's justification and a reader who only sees one will re-litigate it.
 *
 *   ① Hammoc's own UI already manages this — offering it again in the palette
 *      creates a second control path for the same state.
 *   ② Nothing comes back on the conversation path — CLI-screen-only or harness
 *      internals, so pressing it gives the user nothing.
 *
 * NOT here on purpose: `debug`. Its roster description is "Enable debug logging for
 * this session and help diagnose issues" — that is the ENGINE session's logging,
 * while Hammoc's debug settings drive Hammoc's own logging layer. The control paths
 * do not overlap, so branch ① does not apply and it stays visible.
 */
const HIDDEN_FROM_PALETTE = new Set<string>([
  // ① Hammoc UI owns these
  'model',
  'effort',
  'config', // aliases: settings
  'clear', // aliases: reset, new
  'rename', // aliases: name
  'mcp',
  'agents',
  'usage', // aliases: cost, stats
  'context',
  'compact',
  // Deferred and repeated runs belong to Hammoc's prompt schedule and script runner.
  // The engine scheduler `loop` drives is not handed to Hammoc sessions at all
  // (chatService ENGINE_SCHEDULER_TOOLS), yet the roster still lists `loop` with
  // those tools removed (sdk-upstream-issues §36), so it has to be hidden here.
  'loop',
  // ② nothing comes back on the conversation path
  'color',
  'heapdump',
  '__remote-workflow',
  'workflow-launch-exec',
  // `import` is a setup wizard for importing another AI coding agent's config —
  // in a chat turn it either returns nothing or silently rewrites settings.
  // Judged from its contract, NOT probed: it is direct-dispatch, so probing it
  // would BE the config change.
  'import',
  // `/fast [on|off]` — measured 2026-08-12 in an isolated CLAUDE_CONFIG_DIR: no
  // UserPromptExpansion, turns=0, and the body that comes back is
  // "Fast mode unavailable: Fast mode is not available in the Agent SDK".
  // Direct dispatch, and the feature does not exist on this path at all.
  'fast',
]);

/** Command name with the leading slash stripped — the form the hidden list uses. */
function bareCommandName(command: string): string {
  return command.startsWith('/') ? command.slice(1) : command;
}

/**
 * The fallback matching key for de-dup (AC4) and display-metadata inheritance (AC1)
 * when no exact spelling matches (see composeWithRoster).
 * Strips the leading slash and ONE leading `<prefix>:` segment, which is the whole
 * rule — aliases are deliberately NOT part of it: neither measured duplicate
 * (`frontend-design` ↔ `frontend-design:frontend-design`,
 * `create-board-issue` ↔ `hammoc:create-board-issue`) is joined by an alias, and
 * adding that axis would only widen what can be wrongly merged.
 */
function normalizePaletteName(command: string): string {
  const bare = bareCommandName(command);
  const colon = bare.indexOf(':');
  return colon === -1 ? bare : bare.slice(colon + 1);
}

/**
 * Merge the engine roster with the disk scan (AC1).
 *
 * The ROSTER decides what exists — it knows what is actually runnable right now
 * (built-ins included, skills the user switched off excluded). The DISK decides how
 * it looks — the roster carries no category / icon / scope, so without it the
 * palette loses its AGENTS/TASKS grouping, the BMad agent emoji, and the favorites
 * chips' global-vs-project colouring.
 */
function composeWithRoster(roster: EngineSlashCommand[], disk: SlashCommand[]): SlashCommand[] {
  const byCommand = new Map<string, SlashCommand>();
  const byName = new Map<string, SlashCommand[]>();
  for (const entry of disk) {
    if (!byCommand.has(entry.command)) byCommand.set(entry.command, entry);
    const key = normalizePaletteName(entry.command);
    byName.set(key, [...(byName.get(key) ?? []), entry]);
  }
  const bareRosterNames = new Set(roster.map((item) => item.name).filter((name) => !name.includes(':')));

  // Which disk entry a roster name is, and the identity it de-dups under. The
  // prefix-stripped key alone folds DIFFERENT commands together — a project
  // `/deploy` and a plugin `ops:deploy`, or two plugins' `review-pr` — so it is
  // only the fallback (RU-03.3 v2 #16):
  // 1. an exact disk spelling is that entry;
  // 2. otherwise the one disk entry under the stripped key (the measured
  //    duplicates: `frontend-design:frontend-design` → `/frontend-design`);
  // 3. otherwise a prefixed name folds onto its bare twin only when the roster
  //    lists that bare name too (`hammoc:create-board-issue` ↔ `create-board-issue`).
  const resolve = (name: string): { disked?: SlashCommand; identity: string } => {
    const exact = byCommand.get(`/${name}`);
    if (exact) return { disked: exact, identity: exact.command };
    const key = normalizePaletteName(name);
    const candidates = byName.get(key) ?? [];
    if (candidates.length === 1) return { disked: candidates[0], identity: candidates[0].command };
    if (candidates.length === 0 && name.includes(':') && bareRosterNames.has(key)) return { identity: `/${key}` };
    return { identity: `/${name}` };
  };

  const out: SlashCommand[] = [];
  const seen = new Set<string>();
  for (const item of roster) {
    const { disked, identity } = resolve(item.name);
    if (seen.has(identity)) continue;
    seen.add(identity);

    // Fields the roster contributes either way. `argumentHint` is a REQUIRED string
    // on the engine side so most commands arrive with ""; `aliases` is the mirror
    // image and is absent entirely when there are none.
    const fromRoster = {
      ...(item.argumentHint ? { argumentHint: item.argumentHint } : {}),
      ...(item.aliases?.length ? { aliases: item.aliases } : {}),
    };

    if (disked) {
      // Merged: the disk entry is taken WHOLE. Its command spelling wins (favorites
      // are stored under it), its display name wins (that string is what a favorites
      // chip prints), and its description wins — roster descriptions of plugin
      // commands carry an "(plugin) " prefix baked into the text, which reads wrong
      // under the unprefixed name.
      //
      // The roster-only defaults below must NOT leak in here. A BMad agent command
      // is `/BMad:agents:dev` — colon-shaped but not a plugin — so defaulting its
      // absent `scope` to 'plugin' would move every BMad favorite from the project
      // colour group to the global one.
      out.push({ ...disked, ...fromRoster, description: disked.description ?? item.description });
    } else {
      out.push({
        // The roster hands us names WITHOUT a leading slash; the disk side always
        // builds them WITH one. This is the value the composer types when the user
        // picks the entry, so an unslashed one is sent as PLAIN TEXT, not a command.
        command: `/${item.name}`,
        name: item.name,
        description: item.description,
        // Both are required fields, and nothing on disk can supply them here.
        category: 'builtin',
        ...(item.name.includes(':') ? { scope: 'plugin' as const } : {}),
        ...fromRoster,
      });
    }
  }
  return out;
}

/**
 * What the engine roster is built from (SR-C v2 #11): the commands and skills on disk and the
 * settings files that switch skills and plugins on and off. The roster cache is reused only
 * while these are unchanged — whoever made the change (a workbench panel, another
 * conversation's MCP tool, a hand edit).
 */
async function rosterInputs(projectPath: string, disk: SlashCommand[]): Promise<string> {
  const settingsFiles = [
    path.join(claudeConfigDir(), 'settings.json'),
    path.join(projectPath, '.claude', 'settings.json'),
    path.join(projectPath, '.claude', 'settings.local.json'),
  ];
  const mtimes = await Promise.all(settingsFiles.map(async (file) => {
    try {
      return (await fs.stat(file)).mtimeMs;
    } catch {
      return 0; // absent
    }
  }));
  return JSON.stringify([disk.map((c) => c.command).sort(), mtimes]);
}

/** Stamp the display-exclusion flag (AC3). A flag, never a removal — see the type. */
function markHidden(commands: SlashCommand[]): SlashCommand[] {
  return commands.map((c) =>
    HIDDEN_FROM_PALETTE.has(bareCommandName(c.command)) ? { ...c, hiddenFromPalette: true } : c,
  );
}

/**
 * A frontmatter block with each top-level plain value that holds `: ` wrapped in
 * double quotes, or null when there is no such value. Strict YAML reads that
 * `: ` as a nested key and refuses the whole block (`description: Two modes: …`);
 * Claude Code then reads every such line's whole rest as the value — a ` #` in it
 * included, other keys such as `user-invocable` kept (measured on SDK 0.3.357) —
 * and the palette lists what the engine loads.
 */
function quoteColonValues(block: string): string | null {
  let changed = false;
  const lines = block.split('\n').map((line) => {
    const m = /^([A-Za-z_][\w-]*):[ \t]+(.*?)(\r?)$/.exec(line);
    if (!m || !m[2].includes(': ') || /^["'|>[{&*!]/.test(m[2])) return line;
    changed = true;
    return `${m[1]}: ${JSON.stringify(m[2])}${m[3]}`;
  });
  return changed ? lines.join('\n') : null;
}

class CommandService {
  /**
   * Resolve projectSlug to the project's original path.
   * Returns null if project not found.
   */
  private async resolveProjectPath(projectSlug: string): Promise<string | null> {
    const projects = await projectService.scanProjects();
    const project = projects.find((p) => p.projectSlug === projectSlug);
    return project?.originalPath ?? null;
  }

  /**
   * Resolve projectSlug to bmadCorePath.
   * Returns null if project not found or .bmad-core is not a directory.
   */
  private async resolveBmadCorePath(projectSlug: string): Promise<string | null> {
    const projectPath = await this.resolveProjectPath(projectSlug);
    if (!projectPath) return null;

    const bmadCorePath = path.join(projectPath, '.bmad-core');
    try {
      const stat = await fs.stat(bmadCorePath);
      if (!stat.isDirectory()) return null;
    } catch {
      return null;
    }
    return bmadCorePath;
  }

  /**
   * Story BS-19 — the ONE place the palette list is assembled. Both public methods
   * below delegate here, because only one of them has a production caller and a
   * second copy of this logic would drift without any test noticing.
   *
   * Order matters: the disk scan runs UNCONDITIONALLY and the roster lookup only
   * ever narrows/decorates it. That is what makes "the palette never gets worse
   * than today" structural rather than a promise — if the engine cannot answer,
   * what comes back is exactly the pre-BS-19 list.
   *
   * Returns the command ARRAY plus the disk facts the star-command / warning
   * assembly needs — it deliberately does NOT build the response object, since
   * those two fields have nothing to do with the roster.
   */
  private async buildPalette(projectSlug: string): Promise<{
    projectPath: string | null;
    bmadCorePath: string | null;
    slashPrefix: string;
    agents: SlashCommand[];
    commands: SlashCommand[];
  }> {
    const projectPath = await this.resolveProjectPath(projectSlug);
    if (!projectPath) {
      return {
        projectPath: null,
        bmadCorePath: null,
        slashPrefix: 'BMad',
        agents: [],
        commands: markHidden([...BUILTIN_COMMANDS]),
      };
    }

    const bmadCorePath = await this.resolveBmadCorePath(projectSlug);
    // Skills and `.claude/commands/**` (user-global + project + plugin) are not
    // BMad-specific — scan them for every project. Gating the command scan behind
    // the BMad check previously dropped user-global commands from non-BMad projects.
    const [skills, claudeCommands] = await Promise.all([
      this.scanClaudeSkills(projectPath),
      this.scanClaudeCommands(projectPath),
    ]);

    let slashPrefix = 'BMad';
    let agents: SlashCommand[] = [];
    let tasks: SlashCommand[] = [];
    if (bmadCorePath) {
      slashPrefix = await this.getSlashPrefix(bmadCorePath);
      [agents, tasks] = await Promise.all([
        this.scanAgents(bmadCorePath, slashPrefix),
        this.scanTasks(bmadCorePath, slashPrefix),
      ]);
    }

    // De-dup the slash-command results against BMad agents/tasks. BMad
    // already exposes /<prefix>:agents:<id> and /<prefix>:tasks:<name>
    // commands with rich metadata (title, icon); the mirror .md file under
    // .claude/commands/<prefix>/{agents,tasks}/<id>.md must not appear twice
    // in the chat palette.
    const existingNames = new Set([...agents, ...tasks].map((c) => c.command));
    const filteredClaudeCommands = claudeCommands.filter((c) => !existingNames.has(c.command));
    // One entry per command string. Project and global skill / command scans each
    // list a same-named entry of their own, and with no roster this list IS the
    // palette — a second `/foo` row is a duplicate React key and a star toggle that
    // lights both rows (RU-03.3 v2 #17). First wins: project before global before
    // plugin, the same precedence the roster merge gives the disk side.
    const seenCommands = new Set<string>();
    const disk = [...BUILTIN_COMMANDS, ...agents, ...tasks, ...skills, ...filteredClaudeCommands].filter((c) => {
      if (seenCommands.has(c.command)) return false;
      seenCommands.add(c.command);
      return true;
    });

    const roster = await lookupEngineCommands(projectPath, await rosterInputs(projectPath, disk));
    // An EMPTY roster counts as no roster. The lookup already folds that case into
    // `null`, but the palette is what actually empties, so the condition belongs
    // here too rather than resting on a contract between two modules.
    const commands = markHidden(roster && roster.length > 0 ? composeWithRoster(roster, disk) : disk);

    return { projectPath, bmadCorePath, slashPrefix, agents, commands };
  }

  /**
   * Get slash commands for a project
   * @param projectSlug Project slug from URL
   * @returns Array of SlashCommand
   */
  async getCommands(projectSlug: string): Promise<SlashCommand[]> {
    const { commands } = await this.buildPalette(projectSlug);
    return commands;
  }

  /**
   * Get commands with star commands for a project
   * [Source: Story 9.8 - Task 2]
   */
  async getCommandsWithStarCommands(projectSlug: string): Promise<CommandsResponse> {
    const { projectPath, bmadCorePath, slashPrefix, agents, commands } =
      await this.buildPalette(projectSlug);

    // These two ride alongside the command array and have nothing to do with the
    // roster: the BMad `*` menu that opens after picking an agent, and the toast
    // that warns `.claude/commands/` is missing. Every guard in this story looks at
    // the command ARRAY, so dropping them here would be invisible to all of them.
    if (!projectPath || !bmadCorePath) {
      return { commands, starCommands: {} };
    }

    const [starCommands, warnings] = await Promise.all([
      this.scanStarCommands(bmadCorePath),
      this.checkClaudeCommandsDir(projectPath, agents, slashPrefix),
    ]);

    return {
      commands,
      starCommands,
      ...(warnings.length > 0 && { warnings }),
    };
  }

  /**
   * Read slashPrefix from core-config.yaml
   */
  async getSlashPrefix(bmadCorePath: string): Promise<string> {
    const configPath = path.join(bmadCorePath, 'core-config.yaml');
    try {
      const content = await fs.readFile(configPath, 'utf-8');
      const config = yaml.load(content) as CoreConfig;
      return config?.slashPrefix || 'BMad';
    } catch {
      return 'BMad';
    }
  }

  /**
   * Scan .bmad-core/agents/ directory for agent commands
   */
  async scanAgents(bmadCorePath: string, slashPrefix: string): Promise<SlashCommand[]> {
    const agentsDir = path.join(bmadCorePath, 'agents');
    const commands: SlashCommand[] = [];

    let files: string[];
    try {
      files = await fs.readdir(agentsDir);
    } catch {
      return [];
    }

    for (const file of files) {
      if (!file.endsWith('.md')) continue;

      try {
        const filePath = path.join(agentsDir, file);
        const content = await fs.readFile(filePath, 'utf-8');
        const agentData = this.parseAgentYaml(content);

        if (agentData?.agent?.id) {
          commands.push({
            command: `/${slashPrefix}:agents:${agentData.agent.id}`,
            name: agentData.agent.id.toUpperCase(),
            description: agentData.agent.title,
            category: 'agent',
            icon: agentData.agent.icon,
          });
        }
      } catch {
        // Skip files that fail to parse
        continue;
      }
    }

    return commands;
  }

  /**
   * Scan .bmad-core/tasks/ directory for task commands
   */
  async scanTasks(bmadCorePath: string, slashPrefix: string): Promise<SlashCommand[]> {
    const tasksDir = path.join(bmadCorePath, 'tasks');
    const commands: SlashCommand[] = [];

    let files: string[];
    try {
      files = await fs.readdir(tasksDir);
    } catch {
      return [];
    }

    for (const file of files) {
      if (!file.endsWith('.md')) continue;

      const taskName = file.replace(/\.md$/, '');
      commands.push({
        command: `/${slashPrefix}:tasks:${taskName}`,
        name: taskName,
        description: `${taskName} task`,
        category: 'task',
      });
    }

    return commands;
  }

  /**
   * Parse star commands from agent YAML commands section
   * [Source: Story 9.8 - Task 2]
   */
  parseStarCommands(agentId: string, agentYaml: AgentYaml): StarCommand[] {
    if (!agentYaml.commands) return [];

    // Normalize: plain object format (e.g., bmad-orchestrator) → array of single-key objects
    const commandsList = Array.isArray(agentYaml.commands)
      ? agentYaml.commands
      : Object.entries(agentYaml.commands).map(([k, v]) => ({ [k]: v }));

    if (commandsList.length === 0) return [];

    return commandsList
      .map((item) => {
        const entries = Object.entries(item);
        if (entries.length === 0) return null;
        const [command, description] = entries[0];
        // Non-string descriptions (e.g., nested workflow objects) → include with fallback description
        return { agentId, command, description: typeof description === 'string' ? description : 'Complex workflow command' };
      })
      .filter((cmd): cmd is StarCommand => cmd !== null);
  }

  /**
   * Scan agents directory for star commands
   * [Source: Story 9.8 - Task 2]
   */
  async scanStarCommands(bmadCorePath: string): Promise<Record<string, StarCommand[]>> {
    const agentsDir = path.join(bmadCorePath, 'agents');
    const result: Record<string, StarCommand[]> = {};

    let files: string[];
    try {
      files = await fs.readdir(agentsDir);
    } catch {
      return {};
    }

    for (const file of files) {
      if (!file.endsWith('.md')) continue;

      try {
        const filePath = path.join(agentsDir, file);
        const content = await fs.readFile(filePath, 'utf-8');
        const agentData = this.parseAgentYaml(content);

        if (!agentData?.agent?.id) continue;

        const starCommands = this.parseStarCommands(agentData.agent.id, agentData);
        if (starCommands.length > 0) {
          result[agentData.agent.id] = starCommands;
        }
      } catch {
        continue;
      }
    }

    return result;
  }

  /**
   * Scan .claude/skills/ directory for Claude Code skills.
   * Each skill is a subdirectory containing a SKILL.md with YAML frontmatter.
   * Scans both project-level and global (~/.claude/skills/) directories.
   */
  async scanClaudeSkills(projectPath: string): Promise<SlashCommand[]> {
    const [projectSkills, globalSkills] = await Promise.all([
      this.scanSkillsDir(path.join(projectPath, '.claude', 'skills'), 'project'),
      this.scanSkillsDir(path.join(claudeConfigDir(), 'skills'), 'global'),
    ]);
    return [...projectSkills, ...globalSkills];
  }

  /**
   * Scan a single skills directory and tag each result with the given scope.
   */
  private async scanSkillsDir(skillsDir: string, scope: 'project' | 'global'): Promise<SlashCommand[]> {
    const commands: SlashCommand[] = [];

    let entries: string[];
    try {
      entries = await fs.readdir(skillsDir);
    } catch {
      return [];
    }

    for (const entry of entries) {
      const skillMdPath = path.join(skillsDir, entry, 'SKILL.md');
      try {
        const stat = await fs.stat(path.join(skillsDir, entry));
        if (!stat.isDirectory()) continue;

        const content = await fs.readFile(skillMdPath, 'utf-8');
        const frontmatter = this.parseSkillFrontmatter(content);

        const skillName = typeof frontmatter?.name === 'string' ? frontmatter.name : entry;
        // Skip skills hidden from user invocation
        if (frontmatter?.['user-invocable'] === false) continue;

        const description = typeof frontmatter?.description === 'string'
          ? frontmatter.description
          : `${skillName} skill`;

        commands.push({
          command: `/${skillName}`,
          name: skillName,
          description,
          category: 'skill',
          scope,
        });
      } catch {
        continue;
      }
    }

    return commands;
  }

  /**
   * Story 28.5: Scan `.claude/commands/**\/*.md` from project / global / installed
   * plugin sources and return a unified SlashCommand[] list. Nested directory
   * paths are converted to the colon-separated slash form Claude Code's SDK
   * already recognizes (e.g. `commands/A/B/foo.md` → `/A:B:foo`).
   * A plugin's commands carry the plugin name in front, as the engine invokes
   * them (`<plugin>/commands/foo.md` → `/<plugin>:foo`).
   */
  async scanClaudeCommands(projectPath: string): Promise<SlashCommand[]> {
    const projectRoot = path.join(projectPath, '.claude', 'commands');
    const userRoot = path.join(claudeConfigDir(), 'commands');

    const [projectCommands, userCommands, pluginCommands] = await Promise.all([
      this.scanCommandsDir(projectRoot, 'project'),
      this.scanCommandsDir(userRoot, 'global'),
      this.scanPluginCommands(),
    ]);

    return [...projectCommands, ...userCommands, ...pluginCommands];
  }

  private async scanCommandsDir(
    dir: string,
    scope: 'project' | 'global' | 'plugin',
    plugin?: { installRoot: string; key: string },
  ): Promise<SlashCommand[]> {
    let stat;
    try {
      stat = await fs.stat(dir);
    } catch {
      return [];
    }
    if (!stat.isDirectory()) return [];

    const files = await this.walkMd(dir);
    const out: SlashCommand[] = [];
    for (const abs of files) {
      // Plugin containment guard.
      if (plugin) {
        const resolvedAbs = path.resolve(abs);
        const resolvedRoot = path.resolve(plugin.installRoot);
        if (
          resolvedAbs !== resolvedRoot &&
          !resolvedAbs.startsWith(resolvedRoot + path.sep)
        ) {
          continue;
        }
      }
      const relPosix = path.relative(dir, abs).replace(/\\/g, '/');
      const noExt = relPosix.replace(/\.md$/i, '');
      // A plugin's commands are invoked as `<plugin>:<command>` — the spelling the
      // engine roster lists them under. Without the prefix a plugin `deploy.md` is
      // indistinguishable from a project `/deploy` (or another plugin's), and the
      // roster merge cannot tell which disk entry a roster name is (RU-03.3 v2 #16).
      // The harness workbench names its cards by the same rule (RU-10.1.1 v2 verify20 신규-A).
      const slashName = commandSlashName(relPosix, plugin?.key);
      let description: string | undefined;
      try {
        const content = await fs.readFile(abs, 'utf-8');
        const fm = this.parseSkillFrontmatter(content);
        if (fm && typeof fm.description === 'string') {
          description = fm.description;
        }
      } catch {
        // ignore — surface the command without description
      }
      out.push({
        command: slashName,
        name: noExt.split('/').pop() ?? noExt,
        description: description ?? `${slashName} command`,
        category: 'command',
        scope,
      });
    }
    return out;
  }

  private async walkMd(root: string, depth = 0): Promise<string[]> {
    if (depth > 32) return [];
    let entries;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }
    const promises = entries.map(async (entry) => {
      const abs = path.join(root, entry.name);
      if (entry.isDirectory()) {
        return this.walkMd(abs, depth + 1);
      }
      if (entry.isFile() && entry.name.endsWith('.md')) {
        return [abs];
      }
      return [];
    });
    const nested = await Promise.all(promises);
    return nested.flat();
  }

  private async scanPluginCommands(): Promise<SlashCommand[]> {
    let installedFile;
    try {
      installedFile = await fs.readFile(
        path.join(claudeConfigDir(), 'plugins', 'installed_plugins.json'),
        'utf-8',
      );
    } catch {
      return [];
    }
    let parsed: InstalledPluginsFile;
    try {
      parsed = JSON.parse(installedFile) as InstalledPluginsFile;
    } catch {
      return [];
    }
    const plugins = parsed.plugins ?? {};
    const tasks: Promise<SlashCommand[]>[] = [];
    for (const [key, value] of Object.entries(plugins)) {
      // The catalog key is `<plugin>@<marketplace>`; the plugin part is the
      // namespace its commands are invoked under (commandSlashName).
      const entries = Array.isArray(value) ? value : [value];
      for (const entry of entries) {
        if (!entry?.installPath) continue;
        const dir = path.join(entry.installPath, 'commands');
        tasks.push(this.scanCommandsDir(dir, 'plugin', { installRoot: entry.installPath, key }));
      }
    }
    const settled = await Promise.all(tasks);
    return settled.flat();
  }

  /**
   * Parse YAML frontmatter from SKILL.md / command file content.
   * The block is found by the same BOM- and CRLF-aware splitter the harness
   * lists read these files with, so a file saved with a UTF-8 BOM still yields
   * its fields here (RU-03.3 v2 #32). A block strict YAML refuses is read again
   * the way Claude Code reads it (see `quoteColonValues`). An empty block, YAML
   * broken either way, or YAML that is not a mapping counts as no frontmatter.
   */
  parseSkillFrontmatter(content: string): Record<string, unknown> | null {
    const { frontmatterRaw } = splitFrontmatterAndBody(content);
    if (frontmatterRaw === null) return null;

    const load = (block: string): Record<string, unknown> | null => {
      const parsed = yaml.load(block);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    };
    try {
      return load(frontmatterRaw);
    } catch {
      const repaired = quoteColonValues(frontmatterRaw);
      if (repaired === null) return null;
      try {
        return load(repaired);
      } catch {
        return null;
      }
    }
  }

  /**
   * Check if .claude/commands/ directory exists for BMad agent slash commands.
   * The SDK resolves slash commands from .claude/commands/ — if the directory
   * is missing, commands shown in the palette will fail with "Unknown skill".
   */
  async checkClaudeCommandsDir(
    projectPath: string,
    agents: SlashCommand[],
    slashPrefix: string
  ): Promise<string[]> {
    if (agents.length === 0) return [];

    const commandsDir = path.join(projectPath, '.claude', 'commands', slashPrefix, 'agents');
    try {
      const stat = await fs.stat(commandsDir);
      if (stat.isDirectory()) return [];
    } catch {
      // Directory doesn't exist
    }

    return ['MISSING_CLAUDE_COMMANDS'];
  }

  /**
   * Parse YAML block from agent .md file
   * Extracts ```yaml ... ``` block and parses it
   */
  parseAgentYaml(content: string): AgentYaml | null {
    const yamlMatch = content.match(/```yaml\s*\n([\s\S]*?)```/);
    if (!yamlMatch) return null;

    try {
      return yaml.load(yamlMatch[1]) as AgentYaml;
    } catch {
      return null;
    }
  }
}

export const commandService = new CommandService();
