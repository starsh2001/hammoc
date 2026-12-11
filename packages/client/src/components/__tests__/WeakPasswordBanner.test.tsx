// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { WeakPasswordBanner } from '../WeakPasswordBanner';
import { useAuthStore } from '../../stores/authStore';

const navigate = vi.fn();

vi.mock('react-router-dom', () => ({
  useNavigate: () => navigate,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

describe('WeakPasswordBanner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  it('stays hidden for a password that meets the minimum', () => {
    useAuthStore.setState({ passwordBelowPolicy: false });
    render(<WeakPasswordBanner />);
    expect(screen.queryByTestId('weak-password-banner')).not.toBeInTheDocument();
  });

  it('asks for a change and links to the password settings', () => {
    useAuthStore.setState({ passwordBelowPolicy: true });
    render(<WeakPasswordBanner />);

    expect(screen.getByTestId('weak-password-banner')).toHaveTextContent('weakPassword.message');
    fireEvent.click(screen.getByTestId('weak-password-change'));
    expect(navigate).toHaveBeenCalledWith('/settings/user');
  });

  it('can be dismissed for this tab', () => {
    useAuthStore.setState({ passwordBelowPolicy: true });
    const { unmount } = render(<WeakPasswordBanner />);

    fireEvent.click(screen.getByTestId('weak-password-dismiss'));
    expect(screen.queryByTestId('weak-password-banner')).not.toBeInTheDocument();

    // Remounting in the same tab keeps it closed
    unmount();
    render(<WeakPasswordBanner />);
    expect(screen.queryByTestId('weak-password-banner')).not.toBeInTheDocument();
  });
});
