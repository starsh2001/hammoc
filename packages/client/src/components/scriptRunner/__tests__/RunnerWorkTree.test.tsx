import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { RunnerInstanceDetail, RunnerInstanceRow, RunnerSessionSummary } from '@hammoc/shared';
import { RunnerWorkTree } from '../RunnerWorkTree';

const row = (instanceId: string, extra: Partial<RunnerInstanceRow> = {}): RunnerInstanceRow => ({
  instanceId,
  scriptName: 'workflow',
  displayName: instanceId === 'root' ? '기능 만들기' : instanceId,
  state: 'running',
  createdAt: '2026-10-05T00:00:00Z',
  ...extra,
});
const session = (
  sessionId: string,
  extra: Partial<RunnerSessionSummary> = {}
): RunnerSessionSummary => ({
  sessionId,
  title: sessionId,
  ownerInstanceId: 'root',
  isStreaming: false,
  isWaiting: false,
  hasPendingQuestion: false,
  runnerTurn: false,
  owned: true,
  ...extra,
});
const detail = (extra: Partial<RunnerInstanceDetail> = {}): RunnerInstanceDetail => ({
  instance: row('root'),
  hasFinalValue: false,
  ownedSessionIds: [],
  children: [],
  trace: [],
  traceAvailable: true,
  ...extra,
});
const release = vi.fn();

function view(value: RunnerInstanceDetail, busy = false, executionBlocked = false) {
  return (
    <MemoryRouter>
      <RunnerWorkTree
        detail={value}
        projectSlug="project"
        busy={busy}
        executionBlocked={executionBlocked}
        onReleaseSession={release}
      />
    </MemoryRouter>
  );
}
function task(id: string) {
  return screen
    .getAllByTestId('runner-work-task')
    .find((element) => element.dataset.instanceId === id)!;
}
function conversation(id: string) {
  return screen
    .getAllByTestId('runner-work-session')
    .find((element) => element.dataset.sessionId === id)!;
}
function toggle(id: string) {
  return screen
    .getAllByTestId('runner-work-toggle')
    .find((element) => element.dataset.instanceId === id)!;
}

describe('RunnerWorkTree', () => {
  it('puts each conversation under its actual task and expands all active descendant levels inline', () => {
    const child = row('child', { displayName: '구현', parentInstanceId: 'root' });
    const grandchild = row('grandchild', { displayName: '검증', parentInstanceId: 'child' });
    render(
      view(
        detail({
          children: [child],
          descendants: [child, grandchild],
          sessions: [
            session('planning', { title: '설계 대화' }),
            session('building', { title: '구현 대화', ownerInstanceId: 'child' }),
            session('checking', {
              title: '검증 대화',
              ownerInstanceId: 'grandchild',
              isStreaming: true,
            }),
          ],
        })
      )
    );
    expect(screen.getAllByTestId('runner-work-task')).toHaveLength(3);
    expect(screen.getAllByTestId('runner-work-session')).toHaveLength(3);
    expect(task('child')).toContainElement(task('grandchild'));
    expect(task('grandchild')).toContainElement(conversation('checking'));
    expect(task('child')).toContainElement(conversation('building'));
    expect(task('child')).not.toContainElement(conversation('planning'));
    expect(within(conversation('checking')).getByText('답변 작성 중')).toBeInTheDocument();
  });

  it('renders true forks as conversation children and links to the source across task boundaries', () => {
    render(
      view(
        detail({
          children: [row('child', { parentInstanceId: 'root' })],
          sessions: [
            session('source', { title: '원본 대화' }),
            session('fork', { title: '분기 대화', parentSessionId: 'source' }),
            session('cross-task', {
              title: '하위 작업 대화',
              ownerInstanceId: 'child',
              parentSessionId: 'source',
            }),
          ],
        })
      )
    );
    const sourceItem = conversation('source').parentElement!;
    expect(sourceItem).toContainElement(conversation('fork'));
    expect(sourceItem).not.toContainElement(conversation('cross-task'));
    expect(
      within(conversation('cross-task')).getByRole('link', { name: '원본 대화' })
    ).toHaveAttribute('href', '/project/project/session/source');
    expect(screen.getAllByTestId('runner-work-session')).toHaveLength(3);
  });

  it('opens a conversation straight from its card — no select step', () => {
    render(
      view(
        detail({
          sessions: [
            session('one', { title: '첫 대화', isStreaming: true }),
            session('two', { title: '둘째 대화' }),
          ],
        })
      )
    );
    for (const id of ['one', 'two']) {
      expect(within(conversation(id)).getByTestId('runner-work-session-link')).toHaveAttribute(
        'href',
        `/project/project/session/${id}`
      );
    }
    expect(screen.queryByRole('button', { pressed: true })).not.toBeInTheDocument();
  });

  it('uses readable fallback names without guessing conversation activity or unknown task ownership', () => {
    const uuid = 'a2b80731-53bc-4a65-92a0-b35cb3baf069';
    render(
      view(
        detail({
          ownedSessionIds: [uuid, 'trace-conversation'],
          trace: [
            {
              kind: 'session',
              order: 0,
              path: 'main.p0b1',
              seq: 0,
              action: 'created',
              sessionId: 'trace-conversation',
            },
          ],
        })
      )
    );
    expect(screen.queryByText(uuid)).not.toBeInTheDocument();
    expect(screen.queryByText('trace-conversation')).not.toBeInTheDocument();
    expect(conversation(uuid)).toHaveTextContent('대화 2');
    expect(conversation('trace-conversation')).toHaveTextContent('대화 1');
    expect(conversation(uuid)).toHaveAttribute('data-activity', 'unknown');
    expect(conversation('trace-conversation')).toHaveAttribute('data-activity', 'unknown');
    expect(screen.getByTestId('runner-work-unassigned')).toContainElement(conversation(uuid));
    expect(task('root')).not.toContainElement(conversation(uuid));
  });

  it('offers disconnect only on owned conversations — there is no pause to type (ISSUE-161)', () => {
    release.mockClear();
    render(
      view(
        detail({
          instance: row('root', { state: 'paused' }),
          sessions: [
            session('owned', { title: '자동 대화' }),
            session('free', { title: '직접 대화', owned: false }),
          ],
        })
      )
    );
    expect(screen.queryByRole('button', { name: /멈추고 입력/ })).not.toBeInTheDocument();
    expect(within(conversation('free')).queryByTestId('runner-work-release')).not.toBeInTheDocument();
    fireEvent.click(
      within(conversation('owned')).getByRole('button', { name: '자동 대화 · 러너 연결 끊기' })
    );
    expect(release).toHaveBeenCalledWith('owned');
    expect(conversation('free')).toHaveAttribute('data-activity', 'idle');
  });

  it('defaults completed tasks to folded but remembers a user expansion across live refreshes', () => {
    const complete = detail({
      instance: row('root', { state: 'completed' }),
      sessions: [session('saved', { title: '지난 대화', owned: false })],
    });
    const { rerender } = render(view(complete));
    expect(toggle('root')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('runner-work-session')).not.toBeInTheDocument();
    fireEvent.click(toggle('root'));
    expect(conversation('saved')).toBeInTheDocument();
    rerender(view({ ...complete, instance: { ...complete.instance, lastLog: '작업 완료' } }));
    expect(toggle('root')).toHaveAttribute('aria-expanded', 'true');
    expect(conversation('saved')).toBeInTheDocument();
  });

  it("shows a child task's booked auto-resume; the page's own run shows it in the control bar instead", () => {
    const fireAt = Date.now() + 3_600_000;
    render(
      view(
        detail({
          instance: row('root', { state: 'error-paused', autoResume: { scheduleId: 'a', fireAt } }),
          children: [row('child', { parentInstanceId: 'root', state: 'error-paused', autoResume: { scheduleId: 'b', fireAt } })],
        })
      )
    );
    expect(within(task('child')).getAllByTestId('runner-auto-resume-note')).toHaveLength(1);
    expect(screen.getAllByTestId('runner-auto-resume-note')).toHaveLength(1);
  });

  it('links a child task to its own details', () => {
    render(
      view(
        detail({
          children: [row('child', { parentInstanceId: 'root', state: 'error-paused' })],
          sessions: [session('owned', { ownerInstanceId: 'child' })],
        })
      )
    );
    expect(
      within(task('child')).getByRole('link', {
        name: 'child · 작업 상세',
      })
    ).toHaveAttribute('href', '/project/project/runner/child');
  });

  it('prioritizes actual pending questions and approval status over a stream flag', () => {
    render(
      view(
        detail({
          sessions: [
            session('streaming', { isStreaming: true }),
            session('approval', { isWaiting: true, isStreaming: true }),
            session('question', { hasPendingQuestion: true, isWaiting: true, isStreaming: true }),
          ],
        })
      )
    );
    expect(conversation('question')).toHaveAttribute('data-activity', 'question');
    expect(conversation('approval')).toHaveAttribute('data-activity', 'waiting');
    expect(conversation('approval')).toHaveTextContent('확인을 기다리는 중');
  });

  it('hangs a task started from a conversation of the run under that conversation, and links back from its own page', () => {
    const scripted = row('scripted', { displayName: '스크립트 하위', parentInstanceId: 'root' });
    const born = row('born', { displayName: 'card-backs #1', parentInstanceId: 'root', originSessionId: 'loop-1' });
    const { unmount } = render(
      view(
        detail({
          children: [scripted, born],
          descendants: [scripted, born],
          sessions: [session('loop-1', { title: '루프 1회차' })],
        })
      )
    );
    const startedHere = screen.getByTestId('runner-work-started-here');
    expect(startedHere).toHaveAttribute('data-session-id', 'loop-1');
    expect(within(startedHere).getByText('이 대화에서 시작한 작업')).toBeInTheDocument();
    expect(
      within(startedHere)
        .getAllByTestId('runner-work-task')
        .map((element) => element.dataset.instanceId)
    ).toEqual(['born']);
    // Shown once — under its conversation, not again in the parent's task list.
    expect(screen.getAllByTestId('runner-work-task').filter((el) => el.dataset.instanceId === 'born')).toHaveLength(1);
    expect(task('root')).toHaveTextContent('하위 작업 1개');
    unmount();

    // Its own page does not show the parent's conversations — it links back instead.
    render(view(detail({ instance: born })));
    const from = screen.getByTestId('runner-work-started-from');
    expect(from).toHaveTextContent('이 실행의 대화에서 시작됨');
    expect(within(from).getByRole('link')).toHaveAttribute('href', '/project/project/session/loop-1');
  });

  it('uses the conversation list status colors', () => {
    render(
      view(
        detail({
          sessions: [
            session('streaming', { isStreaming: true }),
            session('approval', { isWaiting: true }),
            session('question', { hasPendingQuestion: true }),
          ],
        })
      )
    );
    const statusDot = (id: string) => conversation(id).querySelector('span.rounded-full');
    expect(statusDot('streaming')).toHaveClass('bg-green-500');
    expect(statusDot('approval')).toHaveClass('bg-amber-400');
    expect(statusDot('question')).toHaveClass('bg-cyan-500');
  });
});

describe('RunnerWorkTree — RU-15.2 v2 #4', () => {
  it('a task that took over the conversation it was born from still shows — with that conversation inside it', () => {
    const born = row('born', { displayName: 'review #1', parentInstanceId: 'root', originSessionId: 'chat' });
    render(
      view(
        detail({
          children: [born],
          descendants: [born],
          sessions: [session('chat', { title: '리뷰 대화', ownerInstanceId: 'born' })],
          ownedSessionIds: ['chat'],
        })
      )
    );
    expect(task('born')).toBeDefined();
    expect(within(task('root')).getByText('review #1')).toBeInTheDocument();
    expect(within(task('born')).getByText('리뷰 대화')).toBeInTheDocument();
  });

  it('nor when a descendant of the task holds that conversation', () => {
    const born = row('born', { displayName: 'review #1', parentInstanceId: 'root', originSessionId: 'chat' });
    const kid = row('kid', { displayName: 'fix #1', parentInstanceId: 'born' });
    render(
      view(
        detail({
          children: [born],
          descendants: [born, kid],
          sessions: [session('chat', { title: '리뷰 대화', ownerInstanceId: 'kid' })],
        })
      )
    );
    expect(task('born')).toBeDefined();
    expect(within(task('kid')).getByText('리뷰 대화')).toBeInTheDocument();
  });

  it('sibling tasks that each took over the other one’s birth conversation all still show', () => {
    // RU-15.2.verify.v2 #4: B was born in S and C in S2; C now holds S and B holds S2.
    const b = row('b', { displayName: 'review B', parentInstanceId: 'root', originSessionId: 's' });
    const c = row('c', { displayName: 'review C', parentInstanceId: 'root', originSessionId: 's2' });
    render(
      view(
        detail({
          children: [b, c],
          descendants: [b, c],
          sessions: [
            session('s', { title: '대화 S', ownerInstanceId: 'c' }),
            session('s2', { title: '대화 S2', ownerInstanceId: 'b' }),
          ],
        })
      )
    );
    expect(task('b')).toBeDefined();
    expect(task('c')).toBeDefined();
    expect(conversation('s')).toBeDefined();
    expect(conversation('s2')).toBeDefined();
    // One of the two still hangs under the conversation it was born in.
    expect(screen.getAllByTestId('runner-work-started-here')).toHaveLength(1);
  });
});
