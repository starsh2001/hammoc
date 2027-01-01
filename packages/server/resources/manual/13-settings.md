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
