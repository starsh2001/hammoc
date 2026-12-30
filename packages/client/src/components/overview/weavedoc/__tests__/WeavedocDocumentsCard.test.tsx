/**
 * WeavedocDocumentsCard Tests
 * [Source: Story 45.4 - Task 3.6]
 *
 * The load-bearing case is the empty state's BUTTON COUNT. The offer card is the
 * overlay's only launch surface, and a "start a plan" button added here would
 * look like a helpful shortcut while putting two sessions behind one intent —
 * nothing about the rendered card would look wrong.
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { WeavedocDocumentsCard } from '../WeavedocDocumentsCard';
import {
  makeWeavedocDocument,
  makeWeavedocStatus,
  type WeavedocStatusOverrides,
} from '../../../../test-utils/weavedocFixtures';

const mockRequestFileNavigation = vi.fn();
vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (
    selector: (state: { requestFileNavigation: (slug: string, path: string) => void }) => unknown,
  ) => selector({ requestFileNavigation: mockRequestFileNavigation }),
}));

const DOCUMENTS = [
  makeWeavedocDocument('character-bible', 'done', {
    docType: 'bible',
    citedTruths: ['t001', 't002', 't003'],
    scopeTags: ['세하'],
  }),
  makeWeavedocDocument('lyrics-guide', 'drafting', { outputMode: 'multi' }),
  makeWeavedocDocument('timeline', 'planned', { outputMode: 'none' }),
  makeWeavedocDocument('reference-sheet', 'reviewing'),
  // Stale arrives because ANOTHER file changed — the drift this card is for.
  makeWeavedocDocument('world-setting', 'stale'),
  // Verbatim frontmatter outside the contract vocabulary.
  makeWeavedocDocument('legacy-doc', 'archived'),
];

function renderCard(overrides: WeavedocStatusOverrides = {}, scrollNonce?: number | null) {
  return render(
    <WeavedocDocumentsCard
      data={makeWeavedocStatus({ documents: DOCUMENTS, ...overrides })}
      projectSlug="test-slug"
      scrollNonce={scrollNonce}
    />,
  );
}

describe('WeavedocDocumentsCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('counts done and drafting in the header pill', () => {
    // `derived` rolls up staleDocuments but never this split, so counting it
    // here competes with no census number.
    renderCard();

    expect(screen.getByText('확정 1 · 작성중 1')).toBeInTheDocument();
  });

  it('renders every document status, printing an out-of-vocabulary one verbatim', () => {
    renderCard();

    expect(screen.getByTestId('weavedoc-document-status-character-bible')).toHaveTextContent('done');
    expect(screen.getByTestId('weavedoc-document-status-lyrics-guide')).toHaveTextContent('drafting');
    expect(screen.getByTestId('weavedoc-document-status-timeline')).toHaveTextContent('planned');
    expect(screen.getByTestId('weavedoc-document-status-reference-sheet')).toHaveTextContent(
      'reviewing',
    );
    expect(screen.getByTestId('weavedoc-document-status-world-setting')).toHaveTextContent('stale');

    const unknown = screen.getByTestId('weavedoc-document-status-legacy-doc');
    expect(unknown).toHaveTextContent('archived');
    expect(unknown.className).toContain('text-gray-500');
  });

  it('renders the row fields: doc type, output shape and the cited counts', () => {
    renderCard();

    const row = screen.getByTestId('weavedoc-document-character-bible');
    expect(row).toHaveTextContent('bible');
    expect(row).toHaveTextContent('final.md');
    expect(row).toHaveTextContent('인용 사실 3 · 필수 0 · scope 1');
  });

  it('renders the three output shapes as they exist on disk', () => {
    renderCard();

    expect(screen.getByTestId('weavedoc-document-lyrics-guide')).toHaveTextContent('final/');
    expect(screen.getByTestId('weavedoc-document-timeline')).toHaveTextContent('출력 미확정');
  });

  it('marks a stale document as drift without reordering the list', () => {
    renderCard();

    const row = screen.getByTestId('weavedoc-document-world-setting');
    expect(row).toHaveTextContent('재검토 필요(drift)');
    // The badge is the whole message. The sentence that used to explain what
    // stale MEANS repeated under every stale document, which on a mine with
    // several of them was the same paragraph over and over.
    expect(row).not.toHaveTextContent('인용한 사실이 바뀌면');

    // Server order is kept — a client-side lift would be a second source of truth.
    const ids = screen
      .getAllByTestId(/^weavedoc-document-/)
      .map((el) => el.getAttribute('data-testid') ?? '')
      .filter((id) => !id.startsWith('weavedoc-document-status-'));
    expect(ids).toEqual(DOCUMENTS.map((doc) => `weavedoc-document-${doc.docId}`));
  });

  it('opens the plan file of a row', () => {
    renderCard();

    fireEvent.click(
      within(screen.getByTestId('weavedoc-document-character-bible')).getByRole('button'),
    );

    expect(mockRequestFileNavigation).toHaveBeenCalledWith(
      'test-slug',
      'documents/character-bible/plan.md',
    );
  });

  it('offers prose and NO button in the empty state', () => {
    renderCard({ documents: [] });

    const empty = screen.getByTestId('weavedoc-documents-empty');
    expect(empty).toHaveTextContent('아직 작성된 문서가 없습니다.');
    expect(empty).toHaveTextContent('plan');
    // The offer card launches plan; a second surface here means two sessions.
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('scrolls itself into view when the stale row jumps here', () => {
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
    const { rerender } = renderCard({}, null);
    scrollSpy.mockClear();

    rerender(
      <WeavedocDocumentsCard
        data={makeWeavedocStatus({ documents: DOCUMENTS })}
        projectSlug="test-slug"
        scrollNonce={1}
      />,
    );

    expect(scrollSpy).toHaveBeenCalledTimes(1);
    scrollSpy.mockRestore();
  });
});
