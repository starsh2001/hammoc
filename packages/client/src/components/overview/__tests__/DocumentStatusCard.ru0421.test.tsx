/**
 * RU-04.2.1 v2 verdict regression #21 (Story 65.4) — the document card's
 * "create" button records its work and opens it instead of starting it again.
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { BmadDocuments } from '@hammoc/shared';
import { DocumentStatusCard } from '../DocumentStatusCard';
import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'new-session'),
}));

const prdMissing: BmadDocuments = {
  prd: { exists: false, path: 'docs/prd.md' },
  architecture: { exists: true, path: 'docs/architecture.md' },
  supplementary: [],
};

const renderCard = (sessions: Array<{ sessionId: string; origin: string; isStreaming?: boolean }>) =>
  render(
    <MemoryRouter>
      <DocumentStatusCard
        documents={prdMissing}
        auxiliaryDocuments={[]}
        projectSlug="proj"
        launches={{
          runs: [],
          sessions: sessions.map((s) => ({ startedAt: new Date().toISOString(), ...s })),
          forgetSession: vi.fn(async () => undefined),
        }}
      />
    </MemoryRouter>,
  );

beforeEach(() => {
  vi.clearAllMocks();
});

describe('RU-04.2.1 v2 #21 — document create button', () => {
  it('records its action with the conversation it starts', () => {
    renderCard([]);

    fireEvent.click(screen.getByTitle('작성하러 가기'));

    expect(startSessionWithPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: '/BMad:agents:pm', origin: 'bmad-doc:prd' }),
    );
  });

  it('opens the document work already going instead of starting it again', () => {
    renderCard([{ sessionId: 'prd-running', origin: 'bmad-doc:prd', isStreaming: true }]);

    expect(screen.getByTestId('launched-work-note')).toBeInTheDocument();
    fireEvent.click(screen.getByTitle('작성하러 가기'));

    expect(startSessionWithPrompt).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/project/proj/session/prd-running');
  });
});
