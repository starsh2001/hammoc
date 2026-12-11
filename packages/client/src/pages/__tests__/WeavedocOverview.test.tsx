/**
 * WeavedocOverview Tests
 * [Source: Story 45.2 - Task 5.5; Story 45.4 - Task 5.5]
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Methodology, ProjectInfo, WeavedocStatus } from '@hammoc/shared';
import { WeavedocOverview } from '../WeavedocOverview';
import { useMethodologyStatus } from '../../hooks/useMethodologyStatus';
import { useProjectStore } from '../../stores/projectStore';
import { startSessionWithPrompt } from '../../utils/startSessionWithPrompt';
import {
  makeGateBlockedWeavedocStatus,
  makePre011WeavedocStatus,
  makeWeavedocDocument,
  makeWeavedocMaterial,
  makeWeavedocStatus,
  makeWeavedocTruth,
} from '../../test-utils/weavedocFixtures';

const mockNavigate = vi.fn();
// The route's project — a test switches it to show the page kept across projects.
const routeSlug = vi.hoisted(() => ({ current: 'test-slug' }));
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useParams: () => ({ projectSlug: routeSlug.current }),
    useNavigate: () => mockNavigate,
  };
});

vi.mock('../../hooks/useMethodologyStatus.js');
vi.mock('../../stores/projectStore.js');

// Engine-selector availability probes (MethodologyEngineSelect) — settled and
// available, so the selector renders inert and no test here needs to care.
vi.mock('../../hooks/useCliStatus', () => ({
  useCliStatus: () => ({ isAvailable: true, isLoading: false }),
}));
vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({
    codexStatus: { cliInstalled: true, authenticated: true },
    isLoading: false,
  }),
}));

vi.mock('../ProjectOverviewPage.js', () => ({
  ProjectOverviewPage: () => <div data-testid="project-overview-page">Base Overview</div>,
}));

vi.mock('../../utils/uuid.js', () => ({
  generateUUID: () => 'mock-uuid-1234',
}));

vi.mock('../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'mock-session-id'),
}));

// An opened material row cuts its fragments on mount — left pending here: the
// tests below are about what the page renders around it, not the runtime answer.
vi.mock('../../services/api/methodologyStatus.js', async () => {
  const actual = await vi.importActual<typeof import('../../services/api/methodologyStatus.js')>(
    '../../services/api/methodologyStatus.js',
  );
  return {
    ...actual,
    methodologyStatusApi: {
      ...actual.methodologyStatusApi,
      getWeavedocMaterialFragments: vi.fn(() => new Promise(() => {})),
    },
  };
});

const populated = makeWeavedocStatus({
  counts: { truths: 263, tags: 35, materials: 37, fullText: 34, verifiedBound: 175 },
  openItems: { conflicts: 1, unconfirmedDeltaBlocks: 40, staleDocuments: 1 },
  humanQueueOpen: { userOnly: 2 },
  truths: [
    makeWeavedocTruth('t1', { claim: '야시장 가사 전문', fullText: true }),
    makeWeavedocTruth('t2', { claim: 'SUNO 핵심 원칙' }),
  ],
});

function makeProject(methodology: Methodology): ProjectInfo {
  return {
    originalPath: '/Users/user/proj',
    projectSlug: 'test-slug',
    sessionCount: 0,
    lastModified: '2026-08-20T00:00:00Z',
    methodology,
    isBmadProject: methodology === 'bmad',
  };
}

const mockRetry = vi.fn();

function setupMocks(opts: {
  project: ProjectInfo;
  data?: WeavedocStatus | null;
  envelopeMethodology?: Methodology;
  isLoading?: boolean;
  isRefreshing?: boolean;
  error?: string | null;
}) {
  vi.mocked(useProjectStore).mockReturnValue({
    projects: [opts.project],
  } as ReturnType<typeof useProjectStore>);

  const methodology = opts.data ? (opts.envelopeMethodology ?? 'weavedoc') : null;
  vi.mocked(useMethodologyStatus).mockReturnValue({
    data: opts.data && methodology ? { methodology, status: opts.data } : null,
    methodology,
    status: opts.data ?? null,
    isLoading: opts.isLoading ?? false,
    isRefreshing: opts.isRefreshing ?? false,
    error: opts.error ?? null,
    retry: mockRetry,
  });
}

/** Every gated card, by its most stable anchor. */
function expectCardsAbsent() {
  expect(screen.queryByTestId('weavedoc-stat-truths')).not.toBeInTheDocument();
  expect(screen.queryByText('사람이 확인·판정할 것')).not.toBeInTheDocument();
  expect(screen.queryByText('다음 단계')).not.toBeInTheDocument();
  // The browser hangs on the same gate: an unparsed mine drawn as an empty
  // browser is the same false claim the other three cards are suppressed for.
  expect(screen.queryByTestId('weavedoc-mine-browser')).not.toBeInTheDocument();
  // Same gate again for the three detail cards — an unparsed mine would read as
  // "0 materials · 0 documents · nothing left to rule on".
  expect(screen.queryByTestId('weavedoc-materials-card')).not.toBeInTheDocument();
  expect(screen.queryByTestId('weavedoc-documents-card')).not.toBeInTheDocument();
  expect(screen.queryByTestId('weavedoc-open-card')).not.toBeInTheDocument();
}

describe('WeavedocOverview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the WeaveDoc skeleton during loading alongside the base overview', () => {
    setupMocks({ project: makeProject('weavedoc'), isLoading: true });

    const { container } = render(<WeavedocOverview />);

    expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
  });

  it('shows the inline error card with retry on fetch failure', () => {
    setupMocks({ project: makeProject('weavedoc'), error: '스캔 실패' });

    render(<WeavedocOverview />);

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('WeaveDoc 현황 로드 실패')).toBeInTheDocument();
    expect(screen.getByText('스캔 실패')).toBeInTheDocument();

    fireEvent.click(screen.getByText('다시 시도'));
    expect(mockRetry).toHaveBeenCalledTimes(1);
  });

  // ISSUE-124: cached data + refetch failure → stale notice, not the red error card
  it('shows the stale notice instead of the error card when cached data is visible', () => {
    setupMocks({ project: makeProject('weavedoc'), data: populated, error: '스캔 실패' });

    render(<WeavedocOverview />);

    expect(screen.getByTestId('methodology-stale-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('methodology-load-error')).not.toBeInTheDocument();
    expect(screen.queryByText('WeaveDoc 현황 로드 실패')).not.toBeInTheDocument();
  });

  it('renders the summary, human-turn, offer cards and the mine browser on success', () => {
    setupMocks({ project: makeProject('weavedoc'), data: populated });

    render(<WeavedocOverview />);

    expect(screen.getByText('WeaveDoc')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-stat-truths')).toHaveTextContent('263');
    expect(screen.getByText('기록된 열린 충돌 1건 · 확정 차단')).toBeInTheDocument();
    expect(screen.getByText('사람이 확인·판정할 것')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-human-delta')).toHaveTextContent('미확인 변경 40블록');
    expect(screen.getByText('다음 단계')).toBeInTheDocument();
    expect(screen.getByText('문서 plan 시작')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-mine-browser')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-mine-count')).toHaveTextContent('표시 2 · 전체 2');
    // The three detail cards join after the browser: the evidence, what came out
    // of it, and what is left for a person to rule on.
    expect(screen.getByTestId('weavedoc-materials-card')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-documents-card')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-open-card')).toBeInTheDocument();
    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
  });

  it('opens the matching open-item section from a human-turn row', () => {
    // Story 45.2 left these six rows as plain text because they had nowhere to
    // go yet; this is the arrival.
    setupMocks({ project: makeProject('weavedoc'), data: populated });

    render(<WeavedocOverview />);
    expect(screen.queryByTestId('weavedoc-open-body-humanQueue')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('weavedoc-human-notice').querySelector('summary')!);
    fireEvent.click(within(screen.getByTestId('weavedoc-human-hq')).getByRole('button'));

    expect(screen.getByTestId('weavedoc-open-body-humanQueue')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-open-card')).toBeVisible();
  });

  it('scrolls to the documents card from the stale-document row', () => {
    setupMocks({ project: makeProject('weavedoc'), data: populated });

    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(<WeavedocOverview />);
    scrollSpy.mockClear();

    fireEvent.click(screen.getByTestId('weavedoc-human-notice').querySelector('summary')!);
    fireEvent.click(within(screen.getByTestId('weavedoc-human-stale')).getByRole('button'));

    // The stale row lands on a card with no inner state — a scroll is the jump.
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('weavedoc-documents-card')).toBeVisible();
    scrollSpy.mockRestore();
  });

  // RU-04.2.2 v2 verify6 신규-D: the two 0.11.0 effect rows were plain text on a
  // card whose every other row is a jump. They land on the materials card and
  // open exactly the rows they counted.
  it('opens the materials a moved ruling holds back from the human-turn row', () => {
    setupMocks({
      project: makeProject('weavedoc'),
      data: makeWeavedocStatus({
        materials: [
          makeWeavedocMaterial('m001', { title: '1차 회의록', status: 'converted', answerBasis: 'fragments' }),
          makeWeavedocMaterial('m002', { title: '2차 회의록', status: 'converted', answerBasis: 'fragments' }),
        ],
        counts: { materials: 2, fragmentsBasis: 2 },
        openItems: { pendingDisplacements: 1, correctionsToCheck: 1 },
        effects: {
          state: 'ok',
          displaced: [{ key: 'k1', state: 'pending', material: 'm001', sides: 'm001 §1', date: '2026-11-08' }],
          corrections: [{ target: 'm002', by: 'm003', section: '§9', scope: 'needs-check' }],
        },
      }),
    });

    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(<WeavedocOverview />);
    scrollSpy.mockClear();
    expect(screen.queryByTestId('weavedoc-material-detail-m001')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('weavedoc-human-notice').querySelector('summary')!);
    fireEvent.click(within(screen.getByTestId('weavedoc-human-displaced')).getByRole('button'));

    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('weavedoc-material-detail-m001')).toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-material-detail-m002')).not.toBeInTheDocument();

    fireEvent.click(within(screen.getByTestId('weavedoc-human-corrections')).getByRole('button'));
    expect(scrollSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('weavedoc-material-detail-m002')).toBeInTheDocument();
    scrollSpy.mockRestore();
  });

  // RU-04.2.2 v2 verify8 #20-나 (owner answer Q4 ⓐ): when the runtime could not
  // say which rulings are in force, no material carries a flag, so the two
  // "unknown" rows were plain text with nowhere to go. They land on the
  // parse-error alert — opened — whose diagnostic sentence says why.
  it.each([
    {
      row: 'weavedoc-human-displaced',
      openItems: { pendingDisplacements: null, correctionsToCheck: null },
      error: {
        source: 'verify' as const,
        file: 'truths/verify.md',
        message: '## Adjudications holds [displaced]/[released] line(s) nobody can read (line 7)',
        code: 'ADJ-EFFECT-MALFORMED',
      },
    },
    {
      row: 'weavedoc-human-corrections',
      openItems: { pendingDisplacements: 0, correctionsToCheck: null },
      error: {
        source: 'material' as const,
        file: 'materials/m002',
        message: 'materials/m002 is a link — not read here (only real files and folders are listed)',
      },
    },
  ])('sends the unknown row $row to the opened parse-error alert with its reason', ({ row, openItems, error }) => {
    setupMocks({
      project: makeProject('weavedoc'),
      data: makeWeavedocStatus({ openItems, parseErrors: [error] }),
    });

    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(<WeavedocOverview />);
    scrollSpy.mockClear();
    const details = screen.getByTestId('weavedoc-parse-errors').querySelector('details')!;
    expect(details.open).toBe(false);

    fireEvent.click(screen.getByTestId('weavedoc-human-notice').querySelector('summary')!);
    fireEvent.click(within(screen.getByTestId(row)).getByRole('button'));

    expect(details.open).toBe(true);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.contexts[0]).toBe(details);
    expect(screen.getByTestId('weavedoc-parse-errors')).toHaveTextContent(error.message);
    scrollSpy.mockRestore();
  });

  // RU-04.2.2 v2 verify6 신규-A: a client built after WeaveDoc 0.11.0 support
  // meets a status from the server build before it until that server restarts.
  // The cards used to read the new fields bare and threw to the app's top-level
  // error boundary — the whole app became an error screen.
  it('renders every card from an older server status that lacks the 0.11.0 fields', () => {
    setupMocks({
      project: makeProject('weavedoc'),
      data: makePre011WeavedocStatus({
        materials: [makeWeavedocMaterial('m001', { title: '1차 회의록', status: 'converted', sourcePath: 'inbox/회의록.md' })],
        truths: [makeWeavedocTruth('t1', { source: 'm001', claim: '계약 기간은 12개월' })],
        documents: [makeWeavedocDocument('d1', 'stale')],
        counts: { truths: 1, materials: 1 },
        openItems: { staleDocuments: 1, questions: 1 },
      }),
    });

    render(<WeavedocOverview />);

    expect(screen.getByTestId('weavedoc-stat-truths')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-human-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-human-displaced')).not.toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-human-corrections')).not.toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-documents-card')).toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-propagation-owed')).not.toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-mine-browser')).toBeInTheDocument();
    // An absent answer basis keeps the truths meaning, as a material written before the field does.
    expect(screen.getByTestId('weavedoc-material-basis-m001')).toHaveTextContent('진실 전용');
    // No originals listed reads as none — the row says what the detail says (RU-04.2.2 v2 verify12 신규-B).
    expect(screen.queryByTestId('weavedoc-material-original-m001')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m001'));
    expect(screen.getByTestId('weavedoc-material-detail-m001')).toHaveTextContent('이 자료 폴더에 없습니다 — 지워졌거나 옮겨졌거나');
  });

  it('jumps the browser to the full-text lens from the summary stat cell', () => {
    // Story 45.2 took "eyeball the full-text artifacts" off the offer card on
    // the promise that this jump would replace it; ISSUE-131 moved the jump off
    // the human-turn card, where the count read as pending work, onto the stat
    // cell that carries the same number as a statistic.
    setupMocks({ project: makeProject('weavedoc'), data: populated });

    render(<WeavedocOverview />);

    expect(screen.queryByTestId('weavedoc-human-fulltext')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('weavedoc-stat-fullText'));

    expect(screen.getByTestId('weavedoc-truth-t1')).toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-truth-t2')).not.toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-mine-count')).toHaveTextContent('표시 1 · 전체 2');
    expect(screen.getByTestId('weavedoc-mine-browser')).toBeVisible();
  });

  it('renders no WeaveDoc cards for non-WeaveDoc projects and skips the fetch', () => {
    setupMocks({ project: makeProject('none') });

    render(<WeavedocOverview />);

    expectCardsAbsent();
    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
    expect(vi.mocked(useMethodologyStatus)).toHaveBeenCalledWith(undefined);
  });

  it('renders no cards when the envelope discriminator mismatches the store (external transition guard)', () => {
    setupMocks({
      project: makeProject('weavedoc'),
      data: populated,
      envelopeMethodology: 'bmad',
    });

    render(<WeavedocOverview />);

    expectCardsAbsent();
    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
  });

  it('surfaces parseErrors as the amber banner with file, source, and diagnostic code', () => {
    setupMocks({
      project: makeProject('weavedoc'),
      data: makeWeavedocStatus({
        counts: { truths: 10 },
        parseErrors: [
          {
            source: 'truth',
            file: 'truths/t042.md',
            message: 'missing source',
            code: 'TRUTH-NO-SOURCE',
          },
        ],
      }),
    });

    render(<WeavedocOverview />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('WeaveDoc 아티팩트 파싱 오류');
    expect(alert).toHaveTextContent('truths/t042.md');
    // The diagnostic code is the one string a user can search or quote verbatim.
    expect(alert).toHaveTextContent('TRUTH-NO-SOURCE');
    // Degraded, not failed — the cards still render around the banner.
    expect(screen.getByTestId('weavedoc-stat-truths')).toBeInTheDocument();
  });

  it('keeps a notice out of the alert banner and shows it as information instead', () => {
    // The regression this locks: a healthy migrated mine carries this diagnostic
    // and was being told an artifact had failed to parse.
    setupMocks({
      project: makeProject('weavedoc'),
      data: makeWeavedocStatus({
        counts: { truths: 10 },
        parseErrors: [
          {
            source: 'ledger',
            file: 'truths/verify-ledger.tsv',
            message: "legacy row(s) for m001 m002 carry no material origin token",
            severity: 'notice',
          },
        ],
      }),
    });

    render(<WeavedocOverview />);

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const notice = screen.getByTestId('weavedoc-parse-notice');
    expect(notice).toHaveTextContent('증거로 집계하지 않은 기록');

    // Folded shut (ISSUE-131): a tool-side diagnostic the reader cannot act on
    // does not get the surface, but it is not hidden either — the row is there,
    // counted, one click from its full text.
    expect(screen.queryByTestId('weavedoc-parse-notice-body')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('weavedoc-parse-notice-toggle'));

    expect(notice).toHaveTextContent('truths/verify-ledger.tsv');
    // Unlike the error banner, the notice prints the message — WHICH ids were
    // left out and why is the entire point of showing it at all.
    expect(notice).toHaveTextContent('m001 m002');
  });

  it('carries the re-attest way out on the ledger notice and launches it', () => {
    // The diagnostic's own tail says "until re-attested", and WeaveDoc ships
    // that procedure — so the notice hands over the button instead of leaving
    // the reader to compose the sentence (the ISSUE-131 rule).
    setupMocks({
      project: makeProject('weavedoc'),
      data: makeWeavedocStatus({
        counts: { truths: 10 },
        parseErrors: [
          {
            source: 'ledger',
            file: 'truths/verify-ledger.tsv',
            message: 'legacy row(s) carry no material origin token',
            severity: 'notice',
          },
          // A hypothetical second notice from another source gets NO button:
          // the action is mapped to the one diagnostic it answers, not to
          // notice-hood in general.
          { source: 'state', file: '.weavedoc-state/x.json', message: 'other', severity: 'notice' },
        ],
      }),
    });

    render(<WeavedocOverview />);
    fireEvent.click(screen.getByTestId('weavedoc-parse-notice-toggle'));

    expect(screen.queryByTestId('weavedoc-parse-notice-action-1')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('weavedoc-parse-notice-action-0'));

    expect(startSessionWithPrompt).toHaveBeenCalledTimes(1);
    const { prompt } = vi.mocked(startSessionWithPrompt).mock.calls[0][0];
    expect(prompt).toContain('weavedoc verify');
    expect(prompt).toContain('legacy-unbound');
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/mock-session-id');
  });

  it('counts only errors in the banner when both severities arrive together', () => {
    setupMocks({
      project: makeProject('weavedoc'),
      data: makeWeavedocStatus({
        counts: { truths: 10 },
        parseErrors: [
          { source: 'truth', file: 'truths/t042.md', message: 'missing source', code: 'TRUTH-NO-SOURCE' },
          {
            source: 'ledger',
            file: 'truths/verify-ledger.tsv',
            message: 'no material origin token',
            severity: 'notice',
          },
        ],
      }),
    });

    render(<WeavedocOverview />);

    const alert = screen.getByRole('alert');
    // "1개" and not "2개": a notice must never inflate the failure count.
    expect(alert).toHaveTextContent('아티팩트 1개 파싱에 실패해');
    expect(alert).not.toHaveTextContent('verify-ledger.tsv');

    // The error banner stays open and the notice stays folded: an unreadable
    // artifact makes the numbers around it incomplete, a not-counted record
    // does not.
    fireEvent.click(screen.getByTestId('weavedoc-parse-notice-toggle'));
    expect(screen.getByTestId('weavedoc-parse-notice')).toHaveTextContent('verify-ledger.tsv');
  });

  describe('version gate', () => {
    // The gate verdict is ALSO pushed into parseErrors by the provider, so both
    // banners always appear together and the same VER-* code shows up twice.
    // Splitting this into "one banner" and "two banners" cases would test a
    // payload the server cannot produce.
    it('shows the migration banner with the pinned v2→v3 bridge runtime for a v2 mine and suppresses all cards', () => {
      // The in-place migrator retired upstream in 0.6.15 — the banner names the
      // pinned bridge runtime, never a runnable `upgrade` command.
      setupMocks({
        project: makeProject('weavedoc'),
        data: makeGateBlockedWeavedocStatus('VER-V2-UPGRADE', {
          projectVersion: 2,
          configVersion: 2,
        }),
      });

      render(<WeavedocOverview />);

      const alerts = screen.getAllByRole('alert');
      expect(alerts).toHaveLength(2);
      expect(screen.getByTestId('weavedoc-version-banner-migration')).toHaveTextContent('이주 필요');
      expect(
        screen.getByText('weavedoc bridge runtime v0.6.14 (commit ccdd8f8) — v2 → v3'),
      ).toBeInTheDocument();
      expect(screen.queryByText(/weavedoc\.mjs upgrade/)).not.toBeInTheDocument();
      expect(screen.getByTestId('weavedoc-version-banner-migration')).toHaveTextContent(
        'project.md 2 · config.yaml 2',
      );
      expect(alerts[1]).toHaveTextContent('WeaveDoc 아티팩트 파싱 오류');
      expect(alerts[1]).toHaveTextContent('VER-V2-UPGRADE');
      expectCardsAbsent();
    });

    it('lists both pinned bridge runtimes, in order, for a below-floor mine', () => {
      setupMocks({
        project: makeProject('weavedoc'),
        data: makeGateBlockedWeavedocStatus('VER-V1-BRIDGE', {
          projectVersion: 1,
          configVersion: 1,
        }),
      });

      render(<WeavedocOverview />);

      const banner = screen.getByTestId('weavedoc-version-banner-migration');
      expect(banner).toHaveTextContent(
        '1. weavedoc bridge runtime v0.5.21 (commit a1c3687) — v1 → v2',
      );
      expect(banner).toHaveTextContent(
        '2. weavedoc bridge runtime v0.6.14 (commit ccdd8f8) — v2 → v3',
      );
      expect(screen.getAllByRole('alert')).toHaveLength(2);
      expectCardsAbsent();
    });

    it('shows the unsupported banner for a future schema and suppresses all cards', () => {
      setupMocks({
        project: makeProject('weavedoc'),
        data: makeGateBlockedWeavedocStatus('VER-FUTURE', {
          projectVersion: 9,
          configVersion: 9,
        }),
      });

      render(<WeavedocOverview />);

      const alerts = screen.getAllByRole('alert');
      expect(alerts).toHaveLength(2);
      expect(screen.getByTestId('weavedoc-version-banner-unsupported')).toHaveTextContent(
        '미지원 버전',
      );
      expect(screen.getByTestId('weavedoc-version-banner-unsupported')).toHaveTextContent(
        'project.md 9 · config.yaml 9',
      );
      expect(alerts[1]).toHaveTextContent('VER-FUTURE');
      // No migration path — this one cannot be migrated forward.
      expect(screen.queryByText(/bridge runtime/)).not.toBeInTheDocument();
      expectCardsAbsent();
    });

    it('shows the unreadable banner when the version is not an integer and suppresses all cards', () => {
      setupMocks({
        project: makeProject('weavedoc'),
        data: makeGateBlockedWeavedocStatus('VER-NOT-INT', {
          projectVersion: null,
          configVersion: 3,
        }),
      });

      render(<WeavedocOverview />);

      const alerts = screen.getAllByRole('alert');
      expect(alerts).toHaveLength(2);
      expect(screen.getByTestId('weavedoc-version-banner-unreadable')).toHaveTextContent(
        '버전 판독 불가',
      );
      // The measured values are what explain the block — including the absent one.
      expect(screen.getByTestId('weavedoc-version-banner-unreadable')).toHaveTextContent(
        'project.md 없음 · config.yaml 3',
      );
      expect(alerts[1]).toHaveTextContent('VER-NOT-INT');
      expectCardsAbsent();
    });

    it('offers init instead of a version banner before the mine exists', () => {
      setupMocks({
        project: makeProject('weavedoc'),
        data: makeWeavedocStatus({
          mineVersion: { state: 'uninitialized', projectVersion: null, configVersion: null },
        }),
      });

      render(<WeavedocOverview />);

      // A fresh install is not a broken mine: nothing alarms.
      expect(screen.queryAllByRole('alert')).toHaveLength(0);
      expect(screen.queryByTestId(/^weavedoc-version-banner-/)).not.toBeInTheDocument();
      expect(screen.getByText('다음 단계')).toBeInTheDocument();
      expect(screen.getByText('초기화 전 · init 부터')).toBeInTheDocument();
      expect(screen.getByText('init 으로 초기화')).toBeInTheDocument();
      expect(screen.queryByTestId('weavedoc-stat-truths')).not.toBeInTheDocument();
      expect(screen.queryByTestId('weavedoc-mine-browser')).not.toBeInTheDocument();
    });
  });

  // WeaveDoc 0.11.0 (ping-pong 1 #3): the page is kept alive across projects, so
  // the search and the opened material rows must not follow it to another one.
  it("starts another project's search and materials fresh", () => {
    const other = { ...makeProject('weavedoc'), projectSlug: 'other-slug' };
    setupMocks({ project: makeProject('weavedoc'), data: populated });
    vi.mocked(useProjectStore).mockReturnValue({
      projects: [makeProject('weavedoc'), other],
    } as ReturnType<typeof useProjectStore>);
    routeSlug.current = 'test-slug';
    const { rerender } = render(<WeavedocOverview />);

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    expect(screen.getByTestId('weavedoc-search-input')).toHaveValue('잔금');

    routeSlug.current = 'other-slug';
    rerender(<WeavedocOverview />);
    expect(screen.getByTestId('weavedoc-search-input')).toHaveValue('');
    routeSlug.current = 'test-slug';
  });
});
