/**
 * RU-04.2.1 v2 verdict regressions (Story 65.4) — the BMad next-step card's
 * launch: the start in flight (#1), the status write a stale screen must not
 * win (#2 · #3), work not known yet (#5), the overlap confirm (#9) and a
 * re-review told from the stalled one by its round (#10).
 */

import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { BmadStatusResponse, RunnerInstanceRow } from '@hammoc/shared';
import { toast } from 'sonner';
import type { DashboardLaunches } from '../../../hooks/useDashboardLaunches';
import { NextStepRecommender } from '../NextStepRecommender';
import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';
import { boardApi } from '../../../services/api/board.js';
import { ApiError } from '../../../services/api/client';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'mock-uuid-1234'),
}));

vi.mock('../../../services/api/board.js', () => ({
  boardApi: { updateStoryStatus: vi.fn(async () => undefined) },
}));

vi.mock('sonner', () => ({ toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() } }));

const statusWith = (stories: BmadStatusResponse['epics'][number]['stories'], number: number | string = 5): BmadStatusResponse => ({
  config: {},
  documents: {
    prd: { exists: true, path: 'docs/prd.md' },
    architecture: { exists: true, path: 'docs/architecture.md' },
    supplementary: [],
  },
  auxiliaryDocuments: [],
  epics: [{ number, name: 'Epic', stories }],
});

const approved = statusWith([{ file: '5.2.story.md', status: 'Approved', title: 'Query' }]);

const run = (over: Partial<RunnerInstanceRow> = {}): RunnerInstanceRow => ({
  instanceId: 'run-1',
  scriptName: null,
  displayName: 'bmad-auto #3',
  label: 'bmad-auto',
  createdAt: '2026-10-22T00:00:00.000Z',
  state: 'running',
  ...over,
});

const launchesWith = (over: Partial<DashboardLaunches>): DashboardLaunches => ({
  runs: [],
  sessions: [],
  forgetSession: vi.fn(async () => undefined),
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('RU-04.2.1 v2 — BMad next-step launch', () => {
  it('#1 a second click while start-dev waits on its status change starts nothing more', async () => {
    let release!: () => void;
    vi.mocked(boardApi.updateStoryStatus).mockImplementationOnce(
      () => new Promise((resolve) => { release = () => resolve({ message: 'ok' }); }),
    );
    render(<NextStepRecommender data={approved} projectSlug="proj" />);

    fireEvent.click(screen.getByText('개발 시작'));
    fireEvent.click(screen.getByText('개발 시작'));
    await act(async () => release());

    await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalledTimes(1));
    expect(boardApi.updateStoryStatus).toHaveBeenCalledTimes(1);
  });

  it('#2 a standalone BS story is moved by its board id', async () => {
    render(<NextStepRecommender data={statusWith([{ file: 'BS-42.example.md', status: 'Approved', title: 'Ex' }], 'BS')} projectSlug="proj" />);

    fireEvent.click(screen.getByText('개발 시작'));

    await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalledTimes(1));
    expect(boardApi.updateStoryStatus).toHaveBeenCalledWith('proj', 'story-BS-42', 'In Progress', 'Approved');
    expect(startSessionWithPrompt).toHaveBeenCalledWith(expect.objectContaining({ prompt: '%develop-story BS-42' }));
  });

  it('#3 when the story moved since the screen showed it, nothing starts and the status is read again', async () => {
    vi.mocked(boardApi.updateStoryStatus).mockRejectedValueOnce(
      new ApiError(409, 'STORY_STATUS_CONFLICT', 'moved'),
    );
    const onRefresh = vi.fn();
    render(<NextStepRecommender data={approved} projectSlug="proj" onRefresh={onRefresh} />);

    fireEvent.click(screen.getByText('개발 시작'));

    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(boardApi.updateStoryStatus).toHaveBeenCalledWith('proj', 'story-5.2', 'In Progress', 'Approved');
    expect(startSessionWithPrompt).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });

  it('#5 while the run or conversation list is not known yet, a step starts nothing', () => {
    render(
      <MemoryRouter>
        <NextStepRecommender data={approved} projectSlug="proj" launches={launchesWith({ runs: null })} />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByText('개발 시작'));

    expect(startSessionWithPrompt).not.toHaveBeenCalled();
    expect(boardApi.updateStoryStatus).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalled();
  });

  it('#9 confirming the overlap starts nothing when the step stopped being offered meanwhile', () => {
    const launches = launchesWith({ runs: [run()] });
    const { rerender } = render(
      <MemoryRouter>
        <NextStepRecommender data={approved} projectSlug="proj" launches={launches} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('스토리 검증'));
    expect(screen.getByTestId('launched-work-confirm-list')).toBeInTheDocument();

    // The loop moved the story on while the question was open.
    rerender(
      <MemoryRouter>
        <NextStepRecommender
          data={statusWith([{ file: '5.2.story.md', status: 'In Progress', title: 'Query' }])}
          projectSlug="proj"
          launches={launches}
        />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('그래도 시작'));

    expect(startSessionWithPrompt).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalled();
  });

  it('#9 confirming the overlap starts nothing when a refresh began meanwhile', () => {
    const launches = launchesWith({ runs: [run()] });
    const { rerender } = render(
      <MemoryRouter>
        <NextStepRecommender data={approved} projectSlug="proj" launches={launches} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('스토리 검증'));
    rerender(
      <MemoryRouter>
        <NextStepRecommender data={approved} projectSlug="proj" launches={launches} isRefreshing />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('그래도 시작'));

    expect(startSessionWithPrompt).not.toHaveBeenCalled();
  });
});

describe('RU-04.2.1 v2 #10 — a re-review is a new round, not a stalled one', () => {
  // QA asked for fixes, Dev applied them: the step is the re-review again (same action id).
  const reReview = (revision: string) =>
    statusWith([{ file: '5.2.story.md', status: 'Review', title: 'Query', gateResult: 'CONCERNS', gateFixState: 'applied', revision }]);
  const ended = (round: string | undefined) => ({
    sessionId: 'qa-1',
    origin: 'bmad:review-fixed:5.2',
    ...(round !== undefined && { round }),
    startedAt: '2026-10-22T00:00:00.000Z',
  });
  const renderWith = (revision: string, round: string | undefined) =>
    render(
      <MemoryRouter>
        <NextStepRecommender data={reReview(revision)} projectSlug="proj" launches={launchesWith({ sessions: [ended(round)] })} />
      </MemoryRouter>,
    );

  it('the previous round\'s finished review is not shown as stalled, and the button starts a new review', () => {
    // The first re-review wrote its QA Results (revision r1 → r2); fixes followed.
    renderWith('r2', 'rev:r1');

    expect(screen.queryByTestId('launched-work-note')).toBeNull();
    fireEvent.click(screen.getByText('QA 리뷰 요청'));
    expect(startSessionWithPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ origin: 'bmad:review-fixed:5.2', originRound: 'rev:r2' }),
    );
  });

  it('a review that ended without writing the story is still the stalled one', () => {
    renderWith('r2', 'rev:r2');

    expect(screen.getByTestId('launched-work-note').getAttribute('data-stalled')).toBe('true');
  });

  it('an older record without a round still counts on the step alone', () => {
    renderWith('r2', undefined);

    expect(screen.getByTestId('launched-work-note').getAttribute('data-stalled')).toBe('true');
  });
});
