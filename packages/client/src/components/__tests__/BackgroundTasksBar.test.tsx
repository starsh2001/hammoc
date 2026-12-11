/**
 * BackgroundTasksBar (ISSUE-134).
 *
 * The defect this component exists for is an ABSENCE: the turn ends, the client's
 * pending counters reset, and work that is still running stops being represented
 * anywhere. So the assertions below are about when the bar is present and what it
 * says — including the two answers that are easy to get backwards: it must stay
 * hidden while a turn is streaming (the live pending bar owns that window), and
 * "no process matched" must be reported as an answer, not swallowed as an error.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { SessionBackgroundTasksResponse } from '@hammoc/shared';

import { BackgroundTasksBar } from '../BackgroundTasksBar';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${Object.entries(vars).map(([k, v]) => `${k}=${String(v)}`).join(',')}` : key,
    i18n: { language: 'en' },
  }),
}));

let isStreaming = false;

vi.mock('../../stores/messageStore', () => ({
  useMessageStore: (sel: (s: unknown) => unknown) =>
    sel({ currentProjectSlug: 'proj', currentSessionId: 'sess' }),
}));
vi.mock('../../stores/chatStore', () => ({
  useChatStore: (sel: (s: unknown) => unknown) => sel({ isStreaming }),
}));

const mockList = vi.fn();
const mockOutput = vi.fn();
const mockKill = vi.fn();
vi.mock('../../services/api/backgroundTasks', () => ({
  backgroundTasksApi: {
    list: (...a: unknown[]) => mockList(...a),
    output: (...a: unknown[]) => mockOutput(...a),
    kill: (...a: unknown[]) => mockKill(...a),
  },
}));

const RESPONSE: SessionBackgroundTasksResponse = {
  sessionId: 'sess',
  engineAlive: true,
  silenceThresholdMs: 600_000,
  tasks: [
    {
      toolUseId: 'tu_bg',
      toolName: 'Bash',
      description: 'Run the N=400 measurement',
      taskId: 'b1qdm1quj',
      outputPath: '/tmp/claude/proj/sess/tasks/b1qdm1quj.output',
      launchedAt: Date.now() - 300_000,
      liveness: 'running',
      lastOutputMs: Date.now() - 2_000,
      silentForMs: 2_000,
    },
  ],
};

beforeEach(() => {
  isStreaming = false;
  vi.clearAllMocks();
  mockList.mockResolvedValue(RESPONSE);
  mockOutput.mockResolvedValue({ toolUseId: 'tu_bg', tail: 'line 1\nline 2', totalBytes: 13, available: true });
  mockKill.mockResolvedValue({ toolUseId: 'tu_bg', matched: true, killedPids: [123], skippedPids: [] });
});

describe('BackgroundTasksBar', () => {
  it('shows the outstanding task once the turn is over', async () => {
    render(<BackgroundTasksBar />);
    expect(await screen.findByTestId('background-tasks-bar')).toBeTruthy();
    expect(screen.getByText('Run the N=400 measurement')).toBeTruthy();
  });

  it('stays hidden while a turn is streaming — the live pending bar owns that window', async () => {
    isStreaming = true;
    render(<BackgroundTasksBar />);
    await waitFor(() => expect(mockList).not.toHaveBeenCalled());
    expect(screen.queryByTestId('background-tasks-bar')).toBeNull();
  });

  it('renders nothing when the server reports no outstanding tasks', async () => {
    mockList.mockResolvedValue({ ...RESPONSE, tasks: [] });
    render(<BackgroundTasksBar />);
    await waitFor(() => expect(mockList).toHaveBeenCalled());
    expect(screen.queryByTestId('background-tasks-bar')).toBeNull();
  });

  it('loads the output tail when a row is expanded', async () => {
    render(<BackgroundTasksBar />);
    fireEvent.click(await screen.findByText('Run the N=400 measurement'));
    expect(await screen.findByText(/line 1/)).toBeTruthy();
    expect(mockOutput).toHaveBeenCalledWith('proj', 'sess', 'tu_bg');
  });

  it('reports "nothing matched" as an answer rather than a failure', async () => {
    // An in-engine agent owns no process. Treating that as an error would tell the user
    // the stop failed when in fact there was never anything to stop.
    mockKill.mockResolvedValue({ toolUseId: 'tu_bg', matched: false, killedPids: [], skippedPids: [] });
    render(<BackgroundTasksBar />);
    fireEvent.click(await screen.findByText('Run the N=400 measurement'));
    fireEvent.click(screen.getByTitle('backgroundTasks.kill'));
    expect(await screen.findByText('backgroundTasks.killNoProcess')).toBeTruthy();
  });

  it('kills the task the row belongs to and refreshes the list', async () => {
    render(<BackgroundTasksBar />);
    await screen.findByText('Run the N=400 measurement');
    fireEvent.click(screen.getByTitle('backgroundTasks.kill'));
    await waitFor(() => expect(mockKill).toHaveBeenCalledWith('proj', 'sess', 'tu_bg'));
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
  });

  it('disables the stop action for an unreachable task', async () => {
    mockList.mockResolvedValue({
      ...RESPONSE,
      engineAlive: false,
      tasks: [{ ...RESPONSE.tasks[0], liveness: 'gone', lastOutputMs: null, silentForMs: null }],
    });
    render(<BackgroundTasksBar />);
    await screen.findByTestId('background-tasks-bar');
    expect((screen.getByTitle('backgroundTasks.kill') as HTMLButtonElement).disabled).toBe(true);
  });

  // RU-03.2.1 v2 verify16 #25 — the title used to say "still running" whatever the
  // rows said, so an engine-death row read "still running … ended with the engine".
  describe('title follows the row verdicts (verify16 #25)', () => {
    const task = RESPONSE.tasks[0];
    const titleText = async () =>
      (await screen.findByTestId('background-tasks-bar')).querySelector('p')!.textContent ?? '';

    it('does not claim "still running" when no row is running', async () => {
      mockList.mockResolvedValue({
        ...RESPONSE,
        engineAlive: false,
        tasks: [
          { ...task, toolUseId: 'a', liveness: 'gone', lastOutputMs: null, silentForMs: null },
          { ...task, toolUseId: 'b', liveness: 'unknown', lastOutputMs: null, silentForMs: null },
        ],
      });
      render(<BackgroundTasksBar />);
      const title = await titleText();
      expect(title).toContain('backgroundTasks.titleUnconfirmed:count=2');
      expect(title).not.toContain('backgroundTasks.title:');
    });

    it('counts only running/silent rows as running in a mixed list', async () => {
      mockList.mockResolvedValue({
        ...RESPONSE,
        tasks: [
          { ...task, toolUseId: 'a' },
          { ...task, toolUseId: 'b', liveness: 'silent', silentForMs: 900_000 },
          { ...task, toolUseId: 'c', liveness: 'unknown', lastOutputMs: null, silentForMs: null },
        ],
      });
      render(<BackgroundTasksBar />);
      expect(await titleText()).toContain('backgroundTasks.titleMixed:count=3,running=2');
    });

    it('keeps the "still running" title when every row is running', async () => {
      render(<BackgroundTasksBar />);
      expect(await titleText()).toContain('backgroundTasks.title:count=1');
    });
  });

  // RU-03.2.1 v2 verify16 #26 — the stop button sits on the collapsed line but its
  // answer was drawn only inside the expanded body, so a collapsed row gave none.
  describe('stop result is visible on a collapsed row (verify16 #26)', () => {
    it('shows "nothing matched" without expanding the row', async () => {
      mockKill.mockResolvedValue({ toolUseId: 'tu_bg', matched: false, killedPids: [], skippedPids: [] });
      render(<BackgroundTasksBar />);
      await screen.findByText('Run the N=400 measurement');
      fireEvent.click(screen.getByTitle('backgroundTasks.kill'));
      expect(await screen.findByText('backgroundTasks.killNoProcess')).toBeTruthy();
      expect(mockOutput).not.toHaveBeenCalled(); // still collapsed
    });

    it('shows a failed stop on a collapsed row, marked as a failure', async () => {
      mockKill.mockRejectedValue(new Error('boom'));
      render(<BackgroundTasksBar />);
      await screen.findByText('Run the N=400 measurement');
      fireEvent.click(screen.getByTitle('backgroundTasks.kill'));
      const note = await screen.findByText('backgroundTasks.killFailed');
      expect(note.className).toContain('text-red-600');
    });
  });

  // RU-03.2.1 v2 #33 — the server reflects a successful stop at once, so the
  // re-read right after it no longer lists the task. The answer used to live in
  // the row and vanished with it (and the whole bar) within tens of ms.
  describe('a successful stop stays visible after the row leaves the list (#33)', () => {
    it('keeps the answer and the bar when the re-read comes back empty, then drops both after the linger window', async () => {
      mockList.mockResolvedValueOnce(RESPONSE).mockResolvedValue({ ...RESPONSE, tasks: [] });
      render(<BackgroundTasksBar />);
      await screen.findByText('Run the N=400 measurement');

      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        fireEvent.click(screen.getByTitle('backgroundTasks.kill'));
        await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
        // The re-read has landed (empty list) and the answer is still on screen.
        const note = await screen.findByText('backgroundTasks.killed:count=1');
        expect(note.getAttribute('data-testid')).toBe('background-task-kill-note');
        expect(screen.getByTestId('background-tasks-bar')).toBeTruthy();
        expect(screen.getByTestId('background-task-stopped').textContent).toContain('Run the N=400 measurement');

        await act(async () => { vi.advanceTimersByTime(15_100); });
        expect(screen.queryByText('backgroundTasks.killed:count=1')).toBeNull();
        expect(screen.queryByTestId('background-tasks-bar')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the stopped task\'s answer while the other task stays listed', async () => {
      const other = { ...RESPONSE.tasks[0], toolUseId: 'tu_other', description: 'Watch the build' };
      mockList
        .mockResolvedValueOnce({ ...RESPONSE, tasks: [RESPONSE.tasks[0], other] })
        .mockResolvedValue({ ...RESPONSE, tasks: [other] });
      render(<BackgroundTasksBar />);
      await screen.findByText('Watch the build');

      fireEvent.click(screen.getAllByTitle('backgroundTasks.kill')[0]);
      await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getAllByTitle('backgroundTasks.kill')).toHaveLength(1));
      expect(screen.getByText('backgroundTasks.killed:count=1')).toBeTruthy();
      expect(screen.getByTestId('background-task-stopped').textContent).toContain('Run the N=400 measurement');
      expect(screen.getByText('Watch the build')).toBeTruthy();
    });
  });
});
