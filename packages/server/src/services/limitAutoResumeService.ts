/**
 * Story 50.3: the limit auto-resume TRIGGER (Epic 50's third entrance).
 *
 * ## What this service is, and is not
 *
 * When a turn dies on a usage limit, this service decides whether to put ONE
 * once-entry into the 50.1 prompt-schedule ledger — and that is all it does.
 * It owns NO firing logic (the 50.1 scheduler fires), NO detection of its own
 * (Task 4 wires calls into the four EXISTING turn-death sites), and NO polling
 * (the reset time comes from the existing usage poller's data, plus at most one
 * on-demand `probe()` that rides the probe's own dedupe/throttle discipline —
 * SM Decision 1, PO-approved). The one later addition: an account switch pulls
 * its pending reservations forward to now (`onAccountSwitched`) — the scheduler
 * still does the firing.
 *
 * ## The judgment ladder, in order
 *
 *  1. provider guard — Claude only (AC10): Codex's limit vocabulary differs and an
 *     absolute reset time is unverified there, so a Codex turn returns an EXPLICIT
 *     `not-eligible-codex` instead of silently misbehaving (Codex's parseCodexError
 *     also mints RATE_LIMIT_EXCEEDED, so without this guard Codex turns would book
 *     ghost reservations).
 *  2. opt-in gate (AC8) — one consent switch per error kind, both fail-closed:
 *     `limitAutoResumeEnabled === true` for usage-limit deaths,
 *     `transientAutoRetryEnabled === true` for transient (529-family) deaths —
 *     or NOTHING else is touched: no probe, no ledger, no notification (the OFF
 *     state must be byte-identical to pre-50.3 behavior).
 *  3. duplicate guard (AC9) — one active auto-resume reservation per target, ever.
 *  4. reset-time ladder (AC2/3): fresh usage cache → one on-demand probe → notice-
 *     phrase parse. All three fail → NO reservation + a notification (AC4): there
 *     is structurally no "guess and fire" path — a null reset never reaches
 *     `create()`.
 *  5. margin (AC7): fire at `max(reset, now) + RESET_MARGIN_MS`, never at the bare
 *     boundary.
 *
 * ## The transient branch (529 Overloaded family)
 *
 * A turn killed by a TRANSIENT server error (`errorKind: 'transient'` — 529
 * Overloaded on the SDK path, the CLI's "API Error: …" scrapes) has no knowable
 * heal instant, so rungs 4–5 are replaced by a flat `now + TRANSIENT_RETRY_DELAY_MS`
 * reservation. The retry loop needs no poller: if the retried turn dies on the same
 * error, the same turn-death site fires this trigger again. The loop's brake is
 * `transientAutoRetryLimit` (≥1 = cap on CONSECUTIVE retries per target;
 * absent/0 = unlimited — the user's chosen default), counted here and reset only
 * by `noteTurnSuccess` — wall-clock heuristics can't tell a long healthy turn
 * from a long outage, so only a completed turn breaks the chain.
 *
 * Every decision (including refusals) is recorded in an in-memory map keyed by
 * target — the 50.4 card's data source (SM Decision 5). Not persisted: the
 * reservation itself lives in the ledger, and a skipped decision was already
 * announced via notification.
 */

import type {
  EngineProvider,
  LimitAutoResumeRefusalKind,
  PermissionMode,
  SubscriptionRateLimit,
  UserPreferences,
} from '@hammoc/shared';
import { resolveTransientAutoRetryLimit } from '@hammoc/shared';
import {
  promptScheduleService,
  type PromptScheduleCreateInput,
  type PromptScheduleCreateResult,
} from './promptScheduleService.js';
import type { PromptScheduleEntry, PromptScheduleSummary } from '@hammoc/shared';
import { rateLimitProbeService } from './rateLimitProbeService.js';
import { preferencesService } from './preferencesService.js';
import { notificationService, type LimitAutoResumeNotificationInput } from './notificationService.js';
import { projectService } from './projectService.js';
import { getSessionPermissionMode } from '../handlers/websocket.js';
import { resolveResetFromUsage, parseResetPhrase } from '../utils/limitResetTime.js';
import { runnerInstanceEpisode } from '../utils/runnerEpisode.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('limitAutoResume');

/**
 * Safety margin past the reset instant (AC7). Firing AT the boundary risks an
 * immediate re-hit of the same limit: server↔Anthropic clock skew and usage-
 * aggregation lag can leave the window reading "still saturated" for a short
 * while after the nominal reset, and 5 minutes also covers one full 2-minute
 * poll interval plus the cache-freshness window, so the first post-resume poll
 * sees genuinely post-reset numbers. The `max(now, …)` term in the fireAt
 * formula additionally guards the case where a stale cache handed us a reset
 * that has ALREADY passed — the limit is over, so firing `margin` from now is
 * legitimate, and it keeps the entry clear of 50.1's past-fire-time rejection.
 */
export const RESET_MARGIN_MS = 5 * 60 * 1000;

/**
 * The chain prompt for the bare-session branch (AC6). English on purpose — the
 * same rule as 50.1's scheduled firings (a scheduled turn has no user-locale
 * context; the primitive's 'en' default).
 */
export const CONTINUE_PROMPT =
  'The previous turn was cut off by a usage limit, and the limit has now reset. ' +
  'Continue the work you were doing when the turn was interrupted.';

/**
 * Retry interval for transient server errors. Five minutes matches RESET_MARGIN_MS's
 * rationale (clears clock skew and the usage poller's cadence) while staying short
 * enough that an overnight outage costs at most one attempt per five minutes.
 */
export const TRANSIENT_RETRY_DELAY_MS = 5 * 60 * 1000;

/** The transient sibling of CONTINUE_PROMPT — same English-only rule. */
export const TRANSIENT_CONTINUE_PROMPT =
  'The previous turn failed with a temporary server-side API error (e.g. 529 Overloaded), ' +
  'and this is an automatic retry. Continue the work you were doing when the turn was interrupted.';

/**
 * CLI-path classifier: the PTY scrape throws BOTH the usage cap and the transient
 * "API Error: …" family under the one RATE_LIMIT_EXCEEDED code, so call sites split
 * them by the notice's framing — `API Error:` is the CLI's own prefix for transient
 * server errors (cliModalDetect.detectRateLimit) and never opens a usage-cap notice.
 * SDK-path sites don't need this (their apiErrorCode is exact).
 */
export function classifyLimitNotice(noticeText: string): 'usage-limit' | 'transient' {
  return /^\s*API Error:/i.test(noticeText) ? 'transient' : 'usage-limit';
}

/** Aggregation-target vocabulary. Story 55.4 adds `runner` — one script-runner
 *  INSTANCE (keyed by instanceId): the duplicate guard, the transient retry cap
 *  and the streak all count per instance, never per project ("프로젝트당 러너
 *  하나" premise dismantled). */
export type LimitAutoResumeTargetKind = 'session' | 'runner';

/** Input contract (Task 3.1). Callers only invoke this on rate-limit turn deaths. */
export interface LimitAutoResumeSignal {
  kind: LimitAutoResumeTargetKind;
  provider: EngineProvider;
  projectSlug: string;
  workingDirectory: string;
  /** Required for `kind: 'session'` — the chain-push target. */
  sessionId?: string;
  /** Required for `kind: 'runner'` — the error-paused instance to resume (Story 55.4). */
  instanceId?: string;
  /** The engine's limit notice verbatim (carries the human-readable reset time). */
  noticeText: string;
  /**
   * What killed the turn. 'usage-limit' (default) books at the limit's reset;
   * 'transient' (529 Overloaded family) books a flat now+5min retry instead.
   */
  errorKind?: 'usage-limit' | 'transient';
}

export type LimitAutoResumeOutcomeKind =
  | 'scheduled'
  | 'skipped-unresolved'
  | 'skipped-create-refused'
  | 'skipped-retry-cap'
  | 'already-scheduled'
  | 'disabled'
  | 'not-eligible-codex'
  /** SR-B #6: a reservation for this SAME pause episode already settled
   * (user-cancelled / fired / expired) — never re-book it. */
  | 'skipped-episode-settled';

/** One judgment's result — also the recorded card datum (SM Decision 5). */
export interface LimitAutoResumeDecision {
  outcome: LimitAutoResumeOutcomeKind;
  fireAt?: number;
  entryId?: string;
  /** English diagnostic for the record and the log — never shown to a person as is. */
  reason?: string;
  /** `skipped-create-refused`: the ledger's refusal kind — what a person is told (RU-13.3 v2 #38). */
  refusal?: LimitAutoResumeRefusalKind;
}

/** Injection seam (49.3/50.1 discipline): tests fake every dep; production lazily dereferences. */
export interface LimitAutoResumeServiceDeps {
  prefs?: { read: () => Promise<UserPreferences> };
  probe?: {
    getCachedResult: () => SubscriptionRateLimit | null;
    probe: () => Promise<SubscriptionRateLimit | null>;
  };
  schedule?: {
    create: (input: PromptScheduleCreateInput) => Promise<PromptScheduleCreateResult>;
    list: () => Promise<PromptScheduleSummary>;
    /** SR-B #6: episode-scoped lookup across ALL statuses (the active-only
     * list cannot see a cancelled reservation). Optional — absent (older
     * fakes) skips the episode guard. */
    findRunnerAutoResume?: (instanceId: string, episode: number) => Promise<{ id: string; status: string } | undefined>;
    /** SR-B verify 신규-1: cancel a dead reservation (booked for a previous
     * pause episode) so the current episode can book its own. Optional —
     * absent (older fakes) keeps the pre-fix "already scheduled" answer. */
    cancel?: (id: string) => Promise<unknown>;
    /** Account-switch hook: pull matching reservations forward and fire them
     * now. Optional — absent (older fakes) makes the hook a no-op. */
    fireNow?: (match: (entry: PromptScheduleEntry) => boolean) => Promise<PromptScheduleEntry[]>;
  };
  /** SR-B #6/#7: current pause-episode identity of a runner instance
   * (meta.json mtime — utils/runnerEpisode). Optional — absent skips the
   * episode axis entirely (state-only behavior). */
  runnerEpisode?: (projectSlug: string, instanceId: string) => number | undefined;
  notify?: { limitAutoResume: (input: LimitAutoResumeNotificationInput) => Promise<void> };
  authority?: {
    getLiveMode: (sessionId: string) => PermissionMode | undefined;
    getEffectivePermissionMode: (originalPath: string) => Promise<PermissionMode>;
  };
  now?: () => number;
}

class LimitAutoResumeService {
  private readonly deps: LimitAutoResumeServiceDeps;
  /** Last decision per target — `session:<id>` / `runner:<instanceId>` (SM Decision 5; runner axis Story 55.4; the queue axis retired in 55.5). */
  private readonly lastDecisions = new Map<string, LimitAutoResumeDecision>();
  /** Consecutive transient-retry count per target — the retry cap's ledger. In-memory
   *  on purpose: a server restart forgetting the streak only re-arms retries, never
   *  fires one early, and the reservation itself survives in the schedule ledger. */
  private readonly transientAttempts = new Map<string, number>();
  /** The judgment in flight per target (`<kind>:<key>`) — the next signal for it waits (RU-13.3 v2 #3). */
  private readonly judging = new Map<string, Promise<LimitAutoResumeDecision>>();

  constructor(deps: LimitAutoResumeServiceDeps = {}) {
    this.deps = deps;
  }

  /** 50.4's card data source. REST/socket exposure is 50.4's; this getter is the boundary. */
  getLastDecision(kind: LimitAutoResumeTargetKind, key: string): LimitAutoResumeDecision | undefined {
    return this.lastDecisions.get(`${kind}:${key}`);
  }

  /**
   * Turn-success hook — the transient chain breaker. Called by the turn-success
   * sites (websocket session path); only a COMPLETED turn resets
   * the consecutive-retry count for its target. For the `runner` kind the caller
   * is the 55.4 observation rider, and the only reset signal is an OBSERVED
   * instance completion — a measurable progress fact, never a wall-clock
   * heuristic (the 50.3 rule verbatim).
   */
  noteTurnSuccess(kind: LimitAutoResumeTargetKind, key: string): void {
    this.transientAttempts.delete(`${kind}:${key}`);
    // SR-B v2 #4: the conversation got past the failure — its pending "continue" would
    // redo finished work or cut into what it does now.
    if (kind === 'session') void this.withdrawSessionAutoResume(key, 'a later turn of the conversation completed');
  }

  /**
   * SR-B v2 #4: a conversation's auto-resume reservation is a decision about the turn that
   * failed, and nothing tied it to that failure — a later turn that completed, or a later
   * message of the conversation the engine fallback moved to the other engine, left it
   * standing, and it fired "continue" on finished work (or on the moved message, alongside
   * the other engine). Those two events withdraw it. A later turn that fails here again
   * keeps reusing it ('already-scheduled'). Never throws.
   */
  async withdrawSessionAutoResume(sessionId: string, why: string): Promise<void> {
    const cancel = this.schedule().cancel;
    if (!cancel) return;
    try {
      const { entries } = await this.schedule().list();
      for (const entry of entries) {
        if (entry.origin !== 'limit-auto-resume' || entry.target.kind !== 'session' || entry.target.sessionId !== sessionId) continue;
        const result = (await cancel(entry.id)) as { ok?: boolean } | undefined;
        if (result?.ok) log.info(`auto-resume reservation ${entry.id} of session ${sessionId} withdrawn: ${why}`);
      }
    } catch (err) {
      log.warn(`auto-resume withdrawal for session ${sessionId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The one entry point. Judges the signal down the ladder (see module header) and
   * returns the decision it recorded. Never throws for a judgment refusal — only
   * for unexpected infrastructure errors, which the fire-and-forget call sites log.
   */
  async maybeScheduleAutoResume(signal: LimitAutoResumeSignal): Promise<LimitAutoResumeDecision> {
    const recordKey =
      signal.kind === 'runner' ? (signal.instanceId ?? '') : (signal.sessionId ?? '');
    // One judgment per target at a time (RU-13.3 v2 #3): the duplicate guard (3.)
    // reads the ledger and the reservation is created several awaits later (usage
    // probe, authority read). Two overlapping limit deaths of one conversation both
    // read "none booked" in that window and booked two resumes. A later signal for
    // the same target now waits for the earlier judgment, then runs the guard itself.
    const lockKey = `${signal.kind}:${recordKey}`;
    const before = this.judging.get(lockKey);
    const run = (before ? before.catch(() => undefined) : Promise.resolve()).then(() =>
      this.judge(signal, recordKey),
    );
    this.judging.set(lockKey, run);
    const settle = () => {
      if (this.judging.get(lockKey) === run) this.judging.delete(lockKey);
    };
    run.then(settle, settle);
    return run;
  }

  private async judge(signal: LimitAutoResumeSignal, recordKey: string): Promise<LimitAutoResumeDecision> {

    // 1. Claude only (AC10) — immediate, before any service is touched.
    if (signal.provider !== 'claude') {
      return this.record(signal.kind, recordKey, { outcome: 'not-eligible-codex' });
    }

    // 2. Opt-in gate (AC8) — the first policy judgment, one consent switch PER
    //    error kind: a 529 is a server-side outage, not the user's usage limit,
    //    so agreeing to resume after a limit must not consent to outage retries
    //    (and vice versa). Same fail-closed rule on both — anything but an
    //    explicit stored `true` leaves every other service untouched.
    const isTransient = signal.errorKind === 'transient';
    const prefs = await this.prefs().read();
    const enabled = isTransient ? prefs.transientAutoRetryEnabled : prefs.limitAutoResumeEnabled;
    if (enabled !== true) {
      return this.record(signal.kind, recordKey, { outcome: 'disabled' });
    }

    if (signal.kind === 'session' && !signal.sessionId) {
      // Contract violation from a call site — no target to chain into.
      return this.record(signal.kind, recordKey, {
        outcome: 'skipped-unresolved',
        reason: 'session signal carried no sessionId',
      });
    }
    if (signal.kind === 'runner' && !signal.instanceId) {
      // Contract violation from a call site — no instance to resume (Story 55.4).
      return this.record(signal.kind, recordKey, {
        outcome: 'skipped-unresolved',
        reason: 'runner signal carried no instanceId',
      });
    }

    // The pause-episode identity is needed BEFORE the duplicate guard — see 3.
    let episode: number | undefined;
    if (signal.kind === 'runner' && signal.instanceId) {
      episode = this.deps.runnerEpisode
        ? this.deps.runnerEpisode(signal.projectSlug, signal.instanceId)
        : runnerInstanceEpisode(signal.projectSlug, signal.instanceId);
    }

    // 3. Duplicate guard (AC9): at most one live auto-resume reservation per target,
    //    so back-to-back limit turns cannot stack entries. SR-B verify round
    //    신규-1: the guard must compare EPISODES, not just instances — an active
    //    reservation booked for a PREVIOUS pause episode is already dead (firing
    //    refuses on the mismatch), and answering "already scheduled" for it left
    //    the NEW episode with no auto-resume at all (manual resume → immediate
    //    re-limit was exactly that shape). A dead reservation is cancelled and
    //    replaced; a same-episode (or episode-less) one dedupes as before.
    const summary = await this.schedule().list();
    const existing = summary.entries.find(
      (e) =>
        e.origin === 'limit-auto-resume' &&
        (signal.kind === 'runner'
          ? e.target.kind === 'runner-resume' && e.target.instanceId === signal.instanceId
          : e.target.kind === 'session' && e.target.sessionId === signal.sessionId),
    );
    if (existing) {
      const bookedEpisode =
        existing.target.kind === 'runner-resume' ? existing.target.episode : undefined;
      const staleEpisode =
        signal.kind === 'runner' &&
        episode !== undefined &&
        bookedEpisode !== undefined &&
        bookedEpisode !== episode;
      const cancel = this.schedule().cancel;
      if (!staleEpisode || !cancel) {
        return this.record(signal.kind, recordKey, {
          outcome: 'already-scheduled',
          entryId: existing.id,
          fireAt: existing.nextFireAt,
        });
      }
      await cancel(existing.id);
    }

    // 3′. Episode guard (SR-B #6): the active-only list above cannot see a
    //     reservation the USER cancelled. A server restart wipes the
    //     observer's transition memory, so the unchanged pause episode is
    //     re-observed as "new" — without this, that re-observation re-booked
    //     the cancelled reservation and overrode the user's decision. The
    //     episode identity (meta mtime) survives the restart exactly because
    //     no transition happened.
    if (signal.kind === 'runner' && signal.instanceId) {
      const findRecord = this.schedule().findRunnerAutoResume;
      if (episode !== undefined && findRecord) {
        const settled = await findRecord(signal.instanceId, episode);
        if (settled) {
          return this.record(signal.kind, recordKey, {
            outcome: 'skipped-episode-settled',
            entryId: settled.id,
            reason: `an auto-resume reservation for this same pause episode already ${settled.status} — not re-booking`,
          });
        }
      }
    }

    const now = this.now();
    const attemptKey = `${signal.kind}:${recordKey}`;
    const priorAttempts = this.transientAttempts.get(attemptKey) ?? 0;
    let fireAt: number;

    if (isTransient) {
      // 4'. Transient branch (module header): no knowable heal instant → no reset
      //     ladder, a flat now+delay retry. The only judgment left is the cap:
      //     ≥1 caps CONSECUTIVE retries per target; absent/0/invalid = unlimited.
      const cap = resolveTransientAutoRetryLimit(prefs.transientAutoRetryLimit);
      if (cap !== null && priorAttempts >= cap) {
        const decision = this.record(signal.kind, recordKey, {
          outcome: 'skipped-retry-cap',
          reason: `consecutive transient-error retry cap reached (${cap})`,
        });
        await this.notify().limitAutoResume({ status: 'skipped', cause: { code: 'retry-cap', cap } });
        return decision;
      }
      fireAt = now + TRANSIENT_RETRY_DELAY_MS;
    } else {
      // 4. Reset-time ladder (AC2/3, SM Decision 1):
      //    ① fresh cache (default 4-min freshness) → structured resolution;
      //    ② one on-demand probe() — NOT a new poller: it joins any in-flight probe,
      //      short-circuits inside a throttle window and honours the generation guard.
      //      Needed because polling stops when the last client disconnects, so in the
      //      epic's flagship scenario (unattended overnight batch) the cache is almost
      //      certainly stale and rung ① alone would demote the fragile phrase parse to
      //      the DEFAULT path — the inversion correction 1 exists to prevent;
      //    ③ the notice-phrase parse, the only rung with fuzzy rules.
      let reset = resolveResetFromUsage(this.probe().getCachedResult(), now);
      if (reset === null) {
        const probed = await this.probe().probe();
        reset = resolveResetFromUsage(probed, now);
      }
      if (reset === null) {
        reset = parseResetPhrase(signal.noticeText, now);
      }

      // 5. Unresolvable → NO reservation, loud notice (AC4). There is no code path from
      //    a null reset to create() — guessing is structurally impossible.
      if (reset === null) {
        const decision = this.record(signal.kind, recordKey, {
          outcome: 'skipped-unresolved',
          reason: 'reset time could not be determined (usage data and notice text both inconclusive)',
        });
        await this.notify().limitAutoResume({ status: 'skipped', cause: { code: 'unresolved' } });
        return decision;
      }

      // 6. Margin + always-future correction (AC7, SM Decision 2) — see RESET_MARGIN_MS.
      fireAt = Math.max(reset + RESET_MARGIN_MS, now + RESET_MARGIN_MS);
    }

    // 7. Authority for the creation-time clamp — the 50.1 Decision 2 ladder. The
    //    requestedMode stays OMITTED (inherit), so widening is structurally impossible.
    let authorityMode: PermissionMode | undefined;
    if (signal.kind === 'session' && signal.sessionId) {
      authorityMode = this.authority().getLiveMode(signal.sessionId);
    }
    authorityMode ??= await this.authority().getEffectivePermissionMode(signal.workingDirectory);

    const input: PromptScheduleCreateInput =
      signal.kind === 'runner'
          ? {
              // Resuming is an action, not a prompt — empty prompt is valid (Story 55.4).
              prompt: '',
              // The episode rides the target (SR-B #7): firing verifies it is
              // STILL the pause this reservation was booked for.
              target: {
                kind: 'runner-resume',
                projectSlug: signal.projectSlug,
                instanceId: signal.instanceId!,
                ...(episode !== undefined ? { episode } : {}),
                // The cause rides the target too (RU-15.2 v2 #29): an empty
                // prompt leaves no other trace in the ledger, and the runner
                // screens must not call a 529 retry a usage-limit reset.
                cause: isTransient ? 'transient' : 'usage-limit',
              },
              recurrence: { kind: 'once', at: fireAt },
              authorityMode,
              origin: 'limit-auto-resume',
            }
          : {
            prompt: isTransient ? TRANSIENT_CONTINUE_PROMPT : CONTINUE_PROMPT,
            target: {
              kind: 'session',
              sessionId: signal.sessionId!,
              projectSlug: signal.projectSlug,
              workingDirectory: signal.workingDirectory,
            },
            recurrence: { kind: 'once', at: fireAt },
            authorityMode,
            origin: 'limit-auto-resume',
          };

    const result = await this.schedule().create(input);
    if (!result.ok) {
      // A ledger refusal (cap etc.) is NEVER swallowed — same exit as AC4.
      const decision = this.record(signal.kind, recordKey, {
        outcome: 'skipped-create-refused',
        reason: `reservation refused by the ledger: ${result.kind}`,
        refusal: result.kind,
      });
      await this.notify().limitAutoResume({ status: 'skipped', cause: { code: 'create-refused', refusal: result.kind } });
      return decision;
    }

    // The consecutive-retry streak only advances on a BOOKED retry — refusals above
    // don't consume cap budget, and noteTurnSuccess is the only reset.
    if (isTransient) {
      this.transientAttempts.set(attemptKey, priorAttempts + 1);
    }

    const decision = this.record(signal.kind, recordKey, {
      outcome: 'scheduled',
      fireAt,
      entryId: result.entry.id,
    });
    log.info(
      `auto-resume scheduled: kind=${signal.kind}, key=${recordKey}, transient=${isTransient}, fireAt=${new Date(fireAt).toISOString()}, entry=${result.entry.id}`,
    );
    // Visibility/cancel (hard constraint 2) comes free via the ledger: the entry is
    // in list(), so the 50.2 MCP list and the 50.4 panel see it with zero extra work.
    await this.notify().limitAutoResume({ status: 'scheduled', fireAt, ...(isTransient ? { transient: true } : {}) });
    return decision;
  }

  /**
   * Account-switch hook. Usage limits are per account, so a reservation waiting out
   * the PREVIOUS account's reset has nothing left to wait for once another account is
   * active: every pending auto-resume reservation fires now. Transient retries ride
   * along — they were minutes away anyway. The new account's usage is never checked:
   * if it is limited too, the fired turn dies on that limit and the ladder above books
   * a fresh reservation against ITS reset.
   *
   * Each pulled reservation is re-recorded at its new fire time — the chat banner reads
   * the record, not the ledger, and would otherwise keep promising the old time.
   */
  async onAccountSwitched(): Promise<number> {
    const fireNow = this.schedule().fireNow;
    if (!fireNow) return 0;
    const pulled = await fireNow((e) => e.origin === 'limit-auto-resume');
    for (const entry of pulled) {
      const decision: LimitAutoResumeDecision = { outcome: 'scheduled', fireAt: entry.nextFireAt, entryId: entry.id };
      if (entry.target.kind === 'session') this.record('session', entry.target.sessionId, decision);
      else if (entry.target.kind === 'runner-resume') this.record('runner', entry.target.instanceId, decision);
    }
    if (pulled.length > 0) {
      log.info(`account switched: fired ${pulled.length} pending auto-resume reservation(s) now`);
    }
    return pulled.length;
  }

  private record(
    kind: LimitAutoResumeTargetKind,
    key: string,
    decision: LimitAutoResumeDecision,
  ): LimitAutoResumeDecision {
    this.lastDecisions.set(`${kind}:${key}`, decision);
    return decision;
  }

  // ── seams (production defaults dereference lazily — the 50.1 cyclic-import discipline) ──

  private prefs(): NonNullable<LimitAutoResumeServiceDeps['prefs']> {
    return this.deps.prefs ?? { read: () => preferencesService.readPreferences() };
  }

  private probe(): NonNullable<LimitAutoResumeServiceDeps['probe']> {
    return (
      this.deps.probe ?? {
        getCachedResult: () => rateLimitProbeService.getCachedResult(),
        probe: () => rateLimitProbeService.probe(),
      }
    );
  }

  private schedule(): NonNullable<LimitAutoResumeServiceDeps['schedule']> {
    return (
      this.deps.schedule ?? {
        create: (input) => promptScheduleService.create(input),
        list: () => promptScheduleService.list(),
        findRunnerAutoResume: (instanceId, episode) =>
          promptScheduleService.findRunnerAutoResumeRecord(instanceId, episode),
        cancel: (id) => promptScheduleService.cancel(id),
        fireNow: (match) => promptScheduleService.fireNow(match),
      }
    );
  }

  private notify(): NonNullable<LimitAutoResumeServiceDeps['notify']> {
    return this.deps.notify ?? { limitAutoResume: (input) => notificationService.notifyLimitAutoResume(input) };
  }

  private authority(): NonNullable<LimitAutoResumeServiceDeps['authority']> {
    return (
      this.deps.authority ?? {
        getLiveMode: (sessionId) => getSessionPermissionMode(sessionId),
        getEffectivePermissionMode: (originalPath) => projectService.getEffectivePermissionMode(originalPath),
      }
    );
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }
}

export const limitAutoResumeService = new LimitAutoResumeService();
export { LimitAutoResumeService };
