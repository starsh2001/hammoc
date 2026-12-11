/**
 * Story BS-40: confirm trusting the project for Codex.
 *
 * Trust is wider than any hook — it turns on the project's local Codex config,
 * hooks and exec policies — so it is confirmed on its own, never bundled with
 * a hook approval. The dialog names the exact path Codex asks to trust, what
 * that enables, and the hook files to read first; hooks still need their own
 * approval afterwards.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CodexHookWriteResult } from '../../../stores/codexHookStore';
import { CodexDialogShell } from './CodexHookApproveDialog';

interface Props {
  trustTarget: string;
  hookFiles: string[];
  onOpenFile(path: string): void;
  onTrust(trustTarget: string): Promise<CodexHookWriteResult>;
  onClose(): void;
}

export function CodexProjectTrustDialog({ trustTarget, hookFiles, onOpenFile, onTrust, onClose }: Props) {
  const { t } = useTranslation('settings');
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!acknowledged || busy) return;
    setBusy(true);
    setError(null);
    const result = await onTrust(trustTarget);
    setBusy(false);
    if (result.ok) onClose();
    else setError(result.message);
  };

  return (
    <CodexDialogShell
      titleId="codex-trust-title"
      title={t('harness.hook.codex.trustDialog.title')}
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
            data-testid="codex-trust-submit"
            onClick={() => void submit()}
            disabled={!acknowledged || busy}
            className="px-3 py-1.5 text-sm rounded-md bg-amber-600 hover:bg-amber-700 text-white disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {t('harness.hook.codex.trustDialog.submit')}
          </button>
        </>
      }
    >
      <div className="min-w-0">
        <div className="text-xs text-gray-500 dark:text-gray-400">{t('harness.hook.codex.trustDialog.target')}</div>
        <code data-testid="codex-trust-target" className="font-mono text-xs break-all">
          {trustTarget}
        </code>
      </div>
      <p>{t('harness.hook.codex.trustDialog.scope')}</p>
      <p className="text-xs text-gray-600 dark:text-gray-300">{t('harness.hook.codex.trustDialog.hooksStillNeedApproval')}</p>
      {hookFiles.length > 0 && (
        <div className="min-w-0">
          <div className="text-xs text-gray-500 dark:text-gray-400">{t('harness.hook.codex.trust.files')}</div>
          <ul className="mt-1 space-y-1">
            {hookFiles.map((file) => (
              <li key={file} className="min-w-0">
                <button
                  type="button"
                  onClick={() => onOpenFile(file)}
                  className="text-left text-xs font-mono break-all text-blue-600 dark:text-blue-400 underline hover:no-underline"
                >
                  {file}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400 break-words">
          {error}
        </p>
      )}
      <label className="flex items-start gap-2 cursor-pointer pt-1">
        <input
          type="checkbox"
          data-testid="codex-trust-ack"
          checked={acknowledged}
          onChange={(e) => setAcknowledged(e.target.checked)}
          className="mt-1"
        />
        <span>{t('harness.hook.codex.trustDialog.ack')}</span>
      </label>
    </CodexDialogShell>
  );
}
