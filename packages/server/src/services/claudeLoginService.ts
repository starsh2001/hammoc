/**
 * Claude Login Service (Story BS-7)
 *
 * Orchestrates the interactive `claude` `/login` OAuth flow from inside Hammoc so a user —
 * including on mobile, with no host terminal — can authenticate without leaving the UI.
 *
 * It reuses the SAME PTY lifecycle the CLI chat engine uses (`cliSessionPool.spawnClaude`)
 * and the SAME headless screen model (`cliScreenModel`) for prompt detection, but it is a
 * SEPARATE, disposable login session: it is spawned in an empty Hammoc-only folder
 * (`claudeLoginCwd()`, not a project), it
 * never injects a chat prompt, and it is torn down the moment login completes or times out.
 * Isolation by construction — the chat session count (websocket `activeStreams`) and the web
 * terminal pool (`ptyService`) are never touched.
 *
 * Browser auto-open is suppressed via `extraEnv: { BROWSER: 'none' }` (Story BS-7 added the
 * `extraEnv` merge to `cliSessionPool.buildEnv`), so the CLI prints the OAuth URL on screen
 * instead of shelling out to a desktop browser the mobile/remote client doesn't have.
 *
 * ── Detection sources (empirically verified against the bundled binary, claude v2.1.181, via
 *    a non-destructive node-pty probe — code never submitted, so auth state was untouched) ──
 *   - Trust prompt / login-method menu / "Paste code" prompt: read from the SETTLED screen grid
 *     (the box-chrome modal text the existing CLI detectors also read).
 *   - OAuth URL: read from the RAW PTY stream, de-wrapped — NOT the grid. The URL is ~450 chars
 *     and the live grid CORRUPTS it: claude hard-wraps the URL into ~118-char lines and the
 *     concurrent "✶ Opening browser…" spinner repaints overwrite the box edges (verified: the
 *     grid showed `tps://…` with the leading `ht` clipped and ~2 chars lost per row boundary).
 *     The raw stream carries the URL once, intact, so we extract + de-wrap from there.
 *
 *   - Completion: THIS attempt's own outcome line on the settled grid (see LOGIN_SUCCESS_RE /
 *     LOGIN_FAILURE_RE), not the shared credential changing — a resident engine renewing its
 *     token or another tab's login rewrites that file too (RU-06.1 v2 #16). A credential change is
 *     only a safety net, and only when the new token is another account's (see watchCredentials).
 *
 * Version-fragile by nature (a future TUI revision can reword the prompts / restyle the menu);
 * the four detection patterns are exported named constants so the tests assert against the same
 * source the runtime uses, and a failure degrades to the manual "run /login in a terminal" path
 * (the onboarding fallback the story's rollback note describes).
 */

import os from 'os';
import path from 'path';
import { watch, existsSync, mkdirSync, unlinkSync, type FSWatcher } from 'fs';
import type { AccountInfo, ClaudeLoginErrorReason } from '@hammoc/shared';
import { cliSessionPool } from './cliSessionPool.js';
import { createCliScreenModel, CLI_SCREEN_COLS, CLI_SCREEN_ROWS } from './cliScreenModel.js';
import { classifyPreInjectScreen } from './cliModalDetect.js';
import { accountInfoService } from './accountInfoService.js';
import { accountStorageService } from './accountStorageService.js';
import type { Owner } from './credentialOwnerService.js';
import { rateLimitProbeService } from './rateLimitProbeService.js';
import { createLogger } from '../utils/logger.js';
import { claudeCredentialsPath, deleteKeychainCredential, readLiveClaudeAccessToken } from '../utils/claudeCredentialStore.js';

const log = createLogger('claudeLoginService');

/** The engine's config folder (CLAUDE_CONFIG_DIR, else `~/.claude` — RU-09.1.2 v2 #55) — where the
 *  CLI writes the OAuth credentials file on success. Watched only as the low-latency trigger of
 *  the credential safety net (a macOS login can land in the keychain instead — RU-06.1 v2 #5).
 *  Resolved when a login starts watching, like the file the safety net reads. */
const credentialsDir = (): string => path.dirname(claudeCredentialsPath());

// ── Detection patterns (verified against claude v2.1.181 — see file header) ──

/** Trust prompt shown for an untrusted cwd — on first use of {@link claudeLoginCwd} it always is
 *  (RU-06.1 v2 verify9 new-1). Accepted before `/login` is injected. The headline changed with
 *  claude 2.1.357 (SDK 0.3.357): "Is this a project you created or one you trust?" became
 *  "Trust this folder?" (measured 2026-12-25 on a PTY in an untrusted folder; the choices and
 *  their order — "No, exit" selected first — did not). Both are matched. */
export const LOGIN_TRUST_PROMPT_RE = /Is this a project you created or one you trust\?|Trust this folder\?/i;

/** The trust prompt's accepting choice. claude v2.1.310 lists "No, exit" FIRST with the cursor on
 *  it, so Enter alone exits the engine; the session moves the cursor to this row first. */
export const LOGIN_TRUST_YES_RE = /Yes,\s*I\s*trust\s*this\s*folder/i;

/**
 * The login PTY's working folder: an empty folder only Hammoc uses, under its own data dir
 * (RU-06.1 v2 verify9 new-1). Trust carries to a folder's subfolders, so accepting the trust prompt
 * for `os.tmpdir()` (the old cwd) trusted every folder under it; this one holds nothing. Created
 * owner-only on demand.
 */
export function claudeLoginCwd(): string {
  const dir = path.join(os.homedir(), '.hammoc', 'claude-login');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The login-method selection menu anchor ("Select login method:" above the 3 numbered options). */
export const LOGIN_METHOD_PROMPT_RE = /Select login method:/i;

/** The OAuth authorize URL start anchor (the full URL is de-wrapped from the raw stream). Up to
 *  claude 2.1.310 the long `https://claude.com/cai/oauth/authorize?…` URL; 2.1.357 prints a short
 *  `https://claude.ai/oauth/authorize?z-<token>` on one line instead (measured 2026-12-25 on a PTY,
 *  the same link also sent as an OSC 8 hyperlink, which stripAnsi drops). Both are matched. */
export const OAUTH_URL_RE = /https:\/\/claude\.com\/cai\/oauth\/authorize\?|https:\/\/claude\.ai\/oauth\/authorize\?/;

/** The code-entry prompt the CLI shows once the OAuth URL is displayed. */
export const LOGIN_CODE_PROMPT_RE = /Paste code here if prompted/i;

/**
 * The login attempt's own outcome lines (RU-06.1 v2 #16, owner decision 2026-10-28). Source: the
 * `/login` component of the bundled engine (claude v2.1.310, SDK 0.3.310), and for the failure
 * line a measurement — the real CLI in an isolated home given a wrong code
 * (`scripts/probe-ru061-login-completion.mjs claude-fail`, fixture `cli-login-failure.b64.txt`):
 *   - success state: "Login successful. Press Enter to continue…". The component enters it only
 *     after its awaited credential-storage step (a storage failure renders another state), so the
 *     line means this attempt's credential is already stored.
 *   - error state: "OAuth error: <reason>" + "Press Enter to retry." — measured for a wrong code:
 *     "OAuth error: Request failed with status code 400". "Login failed" is the non-interactive
 *     `claude auth login` wording, kept as a second spelling of the same outcome.
 *   - storage failure: "… credentials could not be saved to <backend> …" — signed in for that
 *     process only; nothing Hammoc could capture was written.
 * The success line has not been seen on a real screen (that needs a real account); if an engine
 * update rewords it, a same-account re-login ends in the timeout instead of completing — never in
 * a wrong account being stored. The engine-wording guard test reads the bundled binary for it.
 */
export const LOGIN_SUCCESS_RE = /Login\s*successful/i;
export const LOGIN_FAILURE_RE = /OAuth\s*error:|Login\s*failed|credentials\s*could\s*not\s*be\s*saved/i;

/** What the screen says about how the login attempt ended — null while it has not ended. */
export type LoginOutcome = { kind: 'success' } | { kind: 'failure'; detail: string };

/**
 * Read the attempt's outcome off the screen text (grid or ANSI-stripped stream). Line breaks are
 * dropped before matching so a line the terminal wrapped still matches (the patterns allow any
 * whitespace — including none — between words). The failure detail is the error line itself, cut
 * before the screen's retry / cancel hints.
 */
export function detectLoginOutcome(screenText: string): LoginOutcome | null {
  const flat = screenText.replace(/\r?\n/g, '');
  if (LOGIN_SUCCESS_RE.test(flat)) return { kind: 'success' };
  const failure = LOGIN_FAILURE_RE.exec(flat);
  if (!failure) return null;
  const detail = flat
    .slice(failure.index, failure.index + 240)
    .split(/Press\s*Enter|Esc\s*to\s*cancel/i)[0]
    .replace(/\s+/g, ' ')
    .trim();
  return { kind: 'failure', detail };
}

/** The idle input-box prompt glyph — boot readiness marker (shared with the CLI engine). */
const LOGIN_INPUT_MARKER = '❯';

/** A selection-menu footer ("Esc to cancel") — the AND-gate partner so a half-drawn menu can't
 *  match (same conservative spirit as the CLI permission/question detectors). */
const LOGIN_ESC_CANCEL_RE = /Esc\b[^\n]{0,16}\bcancel\b/i;

const ESC = '\x1b';
/** Strip ANSI CSI/OSC sequences and control bytes from a raw PTY chunk so the URL reads cleanly. */
function stripAnsi(s: string): string {
  return s
    .replace(new RegExp(ESC + '\\[[0-9;?]*[A-Za-z]', 'g'), '')
    .replace(new RegExp(ESC + '\\][^\\x07]*\\x07', 'g'), '')
    .replace(new RegExp(ESC + '[=>]', 'g'), '')
    // eslint-disable-next-line no-control-regex -- intentionally stripping raw PTY control bytes
    .replace(/[\x00-\x09\x0b-\x1f]/g, '');
}

/**
 * True when the settled grid shows the untrusted-cwd trust prompt — by its headline, or by its
 * accepting choice alone, so a reworded headline (as in 2.1.357) can no longer let `/login` +
 * Enter fall into the prompt and confirm the preselected "No, exit".
 */
export function detectTrustPrompt(gridText: string): boolean {
  return LOGIN_TRUST_PROMPT_RE.test(gridText) || LOGIN_TRUST_YES_RE.test(gridText);
}

/**
 * The next key toward accepting the trust prompt on the settled grid: `confirm` when the cursor
 * (`❯`) is on the "Yes, I trust this folder" row, else one step `up`/`down` toward it. null when
 * that row or the cursor is not on screen — then nothing may be pressed: Enter confirms whatever is
 * selected, and the default selection is "No, exit" (RU-06.1 v2 verify9 new-1).
 */
export function trustPromptMove(gridText: string): 'confirm' | 'up' | 'down' | null {
  const rows = gridText.split('\n');
  const yes = rows.findIndex((r) => LOGIN_TRUST_YES_RE.test(r));
  const cursor = rows.findIndex((r) => r.includes(LOGIN_INPUT_MARKER));
  if (yes < 0 || cursor < 0) return null;
  if (cursor === yes) return 'confirm';
  return cursor < yes ? 'down' : 'up';
}

/** True when the settled grid shows the login-method selection menu (anchor + cancel footer). */
export function detectLoginMethodPrompt(gridText: string): boolean {
  return LOGIN_METHOD_PROMPT_RE.test(gridText) && LOGIN_ESC_CANCEL_RE.test(gridText);
}

/** True when the settled grid shows the "Paste code here" prompt (anchor + cancel footer). */
export function detectCodePrompt(gridText: string): boolean {
  return LOGIN_CODE_PROMPT_RE.test(gridText) && LOGIN_ESC_CANCEL_RE.test(gridText);
}

/**
 * Extract the full OAuth authorize URL from the RAW (ANSI-stripped) PTY stream, de-wrapping
 * claude's hard line breaks. claude prints the long URL split onto ~118-char lines with NO
 * indent; each break is a real `\n` whose next char is a URL char (so we skip it), and the URL
 * ends at the first real whitespace or a blank/indented line (next char is `\n`/space). Returns
 * the first occurrence (the clean initial paint) or null when no URL is on screen yet.
 *
 * Also null while the URL is still ARRIVING: the stream is read chunk by chunk, and a chunk can
 * end mid-URL — or right on a line break, which may yet turn out to be a hard wrap. Only a
 * terminator actually seen ends the URL; the caller sends it once, so a URL cut at a chunk
 * boundary went out without its `code_challenge`/`state` and the login link was dead.
 */
export function extractOAuthUrl(rawText: string): string | null {
  const flat = stripAnsi(rawText).replace(/\r/g, '');
  const start = flat.search(OAUTH_URL_RE);
  if (start < 0) return null;
  let url = '';
  for (let j = start; j < flat.length; j++) {
    const c = flat[j];
    if (c === '\n') {
      const next = flat[j + 1];
      if (next === undefined) return null; // wrap or end? the next chunk decides
      // Hard-wrap continuation: the next line starts with another URL char → skip the break.
      if (next !== '\n' && next !== ' ' && next !== '\t') continue;
      return url; // blank / indented line → the URL ended on the previous char
    }
    if (c === ' ' || c === '\t') return url;
    url += c;
  }
  return null; // the buffer ended inside the URL
}

/**
 * Read the live OAuth access token (the credentials file, or the macOS keychain when there is no
 * file), or null if absent/unreadable. Always fresh: the caller is waiting for it to change.
 */
function readCredentialsToken(): string | null {
  return readLiveClaudeAccessToken({ fresh: true });
}

/**
 * Delete the OAuth credentials (logout). Returns true when they are gone afterward (deleted now
 * or already absent). Best-effort — a delete failure is reported as false so the caller surfaces
 * an error rather than a false "logged out".
 */
export function deleteCredentials(): boolean {
  try {
    const credentialsPath = claudeCredentialsPath();
    if (existsSync(credentialsPath)) unlinkSync(credentialsPath);
    // A macOS login can live in the keychain instead (RU-06.1 v2 #5); leaving it there would
    // read as still logged in on the very next availability check.
    const keychainCleared = deleteKeychainCredential();
    return !existsSync(credentialsPath) && keychainCleared;
  } catch (err) {
    log.warn(`logout: failed to delete credentials: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Login-method options the menu presents (1-based, matching the CLI's numbering). */
export type LoginMethod = 1 | 2 | 3;

/** Callbacks the WebSocket handler wires to `auth:*` client emits. */
export interface ClaudeLoginCallbacks {
  /** The login-method menu is on screen — the client should present the 3 options. */
  onMethodPrompt: () => void;
  /** The OAuth URL was captured — relay it for the user to open. */
  onUrl: (url: string) => void;
  /** The "Paste code here" prompt is ready — the client should show the code input. */
  onCodePrompt: () => void;
  /**
   * The login wrote a new credential — fresh account info (or null if the fetch failed). Runs
   * even when the session was disposed while account info was loading: the credential is already
   * on disk, so work tied to the login's OUTCOME (storing it in the account ledger, telling every
   * client availability changed) must not depend on this session's client still being there.
   * Awaited before {@link onComplete}, so the client hears of completion only after it is stored.
   */
  onLoginFinished: (account: AccountInfo | null) => Promise<void> | void;
  /** Auth completed — report it to this session's client. Skipped once the session is disposed. */
  onComplete: (account: AccountInfo | null) => void;
  /**
   * Login failed or timed out — `reason` is the failure kind the client words in the user's
   * language; `message` is the English diagnostic kept as detail.
   */
  onError: (message: string, reason: ClaudeLoginErrorReason) => void;
}

/** DI seam for unit tests — production defaults read the live credential and the ledger. */
export interface ClaudeLoginDeps {
  /** The live access token (file, or macOS keychain), or null. */
  readToken: () => string | null;
  /** Whose token this is (null: unknown for now) and whether a ledger slot already holds it. */
  lookupOwner: (token: string) => Promise<{ owner: Pick<Owner, 'email' | 'accountUuid'> | null; stored: boolean }>;
}

const defaultDeps: ClaudeLoginDeps = {
  readToken: readCredentialsToken,
  lookupOwner: (token) => accountStorageService.lookupCredentialOwner(token),
};

/** Same account? By account id when both verdicts carry one, else by email; null when undecidable. */
function sameAccount(a: Pick<Owner, 'email' | 'accountUuid'>, b: Pick<Owner, 'email' | 'accountUuid'>): boolean | null {
  if (a.accountUuid && b.accountUuid) return a.accountUuid === b.accountUuid;
  if (a.email && b.email) return a.email.toLowerCase() === b.email.toLowerCase();
  return null;
}

const BOOT_SETTLE_MS = 400;
const SUBMIT_GAP_MS = 1000; // bracketed-paste-safe gap before the Enter that submits typed text
const KEY_GAP_MS = 350; // discrete keypress spacing (digit then Enter)
const TRUST_RECHECK_MS = 1000; // re-read the trust prompt after an arrow key that repainted nothing
const TRUST_MAX_MOVES = 8; // arrow keys allowed before the trust prompt counts as unanswerable
const CREDENTIALS_POLL_MS = 500;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Deadlines for the steps the ENGINE drives, not the user (RU-06.1 v2 verify17 new-A). Normally
 * the login-method menu is up 5–12 s after spawn and the code prompt seconds after the method is
 * picked; the margins allow for a busy CPU. A screen the login does not recognize (the first-run
 * theme picker, its onboarding login menu without the "Esc to cancel" footer, a future new screen)
 * used to sit until the 5-minute overall timeout with a bare "timeout" and nothing in the log;
 * past these it fails at once as `unexpected-screen` and logs the screen it was stuck on. The
 * user's own steps (opening the link, pasting the code) keep the overall timeout.
 */
export interface LoginStageDeadlines {
  /** Spawn → the login-method menu recognized. */
  methodPromptMs: number;
  /** Method picked → the "Paste code here" prompt recognized. */
  codePromptMs: number;
}
export const DEFAULT_LOGIN_STAGE_DEADLINES: LoginStageDeadlines = { methodPromptMs: 45_000, codePromptMs: 30_000 };

type LoginPhase =
  | 'idle'
  | 'booting'
  | 'method-select'
  | 'awaiting-url'
  | 'code-input'
  | 'completing'
  | 'done'
  | 'error';

/**
 * One disposable interactive login session. Created per `auth:start`, driven by the client's
 * `auth:select-method` / `auth:submit-code`, and disposed on completion / timeout / disconnect.
 */
export class ClaudeLoginSession {
  private readonly cb: ClaudeLoginCallbacks;
  private readonly screen = createCliScreenModel();
  private handle: string | null = null;
  private pty: import('@homebridge/node-pty-prebuilt-multiarch').IPty | null = null;
  private phase: LoginPhase = 'idle';
  private rawAccum = '';
  private bootBuffer = '';
  private injectedLogin = false;
  private trustAccepted = false;
  /** Arrow keys sent toward the trust prompt's "Yes" row (bounded by TRUST_MAX_MOVES). */
  private trustMoves = 0;
  private methodPrompted = false;
  private urlEmitted = false;
  private codePrompted = false;
  private settled = false;
  /**
   * Set by {@link dispose} only. `settled` cannot tell a disposed session apart from one that is
   * completing — complete() sets it too, then waits up to the account-info timeout before calling
   * back. A session replaced during that wait (a new `auth:start` on the same socket) must stay
   * silent toward its client: its late completion callback removed the NEW session's registration
   * (the socket handler keys it by socket id) and announced the old login's success into the new
   * flow. Only {@link ClaudeLoginCallbacks.onComplete} is gated — the login's outcome
   * ({@link ClaudeLoginCallbacks.onLoginFinished}) is not.
   */
  private disposed = false;
  private bootSettleTimer: ReturnType<typeof setTimeout> | null = null;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  /** The running engine-step deadline (see {@link LoginStageDeadlines}). */
  private stageTimer: ReturnType<typeof setTimeout> | null = null;
  private credPollTimer: ReturnType<typeof setInterval> | null = null;
  private credWatcher: FSWatcher | null = null;
  private readonly timeoutMs: number;
  private readonly deps: ClaudeLoginDeps;
  private readonly stageDeadlines: LoginStageDeadlines;
  /**
   * The credential token already on disk when this login session started (null when logged out).
   * The safety net only ever looks at a token that differs from this snapshot — a token merely
   * existing is the previous account's (Story BS-8 multi-account regression).
   */
  private priorToken: string | null = null;
  /** Who owned {@link priorToken} — asked at start, while that token is still the live one. */
  private priorOwner: Promise<Pick<Owner, 'email' | 'accountUuid'> | null> | null = null;
  /** A credential change the safety net is still judging (one at a time). */
  private judgingToken = false;
  /** The last changed token judged NOT to be this login's — not asked about again. */
  private notThisLogin: string | null = null;

  constructor(
    cb: ClaudeLoginCallbacks,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
    deps: ClaudeLoginDeps = defaultDeps,
    stageDeadlines: LoginStageDeadlines = DEFAULT_LOGIN_STAGE_DEADLINES,
  ) {
    this.cb = cb;
    this.timeoutMs = timeoutMs;
    this.deps = deps;
    this.stageDeadlines = stageDeadlines;
  }

  /** Spawn the disposable login PTY and begin the boot → /login sequence. */
  start(binaryPathOverride?: string): void {
    if (this.phase !== 'idle') return;
    this.phase = 'booting';
    // Snapshot the pre-login token (and learn its owner while it is still live — the pre-login
    // re-snapshot has just put it in the ledger, so this is normally a local answer).
    this.priorToken = this.deps.readToken();
    if (this.priorToken) {
      this.priorOwner = this.deps.lookupOwner(this.priorToken).then((r) => r.owner, () => null);
    }
    try {
      const spawned = cliSessionPool.spawnClaude({
        cwd: claudeLoginCwd(),
        args: [],
        cols: CLI_SCREEN_COLS,
        rows: CLI_SCREEN_ROWS,
        extraEnv: { BROWSER: 'none' },
        // RU-06.1 v2 verify15 new-A: this PTY only runs the OAuth login, so it must not inherit
        // the server's API key — an unseen key makes the engine ask "use this API key?" after the
        // trust prompt, and the boot sequence would type `/login` + Enter into that choice.
        removeEnv: ['ANTHROPIC_API_KEY'],
        binaryPathOverride,
      });
      this.handle = spawned.handle;
      this.pty = spawned.pty;
    } catch (err) {
      this.fail('start-failed', `Failed to start login session: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    cliSessionPool.registerDisposer(this.handle, () => this.teardown());

    this.pty.onData((data: string) => this.onData(data));
    this.pty.onExit(({ exitCode }) => {
      // The interactive REPL should not exit before login completes. An early exit means a
      // spawn/auth failure — but if we're already completing/done, this is our own kill.
      if (this.phase === 'completing' || this.phase === 'done' || this.settled) return;
      this.fail('exited-early', `claude CLI exited (code ${exitCode}) before login completed`);
    });

    this.timeoutTimer = setTimeout(() => this.fail('timeout', 'Login timed out'), this.timeoutMs);
    this.armStageDeadline(this.stageDeadlines.methodPromptMs, 'the login-method menu');
  }

  /** Inject the chosen login method (1/2/3) into the menu (digit + Enter). */
  selectMethod(method: LoginMethod): void {
    if (this.phase !== 'method-select' || !this.pty) return;
    this.phase = 'awaiting-url';
    this.armStageDeadline(this.stageDeadlines.codePromptMs, 'the "Paste code here" prompt');
    try {
      this.pty.write(String(method));
      setTimeout(() => {
        if (this.settled || !this.pty) return;
        this.pty.write('\r');
      }, KEY_GAP_MS);
    } catch (err) {
      this.fail('input-failed', `Failed to select login method: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Write the user-supplied auth code to the PTY and begin watching for credentials. */
  submitCode(code: string): void {
    if (this.phase !== 'code-input' || !this.pty) return;
    // eslint-disable-next-line no-control-regex -- strip CR/LF/ESC so the code can't premature-submit or inject keys
    const clean = code.replace(/[\r\n\x1b\x00-\x1f]/g, '').trim();
    if (!clean) {
      this.cb.onError('Empty auth code', 'empty-code');
      return;
    }
    this.phase = 'completing';
    try {
      this.pty.write(clean);
      setTimeout(() => {
        if (this.settled || !this.pty) return;
        this.pty.write('\r');
        this.watchCredentials();
      }, SUBMIT_GAP_MS);
    } catch (err) {
      this.fail('input-failed', `Failed to submit auth code: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Tear down the login PTY + screen model + timers/watchers. Idempotent. */
  dispose(): void {
    // Mark settled BEFORE killing the PTY. dispose() is always an INTENTIONAL teardown — the
    // session was replaced by a new `auth:start` (the user re-picked a method / went back), or
    // its socket went away, or it already completed/failed. Killing the PTY fires `onExit`, and
    // without this flag that handler would mistake the intentional kill for a crash and emit a
    // spurious `claude CLI exited (code 129)` failure into the (now unrelated) UI. Setting
    // `settled` first makes onExit a no-op. Harmless when complete()/fail() already set it.
    this.settled = true;
    this.disposed = true;
    if (this.handle) {
      cliSessionPool.dispose(this.handle); // runs teardown() via the registered disposer
    } else {
      this.teardown();
    }
  }

  // ── internals ──

  private onData(data: string): void {
    if (this.settled) return;
    this.screen.write(data);
    this.rawAccum += data;
    // Bound memory on a pathological run; the URL block is far smaller than this window.
    if (this.rawAccum.length > 512 * 1024) this.rawAccum = this.rawAccum.slice(-256 * 1024);

    if (!this.injectedLogin) {
      this.bootBuffer += data;
      if (this.bootBuffer.includes(LOGIN_INPUT_MARKER) || detectTrustPrompt(this.bootBuffer)) {
        if (this.bootSettleTimer) clearTimeout(this.bootSettleTimer);
        this.bootSettleTimer = setTimeout(() => this.afterBootSettle(), BOOT_SETTLE_MS);
      }
      return;
    }
    void this.screen.flush().then(() => this.consumeGrid());
  }

  private afterBootSettle(): void {
    if (this.injectedLogin || this.settled || !this.pty) return;
    void this.screen.flush().then(() => {
      if (this.injectedLogin || this.settled || !this.pty) return;
      const text = this.screen.readScreenText();
      // Accept the trust prompt (if present) and re-wait for the input box (AC2). Once confirmed,
      // a grid still showing it is only waiting for the REPL's repaint.
      if (detectTrustPrompt(text)) {
        if (!this.trustAccepted) this.answerTrustPrompt(text);
        return; // the next frame re-arms the settle timer
      }
      // `❯` alone is no input box — the first-run theme picker and other selection lists paint it
      // too, and `/login` + Enter on the theme picker confirmed a theme and moved its onboarding on
      // to a login menu this session does not recognize (RU-06.1 v2 verify17 new-A). Only a
      // verified input box gets the keys; on anything else press nothing — the next frame re-arms
      // this check, and the method-menu deadline ends a screen that never becomes one.
      if (classifyPreInjectScreen(this.screen.readGrid()) !== 'input-box') return;
      // Input box ready → inject `/login` (typed, Enter as a separate bracketed-paste-safe write).
      this.injectedLogin = true;
      this.phase = 'method-select';
      this.bootBuffer = '';
      try {
        this.pty.write('/login');
        setTimeout(() => {
          if (this.settled || !this.pty) return;
          this.pty.write('\r');
        }, SUBMIT_GAP_MS);
      } catch (err) {
        this.fail('input-failed', `Failed to inject /login: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  /**
   * One step toward "Yes, I trust this folder" (RU-06.1 v2 verify9 new-1): Enter only once the
   * cursor sits on that row, else one arrow key toward it and a re-read. The option order is read
   * off the screen, not assumed — v2.1.310 puts "No, exit" first and selected, so the old blind
   * Enter made the engine exit. A screen without that row, or a cursor that does not get there,
   * fails the login instead of pressing Enter on whatever is selected.
   */
  private answerTrustPrompt(text: string): void {
    if (!this.pty) return;
    const move = trustPromptMove(text);
    if (move === null) {
      this.fail('trust-prompt', 'Could not accept the folder trust prompt: no "Yes, I trust this folder" choice on screen');
      return;
    }
    if (move === 'confirm') {
      this.trustAccepted = true;
      // The prompt's own `❯` is not the REPL's input box: wait for the box to be painted anew.
      this.bootBuffer = '';
      this.pty.write('\r');
      return;
    }
    if (this.trustMoves >= TRUST_MAX_MOVES) {
      this.fail('trust-prompt', 'Could not accept the folder trust prompt: the selection did not reach "Yes, I trust this folder"');
      return;
    }
    this.trustMoves++;
    this.pty.write(move === 'down' ? '\x1b[B' : '\x1b[A');
    // Re-read even if the key repaints nothing; a repaint re-arms this sooner (onData).
    if (this.bootSettleTimer) clearTimeout(this.bootSettleTimer);
    this.bootSettleTimer = setTimeout(() => this.afterBootSettle(), TRUST_RECHECK_MS);
  }

  private consumeGrid(): void {
    if (this.settled) return;
    const text = this.screen.readScreenText();

    // The attempt's own outcome line (RU-06.1 v2 #16). Success only after the code went in;
    // a failure (e.g. "OAuth error: …") ends the session at whichever step it appears.
    if (this.phase === 'awaiting-url' || this.phase === 'code-input' || this.phase === 'completing') {
      const outcome = detectLoginOutcome(text);
      if (outcome?.kind === 'failure') {
        this.fail('login-rejected', outcome.detail);
        return;
      }
      if (outcome?.kind === 'success' && this.phase === 'completing') {
        this.complete();
        return;
      }
    }

    // Login-method menu → signal the client to present the 3 options (once).
    if (!this.methodPrompted && this.phase === 'method-select' && detectLoginMethodPrompt(text)) {
      this.methodPrompted = true;
      this.clearStageDeadline();
      this.cb.onMethodPrompt();
      return;
    }

    // OAuth URL — extracted from the RAW stream (the grid corrupts the long URL). Emit once.
    if (!this.urlEmitted && (this.phase === 'awaiting-url' || this.phase === 'code-input')) {
      const url = extractOAuthUrl(this.rawAccum);
      if (url) {
        this.urlEmitted = true;
        this.cb.onUrl(url);
      }
    }

    // "Paste code here" prompt → signal the client to show the code input (once).
    if (!this.codePrompted && (this.phase === 'awaiting-url' || this.phase === 'code-input') && detectCodePrompt(text)) {
      this.codePrompted = true;
      this.phase = 'code-input';
      this.clearStageDeadline();
      this.cb.onCodePrompt();
    }
  }

  /** Start (or replace) the deadline for an engine-driven step — see {@link LoginStageDeadlines}. */
  private armStageDeadline(ms: number, expected: string): void {
    this.clearStageDeadline();
    this.stageTimer = setTimeout(() => {
      this.stageTimer = null;
      this.failUnexpectedScreen(expected, ms);
    }, ms);
  }

  private clearStageDeadline(): void {
    if (this.stageTimer) {
      clearTimeout(this.stageTimer);
      this.stageTimer = null;
    }
  }

  /**
   * An engine-driven step did not reach its screen in time: fail with the screen the login was
   * stuck on in the server log. Only reached before the code is submitted, so the screen holds no
   * secret (at most the OAuth link the client was already sent).
   */
  private failUnexpectedScreen(expected: string, ms: number): void {
    if (this.settled) return;
    void this.screen.flush().then(() => {
      if (this.settled) return;
      const screenText = this.screen.readGrid().map((row) => row.trimEnd()).filter((row) => row.length > 0).join('\n');
      log.warn(`login: ${expected} did not appear within ${Math.round(ms / 1000)}s; the screen showed:\n${screenText || '(blank)'}`);
      this.fail('unexpected-screen', `Login stopped on an unexpected screen: ${expected} did not appear`);
    });
  }

  /**
   * The safety net behind the success line (RU-06.1 v2 #16, owner decision 2026-10-28): the
   * credential changed AND the new token is another account's than the one logged in before (or
   * nobody was). The shared file is rewritten by others too, so a change alone proves nothing: a
   * resident engine renews the SAME account's token (owner unchanged → not this login), and a
   * switch plants a token the ledger already holds (→ not a login at all). An owner that cannot be
   * learned yet is asked again on a later poll — the lookup remembers a failure for a minute, so
   * this cannot burst. fs.watch is the low-latency trigger, the poll the deterministic fallback.
   */
  private watchCredentials(): void {
    if (this.settled) return;
    const check = () => {
      if (this.settled || this.judgingToken) return;
      const token = this.deps.readToken();
      if (!token || token === this.priorToken || token === this.notThisLogin) return;
      this.judgingToken = true;
      void this.isNewAccountsToken(token).then((verdict) => {
        this.judgingToken = false;
        if (verdict === true) this.complete();
        else if (verdict === false) this.notThisLogin = token;
      });
    };
    try {
      this.credWatcher = watch(credentialsDir(), () => check());
    } catch {
      // Directory may not exist yet — the poll loop covers it.
    }
    this.credPollTimer = setInterval(check, CREDENTIALS_POLL_MS);
    check();
  }

  /** True: another account's fresh token; false: not this login's; null: cannot tell yet. */
  private async isNewAccountsToken(token: string): Promise<boolean | null> {
    try {
      const fresh = await this.deps.lookupOwner(token);
      if (fresh.stored) return false;
      if (this.priorToken === null) return true;
      if (!fresh.owner) return null;
      let prior = await this.priorOwner;
      if (!prior) {
        prior = (await this.deps.lookupOwner(this.priorToken)).owner;
        if (prior) this.priorOwner = Promise.resolve(prior);
      }
      if (!prior) return null;
      const same = sameAccount(prior, fresh.owner);
      return same === null ? null : !same;
    } catch (err) {
      log.warn(`login: credential owner check failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private complete(): void {
    if (this.settled) return;
    this.settled = true;
    this.phase = 'done';
    // Invalidate the rate-limit probe's cached (logged-out) token so it re-reads the new file.
    rateLimitProbeService.invalidateTokenCache();
    void (async () => {
      let account: AccountInfo | null = null;
      try {
        account = await accountInfoService.refresh();
      } catch {
        account = null;
      }
      try {
        await this.cb.onLoginFinished(account);
      } catch (err) {
        log.warn(`login outcome handling failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!this.disposed) this.cb.onComplete(account);
    })().finally(() => this.dispose());
  }

  private fail(reason: ClaudeLoginErrorReason, message: string): void {
    if (this.settled) return;
    this.settled = true;
    this.phase = 'error';
    log.warn(`login failed: ${message}`);
    this.cb.onError(message, reason);
    this.dispose();
  }

  private teardown(): void {
    this.handle = null;
    this.pty = null;
    if (this.bootSettleTimer) {
      clearTimeout(this.bootSettleTimer);
      this.bootSettleTimer = null;
    }
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    this.clearStageDeadline();
    if (this.credPollTimer) {
      clearInterval(this.credPollTimer);
      this.credPollTimer = null;
    }
    try {
      this.credWatcher?.close();
    } catch {
      /* ignore */
    }
    this.credWatcher = null;
    try {
      this.screen.dispose();
    } catch {
      /* ignore */
    }
  }
}
