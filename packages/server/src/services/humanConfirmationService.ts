/**
 * Story 64.2: human confirmation cards — the ledger.
 *
 * A Hammoc tool that would otherwise be refused because only a person may do the thing raises a
 * card here instead and returns at once. The card shows in the requesting conversation and in
 * Hami's decisions; a person's click reaches the server over the socket (`decisions:respond`)
 * and only then does the action run — the same server path the screen's own button takes.
 *
 *  · runner-resume (64.2, 64.3): resume a run an interjection stopped, or one launched wider
 *    than the asking conversation — one card per run, its reasons listed.
 *  · tool-call (64.3): a graded call only a Bypass conversation may make — the approval runs
 *    that tool's own handler with the same input (SM decision 2: no second implementation).
 *    64.4: also a working-tree change while other work runs in its project.
 *    64.5: also a reservation on another project's conversation (the schedule tool, no grade).
 *  · run-level (64.3): a launch that reached its tool with no run level — the person picks
 *    Auto or Bypass and the approval runs the launch at that level, for that call only.
 *
 *  · One card = one call, one target, one action. An open card for the same request is reused
 *    (a repeated request raises nothing new); a resume with other edited code closes the old
 *    card as `replaced` and a new one opens.
 *  · An approval is used once and gone: nothing is left behind that a later call could ride.
 *  · Settling is synchronous up to `settling`, so a second answer finds the card taken; the
 *    action re-reads its target first (gone / already handled / changed → ask again).
 *  · Memory only: a restart empties the ledger and runs nothing (known limit — the AI asks
 *    again). Ended cards are kept per conversation, the latest few, so their result stays visible.
 *
 * Answering lives here and is NOT handed to the Hammoc MCP modules — they get the narrow
 * `HumanConfirmationRequester` (raise / read). A tool-call / run-level request carries the call
 * to run as a function, but only a person's answer here runs it. The roster test forbids the
 * answer functions' names in `services/hammocMcp*.ts`.
 */

import { randomUUID } from 'node:crypto';
import type {
  HumanConfirmationAction,
  HumanConfirmationCard,
  HumanConfirmationContentOf,
  HumanConfirmationOutcome,
  HumanConfirmationState,
  RunLevelConfirmationContent,
  RunnerResumeConfirmationContent,
  RunnerResumeReason,
  RunnerRunLevel,
  ToolCallConfirmationContent,
} from '@hammoc/shared';
import { projectFolderName, resolveAssistantName } from '@hammoc/shared';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';
import { createLogger } from '../utils/logger.js';
import { isRunLevel, type DeferredCallResult } from '../utils/mcpToolPolicy.js';
import { isRepresentativeResidenceSlug } from '../utils/representativeResidence.js';
import { HUB_ERRORS, HubError, scriptRunnerHub } from './scriptRunnerHubService.js';
import { notificationService } from './notificationService.js';
import { preferencesService } from './preferencesService.js';
import { projectService } from './projectService.js';
import { viewerPresence } from './viewerPresenceService.js';

const log = createLogger('humanConfirmation');

/** Ended cards each conversation keeps (SM decision 5) — older ones are dropped. */
export const SETTLED_CARDS_PER_SESSION = 10;

export interface ConfirmationTarget {
  projectSlug: string;
  instanceId: string;
}

/** Story 64.3: what a tool-call / run-level card's call says about what it acts on, read now. */
export type DeferredCallView =
  | { ok: true; content: ToolCallConfirmationContent | RunLevelConfirmationContent; snapshot: string }
  /** gone: what it names is no more (GradeTargetError); failed: it could not be read. */
  | { ok: false; status: 'gone' | 'failed'; reason: string };


export type { DeferredCallResult };

/**
 * Story 64.3 (SM decision 2): a call a card runs on a person's approval — the tool's own
 * handler with the input it was called with. Server memory only (a restart drops the card and
 * runs nothing). The raising module decides WHAT would run; only the person's answer decides
 * WHETHER it runs.
 */
export interface DeferredCall {
  /** The request's identity: tool + the call context its input is read in + the normalized input. */
  key: string;
  /** The card body and snapshot as the call stood when it was refused. */
  content: ToolCallConfirmationContent | RunLevelConfirmationContent;
  snapshot: string;
  /** Read what the call acts on now — the snapshot an approval compares with. */
  reread(): Promise<DeferredCallView>;
  /** Run it, as the person (run-level: at the picked level). */
  execute(runLevel?: RunnerRunLevel): Promise<DeferredCallResult>;
  /** Folded input values by item name — shown only in the requesting conversation's card. */
  folded: Record<string, string>;
}

/** What the call asked for beyond its target — handed to the action unchanged on approval. */
export interface ConfirmationRequestBody {
  /** runner-resume: edited source to resume on. */
  source?: string;
  /** runner-resume (64.3): the ceiling reasons the tool found (an interjection is read by the card itself). */
  ceilingReasons?: RunnerResumeReason[];
  /** tool-call / run-level (64.3): the call to run. */
  call?: DeferredCall;
}

export interface ConfirmationRequestInput extends ConfirmationRequestBody {
  action: HumanConfirmationAction;
  /** runner-resume: the run. tool-call / run-level carry `call` instead. */
  target?: ConfirmationTarget;
  callerSessionId: string;
  callerProjectSlug: string;
}

export interface ConfirmationRequestResult {
  card: HumanConfirmationCard;
  /** An open card for the same request already stood — nothing new was raised. */
  duplicate: boolean;
}

/** A target as it stands now: the card body, and the snapshot an approval compares with. */
export interface ConfirmationView<A extends HumanConfirmationAction = HumanConfirmationAction> {
  content: HumanConfirmationContentOf<A>;
  snapshot: string;
}

export type ConfirmationApproveResult =
  | { status: 'approved' | 'gone' | 'already-handled' | 'failed'; outcome?: HumanConfirmationOutcome }
  | { status: 'reask'; view: ConfirmationView };

type Caller = { sessionId: string; projectSlug: string };

/** One action kind's side of a card. */
export interface ConfirmationActionHandler {
  /** Read the target now — the card body and its snapshot. */
  describe(target: ConfirmationTarget | undefined, caller: Caller, body: ConfirmationRequestBody): Promise<ConfirmationView>;
  /** Re-read the target, compare with `snapshot`, and run the action if it still stands. */
  approve(
    target: ConfirmationTarget | undefined,
    snapshot: string,
    body: ConfirmationRequestBody,
    caller: Caller,
    choice?: RunnerRunLevel,
  ): Promise<ConfirmationApproveResult>;
}

/** What the Hammoc MCP modules may do with the ledger: raise and read — never answer. */
export type HumanConfirmationRequester = Pick<HumanConfirmationLedger, 'request' | 'get' | 'readFor'>;

export type ConfirmationSettleResult = { ok: true; card: HumanConfirmationCard } | { ok: false };

interface CardRecord {
  card: HumanConfirmationCard;
  key: string;
  target?: ConfirmationTarget;
  body: ConfirmationRequestBody;
  snapshot: string;
  /**
   * RU-05.1 v2 #13: the conversations whose tool result named this card — the raising one and
   * any whose identical request pointed at it while it was open. Only they may read its outcome.
   */
  askedBy: Set<string>;
}

export interface HumanConfirmationLedgerDeps {
  handlers: Record<HumanConfirmationAction, ConfirmationActionHandler>;
  /** A new card opened: tell the person if nobody is looking at the requesting conversation. */
  notifyOpened(card: HumanConfirmationCard): void;
  /** The card is no longer waiting for a person (answered, closed, replaced): a notice
   * notifyOpened held back for it is owed no more (RU-01.2.1 v2 #39). */
  notifyClosed?(cardId: string): void;
  now(): number;
}

const sameSource = (a: string | undefined, b: string | undefined) => (a ?? null) === (b ?? null);

/** RU-05.1 v2 #17: what a card acts on — the projects and conversations its body names. */
function cardTargets(card: HumanConfirmationCard): { projectSlugs: string[]; sessionIds: string[] } {
  switch (card.action) {
    case 'runner-resume':
      return { projectSlugs: [card.content.projectSlug], sessionIds: [] };
    case 'tool-call':
      return { projectSlugs: card.content.projectSlugs, sessionIds: card.content.sessions.map((s) => s.sessionId) };
    case 'run-level': {
      const l = card.content.launch;
      return { projectSlugs: [card.content.projectSlug], sessionIds: l.kind === 'fork' ? [l.sessionId] : [] };
    }
  }
}

function requestKey(action: HumanConfirmationAction, target: ConfirmationTarget | undefined, body: ConfirmationRequestBody): string {
  if (body.call) return `${action}\0${body.call.key}`;
  return `${action}\0${projectSlugKey(target?.projectSlug ?? '')}\0${target?.instanceId ?? ''}`;
}

/** The union of two reason lists, one per kind (a run's ceiling reasons depend on the run only). */
function joinReasons(a: RunnerResumeReason[] | undefined, b: RunnerResumeReason[] | undefined): RunnerResumeReason[] {
  const out = [...(a ?? [])];
  for (const r of b ?? []) if (!out.some((o) => o.kind === r.kind)) out.push(r);
  return out;
}

/** A resume card's reason kinds, in order ('' for the other kinds). */
function reasonKinds(content: unknown): string {
  const reasons = (content as { reasons?: RunnerResumeReason[] }).reasons;
  return Array.isArray(reasons) ? reasons.map((r) => r.kind).join('+') : '';
}

export class HumanConfirmationLedger {
  private readonly records = new Map<string, CardRecord>();
  private changeListener: ((sessionId: string) => void) | undefined;

  constructor(private readonly deps: HumanConfirmationLedgerDeps) {}

  /** The socket layer's push for a conversation's changed cards (+ the decisions list). */
  setChangeListener(listener: ((sessionId: string) => void) | undefined): void {
    this.changeListener = listener;
  }

  get(cardId: string): HumanConfirmationCard | null {
    const rec = this.records.get(cardId);
    return rec ? { ...rec.card } : null;
  }

  /**
   * RU-05.1 v2 #13: a card as a conversation that was handed its id may read it — open, settling
   * or ended (kept ones). Null when this server does not know it (a restart, pushed out of the
   * kept ones) or when the conversation was never handed it — the two answer alike, so a card's
   * existence does not leak to another conversation.
   */
  readFor(sessionId: string, cardId: string): HumanConfirmationCard | null {
    const rec = this.records.get(cardId);
    return rec && rec.askedBy.has(sessionId) ? { ...rec.card } : null;
  }

  /** Every open card, oldest first — the decisions list's share. */
  listOpen(): HumanConfirmationCard[] {
    return [...this.records.values()]
      .filter((r) => r.card.status === 'open')
      .map((r) => ({ ...r.card }))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** A conversation's cards — open, settling and the kept ended ones — oldest first. */
  listForSession(sessionId: string): HumanConfirmationState {
    const cards = [...this.records.values()]
      .filter((r) => r.card.callerSessionId === sessionId)
      .map((r) => ({ ...r.card }))
      .sort((a, b) => a.createdAt - b.createdAt);
    return { sessionId, cards };
  }

  /** The edited source an open card carries, for its conversation's screen to compare — else null. */
  sourceOf(sessionId: string, cardId: string): string | null {
    const rec = this.openOf(sessionId, cardId);
    return rec?.body.source ?? null;
  }

  /** Story 64.3: an open card's folded input values, for its conversation's screen — else null. */
  foldedValuesOf(sessionId: string, cardId: string): Record<string, string> | null {
    const rec = this.openOf(sessionId, cardId);
    return rec?.body.call ? { ...rec.body.call.folded } : null;
  }

  /**
   * Raise a card (or point at the open one for the same request). Reads the target first; the
   * duplicate check runs after that read, synchronously with the insert. A resume request's
   * reasons join a standing card's (64.3 SM decision 5): the card is redrawn, its id kept.
   */
  async request(input: ConfirmationRequestInput): Promise<ConfirmationRequestResult> {
    const body: ConfirmationRequestBody = {
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.ceilingReasons?.length ? { ceilingReasons: [...input.ceilingReasons] } : {}),
      ...(input.call ? { call: input.call } : {}),
    };
    const key = requestKey(input.action, input.target, body);
    const caller = { sessionId: input.callerSessionId, projectSlug: input.callerProjectSlug };
    // The reasons a standing resume card already has go into this read, so a redraw shows them all.
    const before = this.openFor(key);
    const joined: ConfirmationRequestBody =
      before && (before.body.ceilingReasons || body.ceilingReasons)
        ? { ...body, ceilingReasons: joinReasons(before.body.ceilingReasons, body.ceilingReasons) }
        : body;
    const view = await this.deps.handlers[input.action].describe(input.target, caller, joined);
    const standing = this.openFor(key);
    if (standing) {
      if (sameSource(standing.body.source, body.source)) {
        const reasons = joinReasons(standing.body.ceilingReasons, body.ceilingReasons);
        // A new reason, from this request or from the run since the card was drawn (a message
        // stopped it meanwhile), redraws the card — and its snapshot, which went with it.
        if (reasons.length > (standing.body.ceilingReasons?.length ?? 0) || reasonKinds(view.content) !== reasonKinds(standing.card.content)) {
          standing.body.ceilingReasons = reasons;
          (standing.card as { content: unknown }).content = view.content;
          standing.snapshot = view.snapshot;
          log.info(`card redrawn: id=${standing.card.id}, reasons=${reasons.map((r) => r.kind).join('+')}`);
          this.changed(standing.card.callerSessionId);
        }
        standing.askedBy.add(input.callerSessionId);
        return { card: { ...standing.card }, duplicate: true };
      }
      // A newer request with other code: the person must see the code they approve (64.2 SM
      // decision 3); the new card carries both cards' reasons.
      this.finish(standing, 'replaced');
    }
    const card = {
      id: randomUUID(),
      action: input.action,
      callerSessionId: input.callerSessionId,
      callerProjectSlug: input.callerProjectSlug,
      createdAt: this.deps.now(),
      status: 'open',
      content: view.content,
    } as HumanConfirmationCard;
    this.records.set(card.id, {
      card,
      key,
      ...(input.target ? { target: { ...input.target } } : {}),
      body: joined,
      snapshot: view.snapshot,
      askedBy: new Set([input.callerSessionId]),
    });
    log.info(
      `card opened: id=${card.id}, action=${card.action}, ${input.target ? `target=${input.target.projectSlug}/${input.target.instanceId}` : `call=${key.split('\0')[1] ?? ''}`}, ` +
        `caller=${card.callerSessionId}, edited=${body.source !== undefined}`,
    );
    this.changed(card.callerSessionId);
    try {
      this.deps.notifyOpened({ ...card });
    } catch (err) {
      log.warn(`card notice failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { card: { ...card }, duplicate: false };
  }

  /**
   * A person's answer, from their screen only. The card must exist, be open, and belong to
   * `callerSessionId`; anything else runs nothing (`ok: false` — "already handled"). A run-level
   * card's approval must name the level (`choice` — Auto or Bypass); without one nothing runs and
   * the card stays open.
   */
  async settle(cardId: string, callerSessionId: string, approved: boolean, choice?: unknown): Promise<ConfirmationSettleResult> {
    const rec = this.records.get(cardId);
    if (!rec || rec.card.status !== 'open' || rec.card.callerSessionId !== callerSessionId) return { ok: false };
    if (!approved) {
      this.finish(rec, 'denied');
      return { ok: true, card: { ...rec.card } };
    }
    if (rec.card.action === 'run-level' && !isRunLevel(choice)) return { ok: false };
    const level = isRunLevel(choice) && rec.card.action === 'run-level' ? choice : undefined;
    rec.card.status = 'settling';
    // The person answered: a reask reopens the card in front of them.
    this.closedNotice(rec);
    this.changed(rec.card.callerSessionId);
    let result: ConfirmationApproveResult;
    try {
      const caller = { sessionId: rec.card.callerSessionId, projectSlug: rec.card.callerProjectSlug };
      result = level
        ? await this.deps.handlers[rec.card.action].approve(rec.target, rec.snapshot, rec.body, caller, level)
        : await this.deps.handlers[rec.card.action].approve(rec.target, rec.snapshot, rec.body, caller);
    } catch (err) {
      result = { status: 'failed', outcome: { reason: err instanceof Error ? err.message : String(err) } };
    }
    if (result.status === 'reask') {
      const newer = [...this.records.values()].some((r) => r !== rec && r.card.status === 'open' && r.key === rec.key);
      if (newer) {
        this.finish(rec, 'replaced');
      } else {
        rec.card.status = 'open';
        (rec.card as { content: unknown }).content = result.view.content;
        rec.card.reasked = true;
        rec.snapshot = result.view.snapshot;
        this.changed(rec.card.callerSessionId);
      }
    } else {
      this.finish(rec, result.status, result.outcome);
    }
    log.info(`card settled: id=${cardId}, result=${rec.card.status}`);
    return { ok: true, card: { ...rec.card } };
  }

  /**
   * The target was handled elsewhere (a person resumed the run on its screen): close its OPEN
   * cards. A card being settled is left to its own result.
   */
  closeForTarget(action: HumanConfirmationAction, target: ConfirmationTarget, status: 'already-handled' | 'gone'): void {
    const key = requestKey(action, target, {});
    for (const rec of [...this.records.values()]) {
      if (rec.card.status === 'open' && rec.key === key) this.finish(rec, status);
    }
  }

  /**
   * Conversations or projects were deleted (`projectSlugs`: every name of a deleted project,
   * compared case-folded). OPEN cards they raised (RU-05.1 v2 #15) or that act on them
   * (RU-05.1 v2 #17 — a card's target projects and conversations, as the card carries them)
   * end as `gone` through the usual close, so a held notice is withdrawn and the decisions list
   * re-reads; a card being settled is left to its own result. The deleted conversations' ended
   * cards are then dropped — no screen reads them any more; a card whose raising conversation
   * lives on stays in its list, ended, so that conversation sees what became of it.
   */
  forgetDeleted(deleted: { sessionIds?: readonly string[]; projectSlugs?: readonly string[] }): void {
    const sessions = new Set(deleted.sessionIds ?? []);
    const projects = new Set((deleted.projectSlugs ?? []).map(projectSlugKey));
    if (sessions.size === 0 && projects.size === 0) return;
    const raisedByDeleted = (r: CardRecord) => sessions.has(r.card.callerSessionId) || projects.has(projectSlugKey(r.card.callerProjectSlug));
    const actsOnDeleted = (r: CardRecord) => {
      const on = cardTargets(r.card);
      return on.projectSlugs.some((s) => projects.has(projectSlugKey(s))) || on.sessionIds.some((id) => sessions.has(id));
    };
    let closed = 0;
    for (const rec of [...this.records.values()]) {
      if (rec.card.status !== 'open' || !(raisedByDeleted(rec) || actsOnDeleted(rec))) continue;
      this.finish(rec, 'gone');
      closed++;
    }
    for (const rec of [...this.records.values()]) {
      if (raisedByDeleted(rec) && rec.card.settledAt !== undefined) this.records.delete(rec.card.id);
    }
    if (closed > 0) log.info(`cards of deleted conversations or targets closed: ${closed}`);
  }

  /**
   * Story 64.3 (AC 4): a run's interjection hold went off. A person's resume or pause
   * cancellation handled every resume card of it. With the hold's causes withdrawn the run is
   * still stopped: a card with only the interjection reason is handled, one with a ceiling
   * reason stays open — redrawn without the interjection, its snapshot brought up to date.
   */
  interjectionReleased(target: ConfirmationTarget, by: 'person' | 'causes-cleared'): void {
    if (by === 'person') {
      this.closeForTarget('runner-resume', target, 'already-handled');
      return;
    }
    const key = requestKey('runner-resume', target, {});
    for (const rec of [...this.records.values()]) {
      if (rec.card.status !== 'open' || rec.key !== key) continue;
      if (!rec.body.ceilingReasons?.length) {
        this.finish(rec, 'already-handled');
        continue;
      }
      void this.redraw(rec);
    }
  }

  private async redraw(rec: CardRecord): Promise<void> {
    try {
      const view = await this.deps.handlers[rec.card.action].describe(
        rec.target,
        { sessionId: rec.card.callerSessionId, projectSlug: rec.card.callerProjectSlug },
        rec.body,
      );
      if (rec.card.status !== 'open') return;
      (rec.card as { content: unknown }).content = view.content;
      rec.snapshot = view.snapshot;
      this.changed(rec.card.callerSessionId);
    } catch (err) {
      log.warn(`card redraw failed: id=${rec.card.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private openFor(key: string): CardRecord | undefined {
    return [...this.records.values()].find((r) => r.card.status === 'open' && r.key === key);
  }

  private openOf(sessionId: string, cardId: string): CardRecord | undefined {
    const rec = this.records.get(cardId);
    return rec && rec.card.callerSessionId === sessionId && rec.card.status === 'open' ? rec : undefined;
  }

  private finish(rec: CardRecord, status: Exclude<HumanConfirmationCard['status'], 'open' | 'settling'>, outcome?: HumanConfirmationOutcome): void {
    rec.card.status = status;
    rec.card.settledAt = this.deps.now();
    if (outcome) rec.card.outcome = outcome;
    else delete rec.card.outcome;
    // The code and the call were only there to be approved.
    rec.body = {};
    this.closedNotice(rec);
    this.prune(rec.card.callerSessionId);
    this.changed(rec.card.callerSessionId);
  }

  private closedNotice(rec: CardRecord): void {
    try {
      this.deps.notifyClosed?.(rec.card.id);
    } catch (err) {
      log.warn(`card notice withdrawal failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private prune(sessionId: string): void {
    const ended = [...this.records.values()]
      .filter((r) => r.card.callerSessionId === sessionId && r.card.settledAt !== undefined)
      .sort((a, b) => b.card.settledAt! - a.card.settledAt!);
    for (const rec of ended.slice(SETTLED_CARDS_PER_SESSION)) this.records.delete(rec.card.id);
  }

  private changed(sessionId: string): void {
    try {
      this.changeListener?.(sessionId);
    } catch (err) {
      log.warn(`card change push failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// ── runner-resume ────────────────────────────────────────────────────────────────────────

/** What the runner-resume handler reads and calls (production = the hub). */
export interface RunnerResumeConfirmationDeps {
  /** The run's row; throws HubError INSTANCE_NOT_FOUND when it is gone. */
  instanceRow(projectSlug: string, instanceId: string): Promise<{ displayName: string; state: string; pausePending?: true }>;
  /** Which stop the run is in, read at once (hub resumeStopStamp — SR-B v2 #21/#22): whether a
   * message holds it, and a stamp of the stop's launch and the holding conversation. */
  stopStamp(projectSlug: string, instanceId: string): { held: boolean; stamp: string };
  /** The hold's cause with titles (hub describeHeld). */
  describeHeld(projectSlug: string, instanceId: string): Promise<{ interjection?: RunnerResumeConfirmationContent['cause'] } | undefined>;
  conversationTitle(projectSlug: string, sessionId: string): Promise<string | undefined>;
  /** The runner screen's resume — a person's — of the stop `expectedStop` names; a stop that
   * changed meanwhile is refused with HubError STOP_CHANGED and nothing is resumed. */
  resumeAsPerson(projectSlug: string, instanceId: string, expectedStop: string, source?: string): Promise<{ skippedHeld: Array<{ displayName: string }> }>;
}

function defaultRunnerResumeDeps(): RunnerResumeConfirmationDeps {
  return {
    instanceRow: async (slug, id) => (await scriptRunnerHub.detail(slug, id, { withTrace: false })).instance,
    stopStamp: (slug, id) => scriptRunnerHub.resumeStopStamp(slug, id),
    describeHeld: (slug, id) => scriptRunnerHub.describeHeld(slug, id),
    conversationTitle: (slug, sessionId) => scriptRunnerHub.conversationTitle(slug, sessionId),
    resumeAsPerson: (slug, id, expectedStop, source) =>
      scriptRunnerHub.resumeDetailed(slug, id, { origin: 'human', expectedStop, ...(source !== undefined ? { source } : {}) }),
  };
}

/**
 * Story 64.3 (AC 1, 3): a run the runner screen's resume takes now — stopped (paused,
 * error-paused, waiting on its children's paused members) or running with a pause that has not
 * landed (resume calls it off). The hub's own resume() accepts exactly these.
 */
export function acceptsResume(row: { state: string; pausePending?: true }): boolean {
  return row.state === 'paused' || row.state === 'error-paused' || row.state === 'awaiting-children' || (row.state === 'running' && row.pausePending === true);
}

const isGone = (err: unknown) => err instanceof HubError && err.code === HUB_ERRORS.INSTANCE_NOT_FOUND;

/**
 * Resuming a run a person must resume (Stories 64.2, 64.3). The snapshot is what tells this
 * stop apart from a later one (64.2 SM decision 4): the launch the stop belongs to (fixed from
 * the moment the stop is asked — SR-B v2 #21) and which conversation the message reached, read
 * together (SR-B v2 #22). Approval re-reads in order: gone or ended → no longer to be resumed
 * (an interjection-only card: the hold is off; a ceiling card: the run is no longer stopped) →
 * another stop (ask again) → the runner screen's resume, as a person (origin 'human'), of that
 * stop only (the hub refuses a stop that changed meanwhile — ask again). The ceiling
 * comparison is not made again — the screen's resume has none (epic decision 5).
 */
export function createRunnerResumeHandler(deps: RunnerResumeConfirmationDeps = defaultRunnerResumeDeps()): ConfirmationActionHandler {
  const read = async (target: ConfirmationTarget) => {
    const row = await deps.instanceRow(target.projectSlug, target.instanceId);
    // SR-B v2 #21/#22: the snapshot is the stop's own identity, read in one synchronous step
    // after the row's awaits — not the row's stop time (absent while the pause is pending, so a
    // card raised then always asked again once it landed) beside a cause read at another
    // moment (a row and a cause from two different stops could match an older card).
    const { held, stamp } = deps.stopStamp(target.projectSlug, target.instanceId);
    const cause = held ? (await deps.describeHeld(target.projectSlug, target.instanceId))?.interjection : undefined;
    return { row, held, cause, snapshot: stamp };
  };
  const view = async (target: ConfirmationTarget, caller: Caller, body: ConfirmationRequestBody, now: Awaited<ReturnType<typeof read>>): Promise<ConfirmationView> => {
    const callerTitle = await deps.conversationTitle(caller.projectSlug, caller.sessionId).catch(() => undefined);
    const reasons: RunnerResumeReason[] = [...(now.held ? [{ kind: 'interjection' as const }] : []), ...(body.ceilingReasons ?? [])];
    const content: RunnerResumeConfirmationContent = {
      projectSlug: target.projectSlug,
      instanceId: target.instanceId,
      runName: now.row.displayName,
      reasons,
      ...(now.cause ? { cause: now.cause } : {}),
      ...(callerTitle ? { callerTitle } : {}),
      edited: body.source !== undefined,
    };
    return { content, snapshot: now.snapshot };
  };
  const runOf = (target: ConfirmationTarget | undefined): ConfirmationTarget => {
    if (!target) throw new Error('a resume card needs its run');
    return target;
  };
  return {
    async describe(target, caller, body) {
      const run = runOf(target);
      return view(run, caller, body, await read(run));
    },
    async approve(target, snapshot, body, caller) {
      const run = runOf(target);
      let now: Awaited<ReturnType<typeof read>>;
      try {
        now = await read(run);
      } catch (err) {
        if (isGone(err)) return { status: 'gone' };
        throw err;
      }
      if (now.row.state === 'completed' || now.row.state === 'aborted') return { status: 'gone' };
      const ceiling = (body.ceilingReasons?.length ?? 0) > 0;
      if (ceiling ? !acceptsResume(now.row) : !now.held) return { status: 'already-handled' };
      if (now.snapshot !== snapshot) return { status: 'reask', view: await view(run, caller, body, now) };
      try {
        // The confirmed stop rides the resume: the hub judges it again right where it resumes.
        const result = await deps.resumeAsPerson(run.projectSlug, run.instanceId, snapshot, body.source);
        return {
          status: 'approved',
          ...(result.skippedHeld.length > 0 ? { outcome: { skippedHeld: result.skippedHeld.map((m) => m.displayName) } } : {}),
        };
      } catch (err) {
        if (isGone(err)) return { status: 'gone' };
        if (err instanceof HubError && err.code === HUB_ERRORS.STOP_CHANGED) {
          // Another stop than the one confirmed: ask about the one it is in now.
          try {
            return { status: 'reask', view: await view(run, caller, body, await read(run)) };
          } catch (readErr) {
            if (isGone(readErr)) return { status: 'gone' };
            throw readErr;
          }
        }
        return { status: 'failed', outcome: { reason: err instanceof Error ? err.message : String(err) } };
      }
    },
  };
}

// ── tool-call / run-level ────────────────────────────────────────────────────────────────

/**
 * Story 64.3 (AC 6, 7, 10): a card that runs a deferred call. Approval re-reads what the call
 * acts on — gone / unreadable end the card, a changed snapshot asks again — then runs it. A
 * run-level card's snapshot never changes: the launch's own checks are its re-read (AC 10).
 */
export function createDeferredCallHandler(): ConfirmationActionHandler {
  const callOf = (body: ConfirmationRequestBody): DeferredCall => {
    if (!body.call) throw new Error('this card has no call to run');
    return body.call;
  };
  return {
    async describe(_target, _caller, body) {
      const call = callOf(body);
      return { content: call.content, snapshot: call.snapshot } as ConfirmationView;
    },
    async approve(_target, snapshot, body, _caller, choice) {
      const call = callOf(body);
      const now = await call.reread();
      if (!now.ok) return { status: now.status, outcome: { reason: now.reason } };
      if (now.snapshot !== snapshot) return { status: 'reask', view: { content: now.content, snapshot: now.snapshot } as ConfirmationView };
      const done = await call.execute(choice);
      return done.ok ? { status: 'approved', outcome: done.outcome } : { status: 'failed', outcome: { reason: done.reason } };
    },
  };
}

// ── the server's ledger ──────────────────────────────────────────────────────────────────

/**
 * A project as a person reads it, by the screens' rule (useProjectLabel): the residence by the
 * assistant's name, a known project by its folder name, an unknown one by its slug.
 */
async function projectNoticeName(projectSlug: string): Promise<string> {
  try {
    if (isRepresentativeResidenceSlug(projectSlug)) return resolveAssistantName(await preferencesService.readPreferences());
    return projectFolderName(await projectService.resolveOriginalPath(projectSlug));
  } catch {
    return projectSlug;
  }
}

/** What a card's notice names: the run, the tool, the launch. */
async function noticeSubject(card: HumanConfirmationCard): Promise<string> {
  if (card.action === 'runner-resume') return card.content.runName;
  if (card.action === 'tool-call') {
    // Story 64.5: a reservation's notice names the project it fires in — by name, the way its card
    // does on screen, never by the raw slug (RU-05.1 v2 #14).
    const target = card.content.effect?.kind === 'schedule' ? card.content.projectSlugs[0] : undefined;
    return target !== undefined ? projectNoticeName(target) : card.content.toolName;
  }
  const l = card.content.launch;
  if (l.kind === 'script') return l.scriptName;
  if (l.kind === 'ad-hoc') return l.label ?? card.content.toolName;
  return card.content.toolName;
}

const confirmationNoticeKey = (cardId: string) => `confirmation:${cardId}`;

/**
 * Same rule as a parked approval card's notice (websocket canUseTool, SR-A v2 #18): nobody
 * viewing → notify; someone viewing → held, and sent the first time nobody is while the card
 * still waits (RU-01.2.1 v2 #39 — the ledger's notifyClosed withdraws it).
 */
export function notifyConfirmationOpened(card: HumanConfirmationCard): void {
  if (!notificationService.shouldNotify(viewerPresence.countViewing(card.callerSessionId))) {
    viewerPresence.owe(confirmationNoticeKey(card.id), card.callerSessionId, () => sendConfirmationNotice(card));
    return;
  }
  sendConfirmationNotice(card);
}

/** The card closed: the notice notifyConfirmationOpened held back for it is owed no more. */
export function withdrawConfirmationNotice(cardId: string): void {
  viewerPresence.forgive(confirmationNoticeKey(cardId));
}

function sendConfirmationNotice(card: HumanConfirmationCard): void {
  void noticeSubject(card)
    .then((subject) => notificationService.notifyConfirmationRequired({
      sessionId: card.callerSessionId,
      projectSlug: card.callerProjectSlug,
      action: card.action,
      subject,
      ...(card.action === 'tool-call' && card.content.reasons?.includes('in-progress') ? { inProgress: true } : {}),
      ...(card.action === 'tool-call' && card.content.reasons?.includes('other-project-session') ? { otherProjectSchedule: true } : {}),
      // ISSUE-170: the narrow sandbox is the only reason — one that also wants Bypass reads as the Bypass card.
      ...(card.action === 'tool-call' && card.content.reasons?.includes('narrow-sandbox') && !card.content.reasons.includes('needs-bypass')
        ? { narrowSandbox: true }
        : {}),
    }))
    .catch((err) => log.warn(`confirmation notice failed: ${err instanceof Error ? err.message : String(err)}`));
}

export const humanConfirmationLedger = new HumanConfirmationLedger({
  handlers: { 'runner-resume': createRunnerResumeHandler(), 'tool-call': createDeferredCallHandler(), 'run-level': createDeferredCallHandler() },
  notifyOpened: notifyConfirmationOpened,
  notifyClosed: withdrawConfirmationNotice,
  now: () => Date.now(),
});
