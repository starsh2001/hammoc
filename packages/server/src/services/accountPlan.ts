/**
 * The plan of a Claude account as Hammoc's plan check reads it (RU-06.1 v2 verify11 new-1).
 * Kept apart from accountStorageService so the modules that mock that service whole still get
 * the real computation.
 */

import type { StoredAccount } from '@hammoc/shared';

/**
 * Seat type of a Team / seat-based Enterprise seat, keyed by the profile's `seat_tier` — the
 * engine's own table (bundled binary 0.3.322, the one it reports as `anthropic.seat_type`).
 * The credential's plan code is only `pro` / `max` / `team` / `enterprise`: whether a team or
 * enterprise seat is Premium (Fable on the plan) lives here, in the identity cache's
 * `seatTier`, and nowhere in the credential. Only the two seat types the plan check can use
 * are listed; an unknown seat tier adds nothing, so the plan fails closed as before.
 */
const SEAT_TYPES: ReadonlyMap<string, 'premium' | 'standard'> = new Map([
  ['team_tier_1', 'premium'],
  ['team_bendep_nonprofit_premium', 'premium'],
  ['team_labs_premium', 'premium'],
  ['enterprise_tier_1', 'premium'],
  ['enterprise_bendep_premium', 'premium'],
  ['team_standard', 'standard'],
  ['team_bendep_nonprofit_standard', 'standard'],
  ['team_labs_standard', 'standard'],
  ['enterprise_standard', 'standard'],
  ['enterprise_nonprofit', 'standard'],
  ['enterprise_higher_ed', 'standard'],
]);

/**
 * The plan as the plan check reads it: the credential's code, with the seat type appended when
 * the seat tier names one (`team` + `team_tier_1` → `team premium`). The raw seat tier must not
 * be passed on as is — `team_tier_1` carries no "premium" for the check to find.
 */
export function planWithSeat(code: string | null, seatTier: unknown): string | null {
  if (!code) return code;
  const seat = typeof seatTier === 'string' ? SEAT_TYPES.get(seatTier) : undefined;
  return seat ? `${code} ${seat}` : code;
}

/** A stored account's plan: its credential's code plus the seat its captured identity records. */
export function storedAccountPlan(account: Pick<StoredAccount, 'tier' | 'identity'>): string | null {
  return planWithSeat(account.tier, account.identity?.seatTier);
}
