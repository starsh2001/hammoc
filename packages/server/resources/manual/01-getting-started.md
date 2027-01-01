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
