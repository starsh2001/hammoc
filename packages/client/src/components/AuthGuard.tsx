import { useEffect, ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuthStore } from '../stores/authStore';
import { LoadingSpinner } from './LoadingSpinner';
import { ServerUnreachableScreen } from './ServerUnreachableScreen';

interface AuthGuardProps {
  children: ReactNode;
}

export function AuthGuard({ children }: AuthGuardProps) {
  const { isAuthenticated, isLoading: authLoading, isPasswordConfigured, isServerUnreachable, checkAuth } = useAuthStore();
  const location = useLocation();

  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  // Checked before authLoading so the retry screen stays mounted (with its
  // own inline spinner) while a retry is in flight.
  if (isServerUnreachable) {
    return <ServerUnreachableScreen />;
  }

  if (authLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-100 dark:bg-surface-page">
        <LoadingSpinner size="lg" />
      </div>
    );
  }

  if (isPasswordConfigured === false) {
    return <Navigate to="/onboarding" replace />;
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  return <>{children}</>;
}
