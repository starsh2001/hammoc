/**
 * RU-04.2.2 v2 verify18 신규-B (verdict #30) — an empty originals list only
 * means "came in without a file" for the origins that never have one
 * (conversation · user-answer · prior-doc). For `file`/`research` (which keep
 * `source.*` in the folder), no origin, or an unknown one, the original may
 * have been deleted or moved or the folder unreadable, so the detail must not
 * claim the material came in fileless. `source_path` does not decide it: the
 * fileless origins carry a non-path handle there too.
 */

import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WeavedocMaterial, WeavedocMaterialFragmentsAnswer } from '@hammoc/shared';

import { WeavedocMaterialDetail } from '../WeavedocMaterialDetail';
import { makeWeavedocMaterial, makeWeavedocStatus } from '../../../../test-utils/weavedocFixtures';

vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (selector: (state: { requestFileNavigation: () => void }) => unknown) =>
    selector({ requestFileNavigation: vi.fn() }),
}));

const mockGetFragments = vi.fn<(slug: string, id: string) => Promise<WeavedocMaterialFragmentsAnswer>>();
vi.mock('../../../../services/api/methodologyStatus.js', () => ({
  methodologyStatusApi: {
    getWeavedocMaterialFragments: (slug: string, id: string) => mockGetFragments(slug, id),
  },
}));

const FILELESS = '대화·답변처럼 파일 없이 들어온 자료입니다';
const MISSING = '이 자료 폴더에 없습니다 — 지워졌거나 옮겨졌거나';

function renderDetail(material: WeavedocMaterial) {
  return render(
    <WeavedocMaterialDetail
      material={material}
      data={makeWeavedocStatus({ materials: [material] })}
      projectSlug="test-slug"
      linked={undefined}
    />,
  );
}

describe('WeavedocMaterialDetail empty originals (RU-04.2.2 v2 verify18 #30)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetFragments.mockReturnValue(new Promise(() => {}));
  });

  it.each(['file', 'research'])('a %s material with no source.* does not claim it came in without a file', (origin) => {
    renderDetail(makeWeavedocMaterial('m001', { origin, sourcePath: 'inbox/계약서.pdf', originals: [] }));
    const detail = screen.getByTestId('weavedoc-material-detail-m001');
    expect(detail).toHaveTextContent(MISSING);
    expect(detail).not.toHaveTextContent(FILELESS);
  });

  it('a material with no origin (or an unknown one) does not name a reason either', () => {
    renderDetail(makeWeavedocMaterial('m001', { originals: [] }));
    expect(screen.getByTestId('weavedoc-material-detail-m001')).toHaveTextContent(MISSING);
  });

  it.each(['conversation', 'user-answer', 'prior-doc'])(
    'a %s material keeps the fileless wording even with a source_path handle',
    (origin) => {
      renderDetail(makeWeavedocMaterial('m001', { origin, sourcePath: '2026-11-08 회의', originals: [] }));
      const detail = screen.getByTestId('weavedoc-material-detail-m001');
      expect(detail).toHaveTextContent(FILELESS);
      expect(detail).not.toHaveTextContent(MISSING);
    },
  );

  it('shows neither wording when originals are listed', () => {
    renderDetail(makeWeavedocMaterial('m001', { origin: 'file', originals: ['source.pdf'] }));
    const detail = screen.getByTestId('weavedoc-material-detail-m001');
    expect(detail).not.toHaveTextContent(FILELESS);
    expect(detail).not.toHaveTextContent(MISSING);
    expect(detail).toHaveTextContent('source.pdf');
  });
});
