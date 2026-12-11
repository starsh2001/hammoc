import { useTranslation } from 'react-i18next';
import { useState, useEffect } from 'react';
import { useChatStore } from '../stores/chatStore';
import { resolveBackgroundStaleNoticeMinutes } from '@hammoc/shared';
import { usePreferencesStore } from '../stores/preferencesStore';

const DEFAULT_STOP_DELAY_MS = 60_000;

export function BackgroundWaitNotice() {
  const { t } = useTranslation('chat');
  const waiting = useChatStore((s) => s.backgroundWaiting);
  const since = useChatStore((s) => s.backgroundWaitingSince);
  const lastActivity = useChatStore((s) => s.backgroundLastActivityTs);
  const pendingCount = useChatStore((s) => s.backgroundPendingCount);
  const isStreaming = useChatStore((s) => s.isStreaming);
  const abortResponse = useChatStore((s) => s.abortResponse);
  const stopDelayMs = usePreferencesStore((s) => s.preferences.backgroundStopDelayMs) ?? DEFAULT_STOP_DELAY_MS;
  const staleMinutesPref = usePreferencesStore((s) => s.preferences.backgroundStaleNoticeMinutes);
  // The same resolver the server's "may be stuck" verdict and the settings select read.
  const staleThresholdMs = resolveBackgroundStaleNoticeMinutes(staleMinutesPref) * 60_000;

  const [elapsed, setElapsed] = useState(0);
  const [staleMs, setStaleMs] = useState(0);
  const [showStop, setShowStop] = useState(stopDelayMs === 0);

  useEffect(() => {
    if (!waiting || !since) {
      setElapsed(0);
      setStaleMs(0);
      setShowStop(stopDelayMs === 0);
      return;
    }
    const tick = () => {
      const now = Date.now();
      const elapsed = now - since;
      setElapsed(Math.floor(elapsed / 1000));
      // Stale meter: time since the last server-observed sign of background
      // life (the server re-emits the waiting state on stream activity). Falls
      // back to the wait start for pre-upgrade replays without an anchor.
      setStaleMs(now - (lastActivity ?? since));
      if (stopDelayMs === 0 || elapsed >= stopDelayMs) {
        setShowStop(true);
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [waiting, since, lastActivity, stopDelayMs]);

  if (!waiting || !isStreaming) return null;

  const minutes = Math.floor(elapsed / 60);
  const seconds = elapsed % 60;
  const timeStr = `${minutes}:${seconds.toString().padStart(2, '0')}`;
  const isStale = staleMs >= staleThresholdMs;
  const staleMinutes = Math.floor(staleMs / 60_000);

  // Stale escalation: no sign of life past the threshold — the task may be
  // stuck. Shift to alert styling, explain, and always offer the stop action
  // (the server watchdog will end the turn on its own later; this is the
  // faster manual resolution).
  const tone = isStale
    ? 'border-red-300 bg-red-50 text-red-700 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-300'
    : 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-300';
  const buttonTone = isStale
    ? 'border-red-400 text-red-800 hover:bg-red-100 focus:ring-red-500 dark:border-red-500/50 dark:text-red-200 dark:hover:bg-red-500/20'
    : 'border-amber-400 text-amber-800 hover:bg-amber-100 focus:ring-amber-500 dark:border-amber-500/50 dark:text-amber-200 dark:hover:bg-amber-500/20';

  return (
    <div className="flex justify-start" role="status" aria-live="polite">
      <div className={`flex items-center gap-2 max-w-[80%] rounded-lg border px-3 py-2 text-sm ${tone}`}>
        <span>
          {isStale
            ? t('streaming.backgroundStale', { minutes: staleMinutes, count: pendingCount })
            : t('streaming.backgroundWaiting', { time: timeStr, count: pendingCount })}
        </span>
        {(showStop || isStale) && (
          <button
            type="button"
            onClick={() => abortResponse()}
            className={`shrink-0 rounded-md border px-2 py-0.5 text-xs font-medium focus:outline-none focus:ring-2 ${buttonTone}`}
          >
            {t('streaming.backgroundStop')}
          </button>
        )}
      </div>
    </div>
  );
}
