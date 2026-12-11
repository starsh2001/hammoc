import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useServiceWorkerUpdateStore } from '../utils/serviceWorkerUpdate';

/**
 * A new version is active but this tab still runs the old one: its reload waited because an edit
 * was not saved (utils/serviceWorkerUpdate). Fixed above every overlay — the unsaved edit is often
 * in the full-screen file editor — and left up until the user reloads.
 */
export function AppUpdateBanner() {
  const { t } = useTranslation('common');
  const reloadDeferred = useServiceWorkerUpdateStore((s) => s.reloadDeferred);
  if (!reloadDeferred) return null;

  return (
    <div
      role="status"
      data-testid="app-update-banner"
      className="fixed inset-x-0 bottom-0 z-[80] flex justify-center px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pointer-events-none"
    >
      <div className="pointer-events-auto flex max-w-full items-center gap-3 rounded-lg border border-blue-300 bg-blue-50 px-4 py-2 text-sm font-medium text-blue-900 shadow-lg dark:border-blue-700 dark:bg-blue-950 dark:text-blue-100">
        <span className="min-w-0 break-words">{t('appUpdate.deferred')}</span>
        <button
          type="button"
          onClick={() => window.location.reload()}
          data-testid="app-update-reload"
          className="flex flex-shrink-0 items-center gap-1 rounded bg-blue-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-blue-700"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t('appUpdate.reload')}
        </button>
      </div>
    </div>
  );
}
