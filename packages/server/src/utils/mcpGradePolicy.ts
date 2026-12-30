/**
 * Story 61.1 — grade judgments for Epic 61's Hammoc tools. Pure module (the
 * mcpToolPolicy.ts discipline): the grade gate reads the calling session's ceiling and
 * hands it here with what the tool says it targets; the answer is "allowed" or a
 * defined refusal. Kept beside mcpToolPolicy.ts rather than inside it so that file stays
 * the classification + clamp source it already is.
 *
 * No new clamp rule (hard constraint 1): narrowing/widening is decided only by
 * `permissionModeWidens` and `clampCodexPolicy`; anything those cannot judge needs a
 * Bypass ceiling. Every refusal leaves the value untouched — nothing is clamped down.
 */

import type { CodexPolicyCap, McpToolGrade } from './mcpToolPolicy.js';
import { clampCodexPolicy, UNKNOWN_CALLER_PERMISSION_REFUSAL } from './mcpToolPolicy.js';
import type { EngineProvider, HammocScreenPlace, PermissionMode } from '@hammoc/shared';
import { permissionModeWidens } from '../services/scriptRunner/policy.js';
import { isWithin } from './pathContainment.js';

/**
 * The calling session's ceiling. `unknown` = neither a stream nor a resident engine to
 * read it from (Story 64.1): every R2+ call is refused as unknown before any other check;
 * both axes still read narrowest so any other consumer of the value stays fail-closed.
 */
export interface McpCallCeiling {
  provider: EngineProvider | 'unknown';
  /** Claude-axis permission mode (a Codex stream's is the folded cap — unused for Codex). */
  mode: PermissionMode;
  /** Codex approval × sandbox (a Claude stream's is codexCapForMode — unused for Claude). */
  codex: CodexPolicyCap;
}

export const UNKNOWN_CEILING: McpCallCeiling = {
  provider: 'unknown',
  mode: 'default',
  codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' },
};

const readsClaudeAxis = (c: McpCallCeiling) => c.provider !== 'codex';
const readsCodexAxis = (c: McpCallCeiling) => c.provider !== 'claude';

/** Plan (Claude) or a read-only sandbox (Codex). */
export function isReadOnlyCeiling(c: McpCallCeiling): boolean {
  return (readsClaudeAxis(c) && c.mode === 'plan') || (readsCodexAxis(c) && c.codex.sandboxPolicy === 'read-only');
}

/** A ceiling as text: `default`, `auto × workspace-write` (both axes when the engine is unknown). */
export function ceilingText(c: McpCallCeiling): string {
  if (c.provider === 'codex') return `${c.codex.approvalPolicy} × ${c.codex.sandboxPolicy}`;
  if (c.provider === 'claude') return c.mode;
  return `${c.mode} / ${c.codex.approvalPolicy} × ${c.codex.sandboxPolicy}`;
}

/**
 * Exactly `bypassPermissions` / `never × danger-full-access`. `dontAsk` shares Bypass's
 * approval rank but auto-denies, and Codex `auto × danger-full-access` still reviews its
 * tools — neither is Bypass.
 */
export function isBypassCeiling(c: McpCallCeiling): boolean {
  return (
    (!readsClaudeAxis(c) || c.mode === 'bypassPermissions') &&
    (!readsCodexAxis(c) || (c.codex.approvalPolicy === 'never' && c.codex.sandboxPolicy === 'danger-full-access'))
  );
}

/** What an R3 tool changes, as the tool reads it: the effective current value and the new one. */
export type GradeChange =
  | { kind: 'permission-mode'; current: PermissionMode; next: PermissionMode }
  | { kind: 'codex-policy'; current: CodexPolicyCap; next: CodexPolicyCap }
  /** Anything the existing functions cannot rank (rule lists, switches, caps, null = clear override). */
  | { kind: 'opaque' };

/** What a graded tool says it acts on — extracted from its input by the tool's own `target`. */
export interface GradeTarget {
  /**
   * The target changes a setting that belongs to no project (a global setting) — alone, or
   * together with the projects in `projectSlugs` when the call writes both.
   */
  global?: boolean;
  /** Project slugs acted on — the in-progress check for worktree-destructive tools. */
  projectSlugs?: string[];
  /** Project folders acted on — R5's not-your-own-project check. */
  projectPaths?: string[];
  /** Sessions acted on — R5's not-yourself check. */
  sessionIds?: string[];
  /** R3: the value changed. Absent ⇒ judged as `opaque` (fail-closed). */
  change?: GradeChange;
  /** R5: what `confirm` must restate — one string, or a set (order-free). */
  confirm?: string | string[];
}

/** Work in progress in the target projects, the calling session's own turn excluded. */
export interface TargetActivity {
  otherTurns: number;
  runnerRuns: number;
}

export interface GradeJudgeInput {
  grade: McpToolGrade;
  /** undefined = the call is not bound to a Hammoc session. */
  caller?: { sessionId: string; projectPath?: string };
  ceiling: McpCallCeiling;
  target: GradeTarget;
  /** The `confirm` argument the model passed (R5). */
  confirm?: unknown;
  alsoRequireBypass?: boolean;
  worktreeDestructive?: boolean;
  /** Required when `worktreeDestructive`; absent there ⇒ refused (cannot tell it is idle). */
  activity?: TargetActivity;
  /** Where in Hammoc's screen a person changes this (R3 / R4 refusals). */
  screenHint?: string;
  /**
   * ISSUE-170: a person will be asked about the global target — judge every other threshold.
   * The gate sets it only to learn what a card must say; nothing runs on this verdict.
   */
  globalTargetAsked?: boolean;
}

export type GradeRejectKind =
  | 'unbound'
  | 'unknown-ceiling'
  | 'read-only'
  | 'global-target'
  | 'needs-bypass'
  | 'confirm-mismatch'
  | 'self-target'
  | 'in-progress';

export type GradeVerdict = { ok: true } | { ok: false; kind: GradeRejectKind; reason: string };

const ALLOW: GradeVerdict = { ok: true };

/**
 * A screen place in English — what refusals name for the AI and what a card falls back to. A card
 * carries the place's id too, which the client names in the viewer's language (RU-03.2.2 v2 #13).
 */
export const HAMMOC_SCREEN_PLACE_TEXT: Readonly<Record<HammocScreenPlace, string>> = {
  account: 'Settings — Account',
  'codex-account': 'Settings — Account — ChatGPT Account (Codex)',
  backup: 'Settings — Backup',
  'rewind-button': "Chat screen — a message's rewind button",
  harness: 'Settings — harness workbench',
  'harness-code': 'Settings — harness workbench (hooks · MCP · plugins · context builder)',
  'tool-bundles': 'Settings — harness workbench — Hammoc tools card',
  snippets: 'Settings — harness workbench — Snippets',
  'project-settings': 'Project settings',
  'methodology-install': 'Project list — install methodology',
  'grovespec-upgrade': 'GroveSpec dashboard — the upgrade banner (also Project settings › GroveSpec)',
  'weavedoc-upgrade': 'WeaveDoc dashboard — the upgrade banner',
  'relocation-backup': "Project list — the project card's ⋮ Move location… dialog (Delete backup)",
  'project-archives': 'Project list — the Archived projects dialog (Delete)',
  'codex-image-cleanup': 'Settings — Codex Global Settings — Image cleanup',
  'settings-file': 'the settings file itself (no Hammoc screen edits permission rules)',
  schedules: 'Settings › Schedules',
  'permission-mode-selector': "Chat screen — the conversation's permission mode selector",
  'global-settings': 'Settings — global settings',
  'global-permissions': 'Settings — global permission and safety settings',
  'cli-path': 'Settings — advanced — Claude CLI path',
  notifications: 'Settings — notifications',
};

function screenPlace(hint: string | undefined): string {
  return hint ? ` (${hint})` : '';
}

/** Refusal texts — English, each with the reason and the next step. */
export const GRADE_REFUSALS = {
  unbound: () =>
    'Refused: this Hammoc tool needs to know which session is calling it, and this call is not bound to a Hammoc session. Call it from a conversation running in Hammoc.',
  unknownCeiling: () => UNKNOWN_CALLER_PERMISSION_REFUSAL,
  readOnly: () =>
    'Refused: this session is read-only (Plan / read-only sandbox), so it cannot call a Hammoc tool that changes anything. Leave Plan mode or widen the sandbox in Hammoc, then call again.',
  globalTarget: (hint?: string) =>
    `Refused: this changes something that belongs to no project, and a Codex session may do that only with the danger-full-access sandbox. A person changes this in Hammoc's screen${screenPlace(hint)}, or call it from a session with full access.`,
  needsBypass: (hint?: string) =>
    `Refused: this change is not a narrowing Hammoc can verify, so only a Bypass session may make it here. A person changes this in Hammoc's screen${screenPlace(hint)}.`,
  confirmMismatch: (expected: string | string[] | undefined) =>
    expected === undefined
      ? 'Refused: this tool did not name what `confirm` must restate, so the deletion cannot be confirmed. Nothing was changed — this is a fault in the tool itself; tell a person.'
      : `Refused: \`confirm\` must restate the target exactly — ${Array.isArray(expected) ? `the same set of ${JSON.stringify(expected)} (any order)` : JSON.stringify(expected)}.`,
  selfSession: () =>
    'Refused: the target is the calling session itself. Run this from another session.',
  selfProject: () =>
    "Refused: the target is the calling session's own project folder (or a folder containing it, or inside it). Run this from a session in another project.",
  selfProjectUnknown: () =>
    "Refused: the calling session's project folder is unknown, so this cannot be checked to be another project. Run this from a conversation bound to a project.",
  inProgress: (activity: TargetActivity | undefined) =>
    activity === undefined
      ? 'Refused: work in progress in the target project could not be checked. Try again shortly.'
      : `Refused: work is in progress in the target project — ${activity.otherTurns} running turn(s) of other conversations, ${activity.runnerRuns} script run(s). Wait for them to finish or stop them, then call again.`,
} as const;

function reject(kind: GradeRejectKind, reason: string): GradeVerdict {
  return { ok: false, kind, reason };
}

/** The R2 thresholds, which R3–R5 apply first too ("R2 and above"). */
function judgeCommon(input: GradeJudgeInput): GradeVerdict {
  if (!input.caller) return reject('unbound', GRADE_REFUSALS.unbound());
  if (input.ceiling.provider === 'unknown') return reject('unknown-ceiling', GRADE_REFUSALS.unknownCeiling());
  if (isReadOnlyCeiling(input.ceiling)) return reject('read-only', GRADE_REFUSALS.readOnly());
  if (!input.globalTargetAsked && blocksGlobalTarget(input.ceiling, input.target)) {
    return reject('global-target', GRADE_REFUSALS.globalTarget(input.screenHint));
  }
  return ALLOW;
}

/** A Codex ceiling without the full-access sandbox may not change what belongs to no project. */
export function blocksGlobalTarget(c: McpCallCeiling, target: GradeTarget): boolean {
  return target.global === true && readsCodexAxis(c) && c.codex.sandboxPolicy !== 'danger-full-access';
}

/** Narrowing or equal, decided only by the existing functions. */
function changeNarrows(change: GradeChange | undefined): boolean {
  if (!change) return false;
  if (change.kind === 'permission-mode') return !permissionModeWidens(change.current, change.next);
  if (change.kind === 'codex-policy') {
    const clamped = clampCodexPolicy(change.next, change.current);
    return clamped.approvalPolicy === change.next.approvalPolicy && clamped.sandboxPolicy === change.next.sandboxPolicy;
  }
  return false;
}

function confirmMatches(given: unknown, expected: string | string[] | undefined): boolean {
  if (expected === undefined) return false;
  if (typeof expected === 'string') return given === expected;
  if (!Array.isArray(given) || !given.every((v) => typeof v === 'string')) return false;
  const want = new Set(expected);
  const got = new Set(given as string[]);
  return want.size === got.size && [...want].every((v) => got.has(v));
}

function judgeR5(input: GradeJudgeInput): GradeVerdict {
  const { caller, target } = input;
  if (!confirmMatches(input.confirm, target.confirm)) {
    return reject('confirm-mismatch', GRADE_REFUSALS.confirmMismatch(target.confirm));
  }
  if (caller && target.sessionIds?.includes(caller.sessionId)) {
    return reject('self-target', GRADE_REFUSALS.selfSession());
  }
  if (target.projectPaths && target.projectPaths.length > 0) {
    const own = caller?.projectPath;
    if (!own) return reject('self-target', GRADE_REFUSALS.selfProjectUnknown());
    if (target.projectPaths.some((p) => isWithin(p, own) || isWithin(own, p))) {
      return reject('self-target', GRADE_REFUSALS.selfProject());
    }
  }
  return ALLOW;
}

/** Judge one call of a graded tool. */
export function judgeGrade(input: GradeJudgeInput): GradeVerdict {
  if (input.grade === 'R1') return ALLOW;

  const common = judgeCommon(input);
  if (!common.ok) return common;

  const bypass = isBypassCeiling(input.ceiling);
  if (input.grade === 'R3' && !changeNarrows(input.target.change) && !bypass) {
    return reject('needs-bypass', GRADE_REFUSALS.needsBypass(input.screenHint));
  }
  if (input.grade === 'R4' && !bypass) {
    return reject('needs-bypass', GRADE_REFUSALS.needsBypass(input.screenHint));
  }
  if (input.grade === 'R5') {
    const r5 = judgeR5(input);
    if (!r5.ok) return r5;
  }
  if (input.worktreeDestructive) {
    const a = input.activity;
    if (!a || a.otherTurns > 0 || a.runnerRuns > 0) return reject('in-progress', GRADE_REFUSALS.inProgress(a));
  }
  if (input.alsoRequireBypass && !bypass) {
    return reject('needs-bypass', GRADE_REFUSALS.needsBypass(input.screenHint));
  }
  return ALLOW;
}
