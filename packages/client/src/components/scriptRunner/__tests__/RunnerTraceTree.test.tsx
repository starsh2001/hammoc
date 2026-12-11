/**
 * Story 54.3 Task 8.9 — the execution tree: parallel branches grouped and
 * indented by path, live child = detail link, dry-run child = nested subtree,
 * session links only for live trees, response preview toggle.
 */

import { render, screen, within, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect } from 'vitest';
import type { RunnerTraceNode } from '@hammoc/shared';
import { RunnerTraceTree } from '../RunnerTraceTree';

const call = (
  order: number,
  path: string,
  prompt: string,
  extra: Partial<RunnerTraceNode> = {}
): RunnerTraceNode =>
  ({
    kind: 'call',
    order,
    path,
    seq: order,
    prompt,
    status: 'completed',
    response: `r:${prompt}`,
    resends: 0,
    ...extra,
  }) as RunnerTraceNode;

function renderTree(nodes: RunnerTraceNode[], mode: 'live' | 'dry-run' = 'live') {
  return render(
    <MemoryRouter>
      <RunnerTraceTree nodes={nodes} mode={mode} projectSlug="proj" />
    </MemoryRouter>
  );
}

describe('RunnerTraceTree', () => {
  it('groups parallel branch nodes under an indented branch at its first node, in order', () => {
    renderTree([
      call(0, 'main', 'before'),
      call(2, 'main.p0b1', 'b1-first'),
      call(1, 'main.p0b0', 'b0-first'),
      call(3, 'main.p0b0', 'b0-second'),
      call(4, 'main', 'after'),
    ]);
    const branches = screen.getAllByTestId('runner-trace-branch');
    expect(branches.map((b) => b.getAttribute('data-path'))).toEqual(['main.p0b0', 'main.p0b1']);
    expect(within(branches[0]).getByText('b0-first')).toBeInTheDocument();
    expect(within(branches[0]).getByText('b0-second')).toBeInTheDocument();
    expect(within(branches[1]).getByText('b1-first')).toBeInTheDocument();
    // Main-path nodes stay outside every branch group.
    for (const b of branches) expect(within(b).queryByText('after')).not.toBeInTheDocument();
    expect(screen.getByText('동시 작업 1')).toBeInTheDocument();
    expect(screen.queryByText(/p0b0/)).not.toBeInTheDocument();
  });

  it('a live child links to its detail; session nodes link to the chat', () => {
    renderTree([
      {
        kind: 'session',
        order: 0,
        path: 'main',
        seq: 0,
        action: 'created',
        sessionId: 'sess-12345678-abc',
      },
      {
        kind: 'child',
        order: 1,
        path: 'main',
        seq: 0,
        scriptName: 'kid',
        args: {},
        childInstanceId: 'child-1',
      },
    ]);
    expect(screen.getByTestId('runner-trace-child-link')).toHaveAttribute(
      'href',
      '/project/proj/runner/child-1'
    );
    expect(screen.getByTestId('runner-trace-child-link')).toHaveTextContent('작업 상세');
    // RU-15.2 v2 #22: the padded press box must fit the row's layout height
    // — a negative vertical margin cancelling the padding painted it past the
    // row, and the trace's scroll box counted that as overflow (a scrollbar
    // on a one-line trace). jsdom does not lay out, so pin the classes.
    expect(screen.getByTestId('runner-trace-child-link').className).not.toMatch(/(^|\s)(\w+:)*-m[ytb]?-/);
    expect(screen.getByText('하위 작업 kid')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '대화 보기' })).toHaveAttribute(
      'href',
      '/project/proj/session/sess-12345678-abc'
    );
    // No state known for the child → no badge.
    expect(screen.queryByTestId('runner-state-badge')).not.toBeInTheDocument();
  });

  it('a live child row shows its state badge when the detail passes the child states', () => {
    render(
      <MemoryRouter>
        <RunnerTraceTree
          nodes={[
            {
              kind: 'child',
              order: 0,
              path: 'main',
              seq: 0,
              scriptName: 'kid',
              args: {},
              childInstanceId: 'child-1',
            },
          ]}
          mode="live"
          projectSlug="proj"
          childStates={new Map([['child-1', { state: 'paused' as const }]])}
        />
      </MemoryRouter>
    );
    expect(screen.getByTestId('runner-state-badge')).toHaveAttribute('data-state', 'paused');
    expect(screen.getByTestId('runner-state-badge')).toHaveTextContent('일시정지됨');
  });

  it("a live child's badge takes its stop reason — a turn its conversation stopped is a hold (RU-15.2 v2 #15)", () => {
    const child = (id: string) => ({
      kind: 'child' as const,
      order: 0,
      path: 'main',
      seq: 0,
      scriptName: id,
      args: {},
      childInstanceId: id,
    });
    render(
      <MemoryRouter>
        <RunnerTraceTree
          nodes={[child('stopped'), { ...child('broken'), order: 1, seq: 1 }]}
          mode="live"
          projectSlug="proj"
          childStates={
            new Map([
              ['stopped', { state: 'error-paused' as const, stateReason: 'SCRIPT_RUNNER_TURN_STOPPED: the turn on session s1 was stopped from its conversation before it answered' }],
              ['broken', { state: 'error-paused' as const, stateReason: 'SCRIPT_ERROR: boom' }],
            ])
          }
        />
      </MemoryRouter>
    );
    const [stopped, broken] = screen.getAllByTestId('runner-state-badge');
    expect(stopped).toHaveAttribute('data-state', 'error-paused');
    expect(stopped).toHaveAttribute('data-tone', 'paused');
    expect(stopped.className).toMatch(/bg-amber-100/);
    expect(broken).toHaveAttribute('data-tone', 'error-paused');
    expect(broken.className).toMatch(/bg-red-100/);
  });

  it('a dry-run child nests its subtree and sessions are not links', () => {
    renderTree(
      [
        { kind: 'session', order: 0, path: 'main', seq: 0, action: 'created', sessionId: 'mock-1' },
        {
          kind: 'child',
          order: 1,
          path: 'main',
          seq: 0,
          scriptName: 'kid',
          args: {},
          childInstanceId: 'c',
          nodes: [call(2, 'main', 'inside-child')],
        },
      ],
      'dry-run'
    );
    expect(screen.queryByTestId('runner-trace-child-link')).not.toBeInTheDocument();
    expect(screen.getByText('inside-child')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('shows failure code, resend count, and toggles the response preview', () => {
    renderTree([
      call(0, 'main', 'bad', {
        status: 'failed',
        response: undefined,
        errorCode: 'SCRIPT_RUNNER_ENGINE_ERROR',
        resends: 2,
      }),
      call(1, 'main', 'good', {
        outcome: 'cache',
        response: 'the answer',
        responseTruncated: true,
      }),
    ]);
    expect(screen.getByText('SCRIPT_RUNNER_ENGINE_ERROR')).toBeInTheDocument();
    expect(screen.getByText('다시 보냄 2회')).toBeInTheDocument();
    expect(screen.getByText('기록 재사용')).toBeInTheDocument();
    for (const diagnostics of screen.getAllByTestId('runner-trace-diagnostics')) {
      expect(diagnostics).not.toHaveAttribute('open');
      fireEvent.click(within(diagnostics).getByText('진단 정보'));
    }
    const toggle = screen.getByRole('button', { name: /응답 보기/ });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/the answer/)).toBeInTheDocument();
  });

  it('a call its conversation stopped reads as stopped, not failed; other failures stay red (RU-15.2 v2 verify9)', () => {
    renderTree([
      call(0, 'main', 'held', {
        status: 'failed',
        response: undefined,
        errorCode: 'SCRIPT_RUNNER_TURN_STOPPED',
      }),
      call(1, 'main', 'broke', {
        status: 'failed',
        response: undefined,
        errorCode: 'SCRIPT_RUNNER_ENGINE_ERROR',
      }),
    ]);
    const held = screen.getByText('중단됨');
    expect(held.className).toMatch(/amber/);
    expect(held.className).not.toMatch(/red/);
    expect(screen.getByText('SCRIPT_RUNNER_TURN_STOPPED').className).not.toMatch(/red/);
    const broke = screen.getByText('실패');
    expect(broke.className).toMatch(/red/);
    expect(screen.getByText('SCRIPT_RUNNER_ENGINE_ERROR').className).toMatch(/red/);
  });

  it('an expanded response stays with ITS call when the orders shift (a resumed run inserts nodes)', () => {
    const tree = (nodes: RunnerTraceNode[]) => (
      <MemoryRouter>
        <RunnerTraceTree nodes={nodes} mode="live" projectSlug="proj" />
      </MemoryRouter>
    );
    const { rerender } = render(
      tree([call(0, 'main', 'first'), { ...call(1, 'main', 'second'), seq: 1 }])
    );
    const [firstToggle] = screen.getAllByRole('button', { name: /응답 보기/ });
    fireEvent.click(firstToggle);
    expect(screen.getByText('r:first')).toBeInTheDocument();
    // A node was inserted before both: every order moved by one.
    rerender(
      tree([
        { kind: 'log', order: 0, path: 'main', seq: 0, message: 'inserted' },
        { ...call(1, 'main', 'first'), seq: 0 },
        { ...call(2, 'main', 'second'), seq: 1 },
      ])
    );
    expect(screen.getByText('r:first')).toBeInTheDocument();
    expect(screen.queryByText('r:second')).not.toBeInTheDocument();
  });

  it('a dry run listing the same event twice renders both, and a rerun replaces them cleanly', () => {
    const saved = (order: number, sessionId: string): RunnerTraceNode => ({
      kind: 'session-saved',
      order,
      name: 'worker',
      sessionId,
    });
    const tree = (nodes: RunnerTraceNode[]) => (
      <MemoryRouter>
        <RunnerTraceTree nodes={nodes} mode="dry-run" projectSlug="proj" />
      </MemoryRouter>
    );
    const { rerender } = render(tree([saved(0, 'mock-a'), saved(1, 'mock-a')]));
    const savedRows = () =>
      screen
        .getAllByTestId('runner-trace-node')
        .filter((n) => n.getAttribute('data-kind') === 'session-saved');
    expect(savedRows()).toHaveLength(2);
    rerender(tree([saved(0, 'mock-b'), saved(1, 'mock-b')]));
    expect(savedRows()).toHaveLength(2);
  });

  it('renders a log line as its own node, with an ellipsis when the server cut it', () => {
    renderTree([
      { kind: 'log', order: 0, path: 'main', seq: 0, message: 'story 2/5: 55.4' },
      call(1, 'main', 'p'),
      { kind: 'log', order: 2, path: 'main', seq: 1, message: 'cut here', messageTruncated: true },
    ]);
    const logs = screen
      .getAllByTestId('runner-trace-node')
      .filter((n) => n.getAttribute('data-kind') === 'log');
    expect(logs).toHaveLength(2);
    expect(logs[0]).toHaveTextContent('story 2/5: 55.4');
    expect(logs[1]).toHaveTextContent('cut here…');
  });

  it('renders the empty notice for no nodes', () => {
    renderTree([]);
    expect(screen.getByText('아직 기록된 실행 단계가 없습니다.')).toBeInTheDocument();
  });

  it('uses actual conversation titles instead of internal identifiers in live history', () => {
    render(
      <MemoryRouter>
        <RunnerTraceTree
          nodes={[
            {
              kind: 'session',
              order: 0,
              path: 'main',
              seq: 0,
              action: 'forked',
              sessionId: 'internal-session-id',
            },
          ]}
          mode="live"
          projectSlug="proj"
          sessionNames={new Map([['internal-session-id', '로그인 화면 검토']])}
        />
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: '로그인 화면 검토 대화 보기' })).toHaveTextContent(
      '로그인 화면 검토'
    );
    expect(screen.queryByText(/internal-session/)).not.toBeInTheDocument();
  });
});
