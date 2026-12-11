import { useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { MIN_PASSWORD_LENGTH } from '@hammoc/shared';
import { useAuthStore } from '../stores/authStore';

/** Dismissal lasts for this tab only — the next visit asks again. */
const DISMISS_KEY = 'hammoc.weakPasswordDismissed';

function readDismissed(): boolean {
  try {
    return sessionStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Asks the user to change a Hammoc password shorter than the current minimum.
 * The server flags the session when the password used to sign in was chosen
 * under an older, shorter minimum; such a password still works, but it is the
 * only barrier between the network and a shell on this machine. Mounted under
 * the header of the home, project-tab and chat screens, like the other
 * app-wide banners.
 */
export function WeakPasswordBanner() {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const passwordBelowPolicy = useAuthStore((s) => s.passwordBelowPolicy);
  const [dismissed, setDismissed] = useState(readDismissed);

  if (!passwordBelowPolicy || dismissed) return null;

  const handleDismiss = () => {
    try {
      sessionStorage.setItem(DISMISS_KEY, '1');
    } catch {
      // Still hidden on this screen even if storing fails.
    }
    setDismissed(true);
  };

  return (
    <div
      role="alert"
      data-testid="weak-password-banner"
      className="content-container banner-full-mobile w-full bg-yellow-100 dark:bg-yellow-900/40 text-yellow-800 dark:text-yellow-200 border-b border-yellow-300 dark:border-yellow-700"
    >
      <div className="flex items-center gap-2 px-4 py-2 text-sm font-medium">
        <AlertTriangle className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
        <span className="flex-1">{t('weakPassword.message', { min: MIN_PASSWORD_LENGTH })}</span>
        <button
          type="button"
          onClick={() => navigate('/settings/user')}
          data-testid="weak-password-change"
          className="flex-shrink-0 rounded px-2 py-0.5 text-xs font-semibold underline underline-offset-2 hover:bg-yellow-200 dark:hover:bg-yellow-800/60"
        >
          {t('weakPassword.action')}
        </button>
        <button
          type="button"
          onClick={handleDismiss}
          data-testid="weak-password-dismiss"
          aria-label={t('weakPassword.dismiss')}
          title={t('weakPassword.dismiss')}
          className="flex-shrink-0 rounded p-1 hover:bg-yellow-200 dark:hover:bg-yellow-800/60"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
