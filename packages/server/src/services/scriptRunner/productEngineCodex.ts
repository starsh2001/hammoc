/**
 * Codex branch of the product engine adapter (Story 55.3 — SM Decision 2).
 *
 * NOT a second adapter class: ProductScriptEngine stays the one engine the
 * hub binds per instance, and its send/judge branch on the per-session engine
 * axis (EngineSendArgs.engine). This sibling module holds the codex-specific
 * DECISIONS — payload shapes, the policy pass-through, the availability gate,
 * rollout judgment/harvest — with zero imports of the live drive machinery
 * (websocket.js, chat engines), so the vitest suite can pin the junction
 * shapes while productEngine.ts (harness-only) does the actual driving.
 *
 * Everything here CONSUMES existing paths (hard constraint of the story):
 *  - spawn payload = the 44.2/44.3 spawnSessionTurn codex contract;
 *  - resume options = the queue runner's codex buildChatOptions discipline
 *    (universal core + the 44.3 defaults chain, Claude vocabulary omitted);
 *  - judgment = judgeFromCodexRollout (52.5) — by the turn id the resume leg
 *    records at turn start (ISSUE-161), else content+occurrence mode;
 *  - `codexTranscriptJudge.ts` / `codexHistoryParser.ts` are consumed, not
 *    modified.
 */
import type { ChatOptions, CodexStatusResponse } from '@hammoc/shared';
import { isCodexInstallActive } from '@hammoc/shared';
import { parseCodexRollout } from '../codexHistoryParser.js';
import type { EffectiveCodexDefaults } from '../projectService.js';
import { countCodexPromptOccurrences, judgeCodexRolloutTurn, judgeFromCodexRollout } from './codexTranscriptJudge.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './errors.js';
import type { RecoveryJudgment } from './types.js';

/**
 * Codex policy axes (2026-10 owner decision, revising SM Decision 4): runner
 * turns follow the 44.3 defaults chain AS RESOLVED — approval and sandbox
 * included, exactly what a new chat session would start with. The old forced
 * `approvalPolicy: 'never'` rested on "nothing answers an approval on a
 * runner-owned session", which the 2026-10 unattended-mode change retired
 * (parked approvals register with the ownership ledger); the product engine
 * wires the same approval path for codex turns.
 *
 * Spawn payload for a NEW codex session (44.2 path): provider-routed
 * spawnSessionTurn with the resolved defaults chain riding `codexDefaults`.
 * The caller adds `permissionMode` (required by the entry point's type;
 * Claude vocabulary — the codex spawn path drops it by design).
 */
export function buildCodexSpawnRequest(args: {
  prompt: string;
  workingDirectory: string;
  projectSlug: string;
  defaults: EffectiveCodexDefaults;
}): {
  prompt: string;
  workingDirectory: string;
  projectSlug: string;
  provider: 'codex';
  codexDefaults: EffectiveCodexDefaults;
} {
  return {
    prompt: args.prompt,
    workingDirectory: args.workingDirectory,
    projectSlug: args.projectSlug,
    provider: 'codex',
    codexDefaults: args.defaults,
  };
}

/**
 * The Codex policies a run level stands for (BS-44): `auto` = Auto × Write —
 * Codex's auto-review judges escalations and side-effect Hammoc tools, writes
 * stay inside the workspace; `bypassPermissions` = Never × Full — nothing is
 * asked, the sandbox is lifted. Either way the run never waits on a person: an
 * approval that still reaches Hammoc is refused at once (`denyApprovals`).
 * Model, effort and speed still come from the project's chain. Absent level =
 * the chain as resolved (a pre-run-level instance).
 */
export function codexDefaultsForRunLevel(
  defaults: EffectiveCodexDefaults,
  runLevel: string | undefined,
): EffectiveCodexDefaults {
  if (runLevel === undefined) return defaults;
  return runLevel === 'bypassPermissions'
    ? { ...defaults, approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' }
    : { ...defaults, approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' };
}

/**
 * Resume-turn ChatOptions for an EXISTING codex session — the queue codex
 * segment's discipline: universal core (resume/abort) + the 44.3 chain
 * (model/effort only when resolved; policy axes always) + the session's
 * Hammoc MCP binding when one was issued (the engine re-sends it on every
 * thread binding). Claude-only fields (permissionMode vocabulary, promptUuid
 * planting, Claude model/effort) are OMITTED, not silently ignored.
 */
export function buildCodexResumeOptions(args: {
  sessionId: string;
  abortController: AbortController;
  defaults: EffectiveCodexDefaults;
  hammocMcp?: ChatOptions['hammocMcp'];
}): ChatOptions {
  const { defaults } = args;
  return {
    resume: args.sessionId,
    abortController: args.abortController,
    ...(defaults.model ? { model: defaults.model } : {}),
    ...(defaults.effort ? { codexEffort: defaults.effort } : {}),
    ...(defaults.serviceTier ? { codexServiceTier: defaults.serviceTier } : {}),
    codexApprovalPolicy: defaults.approvalPolicy,
    codexSandboxPolicy: defaults.sandboxPolicy,
    ...(args.hammocMcp ? { hammocMcp: args.hammocMcp } : {}),
  };
}

/**
 * Availability gate (SM Decision 5 — the queue ensureSegmentEngine
 * precedent's two checks) before an instance's first codex turn. Failure is a
 * defined engine error carrying the reason and where to fix it (runner errors
 * are English by convention — no i18n surface); the ⓐ-2 model applies:
 * caught = the script continues, uncaught = error-pause. Story BS-41: only the
 * Hammoc-managed copy runs, so a copy still downloading is "preparing", not
 * "missing".
 */
export function assertCodexAvailability(status: CodexStatusResponse): void {
  if (!status.cliInstalled) {
    throw new ScriptRunnerError(
      SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
      isCodexInstallActive(status.install)
        ? 'codex engine unavailable: Codex is being prepared (downloading the Hammoc-managed version) — retry in a moment'
        : `codex engine unavailable: Codex is not installed (install it from Settings > Account > Codex)${status.error ? ` — probe error: ${status.error}` : ''}`,
    );
  }
  if (!status.authenticated) {
    throw new ScriptRunnerError(
      SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
      'codex engine unavailable: Codex is not signed in (sign in from Settings > Account > Codex)',
    );
  }
}

/**
 * Recovery judgment for a codex session: by the recorded turn id when the
 * attempt has one (ISSUE-161 — the resume leg records it at turn start),
 * else content+occurrence mode (SM Decision 3 — spawn turns and checkpoints
 * from before the record existed), the CLI-class UUID-absent mode 52.5
 * promoted to first class. A rollout that cannot be LOCATED is the absent-transcript case: the
 * turn provably left no record → grounded ① (mirrors judgeFromCodexRollout's
 * own absent-file rule; getCodexRolloutPath re-globs the canonical store
 * before giving up AND throws when the store itself could not be read —
 * RU-14 14th-pass #7 — so a null here really is proven absence, never a
 * transient read failure folded into "no evidence").
 */
export async function judgeCodexSession(args: {
  rolloutPath: string | null;
  sessionId: string;
  prompt: string;
  occurrence: number;
  /** The recorded turn id (ISSUE-161) — matched before content. */
  turnId?: string;
  /** The ② continue-recovery nudge text(s) (RU-14 14th-pass #5 — the Claude
   * judge's #24 rule): a completed nudge turn right after the interrupted
   * one is harvested instead of re-nudged. */
  continuationPrompt?: string | readonly string[];
}): Promise<RecoveryJudgment> {
  if (!args.rolloutPath) {
    return {
      verdict: 'not-delivered',
      evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0, detail: 'codex rollout not locatable' },
    };
  }
  return judgeFromCodexRollout({
    rolloutPath: args.rolloutPath,
    sessionId: args.sessionId,
    prompt: args.prompt,
    occurrence: args.occurrence,
    ...(args.continuationPrompt !== undefined ? { continuationPrompt: args.continuationPrompt } : {}),
    ...(args.turnId !== undefined ? { turnId: args.turnId } : {}),
  });
}

/** Same-text user records a codex session holds before a send (RU-14.1 v2
 * #1) — counted by the judge's content rule. A rollout that cannot be
 * located holds none (judgeCodexSession's absent-transcript rule). */
export async function codexPromptOccurrences(rolloutPath: string | null, sessionId: string, prompt: string): Promise<number> {
  return rolloutPath ? countCodexPromptOccurrences(rolloutPath, sessionId, prompt) : 0;
}

/**
 * Harvest the LATEST completed answer to `prompt` from a codex rollout — the
 * response-recovery fallback when the resume stream yielded no chunks, and
 * the primary recovery for the detached spawn turn (the Claude paths'
 * harvestLatestTurn analogue). Rides the 52.5 judge so "completed" keeps the
 * measured task_complete evidence bar: returns the answer text when the last
 * occurrence's turn completed, null otherwise (caller retries/fails).
 *
 * RU-14.3 v2 #5: one Hammoc turn can span several Codex turns — an async
 * question (`codexAsyncQuestions`) ends its Codex turn, and the person's
 * answer starts the next one inside the same Hammoc turn. Both callers
 * harvest while the runner still HOLDS the session (ISSUE-161 — no queued
 * turn of anyone else can run before the release), so every user message
 * after the prompt continued THIS turn: its answer is the last of them, not
 * the first turn's question.
 *
 * SR-B v2 #26 (ISSUE-174): a turn whose task_complete carries an error (usage
 * limit, overload, a refused request) is no answer — `apiError` holds the
 * engine's notice and the caller fails now with it (the Claude harvest's
 * `apiError`, engine parity) instead of polling or taking interim progress.
 */
export async function harvestLatestCodexTurn(
  rolloutPath: string,
  sessionId: string,
  prompt: string,
): Promise<{ ok: true; response: string } | { ok: false; apiError?: string }> {
  let occurrence: number;
  let lastFollowUp: { text: string; occurrence: number } | undefined;
  try {
    const messages = await parseCodexRollout(rolloutPath, sessionId);
    const users = messages.filter((m) => m.type === 'user');
    occurrence = users.filter((m) => m.content === prompt).length;
    const promptIdx = users.map((m) => m.content).lastIndexOf(prompt);
    const last = users[users.length - 1];
    if (promptIdx >= 0 && promptIdx < users.length - 1) {
      lastFollowUp = { text: last.content, occurrence: users.filter((m) => m.content === last.content).length };
    }
  } catch {
    return { ok: false };
  }
  if (occurrence === 0) return { ok: false };
  try {
    const { judgment, turnError } = await judgeCodexRolloutTurn(
      lastFollowUp
        ? { rolloutPath, sessionId, prompt: lastFollowUp.text, occurrence: lastFollowUp.occurrence }
        : { rolloutPath, sessionId, prompt, occurrence },
    );
    if (judgment.verdict === 'completed') return { ok: true, response: judgment.response };
    return turnError !== undefined ? { ok: false, apiError: turnError } : { ok: false };
  } catch {
    // Judgment-impossible (unreadable/legacy rollout) — no harvest, the
    // caller's own failure path reports it.
    return { ok: false };
  }
}
