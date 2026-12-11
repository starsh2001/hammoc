<p align="center">
  <img src="logo/Hammoc-Header.png" alt="Hammoc" width="480">
</p>

<p align="center">
  <strong>Kick Back. Tap. Ship.</strong><br>
  Build and evolve software with Claude, Codex, or both — from your browser.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/hammoc"><img src="https://img.shields.io/npm/v/hammoc" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/hammoc"><img src="https://img.shields.io/npm/dm/hammoc" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/starsh2001/hammoc" alt="license"></a>
</p>

<p align="center">
  <a href="docs/MANUAL.md"><strong>User Manual</strong></a> ·
  <a href="#quick-start"><strong>Quick Start</strong></a> ·
  <a href="#features"><strong>Features</strong></a>
</p>

---

## What is Hammoc?

Hammoc is an open-source, browser-based tool for building and maintaining software with AI agents. Discuss what you want, inspect the implementation, review the result, and carry those decisions into the next change — in the same project.

Use **Claude, Codex, or both**. Either engine can plan, implement, or review; you choose the roles for each task. Work interactively when a decision needs your input, and use **Script Runner** or methodology loops to delegate repeatable work. Engine-specific features differ; see the [Codex guide](docs/MANUAL.md#227-codex-engine-sessions).

Conversations, files, Git, a project board, terminals, and execution records share one workspace on PC and phone. Use it with your existing repository, with or without a structured methodology. **GroveSpec** connects requirements, task progress, and review records; **WeaveDoc** organizes source-backed document work; **BMAD-METHOD V4** provides agent and story workflows.

> Built with Hammoc: its creator reports developing most of Hammoc inside Hammoc, and 100% of Hammoc Launcher through GroveSpec's autonomous agent loop.

---

## Quick Start

### Prerequisites

- **Node.js** >= 22.0.0 (latest Node 22 patch release recommended)
- A modern browser (Chrome, Firefox, Safari, or Edge)
- **At least one connected AI engine** — Claude, Codex, or both:
  - **Claude:** Connect a Claude account or enter an Anthropic API key during onboarding. Hammoc includes the Claude runtime; a separate Claude Code CLI installation is not required.
  - **Codex:** Press **Install** during onboarding — Hammoc downloads its own pinned copy of Codex (a download of up to about 170 MB, kept under `~/.hammoc/bin/codex`) — then connect your ChatGPT account. A separately installed Codex CLI is not required; an existing Codex sign-in is detected.

Keep npm's optional dependencies enabled for **Script Runner** support. If Hammoc starts but scripts are unavailable, see [Script Runner troubleshooting](docs/MANUAL.md#16-troubleshooting).

### Install & Run

```bash
# Run directly (no global install needed)
npx hammoc

# Or install globally
npm install -g hammoc
hammoc
```

Open http://localhost:3000 in your browser. First launch guides you through a multi-step onboarding wizard (display name, password, engine connection, project selection). Choosing the first password (at least 12 characters) asks for the one-time **setup code** printed in the terminal where you started the server and in its log file; opening the setup link printed next to it fills the code in. Connecting either Claude or Codex is enough to continue; you can connect the other later in Settings → Account.

### CLI Options

```
hammoc [options]

Options:
  --port <number>        Port to listen on (default: 3000, env: PORT)
  --host <string>        Host to bind to (default: 0.0.0.0, env: HOST)
  --trust-proxy          Enable reverse proxy support (env: TRUST_PROXY)
  --cors-origin <url>    Restrict CORS to specific origin (env: CORS_ORIGIN)
  --reset-password       Reset the admin password
  -h, --help             Show this help message
  -v, --version          Show version number
```

### Mobile Access

Fully responsive. Access from your phone or tablet at `http://<your-ip>:3000` on the same network.

### PWA (Progressive Web App)

Hammoc can be installed as a standalone app on your PC or mobile device.

- **PC (localhost):** Open `http://localhost:3000` in Chrome → click the install icon in the address bar. No extra setup needed.
- **Mobile (local network):** Requires HTTPS. See the [HTTPS Setup](#https-setup-for-mobile-pwa) section below.

> ⚠️ **Security Notice**
>
> Hammoc is designed for **local network / VPN use**. While it includes security hardening for external exposure (see [Remote Access](#remote-access) below), it has not undergone a formal security audit. For maximum safety, run behind a **trusted VPN** (e.g., Tailscale, WireGuard).

### Remote Access

Anyone signed in to Hammoc can run commands on this computer through chat, so the password is what stands between the network and your machine. Before opening Hammoc beyond your own network, prefer a VPN (e.g. Tailscale) or a sign-in check in front of the tunnel (e.g. Cloudflare Access), and use a long, random password.

If you expose Hammoc through a reverse proxy or tunnel (Cloudflare Tunnel, nginx, etc.):

```bash
npx hammoc --trust-proxy --cors-origin https://hammoc.yourdomain.com
```

When the proxy runs on the same computer, add `--host 127.0.0.1` too, so the port can be reached only through the proxy.

- **`--trust-proxy`** — Reads the real client IP from proxy headers (X-Forwarded-For, X-Real-IP, CF-Connecting-IP — in that order) sent by a proxy on the same computer, for login throttling and local-network-only features, and sends HSTS
- **`--cors-origin`** — Names the public address your browser uses. Hammoc accepts state-changing requests and WebSocket connections only from its own address; behind a proxy that rewrites the `Host` header (nginx by default), set this to that address. Cloudflare Tunnel, ngrok, and Caddy pass the `Host` header through

> Apart from sign-in throttling, Hammoc does not rate-limit requests itself. Configure traffic shaping at your reverse proxy / WAF (e.g. nginx `limit_req`, Cloudflare WAF) — the layer that owns the real client IP and topology.

**Security features (always active):**
- Helmet.js security headers (CSP, X-Frame-Options, X-Content-Type-Options; HSTS with `--trust-proxy`)
- Session cookies marked `Secure` whenever the connection is HTTPS
- Pages from other origins — other sites, or another port on the same host — cannot act on Hammoc or open its WebSocket, even in a signed-in browser
- The first password can only be chosen with the setup code from the server console
- Changing the password signs out every other session at once, including open connections
- Login brute-force protection: 5 failed attempts lock that client out, each repeat lockout doubles (30 seconds up to 15 minutes), and at most 100 failed attempts per hour are accepted across all clients
- Server management APIs restricted to the local network; terminal access restricted to local network IPs
- IP validation with strict format checking and `net.isIP()` verification
- XFF spoofing protection (rightmost IP parsing)
- `~/.hammoc/config.json` (password hash, session key) readable by your user account only
- Debug endpoints disabled in production

---

## Features

### Why Hammoc?

| What you need to do | How Hammoc helps |
|---|---|
| Turn an evolving idea into concrete work | Discuss requirements, answer agent questions, and inspect changes in the project workspace |
| Choose the right engine for a task | Use Claude or Codex independently, or combine their sessions in a script |
| Delegate repeatable work | Run scripts with loops, branches, and parallel work; follow execution records back to the conversations |
| Keep developing after the first implementation | Revisit requirements, task and review records, issues, conversations, and Git changes |
| Follow work from another screen | Open the same host's workspace from a PC or phone |

### Chat Interface

Real-time conversations with Claude or Codex through a rich web UI. The list below includes Claude-specific capabilities; see the [Codex guide](docs/MANUAL.md#227-codex-engine-sessions) for engine differences.

- **Streaming responses** — Messages appear progressively as Claude generates them
- **Markdown rendering** — Full markdown support with syntax-highlighted code blocks, copy buttons, and inline HTML rendering
- **Mermaid diagram viewer** — Render `mermaid` code blocks in a fullscreen viewer with zoom controls
- **Attachments** — Attach up to 5 files per message: PNG, JPEG, GIF, WebP images, PDF documents (Claude), and text/code files saved into the project for the engine to read
- **Tool call visualization** — See what tools Claude uses, with inputs, outputs, and execution time
- **Diff viewer** — Side-by-side file diff display for code changes
- **Extended thinking** — View Claude's reasoning process in collapsible blocks
- **Message edit** — Edit previous messages to branch the conversation into alternative paths
- **Summarize & Continue** — Compress long conversations with AI-generated summaries
- **Code rewind** — Restore project files to any earlier point in the conversation
- **Session fork** — Branch into a new session from any assistant response
- **Conversation branching** — Navigate between branches with pagination controls, and browse all branches in a read-only viewer
- **Prompt history** — Navigate previous inputs with arrow keys
- **Prompt chaining** — Queue up to 50 prompts by default (configurable, 1–500) for sequential execution (server-synced, multi-browser, drag-to-reorder)
- **Voice input** — Dictate messages using browser speech recognition (Chrome, Edge, Safari)
- **Context usage monitor** — Track token usage and cost in real-time, with auto-compact on context overflow (master switch in Settings)
- **Background task wait card** — When Claude runs background tasks, an amber card shows elapsed time and pending count with an optional Stop button
- **Abort generation** — Stop responses with the abort button or ESC key

### Session Management

- **Session list** — Browse past conversations with preview, message count, and date
- **Session search** — Search by name, ID or first prompt, or tick a box to search conversation content (server-side)
- **Session export** — Download any conversation (all branches, tool calls, thinking) as a Markdown file
- **Session renaming & deletion** — Keep conversations organized
- **Quick session panel** — Access sessions without leaving the chat
- **Active streaming indicator** — See which sessions are currently active
- **Pending question indicator** — Spot sessions awaiting user input at a glance

### Slash Commands, Snippets & Favorites

- **Command palette** — Type `/` to browse available commands with autocomplete
- **Prompt snippets** — Type `%` to insert reusable prompt templates with argument substitution, context blocks, and multi-prompt chaining
- **Snippet hierarchy** — Project, global, and bundled snippets with override support
- **Favorites bar** — Pin up to 20 frequently used commands above the input
- **Star favorites** — Mark up to 10 star commands for quick access
- **Drag-to-reorder** — Customize favorite command order
- **Agent-specific commands** — Context-aware commands per BMad agent

### Model & Permission Control

- **Model selector** — Choose between Claude Fable, Opus, Sonnet, and Haiku models (Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5 and earlier) with the model name on the button; 1M context is locked on for Opus 5.5/5, Sonnet 5.5/5, Haiku 5.5 and Fable, and opt-in for Sonnet 4.6; credit-billed models are gated behind an explicit opt-in with a Credit badge (plan- and quota-aware — Fable is credit-billed on Pro / Team Standard, and on Max / Team Premium once its 50% weekly allowance is spent)
- **Thinking effort** — Adjust reasoning intensity (Low / Medium / High, plus XHigh and Max on newer models such as Opus 5.5, Sonnet 5.5, Haiku 5.5, and Fable)
- **Claude permission modes** — Ask, Edit automatically, Plan, Auto (default), or Bypass; Auto needs a model that supports it. Codex uses its own approval and sandbox controls.
- **Claude connection** — Claude conversations use the bundled Claude Agent SDK. Connect your account or API key in-app; the separate interactive Claude CLI conversation mode is currently unavailable
- **OpenAI Codex** — Choose Codex for new sessions, with Codex-native sandbox/approval/model controls, Script Runner sessions (`api.session({ engine: 'codex' })`), a board / dashboard run-engine selector, and forking. Press **Install** to get Hammoc's own pinned copy of Codex, then connect your ChatGPT account in-app — onboarding or Settings → Account — via a device-auth flow that works from any device. Claude is optional
- **Default engine & hand-over** — Pick the engine new conversations start on; optionally, a message that fails on a usage limit or engine error moves to the other engine in a new conversation
- **Per-project overrides** — Different settings per project

### Project Management

- **Project list** — Browse all projects with session counts and last activity
- **Project dashboard** — Real-time status: active chats, running scripts, terminals
- **Project creation** — Create new projects with a visual directory picker (Browse) and an optional methodology (GroveSpec, WeaveDoc, or BMAD-METHOD V4)
- **Moving a project** — Move or rename a project's folder together with every record that points at it (Claude and Codex conversations, settings, runner records, schedules), rolled back automatically if anything fails
- **Per-project Settings tab** — Each project carries its own Settings tab (model, permission, budget) plus the Harness Workbench (see below). No more switching to the global Settings page and picking a project from a dropdown
- **Hide/unhide projects** — Keep the list clean

### Harness Workbench

Edit the `.claude/` configuration tree from inside Hammoc — no need to hand-edit JSON or Markdown on disk.

- **Plugins, Skills, MCP, Hooks, Slash Commands, Sub-agents** — Card-grid panels for each, with project ↔ global copy actions and conflict dialogs
- **CLAUDE.md editor** — Two-column edit of project and global instruction documents with live Markdown preview
- **Snippets & Favorites** — Manage Hammoc `%snippets` (project / global / bundled) alongside Claude Code slash-command favorites in a single panel
- **Share badges + mode banner** — See at a glance which files are git-tracked vs local, so you know which edits will reach teammates
- **Static lint (7 rules)** — Surfaces duplicate names, invalid hook regex, missing env vars, malformed MCP URLs, non-standard agent tools, etc.; per-rule on/off preferences and a one-click **Fix** that hands the broken file to Claude in a new session
- **Secret-on-shared guard** — Blocks plaintext API keys / tokens from sneaking into committed config files, with one-click "move to local sibling" remediation
- **Bundle Export / Import** — Pack the entire workbench (5 domains + `CLAUDE.md` + snippets) into a single `.zip` with a chosen secrets policy (exclude / env-ref placeholders / explicit with multi-layer guards), import on another machine with a per-item conflict preview — round-trip identical, ideal for Mode B projects where `.claude/` is git-ignored
- **Fullscreen editor overlay** — Maximize any body field (skill, command, agent, CLAUDE.md, snippet) into a fullscreen CodeMirror
- **BMad core-config editor** — Form-based editing of `.bmad-core/core-config.yaml` (paths, flags, sharding) for BMad projects, with a raw-YAML fallback
- **Context Builder** — Auto-injects reference files and dynamic variables (current branch, active story, recent commits…) into every new session (Claude via a generated SessionStart hook, Codex via the new conversation's instructions)
- **Observability** — MCP/tool call timeline and aggregates, plus per-element token attribution against the model's context window
- **Plugin marketplace** — Browse plugins from registered marketplaces with copy-paste install/uninstall command guides
- **Hammoc plugin (built-in)** — Auto-installed on every boot: 178 `hammoc_*` MCP tools in 15 bundles that let the Claude and Codex sessions Hammoc opens operate Hammoc itself — status, delegating work to other projects, Script Runner, schedules, snippets, backup, the board, conversations, methodology, Git status, settings and the harness workbench. Each project picks which bundles its conversations get; every tool is graded (read / change / permission settings / Bypass only / confirm) against the calling conversation, so a tool never does more than that conversation could do itself, and a change only a person may allow raises a **confirmation card** instead of failing. Plus 4 bundled workflow skills (`create-board-issue`, `script-from-prompt` — the successor of `queue-from-prompt`, `snippet-on-the-fly`, `board-standup`) with a "Bundled" badge and per-skill disable

### File Explorer & Editor

- **Grid & List views** — Finder-style grid or traditional list layout
- **Tree navigation** — Directory hierarchy with breadcrumbs
- **Text editor** — Syntax highlighting with save (Ctrl+S) and binary file download
- **Markdown & HTML preview** — Toggle between edit and preview modes (`.md` rendered inline, `.html` in a sandboxed frame)
- **Image viewer** — Full-screen viewer with zoom, fit-to-screen/width/height and 1:1 toggles, touch gestures (pinch, swipe, pan), and multi-image navigation across attachments or folder siblings
- **PDF viewer** — In-app fullscreen PDF rendering with page navigation, zoom, and download
- **External change detection** — Editor alerts you when an open file is modified or deleted on disk, with reload / overwrite options for stale-write conflicts
- **File operations** — Create, rename, and delete files and folders

### Git Integration

- **Status panel** — Staged, unstaged, and untracked changes at a glance
- **Stage & commit** — Stage files individually or all at once, write commit messages
- **Branch management** — Create, switch, and view branches
- **Pull & Push** — Sync with remote repositories
- **Quick Git panel** — Lightweight Git access from the chat view
- **AI-assisted split-commit** — One-click chip delegates "split this messy working tree into logical commits" to Claude in a fresh session (available in both the full Git tab and the Quick Git panel)
- **Git environment detection** — Actionable UI when Git is not installed or authentication fails

### Terminal

- **PTY emulation** — Full terminal emulation powered by xterm.js with a touch-first input model: read-only viewport, dedicated input bar, quick-key buttons (arrows, Tab, Esc, Ctrl combos), and mobile touch selection with drag handles
- **CJK / IME support** — Korean, Japanese, and Chinese input via Input Method Editor with composition preview
- **Multiple tabs** — Run several terminal sessions simultaneously
- **Security** — Reachable from the local network only; the `TERMINAL_ENABLED` environment variable turns the terminal off

### Script Runner (Batch Automation)

Automate multi-step work with scripts that drive sessions for you. The Script Runner is what the **Queue Runner** became: the line-by-line `@`-directive queue format was reworked into **HammocScript** — plain JavaScript with one extra `api` object — so loops, branching, and parallel work are ordinary code instead of special commands.

- **Runner hub** — A per-project Script Runner tab listing every script instance with its status; run saved scripts (`.hammoc-scripts/<name>.hm.js`) or type ad-hoc source, in an editor with API lint, `api.` autocomplete, and a built-in API reference
- **Dry run** — Preview a script against mock responses before spending a single turn: no instance, no session, just the would-be result and execution tree
- **Execution control** — Pause, resume, and abort; a paused or error-stopped instance can be edited in place and resumed, replaying what already ran and continuing from where the script changed
- **Execution tree** — Watch each instance's calls as a live tree with links to the real conversations it drove, plus the script's own progress lines (`api.log`)
- **Parameters** — A saved script declares its parameters in a header comment and gets a generated invocation form
- **Story launcher** — Pick stories extracted from your PRD and a parameterized script, and generate a sequential driver script (the successor of the Queue Runner's story-based queue generation)
- **Parallel branches, child scripts, Codex sessions** — `api.parallel`, `api.run`, and `api.session({ engine: 'codex' })`
- **Run level & your messages** — Every run works at a run level (Auto or Bypass) fixed when it starts, so it never waits for an approval; you can still type into a run's conversation — your message goes into the reply being written, and the run stops after that step until you resume it
- **Agent-driven** — Claude can spawn and watch instances through the `hammoc_runner_*` tools, and the `script-from-prompt` skill turns a plan discussed in chat into a script

> **Coming from the Queue Runner?** Existing `.qlaude-queue` files are kept on disk untouched. What queue scripts did with `@new`, `@save`/`@load`, and `@loop`/`@jumpif` is now `api.session()`, `saveAs()`/`api.session({ name })`, and plain JavaScript control flow — see [User Manual §9](docs/MANUAL.md#9-queue-runner) for the full mapping.

### Project Board (Issue Tracking)

- **Kanban board** — Visual cards across customizable status columns; issue cards show a `#N` prefix matching their `ISSUE-N.md` file
- **List view** — Tabular alternative with sorting and filtering
- **Issue types** — Bug, Improvement
- **Severity levels** — Low, Medium, High, Critical
- **Status workflow** — Issues: Open → In Progress → Ready for Done → Done → Closed (or Promoted to a story); BMad stories follow their own flow with a QA gate
- **Mobile Kanban** — Touch-optimized board for small screens

### Hami — Your Assistant Across Projects

- **One place to talk to** — Ask how things stand across all your projects, hand new work to another project, watch a run, and answer the approval, question and confirmation cards other conversations are waiting on — without opening each project
- **Hami card & screen** — The project list's Hami card, a Hami tab in the quick panel (`Alt+H`), and a dedicated screen with to-decide, unread and runs pages
- **Engine order & hand-over** — Choose which engine Hami starts on; when one engine is stuck, the message moves to the other

### Schedules & Auto-Resume

- **Prompt schedules** — Book a prompt for later — one-time, daily, weekly, or every N hours — into an existing conversation or a new one; AI sessions can book their own follow-ups within your permission
- **Auto-resume after a usage limit** — With the switch on, a Claude conversation or script run stopped by a usage limit resumes after the reset; a second switch retries after a temporary server error

### Session Backup

- **restic backups** — Back up Claude transcripts, Codex rollouts and Hammoc's own records to a local folder, a NAS (SFTP / FTP / WebDAV) or S3-compatible storage you control, on a schedule, with restore and a mass-deletion alert; credentials never leave your machine
- **Let Hami set it up** — A guided conversation walks you through the destination

### Settings

- **Theme** — Dark, Light, or System, each with three presets, optionally synced across devices
- **Language** — English, 中文, 日本語, 한국어, Español, Português
- **Chat timeout** — 1m, 3m, 5m (default), 10m, 30m for Claude turns (Codex turns have no inactivity timer)
- **Web Push & Telegram notifications** — Get notified on permission requests, completions, errors, and backup results; while you are looking at a conversation, its alerts are held back unless you choose to always notify
- **Display name** — Set a preferred name for the agent to use when addressing you
- **Claude account & usage** — In-app Claude sign-in, multi-account management (add/switch/remove), and live usage monitoring: 5h / 7d windows, per-model weekly caps, and extra-usage credit balance
- **ChatGPT account (Codex)** — In-app sign-in and usage for Codex
- **System prompt editing** — Add your own instructions on top of Hammoc's managed base prompt (Claude), with separate Codex instructions
- **Advanced** — Server restart, software updates, SDK parameters (thinking tokens, turns, budget)

---

## Methodology Workflows

Methodologies are optional. Hammoc bundles **GroveSpec**, **WeaveDoc**, and **BMAD-METHOD V4**, with one active methodology per project. Their commands and skills are available to both Claude and Codex.

- **GroveSpec** — Inspect requirements, the task tree, review records, human decisions, and change-impact rechecks. Launch the next skill from a recommendation or run an Ask/Auto loop through Script Runner. Choose the engine for the work. The dashboard observes the artifacts; the skills perform updates.
- **WeaveDoc** — Browse source-linked truths, materials, documents, conflicts, and items waiting on a human. Launch the next document-work skill with either engine. WeaveDoc's workflow differs from GroveSpec's development loop.

<a id="bmad-method-v4-integration"></a>

### BMAD-METHOD V4

[BMAD-METHOD](https://github.com/bmad-code-org/BMAD-METHOD) provides structured agent, document, and story workflows:

- **One-click BMad setup** — Initialize `.bmad-core` in any project with version selection
- **BMad Agent switching** — Instantly switch between agents (SM, PM, Architect, Dev, QA, PO, etc.) in chat with a single tap
- **Slash commands per agent** — Context-aware `/commands` that change based on the active BMad agent
- **PRD → batch script automation** — Generate a Script Runner driver script directly from your PRD stories with the story launcher
- **Project overview dashboard** — Visual status showing PRD completion, epic progress, and story status
- **Kanban board integration** — Track epics and stories with status workflow, promote/validate actions
- **Story workflows** — Start development, request QA, and apply fixes — all through the board UI

For detailed BMAD-METHOD documentation, visit the [official repository](https://github.com/bmad-code-org/BMAD-METHOD).

---

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Enter` | Send message (desktop) |
| `Shift+Enter` | New line in message |
| `ESC` | Abort generation |
| `Ctrl+S` | Save file in editor |
| `Ctrl+=` `Ctrl+-` | Terminal font size |
| `Ctrl+0` | Reset terminal font size |
| `%` | Open snippet autocomplete palette |
| `↑` / `↓` | Navigate prompt history |
| `Shift+Tab` | Cycle the permission mode (Codex: the approval policy) |
| `Alt+1/2/3/4` | Toggle quick panel (Sessions/Files/Git/Terminal) |
| `Alt+H` | Open / close Hami |

The full list is in [User Manual §14](docs/MANUAL.md#14-keyboard-shortcuts).

---

## Architecture

Hammoc is a monorepo with three packages:

```
hammoc/
├── bin/hammoc.js             # CLI entry point
├── packages/
│   ├── shared/                    # Shared types, constants, utilities
│   ├── server/                    # Express + Socket.io backend
│   └── client/                    # React + Vite frontend
└── scripts/
    └── postinstall.cjs            # Shared package linker
```

**Tech Stack:**
- **Frontend:** React 18, Vite, Tailwind CSS, Zustand, Socket.io Client, xterm.js
- **Backend:** Node.js, Express, Socket.io, node-pty, Claude Agent SDK, Codex app-server (managed copy), isolated-vm (Script Runner)
- **Shared:** TypeScript, Zod validation

---

## Development

Use Node.js 22.13.0 or later on the Node 22 line for the development toolchain. Build the shared package before starting the server and client for the first time:

```bash
git clone https://github.com/starsh2001/hammoc.git
cd hammoc
npm install
npm run build -w packages/shared
npm run dev
```

When editing the shared package, run `npm run dev -w packages/shared` in another terminal to keep its build up to date.

| Command | Description |
|---------|-------------|
| `npm run dev` | Start the server and client in development mode |
| `npm run build` | Build all packages for production |
| `npm start` | Run server in production mode |
| `npm test` | Run all tests |
| `npm run lint` | Run ESLint on all packages |
| `npm run typecheck` | Run TypeScript type checking |

---

## Data Storage

| Data | Location |
|------|----------|
| App config & password | `~/.hammoc/config.json` |
| User preferences | `~/.hammoc/preferences.json` |
| Saved scripts (Script Runner) | `<project-root>/.hammoc-scripts/<name>.hm.js` (per project) |
| Chain failures | `~/.hammoc/chain-failures/<sessionId>.json` (per session) |
| MCP call log & token cache | `~/.hammoc/observability/` (per project; 90-day retention) |
| Snippets (global) | `~/.hammoc/snippets/` (shared across projects) |
| Snippets (project) | `<project-root>/.hammoc/snippets/` (per project) |
| Harness items (global) | `~/.claude/` (skills, agents, commands, hooks, `CLAUDE.md`, `.mcp.json`, `settings.json`) |
| Harness items (project) | `<project-root>/.claude/` (same layout; project wins on conflict) |
| Prompt schedules | `~/.hammoc/prompt-schedule.json` |
| Script Runner run records | `~/.hammoc/script-runner/` |
| Backup settings | `~/.hammoc/backup.json` (secrets in `~/.hammoc/backup-credentials.json`) |
| Managed Codex copy | `~/.hammoc/bin/codex` |
| TLS certificates | `~/.hammoc/cert.pem`, `~/.hammoc/key.pem` |
| Manual shards (synced) | `~/.hammoc/docs/manual/` and `~/.hammoc/docs/.manual-version` (auto-synced from package on server boot) |
| Internals docs (synced) | `~/.hammoc/docs/internals/` (agent-only mechanism reference; also re-synced on package version change) |
| Session data | `~/.claude/projects/` (Claude) and `~/.codex/sessions/` (Codex) — managed by the engines; `CLAUDE_CONFIG_DIR` / `CODEX_HOME` move them, and Hammoc follows |

---

## HTTPS Setup (for Mobile PWA)

PWA installation on mobile devices requires HTTPS. Hammoc automatically starts in HTTPS mode when TLS certificates are found at `~/.hammoc/cert.pem` and `~/.hammoc/key.pem`. If no certificates are found, it falls back to HTTP.

### Option 1: mkcert (Recommended)

1. **Install mkcert:**

   ```bash
   # Windows
   winget install FiloSottile.mkcert

   # macOS
   brew install mkcert

   # Linux
   # See https://github.com/FiloSottile/mkcert#installation
   ```

2. **Create a local CA and generate certificates:**

   ```bash
   mkcert -install
   mkcert -key-file ~/.hammoc/key.pem -cert-file ~/.hammoc/cert.pem localhost 127.0.0.1 YOUR_LOCAL_IP
   ```

   Replace `YOUR_LOCAL_IP` with your PC's IP address (e.g., `192.168.0.10`).

3. **Install the root CA on your mobile device:**

   Find the CA certificate location:
   ```bash
   mkcert -CAROOT
   ```

   Transfer `rootCA.pem` to your mobile device, then:
   - **Android:** Settings → Security → Install certificate
   - **iOS:** Open the file → Install Profile → Settings → General → About → Certificate Trust Settings → Enable

4. **Start Hammoc** — it will automatically detect the certificates and start in HTTPS mode:

   ```
   Hammoc Server running on:
     Local:   https://localhost:3000
     Network: https://192.168.0.10:3000
     TLS:     enabled (certs from ~/.hammoc/)
   ```

5. **Open on mobile:** Navigate to `https://YOUR_LOCAL_IP:3000` and install the PWA.

### Option 2: Reverse Proxy

If you already have a reverse proxy (Nginx, Caddy, etc.) handling HTTPS, simply keep Hammoc running in HTTP mode (no certificates needed) and point your proxy to `http://localhost:3000`.

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Server port (one server per data folder `~/.hammoc`) |
| `HOST` | `0.0.0.0` | Bind address |
| `TRUST_PROXY` | `false` | Enable reverse proxy support (Cloudflare Tunnel, nginx, etc.) |
| `CORS_ORIGIN` | — | Public address behind a proxy that rewrites the `Host` header; unset means same origin only |
| `CHAT_TIMEOUT_MS` | `300000` | Claude inactivity timeout (ms); overrides the Settings value |
| `LOG_LEVEL` | `INFO`/`DEBUG` | ERROR, WARN, INFO, DEBUG, VERBOSE |
| `TERMINAL_ENABLED` | `true` | Set `false` to disable the terminal (no Settings switch) |
| `TELEGRAM_BOT_TOKEN` | — | Telegram bot token, used when none is saved in Settings |
| `TELEGRAM_CHAT_ID` | — | Telegram chat ID, used when none is saved in Settings |

The full list is in [User Manual §15](docs/MANUAL.md#15-environment-variables).

---

## License

AGPL-3.0 — See [LICENSE](LICENSE) for details.

---

## Acknowledgments

- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) by Anthropic — The AI coding assistant that powers Hammoc
- [BMAD-METHOD](https://github.com/bmad-code-org/BMAD-METHOD) by BMad Code — The agile AI-driven development methodology integrated into Hammoc
