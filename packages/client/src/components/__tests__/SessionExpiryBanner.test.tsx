/**
 * SessionExpiryBanner — the advance warning for the Claude OAuth session's absolute deadline.
 *
 * The failure it exists to prevent: access tokens renew silently, so nothing in the UI changes as
 * the refresh chain's deadline approaches; the first turn that crosses it dies with an
 * authentication error mid-conversation and only a re-login recovers. So the assertions here are
 * about WHEN the warning appears (early enough to act, silent when there is nothing to act on),
 * not about styling.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SessionExpiryBanner } from '../SessionExpiryBanner';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // Echo the key plus the interpolated values so the level and its data are both assertable
    // without coupling the test to copy.
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${Object.entries(vars).map(([k, v]) => `${k}=${String(v)}`).join(',')}` : key,
  }),
}));

const hours = (n: number) => n * 60 * 60 * 1000;

function renderBanner(
  sessionExpiresAt: number | null | undefined,
  accessTokenExpiresAt?: number | null,
) {
  return render(
    <MemoryRouter>
      <SessionExpiryBanner
        sessionExpiresAt={sessionExpiresAt}
        accessTokenExpiresAt={accessTokenExpiresAt}
      />
    </MemoryRouter>,
  );
}

describe('SessionExpiryBanner', () => {
  afterEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  it('stays silent when the deadline is unknown or comfortably far away', () => {
    renderBanner(undefined);
    expect(screen.queryByTestId('session-expiry-banner')).toBeNull();

    renderBanner(Date.now() + hours(24 * 20));
    expect(screen.queryByTestId('session-expiry-banner')).toBeNull();
  });

  it('warns three days out so a re-login can be planned rather than forced', () => {
    renderBanner(Date.now() + hours(48));
    const banner = screen.getByTestId('session-expiry-banner');
    expect(banner.dataset.level).toBe('soon');
    expect(banner.textContent).toContain('sessionExpiry.soon');
  });

  it('escalates inside twelve hours and reports whole hours left, never zero', () => {
    renderBanner(Date.now() + hours(5) + 60_000);
    const banner = screen.getByTestId('session-expiry-banner');
    expect(banner.dataset.level).toBe('imminent');
    expect(banner.textContent).toContain('hours=5');

    // Seconds from the wall the count must still read at least 1 hour — "in 0 hours" would look
    // like a rendering bug at the exact moment the message matters most.
    renderBanner(Date.now() + 5_000);
    expect(screen.getAllByTestId('session-expiry-banner').at(-1)?.textContent).toContain('hours=1');
  });

  it('states the session is already expired once the deadline has passed', () => {
    renderBanner(Date.now() - hours(2));
    const banner = screen.getByTestId('session-expiry-banner');
    expect(banner.dataset.level).toBe('expired');
    expect(banner.textContent).toContain('sessionExpiry.expired');
  });

  it('sends the re-login action to the Claude account page with the login flow requested', () => {
    // The page alone shows a signed-in account card — the banner is only up while the session
    // still works — so without the request the user lands with no re-login in sight.
    renderBanner(Date.now() + hours(3));
    screen.getByTestId('session-expiry-relogin').click();
    expect(mockNavigate).toHaveBeenCalledWith('/settings/account/claude', { state: { relogin: true } });
  });

  it('names when the grace ends while a live access token still covers the passed deadline', () => {
    // The state that reads as a false alarm: the deadline is behind us, yet the conversation
    // works because the token in hand has not run out. Saying only "expired" to someone who is
    // visibly still working teaches them to ignore the banner that matters.
    const until = Date.now() + hours(6);
    renderBanner(Date.now() - hours(2), until);
    const banner = screen.getByTestId('session-expiry-banner');
    expect(banner.dataset.level).toBe('expired');
    expect(banner.textContent).toContain('sessionExpiry.expiredGrace');
    expect(banner.textContent).toContain(new Date(until).toLocaleString());
  });

  it('falls back to the plain expired wording once the grace is gone', () => {
    renderBanner(Date.now() - hours(2), Date.now() - hours(1));
    expect(screen.getByTestId('session-expiry-banner').textContent).toContain('sessionExpiry.expired');
  });

  it('follows the chat layout width like every other banner', () => {
    // Without these the warning ignores the narrow/wide preference and spans the full window
    // while the conversation under it stays centered.
    const banner = renderBanner(Date.now() + hours(3)).getByTestId('session-expiry-banner');
    expect(banner.className).toContain('content-container');
    expect(banner.className).toContain('banner-full-mobile');
  });

  it('can be dismissed, and stays dismissed for that same warning', () => {
    const deadline = Date.now() + hours(3);
    fireEvent.click(renderBanner(deadline).getByTestId('session-expiry-dismiss'));
    expect(screen.queryByTestId('session-expiry-banner')).toBeNull();

    // Re-entering the chat with the same deadline must not put the banner back in the way.
    renderBanner(deadline);
    expect(screen.queryByTestId('session-expiry-banner')).toBeNull();
  });

  it('comes back when the grace runs out, the one transition the level cannot express', () => {
    // `expired` is the last level, so a dismissal there would otherwise be permanent — including
    // across the moment the conversation actually starts dying. That moment is exactly when the
    // warning has to be on screen.
    const deadline = Date.now() - hours(2);
    const graceEnds = Date.now() + hours(4);
    fireEvent.click(renderBanner(deadline, graceEnds).getByTestId('session-expiry-dismiss'));
    expect(screen.queryByTestId('session-expiry-banner')).toBeNull();

    const clock = vi.spyOn(Date, 'now').mockReturnValue(graceEnds + 60_000);
    renderBanner(deadline, graceEnds);
    const banner = screen.getByTestId('session-expiry-banner');
    expect(banner.dataset.level).toBe('expired');
    expect(banner.textContent).toContain('sessionExpiry.expired');
    clock.mockRestore();
  });

  it('comes back when the situation gets worse, so dismissing cannot hide the real wall', () => {
    const deadline = Date.now() + hours(48);
    fireEvent.click(renderBanner(deadline).getByTestId('session-expiry-dismiss'));
    expect(screen.queryByTestId('session-expiry-banner')).toBeNull();

    // Same deadline, but now inside twelve hours — a different level, so the warning re-arms.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline - hours(3));
    renderBanner(deadline);
    expect(screen.getByTestId('session-expiry-banner').dataset.level).toBe('imminent');
    clock.mockRestore();
  });

  // RU-06.2 v2 #17: the parent re-renders only on a CLI-status re-read, so a screen left open
  // past a boundary kept the stale stage.
  it('moves to the next stage on its own while the screen stays open', () => {
    vi.useFakeTimers();
    try {
      const deadline = Date.now() + hours(12) + 30_000; // 30 s outside the imminent window
      renderBanner(deadline);
      expect(screen.getByTestId('session-expiry-banner').dataset.level).toBe('soon');

      act(() => { vi.advanceTimersByTime(2 * 60_000); });

      expect(screen.getByTestId('session-expiry-banner').dataset.level).toBe('imminent');
    } finally {
      vi.useRealTimers();
    }
  });
});
