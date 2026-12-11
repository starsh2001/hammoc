/**
 * AutoResumeBanner tests (Story 50.4, Task 3).
 *
 * The branch table under test:
 *   scheduled / already-scheduled (future fireAt) → banner + cancel
 *   scheduled with a PAST fireAt                  → nothing (Task 3.3 freshness line)
 *   skipped-unresolved / skipped-create-refused   → notice
 *   disabled / not-eligible-codex / null          → nothing (OFF-state parity)
 * plus the one-shot delayed re-query (SM Decision 6 — never a polling loop).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { AutoResumeDecisionResponse } from '@hammoc/shared';
import { AutoResumeBanner } from '../AutoResumeBanner';
import { ApiError } from '../../services/api/client';

const mockDecision = vi.fn();
const mockCancel = vi.fn();
vi.mock('../../services/api/promptSchedulesApi', () => ({
  promptSchedulesApi: {
    autoResumeDecision: (params: unknown) => mockDecision(params),
    cancel: (id: string) => mockCancel(id),
  },
}));

function renderBanner() {
  return render(
    <MemoryRouter initialEntries={['/project/alpha/session/s-1']}>
      <Routes>
        <Route path="/project/:projectSlug/session/:sessionId" element={<AutoResumeBanner />} />
      </Routes>
    </MemoryRouter>,
  );
}

function response(decision: AutoResumeDecisionResponse['decision']): AutoResumeDecisionResponse {
  return { decision, serverTimezone: 'Asia/Seoul' };
}

describe('AutoResumeBanner (Story 50.4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCancel.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders the scheduled banner with a cancel button (session+queue keys sent)', async () => {
    mockDecision.mockResolvedValue(
      response({ outcome: 'scheduled', fireAt: Date.now() + 3_600_000, entryId: 'e-1' }),
    );
    renderBanner();
    await waitFor(() => expect(screen.getByTestId('auto-resume-banner')).toBeInTheDocument());
    expect(mockDecision).toHaveBeenCalledWith({ sessionId: 's-1', projectSlug: 'alpha' });
    expect(screen.getByTestId('auto-resume-banner-cancel')).toBeInTheDocument();
    // AC4: the banner names the server timezone next to the time.
    expect(screen.getByTestId('auto-resume-banner').textContent).toContain('Asia/Seoul');
  });

  it('renders already-scheduled identically to scheduled (same entryId/fireAt payload)', async () => {
    mockDecision.mockResolvedValue(
      response({ outcome: 'already-scheduled', fireAt: Date.now() + 3_600_000, entryId: 'e-2' }),
    );
    renderBanner();
    await waitFor(() => expect(screen.getByTestId('auto-resume-banner')).toBeInTheDocument());
  });

  it('cancel button cancels the ledger entry and flips to the cancelled state', async () => {
    mockDecision.mockResolvedValue(
      response({ outcome: 'scheduled', fireAt: Date.now() + 3_600_000, entryId: 'e-1' }),
    );
    renderBanner();
    await waitFor(() => expect(screen.getByTestId('auto-resume-banner-cancel')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('auto-resume-banner-cancel'));
    await waitFor(() => expect(mockCancel).toHaveBeenCalledWith('e-1'));
    await waitFor(() => expect(screen.getByTestId('auto-resume-banner-cancelled')).toBeInTheDocument());
    expect(screen.queryByTestId('auto-resume-banner-cancel')).not.toBeInTheDocument();
  });

  it('RU-13.3 v2 #4: a failed cancel keeps the reservation shown with its button and says so', async () => {
    mockDecision.mockResolvedValue(
      response({ outcome: 'scheduled', fireAt: Date.now() + 3_600_000, entryId: 'e-1' }),
    );
    for (const failure of [
      new TypeError('Failed to fetch'),
      new ApiError(500, 'INTERNAL_ERROR', 'boom'),
      new ApiError(409, 'PROJECT_RELOCATING', 'moving'),
    ]) {
      mockCancel.mockRejectedValueOnce(failure);
      const { unmount } = renderBanner();
      await waitFor(() => expect(screen.getByTestId('auto-resume-banner-cancel')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('auto-resume-banner-cancel'));
      await waitFor(() => expect(screen.getByTestId('auto-resume-banner-cancel-error')).toBeInTheDocument());
      expect(screen.queryByTestId('auto-resume-banner-cancelled')).not.toBeInTheDocument();
      expect(screen.getByTestId('auto-resume-banner-cancel')).toBeEnabled();
      unmount();
    }
  });

  it('RU-13.3 v2 #4: a reservation already gone (404 / not-active 409) reads as cancelled', async () => {
    mockDecision.mockResolvedValue(
      response({ outcome: 'scheduled', fireAt: Date.now() + 3_600_000, entryId: 'e-1' }),
    );
    for (const gone of [
      new ApiError(404, 'SCHEDULE_NOT_FOUND', 'gone'),
      new ApiError(409, 'SCHEDULE_NOT_ACTIVE', 'done'),
    ]) {
      mockCancel.mockRejectedValueOnce(gone);
      const { unmount } = renderBanner();
      await waitFor(() => expect(screen.getByTestId('auto-resume-banner-cancel')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('auto-resume-banner-cancel'));
      await waitFor(() => expect(screen.getByTestId('auto-resume-banner-cancelled')).toBeInTheDocument());
      unmount();
    }
  });

  it('suppresses a scheduled decision whose fireAt is already past (Task 3.3)', async () => {
    mockDecision.mockResolvedValue(
      response({ outcome: 'scheduled', fireAt: Date.now() - 60_000, entryId: 'e-1' }),
    );
    renderBanner();
    await waitFor(() => expect(mockDecision).toHaveBeenCalled());
    expect(screen.queryByTestId('auto-resume-banner')).not.toBeInTheDocument();
  });

  it.each(['skipped-unresolved', 'skipped-create-refused'] as const)(
    'renders the not-scheduled notice for %s (hard constraint 3, visible half)',
    async (outcome) => {
      mockDecision.mockResolvedValue(response({ outcome, reason: 'because' }));
      renderBanner();
      await waitFor(() =>
        expect(screen.getByTestId('auto-resume-banner-skipped')).toBeInTheDocument(),
      );
      expect(screen.queryByTestId('auto-resume-banner')).not.toBeInTheDocument();
    },
  );

  it('RU-13.3 v2 #38: a ledger refusal is worded from its kind, never the server\'s English reason', async () => {
    mockDecision.mockResolvedValue(
      response({ outcome: 'skipped-create-refused', reason: 'reservation refused by the ledger: cap', refusal: 'cap' }),
    );
    renderBanner();
    await waitFor(() => expect(screen.getByTestId('auto-resume-banner-skipped')).toBeInTheDocument());
    const text = screen.getByTestId('auto-resume-banner-skipped').textContent ?? '';
    expect(text).not.toContain('refused by the ledger');
    expect(text).not.toContain('autoResume.');
    expect(text).toBe('자동 재개를 걸지 않았습니다: 활성 예약이 이미 최대 개수입니다');
  });

  it.each(['disabled', 'not-eligible-codex'] as const)(
    'renders NOTHING for %s (OFF-state card identical to pre-Epic-50)',
    async (outcome) => {
      mockDecision.mockResolvedValue(response({ outcome }));
      renderBanner();
      await waitFor(() => expect(mockDecision).toHaveBeenCalled());
      expect(screen.queryByTestId('auto-resume-banner')).not.toBeInTheDocument();
      expect(screen.queryByTestId('auto-resume-banner-skipped')).not.toBeInTheDocument();
    },
  );

  it('re-queries exactly once after a null first look, then settles (SM Decision 6)', async () => {
    vi.useFakeTimers();
    mockDecision
      .mockResolvedValueOnce(response(null))
      .mockResolvedValueOnce(
        response({ outcome: 'scheduled', fireAt: Date.now() + 3_600_000, entryId: 'e-9' }),
      );
    renderBanner();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockDecision).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('auto-resume-banner')).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(mockDecision).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('auto-resume-banner')).toBeInTheDocument();
  });

  it('two nulls settle as no banner — no third query ever fires (no polling loop)', async () => {
    vi.useFakeTimers();
    mockDecision.mockResolvedValue(response(null));
    renderBanner();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(mockDecision).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('auto-resume-banner')).not.toBeInTheDocument();
  });
});
