/**
 * RU-10.1.2 v2 #18: the files a harness panel lists that the engine skips whole —
 * `.mcp.json` or a settings file with comments or trailing commas, which JSON does
 * not allow. Their values are not in effect; "Rewrite in the engine's format"
 * takes the comments and trailing commas out (after the person confirms) so the
 * engine reads the file again. Renders nothing when no file is skipped.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { HarnessEngineSkippedFile } from '@hammoc/shared';
import { ConfirmModal } from '../../ConfirmModal';
import { normalizeEngineJson } from '../../../services/api/harnessEngineJsonApi';

interface EngineSkippedNoticeProps {
  files: HarnessEngineSkippedFile[] | undefined;
  /**
   * Reload the panel after a rewrite (or a refused one — the file may have changed).
   * `rewritten` tells them apart: a panel's notice that asked for this rewrite goes
   * away only when it succeeded (RU-11.1.2 v2 #42).
   */
  onNormalized: (rewritten: boolean) => void | Promise<void>;
}

export function EngineSkippedNotice({ files, onNormalized }: EngineSkippedNoticeProps) {
  const { t } = useTranslation('settings');
  const [confirming, setConfirming] = useState<HarnessEngineSkippedFile | null>(null);
  const [busy, setBusy] = useState(false);
  if (!files || files.length === 0) return null;

  const rewrite = async (file: HarnessEngineSkippedFile) => {
    setConfirming(null);
    setBusy(true);
    let rewritten = false;
    try {
      await normalizeEngineJson({
        target: file.target,
        ...(file.projectSlug ? { projectSlug: file.projectSlug } : {}),
        expectedVersion: file.version,
      });
      rewritten = true;
      toast.success(t('harness.engineJson.done'));
    } catch (err) {
      toast.error(t('harness.engineJson.failed', { message: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy(false);
      await onNormalized(rewritten);
    }
  };

  return (
    <div
      role="alert"
      data-testid="engine-skipped-notice"
      className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-sm text-amber-900 dark:text-amber-100"
    >
      <p className="font-medium">{t('harness.engineJson.title')}</p>
      <p className="mt-1 text-xs">{t('harness.engineJson.detail')}</p>
      <ul className="mt-2 space-y-1">
        {files.map((file) => (
          <li key={`${file.target}#${file.absoluteFile}`} className="flex flex-wrap items-center gap-2 text-xs">
            <code className="font-mono break-all">{file.absoluteFile}</code>
            <button
              type="button"
              data-testid="engine-skipped-normalize"
              disabled={busy}
              onClick={() => setConfirming(file)}
              className="px-2 py-0.5 rounded border border-amber-400 dark:border-amber-600 hover:bg-amber-100 dark:hover:bg-amber-800/50 disabled:opacity-50"
            >
              {t('harness.engineJson.action')}
            </button>
          </li>
        ))}
      </ul>
      <ConfirmModal
        isOpen={confirming !== null}
        title={t('harness.engineJson.confirmTitle')}
        message={t('harness.engineJson.confirmMessage', { file: confirming?.absoluteFile ?? '' })}
        confirmText={t('harness.engineJson.action')}
        cancelText={t('harness.engineJson.cancel')}
        onConfirm={() => confirming && void rewrite(confirming)}
        onCancel={() => setConfirming(null)}
      />
    </div>
  );
}
