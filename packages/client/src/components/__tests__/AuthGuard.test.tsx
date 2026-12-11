// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { AuthGuard } from '../AuthGuard';
import { useAuthStore } from '../../stores/authStore';

vi.mock('../../services/api/client', () => ({
  api: { get: vi.fn() },
  ApiError: class ApiError extends Error {
    constructor(public status: number, public code: string, message: string) {
      super(message);
    }
  },
  setUnauthorizedHandler: vi.fn(),
}));

vi.mock('../../services/socket', () => ({
  setSocketSessionRefusedHandler: vi.fn(),
  getSocket: vi.fn(() => ({ on: vi.fn(), off: vi.fn() })),
  disconnectSocket: vi.fn(),
}));

const renderWithRouter = (initialPath: string = '/protected') => {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/login" element={<div>Login Page</div>} />
        <Route path="/onboarding" element={<div>Onboarding Page</div>} />
        <Route
          path="/protected"
          element={
            <AuthGuard>
              <div>Protected Content</div>
            </AuthGuard>
          }
        />
      </Routes>
    </MemoryRouter>
  );
};

describe('AuthGuard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({
      isAuthenticated: false,
      isPasswordConfigured: null,
      isLoading: false,
      error: null,
      rateLimitInfo: null,
      isServerUnreachable: false,
      checkAuth: vi.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should show spinner when auth is loading', () => {
    useAuthStore.setState({ isLoading: true });
    renderWithRouter();
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.queryByText('Protected Content')).not.toBeInTheDocument();
  });

  it('should redirect to /onboarding when password is not configured', async () => {
    useAuthStore.setState({ isPasswordConfigured: false, isLoading: false });
    renderWithRouter();
    await waitFor(() => {
      expect(screen.getByText('Onboarding Page')).toBeInTheDocument();
    });
  });

  it('should redirect to /login when not authenticated (password exists)', async () => {
    useAuthStore.setState({
      isAuthenticated: false,
      isPasswordConfigured: true,
      isLoading: false,
    });
    renderWithRouter();
    await waitFor(() => {
      expect(screen.getByText('Login Page')).toBeInTheDocument();
    });
  });

  it('should render children when authenticated', async () => {
    useAuthStore.setState({
      isAuthenticated: true,
      isPasswordConfigured: true,
      isLoading: false,
    });
    renderWithRouter();
    await waitFor(() => {
      expect(screen.getByText('Protected Content')).toBeInTheDocument();
    });
  });

  it('should show server-unreachable screen instead of redirecting to /login', async () => {
    useAuthStore.setState({ isServerUnreachable: true, isLoading: false });
    renderWithRouter();
    // Test i18n is forced to ko
    expect(screen.getByText('서버에 연결할 수 없습니다')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '다시 연결' })).toBeInTheDocument();
    expect(screen.queryByText('Login Page')).not.toBeInTheDocument();
    expect(screen.queryByText('Protected Content')).not.toBeInTheDocument();
  });

  it('should keep unreachable screen mounted while a retry is loading', () => {
    useAuthStore.setState({ isServerUnreachable: true, isLoading: true });
    renderWithRouter();
    expect(screen.getByText('서버에 연결할 수 없습니다')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /연결 확인 중/ })).toBeDisabled();
  });

  it('should call checkAuth on mount', () => {
    const checkAuthMock = vi.fn().mockResolvedValue(undefined);
    useAuthStore.setState({ checkAuth: checkAuthMock });
    renderWithRouter();
    expect(checkAuthMock).toHaveBeenCalled();
  });
});
