/**
 * Story 50.1: Prompt scheduling — the reservation ledger's domain contract (Epic 50).
 *
 * These types are the shared vocabulary of the ledger's three entrances (50.4 UI,
 * 50.2 MCP tools, 50.3 limit trigger) and its one owner (the server's
 * promptScheduleService). Server-internal firing outcomes are deliberately NOT here —
 * they follow the `BackupRunOutcomeRecord` precedent and live as server exports.
 */

import type { CodexApprovalPolicy, CodexSandboxPolicy, PermissionMode } from './sdk.js';

/**
 * The four supported recurrence shapes — and only these four. A full cron expression
 * is out of scope for Epic 50 (no parser exists, on purpose): each shape below is
 * judged by one pure function (`computeNextFireAt`).
 *
 * `once` carries its own fire time (`at`, epoch ms) INSIDE the rule, so `create`
 * takes no separate time parameter — one recurrence object is the whole contract
 * for all three entrances. Hours/minutes are interpreted in the SERVER'S LOCAL
 * timezone; the entry records which one (see {@link PromptScheduleEntry.timezone}).
 */
export type PromptScheduleRecurrence =
  | { kind: 'once'; at: number }
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekly'; day: 0 | 1 | 2 | 3 | 4 | 5 | 6; hour: number; minute: number }
  | { kind: 'interval'; hours: number };

/**
 * Where a firing goes — one variant per existing exit primitive (epic AC4):
 * `session` → chain push, `new-session` → session spawn.
 * (The original third variant, `queue-resume`, retired with the queue system
 * in Story 55.5; residual persisted entries are ignored with a cleanup log.)
 *
 * `runner-resume` (Story 55.4): resume ONE script-runner instance — the resume
 * target's identity is the instance, so the variant carries `instanceId`
 * (the epic's "프로젝트당 러너 하나" premise is dismantled; a project can hold
 * many instances). Sealed: the limit trigger's private entrance only — absent
 * from the REST/MCP creation contracts on purpose.
 */
export type PromptScheduleTarget =
  | { kind: 'session'; sessionId: string; projectSlug: string; workingDirectory: string }
  | { kind: 'new-session'; projectSlug: string; workingDirectory: string }
  | {
      kind: 'runner-resume';
      projectSlug: string;
      instanceId: string;
      /** The error-pause EPISODE this reservation was booked for (SR-B #6/#7)
       * — the instance meta's last-transition timestamp at booking time.
       * Firing verifies the episode is STILL current: a manual resume, a
       * re-pause for a different reason or a user cancel ends the episode,
       * and a stale reservation must not resume unattended past it. Absent =
       * pre-fix entries (fire on state alone, the old behavior). */
      episode?: number;
      /** Why the run stopped (RU-15.2 v2 #29): the limit trigger books a
       * runner-resume for a usage limit AND for a transient server error, and
       * the runner screens must say which — a 529 retry is not a limit reset.
       * Absent = pre-fix entries (cause unknown; screens say neither). */
      cause?: RunnerAutoResumeCause;
    };

/** What stopped a run a runner-resume reservation will resume (RU-15.2 v2 #29). */
export type RunnerAutoResumeCause = 'usage-limit' | 'transient';

/** Who put the entry in the ledger — the three entrances. */
export type PromptScheduleOrigin = 'user' | 'mcp' | 'limit-auto-resume';

/**
 * Entry lifecycle. `active` is the only firable state. `expired` = the fire time
 * passed by more than the grace window before the scheduler could act (AC7);
 * `failed` = a firing was attempted or blocked and the reason is in `lastError`.
 */
export type PromptScheduleStatus = 'active' | 'completed' | 'cancelled' | 'failed' | 'expired';

/** One reservation, as persisted in `~/.hammoc/prompt-schedule.json`. */
export interface PromptScheduleEntry {
  id: string;
  /** Empty string is allowed for `runner-resume` targets — resuming is an action, not a prompt. */
  prompt: string;
  target: PromptScheduleTarget;
  recurrence: PromptScheduleRecurrence;
  /**
   * The judgment's primary input: next fire time (epoch ms). Persisted — recomputing
   * it from the rule every tick would leave "since the last firing" stateless nowhere.
   */
  nextFireAt: number;
  /** Clamped at creation, clamped AGAIN at fire time against the then-current authority (AC6). */
  permissionMode: PermissionMode;
  /**
   * Upper bound for a firing that runs on Codex: the approval × sandbox policy of the
   * conversation whose tool call booked it (that conversation's own Codex policy, or its
   * Claude mode mapped narrow), narrowed by an asked-for mode — or, for a person's booking
   * that asked for a mode, that mode mapped narrow (RU-13.3 v2 #1). Absent = a booking that
   * asked for no mode (or a pre-existing ledger entry): it runs on the project's Codex defaults.
   */
  codexPolicyCap?: { approvalPolicy: CodexApprovalPolicy; sandboxPolicy: CodexSandboxPolicy };
  origin: PromptScheduleOrigin;
  status: PromptScheduleStatus;
  createdAt: number;
  /**
   * Server-local IANA timezone name recorded at creation — evidence of how the
   * rule's hours were interpreted (AC2), not an input to any conversion.
   */
  timezone: string;
  lastFiredAt?: number;
  lastError?: string;
  /**
   * Creator's Hammoc session id, recorded by the MCP entrance so the 50.2 cancel tool
   * can judge ownership (AC6: a session may cancel what IT created). Optional on
   * purpose — pre-existing ledger files and the other entrances (UI, limit trigger)
   * carry no recording obligation.
   */
  createdBySessionId?: string;
}

/**
 * What the 50.4 screen and the 50.2 list tool draw in one round trip:
 * the active entries plus the cap they are counted against.
 */
export interface PromptScheduleSummary {
  entries: PromptScheduleEntry[];
  maxActiveEntries: number;
}

// ── Story 50.4: REST boundary DTOs (the ledger's human entrance) ──

/**
 * `GET /api/prompt-schedules` envelope. `serverTimezone` is the server's CURRENT
 * IANA timezone — the panel header's "times are server-local" label (AC4). Per-entry
 * `timezone` remains creation-time evidence; the two can differ after a server move.
 */
export interface PromptScheduleListResponse extends PromptScheduleSummary {
  serverTimezone: string;
}

/**
 * `POST /api/prompt-schedules` body — the human entrance's creation contract.
 * `runner-resume` is deliberately absent (the limit trigger's private
 * entrance — same seal 50.2 applied to the MCP surface), and `workingDirectory` is likewise
 * absent: the server resolves it from the registered project, so no client can
 * ship an arbitrary path. `authorityMode` is NOT accepted — the server resolves
 * the current authority itself (a self-reported authority would make the clamp
 * meaningless).
 */
export interface PromptScheduleCreateRequest {
  prompt: string;
  target:
    | { kind: 'session'; sessionId: string; projectSlug: string }
    | { kind: 'new-session'; projectSlug: string };
  recurrence: PromptScheduleRecurrence;
  /** Omitted = inherit the current authority mode. */
  requestedMode?: PermissionMode;
}

/**
 * API-boundary view of one limit-auto-resume decision (Story 50.3's in-memory
 * record) — a deliberate copy, not a re-export of the server-internal type
 * (the `BackupRunOutcomeRecord` minimal-exposure rule).
 */
export interface LimitAutoResumeDecisionView {
  outcome:
    | 'scheduled'
    | 'skipped-unresolved'
    | 'skipped-create-refused'
    | 'skipped-retry-cap'
    | 'already-scheduled'
    | 'disabled'
    | 'not-eligible-codex'
    /** SR-B #6: a reservation for this SAME pause episode was already
     * settled (cancelled by the user / fired / expired) — re-observing the
     * unchanged episode (server restart) must not book it again. Renders as
     * no banner: the user already decided. */
    | 'skipped-episode-settled';
  fireAt?: number;
  entryId?: string;
  /** English diagnostic (record · log · AI tools) — a screen words `refusal` instead. */
  reason?: string;
  /** `skipped-create-refused`: why the ledger refused the reservation (RU-13.3 v2 #38). */
  refusal?: LimitAutoResumeRefusalKind;
}

/**
 * Why the schedule ledger refused a limit auto-resume reservation — the refusal kinds of a
 * create (RU-13.3 v2 #38). A person is told these in their language, never the English reason.
 */
export type LimitAutoResumeRefusalKind = 'cap' | 'clamp-rejected' | 'past-fire-time' | 'invalid-recurrence' | 'relocating';

/**
 * `GET /api/prompt-schedules/auto-resume-decision` envelope. Decisions are
 * MEMORY-ONLY on the server: after a restart this is `null` even while the
 * reservation itself is still alive in the ledger (visible via the list) —
 * a `null` here only means "no recorded judgment", never "no reservation".
 */
export interface AutoResumeDecisionResponse {
  decision: LimitAutoResumeDecisionView | null;
  serverTimezone: string;
}
