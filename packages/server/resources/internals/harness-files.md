# Harness File Layout

The Harness Workbench (user-facing, see manual §12) edits the engines' configuration files in place. Prefer the `hammoc_harness_*` MCP tools: they apply the stale-write check and the Secret-on-Shared guard. A direct Read / Write / Edit reaches the same files but skips both.

## On-disk roots

Locations the Claude engine reads:

```
<projectRoot>/.claude/                      # project scope
<projectRoot>/.claude/settings.local.json   # local scope (this PC; normally gitignored)
<homeDir>/.claude/                          # user (global) scope
<projectRoot>/.mcp.json                     # project MCP servers
<homeDir>/.claude.json                      # user MCP servers + per-project local MCP servers
```

Precedence: for a skill, command or agent with the same name, project beats user (the user copy is **shadowed** but kept on disk). For an MCP server, local beats project, which beats user. Plugin items are namespaced `<plugin>:<name>` and never shadow. Hooks have no name — hooks from every source run.

`<homeDir>` must be resolved before use — Read / Write / Edit do not expand `~`. On Windows that is `C:\Users\<user>\`.

**Write `.mcp.json` and every `settings*.json` as strict JSON.** A `//` comment or a trailing comma makes the engine skip the whole file.

## Per-item layout

| Item | Path | Format |
|------|------|--------|
| Skill | `skills/<name>/SKILL.md` + bundle assets in the same directory (under either `.claude/` root) | Markdown body + YAML frontmatter (`name`, `description`, `version`) |
| Slash command | `commands/<name>.md` (either root) | Markdown body + YAML frontmatter |
| Sub-agent | `agents/<name>.md` (either root) | Markdown body + YAML frontmatter (`name`, `description`, `tools`) |
| Output style | `output-styles/<name>.md` (either root) | Markdown body + frontmatter (`name`, `description`, `keep-coding-instructions`). The active style is the `outputStyle` key of the local, project or user settings file |
| Permissions | `settings.json` / `settings.local.json` (either root) → `permissions.{defaultMode, allow, deny, ask, additionalDirectories, disableBypassPermissionsMode}` | JSON |
| Hook | `settings.json` / `settings.local.json` → `hooks.<EventName>[]` | JSON; one event name per array key (`PreToolUse`, `PostToolUse`, `Stop`, `SubagentStop`, `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreCompact`, `Notification`). A turned-off hook moves to `.claude/hooks.disabled.json` (project), `~/.claude/hooks.disabled.json` (user) or `~/.claude/local-disabled/<projectSlug>/hooks.disabled.json` (local). Plugin hooks live in `<installPath>/hooks/hooks.json` and are read-only |
| MCP server | `<projectRoot>/.mcp.json` (project); `<homeDir>/.claude.json` → `mcpServers` (user); `<homeDir>/.claude.json` → `projects["<projectRoot with / separators>"].mcpServers` (local) | JSON; entries under `mcpServers.<name>`. Edit only the server's own key in `~/.claude.json` — the engine owns the rest of that file. `~/.claude/.mcp.json` and `<projectRoot>/.mcp.local.json` are not read (old files; the MCP panel migrates them into `~/.claude.json`). A disabled server moves to `mcp.disabled.json` (local: `~/.claude/local-disabled/<projectSlug>/`). Plugin servers come from `<installPath>/.mcp.json` and the `mcpServers` field of `plugin.json` |
| `CLAUDE.md` | `<projectRoot>/CLAUDE.md` (the file Hammoc edits) and `<homeDir>/.claude/CLAUDE.md` | Plain Markdown; both load into every Claude session |
| Plugin | the `installPath` recorded per install in `~/.claude/plugins/installed_plugins.json` (key `<plugin>@<marketplace>`, usually under `~/.claude/plugins/cache/…`; scopes user / project / local — a project loads its local install, else its project install, else the user install) | Read-only: copy items out to project/user to customize. `~/.claude/plugins/hammoc/` is Hammoc's own plugin, rewritten from the package whenever the Hammoc version changes — edits there are lost |

Hammoc-native `%snippets` are a separate layer (see manual §4.6); they live under `<projectRoot>/.hammoc/snippets/` and `<homeDir>/.hammoc/snippets/`, **not** the `.claude/` tree.

## Codex side

Codex reads `<projectRoot>/AGENTS.md` (not `CLAUDE.md`). Project hooks go in `.codex/hooks.json` or a `[hooks]` table in `.codex/config.toml`. Codex runs them only in a trusted project and only after a person approves each hook on the Hooks panel; the approval is recorded in `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) against the hook's content. Writing or editing a Codex hook file therefore changes nothing until a person approves it, and an edit voids an existing approval. No tool can approve a hook. `<homeDir>/.hammoc/codex-skills/` is Hammoc's rebuilt copy of its bundled skills for Codex — do not edit it.

## Context Builder files (Hammoc-managed)

The Context Builder (manual §12.17) uses one project file, one `settings.json` entry and one shared runner:

| File | Role |
|------|------|
| `<projectRoot>/.hammoc/context-builder.json` | Manifest: `enabled` flag, reference-file list, dynamic-variable toggles, recent-commit count, custom-command list |
| `<homeDir>/.hammoc/bin/context-builder-runner.mjs` | Shared Node.js SessionStart runner, written by Hammoc (same file for every project). It reads the **accepted** manifest (below), reads the reference files fresh, recomputes the variables, runs acknowledged custom commands, and prints `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"…"}}` |
| `<projectRoot>/.claude/settings.json` → `hooks.SessionStart[]` | Auto-registered entry whose `command` is `node "<homeDir>/.hammoc/bin/context-builder-runner.mjs"` (forward slashes; single-quoted if the path holds `$`, a backtick, `"` or `\`). It takes no project argument: the runner reads `CLAUDE_PROJECT_DIR`. For Codex, the server runs the same runner with the project root as an argument before a new thread |

Hammoc recognizes its own SessionStart entry by the `.hammoc/bin/context-builder-runner.mjs` substring in the command (or, for a project not yet moved over, the older `.hammoc/hooks/context-builder.` script path — Hammoc rewrites that entry to the runner form and deletes the old script the next time it starts Claude or Codex there). An entry that still pins a project path after the runner is also Hammoc's and is rewritten the same way. There is no metadata key. User-authored SessionStart entries without either marker are left untouched. **Do not hand-edit the Hammoc entry**: the Context Builder panel owns it.

**A hand edit of `context-builder.json` does not run until a person accepts it.** The runner never reads the project's manifest; it reads the last manifest a person accepted, kept outside the project (see "Protected values" below). Editing the file directly — with a file tool, a shell, or by hand — only puts a "changed outside Hammoc — apply / discard" notice on the Context Builder panel; until someone presses *apply* there, new sessions (Claude and Codex) keep getting the previously accepted context. To change the injected context, use the Context Builder panel (or the Hammoc MCP context-builder tools), which save and accept in one step.

## Protected values (hand edits wait for a person)

A few values inside `<projectRoot>/.hammoc/` can widen what the project's conversations may do or run code outside any sandbox. Hammoc uses a hand edit of them only after a person accepts it on the screen that shows the value:

| File | What is protected | Where a person answers |
|------|------|------|
| `.hammoc/settings.json` | `permissionModeOverride`, `codexApprovalPolicyOverride`, `codexSandboxPolicyOverride`, `engineFallback`, `hammocToolsOverride` (every other field is used as written) | Project settings (permission cluster, engine fallback); Hami settings for the residence; the Hammoc tools card |
| `.hammoc/session-permissions.json` | each conversation's remembered permission mode | The notice above the conversation's input bar |
| `.hammoc/context-builder.json` | the whole manifest | Context Builder panel |

The last accepted values live in `<homeDir>/.hammoc/guarded/<projectSlug>/` — outside the project, so a conversation's own file tools do not reach them. Until a person answers, Hammoc keeps using the accepted value (or the global default if none was ever accepted). Hammoc's own saves (settings screens, MCP tools, turn-end permission memory, the residence service) write their change on top of the accepted values and never accept a waiting hand edit on the person's behalf. A project with no baseline yet (existing projects, first run) has its current files adopted silently once. Moving a project (the project relocation) moves the baseline with it; deleting a project with its files deletes it; backups include it.

## Plugin install state

The Marketplace panel (manual §12.19) and the Plugins panel read Claude Code's own plugin bookkeeping under `<homeDir>/.claude/plugins/`:

- `known_marketplaces.json` — registered marketplaces (a directory-type marketplace is read from its `installLocation`)
- `marketplaces/<name>/.claude-plugin/marketplace.json` — each marketplace's catalog manifest (`plugins[]`)
- `installed_plugins.json` — installs per `<plugin>@<marketplace>` and scope (used to mark catalog cards "Installed")

Hammoc does not install or uninstall plugins (that is `/plugin …` in a Claude CLI session, after which a file watcher refreshes the cards). It writes only `enabledPlugins` in `settings.json` / `settings.local.json` (local beats project, which beats user — the toggle writes to the file that decides) and, at boot, its own `hammoc` marketplace and `hammoc@hammoc` entries.

## Sharing scope

Each file's share status:

- **Shared** — git does not ignore the path (tracked or not yet added)
- **Local** — the path itself is ignored, but `.claude/` is not
- **Ignored** — `.claude/` itself is ignored

Decided by `git check-ignore` (so `.git/info/exclude` and global excludes count), or by the root `.gitignore` outside a work tree. The workbench shows a badge for each file. When an agent writes a file under `.claude/`, the resulting scope is whatever the ignore rules already say — Hammoc does not rewrite `.gitignore` on the agent's behalf.

## Secret-on-Shared guard

The guard runs server-side for commands, agents, hooks, MCP servers, output styles and permission settings written to a Shared file — through the workbench or a `hammoc_harness_*` tool alike. Skills and `CLAUDE.md` are never scanned, and **a direct Write / Edit bypasses the guard entirely**. Where to put a secret instead: a hook goes in `.claude/settings.local.json`; an MCP server goes in this project's local entry of `~/.claude.json` (not `.mcp.local.json`, which the engine does not read); a command or agent uses `${ENV_VAR}` references (`hammoc_harness_secret_env_ref`).

## When changes take effect

A follow-up turn reuses the conversation's running engine. Whatever the engine loads when it starts (`CLAUDE.md`, MCP servers, plugins, hooks) is therefore certain to apply only to an engine started after the change: a new session, or an existing one whose engine was closed (idle timeout, server restart, or a restart asked for below).

To apply a change to the current conversation without a new session:

- **MCP servers** — call `hammoc_session_mcp_reload` (no arguments = your own conversation). It attaches the servers configured since the engine started (user and local scope of `~/.claude.json`, approved `.mcp.json` servers) to the running engine and reconnects failed or logged-out ones; a saved OAuth login is reused. The new tools are usable from your next step in the same turn — look them up with ToolSearch.
- **Plugins, hooks, `CLAUDE.md`** — call `hammoc_session_engine_restart`. Called for your own conversation it closes the engine after your current turn ends (the turn is not cut); the next message continues the conversation on a new engine.

The user has the same two actions in the chat header's ⋮ menu (**Reload MCP**, **Restart engine**). A Codex conversation starts a fresh engine every turn, so its next message reads the settings anyway.

## Static lint (informational)

The workbench runs seven static-lint rules over the trees (see manual §12.12). Agents writing harness files should keep these rules in mind even though writes are not blocked:

- the same name declared twice within one scope (across scopes is normal precedence)
- invalid hook matcher regex
- frontmatter / JSON parse errors
- MCP `stdio` command not on `PATH` (off by default)
- malformed MCP URLs
- non-standard agent tool names
- hook bodies referencing undefined env vars
