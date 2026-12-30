/**
 * Session Types for Session Management
 * Story 1.6: Session Management
 */

import type { EngineProvider, ThinkingEffort, CodexSessionSettings } from './sdk.js';

/**
 * Session information from sessions-index.json
 */
export interface SessionInfo {
  sessionId: string;
  projectSlug: string;
  firstPrompt: string;
  messageCount: number;
  created: Date;
  modified: Date;
}

/**
 * Raw session entry from sessions-index.json (dates as strings)
 */
export interface SessionIndexEntry {
  sessionId: string;
  firstPrompt: string;
  messageCount: number;
  created: string;
  modified: string;
  projectPath?: string;
  /**
   * Engine provider discriminator (Epic 41, Story 41.3).
   * Recorded at session creation; the single source for renderer/adapter
   * routing on refresh/resume. Back-compat rule: **absent ⇒ `'claude'`** —
   * no migration; existing indexes stay valid as-is.
   *
   * For `provider: 'codex'` entries there is NO `<sessionId>.jsonl` in the
   * Claude projects dir — this index entry itself is the Hammoc session
   * record, and history lives in the Codex rollout store
   * (`~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<sessionId>.jsonl`).
   */
  provider?: EngineProvider;
  /**
   * Server-internal cache of the located Codex rollout file path (codex
   * entries only). A stale-able cache, never authoritative — consumers must
   * re-glob the rollout store on miss. NOT exposed on SessionListItem.
   */
  codexRolloutPath?: string;
  /**
   * The Codex model last EXPLICITLY picked for the conversation (codex entries
   * only). Recorded from the turn's explicit selection, never the config
   * resolution; a turn the person sent at "Default (Codex config)"
   * (`modelDefault` on the send) DELETES it (RU-08 v2 #48 — the engine releases
   * a thread's pin on such a turn, so keeping the old pick would reopen the
   * conversation on a model it no longer runs). A turn that says nothing about
   * the model — one the server opens on its own (schedule, runner, tool push,
   * limit auto-resume) — runs on it and leaves it in place (RU-08 v2 verify48
   * 신규-A, the `claudeModel` rule). Rides the session:join history payload to
   * re-seed the model selector.
   */
  codexModel?: string;
  /**
   * The Codex reasoning-effort level last EXPLICITLY picked for the conversation
   * (codex entries only, BS-13). Same rule as `codexModel`, keyed off
   * `effortDefault` on the send. Open
   * catalog vocabulary (e.g. `low`/`xhigh`/`ultra`). Rides the session:join
   * history payload to re-seed the level control.
   */
  codexEffort?: string;
  /**
   * Service tier the session's LAST turn was sent with (codex entries only,
   * BS-31). Same last-turn rule as `codexModel`/`codexEffort`: the tier
   * carrier (`serviceTierForTurn`) is per-turn — a tier-less turn genuinely
   * runs at the config tier, so a tier-less turn DELETES this key. Keeping the
   * old value would re-seed a quota-costing tier the user already cleared.
   * Rides the session:join history payload to re-seed the speed control.
   */
  codexServiceTier?: string;
  /** Actual settings of the last executed turn, including config-resolved model/effort. */
  codexSettings?: CodexSessionSettings;
  /**
   * Last EXPLICITLY selected Claude model (claude entries only) — the claude
   * mirror of `codexModel`, same explicit-only rule: recorded per turn from the
   * client's explicit in-session pick (`modelExplicit` on the send). A turn the
   * person sent at "Default" (`modelDefault` on the send) DELETES it — the
   * conversation follows the default chain again and reopens at Default
   * (RU-01.2.1 v2 #58, the same rule as `codexModel`). A turn that says nothing
   * about the model — one the server opens on its own (schedule, runner, tool
   * push, limit auto-resume) — leaves the record untouched and runs on it
   * (BS-46). May carry the `[1m]` opt-in suffix so
   * re-entry restores the 1M toggle too. Rides the session:join history payload
   * to re-seed the model selector, so a session keeps the model it was
   * explicitly switched to across re-entry/refresh instead of silently falling
   * back to the default chain.
   */
  claudeModel?: string;
  /**
   * Last EXPLICITLY selected Claude thinking effort (claude entries only) —
   * mirror of `codexEffort` with the same rule as `claudeModel`, keyed off
   * `effortExplicit` / `effortDefault` on the send. Closed ThinkingEffort vocabulary (unlike the
   * open Codex catalog).
   */
  claudeEffort?: ThinkingEffort;
}

/**
 * Structure of sessions-index.json file
 */
export interface SessionsIndex {
  version: number;
  entries: SessionIndexEntry[];
}

/**
 * Session state for client-side management
 */
export interface SessionState {
  currentSessionId: string | null;
  isResuming: boolean;
}

// Story 3.3: Session List API types

/**
 * Session list item for API response
 * (firstPrompt is truncated to 100 chars)
 */
export interface SessionListItem {
  sessionId: string;
  firstPrompt: string; // Max 100 chars, truncated with "..."
  messageCount: number;
  created: string; // ISO 8601 format
  modified: string; // ISO 8601 format
  isStreaming?: boolean; // true if an active stream is running for this session
  isWaiting?: boolean; // true if socket-connected but no JSONL file yet
  hasPendingQuestion?: boolean; // true if an AskUserQuestion is awaiting user selection
  /**
   * RU-09.1.2 v2 #46: the running turn is parked on a card waiting for a person's answer
   * (a question, a plan approval or a tool approval). Its delete asks "stop and delete?"
   * instead of being refused. Live updates: `session:awaiting-change`.
   */
  isAwaitingAnswer?: boolean;
  name?: string; // User-assigned session name (from .hammoc/session-names.json)
  pinned?: boolean; // Pinned to the top of the list (from .hammoc/pinned-sessions.json)
  /**
   * Engine provider discriminator (Epic 41, Story 41.3).
   * Absent ⇒ `'claude'` (back-compat — pre-41.3 records carry no field).
   */
  provider?: EngineProvider;
  /**
   * RU-09.1.2 v2 verify21 신규-B (#48): a waiting row with no record and no running turn —
   * a conversation opened but not sent to yet, whose engine is decided only by its first
   * send. The list draws no engine badge for it; the absent-provider ⇒ Claude rule above
   * stays for rows with a record. A waiting row whose turn runs carries `provider` instead.
   */
  providerUnknown?: boolean;
  /**
   * ISSUE-134: how many background tasks this session launched and never saw
   * complete. Present only for sessions that still have a live engine process —
   * the badge answers "something of mine is still running over there", which is
   * only true while an engine owns the work. Absent ⇒ nothing outstanding (or
   * the scan has not produced an answer yet).
   */
  backgroundTaskCount?: number;
  /**
   * A turn finished while no client was viewing the session (same "nobody is
   * looking" predicate as external notifications). Cleared the moment any
   * client joins the session. Persisted per project in
   * `.hammoc/unread-sessions.json` — the list renders it as a blue dot.
   */
  unread?: boolean;
  /**
   * Story 53.2: the script-runner instance TREE (root identity) currently
   * holding this session, from the shared ownership ledger. Absent ⇒ not
   * runner-owned. displayName may be absent (client falls back to instanceId).
   * "driving vs merely holding" is NOT a field here — the client reads it as
   * runnerOwner × the existing streaming signal (isStreaming /
   * session:stream-change), never as a derived third book. Ownership locks
   * nothing a person types (ISSUE-161).
   */
  runnerOwner?: { instanceId: string; displayName?: string };
  /**
   * BS-34: the session-list groups this session belongs to, one per axis at
   * most. Unlike runnerOwner (who holds it NOW) membership outlives the
   * hold: a runner group follows the instance tree that used the session —
   * the live ledger first, else the tree's recorded execution trace — until
   * the instance is deleted. The list renders the first axis as the group
   * card; later axes (a future worktree axis) become labels inside it.
   */
  groups?: SessionGroupMembership[];
}

/** BS-34: one session-list group a session belongs to. */
export interface SessionGroupMembership {
  /** The grouping axis — the runner axis outranks any later one. */
  kind: 'runner';
  /** Group identity within the axis: the instance TREE root for 'runner'. */
  id: string;
  /** Display name of the group (the root instance's display name). */
  label: string;
}

/**
 * Content-search scan progress. Present only when a content search
 * (`searchContent: true`) actually opened session files this request.
 *
 * Content search is expensive (each session's JSONL body is parsed), so the
 * server only opens the most recent `contentScanLimit` sessions that were not
 * already matched by metadata. These counters let the client decide whether a
 * "search more" affordance should widen the window:
 * - `scanned`   — how many unmatched sessions were opened this request.
 * - `scannable` — how many unmatched sessions are available to open in total.
 * `scanned < scannable` ⇒ older sessions remain unsearched.
 */
export interface SessionContentScan {
  scanned: number;
  scannable: number;
}

/**
 * Response for GET /api/projects/:projectSlug/sessions
 */
export interface SessionListResponse {
  sessions: SessionListItem[];
  total: number;    // Total number of sessions available
  hasMore: boolean; // Whether more sessions can be loaded
  /** Content-search scan progress (content search only). See SessionContentScan. */
  contentScan?: SessionContentScan;
}

/**
 * Response for DELETE /api/projects/:projectSlug/sessions/:sessionId
 */
export interface DeleteSessionResponse {
  success: boolean;
}

/**
 * Request for POST /api/projects/:projectSlug/sessions/delete-batch
 */
export interface DeleteSessionsBatchRequest {
  sessionIds: string[];
  /**
   * RU-09.1.2 v2 #46: a person confirmed stopping the conversations that wait for an answer —
   * those are stopped, their turns waited out, then deleted. Without it they are skipped.
   */
  stopAwaiting?: boolean;
}

/**
 * Response for POST /api/projects/:projectSlug/sessions/delete-batch
 */
export interface DeleteSessionsBatchResponse {
  deleted: number;
  failed: number;
  /** Sessions left as they were: running, or held by a script run. */
  skipped?: string[];
}

/**
 * Session-related error codes and messages
 *
 * NOTE: PROJECT_NOT_FOUND is used when a project is not found during session list query.
 * This error occurs in the context of Session API, so it's included in SESSION_ERRORS.
 * Consider separating to COMMON_ERRORS or PROJECT_ERRORS if project-related errors increase.
 */
export const SESSION_ERRORS = {
  /** Project not found when listing sessions */
  PROJECT_NOT_FOUND: {
    code: 'PROJECT_NOT_FOUND',
    message: '프로젝트를 찾을 수 없습니다.',
    httpStatus: 404,
  },
  /** Unexpected error during session list query */
  SESSION_LIST_ERROR: {
    code: 'SESSION_LIST_ERROR',
    message: '세션 목록을 가져오는 중 오류가 발생했습니다.',
    httpStatus: 500,
  },
  // Story 3.5: Session History Loading error codes
  /** Session file not found */
  SESSION_NOT_FOUND: {
    code: 'SESSION_NOT_FOUND',
    message: '세션을 찾을 수 없습니다.',
    httpStatus: 404,
  },
  /** JSONL parsing failure */
  SESSION_PARSE_ERROR: {
    code: 'SESSION_PARSE_ERROR',
    message: '세션 파일 파싱 중 오류가 발생했습니다.',
    httpStatus: 500,
  },
  /** Invalid path parameter (path traversal attempt) */
  INVALID_PATH: {
    code: 'INVALID_PATH',
    message: '잘못된 경로 파라미터입니다.',
    httpStatus: 400,
  },
  /** Session delete error */
  SESSION_DELETE_ERROR: {
    code: 'SESSION_DELETE_ERROR',
    message: '세션 삭제 중 오류가 발생했습니다.',
    httpStatus: 500,
  },
  /** Cannot delete a session whose turn is generating */
  SESSION_STREAMING: {
    code: 'SESSION_STREAMING',
    message: '응답을 생성 중인 대화는 삭제할 수 없습니다.',
    httpStatus: 409,
  },
  /** RU-09.1.2 v2 #46: the session's turn waits for a person's answer — deletable once stopped (`stopAwaiting`) */
  SESSION_AWAITING_ANSWER: {
    code: 'SESSION_AWAITING_ANSWER',
    message: '답을 기다리는 중인 대화입니다. 중단한 뒤 삭제할 수 있습니다.',
    httpStatus: 409,
  },
  /** RU-09.1.2 v2 #46: the stopped turn did not end in time — the session was not deleted */
  SESSION_STOP_TIMEOUT: {
    code: 'SESSION_STOP_TIMEOUT',
    message: '대화를 중단했지만 제때 끝나지 않아 삭제하지 않았습니다. 다시 시도하세요.',
    httpStatus: 409,
  },
  /** Cannot delete a session a script run holds (Story 61.5 SM 결정 3) */
  SESSION_RUNNER_HELD: {
    code: 'SESSION_RUNNER_HELD',
    message: '스크립트 실행이 쥐고 있는 세션은 삭제할 수 없습니다.',
    httpStatus: 409,
  },
} as const;

/**
 * Parameters for session list API request
 * Story 23.1: Server-Side Session Search API
 */
export interface SessionListParams {
  includeEmpty?: boolean;
  limit?: number;
  offset?: number;
  query?: string;
  searchContent?: boolean;
  /**
   * Upper bound on how many not-yet-metadata-matched sessions a content search
   * may open (default 100 server-side). The "search more" affordance raises this
   * in steps of 100 to widen the search into older sessions. Ignored unless
   * `searchContent` is true.
   */
  contentScanLimit?: number;
}

/**
 * Request for PATCH /api/projects/:projectSlug/sessions/:sessionId/name
 */
export interface UpdateSessionNameRequest {
  name: string | null;
}

/**
 * Response for PATCH /api/projects/:projectSlug/sessions/:sessionId/name
 */
export interface UpdateSessionNameResponse {
  sessionId: string;
  name: string | null;
}

/**
 * Response for POST /api/projects/:projectSlug/sessions/read-all
 * `cleared` = how many sessions actually carried an unread mark.
 */
export interface MarkAllSessionsReadResponse {
  cleared: number;
}

/**
 * Response for POST …/sessions/:sessionId/kick-viewers and …/sessions/kick-all-viewers
 * `kicked` = how many connected sockets were forced out of session room(s).
 */
export interface KickSessionViewersResponse {
  kicked: number;
}

/**
 * Request for PATCH /api/projects/:projectSlug/sessions/:sessionId/pin
 */
export interface UpdateSessionPinRequest {
  pinned: boolean;
}

/**
 * Response for PATCH /api/projects/:projectSlug/sessions/:sessionId/pin
 */
export interface UpdateSessionPinResponse {
  sessionId: string;
  pinned: boolean;
}

/**
 * Request for PUT /api/projects/:projectSlug/sessions/:sessionId/origin — the
 * dashboard action a button started this conversation for (a
 * `methodologyDashboardActions` id, e.g. `bmad:start-dev:5.8`).
 */
export interface RecordSessionOriginRequest {
  origin: string;
  /**
   * The round of its target the action started on, for a step that runs more
   * than once under one id (re-review, validate-only) — an opaque mark the
   * dashboard compares with the target's round now. Absent for other steps.
   */
  round?: string;
}

/** One conversation a dashboard button started, as it stands now. */
export interface SessionOriginEntry {
  sessionId: string;
  /** The dashboard action id it was started for. */
  origin: string;
  /** The target's round when it started (RecordSessionOriginRequest.round); absent on older records. */
  round?: string;
  /** When the button started it (ISO 8601). */
  startedAt: string;
  isStreaming?: boolean;
  hasPendingQuestion?: boolean;
}

/**
 * Response for GET /api/projects/:projectSlug/session-origins — the
 * conversations dashboard buttons started that still exist, newest first.
 */
export interface SessionOriginListResponse {
  sessions: SessionOriginEntry[];
}

/**
 * ISSUE-192: one MCP server as the conversation's running engine reports it after a reload.
 * `status` is the engine's own word (connected · failed · needs-auth · pending · disabled).
 */
export interface SessionMcpServerState {
  name: string;
  status: string;
  /** Tools the server offers (connected servers only). */
  tools?: number;
  error?: string;
}

/**
 * ISSUE-192: what "reload MCP" did to a conversation's running engine.
 *  - `reloaded`     — servers configured since the engine started were attached (`added`), ones the
 *                     reload had attached and the settings no longer list were detached (`removed`),
 *                     and servers that had failed or needed a login were reconnected (`reconnected`).
 *  - `no-engine`    — no engine is running for the conversation; the next message starts one that
 *                     reads the current settings anyway.
 *  - `per-turn`     — the conversation's engine starts afresh every turn (Codex, the CLI engine), so
 *                     the next message reads the current settings anyway.
 */
export type SessionMcpReloadResponse =
  | {
      outcome: 'reloaded';
      added: string[];
      removed: string[];
      /** Server name → why it could not be attached or reconnected. */
      errors: Record<string, string>;
      reconnected: string[];
      servers: SessionMcpServerState[];
    }
  | { outcome: 'no-engine' | 'per-turn' };

/**
 * ISSUE-192: what "restart engine" did.
 *  - `closed`    — the engine was closed; the next message continues the conversation on a new one.
 *  - `scheduled` — the engine was busy (a turn in progress, a card awaiting a person, a background
 *                  follow-up), so it is closed once that ends; no later message runs on it.
 *  - `no-engine` — no engine is running for the conversation (Codex and the CLI engine start one
 *                  every turn); the next message starts a fresh one anyway.
 */
export interface SessionEngineRestartResponse {
  outcome: 'closed' | 'scheduled' | 'no-engine';
}
