/**
 * LoginPage - Returning-user password login only
 * First-run setup mode has been moved to the onboarding wizard (BS-9).
 */

import { useState, useEffect, FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuthStore } from '../stores/authStore';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { SplashLogo } from '../components/SplashLogo';

export function LoginPage() {
  const { t } = useTranslation('auth');
  const navigate = useNavigate();
  const [password, setPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(true);
  const [countdown, setCountdown] = useState(0);

  const {
    isAuthenticated, isLoading, isSubmitting, isPasswordConfigured, error, rateLimitInfo,
    login, checkAuth, clearError,
  } = useAuthStore();

  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    if (isAuthenticated) {
      navigate('/', { replace: true });
    }
  }, [isAuthenticated, navigate]);

  useEffect(() => {
    if (rateLimitInfo?.retryAfter) {
      setCountdown(rateLimitInfo.retryAfter);
      const interval = setInterval(() => {
        setCountdown((prev) => {
          if (prev <= 1) {
            clearInterval(interval);
            clearError();
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
      return () => clearInterval(interval);
    }
  }, [rateLimitInfo, clearError]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isSubmitting || countdown > 0) return;

    const success = await login(password, rememberMe);
    if (success) {
      navigate('/', { replace: true });
    }
  };

  const isDisabled = isSubmitting || countdown > 0;

  if (isPasswordConfigured === null && isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-100 dark:bg-surface-page">
        <LoadingSpinner size="lg" />
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-100 dark:bg-surface-page px-4">
      <div className="max-w-md w-full space-y-8">
        <div className="text-center">
          <SplashLogo />
          <p className="mt-2 text-gray-600 dark:text-gray-300">
            {t('login.loginSubtitle')}
          </p>
        </div>

        <form
          onSubmit={handleSubmit}
          className="bg-white dark:bg-surface-sunken shadow-md rounded-lg p-8 space-y-6"
        >
          <div>
            <label
              htmlFor="password"
              className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-2"
            >
              {t('login.passwordLabel')}
            </label>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={isDisabled}
              autoFocus
              className="w-full px-4 py-2 border border-gray-300 dark:border-surface-line-strong rounded-md
                         bg-white dark:bg-surface-subtle text-gray-900 dark:text-white
                         focus:ring-2 focus:ring-blue-500 focus:border-transparent
                         disabled:opacity-50 disabled:cursor-not-allowed"
              placeholder={t('login.loginPlaceholder')}
            />
          </div>

          <div>
            <label
              htmlFor="rememberMe"
              className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300 cursor-pointer"
            >
              <input
                id="rememberMe"
                name="rememberMe"
                type="checkbox"
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
                disabled={isDisabled}
                aria-describedby="rememberMe-description"
                className="w-4 h-4 text-blue-500 border-gray-300 rounded
                           focus:ring-blue-500 focus:ring-2 focus:ring-offset-2
                           dark:border-surface-line-strong dark:bg-surface-subtle
                           dark:focus:ring-blue-600 dark:focus:ring-offset-surface-raised
                           disabled:opacity-50 disabled:cursor-not-allowed"
              />
              {t('login.rememberMe')}
            </label>
            <span id="rememberMe-description" className="sr-only">
              {t('login.rememberMeDescription')}
            </span>
          </div>

          {error && countdown === 0 && (
            <div className="text-red-600 dark:text-red-400 text-sm" role="alert">
              {error}
            </div>
          )}

          {countdown > 0 && (
            <div className="text-orange-600 dark:text-orange-400 text-sm" role="alert">
              {/* Repeated lockouts grow to minutes — a 900-second countdown reads badly. */}
              {countdown >= 60
                ? t('login.rateLimitExceededMinutes', { minutes: Math.ceil(countdown / 60) })
                : t('login.rateLimitExceeded', { seconds: countdown })}
            </div>
          )}

          <button
            type="submit"
            disabled={isDisabled}
            className="w-full flex items-center justify-center px-4 py-2
                       bg-blue-500 dark:bg-blue-600 text-white font-medium rounded-md
                       hover:bg-blue-600 dark:hover:bg-blue-700
                       focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2
                       disabled:opacity-50 disabled:cursor-not-allowed
                       transition-colors duration-200"
          >
            {isSubmitting && <LoadingSpinner size="sm" className="mr-2" />}
            <span>{isSubmitting ? t('login.loggingIn') : t('login.loginButton')}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
