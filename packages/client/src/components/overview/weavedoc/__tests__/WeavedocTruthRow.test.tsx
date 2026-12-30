/**
 * WeavedocTruthRow Tests
 * [Source: Story 45.3 - Task 2.6; WeaveDoc 0.12.0 schema 4]
 *
 * Rendered with the real i18n resources (ko forced by the test setup) so a key
 * miss fails loudly, and driven through a small stateful harness because the
 * row is a controlled component — the browser owns expansion.
 *
 * Schema-4 cards have no body: the row shows the claim and the runtime's
 * judgment, and the expanded row reads the evidence only when the user opens
 * it — an audit view of source lines, never an answer.
 */

import { useState } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WeavedocMaterial, WeavedocTruth, WeavedocTruthEvidenceAnswer } from '@hammoc/shared';

import { WeavedocTruthRow } from '../WeavedocTruthRow';
import { methodologyStatusApi } from '../../../../services/api/methodologyStatus';
import {
  makeWeavedocJudgment,
  makeWeavedocMaterial,
  makeWeavedocTruth,
} from '../../../../test-utils/weavedocFixtures';

const mockRequestFileNavigation = vi.fn();
vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (
    selector: (state: { requestFileNavigation: (slug: string, path: string) => void }) => unknown,
  ) => selector({ requestFileNavigation: mockRequestFileNavigation }),
}));

vi.mock('../../../../services/api/methodologyStatus.js', () => ({
  methodologyStatusApi: { getWeavedocTruthEvidence: vi.fn() },
}));
const evidenceMock = vi.mocked(methodologyStatusApi.getWeavedocTruthEvidence);

function Harness({
  truth,
  sourceMaterial,
  materials = [],
  query = '',
}: {
  truth: WeavedocTruth;
  sourceMaterial?: WeavedocMaterial;
  materials?: WeavedocMaterial[];
  query?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <WeavedocTruthRow
      truth={truth}
      sourceMaterial={sourceMaterial}
      materials={materials}
      projectSlug="test-slug"
      query={query}
      expanded={expanded}
      onToggle={() => setExpanded((v) => !v)}
    />
  );
}

const QUOTE = '첫 줄\n\n  들여쓴 둘째 줄  ';

describe('WeavedocTruthRow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the claim, id, tags, source line and the runtime category while collapsed', () => {
    render(
      <Harness
        truth={makeWeavedocTruth('t132', {
          claim: '야시장 가사 전문',
          tags: ['가사', '음악'],
          source: 'm001',
          judgment: makeWeavedocJudgment({ cite: { material: 'm001', title: '앨범 문서', location: '§5.3 야시장' } }),
        })}
      />,
    );

    const row = screen.getByTestId('weavedoc-truth-t132');
    expect(row).toHaveTextContent('t132');
    expect(row).toHaveTextContent('야시장 가사 전문');
    expect(row).toHaveTextContent('가사');
    expect(row).toHaveTextContent('m001 · §5.3 야시장');
    expect(screen.getByTestId('weavedoc-truth-category-t132')).toHaveTextContent('지금 사용 가능');
    expect(screen.queryByTestId('weavedoc-truth-detail-t132')).not.toBeInTheDocument();
  });

  it('shows a card the runtime holds back with its category and its blockers verbatim', () => {
    render(
      <Harness
        truth={makeWeavedocTruth('t2', {
          judgment: makeWeavedocJudgment({ category: 'review', blockers: ['C:review', 'S:check'] }),
        })}
      />,
    );

    expect(screen.getByTestId('weavedoc-truth-category-t2')).toHaveTextContent('재판정 대기');
    expect(screen.getByTestId('weavedoc-truth-blockers-t2')).toHaveTextContent('C:review · S:check');
  });

  it('reads a card with no judgment as not judged — never as usable', () => {
    render(<Harness truth={makeWeavedocTruth('t3', { judgment: undefined })} />);

    expect(screen.getByTestId('weavedoc-truth-category-t3')).toHaveTextContent('판정 없음');
    fireEvent.click(screen.getByTestId('weavedoc-truth-t3'));
    expect(screen.getByTestId('weavedoc-truth-unjudged-t3')).toBeInTheDocument();
  });

  it('expands into the judgment detail — the four axes in the runtime words — and collapses again', () => {
    render(
      <Harness
        truth={makeWeavedocTruth('t1', {
          judgment: makeWeavedocJudgment({
            axes: { V: 'carried', S: 'ok', C: 'settled', W: 'clean' },
            verification: { state: 'carried', reason: null, limit: 'carried from the v3 verification' },
            evidence: { count: 2, live: 1, legacy: 1 },
          }),
        })}
      />,
    );

    fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));
    expect(screen.getByTestId('weavedoc-truth-axes-t1')).toHaveTextContent('V carried · S ok · C settled · W clean');
    const detail = screen.getByTestId('weavedoc-truth-detail-t1');
    expect(detail).toHaveTextContent('carried from the v3 verification');
    expect(detail).toHaveTextContent('근거 항목 2 · 유효 1 · 이전 기록 1');

    fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));
    expect(screen.queryByTestId('weavedoc-truth-detail-t1')).not.toBeInTheDocument();
  });

  it('opens the file from the mini-button without expanding the row', () => {
    render(<Harness truth={makeWeavedocTruth('t1', { filePath: 'truths/t1.md' })} />);

    fireEvent.click(screen.getByRole('button', { name: '사실 파일 열기' }));

    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'truths/t1.md');
    // stopPropagation regression: the row must not have toggled.
    expect(screen.queryByTestId('weavedoc-truth-detail-t1')).not.toBeInTheDocument();
  });

  it('highlights query hits in the claim without altering the text', () => {
    render(<Harness truth={makeWeavedocTruth('t1', { claim: 'SUNO 원칙과 suno 예외' })} query="suno" />);

    const marks = screen.getByTestId('weavedoc-truth-t1').querySelectorAll('mark');
    expect(marks).toHaveLength(2);
    expect(screen.getByRole('button', { name: /t1/ })).toHaveTextContent('SUNO 원칙과 suno 예외');
  });

  it('renders every badge with its contract token spelled exactly as pull prints it', () => {
    render(
      <Harness
        truth={makeWeavedocTruth('t1', {
          asOf: '2026-08-01',
          provenance: 'adopted',
          fullText: true,
          source: 'm001',
        })}
        sourceMaterial={makeWeavedocMaterial('m001', { stage: 'plan', status: 'retracted' })}
      />,
    );

    expect(screen.getByTestId('weavedoc-badge-asOf')).toHaveTextContent('as_of: 2026-08-01');
    expect(screen.getByTestId('weavedoc-badge-adopted')).toHaveTextContent('ADOPTED');
    expect(screen.getByTestId('weavedoc-badge-planStage')).toHaveTextContent('PLAN-STAGE SOURCE');
    expect(screen.getByTestId('weavedoc-badge-retractedSource')).toHaveTextContent('RETRACTED SOURCE');
    // Hammoc's own display badge, so it IS translated.
    expect(screen.getByTestId('weavedoc-badge-fullText')).toHaveTextContent('전문');
    // The ledger-derived "verified" badge is gone: the runtime's judgment says it.
    expect(screen.queryByTestId('weavedoc-badge-verified')).not.toBeInTheDocument();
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
    render(<Harness truth={makeWeavedocTruth('t1')} />);

    fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));

    expect(screen.queryByTestId('weavedoc-badge-derived')).not.toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-truth-t1')).not.toHaveTextContent('DERIVED');
  });

  describe('evidence disclosure (audit read, on demand)', () => {
    const answer: WeavedocTruthEvidenceAnswer = {
      ok: true,
      id: 't1',
      claim: 't1 claim',
      grounding: { state: 'ok', reasons: [] },
      readable: true,
      entries: [
        { id: 'e1', role: 'primary', material: 'm001', location: 'L12', anchor: ['계약', '기간'], quote: QUOTE, state: 'ok', reasons: [] },
        { id: 'e2', role: 'corroborating', material: 'm002', location: null, anchor: null, quote: '둘째 근거', state: 'check', reasons: ['revision moved'] },
      ],
    };

    it('asks nothing until opened, then shows each entry as an audit source line, verbatim', async () => {
      evidenceMock.mockResolvedValue(answer);
      render(
        <Harness
          truth={makeWeavedocTruth('t1')}
          materials={[makeWeavedocMaterial('m001', { title: '계약서', filePath: 'materials/m001/converted.md' })]}
        />,
      );

      fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));
      expect(evidenceMock).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('weavedoc-evidence-toggle-t1'));
      expect(evidenceMock).toHaveBeenCalledWith('test-slug', 't1');
      // The disclosure says what it is before anything loads.
      expect(screen.getByTestId('weavedoc-evidence-body-t1')).toHaveTextContent('감사용 원문 줄이며 답이 아닙니다');

      const first = await screen.findByTestId('weavedoc-evidence-entry-e1');
      expect(first).toHaveTextContent('primary');
      expect(first).toHaveTextContent('계약서');
      expect(first).toHaveTextContent('L12 · 계약 › 기간');
      expect(first.querySelector('pre')!.textContent).toBe(QUOTE);
      expect(screen.getByTestId('weavedoc-evidence-state-e2')).toHaveTextContent('check');
      expect(screen.getByTestId('weavedoc-evidence-entry-e2')).toHaveTextContent('revision moved');
      // The toggle click must not collapse the row it sits in.
      expect(screen.getByTestId('weavedoc-truth-detail-t1')).toBeInTheDocument();

      // Closing and reopening does not ask again; reload does.
      fireEvent.click(screen.getByTestId('weavedoc-evidence-toggle-t1'));
      fireEvent.click(screen.getByTestId('weavedoc-evidence-toggle-t1'));
      expect(evidenceMock).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByTestId('weavedoc-evidence-reload-t1'));
      await waitFor(() => expect(evidenceMock).toHaveBeenCalledTimes(2));
    });

    it('shows the loading state while the runtime reads', () => {
      evidenceMock.mockReturnValue(new Promise(() => {}));
      render(<Harness truth={makeWeavedocTruth('t1')} />);

      fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));
      fireEvent.click(screen.getByTestId('weavedoc-evidence-toggle-t1'));

      expect(screen.getByTestId('weavedoc-evidence-body-t1')).toHaveTextContent('근거를 읽는 중');
    });

    it('prints a refusal with its reason, never as "no evidence"', async () => {
      evidenceMock.mockResolvedValue({ ok: false, reason: 'currency-unreadable', message: 'bad json' });
      render(<Harness truth={makeWeavedocTruth('t1')} />);

      fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));
      fireEvent.click(screen.getByTestId('weavedoc-evidence-toggle-t1'));

      const refused = await screen.findByTestId('weavedoc-evidence-refused-t1');
      expect(refused).toHaveTextContent('재판정 장부');
      expect(refused).toHaveTextContent('(bad json)');
      expect(screen.getByTestId('weavedoc-evidence-body-t1')).not.toHaveTextContent('근거 항목이 없습니다');
    });

    it('says when the evidence file could not be read whole', async () => {
      evidenceMock.mockResolvedValue({ ...answer, readable: false, entries: [] });
      render(<Harness truth={makeWeavedocTruth('t1')} />);

      fireEvent.click(screen.getByTestId('weavedoc-truth-t1'));
      fireEvent.click(screen.getByTestId('weavedoc-evidence-toggle-t1'));

      expect(await screen.findByText(/근거 파일을 온전히 읽지 못했습니다/)).toBeInTheDocument();
    });
  });

  describe('keyboard (BS-30)', () => {
    it('puts the row head in the tab order as a button named by id and claim only', () => {
      render(
        <Harness
          truth={makeWeavedocTruth('t7', { claim: '야시장 가사 전문', tags: ['가사'], source: 'm001' })}
          sourceMaterial={makeWeavedocMaterial('m001')}
        />,
      );

      const button = screen.getByRole('button', { name: 't7 야시장 가사 전문' });
      expect(button).toHaveAttribute('tabindex', '0');
      expect(button).toHaveAttribute('aria-expanded', 'false');

      fireEvent.keyDown(button, { key: 'Enter' });
      // Expanded: the detail sits outside the button, so the name stays put.
      expect(button).toHaveAttribute('aria-expanded', 'true');
      expect(button).toHaveAccessibleName('t7 야시장 가사 전문');
      expect(button).not.toContainElement(screen.getByTestId('weavedoc-truth-detail-t7'));
    });

    it.each([['Enter'], [' ']])('expands and collapses with %j like a click', (key) => {
      render(<Harness truth={makeWeavedocTruth('t1')} />);

      const button = screen.getByRole('button', { expanded: false });
      expect(fireEvent.keyDown(button, { key })).toBe(false);
      expect(screen.getByTestId('weavedoc-truth-detail-t1')).toBeInTheDocument();

      fireEvent.keyDown(button, { key });
      expect(screen.queryByTestId('weavedoc-truth-detail-t1')).not.toBeInTheDocument();
    });

    it('does not expand the row when Enter is pressed on the file button', () => {
      render(<Harness truth={makeWeavedocTruth('t1')} />);

      const fileButton = screen.getByRole('button', { name: '사실 파일 열기' });
      fireEvent.keyDown(fileButton, { key: 'Enter' });
      fireEvent.click(fileButton);

      expect(mockRequestFileNavigation).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('weavedoc-truth-detail-t1')).not.toBeInTheDocument();
    });
  });
});
