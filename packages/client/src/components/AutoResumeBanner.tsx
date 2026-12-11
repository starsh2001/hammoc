/**
 * AutoResumeBanner (Story 50.4, Epic 50) — the limit error card's auto-resume strip.
 *
 * Mounted INSIDE the `error_api_rate_limit` card (both the streaming segment and the
 * persisted post-turn copy — the same turn's card in two lifetimes). On mount it asks
 * the server for the last auto-resume judgment (session-keyed since 55.5 — the
 * queue-key fallback retired with the queue system) and renders one of three shapes:
 *
 *   scheduled / already-scheduled → "auto-resume at {time}" + a cancel button
 *   skipped-*                     → "no reservation was made" notice (hard constraint 3's
 *                                   visible half: an unresolved reset NEVER guesses, and
 *                                   the card says so instead of staying silent)
 *   disabled / not-eligible / null → NOTHING — the OFF-state card must be byte-identical
 *                                   to pre-Epic-50 rendering (Compatibility "OFF 무해성")
 *
 * Freshness guard (Task 3.3): a scheduled decision renders ONLY while its fireAt is
 * still in the future — one comparison. A live card always passes (fireAt = reset +
 * margin, structurally future at decision time); a stale re-render after the entry
 * already fired stays bannerless, while a still-pending reservation keeps its cancel
 * button across refreshes/re-renders (hard constraint 2's persistence).
 */

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import { AlarmClock, Loader2 } from 'lucide-react';
import type { LimitAutoResumeDecisionView } from '@hammoc/shared';
import { promptSchedulesApi } from '../services/api/promptSchedulesApi';
import { ApiError } from '../services/api/client';

/** Cancel refusals that mean the reservation is already gone (the cancel route's 404 / 409 codes). */
const ALREADY_INACTIVE_CODES = new Set(['SCHEDULE_NOT_FOUND', 'SCHEDULE_NOT_ACTIVE']);

/**
 * One delayed re-query when the first look finds nothing (SM Decision 6): the 50.3
 * trigger is fire-and-forget from the turn-death sites, so the card can render
 * BEFORE the decision is recorded. A polling loop would violate hard constraint 4's
 * spirit (no new periodic queries) — so it is exactly one retry, and a second null
 * settles as "no banner" (the safe direction: a real reservation is still visible
 * and cancellable in the schedule panel).
 */
const RETRY_DELAY_MS = 4_000;

export function AutoResumeBanner() {
  const { t, i18n } = useTranslation('chat');
  const { projectSlug, sessionId } = useParams<{ projectSlug?: string; sessionId?: string }>();

  const [decision, setDecision] = useState<LimitAutoResumeDecisionView | null>(null);
  const [serverTimezone, setServerTimezone] = useState<string | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!projectSlug && !sessionId) return;
    let stale = false;
    const query = async (attempt: number): Promise<void> => {
      try {
        const res = await promptSchedulesApi.autoResumeDecision({
          ...(sessionId ? { sessionId } : {}),
          ...(projectSlug ? { projectSlug } : {}),
        });
        if (stale) return;
        if (res.decision) {
          setDecision(res.decision);
          setServerTimezone(res.serverTimezone);
        } else if (attempt === 0) {
          retryTimerRef.current = setTimeout(() => void query(1), RETRY_DELAY_MS);
        }
      } catch {
        // A failed lookup renders nothing — same safe direction as a null decision.
      }
    };
    void query(0);
    return () => {
      stale = true;
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, [projectSlug, sessionId]);

  if (!decision) return null;

  const isScheduled =
    (decision.outcome === 'scheduled' || decision.outcome === 'already-scheduled') &&
    decision.fireAt !== undefined &&
    // Task 3.3's one-line freshness judgment: a past fireAt is a stale record, not a
    // live reservation — no banner (the panel remains the source of truth).
    decision.fireAt > Date.now();
  const isSkipped =
    decision.outcome === 'skipped-unresolved' ||
    decision.outcome === 'skipped-create-refused' ||
    decision.outcome === 'skipped-retry-cap';
  // disabled / not-eligible-codex → the card stays exactly as it was before Epic 50.
  if (!isScheduled && !isSkipped) return null;

  if (isSkipped) {
    return (
      <div
        className="mt-3 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-2.5"
        data-testid="auto-resume-banner-skipped"
      >
        <p className="text-xs text-amber-800 dark:text-amber-300">
          {decision.outcome === 'skipped-unresolved'
            ? t('autoResume.skippedUnresolved')
            : decision.outcome === 'skipped-retry-cap'
              ? t('autoResume.skippedRetryCap')
              : // RU-13.3 v2 #38: the refusal kind in the reader's language — the decision's
                // `reason` is the server's English diagnostic, not a sentence for a person.
                decision.refusal
                ? t('autoResume.skippedRefused', { reason: t(`autoResume.refusal.${decision.refusal}`) })
                : t('autoResume.skippedRefusedNoReason')}
        </p>
      </div>
    );
  }

  const fireAtLabel = (() => {
    try {
      return new Intl.DateTimeFormat(i18n.language, {
        ...(serverTimezone ? { timeZone: serverTimezone } : {}),
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(decision.fireAt);
    } catch {
      return new Date(decision.fireAt!).toLocaleString(i18n.language);
    }
  })();

  return (
    <div
      className="mt-3 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-2.5
                 flex flex-col sm:flex-row sm:items-center gap-2"
      data-testid="auto-resume-banner"
    >
      <div className="flex items-start gap-2 min-w-0 flex-1">
        <AlarmClock className="w-4 h-4 mt-0.5 flex-shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        <p className="text-xs text-amber-800 dark:text-amber-300">
          {cancelled ? (
            <span data-testid="auto-resume-banner-cancelled">{t('autoResume.cancelled')}</span>
          ) : (
            <>
              <span>{t('autoResume.scheduled', { time: fireAtLabel })} </span>
              {/* AC4: fire times are server-local; say so where the time is shown. */}
              {serverTimezone && (
                <span className="text-amber-600/80 dark:text-amber-400/80">
                  {t('autoResume.timezoneNote', { timezone: serverTimezone })}
                </span>
              )}
              {cancelError !== null && (
                <span className="block mt-1 text-red-700 dark:text-red-400" role="alert" data-testid="auto-resume-banner-cancel-error">
                  {t('autoResume.cancelFailed', { message: cancelError })}
                </span>
              )}
            </>
          )}
        </p>
      </div>
      {!cancelled && decision.entryId && (
        <button
          type="button"
          disabled={cancelling}
          onClick={() => {
            setCancelling(true);
            setCancelError(null);
            promptSchedulesApi
              .cancel(decision.entryId!)
              .then(() => setCancelled(true))
              .catch((err: unknown) => {
                // not-found/not-active = the reservation already left the active state —
                // nothing will fire, so "cancelled" matches the ledger's truth. Any other
                // failure (offline, a 500, the project moving) left it booked: say so and
                // keep the button (RU-13.3 v2 #4 — it used to read "cancelled" too, and the
                // conversation resumed at the reset time behind the person's back).
                if (err instanceof ApiError && ALREADY_INACTIVE_CODES.has(err.code)) setCancelled(true);
                else setCancelError(err instanceof Error ? err.message : String(err));
              })
              .finally(() => setCancelling(false));
          }}
          data-testid="auto-resume-banner-cancel"
          className="self-start sm:self-center px-2.5 py-1 text-xs rounded-lg border border-amber-300 dark:border-amber-700
                     text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/40
                     flex items-center gap-1 disabled:opacity-50"
        >
          {cancelling && <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />}
          <span>{t('autoResume.cancel')}</span>
        </button>
      )}
    </div>
  );
}
