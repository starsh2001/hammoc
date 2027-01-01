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
