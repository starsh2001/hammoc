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
 *     next send resumes it from JSONL (no state loss). "Idle" means no turn AND no
 *     viewer: while any client has the session open the clock does not run.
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
import type { SessionTailState } from '../utils/sessionTailState.js';
import type { CloseTimeKeeper } from '../utils/transcriptCloseTimes.js';
import { mcpSessionRegistry } from '../utils/mcpSessionRegistry.js';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('engineResidency');

interface ResidentEntry {
  engine: ChatEngine;
  engineMode: 'sdk' | 'cli';
  lastActivityAt: number;
  /**
   * Bumped by every use of the entry (get / touch). A reclaim that drew up its candidates
   * and then awaited something — the close of an earlier candidate takes seconds, and the
   * busy probe reads a file — compares this before acting, so a turn that started on the
   * candidate in between wins. A counter rather than the clock: two stamps inside one
   * millisecond would read as "untouched".
   */
  uses: number;
  /**
   * Project slug of the session's transcript, captured at register time so the idle
   * sweep can locate the JSONL for its ground-truth "still generating" check even
   * after the foreground stream (and its sessionProjectMap entry) is gone. Undefined
   * for a session whose project was never resolved — the tail probe then no-ops.
   */
  projectSlug?: string;
  /**
   * The registry's credential epoch when this engine was registered (SR-A v2 #4). An engine
   * reads the OAuth credential once at spawn and keeps that token in process memory, so an
   * entry from an earlier epoch is authenticated as whoever owned the credential back then —
   * see {@link EngineResidencyRegistry.markCredentialChanged}.
   */
  credentialEpoch: number;
  /**
   * A person (or the session's own agent) asked for this conversation's engine to be restarted
   * while it was busy (ISSUE-192). Like a credential change: no later turn reuses it, and the idle
   * sweep closes it once it is not busy — see {@link EngineResidencyRegistry.requestRestart}.
   */
  restartRequested?: boolean;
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
  /** Bumped on every change of the credential's owner — see markCredentialChanged. */
  private credentialEpoch = 0;
  /** Told after every resident engine closes — see setCloseFollower. */
  private closeFollower: ((projectSlug: string, sessionId: string) => Promise<void>) | null = null;
  /** Keeps the transcript's times across every close — see setCloseTimeKeeper. */
  private closeTimeKeeper: CloseTimeKeeper | null = null;

  /**
   * @param getConfig returns the CURRENT normalized policy (read fresh each use so
   *   a preference change takes effect without re-instantiation).
   * @param now injectable clock for deterministic tests (defaults to Date.now).
   */
  constructor(
    private readonly getConfig: () => ResidencyPolicyConfig,
    private readonly now: () => number = () => Date.now(),
    /**
     * Reports whether a session's control channel is ALIVE right now: a turn in
     * progress (its result has not been reached yet), OR a parked human-input wait
     * (permission / plan approval / AskUserQuestion — the SDK's canUseTool promise
     * is pending on a human, which is by-design indefinite and writes nothing the
     * tail axis could see). Either is NOT idle even though the activity clock is
     * stale: the clock only ticks at turn START (get/register), so a turn that
     * outlives the idle timeout — a slow build/test tool, or an approval awaiting
     * the user — would otherwise be swept or LRU-evicted WHILE ALIVE, which severs
     * its control channel and kills the live turn (or aborts the parked approval —
     * production 2026-08-27). Injected (not read from a global) so the registry
     * stays decoupled from the websocket's activeStreams. Defaults to "never
     * active" so tests / standalone use are unaffected (guard is then a no-op)
     * and the previous two-arg construction still compiles.
     */
    private readonly isActive: (sessionId: string) => boolean = () => false,
    /**
     * Ground-truth "still producing output" probe (Story BS-20): what the RECORDS at
     * the tail of this engine's transcript say — did the turn settle, and when was the
     * file last written — or null when that cannot be read at all.
     *
     * This is the second busy axis, consulted for a session `isActive` does not see: a
     * background-task auto-resume follow-up generates on the resident engine with NO
     * attached 'running' stream (the engine subprocess appends JSONL directly), so
     * reclaiming it on the stale activity clock kills a live generation mid-flight
     * (production 2026-07-13: swept 17s after the last tool result while a detached
     * follow-up kept generating).
     *
     * It used to be the transcript's MTIME compared against the idle window, which
     * could not separate "writing right now" from "finished writing a moment ago" and
     * was therefore wrong both ways — a just-ended session counted busy for the whole
     * window, and a follow-up parked on a slow tool wrote nothing and looked idle,
     * which is the 2026-07-13 shape the mtime axis was introduced to prevent.
     *
     * Injected (fs stays out of the registry) so the eviction decisions remain
     * unit-testable; defaults to "unknown" so standalone/test use keeps the prior
     * behavior.
     */
    private readonly sessionTailState: (projectSlug: string, sessionId: string) => SessionTailState | null | Promise<SessionTailState | null> = () => null,
    /**
     * Whether some client has this session OPEN on screen right now (a socket in its
     * session room). A viewed session is never idle: the idle clock is what says "the
     * user walked away", and a session someone is looking at contradicts that however
     * long it has been since the last turn. The sweep re-stamps a viewed session's
     * activity clock on every pass, so the timeout only starts counting once the last
     * viewer leaves — the same "timeout on hidden" rule Claude Desktop applies to its
     * embedded engine, minus the process-tree kill. Injected so the registry stays
     * decoupled from the socket layer; defaults to "never viewed" (prior behavior).
     */
    private readonly isViewed: (sessionId: string) => boolean = () => false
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

  /**
   * RU-09.1.1 v2 #54: `follow` runs after every resident engine closes — whatever closed it (idle
   * sweep, cap, explicit removal, replacement, shutdown, crash cleanup) — with the project the
   * engine was registered for. An engine writes its last lines as it closes, to the transcript
   * path it was started with; the follower carries them to where the conversation is now when a
   * move took that path away. Its failure is logged, never thrown into the close.
   */
  setCloseFollower(follow: ((projectSlug: string, sessionId: string) => Promise<void>) | null): void {
    this.closeFollower = follow;
  }

  /**
   * RU-02 v2 verify9 #10: `keep` runs around every resident engine close, whatever closed it.
   * The engine writes housekeeping lines with no timestamp as it exits, and a resident engine
   * exits at moments that have nothing to do with the conversation (idle reclaim, the cap, a
   * relocation, a shutdown) — the transcript's mtime, every reader's "last activity", must not
   * move with them. Injected like the follower: the registry does not touch the file system.
   */
  setCloseTimeKeeper(keep: CloseTimeKeeper | null): void {
    this.closeTimeKeeper = keep;
  }

  /**
   * How many engines are resident, and how many of those are BUSY (Story BS-18 AC9).
   *
   * Counting only — nothing is evicted here. The busy test is the very predicate
   * {@link recycleIdle} uses to decide what it must leave alone, reused rather than restated:
   * a second definition would let the number a confirmation dialog promises drift from the
   * number the recycle actually leaves behind.
   */
  async liveCount(): Promise<{ total: number; busy: number }> {
    const now = this.now();
    const ids = [...this.entries.keys()];
    let busy = 0;
    for (const sessionId of ids) {
      if (await this.isBusy(sessionId, now)) busy++;
    }
    return { total: ids.length, busy };
  }

  /**
   * Whether the session's transcript says its engine is still producing on its own (a
   * detached follow-up) — the tail axis alone, for a caller whose own starting turn is
   * already the session's active stream. A reuse decision that would replace the engine
   * asks this first (RU-02 v2 #3): replacing it would kill that generation.
   */
  async isGenerating(sessionId: string): Promise<boolean> {
    return this.isGeneratingToDisk(sessionId, this.now());
  }

  /** The one busy predicate every reclaim path and the count share (see isGeneratingToDisk). */
  private async isBusy(sessionId: string, now: number): Promise<boolean> {
    return this.isActive(sessionId) || await this.isGeneratingToDisk(sessionId, now);
  }

  /**
   * Whether a candidate a reclaim picked earlier may still be closed now. The idle sweep
   * and the cap draw up their candidates, then close them one at a time — each close
   * awaits a process-tree snapshot that takes seconds, and the busy probe awaits a file
   * read. A turn that starts on a later candidate inside that window takes the engine out
   * of the registry with get() (bumping `uses`) and becomes active; closing it then severs
   * the turn's control channel. So the verdict is re-taken at the candidate's own turn, and
   * once more after the probe's await, right before the synchronous delete in evict() —
   * after which a starting turn no longer finds the engine and creates its own.
   */
  private async stillReclaimable(sessionId: string, uses: number, now: number): Promise<boolean> {
    if (this.entries.get(sessionId)?.uses !== uses) return false;
    if (await this.isBusy(sessionId, now)) return false;
    return this.entries.get(sessionId)?.uses === uses && !this.isActive(sessionId);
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
      this.detach(sessionId);
      void this.safeClose(entry, sessionId, 'gone');
      return undefined;
    }
    entry.lastActivityAt = this.now();
    entry.uses++;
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
  async register(sessionId: string, engine: ChatEngine, engineMode: 'sdk' | 'cli', projectSlug?: string): Promise<string[]> {
    if (engineMode !== 'sdk' || !supportsResidency(engine)) {
      return [];
    }

    // Replace any existing resident engine for this session.
    const prev = this.entries.get(sessionId);
    if (prev && prev.engine !== engine) {
      await this.safeClose(prev, sessionId, 'replaced');
    }

    engine.setResident!(true);
    this.entries.set(sessionId, { engine, engineMode, lastActivityAt: this.now(), uses: 0, projectSlug, credentialEpoch: this.credentialEpoch });

    return this.enforceCap([sessionId]);
  }

  /**
   * Enforce the count cap — evict LRU, sparing `spare` AND every session that is alive
   * right now: a foreground turn in progress (isActive) OR one whose transcript tail says
   * its turn has not settled (a detached background follow-up — isGeneratingToDisk).
   * Evicting either would sever a live control channel / kill a mid-flight generation.
   * Spared entries still COUNT toward the cap, so the resident set may exceed it rather
   * than kill live work — which is why the idle sweep runs this too: the protection ends
   * when the turn does, and nothing else would bring the count back down before the next
   * registration (with `idleTimeoutMs = 0` the sweep's idle half has nothing to do).
   *
   * The victim is re-selected after every eviction and re-judged at its own turn
   * (stillReclaimable). Under the cap the selection is empty before any probe, so the
   * common turn-start path never reads a transcript — a tail read is dearer than a stat.
   */
  private async enforceCap(spare: string[]): Promise<string[]> {
    const spared = new Set(spare);
    const evicted: string[] = [];
    for (;;) {
      const { maxEngines } = this.getConfig();
      const victim = selectLruEvictions(this.infos(), maxEngines, 0, [...spared])[0];
      if (victim === undefined) return evicted;
      if (await this.stillReclaimable(victim, this.entries.get(victim)!.uses, this.now())) {
        await this.evict(victim, 'lru');
        evicted.push(victim);
      } else {
        spared.add(victim);
      }
    }
  }

  /**
   * Record that the on-disk credential now belongs to a different account (switch, in-app
   * login / logout, or a change from outside — SR-A v2 #4·#5·#11). Every engine resident at
   * this moment holds the previous owner's token, so from here on none of them may carry a new
   * turn: {@link isCredentialStale} answers true for each until it is replaced, and the idle
   * sweep closes them as soon as they are not busy — viewed or not, since the next send would
   * replace them anyway. Busy ones are left running (a credential change must not kill live
   * work), which is why the mark has to outlive the recycle that follows it.
   */
  markCredentialChanged(): void {
    this.credentialEpoch++;
  }

  /** Whether the session's resident engine was registered before the last credential change. */
  isCredentialStale(sessionId: string): boolean {
    const entry = this.entries.get(sessionId);
    return entry !== undefined && entry.credentialEpoch !== this.credentialEpoch;
  }

  /**
   * Restart one conversation's engine (ISSUE-192): an engine reads its MCP servers, plugins,
   * hooks and `CLAUDE.md` only when it starts, so a change to them reaches a conversation only
   * through a fresh engine. Closed now when not busy — the next send resumes the conversation from
   * its transcript on a new engine, as after an idle timeout. A busy engine (a turn in progress, a
   * card awaiting a person, a detached follow-up still generating) is only marked: closing it
   * would kill that work, and the caller may be the turn itself (its agent asking through a tool).
   * A marked engine carries no further turn (the send path replaces it) and the idle sweep closes
   * it as soon as it settles — the credential-change rule.
   */
  async requestRestart(sessionId: string): Promise<'closed' | 'scheduled' | 'none'> {
    const entry = this.entries.get(sessionId);
    if (!entry) return 'none';
    if (await this.stillReclaimable(sessionId, entry.uses, this.now())) {
      await this.evict(sessionId, 'restart');
      return 'closed';
    }
    const current = this.entries.get(sessionId);
    if (!current) return 'closed';
    current.restartRequested = true;
    return 'scheduled';
  }

  /** Whether a restart was asked for this session's engine while it was busy (see requestRestart). */
  isRestartRequested(sessionId: string): boolean {
    return this.entries.get(sessionId)?.restartRequested === true;
  }

  /** Mark a turn of activity on a resident session (keeps it out of the idle sweep). */
  touch(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.lastActivityAt = this.now();
    entry.uses++;
  }

  /** Explicitly remove + close a session's resident engine (idempotent). */
  async remove(sessionId: string): Promise<void> {
    await this.evict(sessionId, 'explicit');
  }

  /**
   * {@link remove}, but only once the engine is no longer producing a detached follow-up
   * (SR-A v2 #3). For a writer that takes the session over from outside (the runner's resume
   * leg) and has already claimed its stream: no new send can start on the engine, but a
   * follow-up it began on its own (a background task's completion) keeps generating with no
   * stream at all, and closing it would drop that answer and leave the transcript mid-turn.
   * The wait ends when the tail settles or falls silent past the cap (isGeneratingToDisk).
   * Returns false, removing nothing, when `signal` aborts first.
   *
   * `humanWaitPending`: a person's card the follow-up raised is open (SR-A v2 #2). Waiting on a
   * person is by-design indefinite and writes nothing, so the silence cap does not run out
   * under it — the ISSUE-145 rule, here for the engine the card belongs to.
   */
  async removeWhenSettled(sessionId: string, signal?: AbortSignal, pollMs = 500, humanWaitPending?: () => boolean): Promise<boolean> {
    while (humanWaitPending?.() || await this.isGenerating(sessionId)) {
      if (signal?.aborted) return false;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    if (signal?.aborted) return false;
    await this.evict(sessionId, 'explicit');
    return true;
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
   * The second busy axis: does this session's transcript tail say its turn has NOT
   * settled? The activity clock ticks only at turn start/end and `isActive` only sees a
   * foreground stream with status 'running' — but a detached background-task auto-resume
   * follow-up generates on the engine with no attached stream, appending JSONL directly,
   * so the records it writes are the only signal it is still working.
   *
   * The verdict is structural, not temporal (Story BS-20): a turn is over when the tail
   * shows `end_turn` with no tool call awaiting its result and no background task
   * awaiting its notification. There is no "written recently, therefore busy" window
   * left — that window read a just-finished turn as busy (so an account switch skipped
   * recycling engines still holding the OLD account's token) and read a follow-up parked
   * on a slow tool as idle (so it reclaimed a live generation, production 2026-07-13).
   *
   * Who asks: liveCount (switch guard) and recycleIdle (switch recycle) ask about EVERY
   * entry; sweepIdle asks only about entries the pure policy already flagged idle-expired,
   * and the cap only about the LRU candidates it is about to evict. All of them share this
   * one predicate (through isBusy) — a second definition would let the number a
   * confirmation dialog promises drift from what the recycle leaves.
   *
   * Asynchronous (RU-02 v2 #5): the probe reads up to a megabyte of transcript per entry,
   * and the count is asked from an HTTP handler while other sessions stream — a synchronous
   * read held the event loop for every entry in turn.
   *
   * Two bounds keep the verdict from hardening in either direction:
   *  · unreadable → NOT generating. Unknown slug, missing file and read failure are the
   *    very inputs on which the previous mtime axis also returned false (an unreadable
   *    file has no readable mtime either), so this direction is not a new regression;
   *    the remaining input — no intact record inside the read window — is exactly what
   *    the window is sized generously to avoid. The opposite choice would make such a
   *    session permanently unreclaimable by any path, breaking residency's own premise
   *    ("무정책 상주 금지"). A genuinely live turn still has an independent second
   *    guardian: the foreground case is `isActive`, and a detached follow-up writes to
   *    the very file that could not be read — if it is unreadable, the mtime axis was
   *    not protecting it either.
   *  · silence beyond the cap → NOT generating. An unsettled tail with nothing appended
   *    for longer than the background wait's own silence budget means the poller would
   *    have given up too, and an engine the poller no longer waits for is not one this
   *    registry should protect. That budget follows the user's setting through the
   *    policy snapshot; hard-coding the constant would recycle, at 30 minutes, an engine
   *    whose poller is still waiting out a four-hour setting.
   */
  private async isGeneratingToDisk(sessionId: string, now: number): Promise<boolean> {
    const entry = this.entries.get(sessionId);
    if (!entry?.projectSlug) return false;
    // A dead engine (crashed / closed out of band) is NOT "generating" no matter what
    // its tail says — protecting it would defer crash reclamation indefinitely. Only a
    // live persistent query can still be producing (isLive absent → treat as live: same
    // feature-detect default as get()).
    if (entry.engine.isLive?.() === false) return false;
    const { silenceCapMs } = this.getConfig();
    if (silenceCapMs <= 0) return false;
    const tail = await this.sessionTailState(entry.projectSlug, sessionId);
    if (tail === null || tail.settled) return false;
    return now - tail.lastWriteMs < silenceCapMs;
  }

  /**
   * Close + drop every session idle beyond the timeout, then bring the resident count back
   * under the cap (see enforceCap). Returns the evicted ids.
   * Driven by the periodic timer (start()) or directly by tests.
   */
  async sweepIdle(): Promise<string[]> {
    const { idleTimeoutMs } = this.getConfig();
    const now = this.now();
    // A turn in progress is never idle, even with a stale activity clock (the clock
    // ticks only at turn start/end). Skip a session that is either (a) actively
    // streaming a foreground turn (isActive) — a slow build/test tool or an
    // AskUserQuestion awaiting the user looks exactly like a stale clock — OR (b) one
    // whose transcript tail has not settled (isGeneratingToDisk): a detached
    // background-task auto-resume follow-up generates on the resident engine with NO
    // attached 'running' stream, so only its records reveal it. Evicting either severs a
    // live control channel / kills a mid-flight generation. The clock resumes measuring
    // from turn END via touch() in the completion handler.
    //
    // `idleTimeoutMs` selects WHICH sessions are asked about — it is no longer an input
    // to the answer, so a session with an unsettled tail is protected here regardless of
    // how the sweep is configured.
    //
    // A session a client is VIEWING is not idle either — its clock is re-stamped here
    // on every pass, so `idleTimeoutMs` starts counting from the moment the last
    // viewer leaves (to within one sweep interval), never from the last turn.
    for (const [sessionId, entry] of this.entries) {
      if (this.isViewed(sessionId)) entry.lastActivityAt = now;
    }
    //
    // Each candidate is re-judged at its own turn (stillReclaimable): the ones before it
    // await engine closes, and a viewer or a turn may arrive on it meanwhile.
    //
    // An engine left behind by a credential change (markCredentialChanged) is a candidate
    // whatever its clock or viewer: it may no longer carry a turn, so keeping it only holds a
    // process with the previous account's token in memory. The recycle that skipped it
    // promised this sweep would collect it once it settled (SR-A v2 #4).
    // A restart asked for while the engine was busy (requestRestart) is collected the same way.
    const stale = [...this.entries.keys()].filter((sessionId) => this.isCredentialStale(sessionId) || this.isRestartRequested(sessionId));
    const idle = selectIdleExpired(this.infos(), idleTimeoutMs, now).filter((sessionId) => !stale.includes(sessionId));
    const candidates = [...stale, ...idle]
      .map((sessionId) => [sessionId, this.entries.get(sessionId)!.uses] as const);
    const evicted: string[] = [];
    for (const [sessionId, uses] of candidates) {
      const isStale = this.isCredentialStale(sessionId);
      const isRestart = this.isRestartRequested(sessionId);
      if (!isStale && !isRestart && this.isViewed(sessionId)) continue;
      if (!(await this.stillReclaimable(sessionId, uses, now))) continue;
      await this.evict(sessionId, isStale ? 'credential-change' : isRestart ? 'restart' : 'idle');
      evicted.push(sessionId);
    }
    return [...evicted, ...await this.enforceCap([])];
  }

  /**
   * Close + drop every resident engine whose session is NOT live right now. For a change to the
   * on-disk OAuth credential (an account switch): a resident engine holds the previous account's
   * token in process memory and re-reads the credential file only when that token needs renewing,
   * so without recycling, the switch simply does not reach any already-open session.
   *
   * Sessions with a turn in flight (or whose transcript tail has not settled) are LEFT ALONE
   * and reported separately — severing a live control channel to apply a credential change
   * would destroy work in progress. The idle sweep picks those up once they settle.
   *
   * Story BS-20 changed what that promise covers when the IDLE SWEEP IS TURNED OFF
   * (`idleTimeoutMs <= 0`). The second axis used to be gated on the sweep's window, so a
   * user who disabled the sweep had their detached-generation engines recycled here anyway
   * — the exact outcome the paragraph above says this method will not cause. The axis no
   * longer reads that setting, so the protection now holds for every configuration. This is
   * an intended widening, recorded here so it is met in the code and not only in the story.
   */
  async recycleIdle(reason: string): Promise<{ recycled: string[]; skipped: string[] }> {
    const now = this.now();
    const recycled: string[] = [];
    const skipped: string[] = [];
    // Re-judged after the busy probe's await, exactly like the sweep and the cap
    // (stillReclaimable): a turn that took the engine with get() while the tail was being read
    // has bumped `uses` and is active, and closing it would sever that turn (SR-A v2 #10).
    for (const [sessionId, uses] of [...this.entries.entries()].map(([id, e]) => [id, e.uses] as const)) {
      if (!this.entries.has(sessionId)) continue;
      if (!(await this.stillReclaimable(sessionId, uses, now))) {
        // Gone meanwhile (another reclaim closed it) is neither recycled nor left running.
        if (this.entries.has(sessionId)) skipped.push(sessionId);
        continue;
      }
      await this.evict(sessionId, reason);
      recycled.push(sessionId);
    }
    return { recycled, skipped };
  }

  /** Every session with a resident engine. */
  sessions(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * Story BS-35: sessions whose resident entry was registered for one of these
   * projects. Entries with no recorded project are NOT included — they may belong
   * to another project, and only the relocation's own folder is in question.
   */
  sessionsForProjects(projectSlugs: string[]): string[] {
    const keys = new Set(projectSlugs.map(projectSlugKey));
    return [...this.entries.entries()]
      .filter(([, e]) => e.projectSlug !== undefined && keys.has(projectSlugKey(e.projectSlug)))
      .map(([sessionId]) => sessionId);
  }

  /**
   * Story BS-35 (AC11): close + drop the resident engines of these projects so their
   * processes let go of the folder before it moves. Same busy test as
   * {@link recycleIdle} — an engine still generating is left running and reported in
   * `skipped` (the caller refuses the move, like a running turn). Unlike the idle sweep,
   * an engine whose session is open on screen IS closed: the folder must be released.
   * Entries without a recorded project are never touched (see sessionsForProjects).
   */
  async recycleIdleForProjects(projectSlugs: string[], reason: string): Promise<{ recycled: string[]; skipped: string[] }> {
    const now = this.now();
    const recycled: string[] = [];
    const skipped: string[] = [];
    for (const sessionId of this.sessionsForProjects(projectSlugs)) {
      if (await this.isBusy(sessionId, now)) {
        skipped.push(sessionId);
        continue;
      }
      await this.evict(sessionId, reason);
      recycled.push(sessionId);
    }
    return { recycled, skipped };
  }

  /**
   * RU-09.1.1 v2 #30: close + drop EVERY resident engine of these projects, generating or
   * not — a project delete, whose owner answer is "stop it" rather than refuse. The caller
   * has already stopped and waited out the project's turns; what is left generating is a
   * detached follow-up with no stream to stop. Same project set as recycleIdleForProjects.
   */
  async closeForProjects(projectSlugs: string[], reason: string): Promise<string[]> {
    const closed: string[] = [];
    for (const sessionId of this.sessionsForProjects(projectSlugs)) {
      if (!this.entries.has(sessionId)) continue;
      await this.evict(sessionId, reason);
      closed.push(sessionId);
    }
    return closed;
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
    // All at once: the process exits within 2s of a shutdown signal, and an engine
    // whose close has not reached its teardown hand-off by then gets the SDK's exit
    // SIGTERM instead — on POSIX that takes its background tasks with it, which the
    // process-survival setting promises not to (RU-01.1.1 v2 #14).
    await Promise.all([...this.entries.keys()].map((sessionId) => this.evict(sessionId, 'shutdown')));
  }

  private async evict(sessionId: string, reason: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.detach(sessionId);
    log.info(`evicting resident engine for ${sessionId} (${reason})`);
    await this.safeClose(entry, sessionId, reason);
  }

  /**
   * Drop the entry and end what it owned outside the process. Story 40.1: the engine is
   * torn down, so its Hammoc MCP session token is done — revoked here, the single teardown
   * chokepoint for explicit remove / idle sweep / LRU / shutdown AND get()'s crash cleanup.
   * A subsequent turn re-issues a fresh token when it recreates the engine. The 7-day
   * sliding TTL is the backstop for any non-resident path that skips eviction.
   */
  private detach(sessionId: string): void {
    this.entries.delete(sessionId);
    mcpSessionRegistry.revokeBySession(sessionId);
  }

  private async safeClose({ engine, projectSlug }: ResidentEntry, sessionId: string, reason: string): Promise<void> {
    // Measured before the close; put back after it, the follower, and the engine's exit (#10).
    // A shutdown judges only an engine already gone — the server exits within seconds.
    const keepTimes = await this.beginKeepingTimes(engine, projectSlug, sessionId, reason !== 'shutdown');
    try {
      // Drop the resident flag first so, even if close races a final turn, the
      // engine falls back to its own turn-end teardown.
      engine.setResident?.(false);
      await engine.close?.();
    } catch (err) {
      log.warn(`close failed for resident engine ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    // After the close, so the lines it wrote are there to follow (#54).
    if (projectSlug !== undefined && this.closeFollower) {
      try {
        await this.closeFollower(projectSlug, sessionId);
      } catch (err) {
        log.warn(`could not follow the close of resident engine ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!keepTimes) return;
    try {
      await keepTimes();
    } catch (err) {
      log.warn(`could not keep the transcript times across the close of resident engine ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The keeper's first half (see setCloseTimeKeeper); null when there is nothing to keep. */
  private async beginKeepingTimes(engine: ChatEngine, projectSlug: string | undefined, sessionId: string, waitForExit: boolean): Promise<(() => Promise<void>) | null> {
    if (projectSlug === undefined || !this.closeTimeKeeper) return null;
    try {
      const engineAlive = (await engine.exitProbe?.()) ?? null;
      return await this.closeTimeKeeper(projectSlug, sessionId, engineAlive, waitForExit);
    } catch (err) {
      log.warn(`could not measure the transcript of resident engine ${sessionId} before its close: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }
}
