/**
 * Rate Limit Probe Service
 * Reads OAuth credentials from ~/.claude/.credentials.json and calls
 * the Anthropic OAuth usage API to retrieve subscription rate limit data.
 * Supports periodic polling with broadcast callback for real-time updates.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { SubscriptionRateLimit, ScopedRateLimitWindow, ExtraUsageCredit, ApiHealthStatus } from '@hammoc/shared';
import { accountStorageService } from './accountStorageService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('rateLimitProbe');

// Raw shapes of the usage API's credit blocks (see parseCredit).
type RawMoney = { amount_minor?: number; currency?: string; exponent?: number } | null | undefined;
type RawSpend = {
  used?: RawMoney;
  limit?: RawMoney;
  percent?: number | null;
  enabled?: boolean;
  disabled_reason?: string | null;
} | null | undefined;
type RawExtraUsage = {
  is_enabled?: boolean;
  monthly_limit?: number | null;
  used_credits?: number | null;
  utilization?: number | null;
  currency?: string | null;
  decimal_places?: number | null;
  disabled_reason?: string | null;
} | null | undefined;

const USAGE_API_URL = 'https://api.anthropic.com/api/oauth/usage';
const CREDENTIALS_PATH = path.join(os.homedir(), '.claude', '.credentials.json');
const POLL_INTERVAL_MS = 120_000; // 2min polling interval
const MAX_BACKOFF_MS = 1_800_000; // 30min max backoff on 429
const TOKEN_CACHE_TTL_MS = 300_000; // 5min token file cache
// Cross-check window for a screen-scraped usage-limit notice (see isLimitCorroborated).
const LIMIT_CORROBORATION_TTL_MS = 360_000; // 6min — tolerate one missed/backed-off poll
const LIMIT_CORROBORATION_THRESHOLD = 0.9; // a genuine "hit" sits at ~100%; 0.9 leaves cache-lag margin

class RateLimitProbeService {
  private cachedToken: string | null = null;
  private tokenCachedAt = 0;
  // Org UUID for the prepaid-credits endpoint — cached like the token (see readOrganizationUuid).
  private cachedOrgUuid: string | null = null;
  private orgUuidCachedAt = 0;
  private lastProbeResult: SubscriptionRateLimit | null = null;
  private lastProbeAt = 0; // ms timestamp of the last successful probe (for limit corroboration freshness)
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private broadcastFn: ((data: SubscriptionRateLimit) => void) | null = null;
  private healthBroadcastFn: ((data: ApiHealthStatus) => void) | null = null;
  private throttleBroadcastFn: ((throttledUntil: number) => void) | null = null;
  private apiHealthy = true;
  private healthLastCheckedAt = 0;
  private healthLastError: string | null = null;
  private consecutiveThrottles = 0;
  // Bumped by invalidateTokenCache() (account switch / logout). A probe stamps this value at
  // start and its response is DISCARDED when the generation has moved on: usage data carries no
  // account identity, so this stamp is the only way to tell "this belongs to the previous
  // credential" apart. Without it, a slow old-credential response landing after a switch
  // overwrites the new account's usage and gets broadcast to every tab (last-to-finish-wins
  // race — observed in the wild during rapid A→B→A switching).
  private generation = 0;
  // Single in-flight probe shared by concurrent callers of the same generation. The usage
  // endpoint throttles small bursts (measured 2026-07-03: ~5 rapid calls → 429 with
  // retry-after=300s), and one switch alone triggers two callers at once (controller broadcast
  // probe + the client's usage fetch) — deduping keeps a switch at ONE API call.
  private inflightProbe: { gen: number; promise: Promise<SubscriptionRateLimit | null> } | null = null;
  // Server-declared throttle window (epoch ms) parsed from a 429 Retry-After header. Probing
  // inside the window predictably 429s (and may extend it), so probes short-circuit to null
  // until it passes; a one-shot recovery poll fires right at expiry to refill + broadcast.
  private throttledUntil = 0;
  private throttleRecoveryTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Check if the user has OAuth credentials (Claude.ai subscriber).
   * Used to guard features unavailable for subscribers (e.g. max effort).
   */
  hasOAuthCredentials(): boolean {
    return this.readAccessToken() !== null;
  }

  /**
   * Story BS-7: drop the cached access token so the next read re-loads from disk immediately.
   * The token is otherwise cached for {@link TOKEN_CACHE_TTL_MS}; after an in-app login/logout
   * the credentials file just changed, so this keeps usage probing reading the fresh file (AC24)
   * instead of a stale (or just-deleted) token for up to the cache TTL.
   */
  invalidateTokenCache(): void {
    // Invalidate every in-flight probe first: their responses were requested with the previous
    // credential and must not repopulate the cache (or broadcast) after this point.
    this.generation++;
    this.cachedToken = null;
    this.tokenCachedAt = 0;
    // The org UUID belongs to the same credential set — a switch swaps ~/.claude.json too.
    this.cachedOrgUuid = null;
    this.orgUuidCachedAt = 0;
    // The cached usage result was obtained with the old token — drop it too so a logout or account
    // switch doesn't briefly surface the previous credential's usage via getCachedResult().
    this.lastProbeResult = null;
    this.lastProbeAt = 0;
    // Throttle bookkeeping (429 backoff) belonged to the previous credential; reset so the poller
    // resumes its normal cadence for the new one. Worst case (IP-scoped throttle) is one extra 429
    // that immediately re-enters backoff.
    this.consecutiveThrottles = 0;
  }

  /**
   * Read OAuth access token from ~/.claude/.credentials.json
   */
  private readAccessToken(): string | null {
    const now = Date.now();
    if (this.cachedToken && (now - this.tokenCachedAt) < TOKEN_CACHE_TTL_MS) {
      return this.cachedToken;
    }

    try {
      if (!fs.existsSync(CREDENTIALS_PATH)) {
        log.debug('Credentials file not found: %s', CREDENTIALS_PATH);
        return null;
      }
      const raw = fs.readFileSync(CREDENTIALS_PATH, 'utf-8');
      const data = JSON.parse(raw);
      const token = data?.claudeAiOauth?.accessToken;
      if (typeof token === 'string' && token.length > 0) {
        this.cachedToken = token;
        this.tokenCachedAt = now;
        log.debug('OAuth token loaded (length: %d)', token.length);
        return token;
      }
      log.debug('No claudeAiOauth.accessToken in credentials file');
      return null;
    } catch (err) {
      log.debug('Failed to read credentials: %s', err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  /** Shared request options for the OAuth surface (usage + prepaid-credits endpoints). */
  private oauthRequestInit(token: string): RequestInit {
    return {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'User-Agent': 'hammoc/1.0',
      },
      signal: AbortSignal.timeout(5000),
    };
  }

  /**
   * Org UUID for the prepaid-credits endpoint path, read via accountStorageService — the
   * single owner of the CLI identity cache (~/.claude.json `oauthAccount`), which it swaps
   * atomically on account switch. Cached like the token (TTL + cleared by
   * invalidateTokenCache) so the growing config file is not re-parsed on every poll.
   */
  private async readOrganizationUuid(gen: number): Promise<string | null> {
    const now = Date.now();
    // The timestamp gates the cache, not the value — a MISS is cached too (null identity is a
    // stable state until the next login/switch, both of which clear this via
    // invalidateTokenCache), so the growing config file is not re-parsed on every poll.
    if (this.orgUuidCachedAt !== 0 && (now - this.orgUuidCachedAt) < TOKEN_CACHE_TTL_MS) {
      return this.cachedOrgUuid;
    }
    const identity = await accountStorageService.readCliIdentity();
    // Same rule as every other shared-state mutation in the probe path: an identity read that
    // straddled an account switch must not repopulate the just-cleared cache with the OLD
    // credential's org — the next probe would query (or display) the previous account's balance.
    if (gen !== this.generation) return null;
    const uuid = identity?.organizationUuid;
    this.cachedOrgUuid = typeof uuid === 'string' && uuid.length > 0 ? uuid : null;
    this.orgUuidCachedAt = now;
    return this.cachedOrgUuid;
  }

  /**
   * Remaining prepaid credit balance in minor units (negative = overdraft), or null when
   * unavailable (no org UUID, endpoint error/unsupported shape). Mirrors the CLI's own
   * balance fetch: GET .../prepaid/credits → numeric `amount`. Never throws.
   */
  private async fetchPrepaidBalance(
    token: string,
    gen: number,
  ): Promise<{ amountMinor: number; currency: string | null } | null> {
    const orgUuid = await this.readOrganizationUuid(gen);
    if (!orgUuid) return null;
    try {
      const response = await fetch(
        `https://api.anthropic.com/api/oauth/organizations/${orgUuid}/prepaid/credits`,
        this.oauthRequestInit(token),
      );
      if (!response.ok) {
        log.debug('Prepaid balance fetch failed (status: %d)', response.status);
        return null;
      }
      const body = (await response.json()) as { amount?: unknown; currency?: unknown };
      if (!Number.isFinite(body?.amount)) return null;
      return {
        amountMinor: body.amount as number,
        currency: typeof body?.currency === 'string' ? body.currency : null,
      };
    } catch (err) {
      log.debug('Prepaid balance fetch failed: %s', err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  /**
   * Call Anthropic OAuth Usage API and return rate limit data.
   * Returns null on failure (graceful degradation).
   */
  async probe(): Promise<SubscriptionRateLimit | null> {
    // Join an in-flight probe of the same credential generation instead of firing a second API
    // call (see {@link inflightProbe} — the endpoint throttles small bursts hard).
    if (this.inflightProbe && this.inflightProbe.gen === this.generation) {
      return this.inflightProbe.promise;
    }
    const gen = this.generation;
    const promise = this.probeOnce(gen).finally(() => {
      if (this.inflightProbe && this.inflightProbe.promise === promise) this.inflightProbe = null;
    });
    this.inflightProbe = { gen, promise };
    return promise;
  }

  private async probeOnce(gen: number): Promise<SubscriptionRateLimit | null> {
    // Inside a server-declared throttle window every call predictably 429s — don't burn it.
    // Callers get null (UI shows the "checking" state); the scheduled recovery poll refills.
    if (Date.now() < this.throttledUntil) return null;
    // Every shared-state mutation below is guarded on the generation stamp still being
    // current — a probe that straddles an invalidation resolves to null and touches nothing.
    const token = this.readAccessToken();
    if (!token) return null;

    try {
      const response = await fetch(USAGE_API_URL, this.oauthRequestInit(token));
      // A declared Retry-After window is endpoint/IP-scoped, not credential-scoped (the same
      // reason invalidateTokenCache preserves throttledUntil) — record it BEFORE the staleness
      // check. During rapid account switching every probe but the last straddles a switch;
      // discarding their 429s unread left the server ignorant of the very window that burst
      // opened, so clients showed an indefinite "checking…" instead of the honest notice.
      const throttleRecorded = response.status === 429 && this.recordThrottleWindow(response);
      if (gen !== this.generation) return null; // credential switched while in flight — stale

      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          this.cachedToken = null;
          this.tokenCachedAt = 0;
          this.consecutiveThrottles = 0;
          // The token is invalid (e.g. expired/rotated) → the last usage result is no longer
          // trustworthy. Drop it so getCachedResult() doesn't surface a stale figure.
          this.lastProbeResult = null;
          this.lastProbeAt = 0;
          log.debug('Usage API auth failed (status: %d), token cache invalidated', response.status);
          // Auth errors mean the API is reachable, just credentials are invalid
          this.updateApiHealth(true);
        } else if (response.status === 429) {
          if (!throttleRecorded) {
            // No usable Retry-After header — fall back to exponential-backoff guessing.
            this.consecutiveThrottles++;
            log.debug('Usage API rate limited (429), consecutive: %d', this.consecutiveThrottles);
          }
          // 429 means the API is reachable, just throttled
          this.updateApiHealth(true);
        } else {
          this.consecutiveThrottles = 0;
          log.debug('Usage API error (status: %d)', response.status);
          this.updateApiHealth(false, `API returned ${response.status}`);
        }
        return null;
      }

      const body = await response.json();
      if (gen !== this.generation) return null; // credential switched while reading the body
      const result = this.parseUsageResponse(body);

      // The usage response only carries monthly spend; the actual remaining balance lives on
      // the org-scoped prepaid-credits endpoint. Fetched only for accounts with a credit
      // signal (zero extra calls otherwise) and strictly best-effort — a miss leaves
      // balanceMinor absent and the UI falls back to the monthly view.
      if (result?.credit) {
        const balance = await this.fetchPrepaidBalance(token, gen);
        if (gen !== this.generation) return null; // switched while fetching the balance
        // The two endpoints must agree on the money's denomination: the balance is formatted
        // client-side with the SPEND block's currency/exponent, so a prepaid pool reported in a
        // different currency must be dropped rather than rendered 100x off or under the wrong
        // symbol — the balance is the LEADING figure of the whole feature.
        if (balance !== null && (balance.currency === null || balance.currency === result.credit.currency)) {
          result.credit.balanceMinor = balance.amountMinor;
        }
      }

      this.lastProbeResult = result;
      this.lastProbeAt = Date.now();
      this.consecutiveThrottles = 0;
      this.updateApiHealth(true);
      log.debug('Rate limit probe success: 5h=%s, 7d=%s',
        result?.fiveHour?.utilization?.toFixed(2) ?? 'n/a',
        result?.sevenDay?.utilization?.toFixed(2) ?? 'n/a',
      );
      return result;
    } catch (err) {
      if (gen !== this.generation) return null; // stale failure — bookkeeping belongs to the old credential
      const errMsg = err instanceof Error ? err.message : String(err);
      this.consecutiveThrottles = 0;
      log.debug('Usage API fetch failed: %s', errMsg);
      this.updateApiHealth(false, errMsg);
      return null;
    }
  }

  /**
   * Probe immediately and push a successful result to every connected client via the
   * registered broadcast callback (registered by {@link startPolling}; no-op when polling
   * has not started or the probe fails/turns stale). Called right after an account switch so
   * ALL tabs converge on the new account's usage within one round trip instead of waiting up
   * to a full poll interval — bypasses the 429 backoff on purpose (fresh credential).
   */
  async probeAndBroadcast(): Promise<void> {
    try {
      const result = await this.probe();
      if (result && this.broadcastFn) this.broadcastFn(result);
    } catch {
      /* silent — the periodic poller remains the fallback */
    }
  }

  /**
   * Start periodic polling. Calls broadcast function on each successful probe.
   * Safe to call multiple times — only one timer runs at a time.
   */
  startPolling(
    broadcast: (data: SubscriptionRateLimit) => void,
    healthBroadcast?: (data: ApiHealthStatus) => void,
    throttleBroadcast?: (throttledUntil: number) => void,
  ): void {
    this.broadcastFn = broadcast;
    if (healthBroadcast) this.healthBroadcastFn = healthBroadcast;
    if (throttleBroadcast) this.throttleBroadcastFn = throttleBroadcast;
    if (this.pollTimer) return; // already polling

    log.debug('Starting rate limit polling (interval: %dms)', POLL_INTERVAL_MS);

    // Immediate first probe
    this.pollOnce();

    this.pollTimer = setInterval(() => this.pollOnce(), POLL_INTERVAL_MS);
  }

  /**
   * Stop periodic polling.
   */
  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
      log.debug('Rate limit polling stopped');
    }
    if (this.throttleRecoveryTimer) {
      clearTimeout(this.throttleRecoveryTimer);
      this.throttleRecoveryTimer = null;
    }
    this.broadcastFn = null;
    this.healthBroadcastFn = null;
    this.throttleBroadcastFn = null;
  }

  /**
   * Parse a 429's Retry-After into the stand-down window: block probing until it passes,
   * schedule the recovery one-shot, and push the window to every connected client — the
   * regular broadcast channel only carries successes, so a tab parked on the settings page
   * would otherwise never learn WHY the bars are empty. Definite server-declared window
   * (measured: burst → 300s) — no exponential guessing: stand down exactly that long.
   * Returns false when the header is absent/invalid (that 429 takes the backoff path).
   */
  private recordThrottleWindow(response: Response): boolean {
    const retryAfterSec = Number(response.headers.get('retry-after'));
    if (!Number.isFinite(retryAfterSec) || retryAfterSec <= 0) return false;
    this.throttledUntil = Date.now() + retryAfterSec * 1000;
    this.scheduleThrottleRecovery(retryAfterSec * 1000);
    this.throttleBroadcastFn?.(this.throttledUntil);
    log.debug('Usage API rate limited (429), retry-after: %ds', retryAfterSec);
    return true;
  }

  /**
   * One-shot poll right after a Retry-After window expires (small buffer added), so usage
   * refills and broadcasts at the earliest allowed moment instead of the next 2-min tick.
   * Safe to fire anytime: pollOnce re-checks the window and generation-guarded probe rules.
   */
  private scheduleThrottleRecovery(waitMs: number): void {
    if (this.throttleRecoveryTimer) clearTimeout(this.throttleRecoveryTimer);
    this.throttleRecoveryTimer = setTimeout(() => {
      this.throttleRecoveryTimer = null;
      this.pollOnce();
    }, waitMs + 1_000);
    // A pending recovery must never keep the process (or a test worker) alive on its own.
    this.throttleRecoveryTimer.unref?.();
  }

  /**
   * Return last cached probe result (no API call). Deliberately NO stale fallback: usage can
   * change from other devices at any moment, so anything but a live-generation probe result
   * must not be presented as current. When this is null because of a throttle window, callers
   * surface {@link getThrottledUntil} to the user instead.
   */
  getCachedResult(maxAgeMs: number = POLL_INTERVAL_MS * 2): SubscriptionRateLimit | null {
    // Freshness-bounded: polling stops when the last client disconnects, so an unbounded cache
    // would serve an hours-old snapshot as current on the next visit (usage changes from other
    // devices). Older than two poll intervals → treated as absent: REST callers fall through to
    // a live probe and the connect-time emit is skipped (the poll restart refills in seconds).
    if (this.lastProbeAt === 0 || Date.now() - this.lastProbeAt > maxAgeMs) return null;
    return this.lastProbeResult;
  }

  /**
   * Epoch ms until which the usage API refuses queries (server-declared Retry-After window),
   * or null when probing is currently allowed. Lets the UI say "temporarily rate-limited,
   * resumes in ~N min" honestly instead of an indefinite "checking…".
   */
  getThrottledUntil(): number | null {
    return Date.now() < this.throttledUntil ? this.throttledUntil : null;
  }

  /**
   * Cross-check a screen-scraped "usage limit" notice against the authoritative usage numbers.
   * The CLI engine reads the limit notice off the PTY *screen*, which cannot tell the genuine
   * TUI banner apart from the SAME words appearing as ordinary chat content (e.g. a session that
   * once quoted "You've hit your weekly limit · resets …"). This grounds that fragile scrape: a
   * real block sits at ~100% on some window, so when EVERY known window has ample headroom the
   * on-screen text must be content, not a live notice.
   *
   * Returns true (corroborated → caller should fail the turn) when we lack fresh data — null or
   * older than the TTL — so we cannot refute and must preserve prior fail-fast behavior; or when
   * some window is at/above the cap. Returns false (refuted → caller should ignore the scrape)
   * only when fresh data shows every window comfortably below the cap.
   */
  isLimitCorroborated(): boolean {
    const r = this.lastProbeResult;
    const fresh = r !== null && Date.now() - this.lastProbeAt < LIMIT_CORROBORATION_TTL_MS;
    if (!fresh || !r) return true; // no/stale data → cannot refute → trust the scrape (no regression)
    // All window families, including model-scoped weekly caps — a genuine "limit reached" can
    // come from a scoped cap while every general window still shows headroom.
    const utilizations = this.windowUtilizations(r);
    // A result can be non-null with ZERO windows (credit-only response). Headroom can only
    // refute when at least one window was actually observed — otherwise trust the scrape, same
    // as the no-data case (a vacuous max of 0 must not dismiss a genuine limit notice).
    if (utilizations.length === 0) return true;
    return Math.max(...utilizations) >= LIMIT_CORROBORATION_THRESHOLD;
  }

  /**
   * Return cached API health status (no API call).
   * Returns null if no probe has been performed yet.
   */
  getApiHealth(): ApiHealthStatus | null {
    if (this.healthLastCheckedAt === 0) return null;
    return {
      healthy: this.apiHealthy,
      lastCheckedAt: new Date(this.healthLastCheckedAt).toISOString(),
      ...(this.healthLastError && { error: this.healthLastError }),
    };
  }

  private updateApiHealth(healthy: boolean, error?: string): void {
    const changed = this.apiHealthy !== healthy;
    this.apiHealthy = healthy;
    this.healthLastCheckedAt = Date.now();
    this.healthLastError = error ?? null;

    if (changed) {
      log.info('API health changed: %s%s',
        healthy ? 'healthy' : 'unhealthy',
        error ? ` (${error})` : '');
    }

    if (this.healthBroadcastFn) {
      this.healthBroadcastFn(this.getApiHealth()!);
    }
  }

  private pollOnce(): void {
    // Inside a server-declared Retry-After window, polling is pointless (and may extend the
    // window) — the recovery one-shot fires at expiry.
    if (Date.now() < this.throttledUntil) {
      log.debug('Skipping probe (retry-after window: %ds remaining)',
        Math.round((this.throttledUntil - Date.now()) / 1000));
      return;
    }
    // Exponential backoff on consecutive 429s: skip polls until backoff expires.
    // Backoff doubles each time: 4min, 8min, 16min, capped at 30min.
    if (this.consecutiveThrottles > 0) {
      const backoffMs = Math.min(
        POLL_INTERVAL_MS * Math.pow(2, this.consecutiveThrottles),
        MAX_BACKOFF_MS,
      );
      const elapsed = Date.now() - this.healthLastCheckedAt;
      if (elapsed < backoffMs) {
        log.debug('Skipping probe (backoff: %ds remaining)',
          Math.round((backoffMs - elapsed) / 1000));
        return;
      }
    }

    this.probe().then((result) => {
      if (result && this.broadcastFn) {
        this.broadcastFn(result);
      }
    }).catch(() => {/* silent */});
  }

  /**
   * Parse usage API JSON response into SubscriptionRateLimit
   */
  private parseUsageResponse(body: unknown): SubscriptionRateLimit | null {
    type RawWindow = { utilization: number; resets_at?: string | null } | null | undefined;
    type RawScopedLimit = {
      kind?: string;
      percent?: number;
      resets_at?: string;
      scope?: { model?: { id?: string | null; display_name?: string | null } | null } | null;
    };
    const data = body as {
      five_hour?: RawWindow;
      seven_day?: RawWindow;
      seven_day_opus?: RawWindow;
      seven_day_sonnet?: RawWindow;
      limits?: RawScopedLimit[] | null;
      spend?: RawSpend;
      extra_usage?: RawExtraUsage;
    };

    // API returns utilization as a 0-100 percentage; normalize to 0-1. null/absent windows
    // (e.g. seven_day_opus on a plan with no separate Opus cap) are simply omitted — as is a
    // window whose utilization is missing/non-finite: a fabricated NaN/0% window would both
    // suppress the limits[] fallback below AND blind the safety aggregates (NaN >= 0.9 is
    // false, so a genuine limit notice would be "refuted" by garbage).
    const toWindow = (w: RawWindow): NonNullable<SubscriptionRateLimit['fiveHour']> | undefined => {
      if (!w || typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) return undefined;
      const util = w.utilization / 100;
      // reset is string|null on the wire type — normalize a missing/empty timestamp to null
      // instead of leaking '' as a third sentinel.
      return { utilization: util, reset: w.resets_at || null, status: this.getStatus(util) };
    };

    // The API is mid-migration from fixed keys (five_hour, seven_day, seven_day_opus, ...) to the
    // generic limits[] array (kind: session / weekly_all / weekly_scoped). Legacy keys stay the
    // preferred source while they're served; limits[] fills the gaps so the parser survives the
    // day a legacy key stops being populated (the scoped keys already have — observed null with
    // the scoped windows living only in limits[]).
    const limitByKind = (kind: string): { utilization: number; resets_at?: string | null } | undefined => {
      // Same binding-cap rule as pushScoped: among duplicate entries of one kind, the
      // highest-percent one is THE window (position-based .find could hide a saturated one).
      let best: { utilization: number; resets_at?: string | null } | undefined;
      for (const l of data.limits ?? []) {
        if (l?.kind !== kind || !Number.isFinite(l.percent)) continue;
        if (!best || (l.percent as number) > best.utilization) best = { utilization: l.percent as number, resets_at: l.resets_at };
      }
      return best;
    };
    const fiveHour = toWindow(data.five_hour) ?? toWindow(limitByKind('session'));
    const sevenDay = toWindow(data.seven_day) ?? toWindow(limitByKind('weekly_all'));

    // Per-model weekly caps have ONE representation: scopedWeekly. Source preference, not
    // per-item merging — when limits[] carries any weekly_scoped entries it is the complete
    // new-shape list and wins wholesale; only a response WITHOUT them falls back to the legacy
    // seven_day_opus/seven_day_sonnet keys (folded into the same shape). Name-matching two
    // shapes per item would be fragile: nothing guarantees the API labels the same cap "Opus".
    const scopedWeekly: ScopedRateLimitWindow[] = [];
    const pushScoped = (modelName: string, utilization: number, reset: string | null) => {
      // Same-named caps collapse to the BINDING (highest-utilization) one — first-wins could
      // hide a saturated cap behind a low duplicate and blind the safety aggregates.
      const existing = scopedWeekly.find((w) => w.modelName === modelName);
      if (existing) {
        if (utilization > existing.utilization) {
          existing.utilization = utilization;
          existing.reset = reset;
        }
        return;
      }
      scopedWeekly.push({ modelName, utilization, reset });
    };
    for (const entry of data.limits ?? []) {
      // display_name preferred, model id as fallback — a binding cap must not vanish from the
      // safety aggregates (overallStatus, limit corroboration) just because its label is null
      // or EMPTY (|| lets '' fall through to the id, where ?? would not).
      const modelName = entry?.scope?.model?.display_name || entry?.scope?.model?.id;
      if (entry?.kind !== 'weekly_scoped' || !modelName || !Number.isFinite(entry.percent)) continue;
      pushScoped(modelName, (entry.percent as number) / 100, entry.resets_at || null);
    }
    if (scopedWeekly.length === 0) {
      const legacyOpus = toWindow(data.seven_day_opus);
      const legacySonnet = toWindow(data.seven_day_sonnet);
      if (legacyOpus) pushScoped('Opus', legacyOpus.utilization, legacyOpus.reset);
      if (legacySonnet) pushScoped('Sonnet', legacySonnet.utilization, legacySonnet.reset);
    }

    const credit = this.parseCredit(data.spend, data.extra_usage);

    if (!fiveHour && !sevenDay && scopedWeekly.length === 0 && !credit) {
      return null;
    }

    const result: SubscriptionRateLimit = {};
    if (fiveHour) result.fiveHour = fiveHour;
    if (sevenDay) result.sevenDay = sevenDay;
    if (scopedWeekly.length > 0) result.scopedWeekly = scopedWeekly;
    if (credit) result.credit = credit;

    const utilizations = this.windowUtilizations(result);
    result.overallStatus = this.getStatus(utilizations.length > 0 ? Math.max(...utilizations) : 0);

    return result;
  }

  /**
   * Every observed window's utilization, all families — the single enumeration shared by
   * overallStatus and limit corroboration, so a new window family can never reach one
   * aggregate and silently miss the other.
   */
  private windowUtilizations(r: SubscriptionRateLimit): number[] {
    return [
      r.fiveHour?.utilization,
      r.sevenDay?.utilization,
      ...(r.scopedWeekly?.map((w) => w.utilization) ?? []),
    // isFinite, not typeof: a NaN slipping into an aggregate would make Math.max NaN and
    // NaN >= threshold false — silently refuting genuine limit notices with garbage.
    ].filter((u): u is number => Number.isFinite(u));
  }

  /**
   * Extra-usage credit standing. The two raw blocks carry the same standing under different
   * field names — each is normalized to one intermediate and the FIRST one with an actual
   * credit signal wins (a present-but-empty `spend` falls through to a populated `extra_usage`;
   * transitional responses may carry both). Returns undefined when neither block carries any
   * signal (never enabled, nothing spent, no cap, no disabled reason) so the UI omits the
   * section entirely.
   */
  private parseCredit(spend: RawSpend, extraUsage: RawExtraUsage): ExtraUsageCredit | undefined {
    type NormalizedCredit = {
      usedMinor: number;
      limitMinor: number | null;
      /** Raw flag — undefined when the block omitted the field (falls back to the sibling). */
      enabled: boolean | undefined;
      disabledReason: string | null;
      currency: string;
      exponent: number;
      percent: number | null;
    };
    const fromSpend = (): NormalizedCredit | null => spend ? {
      usedMinor: spend.used?.amount_minor ?? 0,
      limitMinor: spend.limit?.amount_minor ?? null,
      enabled: spend.enabled,
      disabledReason: spend.disabled_reason ?? null,
      currency: spend.used?.currency ?? spend.limit?.currency ?? 'USD',
      exponent: spend.used?.exponent ?? spend.limit?.exponent ?? 2,
      percent: typeof spend.percent === 'number' ? spend.percent : null,
    } : null;
    const fromExtraUsage = (): NormalizedCredit | null => extraUsage ? {
      usedMinor: extraUsage.used_credits ?? 0,
      limitMinor: extraUsage.monthly_limit ?? null,
      enabled: extraUsage.is_enabled,
      disabledReason: extraUsage.disabled_reason ?? null,
      currency: extraUsage.currency ?? 'USD',
      exponent: extraUsage.decimal_places ?? 2,
      percent: typeof extraUsage.utilization === 'number' ? extraUsage.utilization : null,
    } : null;
    const hasSignal = (n: NormalizedCredit | null): n is NormalizedCredit =>
      n !== null && (n.enabled === true || n.usedMinor > 0 || n.limitMinor !== null || n.disabledReason !== null);

    const candidates = [fromSpend(), fromExtraUsage()];
    const n = candidates.find(hasSignal);
    if (!n) return undefined;
    // Money fields must stay coherent within one block, but scalar flags can be split across
    // blocks in partial/transitional shapes — a winner that OMITS the flag falls back to the
    // sibling. Without this, a spend block carrying only money would report an actively
    // covering account as disabled and silence the credit alternation.
    const sibling = candidates.find((c) => c !== null && c !== n) ?? null;
    // Tri-state on purpose: true / false / undefined(=neither block carried the flag).
    const enabled = n.enabled ?? sibling?.enabled;
    const percent = n.percent ?? sibling?.percent ?? null;
    // The reason travels WITH the flag semantically — a borrowed enabled:false must bring its
    // sibling's reason along, or the UI degrades "out of credits" to a generic "turned off".
    const disabledReason = n.disabledReason ?? sibling?.disabledReason ?? null;

    const credit: ExtraUsageCredit = {
      usedMinor: n.usedMinor,
      limitMinor: n.limitMinor,
      currency: n.currency,
      exponent: n.exponent,
      enabled,
      disabledReason,
    };
    if (percent !== null) {
      credit.utilization = percent / 100;
    } else if (n.limitMinor !== null) {
      // A zero cap with any spend is saturated, not 0% — only the 0/0 case reads as empty.
      credit.utilization = n.limitMinor > 0 ? n.usedMinor / n.limitMinor : (n.usedMinor > 0 ? 1 : 0);
    }
    return credit;
  }

  private getStatus(utilization: number): string {
    if (utilization >= 0.8) return 'critical';
    if (utilization >= 0.5) return 'warning';
    return 'normal';
  }
}

export const rateLimitProbeService = new RateLimitProbeService();
