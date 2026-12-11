import { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { sessionExpiryLevel } from '@hammoc/shared';
import { formatDateTime } from '../utils/formatters';

interface SessionExpiryBannerProps {
  /**
   * 구독 세션의 절대 만료 시각 (epoch ms) — CLI 상태 폴에서 그대로 전달받는다.
   * 자체 fetch 를 하지 않는 이유: 상태 조회에는 CLI 버전 확인이 포함돼 저렴하지 않으므로,
   * 이미 페이지가 갖고 있는 값을 재사용한다.
   */
  sessionExpiresAt?: number | null;
  /**
   * 현재 액세스 토큰의 만료 시각 (epoch ms) — 만료 단계에서 남은 유예의 끝을 알리는 데 쓴다.
   */
  accessTokenExpiresAt?: number | null;
}

/** How often an open screen re-reads the clock — the stage, hours left and grace end follow it. */
const CLOCK_TICK_MS = 60_000;

/** 닫은 배너를 기억하는 곳: 탭을 닫거나 새로 들어오면 경고는 다시 나타난다. */
const DISMISS_KEY = 'hammoc.sessionExpiryDismissed';

function readDismissed(): string | null {
  try {
    return sessionStorage.getItem(DISMISS_KEY);
  } catch {
    return null;
  }
}

/**
 * 구독 세션이 절대 기한에 부딪히기 **전에** 알리는 배너.
 *
 * 액세스 토큰은 몇 시간마다 조용히 갱신되므로 기한이 다가와도 화면에 아무 변화가 없다. 그러다
 * 기한을 넘는 첫 턴이 인증 오류로 죽고, 복구는 재로그인뿐이다 — 즉 예고 없는 매복이다. 이
 * 배너는 그 매복을 예정된 재로그인으로 바꾼다: 3일 전에는 안내, 12시간 안이면 지금 조치를
 * 요구한다. 가용성 배너(자격증명 존재 여부)와는 다른 축이라 별도 컴포넌트로 둔다.
 *
 * 기한이 이미 지났더라도 마지막으로 받아둔 액세스 토큰이 살아 있는 동안에는 대화가 그대로
 * 되기 때문에, 그 구간에서는 "만료됐다"가 아니라 **유예가 끝나는 시각**을 알린다. 그러지
 * 않으면 지금 멀쩡히 쓰는 중인 사용자에게 배너가 오탐으로 읽히고, 그 다음부터는 진짜 경고도
 * 무시된다.
 *
 * 닫기는 이 경고가 화면을 영구히 가리지 않게 하되, 기한 값이나 단계가 바뀌면 다시 나타난다 —
 * 한 번 닫았다는 이유로 더 급해진 상황을 숨기면 애초에 막으려던 매복이 그대로 돌아온다.
 */
export function SessionExpiryBanner({ sessionExpiresAt, accessTokenExpiresAt }: SessionExpiryBannerProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const [dismissedToken, setDismissedToken] = useState(readDismissed);
  // Everything below is computed from the clock at render time, and the parent re-renders only
  // when the CLI status is re-read (first load, focus, a server push). A screen left open past a
  // boundary — 3 days → 12 hours → expired, the grace ending — kept the stale stage; re-render
  // on a clock tick instead.
  const [, setClockTick] = useState(0);
  useEffect(() => {
    if (sessionExpiresAt == null) return;
    const timer = setInterval(() => setClockTick((n) => n + 1), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, [sessionExpiresAt]);

  const level = sessionExpiryLevel(sessionExpiresAt);
  if (level === 'none' || sessionExpiresAt == null) return null;

  const when = formatDateTime(sessionExpiresAt);
  // Round up so "in 0 hours" never appears while the session is still alive.
  const hours = Math.max(1, Math.round((sessionExpiresAt - Date.now()) / (60 * 60 * 1000)));
  const urgent = level !== 'soon';
  // 기한은 지났지만 손에 든 액세스 토큰이 아직 살아 있는 구간 — 대화는 그때까지 정상이다.
  const graceUntil =
    level === 'expired' && typeof accessTokenExpiresAt === 'number' && accessTokenExpiresAt > Date.now()
      ? formatDateTime(accessTokenExpiresAt)
      : null;

  // 닫힘은 "이 기한의 이 경고"에만 적용된다: 단계가 악화되거나 재로그인으로 기한이 바뀌면
  // 토큰이 달라져 배너가 다시 선다. 유예 여부까지 넣는 이유는 `expired`가 마지막 단계여서
  // 그 안에서 벌어지는 마지막 전환 — 유예가 끝나 대화가 실제로 죽기 시작하는 순간 — 을
  // 단계만으로는 구분할 수 없기 때문이다. 유예 중에 닫았다는 이유로 그 순간을 놓치면
  // 배너가 막으려던 매복이 그대로 돌아온다.
  const dismissToken = `${sessionExpiresAt}:${level}:${graceUntil ?? 'none'}`;
  if (dismissedToken === dismissToken) return null;

  const message =
    level === 'expired'
      ? graceUntil
        ? t('sessionExpiry.expiredGrace', { until: graceUntil })
        : t('sessionExpiry.expired')
      : level === 'imminent'
        ? t('sessionExpiry.imminent', { when, hours })
        : t('sessionExpiry.soon', { when });

  const handleDismiss = () => {
    try {
      sessionStorage.setItem(DISMISS_KEY, dismissToken);
    } catch {
      // 저장에 실패해도 이번 화면에서는 닫힌 상태를 유지한다.
    }
    setDismissedToken(dismissToken);
  };

  return (
    <div
      role="alert"
      data-testid="session-expiry-banner"
      data-level={level}
      className={`content-container banner-full-mobile w-full ${
        urgent
          ? 'bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-200 border-b border-red-300 dark:border-red-700'
          : 'bg-yellow-100 dark:bg-yellow-900/40 text-yellow-800 dark:text-yellow-200 border-b border-yellow-300 dark:border-yellow-700'
      }`}
    >
      <div className="flex items-center gap-2 px-4 py-2 text-sm font-medium">
        <AlertTriangle className="w-4 h-4 flex-shrink-0" />
        <span className="flex-1">{message}</span>
        {/* The state asks the account page to open its login flow on arrival: landing there
            alone shows a signed-in account card, and the user is left to find the action. */}
        <button
          type="button"
          onClick={() => navigate('/settings/account/claude', { state: { relogin: true } })}
          data-testid="session-expiry-relogin"
          className={`flex-shrink-0 rounded px-2 py-0.5 text-xs font-semibold underline underline-offset-2 ${
            urgent ? 'hover:bg-red-200 dark:hover:bg-red-800/60' : 'hover:bg-yellow-200 dark:hover:bg-yellow-800/60'
          }`}
        >
          {t('sessionExpiry.action')}
        </button>
        <button
          type="button"
          onClick={handleDismiss}
          data-testid="session-expiry-dismiss"
          aria-label={t('sessionExpiry.dismiss')}
          title={t('sessionExpiry.dismiss')}
          className={`flex-shrink-0 rounded p-1 ${
            urgent ? 'hover:bg-red-200 dark:hover:bg-red-800/60' : 'hover:bg-yellow-200 dark:hover:bg-yellow-800/60'
          }`}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
