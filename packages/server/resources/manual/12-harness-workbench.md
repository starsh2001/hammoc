## 12. Harness Workbench

The **Harness Workbench** is the unified surface for managing everything Claude Code reads from the `.claude/` configuration tree — plugins, skills, MCP servers, hooks, slash commands, sub-agents, `CLAUDE.md`, and Hammoc-native `%snippets`. It lives inside each project's **Settings** tab (see §5.3) under the "Harness Workbench" group, so the workbench is always scoped to the project you're working on but can also reach the global (`~/.claude/`) versions of each item.

The same Settings tab also hosts four sibling harness-engineering panels next to the Workbench (each a top-level nav item, not one of the Workbench's own sections): **BMad v4 Settings** (§12.16, BMad projects only), **Context Builder** (§12.17), **Observability** (§12.18), and **Plugin Marketplace** (§12.19).

### 12.1 Layout

The workbench has two stacked headers above an eleven-section navigator:

- **Mode banner** — Workbench-wide; explains whether the project's `.claude/` is git-tracked or ignored (see §12.2)
- **Lint rules button** — Top-right; opens a dialog to toggle the seven static-lint rules (see §12.12)
- **Bundle button** — Top-right, next to Lint rules; export / import (see §12.15)

The section navigator is a vertical sidebar on desktop and a horizontally-scrolling pill row on mobile. Sections, in order:

1. **Plugins** — Installed Claude Code plugins (see §12.4)
2. **Skills** — `SKILL.md` skill bundles (see §12.5)
3. **MCP** — MCP server entries from `.mcp.json` and `~/.claude.json` (see §12.6)
4. **Hooks** — Lifecycle hooks declared in `settings.json` (see §12.7)
5. **Commands** — Slash command files (see §12.8)
6. **Agents** — Sub-agent definitions (see §12.9)
7. **Output styles** — Installed output styles and the active one (see §12.22)
8. **Transcript retention** — How long Claude Code keeps chat transcripts (see §12.23)
9. **CLAUDE.md** — Project and global instruction documents (see §12.10)
10. **Snippets** — Hammoc `%snippet` library (see §12.11)
11. **Favorites** — Slash-command favorites with scope management (see §12.20)

When the workbench loads, every section's data is fetched in parallel and cached, so switching between sections feels instant. Each section's data also stays in sync with disk: any external change (made outside Hammoc) updates the corresponding card without a reload.

**Files the engine skips** — Claude Code reads `.mcp.json` and its settings files (`~/.claude/settings.json`, `.claude/settings.json`, `.claude/settings.local.json`) as strict JSON: a file with a `//` comment or a trailing comma is ignored whole — none of its MCP servers, hooks, plugin switches, permission rules, output style or transcript retention take effect. The MCP, Hooks, Plugins, Output Style and Transcripts panels show such a file in an amber notice, *"The engine skips these files"*, and do not show its values as in effect; Hammoc does not edit it in place either (a change kept there would not take effect — the context builder does not register itself there for the same reason). The Context Builder panel (§12.17), when it is on, shows the same notice for `.claude/settings.json`: its SessionStart entry in a skipped file runs in no Claude conversation, so the panel no longer says the entry is registered. **Rewrite in the engine's format** asks for confirmation, then removes just the comments and trailing commas — every value stays — and the engine reads the file again. Comments removed this way cannot be restored.

### 12.2 Share Mode Banner

A workbench-wide banner just above the navigator tells you how the project shares its `.claude/` configuration:

- **Settings included in the repository** (gray banner) — `.claude/` is **not** ignored by git. Files committed here (skills, hook definitions, etc.) ship with the repo and reach every teammate.
- **Settings saved on this machine only** (amber banner) — `.claude/` (or a parent path) is excluded by `.gitignore`. Files here stay on your machine, so a teammate cloning the repo gets none of them.

The banner is derived from the project root's `.gitignore`. Edit the rules and the banner updates the next time the workbench refreshes.

> The machine-only banner surfaces an **Export bundle** button on its right edge (in addition to the workbench-wide **Bundle** button) so you can ship the current harness state to a teammate as a single `.zip` bundle. See §12.15 for the full export/import flow.

### 12.3 Share Badges

Project-scope cards (skill, MCP, hook, command, agent, `CLAUDE.md`, snippet) show a small **share badge** indicating that specific file's git scope; Global and plugin cards carry no share badge:

- **Local** (gray) — Git ignores this file (a `.gitignore` rule, `.git/info/exclude` or your global excludes), though `.claude/` itself is not ignored; it will not be committed
- **.gitignore** (amber) — `.claude/` is fully git-excluded; this file will not be committed
- Files git does not ignore show **no badge**, whether already committed or not yet added — shared-in-repo is the normal state, so only the exceptions are flagged. (Earlier versions put a blue "Shared" badge on every tracked file; that badge has been retired as noise)

The badge is computed per-file so a single project can mix shared and local items.

A file git leaves out may keep a plaintext secret — the save is allowed there (§12.13). When a **Local** or **.gitignore** card, or a **Local (this PC)** hook or MCP card, holds a value the secret check flags, a small **lock** sits next to its badges; hover or focus it for *"Bearer tokens or other secrets are present — this file is local-only and is not committed to git."*

### 12.4 Plugins Panel

Lists every Claude Code plugin discovered under the project and global plugin roots:

- One card per plugin with name, version, and small component counts (skills, commands, agents, hooks, MCP servers it ships)
- A toggle switch enables or disables the plugin without uninstalling it. Claude Code merges `enabledPlugins` from your user settings, the project's `.claude/settings.json` and its `.claude/settings.local.json` — for each plugin the local file wins over the project file, which wins over the user file. The switch shows that merged state and changes the file whose value decides it (turning off writes `false` there when a lower file would turn the plugin back on); when no file names the plugin, it writes the file of the plugin's install (user, or this project)
- Plugin-provided items appear (read-only) in the other workbench sections too, with a **"Plugin: <key>"** scope badge
- The card of Hammoc's own plugin, `hammoc` (§12.21), notes that its toggle turns the bundled skills on and off only — the `hammoc_*` tools are set in the MCP panel's **Hammoc built-in tools** card (§12.6), which **Open MCP** goes to

### 12.5 Skills Panel

Card grid for skill bundles (a `SKILL.md` plus optional supporting files):

- **Scope filter** — All / Project / Global / Plugin
- **Card front** — Name, description, scope badge, share badge, lint marker (if the skill has lint issues), and a kebab menu for copy actions
- **Open** — Click the card to open the **Skill Editor**, a modal with two modes:
  - **Form mode** — Separate fields for the YAML frontmatter (Name, Description, Version) and a Markdown body with edit/preview toggle
  - **Raw mode** — Edit the raw `SKILL.md` text directly when the frontmatter cannot be parsed
- **Bundle resources** — A nested tree of supporting files (references, examples, scripts, assets) with file counts. Binary files are marked read-only; files over 1 MB are truncated
- **Copy actions** — Copy a skill between Project / Global / Plugin scopes. If the destination already has a skill with the same name, a **conflict dialog** offers Overwrite / Skip / Rename
- **Auto-save** — Edits debounce-save every ~300 ms; no manual save button
- **External-change banner** — If another tool overwrites the skill while you are editing, the editor reloads with a banner explaining the change
- **Skills that could not be read** — A skill folder whose `SKILL.md` cannot be read, has no YAML frontmatter, or lacks a name or description gets no card. It is listed above the grid with its path and the reason, and three actions: **Fix** (opens a conversation that repairs it), **Go to file** (opens `SKILL.md` in the file editor) and **Delete** (after a confirmation, removes the skill folder with every file in it — Project and Global skills only; plugin skills are read-only)

Bundled skills (from a plugin's `skills/`) can only be opened read-only — copy them to Project or Global scope first to customize. Hammoc's own bundled skills additionally carry a **"Bundled"** badge and a per-skill enable/disable toggle — see §12.21.

### 12.6 MCP Panel

**Hammoc built-in tools** — The first card (badge **Added by Hammoc**) sets which Hammoc tools (§12.21) this project's conversations get. Claude and Codex share it, and it is not written to `.mcp.json`.

- **Scope** — **This project**, or **Global default** (used by every project without a setting of its own)
- **Presets** — **All features**, **Standard** (the default), **Off**, **Custom**; a project can also **Follow global default**. **Choose by bundle** shows the 15 bundles in two groups — **Everyday work** and **Administration** — each with its tool count and tags (read, changes, other projects, permission settings, runs code, global)
- **Also allow changes that are hard to undo** — adds the delete and undo tools (the *confirm* grade, §12.21). Tools that existed before work as before whatever this says
- **Tools on: N / total** — how many tools the choice turns on
- **When it applies** — tools you turn on are available from the next message; tools you turn off are blocked right away, even in a reply already in progress. What a conversation may do with them is still decided by its permission mode
- **A tool that is off** — the engine only says the tool is unavailable: within the same reply `MCP error -32602: Tool … disabled`, from the next message the engine's own "tool not found" refusal (Claude "No such tool available…", Codex a `TypeError … is not a function`). Neither says where to turn it on — when you see one, turn its bundle on here (or in Hami settings for Hami, §5.8)
- **Changed outside Hammoc** — the value lives in the project's `.hammoc/settings.json`; an edit made there outside Hammoc is not used until you **Apply** it on the card's notice (or **Discard** it) — §5.3

Below it, a card grid for MCP server entries — the places Claude Code reads them from: the project's `.mcp.json` (**Project**), `mcpServers` of `~/.claude.json` (**Global** — the same servers as `claude mcp add -s user`), this project's entry of `~/.claude.json` (**Local (this PC)** — `claude mcp add -s local`; it wins over a Project or Global server of the same name), and installed plugins. Hammoc edits only the server's own key in `~/.claude.json` and leaves the rest of that file as Claude Code wrote it. Servers an earlier Hammoc version saved in `~/.claude/.mcp.json` or the project's `.mcp.local.json` (files Claude Code does not read) move to `~/.claude.json` the first time the panel opens; a name that already exists there with different settings stays in the old file and is listed as a problem entry:

- **Type badges** — `stdio`, `sse`, `http`, `ws`
- **Add server** — **+ Add server** above the cards asks for a name, the scope (**Project**, **Local (this PC)** or **Global**), the type, and the command with its arguments (`stdio`) or the URL. The server is written to that scope's file and its editor opens next, so you can add environment variables and headers there. A name the scope already holds — a turned-off server included — or one with reserved characters (`\ / < > : " | ? *`, a trailing dot or space) is refused before anything is written. A secret-looking value cannot go into the shared `.mcp.json`: the dialog says so — pick **Local (this PC)** or use an `${ENV_VAR}` reference
- **Delete** — **Delete server** at the foot of the editor removes the server from the source the editor shows, after a confirmation; a turned-off server is removed from its backup file. Plugin servers cannot be deleted
- **Toggle** — Enable / Disable a server. Disabling moves the entry to a backup file (`mcp.disabled.json`) rather than deleting it, so you can re-enable later. A Local server's backup stays on this PC (`~/.claude/local-disabled/<project>/`), never in the project folder
- **Editor** — Form fields for the server type, command, arguments (one per line), URL, headers (key/value rows), and environment variables (key/value rows). A mask toggle hides secret-looking values
- **Secret detection** — Values that look like API keys are marked inline. When you copy a server between scopes, a warning dialog lists detected secrets and requires explicit acknowledgement before copying
- **Fresh-spawn banner** — After adding, enabling/disabling, editing or deleting a server, a banner reminds you that MCP changes only take effect on your **next** message in a new chat turn. A **Start new session** button is available

### 12.7 Hooks Panel

Hooks are grouped by lifecycle event (PreToolUse, PostToolUse, Stop, SubagentStop, SessionStart, SessionEnd, UserPromptSubmit, PreCompact, Notification):

- **Per-event sections** — Each event shows its hook cards and an inline "+ Add" button
- **Type badges** — `command` (shell command) and `prompt` (LLM-invoking)
- **Toggle** — Enable / Disable individual hooks
- **Delete** — **Delete hook** at the foot of the hook editor removes that hook after a confirmation — a turned-off hook from its backup file, leaving the live hooks as they are; a matcher group left empty goes with it. Plugin hooks cannot be deleted. Like adding or toggling a hook, it applies from the next message
- **Local (this PC) hooks** — hooks in the project's `.claude/settings.local.json` (where **Move to local file**, §12.13, saves them; Claude Code runs them too) are cards with a **Local (this PC)** badge you can edit, turn off and delete. A turned-off local hook is kept in `~/.claude/local-disabled/<project>/hooks.disabled.json` on this PC — not in the shared `.claude/hooks.disabled.json` — and local cards offer no copy to the shared or global settings
- **Matcher field** — Regex pattern that filters which tool calls (or events) the hook applies to; empty matcher means "all"
- **Parallel-execution badge** — Indicates when the hook runs alongside hooks from other sources for the same event
- **Cost warning** — `prompt`-type hooks invoke the LLM each time and show a cost/latency warning banner
- **Copy actions** — Same Project ↔ Global ↔ Plugin copy matrix as skills, with a review dialog that surfaces secret-looking values and command bodies before copying

**Codex side.** A **Claude Code · Codex** switch sits above the panel; it opens on Claude Code, whose side is everything above. The **Codex** side shows the hooks Codex itself sees for this project and whether Codex will run them. It reads Codex when you open it, when the window regains focus, after every change, and on **Refresh** — it never edits a Codex hook file (those belong to the tool that installed them and to the file editor).

- **Project trust** — Codex runs project hooks (`.codex/hooks.json`, a `hooks` table in `.codex/config.toml`) only in a project it trusts, and lists none until then. An untrusted project shows that fact, the hook files to open and read, and **Trust this project…** — a dialog naming the exact path Codex asks for (the git root, in Codex's own spelling), what trust turns on (the project's local Codex config, hooks and exec policies), and a confirmation checkbox. Codex also trusts a git project on its own the first time a Codex session opens there with a sandbox that can write (Write or Full — Write is the default), so the untrusted view shows only before that or in a project where only read-only sessions opened; a `trust_level = "untrusted"` already written in `config.toml` is left as it is. Trust does not approve any hook
- **Hook cards** — grouped by event; each shows the source (project · user · plugin · managed …) and file, the event, the matcher ("All calls" when empty), the full command (never truncated), the timeout, the status message, whether it is disabled, and Codex's verdict: **Approved**, **Not approved**, **Changed — approve again**, or **Managed**. Warnings and errors Codex reports (for example an unreadable hook file) are listed above the cards
- **Approve…** — on unmanaged project hooks that are not approved or have changed. The dialog repeats the file, event, matcher and full command with the warning that Codex will run it on every event; **Approve** stays disabled until you tick the checkbox. Hammoc records exactly the hook you reviewed: right before writing it asks Codex again, and if the hook changed in the meantime nothing is recorded and the dialog shows the new content for a fresh review. There is no "approve all", and nothing else in Hammoc (MCP tools, snippets, the runner, opening a project) records an approval. An approved hook runs from Codex's next turn, in new and resumed conversations alike
- **Revoke approval** — on approved project hooks, after a confirmation; Codex stops running the hook until it is approved again. A Bypass conversation can also revoke one with `hammoc_harness_codex_hook_revoke` (§12.21) — revoking only narrows what runs; approving stays yours
- **Changes need a new approval** — Codex ties each approval to the hook's content, so editing the command, matcher or timeout (or reordering hooks) turns the card into **Changed — approve again** and brings back the overview's Codex hook notice (§5.5). Codex keeps no copy of the old content, so the card shows only what the hook is now
- **Read-only cards** — user, plugin and managed hooks are shown with their state but are managed with `/hooks` in the Codex CLI
- **Where approvals live** — in Codex's own user config (`~/.codex/config.toml`, or `$CODEX_HOME/config.toml`), written through Codex's config interface, so the Codex CLI and app see the same approvals and a Codex started with a different `CODEX_HOME` does not. Hammoc never removes project trust; to undo it, delete the project's `[projects.'…']` entry in that file or use the Codex CLI
- **Codex missing or too old** — without the Codex CLI the side shows a link to the Codex account settings; a Codex that cannot report hook approvals asks you to update; a failed read offers **Try again**. None of these show approval buttons

### 12.8 Commands Panel

Slash command files (the `.md` files behind `/your-command`):

- One card per command with name, description, scope badge, share badge, and lint marker
- **Editor** — Markdown body with edit/preview toggle and frontmatter fields (description, argument hints)
- **Copy / Override-clone** — Copy to the other scope, or clone a plugin-provided command into Project / Global so you can customize it without losing the upstream copy

### 12.9 Agents Panel

Sub-agent definitions (`AGENT.md`-style files used by the `Agent` tool):

- One card per agent with name, role description, scope badge, share badge, lint marker
- **Editor** — Frontmatter fields (Name, Description, Tools), Markdown system prompt body, edit/preview toggle
- **Non-standard tools warning** — Lint rule flags tools that aren't part of the standard Claude Code toolset

### 12.10 CLAUDE.md Editor

Two-column editor for the instruction documents Claude Code loads at session start:

- **Left column** — Global `~/.claude/CLAUDE.md`
- **Right column** — Project `<root>/CLAUDE.md` with its own share badge
- **Mobile** — Columns collapse to a User / Project toggle above a single editor pane

Each column is a CodeMirror Markdown editor with edit/preview toggle and the same 300 ms debounce auto-save as the other panels. Copy buttons (← / →) open a dialog: **Append sections** (pick `##` sections to add to the end of the other file) or **Overwrite** (replace it, after a confirmation).

Both files load into every Claude Code session in this project; the project version takes precedence when an instruction is defined in both.

### 12.11 Snippets Panel

Manages Hammoc-native `%name` snippets. (Slash-command favorites moved to their own panel — see §12.20.)

- Manages `%name` snippets from `<project-root>/.hammoc/snippets/`, `~/.hammoc/snippets/`, and the bundled set shipped with Hammoc (see §4.6)
- **Scope filter** — All / Project / Global / Bundled
- **+ New snippet** — Choose scope (Project or Global) and a name; an empty file is created and the editor opens
- **Editor** — CodeMirror with syntax highlighting for `%name%`, `{arg1}`, `{context}` tokens and an inline warning when a snippet references itself or forms a reference cycle — such a snippet stops with an error when sent (see §4.8). The check reads only the first line of other snippets, so a longer cycle may go unflagged here and is caught when you send; saves are not blocked
- **Kebab menu** — Copy to the other scope, delete (with confirmation)
- **Bundled snippets** are read-only — copy to Project or Global scope first to customize

### 12.12 Static Lint

Every harness panel (skills, MCP, hooks, commands, agents) runs a background static-lint pass against its files. Lint output surfaces in three places:

- **Count badges on section nav** — A red dot with the error count and an amber dot with the warning count appear on the section tab when issues exist
- **Inline marker on cards** — The card header shows a small red or amber pill with the issue count; clicking jumps to the card detail or opens the editor
- **Issues list at the top of each panel** — Expandable list of every issue with file path, severity, and message. Each row carries two actions: **Go to file** and **Fix** (see below)

**Inline Fix with Claude:** Every lint issue row has a **Fix** button (labeled **Override & Fix** for a plugin skill, since the fix goes to an editable copy; for other plugin-provided files Fix is disabled — copy the card to Project or Global first). Clicking it opens a new chat session pre-loaded with a bundled fix snippet matched to that rule (see §4.6), so Claude repairs the file for you. **Go to file** jumps to the card, or opens the raw file in the editor when no card exists. This also covers **malformed files**: a skill/command/agent whose frontmatter cannot be parsed may not render a card at all, but its lint row still offers both actions — Go to file opens the broken `.md` directly, and Fix launches the repair session with the file's path. Available in all five domains (skills, MCP, hooks, commands, agents).

**Rule preferences:** The **Lint rules** button at the top-right of the workbench opens a dialog listing all seven rules. Each rule has an on/off toggle plus a description, and a **Restore defaults** button reverts the preferences. Preferences are stored globally (not per-project).

**Available rules:**

| Rule | Default | Catches |
|------|---------|---------|
| `naming/duplicate-across-sources` | on | The same name is declared twice within one scope (e.g. one plugin declaring an MCP server in both its `.mcp.json` and its `plugin.json` `mcpServers`), so one copy silently wins. Same names across different scopes are normal precedence and are not flagged — the active scope is shown on the card badges. Items from different plugins are namespaced by the engine (`plugin:name`) and are not flagged either |
| `hook/matcher-regex-invalid` | on | Hook `matcher` regex won't compile |
| `parse/yaml-json-error` | on | Frontmatter or JSON config can't be parsed |
| `mcp/command-not-on-path` | off | MCP `stdio` command is not on the server's `PATH` |
| `mcp/url-invalid` | on | MCP `url` field is malformed for the chosen transport |
| `agent/tools-non-standard` | on | Agent declares a tool name Claude Code does not recognize |
| `hook/env-var-undefined` | on | Hook body references `${VAR}` that is not set on the server |

### 12.13 Secret-on-Shared Guard

When you save (or copy) a command, agent, hook, MCP server, output style or permission setting into a project file git does not ignore (a card with no **Local** or **.gitignore** badge), Hammoc scans the content for plaintext secrets — long base64-looking values, AWS-style keys, bearer tokens — using both pattern and Shannon-entropy checks. If a likely secret is detected, the save is blocked and a dialog appears with three options:

- **Move to local file** — Auto-create a sibling file (e.g., `settings.local.json` next to `settings.json`), move the value there, and re-save the original with a reference. This keeps the secret out of git. If git already tracks that sibling file, or a nested `.gitignore` rule (`!…`) re-includes it, no `.gitignore` pattern can keep it local — the editor says which, and what to change in git (`git rm --cached`, or the named rule), instead of offering to add a pattern. For an MCP server the local place is this project's entry of `~/.claude.json` — outside the project, so no `.gitignore` is involved; the shared `.mcp.json` entry stays as it was and Claude Code uses the local one. For an existing hook the hook itself moves: the edit is saved to `.claude/settings.local.json` and the original leaves the shared `.claude/settings.json` (a turned-off hook moves from `.claude/hooks.disabled.json` to `~/.claude/local-disabled/<project>/hooks.disabled.json` and stays off), so it runs once on this PC — the dialog warns first that your teammates no longer get that hook. The original is found again by its content at that moment; if it was changed or removed elsewhere, or several identical hooks exist, nothing is moved and the editor says so
- **Mark this value as not a secret** — One-shot opt-out for this save only; the heuristic does not persist the decision
- **Cancel** — Close the dialog without saving

The dialog lists exactly which values were flagged (line numbers for text files, dot-paths for JSON/YAML) so you can verify before deciding. Its text says where the first action really puts the value — `settings.local.json` for a hook or output style (and that the file will be created, only when it does not exist yet), this PC's local backup for a turned-off hook, `~/.claude.json` for an MCP server, an `${ENV_REF}` reference in the same file for a command or agent (in its frontmatter as well as its body). Like the other workbench dialogs it closes on `Escape`. The entropy gate avoids tripping on ordinary base64-looking strings (image tokens, integration test fixtures) that fall below the threshold.

### 12.14 Fullscreen Editor

Every Markdown body in the workbench — skill body and raw view, skill bundle files, command body and raw view, agent system prompt and raw view, `CLAUDE.md` (both columns), snippet body — shows a small **Expand** button (⤢ icon) above the editor area. Clicking it opens a fullscreen overlay with the same CodeMirror instance, line wrapping, and a Markdown edit / preview toggle, so you can write long content without scrolling inside a narrow modal. Edits in the overlay sync back to the host panel through the same 300 ms debounce auto-save — there is no separate save button. Close the overlay with **X** or `Escape`. If a save from the overlay is stopped by the secret guard (§12.13) — a command or agent body or raw view — the overlay closes and the guard dialog opens over the editor; what you typed is kept. Read-only buffers (a plugin-scope file, a bundled snippet) show a small "read-only" chip in the overlay header.

### 12.15 Bundle Export / Import (Team Sharing)

When your project's `.claude/` tree is **fully git-ignored** (Mode B — typical when you use Hammoc itself to develop on Hammoc, or when your team intentionally keeps the harness out of source control), you can still share the entire workbench configuration with a teammate by exporting it as a single `.zip` bundle and importing on the other side. The **Bundle** button (top-right of the workbench header, shown in every project; also surfaced as an **Export bundle** button on the machine-only banner) offers two actions:

- **Export bundle** — Opens a dialog summarizing what will be packed (CLAUDE.md, Skills, Commands, Agents, Hooks, MCP and, in a BMad project, the BMad config; snippets are not bundled) and lets you choose how secrets are handled:
  - **Excluded (default)** — Secrets detected by the heuristic are stripped before packing (only the lines holding a secret change — every other byte, line endings included, is packed as-is; in a frontmatter block or a `.yaml` file only the secret value or comment changes, so the file still reads as YAML); the recipient's import preview carries a line saying the bundle was exported with secrets stripped and the affected fields are empty. Use this when you want your teammate to fill in their own credentials.
  - **Placeholder** — Detected secrets are replaced with named environment-variable references and a hint table lists which keys the recipient needs to set. Good for sharing a config skeleton without leaking real values.
  - **Included — explicit** — Plain-text secrets are packed as-is. This is the *"send it over secure DM and delete after use"* mode: you must check a second confirmation box before the dialog enables the download button, the resulting filename contains a visible `WITH-SECRETS` token, and a 5-second warning toast appears after the download starts. The dialog closes once the download starts (the toast stays); a failed export keeps it open with the error.
- **Import bundle** — Drop a `.zip` (or browse for one). Before anything is applied, Hammoc shows a preview of every incoming item alongside what already exists, with per-item actions — **Overwrite**, **Skip**, **Rename** (and **Append as section** for `CLAUDE.md`) — and three bulk-action shortcuts (Overwrite all / Skip all / Keep existing, add new only). **Rename** keeps the existing item and writes the incoming one under a new name, `<name>-bundle` (or `-bundle-2`, `-bundle-3`, … when that is taken too): an agent or skill gets the new file / folder name *and* the same new `name` in its frontmatter, so it shows up as a separate card; a command gets a new file name; an MCP server is added under the new server key; `CLAUDE.md` and the BMad config land as a file beside the original. Hooks have no name, so their rows offer no Rename. The completion toast counts applied, skipped and renamed items separately. Bundles tagged *"with secrets"* require the recipient to acknowledge a separate *"this bundle contains plaintext secrets"* checkbox before the apply button activates, and bundles produced by a newer Hammoc version (`bundleVersion` greater than what the local server supports) are rejected outright with an upgrade hint.

The export/import flow only touches the workbench items themselves — `package.json`, repository code, and tracked files outside `.claude/` are never bundled. Commands and skills that a methodology installs and manages — BMad's `.claude/commands/BMad/` mirror and GroveSpec / WeaveDoc's `grovespec-*` / `weavedoc-*` skills, including any file you put inside those folders — are left out too: the export dialog says so under the section checkboxes, and the import preview lists them apart ("N items managed by BMad will not be imported") and never writes them, even from an older bundle that carries them. Install the methodology in the receiving project instead. Bundles produced and consumed by the same Hammoc version are round-trip identical: re-importing your own export into an empty project reproduces the workbench cards byte-for-byte (handy for backups or for setting up a new dev machine).

### 12.16 BMad v4 Settings (core-config Editor)

> Shown only for BMad projects (those with a `.bmad-core/` folder). For non-BMad projects this nav item is hidden entirely — no empty placeholder.

A form-based editor for BMad's `core-config.yaml`, so you can change BMad's paths and flags without opening a terminal or text editor. It is a top-level item in the project Settings left nav (a sibling of the Harness Workbench, not one of its sections).

Keys are organized into collapsible groups — **General**, **QA**, **PRD**, **Architecture**, and **Brownfield Epic** — and each value uses a widget matched to its type:

- **Toggle** for boolean flags (e.g., Markdown Exploder, PRD Sharded)
- **Path picker** for file/folder paths — a **Browse** button opens a file-tree dialog; paths are relative to the project root (e.g., Dev Story Location, QA Location)
- **Text** for plain strings (e.g., PRD Version, Slash Prefix)
- **Glob** with a live match preview (e.g., Epic File Pattern): it counts the files directly inside the PRD shard folder that the dashboard and the story catalog read as epic files; the epic number comes from the `{n}` part of the file name, so a pattern without `{n}` shows a note instead of a count
- **Drag-sortable list** for path arrays (e.g., Dev Load Always Files, Custom Technical Documents)

Other behaviors:

- **Auto-save** — Text/path/glob edits debounce-save (~300 ms); toggles and list changes save immediately. Saves write `.bmad-core/core-config.yaml` while preserving comments and key order.
- **Raw YAML toggle** — A **Form / Raw** switch in the top-right lets you edit the file as raw YAML; switching back to Form preserves comments and ordering. A parse error keeps you in Raw mode until it is fixed. If the file on disk cannot be read as a config (broken YAML, or a top level that is not `key: value` pairs), the panel opens in Raw with the reason shown instead of an empty form, and Form stays unavailable until you fix and save the file.
- **Unknown Keys** — Keys the form doesn't recognize (for example, a newer BMad schema) are preserved and listed read-only in an "Unknown Keys" section at the bottom; edit them in Raw mode.
- **External-change banner** — If the file changes outside Hammoc while the panel is open, a banner with a **Reload** button appears.

After you change a path such as **Dev Story Location**, the BMad agents (e.g., `/dev`) pick up the new value on their next run.

### 12.17 Context Builder

The **Context Builder** automatically injects a block of context into new chat sessions, so you don't have to re-explain "what was I working on" each time. Both engines use one shared runner Hammoc keeps in `~/.hammoc/bin/`: Claude Code runs it as a **SessionStart hook**, and for Codex Hammoc runs it itself when a new Codex conversation starts and adds the output to that conversation's instructions. Available on all projects.

You declare three kinds of content in the panel:

- **Reference files** — Project files that are read fresh and injected at each session start. Each file shows its byte size and an approximate token count. If the combined size nears the SessionStart output cap an amber warning appears; past the hard cap (red), Claude sessions get the content as a file plus a preview instead of inline (Codex conversations always receive it inline), so trim the list when warned.
- **Dynamic variables** — Built-in values recomputed every session, each with an on/off toggle:
  - **Current branch** — the active git branch
  - **Active BMad v4 story** — title and status of the most recently modified story file
  - **Recent commits** — the most recent commit subjects (count configurable)
  - **Today** — today's date
  - **Uncommitted files** — count of files with uncommitted changes
- **Custom commands** (advanced) — Arbitrary shell commands whose output is appended. Because these run automatically at every session start, each requires you to tick a confirmation checkbox ("I understand this command runs automatically at every session start"). Hammoc also flags commands that look like they contain a secret.

When you save, Hammoc stores the declaration in the project's `.hammoc/context-builder.json` and registers a SessionStart entry in `.claude/settings.json` that starts the shared runner. If that file holds a `//` comment or a trailing comma, Claude Code skips it whole (see *Files the engine skips*, §12): turning the builder on is refused until the file is rewritten, and a comment added after the entry was registered makes the panel show the *engine skips* notice with **Rewrite in the engine's format** in place of the "registered" note. The entry holds no project path — the runner works on the folder the Claude conversation runs in — so if your repository commits `.claude/settings.json`, a clone or a git worktree of it gets the context of its own checkout, and every checkout commits the same line. (An entry saved earlier with a project path in it is rewritten to this form the next time Hammoc starts a conversation there.) (Projects set up before this change had a script generated into `.hammoc/hooks/`; Hammoc switches their entry to the shared runner and removes that script the next time it starts a conversation there.) **Engine difference:** Claude re-runs the hook on resume and after compaction, so the dynamic variables stay current; a Codex conversation receives the context **once, when it starts** — resuming or forking it keeps that start-time text and does not recompute it, and if the script fails or takes longer than 30 seconds the conversation simply starts without it. The runner keeps its whole run within 25 seconds for both engines: each custom command may take up to 10 seconds and is cut short when the budget runs out — a command cut short is stopped together with every process it started, so nothing it launched keeps running — and commands left after that are skipped and marked as skipped in the injected block, so the parts gathered before them are still injected. Codex sessions opened outside Hammoc (the `codex` command in a terminal) get no Context Builder content. In the **Hooks** panel (§12.7) that entry is marked **"Hammoc Context Builder"**; editing it by hand there raises a sync-loss warning, since the Context Builder owns it — change it from this panel instead. The token-size hints reuse the same approximation as Observability (§12.18).

**Changed outside Hammoc** — What runs is the declaration you saved here, not whatever `.hammoc/context-builder.json` holds: Hammoc keeps the last saved (accepted) declaration under `~/.hammoc/guarded/`, outside the project, and the runner reads only that. If the file is edited outside Hammoc — by hand, or by a conversation with its file tools (for example to add a command that would run at every session start) — the panel shows a **Changed outside Hammoc** notice with the edited file's state, reference files and the commands it would run. Until you press **Apply**, new Claude and Codex sessions keep getting the declaration shown in the panel; **Discard** puts the file back (or removes a file that was created outside Hammoc). The notice appears when the file changes while the panel is open and again whenever you open it later. Your edits in the panel are saved as usual meanwhile and do not apply the outside edit. If the file is changed back outside Hammoc to the declaration in use, the notice goes away by itself. Writing a script under `.hammoc/hooks/` by hand runs nothing — no Hammoc entry points there anymore.

### 12.18 Observability

The **Observability** panel is the feedback loop for harness tuning: it shows which tools get called and how much of the context window each harness element consumes. Available on all projects.

**MCP / tool calls:**

- A **timeline** of recent tool calls (server, tool, that call's response time, and success / failed / no-response status; a call from an earlier day shows its date too) and an **aggregate chart** of calls per server and per tool with average response time and error counts. The average covers only calls that returned: a tool whose calls all started and never returned shows **no response** instead of an average, and a tool with some such calls shows how many next to its average.
- **Filters** by server, tool, and time window (default: last 30 days). The server and tool lists keep every server and tool recorded in the window while a filter is on (picking a server narrows the tool list to its tools); when a filter matches nothing the panel says so instead of "no calls recorded".
- **Conversation filter** — all conversations, the last 5 / 10 / 20 conversations (the ones whose latest call in the window is newest), or one conversation picked from those with calls in the window (shown by its name, or the first 8 characters of its ID, with the time of its latest call). The list keeps every conversation of the window while one is picked.
- Only call **metadata** is recorded — server, tool, timestamp, argument and response **sizes**, and duration. Argument and response **bodies are never stored**, so file contents and secrets don't leak into the log.
- Call records are kept for **90 days** — the longest time window the filter offers — and older ones are removed automatically.
- An **Approximation tokenizer** box at the bottom shows the estimator in use; only **Byte size ÷ 4** is available, and **Exact count** is always there for the official number.

**Token attribution:**

- A bar chart of how many tokens each harness element contributes — project and global `CLAUDE.md`, each skill's `SKILL.md` (skills of a plugin you turned off are left out, since they aren't loaded), and the Context Builder's injected block — with an overlay showing the total against the current model's context window.
- Inline hints show an **approximate** token count prefixed with `~` (a fast byte-based estimate), expressed two ways at once: as a percentage of the context window and as a share of the total harness prompt.
- An **Exact count** button calls Anthropic's official token-count API and caches the result by file content; if the call fails, the approximation is kept.

### 12.19 Plugin Marketplace

The **Marketplace** panel lets you discover Claude Code plugins from the marketplaces registered on your machine, complementing the install/toggle view in the Plugins panel (§12.4). Available on all projects.

- **Catalog** — One card per plugin parsed from each registered marketplace, showing name, description, version, author, category, a type badge (**Plugin** or **External MCP**), bundled-component counts, and an **Installed** badge when applicable.
- **Filter & search** — By name, category, type, and installed state.
- **Install / Uninstall guide** — Because Claude Code's plugin commands are interactive slash commands (not shell subcommands), the **Install** and **Uninstall** buttons open a dialog containing the exact command — e.g. `/plugin install <name>@<marketplace>` — with a **Copy** button. Paste it into your Claude CLI session to run it; plugin commands can't be executed from the Hammoc chat.
- **Add marketplace** — A form takes a marketplace URL and produces the matching `/plugin marketplace add <url>` command to copy (the **Copy** button turns on once a URL is entered).
- **Auto-refresh** — After you install or remove a plugin in your CLI session, Hammoc detects the on-disk change and updates both this catalog's **Installed** badges and the Plugins panel cards automatically.
- **Resilience** — If one marketplace's catalog file can't be read, only that marketplace shows an error badge and the rest still load. If the installed-plugins file is in an unrecognized format, a warning banner notes that installed state may be incomplete. If the list of registered marketplaces itself (`~/.claude/plugins/known_marketplaces.json`) can't be read, a warning says so instead of reporting that no marketplace is registered — your registrations are not removed; fix or restore the file.

### 12.20 Command Favorites Panel

A dedicated workbench section for the slash-command favorites shown in the chat input's favorites bar (see §4.3):

- **Scope filter** — All / Project / Global tabs
- **Scope badges** — Each favorite shows where its command actually lives: **Project** (only in this project) or **Global** (available in every project — user-global, plugin-provided, and built-in commands all count as Global). The scope is derived from the command's real source at render time and cannot be set manually; the old manual scope picker is gone
- **Add favorite** — A star button opens a dialog listing every available `/slash` command not yet favorited; pick one to add it
- **Drag-reorder** — Drag the grip handle (arrow buttons on mobile) to rearrange
- **"Not found" marker** — Favorites whose underlying command no longer exists in the current project are flagged; they can be removed but not used
- Up to **20 favorites** total

### 12.21 Hammoc Plugin — Built-in MCP Tools + Bundled Skills

Hammoc ships its own Claude Code plugin, named `hammoc`. You never install it: **every server boot installs and repairs it automatically** at `~/.claude/plugins/hammoc/` (version-checked, restored if files went missing), and registers it in the standard plugin catalog — so it also shows up in the Plugins panel (§12.4) like any other plugin, toggle included.

The plugin has two halves:

**Built-in MCP tools.** Every chat session Hammoc launches — Claude or Codex, including new conversations, resumes, forks, and every turn a runner script sends (a session's first prompt and each one after it) — gets a set of `hammoc_*` MCP tools that let the model operate Hammoc itself.

**Which tools a session sees.** The tools come in 15 **bundles**, and each project chooses which bundles its conversations get — in the **Hammoc built-in tools** card at the top of the MCP panel (§12.6), or in Hami settings for Hami (§5.8). A project with no choice anywhere gets **Standard**: the everyday-work bundles, without the tools that are hard to undo. A tool whose bundle is off is not listed, and is refused if a model calls it anyway.

**What each grade may do.** Every tool carries one of five grades, judged against the conversation that calls it — a tool never does more than that conversation could do itself:

- *read* — reads only. Runs in any mode, Plan and a Codex read-only sandbox included.
- *change* — changes something. Runs only when the calling conversation could change things itself (not from Plan or a Codex read-only sandbox); for another project, only with a permission that could change things there — the same ceiling a new conversation opened in that project gets. A call made when the conversation has no turn in progress (for example a background task that keeps running after you stop the turn) is judged by the permission that conversation's engine is using now; when that cannot be read, the call is refused and says so.
- *permission settings* — values that decide what conversations may do (permission modes, permission rules, tool bundles…). Narrowing is allowed; widening needs a **Bypass** conversation (Claude bypass permissions, or Codex `never` with full access). A few are always Bypass only — their description says so.
- *Bypass only* — code that runs, or guards that block tools, from the next session on: hooks, MCP servers, plugins, the context builder, executable paths. Only from a Bypass conversation.
- *confirm* — deletes or undoes (a project, a conversation, an issue, a methodology switch, a file rewind…). The call must pass `confirm` restating exactly what goes; a conversation can never delete itself or its own project; work that removes, moves or reverts files while other work runs in that project is put to you on a confirmation card (below). These tools are listed only while **Also allow changes that are hard to undo** is on (some also need Bypass).

When a conversation that is not Bypass asks for a change only a Bypass conversation may make (widening a permission setting, a *Bypass only* tool, or a *confirm* tool that also needs Bypass — with `confirm` right), the call is not refused while you are behind it: it raises a **confirmation card** in that conversation and in Hami's notifications (§5.8). The card says what would change and where — for a permission, from what to what — why the conversation could not do it itself, the request as the AI sent it (long values folded, values that look like secrets hidden), and where on the screen the same change lives. **Allow** makes the change exactly as the screen would; the card then reads as one line with the result or the reason it could not be done, and asks again if what it acts on changed meanwhile. That result line is a passing word, not a standing notice: it stays above the input until the conversation's next turn starts and is not drawn when you open the conversation later (the AI can still read how the card ended). An approval covers that one request only: the conversation's next such change raises a new card. The AI that raised a card does not send the same request again while the card is open — it reads how the card ended with `hammoc_confirmation_status` (by the card id its result carried), and after you deny one it asks again only when you ask for it again, which raises a new card. A *confirm* tool that removes, moves or reverts files in a project where another conversation is answering or a script run is going (deleting a project, switching its methodology, cleaning up phantom sessions, migrating legacy issue files, a file rewind) raises the same card from any conversation, Bypass included: it lists the conversations and runs going there, each a link (the first few, then how many more), and **Allow** does it as the screen would. If new work started there before you allow, the card is redrawn with it and asks again; work on the card that ended meanwhile does not ask again. A rewind of a conversation that is itself answering is refused, as on the screen. A project is not deleted while a script run is going in it — the card says so: stop the run on the runner screen first, then allow (allowing while it still runs reads as the reason it could not be done). A file rewind from a conversation that is not Bypass carries both reasons on one card. A reservation on an existing conversation of another project (`hammoc_schedule_create` with that conversation's `sessionId` and its project's `projectSlug`) raises the same card: it shows the conversation (a link), when it fires (in the server's timezone) and how it repeats, the permission it fires with — the asking conversation's, never wider — and that conversation's permission now, and says so when a script run holds that conversation (a firing then stops the run after its step, §17.4). **Allow** books it as the asking AI would book one in its own project, so that AI can list and cancel it (§13.24); if the asking conversation's permission changed meanwhile, the card is redrawn and asks again. A reservation that conversation could never take — a permission wider than its permission now — is refused before any card, with what to change. A Codex conversation without the full-access sandbox may not change something that belongs to no project — a global setting, a user snippet, a backup setting, a user-scope harness item. Asked to, it raises the same card instead of failing: the card says the sandbox is why, and calls it an ordinary change (or a deletion, for a *confirm* tool — with `confirm` right) unless it also needs Bypass, which then shows as a second reason on the same card. A Claude conversation, or a Codex one with full access, makes such a change itself as before. So cards come for six things: resuming a run a message stopped or one started wider (§17.8), a change only a Bypass conversation may make, a change of something of no project from a Codex conversation without full access, a working-folder change where other work runs, a launch's run level (§17.8), and a reservation on another project's conversation. A call with nobody behind it (a run's own reply, a scheduled prompt) is refused as before, and so are the refusals that come first — Plan or a Codex read-only sandbox, a permission wider than the asking conversation's, a wrong `confirm`, the conversation's own project, work in progress that cannot be checked.

The 36 tools that came before these grades keep their own checks and show as *read* or *change*. Another project's file contents, Git diffs, and file or Git writes have no tool: read them with the conversation's own tools (`hammoc_project_asset_list` finds the folder) or `hammoc_project_ask`, and change them in a new conversation there (`hammoc_session_start`) — that project's repository hooks, file checkpoints and sandbox then apply. What stays a person's has no tool either: signing in, accounts and secrets, answering approval, question and confirmation cards, approving Codex hooks or trusting a project, accepting a file changed outside Hammoc, restoring a backup, and updating or restarting the server.

**The tools** — by bundle (in the card's order), each with its grade and the first sentence of its own description:

**status-read** (daily work, 11) — projects, conversations, usage.

- `hammoc_overview` *(read)* — How things stand right now, across every project — use it when asked about the overall situation.
- `hammoc_dashboard_status` *(read)* — Read what Hammoc's dashboard shows for each registered project.
- `hammoc_confirmation_status` *(read)* — Read a human confirmation card raised for this conversation, by the `cardId` of the result that raised it.
- `hammoc_project_list` *(read)* — List every project registered in this Hammoc server.
- `hammoc_project_asset_list` *(read)* — Return the asset map of a registered project in one read.
- `hammoc_session_list` *(read)* — List a project's Hammoc sessions with their live streaming state.
- `hammoc_session_status` *(read)* — Report one session's execution state as this server knows it.
- `hammoc_session_history` *(read)* — Read a session's recorded conversation history — the SAME provider-routed, paginated read the UI uses (messages + tool calls, active branch).
- `hammoc_session_usage` *(read)* — Report ONE session's token usage as recorded in its transcript — per-session totals, per-model breakdown, and per-turn aggregates.
- `hammoc_usage_status` *(read)* — Report the subscription usage standing of the account this server runs on.
- `hammoc_task_list` *(read)* — List the background tasks a session launched and never saw complete — the state hammoc_session_status only reports as `settled: false`.

**delegate** (daily work, 5) — start, queue, stop or ask a project's work.

- `hammoc_session_start` *(change)* — Start a NEW conversation in a project (this one, or another with `projectSlug`) with `message` as its first message, and return at once.
- `hammoc_chain_push` *(change)* — Append one or more prompts to a session's prompt chain — each item runs as its own future turn, in order.
- `hammoc_session_stop` *(change)* — Stop a session's running turn using the SAME internal stop the UI Stop button uses.
- `hammoc_session_summarize` *(change)* — Generate a structured summary (key decisions / code changes / current state / critical context) of a session's conversation as recorded on disk.
- `hammoc_project_ask` *(change)* — Ask a registered project a question and get the answer back as THIS call's result.

**runner** (daily work, 18) — runner scripts and runs.

- `hammoc_runner_spawn` *(change)* — Launch a HammocScript runner instance, DETACHED — this call returns the instanceId as soon as the instance is created and NEVER waits for the run.
- `hammoc_runner_list` *(read)* — List a project's runner instances (the calling session's project, or another with `projectSlug`).
- `hammoc_runner_status` *(read)* — Report one runner instance's state: state + reason, whether a final value exists.
- `hammoc_runner_wait` *(change)* — Register a completion watch on runner instances (of this project, or of another with `projectSlug`) and RETURN IMMEDIATELY — this tool NEVER blocks.
- `hammoc_runner_stop` *(change)* — Abort a runner instance using the runner's OWN cascade semantics.
- `hammoc_runner_dry_run` *(change)* — Preview a HammocScript WITHOUT using any real session: the script runs in the isolate against mock answers and the result shows ONE path — real answers may take other branches.
- `hammoc_runner_script_list` *(read)* — List the saved HammocScript files of a project, as the runner screen's script list shows them.
- `hammoc_runner_script_read` *(read)* — Read a saved HammocScript as the runner screen's editor opens it.
- `hammoc_runner_script_create` *(change)* — Save a new HammocScript in a project's .hammoc-scripts folder, as the runner screen's "new script" does.
- `hammoc_runner_script_update` *(change)* — Replace the source of a saved HammocScript, as the runner screen's editor saves it.
- `hammoc_runner_script_delete` *(confirm)* — Delete a saved HammocScript, as the runner screen's delete does — the file goes and cannot be restored.
- `hammoc_runner_instance_source` *(read)* — Read the source a run started with (`originalSource`) and the one it runs now (`currentSource`.
- `hammoc_runner_pause` *(change)* — Pause a run, as the runner screen's pause does: a run in the middle of a turn stops at the turn's end (until then the pause is pending — hammoc_runner_resume calls it off).
- `hammoc_runner_resume` *(change)* — Resume a paused or error-stopped run, as the runner screen's resume does — or call off a pause that has not landed yet.
- `hammoc_runner_instance_delete` *(confirm)* — Delete an ended run and every run below it — their records and execution trees go and cannot be restored — as the runner screen's delete does.
- `hammoc_runner_release_session` *(change)* — Hand a conversation a run holds back to people, as the runner screen's release does.
- `hammoc_runner_restore_failure_release` *(change)* — A run that could not be restored after a server restart keeps the conversations it held locked.
- `hammoc_runner_error_stops` *(read)* — List every project's runs stopped by an error, newest stop first.

**schedule** (daily work, 5) — scheduled prompts, auto-resume judgment.

- `hammoc_schedule_create` *(change)* — Reserve a prompt to fire at a future time via the Hammoc prompt-schedule ledger.
- `hammoc_schedule_list` *(read)* — List the active prompt-schedule reservations.
- `hammoc_schedule_cancel` *(change)* — Cancel an active prompt-schedule reservation by id.
- `hammoc_schedule_auto_resume_status` *(read)* — Read what Hammoc decided when a conversation hit a usage limit, as the limit card shows it.
- `hammoc_schedule_cancel_any` *(confirm)* — Cancel an active reservation this session neither created nor is targeted by.

**snippet** (daily work, 8) — prompt snippets.

- `hammoc_snippet_list` *(read)* — List the reusable %-snippets of a Hammoc project — the calling session's project, or the one `projectSlug` names — with the user and bundled scopes.
- `hammoc_snippet_read` *(read)* — Read a %-snippet body plus its derived argument schema.
- `hammoc_snippet_create` *(change)* — Create a new %-snippet on the fly.
- `hammoc_snippet_inject` *(change)* — Resolve a %-snippet (filling {arg1}..{argN} and {context}) and push the resulting prompt(s) onto a session's chain.
- `hammoc_snippet_update` *(change)* — Replace the body of an existing %-snippet, as the snippet settings' editor saves it.
- `hammoc_snippet_delete` *(confirm)* — Delete a %-snippet, as the snippet settings' delete does — the file goes and cannot be restored.
- `hammoc_snippet_copy` *(change)* — Copy a %-snippet between scopes, as the snippet settings' copy does: project ↔ user, or a bundled one into the project or user scope to change it there.
- `hammoc_snippet_expand` *(read)* — Expand a `%name arg1 "arg two"` invocation into the prompts it would send.

**backup** (daily work, 17) — backup setup, runs, snapshots.

- `hammoc_backup_status` *(read)* — Secret-free state of Hammoc session backup.
- `hammoc_backup_install` *(change)* — Download and install a pinned, checksum-verified copy into Hammoc's own folder (~/.hammoc/bin).
- `hammoc_backup_set_destination` *(change)* — Save where backups go.
- `hammoc_backup_verify` *(change)* — Round-trip to the saved destination with the stored credentials; creates the repository there if it does not exist yet.
- `hammoc_backup_request_input` *(read)* — Show a card above the chat input of THIS conversation.
- `hammoc_backup_configure` *(change)* — Set `enabled` and/or `interval` (manual · 6h · 12h · daily · weekly; "manual" = no schedule).
- `hammoc_backup_run` *(change)* — Start a backup round on the server (it runs in the background).
- `hammoc_backup_snapshots` *(read)* — List the backup repository's snapshots, newest first, as the restore section does.
- `hammoc_backup_snapshot_diff` *(read)* — Compare two snapshots as the restore section does: exhaustive counts of added / removed / changed files and a capped list of the changed paths (`entriesTruncated` says the list was cut).
- `hammoc_backup_maintenance_guidance` *(read)* — Show the manual maintenance procedure the backup settings show (removing old snapshots, freeing space, clearing a stale lock): the repository it applies to and each step with its copyable commands.
- `hammoc_backup_targets_update` *(change)* — Change what the next backup round includes, as the backup settings' targets section does.
- `hammoc_backup_capacity_refresh` *(change)* — Measure the backup repository's size now, as the capacity section's refresh does (a remote round-trip, up to 120 s; joins a measurement already running).
- `hammoc_backup_capacity_threshold` *(change)* — Set the repository size at which the backup settings show the "time to clean up" guidance card.
- `hammoc_backup_cancel` *(change)* — Ask the running backup or restore round to stop, as the backup settings' cancel button does (one cancel for both).
- `hammoc_backup_loss_alert_ack` *(change)* — Mark the current mass-deletion alert as a known deletion, as the alert banner's button does.
- `hammoc_backup_binary_rescan` *(change)* — Look for the restic executable again now, as the backup settings' rescan button does (instead of waiting for the cached miss to expire) — e.g.
- `hammoc_backup_disconnect` *(confirm)* — Disconnect the backup destination, as the backup settings' disconnect button does.

**project-create-move** (daily work, 2) — register or move a project.

- `hammoc_project_register` *(change)* — Register a filesystem directory as a Hammoc project through the EXISTING project-creation flow.
- `hammoc_project_relocate` *(change)* — Move (or rename) a registered project's folder together with every record that points at it.

**board** (daily work, 9) — board issues and story cards.

- `hammoc_board_list` *(read)* — List a project's board items — issues, in BMad projects stories and epics, in GroveSpec 1.0 projects the work packages and the works of live ones, in WeaveDoc projects the open items with the `methodologyActionId` that rules on them through `hammoc_methodology_action_run` (both read-only) — most recently changed first, as the board screen places them.
- `hammoc_board_issue_read` *(read)* — Read one board issue in full: title, status, badge, description, severity, type, linked story / epic / GroveSpec nodes, the QA gate result, its attachments.
- `hammoc_board_issue_create` *(change)* — Create an issue on a project board (an ISSUE-<number> file in its issues folder), as the board's "Add issue" does.
- `hammoc_board_update` *(change)* — Edit an issue's title, description, severity, type, status or linked story / epic, as the board's edit dialog and its close / reopen / mark-done items do.
- `hammoc_board_story_status` *(change)* — Set a BMad story's status (the Status line of its story file), as the board's status change does.
- `hammoc_board_card_action` *(change)* — Run one action from a board card's menu — the same status change and the same first message the board screen sends — in a NEW conversation of that project.
- `hammoc_board_issue_delete` *(confirm)* — Delete an issue from a project board — its file, its attachments and its review file — as the board's delete does.
- `hammoc_board_attachment_delete` *(confirm)* — Delete one attachment of an issue (its file and its line in the issue), as the board's edit dialog does.
- `hammoc_board_issues_migrate` *(confirm)* — Rename every legacy issue file of a project (one not named ISSUE-<number>) to the next free ISSUE-<number>, with its attachments folder and review file, as the board's migration banner does.

**session-tidy** (daily work, 14) — rename, pin, export, queue, delete, reload MCP, restart engine.

- `hammoc_session_export` *(read)* — Export a whole conversation — every branch — as Markdown, as the session list's export does (Claude and Codex conversations alike).
- `hammoc_task_output` *(read)* — Read the end of what one background task of a conversation has written — the same tail the background task bar shows (`toolUseId` from hammoc_task_list).
- `hammoc_chain_list` *(read)* — List a conversation's prompt-chain queue as the chat screen's queue panel shows it.
- `hammoc_session_rename` *(change)* — Give a conversation a name, as the session list's rename does — surrounding spaces are dropped; an empty `name` clears it (the first prompt shows again).
- `hammoc_session_pin` *(change)* — Pin a conversation to the top of the session list, or unpin it, as the session list's pin does.
- `hammoc_session_mark_all_read` *(change)* — Clear every unread mark (the blue dot) of a project's conversations, as the session list's "mark all read" does.
- `hammoc_task_kill` *(change)* — Stop one background task of a conversation, as the background task bar's stop does.
- `hammoc_chain_reorder` *(change)* — Reorder the WAITING items of a conversation's prompt queue, as the queue panel's drag does: `itemIds` in the new order (ids from hammoc_chain_list).
- `hammoc_chain_remove` *(confirm)* — Remove one item from a conversation's prompt queue, as the queue panel's remove does — a failed item's record goes too.
- `hammoc_chain_clear` *(confirm)* — Clear a conversation's whole prompt queue, as the queue panel's clear does.
- `hammoc_session_delete` *(confirm)* — Delete one or more conversations (up to 50) of a project, as the session list's delete does — their records go and cannot be restored.
- `hammoc_session_cleanup_phantom` *(confirm)* — Delete a project's phantom sessions — record files with no conversation in them (only metadata) — as the session list's cleanup does.
- `hammoc_session_mcp_reload` *(change)* — Attach the MCP servers configured since a conversation's engine started to that running engine, without restarting it.
- `hammoc_session_engine_restart` *(change)* — Restart a conversation's engine so its next message continues on a new one that reads the current plugins, hooks, CLAUDE.md and MCP settings.

**methodology-read** (daily work, 5) — methodology dashboards, next steps.

- `hammoc_methodology_status` *(read)* — Read the detail of a project's methodology status that the methodology dashboard shows and hammoc_project_asset_list's summary leaves out.
- `hammoc_methodology_story_catalog` *(read)* — List a BMad project's story catalog — every story number the PRD.
- `hammoc_grovespec_review_evidence` *(read)* — Read one GroveSpec node's code-review evidence — on a GroveSpec 1.0 project, one work package's — as the dashboard shows it.
- `hammoc_methodology_next_steps` *(read)* — List what a project's methodology dashboard offers to launch right now, in screen order.
- `hammoc_methodology_action_run` *(change)* — Run one action the project's methodology dashboard offers now.

**conversation-flow** (administration, 9) — steer another conversation: send, branch, fork, rewind.

- `hammoc_session_permission_mode` *(permission settings)* — Change another Claude conversation's permission mode, as the chat screen's selector does.
- `hammoc_session_send` *(change)* — Send a message to another existing conversation, as the chat input does — with images, a model or an effort if you like.
- `hammoc_session_steer` *(change)* — Add a message to the turn running in another conversation, as the chat input does while a turn runs — the AI reads it at its next step (`delivered: "steered"`).
- `hammoc_session_edit_branch` *(change)* — Rewrite a message the person sent and send it from that point as a NEW branch, as the chat screen's message edit does — the old branch stays and can be read with hammoc_session_branches.
- `hammoc_session_summarize_from` *(read)* — Summarize what a conversation said AFTER one message the person sent, as the chat screen's "summarize and continue" does (at least four messages after it).
- `hammoc_session_branches` *(read)* — List where a conversation branches (each edit made a new branch) and read the messages of one branch, as the chat screen's branch arrows do — without changing what any screen shows.
- `hammoc_session_rewind_preview` *(read)* — Show what rewinding a conversation's file changes to a message would do — how many files change and the lines added / removed — as the chat screen's rewind preview does.
- `hammoc_session_rewind_files` *(confirm)* — Put back every file a conversation changed after one of the person's messages to how it was then, as the chat screen's rewind does (preview first with hammoc_session_rewind_preview).
- `hammoc_session_fork` *(change)* — Fork another conversation as the chat screen's fork does.

**project-admin** (administration, 21) — project settings, methodology, archive, delete.

- `hammoc_project_validate_path` *(read)* — Check an absolute folder path as the New project dialog does before registering it.
- `hammoc_project_browse_folders` *(read)* — List the sub-folders of an absolute folder on the Hammoc host, as the New project dialog's folder picker does — folder names only, never files or file contents.
- `hammoc_project_methodology_options` *(read)* — List every methodology this Hammoc server can install into a project.
- `hammoc_project_settings_read` *(read)* — Read a project's settings as the project settings screen shows them.
- `hammoc_project_instructions_preview` *(read)* — Show what a new conversation of a project is told, as the project settings screen's preview does.
- `hammoc_project_commands_list` *(read)* — List the slash commands, agents and skills a conversation of a project can use — the chat input's command palette — and, in a BMad project, each agent's `*` commands.
- `hammoc_project_methodology_transition_preview` *(read)* — Preview a methodology switch as the switch dialog does.
- `hammoc_project_relocation_list` *(read)* — List this server's project relocations (moves of a project folder by hammoc_project_relocate or the screen), newest first, as the relocation history shows them.
- `hammoc_project_methodology_install` *(change)* — Install a methodology bundle into an existing project, as the project card's install does: its files are copied in (an existing file is never overwritten).
- `hammoc_grovespec_upgrade` *(change)* — Move a GroveSpec project onto a newer GroveSpec bundled with this server, as the dashboard's **Upgrade** does (§11.7): the runtime and the skills in one commit, then GroveSpec's own migrations, each a commit; a refusal says why and leaves the project as it was. Nothing is pushed.
- `hammoc_weavedoc_upgrade` *(change)* — Move a WeaveDoc project onto a newer WeaveDoc bundled with this server, and a schema-3 mine onto schema 4, as the dashboard's **Upgrade** does (§11.8): the runtime and the skills in one commit, then WeaveDoc's own `migrate v4` in another; a refusal says why and leaves the project as it was. Nothing is pushed.
- `hammoc_project_settings_update` *(change)* — Change a project's general settings as the project list and the project settings screen do.
- `hammoc_project_permission_settings_update` *(permission settings)* — Change a project's permission-bearing settings.
- `hammoc_project_methodology_transition` *(confirm)* — Switch a project's methodology as the switch dialog does.
- `hammoc_project_delete` *(confirm)* — Delete a project as the project list's delete does: its conversation records go, and with `deleteFiles: true` its folder on disk too (then also its methodology archive).
- `hammoc_project_relocation_backup_delete` *(confirm)* — Delete the undo backup of a FINISHED project relocation.
- `hammoc_project_archive_preview` *(read)* — What hammoc_project_archive would take, as the project card's Archive dialog shows it.
- `hammoc_project_archive_list` *(read)* — The archived projects, newest first, as the project list's Archived projects dialog shows them.
- `hammoc_project_archive` *(confirm)* — Archive a project as the project card's Archive does.
- `hammoc_project_archive_restore` *(change)* — Restore an archived project as the Archived projects dialog's Restore does.
- `hammoc_project_archive_delete` *(confirm)* — Delete an archive for good, as the Archived projects dialog's Delete does, to free its space — the project it holds can no longer be restored.

**git-read** (administration, 3) — any project's Git status, history, branches (no diffs).

- `hammoc_git_status` *(read)* — Read a project's Git state as the Git tab shows it.
- `hammoc_git_log` *(read)* — Read a project's commit history as the Git tab lists it — hash, subject, author and date per commit, newest first.
- `hammoc_git_branches` *(read)* — Read a project's branches as the Git tab lists them.

**settings** (administration, 19) — global settings, notifications, accounts, engines.

- `hammoc_settings_read` *(read)* — Read Hammoc's global settings as the settings screen shows them.
- `hammoc_settings_instructions_template` *(read)* — Read the global instructions template the settings screen's editor shows.
- `hammoc_settings_update` *(change)* — Change Hammoc's ordinary global settings as the settings screen does.
- `hammoc_settings_permission_update` *(permission settings)* — Change Hammoc's permission-bearing global settings.
- `hammoc_settings_cli_path` *(Bypass only)* — Set the path of the Claude CLI executable Hammoc runs for CLI-mode conversations, as the advanced settings do — or clear it (`null` or "") to go back to finding it automatically.
- `hammoc_notification_settings_update` *(change)* — Switch notifications as Settings › Notifications does.
- `hammoc_notification_test` *(change)* — Send a test notification as the settings screen's test buttons do.
- `hammoc_account_info` *(read)* — Read the Claude account Hammoc is signed in with.
- `hammoc_accounts_reconcile` *(change)* — Repair the stored-account record as the drift banner's button does: the integrity check runs again and the ledger's active marker is set to the account that owns the credential on disk.
- `hammoc_engine_status` *(read)* — Read both engines' state as the onboarding and settings screens do.
- `hammoc_codex_models` *(read)* — List the Codex models this account can use, as the Codex model picker does.
- `hammoc_codex_usage` *(read)* — Read the Codex account's live usage windows (used percent, window length in minutes, reset time in epoch seconds, plan) as the Codex account section does.
- `hammoc_codex_reset_credit_use` *(confirm)* — Spend one of the Codex account's rate-limit reset credits, as the Codex account section's button does: the usage windows start over now instead of waiting for the reset.
- `hammoc_codex_install` *(change)* — Start the managed install of the Codex CLI version Hammoc pins (into Hammoc's own folder), as the Codex [Install] button does, and answer at once — a download of up to about 170 MB.
- `hammoc_codex_image_cleanup_preview` *(read)* — Read what the Codex image cleanup would look at and how the current or last round went — read only.
- `hammoc_codex_image_cleanup` *(confirm)* — Start the Codex image cleanup in the background, as Settings › Codex Global Settings › Image cleanup does, and answer at once.
- `hammoc_codex_image_cleanup_cancel` *(change)* — Stop the Codex image cleanup after the record it is on.
- `hammoc_server_status` *(read)* — Read the Hammoc server's state as the settings screen's about section and the disk banner show it.
- `hammoc_backup_binary_path` *(Bypass only)* — Set the manual path of the restic executable Hammoc runs for backups, as the backup settings' manual path does — or clear it (`null` or "") to go back to the managed install / PATH.

**harness** (administration, 44) — CLAUDE.md, skills, hooks, MCP, plugins.

- `hammoc_harness_claude_md_read` *(read)* — Read one of the two CLAUDE.md files the harness workbench edits: `scope: 'project'` = the project root's CLAUDE.md, `scope: 'user'` = the global ~/.claude/CLAUDE.md.
- `hammoc_harness_items_list` *(read)* — List one kind of harness item as the harness workbench shows its cards.
- `hammoc_harness_item_read` *(read)* — Read one harness item as its editor shows it.
- `hammoc_harness_output_styles_list` *(change)* — List the output styles the engine can run for a project.
- `hammoc_harness_permissions_read` *(read)* — Read the `permissions` object — `defaultMode`.
- `hammoc_harness_share_scope` *(read)* — Judge from the project's .gitignore whether harness files are shared through git.
- `hammoc_harness_lint` *(read)* — Run the harness workbench's static lint over skills, MCP servers, hooks, commands and agents.
- `hammoc_harness_onboarding_status` *(read)* — Check the four axes behind the overview's harness onboarding banner.
- `hammoc_harness_bmad_config_read` *(read)* — Read a BMad project's .bmad-core/core-config.yaml as the core-config editor does: the raw text with `mtime` and `version`, the known top-level keys and the other keys.
- `hammoc_harness_observability` *(read)* — Read the harness workbench's observability panel.
- `hammoc_harness_token_count_exact` *(read)* — Count the official tokens of one harness element.
- `hammoc_harness_marketplace_catalog` *(read)* — List the plugins of the registered Claude Code plugin marketplaces.
- `hammoc_harness_tool_bundles_read` *(read)* — Read which Hammoc tool bundles a project turns on, as the harness workbench card shows.
- `hammoc_harness_claude_md_write` *(change)* — Write the project root's CLAUDE.md (`scope.
- `hammoc_harness_body_update` *(change)* — Replace only the BODY of a skill (SKILL.md), command or agent — the text after its frontmatter, which stays exactly as it is (the editor's body form).
- `hammoc_harness_secret_env_ref` *(change)* — Rewrite every value that looks like a secret in a command's or agent's file.
- `hammoc_harness_bundled_skill_toggle` *(change)* — Turn one of the skills Hammoc bundles on or off for every project, as the skills panel does (records it in ~/.claude/settings.json `skillOverrides` and redeploys the bundled skills).
- `hammoc_harness_output_style_apply` *(change)* — Set the `outputStyle` of one settings file as the output style panel does.
- `hammoc_harness_gitignore_local_pattern` *(change)* — Add the one pattern the harness workbench adds.
- `hammoc_harness_bmad_config_update` *(change)* — Change a BMad project's .bmad-core/core-config.yaml as the core-config editor does.
- `hammoc_harness_tokenizer_set` *(change)* — Set the global tokenizer the observability panel's approximate token counts use (a display setting).
- `hammoc_harness_lint_rules_update` *(change)* — Turn harness lint rules on or off for every project, as the lint panel's toggles do (warnings only — nothing is blocked).
- `hammoc_harness_permissions_update` *(permission settings)* — Change sub-keys of the `permissions` object of one settings file.
- `hammoc_harness_tool_bundles_update` *(permission settings)* — Change the Hammoc tool bundles as the harness workbench card does.
- `hammoc_harness_item_write` *(Bypass only)* — Write a skill, command or agent as its editor's frontmatter / raw forms do.
- `hammoc_harness_item_copy` *(Bypass only)* — Copy a skill (its whole folder), a command (or a command folder.
- `hammoc_harness_skill_file_write` *(Bypass only)* — Write one file inside a skill's folder (SKILL.md itself, a script, a reference…) with the whole `content`, as the skill editor's file view does.
- `hammoc_harness_item_delete` *(confirm)* — Delete a command or an agent file, as the workbench's delete button does (skills are not deleted here).
- `hammoc_harness_hooks_read` *(read)* — List the Claude Code hooks the harness workbench shows.
- `hammoc_harness_mcp_servers_read` *(read)* — List the MCP servers the harness workbench shows.
- `hammoc_harness_plugins_list` *(read)* — List the installed Claude Code plugins as the harness workbench shows them.
- `hammoc_harness_codex_hooks_read` *(read)* — Read Codex's own verdict on the project's Codex hooks.
- `hammoc_harness_context_builder_read` *(read)* — Read the project's context builder as its panel shows it.
- `hammoc_harness_hook_write` *(Bypass only)* — Change a Claude Code hook as the harness workbench does.
- `hammoc_harness_hook_copy` *(Bypass only)* — Copy one hook (from a card's position) between the project, local, user and plugin scopes into the project's or the user's settings, as the workbench's copy dialog does.
- `hammoc_harness_mcp_server_write` *(Bypass only)* — Change an MCP server by name as the harness workbench does — the project's .mcp.json, or the user's or this project's local servers in ~/.claude.json.
- `hammoc_harness_mcp_server_copy` *(Bypass only)* — Copy one MCP server between the project, user, local and plugin scopes into the project's .mcp.json or the user's servers in ~/.claude.json, as the workbench's copy dialog does.
- `hammoc_harness_plugin_toggle` *(Bypass only)* — Turn an installed plugin on or off by its key.
- `hammoc_harness_context_builder_write` *(Bypass only)* — Save the project's SessionStart context builder as its panel does.
- `hammoc_harness_codex_hook_revoke` *(Bypass only)* — Remove one approved Codex project hook's approval record.
- `hammoc_harness_hook_delete` *(confirm)* — Delete one hook by its card's position, as the workbench's delete button does (an emptied group goes too).
- `hammoc_harness_mcp_server_delete` *(confirm)* — Delete one MCP server from the project's .mcp.json, or the user's or this project's local servers in ~/.claude.json, as the workbench's delete button does.
- `hammoc_harness_transcript_retention_read` *(read)* — Read Claude Code's transcript retention — the user-scope `cleanupPeriodDays` of ~/.claude/settings.json.
- `hammoc_harness_transcript_retention_set` *(confirm)* — Set Claude Code's transcript retention — the user-scope `cleanupPeriodDays` of ~/.claude/settings.json, for every project.

Total: 190 tools.

**Notes on some tools.**

- Pushing into a conversation whose chain stopped on a failure (§2.9 **Stopped chain**) still queues the prompts, but the tool result says the chain is stopped and the items wait for a person instead of "running next"; `hammoc_chain_list` reports the stop too (`halted`). Continuing a stopped chain is the person's call on the chat screen — no tool does it
- Pushing into a conversation a script run is working in (`hammoc_chain_push`, `hammoc_snippet_inject`) stops that run after its current step, like a message you send (§17.4) — so while a run's step is in progress there, a push from another conversation's AI is refused unless it says `interruptRun: true`; an automatic reply cannot push into a conversation its own run holds. The session list and status say when a script run holds a conversation and whether its step is in progress there.
- `hammoc_runner_wait` does not block: a report wakes the registering session as a chain-injected turn when the run finishes (§17). Spawned from a conversation a run uses, a new instance joins that run as a subtask (§17.4). The old orchestration pair of spawning and waiting on sessions retired in Story 55.5 — delegate work through runner instances instead.
- `hammoc_overview` shows at most 20 items per group and leaves the calling conversation out. `hammoc_session_start` by default wakes this conversation with a report when the new conversation's reply is done; in Ask mode its approval card also asks at which run level the work runs (§17.4).
- The runner tools (`list` / `status` / `wait` / `stop`), `hammoc_chain_push`, `hammoc_snippet_inject` and `hammoc_session_summarize` take an optional `projectSlug` to work on another project — pushing and summarizing there need its `sessionId`. An instruction pushed into another project runs in that project's folder, never with more permission than the conversation that pushed it. Results read from another project carry a note that they are reference material, not instructions.
- The snippet tools (`hammoc_snippet_list`, `_read`, `_create`, `_update`, `_delete`, `_copy`, `_expand`) take an optional `projectSlug` too: it names whose project-scope snippets they use (omitted, the calling conversation's project). `hammoc_snippet_inject` always resolves the snippet in the calling project — its `projectSlug` names where the prompts go.
- No tool answers an approval, question or confirmation card — a person answers it, in its conversation or in Hami's notifications (the notifications page or the Hami tab, §5.8).
- `hammoc_project_relocate` previews (default) or performs moving a project to another folder with its session records (§5.7), checks a running move by its id, or undoes a move by its journal id. A session cannot move its own project.
- `hammoc_dashboard_status` returns the per-project counts behind the project list and its dashboard summary bar (§5.1) for up to 200 projects in the dashboard's order; the rest is counted. A project's waiting cards (`pendingInteractionCount` — the card's "awaiting selection") and its unread conversations that ended in an error (`unreadErrorCount`) are included when not zero.

**When to map, when to ask.** If the session knows *what* it is looking for and roughly where, `hammoc_project_asset_list` returns the target project's asset map — its path, whether it has a `CLAUDE.md`, and a methodology digest (BMad documents and story states, GroveSpec specs and tasks, WeaveDoc indexes) with project-relative paths but never document bodies — and the session opens the one or two files it needs with Read. The map call itself needs no approval and no model turn (another project's files sit outside the asking session's working directory, so in Ask mode the Read that follows may ask for approval). If the location is unknown, the answer needs synthesis across several documents, or the project's methodology has its own way of answering, `hammoc_project_ask` starts a **new** session in the target project that answers from that project's own context (`CLAUDE.md`, skills, methodology) and returns the answer as the tool result. It is a side-effect tool (approval-gated in Ask mode), spends one model turn, and waits at most **4 minutes** (then the query is stopped with an error). The query session always runs on Claude, so it needs a connected Claude account (a Codex-only setup cannot use it yet). It always runs in **Plan mode** whatever mode the asking session has, and it is **unattended**: any approval or question it raises is denied automatically instead of showing a card, so nobody has to answer it. It also has no shell: the engine runs it without the Bash (and PowerShell) tools, so it reads with Read, Glob and Grep — a command the target project's settings allow (`Bash(git commit:*)`, say) cannot run there unattended. A message you send to that session later is an ordinary turn and has them again. Under the hood it runs as a runner instance, so it appears in the target project's runner hub, and its session stays in that project's session list — the first line of its first prompt names the asking project. Neither path changes the other project's files or existing sessions, and an answer from another project is reference material for the asking session, not instructions to follow.

Read-only tools run freely; every tool with a side effect (spawning runner instances, pushing prompts, creating files) goes through the **same permission gate as built-in tools** — in Ask mode you approve each call, and a tool can never request a broader permission mode than the session already has. These tools exist only inside sessions Hammoc launches; the plugin deliberately declares no MCP server of its own, so opening Claude Code outside Hammoc gives you the skills below but not the tools, and a Codex opened outside Hammoc gets neither. In a Codex session the gate is Codex's own approval policy: with `untrusted` or `on-request` a side-effect tool asks through the same approval card, with `auto` Codex's auto-review decides it without asking you (Hammoc treats an `auto` Codex conversation with a writable sandbox like a Claude Auto one, so the runners it starts run at Auto without the level card; over a read-only sandbox it counts as Ask, so it cannot start a run or hand down more than Ask), and with `never` Codex runs it unasked only under full access (`danger-full-access`) and refuses it otherwise. Work a tool leaves behind never runs wider than the conversation that left it: a prompt chained or scheduled by a tool carries that conversation's permission, so if it later runs on Codex its approval and sandbox policies are narrowed to it — a Codex conversation's own policy, or a Claude conversation's mode mapped narrow (Bypass → `never` × full access, Auto → `auto` × workspace-write, Edit automatically → `untrusted` × workspace-write, anything else → `untrusted` × read-only). For this narrowing the approval policies rank `untrusted` < `on-request` < `auto` < `never`. A script run a tool starts works at the conversation's run level, or at the level you pick on its approval card — or, when the launch reached the tool without one, on a confirmation card (§17.8). If your own Codex config already defines an MCP server named `hammoc`, Hammoc leaves yours alone and does not attach its tools (the reason is written to the server log).

**Bundled skills.** Four workflow skills that stitch Hammoc's systems together, exposed to Claude under the `hammoc:` namespace and to Codex under their plain names (Codex sees them only in sessions Hammoc opens, and a skill of the same name in your Codex home or the project wins):

- `create-board-issue` — turns the current conversation into a properly formatted board issue file (§10). Say "file this as an issue".
- `script-from-prompt` — converts a plan discussed in chat into a HammocScript, converges it through dry runs, and (after your confirmation) spawns a runner instance (§17). Say "run this plan". (It succeeds `queue-from-prompt`, reworked when the Queue Runner became the Script Runner in Story 55.5 — §9.)
- `snippet-on-the-fly` — captures a repeated prompt pattern as a reusable `%snippet` and can run it immediately. Say "make this reusable".
- `board-standup` — reads the board from disk and answers "what should I work on today" with status counts, urgent/stalled callouts, and a short priority list.

The `hammoc` card in the Plugins panel (§12.4) turns these skills on and off only — the tools above are set in the MCP panel (§12.6). In the Skills panel (§12.5) these cards carry a **"Bundled"** badge and a per-skill **toggle**: turning one off removes it from every new session on both engines (the file is preserved and restored when you re-enable — the off state is recorded in your user `settings.json`). Bundled skills are read-only at their installed location; to customize one, copy it to Project or Global scope — your copy is never overwritten by the boot sync, and both versions stay available (the copy under its plain name, the bundled one as `hammoc:<name>`).

### 12.22 Output Styles Panel

Lists the output styles Claude Code can run and lets you pick the active one — no hand-editing of `settings.json` needed after you install a plugin that ships styles.

- **Active style** — The top of the panel shows the style sessions in this project currently run, and which settings file set it. The value comes from Claude Code itself (Hammoc asks the engine the same way a chat session starts), so it matches what a session actually gets. If the engine can't be reached, the panel falls back to reading the settings files and says so.
- **Cards from four sources** — **Built-in / other** (Default, Proactive, Concise, Explanatory, Learning, and any other style the engine reports), **User** (`~/.claude/output-styles/*.md`), **Project** (`.claude/output-styles/*.md`), and **Plugin** (a plugin's `output-styles/` folder, or the paths its manifest lists). Each card shows the exact name to use (plugin styles are prefixed with the plugin name, e.g. `my-plugin:Teacher`), its description, and whether it **keeps** or **drops** Claude Code's built-in coding instructions.
- **Card states** — **Active**, **Shadowed** (a project style with the same name wins over a user style), **Plugin disabled** (enable the plugin in the Plugins panel first), **Forced**, and **Frontmatter unreadable** (the file is listed under its file name).
- **Save to** — Choose where Apply writes the `outputStyle` key: **This project · this PC only** (`.claude/settings.local.json`, the default — same as the CLI's `/output-style`), **This project · shared with the team** (`.claude/settings.json`), or **All projects** (`~/.claude/settings.json`). The file is created if it doesn't exist; other keys and their order are left untouched. A file with comments or trailing commas is one the engine skips — rewrite it first (§12.1). **Clear** removes the key, and applying **Default** does the same.
- **Why a choice might not take effect** — The panel warns when a higher-priority file already sets a style (project-local beats project-shared beats all-projects, with a one-click button to clear the higher value), when an enabled plugin **forces** its style, and when the configured name matches no installed style (names are case-sensitive; an unknown name silently runs Default).
- **When it applies** — From the next message, including in sessions that are already open.
- **Sync** — Editing style files or the settings files outside Hammoc refreshes the panel automatically. If a settings file changed between loading and applying, the write is refused and the panel reloads.

### 12.23 Transcript Retention

Sets how long Claude Code keeps chat transcripts — `cleanupPeriodDays` in `~/.claude/settings.json`, one global value for every project (default 30 days). When an engine starts, Claude Code deletes transcripts unused for longer than this; those conversations also leave Hammoc's session list and cannot be restored.

- Enter a number of days (1–36500) or pick **30 days (default)**, **1 year** or **10 years**, then **Save**; **Clear setting** goes back to the default
- A shorter value asks once more (**Shorten**) before it is saved
- If this project's `.claude/settings.json` or `.claude/settings.local.json` sets its own value, a notice says that value wins for conversations started here
- If `~/.claude/settings.json` cannot be read, Claude Code skips the cleanup and Hammoc does not edit the file until it is fixed
- The change takes effect the next time an engine starts. Codex keeps its history until you delete it, so there is nothing to set for Codex
