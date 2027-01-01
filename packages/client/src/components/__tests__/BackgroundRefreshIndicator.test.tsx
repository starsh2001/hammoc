/**
 * Story 66.4 (AC 1, 2, 4) — the list-state indicator: what a list screen's header says about the
 * list shown. Without a list state it is the plain refresh spinner, as before.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import i18n from '../../i18n';
import { BackgroundRefreshIndicator, LIST_STATE_DELAY_MS } from '../BackgroundRefreshIndicator';
import { formatDateTime, formatTime } from '../../utils/formatters';

const NOW = new Date(2026, 11, 31, 9, 30, 0).getTime();
const server = (ageMs: number) => ({ origin: 'server' as const, asOf: NOW - ageMs });
const copy = (ageMs: number) => ({ origin: 'copy' as const, asOf: NOW - ageMs });
const hhmm = (at: number) => formatTime(at, { hour: '2-digit', minute: '2-digit' });
const t = (key: string, opts?: Record<string, unknown>) => i18n.t(`common:${key}`, opts);

describe('BackgroundRefreshIndicator — list state (Story 66.4)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('without a list state: the spinner while refreshing, nothing otherwise (as before)', () => {
    const { rerender } = render(<BackgroundRefreshIndicator isRefreshing />);
    expect(screen.getByRole('status')).toHaveAttribute('aria-label', t('backgroundRefreshAria'));
    expect(screen.queryByTestId('list-state')).toBeNull();
    rerender(<BackgroundRefreshIndicator isRefreshing={false} />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a server list, idle: nothing', () => {
    render(<BackgroundRefreshIndicator isRefreshing={false} listState={{ source: server(5000), failed: false }} />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a re-read: the spinner at once, the age only after a moment — a quick re-read shows no text', () => {
    const { rerender } = render(<BackgroundRefreshIndicator isRefreshing listState={{ source: server(12_000), failed: false }} />);
    const status = screen.getByTestId('list-state');
    expect(status).toHaveAttribute('data-list-state', 'spin');
    expect(status.textContent).toBe('');
    act(() => { vi.advanceTimersByTime(LIST_STATE_DELAY_MS - 50); });
    expect(screen.getByTestId('list-state').textContent).toBe('');
    rerender(<BackgroundRefreshIndicator isRefreshing={false} listState={{ source: server(12_000), failed: false }} />);
    expect(screen.queryByTestId('list-state')).toBeNull();
  });

  it('a slow re-read: how old the list is — seconds, ticking every second, then minutes', () => {
    render(<BackgroundRefreshIndicator isRefreshing listState={{ source: server(12_000), failed: false }} />);
    act(() => { vi.advanceTimersByTime(LIST_STATE_DELAY_MS); });
    expect(screen.getByTestId('list-state').textContent).toBe(t('listState.secondsAgo', { count: 12 }));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByTestId('list-state').textContent).toBe(t('listState.secondsAgo', { count: 13 }));
    act(() => { vi.advanceTimersByTime(47_000); });
    expect(screen.getByTestId('list-state').textContent).toBe(t('listState.minutesAgo', { count: 1 }));
  });

  it('a list an hour old or more: the clock time it describes, never minutes in the hundreds', () => {
    render(<BackgroundRefreshIndicator isRefreshing listState={{ source: server(2 * 3600_000), failed: false }} />);
    act(() => { vi.advanceTimersByTime(LIST_STATE_DELAY_MS); });
    expect(screen.getByTestId('list-state').textContent).toBe(t('listState.asOf', { time: hhmm(NOW - 2 * 3600_000) }));
  });

  it('a list from another day: the date with the time', () => {
    const yesterday = 20 * 3600_000; // 13:30 the day before
    render(<BackgroundRefreshIndicator isRefreshing={false} listState={{ source: server(yesterday), failed: true }} />);
    const at = NOW - yesterday;
    expect(screen.getByTestId('list-state').textContent).toBe(
      t('listState.refreshFailed', { time: formatDateTime(at, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }),
    );
  });

  it('a failed re-read: when the list was last confirmed — the full text also in title and label', () => {
    render(<BackgroundRefreshIndicator isRefreshing={false} listState={{ source: server(90_000), failed: true }} />);
    const status = screen.getByTestId('list-state');
    const text = t('listState.refreshFailed', { time: hhmm(NOW - 90_000) });
    expect(status).toHaveAttribute('data-list-state', 'failed');
    expect(status.textContent).toBe(text);
    expect(status).toHaveAttribute('title', text);
    expect(status).toHaveAttribute('aria-label', text);
  });

  it('a failed list being read again: the re-read is what it says (the spinner, then the age)', () => {
    render(<BackgroundRefreshIndicator isRefreshing listState={{ source: server(30_000), failed: true }} />);
    expect(screen.getByTestId('list-state')).toHaveAttribute('data-list-state', 'spin');
    act(() => { vi.advanceTimersByTime(LIST_STATE_DELAY_MS); });
    expect(screen.getByTestId('list-state').textContent).toBe(t('listState.secondsAgo', { count: 30 }));
  });

  it('a stored copy: offline and when it was stored — with the spinner while the read goes on, at once', () => {
    const text = t('listState.offlineCopy', { time: hhmm(NOW - 120_000) });
    const { rerender } = render(<BackgroundRefreshIndicator isRefreshing listState={{ source: copy(120_000), failed: false }} />);
    expect(screen.getByTestId('list-state')).toHaveAttribute('data-list-state', 'spin');
    expect(screen.getByTestId('list-state').textContent).toBe(text);
    rerender(<BackgroundRefreshIndicator isRefreshing={false} listState={{ source: copy(120_000), failed: true }} />);
    expect(screen.getByTestId('list-state')).toHaveAttribute('data-list-state', 'offline');
    expect(screen.getByTestId('list-state').textContent).toBe(text);
  });

  it('nothing drawn yet: the spinner alone while reading (the page shows its skeleton or error)', () => {
    const { rerender } = render(<BackgroundRefreshIndicator isRefreshing listState={{ source: null, failed: false }} />);
    expect(screen.queryByTestId('list-state')).toBeNull();
    expect(screen.getByRole('status')).toHaveAttribute('aria-label', t('backgroundRefreshAria'));
    rerender(<BackgroundRefreshIndicator isRefreshing={false} listState={{ source: null, failed: true }} />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('on a narrow screen the text gives way first: it takes only the room left over and truncates inside it', () => {
    render(<BackgroundRefreshIndicator isRefreshing={false} listState={{ source: server(90_000), failed: true }} />);
    const status = screen.getByTestId('list-state');
    // No basis of its own (flex-1 = 1 1 0%): neighbours keep their full width, the indicator fills what is left.
    expect(status.className).toContain('flex-1');
    expect(status.className).toContain('min-w-0');
    expect(status.className).toContain('overflow-hidden');
    expect(status.className).not.toContain('shrink-[100]');
    expect(status.querySelector('span')!.className).toContain('truncate');
  });

  it('every language has the list-state texts', () => {
    for (const lng of ['en', 'es', 'ja', 'ko', 'pt', 'zh-CN']) {
      for (const key of ['secondsAgo', 'minutesAgo', 'asOf', 'refreshFailed', 'offlineCopy']) {
        expect(i18n.exists(`common:listState.${key}`, { lng }), `${lng} listState.${key}`).toBe(true);
      }
      expect(i18n.exists('common:dashboard.statusFailed', { lng }), `${lng} dashboard.statusFailed`).toBe(true);
    }
  });
});
