/**
 * ServerUnreachableScreen - Full-screen fallback when the auth status probe
 * cannot reach the server. Rendered by AuthGuard/PublicRoute instead of
 * redirecting to /login (unreachable ≠ unauthenticated). The retry button
 * re-runs checkAuth; on success the guards resume their normal flow.
 */

import { useTranslation } from 'react-i18next';
import { useAuthStore } from '../stores/authStore';
import { LoadingSpinner } from './LoadingSpinner';
import { SplashLogo } from './SplashLogo';

export function ServerUnreachableScreen() {
  const { t } = useTranslation('auth');
  const { isLoading, checkAuth } = useAuthStore();

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-100 dark:bg-surface-page px-4">
      <div className="max-w-md w-full space-y-8">
        <div className="text-center">
          <SplashLogo />
        </div>

        <div className="bg-white dark:bg-surface-sunken shadow-md rounded-lg p-8 space-y-4 text-center" role="alert">
          <h1 className="text-lg font-semibold text-gray-900 dark:text-white">
            {t('serverUnreachable.title')}
          </h1>
          <p className="text-sm text-gray-600 dark:text-gray-300">
            {t('serverUnreachable.description')}
          </p>
          <button
            type="button"
            onClick={() => checkAuth()}
            disabled={isLoading}
            className="w-full flex items-center justify-center px-4 py-2
                       bg-blue-500 dark:bg-blue-600 text-white font-medium rounded-md
                       hover:bg-blue-600 dark:hover:bg-blue-700
                       focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2
                       disabled:opacity-50 disabled:cursor-not-allowed
                       transition-colors duration-200"
          >
            {isLoading && <LoadingSpinner size="sm" className="mr-2" />}
            <span>{isLoading ? t('serverUnreachable.retrying') : t('serverUnreachable.retry')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
