/**
 * Story 38.5 (Task 2) — engine residency registry.
 *
 * Holds the live, cross-turn SDK engine for each active session so a follow-up
 * turn REUSES the resident process instead of re-spawning one (~3s cold start —
 * probe-confirmed GO in `residency` mode). This is the stateful counterpart to the
 * PURE decisions in `utils/residencyPolicy.ts`: the policy says *which* sessions
 * are idle/over-cap; this registry HOLDS the engines and enacts those verdicts
 * (close + drop). "무정책 상주 금지" — residency ships together with the bounds:
 *
 *   · idle timeout — a session idle past `idleTimeoutMs` is closed + dropped; the
 *     next send resumes it from JSONL (no state loss).
 *   · count cap     — at most `maxEngines` resident; a new registration evicts the
 *     least-recently-active (LRU) to make room, never the session registering now.
 *   · crash cleanup — `get()` verifies the engine is still live; an engine torn
 *     down out of band (crash / external close) is dropped so the caller resumes
 *     fresh (basic hygiene; the full crash *reconnect* narrative is a follow-up
 *     story, AC5).
 *
 * SDK-engine only: registration is a no-op for a CLI engine or one that does not
 * expose the residency methods (feature-detect), so the CLI (PTY) lifecycle is
 * untouched. The periodic idle sweep is opt-in via `start()`; tests drive
 * `sweepIdle()` directly so no timer/`Date.now` coupling leaks into unit tests.
 */
import type { ChatEngine } from './chatEngine.js';
import {
  selectIdleExpired,
  selectLruEvictions,
  type ResidencyPolicyConfig,
  type ResidencyEntryInfo,
} from '../utils/residencyPolicy.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('engineResidency');

interface ResidentEntry {
  engine: ChatEngine;
  engineMode: 'sdk' | 'cli';
  lastActivityAt: number;
}

/** An engine qualifies for residency only if it exposes the SDK-only lifecycle hooks. */
function supportsResidency(engine: ChatEngine): boolean {
  return typeof engine.setResident === 'function'
    && typeof engine.close === 'function'
    && typeof engine.isLive === 'function';
}

export class EngineResidencyRegistry {
  private readonly entries = new Map<string, ResidentEntry>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * @param getConfig returns the CURRENT normalized policy (read fresh each use so
   *   a preference change takes effect without re-instantiation).
   * @param now injectable clock for deterministic tests (defaults to Date.now).
   */
  constructor(
    private readonly getConfig: () => ResidencyPolicyConfig,
    private readonly now: () => number = () => Date.now(),
    /**
     * Reports whether a session has a turn IN PROGRESS right now (its result has
     * not been reached yet). A turn mid-flight is NOT idle even though its activity
     * clock is stale: the clock only ticks at turn START (get/register), so a turn
     * that outlives the idle timeout — a slow build/test tool, or an AskUserQuestion
     * awaiting the user — would otherwise be swept or LRU-evicted WHILE ALIVE, which
     * severs its control channel and kills the live turn. Injected (not read from a
     * global) so the registry stays decoupled from the websocket's activeStreams.
     * Defaults to "never active" so tests / standalone use are unaffected (guard is
     * then a no-op) and the previous two-arg construction still compiles.
     */
    private readonly isActive: (sessionId: string) => boolean = () => false
  ) {}

  /** Live resident count. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Non-mutating lookup — the engine currently held for `sessionId`, or `undefined`.
   * Unlike {@link get} this does NOT touch the activity clock and does NOT crash-evict
   * a torn-down entry. Story 38.7 uses it for identity checks ("is the registry's
   * engine for this session still the one my turn owns?") during post-turn
   * reconciliation, where a side effect (touch / evict) would be wrong.
   */
  peek(sessionId: string): ChatEngine | undefined {
    return this.entries.get(sessionId)?.engine;
  }

  /** Snapshot for the policy helpers (sessionId + liveness clock). */
  private infos(): ResidencyEntryInfo[] {
    return [...this.entries.entries()].map(([sessionId, e]) => ({ sessionId, lastActivityAt: e.lastActivityAt }));
  }

  /**
   * Return the resident engine for `sessionId`, or `undefined` if none is resident
   * or it was torn down out of band (crash / external close). A dead engine is
   * dropped here (crash hygiene) so the caller creates a fresh, resuming engine.
   * Touches the activity clock on a live hit (a reused turn counts as activity).
   */
  get(sessionId: string): ChatEngine | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    if (entry.engine.isLive?.() === false) {
      // Torn down elsewhere — evict the stale handle (best-effort close, no reuse).
      log.info(`resident engine for ${sessionId} is no longer live — dropping (next send resumes)`);
      this.entries.delete(sessionId);
      void this.safeClose(entry.engine, sessionId);
      return undefined;
    }
    entry.lastActivityAt = this.now();
    return entry.engine;
  }

  /**
   * Register `engine` as the resident engine for `sessionId` and take ownership of
   * its lifecycle (marks it resident so it stops closing at turn end). A no-op for
   * non-SDK or residency-incapable engines (CLI lifecycle untouched). If an engine
   * is already resident for this session it is replaced (old one closed). Enforces
   * the count cap by evicting LRU sessions (never this one). Returns the list of
   * evicted session ids (for logging/telemetry).
   */
  async register(sessionId: string, engine: ChatEngine, engineMode: 'sdk' | 'cli'): Promise<string[]> {
    if (engineMode !== 'sdk' || !supportsResidency(engine)) {
      return [];
    }

    // Replace any existing resident engine for this session.
    const prev = this.entries.get(sessionId);
    if (prev && prev.engine !== engine) {
      await this.safeClose(prev.engine, sessionId);
    }

    engine.setResident!(true);
    this.entries.set(sessionId, { engine, engineMode, lastActivityAt: this.now() });

    // Enforce the count cap — evict LRU, protecting the session just registered
    // AND every session with a turn in progress (evicting a live turn would sever
    // its control channel mid-flight). Protected entries still COUNT toward the
    // cap, so the resident set may briefly exceed it rather than kill a live turn.
    const { maxEngines } = this.getConfig();
    const activeIds = [...this.entries.keys()].filter((id) => this.isActive(id));
    const victims = selectLruEvictions(this.infos(), maxEngines, 0, [sessionId, ...activeIds]);
    for (const victim of victims) {
      await this.evict(victim, 'lru');
    }
    return victims;
  }

  /** Mark a turn of activity on a resident session (keeps it out of the idle sweep). */
  touch(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (entry) entry.lastActivityAt = this.now();
  }

  /** Explicitly remove + close a session's resident engine (idempotent). */
  async remove(sessionId: string): Promise<void> {
    await this.evict(sessionId, 'explicit');
  }

  /**
   * Re-key a resident entry when the SDK assigns a different sessionId than the
   * initial key (mirrors websocket rekeyStream). No-op if nothing is resident under
   * the old key or the new key already holds a different engine.
   */
  rekey(oldSessionId: string, newSessionId: string): void {
    if (oldSessionId === newSessionId) return;
    const entry = this.entries.get(oldSessionId);
    if (!entry) return;
    const existing = this.entries.get(newSessionId);
    if (existing && existing.engine !== entry.engine) {
      // A different engine already owns the new key — don't clobber it.
      return;
    }
    this.entries.delete(oldSessionId);
    this.entries.set(newSessionId, entry);
  }

  /**
   * Close + drop every session idle beyond the timeout. Returns the evicted ids.
   * Driven by the periodic timer (start()) or directly by tests.
   */
  async sweepIdle(): Promise<string[]> {
    const { idleTimeoutMs } = this.getConfig();
    // A turn in progress is never idle, even with a stale activity clock (the clock
    // ticks only at turn start). Skip active sessions so a long-running turn — a slow
    // build/test tool, or an AskUserQuestion awaiting the user — is not evicted
    // mid-flight (which would sever its control channel and kill the live turn). The
    // clock resumes measuring from turn END via touch() in the completion handler.
    const expired = selectIdleExpired(this.infos(), idleTimeoutMs, this.now())
      .filter((sessionId) => !this.isActive(sessionId));
    for (const sessionId of expired) {
      await this.evict(sessionId, 'idle');
    }
    return expired;
  }

  /** Begin the periodic idle sweep. Idempotent; interval defaults to 60s. */
  start(intervalMs = 60_000): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      void this.sweepIdle().catch((err) => log.warn(`idle sweep failed: ${err instanceof Error ? err.message : String(err)}`));
    }, intervalMs);
    // Do not keep the process alive solely for the sweep.
    this.sweepTimer.unref?.();
  }

  /** Stop the periodic sweep and close every resident engine (server shutdown). */
  async stop(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const ids = [...this.entries.keys()];
    for (const sessionId of ids) {
      await this.evict(sessionId, 'shutdown');
    }
  }

  private async evict(sessionId: string, reason: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.entries.delete(sessionId);
    log.info(`evicting resident engine for ${sessionId} (${reason})`);
    await this.safeClose(entry.engine, sessionId);
  }

  private async safeClose(engine: ChatEngine, sessionId: string): Promise<void> {
    try {
      // Drop the resident flag first so, even if close races a final turn, the
      // engine falls back to its own turn-end teardown.
      engine.setResident?.(false);
      await engine.close?.();
    } catch (err) {
      log.warn(`close failed for resident engine ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
