# Hammoc User Manual

Complete guide to every feature in Hammoc.

**Table of Contents**

1. [Getting Started](#1-getting-started)
2. [Chat](#2-chat)
3. [Sessions](#3-sessions)
4. [Slash Commands & Favorites](#4-slash-commands--favorites)
5. [Projects](#5-projects)
6. [File Explorer & Editor](#6-file-explorer--editor)
7. [Git](#7-git)
8. [Terminal](#8-terminal)
9. [Queue Runner](#9-queue-runner)
10. [Project Board](#10-project-board)
11. [BMAD-METHOD Integration](#11-bmad-method-integration)
12. [Harness Workbench](#12-harness-workbench)
13. [Settings](#13-settings)
14. [Keyboard Shortcuts](#14-keyboard-shortcuts)
15. [Environment Variables](#15-environment-variables)
16. [Troubleshooting](#16-troubleshooting)

---

## 1. Getting Started

### 1.1 Installation

**Option A: Run with npx (no install)**

```bash
npx hammoc
```

**Option B: Global install**

```bash
npm install -g hammoc
hammoc
```

**Option C: From source (development)**

```bash
git clone https://github.com/starsh2001/hammoc.git
cd hammoc
npm install
npm run dev
```

### 1.2 System Requirements

- **Node.js** >= 18.0.0 (v22 LTS recommended)
- **Claude Code CLI** installed and authenticated
- Modern browser (Chrome, Firefox, Safari, Edge)

### 1.3 First Launch

Open http://localhost:3000 in your browser. A multi-step onboarding wizard walks you through initial setup. Steps that are already configured are automatically skipped — returning users go straight to the login screen.

1. **Display Name** — Optionally set a name for the AI to use when addressing you (can also be changed later in Settings, see §13.12). Click **Next** or **Skip**
2. **Password** — Set an admin password (minimum 4 characters) to protect your instance. On return visits this step becomes a login screen instead. After too many failed attempts, login is temporarily locked with a countdown timer
3. **Auth Method** — Choose how to connect to Claude:
   - **Claude subscription** — Sign in with a Pro, Max, Team, or Enterprise account. An OAuth flow opens the authorization page in a new tab; copy the authorization code back into the wizard to complete sign-in
   - **API key** — Enter an Anthropic API key directly (format: `sk-ant-...`)
4. **First Project** — Enter a project directory path or click **Browse** to pick a folder visually (see §5.2 for the directory picker). Click **Skip** to add a project later
5. **All Set** — Confirmation screen with auto-redirect to the home page

Use the **Back** button or `Escape` to return to a previous step at any time.

### 1.4 Mobile Access

Hammoc is fully responsive. From any device on the same network:

```
http://<your-computer-ip>:3000
```

- Desktop: Enter sends message, Shift+Enter for new line
- Mobile (touch devices): Enter adds new line, tap the send button to send
- **Pull-to-refresh**: Swipe down on the session list to refresh

### 1.5 CLI Options

```bash
hammoc --port 8080          # Custom port
hammoc --host localhost     # Bind to localhost only
hammoc --trust-proxy        # Enable reverse proxy support
hammoc --cors-origin <url>  # Restrict CORS to specific origin
hammoc --reset-password     # Reset admin password
hammoc --version            # Show version
hammoc --help               # Show help
```

All options are also available as environment variables (see [Environment Variables](#14-environment-variables)).

### 1.6 Remote Access (Reverse Proxy)

If you need to expose Hammoc through a reverse proxy (Cloudflare Tunnel, nginx, etc.), use `--trust-proxy` and `--cors-origin`:

```bash
npx hammoc --trust-proxy --cors-origin https://hammoc.yourdomain.com
```

**What `--trust-proxy` enables:**
- Reads real client IP from proxy headers for access control (e.g. localhost-only endpoints)
- Sets session cookies with `Secure` flag (HTTPS-only)

**What `--cors-origin` does:**
- Restricts cross-origin requests to the specified URL only
- Without it, any website can make authenticated requests to your Hammoc instance

**Security features (always active, no configuration needed):**
- Security headers (CSP, X-Frame-Options, HSTS, etc.)
- Server management APIs (restart, update) restricted to localhost only
- Terminal access restricted to local network IPs
- Login brute-force protection (5 failed attempts → 30s lockout per IP)

> **Note:** Hammoc does not apply request-level rate limiting itself — traffic shaping is an infrastructure concern. Configure it at your reverse proxy / WAF / API gateway (nginx `limit_req`, Cloudflare WAF rules, etc.).

### 1.7 HTTPS / TLS

Hammoc automatically enables HTTPS when TLS certificates are found:

1. Place your certificate files in the `~/.hammoc/` directory:
   - `~/.hammoc/key.pem` — Private key
   - `~/.hammoc/cert.pem` — Certificate (or full chain)
2. Restart Hammoc — it will detect the files and start an HTTPS server
3. The startup log will show `TLS: enabled (certs from ~/.hammoc/)`

If no certificates are found, the server runs over HTTP as usual.

> **Tip:** For local development, you can generate self-signed certificates with `mkcert` or `openssl`. For production, use certificates from Let's Encrypt or your domain provider.

---

## 2. Chat

The chat interface is the core of Hammoc. It provides a rich, real-time conversation experience with Claude.

### 2.1 Sending Messages

- Type your message in the input area at the bottom
- **Desktop**: Press `Enter` to send, `Shift+Enter` for a new line
- **Mobile**: Press `Enter` for a new line, tap the send button to send
- The input area auto-expands as you type

### 2.2 Streaming Responses

Claude's responses stream in real-time, character by character. You'll see:

- **Text content** — Rendered as markdown as it arrives
- **Tool calls** — Shown as expandable cards with tool name, inputs, and results
- **Thinking blocks** — Claude's extended reasoning displayed in collapsible sections
- **Timestamps** — Each message shows a relative timestamp (e.g., "2 hours ago")
- **Copy button** — Click the copy icon on any message to copy its content to the clipboard
- **Scroll to bottom** — When scrolled up, a down-arrow button appears to jump back to the latest message
- **Turn grouping** — When one response arrives as several fragments (text, tool calls, more text), the fragments are grouped tightly together as a single turn instead of rendering as widely-spaced separate messages

### 2.3 Markdown & Code Blocks

Messages support full GitHub-flavored markdown:

- Headers, bold, italic, strikethrough
- Ordered and unordered lists
- Tables
- Blockquotes
- Links (open in new tab)
- Inline code and fenced code blocks

**HTML support:**
- Inline HTML tags are rendered alongside markdown (e.g., `<div>`, `<span>`, `<table>`)
- Dangerous elements (`<script>`, `<iframe>`, `<style>`, event handlers) are automatically stripped for XSS protection

**Relative path resolution:**
- File links and image references in markdown resolve relative to the source file's directory
- Parent traversal (`../`) is supported (e.g., `../../config.json` navigates up two levels)
- Clicking resolved file links opens them in the text editor; images open in the image viewer

**Code blocks** have:
- Language-specific syntax highlighting
- Copy button (top-right corner)
- File reference links that open directly in the editor

**Mermaid diagrams:**
- Code blocks tagged `mermaid` get a **"View diagram"** button in the block header
- Clicking it renders the diagram in a fullscreen viewer with zoom controls (25%–400%), a fit-reset button, and `Escape` / X to close
- The diagram engine loads on demand the first time you open a diagram, so it adds nothing to normal page loads

### 2.4 Attachments (Images & PDFs)

Attach images or PDF documents to your messages for Claude to analyze:

- Click the attachment button (paperclip icon) in the input area
- Drag and drop files directly onto the input area
- Paste from clipboard (`Ctrl+V` / `Cmd+V`)
- Supported formats: PNG, JPEG, GIF, WebP images and PDF documents
- Limits: **5 attachments per message** (images and PDFs combined), 10MB per image, 20MB per PDF, and 20MB combined per message
- Attachments preview in the input area before sending — images as thumbnails, PDFs as a file chip with name and size
- Sent images display as clickable thumbnails above the message text. Clicking a thumbnail opens the full image viewer with multi-image navigation (see §6.4)
- Sent PDFs display as a file chip (icon + filename). The chip is informational only — it is not yet clickable
- Image attachments work with both conversation engines (SDK and CLI). With the CLI engine the image is passed to Claude by file reference instead of being embedded inline, but you attach it exactly the same way — the model still sees it
- **PDF attachments require the SDK engine.** On the CLI engine, sending a message with a PDF attached is rejected with an error — remove the PDF or switch engines (see §13.17)

### 2.5 Tool Call Visualization

When Claude uses tools (reading files, editing code, running commands), each tool call is shown as a card:

- **Tool name** — e.g., Read, Edit, Bash, Grep
- **Input parameters** — What was passed to the tool
- **Status indicator** — Running (spinner), completed (checkmark), failed (X), denied (shield icon)
- **Execution time** — How long the tool took
- **Result** — Expandable section showing tool output
- **File paths** — Toggle between short and full path display

### 2.6 Task Notifications

When Claude runs background tasks (e.g., Agent sub-tasks), a notification card appears in the message stream upon completion:

- **Status indicators** — Completed (green checkmark), Failed (red alert), Stopped (bell icon)
- **Summary text** — Brief description of the task outcome
- **Clickable** — When linked to a tool call, clicking the card scrolls to the associated Agent tool card and highlights it briefly

### 2.7 Diff Viewer

When Claude modifies files, a diff viewer shows the changes:

- **Side-by-side mode** — Before and after comparison (wide screens)
- **Inline mode** — Unified diff view (narrow screens or mobile)
- **Syntax highlighting** — Language-aware coloring
- **Diff navigation** — `F7` next change, `Shift+F7` previous change
- **Large file handling** — Very large files are handled with optimized rendering
- **Responsive layout** — Automatically switches between side-by-side and inline modes based on screen width (768px breakpoint)
- **Manual layout toggle** — A toggle button in the viewer header (Columns2 / Rows2 icon) lets you force side-by-side or inline. The choice is persisted per user and overrides the responsive default until reset

### 2.8 Permission Requests

Depending on your permission mode, Claude may ask for approval before modifying files:

- **Approve** — Allow the change
- **Reject** — Block the change
- View the diff before deciding
- See the list of requested permissions

### 2.9 Prompt Chaining

Queue multiple prompts for sequential execution. Chain state is managed server-side, enabling multi-browser sync and background execution.

1. Toggle **chain mode** ON via the chain button (link icon next to send) or hold `Ctrl`
2. Type your first prompt and send it — the send button label changes to **"Add to chain"**
3. While Claude is responding, type the next prompt and send — it enters the chain
4. Up to **10** prompts can be queued
5. A **violet banner** shows the chain status:
   - **Collapsed mode** — First prompt preview + "+N" count indicator
   - **Expanded mode** — Full list with individual **Remove** buttons (click to expand when 2+ items)
   - **Drag-and-drop reorder** — In the expanded list, grab the grip handle (GripVertical icon) on the left of any pending item to drag it up or down. Items that are actively sending show a spinner instead of a grip and cannot be moved
   - **Cancel all** — Clear the entire chain
6. Each prompt auto-executes when the previous one completes

**Server-side features:**
- **Multi-browser sync** — Chain state is synchronized across all browser tabs/windows
- **Background execution** — Chain continues running even if all browsers are closed
- **Auto-retry** — Failed items are automatically retried before being marked as failed

### 2.10 Context Usage

Monitor token usage in real-time:

- **Usage donut** — Visual indicator showing used/limit tokens and percentage
- **Cost display** — Estimated cost for the session
- **Cache tokens** — Cache creation and read token counts
- **Rate limit dots** — 5h/7d utilization indicators in the input area. When a subscription window is fully used and extra-usage credits are enabled, the indicator alternates every few seconds with your remaining **credit balance** (see §13.14)
- **Color thresholds** — Green (normal), Yellow (moderate), Red (high usage)
- **Context compaction** — Click the usage donut to trigger compaction, which summarizes the conversation to free up context space. At critical usage levels, clicking instead creates a new session
- **Auto-compact on overflow** — When message history hits the context window limit, Hammoc automatically compacts the context and retries the message instead of losing the session. A master switch in Advanced Settings (see §13.18) lets you disable auto-compaction entirely and manage compaction manually instead

### 2.11 Aborting Responses

Stop Claude mid-response:

- Click the **Stop** button (appears during streaming)
- Press `ESC` key
- Press `Ctrl+C` (when no text is selected in the input)

### 2.12 Prompt History

Navigate through your previous inputs:

- Press `↑` (Up arrow) to recall the previous prompt
- Press `↓` (Down arrow) to go forward
- History is per-session
- **On touch devices** — Swipe up on the empty input field to open the prompt history list above it. Tap an entry to fill the input (it is not sent automatically). Dismiss by tapping the input again, the ✕ button in the list header, tapping outside, or just starting to type

### 2.13 Voice Input (Speech Recognition)

Dictate messages using your browser's built-in speech recognition:

- **Microphone button** — Located inside the chat input area (right side). Only shown when the browser supports the Web Speech API (Chrome, Edge, Safari)
- **Toggle** — Click the mic button to start/stop listening
- **Visual indicator** — Green indicator while actively listening
- **Language-aware** — Automatically matches the app's language setting (English, Korean, Chinese, Japanese, Spanish, Portuguese)
- Recognized text is added to the current input without replacing existing text
- **Auto-stop** — Voice recognition stops automatically when sending a message or when the session becomes locked
- **Error handling** — Toast notification shown if microphone access is denied or recognition fails

### 2.14 Extended Thinking

When Claude uses extended thinking, the reasoning is shown in a collapsible block:

- Click to expand/collapse
- Thinking content is visually distinct from the main response
- Useful for understanding Claude's decision-making process

### 2.15 Model Selector

The model selector button is located in the chat input toolbar. It displays the current model family name (e.g., "Opus", "Sonnet", "Haiku") directly on the button. When using the default model, it shows "Default". Click to open a dropdown for choosing a different model and adjusting thinking effort.

**1M context window** — For models that support a 1-million-token context window, a **"1M context"** toggle appears near the top of the dropdown:

- **Opus 4.8 / Sonnet 5** — Locked on. Their 1M window is included with your Max subscription at no extra cost, so it is always engaged and cannot be switched off (the toggle shows "Included with Max").
- **Sonnet 4.6** — Off by default. Its 1M window bills to usage credits rather than your subscription, so you opt in explicitly. The toggle shows a "Requires usage credits" hint that turns amber once enabled. Left off, Sonnet 4.6 runs at the standard 200K context window. The bare **Sonnet** alias follows the same opt-in rule, since it may resolve to a version whose 1M window is credit-billed.
- **Fable 5** — No toggle at all. Mythos-class models always run at 1M; their billing is per-model (usage credits, see §13.3), not per-window, so there is nothing to opt into.

The toggle only appears for 1M-capable models; every other model uses its native context window and shows no toggle.

### 2.16 Thinking Effort

Control how much Claude "thinks" before responding. The intensity bar appears inside the model selector dropdown. The number of bars depends on the selected model:

- **Low / Medium / High** — 3 levels, available for all models
- **Max** — 4th level, added for Opus 4.6 / Sonnet 4.6 / Sonnet 5
- **XHigh** — 5th level, added for **Opus 4.7+**, **Sonnet 5**, and **Fable 5** (the default effort for Opus 4.7+ and Fable 5 is XHigh; Sonnet 5 defaults to High)

Behavior:

- Click the currently active level again to reset to default
- Cannot be changed while Claude is responding
- If you switch to a model that doesn't support the current level (e.g., XHigh → model without XHigh, or Max → model without Max), the effort automatically resets to the highest supported level
- When the active model is temporarily unknown (e.g., right after switching projects before the resolved model arrives), the dropdown keeps your saved choice instead of resetting it. As soon as the model is known, the effort is reclamped if necessary

The default thinking effort for new sessions can be configured in Settings > Global.

### 2.17 Message Actions

Each message has an action bar that appears at its bottom-right corner. Available actions depend on the message type:

**On all messages:**
- **Copy** — Copy the message text to clipboard

**On user messages:**
- **Edit** — Open an inline editor to modify the message (see §2.18)
- **Summarize & Continue** — Generate an AI summary of the conversation up to that point (see §2.19)
- **Rewind Code** — Restore the codebase to the state it was in when this message was sent (see §2.20)

**On assistant messages:**
- **Fork** — Create a new session branching from this response (see §2.21)

All action buttons are disabled during streaming, and while another action (edit, rewind, summarize) is in progress. Actions are also disabled when viewing an old branch or in branch viewer mode (see §2.23).

### 2.18 Message Edit

Edit a previously sent user message to explore a different conversation path:

1. Click the **Edit** button (pencil icon) on a user message
2. The message transforms into an editable textarea with the original text
3. Modify the text, then:
   - **Accept** (checkmark button or `Ctrl+Enter`) — Send the edited message. Claude responds to the new version, creating a new conversation branch
   - **Cancel** (X button or `Escape`) — Discard changes
4. Empty messages cannot be submitted

After editing, you can navigate between the original and edited branches using branch pagination (see §2.22).

### 2.19 Summarize & Continue

Compress a long conversation into a summary to free up context space while continuing the session:

1. Click the **Summarize & Continue** button (sparkles icon) on a user message
2. AI generates a summary of the conversation up to that point (spinner shown during generation)
3. To cancel mid-generation, click the button again (shows X on hover)
4. When complete, the inline edit form opens with the generated summary pre-filled
5. Review, edit if needed, then **Accept** to continue with the summary or **Cancel** to discard

### 2.20 Code Rewind

Revert project files to a previous state in the conversation:

1. Click the **Rewind Code** button (undo icon) on a user message
2. A dry-run preview shows how many files will change (insertions/deletions count)
3. Review the file list and click **Rewind** to confirm, or **Cancel** to abort
4. On success, a toast confirms the number of files restored

If no checkpoint is available for that message, or the code is already at that state, an error message is shown.

### 2.21 Session Fork

Branch into a completely new session from any assistant response:

1. Click the **Fork** button (git-fork icon) on an assistant message
2. A dialog appears with an optional message field (defaults to "Continue from here")
3. Click **Fork** to create the new session
4. The new session starts with the full conversation history up to that point, plus your fork message
5. You are automatically navigated to the new session

The original session remains unchanged.

### 2.22 Conversation Branching

When you edit a message, the conversation splits into branches. Branch pagination controls appear at the bottom-left of user messages that have multiple branches:

- **← / →** arrows to navigate between branches
- **"X / Y"** indicator showing current branch number and total count
- Keyboard: **Left/Right arrow keys** to navigate (when the pagination is focused)
- Navigation is disabled during streaming

Switching branches replaces all messages from that point forward with the selected branch's history.

### 2.23 Branch Viewer

Browse all conversation branches in a read-only mode:

1. Click the **branch history button** (git-branch icon) in the chat header — only visible when the session has branches
2. The chat enters read-only mode:
   - Branch pagination controls become active at every branch point
   - Navigate freely between branches using ← / → arrows
   - The input area shows "Branch viewer mode (read-only)"
   - All message actions (edit, rewind, summarize, fork) are disabled
3. Click **"Exit branch viewer"** in the header to return to the active conversation

### 2.24 Max Budget Warning Banner

When the **Max Budget (USD)** advanced setting (see §13.18) is configured, a sticky banner appears at the top of the chat area once the session cost approaches the limit:

- **Yellow warning** (80% threshold) — "Budget warning: $X.XXXX / $Y.YYYY used (ZZ%) — approaching Max Budget limit."
- **Red critical warning** (95% threshold) — "Budget critical: $X.XXXX / $Y.YYYY used (ZZ%) — stream will auto-stop when limit is exceeded."
- Cost is shown to 4 decimal places
- The banner is informational; the SDK auto-stops the stream once the limit is actually crossed

The banner disappears automatically once the running cost falls back below the warning threshold (for example, after starting a new session).

### 2.25 Background Task Wait Card

When Claude launches background tasks (e.g., background `Agent` sub-tasks), an amber notification card appears below the message stream showing:

- **Elapsed timer** — A running clock (mm:ss) counting how long the background work has been running
- **Pending count** — Number of background tasks still in progress
- **Stop button** — Appears after a configurable delay (default 60 seconds) to let you abort if something seems stuck

The card disappears automatically once all background tasks complete.

### 2.26 Input Drafts

Text you type in the chat input but haven't sent is kept as a per-session draft:

- Switching to another session, navigating to other tabs, or closing the browser does not lose it — the draft is restored when you return to that session
- The draft is cleared the moment the message is sent
- Only text is kept; attachments are not part of the draft

---

## 3. Sessions

### 3.1 Session List

Access the session list via the sidebar or quick panel:

- **Preview** — First prompt of each session
- **Session name badge** — Custom name shown as a blue badge (if renamed)
- **Agent badge** — Active BMad agent shown as a purple badge (if set)
- **Session ID** — Truncated identifier
- **Message count** — Number of messages in the session
- **Date** — When the session was last active
- **Streaming indicator** — Green dot with animation when streaming
- **Waiting indicator** — Amber pulsing dot with "Waiting" badge when a session is connected but not yet streaming
- **Pending question indicator** — Cyan pulsing dot with "Awaiting selection" badge when a session has an active `AskUserQuestion` waiting for user input. Appears alongside the session entry so you can spot sessions that need attention without opening each one
- **Queue badge** — Shown when queue runner is active on the session
- **Early visibility** — New sessions appear in the list as soon as a message is sent, with no brief delay
- **Active session promotion** — When a session starts streaming, it jumps to the top of the list and its relative timestamp stays current for the whole turn (it no longer shows the previous turn's time while streaming). Project cards on the project list follow the same live ordering
- Empty sessions are hidden by default (toggle with the eye icon)

### 3.2 Creating a New Session

- Click the **New Session** button in the header
- Each session gets a unique ID

### 3.3 Session Search

Two distinct search modes:

- **By name/ID** — Client-side filtering of the session list by name or session ID
- **By content** — Toggle "Search content" to search through actual conversation messages (server-side, slower but thorough)
- Matching sessions are filtered and displayed in the list
- "Load more" pagination for large result sets

### 3.4 Session Operations

- **Rename** — Click the edit icon next to the session name
- **Export** — Download the session as a Markdown file from the row's kebab menu (see §3.6)
- **Delete** — Remove a session (with confirmation)
- **Selection mode** — Select multiple sessions for batch delete
- **Delete empty sessions** — Bulk-delete all empty sessions at once
- **Streaming guard** — A session that is currently streaming cannot be deleted: its delete action is disabled with a "Cannot delete while streaming" hint, and batch deletion skips streaming sessions

### 3.5 Quick Session Panel

Access sessions without leaving the chat:

- Open the quick panel (sidebar tab)
- Switch between sessions instantly
- See session previews and status
- **Side toggle** — Move the panel to the left or right side using the button in the panel header
- **Open in full tab** — A maximize button in the panel header jumps to the corresponding full project tab. All four quick panels (Sessions, Files, Git, Terminal) share this button
- **Mobile swipe** — Swipe inward from the screen edge to open, swipe back toward the edge to close

### 3.6 Session Export (Markdown)

Download an entire conversation as a single Markdown file:

- **From the chat header** — Click the download icon (desktop); on mobile it lives in the header's ⋮ overflow menu
- **From the session list** — Open a session row's kebab menu (⋮) and choose **Export**

Export is a one-click browser download with no options dialog. The file is named after the session name (or the session ID if unnamed), with unsafe characters sanitized.

**What the file contains:**

- A header with the session title, session ID, project, export time, and message count
- Every user and assistant message, including **all conversation branches** — fork points are marked with `━━━ Branch N/M ━━━` dividers and the latest branch is labeled
- Thinking blocks and tool results wrapped in collapsible `<details>` sections; tool calls listed with their input parameters
- Compaction boundaries and background-task notifications as compact markers

Image and PDF attachments are noted by count only — binary content is not embedded.

---

## 4. Slash Commands & Favorites

### 4.1 Command Palette

Type `/` in the chat input to open the command palette:

- Browse available commands grouped by category — **Agents**, **Tasks**, **Skills**, **Slash Commands** (project / global / plugin `.claude/commands/*.md` files), and **Commands** (everything else)
- Filter by typing: `/test` shows commands containing "test"
- Commands are project-specific — loaded from the project's configured agents and tasks
- **Real-time refresh** — The command and skill list is fetched from the server each time the palette opens, reflecting newly added or removed commands
- Navigate with **ArrowUp/Down**, close with **Escape**
- Press **Enter** or click to insert the selected command

### 4.2 Star Command Palette

Type `*` in the chat input to open the star command palette (requires an active agent):

- Shows commands specific to the currently active agent
- Filter by typing: `*create` filters matching commands
- Navigate with **ArrowUp/Down**, close with **Escape**
- Press **Enter** or click to insert — placeholders like `{name}` are auto-selected
- Add to star favorites by clicking the star icon on any command

### 4.3 Favorites

Pin your most-used slash commands for quick access:

- **Favorites bar** — Appears above the chat input (hidden when empty)
- Hold up to **20 favorites**
- Click a favorite chip to instantly insert it
- **Add**: Click the star icon on any command in the slash command palette
- **Remove**: Open the favorites popup and click the X button
- **Reorder**: Open the favorites popup and drag to rearrange
- Disabled during queue runner execution

### 4.4 Star Favorites

Mark up to **10 star favorites** per agent for even quicker access:

- Star favorites appear with a yellow indicator and `*` prefix
- They are prioritized at the top of the favorites bar, before slash favorites
- **Add**: Click the star icon on any command in the star command palette (`*`)
- **Remove**: Open the favorites popup and click the X button

### 4.5 Favorite Management

Click the star button (★) on the favorites bar to open the management popup:

- **Two sections**: "Agent Command" (star favorites) and "Slash Command" (slash favorites), separated by a divider
- Remove favorites with the X button
- Drag to reorder within each section
- Click a command to insert it into the chat input

### 4.6 Prompt Snippets

Prompt snippets are reusable prompt templates stored as files. Invoke them with the `%` prefix in the chat input.

**Snippet storage (3-tier hierarchy, highest priority first):**

1. **Project snippets** — `.hammoc/snippets/` in the project directory
2. **Global snippets** — `~/.hammoc/snippets/`
3. **Bundled snippets** — Built-in snippets shipped with Hammoc (~30 standard snippets)

If the same snippet name exists in multiple tiers, the highest-priority source is used. You can override bundled snippets by placing a file with the same name in your project or global snippets directory.

**Snippet files:**
- Plain text files (optionally with `.md` extension)
- File name becomes the snippet name (e.g., `commit-and-done` or `commit-and-done.md`)
- Maximum file size: 100KB

**Bundled standard snippets include:**
- Workflow: `commit-and-done`, `mark-done`, `apply-qa-fixes`, `validate-and-approve`, `validate-and-fix`
- Issues: `quick-fix-issue`, `promote-issue`, `promote-to-story`, `promote-to-epic`
- Research: `brainstorm`, `competitor-analysis`, `market-research`, `create-prd`, `create-project-brief`
- Architecture: `create-backend-arch`, `create-frontend-arch`, `create-fullstack-arch`, `create-frontend-spec`
- Stories: `develop-story`, `draft-story`, `brownfield-create-story`, `brownfield-create-epic`
- QA: `qa-review`, `validate-story`
- Harness lint fixes: `fix-lint-duplicate-name`, `fix-lint-regex-invalid`, `fix-lint-yaml-parse-error`, `fix-lint-command-not-on-path`, `fix-lint-url-invalid`, `fix-lint-tools-non-standard`, `fix-lint-env-var-undefined`, `fix-malformed-skill` — used by the workbench's inline lint **Fix** buttons (see §12.12)

### 4.7 Snippet Autocomplete

Type `%` in the chat input to open the snippet autocomplete popup:

- **Grouped by source** — Sections labeled "Project", "Global", and "Bundled"
- **Preview** — Shows the first line of each snippet's content (up to 80 characters)
- **Expand full content** — Each row has a chevron (▸) toggle on the right; click it to reveal an inline, scrollable preview of the snippet's entire body in monospace, so you can confirm what you're inserting before committing to it. Only one snippet stays expanded at a time, and arrow-key navigation does not auto-expand — you expand on demand. Content is cached after the first load for instant reopen
- **Real-time filtering** — Type after `%` to filter by name or preview text (case-insensitive)
- **Keyboard navigation** — ArrowUp/Down to navigate, Enter or Tab to select, Escape to close
- **Click** to select a snippet
- **Real-time refresh** — The snippet list is fetched from the server each time the popup opens, reflecting any file changes

Selecting a snippet inserts `%snippet-name ` (with trailing space) into the input. Deduplication ensures only the highest-priority version of each snippet name appears.

### 4.8 Snippet Arguments & Context

Snippets support placeholder substitution for dynamic content.

**Positional arguments** (`{arg1}`, `{arg2}`, ...):

Arguments are space-separated after the snippet name:

```
%commit-and-done BS-2
```

If the snippet file contains `Commit changes for story {arg1}`, this resolves to `Commit changes for story BS-2`.

**Quoted arguments** — Use double quotes for multi-word arguments:

```
%promote-issue "Fix login button" critical bug
```

Here `{arg1}` = `Fix login button`, `{arg2}` = `critical`, `{arg3}` = `bug`. Inside quotes, use `\"` for literal quotes and `\\` for literal backslashes.

**Context blocks** (`{context}` + `---context`):

For injecting longer text into a snippet, add `---context` after the arguments followed by the content:

```
%quick-fix-issue docs/issues/ISSUE-1.md critical bug
---context
# Button fails on mobile
The login button doesn't render on iOS devices.
```

The text after `---context` replaces all `{context}` placeholders in the snippet.

**Unreferenced arguments** are ignored. Unreplaced placeholders remain as literal text.

### 4.9 Multi-Prompt Snippets

Snippets can contain multiple prompts separated by `---` on its own line:

```
*validate-story-draft {arg1}
---
Please fix all identified issues.
---
Mark as approved.
```

When invoked as `%validate-and-fix BS-2`:

1. The first prompt executes immediately as the chat message
2. Remaining prompts are added to the prompt chain queue (see §2.9) for sequential execution

The total number of chain items is subject to the 10-item chain limit.

**Usage in different contexts:**
- **Chat messages** — First prompt sent immediately, remaining prompts queued as chain items
- **Prompt chain** — All resolved prompts added as chain items
- **Queue scripts** — Snippet is expanded inline, with additional prompts spliced into the queue

---

## 5. Projects

### 5.1 Project List

The project list page shows all your Claude Code projects in a responsive grid:

Each project card displays:

- **Project name** — Derived from the directory name
- **Path** — Full project directory path
- **Session count** — Number of chat sessions
- **Last modified** — When the project was last active
- **BMad badge** — Indicates BMAD-METHOD enabled projects
- **Status indicators** — Active sessions (green dot), pending question count (cyan dot), queue status badge, terminal count (updates in real-time)
- **Live ordering** — Cards sort by latest activity; a project whose session starts streaming moves to the top and its timestamp stays current during the stream

Each card has a **kebab menu** (⋮) with:

- **Setup BMad** — Initialize BMAD-METHOD on non-BMad projects (with version selection)
- **Hide / Unhide** — Toggle project visibility
- **Delete** — Remove the project

**Dashboard summary bar** appears at the top when projects exist, showing aggregate stats: Projects, Sessions, Active, Queue, Terminals.

**Header brand logo (Hammoc)** — The Hammoc logo on the left of every header is clickable and always returns you to the project list from any page (project Overview, Board, Sessions, Queue, Files, Git, Terminal, project Settings, chat session). Use it as a one-tap "Home" without going through the back button.

### 5.2 Creating a New Project

1. Click **"New Project"** on the project list page
2. Enter the project directory path, or click **Browse** to pick a folder visually (see below)
3. The path is validated automatically with a short debounce while you type (`"Validating path..."` helper text is shown). Blurring the field validates immediately
4. Path collision detection — if the path already belongs to an existing project, an amber warning appears with a **"Navigate to existing"** link and the **Create** button is disabled until you pick a different path
5. Invalid paths show the server's validation message in red below the input, and also disable **Create**
6. Optionally enable BMad Method initialization with version selection

**Browse for a directory** — Instead of typing the path, click **Browse** to open a visual directory picker:

- It opens expanded at your home directory. Click **My PC** to jump up to the drive roots (Windows) or filesystem root, then drill back down
- A breadcrumb across the top shows your current location; click any segment to jump straight to that level
- The folder tree lazy-loads subfolders as you expand them — only folders are shown, never files
- Create a folder in place with **New folder**, or rename one with **Rename** (there is no delete here, by design)
- Click **Select this path** to drop the highlighted folder into the path field. Browsing only fills the input; the normal validation and **Create** step still apply

This is most useful on mobile or tablet, where typing a long absolute path by hand is awkward.

### 5.3 Project Settings

Per-project settings live in their own tab inside each project (Overview / Queue / Git / Files / Terminal / Board / **Settings**), no longer under the global Settings page. Opening the tab takes you directly to that project's configuration — there is no project dropdown to disambiguate.

The Settings tab has a two-pane layout:

- **Left nav** — Top-level groups: **General**, **Harness Workbench** (see §12), **Context Builder** (§12.17), **Observability** (§12.18), and **Marketplace** (§12.19). BMad projects also get a **BMad Settings** group (§12.16)
- **Right panel** — Form contents for the selected group

**General group** (per-project override fields):

- **Default model** — Override the global model selection
- **Permission mode** — Override the global permission mode (Plan, Ask before edits, Edit automatically). Note: Bypass permissions is not available at project level
- **Conversation engine** — Override which engine this project runs on: **Use Global default**, **SDK**, or **CLI** (see §13.17). When set to anything other than Global default, a "Project override" badge appears next to the field. The effective engine is resolved as project override → global setting → SDK
- **Hidden toggle** — Hide the project from the project list
- **Reset to Global Defaults** — Remove all overrides at once

On narrow screens, the left nav collapses into a row of buttons above the right panel (the inner Harness Workbench navigator beneath it becomes the horizontally-scrolling pill row — see §12.1).

### 5.4 Hiding Projects

- Hide projects from the kebab menu or project settings
- Hidden projects appear with reduced opacity when visible
- Toggle "Show hidden" (eye icon in header) to reveal them
- Hiding doesn't delete any data

### 5.5 Project Overview Page

Clicking a project card opens the Overview tab:

- **Stats cards** — Three cards showing Total Sessions, Total Messages, and Active Sessions
- **Recent Sessions** — Last 5 sessions with streaming indicators, session name badges, and message counts. Click to navigate directly to the session
- **Quick Start** — Buttons for New Session, Queue Runner, and File Explorer
- **Active streaming banner** — Green banner shown when sessions are actively streaming

For BMad projects, additional sections appear above this standard overview (see §11.4).

### 5.6 Deleting Projects

- Delete removes the project from Hammoc's list
- Optionally check **"Delete project files"** to also remove the directory on disk
- Confirmation dialog prevents accidental deletion

---

## 6. File Explorer & Editor

### 6.1 File Explorer

Access the file explorer from the sidebar tab. Toggle between views with the toolbar button:

**Grid View (Finder-style, default)**
- Icon-based card display with folder/file icons
- Click folders to navigate in, click files to open
- ".." entry to navigate to parent directory
- Breadcrumb navigation at the top

**List View (hierarchical tree)**
- Recursive tree with expand/collapse chevrons
- Lazy-loaded subdirectories
- Sorted by type (folders first) then by name
- Keyboard navigation: ArrowUp/Down/Left/Right, Enter, Home/End

**Context Menu** (right-click or ⋮ button on hover)
- **New File** / **New Folder** — Creates via inline input
- **Copy** / **Cut** / **Paste** — Copy or move files and folders within the project
- **Download** — Download individual files (files only)
- **Rename** — Inline renaming
- **Delete** — With confirmation dialog

**File Upload**
- Drag and drop files from your OS into the Grid view to upload them
- Paste files from clipboard (`Ctrl+V`) while the file explorer is focused

**Toolbar**
- **Search** — File search with real-time filtering
- **Hidden files** — Toggle visibility of ignored patterns (`.git`, `node_modules`, `.env`, `dist`, etc.)
- **View toggle** — Switch between Grid and List views
- **Open in OS explorer** — Opens the project folder in your OS file manager (Explorer, Finder, etc.). Only shown when accessing via localhost
- Default view mode configurable in settings

### 6.2 Text Editor

Click any text file to open it in the built-in editor:

- **Syntax highlighting** — Language-aware (detected from file extension)
- **Line numbers** and **active line highlighting**
- **Save** — `Ctrl+S` / `Cmd+S` or the save button
- **Close** — `Escape` key or the X button
- **Unsaved changes warning** — Confirmation dialog prevents accidental data loss
- **File size limit** — Files over 1MB are truncated and read-only
- **Binary files** — When a binary file is opened (executables, archives, etc.), the editor body shows the file's human-readable size (e.g., `104 B`, `5.0 MB`) together with a **Download** button for direct download. Images open in the image viewer (§6.4) and PDFs in the PDF viewer (§6.6) instead

**External change detection**

The server watches open files and pushes a notification if the file changes on disk outside Hammoc. An alert banner appears above the editor:

- **File modified on disk (clean editor)** — Amber banner with **Reload** (re-read from disk) and **Dismiss** (keep current view)
- **File modified on disk (with unsaved edits)** — Amber banner warning that saving will overwrite the external changes; same Reload / Dismiss buttons
- **File deleted on disk** — Red banner with a **Dismiss** button (no reload is possible)
- **Stale-write conflict** — If you try to save a file that was modified on disk since you opened it, the save is rejected and a red banner offers **Reload** (discard your edits) or **Overwrite** (force-save over the external changes)

### 6.3 Markdown & HTML Preview

For `.md` files:

- Toggle between **Edit** and **Preview** modes via the header button
- Preview renders full markdown with styles
- Default mode (Edit or Preview) configurable in settings

For `.html` / `.htm` files:

- The same **Edit / Preview** header toggle is available
- HTML files always open in **Preview** first (the markdown default-mode setting does not apply to them)
- The preview runs in a sandboxed frame isolated from the app; external resources (fonts, CDN scripts, images) are allowed so the page renders as intended
- Links open in a new browser tab instead of navigating inside the preview frame

### 6.4 Image Viewer

Click any image file to open the viewer in a fullscreen overlay:

- **Zoom in/out** — Button controls or mouse wheel scroll (wheel zoom cancels any active fit mode)
- **Drag to pan** — Click and drag to move the image. Pan position is clamped so the zoomed image cannot be dragged completely off-screen
- **Zoom percentage** — Displayed between zoom buttons
- **Fit controls** — Header buttons for **Actual size (100%)**, **Fit to screen**, **Fit to width**, and **Fit to height**. The active fit mode is cleared when you manually zoom with the wheel
- **Touch gestures** (mobile / touchscreen):
  - **Pinch** with two fingers to zoom. The zoom is anchored at the midpoint between the two fingers so the content under your fingers stays put
  - **One-finger drag** pans the image when it's zoomed in (with edge clamping)
  - **One-finger horizontal swipe** (when the image fits on screen) navigates to the previous / next image in the set. A swipe needs to exceed roughly 50 px horizontally and be more horizontal than vertical to trigger
- **Multi-image navigation** — When multiple images are available (a chat message with multiple attachments, **or a file-explorer image opened from a folder containing other images**), they form a navigable set. Left/right arrow keys move between images and zoom resets to fit on each change. The header shows the current position (e.g., `filename (2/5)`)
- **Close** — `Escape` key or the X button
- Supports PNG, JPEG, GIF, WebP, SVG, BMP, ICO

### 6.5 Quick File Panel

Access files without leaving the chat:

- Open the quick panel and switch to the Files tab
- **Recently opened** files appear at the top (max 5 per session)
- Search and navigate the file tree
- Click to open in the editor overlay
- **Open in full tab** — The maximize button in the panel header jumps to the full Files tab (see §3.5)

### 6.6 PDF Viewer

Click any `.pdf` file — in the file explorer, the quick file panel, or search results — to open it in a fullscreen PDF viewer:

- **Page navigation** — Previous / Next buttons or the `←` / `→` arrow keys, with the current page and total count shown in the header
- **Zoom** — In / Out buttons from 25% to 400%; at 100% the page fits the viewer width
- **Download** — Download the original file
- **Close** — `Escape` key or the X button

PDFs render in-app with no browser plugin. (Previously PDFs fell through to the generic binary-file view with only a size readout and Download button.)

---

## 7. Git

### 7.1 Git Status

The Git tab shows the current repository state with automatic refresh:

- **Top bar** — Branch selector dropdown + Pull/Push buttons
- **File groups** — Three collapsible sections (chevron toggle), each with file count badge:
  - **Staged Changes** — Files ready to commit (status indicators: M green, A green, D red, R blue)
  - **Unstaged Changes** — Modified files not yet staged (status indicators: M yellow, D red)
  - **Untracked Files** — New files not tracked by Git (status indicator: ?)
- **File click** — Clicking a file name opens the Diff viewer slide panel (see 7.8)
- **Error banner** — Git errors appear at the top and auto-clear; dismiss manually with X
- **Clean state** — When no changes exist, a green checkmark with "No changes" message is shown

### 7.2 Staging Files

- **Stage individual files** — Click the "+" button next to each file (appears on hover)
- **Stage all** — Click "+ All" in the group header to stage all files in that group
- **Unstage individual** — Click the "-" button on staged files (appears on hover)
- **Unstage all** — Click "- All" in the Staged Changes group header

### 7.3 Committing

1. Stage the files you want to commit
2. Write a commit message in the textarea
3. Click **"Commit"** (enabled only when staged files exist and message is non-empty)
4. The commit history refreshes automatically after a successful commit

> **Note:** "Stage All & Commit" is available only in the Quick Git Panel (see 7.7). The full Git tab requires staging first, then committing separately.

### 7.4 Branch Management

- **Branch selector** — Dropdown button in the top bar showing the current branch
- **Branch list** — All local branches displayed; current branch highlighted with a blue checkmark
- **Create branch** — Input field at the bottom of the dropdown; press Enter to create
- **Switch branch** — Click on a branch name to switch
- **Uncommitted changes warning** — If there are staged, unstaged, or untracked files, a confirmation dialog appears before switching
- **Keyboard navigation** — ArrowUp/Down to navigate, Enter to select, Escape to close dropdown

### 7.5 Commit History

- Browse recent commits (up to 20 in the full tab):
  - Short commit hash
  - Commit message
  - Author name
  - Relative timestamp (e.g., "2 hours ago", "3 days ago")

### 7.6 Pull & Push

- **Pull** — Fetch and merge remote changes (↓ arrow button)
- **Push** — Upload local commits to remote (↑ arrow button)
- **Ahead/Behind counts** — Each button shows the number of commits ahead or behind the remote
- Errors displayed in the error banner

### 7.7 Quick Git Panel

Lightweight Git access from the quick panel side bar:

- **Branch name** with changed file count badge (e.g., "3 changes")
- **Commit input** — Textarea for commit message
- **AI split commit button** — A purple dashed button labeled "Split changes into logical commits / Claude handles it in a new session" appears when uncommitted changes exist. Clicking it creates a fresh session, sends the `%split-commit` snippet, and navigates you into that session. Hidden on a clean working tree. See §7.10 for details
- **"Stage All & Commit"** — Single green button that automatically stages all unstaged/untracked files and commits in one action
- **Success message** — Displayed briefly after a successful commit
- **Recent commits** — Shows only the 3 most recent commits (hash, timestamp, message)
- **Open in full tab** — The maximize button in the panel header navigates to the full Git tab for advanced operations (replaces the old "View in Git Tab" footer link)
- **Git init support** — If the project is not a Git repository, shows an init button

### 7.8 Diff Viewer

- Clicking a file in the Git tab opens a **slide panel** from the right side
- Shows the diff for the selected file, using side-by-side or inline layout based on screen width
- **Layout toggle** — A button in the viewer header switches between side-by-side and inline layout. The choice is persisted per user (see §2.7)
- **Close** — Click X button, click the backdrop, or press Escape

### 7.9 Git Repository Initialization

If the project directory is not a Git repository:

- **Git tab** — Shows an "Initialize Repository" button
- **Quick Git panel** — Shows a message and init button
- After initialization, the Git status refreshes automatically

### 7.10 AI-Assisted Split Commit

A purple dashed chip — **"Split changes into logical commits / Claude handles it in a new session"** — appears whenever there are uncommitted changes (staged, unstaged, or untracked). The chip is hidden on a clean working tree.

It appears in two places:

- **Git tab** — Below the file list, as a dashed chip
- **Quick Git panel** — Between the branch status and the commit textarea, as a purple button with a sparkles icon

Clicking it:

1. Creates a fresh chat session
2. Auto-sends the bundled `%split-commit` snippet, which asks Claude to inspect the working tree (`git status` / `git diff`), group changes into coherent units, and produce one conventional-style commit per group
3. Navigates you into that session so you can watch the work and approve each commit

### 7.11 Git Not-Installed & Auth-Failed Detection

Hammoc detects common Git environment problems and shows actionable guidance instead of cryptic errors:

**Git not installed:**
- The Quick Git panel shows a friendly message explaining that Git is not installed
- A **"Download Git"** button links directly to the official Git download page
- No Git functionality is available until Git is installed

**Authentication failed:**
- When push or pull fails due to missing credentials, an amber credential setup guide banner appears in the Git tab
- The banner shows two common credential setup methods:
  - **SSH** — `ssh-keygen -t ed25519` command in a copyable monospace box
  - **HTTPS** — `git config --global credential.helper store` command in a copyable monospace box
- A link to the GitHub authentication documentation is provided
- The banner remains visible until manually dismissed

---

## 8. Terminal

### 8.1 Web Terminal

Full terminal access in your browser, designed for both desktop and touch devices:

- **Shell emulation** — Real terminal connection to your system shell
- **Working directory** — Opens in your project directory
- Supports all shell commands, interactive programs, and TUI apps
- **Read-only viewport + input bar** — The terminal display is read-only; all typing goes through a dedicated input bar at the bottom. Printable characters and special keys (Enter, Tab, Escape, Ctrl combos) are relayed to the shell immediately, so the input bar stays empty most of the time. During CJK/IME composition, the composed text appears temporarily in the input bar until committed
- **Quick-key buttons** — A toolbar above the input bar provides one-tap access to keys that are hard to reach on touch keyboards: arrow keys (Up/Down/Left/Right), Tab, Esc, Backspace, Ctrl+C, Ctrl+D, Ctrl+Z, and a Copy button
- **Shift toggle** — A dedicated Shift button in the quick-key bar. While active (highlighted), the next arrow key press sends a Shift+Arrow sequence to the shell (for text selection). The toggle deactivates automatically after one use
- **Theme** — Automatically matches app theme (dark/light)
- **Font** — Monospace font (JetBrains Mono, Fira Code, Cascadia Code)

### 8.2 Multiple Tabs

- Click **"New Terminal"** button (+ icon) in the header to open a new terminal tab
- **Maximum 5 terminals** per project; button disabled at limit
- **Tab labels** — Named after shell (e.g., "bash", "zsh"); numbered when multiple share the same shell ("bash 1", "bash 2")
- **Switch tabs** — Click on a tab label or use **ArrowLeft/ArrowRight** keyboard navigation
- **Close tabs** — Click the X button on each tab, or press **Delete** to close the active tab
- **Empty state** — When no terminals exist, a centered prompt with "New Terminal" button is shown

### 8.3 Font Size

Font size controls are available both via keyboard shortcuts and GUI buttons in the header:

- **GUI controls** — Minus (-), current size display (click to reset), Plus (+) buttons in the header
- `Ctrl+=` / `Ctrl++` — Increase font size
- `Ctrl+-` — Decrease font size
- `Ctrl+0` — Reset to default size

### 8.4 Connection Status

The header shows the current terminal status:

- **Connecting** — Spinner with "Connecting..." text
- **Connected** — Green dot indicator with "Connected" text
- **Disconnected** — Red dot; "Disconnected" message shown over the terminal
- **Exited** — Gray dot with exit code displayed

### 8.5 Security

Terminal access is restricted for safety:

- **Local network only** — Blocked when accessed from outside the local/private network. When behind a reverse proxy with `TRUST_PROXY=true`, real client IPs are used for access control
- **Access denied warning** — When access is denied, a shield icon with explanation is shown
- **Configurable** — Enable/disable via the `TERMINAL_ENABLED` environment variable (set `false` to disable)
- **Max sessions** — Server-side limit of 10 (configurable via `MAX_TERMINAL_SESSIONS`); client limits to 5 per project
- **Session persistence** — Terminal sessions survive browser refreshes and temporary network interruptions

### 8.6 Quick Terminal

Lightweight terminal access from the quick panel side bar:

- **Multi-terminal support** — Same tab management as the full Terminal tab (create, switch, close, max 5)
- **Font size controls** — Minus, size display (click to reset), Plus buttons in the header
- **Open in full tab** — The maximize button in the panel header navigates to the full Terminal tab (replaces the old "Open in Tab" link)
- **Tab keyboard navigation** — ArrowLeft/Right to switch, Delete to close
- **Security warning** — Same access denied warning when terminal access is restricted

### 8.7 Touch Selection & Clipboard

Mobile-optimized text selection for the terminal viewport:

- **Long-press to select** — Press and hold (~400 ms) on terminal content to select the word at that position. Drag while holding to extend the selection
- **Selection handles** — Two draggable blue handles appear at the start and end of the selection. Drag either handle to adjust the selection boundary
- **CJK word selection** — Chinese, Japanese, and Korean wide characters are treated as word characters, so double-tap or long-press selects the full CJK word
- **Floating copy button** — A "Copy" popup appears above the selection. Tap to copy and dismiss
- **Custom right-click menu** — Right-clicking with a selection shows a custom context menu with a "Copy" option. With no selection, the browser's default context menu appears
- **Clipboard fallback** — When the Clipboard API is unavailable (e.g., HTTP over LAN without HTTPS), a `document.execCommand('copy')` fallback is used
- **Copy toolbar button** — The quick-key bar includes a Copy button that copies the current selection, or the entire terminal buffer if nothing is selected

### 8.8 CJK / IME Input

For users of Korean, Japanese, Chinese, and other languages that require an Input Method Editor:

- **Composition preview** — While composing (e.g., assembling Korean jamo), the in-progress text appears in the input bar without being sent to the shell
- **Commit on completion** — When the composition is finalized (pressing space, selecting a candidate, etc.), the composed text is sent to the shell and the input bar clears
- **Consecutive compositions** — Starting a new composition immediately after completing one preserves the initial characters of the new composition (no flash or loss)

---

## 9. Queue Runner

The Queue Runner automates sequences of prompts for batch processing.

### 9.1 Queue Editor

The editor provides **syntax highlighting**:

- **Directives** (`@new`, `@pause`, etc.) — purple
- **Directive arguments** — teal
- **Multiline markers** (`@(`, `@)`) — blue
- **Comments** (`#`) — gray
- **Regular prompts** — default text color

A non-selectable **line-number gutter** runs down the left side, sticky during both vertical and horizontal scroll, so error messages like "parse error at line 47" become directly clickable without manual counting.

**Toolbar buttons:**
- **Run** (Play icon) — Start queue execution; also available via `Ctrl+Enter` / `Cmd+Enter`
- **Load File** (Upload icon) — Import a `.txt`, `.qlaude-queue`, or similar script file (max 1 MB). Useful for loading shipped sample templates such as the BMad story workflow (see §9.9)
- **Template** (FileText icon) — Open the template dialog (see §9.9)
- **Word Wrap** (WrapText icon) — Toggle line wrapping (persisted across sessions)

**Editor behavior:**
- **Validation warnings** displayed above the editor (e.g., missing arguments, unclosed multiline blocks, unknown directives). When more than one warning exists, only the **most recent** is shown with a `(+N)` count badge for the others — keeps the warning area from pushing the editor down on scripts with many issues
- **Empty state** shows a visual command reference overlay listing all available directives
- Editor is hidden during queue execution, replaced by the runner panel

Each line is one prompt. Special commands start with `@`. Empty lines are ignored.

### 9.2 Special Commands

| Command | Description |
|---------|-------------|
| `@new` | Start a new chat session before the next prompt |
| `@save <name>` | Save the current session with a name |
| `@load <name>` | Load a previously saved session |
| `@pause [reason]` | Pause execution; optional reason text shown in the pause banner |
| `@model <name>` | Switch Claude model (e.g., `@model opus`) |
| `@delay <ms>` | Wait before the next prompt (positive integer in ms, e.g., `@delay 5000`) |
| `@pauseword "<keyword>"` | Set a keyword that auto-pauses the queue when found in Claude's response. Use `@pauseword ""` to clear |
| `@loop max=N [until="TOKEN"] [on_exceed="pause\|continue"]` | Start a loop block that repeats up to N times (see §9.5) |
| `@end` | End a loop block |
| `@label <name>` | Define a forward jump target (see §9.6) |
| `@jumpif "<token>" <label>` | Jump to `<label>` if the previous prompt response contains `<token>` (see §9.6) |
| `@(` | Start a multiline prompt (all lines until `@)` are treated as one prompt) |
| `@)` | End a multiline prompt |
| `# comment` | Comment line (not sent to Claude) |
| `\@` | Escape: send literal `@` as a prompt (not treated as directive) |

- Missing required arguments (e.g., `@save` without a name) produce a validation warning
- Unknown directives (e.g., `@unknown`) produce a warning and are sent as regular prompts

### 9.3 Multiline Prompts

For prompts that span multiple lines, use `@(` and `@)`:

```
@(
Please review this code and check for:
1. Security vulnerabilities
2. Performance issues
3. Code style violations
@)
```

An unclosed multiline block (missing `@)`) produces a warning and is still sent as a single prompt.

### 9.4 Pauseword

The `@pauseword` directive lets you set a keyword that automatically pauses queue execution when found in Claude's response.

```
@pauseword "DONE"
Implement the login feature
Fix any remaining issues
@pauseword ""
This prompt runs without pauseword
```

- **Set** — `@pauseword "KEYWORD"` activates the keyword for all subsequent items
- **Clear** — `@pauseword ""` (empty string) removes the active pauseword
- When Claude's response contains the keyword, the queue pauses for review
- The pauseword is snapshotted at the start of each prompt execution
- Quotes are required around the keyword; mismatched or empty quotes produce a validation warning

### 9.5 Loop Blocks

The `@loop`/`@end` directives create iterative workflows that repeat a block of prompts.

```
@loop max=5 until="SUCCESS" on_exceed="pause"
  Review the code for issues
  Fix any problems found
@end
```

**Parameters:**

| Parameter | Required | Description |
|-----------|----------|-------------|
| `max=N` | Yes | Maximum number of iterations (positive integer) |
| `until="TOKEN"` | No | Stop looping when this token appears in Claude's response |
| `on_exceed="pause\|continue"` | No | Action when max iterations reached without the until token (default: `pause`) |

**Behavior:**
- Each iteration executes all prompts inside the block sequentially
- If `until` token is detected in a response, the loop exits early
- When `max` is reached without the `until` token: `pause` halts for review, `continue` moves to the next queue item
- During execution, the banner shows loop progress (e.g., "Loop 2/5") with inner item tracking

### 9.6 Conditional Jump

The `@label` and `@jumpif` directives let you skip a range of queue items based on the previous prompt response. They are designed for fast-paths such as "if the QA gate already passed, skip the fix loop".

```
%qa-review {story_num}
@(
If the QA gate is PASS, write exactly QA_GATE_PASS as the last line.
@)
@jumpif "QA_GATE_PASS" qa_done

@loop max=5 until="QA_GATE_PASS" on_exceed="pause"
  %apply-qa-fixes {story_num}
  %qa-review {story_num}
  @(...QA_GATE_PASS check...@)
@end

@label qa_done

@new
%commit-and-done {story_num}
```

**`@label <name>`** — declares a jump target. The name must start with a letter or underscore and contain only letters, digits, underscore, or hyphen.

**`@jumpif "<token>" <label>`** — when reached, looks for `<token>` (substring match) in the response of the immediately preceding prompt. If found, the executor jumps directly to the matching `@label`, skipping every item in between. If not found, execution falls through to the next item.

**Rules:**
- **Forward only** — the target `@label` must appear later in the script than the `@jumpif`. Backward jumps are rejected with a parse warning.
- **Not allowed inside `@loop`** — both `@label` and `@jumpif` are rejected with a parse warning when nested inside a loop block. Use `until` for loop exit conditions instead.
- **Quoted token** — the token must be wrapped in double quotes and cannot contain spaces or be empty. Mismatched or missing quotes produce a parse warning.
- **Unique label names** — duplicate `@label` definitions emit a warning; only the first one is registered.
- **Missing target at parse time** — if the target label is never defined later in the script, a parse warning is emitted.
- **Missing target at runtime** — if the script is edited mid-run and the label disappears, the jump is silently skipped and execution falls through.

The token search uses a plain substring match against the previous prompt's complete response text, so prefer artificial single-word tokens like `QA_GATE_PASS` over natural phrases.

**Runner panel display** — In the queue runner item list, `@label` items show as `Label: <name>` and `@jumpif` items show as `Jump if: "<token>" → <target>`, so the control flow is easy to follow at a glance while the queue runs.

**`@new` boundary** — the "previous prompt response" buffer is **not** cleared by `@new`. It only updates when the next prompt actually runs. So a `@jumpif` placed immediately after `@new` (with no prompt in between) will still see the *previous* session's last prompt response. Place a real prompt between `@new` and `@jumpif` if you need a fresh evaluation.

**UI display of skipped items** — when a jump fires, the items between the `@jumpif` and its `@label` are not executed, but the runner panel currently shows them with the same green check icon as completed items. This is a cosmetic limitation; the items did not run and their session-link slots remain empty. The progress bar still advances correctly to the post-label position.

### 9.7 Running the Queue

1. Write your prompts in the queue editor
2. Click **"Run"** or press `Ctrl+Enter` to start
3. The editor switches to the **Runner Panel** showing:
   - **Progress bar** — With percentage and count (completed / total)
   - **Color coding** — Blue (running), amber (paused), green (completed), red (error)
   - **Item list** with per-item status icons:
     - Spinner (blue) — currently executing
     - Pause icon (amber) — paused at this item
     - Checkmark (green) — completed (shown with strikethrough text)
     - X circle (red) — error
     - Clock (gray) — pending
   - **Auto-scroll** to the current item
4. **Controls:**
   - **Pause** — Schedule a pause after the current item finishes. While an item is executing, this sets a "pause reservation" rather than pausing immediately. A **Cancel Pause** button appears to revoke the reservation before the item completes.
   - **Resume** — Shown during paused state; resumes execution from the next pending item
   - **Edit Script** — Shown during paused state; switches to the text editor with remaining items serialized as script text. Edit freely, then click **Apply** to replace pending items or **Cancel** to discard changes.
   - **Abort** — Always available (running or paused); requires confirmation
   - **"Go to Session"** link — Navigate to the active chat session
5. **Session links** — Completed items show a link icon to navigate to their associated session
6. **"Back to Editor"** button — Dismiss the runner panel after completion or error

**During execution (pending items only):**
- **Drag-and-drop reorder** — Drag pending items by the grip handle to reorder
- **Delete** — Click the trash icon to remove a pending item
- **Add** — Inline input at the bottom to add new items to the queue

### 9.8 Session Locking

While the queue is running, a **sticky banner** appears at the top of chat sessions:

- **Running** (blue) — Spinner + progress (current/total) + current prompt preview (desktop). Inside a `@loop` block, a loop badge shows iteration progress (e.g., "Loop 2/5")
- **Pause requested** (amber pulse) — Pause scheduled after current item finishes; cancel pause button shown
- **Waiting for input** (purple pulse) — Queue paused for permission approval or user question; respond in the session to continue
- **Paused** (amber) — Pause icon + progress; pause reason shown below if provided
- **Error-paused** (red) — Alert icon + error details
- **Completed** (green) — Checkmark + total count; dismissible with X button
- **Error-stopped** (red) — Error message + link to queue editor; dismissible

**Expandable item list:**
- When 2+ items exist, click the chevron to expand a scrollable list of all queue items with status indicators
- Currently executing items are highlighted; completed items appear with strikethrough text

**Banner controls:**
- **Pause / Cancel Pause / Resume / Abort** buttons directly in the banner (icon-only on mobile, icon+text on desktop)
- **"Queue Editor"** link — Navigate to the full queue editor (desktop only)
- **"Go to Session"** link — Navigate to the active queue session

**On other sessions:**
- A banner shows "Queue running in another session" with a link to navigate to it
- Other sessions remain fully accessible

### 9.9 Templates

Templates generate queue scripts by combining a template pattern with story selections from your project's PRD.

**Template Dialog** (opened via FileText icon in toolbar):

The dialog has two main sections:

**1. Template Source** — Three tabs:
- **Input** — Type template text directly in the editor with word wrap toggle; variable hint shown: `{story_num}, {epic_num}, {story_index}, {story_title}, {date}`
- **File** — Upload a `.txt` or `.qlaude-queue` file (max 100KB) via drag area
- **Saved** — Browse, select, edit, or delete previously saved templates

**2. Story Selection** — Stories extracted from your PRD:
- Grouped by epic with collapsible sections and checkbox selection
- **Select All / Deselect All** toggle
- **"Pause between epics"** checkbox — Inserts `@pause` between different epic groups
- Each epic header shows selected/total count

**Template Variables:**

| Variable | Description | Example |
|----------|-------------|---------|
| `{story_num}` | Full story number | `3.1` |
| `{epic_num}` | Epic number | `3` |
| `{story_index}` | Story index within epic | `1` |
| `{story_title}` | Story title (empty if not found) | `Login Page UI` |
| `{date}` | Execution date (YYYY-MM-DD) | `2026-03-18` |

```
@load epic-{epic_num}-base
Implement Story {story_num}: {story_title}
@save {date}/epic-{epic_num}/story-{story_index}-done
```

**Live Preview** — Shows the generated script with syntax highlighting below the template and story selection.

**Template Management:**
- **Save** — Save the current template with a name (inline form)
- **Update** — Overwrite a previously saved template
- **Delete** — Remove a saved template (with confirmation)
- Templates are saved per-project

**Bundled sample template:**

The Hammoc git repository ships a ready-to-use BMad story workflow template at `docs/queue-templates/bmad-story-workflow.qlaude-queue`. It drives a single story through Draft → Validate → Develop → QA Review → Commit and uses `@label` / `@jumpif` (see §9.6) so a first-pass QA PASS skips the fix loop entirely. To use it, download the file from the GitHub repository and import it via the **Load File** toolbar button, or paste its contents into the editor. The `{story_num}` placeholder must be replaced before running.

### 9.10 Queue Status Badge

A badge on the project card and session list shows queue status:

- **Running** — Blue badge with play icon
- **Paused** — Amber badge with pause icon
- **Error** — Red badge with alert icon
- **Idle** — No badge shown

---

## 10. Project Board

Visual task and issue management for your projects. The board displays three card types: Issues, Stories, and Epics.

### 10.1 Kanban Board

The default view is a scrollable Kanban board:

- **Columns** represent statuses — each with a colored top border, label, and item count badge
- **Cards** display issues, stories, and epics with type badges: **[I]** (amber), **[S]** (blue), **[E]** (purple)
- **Horizontal scroll** — overflow columns peek from the edge (no drag-and-drop between columns). On desktop, vertical mouse wheel scrolling in empty column areas is automatically converted to horizontal scroll
- Status changes are made via the card **context menu** (⋮), not by dragging
- Columns are fully customizable (see §10.11)

### 10.2 List View

Switch to an accordion-style list view:

- Items grouped by status column with chevron toggle
- **Item count** displayed next to each group header
- Only **non-empty columns** are shown (empty ones are hidden)
- On mobile, the last column auto-collapses to save space
- Compact card layout for browsing many items at once

### 10.3 Creating Issues

Click **"New Issue"** to create:

| Field | Details |
|-------|---------|
| **Title** | Required, max 200 characters |
| **Description** | Optional, supports markdown |
| **Type** | Bug, Improvement |
| **Severity** | Low, Medium, High, Critical |
| **Attachments** | Optional — drag-and-drop, click to browse, or paste from clipboard |

Status is automatically set to **Open** (not a user-editable field). Each issue is assigned a sequential ID in the **ISSUE-N** format (e.g., ISSUE-1, ISSUE-2) automatically.

### 10.4 Editing Issues

Click the context menu (⋮) → **Edit** on any issue card:

- Same fields as the create dialog (title, description, type, severity)
- **Existing attachments** are shown with a delete button to remove each one
- **Add new attachments** via drag-and-drop, click, or paste

### 10.5 Issue Types

- **Bug** — Something is broken and needs fixing
- **Improvement** — Enhancement to existing functionality

### 10.6 Severity Levels

Severity badges are color-coded on cards:

- **Critical** — Red badge, urgent, needs immediate attention
- **High** — Orange badge, important, prioritize soon
- **Medium** — Yellow badge, should be addressed in normal workflow
- **Low** — Gray badge, minor issue, no urgency

### 10.7 Status Workflow

Items follow this lifecycle. Issues and stories use overlapping but distinct subsets of these statuses:

**Issue statuses:**
```
Open → In Progress → Ready for Done → Done → Closed
                                               ↓
                                           Promoted
```

**Story statuses (with QA gate):**
```
Draft → Approved → In Progress → Ready for Review → Done
                                       ↓
                              ┌────────┴────────┐
                          QA Passed          QA Failed
                          QA Waived          QA Concerns
                              ↓                  ↓
                        Ready for Done     QA Fixed → (re-review)
```

**QA gate badges** — When a story reaches "Ready for Review", the QA gate result determines the compound badge:
- **QA Passed** — Quality review passed
- **QA Waived** — Quality review waived/skipped
- **QA Failed** — Quality review failed, fixes needed
- **QA Concerns** — Quality review raised concerns
- **QA Fixed** — The developer has recorded a fix for the current gate; ready for re-review

Not all statuses are required. Use the context menu to change status directly. **Promoted** indicates an issue that has been escalated to a story or epic.

### 10.8 File Attachments

Attach image files to issues:

- Up to **10 files** per issue
- Maximum **10MB** per file
- Supported formats: PNG, JPEG, GIF, WebP
- Upload methods: **drag-and-drop** onto the attachment zone, **click** to browse, or **paste** from clipboard
- Attachments are managed in the issue create/edit dialogs — they are not shown inline on board cards
- Preview thumbnails are shown in a grid with a remove button (×) for each

### 10.9 Card Context Menu

Click the **⋮** button on any card to open the context menu. Actions vary by card type:

**Issue actions (by status):**
- **Open:**
  - **Quick Fix** — Marks the issue as Done and opens a dev session with the issue context
  - **Promote to Story** — Convert an issue into a development story (disabled if already linked)
  - **Promote to Epic** — Elevate an issue into an epic (disabled if already linked)
  - **Edit** — Open the issue edit dialog
  - **Close** — Close the issue
- **In Progress:**
  - **Resume Dev** — Resume development session for this issue
- **Ready for Done:**
  - **Commit and Mark Done** — Commit related changes and mark as Done
  - **Mark Done** — Mark as Done without committing
- **Closed / Done / Promoted:**
  - **Reopen** — Reopen the issue
- **Delete** — Permanently remove the issue (available in all states)

**Story actions (by status):**
- **Draft:**
  - **Validate and Fix** — Validate the story draft and fix issues
  - **Validate Only** — Validate the story draft without fix
- **Approved:**
  - **Start Development** — Begin implementing the story
  - **Validate and Fix** / **Validate Only** — Re-validate if needed
- **In Progress:**
  - **Resume Development** — Continue implementing the story
- **QA Passed / QA Waived:**
  - **Commit and Complete Story** — Commit related changes and mark as Done
  - **Complete Story** — Mark as Done without committing
  - **Request QA Review** — Re-request quality review
- **QA Failed / QA Concerns:**
  - **Apply QA Fix** — Apply fixes for QA issues (always offered)
  - **Review Story** — Re-request QA review; also offered unless Hammoc has confirmed fixes are still pending for the current gate (e.g., legacy stories or external BMad projects)
- **QA Fixed:**
  - **Apply QA Fix** / **Review Story** — Apply further fixes, or request re-review
- **Ready for Review / Ready for Done (no QA gate):**
  - **Review Story** — Request quality review

**Epic actions:**
- **View Sub-Stories** — Open a dialog showing all stories under the epic
- **Create Next Story** — Draft the next story for this epic with the SM agent (hidden when the epic is Done)

The menu supports keyboard navigation (Arrow Up/Down, Enter, Escape).

### 10.10 Card Behavior

Cards display information based on their type:

- **Type badge** — [I], [S], or [E] with color coding
- **Severity badge** — For issues only, color-coded by level
- **Status badge** — Color-coded status indicator (stories also show QA gate badges such as QA Passed, QA Failed, etc.)
- **Issue number prefix** — Issues now show a short `#N` prefix (e.g., `#1`, `#42`) in monospace gray immediately before the title, so a board card and a chat mention or filename like `ISSUE-42.md` can be matched at a glance. Legacy issues without an `ISSUE-N` ID do not get a prefix
- **Epic progress bar** — On epic cards, shows completion percentage with done/total count
- **Story epic number** — Shows the parent epic reference
- **Unmapped status warning** — ⚠ triangle icon when a card's status doesn't map to any column

**Click behavior:** Clicking a card navigates to its associated file in the development session.

### 10.11 Board Configuration

Customize the board layout via the gear icon:

**Columns:**
- Add, remove, and **reorder** columns (Arrow Up/Down buttons)
- Maximum **10 columns** allowed
- **Required columns** (mapped to essential statuses) cannot be deleted
- Each column has a name and an optional color

**Colors:**
- Pick from a preset **color palette** (swatches) or leave as default
- Colors appear as the column's top border

**Status Mapping:**
- Map statuses and QA gate badges (Open, Draft, Approved, In Progress, Blocked, Ready for Review, QA Passed, QA Waived, QA Failed, QA Concerns, QA Fixed, Ready for Done, Done, Closed, Promoted) to columns
- **Custom status mapping** — Define additional custom status strings and assign them to columns

**Reset:**
- **Reset to defaults** button restores the original column layout (with confirmation dialog)

### 10.12 Mobile Kanban

On small screens, the board uses a swipe carousel:

- **Swipe left/right** to navigate between columns
- **Rubber-band resistance** at the first and last columns (cannot swipe past edges)
- **Indicator dots** at the bottom show current position
- Smooth transition animation between columns
- Touch-optimized card layout

---

## 11. BMAD-METHOD Integration

Hammoc provides first-class support for the [BMAD-METHOD](https://github.com/bmad-code-org/BMAD-METHOD) (Breakthrough Method for Agile AI-Driven Development).

### 11.1 What is BMAD-METHOD?

BMAD-METHOD is an open-source framework that structures AI-driven software development. It defines:

- **Agents** — Specialized AI roles organized by workflow phase
- **Documents** — PRD, Architecture spec, Frontend spec, Stories, QA plans, and supplementary docs (brainstorming, market research, competitor analysis, project brief)
- **Workflows** — Phase-based processes from research through implementation to completion

### 11.2 Setting Up BMad in a Project

BMad can be set up in two ways:

**During project creation:**
1. In the **New Project** dialog, the **"Setup BMad"** checkbox is enabled by default
2. Select the BMAD-METHOD version from the dropdown (defaults to latest)
3. The `.bmad-core` folder is automatically created when the project is registered

**For existing projects:**
1. Open the project card's **kebab menu** (⋮) on the project list page
2. Click **"Setup BMad"** (only shown for non-BMad projects)
3. Confirm the version to install
4. The `.bmad-core` folder is created with the required files

The `.bmad-core` folder contains agents, tasks, templates, workflows, and configuration files including `core-config.yaml`.

### 11.3 BMad Agents

Click the **Agent Button** (Users icon, in the chat bottom bar right of the model selector) to open the agent dropdown:

**Planning group:**

| Agent | Role |
|-------|------|
| **Analyst** | Brainstorming, market research, competitor analysis, project brief |
| **PM** (Product Manager) | Defines PRD with epics and stories |
| **UX Expert** | Creates frontend specifications |
| **Architect** | Designs system architecture (backend, frontend, full-stack) |

**Implementation group:**

| Agent | Role |
|-------|------|
| **SM** (Scrum Master) | Drafts stories, orchestrates development |
| **PO** (Product Owner) | Validates story drafts against PRD |
| **Dev** (Developer) | Implements features, applies QA fixes |
| **QA** | Reviews and validates implementation quality |

**Agent dropdown features:**
- **Categorized groups** — Planning, Implementation, Other (with section labels)
- **Active agent checkmark** — Blue check icon next to the currently active agent
- **Agent icon & description** — Emoji icon and hover tooltip with role description
- **Keyboard navigation** — Arrow Up/Down to move, Enter to select, Escape to close
- Selecting an agent sends the agent command (e.g., `/BMad:agents:pm`) as the first prompt in the session

### 11.4 Project Overview Dashboard

For BMad projects, the overview page displays additional sections above the standard project overview (see §5.5):

**QA gate parse warning** — If any QA gate file has formatting errors, an amber warning banner lists the affected files at the top of the overview so you can fix them.

**BMad Summary Card:**
- Overall **completion percentage** with a progress bar
- **Done/total epics** and **done/total stories** counts
- Background refresh indicator

**Next Step Recommender:**
- Detects the current **workflow phase** (Pre-PRD, Pre-Architecture, Implementation, Completed)
- Shows context-aware **action buttons** (primary/secondary) that navigate to the right agent + task command
- Quick links: New Session, Queue Runner, File Explorer
- **Disabled during refresh** — While the background status revalidation is running, all recommendation buttons are disabled (dimmed) and a spinner with "Updating project status..." appears, preventing launches based on stale cached state
- See §11.5 for phase details

**Document Status Card:**
- Core documents: **PRD** and **Architecture** with exists/missing indicators
- Supplementary documents: Brainstorming, Market Research, Competitor Analysis, Project Brief, Frontend Spec, UI Architecture
- **"작성 필요"** (Required) badge for missing core documents; **"작성 권장"** (Recommended) for optional documents
- **Agent shortcut buttons** (→) to create missing documents with the appropriate agent
- **Sharded document support** — PRD and Architecture can be split into multiple files; expandable file tree view
- **Auxiliary documents** section — Stories and QA files with counts and expandable file trees

**Epic Progress Card:**
- Each epic shows a **color-coded progress bar** that reflects completion level
- **Done/planned** story count per epic
- Click to **expand** and see individual story statuses with color-coded badges
- Story file links to navigate directly to the story file
- Unwritten story count shown when planned > written

**Recent Issues Card** (replaces Quick Start for BMad projects):
- Last 5 issues with severity dot, title, and status badge
- Click to navigate to the project board
- Link to "View Board"

### 11.5 Workflow Phases & Recommendations

The Next Step Recommender analyzes the project state and suggests actions based on four phases:

**Phase 1: Pre-PRD** (PRD does not exist)
- **Primary:** Create PRD → PM agent
- **Secondary:** Brainstorming, Market Research, Competitor Analysis, Project Brief → Analyst agent
- Once a Project Brief already exists, the **Brainstorming** suggestion is hidden — the recommender treats the Brief as the brainstorm output and stops nagging

**Phase 2: Pre-Architecture** (PRD exists, Architecture does not)
- **Primary:** Create Backend / Frontend / Full-stack Architecture → Architect agent
- **Secondary:** Create Frontend Spec → UX Expert agent (if not exists)

**Phase 3: Implementation** (both PRD and Architecture exist)

Recommendations follow reverse workflow order (finish what's closest to done first):

- **Priority 1:** QA Passed/Waived stories → Commit and mark Done, mark Done without committing, or re-request QA review → Dev/QA agent
- **Priority 2:** QA Failed/Concerns stories → the next step depends on whether the developer has already recorded a fix for the *current* gate:
  - Fix already applied for this gate → Request QA re-review → QA agent
  - Fix still needed → Apply QA fixes → Dev agent
  - State unknown (a story from before this tracking existed, an external BMad project, or a manually-edited gate) → **both** "Apply QA fixes" and "Request QA review" are offered (apply-fixes leading) so you choose
- **Priority 3:** Ready for Review stories (no QA gate) → Request QA review → QA agent
- **Priority 4:** In Progress stories → Continue development → Dev agent
- **Priority 5:** Approved stories → Start development (Dev), or re-validate with Validate and Fix / Validate Only → PO agent
- **Priority 6:** Draft stories → Validate and Fix / Validate Only → PO agent
- **Priority 7:** Create next story → SM agent (when no actionable stories)

**Phase 4: Completed** (all planned stories are Done)
- Brainstorm new features → Analyst agent
- Add new epic → PM agent
- Add story to existing epic → SM agent

### 11.6 Queue Templates from PRD

Queue templates automate story development in batch. For details, see §9.9 (Queue Templates).

---

## 12. Harness Workbench

The **Harness Workbench** is the unified surface for managing everything Claude Code reads from the `.claude/` configuration tree — plugins, skills, MCP servers, hooks, slash commands, sub-agents, `CLAUDE.md`, and Hammoc-native `%snippets`. It lives inside each project's **Settings** tab (see §5.3) under the "Harness Workbench" group, so the workbench is always scoped to the project you're working on but can also reach the global (`~/.claude/`) versions of each item.

The same Settings tab also hosts four sibling harness-engineering panels next to the Workbench (each a top-level nav item, not one of the Workbench's own sections): **BMad Settings** (§12.16, BMad projects only), **Context Builder** (§12.17), **Observability** (§12.18), and **Plugin Marketplace** (§12.19).

### 12.1 Layout

The workbench has two stacked headers above a nine-section navigator:

- **Mode banner** — Workbench-wide; explains whether the project's `.claude/` is git-tracked or ignored (see §12.2)
- **Lint preferences button** — Top-right; opens a dialog to toggle the seven static-lint rules (see §12.12)

The section navigator is a vertical sidebar on desktop and a horizontally-scrolling pill row on mobile. Sections, in order:

1. **Plugins** — Installed Claude Code plugins (see §12.4)
2. **Skills** — `SKILL.md` skill bundles (see §12.5)
3. **MCP** — MCP server entries from `.mcp.json` / `~/.claude/.mcp.json` (see §12.6)
4. **Hooks** — Lifecycle hooks declared in `settings.json` (see §12.7)
5. **Commands** — Slash command files (see §12.8)
6. **Agents** — Sub-agent definitions (see §12.9)
7. **CLAUDE.md** — Project and global instruction documents (see §12.10)
8. **Snippets** — Hammoc `%snippet` library (see §12.11)
9. **Favorites** — Slash-command favorites with scope management (see §12.20)

When the workbench loads, every section's data is fetched in parallel and cached, so switching between sections feels instant. Each section's data also stays in sync with disk: any external change (made outside Hammoc) updates the corresponding card without a reload.

### 12.2 Share Mode Banner

A workbench-wide banner just above the navigator tells you how the project shares its `.claude/` configuration:

- **Team-shared** (gray banner) — `.claude/` is **not** ignored by git. Files committed here (skills, hook definitions, the project `CLAUDE.md`, etc.) ship with the repo and reach every teammate.
- **Private** (amber banner) — `.claude/` (or a parent path) is excluded by `.gitignore`. Files here stay on your machine, so a teammate cloning the repo gets none of them.

The banner is derived from the project root's `.gitignore`. Edit the rules and the banner updates the next time the workbench refreshes.

> The Private mode banner surfaces an **Export** action on its right edge (in addition to the workbench-wide Bundle menu) so you can ship the current harness state to a teammate as a single `.zip` bundle. See §12.15 for the full export/import flow.

### 12.3 Share Badges

Every editable card (skill, MCP, hook, command, agent, `CLAUDE.md`, snippet) shows a small **share badge** indicating that specific file's git scope:

- **Local** (gray) — File exists but is not tracked
- **Ignored** (amber) — `.claude/` is fully git-excluded; this file will not be committed
- Git-tracked files show **no badge** — shared-in-repo is the normal state, so only the exceptions are flagged. (Earlier versions put a blue "Shared" badge on every tracked file; that badge has been retired as noise)

The badge is computed per-file so a single project can mix shared and local items.

### 12.4 Plugins Panel

Lists every Claude Code plugin discovered under the project and global plugin roots:

- One card per plugin with name, version, and small component counts (skills, commands, agents, hooks, MCP servers it ships)
- A toggle switch enables or disables the plugin without uninstalling it
- Plugin-provided items appear (read-only) in the other workbench sections too, with a **"Plugin: <key>"** scope badge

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

Bundled skills (from a plugin's `skills/`) can only be opened read-only — copy them to Project or Global scope first to customize.

### 12.6 MCP Panel

Card grid for MCP server entries (from `.mcp.json` or `~/.claude/.mcp.json`):

- **Type badges** — `stdio`, `sse`, `http`, `ws`
- **Toggle** — Enable / Disable a server. Disabling moves the entry to a backup section of the JSON file rather than deleting it, so you can re-enable later
- **Editor** — Form fields for the server type, command, arguments (one per line), URL, headers (key/value rows), and environment variables (key/value rows). A mask toggle hides secret-looking values
- **Secret detection** — Values that look like API keys are marked inline. When you copy a server between scopes, a warning dialog lists detected secrets and requires explicit acknowledgement before copying
- **Fresh-spawn banner** — After enabling/disabling or editing a server, a banner reminds you that MCP changes only take effect on your **next** message in a new chat turn. A **Start new session** button is available

### 12.7 Hooks Panel

Hooks are grouped by lifecycle event (PreToolUse, PostToolUse, Stop, SubagentStop, SessionStart, SessionEnd, UserPromptSubmit, PreCompact, Notification):

- **Per-event sections** — Each event shows its hook cards and an inline "+ Add" button
- **Type badges** — `command` (shell command) and `prompt` (LLM-invoking)
- **Toggle** — Enable / Disable individual hooks
- **Matcher field** — Regex pattern that filters which tool calls (or events) the hook applies to; empty matcher means "all"
- **Parallel-execution badge** — Indicates when the hook runs alongside hooks from other sources for the same event
- **Cost warning** — `prompt`-type hooks invoke the LLM each time and show a cost/latency warning banner
- **Copy actions** — Same Project ↔ Global ↔ Plugin copy matrix as skills, with a review dialog that surfaces secret-looking values and command bodies before copying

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
- **Right column** — Project `<root>/.claude/CLAUDE.md` with its own share badge
- **Mobile** — Columns collapse to a User / Project toggle above a single editor pane

Each column is a CodeMirror Markdown editor with edit/preview toggle and the same 300 ms debounce auto-save as the other panels. Copy buttons (← / →) move content between columns; if both files have content, a confirmation dialog warns before overwriting.

Both files load into every Claude Code session in this project; the project version takes precedence when an instruction is defined in both.

### 12.11 Snippets Panel

Manages Hammoc-native `%name` snippets. (Slash-command favorites moved to their own panel — see §12.20.)

- Manages `%name` snippets from `<project-root>/.hammoc/snippets/`, `~/.hammoc/snippets/`, and the bundled set shipped with Hammoc (see §4.6)
- **Scope filter** — All / Project / Global / Bundled
- **+ New snippet** — Choose scope (Project or Global) and a name; an empty file is created and the editor opens
- **Editor** — CodeMirror with syntax highlighting for `%name%`, `{arg1}`, `{context}` tokens and an inline warning when a snippet references itself or forms a reference cycle (heuristic only — saves are not blocked)
- **Kebab menu** — Copy to the other scope, delete (with confirmation)
- **Bundled snippets** are read-only — copy to Project or Global scope first to customize

### 12.12 Static Lint

Every harness panel (skills, MCP, hooks, commands, agents) runs a background static-lint pass against its files. Lint output surfaces in three places:

- **Count badges on section nav** — A red dot with the error count and an amber dot with the warning count appear on the section tab when issues exist
- **Inline marker on cards** — The card header shows a small red or amber pill with the issue count; clicking jumps to the card detail or opens the editor
- **Issues list at the top of each panel** — Expandable list of every issue with file path, severity, and message. Each row carries two actions: **Go to file** and **Fix** (see below)

**Inline Fix with Claude:** Every lint issue row has a **Fix** button (labeled **Override & Fix** for plugin-provided files, since the fix is applied to an editable copy). Clicking it opens a new chat session pre-loaded with a bundled fix snippet matched to that rule (see §4.6), so Claude repairs the file for you. **Go to file** jumps to the card, or opens the raw file in the editor when no card exists. This also covers **malformed files**: a skill/command/agent whose frontmatter cannot be parsed may not render a card at all, but its lint row still offers both actions — Go to file opens the broken `.md` directly, and Fix launches the repair session with the file's path. Available in all five domains (skills, MCP, hooks, commands, agents).

**Rule preferences:** The **Lint preferences** button at the top-right of the workbench opens a dialog listing all seven rules. Each rule has an on/off toggle plus a description, and a **Restore defaults** button reverts the preferences. Preferences are stored globally (not per-project).

**Available rules:**

| Rule | Default | Catches |
|------|---------|---------|
| `naming/duplicate-across-sources` | on | The same name is declared twice within one scope (e.g. an MCP server in both `.mcp.json` and `.claude/.mcp.json`), so one copy silently wins. Same names across different scopes are normal precedence and are not flagged — the active scope is shown on the card badges |
| `hook/matcher-regex-invalid` | on | Hook `matcher` regex won't compile |
| `parse/yaml-json-error` | on | Frontmatter or JSON config can't be parsed |
| `mcp/command-not-on-path` | off | MCP `stdio` command is not on the server's `PATH` |
| `mcp/url-invalid` | on | MCP `url` field is malformed for the chosen transport |
| `agent/tools-non-standard` | on | Agent declares a tool name Claude Code does not recognize |
| `hook/env-var-undefined` | on | Hook body references `${VAR}` that is not set on the server |

### 12.13 Secret-on-Shared Guard

When you save (or copy) a harness file whose share badge is **Shared**, Hammoc scans the content for plaintext secrets — long base64-looking values, AWS-style keys, bearer tokens — using both pattern and Shannon-entropy checks. If a likely secret is detected, the save is blocked and a dialog appears with three options:

- **Move to local file** — Auto-create a sibling file (e.g., `settings.local.json` next to `settings.json`), move the value there, and re-save the original with a reference. This keeps the secret out of git
- **Mark this value as not a secret** — One-shot opt-out for this save only; the heuristic does not persist the decision
- **Cancel** — Close the dialog without saving

The dialog lists exactly which values were flagged (line numbers for text files, dot-paths for JSON/YAML) so you can verify before deciding. The entropy gate avoids tripping on ordinary base64-looking strings (image tokens, integration test fixtures) that fall below the threshold.

### 12.14 Fullscreen Editor

Every Markdown body in the workbench — skill body and raw view, skill bundle files, command body and raw view, agent system prompt and raw view, `CLAUDE.md` (both columns), snippet body — shows a small **Expand** button (⤢ icon) above the editor area. Clicking it opens a fullscreen overlay with the same CodeMirror instance, line wrapping, and a Markdown edit / preview toggle, so you can write long content without scrolling inside a narrow modal. Edits in the overlay sync back to the host panel through the same 300 ms debounce auto-save — there is no separate save button. Close the overlay with **X** or `Escape`. Read-only buffers (a plugin-scope file, a bundled snippet) show a small "read-only" chip in the overlay header.

### 12.15 Bundle Export / Import (Team Sharing)

When your project's `.claude/` tree is **fully git-ignored** (Mode B — typical when you use Hammoc itself to develop on Hammoc, or when your team intentionally keeps the harness out of source control), you can still share the entire workbench configuration with a teammate by exporting it as a single `.zip` bundle and importing on the other side. The workbench shows a **Bundle** menu (top-right of the workbench header, also surfaced as an **Export** button on the Mode B banner), with two actions:

- **Export bundle** — Opens a dialog summarizing what will be packed (the five domain cards + `CLAUDE.md` + snippets) and lets you choose how secrets are handled:
  - **Exclude (default)** — Secrets detected by the heuristic are stripped before packing; the recipient sees a *"N secrets removed"* toast after import. Use this when you want your teammate to fill in their own credentials.
  - **Include as `${ENV_REF}` placeholders** — Detected secrets are replaced with named environment-variable references and a hint table lists which keys the recipient needs to set. Good for sharing a config skeleton without leaking real values.
  - **Include explicit (with secrets)** — Plain-text secrets are packed as-is. This is the *"send it over secure DM and delete after use"* mode: you must check a second confirmation box before the dialog enables the download button, the resulting filename contains a visible `WITH-SECRETS` token, and a 5-second warning toast appears after the download starts.
- **Import bundle** — Drop a `.zip` (or browse for one). Before anything is applied, Hammoc shows a preview of every incoming item alongside what already exists, with three per-item actions (Overwrite / Skip / Add only if missing) and three bulk-action shortcuts. Bundles tagged *"with secrets"* require the recipient to acknowledge a separate *"this bundle contains plaintext secrets"* checkbox before the apply button activates, and bundles produced by a newer Hammoc version (`bundleVersion` greater than what the local server supports) are rejected outright with an upgrade hint.

The export/import flow only touches the workbench items themselves — `package.json`, repository code, and tracked files outside `.claude/` are never bundled. Bundles produced and consumed by the same Hammoc version are round-trip identical: re-importing your own export into an empty project reproduces the workbench cards byte-for-byte (handy for backups or for setting up a new dev machine).

### 12.16 BMad Settings (core-config Editor)

> Shown only for BMad projects (those with a `.bmad-core/` folder). For non-BMad projects this nav item is hidden entirely — no empty placeholder.

A form-based editor for BMad's `core-config.yaml`, so you can change BMad's paths and flags without opening a terminal or text editor. It is a top-level item in the project Settings left nav (a sibling of the Harness Workbench, not one of its sections).

Keys are organized into collapsible groups — **General**, **QA**, **PRD**, **Architecture**, and **Brownfield Epic** — and each value uses a widget matched to its type:

- **Toggle** for boolean flags (e.g., Markdown Exploder, PRD Sharded)
- **Path picker** for file/folder paths — a **Browse** button opens a file-tree dialog; paths are relative to the project root (e.g., Dev Story Location, QA Location)
- **Text** for plain strings (e.g., PRD Version, Slash Prefix)
- **Glob** with a live match preview that counts the files matching the pattern (e.g., Epic File Pattern)
- **Drag-sortable list** for path arrays (e.g., Dev Load Always Files, Custom Technical Documents)

Other behaviors:

- **Auto-save** — Text/path/glob edits debounce-save (~300 ms); toggles and list changes save immediately. Saves write `.bmad-core/core-config.yaml` while preserving comments and key order.
- **Raw YAML toggle** — A **Form / Raw** switch in the top-right lets you edit the file as raw YAML; switching back to Form preserves comments and ordering. A parse error keeps you in Raw mode until it is fixed.
- **Unknown Keys** — Keys the form doesn't recognize (for example, a newer BMad schema) are preserved and listed read-only in an "Unknown Keys" section at the bottom; edit them in Raw mode.
- **External-change banner** — If the file changes outside Hammoc while the panel is open, a banner with a **Reload** button appears.

After you change a path such as **Dev Story Location**, the BMad agents (e.g., `/dev`) pick up the new value on their next run.

### 12.17 Context Builder

The **Context Builder** automatically injects a block of context into every new chat session, so you don't have to re-explain "what was I working on" each time. It does this by generating a Claude Code **SessionStart hook** for you. Available on all projects.

You declare three kinds of content in the panel:

- **Reference files** — Project files that are read fresh and injected at each session start. Each file shows its byte size and an approximate token count. If the combined size nears the SessionStart output cap an amber warning appears; past the hard cap (red), the content spills to a file plus a preview instead of being injected inline, so trim the list when warned.
- **Dynamic variables** — Built-in values recomputed every session, each with an on/off toggle:
  - **Current branch** — the active git branch
  - **Active BMad story** — title and status of the most recently modified story file
  - **Recent commits** — the most recent commit subjects (count configurable)
  - **Today** — today's date
  - **Uncommitted files** — count of files with uncommitted changes
- **Custom commands** (advanced) — Arbitrary shell commands whose output is appended. Because these run automatically at every session start, each requires you to tick a confirmation checkbox ("I understand this command runs automatically at every session start"). Hammoc also flags commands that look like they contain a secret.

When you save, Hammoc generates a hook script under the project's `.hammoc/` folder and registers a SessionStart entry in `.claude/settings.json`. In the **Hooks** panel (§12.7) that entry is marked **"Hammoc Context Builder"**; editing it by hand there raises a sync-loss warning, since the Context Builder owns it — change it from this panel instead. The token-size hints reuse the same approximation as Observability (§12.18).

### 12.18 Observability

The **Observability** panel is the feedback loop for harness tuning: it shows which tools get called and how much of the context window each harness element consumes. Available on all projects.

**MCP / tool calls:**

- A **timeline** of recent tool calls (server, tool, response time, and success / failed / no-response status) and an **aggregate chart** of calls per server and per tool with average response time and error counts.
- **Filters** by server, tool, and time window (default: last 30 days).
- Only call **metadata** is recorded — server, tool, timestamp, argument and response **sizes**, and duration. Argument and response **bodies are never stored**, so file contents and secrets don't leak into the log.

**Token attribution:**

- A bar chart of how many tokens each harness element contributes — project and global `CLAUDE.md`, each skill's `SKILL.md`, and the Context Builder's injected block — with an overlay showing the total against the current model's context window.
- Inline hints show an **approximate** token count prefixed with `~` (a fast byte-based estimate), expressed two ways at once: as a percentage of the context window and as a share of the total harness prompt.
- An **Exact count** button calls Anthropic's official token-count API and caches the result by file content; if the call fails, the approximation is kept.

### 12.19 Plugin Marketplace

The **Marketplace** panel lets you discover Claude Code plugins from the marketplaces registered on your machine, complementing the install/toggle view in the Plugins panel (§12.4). Available on all projects.

- **Catalog** — One card per plugin parsed from each registered marketplace, showing name, description, version, author, category, a type badge (**Plugin** or **External MCP**), bundled-component counts, and an **Installed** badge when applicable.
- **Filter & search** — By name, category, type, and installed state.
- **Install / Uninstall guide** — Because Claude Code's plugin commands are interactive slash commands (not shell subcommands), the **Install** and **Uninstall** buttons open a dialog containing the exact command — e.g. `/plugin install <name>@<marketplace>` — with a **Copy** button. Paste it into your Claude CLI session to run it; plugin commands can't be executed from the Hammoc chat.
- **Add marketplace** — A form takes a marketplace URL and produces the matching `/plugin marketplace add <url>` command to copy.
- **Auto-refresh** — After you install or remove a plugin in your CLI session, Hammoc detects the on-disk change and updates both this catalog's **Installed** badges and the Plugins panel cards automatically.
- **Resilience** — If one marketplace's catalog file can't be read, only that marketplace shows an error badge and the rest still load. If the installed-plugins file is in an unrecognized format, a warning banner notes that installed state may be incomplete.

### 12.20 Command Favorites Panel

A dedicated workbench section for the slash-command favorites shown in the chat input's favorites bar (see §4.3):

- **Scope filter** — All / Project / Global tabs
- **Scope badges** — Each favorite shows where its command actually lives: **Project** (only in this project) or **Global** (available in every project — user-global, plugin-provided, and built-in commands all count as Global). The scope is derived from the command's real source at render time and cannot be set manually; the old manual scope picker is gone
- **Add favorite** — A star button opens a dialog listing every available `/slash` command not yet favorited; pick one to add it
- **Drag-reorder** — Drag the grip handle (arrow buttons on mobile) to rearrange
- **"Not found" marker** — Favorites whose underlying command no longer exists in the current project are flagged; they can be removed but not used
- Up to **20 favorites** total

---

## 13. Settings

Access settings via the gear icon or the Settings page. The page has **8 tabs**: Global, Project, Notifications, Claude Account, Hammoc User, Advanced, Help, and About. On desktop, tabs appear as a sidebar; on mobile, they use an accordion layout.

> Per-project overrides have moved out of this page. See §5.3 — they now live in each project's own Settings tab (the workbench-level General section).

**Multi-device sync** — Settings here are stored on the server, so they apply to every device and browser signed in to the same server, not just the one you changed them on. When you change a setting on one browser, other open browsers update live over the WebSocket connection without a manual refresh (the browser you changed it on is excluded from its own echo). This covers the Global and Advanced settings on this page and per-project settings (§5.3). Credential-style settings (Telegram bot token, Web Push) are managed through their own masked endpoints and are **not** broadcast. A few view-only states that depend on screen size — quick panel width/side, board view mode, Git diff layout, queue wrap — stay local to each browser by design.

### 13.1 Theme

- **Dark** — Dark background, light text (default)
- **Light** — Warm gray background, dark text
- **System** — Follows your OS/browser preference

Theme is stored locally per device (a "this device only" badge is shown next to the picker), so each browser/device can use a different theme even though other settings sync across devices (see multi-device sync above).

### 13.2 Language

Hammoc supports 6 languages:

- English
- 中文(简体) (Chinese Simplified)
- 日本語 (Japanese)
- 한국어 (Korean)
- Español (Spanish)
- Português (Portuguese)

Language is auto-detected from your browser settings. Override it manually in settings.

### 13.3 Default Model

Choose the default Claude model:

**Default:**
- **Default** — Uses the SDK/system default model

**Aliases (always latest version):**
- **Sonnet** — Latest Sonnet
- **Opus** — Latest Opus
- **Haiku** — Latest Haiku

**Mythos-class** (hidden unless credit-only models are allowed — see below):
- Fable 5 (always 1M, bills to usage credits)

**Claude 5:**
- Sonnet 5 (1M context)

**Claude 4.x:**
- Opus 4.8 (most capable, 1M context), 4.7, 4.6, 4.5, 4.1, 4
- Sonnet 4.6 (1M context), 4.5, 4
- Haiku 4.5

**Claude 3.x:**
- Sonnet 3.7, 3.5
- Haiku 3.5
- Opus 3, Sonnet 3, Haiku 3

> **1M context window**: Opus 4.8 and Sonnet 5 always run with their 1M window (included with Max). Sonnet 4.6's 1M window is **opt-in** and bills to usage credits — enable it per session with the "1M context" toggle in the model selector (see §2.15). Left off, Sonnet 4.6 uses a 200K window. Fable 5 always runs at 1M; its billing is per-model, not per-window.

**Allow credit-only models** — A separate checkbox in Global settings, **off by default**. Mythos-class models (e.g., Fable 5) bill to Anthropic usage credits instead of your subscription, so they are hidden from every model picker until you enable this. Once enabled, credit-only models appear in the pickers with an amber **Credit** badge and amber label text; selecting one requires no further confirmation — the badge is the cost signal. Your credit balance is visible under Settings > Claude Account (see §13.14).

Can be overridden per-project (see §5.3).

### 13.4 Default Permission Mode

Set how Claude handles file modifications:

| Mode | Behavior |
|------|----------|
| **Last Used** | Keeps the permission mode from the previous session |
| **Plan** | Claude plans but doesn't make changes |
| **Ask before edits** | Claude asks for approval before each change (default) |
| **Edit automatically** | Claude edits files automatically |
| **Bypass permissions** | Full autonomy, no restrictions |

**Auto-approve safety checks** — When Bypass mode is selected, a checkbox option appears to automatically approve CLI safety check prompts without user confirmation. Enabled by default.

Can be overridden per-project (see §5.3). Quick-cycle with `Shift+Tab` when the chat input is focused.

### 13.5 Markdown File Open Mode

Choose how `.md` files open by default:

- **Edit** — Opens in text editing mode
- **Preview** — Opens in rendered preview mode

### 13.6 File Explorer View

Default view for the file explorer:

- **Grid** — Icon-based Finder-style layout (default)
- **List** — Traditional file list

### 13.7 Layout Mode

Control the overall page width:

- **Narrow** — Content centered with a max width
- **Wide** — Full-width layout using all available screen space

Toggle via the layout button in the header.

### 13.8 Project Settings

Per-project overrides have moved out of the global Settings page. They now live inside each project under **Project → Settings → General** (see §5.3). The Harness Workbench group on the same tab covers plugin / skill / hook / MCP / command / agent / CLAUDE.md / snippet management for that project (see §12).

### 13.9 Chat Timeout

How long to wait for Claude's response:

- 1 minute
- 3 minutes
- **5 minutes** (default)
- 10 minutes
- 30 minutes

The timeout resets on every activity, and it only guards Claude's own generation. Waiting for **your** input — approving a permission prompt or answering an `AskUserQuestion` selection — pauses the timer, so those prompts never time out; step away and respond whenever you're back. If overridden by an environment variable, the field is disabled with an amber warning.

### 13.10 Default Thinking Effort

Set the default thinking effort for new sessions:

- **SDK Default** / Low / Medium / High / XHigh / Max
- Max is available on Opus 4.6, Sonnet 4.6, Opus 4.7, Opus 4.8, and Sonnet 5
- XHigh is available on Opus 4.7+, Sonnet 5, and Fable 5 (and is the SDK default for Opus 4.7+ and Fable 5)
- If the active model does not support the configured level, it falls back to High automatically — the saved preference is kept, only the request to the SDK is clamped
- The chosen level is preserved while the active model is still resolving (no flicker back to Default during project switches)

### 13.11 Quick Panel Defaults

- **Default Open** — Whether the quick panel opens automatically when entering a chat page (default: On)
- **Default Side** — Which side the quick panel appears on:
  - **Left** — Always opens on the left
  - **Right** — Always opens on the right (default)
  - **Last Used** — Remembers the last side you used and restores it

### 13.12 Display Name

Set a preferred name for the agent to use when addressing you:

- **Text input** — Enter any name (e.g., "Alex", "Jordan"). Leave empty for no specific form of address
- The name is injected into the system prompt, so Claude consistently addresses you by this name throughout conversations
- Prevents the agent from guessing your name from email addresses, account names, or other system context

### 13.13 Notifications

The Notifications tab contains two sections: Web Push and Telegram.

#### 13.12.1 Web Push Notifications

Receive browser push notifications when Claude needs attention. Requires HTTPS and a browser that supports the Push API (Chrome, Firefox, Edge, Safari 16+).

- **Subscribe** — Register the current browser to receive push notifications (requests browser notification permission)
- **Unsubscribe** — Remove the current browser's push subscription
- **Enable toggle** — Master switch to enable or disable web push delivery
- **Subscribed devices** — Shows the number of browsers currently registered
- **Test** — Send a test push notification to verify setup

> iOS: Add Hammoc to Home Screen first, then subscribe from within the PWA.

#### 13.12.2 Telegram Notifications

Get notified on your phone when Claude needs attention:

**Setup:**
1. Create a Telegram bot via [@BotFather](https://t.me/BotFather) — enter the Bot Token
2. Get your Chat ID via [@userinfobot](https://t.me/userinfobot) — enter the Chat ID
3. Both fields support **change** and **delete** operations; bot tokens are shown **masked** for security

**Enable/Disable:**
- Master **enable checkbox** — requires both Bot Token and Chat ID to be configured before it can be toggled on

**Chat Notification Types:**
- **Permission requests** — Claude needs approval for file changes
- **Completion** — Chat task finished
- **Error** — Something went wrong during chat

**Queue Notification Types:**
- **Queue start** — Queue execution began
- **Queue complete** — Queue finished all items
- **Queue error** — Queue encountered an error
- **Queue input needed** — Queue paused, waiting for user input

**Other Options:**
- **Always notify** — Get notified for every message (suppressed when the session is visible in the browser)

**Test:** Click "Send Test" to verify your configuration.

**Access URL:** Set your Hammoc base URL (e.g., `http://192.168.1.100:3000`) so notification links open directly in your browser.

**Environment Variables:** Bot Token and Chat ID can be set via environment variables, which take priority over saved values (shown with an amber "Env" indicator).

### 13.14 Claude Account

Shows the Claude Code account that Hammoc is using, plus live subscription usage. Also provides in-app sign-in and multi-account management.

**Active account info:**

- **Account info** — Email, Subscription plan, Provider (e.g., Claude API / Claude.ai), Organization (if applicable), and the timestamp of the last fetch
- **Usage bars** — Progress bars showing consumption of the **5-hour window** and **7-day window** quotas, with color thresholds (green / yellow / red at 50% / 80%) and reset times. Plans with per-model weekly quotas show an additional bar per capped model (e.g., "7-day window (Fable)") — these extra bars appear only here, never in the input-area status dots
- **Extra usage credits** — When the account has usage credits, a credit section (laid out after claude.ai's billing page) appears below the usage bars showing **Spent this month** (as a progress bar when a monthly limit is set), the **Monthly spending limit**, and the **Current balance**. A negative balance (overdraft) is shown in red — it is a valid state, not an error. If extra usage is turned off or exhausted, an amber notice says so
- **Rate-limit notice** — If usage lookups get throttled by the API (for example after rapid account switching), an amber note replaces the bars and states when checks resume automatically
- **Refresh** — Manually fetch the latest account info and usage from the API (spinner shown while refreshing). Toast confirms success or failure
- **Sign out** — Log out of the active Claude account
- If no data has been fetched yet, a helper line explains that account info fills in automatically after the first chat or after clicking Refresh

**In-app sign-in:**

Sign in to Claude directly from Hammoc — no terminal needed:

1. Click **"Sign in to Claude"** (shown when no account is linked, or when adding an account)
2. Click **"Open authorization page"** to open the OAuth page in a new browser tab (or use **"Copy link"** to copy the URL)
3. Approve access on the Claude website, then paste the authorization code into the input field
4. Click **"Submit code"** to complete sign-in

If an error occurs, a **"Try again"** button restarts the flow. The same sign-in flow is also available during onboarding (see §1.3).

**Multi-account management:**

Store and switch between multiple Claude accounts without re-authenticating each time:

- **Accounts list** — All stored accounts are shown below the active account info. The active account is highlighted with a green border and checkmark
- **Switch** — Click the **Switch** button on any inactive account to make it the active account. If the session has expired, Hammoc prompts a re-login
- **Remove** — Click the trash icon on an inactive account to permanently delete its stored credential (with confirmation dialog). The active account cannot be removed — switch to another account first
- **Add account** — Click **"+ Add account"** at the bottom of the list to sign in to another Claude account using the same OAuth flow. Click **Cancel** to close without adding
- Account changes sync across all open browser tabs in real-time

### 13.15 Hammoc User

Local Hammoc authentication (independent of your Claude Code account):

- **Change password** — Enter your current password, new password, and confirm. Minimum 4 characters. After changing, you'll be signed out and redirected to the login page.
- **Logout** — Sign out immediately.

### 13.16 System Prompt

Customize Claude's behavior by adding your own instructions on top of Hammoc's maintained base prompt. The editor is split into a read-only **system-managed** area and an editable **additions** area, so you layer your customizations on top instead of replacing the entire prompt:

- **System-managed sections (read-only)** — A collapsible accordion showing the base prompt Hammoc assembles automatically: a common section (Hammoc identity, code-reference conventions, feature pointers), an engine-specific section (SDK or CLI), and a BMad section when the project is a BMad project. Labeled "Auto-assembled — not editable"; expand it to see exactly what is being sent
- **Your additions** — An editable textarea (with **auto-save**) where you append your own instructions. These are added to the base prompt rather than overwriting it. A **"Custom additions in use"** badge appears when the area is non-empty
- **Migration banner** — If you previously customized the prompt in the old single-textarea editor, a one-time notice explains that the prompt was restructured; review your additions, remove anything that now duplicates the managed sections, and dismiss it
- **Character count** — Total characters shown below the editor; hover to see the **system + you** breakdown
- **Restore Default** button — Appears once you have additions; clears your additions back to empty (the managed sections are always present and cannot be removed)
- **Template variables** — Listed below the editor with descriptions (e.g., `{gitBranch}`, `{gitMainBranch}`, `{gitStatus}`); variables are resolved at runtime
- **Preview Full Prompt** — Toggle to see the fully assembled prompt (managed sections plus your additions) with variables resolved for the current project

The system prompt applies to both conversation engines (SDK and CLI). The managed base focuses Claude on Hammoc-specific features (snippets, queue runner, board, BMAD, permission modes, sessions) and points at the manual + internals docs that Hammoc syncs to `~/.hammoc/docs/` on every server boot, so agents always have current docs even when run from a fresh install.

### 13.17 Conversation Engine

Hammoc can run conversations through one of two engines. The engine picker in Settings shows them as **side-by-side comparison cards** with a Recommended / Beta badge:

- **SDK** (default, Recommended) — The Claude Agent SDK. Responses stream token-by-token. Every model and feature is supported.
- **CLI** (Beta) — Routes your conversation through the Claude Code CLI. Its main draw is billing: it draws on your Claude **subscription** rather than separate API credits. Responses arrive block-by-block.

**Trade-offs:**

| | SDK | CLI |
|---|---|---|
| Billing | API credits | Subscription pool |
| Response rendering | Token-by-token streaming | **Block-by-block** — each completed block appears at once |
| Progress feedback | Live token stream | Optional "↓ N tokens · Ns" counter while generating |

Your conversation history is identical either way — both engines write the same session files, so a chat created in CLI mode reloads and renders exactly like an SDK chat, and you can switch engines between sessions without losing or garbling history. The engine is chosen per session at the moment you send; there is no live mid-conversation switch.

Everything interactive works the same in CLI mode as in SDK mode: live tool-call cards, permission prompts, selection cards, extended thinking, image attachments (see §2.4), and code rewind all behave identically. Claude is equally Hammoc-aware in both engines.

**Live permission mode switch** — During a CLI chat, clicking the permission mode button (or pressing `Shift+Tab`) changes the mode immediately, not just for the next session.

CLI engine settings have moved to **Advanced Settings** (see §13.18) under the "CLI engine only" group.

### 13.18 Advanced Settings

Settings in the Advanced tab are organized into three groups: Common (both engines), SDK engine only, and CLI engine only.

**Common (both engines):**
- **System prompt** — Add your own instructions on top of the managed base prompt; applies to both engines (see §13.16)
- **Server management** — Development mode: "Server Rebuild" button. Production mode: version display, update check, and install
- **File checkpointing** — Chat sessions (default on, required for code rewind §2.20) and queue runner (default off)
- **Card entrance animation** — Streaming cards fade/slide in one at a time (default on, both engines)
- **Auto-compact when context fills** — Master switch for automatic context compaction (default on). When disabled, manage compaction manually via `/compact` or the usage donut (see §2.10)

**SDK Parameters (SDK engine only):**
- **Max Thinking Tokens** — Limit Claude's extended thinking tokens (1,024–128,000)
- **Max Turns** — Limit conversation turns per query (1–100)
- **Max Budget (USD)** — Set cost limit per query ($0.01–$100)

> **Scope (as of v1.3.0)**: these SDK parameters now apply to **both** direct chat sends and Queue Runner executions. Earlier releases silently dropped them in the queue path — if your queue runs started honoring Max Turns or Max Thinking Tokens after upgrading, this is why. Adjust the values if the new behavior surprises you.

**CLI engine settings:**

These settings apply only while the CLI engine is active (see §13.17):

- **Show thinking summaries** — Surface Claude's thinking summaries while generating a response (default on). Whether summaries actually appear can also depend on your Claude version.
- **Show generation progress** — Toggle the live "↓ N tokens · Ns" indicator shown during generation (default on).
- **Synthetic typing** — Re-animate each completed block character-by-character as it arrives, mimicking the SDK's token-by-token feel. Purely cosmetic; off by default.
- **Resume confirm** — When resuming a large or old session, Claude may show a confirm menu asking whether to "resume from summary" or "resume the full session". This setting controls how Hammoc handles that menu: **Ask each time** (default) shows an interactive card so you choose; **Auto: resume from summary** or **Auto: resume full session** auto-picks without blocking the turn.
- **Screen-stall detection** — If generation appears stuck for a configurable duration (default 20 seconds), a soft amber warning appears with a "Stop" button. Advisory only — Hammoc never auto-aborts. Set to 0 to disable.
- **Claude screen mirror** — Show a read-only terminal mirroring Claude's raw output during CLI-mode chats; on by default. Useful when a card is slow to arrive or the progress counter freezes. The panel is draggable and resizable, with a copy button for the full buffer. Turn it off if you find it distracting.
- **Claude binary path** — Manually point Hammoc at a specific `claude` executable. Leave empty to auto-detect. If the path is invalid, Hammoc falls back to auto-detect.

### 13.19 Help

In-app usage guide within the Settings page:

- **Basic chat usage** — How to use the chat interface
- **Slash commands** — Available command reference
- **Permission mode guide** — Plan, Ask Before Edits, Edit Automatically explained
- **BMad Method** — Quick guide to the BMad workflow
- **Keyboard shortcuts** — Key bindings table (Enter, Shift+Enter, Escape, Ctrl+C, F7/Shift+F7, /)

### 13.20 About

Displays app information:

- App name and version number
- Project description
- Author with link
- License type
- **GitHub Issues** link
- **Server status** — Healthy/unhealthy with color indicator dot
- **Server version**
- **Server time** — Localized timestamp

### 13.21 Resident Engine (SDK)

With the SDK engine, Hammoc keeps recently used chat sessions "warm" between turns so a follow-up message starts instantly instead of paying an engine cold-start. Two Global settings bound this:

- **Resident Engine Limit** — How many sessions stay warm at once: 4 / **8 (default)** / 16 / 32 / 64. Beyond the limit, the least-recently-used session is retired; your next message to it restarts the engine (about 3 seconds) with no loss of history
- **Resident Engine Idle Timeout** — How long an idle session stays warm before being retired to free resources: 5 / **10 (default)** / 30 / 60 minutes

Turns in progress are never affected — retirement only happens between turns. Both settings are ignored by the CLI engine.

---

## 14. Keyboard Shortcuts

### Chat

| Shortcut | Action |
|----------|--------|
| `Enter` | Send message (desktop only) |
| `Shift+Enter` | New line in message |
| `ESC` | Abort generation / close command palette |
| `Ctrl+C` | Abort generation (only when no text is selected; otherwise copies) |
| `↑` / `↓` | Navigate prompt history (when cursor is at start/end of input; on touch devices, swipe up on the empty input instead) |
| `/` | Open slash command palette (auto-triggered when input starts with `/`) |
| `*` | Open star command palette (auto-triggered when input starts with `*`, requires active agent) |
| `%` | Open snippet autocomplete palette (auto-triggered when input starts with `%`) |
| `Tab` | Select highlighted command from palette |
| `Shift+Tab` | Cycle permission mode (Plan → Ask before edits → Edit automatically → Bypass) |
| `Ctrl` (hold) | Temporary chain mode while held |

### Message Actions

| Shortcut | Action |
|----------|--------|
| `Ctrl+Enter` / `Cmd+Enter` | Accept edited message |
| `ESC` | Cancel message edit |

### Quick Panel

| Shortcut | Action |
|----------|--------|
| `Alt+1` | Toggle Sessions panel |
| `Alt+2` | Toggle Files panel |
| `Alt+3` | Toggle Git panel |
| `Alt+4` | Toggle Terminal panel |

Note: Quick panel shortcuts are disabled when an input or textarea is focused.

### Editor

| Shortcut | Action |
|----------|--------|
| `Ctrl+S` / `Cmd+S` | Save file |
| `ESC` | Close editor |

### Diff Viewer

| Shortcut | Action |
|----------|--------|
| `F7` | Next change |
| `Shift+F7` | Previous change |
| `ESC` | Close diff viewer (fullscreen mode) |

### Image Viewer

| Shortcut | Action |
|----------|--------|
| `←` / `→` | Previous / next image (when multiple images form a set) |
| `ESC` | Close image viewer |

### PDF Viewer

| Shortcut | Action |
|----------|--------|
| `←` / `→` | Previous / next page |
| `ESC` | Close PDF viewer |

### Terminal

| Shortcut | Action |
|----------|--------|
| `Ctrl++` or `Ctrl+=` | Increase font size |
| `Ctrl+-` | Decrease font size |
| `Ctrl+0` | Reset font size |
| `←` / `→` | Switch between terminal tabs |
| `Delete` | Close active terminal tab |

---

## 15. Environment Variables

### Server

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Server port |
| `HOST` | `0.0.0.0` | Bind address (all interfaces) |
| `NODE_ENV` | — | Set to `production` for optimized mode |
| `TRUST_PROXY` | `false` | Enable reverse proxy support. Set to `true` when behind Cloudflare Tunnel, nginx, etc. |
| `CORS_ORIGIN` | `true` | CORS origin policy. `true` allows any origin (local/VPN use). Set a specific URL (e.g., `https://hammoc.example.com`) to restrict |
| `ANTHROPIC_API_KEY` | — | Anthropic API key (required for Claude Code to function) |
| `CHAT_TIMEOUT_MS` | `300000` | Chat response timeout in milliseconds (5 minutes). Overrides the Settings UI value |
| `LOG_LEVEL` | `INFO` (prod) / `DEBUG` (dev) | Logging level: ERROR, WARN, INFO, DEBUG, VERBOSE |
| `TERMINAL_ENABLED` | `true` | Enable/disable terminal feature (set `false` to disable). Overrides the Settings UI value |
| `SHELL_TIMEOUT` | `30000` | Time (in ms) before an idle terminal session is cleaned up |
| `MAX_TERMINAL_SESSIONS` | `10` | Maximum concurrent terminal sessions |
| `TELEGRAM_BOT_TOKEN` | — | Telegram bot token (takes priority over Settings UI value) |
| `TELEGRAM_CHAT_ID` | — | Telegram chat ID (takes priority over Settings UI value) |
| `BASE_URL` | — | Fallback base URL for Telegram notification links (e.g., `http://192.168.1.100:3000`) |

### Client (Vite)

| Variable | Default | Description |
|----------|---------|-------------|
| `VITE_SERVER_PORT` | `3000` | Server port the client connects to (useful for multi-instance setups) |
| `VITE_LOG_LEVEL` | — | Client-side debug log level: ERROR, WARN, INFO, DEBUG, VERBOSE |

---

## 16. Troubleshooting

### 16.1 "Claude Code CLI not found"

Claude Code CLI must be installed and in your PATH:

```bash
claude --version
```

If not installed, follow the [Claude Code documentation](https://docs.anthropic.com/en/docs/claude-code). The onboarding wizard checks CLI status automatically on first launch (see §1.3).

### 16.2 "Authentication required" / `claude login`

If the chat displays an authentication error, Claude Code needs to be logged in. Two options:

- **In-app** — Go to **Settings > Claude Account** and click **"Sign in to Claude"** to complete the OAuth flow without leaving Hammoc (see §13.14)
- **Terminal** — Run `claude login` in a terminal session

### 16.3 API rate limit exceeded

When Anthropic API rate limits are reached, the chat shows a rate limit error with a retry delay. Solutions:

1. Wait for the indicated retry period and try again
2. Reduce concurrent sessions or shorten prompts
3. Check your API usage / plan limits on the Anthropic console
4. The header status indicator shows API health (yellow triangle = API unavailable)

### 16.4 "Connection lost" / Reconnecting

Hammoc automatically reconnects when the connection is lost. The header shows a status indicator: green (connected), yellow spinning (reconnecting), or red (disconnected with manual Reconnect button).

On mobile, the app automatically recovers when returning from background.

If the connection doesn't recover:

1. Check that the server is still running
2. Click the Reconnect button in the header (appears when disconnected)
3. Refresh the browser
4. Restart the server: `hammoc` or `npm start`

### 16.5 Port already in use

The server automatically retries when the port is in use. If it still fails:

```bash
hammoc --port 3001
```

Or set the environment variable: `PORT=3001 hammoc`

### 16.6 Terminal not available

Terminal may be disabled when:

- Accessing from an external network (security restriction — only local IPs are allowed)
- `TERMINAL_ENABLED=false` is set in environment
- Maximum terminal sessions reached (default 10, configurable via `MAX_TERMINAL_SESSIONS`)

### 16.7 Reset password

If you forgot your password:

```bash
hammoc --reset-password
```

This prompts you to set a new password. Alternatively, delete `~/.hammoc/config.json` and restart the server to re-trigger the password setup flow in the browser.

### 16.8 Chat timeout

If Claude's responses are timing out:

1. Go to **Settings > Global** and adjust the **Chat Timeout** dropdown
2. Available values: 1 min, 3 min, 5 min (default), 10 min, 30 min
3. Complex tasks (large codebases, multi-file edits) may need longer timeouts
4. If the `CHAT_TIMEOUT_MS` environment variable is set, it overrides the UI setting (shown with an indicator)

### 16.9 Large file warning

Files over 1 MB display a truncation warning. Consider:

- Using the terminal to view large files
- Opening in an external editor
- Breaking large files into smaller ones

### 16.10 Data locations

If you need to find or back up your data:

| Data | Path |
|------|------|
| App config & password | `~/.hammoc/config.json` |
| User preferences | `~/.hammoc/preferences.json` |
| Queue templates | `<project-root>/.hammoc/queue-templates.json` (per project) |
| Chain failures | `~/.hammoc/chain-failures/<sessionId>.json` (per session) |
| Global snippets | `~/.hammoc/snippets/` (shared across all projects) |
| Project snippets | `<project-root>/.hammoc/snippets/` (per project) |
| Global harness items | `~/.claude/` (skills, agents, commands, hooks, `CLAUDE.md`, `.mcp.json`, `settings.json`) |
| Project harness items | `<project-root>/.claude/` (same layout as global; project takes precedence) |
| Session data | `~/.claude/projects/` |
| Web Push VAPID keys | `~/.hammoc/vapid-keys.json` |
| Web Push subscriptions | `~/.hammoc/push-subscriptions.json` |
| TLS certificates | `~/.hammoc/key.pem`, `~/.hammoc/cert.pem` |
| Manual shards (synced) | `~/.hammoc/docs/manual/` and `~/.hammoc/docs/.manual-version` (auto-synced from the npm package on server boot; agents read these via the absolute path embedded in the system prompt) |
| Internals docs (synced) | `~/.hammoc/docs/internals/` (agent-only mechanism reference; also re-synced when the package version changes) |
| Server logs | `./logs/server-YYYY-MM-DD.log` (daily log files in working directory) |
