/**
 * Story BS-40: confirm ONE Codex hook approval.
 *
 * Shows the hook as Codex reports it — source file, event, matcher and the
 * full command — with the "runs on every event" warning; the approve button
 * stays disabled until the checkbox is ticked. The approval records exactly
 * the hash shown here: if the server finds the hook changed in the meantime it
 * writes nothing and answers with the fresh hook, which replaces the content
 * here and clears the checkbox so the new content gets its own review.
 */

import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import { X } from 'lucide-react';
import type { CodexHookCard } from '@hammoc/shared';
import type { CodexHookWriteResult } from '../../../stores/codexHookStore';

/** `postToolUse` → `PostToolUse` — the spelling hooks.json uses. */
export function codexEventLabel(eventName: string): string {
  return eventName ? eventName[0].toUpperCase() + eventName.slice(1) : '';
}

/** Modal frame shared by the Codex hook dialogs (inner scroll, mobile-safe width). */
export function CodexDialogShell({
  titleId,
  title,
  onClose,
  footer,
  children,
}: {
  titleId: string;
  title: string;
  onClose: () => void;
  footer: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation('settings');
  // Escape closes it like × and Cancel (RU-11.3 v2 #25).
  useOverlayEscape(true, onClose);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="bg-white dark:bg-surface-raised rounded-2xl shadow-2xl max-w-xl w-full max-h-[85vh] flex flex-col mx-4 min-w-0 ring-1 ring-gray-200 dark:ring-gray-700"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 px-5 py-3.5 border-b border-gray-100 dark:border-surface-line/50">
          <h2 id={titleId} className="min-w-0 break-words text-base font-semibold text-gray-900 dark:text-gray-100">
            {title}
          </h2>
          <button
            type="button"
            aria-label={t('harness.hook.codex.dialog.cancel')}
            onClick={onClose}
            className="p-1.5 -mr-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-5 py-4 space-y-3 text-sm text-gray-700 dark:text-gray-200 overflow-y-auto min-w-0">{children}</div>
        <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-3 border-t border-gray-100 dark:border-surface-line/50">
          {footer}
        </div>
      </div>
    </div>
  );
}

/** The fields a reviewer needs, verbatim — shared by the card and the dialog. */
export function CodexHookFacts({ hook, displayPath }: { hook: CodexHookCard; displayPath?: string }) {
  const { t } = useTranslation('settings');
  const row = (label: string, value: ReactNode, testId?: string) => (
    <div className="min-w-0">
      <dt className="text-xs text-gray-500 dark:text-gray-400">{label}</dt>
      <dd className="min-w-0" data-testid={testId}>
        {value}
      </dd>
    </div>
  );
  return (
    <dl className="grid gap-2 text-sm">
      {row(t('harness.hook.codex.card.file'), <code className="font-mono text-xs">{displayPath ?? hook.sourcePath}</code>)}
      {row(t('harness.hook.codex.card.event'), codexEventLabel(hook.eventName))}
      {row(t('harness.hook.codex.card.matcher'), hook.matcher ?? t('harness.hook.codex.card.anyCall'))}
      {hook.handlerType === 'command' &&
        row(
          t('harness.hook.codex.card.command'),
          <pre className="mt-0.5 text-xs font-mono whitespace-pre-wrap rounded-md border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-3 py-2">
            {hook.command ?? ''}
          </pre>,
          'codex-hook-command',
        )}
      {hook.handlerType === 'mcpTool' &&
        row(t('harness.hook.codex.card.mcpTool'), <code className="font-mono text-xs">{`${hook.mcpServer ?? ''} / ${hook.mcpTool ?? ''}`}</code>)}
      {(hook.handlerType === 'prompt' || hook.handlerType === 'agent') &&
        row(t('harness.hook.codex.card.handler'), t(`harness.hook.codex.handler.${hook.handlerType}`))}
    </dl>
  );
}

interface Props {
  hook: CodexHookCard;
  onApprove(hook: CodexHookCard): Promise<CodexHookWriteResult>;
  onClose(): void;
}

export function CodexHookApproveDialog({ hook, onApprove, onClose }: Props) {
  const { t } = useTranslation('settings');
  const [shown, setShown] = useState(hook);
  const [acknowledged, setAcknowledged] = useState(false);
  const [changed, setChanged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!acknowledged || busy) return;
    setBusy(true);
    setError(null);
    const result = await onApprove(shown);
    setBusy(false);
    if (result.ok) {
      onClose();
      return;
    }
    const fresh = (result.details as { hook?: CodexHookCard } | undefined)?.hook;
    if (result.code === 'HARNESS_CODEX_HOOK_CHANGED' && fresh) {
      setShown(fresh);
      setAcknowledged(false);
      setChanged(true);
      return;
    }
    setError(result.message);
  };

  return (
    <CodexDialogShell
      titleId="codex-hook-approve-title"
      title={t('harness.hook.codex.approveDialog.title')}
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t('harness.hook.codex.dialog.cancel')}
          </button>
          <button
            type="button"
            data-testid="codex-hook-approve-submit"
            onClick={() => void submit()}
            disabled={!acknowledged || busy}
            className="px-3 py-1.5 text-sm rounded-md bg-amber-600 hover:bg-amber-700 text-white disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {t('harness.hook.codex.approveDialog.submit')}
          </button>
        </>
      }
    >
      {changed && (
        <p
          data-testid="codex-hook-approve-changed"
          className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        >
          {t('harness.hook.codex.approveDialog.changed')}
        </p>
      )}
      {shown.trustStatus === 'modified' && (
        <p className="text-xs text-gray-600 dark:text-gray-300">{t('harness.hook.codex.approveDialog.modifiedNote')}</p>
      )}
      <p className="font-medium">{t('harness.hook.codex.approveDialog.warning')}</p>
      <CodexHookFacts hook={shown} />
      {error && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400 break-words">
          {error}
        </p>
      )}
      <label className="flex items-start gap-2 cursor-pointer pt-1">
        <input
          type="checkbox"
          data-testid="codex-hook-approve-ack"
          checked={acknowledged}
          onChange={(e) => setAcknowledged(e.target.checked)}
          className="mt-1"
        />
        <span>{t('harness.hook.codex.approveDialog.ack')}</span>
      </label>
    </CodexDialogShell>
  );
}
