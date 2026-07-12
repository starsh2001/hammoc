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
}

/** Hard floor/ceiling so a misconfigured preference can't disable bounding in a dangerous way. */
export const RESIDENCY_LIMITS = {
  /** Below this an idle timeout is treated as "disabled" (0) rather than an absurd churn. */
  MIN_IDLE_TIMEOUT_MS: 10_000,
  /** Absolute ceiling on resident engines regardless of preference (memory guard). */
  MAX_ENGINES_CEILING: 64,
} as const;

/**
 * Normalize a raw config (e.g. from preferences) into a safe effective policy:
 * an idle timeout under the floor (but > 0) is lifted to the floor; the count cap
 * is clamped to the ceiling. 0/negative means "disabled" for that bound and is
 * preserved as-is.
 */
export function normalizeResidencyConfig(raw: Partial<ResidencyPolicyConfig>): ResidencyPolicyConfig {
  const rawIdle = raw.idleTimeoutMs ?? 0;
  const idleTimeoutMs = rawIdle <= 0
    ? 0
    : Math.max(rawIdle, RESIDENCY_LIMITS.MIN_IDLE_TIMEOUT_MS);
  const rawMax = raw.maxEngines ?? 0;
  const maxEngines = rawMax <= 0
    ? 0
    : Math.min(rawMax, RESIDENCY_LIMITS.MAX_ENGINES_CEILING);
  return { idleTimeoutMs, maxEngines };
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
