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
