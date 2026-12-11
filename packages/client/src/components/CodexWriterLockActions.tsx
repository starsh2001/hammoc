/**
 * RU-08 v2 #19 — the part of an error card for a Codex send another program's
 * writer lock refused. The card text (from the server) names the holder and how
 * to free it; this adds [Quit and resend] — after the person confirms, the server
 * ends that one process (never the whole app or VS Code) and, once the lock is
 * free, sends the kept message again — and the upstream error text, folded.
 *
 * No button when the holder is Hammoc's own process or could not be found, or
 * when the server kept no send to resend (owner defaults ⑵ ⑶). A failed try
 * never repeats by itself (⑴): the outcome is shown and the person decides.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CodexWriterLockInfo, CodexWriterLockRetryResult } from '@hammoc/shared';
import { getSocket } from '../services/socket';
import { useChatStore } from '../stores/chatStore';
import { ConfirmModal } from './ConfirmModal';

/** The server waits for the lock to go and settle before answering — allow for it. */
const RETRY_ACK_TIMEOUT_MS = 60_000;

type Outcome = Extract<CodexWriterLockRetryResult, { ok: false }>['reason'] | 'sent' | 'no-answer';

export function CodexWriterLockActions({ info }: { info: CodexWriterLockInfo }) {
  const { t } = useTranslation('chat');
  const [holder, setHolder] = useState(info.holder);
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const program = holder && holder.kind !== 'hammoc' ? t(`codexWriterLock.holder.${holder.kind}`) : '';
  const canQuit = info.canResend && !!holder && holder.kind !== 'hammoc' && outcome !== 'expired' && outcome !== 'sent';
  // RU-08 v2 verify36 #40: the card text already says this program took the
  // conversation back right after it was ended (`info.reacquired`) — the same
  // outcome again adds nothing, so the card says it once. A different program
  // taking it is news and is still shown.
  const repeatsCardText = outcome === 'reacquired' && !!info.reacquired && holder?.kind === info.holder?.kind;

  const quitAndResend = () => {
    if (!holder) return;
    setConfirming(false);
    setWorking(true);
    setOutcome(null);
    getSocket()
      .timeout(RETRY_ACK_TIMEOUT_MS)
      .emit('codex:writer-lock:retry', { sessionId: info.sessionId, pid: holder.pid }, (err, result) => {
        setWorking(false);
        if (err || !result) {
          setOutcome('no-answer');
          return;
        }
        if (result.ok) {
          setOutcome('sent');
          // The resent turn's own events take over the screen from here.
          useChatStore.setState({ lastResultError: null });
          // The input box takes back the copy the refusal returned when the server tells
          // the conversation's viewers what went (`codex:writer-lock:resent` — RU-01.2.1
          // v2 verify39 #52): that copy may sit in another tab's box, or in this one's
          // through its saved draft.
          return;
        }
        if (result.holder !== undefined) setHolder(result.holder);
        setOutcome(result.reason);
      });
  };

  return (
    <div className="mt-3 space-y-2" data-testid="codex-writer-lock">
      {canQuit && (
        <button
          type="button"
          data-testid="codex-writer-lock-resend"
          disabled={working}
          onClick={() => setConfirming(true)}
          className="px-3 py-1.5 text-sm font-medium rounded-md bg-red-600 text-white hover:bg-red-700 disabled:opacity-60 disabled:cursor-wait"
        >
          {working ? t('codexWriterLock.working') : t('codexWriterLock.resend')}
        </button>
      )}
      {outcome && !repeatsCardText && (
        <p className="text-sm text-red-700 dark:text-red-300" data-testid="codex-writer-lock-outcome" role="status">
          {t(`codexWriterLock.outcome.${outcome}`, { program })}
        </p>
      )}
      <details className="text-xs text-gray-600 dark:text-gray-300">
        <summary className="cursor-pointer select-none">{t('codexWriterLock.rawError')}</summary>
        <pre className="mt-1 whitespace-pre-wrap break-all font-mono" data-testid="codex-writer-lock-detail">{info.detail}</pre>
      </details>
      {holder && (
        <ConfirmModal
          isOpen={confirming}
          variant="danger"
          title={t('codexWriterLock.confirmTitle', { program })}
          message={t('codexWriterLock.confirmMessage', { program, pid: holder.pid })}
          confirmText={t('codexWriterLock.resend')}
          onConfirm={quitAndResend}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  );
}
