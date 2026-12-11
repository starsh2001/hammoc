/**
 * WeavedocTruthRow Tests
 * [Source: Story 45.3 - Task 2.6]
 *
 * Rendered with the real i18n resources (ko forced by the test setup) so a key
 * miss fails loudly, and driven through a small stateful harness because the
 * row is a controlled component — the browser owns expansion.
 *
 * Two of these are regression guards rather than feature checks: the file
 * button must not expand the row (one click, one meaning), and the verbatim
 * body must come back out byte for byte (Epic 45 hard constraint 4).
 */

import { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WeavedocMaterial, WeavedocTruth } from '@hammoc/shared';

import { WeavedocTruthRow } from '../WeavedocTruthRow';
import {
  makeWeavedocMaterial,
  makeWeavedocTruth,
} from '../../../../test-utils/weavedocFixtures';

const mockRequestFileNavigation = vi.fn();
vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (
    selector: (state: { requestFileNavigation: (slug: string, path: string) => void }) => unknown,
  ) => selector({ requestFileNavigation: mockRequestFileNavigation }),
}));

function Harness({
  truth,
  sourceMaterial,
  query = '',
}: {
  truth: WeavedocTruth;
  sourceMaterial?: WeavedocMaterial;
  query?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <WeavedocTruthRow
      truth={truth}
      sourceMaterial={sourceMaterial}
      projectSlug="test-slug"
      query={query}
      expanded={expanded}
      onToggle={() => setExpanded((v) => !v)}
    />
  );
}

const BODY = '첫 줄\n\n  들여쓴 둘째 줄  ';

describe('WeavedocTruthRow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the claim, id, tags and source line while collapsed', () => {
    render(
      <Harness
        truth={makeWeavedocTruth('t132', {
          claim: '야시장 가사 전문',
          tags: ['가사', '음악'],
          source: 'm001',
          location: '§5.3 야시장',
          body: BODY,
        })}
      />,
    );

    const row = screen.getByTestId('weavedoc-truth-t132');
    expect(row).toHaveTextContent('t132');
    expect(row).toHaveTextContent('야시장 가사 전문');
    expect(row).toHaveTextContent('가사');
    expect(row).toHaveTextContent('m001 · §5.3 야시장');
    expect(screen.queryByTestId('weavedoc-truth-body-t132')).not.toBeInTheDocument();
  });

  it('expands on click and collapses on a second click', () => {
    render(<Harness truth={makeWeavedocTruth('t1', { body: BODY })} />);

    fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));
    expect(screen.getByTestId('weavedoc-truth-body-t1')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));
    expect(screen.queryByTestId('weavedoc-truth-body-t1')).not.toBeInTheDocument();
  });

  it('opens the file from the mini-button without expanding the row', () => {
    render(<Harness truth={makeWeavedocTruth('t1', { filePath: 'truths/t1.md' })} />);

    fireEvent.click(screen.getByRole('button', { name: '진실 파일 열기' }));

    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'truths/t1.md');
    // stopPropagation regression: the row must not have toggled.
    expect(screen.queryByTestId('weavedoc-truth-body-t1')).not.toBeInTheDocument();
  });

  it('renders the verbatim body unchanged, newlines and padding included', () => {
    render(<Harness truth={makeWeavedocTruth('t1', { body: BODY, location: '§2 금지 키워드' })} />);

    fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));
    const body = screen.getByTestId('weavedoc-truth-body-t1');

    expect(body.textContent).toBe(BODY);
    expect(body).toHaveClass('whitespace-pre-wrap');
    // The § location is shown twice on an expanded row (source line + verbatim
    // header), so this assertion scopes itself to the verbatim box.
    expect(body.parentElement).toHaveTextContent('verbatim 원문 · §2 금지 키워드');
  });

  it('highlights query hits in both the claim and the body without altering the text', () => {
    render(
      <Harness
        truth={makeWeavedocTruth('t1', { claim: 'SUNO 원칙', body: 'SUNO 프롬프트는 분리한다' })}
        query="suno"
      />,
    );

    fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));

    const marks = screen.getByTestId('weavedoc-truth-t1').querySelectorAll('mark');
    expect(marks).toHaveLength(2);
    expect(screen.getByTestId('weavedoc-truth-body-t1').textContent).toBe('SUNO 프롬프트는 분리한다');
  });

  it('renders every badge with its contract token spelled exactly as pull prints it', () => {
    render(
      <Harness
        truth={makeWeavedocTruth('t1', {
          asOf: '2026-08-01',
          provenance: 'adopted',
          verification: 'verified',
          fullText: true,
          source: 'm001',
        })}
        sourceMaterial={makeWeavedocMaterial('m001', { stage: 'plan', status: 'retracted' })}
      />,
    );

    expect(screen.getByTestId('weavedoc-badge-asOf')).toHaveTextContent('as_of: 2026-08-01');
    expect(screen.getByTestId('weavedoc-badge-adopted')).toHaveTextContent('ADOPTED');
    expect(screen.getByTestId('weavedoc-badge-planStage')).toHaveTextContent('PLAN-STAGE SOURCE');
    expect(screen.getByTestId('weavedoc-badge-retractedSource')).toHaveTextContent(
      'RETRACTED SOURCE',
    );
    // These two are Hammoc's own display badges, so they ARE translated.
    expect(screen.getByTestId('weavedoc-badge-verified')).toHaveTextContent('검증됨');
    expect(screen.getByTestId('weavedoc-badge-fullText')).toHaveTextContent('전문');
  });

  it('omits the source-derived badges when no material was joined', () => {
    render(<Harness truth={makeWeavedocTruth('t1', { source: 'm999' })} />);

    expect(screen.queryByTestId('weavedoc-badge-planStage')).not.toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-badge-retractedSource')).not.toBeInTheDocument();
  });

  it.each([
    [['플랫폼 정책 불변'], '[DERIVED — assumes 플랫폼 정책 불변]'],
    [[], '[DERIVED — declares no unstated assumptions]'],
    [undefined, '[DERIVED — assumptions NOT DECLARED; open the file before reuse]'],
  ])('spells the derived variant for assumptions=%s', (assumptions, contractLine) => {
    render(
      <Harness
        truth={makeWeavedocTruth('t1', {
          provenance: 'derived',
          ...(assumptions !== undefined && { assumptions }),
        })}
      />,
    );

    fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));

    expect(screen.getByTestId('weavedoc-badge-derived')).toHaveTextContent('DERIVED');
    expect(screen.getByText(contractLine)).toBeInTheDocument();
  });

  it('tints only the undeclared derived variant, because it is the one the contract warns about', () => {
    const { rerender } = render(
      <Harness truth={makeWeavedocTruth('t1', { provenance: 'derived', assumptions: [] })} />,
    );
    expect(screen.getByTestId('weavedoc-badge-derived').className).not.toContain('amber');

    rerender(<Harness truth={makeWeavedocTruth('t2', { provenance: 'derived' })} />);
    expect(screen.getByTestId('weavedoc-badge-derived').className).toContain('amber');
  });

  it('accents a full-text artifact with the left border', () => {
    render(<Harness truth={makeWeavedocTruth('t1', { fullText: true })} />);

    expect(screen.getByTestId('weavedoc-truth-t1')).toHaveClass('border-l-violet-500');
  });

  it('renders no contract line for a plain stated card', () => {
    render(<Harness truth={makeWeavedocTruth('t1', { body: 'body' })} />);

    fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));

    expect(screen.queryByTestId('weavedoc-badge-derived')).not.toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-truth-t1')).not.toHaveTextContent('DERIVED');
  });

  describe('keyboard (BS-30)', () => {
    it('puts the row head in the tab order as a button named by id and claim only', () => {
      render(
        <Harness
          truth={makeWeavedocTruth('t7', {
            claim: '야시장 가사 전문',
            tags: ['가사'],
            source: 'm001',
            body: BODY,
          })}
          sourceMaterial={makeWeavedocMaterial('m001')}
        />,
      );

      const button = screen.getByRole('button', { name: 't7 야시장 가사 전문' });
      expect(button).toHaveAttribute('tabindex', '0');
      expect(button).toHaveAttribute('aria-expanded', 'false');

      fireEvent.keyDown(button, { key: 'Enter' });
      // Expanded: the verbatim body sits outside the button, so the name stays put.
      expect(button).toHaveAttribute('aria-expanded', 'true');
      expect(button).toHaveAccessibleName('t7 야시장 가사 전문');
      expect(button).not.toContainElement(screen.getByTestId('weavedoc-truth-body-t7'));
    });

    it.each([['Enter'], [' ']])('expands and collapses with %j like a click', (key) => {
      render(<Harness truth={makeWeavedocTruth('t1', { body: BODY })} />);

      const button = screen.getByRole('button', { expanded: false });
      expect(fireEvent.keyDown(button, { key })).toBe(false);
      expect(screen.getByTestId('weavedoc-truth-body-t1')).toBeInTheDocument();

      fireEvent.keyDown(button, { key });
      expect(screen.queryByTestId('weavedoc-truth-body-t1')).not.toBeInTheDocument();
    });

    it('does not expand the row when Enter is pressed on the file button', () => {
      render(<Harness truth={makeWeavedocTruth('t1', { body: BODY })} />);

      const fileButton = screen.getByRole('button', { name: '진실 파일 열기' });
      fireEvent.keyDown(fileButton, { key: 'Enter' });
      fireEvent.click(fileButton);

      expect(mockRequestFileNavigation).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('weavedoc-truth-body-t1')).not.toBeInTheDocument();
    });
  });
});
