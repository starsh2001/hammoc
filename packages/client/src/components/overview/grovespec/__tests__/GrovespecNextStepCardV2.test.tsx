/**
 * GrovespecNextStepCardV2 Tests — the format-2 (GroveSpec 1.0) next step: the
 * runtime's answer as a localized headline, its lines verbatim, and one launch
 * per offer, started the way the format-1 card starts a recommendation.
 *
 * Real i18n resources (ko forced by the test setup); synthetic payloads from
 * the client's format-2 fixture.
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  GROVESPEC_V2_DIAGNOSE_PROMPT,
  type GrovespecReviewCycle,
  type GrovespecStatusResponseV2,
  type RunnerInstanceRow,
  type SessionOriginEntry,
} from '@hammoc/shared';
import { GrovespecNextStepCardV2 } from '../GrovespecNextStepCardV2';
import { startSessionWithPrompt } from '../../../../utils/startSessionWithPrompt';
import type { DashboardLaunches } from '../../../../hooks/useDashboardLaunches';
import { grovespecNextV2, grovespecStatusV2, grovespecStatusV2Unanswered } from '../../../../test-utils/grovespecV2Fixtures';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

vi.mock('../../../../utils/uuid.js', () => ({
  generateUUID: () => 'mock-uuid-1234',
}));

vi.mock('../../../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'mock-uuid-1234'),
}));

type CardProps = Parameters<typeof GrovespecNextStepCardV2>[0];

function renderCard(data: GrovespecStatusResponseV2, props: Partial<CardProps> = {}) {
  return render(
    <MemoryRouter>
      <GrovespecNextStepCardV2 data={data} projectSlug="test-slug" {...props} />
    </MemoryRouter>,
  );
}

const launchesWith = (over: Partial<DashboardLaunches>): DashboardLaunches => ({
  runs: [],
  sessions: [],
  forgetSession: vi.fn(async () => {}),
  ...over,
});

const reviewCycle = (over: Partial<GrovespecReviewCycle> = {}): GrovespecReviewCycle => ({
  nodeId: 'WP-1',
  kind: 'review',
  round: 2,
  status: 'in-progress',
  consecutivePasses: 1,
  approvedBy: 'pending',
  openIssues: [],
  adjudications: [],
  reviewedCommit: 'abc1234',
  recordPath: '.grovespec/review/WP-1.yaml',
  ...over,
});

const reviewStep = (over: Partial<GrovespecStatusResponseV2> = {}) =>
  grovespecStatusV2({
    next: grovespecNextV2({ step: 'review', skill: 'grovespec-review', lines: ['next: WP-1 review → grovespec-review (model: opus)'] }),
    ...over,
  });

const offers = () => screen.queryAllByTestId('grovespec-v2-offer');

describe('GrovespecNextStepCardV2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('names the runtime step in words: the step, the package and its title, the model, the command it sends', () => {
    renderCard(grovespecStatusV2());

    expect(screen.getByText('다음 작업')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-v2-phase')).toHaveTextContent('패키지 작업');
    expect(offers()).toHaveLength(1);
    const offer = offers()[0];
    expect(offer).toHaveTextContent('작업 패키지 WP-1 구현 · the totals row');
    expect(offer).toHaveTextContent('모델 opus');
    expect(offer).toHaveTextContent('grovespec package WP-1');
    // A runnable answer starts something — no "why nothing runs" line.
    expect(screen.queryByTestId('grovespec-v2-next-status')).not.toBeInTheDocument();
  });

  it('shows the runtime lines verbatim behind a disclosure that stays closed while the step can run', () => {
    const lines = ['next: WP-1 build → grovespec-package (model: opus)', '  works: W1 In Progress'];
    renderCard(grovespecStatusV2({ next: grovespecNextV2({ lines }) }));

    const disclosure = screen.getByTestId('grovespec-v2-next-lines');
    expect(disclosure).not.toHaveAttribute('open');
    expect(within(disclosure).getByText('GroveSpec 보고 원문')).toBeInTheDocument();
    expect(disclosure.querySelector('pre')?.textContent).toBe(lines.join('\n'));
  });

  it('starts a fresh session with the step command and the action id, then opens it', () => {
    renderCard(grovespecStatusV2());

    fireEvent.click(offers()[0]);

    expect(startSessionWithPrompt).toHaveBeenCalledTimes(1);
    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'test-slug',
      prompt: 'grovespec package WP-1',
      origin: 'grovespec:build:WP-1',
      // A build does not repeat under one id — no round rides with it.
      originRound: undefined,
    });
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/mock-uuid-1234');
  });

  it('records the package status and its review progress as the round of a review launch', () => {
    renderCard(reviewStep());

    expect(offers()[0]).toHaveTextContent('작업 패키지 WP-1 리뷰 · the totals row');
    fireEvent.click(offers()[0]);

    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'test-slug',
      prompt: 'grovespec review WP-1',
      origin: 'grovespec:review:WP-1',
      originRound: 'open|none',
    });
  });

  it('carries the review record into the round once a cycle exists', () => {
    const data = reviewStep({ reviews: [reviewCycle()] });
    data.packages[0] = { ...data.packages[0], status: 'review' };
    renderCard(data);

    fireEvent.click(offers()[0]);

    expect(vi.mocked(startSessionWithPrompt).mock.calls[0][0].originRound).toBe('review|2,in-progress,1,0,pending,abc1234');
  });

  it('threads the dashboard engine override into the dispatch', () => {
    renderCard(grovespecStatusV2(), { engine: 'codex' });

    fireEvent.click(offers()[0]);

    expect(startSessionWithPrompt).toHaveBeenCalledWith(expect.objectContaining({ engine: 'codex', origin: 'grovespec:build:WP-1' }));
  });

  it.each([
    ['stale', { isStale: true }, '최신 상태를 확인하지 못했습니다. 다시 조회에 성공하면 실행할 수 있습니다.'],
    ['refreshing', { isRefreshing: true }, '프로젝트 상태 갱신 중…'],
  ] as const)('disables the launch while the snapshot is %s', (_label, props, notice) => {
    renderCard(grovespecStatusV2(), props);

    expect(screen.getByText(notice)).toBeInTheDocument();
    expect(offers()[0]).toBeDisabled();
    fireEvent.click(offers()[0]);
    expect(startSessionWithPrompt).not.toHaveBeenCalled();
  });

  it('opens the conversation already running for the same step instead of starting a second one', () => {
    const running: SessionOriginEntry = {
      sessionId: 'sess-1',
      origin: 'grovespec:build:WP-1',
      startedAt: new Date().toISOString(),
      isStreaming: true,
    };
    renderCard(grovespecStatusV2(), { launches: launchesWith({ sessions: [running] }) });

    fireEvent.click(offers()[0]);

    expect(startSessionWithPrompt).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/sess-1');
  });

  it('does not count an ended review conversation from an earlier round as this round\'s work', () => {
    const ended = (round: string): SessionOriginEntry => ({
      sessionId: 'sess-old',
      origin: 'grovespec:review:WP-1',
      round,
      startedAt: new Date().toISOString(),
    });

    const { unmount } = renderCard(reviewStep(), { launches: launchesWith({ sessions: [ended('planned|none')] }) });
    fireEvent.click(offers()[0]);
    expect(startSessionWithPrompt).toHaveBeenCalledTimes(1);
    unmount();

    // The same round's ended conversation is this button's work — it opens that one.
    vi.clearAllMocks();
    renderCard(reviewStep(), { launches: launchesWith({ sessions: [ended('open|none')] }) });
    fireEvent.click(offers()[0]);
    expect(startSessionWithPrompt).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/sess-old');
  });

  it('asks before starting while a GroveSpec loop runs, then starts what the card offers', () => {
    const loop: RunnerInstanceRow = {
      instanceId: 'run-1',
      scriptName: null,
      displayName: 'grovespec-next #1',
      label: 'grovespec-next',
      createdAt: '2026-12-25T00:00:00.000Z',
      state: 'running',
    };
    renderCard(grovespecStatusV2(), { launches: launchesWith({ runs: [loop] }) });

    expect(screen.getByTestId('grovespec-next-loop-active')).toBeInTheDocument();
    fireEvent.click(offers()[0]);
    expect(startSessionWithPrompt).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('그래도 시작'));
    expect(startSessionWithPrompt).toHaveBeenCalledWith(expect.objectContaining({ origin: 'grovespec:build:WP-1' }));
  });

  it('lists what waits on the person — a ruling and the tree approval — with the runtime text as written', () => {
    const lines = ['next: waiting — WP-2 needs a ruling'];
    renderCard(
      grovespecStatusV2({
        next: grovespecNextV2({ runnable: false, kind: 'waiting', target: 'WP-2', step: null, skill: null, model: null, lines }),
        treeGate: { kind: 'decomposition', awaitingHuman: true, escalated: false },
        decisions: [
          { kind: 'escalation', id: 'WP-2', text: 'Export as CSV or XLSX? The brief names both.' },
          { kind: 'tree', id: 'tree', text: 'The sealed tree gate awaits your approval.' },
        ],
      }),
    );

    expect(screen.getByTestId('grovespec-v2-phase')).toHaveTextContent('결정 대기');
    const waiting = screen.getByTestId('grovespec-v2-waiting');
    expect(within(waiting).getByText('내 결정을 기다리는 항목')).toBeInTheDocument();
    const [ruling, tree] = within(waiting).getAllByTestId('grovespec-v2-decision');
    expect(ruling).toHaveTextContent('⚠ 판단 필요 · WP-2 · the export button');
    expect(ruling).toHaveTextContent('Export as CSV or XLSX? The brief names both.');
    expect(tree).toHaveTextContent('승인 · 스펙 트리 검증');
    // Nothing to start, the reason in words, the runtime's lines open.
    expect(offers()).toHaveLength(0);
    expect(screen.getByTestId('grovespec-v2-next-status')).toHaveTextContent('결정하기 전에는 진행할 수 없습니다');
    expect(screen.getByTestId('grovespec-v2-next-lines')).toHaveAttribute('open');
  });

  it('leaves the tree decision out of the waiting list while its gate is not awaiting the person', () => {
    renderCard(
      grovespecStatusV2({
        treeGate: { kind: 'decomposition', awaitingHuman: false, escalated: false },
        decisions: [{ kind: 'tree', id: 'tree', text: 'The tree gate is open.' }],
      }),
    );

    expect(screen.queryByTestId('grovespec-v2-waiting')).not.toBeInTheDocument();
  });

  it('names the packages the machine approved, awaiting the person\'s own look', () => {
    renderCard(grovespecStatusV2({ decisions: [{ kind: 'ratify', id: 'WP-1', text: 'Machine-approved on a clean pass.' }] }));

    const ratify = screen.getByTestId('grovespec-v2-ratify');
    expect(within(ratify).getByText('기계 승인 — 직접 확인 대기')).toBeInTheDocument();
    expect(within(ratify).getByText('WP-1 · the totals row')).toBeInTheDocument();
    // Never blocking — the runtime's own step is still offered.
    expect(offers()).toHaveLength(1);
  });

  it('names the owed hotfixes only where the answer is their alignment', () => {
    const hotfixes = { owed: [{ commit: 'abcdef1234567890', subject: 'hotfix: crash on an empty list' }], broken: null };
    const { unmount } = renderCard(
      grovespecStatusV2({
        hotfixes,
        next: grovespecNextV2({ kind: 'align', target: null, step: null, skill: 'grovespec-revise', model: null, lines: ['next: align → grovespec-revise'] }),
      }),
    );

    const notice = screen.getByTestId('grovespec-hotfixes-owed');
    expect(notice).toHaveTextContent('abcdef1 · crash on an empty list');
    expect(offers()[0]).toHaveTextContent('hotfix를 스펙에 맞추기');
    expect(offers()[0]).toHaveTextContent('hotfix 커밋 1건');
    fireEvent.click(offers()[0]);
    expect(startSessionWithPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'grovespec revise align abcdef1', origin: 'grovespec:align' }),
    );
    unmount();

    // The runtime routed a package first — the list would read as the step.
    renderCard(grovespecStatusV2({ hotfixes }));
    expect(screen.queryByTestId('grovespec-hotfixes-owed')).not.toBeInTheDocument();
  });

  it('offers a plan for parked issues when nothing is routed, and says nothing is due', () => {
    const data = grovespecStatusV2({
      next: grovespecNextV2({ runnable: false, kind: 'nothing', target: null, step: null, skill: null, model: null, lines: ['next: nothing'] }),
      backlog: { issues: 2, urgent: 0, total: 2, followups: 0, findings: 0, restructuring: 0, requests: 0 },
    });
    data.packages = data.packages.map((p) => ({ ...p, status: 'closed' }));
    renderCard(data);

    expect(screen.getByText('다음 단계')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-v2-phase')).toHaveTextContent('할 일 없음');
    expect(screen.getByTestId('grovespec-v2-next-status')).toHaveTextContent('지금 할 차례인 작업이 없습니다');
    const [plan] = offers();
    expect(plan).toHaveTextContent('미뤄 둔 이슈 계획하기');
    expect(plan).toHaveTextContent('열린 이슈 2개');
    fireEvent.click(plan);
    expect(startSessionWithPrompt).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'grovespec plan', origin: 'grovespec:plan' }));
  });

  it('offers no plan when nothing is routed and nothing is parked', () => {
    renderCard(
      grovespecStatusV2({
        next: grovespecNextV2({ runnable: false, kind: 'nothing', target: null, step: null, skill: null, model: null, lines: ['next: nothing'] }),
      }),
    );

    expect(offers()).toHaveLength(0);
  });

  it('says the step is unknown when the runtime did not answer, and offers the diagnosis', () => {
    renderCard(grovespecStatusV2Unanswered());

    expect(screen.getByTestId('grovespec-v2-phase')).toHaveTextContent('응답 없음');
    expect(screen.getByTestId('grovespec-v2-next-status')).toHaveTextContent('GroveSpec이 응답하지 않아 다음 단계를 알 수 없습니다');
    const [diagnose] = offers();
    expect(diagnose).toHaveTextContent('다음 단계를 정하지 못하는 이유 진단');
    expect(diagnose).toHaveTextContent('진단 대화에서 기록을 확인하고 복구 방법을 검토합니다.');
    // The diagnosis prompt is long English instructions — the button does not print it.
    expect(diagnose).not.toHaveTextContent('Diagnose why');
    expect(screen.queryByTestId('grovespec-v2-next-lines')).not.toBeInTheDocument();

    fireEvent.click(diagnose);
    expect(startSessionWithPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: GROVESPEC_V2_DIAGNOSE_PROMPT, origin: 'grovespec:diagnose' }),
    );
  });

  it('offers the diagnosis when the runtime cannot decide from its records, with its lines open', () => {
    const lines = ['next: unreadable — docs/packages/WP-1.md: frontmatter does not parse'];
    renderCard(
      grovespecStatusV2({
        next: grovespecNextV2({ runnable: false, kind: 'unreadable', target: null, step: null, skill: null, model: null, lines }),
      }),
    );

    expect(screen.getByTestId('grovespec-v2-phase')).toHaveTextContent('점검 필요');
    expect(screen.getByTestId('grovespec-v2-next-status')).toHaveTextContent('기록만으로 다음 단계를 정하지 못했습니다');
    expect(offers()[0]).toHaveTextContent('다음 단계를 정하지 못하는 이유 진단');
    const disclosure = screen.getByTestId('grovespec-v2-next-lines');
    expect(disclosure).toHaveAttribute('open');
    expect(disclosure.querySelector('pre')?.textContent).toBe(lines[0]);
  });

  it('says why nothing can run when every package is blocked', () => {
    renderCard(
      grovespecStatusV2({
        next: grovespecNextV2({ runnable: false, kind: 'blocked', target: null, step: null, skill: null, model: null, lines: ['next: blocked — WP-2 after WP-1'] }),
      }),
    );

    expect(screen.getByTestId('grovespec-v2-phase')).toHaveTextContent('막힘');
    expect(screen.getByTestId('grovespec-v2-next-status')).toHaveTextContent('남은 작업 패키지가 모두 막혀 있습니다');
    expect(offers()).toHaveLength(0);
  });

  it('tells the tree gate questions apart: the decomposition of a plan, the fidelity of a survey', () => {
    const treeNext = grovespecNextV2({ kind: 'tree', target: null, step: null, skill: 'grovespec-plan', model: null, lines: ['next: tree → grovespec-plan'] });
    const { unmount } = renderCard(
      grovespecStatusV2({ next: treeNext, treeGate: { kind: 'decomposition', awaitingHuman: false, escalated: false } }),
    );
    expect(screen.getByTestId('grovespec-v2-phase')).toHaveTextContent('스펙 트리 게이트');
    expect(offers()[0]).toHaveTextContent('스펙 트리 검증·승인');
    expect(offers()[0]).toHaveTextContent('grovespec next');
    unmount();

    renderCard(
      grovespecStatusV2({
        next: { ...treeNext, skill: 'grovespec-init' },
        treeGate: { kind: 'fidelity', awaitingHuman: false, escalated: false },
      }),
    );
    expect(offers()[0]).toHaveTextContent('조사한 트리를 코드와 대조');
    expect(offers()[0]).toHaveTextContent('코드에서 매핑한 트리가 실제 코드를 정확히 담았는지 검증·승인합니다');
    // Never a bare `grovespec init` — on a mapped tree that is a reconfigure.
    expect(offers()[0]).toHaveTextContent('grovespec next');
    expect(offers()[0]).not.toHaveTextContent('grovespec init');
  });

  it('heads a planning answer by whether a tree exists yet', () => {
    const planNext = grovespecNextV2({ kind: 'plan', target: null, step: null, skill: 'grovespec-plan', model: null, lines: ['next: plan → grovespec-plan'] });
    const { unmount } = renderCard(grovespecStatusV2({ next: planNext, tree: [] }));
    expect(offers()[0]).toHaveTextContent('프로젝트 계획과 스펙 트리 배치');
    unmount();

    renderCard(grovespecStatusV2({ next: planNext }));
    expect(offers()[0]).toHaveTextContent('다음 마일스톤 계획');
  });
});
