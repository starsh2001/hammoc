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
11. [Development Methodologies](#11-development-methodologies)
12. [Harness Workbench](#12-harness-workbench)
13. [Settings](#13-settings)
14. [Keyboard Shortcuts](#14-keyboard-shortcuts)
15. [Environment Variables](#15-environment-variables)
16. [Troubleshooting](#16-troubleshooting)
17. [Script Runner (HammocScript)](#17-script-runner-hammocscript)

---

## 1. Getting Started

### 1.1 Installation

On **Windows x64**, you can start and manage the server from the system tray with [Hammoc Launcher](#18-hammoc-launcher-for-windows). If you use Launcher, skip the terminal commands below. Both methods run the same Hammoc server and require Node.js and npm.

**Option A: Run with npx (no global install)**

```bash
npx hammoc
```

**Option B: Global install**

```bash
npm install -g hammoc
hammoc
```

**Option C: From source (development)**

Use the latest Node.js 22 patch (at least 22.13.0) for the source development toolchain.

```bash
git clone https://github.com/starsh2001/hammoc.git
cd hammoc
npm install
npm run build -w packages/shared
npm run dev
```

Build the shared package before the first development run. If you later edit `packages/shared`, rebuild it or run `npm run dev -w packages/shared` in a separate terminal to watch for changes. In development the server runs on port 3001 and the app opens at http://localhost:5173.

### 1.2 System Requirements

- **Node.js** >= 22.0.0 with **npm** (latest Node.js 22 patch recommended — reading Codex conversations that Codex has compressed needs 22.15 or later, §16.12; for source development, use a Node.js 22 patch at least 22.13.0)
- **At least one connected engine** — Claude, Codex, or both:
  - **Claude** — Connect a Claude account or an Anthropic API key during onboarding. Hammoc includes the Claude runtime; a separate Claude Code CLI installation is not required
  - **Codex** — Press **Install** during onboarding (or in Settings › Account) and Hammoc downloads its own pinned copy of Codex (a download of up to about 170 MB) on the machine running Hammoc, then sign in with your ChatGPT account. A separately installed Codex CLI is not required (§2.27)
- Modern browser (Chrome, Firefox, Safari, Edge)

Claude sessions currently use the SDK engine; the separate Claude CLI transmission mode is disabled (§13.17). Codex runs from the Hammoc-managed copy described in §2.27.

**Script Runner dependencies:** `isolated-vm` and `esbuild` are installed as optional npm dependencies. If either cannot be installed or loaded, Hammoc can still start and serve chat, but script execution (including dry runs and methodology auto loops) is unavailable. The Script Runner hub shows the reason; see §16.11 for recovery steps.

### 1.3 First Launch

If you use Launcher, right-click its tray icon and choose **Open Hammoc**. If you started Hammoc from a terminal, open the setup link it prints or visit http://localhost:3000 with the default settings. Hammoc skips steps you've already completed. Returning users can sign in with their existing password.

1. **Display Name** — Optionally set a name for the AI to use when addressing you (can also be changed later in Settings, see §13.12). Click **Next** or **Skip**
2. **Password** — Set an admin password of at least 12 characters. The first time, you also need the **setup code** to confirm you have access to the server. In Launcher, open **Status and Log** and look for **Setup code**. In a terminal, the setup link fills in the code for you. You can also find it in the server log. Keep both the link and code private. After too many failed sign-in attempts, Hammoc temporarily locks sign-in and shows a countdown. Each repeat lockout lasts longer.
3. **Connect Engines** — Claude and Codex appear as **equal-rank connection cards**, each showing its live connected/not-connected state. Connect whichever you want — Claude only, Codex only, or both. **At least one connected engine** is required to proceed; with zero connected the Continue button stays disabled with a "connect at least one engine" hint. Connected cards remain clickable to re-check the account or sign in again
   - **Claude card** — opens the Claude connect step. Choose **Claude subscription** (sign in with a Pro, Max, Team, or Enterprise account — an OAuth flow opens the authorization page in a new tab; copy the authorization code back into the wizard) or **API key** (enter an Anthropic API key directly, format: `sk-ant-...`)
   - **Codex card** — opens the ChatGPT connect step (§2.27). If Codex is not installed yet, press **Install** — Hammoc downloads and manages its own copy (§2.27); if it's installed but signed out, an in-app device-auth flow shows a verification link and a one-time code — open the link **on any device** (your phone works) and enter the code there. Already connected? The step just shows your account
   - Completing or skipping an engine sub-step always returns to the engine hub — the cards refresh their state, and **Continue** unlocks once one engine is connected. A Codex-only setup completes onboarding just fine; Claude is not required
4. **First Project** — Enter a project directory path or click **Browse** to pick a folder visually (see §5.2 for the directory picker). Click **Skip** to add a project later
5. **All Set** — Confirmation screen with auto-redirect to the home page

Use the **Back** button or `Escape` to return to a previous step at any time.

### 1.4 Mobile Access

Set your password on the computer first (§1.3). Keep the server running and connect your phone or tablet to the same trusted network.

**With Hammoc Launcher**, only the host PC can connect by default. To allow other devices on your network:

1. Right-click the tray icon and open **Settings...**.
2. Select **Allow access from other devices on the network** and click **Save**.
3. When your current work has finished, choose **Restart Server** from the tray menu.
4. Open **Status and Log** and enter the **From other devices** address in your phone's browser.

To return to PC-only access, clear the same checkbox, save, and restart the server.

**With the default terminal command**, replace `<your-computer-ip>` with the computer's local IP address and open this URL on your phone:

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

All options are also available as environment variables (see [Environment Variables](#15-environment-variables)).

Only one Hammoc server can run on one data folder (`~/.hammoc`) at a time — a second server is refused even on another `--port` (see [Another Hammoc server is using this data folder](#165-port-already-in-use)).

### 1.6 Remote Access (Reverse Proxy)

Anyone signed in to Hammoc can run commands on this computer through chat, so the password is what stands between the network and your machine. Before opening Hammoc beyond your own network, prefer a VPN (e.g. Tailscale) or a sign-in check in front of the tunnel (e.g. Cloudflare Access) — and use a long, random password.

If you expose Hammoc through a reverse proxy or tunnel (Cloudflare Tunnel, nginx, etc.), use `--trust-proxy` and `--cors-origin`:

```bash
npx hammoc --trust-proxy --cors-origin https://hammoc.yourdomain.com
```

When the proxy runs on the same computer, add `--host 127.0.0.1` too, so the port can be reached only through the proxy.

**What `--trust-proxy` enables:**
- Reads the real client IP from proxy headers — sent by a proxy on the same computer — for login throttling and local-network-only features. Without it, every visitor arriving through the proxy looks like `127.0.0.1`: one visitor's failed logins lock everyone out, and the terminal opens to anyone signed in through the proxy. Hammoc writes a warning to its log when it sees a proxy without this flag
- Sends HSTS and asks browsers to upgrade sub-resources to HTTPS

**What `--cors-origin` does:**
- Names the public address your browser uses. Hammoc accepts state-changing requests and WebSocket connections only from its own address. If your proxy rewrites the `Host` header (nginx does unless you add `proxy_set_header Host $host;`), set `--cors-origin` to that address — otherwise requests are refused as cross-origin, and the server log says so with the fix. Cloudflare Tunnel, ngrok and Caddy pass the `Host` header through unchanged

**Security features (always active, no configuration needed):**
- Security headers (CSP, X-Frame-Options; HSTS with `--trust-proxy`)
- Session cookies are marked `Secure` whenever the connection is HTTPS — Hammoc's own TLS (§1.7) or a TLS proxy on the same computer
- Pages from other origins — other sites, or another port on the same host such as a dev server — cannot act on Hammoc or open its WebSocket, even in a signed-in browser
- Changing the password signs out every other session at once, including connections that are already open
- Setting the first password requires the setup code from the server terminal or Launcher's **Status and Log** window (§1.3)
- Server management APIs (restart, update) restricted to the local network
- Terminal access restricted to local network IPs
- Login brute-force protection: 5 failed attempts lock that client out, and each repeat lockout doubles (30 seconds up to 15 minutes). At most 100 failed attempts per hour are accepted across all clients (sign-ins on the server computer itself are exempt, so you can always get in there); IPv6 clients count per /64
- `~/.hammoc/config.json` (password hash, session key) is readable by your user account only
- The version number is shown only to signed-in users

> **Note:** Hammoc does not apply request-level rate limiting itself — traffic shaping is an infrastructure concern. Configure it at your reverse proxy / WAF / API gateway (nginx `limit_req`, Cloudflare WAF rules, etc.).

### 1.7 HTTPS / TLS

Hammoc automatically enables HTTPS when TLS certificates are found:

1. Place your certificate files in the `~/.hammoc/` directory:
   - `~/.hammoc/key.pem` — Private key
   - `~/.hammoc/cert.pem` — Certificate (or full chain)
2. Restart Hammoc — it will detect the files and start an HTTPS server
3. The startup log will show `TLS: enabled (certs from ~/.hammoc/)`

If no certificates are found, the server runs over HTTP as usual. With TLS enabled, session cookies are marked `Secure` automatically.

> **Tip:** For local development, you can generate self-signed certificates with `mkcert` or `openssl`. For production, use certificates from Let's Encrypt or your domain provider.

### 1.8 Hammoc Launcher for Windows

Hammoc Launcher is the official **Windows x64** tray app for running the Hammoc server. You work in your browser as usual. Launcher needs **Node.js 22 or later and npm**. It runs from a single executable without a separate installer or .NET installation.

1. If Hammoc is already running in a terminal, finish any active work and stop that server before starting Launcher on the same port.
2. [Download HammocLauncher.exe](https://github.com/starsh2001/hammoc-launcher/releases/latest/download/HammocLauncher.exe) from the official repository. Save it in a permanent folder and double-click it. Launcher starts the server automatically. The first start can take a little longer while npm downloads Hammoc.
3. Find the Hammoc icon in the Windows system tray. If it's hidden, expand the arrow next to the clock. Double-click the icon to open **Status and Log**. On a fresh installation, look for **Setup code** in the startup log.
4. Once the server is running, right-click the tray icon, select **Open Hammoc**, and complete [first-time setup](#13-first-launch). To connect a phone, follow [Mobile Access](#14-mobile-access).

**Everyday controls**

- **Start Server**, **Stop Server**, and **Restart Server** control the server while Launcher stays in the tray. Wait for active work to finish before stopping or restarting.
- **Update Server** updates Hammoc. When a new Launcher version is available, **Get Launcher** opens its release page.
- **Settings...** lets you change the port and network access. Select **Save**, then **Restart Server** to apply those changes. **Start Hammoc Launcher when I sign in to Windows** takes effect immediately.
- Closing the browser or the log window leaves the server running. **Exit Hammoc Launcher** stops the server and closes Launcher.

The executable is unsigned. The [latest release](https://github.com/starsh2001/hammoc-launcher/releases/latest) includes the SHA-256 checksum and verification instructions. If Windows blocks the executable, you can run [`npx hammoc`](#11-installation) instead.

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

**Long conversations:**

- **Opens at the latest messages** — A session opens with its most recent messages (up to 50) instead of the whole history, so even very long conversations open quickly
- **Earlier messages load as you scroll up** — Reach the top of the message list and the previous page attaches automatically; a **"Load more messages"** button at the top of the list does the same thing
- **Your place is kept** — While earlier messages are added above, the message you were reading stays where it was on screen; the view does not jump to the bottom
- **Stays fast at any length** — Only the messages near the screen are kept on the page, so scrolling and streaming stay smooth however long the conversation grows
- **Quick to reopen** — For a Claude conversation whose record is 8 MB or larger, the server keeps a copy of what it already read (in a `history-cache` folder next to the record, §16.10), so reopening it — even after a server restart — and ending a turn read only what was added since. The first time such a conversation is opened, the whole record is read once. The copy is checked against the record each time and rebuilt when anything differs; deleting it is harmless
- **While it loads** — A conversation shows a loading screen until its history arrives; the **new session** screen appears only when the server says the conversation has no messages, or for a session you just created. A turn already running in it shows under the loading screen. Reading a very large record can take a while: as long as the server reports progress, the screen keeps waiting instead of showing an error

### 2.3 Markdown & Code Blocks

Messages support full GitHub-flavored markdown:

- Headers, bold, italic, strikethrough
- Ordered and unordered lists
- Tables
- Blockquotes
- Links — web links open in a new tab; links to files and folders open inside Hammoc (below)
- Inline code and fenced code blocks

**HTML support:**
- Inline HTML tags are rendered alongside markdown (e.g., `<div>`, `<span>`, `<table>`)
- Dangerous elements (`<script>`, `<iframe>`, `<style>`, event handlers) are automatically stripped for XSS protection

**Relative path resolution:**
- File links and image references in markdown resolve relative to the source file's directory
- Parent traversal (`../`) is supported (e.g., `../../config.json` navigates up two levels)
- Clicking a file link opens it where it belongs: text files in the text editor, images in the image viewer (§6.4), PDFs in the PDF viewer (§6.6), and video and audio files in the media player, which starts playing right away (§6.7)
- **Folder links** — A link to a folder shows that folder instead of failing as a file. In an ordinary project conversation the quick panel's Files tab opens with the folder expanded, highlighted and scrolled into view; elsewhere (a Hami conversation, project screens, a folder of another project) the project's Files tab opens at that folder (the List view expands and highlights it, the Grid view goes into it). A link ending in `/` is always a folder; a name without an extension (`src/utils`, `Makefile`) is checked with the server when you click it, and opens as a file if it is one
- **Every common link shape works** — relative (`a/b`, `./a`, `a\b`, `../x`), Windows absolute (`D:/x`, `D:\x`, `/D:/x`), Unix absolute, `~/x` (your home folder), and `file:` URLs, with or without a trailing slash or backslash, all open the same target. A path inside another registered project opens in that project; a file of the current project named by its absolute path opens as a project file, so it can be saved. A folder outside every project shows a notice ("This folder is outside every project…") instead of an editor error
- **Network share links** (`\\server\share\…`, `//server/share/…`) are not opened: reaching a share can send this computer's Windows sign-in to that server. A notice says so — or, with **Open past security blocks after a warning** on (the default, §13.28), a warning dialog lets you open that one path anyway (**Open anyway (I understand the risk)**); the permission lasts about 15 minutes
- An image that cannot load — an external address, or a file that does not exist — shows a small broken-image icon with its alt text (tooltip "Image failed to load") instead of disappearing. External images (`http`/`https`) are blocked because loading one tells that site you are viewing it; with the warning switch on (§13.28), a **Show external image** button appears in place of the broken one, and after a warning Hammoc's server fetches the image for you (image files only, up to 20 MB; SVG is not relayed)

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
- Paste from clipboard (`Ctrl+V` / `Cmd+V`). When the clipboard holds text alongside a picture (as copies from Excel, Word or PowerPoint often do), the text is pasted at the cursor and the picture is attached; a picture-only paste just attaches
- Supported formats: PNG, JPEG, GIF, WebP images, PDF documents (Claude sessions only — Codex blocks PDFs, §2.27), and text/code files (Markdown, JSON, YAML, source code, logs, dotfiles such as `.gitignore`, …)
- A text file is read as UTF-8 (EUC-KR as a fallback); a file that looks binary is refused. Text files are saved into the project's `.hammoc/uploads/` folder and the engine reads them from there, so they do not fill the context window; in the sent message they show as a file chip
- Limits: **5 attachments per message** (images and PDFs combined), 10MB per image, 20MB per PDF, and 20MB combined per message
- While a file is still being read, the send button stays disabled and Enter does nothing — an attachment always goes with the message you send, never the next one
- Text is optional when something is attached — a screenshot alone can be sent. A conversation started that way is listed in the session list under its attachment names (images in it are named `image-1`, `image-2`, … once the conversation record is read back)
- Attachments preview in the input area before sending — images as thumbnails, PDFs as a file chip with name and size
- Sent images display as clickable thumbnails above the message text. Clicking a thumbnail opens the full image viewer with multi-image navigation (see §6.4)
- Sent PDFs display as a file chip (icon + filename). The chip is informational only — it is not yet clickable

### 2.5 Tool Call Visualization

When Claude uses tools (reading files, editing code, running commands), each tool call is shown as a card:

- **Tool name** — e.g., Read, Edit, Bash, Grep
- **Input parameters** — What was passed to the tool
- **Status indicator** — Running (spinner), completed (checkmark), failed (X), denied (shield icon). A call the conversation record holds no result for — the engine stopped before the tool finished — is not shown as completed: it reads **No result** (grey dashed circle), or running while that conversation has a turn in progress
- **Execution time** — How long the tool took
- **Result** — Expandable section showing tool output
- **File paths** — Toggle between short and full path display

**Hide intermediate steps** — A chat-header toggle (a button on desktop; a checkable item in the ⋮ overflow menu on mobile) leaves tool cards, thinking blocks and task notices out of the message list, so a session reads as the conversation alone. Your messages, the assistant's text, questions put to you, a plan waiting for approval, a tool call still waiting for permission, and status lines stay visible. Toggling keeps your reading position, and the choice is remembered on this device.

### 2.6 Task Notifications

When Claude runs background tasks (e.g., Agent sub-tasks), a notification card appears in the message stream upon completion:

- **Status indicators** — Completed (green checkmark), Failed (red alert), Stopped (bell icon)
- **Summary text** — Brief description of the task outcome. A long summary (an agent's final report) collapses into a box with a one-line preview; expand it to read the report rendered as markdown. On such a card the **Go to agent card** button does the scrolling described below
- **Clickable** — When linked to a tool call, clicking the card scrolls to the associated tool card (Agent, background Bash, …) and highlights it briefly. If that card is in an earlier part of a long conversation that has not loaded yet, the earlier messages up to it load first

**Runner watch reports** — When a conversation asked to be told about script runs (`hammoc_runner_wait`, §17.8), the server's report arrives as a message to the AI, not something you typed. It shows as a single row — **Runner watch report · all N settled**, or **watch expired · M of N settled** when the watch ran out first — instead of a full-width message bubble. Click the row to read the full report, with the usual message actions.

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
- **Reject** — Block the change. The turn stops there and the partial answer is kept — on every engine there is no reject-and-continue
- View the diff before deciding
- See the list of requested permissions

**Changing the mode mid-answer** — Narrowing the permission mode (e.g., Bypass → Ask) applies at once, even to the answer in progress. A wider pick the running engine refuses — typically raising to Bypass — leaves that answer to finish in its current mode, and a toast names that mode; your pick applies from your next message. When you cycle the mode button or `Shift+Tab` through several modes, a widening step (and entering or leaving Plan) applies only once you pause on it for under a second, so the modes you pass through never take effect.

**Question cards** — When Claude asks you to choose (`AskUserQuestion`), a plain question answers the moment you click an option. **Other...** lets you type an answer of your own instead; on a question that takes several answers (checkboxes) it opens a field whose text is sent together with the options you ticked when you press **Submit** (or Enter, for a single question) — on every engine, including the CLI engine. When the options carry previews — a mockup, a code snippet or a config example Claude attached so you can compare them — each of those options gets a **Preview** toggle at its right edge. The toggle opens the preview right under the option and closes it again; it never answers, and you can open several at once. Clicking the option itself still answers as usual. Previews that rely on their columns (boxes, aligned text, indented trees) are shown exactly as written on a monospace grid, with Korean, Chinese and Japanese characters taking two cells as in a terminal; the rest is rendered as markdown, with code blocks highlighted. Once answered, the card keeps the preview of what you picked.

### 2.9 Prompt Chaining

Queue multiple prompts for sequential execution. Chain state is managed server-side, enabling multi-browser sync and background execution.

1. Toggle **chain mode** ON with the chain button (link icon) in the control row under the input — after the permission-mode, model and agent controls (on Codex, after the approval, model and sandbox controls). While it is on, the button is violet and shows how many prompts are waiting. Holding `Ctrl` turns chain mode on only while the key is held
2. With chain mode on, the send button becomes a violet **+** (**"Add to chain"**) and everything you send goes through the chain
3. While the engine is responding, an empty input shows the **Stop** button in that place; type the next prompt (or attach something) and it turns back into **Add to chain** — send it and it enters the chain
4. Up to **50** prompts can be queued by default (configurable in Settings › Global Settings, 1–500)
5. A **violet banner** shows the chain status:
   - **Collapsed mode** — First prompt preview + "+N" count indicator
   - **Expanded mode** — Full list with individual **Remove** buttons (expand with the chevron when 2+ items are listed, or whenever the chain is stopped)
   - **Drag-and-drop reorder** — In the expanded list, grab the grip handle (GripVertical icon) on the left of any pending item to drag it up or down. Items that are actively sending show a spinner instead of a grip and cannot be moved
   - **Failed items** — A prompt that could not be sent (retries used up, or a failure after it had used a tool) stays in the banner after the waiting ones, marked in red as **Failed** with its retry count; while waiting items lead the collapsed row, a red "N failed" count shows beside them, and the banner stays even when only failures are left. **Send again** (the circular-arrow button on a failed item) puts it back at the end of the queue with its text and attachments — attachments included, since the failure record keeps them — under the current permission mode and model (in a stopped chain it goes to the **front** instead — see below). Remove one with its **Remove** button, or clear everything (failures included) with **Cancel all**
   - **Stopped chain** — When a prompt fails for good while other prompts wait behind it, the chain **stops** instead of sending them: the next prompts were usually written on the failed one's result ("implement X", then "test and commit"), so running them on a missing result could commit half-done work. The same happens when the turn you sent directly fails (or times out) while prompts you queued during it wait, and when a failed prompt went on to the other engine's conversation (it did not run here). The collapsed row then reads **"Stopped: the item before failed"** (or **"…the turn before failed"**) with two buttons: **Continue** sends the waiting prompts on, leaving the failed one as a failure; **Send the failed item again** (shown when there is one to send) puts it at the front of the queue and goes on from there. Removing every waiting prompt, **Cancel all** or **Stop** also clears the stop. A stop is not caused by your own Stop or by removing the running prompt — those are your decision — and a prompt you queue after a failure that left nothing waiting goes out as usual. Every open tab shows the same stop
   - **Attachments** — An item that carries attachments shows a paperclip with their count; an item of attachments with no text is labelled by that count
   - **Cancel all** — Clear the entire chain
6. Each prompt auto-executes when the previous one completes

**Server-side features:**
- **Multi-browser sync** — Chain state is synchronized across all browser tabs/windows
- **Background execution** — Chain continues running even if all browsers are closed
- **Auto-retry** — Failed items are automatically retried before being marked as failed — but only after a temporary failure (an overloaded or failing server, a network drop, an engine that died without answering). A failure that would only happen again — an unknown model, an invalid or too-long request, a sign-in or account problem, a usage limit, an engine that refused to start, a send refused before it began — marks the item failed on its first attempt, so the conversation does not collect the same message and error answer several times; fix the cause and send it again from the queue panel. An attempt that had already used a tool before it failed is not retried either — the message may have partly acted (files written, commands run) — so the item is marked failed right away and you decide whether to send it again. Once an item is marked failed with prompts still waiting behind it, the chain stops (see **Stopped chain** above). With usage-limit auto-resume turned on (§13), the continuation booked for after the reset runs through the stop on its own — that is what turning it on asks for — and when it succeeds the chain goes on

### 2.9.1 Mid-turn Steering

With chain mode **OFF**, you can steer a response that is already streaming — the same idiom as Claude Desktop and the Claude Code CLI:

1. While Claude is responding, the empty input says so ("Send now to steer the turn in progress..."). Just start typing — the stop button morphs back into a **send button** ("Steer the running turn"); clear the text and it becomes the stop button again
2. Send (button or `Enter`) — the message is injected **into the running turn**, not queued as a new one; the model folds it in at its next generation boundary (between tool calls). When there is no such boundary left — plain text generation, a running `/compact`, the very end of the reply — Claude answers it right after, and that answer still streams live **inside the same turn**: the session stays "responding" until your steered message has been handled
3. Your message appears as a user bubble **inside the streaming area**, at the point it was injected — on every viewing tab

Notes:
- Works on Claude (SDK engine) and Codex sessions; the Claude CLI engine keeps the stop-only behavior
- Attachments can't ride a steer — stage them for the next turn instead
- If the turn ends (or can't accept the injection) in the instant you press send, the message is **not lost**: it automatically falls back to the prompt chain (next turn) or a plain send. A message you send while prompts are still waiting in the chain (in the moment between one turn's end and the next prompt) goes behind them, so prompts run in the order you sent them — unless the chain is stopped on a failure (§2.9 **Stopped chain**), in which case your new message goes out at once
- If you press **stop** before Claude has picked up a steered message (Claude sessions), that message is **not run** — stop means stop. Its bubble dims with a "Not processed" label, a card after the stop notice lists the unprocessed text, and on the tab that sent it the text is **returned to the input box** (added after a blank line if you have already started typing, and kept as your draft) so you can send it again in one step. Other viewing tabs see the card only. A message Claude had already picked up is stopped like any other part of the turn
- If Claude picks up a steered message but then sends nothing back for 30 seconds — no reply, no "retrying" notice (Claude sessions) — the turn ends with the answer it had, followed by an error card saying the engine took your message without answering it. The message is already in the conversation, so it is **not** returned to the input box (sending it again would put it there twice) — ask again if you still need an answer
- Chain mode takes priority: with chain mode ON, sending during streaming still adds to the chain (§2.9)
- An automatic reply from a script run can be steered the same way. Your message goes in right away, and the run stops after that step so its result never reaches the script mixed with your message; when you resume, the run asks again in the same conversation (§17.4)

### 2.10 Context Usage

Monitor token usage in real-time:

- **Usage donut** — Visual indicator showing used/limit tokens and percentage
- **Cost display** — Estimated cost for the session
- **Cache tokens** — Cache creation and read token counts
- **Rate limit dots** — utilization indicators in the input area, matched to the session's engine: Claude sessions show the subscription 5h/7d dots (when a window is fully used and extra-usage credits are enabled, the indicator alternates every few seconds with your remaining **credit balance** — see §13.14); Codex sessions show the ChatGPT subscription's own usage dots, fed live by each turn (they stay empty until the first observation — Hammoc never shows a stored value it can't vouch for). Hover (or tap, on touch screens) the dots for each window's percentage and reset time plus **Last checked: HH:MM**. When Hammoc cannot check Claude usage for now, the dots fade but keep their last values, and the tooltip says the numbers may be out of date (and, while checks are paused, when the next check is due). Codex dots show when their numbers arrived and never fade
- **Color thresholds** — Green (normal), Yellow (moderate), Red (high usage)
- **Context compaction** — Click the usage donut to trigger compaction, which summarizes the conversation to free up context space. At critical usage levels, clicking instead creates a new session
- **Auto-compact on overflow** — When message history hits the context window limit, Hammoc automatically compacts the context and retries the message instead of losing the session. A master switch in Advanced Settings (see §13.18) lets you disable auto-compaction entirely and manage compaction manually instead

### 2.11 Aborting Responses

Stop Claude mid-response:

- Click the **Stop** button (appears during streaming)
- Press `ESC` key — while a palette, menu or dialog is open, `ESC` only closes it and the response keeps going. The quick panel beside the chat on a PC does not take it: with focus in the input, `ESC` stops the response even while that panel is open
- Press `Ctrl+C` / `Cmd+C` when no text is selected (in the input or on the page) — with a selection it copies as usual

What was written before the stop stays in the conversation, followed by a red divider. The tab that stopped it reads "Response was canceled by user."; after a refresh, on another device or in another tab, the same place reads "Response was interrupted." — or "canceled by user" when Hammoc knows a person stopped it (a timeout leaves the same mark as a stop). This holds for Claude and Codex conversations.

### 2.12 Prompt History

Navigate through your previous inputs:

- Press `↑` (Up arrow) to recall the previous prompt — with the cursor at the very start of the input (or an empty input), so arrows still move between the lines of your own text
- While stepping through recalled prompts, each `↑` goes one older from anywhere on the first line, and `↓` (Down arrow) goes forward from anywhere on the last line (past the newest, your earlier input comes back). A multi-line prompt moves line by line first. Editing a recalled prompt ends the stepping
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

The model selector button is located in the chat input toolbar. The button shows the model family (Opus, Sonnet, Haiku, Fable) with its version number underneath (e.g., "Opus" / "5.5"). On Default it names the model that default actually runs (a chip icon while that is not known yet). Click to open a dropdown for choosing a different model and adjusting thinking effort.

**Per-session memory** — A model or thinking-effort level you pick explicitly inside a session sticks to that session: reopening the session (or refreshing the page) restores your pick, and the next send keeps using it. Sessions where you never picked anything stay on "Default" and keep following the default chain (project Model Override → global Claude Default Model), including later changes to those settings. Picking "Default" again and sending a message returns that setting to Default — the earlier pick is forgotten, that message already runs on the default chain, and reopening the session shows Default. Turns Hammoc starts on its own (a scheduled prompt, a script run, a message pushed by a tool, the usage-limit auto-resume) carry no pick and keep running on the session's remembered one. This mirrors how Codex sessions restore their model and reasoning level (§2.27).

**1M context window** — For models that support a 1-million-token context window, a **"1M context"** toggle appears near the top of the dropdown:

- **Opus 5.6 / Opus 5.5 / Opus 5 / Opus 4.8 / Opus 4.7 / Opus 4.6 / Sonnet 5.6 / Sonnet 5.5 / Sonnet 5 / Haiku 5.5** — Locked on. Their 1M window is included with your Max subscription at no extra cost, so it is always engaged and cannot be switched off (the toggle shows "Included with Max").
- **Sonnet 4.6** — Off by default. Its 1M window bills to usage credits rather than your subscription, so you opt in explicitly. The toggle shows a "Requires usage credits" hint that turns amber once enabled. Left off, Sonnet 4.6 runs at the standard 200K context window.
- **Opus / Sonnet / Haiku (the "Latest" aliases)** — Locked on, like the models they resolve to. Hammoc pins the engine to an exact version, so `Opus` means Opus 5.6, `Sonnet` means Sonnet 5.6 and `Haiku` means Haiku 5.5 — picking the alias gives you the same 1M window as picking the model by name.
- **Fable 5.2 / Fable 5.1 / Fable 5** — No toggle at all. Mythos-class models always run at 1M, so the window is not user-toggleable. Whether they bill to your plan or to usage credits depends on your subscription (see §13.3).

The toggle only appears for 1M-capable models; every other model uses its native context window and shows no toggle.

### 2.16 Thinking Effort

Control how much Claude "thinks" before responding. The intensity bar appears inside the model selector dropdown. The number of bars depends on the selected model:

- **Low / Medium / High** — 3 levels, available for all models
- **Max** — added for Opus 4.6 and Sonnet 4.6 (4 bars: Low, Medium, High, Max)
- **XHigh + Max** — **Opus 4.7+**, **Opus 5.6/5.5/5**, **Sonnet 5.6/5.5/5**, **Haiku 5.5**, **Fable** and the "Latest" aliases show 5 bars: Low, Medium, High, XHigh, Max (the default effort is XHigh only on Opus 4.7; Opus 5.6, Opus 5.5, Sonnet 5.6, Sonnet 5.5, Haiku 5.5, and Fable 5.2 default to Medium, and the other models to High)

Behavior:

- Click the currently active level again to reset to default
- Can be changed while Claude is responding; the new level applies from the next message
- If you switch to a model that doesn't support the current level (e.g., XHigh → model without XHigh, or Max → model without Max), the effort resets to Default (the bars show the new model's default level)
- With the model on **Default**, the bars follow the model a turn will actually run on — even before Claude has answered once in the conversation: the global or project default model if one is set, otherwise the model Claude reported for this conversation, otherwise the one the engine's environment or settings name (`ANTHROPIC_MODEL`, a `model` in Claude's settings files, `ANTHROPIC_DEFAULT_MODEL`). With none of those, the engine runs its own default — a Claude 5 model — so all five levels show and the default hint reads Medium. With a project or global default thinking effort set, a message sent on Default runs at that level, and the hint shows it ("Default (Low)", say — clamped to High on a model that lacks the level). A saved Max or XHigh is kept until a model that does not support it is named, then reset

The default thinking effort for new sessions can be configured in Settings › Global Settings › Claude Global Settings (§13.10) and overridden per project in Project Settings (§5.3).

### 2.17 Message Actions

Each message has an action bar that appears at its bottom-right corner. Available actions depend on the message type:

**On all messages:**
- **Copy** — Copy the message text to clipboard

**On user messages:**
- **Edit** — Open an inline editor to modify the message (see §2.18)
- **Summarize & Continue** — Generate an AI summary of the conversation after that point and continue from it (see §2.19)
- **Rewind Code** — Restore the codebase to the state it was in when this message was sent (see §2.20)

**On assistant messages:**
- **Fork** — Create a new session branching from this response (see §2.21)

Edit and Summarize & Continue are not offered on the conversation's first message, and Edit is hidden in a conversation a script run is using (§17.4).

All action buttons except Copy are disabled during streaming, and while another action (edit, rewind, summarize) is in progress. Actions are also disabled when viewing an old branch or in branch viewer mode (see §2.23).

### 2.18 Message Edit

Edit a previously sent user message to explore a different conversation path:

1. Click the **Edit** button (pencil icon) on a user message
2. The message transforms into an editable textarea with the original text
3. Modify the text, then:
   - **Accept** (checkmark button or `Ctrl+Enter`) — Send the edited message. Claude responds to the new version, creating a new conversation branch
   - **Cancel** (X button or `Escape`) — Discard changes
4. Empty messages cannot be submitted

After editing, the chat continues on the new branch; browse the original and edited branches in the Branch Viewer (see §2.22, §2.23).

### 2.19 Summarize & Continue

Compress a long conversation into a summary to free up context space while continuing the session:

1. Click the **Summarize & Continue** button (sparkles icon) on a user message
2. AI generates a summary of the conversation **after** that point — what followed the message on the branch you are viewing (spinner shown during generation). The summary covers the AI's tool work too — commands it ran, files it read or changed, questions it asked and the answers you chose — each shortened (images are left out)
3. To cancel mid-generation, click the button again (shows X on hover)
4. When complete, the inline edit form opens with the generated summary pre-filled. It starts with a fixed header saying it is the summary of what followed this point and that those messages are replaced by it, so the AI on the new branch reads it as what already happened
5. Review, edit if needed, then **Accept** to continue with the summary (it replaces the message on a new branch, as an edit does) or **Cancel** to discard

### 2.20 Code Rewind

Revert project files to a previous state in the conversation:

1. Click the **Rewind Code** button (undo icon) on a user message
2. A dry-run preview shows how many files will change (insertions/deletions count)
3. Review the file list and click **Rewind** to confirm, or **Cancel** to abort
4. On success, a toast confirms the number of files restored. If some tracked files could not be put back safely — a symbolic or hard link was found at their path, or their parent folder had moved — a warning toast says how many of them were left as they are; if none could be put back, an error toast says nothing was rewound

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

When you edit a message, the conversation splits into branches. The chat always continues on the newest branch; to browse the others, open the Branch Viewer (§2.23), where branch pagination controls appear at the bottom-left of user messages that have multiple branches:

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
   - Compaction dividers also get ← / → so you can step back to the conversation before a compaction
   - The input area shows "Branch viewer mode (read-only)"
   - All message actions (edit, rewind, summarize, fork) are disabled
3. Click **"Exit branch viewer"** in the header to return to the active conversation

### 2.24 Max Budget Warning Banner

When the **Max Budget (USD)** advanced setting (see §13.18) is configured, a sticky banner appears at the top of the chat area once the session cost approaches the limit:

- **Yellow warning** (80% threshold) — "Budget warning: $X.XXXX / $Y.YYYY used (ZZ%) — approaching Max Budget limit."
- **Red critical warning** (95% threshold) — "Budget critical: $X.XXXX / $Y.YYYY used (ZZ%) — once the limit is exceeded, the turn stops after the current response finishes (a single response can go past the limit)."
- Cost is shown to 4 decimal places
- The banner is informational. The cost is only known when a response finishes, so the banner first appears after a response, not while it is streaming
- Once the limit is actually crossed the engine stops the turn with a `max budget usd` error — but only after the current response has finished. A response is never cut off midway, so a single long response can cost several times the limit; in a turn that uses tools, the turn stops before the next tool call

The banner disappears automatically once the running cost falls back below the warning threshold (for example, after starting a new session).

### 2.25 Background Task Wait Card

When Claude launches background tasks (e.g., background `Agent` sub-tasks), an amber notification card appears below the message stream showing:

- **Elapsed timer** — A running clock (mm:ss) counting how long the background work has been running
- **Pending count** — Number of background tasks still in progress
- **Stop button** — Appears after 60 seconds to let you abort if something seems stuck
- **Stuck warning** — If the background tasks show no sign of life for a while (Settings › Global Settings › Claude Global Settings › **Background stale warning**, default 10 min) the card turns red ("may be stuck") and the Stop button is always shown. After **Background watchdog** (default 120 min) with no activity, the server ends the turn by itself; any activity resets both timers

The card disappears automatically once all background tasks complete.

Stopping the answer (this card's button or the chat's Stop) ends the turn without waiting for the tasks; the tasks it leaves running stay listed in the background-task bar above the input. When one of them finishes, Claude may answer its result on its own: that answer then appears in the conversation as a turn in progress, live and without a reload, and you can stop it like any turn. A message you send meanwhile is queued and goes out once it ends.

### 2.26 Input Drafts

Text you type in the chat input but haven't sent is kept as a per-session draft:

- Switching to another session, navigating to other tabs, or closing the browser does not lose it — the draft is restored when you return to that session
- The draft is cleared the moment the message is sent
- Drafts are saved on the server, so they also follow you to another browser or device
- A draft typed in a new session you haven't sent yet is kept per project and comes back the next time you open a new session in that project; the first send uses it up
- Only text is kept; attachments are not part of the draft

### 2.27 Codex Engine Sessions

Hammoc can run a session on **OpenAI Codex** instead of Claude. A session's engine is chosen **once, at birth**, and never changes afterward.

**Choosing the engine**

- A brand-new (empty) session shows an engine selector — **Claude / Codex** — inside the welcome area. The initially selected card follows your **default engine** setting (project override → global "Default Engine" → Claude; see §13.17). With nothing configured, Claude starts selected
- If your configured default engine is unavailable at that moment (e.g. Codex not logged in), the selector starts on the available engine instead and shows a one-line reason under the cards — never a silent switch. Your own click always overrides the seeded selection
- **Both cards are availability-gated, symmetrically.** An engine that isn't ready is disabled *before* you pick it — never a send that fails afterwards. Codex guides you with the exact install/login command (copy button included); Claude shows a **"Connect in Settings → Account"** button plus a re-check button (sign in with OAuth or add an API key there). If you somehow send to a disconnected engine anyway (say it was signed out from another tab mid-composition), the server blocks the message *before* anything is recorded and answers with the same guidance — the conversation is never polluted by a failed turn
- **Availability updates live, with no page refresh**: signing in or out of Claude in-app, switching accounts, or saving an API key flips the Claude card in every open tab immediately — the exact mirror of how Codex login/logout already propagates
- The choice is locked in by your first message: the selector disappears and the session permanently belongs to that engine. The engine never appears as a changeable control anywhere else
- Codex sessions bill your **ChatGPT subscription** (the same pool the `codex` CLI uses), not your Claude plan

**Requirements**

Codex sessions need Codex installed and signed in. Hammoc installs Codex itself — there is no terminal step:

- **Install** — where Codex is not installed (engine selector, the onboarding Codex step, Settings › Account › ChatGPT Account (Codex)), press **Install**. Hammoc downloads the Codex version it was verified against (currently 0.177.4, a download of up to about 170 MB depending on the platform) from the npm registry, checks it against the published checksum, and keeps it at `~/.hammoc/bin/codex/<version>/` on the server machine. Progress shows on screen, and the screen moves on to sign-in by itself when the install finishes. If it fails, the reason (network, checksum mismatch, disk) and a **Try again** button appear; a checksum mismatch means the downloaded file was not the official release, so check your network path (e.g. a proxy) before retrying
- **Pinned version** — Hammoc runs only this managed copy, never a `codex` on `PATH` or in the npm global folder, so Codex keeps working whatever version (if any) you have installed in a terminal. When a Hammoc update pins a newer version, Hammoc downloads it in the background at the next start for anyone who already used Codex; Codex shows **Preparing** until it is ready, and the old copy is removed afterwards
- **Terminal codex is separate** — a `codex` you install yourself for terminal use is unrelated to Hammoc and not needed. Both use the same `~/.codex` folder, so the sign-in, session history and settings are shared

When installation or sign-in is missing, the Codex option is disabled with guidance: **Install** while not installed, or a link to Settings › Account to sign in. No full page reload is needed.

**ChatGPT account connection (in-app)**

Your ChatGPT account lives in the same places your Claude account does:

- **Onboarding** — the wizard's *Connect Engines* hub shows a Codex card alongside the Claude card (see §1.3); clicking it opens the ChatGPT connect step. Codex counts as a full engine for the "at least one engine" requirement — a Codex-only setup completes onboarding without Claude
- **Settings › Account** — below the Claude account block there is a *ChatGPT Account (Codex)* section showing status (signed in / signed out / not installed — with the **Install** button), and when signed in: email, plan, auth method, the Hammoc-managed Codex version, and a **Usage** block (see below)
- **Signing in** uses Codex's *device-authorization* flow: Hammoc shows a verification link (`auth.openai.com/codex/device`) and a large one-time code (expires in 15 minutes). Open the link **on any device — including your phone** — sign in to ChatGPT there, and type the code. No browser callback ever needs to reach the server machine, which is exactly what makes this work from a remote device. The moment the login completes, every open tab unlocks Codex without a refresh
- Rotating your phone or resizing the window keeps a login in progress; leaving the login screen (Cancel, Back, or another settings area) ends that login. Claude's in-app sign-in behaves the same way (§13.14)
- **Signing out** runs `codex logout` (the CLI's own logout). It takes effect everywhere immediately — engine selector and board actions flip to "Codex unavailable" across all open tabs
- Signing in or out in an external terminal also works; Hammoc picks it up when the window regains focus

**Billing caveat (API-key mode)**: if your Codex CLI is authenticated with an OpenAI **API key** (`codex login --with-api-key`) instead of a ChatGPT account, Codex usage bills **API credits — not your ChatGPT subscription**. The Settings section shows an amber warning in that mode so the billing pool is never a surprise. Because an API key has no subscription usage windows, the **Usage** and **reset credit** blocks below are not shown in that mode.

**ChatGPT usage display (live-only)**

The Codex account section shows your ChatGPT subscription's Codex rate-limit windows with the same bars, colors, and reset times as the Claude section — so you can compare both pools in one glance and decide which engine to route work to:

- Each bar is a rolling usage window labeled by its actual duration (typically a 5-hour and/or a 7-day window — which windows appear depends on your account's current state), with the reset time underneath and the plan reported live by the server (this can differ from the cached plan in the identity rows above — the live value wins for billing questions)
- Every reading is **live**: opening the section (or pressing the refresh icon) queries the Codex CLI directly, which takes a couple of seconds — hence the spinner. Hammoc keeps **no cache** of Codex usage anywhere, so what you see is never a stale leftover; if a reading is impossible (CLI missing, signed out, or the query failed), the section says exactly why instead of showing old numbers
- During Codex sessions the same data also flows in automatically with **every turn** (that live per-turn signal is what feeds the input-area dots in all open tabs — no polling, no extra cost)

**Rate-limit reset credits**

ChatGPT accounts accrue a small stock of **reset credits** — each one clears a Codex rate-limit window immediately instead of making you wait it out. It is the same stock the `codex` CLI spends from its own `/usage` screen, shown and spendable here:

- The block shows how many credits the account **holds**. With at least one credit, you can request a reset **before reaching a usage limit**, for example before a credit expires. OpenAI decides whether there is eligible usage to reset; Hammoc does not block the request based on the applicability hint.
- Available credits are listed in expiration order, with the full date, time (including seconds), and your device's time zone. In Korea this is Korean Standard Time (UTC+9). If expiration details cannot be read, Hammoc says so while still showing the live stock and availability. The reset button lets OpenAI select which credit to consume; the list is not a credit selector.
- Spending is **two-step and irreversible**. The first click only arms a confirmation, and the server re-checks stock before sending the request. Resetting usage may also change your weekly reset schedule.
- Success is **verified, not assumed**: after spending, Hammoc re-reads the account and reports a reset only when the credit count decreased and no cap remains. A successful HTTP response with unchanged stock is not presented as a completed reset. If the request succeeds but the limit survives (a known upstream Codex defect), you are told exactly that — together with the remaining stock, since the credit may already have been consumed
- Readings are live and uncached like the usage bars, and the refresh icon updates both at once
- The block is hidden entirely in **API-key mode** — that billing path has no subscription window for a reset to act on

**Codex-native controls**

On a Codex session the input bar carries Codex's own controls instead of Claude's:

- **Sandbox policy** — `Read` (file writes blocked) / `Write` (writes allowed inside the workspace, default) / `Full` (no sandbox — requires an explicit confirmation, styled red). On Windows, Codex needs a Windows sandbox for `Write`; when your Codex config (`[windows] sandbox`) names none, Hammoc runs Codex's `unelevated` sandbox (no administrator rights needed) for its conversations without writing that into your config — a sandbox your config names, such as `elevated`, is kept
- **Approval policy** — `Ask` (every non-trusted action asks) / `OnReq` (the model decides when to ask — in practice, when an action needs to leave the sandbox, such as writing outside the workspace or using the network) / `Auto` (the same moments, but Codex's **auto-review** answers instead of you: a reviewer agent weighs the risk and whether you asked for it, then lets the action run or refuses it — the Codex counterpart of Claude's Auto, same cyan color; default) / `Never` (skips ALL approvals, styled amber). `Shift+Tab` cycles this, the same muscle memory as Claude's permission mode
- **Auto-review lines** — at `Auto`, each review shows one line in the conversation: approved or denied, the risk level, how clearly you authorized it, and what was reviewed (a Hammoc tool name, a command, files, a host). Click the line for the reviewer's reasoning. Approved lines are gray like an API-retry line; anything else is amber. Each review takes a few seconds and some extra usage. The lines show only while the turn is running — Codex does not keep the verdicts in the conversation's own history, so when the turn ends (or you reload) they are gone; every verdict also goes to the server log (§16) as one line, which is the lasting record
- **Withheld answers** — when Codex marks an answer to be hidden or blocked under OpenAI's safety policy, the conversation shows one line saying so (for a hidden answer, with a pointer to a crisis line) in place of the answer, both while it runs and when reopened
- **Model selector** — Codex models only, fetched from your Codex CLI (plus a "Default (Codex config)" option that uses whatever your `~/.codex` config pins). The list is kept for 10 minutes; which model is the default is read again as soon as your Codex config files change. Switching back to "Default (Codex config)" after picking a model — or clearing a picked effort level — makes the next message run your config's model and level again, and follows the config if you change it later. If the configured default is not available on your ChatGPT plan, the send fails with the exact upstream reason — pick a listed model and resend
- **Reasoning level** — inside the model dropdown, the levels the selected (or config-default) model's catalog advertises, shown as-is (e.g. `low` … `xhigh`). With none picked, the level a message runs at is shown as "Default: <level>". Click the picked level again to clear it; switching to a model that lacks the level clears it. If the reasoning level is refused ("Unsupported value: '<level>' is not supported with the '<model>' model…"), the error lists the levels that model accepts — pick one here (or fix `model_reasoning_effort` in your Codex config if you sent at Default) and resend; switching the model alone does not help
- **Speed** — inside the model dropdown, under the reasoning level: **"Default"** (whatever speed your Codex config sets) plus the speed tiers the selected model's catalog advertises — today **Fast**, shown with the catalog's own description (e.g. "2x speed, increased usage" — the multiplier differs per model). Faster tiers use up your usage faster, so while one is active a small lightning badge stays on the model button even with the dropdown closed. The tier applies to each message you send with it; going back to "Default" really returns the next message to standard speed. Switching to a model that doesn't offer your tier resets it to "Default" and tells you so
- **Starting values** — a new session's controls start on your **Codex Defaults** chain (project override → global setting → the standard `Auto` × `Write` + config-default model — matching Claude's Auto default; see §13.22). Changes you make here stay session-only. On reopening an existing Codex session, the model and effort restore from the **last message you sent** in it and the speed from its last message — a value picked for it reopens as picked, and one sent at "Default" reopens at "Default", while the two policies re-seed from the defaults chain. A message Hammoc sends for you (a scheduled message, the usage-limit auto-resume, a message another session or Hami queues without naming a model) runs on the model and effort you picked and leaves that pick in place — so does a script runner step when your Codex Defaults set no model or effort
- Policy changes take effect from your **next** message

**Attachments on Codex sessions**

Codex sessions accept **image attachments** the same way Claude sessions do — the attach button, drag & drop, and clipboard paste all work:

- **Supported formats: PNG, JPEG, GIF, WebP** (several images per message, same shared limits: up to 5 files, 10MB per image, 20MB total)
- **PDF is not supported on Codex** — the Codex engine has no way to read documents and would silently drop their content, so Hammoc blocks PDFs up front with a clear message (the file picker doesn't even offer them). Use a Claude session for PDF work
- Attached images survive a refresh: reopening the session restores the message together with its images
- If Codex can't process an attached image (a 1×1 picture, for example), the model answers without seeing it. Once the turn ends, the image in your message is marked **Codex could not process this image**, and it stays marked after a refresh

**What's different from Claude sessions**

- Claude-only controls (permission mode, Claude model/effort selector, BMad agent button, slash `/` and star `*` palettes) don't appear — image attachments (see above), snippets (`%`), voice input, prompt history, and prompt chaining still work. The usage dots are engine-matched: Codex sessions show ChatGPT usage dots (fed live by each turn) instead of the Claude subscription dots
- **Rejecting an approval stops the turn, as on Claude** — every approval, a Hammoc tool's included; there is no "deny and continue", and the reject button says so ("stops this turn") on both engines. The partial answer up to that point is kept, and it ends cleanly (no error)
- **Questions from Codex wait for your answer**, as Claude's do: the turn stops at the question card until you pick an answer (or type your own), and the answered card stays in the conversation. To let Codex keep working instead, set **Codex Questions** to **Ask and keep working** (§13.22) — the question is then pinned as a choice card at the bottom of the message area, where it stays after a refresh or a long scroll, while the turn goes on. Choosing an answer sends it right away — into the running turn while it is still going, otherwise as your next message — and so does a message carrying the card's answer line (`<question> → <answer>`); any other message leaves the question open. Conversations started before a change of this setting may still ask either way
- Codex does not expose its reasoning, so there are no thinking blocks
- The context donut tracks Codex's own context window, and clicking it compacts the conversation as it does on a Claude session (Codex also compacts on its own as the window fills). Every compaction, yours or Codex's, shows as a divider in the conversation
- Rewind, message edit-as-branch, and Summarize & Continue are not available on Codex sessions. Delete works normally, and session export works too (see §3.6 — a Codex export is a single linear transcript, since Codex history has no branches)
- If another Codex program (the Codex app, the VS Code extension, Codex in a terminal) holds the conversation open for writing, the send is refused and the error card names that program. **Quit and resend** ends just that process after a confirmation (not the whole app or VS Code) and sends your message again once the conversation is free
- Multi-account switching for ChatGPT accounts is not available yet (single account — connect/inspect/disconnect, with live usage display in Settings and per-turn usage dots in the input area)

**Forking a Codex session**

Codex sessions fork from the **latest point only** (the whole conversation is copied into a new session — Codex has no first-class "branch from a past message"):

- The fork button appears **only on the last assistant message**, and never while a response is streaming. Earlier messages simply have no fork button — that's the honest boundary, not a bug
- The fork dialog reminds you of this ("Codex sessions fork from the latest point…"). Confirming opens a **new Codex session** with the full copied history and your fork prompt as its first new turn; the original session is untouched
- The forked session inherits the engine automatically — there is no engine choice on fork (Claude sessions keep their richer fork-from-any-message behavior unchanged)
- Branching from a past message and rewind remain unsupported on Codex and are rejected with a clear message

**Board actions with Codex** — see §10 (Project Board): pick **Codex** in the board's **Run engine** control and every card action that starts a session launches it on Codex.

**Recognizing Codex sessions**

Every session carries an engine badge in the session list and quick panel — **Claude** (blue) or **Codex** (green); a session opened but not sent to yet has none, because its first message decides the engine. There is no engine filter or grouping — the badge is read-only identity.

### 2.28 Applying MCP and Harness Changes Mid-conversation

A Claude conversation keeps its engine running between messages, and the engine reads its MCP servers, plugins, hooks and `CLAUDE.md` only when it starts. So an MCP server you add (`claude mcp add`, the Harness Workbench, `.mcp.json`) or log in to (`/mcp`) during a conversation is not visible to that conversation until its engine restarts. Two items in the chat header's ⋮ menu apply such a change without opening a new session:

- **Reload MCP** — Attaches the MCP servers configured since the engine started to the running engine, and reconnects servers that had failed or needed a login; the engine keeps running, so a turn in progress continues. A toast names what was attached, reconnected or could not connect. Servers come from your user and local settings and from the project's `.mcp.json` — only the `.mcp.json` servers you approved. A server's saved login is reused.
- **Restart engine** — For plugins, hooks and `CLAUDE.md` (or anything else read only at start): closes this conversation's engine, and the next message continues the same conversation on a new engine. If a turn is running, the engine closes after that turn ends — the turn is never cut off.

The AI can do the same with the Hammoc tools `hammoc_session_mcp_reload` and `hammoc_session_engine_restart` (§12.21): after adding an MCP server mid-conversation it can attach the server and use its tools in the same turn. The items appear only in Claude conversations that have started — a Codex conversation starts a fresh engine with every message, so changed settings apply from the next message by themselves. On a wide screen they sit in a ⋮ menu at the end of the header.

---

## 3. Sessions

### 3.1 Session List

Access the session list via the sidebar or quick panel:

- **Sections** — The list is split into **Pinned sessions**, **Active**, **Unread**, **Waiting** and **Other sessions**; a session sits in the first one it matches. Search results are one flat list
- **Title** — The session's name if you gave it one (marked with a tag icon; hover to see the first prompt), otherwise its first prompt. An amber pin marks a pinned session
- **Engine badge** — **Claude** (blue) or **Codex** (green) on every session. A session opened but not sent to yet shows no badge, because its engine is decided by the first message
- **Agent badge** — Active BMad agent shown as a purple badge (if set)
- **Session ID** — Truncated identifier
- **Message count** — Number of messages in the session
- **Date** — When the session was last active. A conversation continued outside Hammoc (`claude --resume`, `codex resume`) moves up by that time too
- **Streaming indicator** — Green dot with animation when streaming
- **Connected indicator** — Amber pulsing dot with a "Connected" badge when a screen has the session open but no turn is running
- **Background tasks badge** — An amber badge with a count shows background work still running after the turn ended (§2.25)
- **Runner badge** — A blue numbered-list badge names the script-runner instance using the session (§17.4)
- **Pending question indicator** — Cyan pulsing dot with "Awaiting selection" badge when a session has an active `AskUserQuestion` waiting for user input. Appears alongside the session entry so you can spot sessions that need attention without opening each one
- **Early visibility** — New sessions appear in the list as soon as a message is sent, with no brief delay
- **Active session promotion** — When a session starts streaming, it jumps to the top of the list and its relative timestamp stays current for the whole turn (it no longer shows the previous turn's time while streaming). Project cards on the project list follow the same live ordering
- **Unread dot** — A blue dot marks a session whose turn ended while nobody was viewing it. "Viewing" means the conversation is open on a screen that is in front and was used (mouse, keyboard, touch or scroll) in the last 5 minutes — so a conversation left open on a PC while you are away, in a background tab, or on a phone with the screen off still gets the dot when its turn ends. The dot clears when a screen starts viewing it: when you open it, or when you come back to a screen where it is open and use it. **Mark all read** (in the toolbar's ⋮ **Bulk actions** menu) clears the project's dots; with the assistant on, expanding the conversation in Hami's unread list (or its **Mark all read**) clears it too (§5.8)
- **Script runner groups** — Sessions used by the same script-runner instance are gathered into one group card (numbered-list icon, instance name, session count, active/waiting dots, unread count). Tap the card to expand the sessions beneath it as smaller cards in a tree; the button on the card's right opens the instance's task details (§17). The group sits in the highest section any of its sessions belongs to (e.g. pinned), each session inside keeps its own pin and unread marks, and the group stays after the run ends — it disappears only when you delete the instance. Search results are not grouped
- Empty sessions are hidden by default (toggle with the eye icon)
- **Refresh indicator** — At the left of the toolbar, the same indicator as on the project list (§5.1) tells you how fresh the list is: nothing when up to date, a spinner while re-reading (with **As of N seconds ago** and a dimmed list once it takes longer than 0.3 seconds), **Refresh failed · last checked HH:MM** with the list kept on screen when re-reading fails, or **Offline copy · as of HH:MM** when you open the list, the server has not answered within 4 seconds and the browser has a copy from the last 5 minutes — the real list replaces it as soon as it arrives

### 3.2 Creating a New Session

- Click **New Session** in the session list toolbar or the new-session button in the chat header
- Each session gets a unique ID

### 3.3 Session Search

Two distinct search modes:

- **By name/ID** — Matches the session name, ID or first prompt
- **By content** — Once you type a query, tick **Search conversation content** to search the messages themselves (slower). It scans the most recent 100 conversations first; **Search older conversations** widens the scan by 100 each time and shows how many were searched ("Searched X of Y conversations")
- Matching sessions are filtered and displayed in the list
- "Load more" pagination for large result sets

### 3.4 Session Operations

- **Rename** — Choose **Rename** in the row's ⋮ menu (or **Remove name**), or click the name in the chat header (**Set name** when it has none)
- **Pin / Unpin** — From the row's ⋮ menu; keeps the session in the **Pinned sessions** section at the top
- **Disconnect other devices** — On a Connected session, closes it on every other screen (they return to the list with a notice). **Disconnect devices from all sessions** in the toolbar's ⋮ menu does this for the whole project
- **Export** — Download the session as a Markdown file from the row's kebab menu (see §3.6)
- **Delete** — Remove a session (with confirmation)
- **Selection mode** — Select multiple sessions for batch delete
- **Delete empty sessions** — Bulk-delete all empty sessions at once (the button shows while empty sessions are made visible with the eye icon)
- If a deleted session is open in another tab or device, that screen shows "This conversation was deleted." and returns to the session list
- **Streaming guard** — A session whose turn is generating a response cannot be deleted: its delete action is disabled with a "Cannot delete while a response is being generated" hint, and batch deletion skips it. A session a script run is holding (§17) is not deleted either — its next step would fail, even while its turn waits on a card: its delete action is disabled while that turn runs, deleting it otherwise says to stop the run first, and batch deletion skips it
- **Waiting for an answer** — A session whose turn is waiting for your answer (a question, plan approval or tool approval card left open) can be deleted: its delete action asks "This conversation is waiting for an answer. Stop it and delete it?", and confirming stops the turn the way the Stop button does, waits for it to end, then deletes the session. A batch delete that includes such sessions says how many are waiting and stops and deletes them along with the rest. If the stopped turn does not end in time, the session is kept and you can try again

### 3.5 Quick Session Panel

Access sessions without leaving the chat:

- Open the quick panel (sidebar tab)
- Switch between sessions instantly
- See session previews and status — each row shows the engine badge, unread dot, name tag, status dot, an "Awaiting selection" badge while a question waits, message count, time and the runner badge; the current session has a blue left bar. A search box filters by name, ID or first prompt
- **Side toggle** — Move the panel to the left or right side using the button in the panel header
- **Open in full tab** — A maximize button in the panel header jumps to the corresponding full project tab. The Sessions, Files, Git and Terminal panels share this button
- **Hami tab** — While the assistant is on, a fifth tab named after Hami (orb icon) holds Hami's notifications and runners lists and an input that hands Hami a new job (§5.8). Its icon carries the Hami button's notifications badge (in the Git tab's badge spot) and a blue dot while Hami has unread replies of its own, whether or not the tab is active. It has no full-tab button; open it with the Hami button or **Alt+H**. Turning the assistant off removes the tab (an open Hami tab switches to Sessions)
- **Mobile swipe** — Swipe inward from the screen edge to open, swipe back toward the edge to close. The header's panel button, the swipe and the panel opening by default on a PC all reopen the tab you used last, the Hami tab included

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

Export works on both engines. A Codex session exports as a single linear transcript (Codex history has no branches, and its internal reasoning is encrypted, so there are no branch dividers or thinking blocks).

---

## 4. Slash Commands & Favorites

### 4.1 Command Palette

Type `/` in the chat input to open the command palette (Claude sessions):

- Browse available commands grouped by category — **Agents**, **Tasks**, **Skills**, **Slash Commands** (project / global / plugin `.claude/commands/*.md` files), and **Built-in Commands** (commands built into the engine, e.g. `/security-review`). Commands Hammoc's own screens handle are not listed but still work when typed in full; aliases match too (`/cost` finds `/usage`)
- Filter by typing: `/test` shows commands containing "test"
- Commands are project-specific — loaded from the project's configured agents and tasks
- **Real-time refresh** — The command and skill list is fetched from the server each time the palette opens, reflecting newly added or removed commands
- Navigate with **ArrowUp/Down**, close with **Escape**
- Press **Tab** or click to insert the highlighted command. **Enter** does the same, but if the input already is the highlighted command exactly, Enter sends it (desktop; on touch screens Enter picks the row). Typing a name in full highlights that row

### 4.2 Star Command Palette

Type `*` in the chat input to open the star command palette (Claude sessions with an active agent):

- Shows commands specific to the currently active agent
- Filter by typing: `*create` filters matching commands
- Navigate with **ArrowUp/Down**, close with **Escape**
- Press **Tab** or click to insert — placeholders like `{name}` are auto-selected. **Enter** works the same way as in the `/` palette (it sends when the input already is the highlighted command)
- Add to star favorites by clicking the star icon on any command

### 4.3 Favorites

Pin your most-used slash commands for quick access:

- **Favorites bar** — Appears above the chat input (hidden when empty, and in Codex sessions)
- Hold up to **20 favorites**
- Click a favorite chip to instantly insert it
- **Add**: Click the star icon on any command in the slash command palette
- **Remove**: Open the favorites popup and click the X button
- **Reorder**: Open the favorites popup and drag to rearrange
- Disabled while the input is locked (e.g. a runner instance holds the session)

### 4.4 Star Favorites

Mark up to **10 star favorites** per agent for even quicker access:

- Star favorites appear with a yellow indicator and `*` prefix
- They are prioritized at the top of the favorites bar, before slash favorites
- **Add**: Click the star icon on any command in the star command palette (`*`)
- **Remove**: Open the favorites popup and click the X button

### 4.5 Favorite Management

Click the star button (★) on the favorites bar to open the management popup:

- **Two sections**: "Agent Command" (star favorites) and "Slash Command" (slash favorites), separated by a divider
- Each entry shows **(Project)** or **(Global)** for where its command lives, or **Unavailable** when this project doesn't have it
- Remove favorites with the X button
- Drag to reorder within each section
- Click a command to insert it into the chat input

### 4.6 Prompt Snippets

Prompt snippets are reusable prompt templates stored as files. Invoke them with the `%` prefix in the chat input.

**Snippet storage (3-tier hierarchy, highest priority first):**

1. **Project snippets** — `.hammoc/snippets/` in the project directory
2. **Global snippets** — `~/.hammoc/snippets/`
3. **Bundled snippets** — Built-in snippets shipped with Hammoc (about 35 standard snippets)

If the same snippet name exists in multiple tiers, the highest-priority source is used. You can override bundled snippets by placing a file with the same name in your project or global snippets directory.

**Snippet files:**
- Plain text files (optionally with `.md` extension)
- File name becomes the snippet name (e.g., `commit-and-done` or `commit-and-done.md`)
- Maximum file size: 100KB

**Bundled standard snippets include:**
- Workflow: `bmad-auto`, `commit-and-done`, `commit-and-done-issue`, `split-commit`, `mark-done`, `apply-qa-fixes`, `validate-and-fix`
- Issues: `quick-fix-issue`, `grovespec-issue`, `promote-to-story`, `promote-to-epic`
- Setup: `backup-setup`
- Research: `brainstorm`, `competitor-analysis`, `market-research`, `create-prd`, `create-project-brief`
- Architecture: `create-backend-arch`, `create-frontend-arch`, `create-fullstack-arch`, `create-frontend-spec`
- Stories: `develop-story`, `draft-story`, `brownfield-create-story`, `brownfield-create-epic`
- QA: `qa-review`, `validate-story`
- Harness lint fixes: `fix-lint-duplicate-name`, `fix-lint-regex-invalid`, `fix-lint-yaml-parse-error`, `fix-lint-command-not-on-path`, `fix-lint-url-invalid`, `fix-lint-tools-non-standard`, `fix-lint-env-var-undefined`, `fix-malformed-skill` — used by the workbench's inline lint **Fix** buttons (see §12.12)
- Harness setup: `harness-onboarding` — checks the project's git repository, `.gitignore`, the engine's rules file (`CLAUDE.md` on Claude, `AGENTS.md` on Codex), a response language stated in that rules file, and the engine's project hooks, then walks you through only the missing parts (git basics, git rules for agents, rules file, response language — proposed from your PC's locale), asking before it writes anything. Sent by the overview's **Set up harness** button (see §5.5)

### 4.7 Snippet Autocomplete

Type `%` in the chat input to open the snippet autocomplete popup:

- **Grouped by source** — Sections labeled "Project", "Global", and "Bundled"
- **Preview** — Shows the first line of each snippet's content (up to 80 characters)
- **Expand full content** — Each row has a chevron (▸) toggle on the right; click it to reveal an inline, scrollable preview of the snippet's entire body in monospace, so you can confirm what you're inserting before committing to it. Only one snippet stays expanded at a time, and arrow-key navigation does not auto-expand — you expand on demand. Content is cached after the first load for instant reopen
- **Real-time filtering** — Type after `%` to filter by name or preview text (case-insensitive)
- **Keyboard navigation** — ArrowUp/Down to navigate, Tab to select, Escape to close. Enter selects too — or sends, when the input already is the highlighted `%name` exactly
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

Here `{arg1}` = `Fix login button`, `{arg2}` = `critical`, `{arg3}` = `bug`. Inside quotes, use `\"` for literal quotes and `\\` for literal backslashes; any other backslash is kept as typed, so a quoted Windows path like `"C:\repo\my project"` arrives intact. Argument and context values are inserted exactly as typed — a `$` or a `{arg2}` inside a value is not interpreted.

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

**Nested snippets** (`%name%`) — Write `%other-snippet%` (with a `%` on both sides) inside a snippet's body to insert that snippet's body there when it is sent. The name is looked up in the same order as `%name` in the chat input (project → global → bundled), and the inserted body can contain its own `%name%` references, up to 8 levels deep. The inserted text is treated as part of the body: its `{arg1}`/`{context}` placeholders take the values you typed for the outer snippet, and its `---` lines split prompts (§4.9). `%name%` written in an argument or the context block is not expanded, and a `%name%` that matches no snippet (such as `10%-20%`) stays as typed. A snippet that reaches itself again (`a` → `b` → `a`), nesting deeper than 8 levels, or a body that grows past 1MB once expanded is not sent — the chat shows an error naming the reference path instead.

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

The total number of chain items is subject to the chain limit (default 50, configurable in Settings › Global Settings).

**Usage in different contexts:**
- **Chat messages** — First prompt sent immediately, remaining prompts queued as chain items
- **Prompt chain** — All resolved prompts added as chain items

---

## 5. Projects

### 5.1 Project List

The project list page shows all your Claude Code projects in a responsive grid:

Each project card displays:

- **Project name** — Derived from the directory name
- **Path** — Full project directory path
- **Session count** — Number of chat sessions
- **Last modified** — When the project was last active
- **Methodology badge** — Shows the project's active development methodology (e.g. BMad v4 — the bundled BMad-METHOD V4, §11.1). If the project directory carries more than one methodology's files, an amber "Multiple methodologies" line appears under the path, naming the one currently active
- **Pin icon** — Shown next to the path on a pinned project
- **Status indicators** — Active sessions (green dot); **N awaiting selection** (cyan dot) — every card in the project waiting for your answer: questions, tool approvals and confirmation cards, one per card (two cards in one conversation count 2), the same count Hami's notifications show for that project; unread session count (blue dot, "N unread"), followed by **N errors** (red dot) when some of those unread conversations ended in an error or timed out (hover for the wording — a turn you stopped yourself is not an error; the errors are part of the unread count and go away when you open the conversation); script-runner badges counted by state — blue for running, amber for paused, red for stopped by an error, in the runner hub's colors (each badge is an icon and a number; hover for the wording, e.g. "2 runners paused"). Every instance counts, subtasks included (a parent that is only waiting on its subtasks is left out, since they are counted), so a paused or failed run stays visible on the card until you resume or end it — and the terminal count. All of these update in real time. When you come back to the project list, a card whose status has not been re-read yet shows **Checking status…** instead of the counts from your last visit, so a turn that finished meanwhile never shows as still active. If that read fails, the same line shows **Status check failed** (a warning icon, no spinner) and the card's session count is the one from the project list
- **Refresh indicator** — Next to the list's title, one small indicator tells you how fresh the list is. Nothing shows when it is up to date. While the list is being re-read a spinner appears; if that takes longer than 0.3 seconds, **As of N seconds ago** (later minutes, then a time of day) appears beside it and the cards dim — except their status line, which reports its own state. If re-reading fails, the list stays on screen with **Refresh failed · last checked HH:MM** instead of an error page (the full error page is only for when there is no list to show). When the server does not answer within 4 seconds and there is nothing on screen yet, a copy saved by the browser in the last 5 minutes is shown as **Offline copy · as of HH:MM** and replaced as soon as the real answer arrives. While any card is still waiting for its status, the dashboard summary bar's numbers (all but Projects) are dimmed
- **Sections and sorting** — Cards are grouped into collapsible sections — **Pinned projects**, **Active** (a session is answering), **Unread** and **Other projects**; a project sits in the first one it matches, and each section's collapsed state is remembered on this device. A **Sort projects** control above them orders cards by **Recently updated** (default — a project whose session starts streaming moves up and its timestamp stays current during the stream) or **Name**

Each card has a **kebab menu** (⋮) with:

- **Install methodology** — Install a development methodology on projects that have none (with methodology + version selection) — see §11.2
- **Switch methodology** — Archive the current methodology and/or restore or install another — see §11.2
- **Pin / Unpin** — Keep the project in the **Pinned projects** section at the top
- **Hide / Unhide** — Toggle project visibility
- **Move location…** — Move the folder and its records (§5.7)
- **Archive…** — Pack the project into one compressed file and remove the originals (§5.9)
- **Delete** — Remove the project

**Hami card** — First on the page (when projects exist and the assistant is on), the card of **Hami**, Hammoc's own assistant (the representative, §5.8). Its name opens Hami's screen; two chips — **N notifications** and **N runners**, across all projects — open Hami's notifications and runners pages (before Hami exists, a short introduction stands in their place); and an input hands Hami a new job and takes you to that new conversation. A badge on the avatar counts Hami's own unread replies, and a light runs around the avatar while Hami is replying.

**Dashboard summary bar** appears below the Hami card when projects exist, showing aggregate stats: Projects, Sessions, Active, Runners (script-runner instances running across all projects — the slot the Queue Runner's queue card used to hold), Terminals.

**Header brand logo (Hammoc)** — The Hammoc logo on the left of every header is clickable and always returns you to the project list from any page (project Overview, Board, Sessions, Script Runner, Files, Git, Terminal, project Settings, chat session). Use it as a one-tap "Home" without going through the back button.

### 5.2 Creating a New Project

1. Click **"New Project"** on the project list page
2. Enter the project directory path, or click **Browse** to pick a folder visually (see below)
3. The path is validated automatically with a short debounce while you type (`"Validating path..."` helper text is shown). Blurring the field validates immediately
4. Path collision detection — if the path already belongs to an existing project, an amber warning says so ("This path is already registered as a project. Please choose a different path.") and **Create** is disabled until you pick a different path
5. Invalid paths show the server's validation message in red below the input; pressing **Create** checks the path again and shows the message instead of creating the project
6. Pick a development methodology from the **Methodology** dropdown (with version selection). It defaults to the first installable methodology (BMad v4); actively select **None** to create a plain project — see §11.2
7. If the directory you entered already follows a methodology, Hammoc says so ("This directory already uses …") and pins the **Methodology** dropdown to it — the version selector disappears, because nothing is installed. Your existing setup is added as it is, never overwritten. If it carries several methodologies' files at once, the same notice lists them all and tells you which one is active
8. If the path is your **home folder** itself, the **Methodology** dropdown is pinned to **None** with a notice explaining why: a methodology's commands and skills in the home folder (`~/.claude/commands`, `~/.claude/skills`, `~/.agents/skills`) would apply to every project, in both Claude and Codex. The project is still registered; to use a methodology, create the project in a folder inside your home — see §11.2

**Browse for a directory** — Instead of typing the path, click **Browse** to open a visual directory picker:

- It opens expanded at your home directory. Click **My PC** to jump up to the drive roots (Windows) or filesystem root, then drill back down
- A breadcrumb across the top shows your current location; click any segment to jump straight to that level
- The folder tree lazy-loads subfolders as you expand them — only folders are shown, never files
- Create a folder in place with **New folder**, or rename one with **Rename** (there is no delete here, by design). A registered project's folder — or a folder that holds one — is not renamed here, since its sessions would stay behind: use **Move location…** (§5.7). While a project is being moved, folders in, around and above it can't be created or renamed until the move finishes
- Click **Select this path** to drop the highlighted folder into the path field. Browsing only fills the input; the normal validation and **Create** step still apply

This is most useful on mobile or tablet, where typing a long absolute path by hand is awkward.

### 5.3 Project Settings

Per-project settings live in their own tab inside each project (Overview / Board / Sessions / Script Runner / Files / Git / Terminal / **Project Settings**), no longer under the global Settings page. Opening the tab takes you directly to that project's configuration — there is no project dropdown to disambiguate.

The Settings tab has a two-pane layout:

- **Left nav** — Top-level groups: **General**, **Harness Workbench** (see §12), **Context Builder** (§12.17), **Observability** (§12.18), **Marketplace** (§12.19) and **Attachment Storage**. BMad projects also get **BMad v4 Settings** (§12.16), GroveSpec projects **GroveSpec Settings** (§11.7)
- **Right panel** — Form contents for the selected group

**General group** (per-project override fields):

- **Default model** — Override the global Claude Default Model selection (Claude sessions; Codex has its own override cluster below)
- **Permission mode** — Override the global permission mode (Plan, Ask before edits, Edit automatically, Auto). Bypass permissions is not offered here; a project that already holds it (Hami's Bypass is stored as the project's override) shows **Bypass** as the selected mode until you pick another
- **Default Engine Override** — Override which engine **new sessions in this project are born on**: **Use Global default**, **Claude**, or **Codex** (see §13.17). Applies to every unspecified creation path — the new-session screen's initial selection, and board / dashboard launches while their **Run engine** control is on **Default engine** (§10.9). Explicit choices (clicking a card, a Claude/Codex pick in the board or dashboard **Run engine** control) always win
- **Codex Defaults Overrides** — Five selects (Codex Model / Reasoning Effort / Speed / Approval Policy / Sandbox Policy Override) that override the global Codex Defaults (§13.22) for new Codex sessions in this project, plus a **Codex Sub-agents Override** for the concurrent sub-agent limit (applies to every Codex turn in this project). Each defaults to "Use Global default (current: …)"; picking `danger-full-access` asks for confirmation. When Codex is not connected the cluster is replaced by a connect notice (saved values kept)
- **Hidden toggle** — Hide the project from the project list
- **Reset to Global Defaults** — Remove all overrides at once

**Attachment Storage** lists the text and code files attached in this project's chats (kept in `.hammoc/uploads/`, §2.4), with size, sort (Size / Name / Modified), open and download. Hammoc never deletes them on its own; select files and **Delete selected** to free space — this cannot be undone, attachment chips in past conversations that point to them stop opening, and one stored file can serve several conversations.

On narrow screens, the left nav collapses into a row of buttons above the right panel (the inner Harness Workbench navigator beneath it becomes the horizontally-scrolling pill row — see §12.1).

**Changed outside Hammoc** — A few values in the project's `.hammoc/settings.json` decide what the project's conversations may do: the permission mode, the Codex approval and sandbox policies, engine fallback (§5.8) and the Hammoc tools (§12.21). If one of them is edited in the file outside Hammoc — by hand, or by a conversation with its file tools — Hammoc does not use the edited value. The General group shows a **Changed outside Hammoc** notice listing each such field and the value found in the file, while the fields keep showing (and Hammoc keeps using) the value you last set. **Apply** makes the file's values the project's settings; **Discard** puts the file back. The notice appears as soon as the file changes while the page is open, and again whenever you open it later. If the file is changed back outside Hammoc to the value in use, that field leaves the notice by itself (and the notice goes away once no field is left). Saving any other setting on this page does not apply the edit, and neither does any other screen, scheduled run or MCP tool — only **Apply** here does. The Hammoc tools field is answered on its own card. All other fields of the file (board layout, hidden, pinned, models…) are used as written, as before. Hammoc keeps the values you accepted under `~/.hammoc/guarded/` (outside the project, where its conversations cannot reach); an existing project's current values are taken over silently the first time. If that record cannot be read or is damaged, Hammoc does not fall back to the global settings: until the record is restored (for example from a backup, §13.23), each of these values is the narrower of the file's value and the global one, engine fallback is off, the Hammoc tools keep only the bundles both turn on, a session's remembered permission mode is the narrower of it and the project default, and the Context Builder (§12.17) does not run. The damaged record is left as it is, and the screens that show these values say **Protection record unreadable**. While an unfinished move of the project (§5.7) holds the record, the same narrower values apply, but the notice says **Protection record not used — a move is unfinished** and points to undoing that move from the project list instead of a backup restore.

### 5.4 Hiding Projects

- Hide projects from the kebab menu or project settings
- Hidden projects appear with reduced opacity when visible
- Toggle "Show hidden" (eye icon in header) to reveal them
- Hiding doesn't delete any data

### 5.5 Project Overview Page

Clicking a project card opens the Overview tab:

- **Stats cards** — Three cards show Total Sessions, Total Messages, and Active Sessions. A separate active-session banner is not repeated
- **Recent Sessions** — Last 5 sessions with streaming indicators, session name badges, and message counts. Click to navigate directly to the session
- **Recent Issues** — Last 5 board issues with severity and status, available for every project, including projects without a methodology. Click an issue or View Board to open the board. Loading, an empty board, and a failed request have distinct displays; failed requests offer Retry
- **Navigation** — Use the project tabs and header to start sessions, open the runner hub, or browse files. The overview does not repeat these controls
- **Multiple methodologies** — A compact dashboard selector appears when the project carries more than one methodology. The adjacent warning disclosure explains which markers were found (see §11.2)
- **Stopped runs** — When one of the project's script runs is paused or stopped by an error, a card right below the methodology selector lists them with when and why they stopped and a link to each run's details — red when an error stopped one, amber when they are only paused. It leaves once you resume or end them (§17.3)
- **Harness onboarding** — When the project is missing any of a git repository, a root `.gitignore`, the engine's root rules file, or the engine's project hooks, a banner below the methodology selector lists what is missing. The rules file and hooks are judged for the engine picked at the top of the methodology dashboard (or the project's default engine): Claude needs `CLAUDE.md` and a hook in the project's `.claude/` (disabled hooks count), Codex needs `AGENTS.md` and a hook in `.codex/hooks.json` or `.codex/config.toml` that Codex will actually run — the project trusted and every enabled project hook approved; hooks still awaiting approval are not listed as missing here, the Codex hook notice below covers them (when Codex's approval state cannot be read, the hook file alone counts); user and plugin hooks do not count. **Set up harness** opens a new session on that same engine that runs the bundled `%harness-onboarding` snippet (see §4.6); **Don't show again** hides the banner for this project on every device. The check runs each time you open the overview, so the banner shrinks as items are added and disappears once all four are in place
- **Codex hook approval** — Whatever engine the dashboard uses, a separate notice appears below the onboarding banner when the Codex CLI is installed, the project has Codex project hook files, and Codex will not run them yet: "Codex doesn't trust this project, so its project hooks don't run" or "N Codex hooks aren't approved, so they don't run". Methodology bundles such as GroveSpec and WeaveDoc register their hooks for Claude and Codex together, so a Claude-first project can still have Codex hooks left off. **Review** opens Project settings › Harness workbench › Hooks on its Codex side (§12.7). **Hide** hides the notice for the current set of waiting hooks on every device; it comes back when that set changes — a new or edited hook, or a change in project trust (Codex trusts a git project itself when a Codex session with a writable sandbox first opens there, so the untrusted notice usually turns into the approval one after the first Codex session)

The dashboard uses bordered cards and methodology-colored summaries. BMad and GroveSpec show recommendations followed by their loop card, then a two-column detail grid on desktop that stacks on mobile. WeaveDoc shows its summary, human turn, offers, mine search, materials, Mine Browser, documents and open items as separate cards in that order (see §11.8).

Projects without a methodology show the three statistics cards, Recent Sessions, and Recent Issues. The two lists sit side by side on desktop and stack on smaller screens. The overview follows the app font, light/dark palette, and narrow/wide layout setting, with 24px horizontal content padding.

**Detail cards** stay visible on the page: BMad has Document Status and Epic Progress; GroveSpec has Spec Tree and Spec Documents; WeaveDoc has the Mine Browser, Materials, Documents, and Open Items. Attention links in WeaveDoc open the project board for items to rule on, or scroll to the destination card; the full-text statistic scrolls to the Mine Browser and applies its lens.

**Attention details** appear with the relevant card and start collapsed: a small warning icon, title, and available item count remain visible. Click or tap the row, or focus it and press Enter/Space, to expand the reasons, affected files, and actions. This applies to blocked work, approval waits, loop prerequisites, parse errors, and refresh failures. Retry remains available beside a refresh failure. WeaveDoc omits the human-turn notice when nothing needs attention; an unknown conflict state still counts as needing attention.

### 5.6 Deleting Projects

- Delete removes the project from Hammoc's list, together with its session history, the MCP call log of its conversations (the harness workbench's observability panel) and its script-runner records
- Nothing of the project keeps running past its delete: conversations still answering there are stopped (as with **Stop**, and their queued messages dropped) and its open terminals are closed before anything is removed. The confirmation says how many of each it will stop. A script run still live there refuses the delete instead — stop it first
- Optionally check **"Delete project files"** to also remove the directory on disk. This also removes the project's accepted protected values in `~/.hammoc/guarded/` (§5.3) and its turned-off local hooks and MCP servers in `~/.claude/local-disabled/` (§12.6, §12.7); a delete that keeps the files keeps them too, so registering the same folder again keeps the protection. A folder that is no longer there does not: when Hammoc creates the folder anew for a new project at that path, or a project is moved there, it starts from its own files and the old records are kept aside unused. They stay that folder's: a new project at another folder whose path differs only by `_`, `.` or spaces (for example `my-app` after `my_app` — Claude Code files both under one name) starts from its own files: the old folder's protected values, methodology archive (§11.2) and turned-off local hooks and MCP servers are kept aside (a `.orphan-…` folder next to where they were) rather than used, and registering the old folder again brings them back to it. A folder that holds Hammoc itself or its data (a project at your home folder holds `~/.claude`, `~/.hammoc` and `~/.codex`) cannot have its files deleted from Hammoc — the delete is refused and nothing is removed; remove it from the list only instead. If the folder cannot be fully deleted (another program — an editor, a terminal, an antivirus scan — holds a file in it, or the folder cannot be found), the project is still removed from the list and a notice names the folder left behind, with the reason; delete what is left outside Hammoc
- While a script runner is still running in the project, the delete is refused — stop the run or wait for it to finish, then delete again
- Other open browsers follow at once: the card and its share of the summary totals leave their project list, and a browser showing one of the project's screens goes back to the project list with a notice. A delete made by Hami (`hammoc_project_delete`) reaches every browser the same way
- Confirmation dialog prevents accidental deletion
- To free a finished project's space but keep a way back, archive it instead (§5.9)

### 5.7 Moving a Project

Claude Code, Codex and Hammoc remember a project by its absolute path. Moving or renaming the folder by hand makes the project disappear from the list and leaves its conversation history behind. **Move location…** in a project card's ⋮ menu moves the folder **and** every record that points at it, as one operation you can undo. It is built on the agent-repo-move tool that ships inside Hammoc — nothing to install.

**What moves along** — the Claude Code project folder and the paths inside its transcripts, sub-agent transcripts, memory and session index; per-project settings in `~/.claude.json` and the prompt history; the Codex thread index, rollout files (compressed ones too), trusted-project entries and the approvals of the project's hooks (so approved hooks keep running after the move); Hammoc's runner records (paused runs resume from where they were), scheduled prompts, MCP call log, methodology archive and the accepted protected values in `~/.hammoc/guarded/` (§5.3 — a value that matched before the move still matches, and an outside edit still waiting before the move is still waiting after it); the turned-off local hooks and MCP servers kept in `~/.claude/local-disabled/` (§12.6, §12.7); absolute paths in the project's own agent settings (`.claude/settings*.json`, `.mcp.json`, `.hammoc/hooks/`, `.codex/*.toml`); and git worktree links. Documentation (`README.md`, `CLAUDE.md`, `AGENTS.md`) is only reported, not rewritten.

**Steps**

1. Open **Move location…**. The dialog shows the current location — and, if the project got there by an earlier move, that move with **Undo** and **Delete backup**.
2. Pick the **parent folder** (type it, or browse with the folder button) and the **folder name** (the current name by default). The full new location is shown below. The parent must exist; the folder itself must not. Changing only the letter case of the name is allowed on Windows.
3. Press **Preview**. Nothing changes yet. You see how many files and paths each tool's records will have changed, the size of the undo backup, notes (for example a document that still mentions the old path, or compressed Codex records that a Node.js older than 22.15 cannot rewrite — §16.12), and anything blocking the move with how to fix it.
4. Press **Move**. It is enabled only when nothing blocks the move. Editing the location afterwards requires a new preview.

**What blocks a move** — a running turn in the project (including one waiting for approval), queued prompts, an open terminal, a running script run (paused runs are fine — they move along), live background tasks of the project's sessions, a running backup or restore, another move in progress, an earlier move of the project that did not finish (undo it first), or too little free space for the undo backup. A folder that holds Hammoc itself or its data cannot be moved from Hammoc, and no project can be moved into or out of Hammoc's own folders (its install, `~/.hammoc`, `~/.claude`, `~/.codex`) — however the path is spelled. Registered projects inside the moving folder move with it, so their running work blocks the move too. If a session of the project, or one already in the Claude Code folder its records would join at the new location, was written in the last minutes **outside** Hammoc (`claude` in another terminal, the Codex app), the preview asks you to confirm that nothing else is using the project before you can move it.

**While it moves** — The dialog shows the step it is on (a move to another drive copies the folder first, shown without a step count). You can close the dialog; the move continues and its result appears as a notification. Before moving, Hammoc shuts down the project's idle engines (the preview tells you how many; with **Keep background processes** off, processes they started end too). While the move runs, the project refuses new turns, terminals, runs, file writes and settings changes with a "being moved" message, and scheduled prompts for it wait and fire right after the move.

**After it moves** — The project appears at its new location with all its sessions; paused runs and their auto-resume reservations follow it. Any browser showing the project switches to its new address (the project gets a new URL). The success screen offers **Undo** and **Delete backup**. The backup holds the original copies of the rewritten records (mostly transcripts) and can be large; deleting it frees the space but the move can then no longer be undone. Reopening **Move location…** later shows the same choices for the last move. If the original folder of a move to another drive could not be fully deleted, the result says so and gives its path — delete it by hand.

**If it fails** — Everything already changed is put back automatically, and the reason is shown (for example "another program is using the project folder" — close editors, file explorers, terminals and background tasks that use it, then try again). If even the putting back could not finish, the dialog offers **Retry undo**, and the project list shows a notice with **Undo** until it is done — this also covers a move — or an undo — interrupted by a crash or power loss. Scheduled prompts of such a project wait until it is undone; removing the project meanwhile ends them under both its locations' names, and closes the unfinished move: its notice goes away, and the folder stays where the move left it (unless you also delete the project's files). If the move's folders were deleted outside Hammoc, the project has no card left to remove it from: **Undo** on the notice is refused because the moved folder is not there, and that reason then offers **Remove from list** — the same removal (with its confirmation), for the project and any project the move took along inside, which closes the move. It is offered only while no location of the move is listed, and Hammoc never closes such a move by itself, since a folder on an unplugged drive looks just the same. Until then Hammoc leaves the records the move touched where the move left them: the project keeps its accepted protected values (§5.3), and its other location (a copy left behind, or a project registered there meanwhile) runs on the narrower values. A methodology switch is refused at both locations, and so is turning a local hook or MCP server off or on (§12) — "finish the undo from the banner" — until the undo is done. The other location also lists none of the project's turned-off local hooks and MCP servers. If the backup of such a move is gone (deleted with the agent-repo-move command line, or by an older Hammoc), the move can no longer be undone: Hammoc brings all its records to the location the project folder is at — the conversation histories of Claude Code and Codex, runner records, scheduled prompts and the accepted protected values — so the project is listed there with its past sessions, and the notice goes away. This is itself a move of the records alone, journaled with its own backup; once done it cannot be undone from Hammoc, since that would split the records from the folder again — **Move location…** shows why in place of **Undo** (so does a move that only renamed a folder's records to the name Claude Code uses). Should it be cut off itself (a crash, a power loss), or fail without putting everything back, its own notice offers **Undo**, which takes the records back to where they were gathered, and Hammoc then brings them over again; the first move's notice then points to that **Undo**. One that failed and put everything back is tried again when Hammoc restarts. Until it is done the notice says why instead of offering **Undo** — for example a folder still at the other location (delete or move it), another conversation-history folder where the project's must go (move it elsewhere), or work running in the project — and Hammoc tries again by itself.

**Undo** keeps changes made after the move (a conversation continued in the new location) and only takes their paths back. If a folder is at the original location again (another project was created there meanwhile), the undo is refused before anything is put back — move or remove that folder first. The Hammoc records an earlier project left for the original location (or for a move's new location) do not stand in the way: they are kept aside unused, as for a new project there (§5.6). Moves are journaled under `~/.agent-repo-move/journal/`, shared with the agent-repo-move command line.

**Links** — A project reached through a symbolic link or junction is the folder the link leads to, as it is for Claude Code: its conversations and Hammoc's records go by that folder, and registering the link and the folder is one project. Moving such a project when the path is itself a link renames the link and leaves the folder and its records where they are.

**From a session** — The `hammoc_project_relocate` MCP tool (§12.21) previews or performs the same move. A session cannot move its own project (its own turn is a running turn there).

### 5.8 Hami — Representative Agent

Hami is Hammoc's own assistant — the representative: one place to talk to about work across all your projects. Ask how things stand, hand off new work to another project, watch a run, and answer the approval and question cards other conversations are waiting on — without opening each project.

**The Hami card** — The project list shows the Hami card first, above the dashboard summary bar (shown when the summary bar is, and only while the assistant is on). From top to bottom:
- **Name** — Hami's avatar, name and "Hammoc assistant". Click it to open Hami's screen (the conversation list); the first such click creates Hami (the residence, below). A small badge on the avatar counts **Hami's unread replies** (99+ above 99) — they are in the notifications number too, but get their own mark so a reply to a job you handed over stands out. While one of Hami's conversations is answering, a light runs around the avatar and "Hammoc assistant" becomes **Replying** with moving dots.
- **News chips** — **N notifications** and **N runners**, the same chips as Hami's news bar (below): a zero chip stays, dimmed, and each opens Hami's notifications or runners page. Before Hami exists, a one-line introduction stands in their place.
- **Input** — what to hand Hami next: text and `@` project references only (no attachments, voice input, `/` commands or `%` snippets). On a computer Enter sends and Shift+Enter starts a new line; on a touch device Enter is a new line. Sending starts a **new** Hami conversation on the server with Hami settings (the first send creates Hami) and takes you to it, where your message and the running first turn show. If it can't start, you stay on the card with a one-line reason (the assistant is off, Hami's folder is being moved, the engine couldn't start, or anything else) and your text is kept. Text you have not sent is the same one the Hami tab's input holds (below) — kept while the page is open, lost on reload.

Seeing the card or tapping a chip marks nothing read, and drawing the card creates nothing. The numbers update live without a refresh.

**Hami's screens** — Hami has two screens of its own, with no project tabs and no folder name: its **conversation list** and the **conversation**. Both headers show Hami's avatar, its name and "Hammoc assistant", with a thin cyan line under the header. The conversation list starts with a **Start a new conversation** card above your past Hami conversations (search, select and the other list tools work as in any session list). Back goes from a conversation to the list, and from the list to the project list.

**Hami's news bar** — Under the header of Hami's conversation list and of a Hami conversation sits a thin bar with two chips: **N notifications** (the cards waiting for your choice plus the unread news — the notifications page below; purple while a card is waiting, gray otherwise) and **N runners** (script runs of every project that are running or stopped waiting for you — the runners page below). The runners chip is red while an error stopped a run, amber while a run is paused, and blue while runs only go on. A zero chip stays, dimmed. The chips stay on one line: when the screen is too narrow for them (a phone), swipe the row sideways — the same on the project list's Hami card. Each chip opens its page inside Hami's screen — **Notifications** or **Runners** — with a title and a back button (back returns to the conversation or list you came from; opened by address, it goes to the conversation list). The card, the news bar, the Hami tab, the floating button's badge, the badge on the Hami tab's icon and the new-conversation greeting all show the same numbers (the badges count notifications only, not runners).

**Notifications page** — One list, like a phone's or a computer's notifications: first every card waiting for a person's choice in any conversation of any project (hidden projects included), then the unread news (below) — errors and stops first, then the newest first. Each row is one line: the kind (**To decide**, **Conversation ended**, **Error**, **Run finished**, …), the project, when, and the title ("Held by a runner" when a run holds the conversation). **Tap a row to go to its conversation** (a run's news: the run's details) — for news, that tap is also what marks it read. **Details** (the chevron at the row's end) opens the row in place instead, without leaving the page. (This list replaces the former separate **To decide** and **Unread** pages; their old addresses open it.)

A waiting card opened with **Details** shows the assistant's message that came right before it in that conversation — usually what the card asks about (a long one shows its beginning; open the conversation for the rest) — and the card itself. Answer it right there and the waiting conversation carries on, exactly as if you had answered it in that conversation (its own screen shows the card as answered). If two screens answer the same card, the first answer counts and the other is told it was already handled. Codex questions are answered here too, including those Codex asks while it keeps working (an answer given in the conversation first takes the card off this page). Plan approvals are answered in their own conversation — the page says so and links to it. **Confirmation cards** — an AI's request that only you may grant, such as resuming a run a message stopped or one started at a wider permission level (§17.8), changing a permission setting or a hook from a conversation that is not Bypass (§12.21), changing something that belongs to no project from a Codex conversation without full access (§12.21), changing a project's working folder while other work runs there (§12.21), reserving a prompt on another project's conversation (§12.21), or picking the run level of a launch (**Run with Auto** / **Run with Bypass**, §17.8) — are listed here too and answered the same way; one that comes with edited code or a long value is answered in its conversation, where it can be read. Answers always come from you: no tool lets a model answer a card.

**Unread news** — The news in the notifications list is what Hami gathers from every project (hidden ones and Hami's own included):
- a conversation whose turn ended while nobody was viewing it (the same mark as the session list's blue dot, §3.1),
- a conversation that ended in an error, a timeout or was aborted,
- a script run that finished or was aborted, and a run that stopped (paused, or paused on an error),
- **Hami replied** — a turn of a Hami conversation that ended while you weren't viewing it (for example, a job you handed over from the Hami tab).

A conversation a script run holds is not listed per step — the run is listed once. Conversations a tool opened only to take the answer back (`hammoc_project_ask`) are not listed; a conversation opened with a one-step tool such as `hammoc_session_start` is. Errors and stops sit on top; the rest follows newest first. A stopped run's kind takes the runner badge's colour: amber with a pause icon when someone stopped it (paused, an interjection, or stopped from its conversation), red only when an error stopped it. Tapping a news row opens its conversation or run and marks it **read**. **Details** expands it in place instead — the last answer (or the error; for a finished run its result, for a stopped or aborted run why it stopped and, when a message holds it, who sent it and where; and the run's last log line) — and expanding marks it read too; the item stays, dimmed with "Read", until you leave the page. An expanded item offers **Open conversation** (or **Open run**) and **Ask Hami about this conversation** (for a run, **Ask Hami about this run**), which opens a new Hami conversation with its input filled with the item's project reference and a line naming the conversation or run (a Hami reply gets no project reference) — you send it yourself. **Mark all read** (above the list) reads all the news listed up to that moment — waiting cards are not news and stay until answered — including items beyond the 100 shown (it says how many). Reading a conversation here clears its blue dot in the session list, and opening that conversation anywhere clears it here; runs' read marks are kept on the server, so every device sees the same list.

Nothing becomes read just because it is on screen — leaving the news bar, a page or the Hami tab open while you are away keeps new news unread. Hami itself marks news read (with `hammoc_session_mark_all_read`, §12.21) only when you tell it to; summarizing the news is not a reason to.

**Runners page** — Every project's script runs (§17) at a glance, in three groups:
- **Stopped** — runs paused or stopped by an error, waiting for you to resume or end them; errors first, the latest stop first. A stopped subtask under a stopped parent is left to the parent (resuming the parent covers it); a subtask stopped under a parent that goes on is listed on its own, with "subtask of …".
- **In progress** — one row per run that is executing, with its latest progress line; a run with stopped subtasks says how many ("Stopped subtasks: N" — it may be waiting on them).
- **Ended in the last 24 hours** — finished or aborted runs (up to 20, then a count of the rest).

Each row shows the state, project, when it stopped / started / ended, the run's name and, where it applies, why it stopped (or when a usage-limit auto-resume fires, or which message holds it), a pending pause and a full-disk wait. Tap a row to open the run's details, where you resume, pause or end it — the page itself changes nothing and marks nothing read (a stop's unread item stays until you read it). Runs a tool opened only to ask another project (`hammoc_project_ask`) or to start one conversation (`hammoc_session_start`) are left out, as in the notifications — a script such a run's conversation starts is not: it is listed, and its end or stop is unread news, as a run of its own. The list follows run changes as they happen and re-reads every 15 seconds while the page is on screen.

**A Hami conversation** — The conversation is as wide as any other conversation, following the Narrow / Wide layout mode (§13.7); so are Hami's conversation list and its pages. The header keeps five buttons — new conversation, Hami's note, the side panel, hide intermediate steps and settings — and puts the rest (refresh, export, schedule, branches, Narrow/Wide) in the ⋮ menu. A new Hami conversation opens with Hami's greeting ("What shall I take on?") instead of the engine cards: what is going on right now (chips for notifications and what is in progress, and the latest item — only when something is) and four example requests — tapping one only fills the input, so you can edit it before sending. The input bar has no permission, model, agent or prompt-chain controls: attach, voice input and send sit inside the cyan-edged input, and a line under it shows what the conversation runs on (for example "Claude Haiku · Permission Auto — Hami settings"); tap it to open Hami settings.

**`@` project references** — In Hami's inputs (a Hami conversation, the Hami tab and the card) type `@` anywhere to pick a project: the list shows your projects by recent activity (hidden ones only while the project list shows them; Hami itself is not listed), narrows as you type, and takes ↑/↓ and Enter or Tab, or a tap. Right after a reload, while the project list is still loading, the list says so and Enter or Tab waits instead of sending — press it again once the names show (or close the list with Escape and Enter sends). The pick becomes a chip in the input (several are fine; × removes one with its `@name`). When you send, your words keep the name you picked and a short line is added at the end — `Projects: @name = slug, …` — so Hami knows exactly which project you mean even when two folders share a name. The line stays visible in the conversation. A plain `@name` you type without picking is just text. Ordinary project conversations have no `@` list.

**Hami's side panel** — Instead of the files, Git and terminal panels, a Hami conversation has a side panel of its own: **Past conversations** (on a phone it covers the screen) — search "past conversations", grouped as in progress, today, yesterday, this week and earlier. The conversation on screen has a cyan band; one being answered or waiting on a question says so. A past conversation whose turn ended while you weren't viewing it shows the session list's blue unread dot before its title (§3.1); it appears and goes without a refresh, and opening the conversation clears it.

**The Hami tab and window** — In a project conversation the quick panel (§3.5) has a fifth tab, named after Hami; on project screens without a quick panel (overview, board, sessions, runner…) the same content opens in the **Hami window**, which covers the side of the screen (same width, side and resizing as the quick panel; a dialog or drawer you open from the page while it is open comes up in front of it; on a phone it covers the whole screen and closes with its close button, a tap outside, a swipe or Back). The tab's icon carries the same notifications badge as the floating Hami button (below) and the same blue dot for Hami's unread replies, whether or not the tab is the one showing. Both hold, from the top:
- **Notifications N** · **Runners N** — switch between the two lists; each is the same list as its page above (tap a row to go to it, which closes the tab or window; **Details** to answer a card or read news in place, **Mark all read**, open a run's details). **Ask Hami about this conversation** (or **about this run**) here fills this tab's input instead of leaving. While Hami is replying, a **Hami is replying** line with moving dots sits above the input.
- **Open Hami screen** — goes to Hami's conversation list (creating Hami the first time).
- **Input** — text and `@` references, with the same keys as the card. Sending starts a new Hami conversation **in the background** with Hami settings: you stay where you were, a line confirms it ("Handed to Hami") with **View conversation**, and when Hami's turn ends its answer comes back as a **Hami replied** item in the notifications. On failure the text stays with a one-line reason. Unsent text and chips stay while you close and reopen the tab or move between conversations and project screens (lost on reload).

Opening a link inside the window (open conversation, view conversation…) closes it.

**Hami from anywhere** — A Hami button floats at the bottom right of every project conversation and project screen (overview, board, sessions, runner…). Its badge is **one number: the notifications** — waiting cards plus unread news (99+ above 99; runners are not counted); a small blue dot at the avatar's lower-right corner means Hami has replies of its own you haven't read (the Hami card's avatar badge counts them), so a reply to a job you handed over stands out; while Hami is replying, a light runs around the button. Pressing it (a click or a tap) pops a small menu beside it: **Notifications N**, **Runners N** and **Talk to Hami**. Each opens the Hami tab right there on that list (Talk to Hami opens the list you used last with the input focused on a PC): the quick panel's Hami tab in a conversation, the Hami window on a project screen. A press outside, Escape or another press closes the menu; while the tab is open, pressing the button closes it. **Alt+H** (not while you are typing in a field) skips the menu and opens or closes the tab directly — on **Notifications** when there are any, otherwise on the list you used last with the input focused (on a PC). It no longer starts a new Hami conversation, and pressing it does not create Hami. The button is a calm dark tile; when the total is above zero it turns cyan with the number. It sits at the right edge of the conversation column — inside the centered column in Narrow, at the screen edge in Wide — with "scroll to bottom" stacking above it when you scroll up, and both fade while you scroll. Conversations and project screens end with room for it, so at the bottom the last card or row is never under it (while you read further up it can pass over earlier content). It is not shown on Hami's own screens, the project list (which has the Hami card), the file editor or the terminal, while a phone's keyboard is up, or when the assistant is turned off. A toast can briefly cover it.

**Hami bubbles and small alerts** — When news arrives (a new unread item in the notifications list, including a newer turn end of a conversation already there, or more cards to decide in a project — not the cards of the conversation you are looking at, which are already in front of you), a bubble pops up for about 6 seconds to the left of the Hami button: the kind (To decide · Conversation ended · Error or stop · Run finished · Hami replied — a run someone stopped, by pausing it, interjecting or stopping it from its conversation, says **Run stopped** instead, under the same Error or stop switch) and "project · title" (for cards, "project · N to decide"). News that arrives while a bubble is up joins it ("N new notifications · project and N more") and the time starts again. Tapping the bubble works like a phone notification: a single item takes you straight to it — its conversation (for cards, the conversation the card waits in; for a run, the run's details) — and marks that news read; several joined items open the Hami tab (or window) on **Notifications**. × closes it. On screens without the button — the file editor, the files and terminal tabs, the settings pages — the same news shows as a **small alert** in a corner with **Open**, which does the same as tapping the bubble. The project list and Hami's own screens show neither (the card's chips and the news bar carry the numbers). News that arrives while the screen is not in front or a phone's keyboard is up only changes the numbers, and what is already there when a screen loads or reconnects does not pop up. Showing a bubble or alert never marks anything read — only tapping through to the item does.

**Hami settings** — Click the name in the header of Hami's conversation list (or **Hami settings** in the ⋮ menu on a phone):
- **Name** — Hami is the default; up to 12 characters, empty goes back to Hami. Also in **Settings › Global Settings › Assistant name** (§13.12). The name is shared by all your devices and every Hami screen uses it; the tagline "Hammoc assistant" stays, so the card is recognizable whatever you call it. The assistant itself learns its name from the next new conversation.
- **Engine order** — **Claude first** (default) or **Codex first**: the engine new Hami conversations start on. If that engine can't be used (not installed, logged in or connected), a new conversation starts on the other one and its first screen says why; a conversation you have open but haven't sent to yet follows a changed order or a later login.
- **Permission** — **Auto** (default — the engine checks only risky actions; on a model without Auto mode, such as Haiku 4.5, every change asks you first — §13.4) or **Bypass** (runs everything without asking; a warning says so). One choice for both engines: Hammoc stores it in each engine's own terms (Claude: Auto mode / bypass permissions; Codex: automatic review with workspace writes / no approvals with the sandbox off). Agreeing to hand work to another conversation or to step into a running one is still asked for separately, whatever this is.
- **Hand over when stuck** (on by default) — if the first engine can't answer a message you sent because of a usage limit or an engine error (overloaded, server or network trouble, a login or account problem, the engine stopping without an answer), the same message goes to a **new conversation on the other engine** — along with anything you added while it was answering (in the order you sent it; an addition that never ran comes back to your input box instead, and goes nowhere else) — and the screen showing the failed conversation moves there with a notice. The failed conversation keeps a line where the message left it — "This message moved to a new Codex conversation" (or Claude) with **Open** — so a screen that opens it later, another device or a phone that was asleep at the time sees where the message went instead of only the failed turn; only a screen showing the conversation at that moment moves there by itself — or the screen your own send took there (sending from the Hami card, or **View conversation** after handing a job over from the Hami tab), even when the handoff happened just before that screen arrived. The earlier conversation is not carried over — the new one starts fresh with your message, and Hami's note keeps the context. It does not hand over a message that already ran a tool (it might act twice), a turn you stopped, a timeout, or a problem with the request itself (it says why when it doesn't). Only messages you sent yourself (typed or queued) are handed over — a prompt another conversation queued with a tool, a scheduled send, a report of finished work and the usage-limit auto-resume stay where they were sent. The new conversation never gets wider permission than the failed turn had: a message sent in Plan mode, for example, runs read-only on Codex. If the other engine can't be used either, the error stays. A failed conversation that fails again within 30 minutes sends to the same new conversation. Once a message has gone to the other engine, the usage-limit auto-resume is not booked for the failed turn, and a queued message is not tried again in the failed conversation.
- **Claude** and **Codex** — each engine's model and effort for Hami conversations. Defaults: Claude **Haiku 5.5** and Codex **GPT-6 Luna** (when your account offers it), both at the default effort.
- **Hammoc tools** — which Hammoc tool bundles Hami gets (§12.21) — the same setting as the workbench's **Hammoc built-in tools** card (§12.6), with the same presets, bundles and **Also allow changes that are hard to undo** switch, but no **Follow global default**: Hami starts with **All features**. How far Hami may go with them is still decided by the permission above.
- **Bubbles** — five switches, one per kind (To decide, Conversation ended, Error or stop, Run finished, Hami replied), all on by default and shared by your devices (saved with the dialog). A kind switched off no longer pops a bubble or small alert; badges, the news bar and phone notifications stay as they are.
- **Changed outside Hammoc** — Hami's permission, hand-over and tool settings live in the residence's `.hammoc/settings.json`, which Hami can reach with its own file tools. An edit made there outside Hammoc is not used: the dialog shows a **Changed outside Hammoc** notice with the edited values and **Apply** / **Discard**, and until you answer Hami keeps the values you last set (§5.3 works the same way for every project). Changing the file back to the value in use clears the notice by itself. The engine order, models and efforts are used as written.

Hami settings apply to every Hami conversation, old ones included, from the next message you send — there is no per-conversation pick. Turns Hammoc starts on its own (a report of finished work, a scheduled send, the usage-limit auto-resume) keep their usual rules, so a Claude conversation can run one such turn on the model it last used before your next message.

**The residence** — Hami's conversations live in a project Hammoc manages for you at `~/.hammoc/representative`. It is created the first time you open Hami's screen (the card's name or **Open Hami screen**) or send Hami a job from the card or the Hami tab — never just by showing the card or pressing the Hami button — and it is not shown among your project cards, in the hidden-project count, in the dashboard totals, or to `hammoc_project_list`.

**Role instructions and note** — The residence holds the representative's role instructions (`CLAUDE.md` for Claude, `AGENTS.md` for Codex) and its **note** (`NOTE.md`). Hammoc writes a default only when a file is missing — a file you edited is never touched. The note is added to every new representative conversation as context: keep there what the representative should always know (your projects, priorities, preferences). Open it with the note button in the header of Hami's screens (or the ⋮ menu on a phone). Keep it short — about 2,000 characters at most, finished items moved to `NOTE-ARCHIVE.md` (Hami is told the same). Claude takes at most 10,000 characters of start-of-conversation context; above that it gets only the first 2,000 and a file path, and the note, coming last, is the part that gets cut.

**Model and permissions** — Model, effort and permission all come from Hami settings (above). A Hami conversation is an ordinary conversation: its tools are the Hammoc tools its bundle setting turns on (all of them by default), with the same grades and checks as in any other project (§12.21). Avoid pairing a low-cost model with **Bypass**: Bypass lets the permission-settings and code-running tools through, and a cheaper model is likelier to use them on a misread request — keep Auto unless you need Bypass for a while, or pick a stronger model for that time.

**Turning Hami off** — **Settings › Global Settings › Use the assistant (Hami)** (§13.12). Off removes the Hami card, the floating Hami button with its badge and Alt+H, the quick panel's Hami tab (an open one switches to Sessions) and the Hami window, bubbles and small alerts, and the `@` project list; sends Hami's screen addresses — the news bar's notifications and runners pages included — back to the project list; and stops Hami from being created. Phone notifications then follow only the viewing rule (§13.13). Nothing is deleted — the residence, past Hami conversations, the note and Hami settings stay, and turning it back on picks up where you left off. A Hami conversation or a run Hami started keeps going; other conversations' approvals and questions are answered in those conversations (only the gathered view goes away). While it is off you can't open Hami's screen, so a Hami conversation waiting on a question needs it turned back on to answer.

**What Hami can do, and what is yours** — Hami's tools are the built-in Hammoc tools (§12.21) its bundle setting turns on: read the overview and the dashboard across projects, start new conversations and runs in other projects, watch, stop and summarize them, push an instruction into another project's conversation, and — with the administration bundles on — change board issues, project and global settings, the harness and more, each within its grade. To know which, Hami gets a **capability guide**: a file Hammoc keeps in the residence (`.hammoc/assistant-capabilities.md`) and adds to every new Hami conversation, right after Hami's name. It lists the permission rules, what stays yours (signing in, accounts and secrets, answering approval and question cards, approving Codex hooks, restoring a backup, restarting the server — Hami tells you where to do these), what to do instead for another project's files and Git (a new conversation there), and the tools of each bundle that is on, with the bundles that are off. Hammoc rewrites it each time Hami opens and whenever you change Hami's tools in Hami settings (or apply an outside change there) — edits to it are overwritten. Claude reads the new guide from the next new conversation, a resumed one, or after compaction; Codex reads it only when a new conversation starts, so after you change Hami's tools, a Codex Hami conversation that was already going learns of it in a new conversation (the tool list itself changes from the next message on both engines).

An instruction pushed into another project runs in that project's folder, never with more permission than the conversation that pushed it. One thing the bundles do not narrow: work Hami hands to a conversation in another project runs with **that** project's tool bundles — still never with more permission than Hami's conversation has — so a tool Hami's own setting leaves off can be used there if that project has it on.

### 5.9 Archiving a Project

A project you are done with still takes space twice over: its folder, and the conversation records Claude Code and Codex keep for it. **Archive…** in a project card's ⋮ menu packs both into **one compressed file** inside Hammoc's data folder (`~/.hammoc/project-archives/`) and then removes the originals, so the space comes back and there is a single copy to keep. Every archive lives in that one folder, whatever the project.

**What goes in** — The project folder; its Claude Code conversation records (and the per-conversation file-history Claude keeps for rewinds); the Codex conversations started there; and its script-runner records. Folders that are rebuilt from the project's own files are left out: `node_modules`, Python caches, build caches (`.next`, `.turbo`, `.gradle` …), `target` next to a `Cargo.toml` or `pom.xml`, and a virtual environment (`.venv`, `venv` with a `pyvenv.cfg`). They are not restored — reinstall or rebuild after a restore. Links (symlinks, junctions) are kept as links; what they point at is not packed.

**How it runs**

1. Open **Archive…**. The dialog shows the size and file count that go in, the conversations (Claude and Codex) and runner records that go with it, each folder left out with its size, the conversations still answering (they will be stopped) and scheduled prompts of the project (they are cancelled, not archived).
2. Press **Archive**. Hammoc stops the project's conversations and closes its terminals, packs everything, then **reads the file back and checks every file against what it wrote**. Only then are the originals removed and the project leaves the list. If a file changed while it was being packed, or the check fails, nothing is removed and the dialog says so — try again.
3. If something could not be removed afterwards (a file held open by an editor or a terminal), the archive is still complete and a notice names what is left — delete it by hand.

Archiving is refused while a script run is live in the project, while a location move of it is running or unfinished (§5.7), for a folder that holds Hammoc itself or its data, and for a folder that holds another registered project — the dialog gives the reason in place of the button.

**Archived projects** — Once an archive exists, an **Archived projects** button (box icon) appears in the project list header (in the ⋮ menu on a phone). It lists each archive with its folder, date, compressed and original size and conversation counts, and where the archives are kept.

- **Restore** puts every file back where it was — the folder, the conversation records, the runner records — and the project is on the list again with its past conversations. Nothing is written over: if anything is already at one of those places (for example a new folder at the same path), the restore is refused and says where. Once restored, the archive file is removed
- **Delete** removes the archive for good after a confirmation — the project can no longer be restored

The archive is a standard `.tar.gz` file (with a `manifest.json` next to it), so it can also be opened with ordinary tools (`tar`, 7-Zip) outside Hammoc. Hammoc backups include the archive folder, so an archived project is backed up like the conversation records it holds.

**From a session** — The `hammoc_project_archive_preview`, `hammoc_project_archive`, `hammoc_project_archive_list`, `hammoc_project_archive_restore` and `hammoc_project_archive_delete` MCP tools (§12.21) do the same. A session cannot archive its own project.

---

## 6. File Explorer & Editor

### 6.1 File Explorer

Access the file explorer from the sidebar tab. Toggle between views with the toolbar button. Clicking a file opens it in its viewer — text in the editor (§6.2), images in the image viewer (§6.4), PDFs in the PDF viewer (§6.6), video and audio in the media player (§6.7). A folder link clicked in a chat or document opens this tab at that folder (§2.3):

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

**Context Menu** (right-click or ⋮ button on hover). On a phone or tablet you can also **press and hold** a Grid item (about half a second) to open the same menu — moving your finger while holding scrolls instead
- **New File** / **New Folder** — Creates via an inline name input. Chosen on a folder, it creates inside that folder (the Grid view opens the folder first; the List view expands it); chosen on a file, it creates next to that file
- **Copy** / **Cut** / **Paste** — Copy or move files and folders within the project. Paste goes into the folder whose menu you used (or the current folder from a file's menu). Copying into the same folder names the copy `name - Copy.ext`. A folder with more than 1000 entries cannot be copied
- **Download** — Download individual files (files only)
- **Rename** — Inline renaming
- **Delete** — With confirmation dialog

Right-clicking empty space in the Grid view opens the menu for the folder you are viewing: it creates and pastes into that folder, and offers no Copy, Cut, Rename or Delete (at the top level that folder is the whole project). The project folder itself can never be deleted from the file explorer, nor can the top-level `.git`, `node_modules` and methodology folders (`.bmad-core`, `.grovespec`, `.weavedoc`) or anything inside them ("Protected paths cannot be deleted.").

**File Upload**
- Drag and drop files from your OS into the Grid view to upload them
- Paste files from clipboard (`Ctrl+V`) while the file explorer is focused
- The **Upload** button in the toolbar opens a file picker
- Uploads go to the folder being viewed, up to 10 files of 10 MB each; an existing name is never overwritten — the whole batch is refused instead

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
- **Large files** — A text file over the large-file size (5 MB by default) is never cut: the editor asks whether to open it. **Open** loads the whole file for editing and saving; **Keep closed** treats it like a binary file and offers a **Download** button (and an **Open** button if you change your mind). Smaller files open directly. Change the size in **Settings › Global Settings › Large file size** (in MB; 0 = always open without asking)
- **Files outside the project** — A local file outside the project (for example a path from another repository shown in a chat) opens for viewing; saving it is refused — only files inside the project can be written
- **Binary files** — When a binary file is opened (executables, archives, etc.), the editor body shows the file's human-readable size (e.g., `104 B`, `5.0 MB`) together with a **Download** button for direct download. Images open in the image viewer (§6.4), PDFs in the PDF viewer (§6.6) and video and audio files in the media player (§6.7) instead — from every place that opens files, including the overview and WeaveDoc cards, the harness panels and the board; your unsaved edits in the editor are not touched

**External change detection**

The server watches open files and pushes a notification if the file changes on disk outside Hammoc — or is saved from another browser that has the same file open (your own saves never raise a banner in the browser that saved). An alert banner appears above the editor:

- **File modified on disk (clean editor)** — Amber banner with **Reload** (re-read from disk) and **Dismiss** (keep current view)
- **File modified on disk (with unsaved edits)** — Amber banner warning that saving will overwrite the external changes; same Reload / Dismiss buttons
- **File deleted on disk** — Red banner with a **Dismiss** button (no reload is possible). If the file comes back (for example `git stash` then `git stash pop`), the banner turns into the amber "modified" one so you can reload it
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
- Relative references (`./style.css`, `images/logo.png`) load from the HTML file's own folder and the folders under it, read-only, through a short-lived link (about 15 minutes) made for that preview — files outside that folder, and hidden files and folders inside it (names starting with `.`, such as `.env` or `.git/`), are not reachable from the preview. The page's own scripts can load stylesheets, scripts, fonts and images from that folder but cannot read the contents of other files there
- Links open in a new browser tab instead of navigating inside the preview frame; in-page links (`#section`) scroll within the preview
- Pages that use `localStorage` or `sessionStorage` work: the preview gives them a stand-in that lasts only while the preview is open

**Security limits** — With **Open past security blocks after a warning** on (the default, §13.28), a thin bar above the preview shows the current isolation level — **Isolated preview (standard)** — and, when the page tried to read something the preview blocks, says what ("This page tried to read files of its folder that the preview blocks", "…files outside its folder or hidden files…", "…sensitive files (credentials, keys, Hammoc data)…"). **Security limits…** on the bar opens a dialog to loosen the isolation for this file only, until you open another file. Each level includes the one above it, and each states its risk:

| Level | What the page may do |
|-------|----------------------|
| **Standard isolation** | Only its own folder's styles, scripts, images and fonts (the default) |
| **Read data files in its folder** | Its scripts can read every file in its folder (json, csv…) — and could send them to the internet |
| **Read files outside its folder and hidden files** | Any local file Hammoc can read, including `.env` and `.git`. Sensitive places stay blocked |
| **Also read sensitive files (credentials, keys, Hammoc data)** | Also SSH/GPG keys, AI and cloud sign-ins, registry and git-host credentials, and Hammoc's own data. Very dangerous: Hammoc's session secret could be used to forge a lasting sign-in |
| **Turn isolation off** | Most dangerous: the page runs as Hammoc itself, with your sign-in, and can do anything Hammoc can — edit files, run agents, change settings |

Pick a level and **Apply (I understand the risk)**; the preview reloads at that level. Closing the file, opening another one or turning the switch off returns to standard isolation. With the switch off, the bar is not shown and the preview always stays isolated

### 6.4 Image Viewer

Click any image file to open the viewer in a fullscreen overlay:

- **Zoom in/out** — Button controls or mouse wheel scroll (wheel zoom cancels any active fit mode)
- **Drag to pan** — Click and drag to move the image. Pan position is clamped so the zoomed image cannot be dragged completely off-screen
- **Zoom percentage** — Displayed between zoom buttons. On phone-width screens the zoom buttons and percentage are hidden — pinch instead. With several images, Previous / Next buttons in the header also move between them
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
- **Next to the search box** — **Show hidden files** toggle, **Open in OS explorer** (localhost only) and **Refresh file list**: the tree does not follow changes on disk by itself; the refresh button re-reads it, so files a conversation, git or a methodology switch created or removed show up without closing the panel
- Click to open in the editor overlay (images, PDFs, video and audio open in their viewers)
- **Folder links** — Clicking a folder link in the conversation opens this tab with that folder and its parents expanded, the folder highlighted and scrolled into view (the search box is cleared)
- **Open in full tab** — The maximize button in the panel header jumps to the full Files tab (see §3.5)

### 6.6 PDF Viewer

Click any `.pdf` file — in the file explorer, the quick file panel, or search results — to open it in a fullscreen PDF viewer:

- **Page navigation** — Previous / Next buttons or the `←` / `→` arrow keys, with the current page and total count shown in the header
- **Zoom** — In / Out buttons from 25% to 400%; at 100% the page fits the viewer width
- **Download** — Download the original file
- **Close** — `Escape` key or the X button

PDFs render in-app with no browser plugin. (Previously PDFs fell through to the generic binary-file view with only a size readout and Download button.)

### 6.7 Media Player

Click a video or audio file — a link in a chat or document, the file explorer, the quick file panel — to play it in a fullscreen player, without downloading it first:

- **Video** — `.mp4`, `.m4v`, `.webm`, `.mov`, `.ogv`, fitted to the screen (plays inline on phones)
- **Audio** — `.mp3`, `.m4a`, `.aac`, `.wav`, `.ogg`, `.oga`, `.opus`, `.flac`, shown with a music icon and the file name
- Playback starts right away, with the browser's own controls (play/pause, seek, volume, fullscreen); seeking jumps straight to that point without loading the whole file
- **Download** in the header downloads the original file
- **Close** — the X button, `Escape` or the browser's Back; playback stops when the player closes
- A file the browser cannot decode (for example an unsupported codec) shows "This file can't be played in this browser." with a **Download** button. Other formats, such as `.mkv` or `.avi`, open as binary files with a Download button (§6.2)

---

## 7. Git

### 7.1 Git Status

The Git tab shows the current repository state with automatic refresh:

- **Top bar** — Branch selector dropdown + Pull/Push buttons
- **File groups** — Three collapsible sections (chevron toggle), each with file count badge:
  - **Staged Changes** — Files ready to commit (status indicators: M green, A green, D red, R blue)
  - **Changes** — Modified files not yet staged (status indicators: M yellow, D red)
  - **Untracked** — New files not tracked by Git (status indicator: ?)
- **File click** — Clicking a file name opens the Diff viewer slide panel (see 7.8)
- **Error banner** — Git errors appear at the top and auto-clear; dismiss manually with X. When git gave a reason (a hook's output, a push rejection, a missing author identity), it is shown under the message and the banner stays until you dismiss it or start another Git action. An error goes away once what failed succeeds: the next Git action replaces it with its own outcome, and a failed refresh clears when that refresh next succeeds
- **Clean state** — When no changes exist, a green checkmark with "No changed files" message is shown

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
5. If the commit fails (a hook rejects it, no author identity, …), the error banner shows git's own reason — for a hook, its output — and stays until you dismiss it or start another Git action (a successful retry clears it); your message stays in the box so you can retry. A hook that fails without printing anything is reported as a failed commit, not as "nothing to commit". The same goes for a branch name that could not be created

> **Note:** "Stage All & Commit" is available only in the Quick Git Panel (see 7.7). The full Git tab requires staging first, then committing separately.

### 7.4 Branch Management

- **Branch selector** — Dropdown button in the top bar showing the current branch
- **Branch list** — All local branches displayed; current branch highlighted with a blue checkmark
- **Create branch** — Input field at the bottom of the dropdown; press Enter to create the branch and switch to it
- **Switch branch** — Click on a branch name to switch
- **Uncommitted changes warning** — If there are staged, unstaged, or untracked files, a confirmation dialog appears before switching
- **Keyboard navigation** — ArrowUp/Down to navigate, Enter to select, Escape to close dropdown

### 7.5 Commit History

- Browse recent commits (up to 20 in the full tab):
  - Short commit hash
  - Commit message
  - Author name
  - Relative timestamp (e.g., "2h ago", "3d ago"; older than 30 days shows the date)

### 7.6 Pull & Push

- **Pull** — Fetch and merge remote changes (↓ arrow button)
- **Push** — Upload local commits to remote (↑ arrow button). A branch that already tracks a remote branch pushes exactly as `git push` would in that repository — git's own push settings (`push.default`, `pushRemote`) pick the destination — and keeps tracking it. With git's default settings that is the tracked branch when it has the same name; a branch cut from another branch (for example `git checkout -b feat origin/main`) is refused rather than pushed onto `main` — publish it once in a terminal (`git push -u origin feat`). A branch that tracks nothing yet is published under its own name to `origin` (or to the only remote, if there is just one) and starts tracking it; with several remotes and none named `origin`, Push refuses rather than guess — set the upstream once in a terminal (`git push -u <remote> <branch>`)
- **Ahead/Behind counts** — Each button shows the number of commits ahead or behind the remote branch the current branch tracks
- **No prompts** — Git runs on the server, where nobody can answer a password or passphrase prompt, so Push and Pull never wait for one: missing credentials fail at once with the credential guide (§7.11). A transfer that produces no output at all for five minutes is stopped
- Errors displayed in the error banner, together with git's reason (for example "Need to specify how to reconcile divergent branches", or the remote's rejection). A pull that stops on merge conflicts is reported as a conflict, never as a completed pull — also when the remote commits were already fetched — and the conflicted files show up in the change lists to resolve

### 7.7 Quick Git Panel

Lightweight Git access from the quick panel side bar:

- **Branch name** with changed file count badge (e.g., "3 changes")
- **Commit input** — Textarea for commit message
- **AI split commit button** — A purple dashed button labeled "Split changes into logical commits / AI handles it in a new session" appears when uncommitted changes exist. Clicking it creates a fresh session, sends the `%split-commit` snippet, and navigates you into that session. Hidden on a clean working tree. See §7.10 for details
- **"Stage All & Commit"** — Single green button that automatically stages all unstaged/untracked files and commits in one action
- **Success message** — Displayed briefly after a successful commit
- **Recent commits** — Shows only the 3 most recent commits (hash, timestamp, message)
- **Open in full tab** — The maximize button in the panel header navigates to the full Git tab for advanced operations (replaces the old "View in Git Tab" footer link)
- **Git init support** — If the project is not a Git repository, shows "Git repository is not initialized" with a **Git Init** button

### 7.8 Diff Viewer

- Clicking a file in the Git tab opens a **slide panel** from the right side
- Shows the diff for the selected file, inline by default
- **Layout toggle** — Two buttons in the panel header switch between inline and side-by-side; the choice is remembered in this browser (separately from the chat diff viewer, §2.7). Hidden for binary or too-large files
- **Binary and large files** — A binary file shows "Binary file differs" instead of a diff. A file whose compared version (the last commit, the staged copy, or the working copy) is over 1 MB shows "File is too large to show changes" and its content is not loaded
- **Close** — Click X button, click the backdrop, or press Escape

### 7.9 Git Repository Initialization

If the project directory is not a Git repository:

- **Git tab** — Shows "Initialize Git repository" with a **Git Init** button
- **Quick Git panel** — Shows "Git repository is not initialized" with the same **Git Init** button
- After initialization, the Git status refreshes automatically

### 7.10 AI-Assisted Split Commit

A purple dashed chip — **"Split changes into logical commits / AI handles it in a new session"** — appears whenever there are uncommitted changes (staged, unstaged, or untracked). The chip is hidden on a clean working tree.

It appears in two places:

- **Git tab** — Above the change lists
- **Quick Git panel** — Between the branch status and the commit textarea

Both are the same purple dashed chip with a sparkles icon.

Clicking it:

1. Creates a fresh chat session
2. Auto-sends the bundled `%split-commit` snippet, which asks the AI to inspect the working tree (`git status` / `git diff`), group changes into coherent units, and produce one conventional-style commit per group
3. Navigates you into that session so you can watch the work and approve each commit

### 7.11 Git Not-Installed & Auth-Failed Detection

Hammoc detects common Git environment problems and shows actionable guidance instead of cryptic errors:

**Git not installed:**
- The Git tab and the Quick Git panel show a friendly message explaining that Git is not installed (instead of offering to initialize a repository)
- A **"Download Git"** button links directly to the official Git download page
- No Git functionality is available until Git is installed

**Authentication failed:**
- When push or pull fails due to missing credentials, an amber credential setup guide banner appears in the Git tab
- The banner shows two common credential setup methods:
  - **SSH** — `ssh-keygen -t ed25519` command in a copyable monospace box
  - **HTTPS** — `git config --global credential.helper store` command in a copyable monospace box
- A link to the GitHub authentication documentation is provided
- The banner remains visible until manually dismissed or another Git action starts (a retry that fails the same way shows it again)

---

## 8. Terminal

### 8.1 Web Terminal

Full terminal access in your browser, designed for both desktop and touch devices:

- **Shell emulation** — Real terminal connection to your system shell
- **Working directory** — Opens in your project directory
- Supports all shell commands, interactive programs, and TUI apps
- **Read-only viewport + input bar** — The terminal display is read-only; all typing goes through a dedicated input bar at the bottom. Printable characters and special keys (Enter, Tab, Escape, Home/End, Ctrl+letter combos such as Ctrl+R history search or Ctrl+L clear, Alt+letter as Meta) are relayed to the shell immediately — not to the browser — so the input bar stays empty most of the time. Ctrl+V pastes; a multi-line paste reaches the shell with its line breaks (wrapped as a bracketed paste when the shell asks for one). In the quick terminal, Escape goes to the shell and leaves the panel open. During CJK/IME composition, the composed text appears temporarily in the input bar until committed
- **Screen kept on the server** — The server keeps each terminal's screen as it is (including the last 1000 lines of scrollback). Switching terminal tabs, reopening the quick terminal or reconnecting after a dropped connection redraws that screen — a full-screen program such as vim, htop or less comes back as it was, with what it printed while you were away
- **Quick-key buttons** — A toolbar above the input bar provides one-tap access to keys that are hard to reach on touch keyboards: arrow keys (Up/Down/Left/Right), Tab, Esc, Backspace, Ctrl+C, Ctrl+D, Ctrl+Z, and a Copy button
- **Shift toggle** — A dedicated Shift button in the quick-key bar. While active (highlighted), the next arrow key press sends a Shift+Arrow sequence to the shell (for text selection). The toggle deactivates automatically after one use
- **Send button** — The ↵ button next to the input bar sends Enter. `Ctrl+C` copies when text is selected in the terminal and otherwise sends an interrupt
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

The terminal shows its connection status:

- **Connecting** — A spinner with "Connecting..." covers the terminal
- **Connected** — Green dot with "Connected" in the header
- **Disconnected** — Red dot in the header; "Disconnected" shown over the terminal
- **Exited** — Gray dot with "Exited (code: N)" in the header, "Process exited (code: N)" over the terminal, and the input bar goes away

### 8.5 Security

Terminal access is restricted for safety:

- **Local network only** — Blocked when accessed from outside the local/private network. When behind a reverse proxy with `TRUST_PROXY=true`, real client IPs are used for access control
- **Access denied warning** — When access is denied, a shield icon with explanation is shown
- **Configurable** — Enable/disable via the `TERMINAL_ENABLED` environment variable (set `false` to disable). Disabled, the project's Terminal tab is hidden and the quick terminal says "Terminal feature is disabled"; from outside the local network the tab is shown disabled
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
- **Word selection** — A long press selects the run of non-space characters under your finger; Chinese, Japanese and Korean wide characters count as part of the word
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

> **Now the Script Runner (Story 55.5, 2026-09).** The Queue Runner was reworked into the **Script Runner** (§17). The job is the same — unattended batch runs that drive sessions for you — but the script is now JavaScript (HammocScript) instead of `@`-directives. This chapter is the bridge for readers (and old links) looking for the queue: what it was, and what each part of it became.

The Queue Runner was Hammoc's first batch automation system: a per-project **Queue tab** where you wrote `@`-directive scripts (`@new`, `@loop`, `@jumpif`, `@pauseword`, …), saved them as templates, and ran them as one sequential queue with status badges and a lock banner. Its line-by-line format made loops, jumps, and conditions into special commands; the Script Runner replaces that format with a real language, and adds dry runs, parallel branches, and resumable instances on top. The queue-specific surfaces — the Queue tab, the `@`-directive format, queue templates (including the PRD story extraction dialog, §11.6), the `hammoc_queue_*` MCP tools, and the `queue-from-prompt` skill — were all replaced by their Script Runner counterparts below.

**What each part became:**

| Queue Runner | Script Runner (§17) |
|---|---|
| Queue tab | **Script Runner** tab — the runner hub (§17.1) |
| Queue script (one prompt or directive per line) | HammocScript: plain JavaScript with the `api` object (§17.9) |
| A prompt line | `await session.prompt("…")` |
| `@new` | a fresh `api.session()`; `@new codex` → `api.session({ engine: 'codex' })` (§17.7) |
| `@save` / `@load` | `session.saveAs(name)` / `api.session({ name })` |
| `@loop` / `@end`, `@label` / `@jumpif` | ordinary JavaScript loops and `if` branches |
| `@pauseword`, `on_exceed="pause"` | check the response in code and `throw` — the instance stops as error-paused, ready to inspect and resume (§17.3) |
| Pause / resume / abort, editing remaining items while paused | instance lifecycle controls, including edit-and-resume (§17.3) |
| Queue lock banner on the session | the runner banner above the conversation (it no longer locks input — you can type at any time) and the runner badge in the session list (§17.4) |
| Queue templates and `{story_num}`-style variables | saved scripts with declared parameters (§17.5) |
| Queue generation from PRD stories | **story launcher** (§17.6) |
| `hammoc_queue_*` MCP tools, `queue-from-prompt` skill | `hammoc_runner_*` MCP tools (§12.21), `script-from-prompt` skill (§17.8) |
| Auto-resume of a queue after a usage limit | auto-resume of a runner instance (§13.24) |

For the simplest case — "run these prompts one after another in my session" — you do not need a script at all: that is the **prompt chain** (§2.9), which existed alongside the queue and is unchanged.

**Your old queue files:** `.qlaude-queue` files are preserved unchanged wherever they lived (read-only history — nothing reads them anymore). To convert one, rewrite each directive with the table above; the translation is mechanical — prompt lines become `await session.prompt(…)`, `@loop … on_exceed="pause"` becomes a bounded `for` loop that `throw`s when it runs out, and `{variables}` become declared parameters (§17.5).

---

## 10. Project Board

Visual task and issue management for your projects. The board displays three card types: Issues, Stories, and Epics — on a GroveSpec 1.0 project its work packages and their works, and on a WeaveDoc project the open items waiting on you (§10.10).

### 10.1 Kanban Board

The default view is a scrollable Kanban board:

- **Columns** represent statuses — each with a colored top border, label, and item count badge
- **Group by** (toolbar, **Status** | **Category**) — **Status** shows the status columns above. **Category** shows one column per kind of item instead: on a BMad project **Epics · Stories · Bugs · Improvements · Unclassified issues**, on a GroveSpec 1.0 project **Work packages · Works · Bugs · Improvements · Unclassified issues**, on a WeaveDoc project **Conflicts · Questions · Gaps · Human queue · Bugs · Improvements · Unclassified issues**, otherwise **Bugs · Improvements · Unclassified issues** (an **Other** column appears only for items that fit none). A category column keeps showing when it is empty. Items the status view would put in **Close** sit folded at the bottom of their category as one **Closed N** row; click it to open them. Custom order in the category view is kept apart from the status view's. The choice is remembered per project in this browser; Status is the default, except on a WeaveDoc project, which opens on Category
- **Cards** display issues, stories, and epics with type badges: **[I]** (amber), **[S]** (blue), **[E]** (purple); a GroveSpec 1.0 project's work packages show **[P]** (purple) and their works **[W]** (blue); a WeaveDoc project's open items show **[C]** (conflict), **[Q]** (question), **[G]** (gap) or **[H]** (human queue)
- **Horizontal scroll** — overflow columns peek from the edge. On desktop, vertical mouse wheel scrolling in empty column areas is automatically converted to horizontal scroll. The **−/+** stepper sets how many columns fit on screen (2–10, this device only)
- **Sort mode** (toolbar) — **Newest first** (default), **Oldest first**, **By priority** (Critical → Low, then newest), or **Custom**. In Custom, drag cards up and down within a column on the desktop Kanban to arrange them; the arrangement is saved with the project and shared across devices, and cards created later appear at the top. The sort mode you pick is remembered in this browser
- Cards never move between columns by dragging — status changes come from the card **context menu** (⋮) actions (§10.7)
- Columns are fully customizable (see §10.11)
- **Banners** — If older issue files lack an `ISSUE-N` id, an amber banner offers **Migrate** to renumber them. If the project's stories cannot be read (e.g. a broken `.bmad-core/core-config.yaml`), an amber notice says so and the board shows issues only. Likewise, if a GroveSpec 1.0 project's work packages cannot be read (GroveSpec does not answer), an amber notice says so — the project overview shows why

### 10.2 List View

Switch to an accordion-style list view:

- Items grouped by the current columns (status or category) with chevron toggle; in the category view each group ends with its **Closed N** row
- **Item count** displayed next to each group header
- Only **non-empty columns** are shown (empty ones are hidden)
- On mobile, the last column auto-collapses to save space
- Compact card layout for browsing many items at once

### 10.3 Creating Issues

Click **Add Issue** (a **+** icon on mobile) to create:

| Field | Details |
|-------|---------|
| **Title** | Required, max 200 characters |
| **Description** | Optional, supports markdown |
| **Type** | Optional: Bug, Improvement |
| **Severity** | Optional: Low, Medium, High, Critical |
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

Not all statuses are required. Statuses change through the card menu's actions (Close, Re-Open, Complete Issue, and the session-starting actions) and through the agents those sessions run; there is no free status picker. **Promoted** indicates an issue that has been escalated to a story or epic.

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

**Run engine:** a **Run engine** control sits just below the board toolbar — **Default engine**, **Claude**, or **Codex**, with a *This device only* badge. Every menu action that starts a session (Quick Action, Resume Development, Promote, Commit & Complete Issue, every story workflow action, Create Next Story) runs on the engine picked there. It is the same per-project pick as the methodology dashboard's Run engine control (§11) — change it on either screen and the other follows. **Default engine** sends no engine, so the session follows your default (project override → global setting → Claude; see §13.17); **Claude** / **Codex** pin the engine explicitly and win over that chain. An unavailable engine's option is disabled with an install/login hint, and a stored pick whose engine has since become unavailable falls back to Default with a one-line amber notice. The control is shown for every project, with or without a methodology.

**Issue actions (by status):**
- **Open:**
  - **Quick Action** — Marks the issue In Progress and opens a session (on the board's **Run engine**) whose agent fixes the issue, commits the change, and sets the issue to Done. It works on any project, with or without a methodology
  - **Continue as GroveSpec work** — Marks the issue as In Progress and opens a session that ties it to GroveSpec nodes (GroveSpec projects only; see *GroveSpec issue links* below)
  - **Promote to Story** — Convert an issue into a development story (BMad projects only; disabled if already linked)
  - **Promote to Epic** — Elevate an issue into an epic (BMad projects only; disabled if already linked)
  - **Edit** — Open the issue edit dialog
  - **Close** — Close the issue
- **In Progress:**
  - **Resume Development** — Resume development session for this issue (new session on the board's Run engine, like Quick Action). An issue linked to GroveSpec nodes resumes in the GroveSpec link session instead
  - **Continue as GroveSpec work** — Shown again on GroveSpec projects while the issue has no linked nodes yet (the route was never confirmed)
  - **Complete Issue** — Shown only when every linked GroveSpec node is done (see below)
- **Ready for Done:**
  - **Commit & Complete Issue** — Commit related changes and mark as Done
  - **Complete Issue** — Mark as Done without committing
- **Closed / Done / Promoted:**
  - **Re-Open** — Reopen the issue
- **Delete** — Permanently remove the issue (available in all states)

**Story actions (by status):**
- **Draft:**
  - **Validate & Fix Story** — Validate the story draft and fix issues
  - **Validate Story** — Validate the story draft without fix
- **Approved:**
  - **Start Development** — Begin implementing the story
  - **Validate & Fix Story** / **Validate Story** — Re-validate if needed
- **In Progress:**
  - **Resume Development** — Continue implementing the story
- **QA Passed / QA Waived:**
  - **Commit & Complete Story** — Commit related changes and mark as Done
  - **Complete Story** — Mark as Done without committing
  - **Re-request QA Review** — Re-request quality review
- **QA Failed / QA Concerns:**
  - **Apply QA Fix** — Apply fixes for QA issues (always offered)
  - **QA Review** — Re-request QA review; also offered unless Hammoc has confirmed fixes are still pending for the current gate (e.g., legacy stories or external BMad projects)
- **QA Fixed:**
  - **Apply QA Fix** / **QA Review** — Apply further fixes, or request re-review
- **Ready for Review / Ready for Done (no QA gate):**
  - **QA Review** — Request quality review

**Epic actions:**
- **View Sub-Stories** — Open a dialog showing all stories under the epic
- **Create Next Story** — Draft the next story for this epic with the SM agent (hidden when the epic is Done)

**GroveSpec work packages and works** have no menu — GroveSpec's own skills move them (§10.10).

The menu supports keyboard navigation (Arrow Up/Down, Enter, Escape).

**GroveSpec issue links:** on a GroveSpec project, **Continue as GroveSpec work** hands the issue to an agent instead of fixing it directly. The agent reads the issue and its attachments, then the spec tree, the related node files, and the code, and proposes the nodes the issue touches — each with the evidence (which Contract, AC, or code it meets), never on a similar title alone. It recommends one route using the installed GroveSpec skills' own rules: change a node that already passed its gate (revise), fold the issue into a node still in progress, plan new work, or say that no route applies right now. **Nothing changes until you confirm.** After you confirm, the agent runs that GroveSpec step and records the link in both directions: a `## Linked GroveSpec Nodes` section in the issue file (one node id per line, e.g. `TASK-12`), and the issue id in the node's Change Log or the plan's intent record. Board edits never remove that section. The board does not offer a node picker — to fix a wrong link, ask the agent in the same session or edit the section yourself.

**On a GroveSpec 1.0 project** (§11.7) the issue file is GroveSpec's own backlog item: its `## Nodes` section (e.g. `TASK-3 · TASK-5`, written by GroveSpec) lists the nodes the problem touches — usually ones already built — so the board does not read it as linked work: these issues show no linked-node chips and no **Linked work done**, and you complete one yourself once the work package that took it is closed. **Continue as GroveSpec work** reads the project's format first and follows GroveSpec 1.0's routes — a change to behavior already built (revise), a fix that cannot wait (the hotfix lane), or leaving the issue parked for the next plan to take into a work package — again proposing nodes with evidence and changing nothing until you confirm. The link is recorded the way GroveSpec records it: `## Nodes`, and `## Linked Epic` set to the work package (`WP-N`) that takes the issue; no `## Linked GroveSpec Nodes` section is added.

Linked issues show their node ids as chips on the card (up to three, then *+N*). The issue edit dialog lists each linked node with its name and current status, marks open recheck candidates, and shows *Not in tree* for an id the tree no longer has; click a node to open its node file. While the GroveSpec status cannot be read, only the ids are shown.

**Completing a linked issue is always your call.** When every linked node is in the tree, is `done`, and is not an open recheck candidate, an In Progress card shows **Linked work done** and its menu gains **Complete Issue**. Finishing the nodes never changes the issue's status on its own.

The run engine is **only a launch parameter** — nothing about the issue or story itself records an engine, and the file/status flow is the same on either engine. The BMad story and epic actions work on Codex too: the BMad bundle installs a Codex skill wrapper for every BMad command (§11). "Commit & Complete Issue" does not remember which engine worked on the issue — pick the same engine in the Run engine control if you want the commit to run there too.

### 10.10 Card Behavior

Cards display information based on their type:

- **Type badge** — [I], [S], or [E] with color coding ([P] and [W] for GroveSpec 1.0 work packages and works; [C], [Q], [G] and [H] for WeaveDoc open items)
- **Severity badge** — For issues only, color-coded by level
- **Status badge** — Color-coded status indicator (stories also show QA gate badges such as QA Passed, QA Failed, etc.)
- **Issue number prefix** — Issues now show a short `#N` prefix (e.g., `#1`, `#42`) in monospace gray immediately before the title, so a board card and a chat mention or filename like `ISSUE-42.md` can be matched at a glance. Legacy issues without an `ISSUE-N` ID do not get a prefix
- **Epic progress bar** — On epic cards, shows completion percentage with done/total count
- **Story epic number** — Shows the parent epic reference
- **Linked GroveSpec nodes** — On issues linked to GroveSpec nodes, the node ids as chips, plus **Linked work done** when all of them are finished (§10.9)
- **Story / epic numbers** — Story cards show their story number (e.g. `12.3`) and epic cards `Epic N` before the title; issue cards add a one-line description preview and the issue type
- **Unrecognized status** — A card whose status matches none of the built-in badges shows its status text in a gray badge and is placed in the first column

**Click behavior:** Clicking an issue opens its edit dialog, an epic opens its sub-stories dialog, and a story opens its story file in the file editor. The same card actions are available to agents through the `hammoc_board_*` tools (§12.21).

**GroveSpec work packages:** on a GroveSpec 1.0 project (§11.7) the board also shows each work package (`WP-N`) as a card, like an epic, and each work of a package still in progress (`WP-N/W1`, `WP-N/W2` …) as a card, like a story — read from GroveSpec itself, the same reading as the dashboard's work packages card. A package card shows how many of its works are done; clicking it opens its works with their status (a closed package's too), and that dialog's **Open package file** opens the package file. Clicking a work opens its package file. A closed package stays in the Close column without its works as cards of their own; a dropped one is not shown. These cards are **read-only** — they have no menu and no board action or board tool changes them; GroveSpec's own skills (start, build, review, approve) move them. Their columns:

| Card | Status | Badge | Default column |
|---|---|---|---|
| Work package | planned | To Do | To Do |
| Work package | open | In Progress | Doing |
| Work package | fix | Fixing | Doing |
| Work package | review | Ready for Review | Review |
| Work package | closed | Closed | Close |
| Work | Todo | To Do | To Do |
| Work | In Progress | In Progress | Doing |
| Work | Review | Ready for Review | Review |
| Work | Done | Done | Close |

A format-1 GroveSpec project (GroveSpec 0.x) shows no package cards.

**WeaveDoc open items:** on a WeaveDoc project (§11.8) the board shows, as one card each, every open conflict, every question still waiting for an answer, every open gap (a weak signal is marked as one) and every open human-queue entry (with who may rule on it: you only, human recommended, machine may rule, or no ownership tag) — read from the same mine reading as the dashboard. What has been ruled on (answered questions, accepted gaps, ruled entries, closed conflicts) is not shown; it stays in its ledger file. Records the machine could not read are not cards either — the dashboard's Open Items card counts them. All of these cards sit in the **Open** column; in the category view each kind has its own column. Clicking a card opens its **ruling dialog**: a conflict lists each candidate's claim, source and quote with the five rulings (the ones that pick a candidate sit beside it); a question shows its full text and an answer box; a gap offers **Fill** or **Accept**; a human-queue entry shows its full text and a ruling button. Each choice starts a new session with the WeaveDoc skill that records it — the board itself never writes the mine, and nothing changes until that session does. The card menu has **Rule on it** and **Open ledger file** (`conflicts.json`, `questions.md`, `gaps.md`, `verify.md` or the document's `review.md`). A ruled item leaves the board on the next reading. When the mine cannot be read, or its version gate is closed, the board says so and still shows the issues; when `conflicts.json` cannot be read, it says the open conflicts are unknown — no conflict card then does not mean no conflict.

### 10.11 Board Configuration

Customize the board layout via the gear icon:

**Columns:**
- Add, remove, and **reorder** columns (Arrow Up/Down buttons)
- Maximum **10 columns** allowed
- The **Open** and **Close** columns are required and cannot be deleted
- Each column has a name and a color

**Colors:**
- Pick from a preset **color palette** (swatches); a new column gets an unused one
- Colors appear as the column's top border

**Status Mapping:**
- Map statuses and QA gate badges (Open, Draft, Approved, In Progress, Blocked, Ready for Review, QA Passed, QA Waived, QA Failed, QA Concerns, QA Fixed, Ready for Done, Done, Closed, Promoted, and GroveSpec's To Do and Fixing) to columns. A board saved before a badge existed (To Do and Fixing, or an older one such as QA Fixed) places that badge in its default column while the board still has that column
- Statuses outside this list go to the first column (§10.10)

**Reset:**
- **Restore Defaults** button restores the original column layout (with confirmation dialog)

### 10.12 Mobile Kanban

On small screens, the board uses a swipe carousel:

- **Swipe left/right** to navigate between columns
- **Rubber-band resistance** at the first and last columns (cannot swipe past edges)
- **Indicator dots** at the bottom show current position
- Smooth transition animation between columns
- Touch-optimized card layout

---

## 11. Development Methodologies

Hammoc supports structured development methodologies that organize AI-driven work into agents, documents, and phased workflows. Three are supported today, and Hammoc bundles, installs, and visualizes all three: **BMAD-METHOD** (§11.1–§11.6), **GroveSpec** (§11.7), a tree-based methodology, and **WeaveDoc** (§11.8), a methodology built on a searchable store of atomic truths. A project holds at most one methodology at a time.

Hammoc provides first-class support for the [BMAD-METHOD](https://github.com/bmad-code-org/BMAD-METHOD) (Breakthrough Method for Agile AI-Driven Development).

### 11.1 What is BMAD-METHOD?

BMAD-METHOD is an open-source framework that structures AI-driven software development. Hammoc bundles its **V4** release, and the screens name it **BMad v4** everywhere it is shown (project badges, the methodology picker, the dashboard, settings and help) so it is clear which BMad a project runs; folder names, slash-command prefixes (`/BMad:…`) and paths are unchanged. It defines:

- **Agents** — Specialized AI roles organized by workflow phase
- **Documents** — PRD, Architecture spec, Frontend spec, Stories, QA plans, and supplementary docs (brainstorming, market research, competitor analysis, project brief)
- **Workflows** — Phase-based processes from research through implementation to completion

### 11.2 Setting Up BMad in a Project

Hammoc installs a methodology through a general **methodology picker**. BMad, GroveSpec, and WeaveDoc are all bundled today; BMad is listed first, so it is the default choice, and the same picker will carry any other methodology Hammoc ships later. A project can hold at most one methodology at a time.

**During project creation:**
1. In the **New Project** dialog, the **Methodology** dropdown defaults to the first installable methodology (BMad v4). Choose **None** to create a plain project with nothing installed
2. When a methodology is selected, pick its version from the dropdown below (defaults to latest). Registering a project through the API or a Hammoc MCP tool without naming a methodology installs nothing — only the dialog pre-selects BMad; pass the methodology explicitly to install one
3. The methodology's files are copied in automatically when the project is registered — for BMad the `.bmad-core` folder, the `.claude/commands` slash commands for Claude sessions, and a matching set of `.agents/skills/bmad-*` skill wrappers for Codex sessions; for GroveSpec and WeaveDoc the `.grovespec` / `.weavedoc` folder plus the same skills installed twice: `.claude/skills` for Claude sessions and `.agents/skills` for Codex sessions. If that install fails, the project is still created and a message names the error and the way to try again — **⋮ → Install methodology** on the project's card (below)
4. **Adding a directory that already follows a methodology** — the dialog detects it, pins the dropdown to that methodology, and hides the version selector. Nothing is installed and nothing is overwritten: the project is registered exactly as it stands, so bringing an existing BMad / GroveSpec / WeaveDoc repository into Hammoc never changes its methodology
5. **The home folder takes no methodology** — your home folder's `.claude/commands`, `.claude/skills` and `.agents/skills` are where Claude and Codex read your user-wide commands and skills, so a methodology installed there would show up in every project. Hammoc refuses it everywhere: the New Project dialog pins **None** and says why, registering the home folder (also through the API or the Hammoc MCP tools) installs nothing and reports the reason, and installing or switching to a methodology on a home-folder project is refused before any file is copied or moved. Switching to **None** stays available, so a methodology an earlier version installed there can be archived away (it is not removed automatically). A folder inside your home is not affected

**For existing projects:**
1. Open the project card's **kebab menu** (⋮) on the project list page
2. Click **"Install methodology"** (shown only for projects that do not have a methodology yet)
3. In the dialog, choose the methodology and version, then confirm
4. The methodology's files are copied into the project

**GroveSpec is never installed over another GroveSpec version.** If the project already carries one (`.grovespec/VERSION`), a forced install of a different version — through the API or a Hammoc MCP tool — is refused before any file is copied. The copy never overwrites a file, so it would leave a runtime made of two versions, and GroveSpec 1.0 does not run on a project still in the 0.x format at all. Reinstalling the same version fills in files that went missing. To move a project to a newer GroveSpec, use **Upgrade** on its dashboard or in its project settings instead (§11.7).

**Switching a project's methodology:**

Because a project holds at most one methodology at a time, switching is done through a dedicated flow that safely moves the outgoing methodology's files out of the way instead of deleting them.

1. Open the project card's **kebab menu** (⋮) and click **"Switch methodology"**. It is shown for projects with an active methodology, and also for projects **without** one (when something is installable) — that second case is how you bring a previously-archived methodology back
2. Pick the target: another installable methodology, or **None (archive only)** to just remove the current one (the None option is hidden when the project already has no methodology)
3. The dialog opens on an **auto-tidy summary**: it names exactly which methodology-owned items will move to the archive (e.g. `.bmad-core` and the `.claude/commands/BMad` slash commands) and leaves everything else untouched — for most switches you just confirm, without auditing any file list. (When the project has no methodology, there is nothing to archive, so no plan is shown)
4. **Choose files myself** (optional) expands the full checkbox picker: the project's top-level items, plus the methodology's nested folders as their own rows. **Checked items stay in the project; unchecked items move to the archive** — adjust freely. Unchecking a parent folder carries its listed children along: their rows lock to "Archive" and count toward the move. Collapsing the list keeps your customized plan, and the summary restates the current plan honestly (never the default one)
5. If the target methodology was archived from this project before, its files are **restored**; otherwise a **fresh copy is installed** (pick a version). Confirm to apply

**When a project carries several methodologies at once:**

A project can end up with more than one methodology's files side by side — you kept the outgoing one while switching, you forced an install, or the repository already had two before you added it. Only one is ever active (the first in Hammoc's detection order: BMad, then GroveSpec, then WeaveDoc), and the rest simply sit on disk unused. Rather than showing you the winner and staying quiet about the others, Hammoc flags it: an amber line on the project card and a compact selector at the top of the project's Overview. The selector keeps the active methodology visible and its adjacent warning disclosure lists the detected methodologies. To tidy it up, use **Switch methodology** from the project card's kebab menu and archive the ones you no longer want — the warning clears as soon as a single methodology is left.

**Reversibility (no data loss):** archived files are never deleted — they are moved to `~/.hammoc/methodology-archive/{project}/{methodology}/`. Switching back to a previously-archived methodology restores those exact files, so a round trip (e.g. BMad → None → BMad) preserves your work byte-for-byte. After a switch, the chat slash-command palette reflects the newly active methodology, and if the project has a `CLAUDE.md`, its managed `## Methodology` section is updated to match (the file is never created just for this). An `AGENTS.md` (read by Codex) that already carries the same managed section is kept in sync too; Hammoc never adds the section there on its own.

**BMad on both engines:** Claude sessions use the native slash commands (`/BMad:agents:sm` and friends, §11.3). Codex has no slash-command grammar and never reads `.claude/commands`, so the bundle also installs one **skill wrapper per command** under `.agents/skills/bmad-*` — each carries the original BMAD-METHOD V4 command verbatim (upstream V4 is frozen, so the wrappers were generated once from the final command set; MIT-licensed, see `.bmad-core/LICENSE`). Each wrapper's description embeds its slash spelling as a literal, which makes the slash command itself the **engine-agnostic invocation**: on Claude it expands natively, on Codex the matching wrapper skill picks it up — so every launch surface that sends BMad commands (dashboard buttons, board story actions, document cards, favorites) works on either engine without rewriting anything. In a Codex session you can also just ask conversationally — "run the BMad sm agent". The BMad overview carries the same **Run engine** control as GroveSpec/WeaveDoc (§11.7): **Default engine** follows the chain, an explicit Claude/Codex pick pins every launch below it, and the pick is remembered per project **in this browser only**.

**Coexisting markers (dashboard picker):** a directory can physically carry more than one methodology's marker — for example a repo that develops one methodology while managing its own work with another. Detection still activates exactly one, but the others are never hidden: the project card shows an amber note, and the overview opens with a compact row of selectable methodology pills and a collapsed explanation. **Clicking a pill switches which dashboard the project shows, on the spot** — the pick is saved as the project's methodology override, and **no files are touched**. Cleaning the marker files up remains the Switch-methodology flow's job; the picker only changes what is displayed.

If Hammoc cannot check a methodology folder (for example because of permissions), the overview shows **Cannot read the methodology folder (check permissions)** instead of treating the project as having no methodology. Fix the folder permissions and reopen the project.

The `.bmad-core` folder contains agents, tasks, templates, workflows, and configuration files including `core-config.yaml`.

### 11.3 BMad Agents

Click the **Agent Button** (Users icon, in the chat bottom bar right of the model selector) to open the agent dropdown (Claude sessions only — a Codex session shows Codex's own controls there; ask for the agent in plain words instead, §11.2):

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
- Selecting an agent in an empty session sends the agent command (e.g., `/BMad:agents:pm`) as the first prompt; in a session that already has messages, Hammoc opens a new session and sends it there (anything still running in the old session keeps going in the background)

### 11.4 Project Overview Dashboard

For BMad projects, the overview page displays additional sections above the standard project overview (see §5.5):

**QA gate parse warning** — If any QA gate file has formatting errors, a compact warning row shows the error count. Expand it to see the affected files.

**BMad read warning** — Anything the dashboard found but could not read or accept is listed in a second compact warning (**BMad v4 files not read**) instead of turning the page into an error: a `core-config.yaml` value of the wrong type or pointing outside the project (including through a symbolic link), a folder or document that exists but cannot be read, a gate decision outside PASS/CONCERNS/FAIL/WAIVED, a `.bmad-core` folder with no `core-config.yaml`, or BMad chosen as the methodology in Project Settings while the project has no `.bmad-core` folder at all. The affected item shows as absent on the cards; expand the warning to see each path and why it was not read.

**BMad v4 Summary:**
- Overall **completion percentage** with a progress bar
- **Done/total epics** and **done/total stories** counts
- Background refresh indicator

**Next Step Recommender:**
- Detects the current **workflow phase** (Pre-PRD, Pre-Architecture, Implementation, Completed)
- Shows context-aware **action buttons** (primary/secondary) that navigate to the right agent + task command
- Common navigation stays in the project tabs and header; the recommendation card contains methodology actions only.
- **Disabled during refresh** — While the background status revalidation is running, all recommendation buttons are disabled (dimmed) and a spinner with "Updating project status..." appears, preventing launches based on stale cached state
- **Paused stories** — stories whose Status is not one of Draft, Approved, In Progress, Review, or Done are listed in a collapsed notice; the workflow skips them until you set a standard status
- See §11.5 for phase details

**Dashboard buttons remember what they started** (here and on the GroveSpec and WeaveDoc dashboards, §11.7, §11.8). While a button's own run or conversation is still going, the button opens it instead of starting a second one (end a run on its runner screen to start a fresh one). If a conversation's turn ended but its step did not move, a warning asks you to open it and see why; **Stop tracking** frees the button for new work. Starting a next-step action while a loop runner is going asks **Start anyway?** first.

**Document Status Card:**
- Core documents: **PRD** and **Architecture** with exists/missing indicators
- Supplementary documents: Brainstorming, Market Research, Competitor Analysis, Project Brief, Frontend Spec, UI Architecture
- **Write required** badge for missing core documents; **Write recommended** for optional ones; the header shows how many required documents exist (e.g. 1/2 required)
- **Agent shortcut buttons** (→) to create missing documents with the appropriate agent
- **Sharded document support** — PRD and Architecture can be split into multiple files; expandable file tree view
- **Deliverables** section — Stories and QA files with counts and expandable file trees

**Epic Progress Card:**
- Each epic shows a **color-coded progress bar** that reflects completion level
- **Done/total** story count per epic, where the total is the larger of the PRD's planned count and the story files written
- Click to **expand** and see individual story statuses with color-coded badges
- Story file links to navigate directly to the story file
- Unwritten story count shown when planned > written

**Recent activity** — The shared Recent Sessions and Recent Issues sections follow the BMad content. They are available to all projects, independently of methodology (see §5.5).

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
- **Priority 5:** Approved stories → Start development (Dev), or re-validate with Validate & Fix Story / Validate Story → PO agent
- **Priority 6:** Draft stories → Validate & Fix Story / Validate Story → PO agent
- **Priority 7:** Create next story → SM agent (when no actionable stories)

**Phase 4: Completed** (all planned stories are Done)
- Brainstorm new features → Analyst agent
- Add new epic → PM agent
- Add story to existing epic → SM agent

**Loop iteration cap:** while the PRD or architecture is still missing, the loop card is disabled under **Finish the document phase first** — those documents are written in conversation from the recommendation cards. Once they exist, the **BMad v4 auto loop** card below the next-step card runs `%bmad-auto` in a fresh session per iteration, up to a cap set per project in **Project Settings → BMad v4 Settings** (default 100, 1–1000; above the core-config editor). The run button spawns the loop as a **script-runner instance** and opens its detail in the runner hub — an explicit Claude/Codex pick on the dashboard's Run engine control pins every iteration's session to that engine, and on **Default engine** the card writes the project's default engine (§13.17) into the generated script when you start the run, so the loop runs where single launches go; iterations never pause for permission prompts. The note under the button names the engine that will run, and the button stays disabled until that engine is known and available. A run still ends early when nothing is left to work on. The value lives in Hammoc's project settings, not in `core-config.yaml`.

### 11.6 Story Launcher (formerly Queue Templates from PRD)

Queue templates were retired with the Queue Runner (§9). In BMad projects, the Script Runner's **story launcher** picks stories extracted from the PRD and a saved script that declares a string parameter, then writes sequential driver code into the editor for you to review and run — see §17.6.

### 11.7 GroveSpec Dashboard

**GroveSpec** is a tree-based development methodology. Hammoc bundles it, so you can install it from the methodology picker (§11.2) exactly like BMad. Hammoc **detects** a GroveSpec project by its `.grovespec/` marker folder and renders a read-only dashboard on the overview page.

**Two formats, one dashboard.** GroveSpec 1.0 changed the shape of a project's files and says so with a new format number — `version: 2` at the top of `.grovespec/config.yaml`; every 0.x project is format 1. Hammoc bundles the newest GroveSpec of each format — **1.0.4**, the default for new installs, and **0.30.1** for projects still on 0.x — and reads each project with the reader for its format, running that format's bundled runtime. Most of this section describes the format-1 dashboard; *GroveSpec 1.0 projects* below covers what differs in format 2.

**Upgrading GroveSpec.** When Hammoc bundles a newer GroveSpec than the one a project carries (its `.grovespec/VERSION`), a banner above the dashboard cards offers it — **GroveSpec 1.0.4 is available (this project is on 0.30.1)** — and **Project Settings → GroveSpec Settings** shows the same offer (or says nothing newer is bundled). **Upgrade** first says what will happen, then follows GroveSpec's own upgrade steps:

1. The runtime in `.grovespec/` and the `grovespec-*` skills are replaced by the bundled version, in one commit (`chore(grovespec): upgrade GroveSpec 0.30.1 -> 1.0.4 (runtime and skills)`). Committed edits to them are replaced too; the old content stays in git history. `config.yaml`, `.grovespec/.gitignore`, the review records and the other ledgers are the project's and are not touched, and the attribution files (`LICENSE`, `NOTICE`, `TRADEMARK.md`) are replaced only where the project keeps them. Skills are replaced for the engines the project already has them for — a Codex-only install stays Codex-only.
2. If the new version reads another format (0.x to 1.0), the bundled runtime's own `grovespec migrate changelog`, `migrate issues`, `migrate packages` and `migrate specs` move the records, each in a commit of its own when it moved anything: `migrate packages` stamps `version: 2`, and `migrate specs` makes the nodes specs — `docs/tasks/TASK-N.md` becomes `docs/specs/SPEC-N.md`, and the records that name a node follow. A project whose setup never ran (no `.grovespec/config.yaml`) has no records yet, so only step 1 runs.

The result lists the commits made. Nothing is pushed, and uncommitted changes to other files stay as they were. If the new version asks setup questions the old one did not, **Review the setup questions** starts a `grovespec init` session (optional).

Nothing changes while something is in the way: a conversation, a queued chain item or a script runner live in the project, staged changes (they would ride along in the upgrade commits), uncommitted edits to the runtime or the skills, a project folder that is not a git repository or has no commit yet. The result names the reason and the paths. **If GroveSpec refuses a migration** — work of the old model still in flight, such as a node mid-cycle or a gate awaiting its decision — every commit the upgrade made is undone and the project is back on its old version exactly where it was; the result shows GroveSpec's own words about what to settle and a **Finish it on 0.30.1** button that starts a `grovespec next` session on the old version. Finish that work, then upgrade again. If a migration refuses because files it moves (a spec, the tree, the brief…) have uncommitted changes, the commits are undone the same way and the result lists those files with no finish button: commit them or set them aside (`git stash`), then upgrade again. If the undo itself cannot be done (the branch moved meanwhile), the result says so and names the commit the upgrade started from.

The same upgrade is available to the AI as `hammoc_grovespec_upgrade` (§12.21). It is the one thing on this dashboard that writes to the project — run by Hammoc's bundled GroveSpec, never by the copy inside the project.

**Works on both engines** — the bundle is dual-harness (GroveSpec 0.10.0+): the same skills (twelve in 0.30.1, nine in 1.0) install for Claude sessions (`.claude/skills/grovespec-*`) and for Codex sessions (`.agents/skills/grovespec-*`, Codex's project discovery root), byte-identical. The dashboard's recommendation buttons start sessions on the project's **default engine** (§13.17), and every launch prompt is a plain ask (`grovespec implement TASK-2`) both engines understand. A **Run engine** control at the top of the dashboard can pin every recommendation launch below it to Claude or Codex explicitly — **Default engine** follows the chain, an unavailable engine's option is disabled, and the pick is remembered per project **in this browser only** (it never changes the project's settings). The loop card follows the control's explicit pick too — its runs execute as script-runner instances, and a Claude/Codex pick pins every iteration's session; on **Default engine** the loop uses the project's default engine, written into the generated script the moment you start it — the card and the auto confirmation state the engine that will run.

**Loop iteration cap:** the loop card's two runners — ask and auto — repeat `grovespec next` up to the same cap, set per project in **Project Settings → GroveSpec Settings** (default 100, 1–1000). Both runners spawn the loop as a **script-runner instance** and open its detail in the runner hub — iterations run on the Run engine control's explicit pick (Default = the project's default engine, fixed when the run starts) and never pause for permission prompts. A run still ends early when nothing is left to work on. The setting lives in Hammoc's project settings, not in GroveSpec's own files.

**Read-only by design:** the dashboard only **observes** the project's GroveSpec artifacts, lets you **navigate to files**, and **launches sessions**. It never edits GroveSpec artifacts — that stays with the GroveSpec skill commands. The one exception is **Upgrade** (above), which runs GroveSpec's own migration. Recommendation buttons start a fresh session that runs the appropriate `grovespec` skill command.

For a detected GroveSpec project, the overview page shows these sections above the standard project overview (see §5.5):

**Summary:**
- **Task completion percentage** (done nodes / total nodes). Recheck candidates keep their existing `done` state, so 100% task completion can coexist with an outstanding change-impact check; a separate warning names that remaining work
- **7-state distribution bar** across the node lifecycle (sketch → draft → approved → implemented → reviewed → fixed → done) with a dot legend
- **greenfield / brownfield** indicator (brownfield when the tree carries nodes surveyed from existing code — the `origin: mapped` marker)
- **Spec tree** approval pill (approved / awaiting approval / in review / escalated / pending) — hover it for a one-line explanation of the checkpoint — and the node count. A verification cycle that passed but has not been approved by a person shows as **awaiting approval**, not approved: GroveSpec seals a clean pass first and a human decision is what opens the tree gate
- **Milestone** pill — the milestone in progress (**Milestone N**, one past the newest retrospective record), or **Milestone N closed** once every node is done and its retrospective has landed

**Next Step Card:**
- Detects the current **phase** (Init, Plan, Spec tree verification, Build, Change impact recheck, Waiting for origin completion, Scheduling needs attention, Hotfix alignment, Milestone retrospective, Retro state needs attention, Build complete, Spec tree unreadable). If the tree file cannot be read, the card offers a diagnostic conversation (**Check the unreadable spec tree**) instead of init or any workflow step
- **Actionable node recommendations** — each button names the skill command and target node (e.g. `grovespec implement → TASK-2`)
- A collapsed **attention list** contains blocked nodes (waiting on unfinished dependencies), gates that passed while their record still lists open issues (no mode approves past them — clear the issues first), and escalated review cycles
- A gate that passed cleanly is **not** a wait: since GroveSpec 0.18 there is nothing for a person to decide there, so the card recommends **grovespec approve → TASK-N** and both loop modes take it, recorded as `approved_by: machine` until someone ratifies it
- Common navigation stays in the project tabs and header; the recommendation card contains methodology actions only.

**Change-impact rechecks:** when a completed task's contract changes, GroveSpec can record its dependents as candidates in `.grovespec/candidates.yaml`. The dashboard shows each open candidate's task, change-origin task, reason, and whether the origin is still in progress or the candidate is ready to check. The file-path link opens the original ledger in the global file editor. Candidates retain their completion state; the recheck skill judges the impact, and only affected work is reopened.

| Candidate state | Dashboard behavior |
|---|---|
| No ledger (`absent`) | No candidate notice; ordinary recommendations continue |
| No open entries (`empty`) | No outstanding recheck notice; closed entries may remain in the ledger |
| Origin still in progress (`waiting`) | Shows the candidate and its origin. Other runnable work, including work on the origin, can continue; waiting candidates alone do not freeze the build |
| Origin complete (`armed`) | Recommends one **grovespec recheck** step for the entire ready set; Ask and Auto can both drive it |
| Unreadable ledger (`broken`) | Shows the diagnostic and original-file link, offers a diagnostic conversation, and blocks node-work loops until the records can be read again |

**Milestones and retrospectives:** a milestone runs from a plan until every node is done and a retrospective closes it — however long that takes; it is not a time box — and each closed milestone leaves a `retro-N.md` record in the review folder. (A *round* is something else: one pass of a node's cold review, shown as round / max in the node detail.) When every node is done and task work has been committed since the last record, the dashboard recommends **grovespec retro** before any follow-up plan — the same order as `grovespec next` — and both loop modes can drive it. Whether a retrospective is owed is read from git history only in that all-done state; if it cannot be determined (for example a record without a readable anchor), the card shows the diagnostic and offers a diagnostic conversation instead of a plan.

**Hotfix alignment:** a `hotfix: …` commit fixes the product before its spec says so. Until an `align <sha7>: …` commit brings the owning nodes' specs to what the code now does, the dashboard lists the waiting hotfix commits and recommends **grovespec revise align** ahead of node work, a retrospective, or a plan. Whether a hotfix is still owed is read from git history and asked again only when the checked-out commit changes; if git cannot answer, the card shows the diagnostic and offers a diagnostic conversation.

**Work packages:** when the plan bundles nodes into a work package (`WP-N` in `.grovespec/packages.yaml`), the card offers the package as one step — **grovespec package WP-N** with its member nodes and the model the plan gave it — instead of the members one by one. One session then takes every member through every gate. A member waiting only on another member of the same package is not listed as blocked. A package ledger problem shows the diagnostic with a link to the ledger and stops the recommendations until it is fixed.

**Scheduling order:** an unopened spec-tree gate comes first. Once it opens, an unreadable wait ledger blocks scheduling before an unreadable candidate ledger; ready rechecks come next, then hotfix alignment (an unreadable hotfix history blocks here), then a package ledger problem, and only then ordinary node work and an all-done/backlog planning recommendation. A tree gate awaiting a person's approval blocks both Ask and Auto, even if another node has a clean gate the loop could otherwise take. Ask and Auto run on exactly the same states: both stop only at decisions that are a person's (the tree gate, escalations, a passed gate whose record still lists issues), and Auto additionally takes in-step decisions that carry a recommended option. Auto's confirmation dialog names the clean gates the loop will record as machine approvals; when a ready recheck coexists with them, it explains that recheck comes first.

**Live updates and failed refreshes:** while the GroveSpec overview tab is visible, Hammoc checks its status again five seconds after the previous request finishes. This catches the first creation of the candidate ledger, external changes, and saves in Hammoc's editor. Background polling pauses while the tab is hidden and refreshes immediately when it becomes visible; runner changes and reconnection also trigger refreshes. Recommendation launches and both loop modes wait while a refresh is in progress. If it fails, the last readable snapshot stays visible with a stale-state notice, but launches remain disabled until a refresh succeeds. An already-open Auto confirmation stays open during refreshes, with its confirmation button disabled and the reason shown.

**Spec Tree Card:**
- The decomposition tree in two views: a **Tree view** (indented full tree, desktop default) and a **Focus view** (one node + its children + an ancestor breadcrumb, mobile default). Deep trees stay usable on narrow screens because depth becomes drill-in navigation instead of horizontal scrolling. A row too crowded for the card keeps a readable name and scrolls sideways inside the card instead — swipe it to reach its status pill — in both views
- Each node row shows a status dot, role icon, name, id, a file button to open the backing `tasks/TASK-N.md`, an unresolved-dependency chip, and a 7-state status pill
- Clicking a row drills into the Focus view; the file icon on the focus header opens the node file in the editor, as on every row. The **node detail** below does not repeat the Contract or the AC — it shows the node's **Change Log** (read on demand from the node file — since GroveSpec 0.28.0 a node's history lives in its own file, `changelog/TASK-N.md` beside the node file, and the detail reads it from there; the entries render as Markdown, one per line, date in bold), plus its **review cycles** (round / max, status). A long Change Log folds to its newest three entries, with a button that opens the rest and folds it back; moving to another node starts folded. Under a code-review cycle, **Review evidence** shows who decided (human, machine verdict not yet ratified, or awaiting), the reviewed commit, and a link to the review record; **Show evidence** reads git on demand — the commits recorded under the node, whether this node's files changed since the review, and the test-run record. It states recorded facts only and never calls a review valid or void

**Spec Documents Card:**
- The three core documents — **brief**, **conventions**, **tree** — with exists/missing indicators and open-file links
- The frozen **ref/** directory, the **tasks/** node count, brownfield **backlog** documents (shown only when present), the count of **review cycles in progress**, and the **milestone records** — one open-file link per `retro-N.md` (shown once the first milestone has closed)

**Partial-parse warning:** because the dashboard reads on-disk artifacts, a malformed artifact never breaks the whole page — a compact warning below the summary expands to list the affected files (e.g. a broken frontmatter block, or a task file not listed in the tree) while the rest of the dashboard renders normally. A node status outside the 7-state lifecycle is **not** an error: GroveSpec's format contract allows a later release to add states, so the dashboard shows it as a gray "unknown" pill and simply leaves it out of the distribution bar.

**Format version gate:** this dashboard reads GroveSpec **formats 1 and 2** — the `version:` declared at the top of `.grovespec/config.yaml`. For a project declaring any other format it shows a "format version mismatch" notice and **does not read the contents at all** — so a foreign-format project never looks like an empty or broken one; migrate the project or update Hammoc, then reload. A config declaring `version:` twice is refused the same way (the boundary is ambiguous), and a config with no `version:` line at all — an install from before GroveSpec versioned its format — still renders normally as format 1, with a small note suggesting you add `version: 1`.

A project written by GroveSpec 0.31 or 0.32 still says `version: 1` although its files have partly or fully moved to the 1.0 shape; the dashboard reads it as format 1 and can show it wrongly. Running GroveSpec 1.0's `grovespec migrate packages` in that project moves it the rest of the way and stamps `version: 2` — **Upgrade** (above) does this for you.

#### GroveSpec 1.0 projects (format 2)

In GroveSpec 1.0 a node of the tree records *what* is built — **planned**, **in progress** or **built** — and the unit of work is a **work package** (`WP-N`): a few nodes that one session starts, builds, reviews and closes together. The dashboard of such a project differs from the one above in these ways:

- **The next step is GroveSpec's own answer.** The next-step card shows what `grovespec next` would answer — the step, its work package and the model the plan gave it, e.g. **Build work package WP-2** with the command the session receives, `grovespec package WP-2` — and the dashboard never works it out again. A spec-tree gate starts as `grovespec next`, which runs whichever gate is due (the decomposition check of a plan, or the fidelity check of a survey of existing code). **GroveSpec's own report** (what `grovespec next` printed) sits behind a disclosure, open by itself when nothing can run, since it says why. When only your decision is left — the spec tree's approval, or a ruling a package stopped on — the card lists it under **Waiting on your decision**. When GroveSpec cannot decide, the card offers a diagnostic conversation instead of a step. When every package is closed but open issues are parked, it offers **Plan the parked issues** — only you open that plan.
- **When the runtime does not answer**, a banner above the cards says so: the tree and the documents are still read from the files, but the next step, the packages, the gates and the backlog are unknown until it answers — not empty — and the card offers the diagnostic conversation.
- **Work packages card** — each package with its status (planned, open, in review, fixing, closed, dropped), model, member nodes, the packages it comes after, and its works (W1, W2 …) with their status; the package file opens in the editor. Packages still in progress are open; past ones share one line whose **Closed N** and **Dropped M** each show and hide their own folded rows (dropped ones dimmed). The board shows the same packages as cards (§10.10). Once a package has a review record, its review cycle and **review evidence** appear under it, as a node's do in format 1: the commits of the package's cycle (from its start commit — its members' `SPEC-N:` commits, `TASK-N:` from before GroveSpec 1.0 named the nodes specs, and the hotfixes aligned in that window), whether its files changed since, and the test record.
- **Summary** — nodes counted by record status (the built share is the completion percentage), the package counts, the spec-tree gate, the milestone and whether its retrospective is due. Nodes whose code changed outside a GroveSpec step are counted too; the next plan brings their spec in line.
- **Loop card** — Ask and Auto run only when GroveSpec has a step to run. A planning pass is not loop work (its interview is yours); while a decision waits, while every remaining package is blocked, or while GroveSpec cannot decide, both stay off and the card says why. Auto's confirmation names the packages it would record as machine approvals.
- **Spec tree and node detail** show each node's record status and the package it belongs to; the node's file opens from the file icon on its row. The format-1 seven-state lifecycle, recheck candidates and node-level review cycles do not apply.
- **Spec documents** adds the work-packages folder, the issues folder (with its count and a link to the board) and the version records (`release-<kind>-<N>.md`).
- **Buttons remember what they started** per work package, the way format 1's remember per node.

### 11.8 WeaveDoc Dashboard

**WeaveDoc** helps you keep track of what your sources say and which facts you can use today. Its *mine* holds individual claims (**truth cards**), the passages that support them and a history of corrections and rulings. You can ask questions and check the evidence without creating a document. If you do write one, WeaveDoc uses only eligible facts from the mine. Install the bundled version from the methodology picker (§11.2). Hammoc **detects** the `.weavedoc/` folder and shows a read-only dashboard on the overview page.

**Works on both engines** — the bundle is dual-harness (WeaveDoc 0.7.0+): the same ten skills install for Claude sessions (`.claude/skills/weavedoc-*`) and for Codex sessions (`.agents/skills/weavedoc-*`), byte-identical, and dashboard buttons start sessions on the project's **default engine** (§13.17) with plain-ask prompts both engines understand. A **Run engine** control at the top of the dashboard can pin every launch below it to Claude or Codex explicitly — **Default engine** follows the chain, an unavailable engine's option is disabled, and the pick is remembered per project **in this browser only**. One Codex-side requirement comes from WeaveDoc itself: its enforcement hooks run only in a **trusted project**, and Codex asks for a one-time `/hooks` review — run `weavedoc init` once in a Codex session and follow its instructions. You can trust the project and approve those hooks in Hammoc too, under Project settings › Harness workbench › Hooks, Codex side (§12.7).

**Read-only by design:** the dashboard only **observes** the mine, lets you **navigate to files**, and **launches sessions**. It never edits an artifact — truth cards included (in schema 4 only WeaveDoc's own `truth apply` writes them). Ruling on conflicts, verifying cards, and writing documents all stay with the WeaveDoc skill commands, which the offer buttons start in a fresh session. The one exception is **Upgrade** (below), which runs WeaveDoc's own migration.

**Schema version gate:** this dashboard reads **schema 4** mines only (WeaveDoc 0.12.0+). For an older mine it shows a "migration required" notice and **does not read the contents at all** — so an unmigrated mine never looks like an empty one, and the bundled runtime is not asked about it either. For a schema-3 mine (`VER-V3-MIGRATE`) the **Upgrade** offer above the notice moves it for you (below); the notice also lists the steps for doing it by hand with a runtime that reads schema 4 (0.12.0 or later): `weavedoc version` (confirms it reads schema 4) → `migrate v4 --check` (writes nothing) → `migrate v4 --apply [--backup-to <dir>]` (backs up every file it writes first; `--rollback` restores) → `migrate v4 --worklist` and `weavedoc map` for the semantic cleanup. Two cautions come with it: finish an open verify round or an unfinished consecration with the old bundle first, and expect every consecrated document's seal to go stale after the migration (re-review, then consecrate again). A schema-2 or schema-1 mine first walks the **pinned bridge runtimes** up to schema 3, then takes the same steps; Hammoc does not carry the bridge runtimes, so those steps happen outside Hammoc.

**Upgrading WeaveDoc.** When Hammoc bundles a newer WeaveDoc than the one a project carries (its `.weavedoc/VERSION`), or the mine is still schema 3, an offer above the dashboard cards — and above the migration notice — says so: **WeaveDoc 1.0.0 is available (now 0.12.7)**, or, when the runtime is already current, **The mine can move to schema 4 with WeaveDoc 1.0.0**. **Upgrade** first says what will happen, then follows WeaveDoc's own path for a bundle replaced over a schema-3 mine:

1. For a schema-3 mine, the bundled runtime's `migrate v4 --check` is asked first. If something is in the way — an open verify round, an unfinished truth apply or consecration — nothing changes, and the result shows WeaveDoc's own words; finish that work on the current version, then upgrade again.
2. The runtime in `.weavedoc/` and the `weavedoc-*` skills are replaced by the bundled version, in one commit (`chore(weavedoc): upgrade WeaveDoc 0.12.7 -> 1.0.0 (runtime and skills)`). `config.yaml` and the mine are not touched; skills the new version no longer ships are removed.
3. For a schema-3 mine, the bundled runtime's `migrate v4 --apply` moves it to schema 4 — structure only — in a commit of its own. Its backup goes to `.weavedoc-migration-backup/`, which is not committed.

The result lists the commits made. Nothing is pushed, and uncommitted changes to other files stay as they were. After a move, **Run the clean-up** starts a `weavedoc map cleanup` session for the semantic part (corrections to review, pairs waiting for a new ruling). **Run init again** refreshes the hooks and the AGENTS.md guidance block for the new version — `validate` warns when they are stale.

Nothing changes while something is in the way: a conversation, a queued chain item or a script runner live in the project, staged changes, uncommitted edits to the runtime, the skills or mine files the move rewrites, a project folder that is not a git repository or has no commit yet. If the move fails after the runtime was replaced, every commit made is undone and the project is back on its old version. A schema-1 or schema-2 mine gets no offer (see above). WeaveDoc is never installed over another WeaveDoc version either: a forced install of a different version is refused and points here.

The same upgrade is available to the AI as `hammoc_weavedoc_upgrade` (§12.21). It is run by Hammoc's bundled WeaveDoc, never by the copy inside the project.

Right after you install WeaveDoc there is no mine yet — `project.md` and `.weavedoc/config.yaml` are both absent. The dashboard reads that as **not initialized** rather than as a version problem: no version banner appears, and the offer card shows a single **Initialize with init** button that starts a `weavedoc init` session. Once init has written the two files, the dashboard switches to the normal cards. Only one of the two files missing is still reported as an unreadable version.

For a detected WeaveDoc project, the overview page shows these cards above the standard project overview (see §5.5):

**Current truths (WeaveDoc 0.12.0+).** In schema 4 the dashboard's **Mine search** shows only usable truth cards as answers. A card can be usable before verification under `standard` or `delegated` authority. Under `strict` authority, only verified cards and cards whose verification carries over qualify. Whether a card may be used is judged by **the WeaveDoc runtime bundled with Hammoc** (never the copy inside the project) on four axes — verification, grounding, currentness and write state — and the dashboard shows that judgment as given, never re-deriving it: each card gets one category (*usable now*; *contested* — an open conflict names it; *awaiting re-judgment*; *unreadable*; *write in progress*; *blocked*; *needs cleanup*; and *unverified*, used only under strict authority) and, when it may not be used, the runtime's reasons in its own words (`V:failed`, `S:check` …). When the runtime cannot judge the mine — a ledger it needs is unreadable, say — the dashboard says so with the runtime's reason and shows no number: an unknown judgment is never a zero. Open a card's evidence to check the quoted lines against its claim. The mine search, the evidence view and the propagation check come from the same bundled runtime, which never runs an embedding command the project configures.

**Summary:**
- **Materials and truths** — the two counts side by side. Under them: the materials' conversion check with its states kept apart (*verified* · *unverified* · *verification failed* · *source changed* — the converted copy changed after it was verified · *legacy record*), and how many originals still wait in the inbox
- **Current truths** — "*E* of *T* usable now" with the authority the runtime judged at, a stacked color bar of the categories, and a legend with counts and percentages, including zero-count categories (*unverified* appears only under strict authority, or when the runtime counted one). Open conflicts that name no card are called out on their own line — which facts they touch is unknown — and the runtime's warning codes are listed, with their full text on hover. When the runtime could not judge the mine, this block shows only that and the reason
- **Secondary counts** below the legend — tags, materials with a selective extraction record, and full-text cards (`full_text: true` — the quoted text itself is the fact, such as a lyric or a contract clause). The full-text count opens the Mine Browser with its full-text lens
- A **conflict gate** pill with three states: **0 recorded open conflicts** (never "no conflicts" — only a conflict someone recorded can be counted), recorded open conflicts that block finalization, or **unknown** when the machine state file could not be read

**Human Turn Notice** — what the ledgers say is waiting on *you*, not on the machine: open conflicts, the human queue (split by who is allowed to rule: you only / human recommended / machine may rule / no ownership tag), unconfirmed changes since the last confirmation, open questions, gaps, **truths awaiting review** (cards awaiting re-judgment and cards needing cleanup, as the runtime counts them — neither may be used until someone does that work), and stale documents. When the runtime could not judge the current truths, a row says so with its reason instead. The notice is collapsed by default and omitted when nothing needs attention. Expand it to use the links — conflicts, the human queue, questions and gaps open the project board, where they are ruled on; an unconfirmed delta opens its section of the Open Items card; the two truth-review counts open the Mine Browser on that category. Full-text counts stay in the summary card.

**Offers Card** — "what you can do now". These are suggestions, not instructions: a phase badge (not initialized → empty mine → materials in, truths not yet extracted → mine built → documenting) and the WeaveDoc skill commands that make sense at this point. Clicking one starts that command in a new session. While a conflict is open, ruling on it is the highlighted first offer (it launches `map`, whose flow lays the candidates before you) — an open conflict is the one thing that blocks shipping. The phase's own next step stays listed below it. Further offers appear only with work behind them: gathering the originals waiting in the inbox, `map` for materials the runtime still counts as extraction debt — or, titled **Propagate with map**, for an owed propagation — and **Truth verification**, which counts cards whose verification is not settled, cards awaiting re-judgment, and material conversions separately (and, when the runtime's judgment could not be read, says that it cannot count them rather than showing zero).

**Mine search** — one search over the current facts. Facts usable now are the **answers**, each with its claim, citation, tags and labels, the runtime's category, and — for a full-text card — its adopted text; a fact judged together with another (a `record` or `bind` pair) brings the other side along beneath it. Cards that matched but may not answer are listed apart as **references only** — an id, the category and the runtime's reasons, never the claim: *contested or awaiting re-judgment*, and *blocked, unreadable, mid-write or needing cleanup*. Open conflicts the results touch, and matching conflicts that name no card, are listed too. It runs when you press Enter, is lexical only, shows no score (a rank is a position, not a confidence), and "nothing found" is said as what it is — this search found no current fact, which does not prove the mine lacks it. A refusal — an unreadable conflict or re-judgment ledger, relations in `truths/verify.md` it cannot read, a location outside the project — is shown with its reason, never as zero results.

**Asking in a session (WeaveDoc 0.12.8+).** The `weavedoc-ask` skill looks for current facts first. If a thorough search leaves a point unanswered, or a card omits the full text or image detail you need, the skill can check the source. It labels what it found there separately, with the material ID, title and location. This cannot settle an open conflict or reinstate a superseded value. A detail found only in the source does not become a current fact just because it appears in the reply. You can ask to have it extracted and reviewed before using it in a document.

**Materials** — one row per original with up to three chips: **lifecycle**, shown only when the material is not simply live (*unratified* — `status: collected`, not read by map yet; *retracted* — it grounds nothing; originals still in the inbox are listed as *awaiting conversion*), **truths curated** (full extraction · selected · exempted · *truths, no record* · *extraction owed* — the runtime counts it as map's work · *cited as evidence* — no card of its own, but another card's evidence cites it) and **conversion check**. Opening a row walks the material through the mine: the **original** (the `source.*` files, where it came from, its intake declaration), the **converted copy**, and the **truths grounded on it**, each with its category, plus the extraction record in map's own words. A file button opens the converted copy. A comparison against the generated index stays at the top of the card.

**Data Mine Browser** — search across each truth's id, claim, tags and meaning fields (as-of, assumptions, provenance); the evidence quotes are not search text. Filter by source material, by tag, and by lens: all / full-text / *usable now* / each other category some card carries / conflict-involved. While the runtime's judgment is unknown, the category lenses show `?` and the reason instead of a count. Each row shows the card's category badge and, when it may not be used, the runtime's reasons. Expanding a row shows the rest of the judgment — the four axes in one line, what an unverified state does not vouch for, the primary citation and the evidence counts — and an **Evidence** disclosure: opened on request, it reads the quoted source lines with each one's state now, labeled as an audit view (a quote is the line a fact was taken from, not an answer); a refusal is shown with its reason. The mine search's answers carry the same disclosure. A file button opens the truth file, which holds frontmatter only.

**Documents and Open Items:**
- **Documents** — each document's status, its cited and **required** truths (with a note when some required truths are not usable now — said only while the runtime's judgment is known), a **needs-review (drift)** marker when a truth it cites has since changed, and, while a document is stale, the **re-review reason** propagation wrote (a document reviewed back to done keeps the line in its plan, but it is history then and is not shown). When materials changed since the last propagation, an **owed propagation** note lists the documents it would mark for re-review
- **Open items** — a summary of the five things a person has to rule on, one line each: conflicts, human queue, unconfirmed delta, questions, gaps — how many wait, a link to the ledger file, and **Rule on the board** when any does. The items themselves are ruled on the project board (§10.10); answered questions and accepted gaps are not listed — open the ledger file to read them. The card also keeps the unknown-conflicts notice, the verify state (round and consecutive passes) with its ledger, and counts of records the machine could not read and of weak-signal gaps. A project whose WeaveDoc runtime is 0.9.0 or later has four: its verify no longer asks you to confirm changelog changes, so neither this card nor the Human Turn Notice counts an unconfirmed delta. On an older runtime the unconfirmed delta stays a collapsible section here, with its blocks and the two confirmations. A verify file that only records rulings made before any verify ran reads as **no verification yet**

**Partial-parse warning:** because the dashboard reads on-disk artifacts, one broken artifact never breaks the whole page — a collapsed warning shows the error count; expand it for affected files and each one's diagnostic sentence while the rest renders normally. The same list names what the bundled runtime refused, with its diagnostic. In particular, when the machine state file cannot be read, open conflicts — and the runtime's judgment of the current truths — are reported as **unknown rather than zero**: the dashboard does not claim a safety it could not verify.

---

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

---

## 13. Settings

Access settings via the gear icon or the Settings page. The page's tabs are Global (with Claude and Codex subpages), Notifications, Account (Claude and Codex), Hammoc User, Backup, Schedules, Script Runner, Accessories (G2), Advanced, Help, and About. On desktop, tabs appear as a sidebar; on mobile, they use an accordion layout.

> Per-project overrides have moved out of this page. See §5.3 — they now live in each project's own Settings tab (the workbench-level General section).

**Multi-device sync** — Settings here are stored on the server, so they apply to every device and browser signed in to the same server, not just the one you changed them on. When you change a setting on one browser, other open browsers update live over the WebSocket connection without a manual refresh (the browser you changed it on is excluded from its own echo). This covers the Global and Advanced settings on this page and per-project settings (§5.3). A project created or deleted on one browser — or by Hami's project tools — appears in or leaves the other browsers' project lists the same way (§5.6). Credential-style settings (Telegram bot token, Web Push) are managed through their own masked endpoints and are **not** broadcast. A few view-only states that depend on screen size — quick panel width/side, board view mode, Git diff layout — stay local to each browser by design. The theme is opt-in: it stays on each device unless you turn on its own sync toggle (§13.1).

### 13.1 Theme

- **Dark** — Dark background, light text (default)
- **Light** — Warm gray background, dark text
- **System** — Follows your OS/browser preference

**Presets** — Below the mode buttons, each mode has its own preset slot with three cards: light has **Warm Paper** (default), **Cool Minimal** and **Sage**; dark has **Navy** (default), **OLED Black** and **Charcoal**. The default presets are the classic Hammoc look. Clicking a card applies it immediately and saves it. The **Light / Dark** buttons switch which slot you are editing — the picker opens on the mode currently on screen, and a preset picked for the other slot takes effect when the app switches to that mode. The two slots are independent: changing the dark preset never touches the light one.

**Sync across devices** — By default the theme (mode and both presets) is stored on this device only, shown by the "this device only" badge next to the heading, so each browser/device can look different. Turn on **Sync across devices** to share it: the badge changes to "Synced", and turning it on applies **this** device's theme to your other devices, overwriting their local choices (a notice explains this before and when you turn it on). From then on, theme changes on any synced device follow to the others. Turn it off and each device keeps the last synced theme and goes back to being independent.

### 13.2 Language

Hammoc supports 6 languages:

- English
- 中文(简体) (Chinese Simplified)
- 日本語 (Japanese)
- 한국어 (Korean)
- Español (Spanish)
- Português (Portuguese)

Language is auto-detected from your browser settings, and the language the first screen opens in is saved to your server settings so Telegram and web push notifications use it too. Override it manually in settings — the choice follows you to your other devices.

### 13.3 Claude Default Model

Choose the default Claude model (the field is labeled **"Claude Default Model"** — Codex has its own default model setting, §13.22). It applies to every model-unspecified send on Claude sessions: chat messages with the selector on "Default" (a project-level Model Override takes precedence):

**Default:**
- **Default** — Uses the SDK/system default model

**Aliases (always latest version):**
- **Sonnet** — Latest Sonnet
- **Opus** — Latest Opus
- **Haiku** — Latest Haiku (Haiku 5.5 in the bundled engine; in Plan mode the engine answers with Sonnet instead — the selector notes it)

**Mythos-class:**
- Fable 5.2 (highest capability, always 1M)
- Fable 5.1 (always 1M)
- Fable 5 (always 1M)

All three Fable models share the same billing rule: included on Max / Team Premium up to 50% of the weekly limits — credits beyond that, and on Pro / Team Standard from the start.

**Claude 5.x:**
- Opus 5.6 (coding + agentic, 1M context)
- Opus 5.5 (1M context)
- Opus 5 (1M context)
- Sonnet 5.6 (speed + intelligence, 1M context)
- Sonnet 5.5 (1M context)
- Sonnet 5 (1M context)
- Haiku 5.5 (fastest, lowest cost)

**Claude 4.x:**
- Opus 4.8, 4.7, 4.6 (1M context), Opus 4.5
- Sonnet 4.6 (1M opt-in)
- Haiku 4.5

> **1M context window**: Opus 5.6, Opus 5.5, Opus 5, Opus 4.8, Opus 4.7, Opus 4.6, Sonnet 5.6, Sonnet 5.5, Sonnet 5 and Haiku 5.5 always run with their 1M window (included with Max). Sonnet 4.6's 1M window is **opt-in** and bills to usage credits — enable it per session with the "1M context" toggle in the model selector (see §2.15). Left off, Sonnet 4.6 uses a 200K window. The Fable models always run at 1M; whether that usage comes out of your plan or your usage credits depends on the plan and on your remaining Fable allowance (Max / Team Premium include it up to 50% of the weekly limits, then credits; Pro / Team Standard bill credits from the start).

These Claude fields live under **Settings › Global Settings › Claude Global Settings**. While Claude is not connected, the Default Model and Default Thinking Effort fields are replaced by a notice linking to Settings › Claude Account (saved values are kept).

**Allow credit-only models** — A separate checkbox on the same page, **off by default**. It reveals models that bill to Anthropic usage credits instead of your subscription; when shown, such models carry an amber **Credit** badge and amber label text, which is the cost signal (no extra confirmation on selection).

**Which models these are depends on your plan — and, on the plans that include Fable 5, on how much of it you have already used.** Since July 20, 2026:

- **Pro / Team Standard** — Fable 5 runs on pay-as-you-go usage credits from the start. Hammoc hides it until you enable this checkbox, then marks it **Credit**.
- **Max / Team Premium** (and premium seats on legacy seat-based Enterprise plans) — Fable 5 is part of the plan for **up to 50% of your weekly limits**. That is a Fable-specific sub-limit *inside* your weekly allowance, not extra capacity. Once it is used up, Anthropic's own guidance is to either continue on Fable 5 with usage credits or switch to another model, which keeps running inside your plan. Hammoc watches that per-model allowance (the same figure as the "7-day window (Fable)" bar under Settings › Claude Account) and **starts showing the Credit badge once it is spent** — the model stays in the picker, but the cost signal becomes truthful.

Hammoc reads the tier from your active Claude account; if the tier cannot be determined, it errs toward showing the Credit badge rather than letting credits be spent silently. Claude Mythos 5 is never offered — Project Glasswing access is invitation-only and cannot be bought with credits. Your credit balance is visible under Settings > Claude Account (see §13.14).

Can be overridden per-project (see §5.3).

### 13.4 Default Permission Mode

Set how Claude handles file modifications:

| Mode | Behavior |
|------|----------|
| **Last Used** | Keeps the permission mode from the previous session |
| **Plan** | Claude plans but doesn't make changes |
| **Ask before edits** | Claude asks for approval before each change |
| **Edit automatically** | Claude edits files automatically |
| **Auto** | A classifier reviews each action: safe ones run without asking, risky ones ask (default) |
| **Bypass** | Full autonomy, no restrictions |

**Auto on unsupported models** — Auto needs a model that supports it (Claude Opus/Sonnet 4.6 or later, Haiku 5.5, or Fable). On other models, such as Haiku 4.5, Claude starts the session in Ask before edits instead, so you see approval cards even though the selector says Auto. This is the safe direction — nothing runs without either the classifier or you approving it.

**Auto-approve safety checks in Bypass mode** — Always shown below the mode list; when on, the engine's safety-check prompts are approved automatically while a session runs in Bypass. Enabled by default.

**Remember permission mode per session** — When on, each session restores the permission mode it last used when you re-enter it; sessions without a saved mode (and every session when this is off) use the project default, then the global default. The remembered modes live in the project's `.hammoc/session-permissions.json`. A mode edited in that file outside Hammoc — by hand, or by a conversation with its file tools — is not restored: the session comes back in the mode it last used through Hammoc, and a **Changed outside Hammoc** notice above the chat input shows the edited mode with **Apply** (use it — the session switches to it now) and **Discard** (put the file back). The notice appears when you open the session and when the file changes while it is open. A session's own saves (the mode it ends a turn in, your picks) do not apply the edit for you, and an edit for one session never touches another session's mode.

Can be overridden per-project (see §5.3). Quick-cycle with `Shift+Tab` when the chat input is focused; changing the mode during an answer is described in §2.8.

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

On Settings › Global Settings › Claude Global Settings. How long a Claude turn may go without any activity before it is aborted (Claude turns only — Codex turns have no inactivity timer):

- 1 minute
- 3 minutes
- **5 minutes** (default)
- 10 minutes
- 30 minutes

The timeout resets on every activity, and it only guards Claude's own generation. Waiting for **your** input — approving a permission prompt or answering an `AskUserQuestion` selection — pauses the timer, so those prompts never time out; step away and respond whenever you're back. If overridden by an environment variable, the field is disabled with an amber warning.

**Background stale warning** (3 / 5 / **10** / 15 / 30 min) and **Background watchdog** (10 / 20 / 30 / 60 / **120** / 240 min) sit on the same page — Claude only; how long background tasks may stay silent before the wait card turns red, and before the server ends the turn (§2.25).

### 13.10 Claude Default Thinking Effort

Set the default thinking effort for new Claude sessions (labeled **"Claude Default Thinking Effort"** — Codex reasoning effort has its own default, §13.22):

- **Model default** (no effort sent — each model runs at its own default) / Low / Medium / High / XHigh / Max
- Max is available on Opus 4.6, 4.7, 4.8, Opus 5.6/5.5/5, Sonnet 4.6, Sonnet 5.6/5.5/5, Haiku 5.5, and Fable (and on the Opus / Sonnet / Haiku aliases)
- XHigh is available on Opus 4.7+, Opus 5.6/5.5/5, Sonnet 5.6/5.5/5, Haiku 5.5, and Fable (and is the SDK default only for Opus 4.7; Opus 5.6, Opus 5.5, Sonnet 5.6, Sonnet 5.5, Haiku 5.5, and Fable 5.2 default to Medium, the other models to High)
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
- The name is injected into the system prompt of both engines, so the agent consistently addresses you by it (Codex picks it up from the next new Codex session)
- Prevents the agent from guessing your name from email addresses, account names, or other system context

**Use the assistant (Hami)** — Right below, a switch for Hami as a whole (on by default, shared by your devices). Off hides the Hami card, the floating Hami button with its badge and Alt+H, the Hami tab of the quick panel and the Hami window, Hami's bubbles and small alerts, and closes Hami's screens (news bar, notifications and runners pages included); nothing is deleted (§5.8). Off also keeps the plain phone-notification rule (§13.13).

**Assistant name** — Under the switch, the name of Hami, the representative (§5.8). Empty means the default, Hami; up to 12 characters. The project list card and Hami's screens use it at once; the assistant learns it from its next new conversation. While the assistant is off the field is dimmed (the name is kept).

### 13.13 Notifications

Hammoc can reach your phone or another browser when something needs you or has finished. The Notifications tab has two channels, **Web Push** and **Telegram**. Both carry the same notices for the same events. The **Notification Types** switches sit in the Telegram section and apply to Web Push too. Claude and Codex conversations notify alike. Notices are written in your Hammoc language (§13.2). A time in a notice is the server's clock with its time zone named — `… (server time — UTC)` — as in the Schedules list (§13.24), so a phone in another time zone does not read it as local time.

**Conversation notices follow who is looking.** These are: an approval or question waiting, a confirmation card, a finished or failed turn, a runner stopped by a message into its conversation, and the backup assistant waiting for a secret.
- A screen is **viewing** a conversation only while that conversation is open on it, the screen is in front (not a background tab, a minimized window or a phone with the screen off), and someone used it — mouse, keyboard, touch or scroll — in the last 5 minutes. A conversation left open on a PC while you are away is not being viewed, so it notifies your phone (and gets the session list's blue dot, §3.1). While a screen is viewing, nothing is sent.
- With the assistant (Hami) on, nothing is sent either while you are active on **any** Hammoc screen — Hami's badge and bubble tell you there (§5.8). With the assistant off, only the rule above applies.
- A card that appeared while you were viewing is notified once if you then leave it unanswered.
- **Always notify** sends conversation notices whatever the screens are doing.

**System notices** (runners, schedules, auto-resume, disk, backup, the Claude login deadline) ignore screens and follow only their switch.

**What each switch sends**

| Switch | Notices |
|---|---|
| **Permission request** | 🔐 an approval waiting · ❓ a question waiting · ✋ a confirmation card (an AI's request you must approve) · ⏸️ a runner stopped because a message reached a conversation it was working in — the notice names the run, why it stopped and the conversation (§17.4) · 🔑 the backup setup assistant waiting for a secret (§13.23) — the request only, never the secret |
| **Completion** | ✅ a turn finished — quoting its **last request** (the message that started it, or the latest one you added while it ran) above its **last response**; web push shows the request as one short line. A scheduled prompt's turn names the prompt's beginning and booked time · 🏁 a runner finished — once per run |
| **Error** | ❌ a turn failed, including one ended by a usage limit or overload. If the message was handed to the other engine (§5.8), the notice says where it went — the link then opens that new conversation — or why it stayed · 🛑 a runner stopped on an error you must deal with (not one whose reply was stopped from its conversation) · ⏰/⚠️ usage-limit auto-resume booked, not booked, or held back by an interjection (§13.24) · ⚠️ a scheduled prompt that did not run, and why · ⚠️ runners a server restart could not restore · 🚨/⚠️ free disk space fell below the warning or stop threshold (§13.27) · 🔑 the Claude login's absolute deadline is a day away or passed — after it, runs, schedules and auto-resume stop until you log in again |
| **Backup result** | a backup you started yourself · a restore · 3 failed backups in a row (once per streak) and the recovery after it · many files deleted between two backups · that deletion check could not run |

A queued (chained) message that fails is retried first; you get one ❌ only when it fails for good. A script run's steps send no completion or error notice of their own — the run reports once — but their approvals and questions still notify. A runner that carries out a single conversation (a session another conversation's AI started, a board card or methodology action, a fork) sends its 🏁/🛑 linked to that conversation.

**Deliberately not sent**
- A question another conversation's AI asks a project (`hammoc_project_ask`) — the answer goes back to that AI, and you hear of it through the asking conversation's own notice.
- A turn you stopped yourself.
- Each scheduled backup round — the failure-streak and recovery notices cover them.
- A runner held for a full disk — the disk notice already says so.
- A background task outlasting its turn — its result returns to the conversation, whose turn then notifies.
- A message that could not be steered after you pressed Stop — it only happens on the screen you are using.
- Codex project hooks waiting for approval, and a protected value changed outside Hammoc — nothing runs or is used until you accept.
- An account whose credentials no longer match — the turns that fail on it already send ❌.
- Sign-in lockouts — an automatic defense with nothing to do.
- A server update being available — shown under Settings › About.

**Links**
- **Telegram** needs a full address. It uses **Access URL**, or the `BASE_URL` environment variable when that is empty. Without either, Telegram notices carry no link (backup notices show only `/settings`).
- **Web Push** always links. Tapping it brings an open Hammoc window forward, or opens one, on the address the browser subscribed from.
- Where links go: a conversation notice → that conversation (a handed-over message → the new conversation) · a runner notice → the runner hub or the run · a schedule failure → where it was meant to run · backup notices → Settings · the login deadline → Settings › Claude Account · auto-resume and disk notices → the start page.

#### 13.13.1 Web Push Notifications

Browser notifications on this device. Requires HTTPS and a browser with Web Push (Android and desktop browsers). On iOS (16.4+), first add Hammoc to the Home Screen, then subscribe from that app.

- **Subscribe this browser** — asks for notification permission, registers the browser and turns Web Push on
- **Unsubscribe** — removes this browser's subscription
- **Enable Web Push notifications** — master switch for every subscribed device
- **Device count** — how many browsers are subscribed
- **Send Test Push** — available while Web Push is on and this browser is subscribed

#### 13.13.2 Telegram Notifications

**Setup:**
1. Create a bot with [@BotFather](https://t.me/BotFather) and enter its **Bot Token**
2. Get your **Chat ID** from [@userinfobot](https://t.me/userinfobot) and enter it
3. Each field has **Change** and **Delete**; the token is shown masked

**Access URL** — your Hammoc address (e.g. `http://192.168.1.100:3000`, not `localhost`) so Telegram links open in your browser (see Links above).

**Enable Telegram Notifications** — needs both Bot Token and Chat ID.

**Always notify** — sends conversation notices even while you are viewing the conversation or active on another screen. Applies to Web Push too.

**Notification Types** — Permission request, Completion, Error, Backup result (table above). They govern Web Push as well.

**Send Test Notification** — sends a test message, using a token or Chat ID you are still typing if there is one.

**Environment variables** — `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` can supply the token and Chat ID; such a field is marked "(Set by environment variable)" and has no Delete. A value saved here takes priority over the variable. You still tick **Enable Telegram Notifications**.

### 13.14 Claude Account

Shows the Claude Code account that Hammoc is using, plus live subscription usage. Also provides in-app sign-in and multi-account management.

**Active account info:**

- **Account info** — Email, Subscription plan, Provider (e.g., Claude API / Claude.ai), and the timestamp of the last fetch
- **Usage bars** — Progress bars showing consumption of the **5-hour window** and **7-day window** quotas, with color thresholds (green / yellow / red at 50% / 80%) and reset times. Plans with per-model weekly quotas show an additional bar per capped model (e.g., "7-day window (Fable)") — these extra bars appear only here, never in the input-area status dots
- **Extra usage credits** — When the account has usage credits, a credit section (laid out after claude.ai's billing page) appears below the usage bars showing **Spent this month** (as a progress bar when a monthly limit is set), the **Monthly spending limit**, and the **Current balance**. A negative balance (overdraft) is shown in red — it is a valid state, not an error. If extra usage is turned off or exhausted, an amber notice says so
- **Freshness** — A "Last checked" time sits next to the Usage heading. If usage can't be re-checked (lookups throttled, or the figures have aged), the last bars stay on screen dimmed with an amber note that they may be out of date and when the next check is due
- **Rate-limit notice** — If usage lookups get throttled by the API (for example after rapid account switching) and there are no recent usage figures to show, an amber note replaces the bars and states when checks resume automatically
- **Refresh** — Manually fetch the latest account info and usage from the API (spinner shown while refreshing). Toast confirms success or failure. If usage could not be checked right now (for example while lookups are throttled), the bars keep the last recent figures and the toast says they were not re-checked, with when the next check is due
- **Log in again** — Sign in again with the same account to get a fresh login session with a later expiry. The sign-in flow opens right under the header, and the current sign-in stays in place until the new one completes. The chat screen's login-session expiry warning sends you here with this flow already open
- **Sign out** — Log out of the active Claude account
- If no data has been fetched yet, a helper line explains that account info fills in automatically after the first chat or after clicking Refresh

**In-app sign-in:**

Sign in to Claude directly from Hammoc — no terminal needed:

1. Click **"Sign in to Claude"** (shown when no account is linked, or when adding an account)
2. Click **"Open authorization page"** to open the OAuth page in a new browser tab (or use **"Copy link"** to copy the URL)
3. Approve access on the Claude website, then paste the authorization code into the input field
4. Click **"Submit code"** to complete sign-in

If an error occurs, a **"Try again"** button restarts the flow. The same sign-in flow is also available during onboarding (see §1.3). Turning the phone or resizing the window keeps an in-progress sign-in (and a code you were typing); leaving the sign-in screen — Cancel, Back, or another settings area — ends that sign-in. The Codex sign-in behaves the same (§2.27).

Starting a sign-in marks the Claude runtime's first-run setup (its terminal theme picker) as done, so a PC that has never run Claude Code — or one where Claude Code itself was signed out with `/logout` — goes straight to the authorization link. If you later open `claude` in a terminal it skips that setup; change its theme there with `/theme`. If the runtime ever stops on a screen the sign-in cannot get past, the flow ends within about a minute with a message saying so, instead of waiting for the 5-minute timeout.

**Multi-account management:**

Store and switch between multiple Claude accounts without re-authenticating each time:

- **Accounts list** — All stored accounts are shown below the active account info. The active account is highlighted with a green border and checkmark
- **Switch** — Click the **Switch** button on any inactive account to make it the active account. If the session has expired, Hammoc prompts a re-login. Work waiting to auto-resume after a usage limit (§13.24) resumes right after the switch
- **Remove** — Click the trash icon on an inactive account to permanently delete its stored credential (with confirmation dialog). The active account cannot be removed — switch to another account first
- **Add account** — Click **"+ Add account"** at the bottom of the list to sign in to another Claude account using the same OAuth flow. Click **Cancel** to close without adding
- Account changes sync across all open browser tabs in real-time
- **Switch safeguards** — When sessions are open on the current account, **Switch** first asks to confirm (**Switch account?**): idle sessions' engines restart on the new account, and sessions mid-response finish on the previous one. An account whose stored credential cannot be verified shows a **Credential unverified** badge and can't be switched to until you sign in again. If the account actually in use differs from Hammoc's records, an amber banner shows both, with **Match the records to reality**

Codex's sign-in and usage live on their own subpage, **Settings › Account Settings › ChatGPT Account (Codex)** (§2.27).

### 13.15 Hammoc User

Local Hammoc authentication (independent of your Claude Code account):

- **Change password** — Enter your current password, new password, and confirm. Minimum 12 characters. Changing it signs out every other device and session at once (open connections included); you're signed out too and redirected to the login page. A password set under an older, shorter minimum still signs in, but Hammoc shows a banner asking you to change it here.
- **Logout** — Sign out immediately.

### 13.16 System Prompt

Customize Claude's behavior by adding your own instructions on top of Hammoc's maintained base prompt. The editor is split into a read-only **system-managed** area and an editable **additions** area, so you layer your customizations on top instead of replacing the entire prompt:

- **System-managed sections (read-only)** — A collapsible accordion showing the base prompt Hammoc assembles automatically: a common section (Hammoc identity, code-reference conventions, judgment calibration, reference-doc pointers, process handling), an engine-specific section, and a BMad section when the project is a BMad project. Labeled "Auto-assembled — not editable"; expand it to see exactly what is being sent
- **Your additions** — An editable textarea (with **auto-save**) where you append your own instructions. These are added to the base prompt rather than overwriting it. A **"Custom additions in use"** badge appears when the area is non-empty
- **Migration banner** — If you previously customized the prompt in the old single-textarea editor, a one-time notice explains that the prompt was restructured; review your additions, remove anything that now duplicates the managed sections, and dismiss it
- **Character count** — Total characters shown below the editor; hover to see the **system + you** breakdown
- **Restore Default** button — Appears once you have additions; clears your additions back to empty (the managed sections are always present and cannot be removed)
- **Template variables** — Listed below the editor with descriptions (e.g., `{gitBranch}`, `{gitMainBranch}`, `{gitStatus}`); variables are resolved at runtime
- **Preview Full Prompt** — Toggle to see the fully assembled prompt (managed sections plus your additions) with variables resolved for the current project

This editor is the **Claude** system prompt (its label says so) and applies to every Claude session. The managed base focuses Claude on Hammoc-specific features (snippets, script runner, board, BMAD, permission modes, sessions) and points at the manual + internals docs that Hammoc syncs to `~/.hammoc/docs/` on every server boot, so agents always have current docs even when run from a fresh install.

**Codex Instructions (engine-separated)** — Codex sessions get their own Hammoc context through a **separate editor** that sits right below the Claude one in Advanced Settings, with the same grammar (managed-sections accordion, additions textarea with auto-save, template variables, character count, Restore Default, Preview). The managed base is a Codex-vocabulary edition of the identity (feature pointers, manual/internals paths, approval × sandbox terminology instead of permission modes); the additions are stored in a **separate field** from the Claude prompt — editing one never changes the other. A one-way **"Copy from Claude user area"** button copies the Claude additions into the Codex editor as a snapshot when you want to start from the same text; after copying, the two stay independent. Two behaviors worth knowing:

- **Applies to new sessions only** — Codex pins instructions when a thread is created, so changes take effect from your next new Codex session; existing sessions (including ones created before this feature) keep the instructions they were born with, and forks inherit the source session's instructions
- **No connection gate** — the editor works even while Codex is disconnected (instructions are a declaration, applied whenever a new Codex session starts)

### 13.17 Default Engine

**Default Engine** — *which engine new sessions are born on* (Claude or Codex). Two equal cards, alphabetical order. This only sets the **initial selection** for new sessions everywhere an engine is not specified explicitly: the new-session screen's engine picker, and board / dashboard launches while their **Run engine** control is on **Default engine** (§10.9) — including the dashboard loop cards, which write the resolved engine into the runner script when you start them. Precedence is *project override → this global setting → Claude*. Notes:

- The setting is a **preference declaration**, not a live availability check — you can pick Codex even while it is disconnected (a hint appears under the cards). At session-creation time, if the configured engine is unavailable the new-session screen falls back to the available engine and says why in one line under the cards (e.g. "Default engine Codex is not logged in — starting on Claude"). No silent fallback
- Each session's engine is **fixed at creation** — this setting never changes existing sessions
- Explicit choices always win: clicking an engine card, or a Claude/Codex pick in the board or dashboard **Run engine** control
- Scripts you write or save yourself keep the runner's own contract: a bare `api.session()` opens a Claude session whatever this setting says (§17.7). Changing the setting affects loops started afterwards, never an instance already created

> **Claude Transmission Mode has been removed from the interface.** Hammoc used to offer a second engine choice here — SDK or CLI — that decided *how* it talked to Claude. The CLI route existed to draw on a Claude subscription rather than API credits, under a billing policy that has since been reverted. With its reason gone and fork, rewind and summarize only partially working on it, the route is now closed: there is no picker, no per-project override, and no CLI settings group in Advanced Settings. Every Claude session runs on the SDK engine.
>
> If you configured CLI mode before, **nothing was deleted** — your saved choice stays on disk and is simply read as SDK, so a future release that re-opens the route would restore it. A request that somehow still asks for the CLI engine is refused with an explanatory error rather than quietly served by the SDK engine.

### 13.18 Advanced Settings

**Server management** sits at the top of the Advanced tab — development mode: **Rebuild & Restart Server** plus "Enable debug menu on restart"; production mode: version display, update check, and install. Below it the settings are organized into two groups, **Common** and **Claude only**.

**Choosing when a rebuild or update takes effect.** Both buttons first ask how to apply it, because a restart ends whatever the server is running:

- **Apply when work finishes** — queued prompts and script runners wait (runners pause at their next step), and the server restarts once every running turn has ended on its own.
- **Apply safely now** — the same, but Hammoc also asks each running conversation to stop at its next safe point, finish or undo any half-done edit, and summarize where it stopped. It waits at most 10 minutes (a turn deep in a long tool call only reads the request when that call ends); the banner shows the time, and whatever still runs then is cut off as **Restart now** would.
- **Apply immediately** — restart as soon as the build or install is ready, cutting off running turns and runners. Its confirmation says how many conversations and runs are running right now, and names any background work it would cut.

**Background work is always waited for.** A backup or restore, a project move (§5.7), a project archive or restore (§5.9) and a Codex image cleanup (§13.22) run on the server without a conversation. Both **Apply when work finishes** and **Apply safely now** wait until they end — the 10-minute limit of **Apply safely now** does not apply to them, because a cut backup or restore has to run again and a cut move or archive is left half done. Only **Restart now** (or **Apply immediately**) cuts them, and its confirmation names them. A backup cut this way — or by a crash or power loss — starts again by itself when the server is back (§13.23).

While a safe restart is pending, a blue banner at the top of every screen counts the conversations, runners and held queue items it is waiting for, and names the background work it waits for. Expand it to open each conversation; **Stop** ends one turn yourself, **Restart now** stops waiting (a turn still running is cut off and told to continue after the restart; a runner still mid-step stays stopped for you to look at, as any interrupted run does), and **Cancel** releases the queues, resumes the runners and tells any conversation asked to stop that it can carry on. Two kinds of turn are never interrupted with a message: one waiting for your answer (for Codex a message there would count as the answer — reply or press **Stop**), and one driven by a script runner (the runner is paused instead).

After the restart, each conversation that was stopped or cut off gets a message to continue from where it stopped, then its queue runs in the original order, and the paused runners resume.

All three ways prepare before anything restarts, while the running server keeps serving:

- **Update** — the new version is first installed into a staging folder under `~/.hammoc` to prove it installs on this machine, then the folder is removed. If it does not install, nothing stops and the error is shown. The real install still runs after the server exits (a running server's own package folder cannot be replaced), but it now comes from npm's cache, so the gap is short — and if it fails anyway, the server comes back on the old version rather than staying down.
- **Rebuild (development mode)** — the build is made beside the running one, in each package's `dist.next` folder, so the screen keeps working during the build. Only when every package has built are the folders swapped and the server restarted; a failed build leaves the running server and its files untouched and shows the error. For the two safe ways the build starts once the running work has stopped, so it includes the conversations' last edits; a turn that starts during the build makes it wait and build again.

**Common:**
- **System Prompt (Claude)** — Add your own instructions on top of the managed base prompt; applies to every Claude session (see §13.16)
- **Codex Instructions** — The engine-separated counterpart for Codex sessions, with a one-way copy action from the Claude additions; applies from the next new Codex session (see §13.16)
- **Card entrance animation** — Streaming cards fade/slide in one at a time (default on, both engines)

**Claude only:**
- **Max Thinking Tokens** — Limit Claude's extended thinking tokens (1,024–128,000)
- **Max Turns** — Limit conversation turns per query (1–100)
- **Max Budget (USD)** — Set cost limit per query ($0.01–$100)
- **Show Claude's thinking blocks** — Default on; shows collapsed thinking on Opus 4.7+ (off gives a slightly faster first token)
- **Auto-compact when context fills** — Master switch for automatic context compaction (default on). When disabled, manage compaction manually via `/compact` or the usage donut (see §2.10)
- **File checkpointing** — Chat sessions (default on, required for code rewind §2.20)

With `HAMMOC_DEBUG=1` a **Debug / Diagnostics** group also appears (§15).

A value outside these ranges (or a fractional thinking-token or turn count) is not saved: the box returns to its previous value and shows the accepted range. An out-of-range value saved by an earlier version or restored from a backup is ignored — the turn runs as if the box were empty — and the box shows the same range message until you change it.

> **Scope**: these SDK parameters apply to direct chat sends. (They also governed Queue Runner executions until the queue became the Script Runner in Story 55.5 — §9.)

> The **CLI engine settings** group (binary path, screen mirror, generation progress, resume confirm, screen-stall detection) is gone from this tab — those knobs only affected the CLI transmission route, which is now closed (see §13.17). Your saved values are left untouched.

### 13.19 Help

In-app usage guide within the Settings page:

- **Basic chat usage** — How to use the chat interface
- **Slash commands** — Available command reference
- **Permission mode guide** — All five permission modes (Plan, Ask before edits, Edit Automatically, Auto, Bypass) with the default (Auto) marked, and where to change the default (Global Settings > Claude Global Settings, or Project Settings). Codex conversations follow the approval and sandbox policies in Codex Global Settings instead
- **BMad Method v4 Integration** — Quick guide to the BMad v4 workflow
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

With the SDK engine, Hammoc keeps recently used chat sessions "warm" between turns so a follow-up message starts instantly instead of paying an engine cold-start. Two Global settings bound this, and a third decides what retirement does to background work:

- **Resident Engine Limit** — How many sessions stay warm at once: 4 / **8 (default)** / 16 / 32 / 64. Beyond the limit, the least-recently-used session is retired; your next message to it restarts the engine (about 3 seconds) with no loss of history
- **Resident Engine Idle Timeout** — How long a session stays warm **after you leave it** before being retired to free resources: 5 / 10 / **15 (default)** / 30 / 60 minutes. The clock only runs while the session is not open in any browser: a session you are looking at is never retired, however long since its last turn, and the countdown starts when the last viewer navigates away (the same "timeout on hidden" rule Claude Desktop applies to its embedded engine)
- **Keep background processes alive** (on by default) — What retirement does to commands the session launched in the background (`run_in_background`) that are still running. **On**: the engine is retired but the processes keep running; they stay listed in the background-task bar (Hammoc re-checks the OS process table, so a task the resumed engine reports as "stopped" is still shown while its process is demonstrably there) and can still be stopped one by one. Note that a surviving process's output is no longer captured — the engine was the one writing its output file — so long jobs whose output matters should write their own log. To leave them running the engine is ended without its usual exit work, on every platform: its closing records and any `SessionEnd` hooks you configured do not run for that engine. **Off**: retirement kills the whole engine process tree, background commands included — the Claude Desktop behavior

Turns in progress are never affected — retirement only happens between turns.

### 13.22 Codex Defaults

Five Global settings control what a **new Codex session starts with** — its model, reasoning effort, speed, approval policy, and sandbox policy. They live on **Settings › Global Settings › Codex Global Settings**, the counterpart of Claude Global Settings (the two engines are peers):

- **Codex Default Model** — First option **"Codex config default"** (= whatever your `~/.codex` config resolves; nothing is sent), then the live model list from your Codex CLI — the same catalog the in-session model selector shows. If the list can't be fetched, only the config-default option is available with a short notice
- **Codex Default Reasoning Effort** — Options come from the **selected default model's catalog** (each Codex model advertises its own levels, e.g. `low`…`xhigh`); with no default model chosen, the catalog's config-default model supplies them. Changing the default model automatically clears a saved effort the new model doesn't support
- **Codex Default Speed** — First option **"Codex config default"**, then the speed tiers the default model's catalog advertises (e.g. "Fast — 2x speed, increased usage"). Faster tiers use up your usage faster. Changing the default model to one that doesn't offer the saved tier clears it and tells you which tier was dropped
- **Codex Default Approval Policy** — "Hammoc default (auto)", or an explicit `untrusted` / `on-request` / `auto` / `never`. Picking `auto` shows a short note on what the auto-review does; picking `never` shows an amber caution (it skips **all** approvals)
- **Codex Default Sandbox Policy** — "Hammoc default (workspace-write)", or `read-only` / `workspace-write` / `danger-full-access`. Picking `danger-full-access` asks for confirmation first and shows a red caution (it removes the filesystem sandbox for new Codex sessions by default)

**Codex Concurrent Sub-agents** — a sixth select below the five defaults: the most sub-agents one Codex session may run at the same time (the orchestrating agent is not counted). First option **"Codex config default"** (Hammoc passes nothing, so `~/.codex/config.toml` or Codex's own default applies), then `1`–`16`. Unlike the five defaults this is not a starting value — Hammoc hands it to Codex on **every** turn, so it also covers resumed and forked sessions, MCP-spawned sessions, scheduled prompts and script-runner turns. It takes priority over `agents.max_concurrent_threads_per_session` in your Codex config for Hammoc's sessions only; Codex used directly from a terminal is unaffected. Project Settings has a matching "Codex Sub-agents Override"; "Reset to Global Defaults" clears it too. Note that Codex counts a sub-agent against this limit until it is unloaded from memory, not until it finishes: a finished sub-agent that still holds an unread `send_message` is never unloaded automatically (observed on codex-cli 0.159.3–0.160.0, and V2 multi-agent exposes no close tool), so it keeps its slot. Wave-style orchestration that spawns N cold agents per wave should therefore set this to at least 2×N, and orchestrators should send follow-ups only through turn-starting tools (`followup_task`), never as queue-only messages to an agent that is about to finish

**Codex Questions** — how Codex asks you something. **Wait for the answer (default)**: the turn stops at the question until you answer, like a Claude question. **Ask and keep working**: Codex leaves the question pinned at the bottom of the conversation and carries on; your answer reaches it as your next message (§2.27). Like the sub-agent limit it applies to every Codex turn; a conversation started after the change follows it fully, while one started before may still ask either way. Waiting for the answer uses a Codex feature still under development upstream — Hammoc turns it on only for its own sessions (Codex used from a terminal is unaffected), and **Ask and keep working** turns it off again

**How the chain resolves** — for each axis independently: an explicit in-session pick > the project override (§5.3) > this global setting > the built-in floor (`auto` × `workspace-write` for the policies; "config default" for model/effort/speed). With nothing configured, a new Codex session starts at `auto` × `workspace-write`.

**Where it applies**:
- **New chat sessions** — the engine selector's Codex accessory row (model selector, effort, speed, policy buttons) starts on the chain values. Anything you change in-session stays session-only (never written back to settings), and a control you've already touched is never overwritten by the chain
- **Reopening a born Codex session** — the model, effort and speed restore from the session's own record (what its last message was sent with — an axis sent at "Default" reopens at "Default"), while the two policy axes re-seed from the chain (they are not per-session recorded)
- **MCP-spawned Codex sessions, scheduled prompts and script-runner turns** — carry the chain values the same way, with two bounds: a script run's approval and sandbox policies come from its run level (§17.4), and a prompt a tool chained or scheduled is narrowed to the permission of the conversation that left it (§12.21)

**Per-project overrides** — Project Settings (§5.3) has a matching five-select cluster ("Codex Model / Reasoning Effort / Speed / Approval Policy / Sandbox Policy Override"), each defaulting to "Use Global default (current: …)". There is deliberately no "force config default" project option — clear the global instead. "Reset to Global Defaults" clears all five along with the other overrides

**When an engine isn't connected** — the disconnected engine's defaults group (Codex's five selects, or Claude's Default Model / Thinking Effort) is replaced by a connect notice linking to the Account tab. Saved values are kept and the controls return when the engine reconnects. The rule is symmetric — neither engine is assumed always-available

**Image cleanup** — the last card on this page frees disk space taken by pictures inside finished Codex conversation records. Codex writes every picture a tool returns (a screenshot, an image it read) into the record as text, and a generated picture a second time next to its PNG file; a long conversation can grow to several GB this way, and Codex has no setting that stores them differently. After a context compaction, Codex itself never sends the pictures from before it again, so cleanup removes exactly those:

- **Pictures tools returned before the conversation's last compaction** are removed. The transcript shows a short "picture removed" note in their place, and Hammoc's own copy of each removed picture is deleted too
- **Generated pictures** lose only the copy inside the record; the PNG file stays, and the transcript shows the picture from that file
- **Pictures after the last compaction** — the ones the conversation can still use — stay untouched, so the conversation can be continued as before

Choose which conversations to look at (**unused for more than 1 / 7 / 30 days**) and press **Check**: the card shows how many conversations and how much space are candidates, which were skipped and why (recently used, answering right now, or referenced by position from a forked conversation), and when your last backup was — with an amber warning when there has never been one, since removed pictures cannot be brought back on this PC (§13.23 keeps them in earlier snapshots). **Start cleanup** asks for confirmation, then runs on the server, so you can close the page; progress and a final breakdown (records, Hammoc's picture copies, Codex history index) appear on the card. **Stop** finishes the conversation being cleaned and stops there. It cannot start while a backup or restore runs.

Each record is rewritten into a new file first and swapped in only if it did not change meanwhile; Codex's history index entries for that conversation are cleared in the same step so Codex rebuilds them from the new file the next time the conversation is opened, and the index file is shrunk at the end (while a Codex conversation is answering, that step waits for a later run, and the result says so; the server stays responsive throughout). Compressed records (`.jsonl.zst`) are cleaned and stay compressed. The record keeps its original modification time, so session lists keep their order. AI tools: `hammoc_codex_image_cleanup_preview`, `hammoc_codex_image_cleanup` (confirm with the candidate count) and `hammoc_codex_image_cleanup_cancel` (§12.21, Settings bundle)

### 13.23 Session Backup

Backs up your session history — Claude transcripts, Codex rollouts, and Hammoc's own per-project records — to a destination **you** control, using [restic](https://restic.net). Hammoc looks for restic in a fixed order: a manually entered path, its own managed copy at `~/.hammoc/bin`, then your PATH.

**Let AI set it up.** Not sure what any of the steps below mean? Press **Let Hami set up backup** (with your assistant's name, §5.8) at the top of Settings › Backup. Backup belongs to this PC rather than to a project, so the button opens a new conversation with the assistant — in its own settings for engine, model and permission (with the assistant turned off, the button stays disabled and points to Global Settings) — and the AI takes over: it asks a few plain questions — do you have a Google account, a NAS, a cloud storage account, an external drive? — recommends a destination, then installs what is needed, saves the destination, checks the connection, turns backup on with a schedule (daily recommended) and starts the first backup once you agree. With SFTP it shows you the server's fingerprint and saves only after you confirm it. Each step that changes your backup settings goes through the conversation's normal approval (the assistant's permission setting, §5.8). The same button checks or changes an existing setup. Reconnecting to an earlier backup and restoring stay in the sections below. If you don't know how your NAS can be reached, the AI can — with your permission, and only at the address you give it — try the common ports (SFTP 22, FTP 21, WebDAV 5005/5006/443) to see which is open.

**Your passwords never go through the AI.** When a password or key is needed, a card appears above the chat input: type the NAS password or the S3 key pair there and it is saved straight to Hammoc's settings and the connection is checked (for Google Drive, the card is where you sign in to Google and choose the folder); for the repository password, the card shows it (with the machine ID and repository path) for you to store, and you confirm on the card. The conversation only receives a fixed "done" or "skipped" message. Don't paste a password into the chat — the AI will not use it and will suggest changing it. One honest limit: for unattended backups the credentials must live on this PC (`~/.hammoc/backup-credentials.json`), and an AI working on this PC can read files with your permissions — the card keeps secrets out of the *conversation* (the model provider, the session history and its backups), not off this machine. They stay there until you **Disconnect** the destination (below) — switching backup off keeps them.

**Setup, in the order the screen enforces it:**

1. **Get restic** (0.14.0 or newer). Press **Install automatically** and Hammoc downloads the official restic release — pinned to a version it has verified, integrity-checked against the published checksum — into its own folder, with no package manager involved. Prefer installing yourself? The platform command and a Rescan button are right there too, and if restic lives somewhere unusual you can enter the path manually. (The same button appears as the one-click fix when an installed restic is older than the supported minimum.)
2. **Choose a destination.** Four kinds, each described on the screen so you can pick by meaning rather than by format name:
   - **This PC's folder** — a folder on this PC, an external drive, or a mapped network drive. Simplest, but if this PC is lost, a backup on its own disk goes with it.
   - **NAS / network storage** — a NAS or server on your network, reached over **FTP, SFTP or WebDAV**. You enter the address, an account that can write to it, and the folder to use; every field shows an example. The first time you choose this kind, Hammoc offers to install a small **network storage connector** (rclone) with one click — the same verified download as restic, into the same folder — and nothing else needs setting up. SFTP is the safest choice when your NAS offers it; FTP sends the account password unencrypted (the screen says so), though the backup contents themselves are always encrypted before they leave this PC. **With SFTP, the first save asks you to confirm the server**: Hammoc reads the server's fingerprint (`SHA256:…`) and shows it — if your NAS admin screen shows one under its SSH/SFTP settings, check they match; on a network you trust you can simply confirm. From then on only that server is trusted: if a different one ever answers at the same address, Hammoc refuses to connect (so your NAS password is never sent to it) and tells you why. If you replaced or reinstalled the NAS, save the destination again — the screen shows the new fingerprint as a warning, and confirming it trusts the new server. SMB (Windows file sharing) is not offered directly — map the share as a network drive and use *This PC's folder* instead.
   - **Google Drive** — a folder in your own Google Drive. Press **Sign in with Google**: the screen shows a short code and the address `google.com/device`; open it on this device or any other (your phone works), sign in and enter the code — the screen moves on by itself. Then pick a backup folder Hammoc created earlier or create a new one (default *Hammoc Backup*, at the top of My Drive). Hammoc asks Google only for access to the files it creates itself, so it never sees the rest of your Drive — which also means a folder you made yourself in Drive cannot be picked. The folder is remembered by its ID, so moving or renaming it in Drive later is fine. Google Drive uses the same one-click connector as a NAS. If Google ever stops accepting the sign-in (you removed Hammoc's access in your Google account, or it expired), the connection check says to **sign in to Google again** — press the sign-in button and save. If your Hammoc version cannot connect Google Drive yet, the option says so.
   - **Cloud storage (S3 compatible)** — object storage from a provider such as Backblaze B2, Cloudflare R2, Wasabi or AWS S3. You sign up, create a bucket and issue an access key pair there; each field on the screen says where its value comes from.

   Saving verifies the round-trip immediately, and a failure is named — wrong password, unreachable address, missing bucket — rather than reported as "unknown". The first verification creates the repository; once Hammoc has seen a repository at a destination, it never creates a new one there. If it later finds the repository missing — an external drive that is unplugged leaves its empty mount point behind — the check fails with **check that the disk or network share is connected**, so backups never quietly start over on the wrong disk.
3. **Store the repository password.** Hammoc generates one and shows it **once**. Save it somewhere you control, then tick the confirmation. Backup cannot be switched on until you do — and this is not a formality: *if you lose this password, every backup becomes permanently unreadable.* Nobody, including Hammoc, can recover it.
4. **Turn backup on**, then press **Back up now**.

**Disconnecting.** **Disconnect** (next to the destination's Save button, shown once a destination is set) undoes a setup: after a confirmation it removes the destination and every password and key this PC stored for it, switches backup off (the schedule stops), and gives this PC a new machine ID — the next setup starts as on a PC connecting for the first time. The repository and its snapshots at the destination are **not** deleted. To use them again later, reconnect with the repository password and the *old* machine ID you stored (see **Reconnecting** below); the confirmation shows the machine ID being disconnected. Saving a destination of another kind also removes the keys only the old kind used (moving from cloud storage to a folder removes the S3 key pair; from a NAS to cloud storage, the NAS password; from Google Drive to anything else, the Google sign-in).

**Use an append-only credential (cloud storage).** Issue a key without delete permission (on Backblaze B2, an application key with `deleteFiles` excluded). Hammoc never runs a restic command that removes data — no `forget`, no `prune`, no `unlock` — and an append-only key makes that guarantee hold even if something else reaches the bucket.

**A folder, a NAS or Google Drive has no such protection, and the screen says so.** Hammoc itself still never deletes backup data, but a folder, a NAS account or a Google Drive cannot be given a key without delete permission, so anything else that reaches that location — including malware on this PC — could remove backups. If that matters to you, cloud storage with an append-only key is the stronger choice. (One more NAS note: FTP and WebDAV have no server identity check of this kind, so on an untrusted network prefer SFTP — or WebDAV over `https://`; the backup contents stay encrypted regardless.)

#### What is backed up

- `~/.claude/projects` — Claude session transcripts (under `$CLAUDE_CONFIG_DIR` instead when the server was started with it)
- `~/.codex/sessions` — Codex rollouts (under `$CODEX_HOME` instead when set)
- `~/.hammoc` — global settings (including the G2 accessory settings, without its keys — §13.29), snippets, methodology archive, observability records, the representative's residence (its note, role instructions and settings — §5.8), the accepted protected values of each project (`guarded/` — §5.3), and archived projects (`project-archives/` — §5.9). Restoring a snapshot in place brings the project files and their accepted values back together, so they match; restoring only a project's files shows any value that differs from the current accepted one as **Changed outside Hammoc** for you to apply or discard — a restore never accepts a protected value on its own
- `<project>/.hammoc` for each registered project — project settings, session names, pins, prompt history, snippets, attachments
- `~/.claude/file-history` — **optional, off by default.** It is the largest directory, and its contents are earlier revisions of files your git history already keeps.

#### What is *not* backed up — and why you should expect it

- **Credentials, always.** Ten files never leave your machine: `~/.claude/.credentials.json`, `~/.codex/auth.json`, and `~/.hammoc/{accounts.json, config.json, key.pem, cert.pem, vapid-keys.json, push-subscriptions.json, backup-credentials.json, g2-credentials.json}`. (After a restore on another machine, re-enter the G2 Soniox key and pair the glasses again — §13.29.) This is not a setting and cannot be turned off. The reasoning is asymmetric: a lost credential is re-issued in a minute, a leaked one cannot be un-leaked.
- **Scheduled prompts and script-runner state.** The reservation list (`~/.hammoc/prompt-schedule.json`) and the script runner's instance records (`~/.hammoc/script-runner/`) run work on this machine's clock, so restoring them could send a one-time prompt that already went out a second time, or bring a finished runner back as running. They are never backed up: after a restore or a move to another machine, recreate your reservations, and earlier runner instances are not listed.
- **Your Telegram bot token.** `preferences.json` is worth restoring but holds that token in plain text, so Hammoc uploads a **copy with the token removed**. After a restore, re-enter it. An in-place restore brings the rest of your preferences back from the snapshot but leaves your notification settings (Telegram and web push) at their current values, so alerts keep reaching you.
- **Anything Hammoc does not recognise.** Backup classifies the top-level entries of the two config directories. An entry that matches nothing — say, a file left behind by an older version — is **left out of that round and reported to you**, with "Back up" / "Ignore" buttons. Unknown things are never uploaded on a guess: settings can be recreated, a leaked secret cannot be recalled. Once you decide, the next round follows your decision.
- **sqlite databases under `~/.codex/sessions`.** Copying a live database mid-write produces a corrupt file, which is worse than a missing one because it looks restorable. (Today this excludes nothing — Codex keeps only `.jsonl` rollouts there.)
- **Conversation caches.** The `history-cache` folder in each project's folder under `~/.claude/projects/` — Hammoc's copy of a large Claude conversation it already read (§2.2) and its parse cache of Codex conversations — is rebuilt from the conversation records it comes from, which are backed up. A restored cache would never be read, so leaving it out only saves space and upload time. A folder of the same name anywhere else is backed up as usual.

#### Running one

The first backup uploads everything — expect several GB and possibly tens of minutes — and Hammoc warns you before starting. Later rounds are incremental: only what changed is uploaded.

The backup runs **on the server**, so you can close the browser and it keeps going. Progress (percentage, files, bytes, current file) is pushed to every open browser, so two devices watching the same backup see the same numbers. **Cancel** stops it — no snapshot is created. restic records what it has uploaded about every 10 minutes, so the next backup reuses everything but the last few minutes and carries on from there rather than starting over (measured on restic 0.19.1). A backup cut by a server restart, a crash or a power loss starts again by itself when the server is back, so a long first backup resumes without you pressing anything; one you cancelled does not.

Results arrive as a Telegram/push notification if you have those configured (Settings › Notifications › "Backup result"). Three outcomes:

- **Complete** — snapshot written.
- **Partially complete** — the snapshot was written, but some source files could not be read. It is restorable; the screen says how many files were skipped.
- **Failed** — the screen names the cause and says whether retrying can help.

**If the repository is locked**, an interrupted operation left a lock file behind. Hammoc will not remove it — deleting is exactly what the append-only guarantee forbids — so release it at the destination yourself, then run again.

#### Scheduling

Pick a cadence in Settings › Backup › Schedule — every 6 hours, every 12 hours, daily, or weekly. **"Manual only" is the off switch**; there is no separate schedule toggle. Once set, backups run by themselves: the screen shows the last successful backup, the next scheduled run, and — if the last firing was skipped — why.

Three things worth knowing:

- **The schedule needs one manual first backup.** The initial upload is several GB, so the scheduler never starts it on your behalf. Until you press **Back up now** once, the schedule skips and the screen tells you to run that first backup. From then on it takes over.
- **When Hammoc is off, backups stop.** The scheduler lives inside the Hammoc server — it is not registered with your OS (no Task Scheduler, launchd, or cron; that is out of scope). When the server starts again, one missed cycle is caught up immediately — one, not a backlog, because "due" means "a cycle has passed since the last successful backup".
- **Scheduled rounds are quiet on purpose.** A success notification four times a day is noise, so scheduled rounds do not send per-round results (manual rounds still do). Instead, if backups fail **3 times in a row**, you get one "backup keeps failing" notification — and one "backup recovered" when it succeeds again. A scheduled run that cannot start because backup is no longer ready (for example, a connection check failed and cleared the verification) counts as a failure too, so a schedule that has stopped working never stays silent. If the connection check then succeeds — say, once you have typed the NAS password or S3 keys into the storage-credentials card — the schedule does not wait out a whole cycle: the next check (within a minute) tries again. The failure it counted stays. A manual success also resets the cycle: if you just backed up by hand, the next scheduled run counts from there.

#### Mass-loss detection

Every backup round doubles as a tripwire. Right after a round writes its snapshot (partial rounds included — a snapshot was still written), Hammoc compares it against the previous snapshot from this machine and checks whether an unusual number of records vanished in that one interval. There is no separate scan or poller — the comparison is the same diff the Browse screen uses.

**What counts as unusual.** Session tools routinely delete old transcripts, so a raw count alone would cry wolf daily. An alert fires only when the removal is large *both* in absolute count and as a share of the previous snapshot — and even then it is suppressed when every dateable removed file was already past the routine-cleanup age (that is what normal cleanup looks like). Truly extreme removals alert regardless. Paths you took out of the backup yourself — switching file history off, marking an entry **Ignore**, removing a project from Hammoc — are not counted while they still exist on disk. Moving a project to a new folder is not recognised and may still alert; **Known deletion** dismisses it. The default thresholds (500 files / 10% / 5,000 extreme / 30-day cleanup age) can be overridden per-field via `lossThresholds` in `~/.hammoc/backup.json` — a file-only advanced setting with no screen.

**When it fires**, you get:

- a Telegram/push notification (same "Backup result" toggle — this alert is the reason the backup feature exists, so it has no separate switch) saying how many files disappeared and between which two snapshot times, with a pointer to the restore screen. Individual file paths are never in the message;
- a **red banner** on the home screen and in Settings › Backup, showing the count, the interval, a "Go to restore" link, and a **"Known deletion"** button.

If the deletion was yours on purpose, press **Known deletion** — the banner disappears everywhere (the confirmation is stored server-side, so every browser agrees) and the same interval never alerts again. The record survives a server restart; an unacknowledged banner stays until you act on it. Only the latest alert is kept: a new incident replaces an old one, whose details remain viewable by comparing the same two snapshots on the Browse screen.

**When the check itself cannot run** — the snapshot list or the comparison failed after a backup (an unreachable destination, a comparison that hit its time limit) — that interval was never checked, so Hammoc says so: an amber **"Mass-loss check did not run"** banner appears in the same places, and you get one notification (same toggle) for the stretch. Compare snapshots on the Browse screen to check that period yourself. A later backup's check only looks at its own interval, not the one that was missed, so the banner stays until you press **Dismiss** on it; if the check fails again after one that ran, you are notified again.

#### Browsing and restoring

Settings › Backup › **Browse & restore** lists every snapshot in the repository — when it was taken, its size, and what it covered. The list is read-only: there is no delete button anywhere, by design.

- **Compare two points.** Each snapshot has a "Compare with previous" button, and any two snapshots can be compared — you see how many files were added, removed, and changed in between, with a capped excerpt of the paths. The counts always cover everything even when the list is truncated.
- **Restore a point in time.** Pick a snapshot, then choose:
  - **Restore in place** — puts the snapshot's files back at their original locations. This is a *merge*, not a rollback: files created after the snapshot are kept, and only files the snapshot contains are written. The server requires an explicit overwrite confirmation, refuses to start while any session is running, shuts down idle resident engines first, and blocks new chat turns for the duration — a restore must never race a live conversation over the same files.
  - **Extract to a folder** — unpacks into an empty or new folder, mirroring the original drive/path layout, without touching anything live.
  - Either way you can restore only *some* of the snapshot's targets (e.g. a single project's records) via the selection list.
- **Cancelling mid-restore** leaves a mixed state: files already written stay, the rest are untouched. Re-running the same restore resumes past what is done — re-running is the recommendation, and the screen says so.
- **Backup's own settings are restored only in part.** An in-place restore brings back your choices about what is backed up — file history on/off, the Back up / Ignore decisions, the schedule's cadence and the detection thresholds. This machine's own state stays as it is now: the destination, its verification, whether backup is switched on, the manual restic path, the last-success and failure counts, and any mass-loss alert. A snapshot from before you moved the repository never points backups back at the old location.

**After an in-place restore**, the completion checklist tells you what is empty and what survived. Credentials are never in the backup, so after a disaster-recovery restore expect to: log in to Claude again (one login restores both the account store and the engine credential), log in to Codex again (a separate login), reset the Hammoc login password, set up Telegram again (bot token, Chat ID and switches — the notification settings are this machine's, so a new machine starts without them), re-provide `key.pem`/`cert.pem` (until then the server silently serves HTTP), and re-subscribe web push — the browser still *shows* "subscribed" while pushes are silently broken, which is why the checklist calls it out. Items whose live files survived are marked "kept" — those are your current values, not the snapshot's, and need no action.

**Same machine only.** Snapshots from a different machine are marked and cannot be restored here: Hammoc's project identifiers encode absolute paths and session IDs would collide. Moving history between machines is a migration procedure, not a restore, and is not part of this feature.

**Reconnecting after losing this machine's settings** (the scenario backups exist for): if `~/.hammoc` is gone, Hammoc no longer knows your repository's machine ID or password — and saving a *new* destination would mint a new password and a new machine ID, leaving the old repository sitting there under a name nothing points at. Two things guard that path:

- **Saving a destination that already holds repositories does not go through silently.** If Hammoc finds repository folders under `<destination>/hammoc/` that are not this machine's, it saves *nothing* and shows you the folder names first, with a choice: reconnect to one of them, or confirm you really did mean a new repository. (This check needs a directory listing, so it applies to local destinations; for S3 or a NAS, check the bucket console or the NAS's file browser yourself before saving.)
- **"Reconnect to an existing repository" is always available** in Settings › Backup — including after you have already configured and verified a destination. If you re-entered a destination before realising the old repository was the one you wanted, the way back is still on screen.

To reconnect:

1. Enter the destination. For a local folder, Hammoc lists the machine-ID folders it finds under `<destination>/hammoc/`; for S3, a NAS or Google Drive, open the bucket console, the NAS's file browser or the Drive website, look under the `hammoc/` folder, and copy the folder name (for Google Drive, sign in to Google and pick the same folder first).
2. Enter the repository password you stored.
3. Hammoc verifies it can open the repository **and** that its snapshots were made from this machine's home directory. Only then does it adopt the machine ID and save the credentials. If the snapshots point at a different home, reconnecting is refused — that is a migration, not a reconnect.

This is why the password-reveal screen shows the password **together with the machine ID and repository path**: store all three, and a reconnect needs nothing else. The same steps bring back a repository you **disconnected** on purpose: enter its destination, the old machine ID and the stored password (for a local folder, saving the same folder again also offers the old repository).

#### Repository size and manual cleanup

Settings › Backup › **Repository size** shows how big the repository actually is — the measured on-disk occupancy after deduplication and compression, not the sum of snapshot sizes. Hammoc measures automatically right after each backup round writes its snapshot, and you can press **Measure now** at any time. Measurements are kept as a history (about two months' worth), and once there are at least two points the screen shows an approximate **growth per month**.

**No cleanup is the default, and that is deliberate.** Session records compress heavily and deduplicate across snapshots — at a typical workload the repository grows roughly 15 GB a year, and keeping history is the whole point of a backup. If your destination has a hard limit, you can set a **guidance threshold (GB)**: when the measured size passes it, a card appears in Settings › Backup. The card is words only — nothing is deleted, scheduled, or executed on your behalf.

**Hammoc never deletes anything from the repository — it cannot.** No delete-capable restic command (`forget`, `prune`, `unlock`) exists in Hammoc's wrapper, nothing in its API deletes repository data (**Disconnect** removes only this PC's settings and stored keys), and the credentials you configured are recommended to be append-only. This is the feature's ransomware resistance: malware (or a bug) that fully controls your Hammoc machine still cannot destroy the backup history, because the machine simply holds no deletion capability. The flip side is that cleanup is **your** job, done with credentials that *do* have delete permission. The screen's **Show manual procedure** button gives you copy-ready commands, prefilled with your repository path:

1. **Point a shell at the repository** — `RESTIC_REPOSITORY` is prefilled; paste your repository password over the `<password>` placeholder (re-reveal it with the password button; it is never embedded in the procedure text). For S3, also set a **delete-capable** key pair — not the append-only keys Hammoc stores. For a NAS, the procedure prefills the connector's connection variables (`RCLONE_CONFIG_HAMMOCNAS_*`) with your address and user name; paste the output of `rclone obscure <your NAS password>` over the password placeholder. The NAS lines also put the connector's folder (`~/.hammoc/bin`) first on your PATH and point `RCLONE_CONFIG` at an empty config, exactly as Hammoc does on every NAS call — so the pasted commands find the connector and never mix in a remote from your personal `rclone.conf`. For Google Drive, Hammoc's own sign-in cannot be reused outside Hammoc, so the procedure points rclone at the same folder (by its ID) with rclone's own login: run `rclone authorize drive`, sign in in the browser, and paste the printed token over the placeholder. That login gives rclone access to your whole Drive — remove it under your Google account's third-party access when you are done.
2. **Trim history**: `restic forget --keep-within 90d` marks snapshot records older than the window for removal (adjust `90d` as you like), then `restic prune` rewrites the repository and actually frees the space.

**Releasing a stuck lock.** If a backup or check is interrupted at the wrong moment it can leave a *stale lock* behind, and on an append-only destination that lock never clears by itself — restic implements unlocking as deleting the lock file, which append-only credentials cannot do (measured, not assumed). Backups then fail with "repository is locked" until you act. Two ways out, both in the manual procedure:

- run `restic unlock` in a shell prepared as above, with delete-capable credentials, or
- delete the files under `locks/` at the destination directly (for a local folder, the prefilled delete command; for S3, in your bucket's console under `<repository>/locks/`; for a NAS, in its file browser; for Google Drive, in the Drive website).

Meanwhile Hammoc's snapshot list, comparisons, and size measurements keep working even under a stale lock — they read without ever taking a lock.

### 13.24 Prompt Schedules

Settings › **Schedules** lets you book a prompt to run later — tonight at 3 AM, every Monday at 9, or every 4 hours — without you being at the keyboard. A reservation names a prompt, a target (an existing session, or a fresh session in a project), a repeat rule (one-time, daily, weekly, or every-N-hours), and optionally a permission mode. When the fire time arrives, the prompt runs through the exact same machinery your own typing would use: an existing session gets it as a chained turn (behind whatever is already running — never interleaved), a new-session target spawns a session, and the turn obeys the permission mode in force *at fire time* — if you narrowed a project to Plan after booking, a broader reservation is blocked, not widened. For an existing conversation that mode is the one your next message there would get: its remembered mode (§13.4), or — in a Hami conversation, whose run settings come from Hami's settings — Hami's permission (§5.8). A Codex conversation is read by its own approval and sandbox policies, on the same scale as while it answers (§12.21) — not by the project's Claude permission; a fresh session in a project whose engine is Codex, by the project's Codex defaults. If the target session is a conversation a script run is working in, the prompt counts as a message sent into it: the run stops after its current step and waits for you to resume it (§17.4) — except the usage-limit auto-resume of your own turn, which just follows that step.

**The list is the whole control surface.** Every active reservation shows its prompt, target, **next fire time**, repeat rule, and an **origin badge** — who booked it: you, an AI session via an MCP tool (`hammoc_schedule_create/list/cancel` — shown as "AI (MCP)" for Claude and Codex sessions alike; a session can book its own follow-ups, within your session's permission gate — on another project's existing conversation only after you allow it on a confirmation card, §12.21), or the automatic limit-recovery trigger below (amber, the loudest on purpose). Any reservation can be cancelled from here regardless of who created it. At most **20 reservations** can be active at once.

**Times are server-local.** The panel header names the server's timezone, and every fire time is shown in it. The booking dialog names it too, right under its time input — also when you open it from a conversation's header — so the time you type is read in the server's timezone, not your device's. Until the dialog has the server's timezone it does not book a one-time reservation: it waits for it, and if it cannot get it, it says so with a **Retry** button. If you are reading from a phone in another timezone, the label is the truth — not your wall clock.

**Auto-resume after a usage limit — off by default.** The toggle in this panel arms one specific behavior: when a Claude turn (or a runner instance — not a project question another conversation's AI asked, whose error goes back to that AI) dies on a usage limit, Hammoc books a one-shot reservation a few minutes past the limit's reset time and resumes the work. Understand what turning it on means: **budget consumption resumes right after the reset, with no action from you** — that is the feature, stated plainly, and it is why the default is OFF. When it does book, the limit error card in chat shows "auto-resume scheduled at …" with a cancel button; when the reset time cannot be determined, it books *nothing* and the card says so — guessing a fire time is structurally impossible. Every auto-booked reservation is also visible (and cancellable) in this panel with the amber badge. A runner instance's booking also shows on the runner screens (§17.3); stopping that run, or its finishing or being deleted, ends the booking at once (nothing is left to resume). When the reservation fires but cannot resume a run because a message sent into its conversation stopped it (§17.4), or resumes it but leaves such a subtask stopped, you get an **Auto-resume skipped** notice naming the run (or subtasks) and why — on the same switch as the other limit notices. Usage limits belong to an account, so **switching to another Claude account (§13.14) fires every pending auto-resume reservation right away** instead of waiting for the previous account's reset; if the new account is limited too, the resumed work stops on that limit and a fresh reservation is booked for its reset.

**Auto-retry after a transient server error — its own toggle, also off by default.** A turn killed by a temporary server-side error (the 529 "Overloaded" family) is a different consent than a usage limit — the outage is Anthropic's, not your budget's — so it gets a separate switch. When ON, such a turn books a flat **now + 5 minutes** retry on the same reservation ledger (same visibility, same amber badge, same cancel button); a transient error has no knowable heal instant the way a limit reset does, so a fixed short delay is the honest booking. An optional **retry limit** caps *consecutive* retries per target — any successfully completed turn resets the count (for a script run, only the run's completion does), and a cap hit is reported on the error card instead of booking silently forever. Claude turns only — in chat sessions and in script runs alike; a Codex turn is never auto-retried.

**When Hammoc is off, reservations do not fire.** The scheduler lives inside the Hammoc server — nothing is registered with your OS. A fire time missed while the server was down is caught up once at the next start if it is less than 2 hours stale; older one-time reservations expire unfired, and recurring ones simply wait for their next cycle (never a backlog burst).

**Deleting a project or a conversation cancels its reservations.** Deleting a project (unregister only or with its files) cancels every reservation of that project; deleting a conversation cancels the reservations into it — quietly, since you removed the target yourself. A reservation runs only in the project it was booked for: if its project or conversation is gone by fire time some other way, the reservation ends there, recurring ones included, and you are told once.

### 13.25 Prompt Chain Max Items

Control how many prompts can wait in the prompt chain (§2.9):

- **Number input** (Settings › Global Settings) — default 50, accepted range 1–500. Leave empty to return to the default
- The server clamps out-of-range or invalid values back into the range, so a hand-edited preferences file can never disable the limit
- The same limit applies to every path that adds chain items: typing while streaming, `%snippet` expansion, and the `hammoc_chain_push` MCP tool
- Note: chain items are held in server memory only — a larger chain means more queued prompts are lost if the server restarts. For long or restart-sensitive batches, prefer a Script Runner instance (§17), which records its progress on disk and can resume

### 13.26 Script Runner

Settings › **Script Runner** collects the runner's behavior choices — trade-offs that come with a sensible default you can change.

**When you start a new run from a conversation the runner uses.** Something you ask for there may be launched as a new script run — say, an image-generation script (§17.4). This choice decides where that run belongs:

- **As part of that run** (default) — it becomes a subtask of the run that uses the conversation: **Work & conversations** shows it under that conversation, stopping the run stops it too, it shares the run's call limit, and the run does not finish until it has.
- **As a separate run** — it starts as an independent run, as if you had asked from an ordinary conversation: it keeps going if you stop the runner, and it has its own limit.

A run the runner starts on its own, in its own turn, is always part of it whatever this says. The setting is read each time a run is started.

### 13.27 Disk Space Warnings

On **Settings › Global Settings**, **Disk space warnings** sets when Hammoc warns about free space. Hammoc checks the drives holding conversation records and the projects you work in every 30 seconds:

- **Warning threshold** (default 2 GB) — below it, a warning appears at the top of the screen and your notifications (web push, Telegram) tell you too (§13.13)
- **Stop threshold** (default 0.5 GB) — below it, script runs start no new work and wait until space frees up, since a full disk drops conversation records
- Enter 0 to turn a threshold off. On a drive too small for a threshold, that drive uses a lower one

### 13.28 Opening Past Security Blocks

Some things Hammoc blocks for safety: an HTML preview reaching beyond its isolation (§6.3), a network share link (§2.3) and an external image in a chat or document (§2.3). **Open past security blocks after a warning**, on **Settings › Global Settings** (below **Large file size**), decides what happens there:

- **On** (default) — what is risky stays blocked, but a warning appears where it happens, explains the risk, and lets you open **that one item** (**Open anyway (I understand the risk)**). There is no "don't ask again": the next item warns again. Sensitive places — SSH/GPG keys, AI and cloud sign-ins, Hammoc's own data — stay blocked even at the HTML preview's looser levels, and only their own level in the warning opens them
- **Off** — strict mode: blocked with no warning and no way past it. Turning it off also withdraws what was already opened (network share permissions, loosened previews)

The server checks this setting itself before opening anything, so the warning cannot be skipped from the screen. AI tools cannot change it — the Hammoc MCP settings tools (§12.21) leave it out, so an agent cannot lower the protection on its own.

### 13.29 Accessories — G2 Glasses

**Settings › Accessories › G2** connects Even Realities G2 smart glasses to this Hammoc, so you can follow and drive your work from the glasses: Hami's summary and your projects, a project's dashboard and conversations, reading a conversation, speaking a new message or an interjection, answering approval and question cards, Hami's notifications, and starting a dashboard step or loop. Nothing else needs to run beside Hammoc — no separate program, configuration file or password.

**How it connects** — The glasses' Hammoc plugin (in the Even app on your phone) and Hammoc meet through a relay server (`wss://relay.hammoc.dev` by default). Both sides connect out to it, so Hammoc does not need to be reachable from the internet. Messages are end-to-end encrypted with a key handed over by the pairing QR, so the relay cannot read them. Voice does not pass through the relay: the phone sends it straight to Soniox, a speech-recognition service, using your own Soniox API key.

**Setting it up**

1. **Use G2 glasses** — Turn it on. While off, nothing connects to the relay. **Relay connection** shows **Off**, **Connecting…**, **Connected** (with how many glasses are connected) or **Disconnected** (with the last error)
2. **Soniox API key** — Paste your key from the Soniox console (the **Get a key in the Soniox console** link opens `https://console.soniox.com`) and press **Verify and save**. Hammoc tries the key once and saves it only if it works. Afterwards the field shows **Saved (ends with …)** with **Check**, **Change** and **Remove**. For each utterance Hammoc issues a single-use temporary key, so your key itself never leaves this computer
3. **Pairing** — Press **Show pairing QR**, choose **Pair** in the glasses plugin, and scan the QR with the phone camera. The QR is the key to this Hammoc: show it only to your own phone and **Close** it when done. (If G2 is off, turn it on so the glasses can connect after pairing.)

**One phone per pair of glasses** — The glasses work through one phone; there is no per-device pairing list. If the phone is lost, press **Create new keys** (under **Keys**) and confirm: phones paired before can no longer connect, and you pair the new phone with the new QR.

**Advanced** — **Relay address** changes the relay, only if you run your own. It must start with `wss://`; **Use default** goes back to the default. After a change, pair the glasses again.

**On the glasses** — Glasses-wide settings chosen on the glasses (permission mode, Claude model, effort, and a note asking for short answers suited to the glasses, on by default) apply to every message sent from the glasses. Each defaults to **Hammoc setting**, which follows the usual session → project → global settings. A model or effort picked there is used for that turn only; a permission mode is remembered as the session's last mode (§13.4), so the conversation opens in it on the web too. The conversation screen shows the conversation as **User:** / **Claude:** turns, the latest part first; paging up past the first page brings in earlier text, and the header shows where you are (for example "message 12/20 · page 1/3"). A message you send shows on the screen right away, before the reply arrives. Leaving a conversation on the glasses does not stop it — a turn keeps running in Hammoc.

**What is stored** — The on/off switch, relay address, glasses settings and voice usage are kept in Hammoc's data folder and backed up (§13.23). The Soniox key and the relay identity and encryption keys are kept apart and never backed up: after restoring on another machine, enter the Soniox key again and pair the glasses again.

---

## 14. Keyboard Shortcuts

### Chat

| Shortcut | Action |
|----------|--------|
| `Enter` | Send message (desktop only) |
| `Shift+Enter` | New line in message |
| `ESC` | Abort generation / close command palette |
| `Ctrl+C` | Abort generation (only when no text is selected; otherwise copies) |
| `↑` / `↓` | Navigate prompt history (enter with the cursor at the start of the input; while stepping, `↑` works from the first line and `↓` from the last; on touch devices, swipe up on the empty input instead) |
| `/` | Open slash command palette (auto-triggered when input starts with `/`) |
| `*` | Open star command palette (auto-triggered when input starts with `*`, requires active agent) |
| `%` | Open snippet autocomplete palette (auto-triggered when input starts with `%`) |
| `Tab` | Insert the highlighted palette row (never sends). In a palette, `Enter` picks the highlighted row too — or sends when the input already equals it (§4.1) |
| `Shift+Tab` | Cycle the permission mode (Ask → Edits → Plan → Auto → Bypass — the same order as the mode button); in a Codex session, cycle the approval policy instead (§2.27) |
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
| `Alt+H` | Open / close the Hami tab (the quick panel's Hami tab in project conversations, the Hami window on project screens; not when the assistant is off) |
| `ESC` | Close the panel (or the Hami window) — on a PC only while focus is inside it (in the chat input `ESC` stays the chat's key); the full-screen panel on a phone closes wherever focus is |

Note: These shortcuts are disabled when an input or textarea is focused.

### File Explorer (tree view)

| Shortcut | Action |
|----------|--------|
| `↑` / `↓` | Move between items |
| `→` / `←` | Expand a folder / collapse it (or move to its parent folder) |
| `Enter` | Open the file, or expand / collapse the folder |
| `Home` / `End` | First / last item |

### Conversation Branches

| Shortcut | Action |
|----------|--------|
| `←` / `→` | Previous / next branch when the branch pagination control is focused (§2.22, §2.23) |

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

### Media Player

| Shortcut | Action |
|----------|--------|
| `ESC` | Close media player (playback stops) |

### Terminal

| Shortcut | Action |
|----------|--------|
| `Ctrl++` or `Ctrl+=` | Increase font size |
| `Ctrl+-` | Decrease font size |
| `Ctrl+0` | Reset font size |
| `Home` / `End` | Start / end of the shell line |
| `Ctrl+` letter (not V) | Sent to the shell as a control key (e.g. `Ctrl+R` history search, `Ctrl+L` clear) |
| `Alt+` letter | Sent to the shell as Meta (e.g. `Alt+B` / `Alt+F` word jump) |
| `←` / `→` | Switch between terminal tabs |
| `Delete` | Close active terminal tab |

---

## 15. Environment Variables

### Server

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Server port. Only one server can use a data folder (`~/.hammoc`) at a time — another port does not make room for a second server on the same one |
| `HOST` | `0.0.0.0` | Bind address (all interfaces) |
| `NODE_ENV` | — | Has no effect on the `hammoc` command, which always runs in production mode; only relevant when starting the server from source |
| `TRUST_PROXY` | `false` | Trust reverse proxy headers sent by a proxy on the same computer (real client IP for login throttling and local-only features; HSTS). Set to `true` when behind Cloudflare Tunnel, nginx, etc. |
| `CORS_ORIGIN` | — | Public address of Hammoc behind a proxy that rewrites the `Host` header (e.g., `https://hammoc.example.com`); requests and WebSocket connections from it are accepted. Unset: same origin only (development: any origin) |
| `HAMMOC_SETUP_CODE` | — | Fixed first-run setup code for unattended installs (containers, scripts). Unset: a random code is printed at startup |
| `ANTHROPIC_API_KEY` | — | Anthropic API key for Claude API-key authentication; not required when using a connected Claude account or Codex |
| `CHAT_TIMEOUT_MS` | `300000` | Claude inactivity timeout in milliseconds (5 minutes). Overrides and locks the Settings value (§16.8); values outside 5000–1800000 fall back to the default. Codex turns are not timed out |
| `SUMMARIZE_MODEL` | `sonnet` | Claude model (alias or full ID) used by Summarize & Continue (§2.19) |
| `OBSERVABILITY_COUNT_TOKENS_MODEL` | `claude-sonnet-4-6` | Model the Observability panel's exact token count asks Anthropic with (§12.18); change it only if the default is retired |
| `LOG_LEVEL` | `INFO` (prod) / `DEBUG` (dev) | Logging level: ERROR, WARN, INFO, DEBUG, VERBOSE |
| `HAMMOC_DEBUG` | — | Set `1` to show the Debug / Diagnostics group in Advanced Settings (diagnostic toggles, server log level). A server log level chosen there is kept across restarts and takes precedence over `LOG_LEVEL` |
| `TERMINAL_ENABLED` | `true` | Enable/disable the terminal (set `false` to disable). There is no Settings switch for it |
| `MAX_TERMINAL_SESSIONS` | `10` | Maximum concurrent terminal sessions |
| `TELEGRAM_BOT_TOKEN` | — | Telegram bot token used when none is saved in Settings (a saved value wins). Telegram notifications still have to be turned on in Settings (§13.13) |
| `TELEGRAM_CHAT_ID` | — | Telegram chat ID used when none is saved in Settings (a saved value wins) |
| `BASE_URL` | — | Fallback base URL for Telegram notification links (e.g., `http://192.168.1.100:3000`) |
| `VAPID_SUBJECT` | `mailto:hammoc@localhost` | Contact address sent to browser push services with Web Push notifications |
| `SESSION_COOKIE_NAME` | — | Sign-in cookie name. Set a distinct name when two Hammoc servers run on the same host name (e.g., a test container beside your install) so their sign-ins don't overwrite each other |
| `CODEX_HOME` | `~/.codex` | Codex's own config and conversation folder; Hammoc follows it like Codex does |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude's own config folder; Hammoc follows it like Claude does |

### Client (Vite)

| Variable | Default | Description |
|----------|---------|-------------|
| `VITE_SERVER_PORT` | `3001` (dev) | Server port the development client connects to; unset in builds (the app uses the page's own address) |
| `VITE_CLIENT_PORT` | `5173` | Port of the Vite development server (source development only) |
| `VITE_LOG_LEVEL` | — | Client-side debug log level: ERROR, WARN, INFO, DEBUG, VERBOSE |

---

## 16. Troubleshooting

### 16.1 Engine not available

- **Claude** — A separate Claude Code CLI installation is not required. Connect a Claude account through onboarding (§1.3) or Settings > Account, or configure an Anthropic API key as described in §16.2. A "CLI not installed" diagnostic alone does not prevent Claude sessions when credentials are connected. The old Claude CLI transmission mode cannot be enabled in this build (§13.17)
- **Codex** — Hammoc runs only its own managed copy of Codex; a `codex` on your `PATH` is not used. In **Settings › Account Settings › ChatGPT Account (Codex)** (or the onboarding Codex card) press **Install**; if the download fails, the status shows the reason — press **Install** again. Then sign in with your ChatGPT account (§2.27)

### 16.2 Authentication required

- **Claude account** — Go to **Settings > Account** and click **"Sign in to Claude"** to reconnect through OAuth (§13.14)
- **Claude API key** — During onboarding, choose Claude > API key and enter the key. To supply or replace the key after setup, set `ANTHROPIC_API_KEY` in the environment used to start the server, then restart Hammoc. A Claude account connection does not require this variable
- **Codex** — Use the **ChatGPT Account (Codex)** connection flow in Settings > Account (§2.27). If Codex shows as not installed, press **Install** there

### 16.3 API rate limit exceeded

When Anthropic API rate limits are reached, the chat shows a rate limit error with a retry delay. Solutions:

1. Wait for the indicated retry period and try again
2. Reduce concurrent sessions or shorten prompts
3. Check your API usage / plan limits on the Anthropic console
4. The header status indicator shows API health (yellow triangle = API unavailable)

### 16.4 "Connection lost" / Reconnecting

Hammoc automatically reconnects when the connection is lost. The header shows a status indicator: green (connected), yellow spinning (reconnecting), or red (disconnected with manual Reconnect button).

When you come back to the app — a phone screen turned back on, the app brought back from the background, a browser tab shown again or the network coming back — Hammoc first checks the connection with a quick round trip to the server (about 2 seconds at most) instead of reconnecting by default. A connection that answers is kept as it is: nothing reloads and an open conversation simply carries on. Only a connection that has already dropped or does not answer is reconnected, and the open conversation, a streaming reply included, is picked up again with one re-join. A reconnection attempt that hangs (common right after a phone wakes, while its network comes back) is dropped after 4 seconds and tried again, each attempt waits at most 6 seconds (longer, up to 20, on a slow network), and if WebSockets are blocked on the way to the server the app connects by HTTP polling instead. Phones and computers behave the same way.

If the connection doesn't recover:

1. Check that the server is still running
2. Click the Reconnect button in the header (appears when disconnected)
3. Refresh the browser
4. Restart the server: `hammoc` or `npm start`

### 16.5 Port already in use

If another process already answers on the port, the server refuses to start and logs `✗ Port <port> is already in use by another process on <address>.` with a hint to find the owner (`netstat -ano | findstr ":<port>"` on Windows). Stop that process, or start Hammoc on another port:

```bash
hammoc --port 3001
```

Or set the environment variable: `PORT=3001 hammoc`

If what holds the port is another Hammoc server of the same user, another port does not help — that server already uses your data folder, and the new one is refused (below). Use the running server, or stop it first.

#### Another Hammoc server is using this data folder

The server refuses to start and logs:

```
✗ Another Hammoc server is already using this data folder: <your home>/.hammoc
  That server: pid <pid> on host <host>, port <port> (bound to <address>), running since <time>.
```

One data folder has one server. Two servers on it would each run the same scheduled prompts, backups and notifications — a reservation fired by the other server, with that server's notification settings, is how this used to show up. Open the running server at the port the message names, or stop it and start again. To run a second server on purpose, start it under another user home.

- **A server that crashed or was killed** leaves its lock behind; the next start finds that process gone and takes the lock over at once.
- **Restarting from Settings** and other quick restarts are fine — a starting server waits a few seconds for the old one to finish exiting.
- **Docker**: a recreated container (new host name) or two containers sharing one data folder cannot see each other's processes, so a lock from another container is taken over only once it has stopped being refreshed — the message then says how many seconds to wait.
- **A server that stopped responding** long enough for another to take its lock over exits on its own and says so in its log ("Another Hammoc server took over this data folder …").

### 16.6 Terminal not available

Terminal may be disabled when:

- Accessing from an external network (security restriction — only local IPs are allowed)
- `TERMINAL_ENABLED=false` is set in environment
- Maximum terminal sessions reached (default 10, configurable via `MAX_TERMINAL_SESSIONS`)

### 16.7 Reset password

To change the password from the terminal:

```bash
hammoc --reset-password
```

It asks for the current password, then the new one twice (at least 12 characters). It works while the server is running; every existing sign-in is signed out on the server's next request.

If you forgot the password, stop Hammoc, delete `~/.hammoc/config.json`, and start it again. The browser shows first-time password setup. Use the new setup code from **Status and Log** in Launcher or from the server terminal or log file (§1.3). Deleting the file also removes an Anthropic API key saved during onboarding. Enter it again.

### 16.8 Chat timeout

If Claude's responses are timing out:

1. Go to **Settings › Global Settings › Claude Global Settings** and adjust the **Chat Timeout** dropdown
2. Available values: 1 min, 3 min, 5 min (default), 10 min, 30 min
3. The timer counts silence, not total length — it resets on every bit of activity and pauses while Hammoc waits for your answer, so raise it only if long silent steps get cut off. It applies to Claude turns only; Codex turns are not timed out
4. If the `CHAT_TIMEOUT_MS` environment variable is set, it overrides the UI setting and locks the dropdown (shown with an indicator)

### 16.9 Large files

Opening a text file over the large-file size (5 MB by default — **Settings › Global Settings › Large file size**) asks whether to load it. Very large files (hundreds of MB) can make the browser tab slow or run out of memory, especially on a phone — choose **Keep closed** and download the file, or view it from the terminal.

### 16.10 Data locations

If you need to find or back up your data:

| Data | Path |
|------|------|
| App config & password | `~/.hammoc/config.json` |
| User preferences | `~/.hammoc/preferences.json` |
| Chain failures | `~/.hammoc/chain-failures/<sessionId>.json` (per session) |
| Global snippets | `~/.hammoc/snippets/` (shared across all projects) |
| Project snippets | `<project-root>/.hammoc/snippets/` (per project) |
| Global harness items | `~/.claude/` (skills, agents, commands, hooks, `CLAUDE.md`, `settings.json`); global and per-project local MCP servers in `~/.claude.json` |
| Project harness items | `<project-root>/.claude/` (same layout as global; project takes precedence) |
| Session data | `~/.claude/projects/` |
| Conversation caches | `~/.claude/projects/<project folder>/history-cache/` — copies of large Claude conversations (`<id>.claude-records` with `<id>.claude-meta`, §2.2) and parse caches of Codex conversations (`<id>.json`); rebuilt when missing, not backed up (§13.23) |
| Web Push VAPID keys | `~/.hammoc/vapid-keys.json` |
| Web Push subscriptions | `~/.hammoc/push-subscriptions.json` |
| TLS certificates | `~/.hammoc/key.pem`, `~/.hammoc/cert.pem` |
| G2 glasses settings | `~/.hammoc/g2.json` (backed up); its Soniox key and relay keys in `~/.hammoc/g2-credentials.json` (never backed up) — §13.29 |
| Manual shards (synced) | `~/.hammoc/docs/manual/` and `~/.hammoc/docs/.manual-version` (auto-synced from the npm package on server boot; agents read these via the absolute path embedded in the system prompt) |
| Internals docs (synced) | `~/.hammoc/docs/internals/` (agent-only mechanism reference; also re-synced when the package version changes) |
| Managed Codex copy | `~/.hammoc/bin/codex/<version>/` (older versions are removed automatically) |
| Server logs | `./logs/server-YYYY-MM-DD.log` (daily log files in working directory) |
| Running server's lock | `~/.hammoc/server.lock` (exists only while a server runs; removed on exit, not backed up — see [16.5](#165-port-already-in-use)) |

### 16.11 Script Runner runtime unavailable

The Script Runner hub shows an availability banner when `isolated-vm` or `esbuild` cannot load. This blocks new runs, dry runs, and resumes, including methodology loops; existing instance records remain readable and ordinary chat does not require these dependencies.

1. Check `node --version` in the environment that launches Hammoc. Use Node.js 22 or newer (the latest Node.js 22 patch is recommended)
2. Reinstall Hammoc with optional dependencies included. For a global install, run `npm install -g hammoc --include=optional`; for a source checkout, run `npm install --include=optional` from the repository root. Avoid `--omit=optional`
3. If installation reports a native build failure for `isolated-vm`, resolve the platform build prerequisites named in the npm output and retry. A successful Hammoc install alone does not prove that its optional runtime loaded
4. Restart Hammoc and reopen the Script Runner hub to check the result. If it remains unavailable, use the reason shown in the banner to identify the failing dependency

### 16.12 Older Codex conversations open empty

Codex compresses the record of a conversation left idle for about two weeks and unpacks it again when the conversation continues. Hammoc reads compressed records with the zstd support Node.js has from 22.15. On an older Node.js such a conversation opens without its history, search, export and fork cannot read it either, and the server log says once that this Node.js has no zstd.

1. Check `node --version` in the environment that launches Hammoc, and update to the latest Node.js 22 patch (22.15 or later)
2. Restart Hammoc. The conversations open with their history — nothing has to be converted

On such a Node.js, moving a project (§5.7) leaves its compressed Codex records pointing to the old folder, and the preview's notes say so. Update Node.js before moving a project that has Codex conversations.

---

## 17. Script Runner (HammocScript)

Run automation scripts that drive Claude sessions — and, when a script asks for it, Codex sessions (§17.7) — from a script (HammocScript). A HammocScript is plain JavaScript with one extra object, `api`, whose full surface is listed in the **Script API Reference** (§17.9). This chapter covers everything you see as a user: the hub (§17.1), running and dry-running scripts (§17.2), lifecycle controls (§17.3), the conversations a run uses and how to release them (§17.4), saved-script parameters (§17.5), the story launcher (§17.6), Codex sessions (§17.7), and how agents drive the runner for you (§17.8).

### 17.1 Opening the Hub

Each project has a **Script Runner** tab (right of the Sessions tab) at `/project/<slug>/runner`. It lists script instances with their status in two groups — **In progress** (running, waiting on children, paused, or error-stopped) and **Ended** (completed or aborted) — and hosts the new-instance panel. Times are shown relative ("3 min ago"); hover for the exact date. Ended runs are kept until you delete them: each ended row has a delete button, and **Delete all ended** clears the whole group at once (a run's child instances and execution tree go with it; this cannot be undone). A run that still holds a session, or whose child instances have not all ended, cannot be deleted yet: its row shows why instead of a delete button, and **Delete all ended** skips it — the confirmation counts only the runs it will delete and says how many it skips. There is no automatic cleanup. Script execution requires `isolated-vm` and `esbuild`; if either cannot be loaded on your machine, a banner appears at the top of the hub and all execution is refused (fail-closed) — viewing existing instances still works. See §16.11 for installation recovery.

### 17.2 Running Scripts & Dry Run

The new-instance panel has two tabs:

- **Saved scripts** — scripts stored as files under `<project-root>/.hammoc-scripts/<name>.hm.js`. Select one to **Run**, **Dry run**, or **View source**; **Edit** and **Delete** sit under the shown source. Editing uses optimistic locking: if the file changed on disk since you loaded it, saving offers "reload latest" or "overwrite".
- **Write your own** — type a script directly into the editor and run it once (or save it as a named script).

The editor warns about names outside the allowed API surface (warnings never block execution — the warning count appears under the editor only when there is one), autocompletes `api.` members, and has an **API Reference** toggle listing every available member.

**Dry Run** previews the script from the start against stand-in responses — it creates no instance and no session, and shows the would-be result and execution tree. **Run** creates a real instance and opens its detail page. The overview explains the current state and shows the latest progress message. **Work & conversations** displays the run's task hierarchy, the conversations belonging to each task, and conversation branches with their source conversation. Each conversation shows its title and what it is doing (writing a reply, waiting for your answer, …); tap a conversation to open it. The overview also links straight to the **Conversation in progress** — between turns, and after the run stops or ends, the **Most recent conversation** the run or one of its subtasks worked in. Task links open the subtask's own detail page. The **Result** appears after completion, while **Run history** and **Script code** start collapsed. Expand the code to see the current execution line, compare it with the original, or edit a paused run; the starting information is folded inside that section. A script reports its own progress with `api.log(...)` — e.g. `api.log('story 3/12')` at the top of a loop: each line lands in the run history, and the latest one is shown on the run's row in the list and in the detail overview.

### 17.3 Pause / Resume / Abort

The detail page keeps the main control visible while you scroll: **Pause** while running or waiting on subtasks, and **Resume** while paused or needing attention. Pause waits for ongoing replies to finish and pauses the task and its subtasks; meanwhile the control bar shows **Pausing** with **Cancel pause**. Cancelling lets the reply finish and then carries straight on — shown as **Resume booked** until it does. You never need to pause to type in a conversation a run uses (§17.4): a message sent into the conversation a run is working in — by you, by another conversation's AI, or by a scheduled prompt — also stops it after that step — the part of the run working there stops, and its parent waits for it — and **Resume** asks that step again in the same conversation, taking your message into account. A run stopped this way says why on its detail page — that it stops after this step or has stopped, because of a message sent to which conversation and by whom — with a link to that conversation, and its hub row carries the same one-line reason. If nobody is looking at that conversation, a notification goes out when it stops (§13.13). When an AI asks to resume such a run (§17.8), a **confirmation card** asks you instead — approving it is the same as pressing **Resume** here. If a parent is waiting on paused subtasks, **Resume** restarts those subtasks; editing the parent's code remains unavailable. Runs that need attention show the reason — one Hammoc defined (an engine error, a conversation the runner was disconnected from, …) is said in your language, with the text the server recorded (its code and the engine's own message) kept beneath it; **Resume** keeps completed results and resumes unfinished work. A wait the script had already finished (a `setTimeout`/`setInterval` delay) is not waited again; a wait that was in progress when the run stopped starts over from the beginning. A run stopped on a usage limit or on a temporary server error with an automatic resume or retry booked (§13.24) says **Auto-resumes at …** on its hub row, beside the detail page's controls (with **Cancel auto-resume**), on its task card in a parent's work tree, and in the chat banner — the expanded banner and the hint say which of the two stopped it; resuming it yourself first is fine — the booking then lapses. The **More actions** menu contains **End run**, which is final and ends the subtasks too. After a top-level run ends, the same menu contains **Delete**, which removes its record and returns you to the hub — child runs are deleted with their root, not on their own. Paused runs — and runs stopped by an error — can also be **edited and resumed** from the collapsed **Script code** section: modify the code, optionally **Preview execution flow**, then **Resume with this code**. The overview shows a "Modified" badge, and **Compare with original code** diffs the current code against the version the run started with.

A project's overview (its dashboard) starts with a **stopped runs** card whenever one of its runs is paused or stopped by an error — red when an error stopped one, amber when they are only paused. Each row shows the run (and, for a subtask, which run it belongs to), when it stopped, why (or when a booked auto-resume fires, or which message holds it), its latest progress line and **Task details**; a stopped subtask under a stopped parent is left to the parent — unless a message sent into its conversation holds it (or holds a subtask between them): resuming the parent skips a held subtask, so it gets its own row. With four or more, it shows three and links the rest to the Script Runner tab. There is nothing to dismiss: the card leaves once you resume or end the runs. A stop does not follow you across other screens as a banner; besides this card it shows on the runner tab, in the run's conversations (the runner banner turns red or amber, §17.4), as an item in Hami's notifications, and — with every project's runs at once, running, stopped and recently ended — on Hami's **Runners** page (§5.8).

### 17.4 Conversations a Run Uses & Release

While a runner uses a conversation, you can still type in it at any time. A message you send while an automatic reply is being written goes into that reply right away (§2.9.1), and the run stops once that step ends: the step's result is never handed to the script mixed with your message. When you press **Resume**, the run asks that step again in the same conversation — taking your message into account — and carries on with the new answer. The same goes for a message you send while the run is paused with a finished step not yet handed on. Only the part of the run working in that conversation stops; a parent run waiting on it stands by, and resuming the parent does not restart it — the parent's resume says which subtask still waits, and you resume it in its own conversation. A message sent to a conversation the run has already moved past — say, the previous iteration of a loop — does not stop or hold the run. The thin banner above the conversation keeps its single-row design: it shows the run name, a short conversation status (an automatic reply, your own reply, waiting for confirmation, …), **Task details**, and an expand arrow. Its colour follows that status: indigo while the work goes on, cyan while it waits for your confirmation, amber while a pause is booked or landed, a full disk or a busy turn slot holds it, or a usage-limit or temporary-server-error stop waits to resume by itself, or its reply was stopped from the conversation (the stop button, or refusing an approval card), red when an error stopped it, and gray once nothing goes on in this conversation any more — its task here is done, or the run has moved on to another conversation (**Working in another conversation** — a loop's earlier iterations, for example). The arrow opens the work overview with the state, task path, conversation title, progress, start time, and any error of the part of the run working in this conversation, plus its controls — **Pause**, **Resume**, or **Cancel pause** while a pause is still waiting for a reply to finish; the whole run's controls stay on its detail page. The short status reads **Pausing** while a pause waits, **Paused** once it lands, and **Resume booked** after you cancel a pending pause. When your message is what stops the run, the expanded overview says so: while the step finishes, that your message is being taken in (or, if it was queued, that it is handled after this step) and that the run stops then; once stopped, why — "a message sent to this conversation", or another conversation's — and that **Resume** asks the AI for this step's result again. If the part of the run working here stands waiting on a subtask a message stopped, the overview names that subtask so you can resume it in its own conversation. When you are not looking at the conversation, a notification tells you the run stopped (§13.13). The banner also appears when you open a conversation directly (e.g. from a phone link). One thing stays unavailable while a run uses the conversation: editing an earlier message into a new branch (the branch would cut the run off from its own turns). Input sent by tools rather than by you follows the same rule as your own message: a chain push or snippet injection from another conversation's AI, a scheduled prompt, or a runner watch report that lands in the step the run is working on stops the run after that step, and the stop names the conversation whose AI sent it or the schedule. Another conversation's AI must say so explicitly (`interruptRun: true`) to push into a step in progress — without it the push is refused and nothing is sent, so the AI can ask you first; scheduled prompts follow the rule above unchanged. Only the run's own input waits until the run lets the conversation go — follow-up prompts its own automatic replies queue there (the agent of an automatic reply cannot push into a conversation its own run holds). A usage-limit auto-resume of your own turn (§13.24) and a completion report the agent registered on your turn (below) just take turns with the runner.

**Starting runs from these conversations.** When the agent in a conversation a run uses starts a new script run (`hammoc_runner_spawn`), the new run joins that run as a subtask born in the conversation: **Work & conversations** shows it under the conversation (**Tasks started from this conversation**), its own details page links back to the conversation, it shares the run's limits, it stops when the run is stopped, and the run finishes only after it does. For runs started on your turn, Settings › **Script Runner** (§13.26) can make them independent instead. On your turn the agent can also ask to be woken when the new run finishes — the report counts as your message and takes turns with the runner — and can ask another project a question (`hammoc_project_ask`). The runner's own turns can start subtasks too, but cannot wait for a report there or ask other projects. Pressing the stop button during an automatic reply — or refusing an approval card it raised — stops that reply, and the run stops so you can continue it: the banner, the run page and the overview show this as a hold you made (**The runner's reply was stopped in its conversation.**), not as an error, and no error notification goes out (if you had already sent a message into that reply, it simply stops, and **Resume** asks that step again). The run lets its conversations go automatically when the run tree ends. To permanently separate a conversation from the runner, use the disconnect icon next to it in **Work & conversations** (**Disconnect from the runner**). Later attempts by that run to use it will fail, so leave it connected when you intend to continue the runner. If a server restart leaves conversations held because a run's metadata cannot be read, the hub lists the restore failure with a release action.

**Permission level — a run never waits for an approval.** Every run works at a **run level**, **Auto** or **Bypass**, fixed when it starts. Claude turns run in that mode; Codex turns run at Auto × Write (approval `auto` — the auto-review decides — with writes inside the workspace only) or, at Bypass, at Never × Full (nothing asked, no sandbox). When your project's effective permission (project override, else the global default; §13.4/§5.3) already is Auto or Bypass, a run you start takes it without asking. Otherwise starting a run — from the hub, a saved script, the story launcher or a dashboard loop card — opens a dialog that explains the run would otherwise stop at every approval and lets you pick **Run at Auto** or **Run at Bypass** for this run (or cancel); it asks again on every start until the project setting is Auto or Bypass. At Auto, Claude's own checks and the Codex sandbox still stop risky actions, and a request that would need an approval is declined instead of waiting — the model is told and carries on. Questions and decisions a run puts to you (question cards, methodology decisions) still wait for your answer. Changing the project setting later does not change a run already started. A script can still pin a mode per session with `api.session({ permissionMode: ... })` (§17.9), no wider than the run level; a pinned session keeps its own behavior, so a pinned mode that asks shows its approval cards in the conversation like a chat approval. A script turn is never cut off for running long — a turn that runs unusually long only logs a hang-risk warning, and stopping a stuck instance is always your call (abort/pause from the instance detail).

### 17.5 Saved Script Parameters

A saved script can declare parameters by starting its source with a JSON block comment:

```js
/* @hammoc-params { "story": { "type": "string", "required": true, "description": "story number - e.g. 28.7" } } */
```

Each entry names a parameter with a `type` (`string`, `number`, `boolean`, or `json`), and optionally `required`, `description`, and `default`. When you pick a parameterized script in the new-instance panel, an **invocation form** is generated from the declaration — one input per parameter, with required marks and declared defaults pre-filled (a malformed declaration falls back to a raw JSON-arguments box). The server validates the arguments again before creating the instance, and the script reads them as a plain JSON object via `api.args`.

### 17.6 Story Launcher

The hub's **story launcher** turns PRD stories into a batch driver (it succeeds the Queue Runner's queue-templates dialog, §11.6). It is the collapsed **Build a story batch** section above the **Write your own** editor, and appears only when the project has stories to offer. If the story list cannot be read (for example a broken `.bmad-core/core-config.yaml`, or the server is briefly unreachable), the section shows the reason with a **Retry** button instead of disappearing. It lists the stories extracted from your project's PRD; you check the ones to run, pick a saved script that declares a string parameter, choose which parameter receives the story number, and press **Write to editor**. The launcher writes sequential driver code — one `await api.run(...)` line per selected story, in PRD order — into the editor. Nothing runs at that point: you review (or edit) the generated code and start it yourself.

### 17.7 Codex Sessions in Scripts

A script opens sessions on Claude by default; passing `api.session({ engine: 'codex' })` opens a **Codex** session instead. The engine choice applies to **new** sessions only — combining `engine` with `id` or `name` is a defined error. Codex availability is checked before the instance's first Codex turn: if the Codex CLI is not installed or not authenticated, the instance stops loudly with instructions instead of silently falling back to Claude. Claude turns take the Claude model and effort from your project (its override, else the global default — §5.3, §13.3), and Codex turns take model, reasoning effort and speed from your project's Codex defaults (§13.22), both re-read on every turn; their approval and sandbox policies come from the run level (§17.4) — `auto` × workspace-write at Auto, `never` × full access at Bypass. At Auto, Hammoc tools that change something (starting another run, say) are decided by Codex's auto-review, and any approval that still reaches a person is declined at once instead of waiting. `api.session({ permissionMode })` is a Claude option and cannot be combined with `engine: 'codex'`. The dashboard loop cards (§11) always write the engine explicitly — `api.session({ engine: 'claude' })` or `'codex'`, taken from the Run engine control or, on Default, the project's default engine at the moment you start the loop — so the saved source records the engine it ran on; a bare `api.session()` in your own scripts stays Claude.

### 17.8 Agent Tools & Automatic Resume

You are not the only operator of the runner. A chat session can drive it through the `hammoc_runner_*` MCP tools — spawn, list, status, wait, dry-run, pause, resume, stop, saved-script and run-record management, session release (§12.21) — and the bundled `script-from-prompt` skill converts a plan discussed in chat into a script, converges it through dry runs, and (after your confirmation) spawns an instance. An agent-spawned instance works at the **spawning conversation's own level** when that conversation runs at Auto or Bypass (a Codex conversation counts as Bypass only at `never` × full access). From a conversation below that (Ask, Edit automatically, a Codex policy that asks), the launch's approval card offers **Run at Auto** / **Run at Bypass** / reject instead of a plain approve, and the run takes the level you pick. A launch that reaches the tool without that pick — for example through an "always allow" rule that skipped the card (a Codex `never` conversation without full access never gets this far: Codex refuses the tool call itself) — raises a **confirmation card** instead (above that conversation's input and in Hami's notifications): it names what would start and where, and **Run with Auto** / **Run with Bypass** starts it at that level, for that one launch only — the next launch asks again. With nobody behind the call, from Plan or a read-only sandbox, or when the conversation's permission cannot be read, it is refused as before. Either way the level is also the run's ceiling: its script cannot pin a wider `permissionMode` — the same one-way valve that keeps MCP tools from widening a session's autonomy. Runner instances also participate in **auto-resume after a usage limit** (§13.24): with that toggle on, an instance that dies on a usage limit gets a one-shot reservation that resumes it after the reset. With **auto-retry after a transient server error** on, an instance stopped by a temporary server error is retried the same way; for a run, the consecutive-retry count resets only when the run completes. A run stopped by a message sent into its conversation — yours, another conversation's AI's, or a scheduled prompt's (§17.4) — waits for you: neither that reservation nor a parent's resume restarts it — when the reservation skips it, an **Auto-resume skipped** notice says which run and why (§13.24). When an AI asks to resume it (`hammoc_runner_resume`), the request is not refused but put to you as a **confirmation card**: it appears above the input of the conversation that asked — it stays after the turn ends and when you reopen or reload — and in Hami's notifications (§5.8), and if nobody is looking at that conversation a notification goes out (the permission-request switch, §13.13). The card names the run, what stopped it and which conversation's AI asked, with links to the run and to the conversation it stopped in. **Resume** on the card does exactly what **Resume** on the run's page does — the step is asked again and the run goes on — and the card then reads as one line: resumed (naming any subtasks a message still holds), denied, already handled (you resumed it elsewhere first), gone (the run was deleted or ended) or the reason it could not resume — that line goes when the conversation's next turn starts, as every ended card's does (§12.21). If the run changed since the card was raised (it stopped again, or another message holds it), the card is redrawn and asks again. When the AI sent edited code to resume on, the card says so and **View code** compares it with the run's current code; such a card is answered in its conversation, not from Hami's notifications. The AI is told a person was asked, not to repeat the request, and to check later with the status tool; asking again while the card is open raises no second card. Cards live in the server's memory: a server restart clears them and nothing runs. A request from a conversation whose permission is narrower than the run's (the run was started at a wider level), or for an old run with no recorded level, gets the same card while the run is stopped: it says why and the level the run goes on at (for a subtask whose root is wider too, both), and **Resume** resumes it as the run's page does. A run stopped by a message as well gets one card with both reasons. When nobody is behind the AI's call — a run's own automatic reply, a scheduled prompt, a cross-project query — the request is refused as before. A parent resumed by an AI gets a card for each subtask that a message still holds. Everything these paths create shows up in the same hub, with the same lifecycle controls.

### 17.9 Script API Reference

This reference mirrors the runner's single API definition — the same source the editor's lint, autocomplete, and API Reference panel use. A script is plain JavaScript evaluated in an isolated runtime; it interacts with Hammoc only through the `api` object.

**`api` members:**

- `args` — `args: unknown` — the invocation arguments as a plain JSON object, or null when the script was started without arguments (§17.5).
- `session` — `session(opts?: { id?: string; name?: string; fork?: SessionHandle; at?: string; engine?: 'claude' | 'codex'; permissionMode?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | 'dontAsk' }): Promise<SessionHandle>` — acquires a session: a fresh one by default, an existing one via `id` or `name`, a Codex one via `engine` (§17.7), or a **fork** of another handle's conversation via `fork` — the same fork as the chat screen's (§2.21): a new conversation that starts as a copy of that one and is created by its first `prompt()`. `at` is the message id of a Claude reply in that conversation — the copy ends there, as when you fork from that reply on screen; without it the copy takes the whole conversation so far. A Codex conversation cannot be forked from a script (on screen, only from its latest point), `at` without `fork` is an error, and an `at` the conversation does not hold stops that call with an error before anything is sent. `permissionMode` (Claude sessions only) pins the mode this session's turns run in, no wider than the run level; omitted, turns run at the run level (§17.4).
- `run` — `run(name: string, args?: unknown): Promise<unknown>` — starts a child instance from a saved script and resolves to its completion value.
- `readProjectFile` — `readProjectFile(relPath: string): Promise<string>` — resolves to the content of a file inside the project.
- `parallel` — `parallel(branches: Array<() => Promise<unknown>>): Promise<unknown[]>` — runs branches concurrently and resolves to their values in order (wait-all).
- `log` — `log(message: unknown): void` — writes a message into the instance's execution tree.

**Session handle members** (what `api.session()` resolves to):

- `prompt` — `prompt(text: string): Promise<string>` — sends one turn and resolves to the response text. When the reply has several text blocks (for example around tool calls), they are joined with a blank line between them — the same on Claude and Codex.
- `saveAs` — `saveAs(name: string): Promise<void>` — names the session for later `session({ name })` lookups.
- `release` — `release(): Promise<void>` — gives the session back (ends the run's ownership, §17.4) before the instance ends.

**Globals.** The script's global scope carries the standard ECMAScript built-ins (plus `Intl`), the six timers (`setTimeout`/`clearTimeout`, `setInterval`/`clearInterval`, `setImmediate`/`clearImmediate`), and determinism-shimmed `performance` and `crypto`. Two names exist but are deliberately unusable: calling `eval` or `Function` throws a defined `SCRIPT_RUNNER_CODE_GENERATION_UNAVAILABLE` error — scripts cannot generate code at runtime. There is no `require`, no `import`, no filesystem, and no network: `api` is the whole surface.

**Budgets.** Every `api` call counts against a per-instance total call budget (default 500); exceeding it stops the instance with `TOTAL_CALL_BUDGET_EXCEEDED`. Across all instances, a global cap (default 8) bounds concurrently running turns — extra sessions wait rather than fail: a waiting run shows **Waiting for a runner turn slot** on its hub row, its detail page, the conversation banner and Hami's Runners page, and continues by itself once a slot frees up.
