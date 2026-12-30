/**
 * Story BS-50: Google sign-in and the few Drive calls a Google Drive backup destination needs.
 *
 *  · Sign-in is the OAuth 2.0 device authorization flow: the screen shows a short code and
 *    `google.com/device`, the person approves on any device, and the server collects the
 *    tokens. No redirect URI is involved — Hammoc servers live at addresses no OAuth client
 *    could pre-register, and are often driven from a phone.
 *  · The device code and every token stay on the server. A sign-in in progress (or finished
 *    but not saved yet) is held in memory under an opaque login id for a few minutes.
 *  · The stored secret is the refresh token alone (backup credentials file). Access tokens
 *    live in memory only and are refreshed here — before every restic call too, so a refused
 *    sign-in is judged in words instead of surfacing as restic retrying HTTP 500s (measured).
 *  · Drive calls are plain HTTPS from this process — Hammoc still never runs rclone itself.
 */

import { randomUUID } from 'node:crypto';
import type { BackupGdriveFolder } from '@hammoc/shared';
import { GDRIVE_SCOPE, type GdriveRcloneToken } from '../utils/backupGdriveRemote.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('googleDriveAuth');

/**
 * The Hammoc OAuth client ("TVs and Limited Input devices" type, Google Cloud project "Hammoc",
 * drive.file scope only, published to production). Google treats an installed app's client secret as not
 * secret: such an app cannot keep one, so it ships in the build like the ID.
 */
const HAMMOC_GOOGLE_CLIENT_ID = '1069558305709-oec0t6a07ldj437v86alk2hi7n4m9g2p.apps.googleusercontent.com';
const HAMMOC_GOOGLE_CLIENT_SECRET = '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';

export interface GoogleOAuthClient {
  clientId: string;
  clientSecret: string;
}

/**
 * The OAuth client in effect — an env pair (development) replaces the shipped constants as a
 * whole: an ID from one client and the secret of another never mix, so half a pair is no client.
 */
export function googleOAuthClient(env: NodeJS.ProcessEnv = process.env): GoogleOAuthClient | null {
  const envId = env.HAMMOC_GOOGLE_CLIENT_ID?.trim();
  const envSecret = env.HAMMOC_GOOGLE_CLIENT_SECRET?.trim();
  const [clientId, clientSecret] = envId || envSecret
    ? [envId, envSecret]
    : [HAMMOC_GOOGLE_CLIENT_ID, HAMMOC_GOOGLE_CLIENT_SECRET];
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

const DEVICE_CODE_URL = 'https://oauth2.googleapis.com/device/code';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SCOPE_URL = `https://www.googleapis.com/auth/${GDRIVE_SCOPE}`;

/** Every Google request is capped — a status screen or a backup round must not hang on it. */
const REQUEST_TIMEOUT_MS = 20_000;
/** A cached access token is reused only while it has at least this long left. */
const ACCESS_TOKEN_MARGIN_MS = 5 * 60_000;
/**
 * A restic round re-asks Google when the token was last confirmed longer ago than this. The
 * screen's Drive calls may ride the cached token until near expiry (Google answers a revoked one
 * there in words), but restic cannot: through the connector a revoked token only shows as
 * retried HTTP 500s with no cause, so a round must find out from Google first.
 */
const RUN_TOKEN_MAX_AGE_MS = 60_000;
/** How often unsaved and expired sign-ins are dropped while any exist. */
const SWEEP_INTERVAL_MS = 60_000;
/** A finished sign-in waits this long to be saved before it is forgotten. */
const FINISHED_LOGIN_TTL_MS = 15 * 60_000;
/** Drive folder listing: pages of 1000, at most this many (a repository's folders are few hundred). */
const MAX_LIST_PAGES = 20;

export type GdriveAuthFailure = 'not-configured' | 'signed-out' | 'network' | 'unknown';

export class GdriveAuthError extends Error {
  constructor(
    readonly reason: GdriveAuthFailure,
    message: string,
  ) {
    super(message);
    this.name = 'GdriveAuthError';
  }
}

type PendingLogin =
  | { state: 'pending'; deviceCode: string; intervalMs: number; nextPollAt: number; expiresAt: number }
  | { state: 'done'; refreshToken: string; account?: string; folders: BackupGdriveFolder[]; expiresAt: number };

export type LoginPoll =
  | { state: 'pending' }
  | { state: 'done'; account?: string; folders: BackupGdriveFolder[] }
  | { state: 'denied' | 'expired' | 'unknown-login' }
  | { state: 'failed'; reason: 'network' | 'unknown'; errorMessage?: string };

export interface GoogleDriveAuthDeps {
  fetch: typeof fetch;
  now: () => number;
  client: () => GoogleOAuthClient | null;
}

export class GoogleDriveAuthService {
  private readonly logins = new Map<string, PendingLogin>();
  private readonly polling = new Map<string, Promise<LoginPoll>>();
  /** `checkedAt` = when Google last confirmed the refresh token by handing out this access token. */
  private readonly accessTokens = new Map<string, { accessToken: string; expiresAt: number; checkedAt: number }>();
  /** One refresh at a time per refresh token — concurrent rounds share it. */
  private readonly refreshing = new Map<string, Promise<{ accessToken: string; expiresAt: number }>>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly deps: GoogleDriveAuthDeps = {
      fetch: (...args) => fetch(...args),
      now: () => Date.now(),
      client: () => googleOAuthClient(),
    },
  ) {}

  isConfigured(): boolean {
    return this.deps.client() !== null;
  }

  // ── sign-in ──

  async startLogin(): Promise<
    | { ok: true; loginId: string; userCode: string; verificationUrl: string; expiresAt: number; intervalMs: number }
    | { ok: false; reason: 'not-configured' | 'network' | 'unknown'; errorMessage?: string }
  > {
    const client = this.deps.client();
    if (!client) return { ok: false, reason: 'not-configured' };
    this.sweep();
    let body: Record<string, unknown>;
    try {
      body = await this.postForm(DEVICE_CODE_URL, { client_id: client.clientId, scope: SCOPE_URL });
    } catch (err) {
      return { ok: false, ...failureOf(err) };
    }
    const deviceCode = str(body.device_code);
    const userCode = str(body.user_code);
    const verificationUrl = str(body.verification_url) ?? str(body.verification_uri);
    if (!deviceCode || !userCode || !verificationUrl) {
      return { ok: false, reason: 'unknown', errorMessage: errorText(body) ?? 'unexpected device-code response' };
    }
    const now = this.deps.now();
    const intervalMs = Math.max(1, num(body.interval) ?? 5) * 1000;
    const expiresAt = now + Math.max(60, num(body.expires_in) ?? 1800) * 1000;
    const loginId = randomUUID();
    this.logins.set(loginId, { state: 'pending', deviceCode, intervalMs, nextPollAt: now + intervalMs, expiresAt });
    this.armSweep();
    return { ok: true, loginId, userCode, verificationUrl, expiresAt, intervalMs };
  }

  /**
   * Where a sign-in stands. Google is asked at most once per its interval, however often the
   * screen (or several screens) ask; concurrent polls share one request.
   */
  pollLogin(loginId: string): Promise<LoginPoll> {
    const inFlight = this.polling.get(loginId);
    if (inFlight) return inFlight;
    const poll = this.pollOnce(loginId).finally(() => this.polling.delete(loginId));
    this.polling.set(loginId, poll);
    return poll;
  }

  private async pollOnce(loginId: string): Promise<LoginPoll> {
    this.sweep();
    const login = this.logins.get(loginId);
    if (!login) return { state: 'unknown-login' };
    if (login.state === 'done') return { state: 'done', ...(login.account ? { account: login.account } : {}), folders: login.folders };
    const now = this.deps.now();
    if (now < login.nextPollAt) return { state: 'pending' };
    const client = this.deps.client();
    if (!client) return { state: 'failed', reason: 'unknown', errorMessage: 'Google client is not configured' };

    let body: Record<string, unknown>;
    let status: number;
    try {
      ({ body, status } = await this.request(TOKEN_URL, {
        method: 'POST',
        form: {
          client_id: client.clientId,
          client_secret: client.clientSecret,
          device_code: login.deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        },
      }));
    } catch (err) {
      login.nextPollAt = this.deps.now() + login.intervalMs;
      const failure = failureOf(err);
      return { state: 'failed', reason: failure.reason === 'network' ? 'network' : 'unknown', ...(failure.errorMessage ? { errorMessage: failure.errorMessage } : {}) };
    }
    const error = str(body.error);
    if (error === 'authorization_pending') {
      login.nextPollAt = this.deps.now() + login.intervalMs;
      return { state: 'pending' };
    }
    if (error === 'slow_down') {
      login.intervalMs += 5000;
      login.nextPollAt = this.deps.now() + login.intervalMs;
      return { state: 'pending' };
    }
    if (error === 'access_denied') {
      this.logins.delete(loginId);
      return { state: 'denied' };
    }
    if (error === 'expired_token') {
      this.logins.delete(loginId);
      return { state: 'expired' };
    }
    // Cancelled while Google was answering: the sign-in stays gone, whatever Google said.
    if (this.logins.get(loginId) !== login) return { state: 'unknown-login' };
    const accessToken = str(body.access_token);
    const refreshToken = str(body.refresh_token);
    if (status >= 400 || !accessToken || !refreshToken) {
      this.logins.delete(loginId);
      return { state: 'failed', reason: 'unknown', errorMessage: errorText(body) ?? `token endpoint answered ${status}` };
    }
    this.rememberAccessToken(refreshToken, accessToken, num(body.expires_in));

    // Account and folders are read once, here, so the screen's next step needs no round-trip.
    // Either failing does not undo the sign-in: the account is display-only and the list can
    // be read again.
    const [account, folders] = await Promise.all([
      this.readAccount(accessToken).catch(() => undefined),
      this.listFoldersWith(accessToken).catch((err) => {
        log.warn(`folder listing after sign-in failed: ${err instanceof Error ? err.message : String(err)}`);
        return [] as BackupGdriveFolder[];
      }),
    ]);
    if (this.logins.get(loginId) !== login) return { state: 'unknown-login' };
    this.logins.set(loginId, {
      state: 'done',
      refreshToken,
      ...(account ? { account } : {}),
      folders,
      expiresAt: this.deps.now() + FINISHED_LOGIN_TTL_MS,
    });
    return { state: 'done', ...(account ? { account } : {}), folders };
  }

  /** A finished sign-in's refresh token and account — what a destination save stores. */
  finishedLogin(loginId: string): { refreshToken: string; account?: string } | null {
    this.sweep();
    const login = this.logins.get(loginId);
    if (login?.state !== 'done') return null;
    return { refreshToken: login.refreshToken, ...(login.account ? { account: login.account } : {}) };
  }

  /** Forget a sign-in — the screen cancelled it, or a save has stored its token. */
  cancelLogin(loginId: string): void {
    this.logins.delete(loginId);
  }

  /** Drop every cached access token — the stored sign-in was replaced or removed. */
  forgetAccessTokens(): void {
    this.accessTokens.clear();
  }

  // ── tokens ──

  /**
   * A working access token for `refreshToken`, refreshed when the cached one is close to
   * expiry. Throws {@link GdriveAuthError}: `signed-out` when Google refuses the refresh token
   * (revoked, expired, wrong client), `network` when Google cannot be reached.
   */
  async accessToken(
    refreshToken: string | undefined,
    options: { maxAgeMs?: number } = {},
  ): Promise<{ accessToken: string; expiresAt: number }> {
    if (!refreshToken) throw new GdriveAuthError('signed-out', 'no Google sign-in stored');
    const now = this.deps.now();
    const cached = this.accessTokens.get(refreshToken);
    if (
      cached &&
      cached.expiresAt - now > ACCESS_TOKEN_MARGIN_MS &&
      (options.maxAgeMs === undefined || now - cached.checkedAt < options.maxAgeMs)
    ) {
      return { accessToken: cached.accessToken, expiresAt: cached.expiresAt };
    }
    const inFlight = this.refreshing.get(refreshToken);
    if (inFlight) return inFlight;
    const refresh = this.refresh(refreshToken).finally(() => this.refreshing.delete(refreshToken));
    this.refreshing.set(refreshToken, refresh);
    return refresh;
  }

  private async refresh(refreshToken: string): Promise<{ accessToken: string; expiresAt: number }> {
    const client = this.deps.client();
    if (!client) throw new GdriveAuthError('not-configured', 'Google client is not configured');
    const { body, status } = await this.request(TOKEN_URL, {
      method: 'POST',
      form: {
        client_id: client.clientId,
        client_secret: client.clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      },
    });
    const accessToken = str(body.access_token);
    if (status >= 400 || !accessToken) {
      const error = str(body.error);
      // invalid_grant = the refresh token is dead; invalid_client / unauthorized_client = it
      // belongs to another OAuth client (e.g. a build with different credentials). Signing in
      // again is the remedy for all three.
      if (error === 'invalid_grant' || error === 'invalid_client' || error === 'unauthorized_client') {
        this.accessTokens.delete(refreshToken);
        throw new GdriveAuthError('signed-out', `Google refused the stored sign-in (${error})`);
      }
      throw new GdriveAuthError('unknown', errorText(body) ?? `token endpoint answered ${status}`);
    }
    return this.rememberAccessToken(refreshToken, accessToken, num(body.expires_in));
  }

  /** The token rclone gets: a fresh access token plus the refresh token, for long rounds. */
  async rcloneToken(refreshToken: string | undefined): Promise<GdriveRcloneToken> {
    const { accessToken, expiresAt } = await this.accessToken(refreshToken, { maxAgeMs: RUN_TOKEN_MAX_AGE_MS });
    return { accessToken, refreshToken: refreshToken as string, expiresAt };
  }

  private rememberAccessToken(refreshToken: string, accessToken: string, expiresInSec: number | undefined) {
    const now = this.deps.now();
    const expiresAt = now + Math.max(60, expiresInSec ?? 3600) * 1000;
    this.accessTokens.set(refreshToken, { accessToken, expiresAt, checkedAt: now });
    return { accessToken, expiresAt };
  }

  // ── Drive ──

  /** Top-level folders this app created — the only folders a `drive.file` sign-in sees. */
  async listFolders(refreshToken: string | undefined): Promise<BackupGdriveFolder[]> {
    const { accessToken } = await this.accessToken(refreshToken);
    return this.listFoldersWith(accessToken);
  }

  /** Create a folder at the top of My Drive. */
  async createFolder(refreshToken: string | undefined, name: string): Promise<BackupGdriveFolder> {
    const { accessToken } = await this.accessToken(refreshToken);
    const { body, status } = await this.request(`${DRIVE_API}/files?fields=id,name`, {
      method: 'POST',
      bearer: accessToken,
      json: { name, mimeType: FOLDER_MIME },
    });
    const id = str(body.id);
    if (status >= 400 || !id) throw driveError(status, body);
    return { id, name: str(body.name) ?? name };
  }

  private async readAccount(accessToken: string): Promise<string | undefined> {
    const { body, status } = await this.request(`${DRIVE_API}/about?fields=user(emailAddress)`, { bearer: accessToken });
    if (status >= 400) return undefined;
    const user = body.user as Record<string, unknown> | undefined;
    return str(user?.emailAddress);
  }

  /**
   * Every folder the app can see, then only those whose parent is not another of them. Under
   * `drive.file` that is exactly the folders Hammoc created as backup roots — the repository's
   * own folders (`hammoc/`, `data/`…) sit inside one and drop out — wherever the owner has
   * since moved them in the Drive.
   */
  private async listFoldersWith(accessToken: string): Promise<BackupGdriveFolder[]> {
    const all: Array<{ id: string; name: string; parents: string[] }> = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const query = new URLSearchParams({
        q: `mimeType='${FOLDER_MIME}' and trashed=false`,
        fields: 'nextPageToken,files(id,name,parents)',
        pageSize: '1000',
        spaces: 'drive',
        ...(pageToken ? { pageToken } : {}),
      });
      const { body, status } = await this.request(`${DRIVE_API}/files?${query.toString()}`, { bearer: accessToken });
      if (status >= 400) throw driveError(status, body);
      for (const file of (body.files as Array<Record<string, unknown>> | undefined) ?? []) {
        const id = str(file.id);
        if (!id) continue;
        all.push({ id, name: str(file.name) ?? id, parents: Array.isArray(file.parents) ? file.parents.filter((p): p is string => typeof p === 'string') : [] });
      }
      pageToken = str(body.nextPageToken);
      if (!pageToken) break;
    }
    const ids = new Set(all.map((folder) => folder.id));
    return all
      .filter((folder) => !folder.parents.some((parent) => ids.has(parent)))
      .map(({ id, name }) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // ── plumbing ──

  private async postForm(url: string, form: Record<string, string>): Promise<Record<string, unknown>> {
    const { body, status } = await this.request(url, { method: 'POST', form });
    if (status >= 400) throw new GdriveAuthError('unknown', errorText(body) ?? `${url} answered ${status}`);
    return body;
  }

  private async request(
    url: string,
    options: { method?: 'GET' | 'POST'; form?: Record<string, string>; json?: unknown; bearer?: string },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers: Record<string, string> = { accept: 'application/json' };
    let body: string | undefined;
    if (options.form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(options.form).toString();
    } else if (options.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.json);
    }
    if (options.bearer) headers.authorization = `Bearer ${options.bearer}`;
    let response: Response;
    try {
      response = await this.deps.fetch(url, {
        method: options.method ?? 'GET',
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new GdriveAuthError('network', err instanceof Error ? err.message : String(err));
    }
    const text = await response.text().catch(() => '');
    let parsed: Record<string, unknown> = {};
    try {
      const value = text ? (JSON.parse(text) as unknown) : {};
      if (value && typeof value === 'object') parsed = value as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    return { status: response.status, body: parsed };
  }

  /** Drop expired sign-ins (pending past their code's life, finished but never saved). */
  private sweep(): void {
    const now = this.deps.now();
    for (const [id, login] of this.logins) if (login.expiresAt <= now) this.logins.delete(id);
  }

  /**
   * Sweep on a clock while any sign-in is held, so an abandoned one (and a finished one's refresh
   * token) leaves memory at its expiry even when no further Google call comes. Unref'd — it never
   * keeps the process alive — and it stops itself once nothing is held.
   */
  private armSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.sweep();
      if (this.logins.size === 0 && this.sweepTimer) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  resetForTests(): void {
    this.logins.clear();
    this.polling.clear();
    this.accessTokens.clear();
    this.refreshing.clear();
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Google's own words for an error body — `error_description`, a Drive `error.message`, or the code. */
function errorText(body: Record<string, unknown>): string | undefined {
  const nested = body.error as Record<string, unknown> | string | undefined;
  if (typeof nested === 'object' && nested) return str(nested.message);
  return str(body.error_description) ?? str(nested);
}

function driveError(status: number, body: Record<string, unknown>): GdriveAuthError {
  // 401 on a token that was just refreshed: the grant no longer covers Drive — sign in again.
  return new GdriveAuthError(status === 401 ? 'signed-out' : 'unknown', errorText(body) ?? `Drive answered ${status}`);
}

function failureOf(err: unknown): { reason: 'network' | 'unknown' | 'not-configured'; errorMessage?: string } {
  if (err instanceof GdriveAuthError) {
    return {
      reason: err.reason === 'network' || err.reason === 'not-configured' ? err.reason : 'unknown',
      errorMessage: err.message,
    };
  }
  return { reason: 'unknown', errorMessage: err instanceof Error ? err.message : String(err) };
}

export const googleDriveAuthService = new GoogleDriveAuthService();
