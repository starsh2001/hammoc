/**
 * NextStepRecommender Tests — Story 61.13: the card now reads its judgment from @hammoc/shared
 * through the client translation layer; these pin the behavior the methodology tool mirrors:
 * start-dev moves the story to In Progress before sending, still sends when that move fails,
 * and every other step sends without touching the status.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { BmadStatusResponse, RunnerInstanceRow, SessionOriginEntry } from '@hammoc/shared';
import type { DashboardLaunches } from '../../../hooks/useDashboardLaunches';
import { NextStepRecommender } from '../NextStepRecommender';
import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';
import { boardApi } from '../../../services/api/board.js';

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

const data: BmadStatusResponse = {
  config: {},
  documents: {
    prd: { exists: true, path: 'docs/prd.md' },
    architecture: { exists: true, path: 'docs/architecture.md' },
    supplementary: [],
  },
  auxiliaryDocuments: [],
  epics: [
    {
      number: 5,
      name: 'Search',
      stories: [
        { file: '5.1.story.md', status: 'Done', title: 'Index' },
        { file: '5.2.story.md', status: 'Approved', title: 'Query' },
      ],
    },
  ],
};

const renderCard = () => render(<NextStepRecommender data={data} projectSlug="proj" engine="codex" />);

describe('NextStepRecommender', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('start-dev moves the story to In Progress, then sends the develop step and navigates', async () => {
    renderCard();
    fireEvent.click(screen.getByText('개발 시작'));
    await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalledTimes(1));
    // RU-04.2.1 v2 #3: on the condition that the story still has the status shown.
    expect(boardApi.updateStoryStatus).toHaveBeenCalledWith('proj', 'story-5.2', 'In Progress', 'Approved');
    expect(vi.mocked(boardApi.updateStoryStatus).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(startSessionWithPrompt).mock.invocationCallOrder[0],
    );
    expect(startSessionWithPrompt).toHaveBeenCalledWith({ projectSlug: 'proj', prompt: '%develop-story 5.2', followUps: undefined, engine: 'codex', origin: 'bmad:start-dev:5.2' });
    expect(mockNavigate).toHaveBeenCalledWith('/project/proj/session/mock-uuid-1234');
  });

  it('still sends when the status change fails', async () => {
    vi.mocked(boardApi.updateStoryStatus).mockRejectedValueOnce(new Error('locked'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderCard();
    fireEvent.click(screen.getByText('개발 시작'));
    await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalledTimes(1));
    expect(startSessionWithPrompt).toHaveBeenCalledWith(expect.objectContaining({ prompt: '%develop-story 5.2' }));
    warn.mockRestore();
  });

  it('other steps send without touching the status', async () => {
    renderCard();
    fireEvent.click(screen.getByText('스토리 검증'));
    await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalledTimes(1));
    expect(boardApi.updateStoryStatus).not.toHaveBeenCalled();
    expect(startSessionWithPrompt).toHaveBeenCalledWith(expect.objectContaining({ prompt: '%validate-story 5.2' }));
  });
});

describe('NextStepRecommender — work already going', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const session = (over: Partial<SessionOriginEntry> = {}): SessionOriginEntry => ({
    sessionId: 'running-1',
    origin: 'bmad:start-dev:5.2',
    startedAt: new Date().toISOString(),
    isStreaming: true,
    ...over,
  });
  const run = (over: Partial<RunnerInstanceRow> = {}): RunnerInstanceRow => ({
    instanceId: 'run-1',
    scriptName: null,
    displayName: 'bmad-auto #3',
    label: 'bmad-auto',
    createdAt: '2026-10-22T00:00:00.000Z',
    state: 'paused',
    ...over,
  });
  const forgetSession = vi.fn(async () => undefined);
  const renderWith = (launches: Omit<DashboardLaunches, 'forgetSession'>, status: BmadStatusResponse = data) =>
    render(
      <MemoryRouter>
        <NextStepRecommender data={status} projectSlug="proj" launches={{ ...launches, forgetSession }} />
      </MemoryRouter>
    );

  it('a running conversation: the step opens it instead of starting again', () => {
    renderWith({ runs: [], sessions: [session()] });
    // Running: every step of the same story names it (the story is one piece of work).
    const notes = screen.getAllByTestId('launched-work-note');
    expect(notes[0]).toHaveTextContent('이 작업의 대화가 진행 중이에요');
    expect(screen.getAllByTestId('launched-work-hint')[0]).toHaveTextContent('새로 시작하지 않고 이 대화를 열어요');
    expect(screen.queryByTestId('launched-work-forget')).not.toBeInTheDocument(); // a running one is not stalled

    fireEvent.click(screen.getByText('개발 시작'));
    expect(startSessionWithPrompt).not.toHaveBeenCalled();
    expect(boardApi.updateStoryStatus).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/project/proj/session/running-1');
  });

  it('several conversations: all are listed and the running one opens first', () => {
    renderWith({
      runs: [],
      sessions: [
        session({ sessionId: 'newer-ended', isStreaming: undefined, origin: 'bmad:start-dev:5.2' }),
        session({ sessionId: 'older-running' }),
      ],
    });
    fireEvent.click(screen.getByText('개발 시작'));
    expect(mockNavigate).toHaveBeenCalledWith('/project/proj/session/older-running');
  });

  it('a live bmad-auto run shows above the steps and a step asks first, then starts on confirm', async () => {
    renderWith({ runs: [run(), run({ instanceId: 'done', state: 'completed' })], sessions: [] });
    expect(screen.getByTestId('bmad-next-loop-active')).toHaveTextContent('bmad-auto #3');
    fireEvent.click(screen.getByText('개발 시작'));
    expect(startSessionWithPrompt).not.toHaveBeenCalled();
    expect(screen.getByTestId('launched-work-confirm-list')).toHaveTextContent('bmad-auto #3');
    fireEvent.click(screen.getByText('그래도 시작'));
    await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalledTimes(1));
  });

  it('cancelling the overlap question starts nothing', () => {
    renderWith({ runs: [run()], sessions: [] });
    fireEvent.click(screen.getByText('개발 시작'));
    fireEvent.click(screen.getByText('취소'));
    expect(startSessionWithPrompt).not.toHaveBeenCalled();
    expect(screen.queryByTestId('launched-work-confirm-list')).not.toBeInTheDocument();
  });

  it('nothing going: no note, and the step starts at once', async () => {
    renderWith({ runs: [run({ state: 'aborted' })], sessions: [session({ origin: 'bmad:review-story:5.9' })] });
    expect(screen.queryByTestId('launched-work-note')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('개발 시작'));
    await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalledTimes(1));
  });

  describe('an ended conversation whose step has not moved', () => {
    const ended = session({ sessionId: 'dev-1', isStreaming: undefined, startedAt: '2026-01-01T00:00:00.000Z' });
    const inProgress: BmadStatusResponse = {
      ...data,
      epics: [{ ...data.epics[0], stories: [{ file: '5.2.story.md', status: 'In Progress', title: 'Query' }] }],
    };

    it('is a warning with stop tracking, and the step opens it (start-dev counts as the continue-dev it became)', () => {
      renderWith({ runs: [], sessions: [ended] }, inProgress);
      const note = screen.getByTestId('launched-work-note');
      expect(note).toHaveAttribute('data-stalled', 'true');
      expect(note).toHaveTextContent('끝났는데 단계가 그대로예요');

      fireEvent.click(screen.getByTestId('launched-work-forget'));
      expect(forgetSession).toHaveBeenCalledWith('dev-1');
    });

    it('stops counting once the step moved on', () => {
      const inReview: BmadStatusResponse = {
        ...data,
        epics: [{ ...data.epics[0], stories: [{ file: '5.2.story.md', status: 'Review', title: 'Query' }] }],
      };
      renderWith({ runs: [], sessions: [ended] }, inReview);
      expect(screen.queryByTestId('launched-work-note')).not.toBeInTheDocument();
    });
  });
});
