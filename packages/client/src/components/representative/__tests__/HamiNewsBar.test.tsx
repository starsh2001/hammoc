/**
 * Story 63.3 — HamiNewsBar: the chips (notifications = decisions + unread since
 * 2026-12-23, and runs) read the summary's numbers, stay
 * (dimmed) at zero or before the summary arrives, open their pages, mark the page
 * on screen, and join the dashboard room while shown.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import type { RepresentativeSummary } from '@hammoc/shared';

const { summaryState, emitMock } = vi.hoisted(() => ({
  summaryState: { value: undefined as RepresentativeSummary | undefined },
  emitMock: vi.fn(),
}));

vi.mock('../../../services/socket', () => ({
  getSocket: () => ({ connected: true, on: vi.fn(), off: vi.fn(), emit: emitMock }),
}));
vi.mock('../../../hooks/useRepresentativeSummary', () => ({ useRepresentativeSummary: () => summaryState.value }));

import { HamiNewsBar } from '../HamiNewsBar';

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/project/res/sessions" element={<><HamiNewsBar projectSlug="res" /><div data-testid="sessions" /></>} />
        <Route path="/project/res/notifications" element={<><HamiNewsBar projectSlug="res" /><div data-testid="notifications" /></>} />
        <Route path="/project/res/runs" element={<><HamiNewsBar projectSlug="res" /><div data-testid="runs" /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('HamiNewsBar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    summaryState.value = undefined;
  });

  it('shows one notifications chip — decisions and unread together', () => {
    summaryState.value = { decisions: 2, inProgress: 5, unread: 3 };
    renderAt('/project/res/sessions');
    expect(screen.getByTestId('hami-news-notifications')).toHaveTextContent('알림 5');
    expect(screen.getByTestId('hami-news-notifications')).not.toHaveAttribute('data-zero');
    expect(screen.queryByTestId('hami-news-decisions')).not.toBeInTheDocument();
    expect(screen.queryByTestId('hami-news-unread')).not.toBeInTheDocument();
  });

  it('the notifications chip takes the decisions tone while a card waits, else the unread tone', () => {
    summaryState.value = { decisions: 1, inProgress: 0, unread: 2 };
    const view = renderAt('/project/res/sessions');
    expect(screen.getByTestId('hami-news-notifications')).toHaveAttribute('data-tone', 'decisions');
    view.unmount();
    summaryState.value = { decisions: 0, inProgress: 0, unread: 2 };
    renderAt('/project/res/sessions');
    expect(screen.getByTestId('hami-news-notifications')).toHaveAttribute('data-tone', 'unread');
  });

  it('keeps zero chips, dimmed — before the summary arrives too', () => {
    renderAt('/project/res/sessions');
    expect(screen.getByTestId('hami-news-notifications')).toHaveTextContent('알림 0');
    expect(screen.getByTestId('hami-news-notifications')).toHaveAttribute('data-zero', 'true');
    expect(screen.getByTestId('hami-news-notifications')).toHaveAttribute('data-tone', 'zero');
  });

  it('a chip opens its page, which then reads as current', () => {
    renderAt('/project/res/sessions');
    expect(screen.getByTestId('hami-news-notifications')).not.toHaveAttribute('aria-current');
    fireEvent.click(screen.getByTestId('hami-news-notifications'));
    expect(screen.getByTestId('notifications')).toBeInTheDocument();
    expect(screen.getByTestId('hami-news-notifications')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('hami-news-runs')).not.toHaveAttribute('aria-current');
  });

  // 2026-10-21: every project's runs, beside the news.
  it.each([
    [{ running: 2, paused: 0, errors: 0 }, '러너 2', 'running'],
    [{ running: 2, paused: 1, errors: 0 }, '러너 3', 'hold'],
    [{ running: 0, paused: 1, errors: 1 }, '러너 2', 'error'],
  ] as const)('the runs chip counts %o and takes the most pressing tone', (runs, label, tone) => {
    summaryState.value = { decisions: 0, inProgress: 0, unread: 0, runs };
    renderAt('/project/res/sessions');
    const chip = screen.getByTestId('hami-news-runs');
    expect(chip).toHaveTextContent(label);
    expect(chip).toHaveAttribute('data-tone', tone);
    expect(chip).not.toHaveAttribute('data-zero');
  });

  it('keeps the runs chip, dimmed, with no runs or before a server counts them', () => {
    summaryState.value = { decisions: 1, inProgress: 0, unread: 0 };
    renderAt('/project/res/sessions');
    expect(screen.getByTestId('hami-news-runs')).toHaveTextContent('러너 0');
    expect(screen.getByTestId('hami-news-runs')).toHaveAttribute('data-zero', 'true');
    expect(screen.getByTestId('hami-news-runs')).toHaveAttribute('data-tone', 'zero');
  });

  it('the runs chip opens the runs page, which then reads as current', () => {
    renderAt('/project/res/sessions');
    fireEvent.click(screen.getByTestId('hami-news-runs'));
    expect(screen.getByTestId('runs')).toBeInTheDocument();
    expect(screen.getByTestId('hami-news-runs')).toHaveAttribute('aria-current', 'page');
  });

  // 2026-10-21: on a phone the chips scroll sideways in one row instead of wrapping.
  it('keeps the chips in one row that scrolls sideways', () => {
    renderAt('/project/res/sessions');
    const row = screen.getByTestId('hami-news-bar-chips');
    expect(row).toHaveClass('overflow-x-auto');
    expect(row).not.toHaveClass('flex-wrap');
    for (const id of ['hami-news-notifications', 'hami-news-runs']) {
      expect(screen.getByTestId(id)).toHaveClass('shrink-0', 'whitespace-nowrap');
    }
  });

  // 2026-10-21: hopping between news pages must not bury the screen they were opened from.
  it('a chip swap between news pages replaces the entry, so back returns to the conversation', () => {
    function Back() {
      const navigate = useNavigate();
      return <button type="button" data-testid="back" onClick={() => navigate(-1)} />;
    }
    const page = (id: string) => <><HamiNewsBar projectSlug="res" /><Back /><div data-testid={id} /></>;
    render(
      <MemoryRouter initialEntries={['/project/res/session/s1', '/project/res/notifications']} initialIndex={1}>
        <Routes>
          <Route path="/project/res/session/s1" element={<div data-testid="conversation" />} />
          <Route path="/project/res/notifications" element={page('notifications')} />
          <Route path="/project/res/runs" element={page('runs')} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByTestId('hami-news-runs'));
    fireEvent.click(screen.getByTestId('hami-news-runs'));
    fireEvent.click(screen.getByTestId('hami-news-notifications'));
    fireEvent.click(screen.getByTestId('hami-news-runs'));
    expect(screen.getByTestId('runs')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('back'));
    expect(screen.getByTestId('conversation')).toBeInTheDocument();
  });

  it('joins the dashboard room while shown', () => {
    const { unmount } = renderAt('/project/res/sessions');
    expect(emitMock).toHaveBeenCalledWith('dashboard:subscribe');
    unmount();
    expect(emitMock).toHaveBeenCalledWith('dashboard:unsubscribe');
  });
});
