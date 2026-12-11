/**
 * rateLimitProbeService Tests
 *
 * Covers the OAuth usage parsing (all windows: 5h + general/Opus/Sonnet weekly) and the
 * usage-limit corroboration guard used by the CLI engine to refute screen-scraped limit
 * false positives. The on-disk credential read and the network fetch are stubbed so probe()
 * is hermetic; Date.now is pinned so the freshness window is deterministic.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { rateLimitProbeService } from '../rateLimitProbeService.js';
import { accountStorageService } from '../accountStorageService.js';

const stubFetch = (body: unknown) =>
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => body })));

describe('rateLimitProbeService', () => {
  let t = 1_000_000;

  beforeEach(() => {
    t = 1_000_000;
    // Bypass the ~/.claude/.credentials.json read so probe() does not depend on a real account.
    vi
      .spyOn(rateLimitProbeService as unknown as { readAccessToken: () => string | null }, 'readAccessToken')
      .mockReturnValue('tok');
    vi.spyOn(Date, 'now').mockImplementation(() => t);
    // Hermetic identity: without this, credit-signal tests would read the REAL ~/.claude.json
    // via the balance path — machine-dependent behavior. Balance tests override per-test.
    vi.spyOn(accountStorageService, 'readCliIdentity').mockResolvedValue(null);
    // Reset EVERY mutable singleton field for order independence — a stale throttle window or
    // cached probe result from a previous test poisons later ones invisibly (Date.now is
    // re-pinned, so leftover timestamps read as "fresh").
    const svc = rateLimitProbeService as unknown as {
      cachedOrgUuid: string | null; orgUuidCachedAt: number;
      throttledUntil: number; consecutiveThrottles: number; inflightProbe: unknown;
      lastProbeResult: unknown; lastProbeAt: number;
    };
    svc.cachedOrgUuid = null;
    svc.orgUuidCachedAt = 0;
    svc.throttledUntil = 0;
    svc.consecutiveThrottles = 0;
    svc.inflightProbe = null;
    svc.lastProbeResult = null;
    svc.lastProbeAt = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('parses the 5h/7d windows, normalizing 0–100 → 0–1; legacy per-model keys fold into scopedWeekly', async () => {
    stubFetch({
      five_hour: { utilization: 23, resets_at: 'r1' },
      seven_day: { utilization: 7, resets_at: 'r2' },
      seven_day_opus: null, // no separate Opus cap on this plan → omitted
      seven_day_sonnet: { utilization: 0, resets_at: 'r3' },
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.fiveHour?.utilization).toBeCloseTo(0.23);
    expect(res?.sevenDay?.utilization).toBeCloseTo(0.07);
    // Single representation: per-model caps (here the Sonnet key) live only in scopedWeekly —
    // the legacy result fields no longer even exist on the type.
    expect(res?.scopedWeekly).toEqual([{ modelName: 'Sonnet', utilization: 0, reset: 'r3' }]);
    expect(res?.overallStatus).toBe('normal');
  });

  it('parses model-scoped weekly caps from the new-shape limits[] and the extra-usage credit standing', async () => {
    // Live response shape observed 2026-07-11: legacy seven_day_opus/sonnet keys are null while
    // limits[] carries the scoped windows; spend carries the credit standing as Money objects.
    stubFetch({
      five_hour: { utilization: 2, resets_at: 'r1' },
      seven_day: { utilization: 16, resets_at: 'r2' },
      seven_day_opus: null,
      limits: [
        { kind: 'session', group: 'session', percent: 2, resets_at: 'r1', scope: null },
        { kind: 'weekly_all', group: 'weekly', percent: 16, resets_at: 'r2', scope: null },
        { kind: 'weekly_scoped', group: 'weekly', percent: 21, resets_at: 'r3', scope: { model: { id: null, display_name: 'Fable' } } },
      ],
      spend: {
        used: { amount_minor: 12537, currency: 'USD', exponent: 2 },
        limit: { amount_minor: 20000, currency: 'USD', exponent: 2 },
        percent: 63,
        enabled: false,
        disabled_reason: 'out_of_credits',
      },
    });
    const res = await rateLimitProbeService.probe();
    // session/weekly_all entries duplicate the fiveHour/sevenDay windows → only the scoped one lands.
    expect(res?.scopedWeekly).toEqual([
      { modelName: 'Fable', utilization: 0.21, reset: 'r3' },
    ]);
    expect(res?.credit).toEqual({
      usedMinor: 12537,
      limitMinor: 20000,
      utilization: 0.63,
      currency: 'USD',
      exponent: 2,
      enabled: false,
      disabledReason: 'out_of_credits',
    });
  });

  it('enriches the credit standing with the prepaid balance (negative = overdraft) via the org endpoint', async () => {
    // Two-endpoint probe: the usage call carries the credit signal, then the org-scoped
    // prepaid-credits call supplies the actual remaining balance (shape observed 2026-07-11).
    vi.spyOn(
      rateLimitProbeService as unknown as { readOrganizationUuid: () => string | null },
      'readOrganizationUuid',
    ).mockReturnValue('org-123');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/prepaid/credits')) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ amount: -2032, currency: 'USD', balance_credits: 0 }) };
      }
      return {
        ok: true, status: 200, headers: new Headers(),
        json: async () => ({
          five_hour: { utilization: 2, resets_at: 'r1' },
          spend: {
            used: { amount_minor: 12537, currency: 'USD', exponent: 2 },
            limit: { amount_minor: 20000, currency: 'USD', exponent: 2 },
            percent: 63, enabled: false, disabled_reason: 'out_of_credits',
          },
        }),
      };
    }));
    const res = await rateLimitProbeService.probe();
    expect(res?.credit?.balanceMinor).toBe(-2032);
  });

  it('a failed balance lookup leaves balanceMinor absent without dropping the credit standing', async () => {
    vi.spyOn(
      rateLimitProbeService as unknown as { readOrganizationUuid: () => string | null },
      'readOrganizationUuid',
    ).mockReturnValue('org-123');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/prepaid/credits')) {
        return { ok: false, status: 404, headers: new Headers(), json: async () => ({}) };
      }
      return {
        ok: true, status: 200, headers: new Headers(),
        json: async () => ({
          five_hour: { utilization: 2, resets_at: 'r1' },
          spend: {
            used: { amount_minor: 12537, currency: 'USD', exponent: 2 },
            limit: { amount_minor: 20000, currency: 'USD', exponent: 2 },
            percent: 63, enabled: true, disabled_reason: null,
          },
        }),
      };
    }));
    const res = await rateLimitProbeService.probe();
    expect(res?.credit).toBeDefined();
    expect(res?.credit?.balanceMinor).toBeUndefined();
  });

  it('skips the balance call entirely for accounts without a credit signal', async () => {
    const orgSpy = vi.spyOn(
      rateLimitProbeService as unknown as { readOrganizationUuid: () => string | null },
      'readOrganizationUuid',
    ).mockReturnValue('org-123');
    const fetchMock = vi.fn(async () => ({
      ok: true, status: 200, headers: new Headers(),
      json: async () => ({ five_hour: { utilization: 5, resets_at: 'r1' } }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    await rateLimitProbeService.probe();
    expect(fetchMock).toHaveBeenCalledOnce(); // usage only — no prepaid call
    expect(orgSpy).not.toHaveBeenCalled();
  });

  it('invalidateTokenCache clears the cached org UUID — a switch must re-attribute the balance', async () => {
    const identitySpy = vi.spyOn(accountStorageService, 'readCliIdentity')
      .mockResolvedValue({ organizationUuid: 'org-A' });
    const usageBody = {
      five_hour: { utilization: 2, resets_at: 'r' },
      spend: { used: { amount_minor: 100, currency: 'USD', exponent: 2 }, limit: null, percent: null, enabled: true, disabled_reason: null },
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, status: 200, headers: new Headers(),
      json: async () => (String(url).includes('/prepaid/credits') ? { amount: 5000 } : usageBody),
    })));

    const first = await rateLimitProbeService.probe();
    expect(first?.credit?.balanceMinor).toBe(5000);
    expect(identitySpy).toHaveBeenCalledTimes(1);

    await rateLimitProbeService.probe();
    expect(identitySpy).toHaveBeenCalledTimes(1); // cached — the config file is not re-read per poll

    rateLimitProbeService.invalidateTokenCache(); // an account switch swaps ~/.claude.json too
    await rateLimitProbeService.probe();
    expect(identitySpy).toHaveBeenCalledTimes(2); // cache dropped → identity re-read for the new account
  });

  it('a missing org identity is negative-cached too — the config file is not re-read per poll', async () => {
    const identitySpy = vi.spyOn(accountStorageService, 'readCliIdentity'); // beforeEach default: null
    stubFetch({
      five_hour: { utilization: 2, resets_at: 'r' },
      spend: { used: { amount_minor: 100, currency: 'USD', exponent: 2 }, limit: null, percent: null, enabled: true, disabled_reason: null },
    });
    const first = await rateLimitProbeService.probe();
    await rateLimitProbeService.probe();
    // Two credit probes within the TTL consult the identity exactly once — a null identity is
    // a stable state until the next login/switch (both invalidate this cache).
    expect(identitySpy).toHaveBeenCalledTimes(1);
    // And no balance is fabricated for the identity-less account.
    expect(first?.credit?.balanceMinor).toBeUndefined();
  });

  it('an identity read straddling an account switch must not repopulate the org-uuid cache', async () => {
    let resolveIdentity: ((v: Record<string, unknown> | null) => void) | undefined;
    vi.spyOn(accountStorageService, 'readCliIdentity').mockImplementation(
      () => new Promise((resolve) => { resolveIdentity = resolve; }),
    );
    stubFetch({
      five_hour: { utilization: 2, resets_at: 'r' },
      spend: { used: { amount_minor: 100, currency: 'USD', exponent: 2 }, limit: null, percent: null, enabled: true, disabled_reason: null },
    });

    const inflight = rateLimitProbeService.probe();        // account A's probe reaches the identity read
    await vi.waitFor(() => expect(resolveIdentity).toBeDefined());
    rateLimitProbeService.invalidateTokenCache();          // switch to account B mid-read
    resolveIdentity!({ organizationUuid: 'org-A' });       // old identity lands late

    expect(await inflight).toBeNull();                     // the probe result is discarded…
    const internals = rateLimitProbeService as unknown as { cachedOrgUuid: string | null };
    // …and the side-cache is NOT poisoned with the previous account's org — otherwise the
    // next probe would query (or display) account A's balance under account B.
    expect(internals.cachedOrgUuid).toBeNull();
  });

  it('leaves enabled unknown (absent) when neither block carries the flag — no affirmative "off" claim', async () => {
    stubFetch({
      five_hour: { utilization: 5, resets_at: 'r' },
      spend: { used: { amount_minor: 500, currency: 'USD', exponent: 2 } },
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.credit?.usedMinor).toBe(500);
    expect(res?.credit?.enabled).toBeUndefined();
  });

  it('same-named scoped caps collapse to the binding (highest) one, not first-wins', async () => {
    stubFetch({
      five_hour: { utilization: 5, resets_at: 'r' },
      limits: [
        { kind: 'weekly_scoped', group: 'weekly', percent: 30, resets_at: 'a', scope: { model: { id: 'sonnet-a', display_name: 'Sonnet' } } },
        { kind: 'weekly_scoped', group: 'weekly', percent: 100, resets_at: 'b', scope: { model: { id: 'sonnet-b', display_name: 'Sonnet' } } },
      ],
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.scopedWeekly).toEqual([{ modelName: 'Sonnet', utilization: 1, reset: 'b' }]);
    expect(res?.overallStatus).toBe('critical'); // the saturated duplicate drives the aggregates
  });

  it('a spend block carrying only money borrows the enabled flag and percent from extra_usage', async () => {
    // Partial/transitional shape: without the cross-block fallback an actively covering account
    // would report enabled=false and silence the credit alternation.
    stubFetch({
      five_hour: { utilization: 5, resets_at: 'r' },
      spend: { used: { amount_minor: 500, currency: 'USD', exponent: 2 } },
      extra_usage: { is_enabled: true, monthly_limit: 20000, used_credits: 500, utilization: 2.5, currency: 'USD', decimal_places: 2 },
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.credit?.enabled).toBe(true);
    expect(res?.credit?.usedMinor).toBe(500);
    expect(res?.credit?.utilization).toBeCloseTo(0.025);
  });

  it('omits credit entirely when the account has no credit signal (never enabled, nothing spent, no cap)', async () => {
    stubFetch({
      five_hour: { utilization: 33, resets_at: 'r1' },
      limits: [{ kind: 'session', group: 'session', percent: 33, resets_at: 'r1', scope: null }],
      spend: {
        used: { amount_minor: 0, currency: 'USD', exponent: 2 },
        limit: null,
        percent: 0,
        enabled: false,
        disabled_reason: null,
      },
      extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, disabled_reason: null },
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.credit).toBeUndefined();
    expect(res?.scopedWeekly).toBeUndefined();
  });

  it('falls back to the extra_usage block when the spend block is absent (older API shape)', async () => {
    stubFetch({
      five_hour: { utilization: 5, resets_at: 'r1' },
      extra_usage: {
        is_enabled: true,
        monthly_limit: 20000,
        used_credits: 12537,
        utilization: 62.685,
        currency: 'USD',
        decimal_places: 2,
        disabled_reason: null,
      },
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.credit).toEqual({
      usedMinor: 12537,
      limitMinor: 20000,
      utilization: 0.62685,
      currency: 'USD',
      exponent: 2,
      enabled: true,
      disabledReason: null,
    });
  });

  it('a scoped weekly cap at the limit drives overallStatus (it is a binding cap)', async () => {
    stubFetch({
      five_hour: { utilization: 10, resets_at: 'r1' },
      limits: [
        { kind: 'weekly_scoped', group: 'weekly', percent: 95, resets_at: 'r2', scope: { model: { id: null, display_name: 'Fable' } } },
      ],
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.overallStatus).toBe('critical');
  });

  it('isLimitCorroborated → false when fresh data shows headroom on every window (refutes a scraped limit)', async () => {
    stubFetch({ five_hour: { utilization: 23, resets_at: 'r' }, seven_day: { utilization: 7, resets_at: 'r' } });
    await rateLimitProbeService.probe();
    expect(rateLimitProbeService.isLimitCorroborated()).toBe(false);
  });

  it('isLimitCorroborated → true when an Opus-weekly window is at the cap (general weekly still low)', async () => {
    stubFetch({
      five_hour: { utilization: 10, resets_at: 'r' },
      seven_day: { utilization: 7, resets_at: 'r' },
      seven_day_opus: { utilization: 99, resets_at: 'r' },
    });
    await rateLimitProbeService.probe();
    expect(rateLimitProbeService.isLimitCorroborated()).toBe(true);
  });

  it('folds legacy Opus/Sonnet weekly keys into scopedWeekly (single per-model representation)', async () => {
    stubFetch({
      five_hour: { utilization: 10, resets_at: 'r1' },
      seven_day_opus: { utilization: 55, resets_at: 'r2' },
      seven_day_sonnet: null,
    });
    const res = await rateLimitProbeService.probe();
    // The cap exists exactly once, as a scoped window.
    expect(res?.scopedWeekly).toEqual([
      { modelName: 'Opus', utilization: 0.55, reset: 'r2' },
    ]);
  });

  it('source preference: when limits[] carries ANY scoped entries, legacy keys are ignored wholesale', async () => {
    // Per-item name matching would be fragile (nothing guarantees the label is exactly "Opus");
    // instead a populated new-shape list wins outright, so a transitional response carrying both
    // shapes can never double-report a cap regardless of labels.
    stubFetch({
      five_hour: { utilization: 10, resets_at: 'r1' },
      seven_day_opus: { utilization: 55, resets_at: 'legacy' },
      limits: [
        { kind: 'weekly_scoped', group: 'weekly', percent: 57, resets_at: 'new', scope: { model: { id: null, display_name: 'Claude Opus' } } },
      ],
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.scopedWeekly).toHaveLength(1);
    expect(res?.scopedWeekly?.[0]).toMatchObject({ modelName: 'Claude Opus', utilization: 0.57, reset: 'new' });
  });

  it('falls back to limits[] session/weekly_all when the legacy 5h/7d keys are absent', async () => {
    stubFetch({
      limits: [
        { kind: 'session', group: 'session', percent: 30, resets_at: 's' },
        { kind: 'weekly_all', group: 'weekly', percent: 60, resets_at: 'w' },
      ],
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.fiveHour).toMatchObject({ utilization: 0.3, reset: 's' });
    expect(res?.sevenDay).toMatchObject({ utilization: 0.6, reset: 'w' });
  });

  it('uses the scope model id when display_name is null OR empty — a binding cap must not vanish from the aggregates', async () => {
    stubFetch({
      five_hour: { utilization: 10, resets_at: 'r' },
      limits: [
        // '' is the sharper edge: nullish coalescing would keep it and then drop the entry.
        { kind: 'weekly_scoped', group: 'weekly', percent: 100, resets_at: 'r', scope: { model: { id: 'claude-fable-5', display_name: '' } } },
      ],
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.scopedWeekly?.[0]?.modelName).toBe('claude-fable-5');
    expect(res?.overallStatus).toBe('critical');
    expect(rateLimitProbeService.isLimitCorroborated()).toBe(true);
  });

  it('isLimitCorroborated → true for a credit-only result with ZERO windows (cannot refute)', async () => {
    // A non-null result no longer implies "at least one window" — headroom can only refute
    // when a window was actually observed; a vacuous max of 0 must not dismiss a real notice.
    stubFetch({
      spend: {
        used: { amount_minor: 12537, currency: 'USD', exponent: 2 },
        limit: { amount_minor: 20000, currency: 'USD', exponent: 2 },
        percent: 63, enabled: true, disabled_reason: null,
      },
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.credit).toBeDefined();
    expect(res?.fiveHour).toBeUndefined();
    expect(rateLimitProbeService.isLimitCorroborated()).toBe(true);
  });

  it('a present-but-empty spend block falls through to a populated extra_usage block', async () => {
    stubFetch({
      five_hour: { utilization: 5, resets_at: 'r' },
      spend: { used: { amount_minor: 0, currency: 'USD', exponent: 2 }, limit: null, percent: 0, enabled: false, disabled_reason: null },
      extra_usage: { is_enabled: true, monthly_limit: 20000, used_credits: 500, utilization: 2.5, currency: 'USD', decimal_places: 2, disabled_reason: null },
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.credit).toMatchObject({ usedMinor: 500, limitMinor: 20000, enabled: true });
  });

  it('a zero monthly cap with spend reads as saturated, not 0% (falsy-zero guard)', async () => {
    stubFetch({
      five_hour: { utilization: 5, resets_at: 'r' },
      spend: {
        used: { amount_minor: 500, currency: 'USD', exponent: 2 },
        limit: { amount_minor: 0, currency: 'USD', exponent: 2 },
        percent: null, enabled: true, disabled_reason: null,
      },
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.credit?.utilization).toBe(1);
  });

  it('a legacy window missing its utilization is omitted (no NaN window) and the limits[] fallback engages', async () => {
    // Field-wise degradation: the legacy key survives with only resets_at while the real number
    // moved to limits[]. A fabricated NaN window would suppress the fallback AND blind the
    // safety aggregates (NaN >= threshold is false → genuine notices get "refuted" by garbage).
    stubFetch({
      five_hour: { resets_at: 'legacy-only' },
      limits: [{ kind: 'session', group: 'session', percent: 95, resets_at: 's' }],
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.fiveHour).toMatchObject({ utilization: 0.95, reset: 's' });
    expect(rateLimitProbeService.isLimitCorroborated()).toBe(true);
  });

  it('duplicate limits[] entries of one kind resolve to the binding (highest) one, not the first', async () => {
    stubFetch({
      limits: [
        { kind: 'session', group: 'session', percent: 12, resets_at: 'a' },
        { kind: 'session', group: 'session', percent: 100, resets_at: 'b' },
      ],
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.fiveHour).toMatchObject({ utilization: 1, reset: 'b' });
    expect(res?.overallStatus).toBe('critical');
  });

  it('a borrowed enabled:false brings the sibling\'s disabled reason along (they travel together)', async () => {
    // Disabled mirror of the enabled-borrow case: money-only spend wins, extra_usage carries
    // both the flag and the reason — without borrowing the reason, "out of credits" degrades
    // to a generic "turned off" and steers the user to the wrong fix.
    stubFetch({
      five_hour: { utilization: 5, resets_at: 'r' },
      spend: { used: { amount_minor: 500, currency: 'USD', exponent: 2 } },
      extra_usage: { is_enabled: false, disabled_reason: 'out_of_credits' },
    });
    const res = await rateLimitProbeService.probe();
    expect(res?.credit?.enabled).toBe(false);
    expect(res?.credit?.disabledReason).toBe('out_of_credits');
  });

  it('a prepaid balance in a DIFFERENT currency than the spend block is dropped, not misformatted', async () => {
    vi.spyOn(
      rateLimitProbeService as unknown as { readOrganizationUuid: () => string | null },
      'readOrganizationUuid',
    ).mockReturnValue('org-123');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, status: 200, headers: new Headers(),
      json: async () => (String(url).includes('/prepaid/credits')
        ? { amount: 5000, currency: 'JPY' } // pool denominated differently than the spend block
        : {
            five_hour: { utilization: 2, resets_at: 'r' },
            spend: { used: { amount_minor: 100, currency: 'USD', exponent: 2 }, limit: null, percent: null, enabled: true, disabled_reason: null },
          }),
    })));
    const res = await rateLimitProbeService.probe();
    // The client formats the balance with the spend block's currency/exponent — a mismatched
    // pool must be absent (fallback view) rather than rendered 100x off or as the wrong symbol.
    expect(res?.credit).toBeDefined();
    expect(res?.credit?.balanceMinor).toBeUndefined();
  });

  it('isLimitCorroborated → true when the cached probe is stale (cannot refute → trust the scrape)', async () => {
    stubFetch({ five_hour: { utilization: 5, resets_at: 'r' }, seven_day: { utilization: 5, resets_at: 'r' } });
    await rateLimitProbeService.probe(); // recorded at t
    t += 6 * 60_000 + 1; // advance just past the 6min corroboration TTL
    expect(rateLimitProbeService.isLimitCorroborated()).toBe(true);
  });

  // ── Generation guard (account switch race) ──
  // Usage responses carry no account identity, so a probe started before a switch must be
  // discarded when it resolves after invalidateTokenCache() — otherwise the previous account's
  // slow response overwrites the new account's usage and gets broadcast to every tab.

  describe('generation guard', () => {
    const svc = rateLimitProbeService as unknown as {
      broadcastFn: ((d: unknown) => void) | null;
    };

    afterEach(() => {
      svc.broadcastFn = null;
    });

    it('discards a probe that resolves after invalidateTokenCache: no cache repopulation, no result', async () => {
      let resolveFetch: (() => void) | undefined;
      vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => {
        resolveFetch = () => resolve({
          ok: true,
          status: 200,
          json: async () => ({ five_hour: { utilization: 77, resets_at: 'old-account' } }),
        });
      })));

      const inflight = rateLimitProbeService.probe(); // old credential's request takes off
      rateLimitProbeService.invalidateTokenCache();    // account switch happens mid-flight
      resolveFetch!();                                 // old response lands late

      expect(await inflight).toBeNull();
      expect(rateLimitProbeService.getCachedResult()).toBeNull();
    });

    it('a stale probeAndBroadcast never reaches the broadcast callback', async () => {
      const broadcast = vi.fn();
      svc.broadcastFn = broadcast;
      let resolveFetch: (() => void) | undefined;
      vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => {
        resolveFetch = () => resolve({
          ok: true,
          status: 200,
          json: async () => ({ five_hour: { utilization: 77, resets_at: 'old-account' } }),
        });
      })));

      const inflight = rateLimitProbeService.probeAndBroadcast();
      rateLimitProbeService.invalidateTokenCache();
      resolveFetch!();
      await inflight;

      expect(broadcast).not.toHaveBeenCalled();
    });

    it('probeAndBroadcast pushes a fresh result to every client via the registered callback', async () => {
      const broadcast = vi.fn();
      svc.broadcastFn = broadcast;
      stubFetch({ five_hour: { utilization: 12, resets_at: 'new-account' } });

      await rateLimitProbeService.probeAndBroadcast();

      expect(broadcast).toHaveBeenCalledOnce();
      expect(broadcast.mock.calls[0][0]).toMatchObject({
        fiveHour: expect.objectContaining({ reset: 'new-account' }),
      });
      // The fresh result is also what GET /api/account/usage serves from cache.
      expect(rateLimitProbeService.getCachedResult()?.fiveHour?.utilization).toBeCloseTo(0.12);
    });

    it('invalidateTokenCache resets 429 backoff bookkeeping (the old credential\'s throttle state)', async () => {
      const counters = rateLimitProbeService as unknown as { consecutiveThrottles: number };
      // Drive the service into throttle state with a header-less 429 (exponential backoff path).
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 429, headers: new Headers(), json: async () => ({}) })));
      await rateLimitProbeService.probe();
      expect(counters.consecutiveThrottles).toBe(1);

      rateLimitProbeService.invalidateTokenCache();
      expect(counters.consecutiveThrottles).toBe(0);
    });
  });

  // ── Burst dedupe & Retry-After window ──
  // The usage endpoint throttles small bursts hard (measured 2026-07-03: ~5 rapid calls →
  // 429 with retry-after=300s). One switch fires two concurrent callers (controller broadcast
  // probe + client usage fetch) — deduped to one API call — and a declared Retry-After window
  // must stop all probing until it expires.

  describe('burst dedupe & retry-after window', () => {
    const internals = rateLimitProbeService as unknown as {
      throttledUntil: number;
      consecutiveThrottles: number;
      inflightProbe: unknown;
    };

    beforeEach(() => {
      // The singleton carries throttle state across tests — reset for order independence.
      internals.throttledUntil = 0;
      internals.consecutiveThrottles = 0;
      internals.inflightProbe = null;
    });

    afterEach(() => {
      rateLimitProbeService.stopPolling(); // clears any pending throttle-recovery one-shot
      internals.throttledUntil = 0;
    });

    it('concurrent probes of the same generation share ONE API call (switch-burst dedupe)', async () => {
      let resolveFetch: (() => void) | undefined;
      const fetchMock = vi.fn(() => new Promise((resolve) => {
        resolveFetch = () => resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ five_hour: { utilization: 10, resets_at: 'r' } }),
        });
      }));
      vi.stubGlobal('fetch', fetchMock);

      const first = rateLimitProbeService.probe();
      const second = rateLimitProbeService.probe(); // joins the in-flight call
      resolveFetch!();
      const [r1, r2] = await Promise.all([first, second]);

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(r1?.fiveHour?.utilization).toBeCloseTo(0.1);
      expect(r2).toEqual(r1);
    });

    it('429 + Retry-After opens a stand-down window: no calls inside, probing resumes at expiry', async () => {
      const fetch429 = vi.fn(async () => ({
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '300' }),
        json: async () => ({}),
      }));
      vi.stubGlobal('fetch', fetch429);

      expect(await rateLimitProbeService.probe()).toBeNull();
      expect(fetch429).toHaveBeenCalledOnce();
      // A definite server-declared window is not the exponential-backoff path.
      expect(internals.consecutiveThrottles).toBe(0);
      expect(internals.throttledUntil).toBe(1_000_000 + 300_000);
      // The window is exposed to API consumers so the UI can explain the empty bars honestly.
      expect(rateLimitProbeService.getThrottledUntil()).toBe(1_000_000 + 300_000);

      // Inside the window: short-circuit — the throttled endpoint is not hit again.
      expect(await rateLimitProbeService.probe()).toBeNull();
      expect(fetch429).toHaveBeenCalledOnce();

      // Past the window: probing resumes and succeeds, and the exposed window is gone.
      t += 300_000 + 1_500;
      expect(rateLimitProbeService.getThrottledUntil()).toBeNull();
      stubFetch({ five_hour: { utilization: 12, resets_at: 'r' } });
      const res = await rateLimitProbeService.probe();
      expect(res?.fiveHour?.utilization).toBeCloseTo(0.12);
    });

    it('a 429 landing after invalidateTokenCache still records the window (endpoint-scoped, not credential-scoped)', async () => {
      let resolve429: (() => void) | undefined;
      const fetchMock = vi.fn(() => new Promise((resolve) => {
        resolve429 = () => resolve({
          ok: false,
          status: 429,
          headers: new Headers({ 'retry-after': '300' }),
          json: async () => ({}),
        });
      }));
      vi.stubGlobal('fetch', fetchMock);

      const inflight = rateLimitProbeService.probe(); // fired before the switch
      rateLimitProbeService.invalidateTokenCache();    // user switches accounts mid-flight
      resolve429!();                                   // the burst throttle notice lands "stale"

      // The probe result is still discarded (usage data must not cross the switch)…
      expect(await inflight).toBeNull();
      expect(rateLimitProbeService.getCachedResult()).toBeNull();
      // …but the stand-down window is kept — it belongs to the endpoint, and during rapid
      // switching every probe but the last straddles a switch, so dropping it unread left the
      // server (and every client) blind to the very window the burst opened.
      expect(rateLimitProbeService.getThrottledUntil()).toBe(1_000_000 + 300_000);
      // And it is honored: the next probe short-circuits instead of burning the window.
      expect(await rateLimitProbeService.probe()).toBeNull();
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('recording a Retry-After window pushes it to clients via the throttle broadcast', async () => {
      const throttleBroadcast = vi.fn();
      const svc = rateLimitProbeService as unknown as { throttleBroadcastFn: ((u: number) => void) | null };
      svc.throttleBroadcastFn = throttleBroadcast; // afterEach stopPolling() clears it
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '300' }),
        json: async () => ({}),
      })));

      await rateLimitProbeService.probe();

      // The regular usage broadcast only carries successes — the window must ride its own
      // push so a tab parked on the settings page learns WHY the bars are empty.
      expect(throttleBroadcast).toHaveBeenCalledWith(1_000_000 + 300_000);
    });
  });

  // ── Tick hook (Story BS-18 AC13b) ──
  // A subscriber that does no network work rides this service's cadence. Hanging it on the
  // SUCCESS broadcast instead — the obvious-looking place — makes it inherit every reason this
  // service stops calling out, and the ledger drift check would then go unrun for up to 30
  // minutes of backoff. The regression is invisible in normal operation, hence these cases.

  describe('per-tick hook', () => {
    const internals = rateLimitProbeService as unknown as {
      throttledUntil: number;
      consecutiveThrottles: number;
      healthLastCheckedAt: number;
      pollOnce: () => void;
    };

    afterEach(() => {
      rateLimitProbeService.stopPolling();
      internals.throttledUntil = 0;
      internals.consecutiveThrottles = 0;
    });

    it('fires on every tick inside a server-declared Retry-After window', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const tick = vi.fn();
      internals.throttledUntil = t + 300_000;

      // startPolling probes immediately, so registering already produces one tick.
      rateLimitProbeService.startPolling(vi.fn(), undefined, undefined, tick);
      internals.pollOnce();
      internals.pollOnce();

      expect(tick).toHaveBeenCalledTimes(3);
      expect(fetchMock).not.toHaveBeenCalled(); // the probe itself really was skipped
    });

    it('fires on every tick inside the exponential 429 backoff too', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const tick = vi.fn();
      internals.consecutiveThrottles = 3; // backoff far longer than one interval
      internals.healthLastCheckedAt = t;  // …and it started just now

      rateLimitProbeService.startPolling(vi.fn(), undefined, undefined, tick);
      internals.pollOnce();

      expect(tick).toHaveBeenCalledTimes(2);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('survives a throwing subscriber — usage polling must not die with it', async () => {
      stubFetch({ five_hour: { utilization: 5, resets_at: 'r' } });
      const broadcast = vi.fn();
      const tick = vi.fn(() => { throw new Error('drift check exploded'); });

      rateLimitProbeService.startPolling(broadcast, undefined, undefined, tick);
      await vi.waitFor(() => expect(broadcast).toHaveBeenCalled());

      expect(tick).toHaveBeenCalled();
    });
  });
});
