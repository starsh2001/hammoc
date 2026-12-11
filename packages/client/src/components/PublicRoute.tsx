/**
 * PublicRoute - Route guard for public pages
 * Redirects authenticated users to main page
 * [Source: Story 2.3 - Task 7]
 */

import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuthStore } from '../stores/authStore';
import { LoadingSpinner } from './LoadingSpinner';
import { ServerUnreachableScreen } from './ServerUnreachableScreen';

interface PublicRouteProps {
  children: React.ReactNode;
}

/**
 * Public route guard
 * - Authenticated users are redirected to main page
 * - Opposite role of AuthGuard
 */
export function PublicRoute({ children }: PublicRouteProps) {
  const { isAuthenticated, isLoading, isPasswordConfigured, isServerUnreachable, checkAuth } = useAuthStore();
  const navigate = useNavigate();

  // Trigger auth check so isLoading resolves even when children (LoginPage)
  // are not yet mounted (PublicRoute shows spinner while isLoading is true).
  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  // A server with no password has nothing to log in with — first-run setup is the
  // onboarding wizard's (BS-9), the same judgment AuthGuard makes for protected pages.
  const needsSetup = isPasswordConfigured === false;

  useEffect(() => {
    if (isLoading) return;
    if (needsSetup) {
      navigate('/onboarding', { replace: true });
    } else if (isAuthenticated) {
      navigate('/', { replace: true });
    }
  }, [isAuthenticated, isLoading, needsSetup, navigate]);

  // Checked before isLoading so the retry screen stays mounted (with its
  // own inline spinner) while a retry is in flight.
  if (isServerUnreachable) {
    return <ServerUnreachableScreen />;
  }

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-100 dark:bg-surface-page">
        <LoadingSpinner size="lg" />
      </div>
    );
  }

  if (isAuthenticated || needsSetup) {
    return null;
  }

  return <>{children}</>;
}
