/**
 * Story 38.5 (Task 6a/6b) — resident-engine resource policy, as a PURE classifier.
 *
 * Under turn-boundary process residency the server keeps one SDK engine process
 * alive per active session (no ~3s re-spawn between turns — probe-confirmed GO).
 * That residency MUST be bounded, or idle sessions accumulate engine processes
 * without limit ("무정책 상주 금지"). Two independent bounds:
 *
 *   (a) idle timeout — a session with no turn activity for `idleTimeoutMs` is
 *       closed and dropped; the next send naturally resumes it from JSONL.
 *   (b) count cap    — at most `maxEngines` resident engines; when a new one would
 *       exceed the cap, evict the LEAST-recently-active (LRU) sessions first.
 *
 * This is server-side *process lifecycle* management (how long a spawned engine
 * lives), NOT traffic shaping (rate-limiting inbound requests) — the latter is
 * infra/reverse-proxy territory. Kept pure (no timers, no engine handles, no
 * socket deps) so the eviction/idle decisions are unit-testable without the
 * (pre-red) websocket harness — same discipline as stopStrategy.ts /
 * runtimeParamStrategy.ts. The stateful registry that HOLDS the engines and acts
 * on these verdicts lives in services/engineResidencyRegistry.ts.
 */

import { NUMERIC_PREFERENCE_RANGES, resolveSdkIdleTimeoutMs, resolveSdkMaxResidentEngines } from '@hammoc/shared';

/** Minimal shape the policy needs about a resident engine — just its liveness clock. */
export interface ResidencyEntryInfo {
  sessionId: string;
  /** Wall-clock ms of the last turn activity on this session (Date.now() at touch). */
  lastActivityAt: number;
}

/** Tunable bounds. `idleTimeoutMs <= 0` disables the idle sweep; `maxEngines <= 0` disables the cap. */
export interface ResidencyPolicyConfig {
  idleTimeoutMs: number;
  maxEngines: number;
  /**
   * Story BS-20: upper bound on the SILENCE the registry will keep protecting an
   * engine through when the transcript tail says its turn has not settled. Not a
   * bound the pure selectors read — it rides this snapshot because the snapshot is
   * already the registry's "current settings, re-read every use" seam.
   *
   * It is a safety cap, NOT the busy verdict itself. The verdict comes from the tail
   * records; this only stops an unsettled verdict from making an engine immortal when
   * nothing will ever be appended again (a crashed child, a killed task). The value is
   * the background wait's own silence budget, resolved from the user's
   * `backgroundWatchdogMinutes` — copying the constant instead would recycle, at the
   * 120-minute default, engines whose poller is still waiting out a four-hour setting.
   *
   * `<= 0` means "no budget configured", and then the tail axis protects nothing at
   * all. Failing that way is deliberate: it keeps "an engine can never become
   * permanently unreclaimable" a property of the code rather than of the wiring.
   */
  silenceCapMs: number;
}

/**
 * Hard floor/ceiling so a misconfigured preference can't disable bounding in a dangerous way.
 * The numbers are the shared preference ranges (RU-13.1 v2 verify16 new-A) — the preferences
 * PATCH refuses values outside them and the settings screen shows the value these bounds
 * produce, so the three cannot drift apart.
 */
export const RESIDENCY_LIMITS = {
  /** A positive idle timeout below this is lifted to it rather than allowed to churn engines. */
  MIN_IDLE_TIMEOUT_MS: NUMERIC_PREFERENCE_RANGES.sdkIdleTimeoutMs.min,
  /** Absolute ceiling on resident engines regardless of preference (memory guard). */
  MAX_ENGINES_CEILING: NUMERIC_PREFERENCE_RANGES.sdkMaxResidentEngines.max!,
} as const;

/**
 * Normalize a raw config (e.g. from preferences) into a safe effective policy:
 * an idle timeout under the floor (but > 0) is lifted to the floor; the count cap
 * is clamped to the ceiling. 0/negative means "disabled" for that bound and is
 * preserved as-is. The silence cap arrives already clamped by the resolver that
 * reads the preference, so it is only sanity-checked for sign here.
 *
 * `silenceCapMs` is REQUIRED of the caller while the two bounds stay optional, and the
 * asymmetry is deliberate: omitting either bound disables that bound alone, but omitting
 * the cap normalizes to 0, which by the `<= 0` rule turns off the entire tail axis and
 * with it the 2026-07-13 protection. That would be a silent loss — no type error, no
 * failing test, no log line — so the one seam where a wiring site could drop it is the
 * seam that has to refuse. The `?? 0` below still stands for callers reaching this from
 * plain JS.
 */
export function normalizeResidencyConfig(
  raw: Partial<ResidencyPolicyConfig> & Pick<ResidencyPolicyConfig, 'silenceCapMs'>
): ResidencyPolicyConfig {
  // An omitted bound is off; a given one goes through the same resolver the settings screen
  // shows, so what the user sees is what bounds the engines.
  const idleTimeoutMs = raw.idleTimeoutMs === undefined ? 0 : resolveSdkIdleTimeoutMs(raw.idleTimeoutMs);
  const maxEngines = raw.maxEngines === undefined ? 0 : resolveSdkMaxResidentEngines(raw.maxEngines);
  const rawSilence = raw.silenceCapMs ?? 0;
  const silenceCapMs = rawSilence > 0 ? rawSilence : 0;
  return { idleTimeoutMs, maxEngines, silenceCapMs };
}

/**
 * Session ids whose last activity is older than the idle timeout at `now`.
 * Returns [] when the idle sweep is disabled (`idleTimeoutMs <= 0`). Order is
 * oldest-first so callers can log/act deterministically.
 */
export function selectIdleExpired(
  entries: readonly ResidencyEntryInfo[],
  idleTimeoutMs: number,
  now: number
): string[] {
  if (idleTimeoutMs <= 0) return [];
  return [...entries]
    .filter((e) => now - e.lastActivityAt >= idleTimeoutMs)
    .sort((a, b) => a.lastActivityAt - b.lastActivityAt)
    .map((e) => e.sessionId);
}

/**
 * LRU sessions to evict so that, after ADDING `incoming` new engines, the resident
 * count does not exceed `maxEngines`. `incoming` defaults to 0 (pure over-cap
 * trim of the current set). Sessions in `protectedIds` are never selected (e.g.
 * the session whose turn is starting right now) — they still COUNT toward the cap,
 * so more of the remaining LRU entries are evicted to make room. Returns
 * oldest-first (the eviction order); [] when the cap is disabled or not exceeded.
 */
export function selectLruEvictions(
  entries: readonly ResidencyEntryInfo[],
  maxEngines: number,
  incoming = 0,
  protectedIds: readonly string[] = []
): string[] {
  if (maxEngines <= 0) return [];
  const total = entries.length + incoming;
  const overflow = total - maxEngines;
  if (overflow <= 0) return [];

  const protectedSet = new Set(protectedIds);
  const evictable = [...entries]
    .filter((e) => !protectedSet.has(e.sessionId))
    .sort((a, b) => a.lastActivityAt - b.lastActivityAt);

  // Cannot evict more than the evictable pool (protected entries stay even if that
  // means briefly exceeding the cap — the alternative would kill a live turn).
  return evictable.slice(0, Math.min(overflow, evictable.length)).map((e) => e.sessionId);
}
