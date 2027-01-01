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
import { projectsApi } from '../../services/api/projects';
import {
  makeGateBlockedWeavedocStatus,
  makeOlderServerWeavedocStatus,
  makeWeavedocDocument,
  makeWeavedocJudgment,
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

const populated = makeWeavedocStatus({
  counts: { truths: 263, tags: 35, materials: 37, fullText: 34 },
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

    const { container } = render(<WeavedocOverview runs={null} />);

    expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
  });

  it('shows the inline error card with retry on fetch failure', () => {
    setupMocks({ project: makeProject('weavedoc'), error: '스캔 실패' });

    render(<WeavedocOverview runs={null} />);

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('WeaveDoc 현황 로드 실패')).toBeInTheDocument();
    expect(screen.getByText('스캔 실패')).toBeInTheDocument();

    fireEvent.click(screen.getByText('다시 시도'));
    expect(mockRetry).toHaveBeenCalledTimes(1);
  });

  // ISSUE-124: cached data + refetch failure → stale notice, not the red error card
  it('shows the stale notice instead of the error card when cached data is visible', () => {
    setupMocks({ project: makeProject('weavedoc'), data: populated, error: '스캔 실패' });

    render(<WeavedocOverview runs={null} />);

    expect(screen.getByTestId('methodology-stale-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('methodology-load-error')).not.toBeInTheDocument();
    expect(screen.queryByText('WeaveDoc 현황 로드 실패')).not.toBeInTheDocument();
  });

  it('renders the summary, human-turn, offer cards and the mine browser on success', () => {
    setupMocks({ project: makeProject('weavedoc'), data: populated });

    render(<WeavedocOverview runs={null} />);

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

  it('sends a human-queue row to the board, where its items are ruled (Story BS-57)', () => {
    // Story 45.2 left these rows as plain text because they had nowhere to go
    // yet; Story 45.4 sent them to the open-item sections, Story BS-57 to the board.
    setupMocks({ project: makeProject('weavedoc'), data: populated });

    render(<WeavedocOverview runs={null} />);
    fireEvent.click(screen.getByTestId('weavedoc-human-notice').querySelector('summary')!);
    fireEvent.click(within(screen.getByTestId('weavedoc-human-hq')).getByRole('button'));

    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/board');
  });

  it('scrolls to the documents card from the stale-document row', () => {
    setupMocks({ project: makeProject('weavedoc'), data: populated });

    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(<WeavedocOverview runs={null} />);
    scrollSpy.mockClear();

    fireEvent.click(screen.getByTestId('weavedoc-human-notice').querySelector('summary')!);
    fireEvent.click(within(screen.getByTestId('weavedoc-human-stale')).getByRole('button'));

    // The stale row lands on a card with no inner state — a scroll is the jump.
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('weavedoc-documents-card')).toBeVisible();
    scrollSpy.mockRestore();
  });

  // Schema 4: the runtime's review work lands on the truth browser, opened on
  // the category the row counted.
  it("opens the truth browser on the runtime's review category from the human-turn row", () => {
    setupMocks({
      project: makeProject('weavedoc'),
      data: makeWeavedocStatus({
        counts: { truths: 3 },
        truths: [
          makeWeavedocTruth('t1'),
          makeWeavedocTruth('t2', { judgment: makeWeavedocJudgment({ category: 'review' }) }),
          makeWeavedocTruth('t3', { judgment: makeWeavedocJudgment({ category: 'uncurated' }) }),
        ],
      }),
    });

    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(<WeavedocOverview runs={null} />);
    scrollSpy.mockClear();

    fireEvent.click(screen.getByTestId('weavedoc-human-notice').querySelector('summary')!);
    fireEvent.click(within(screen.getByTestId('weavedoc-human-review')).getByRole('button'));

    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('weavedoc-truth-t2')).toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-truth-t1')).not.toBeInTheDocument();

    fireEvent.click(within(screen.getByTestId('weavedoc-human-uncurated')).getByRole('button'));
    expect(screen.getByTestId('weavedoc-truth-t3')).toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-truth-t2')).not.toBeInTheDocument();
    scrollSpy.mockRestore();
  });

  // RU-04.2.2 v2 verify6 신규-A: a client built after a contract change meets a
  // status from the server build before it until that server restarts. The
  // cards used to read the new fields bare and threw to the app's top-level
  // error boundary — the whole app became an error screen. With no runtime
  // account at all, the account reads as unknown, never as zero.
  it('renders every card from an older server status that lacks the newer fields', () => {
    setupMocks({
      project: makeProject('weavedoc'),
      data: makeOlderServerWeavedocStatus({
        materials: [makeWeavedocMaterial('m001', { title: '1차 회의록', status: 'converted', sourcePath: 'inbox/회의록.md' })],
        truths: [makeWeavedocTruth('t1', { source: 'm001', claim: '계약 기간은 12개월' })],
        documents: [makeWeavedocDocument('d1', 'stale')],
        counts: { truths: 1, materials: 1 },
        openItems: { staleDocuments: 1, questions: 1 },
      }),
    });

    render(<WeavedocOverview runs={null} />);

    expect(screen.getByTestId('weavedoc-stat-truths')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-current-unknown')).toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-current-headline')).not.toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-human-notice')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-human-current')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-documents-card')).toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-propagation-owed')).not.toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-mine-browser')).toBeInTheDocument();
    // The card the runtime did not judge reads as not judged — never as usable.
    expect(screen.getByTestId('weavedoc-truth-category-t1')).toHaveTextContent('판정 없음');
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

    render(<WeavedocOverview runs={null} />);

    expect(screen.queryByTestId('weavedoc-human-fulltext')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('weavedoc-stat-fullText'));

    expect(screen.getByTestId('weavedoc-truth-t1')).toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-truth-t2')).not.toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-mine-count')).toHaveTextContent('표시 1 · 전체 2');
    expect(screen.getByTestId('weavedoc-mine-browser')).toBeVisible();
  });

  it('renders no WeaveDoc cards for non-WeaveDoc projects and skips the fetch', () => {
    setupMocks({ project: makeProject('none') });

    render(<WeavedocOverview runs={null} />);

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

    render(<WeavedocOverview runs={null} />);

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

    render(<WeavedocOverview runs={null} />);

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

    render(<WeavedocOverview runs={null} />);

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

    render(<WeavedocOverview runs={null} />);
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

    render(<WeavedocOverview runs={null} />);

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
    // WeaveDoc 0.12.0 reads schema 4 only: a v3 mine is refused whole, and the
    // banner walks the runtime's own `migrate v4` (handoff §4) — never an old
    // bridge, and never an empty mine.
    it('shows the migrate-v4 steps and both cautions for a v3 mine and suppresses all cards', () => {
      setupMocks({
        project: makeProject('weavedoc'),
        data: makeGateBlockedWeavedocStatus('VER-V3-MIGRATE', { projectVersion: 3, configVersion: 3 }),
      });

      render(<WeavedocOverview runs={null} />);

      const banner = screen.getByTestId('weavedoc-version-banner-migration');
      expect(banner).toHaveTextContent('이주 필요');
      expect(banner).toHaveTextContent('VER-V3-MIGRATE');
      expect(banner).toHaveTextContent('schema 4 만 읽어서');
      expect(banner).toHaveTextContent('project.md 3 · config.yaml 3');
      const steps = within(screen.getByTestId('weavedoc-migration-steps')).getAllByRole('listitem');
      expect(steps.map((li) => li.querySelector('code')!.textContent)).toEqual([
        '1. node .weavedoc/bin/weavedoc.mjs version',
        '2. node .weavedoc/bin/weavedoc.mjs migrate v4 --check',
        '3. node .weavedoc/bin/weavedoc.mjs migrate v4 --apply [--backup-to <dir>]',
        '4. node .weavedoc/bin/weavedoc.mjs migrate v4 --worklist',
      ]);
      expect(steps[1]).toHaveTextContent('아무것도 쓰지 않습니다');
      expect(steps[2]).toHaveTextContent('--rollback 으로 되돌립니다');
      const cautions = screen.getByTestId('weavedoc-migration-cautions');
      expect(cautions).toHaveTextContent('옛 번들로 먼저 끝내세요');
      expect(cautions).toHaveTextContent('seal 이 의도대로 stale');
      expect(banner).not.toHaveTextContent('bridge runtime');
      expect(screen.getAllByRole('alert')).toHaveLength(2);
      expectCardsAbsent();
    });

    // BS-54 — the bundled runtime moves a v3 mine: the offer sits above the
    // banner, which points at it and keeps the steps for doing it by hand.
    it('offers the move above a v3 banner, and the banner points at it', () => {
      setupMocks({
        project: makeProject('weavedoc'),
        data: {
          ...makeGateBlockedWeavedocStatus('VER-V3-MIGRATE', { projectVersion: 3, configVersion: 3 }),
          upgrade: { from: '0.12.7', to: '1.0.0', migrates: true },
        },
      });
      render(<WeavedocOverview runs={null} />);
      const offer = screen.getByTestId('weavedoc-upgrade-offer');
      expect(offer).toHaveTextContent('WeaveDoc 1.0.0');
      const banner = screen.getByTestId('weavedoc-version-banner-migration');
      expect(banner).toHaveTextContent('WeaveDoc 으로 바로 옮길 수 있습니다');
      expect(offer.compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expectCardsAbsent();
    });

    it('offers a newer runtime on an open gate, and nothing without an offer', () => {
      setupMocks({ project: makeProject('weavedoc'), data: { ...populated, upgrade: { from: '0.12.7', to: '1.0.0', migrates: false } } });
      const { unmount } = render(<WeavedocOverview runs={null} />);
      expect(screen.getByTestId('weavedoc-upgrade-offer')).toHaveTextContent('0.12.7');
      unmount();
      setupMocks({ project: makeProject('weavedoc'), data: populated });
      render(<WeavedocOverview runs={null} />);
      expect(screen.queryByTestId('weavedoc-upgrade-offer')).not.toBeInTheDocument();
    });

    it('keeps the outcome on screen when the move opens the gate', async () => {
      const upgrade = vi.spyOn(projectsApi, 'upgradeWeavedoc').mockResolvedValueOnce({
        upgraded: true,
        from: '0.12.7',
        to: '1.0.0',
        migrated: true,
        commits: [{ sha: 'aaaaaaa1111', subject: 'chore(weavedoc): upgrade WeaveDoc 0.12.7 -> 1.0.0 (runtime and skills)' }],
      });
      setupMocks({
        project: makeProject('weavedoc'),
        data: {
          ...makeGateBlockedWeavedocStatus('VER-V3-MIGRATE', { projectVersion: 3, configVersion: 3 }),
          upgrade: { from: '0.12.7', to: '1.0.0', migrates: true },
        },
      });
      const { rerender } = render(<WeavedocOverview runs={null} />);
      fireEvent.click(screen.getByTestId('weavedoc-upgrade-button'));
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '올리기' }));
      expect(await screen.findByTestId('weavedoc-upgrade-done')).toBeInTheDocument();
      expect(mockRetry).toHaveBeenCalled();
      // The next status read finds a schema-4 mine and no offer.
      setupMocks({ project: makeProject('weavedoc'), data: populated });
      rerender(<WeavedocOverview runs={null} />);
      expect(screen.queryByTestId(/^weavedoc-version-banner-/)).not.toBeInTheDocument();
      expect(screen.getByTestId('weavedoc-upgrade-done')).toBeInTheDocument();
      upgrade.mockRestore();
    });

    it('shows the migration banner with the pinned v2→v3 bridge runtime, then migrate v4, for a v2 mine', () => {
      // The in-place migrator retired upstream in 0.6.15 — the banner names the
      // pinned bridge runtime, never a runnable `upgrade` command.
      setupMocks({
        project: makeProject('weavedoc'),
        data: makeGateBlockedWeavedocStatus('VER-V2-UPGRADE', {
          projectVersion: 2,
          configVersion: 2,
        }),
      });

      render(<WeavedocOverview runs={null} />);

      const alerts = screen.getAllByRole('alert');
      expect(alerts).toHaveLength(2);
      const banner = screen.getByTestId('weavedoc-version-banner-migration');
      expect(banner).toHaveTextContent('이주 필요');
      expect(banner).toHaveTextContent('1. weavedoc bridge runtime v0.6.14 (commit ccdd8f8) — v2 → v3');
      expect(banner).toHaveTextContent('2. node .weavedoc/bin/weavedoc.mjs version');
      expect(banner).toHaveTextContent('5. node .weavedoc/bin/weavedoc.mjs migrate v4 --worklist');
      expect(screen.getByTestId('weavedoc-migration-cautions')).toBeInTheDocument();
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

      render(<WeavedocOverview runs={null} />);

      const banner = screen.getByTestId('weavedoc-version-banner-migration');
      expect(banner).toHaveTextContent(
        '1. weavedoc bridge runtime v0.5.21 (commit a1c3687) — v1 → v2',
      );
      expect(banner).toHaveTextContent(
        '2. weavedoc bridge runtime v0.6.14 (commit ccdd8f8) — v2 → v3',
      );
      expect(banner).toHaveTextContent('3. node .weavedoc/bin/weavedoc.mjs version');
      expect(banner).toHaveTextContent('4. node .weavedoc/bin/weavedoc.mjs migrate v4 --check');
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

      render(<WeavedocOverview runs={null} />);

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
      expect(screen.queryByTestId('weavedoc-migration-steps')).not.toBeInTheDocument();
      expectCardsAbsent();
    });

    it('shows the unreadable banner when the version is not an integer and suppresses all cards', () => {
      setupMocks({
        project: makeProject('weavedoc'),
        data: makeGateBlockedWeavedocStatus('VER-NOT-INT', {
          projectVersion: null,
          configVersion: 4,
        }),
      });

      render(<WeavedocOverview runs={null} />);

      const alerts = screen.getAllByRole('alert');
      expect(alerts).toHaveLength(2);
      expect(screen.getByTestId('weavedoc-version-banner-unreadable')).toHaveTextContent(
        '버전 판독 불가',
      );
      // The measured values are what explain the block — including the absent one.
      expect(screen.getByTestId('weavedoc-version-banner-unreadable')).toHaveTextContent(
        'project.md 없음 · config.yaml 4',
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

      render(<WeavedocOverview runs={null} />);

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
    const { rerender } = render(<WeavedocOverview runs={null} />);

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    expect(screen.getByTestId('weavedoc-search-input')).toHaveValue('잔금');

    routeSlug.current = 'other-slug';
    rerender(<WeavedocOverview runs={null} />);
    expect(screen.getByTestId('weavedoc-search-input')).toHaveValue('');
    routeSlug.current = 'test-slug';
  });
});
