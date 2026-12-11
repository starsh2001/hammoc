/**
 * UserSettingsSection - Hammoc login password change and logout.
 */

import { useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlertTriangle, LogOut } from 'lucide-react';
import { MIN_PASSWORD_LENGTH } from '@hammoc/shared';
import { useAuthStore } from '../../stores/authStore';
import { authApi } from '../../services/api/auth';
import { ApiError } from '../../services/api/client';

export function UserSettingsSection() {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();
  const { logout, passwordBelowPolicy } = useAuthStore();

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [isChanging, setIsChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleChangePassword = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (newPassword !== confirmNewPassword) {
      setError(t('account.passwordMismatch'));
      return;
    }

    setIsChanging(true);
    try {
      await authApi.changePassword({ currentPassword, newPassword, confirmNewPassword });
      toast.success(t('account.changeSuccess'));
      // The server ended every session, this one included. Clear the client's
      // signed-in state too — otherwise /login still sees "authenticated",
      // bounces to the home page, and its requests fail with 401.
      await logout();
      navigate('/login', { replace: true });
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError(t('account.changeFailed'));
      }
    } finally {
      setIsChanging(false);
    }
  }, [currentPassword, newPassword, confirmNewPassword, logout, navigate, t]);

  const handleLogout = useCallback(async () => {
    await logout();
    navigate('/login', { replace: true });
  }, [logout, navigate]);

  return (
    <div className="space-y-8">
      {/* Change Password */}
      <form onSubmit={handleChangePassword} className="space-y-4">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
          {t('account.changePassword')}
        </h3>

        {passwordBelowPolicy && (
          <p
            data-testid="password-below-policy-notice"
            className="flex items-start gap-2 text-sm text-yellow-800 dark:text-yellow-200"
          >
            <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
            {t('account.passwordBelowPolicyNotice', { min: MIN_PASSWORD_LENGTH })}
          </p>
        )}

        {error && (
          <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
        )}

        <div>
          <label
            htmlFor="current-password"
            className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
          >
            {t('account.currentPassword')}
          </label>
          <input
            id="current-password"
            type="password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                       bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                       focus:outline-none focus:ring-2 focus:ring-blue-500"
            required
            autoComplete="current-password"
          />
        </div>

        <div>
          <label
            htmlFor="new-password"
            className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
          >
            {t('account.newPassword')}
          </label>
          <input
            id="new-password"
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                       bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                       focus:outline-none focus:ring-2 focus:ring-blue-500"
            required
            minLength={MIN_PASSWORD_LENGTH}
            autoComplete="new-password"
            aria-describedby="new-password-hint"
          />
          <p id="new-password-hint" className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {t('account.passwordPolicyHint', { min: MIN_PASSWORD_LENGTH })}
          </p>
        </div>

        <div>
          <label
            htmlFor="confirm-new-password"
            className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
          >
            {t('account.confirmNewPassword')}
          </label>
          <input
            id="confirm-new-password"
            type="password"
            value={confirmNewPassword}
            onChange={(e) => setConfirmNewPassword(e.target.value)}
            className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                       bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                       focus:outline-none focus:ring-2 focus:ring-blue-500"
            required
            minLength={MIN_PASSWORD_LENGTH}
            autoComplete="new-password"
          />
        </div>

        <button
          type="submit"
          disabled={isChanging || !currentPassword || !newPassword || !confirmNewPassword}
          className="px-4 py-2 rounded-lg text-sm font-medium text-white
                     bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed
                     focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors"
        >
          {isChanging ? t('account.changing') : t('account.changePasswordButton')}
        </button>
      </form>

      <hr className="border-gray-300 dark:border-surface-line-strong" />

      {/* Logout */}
      <button
        onClick={handleLogout}
        className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-medium
                   text-red-600 dark:text-red-400 border border-red-300 dark:border-red-800
                   hover:bg-red-50 dark:hover:bg-red-900/20
                   focus:outline-none focus:ring-2 focus:ring-red-500 transition-colors"
      >
        <LogOut className="w-4 h-4" />
        {t('account.logout')}
      </button>
    </div>
  );
}
