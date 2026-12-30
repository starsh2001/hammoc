/**
 * EngineNoticeLine - one short status line for an engine notice (API retry,
 * refusal fallback, Codex auto-review verdict, model switch), with the engine's
 * own wording folded into a details box.
 * Shared by the live stream and the reloaded history so both read the same.
 * The engine fallback's "moved to" line (SR-D v2 #5) is history only: it links
 * to the other engine's conversation the message went to.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router-dom';
import { ArrowRightLeft, ChevronDown, ChevronRight, RefreshCw, ShieldAlert, ShieldCheck, ShieldX, Shuffle } from 'lucide-react';
import type { EngineNotice } from '@hammoc/shared';
import { formatModelId } from './ModelSelector';

const modelLabel = (model?: string) => (model ? formatModelId(model) : '?');

/**
 * The switched-to model as the model selector names it, "(1M)" when it runs at 1M (RU-01.1.2 v2 #15) —
 * as the server judged for the session's engine, never from the id alone (verify13 신규-B).
 */
const switchedModelLabel = (notice: Extract<EngineNotice, { kind: 'model_switch' }>) =>
  `${modelLabel(notice.model)}${notice.oneM ? ' (1M)' : ''}`;

/** Engine names are proper nouns — the same in every language. */
const engineLabel = (provider: 'claude' | 'codex') => (provider === 'codex' ? 'Codex' : 'Claude');

/**
 * SR-D v2 #5: this conversation's failed message went to a new conversation on the
 * other engine. Seen by every screen that opens the conversation — not only the one
 * that followed the message there — so the message is not sent here a second time.
 */
function HandoffNoticeLine({ notice }: { notice: Extract<EngineNotice, { kind: 'engine_handoff' }> }) {
  const { t } = useTranslation('chat');
  const { projectSlug } = useParams<{ projectSlug: string }>();
  return (
    <div className="flex justify-center px-4" data-testid="engine-notice">
      <div className="min-w-0 max-w-[90%] text-xs text-amber-700 dark:text-amber-400 flex items-center gap-1.5 flex-wrap">
        <ArrowRightLeft className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">{t('engineNotice.handoff', { to: engineLabel(notice.toProvider) })}</span>
        {projectSlug && (
          <Link
            to={`/project/${projectSlug}/session/${encodeURIComponent(notice.toSessionId)}`}
            className="font-medium underline hover:no-underline"
            data-testid="engine-handoff-open"
          >
            {t('engineNotice.handoffOpen')}
          </Link>
        )}
      </div>
    </div>
  );
}

export function EngineNoticeLine({ notice }: { notice: EngineNotice }) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  if (notice.kind === 'engine_handoff') return <HandoffNoticeLine notice={notice} />;

  const level = (value?: string) => t(`engineNotice.autoReviewLevel.${value}`, { defaultValue: value ?? '?' });
  const summary = notice.kind === 'api_retry'
    ? t('engineNotice.apiRetry', { attempt: notice.attempt, max: notice.maxRetries })
    : notice.kind === 'model_fallback'
      ? t('engineNotice.modelFallback', { from: modelLabel(notice.fromModel), to: modelLabel(notice.toModel) })
      : notice.kind === 'auto_review'
        ? t(notice.riskLevel || notice.userAuthorization ? 'engineNotice.autoReviewRated' : 'engineNotice.autoReview', {
          status: t(`engineNotice.autoReviewStatus.${notice.status}`, { defaultValue: notice.status }),
          risk: level(notice.riskLevel),
          auth: level(notice.userAuthorization),
          target: notice.target,
        })
        : notice.kind === 'model_switch'
          ? t('engineNotice.modelSwitch', { model: switchedModelLabel(notice) })
          : notice.kind === 'answer_withheld'
            ? t(notice.mode === 'hide'
              ? 'engineNotice.answerHidden'
              : notice.reason === 'cyber' ? 'engineNotice.answerBlockedCyber' : 'engineNotice.answerBlocked')
            : t('engineNotice.modelRefusal', { model: modelLabel(notice.model) });
  const details = notice.kind === 'api_retry'
    ? notice.errors.map((e, i) => `${i + 1}. ${e}`).join('\n')
    : notice.kind === 'auto_review'
      ? notice.rationale?.trim()
      : notice.kind === 'model_switch' || notice.kind === 'answer_withheld'
        ? undefined
        : notice.message?.trim();
  // An approved review is routine (retry gray); any other verdict kept the action from running.
  // A model switch is the person's own choice — routine too.
  const quiet = notice.kind === 'api_retry' || notice.kind === 'model_switch'
    || (notice.kind === 'auto_review' && notice.status === 'approved');
  const Icon = notice.kind === 'api_retry'
    ? RefreshCw
    : notice.kind === 'model_switch'
      ? Shuffle
      : notice.kind === 'auto_review'
        ? (quiet ? ShieldCheck : ShieldX)
        : ShieldAlert;
  const tone = quiet
    ? 'text-gray-500 dark:text-gray-400'
    : 'text-amber-700 dark:text-amber-400';

  return (
    <div className="flex justify-center px-4" data-testid="engine-notice">
      <div className={`min-w-0 max-w-[90%] text-xs ${tone}`}>
        {details ? (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="flex items-center gap-1.5 max-w-full hover:underline"
            aria-expanded={open}
            title={t('engineNotice.details')}
          >
            <Icon className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words text-left">{summary}</span>
            {open
              ? <ChevronDown className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
              : <ChevronRight className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />}
          </button>
        ) : (
          <div className="flex items-center gap-1.5">
            <Icon className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{summary}</span>
          </div>
        )}
        {open && details && (
          <p
            className="mt-1 px-3 py-2 rounded border border-gray-200 dark:border-surface-line bg-gray-50 dark:bg-surface-raised
              text-gray-600 dark:text-gray-300 whitespace-pre-wrap break-words"
            data-testid="engine-notice-details"
          >
            {details}
          </p>
        )}
      </div>
    </div>
  );
}
