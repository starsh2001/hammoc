/**
 * Engine fallback (Story BS-46)
 *
 * A project with `engineFallback` on hands a person's failed turn to the other
 * engine: when the turn ended for a limit or an engine error before any tool
 * ran, the same message goes to a NEW conversation on the other engine (the
 * settings a new conversation there would get, never wider than the failed
 * turn's permission). Only a message a person sent or queued is offered — the
 * turn-end chokepoint never hands over a turn a tool, a schedule, a runner or a
 * report started (its message is not the person's, its permission was capped by
 * whoever queued it, and the conversation that queued it waits for the answer
 * where it was sent). Nothing of the failed
 * conversation is carried over — Epic 41 hard constraint 2 (no cross-engine
 * context hand-off): a new conversation answers the same message.
 *
 * Every outcome is told to the failed session's viewers (`session:engine-fallback`
 * — Epic 44 "no silent fallback"), including why a message did not go. A message
 * that moved is also recorded against the failed session (sessionHandoffStore), so
 * its history shows "moved to …" to every screen that opens it later — a screen that
 * was asleep or another device would otherwise see only the failed turn and send the
 * same message again (SR-D v2 #5). Only the screens viewing at that moment follow it.
 *
 * This reads a project setting, never "is this the representative's residence"
 * (Epic 60 hard constraint 1): the residence simply has the setting on.
 */

import type {
  EngineFallbackEvent,
  EngineProvider,
  ImageAttachment,
  PermissionMode,
} from '@hammoc/shared';
import { isCodexInstallActive } from '@hammoc/shared';
import { SDKErrorCode } from '../utils/errors.js';
import { clampPermissionMode, type CodexPolicyCap } from '../utils/mcpToolPolicy.js';
import { resolveResetFromUsage } from '../utils/limitResetTime.js';
import { createLogger } from '../utils/logger.js';
import { projectService } from './projectService.js';
import { codexCliService } from './codexCliService.js';
import { cliService } from './cliService.js';
import { rateLimitProbeService } from './rateLimitProbeService.js';
import { sessionHandoffStore, type SessionHandoffRecord } from './sessionHandoffStore.js';
import { sessionBufferManager } from './sessionBufferManager.js';
import { checkChainPush, emitEngineFallback, pushChainItems, spawnSessionTurn } from '../handlers/websocket.js';

const log = createLogger('engineFallback');

/** limit = a usage/rate limit; error = another failure the other engine may not share. */
export type EngineFailureReason = 'limit' | 'error';

/** How the turn ended, as the turn-end chokepoint saw it. */
export type EngineFailure =
  /** The engine's error RESULT (Claude SDK) — `code` is its API error code */
  | { kind: 'api-error'; code: string | undefined }
  /**
   * A thrown error, parsed — `code` is the SDKErrorCode. `transient`: a RATE_LIMIT_EXCEEDED
   * that is the CLI scrape's transient "API Error: …" (529 family), not a usage cap — the
   * chain drain retries only that one (turnFailureRetry, RU-01.2.1 v2 #49).
   */
  | { kind: 'thrown'; code: string; transient?: boolean }
  /** The engine ended the turn without any result */
  | { kind: 'engine-terminated' }
  /**
   * The engine refused to start (its result carried a startup-failure reason — a
   * broken `~/.claude.json`, a refused org config): an engine-side problem the
   * other engine does not share, the same on a new and a resumed conversation
   * (RU-01.2.1 v2 #45).
   */
  | { kind: 'startup-refused' };

const LIMIT_API_CODES: ReadonlySet<string> = new Set(['rate_limit']);
const ERROR_API_CODES: ReadonlySet<string> = new Set([
  'overloaded',
  'server_error',
  'unknown',
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'billing_error',
  'cloud_credential_error',
]);
const LIMIT_THROWN_CODES: ReadonlySet<string> = new Set([SDKErrorCode.RATE_LIMIT_EXCEEDED]);
const ERROR_THROWN_CODES: ReadonlySet<string> = new Set([
  SDKErrorCode.AUTHENTICATION_ERROR,
  SDKErrorCode.NETWORK_ERROR,
  SDKErrorCode.SERVICE_UNAVAILABLE,
  SDKErrorCode.UNKNOWN,
]);

/**
 * Whether a failure is one the other engine could answer instead: limits,
 * engine/server/network trouble, and authentication or account problems. A
 * problem with the request itself (invalid request, unknown model, context too
 * long, permission refused) is not — the other engine would only hide it.
 */
export function classifyEngineFailure(failure: EngineFailure): EngineFailureReason | null {
  switch (failure.kind) {
    case 'api-error':
      if (!failure.code) return null;
      if (LIMIT_API_CODES.has(failure.code)) return 'limit';
      return ERROR_API_CODES.has(failure.code) ? 'error' : null;
    case 'thrown':
      if (LIMIT_THROWN_CODES.has(failure.code)) return 'limit';
      return ERROR_THROWN_CODES.has(failure.code) ? 'error' : null;
    case 'engine-terminated':
    case 'startup-refused':
      return 'error';
  }
}

export function otherEngine(provider: EngineProvider): EngineProvider {
  return provider === 'claude' ? 'codex' : 'claude';
}

/** A session that failed again this soon after its message went elsewhere sends to the same place. */
export const FALLBACK_REDIRECT_TTL_MS = 30 * 60_000;

/** The most the failed turn was allowed to do, on both engines' axes. */
export interface TurnCeiling {
  /** Its Claude-axis mode (a Codex turn's policy folded onto it) */
  permissionMode: PermissionMode;
  /** Its Codex policy (a Claude turn's mode mapped narrow) */
  codexPolicyCap: CodexPolicyCap;
}

/** A person's turn that just failed. */
export interface FailedTurn {
  sessionId: string;
  projectSlug: string;
  workingDirectory: string;
  provider: EngineProvider;
  /**
   * The message as the person sent it — the bubble's copy. The resend shows it as the
   * person's message and rebuilds the engine-only lines the failed engine got from what
   * travels beside it: the text-attachment path note from `images`, the screen-language
   * line from `humanLanguage` (RU-10.2.2 v2 verify17 신규-A — the engine copy used to ride
   * here and showed those lines in the new conversation's bubble).
   */
  content: string;
  images?: ImageAttachment[];
  /** The screen language the failed turn told its engine (a snippet send), told again on resend */
  humanLanguage?: string;
  /**
   * What the person steered into the failed turn after `content` and its engine took, in the
   * order sent (RU-01.2.1 v2 verify45 신규-A) — got no answer either, so it goes along: queued
   * after `content` in the same conversation, under the same bound. `content` goes first even
   * when it was answered — the new conversation has none of the failed one's context (Epic 41
   * hard constraint 2), and a follow-up reads only beside it.
   */
  followUps?: string[];
  failure: EngineFailure;
  /** Tool calls the turn made before it failed — any means the message may already have acted */
  toolCalls: number;
  /** The handed-on message never runs wider than this, wherever it goes */
  ceiling: TurnCeiling;
  lang: string;
}

/**
 * The Claude mode a handed-on message runs under: the project's default — the one a
 * new conversation there gets — unless that is wider than the failed turn's mode, then
 * the turn's own (a message sent in Plan stays in Plan). Narrowing only, never widening.
 */
export function fallbackPermissionMode(projectDefault: PermissionMode, ceiling: PermissionMode): PermissionMode {
  const clamp = clampPermissionMode(ceiling, projectDefault);
  return clamp.ok ? clamp.mode : ceiling;
}

export interface EngineFallbackDeps {
  fallbackEnabled(workingDirectory: string): Promise<boolean>;
  isAvailable(provider: EngineProvider): Promise<boolean>;
  /** Start a new conversation on `to` with the turn's message; resolves its session id */
  start(turn: FailedTurn, to: EngineProvider): Promise<{ ok: true; sessionId: string } | { ok: false; detail?: string }>;
  /** Queue the turn's message on an existing `to` conversation; false when it could not be queued */
  queue(toSessionId: string, turn: FailedTurn, to: EngineProvider): Promise<boolean>;
  /** Record that a message of `fromSessionId` moved (SR-D v2 #5); never throws */
  recordMove(fromSessionId: string, record: SessionHandoffRecord): Promise<void>;
  notify(event: EngineFallbackEvent): void;
  now(): number;
}

interface Redirect {
  toSessionId: string;
  toProvider: EngineProvider;
  at: number;
}

export class EngineFallbackService {
  private readonly redirects = new Map<string, Redirect>();
  /** The last offer per failed session still being decided — the next one waits for it */
  private readonly inFlight = new Map<string, Promise<boolean>>();

  constructor(private readonly deps: EngineFallbackDeps = defaultDeps) {}

  /**
   * Offer a failed turn to the other engine. Resolves true when the message went
   * there — the caller then books no limit auto-resume for the failed turn (the
   * failed conversation must not do the same work again later).
   *
   * Offers from one session run one after another: a queued message that fails on the
   * same limit while the first new conversation is still starting (a Codex start waits
   * for its thread id) must see that conversation's redirect, not open a second one.
   */
  handleFailedTurn(turn: FailedTurn, onDecided?: (event: EngineFallbackEvent) => void): Promise<boolean> {
    const before = this.inFlight.get(turn.sessionId);
    const offer = (before ? before.catch(() => false) : Promise.resolve(false)).then(() => this.offer(turn, onDecided));
    this.inFlight.set(turn.sessionId, offer);
    const settle = () => {
      if (this.inFlight.get(turn.sessionId) === offer) this.inFlight.delete(turn.sessionId);
    };
    offer.then(settle, settle);
    return offer;
  }

  /**
   * The failed conversation's id was confirmed (a stream rekey — a Codex first send that
   * failed before its thread): its earlier target follows, so a later failure under the
   * confirmed id joins it instead of opening a second conversation (RU-01.2.1 v2 #38).
   */
  rekeySession(fromSessionId: string, toSessionId: string): void {
    const redirect = this.redirects.get(fromSessionId);
    if (!redirect) return;
    this.redirects.delete(fromSessionId);
    if (!this.redirects.has(toSessionId)) this.redirects.set(toSessionId, redirect);
  }

  private async offer(turn: FailedTurn, onDecided?: (event: EngineFallbackEvent) => void): Promise<boolean> {
    // The decision goes to the failed session's viewers and, for its error notice, to the
    // caller (RU-13.3 v2 #25).
    const tell = (event: EngineFallbackEvent): void => {
      this.deps.notify(event);
      onDecided?.(event);
    };
    const reason = classifyEngineFailure(turn.failure);
    if (!reason) return false;
    if (!(await this.deps.fallbackEnabled(turn.workingDirectory))) return false;

    const toProvider = otherEngine(turn.provider);
    const told = {
      sessionId: turn.sessionId,
      projectSlug: turn.projectSlug,
      fromProvider: turn.provider,
      toProvider,
      reason,
    };

    if (turn.toolCalls > 0) {
      tell({ ...told, outcome: 'skipped', skipReason: 'tools-ran' });
      return false;
    }

    const now = this.deps.now();
    const prior = this.redirects.get(turn.sessionId);
    if (prior && prior.toProvider === toProvider && now - prior.at < FALLBACK_REDIRECT_TTL_MS) {
      if (await this.deps.queue(prior.toSessionId, turn, toProvider)) {
        prior.at = now;
        log.info(`[ENGINE-FALLBACK] queued on the earlier target: from=${turn.sessionId} to=${prior.toSessionId}`);
        await this.recordMove(turn, toProvider, reason, prior.toSessionId);
        tell({ ...told, outcome: 'moved', toSessionId: prior.toSessionId });
        return true;
      }
    }

    if (!(await this.deps.isAvailable(toProvider))) {
      tell({ ...told, outcome: 'skipped', skipReason: 'unavailable' });
      return false;
    }

    const started = await this.deps.start(turn, toProvider);
    if (!started.ok) {
      log.warn(`[ENGINE-FALLBACK] new ${toProvider} conversation did not start for ${turn.sessionId}: ${started.detail ?? 'unknown'}`);
      tell({ ...told, outcome: 'skipped', skipReason: 'start-failed' });
      return false;
    }

    this.prune(now);
    this.redirects.set(turn.sessionId, { toSessionId: started.sessionId, toProvider, at: now });
    log.info(`[ENGINE-FALLBACK] ${turn.provider} → ${toProvider}: from=${turn.sessionId} to=${started.sessionId} reason=${reason}`);
    await this.recordMove(turn, toProvider, reason, started.sessionId);
    tell({ ...told, outcome: 'moved', toSessionId: started.sessionId });
    return true;
  }

  /** Every moved message — a new conversation or an earlier target — leaves its record (SR-D v2 #5). */
  private recordMove(turn: FailedTurn, toProvider: EngineProvider, reason: EngineFailureReason, toSessionId: string): Promise<void> {
    return this.deps.recordMove(turn.sessionId, {
      at: new Date(this.deps.now()).toISOString(),
      fromProvider: turn.provider,
      toProvider,
      toSessionId,
      reason,
    });
  }

  private prune(now: number): void {
    for (const [from, redirect] of this.redirects) {
      if (now - redirect.at >= FALLBACK_REDIRECT_TTL_MS) this.redirects.delete(from);
    }
  }
}

/**
 * The bound a failed turn's messages are queued under on a `to` conversation: what a new
 * conversation there would get, never wider than the failed turn. They are a person's
 * already-sent messages, so the queue's length limit (it bounds what a tool or a queue box
 * adds) does not apply — a sent message and a steer have none (RU-01.2.1 v2 verify46).
 */
interface TurnMessageBounds {
  workingDirectory: string;
  personOrigin: true;
  lang: string;
  bypassContentLimit: true;
  /** Claude targets */
  permissionMode?: PermissionMode;
  /** Codex targets */
  codexPolicyCap?: CodexPolicyCap;
}

async function turnMessageBounds(turn: FailedTurn, to: EngineProvider): Promise<TurnMessageBounds> {
  return {
    workingDirectory: turn.workingDirectory,
    personOrigin: true,
    lang: turn.lang,
    bypassContentLimit: true,
    ...(to === 'codex'
      ? { codexPolicyCap: turn.ceiling.codexPolicyCap }
      : {
          permissionMode: fallbackPermissionMode(
            await projectService.getEffectivePermissionMode(turn.workingDirectory),
            turn.ceiling.permissionMode,
          ),
        }),
  };
}

/**
 * Queue a failed turn's messages on a `to` conversation — its opening message (`opening`)
 * and then its follow-ups, in the order the person sent them — under `bounds`. Only the
 * opening message carries the attachments and the screen-language line; a steer had
 * neither. All or nothing: every message is checked before any is queued, so the opening
 * message never goes without the follow-ups that lean on it. Synchronous: the check and
 * the pushes are one step (pushChainItems).
 *
 * `bypassCap`: the follow-ups of a new conversation the opening message already started —
 * they have no other place to go, and the item cap bounds tool-driven growth, not the
 * messages a person sent (an earlier target that is full sends them to a new conversation).
 */
function queueTurnMessages(
  sessionId: string,
  turn: FailedTurn,
  bounds: TurnMessageBounds,
  opening: boolean,
  bypassCap = false,
): boolean {
  const followUps = turn.followUps ?? [];
  const prompts = opening ? [turn.content, ...followUps] : followUps;
  if (prompts.length === 0) return true;
  if (!checkChainPush(sessionId, prompts, bypassCap, turn.workingDirectory, true).ok) return false;
  if (opening) {
    const result = pushChainItems(sessionId, [turn.content], {
      ...bounds,
      // The message travels whole, as in start() — an item without them would answer
      // a screenshot question with the screenshot gone (RU-02 v2 #2).
      ...(turn.images?.length ? { images: turn.images } : {}),
      ...(turn.humanLanguage ? { humanLanguage: turn.humanLanguage } : {}),
    });
    if (!result.ok) return false;
  }
  return followUps.length === 0 || pushChainItems(sessionId, followUps, { ...bounds, bypassCap }).ok;
}

const defaultDeps: EngineFallbackDeps = {
  async fallbackEnabled(workingDirectory) {
    const settings = await projectService.readProjectSettings(workingDirectory);
    return settings.engineFallback === true;
  },

  async isAvailable(provider) {
    if (provider === 'codex') {
      const status = await codexCliService.getStatus();
      return status.cliInstalled && status.authenticated && !isCodexInstallActive(status.install);
    }
    if (!(await cliService.checkAvailability())) return false;
    // A Claude usage limit the latest usage read still shows — no point sending there.
    const now = Date.now();
    const limitedUntil = resolveResetFromUsage(rateLimitProbeService.getCachedResult(), now);
    return limitedUntil === null || limitedUntil <= now;
  },

  async start(turn, to) {
    // Read before the spawn, so the follow-ups are queued in the step its id comes back.
    const bounds = await turnMessageBounds(turn, to);
    const common = {
      prompt: turn.content,
      workingDirectory: turn.workingDirectory,
      projectSlug: turn.projectSlug,
      lang: turn.lang,
      fallbackResend: true,
      ...(turn.images?.length ? { images: turn.images } : {}),
      ...(turn.humanLanguage ? { humanLanguage: turn.humanLanguage } : {}),
    };
    // The project's new-conversation settings, never wider than the failed turn: the
    // Codex defaults are capped by its policy, the Claude mode by its mode.
    const result = to === 'codex'
      ? await spawnSessionTurn({
          ...common,
          provider: 'codex',
          // Claude vocabulary — ignored on a codex spawn.
          permissionMode: 'default',
          codexDefaults: await projectService.getEffectiveCodexDefaults(turn.workingDirectory),
          codexPolicyCap: turn.ceiling.codexPolicyCap,
          // A Codex start past the usual id wait is still starting, not failed — its turn
          // runs on (SR-B v2 #1). Calling it "start-failed" booked the failed conversation's
          // auto-resume for work the new one was doing, and left no redirect. So the offer
          // waits for the answer itself: the thread id (moved) or the turn ending without
          // one (start failed). The offer is detached from the failed turn's end.
          forkIdTimeoutMs: Number.POSITIVE_INFINITY,
        })
      : await spawnSessionTurn({
          ...common,
          provider: 'claude',
          permissionMode: bounds.permissionMode ?? 'default',
          ...(await projectService.getEffectiveClaudeDefaults(turn.workingDirectory)),
        });
    if (!result.ok) return { ok: false, detail: result.kind === 'engine-error' ? result.message : result.kind };
    // The person's follow-ups wait behind the opening message's turn (verify45 신규-A). No
    // await between the spawn's answer and the queueing: the new turn is running, and a
    // project move waits for the project's turns and queued items, so none can begin in
    // between and refuse them (verify46). Neither the length limit nor the item cap applies.
    if (turn.followUps?.length && !queueTurnMessages(result.sessionId, turn, bounds, false, true)) {
      log.warn(`[ENGINE-FALLBACK] ${turn.followUps.length} follow-up(s) of ${turn.sessionId} could not be queued on ${result.sessionId}`);
    }
    return { ok: true, sessionId: result.sessionId };
  },

  async queue(toSessionId, turn, to) {
    return queueTurnMessages(toSessionId, turn, await turnMessageBounds(turn, to), true);
  },

  async recordMove(fromSessionId, record) {
    await sessionHandoffStore.remember(fromSessionId, record);
    // The failed turn's end may already have built the buffer without it.
    await sessionBufferManager.applySessionHandoffs(fromSessionId);
  },

  notify(event) {
    emitEngineFallback(event);
  },

  now: () => Date.now(),
};

export const engineFallbackService = new EngineFallbackService();
