/**
 * Story 61.8: one conversation's usage-limit auto-resume judgment as the limit card shows it —
 * the answer `GET /api/prompt-schedules/auto-resume-decision` sends and
 * `hammoc_schedule_auto_resume_status` returns, computed in one place (hard constraint 4).
 *
 * Judgments are MEMORY-ONLY, but the answer is checked against the ledger — the limit card
 * itself survives re-entry and a restart (lastTurnErrorStore), so its strip must say what the
 * ledger says: a booked judgment whose reservation left the active ledger (cancelled / fired)
 * answers `null`, and with no judgment in memory (a restart) the session's active
 * limit-auto-resume reservation answers as `scheduled`.
 *
 * Its own module (not the schedule or limit service) so the route's tests, which replace both
 * services wholesale, still drive this code through their fakes.
 */

import type { LimitAutoResumeDecisionView } from '@hammoc/shared';
import { promptScheduleService } from './promptScheduleService.js';
import { limitAutoResumeService } from './limitAutoResumeService.js';

export async function autoResumeDecisionFor(sessionId: string | undefined): Promise<LimitAutoResumeDecisionView | null> {
  let decision = sessionId ? limitAutoResumeService.getLastDecision('session', sessionId) : undefined;
  const booked = decision?.outcome === 'scheduled' || decision?.outcome === 'already-scheduled';
  if (sessionId && (booked || !decision)) {
    const { entries } = await promptScheduleService.list();
    if (booked) {
      if (!entries.some((e) => e.id === decision!.entryId)) decision = undefined;
    } else {
      const entry = entries.find(
        (e) => e.origin === 'limit-auto-resume' && e.target.kind === 'session' && e.target.sessionId === sessionId,
      );
      if (entry) decision = { outcome: 'scheduled', fireAt: entry.nextFireAt, entryId: entry.id };
    }
  }
  return decision
    ? {
        outcome: decision.outcome,
        ...(decision.fireAt !== undefined ? { fireAt: decision.fireAt } : {}),
        ...(decision.entryId !== undefined ? { entryId: decision.entryId } : {}),
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        ...(decision.refusal !== undefined ? { refusal: decision.refusal } : {}),
      }
    : null;
}
