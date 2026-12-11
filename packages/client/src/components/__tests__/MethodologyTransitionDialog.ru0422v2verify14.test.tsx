/**
 * RU-04.2.2 v2 verify14 — the methodology transition dialog:
 * - 신규-A (verdict #24): a preview the server refused with its own 4xx code
 *   (home folder and the like) shows its reason without a retry button — the
 *   same request would be refused again; transient failures keep the button.
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MethodologyTransitionDialog } from '../MethodologyTransitionDialog';
import { ApiError } from '../../services/api/client';
import type { MethodologyTransitionPreview } from '@hammoc/shared';

vi.mock('../../services/api/projects', () => ({
  projectsApi: {
    methodologyTransitionPreview: vi.fn(),
  },
}));

import { projectsApi } from '../../services/api/projects';

const mockedPreview = vi.mocked(projectsApi.methodologyTransitionPreview);

const bmadNonePreview: MethodologyTransitionPreview = {
  activeMethodology: 'bmad',
  targetMethodology: 'none',
  entries: [
    { relativePath: '.bmad-core', isDirectory: true, methodologyOwned: true, defaultAction: 'archive' },
    { relativePath: 'docs', isDirectory: true, methodologyOwned: false, defaultAction: 'keep' },
  ],
  targetInArchive: false,
};

function renderHomeProject() {
  render(
    <MethodologyTransitionDialog
      isOpen
      projectSlug="home"
      activeMethodology="none"
      bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
      onClose={vi.fn()}
      onConfirm={vi.fn()}
    />,
  );
}

describe('MethodologyTransitionDialog (RU-04.2.2 v2 verify14)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('#24: a 409 home-folder refusal shows its reason with no retry button', async () => {
    mockedPreview.mockRejectedValue(
      new ApiError(409, 'METHODOLOGY_HOME_REFUSED', 'The home folder cannot hold a methodology.'),
    );
    renderHomeProject();

    expect(await screen.findByRole('alert')).toHaveTextContent('The home folder cannot hold a methodology.');
    expect(screen.queryByTestId('transition-preview-retry')).not.toBeInTheDocument();
    expect(mockedPreview).toHaveBeenCalledTimes(1);
  });

  it('#24: a 500 failure keeps the retry button, which re-requests the same target', async () => {
    mockedPreview.mockRejectedValueOnce(
      new ApiError(500, 'METHODOLOGY_TRANSITION_FAILED', 'Preview failed.'),
    );
    mockedPreview.mockResolvedValueOnce({ ...bmadNonePreview, activeMethodology: 'none', targetMethodology: 'bmad' });
    renderHomeProject();

    fireEvent.click(await screen.findByTestId('transition-preview-retry'));
    await screen.findByTestId('transition-target-hint');
    expect(mockedPreview).toHaveBeenCalledTimes(2);
    expect(mockedPreview).toHaveBeenLastCalledWith('home', 'bmad');
  });

  it('#24: a non-JSON 4xx (no server error code) and a network failure stay retryable', async () => {
    mockedPreview.mockRejectedValueOnce(new ApiError(404, 'UNKNOWN_ERROR', 'Request failed (404)'));
    const { unmount } = render(
      <MethodologyTransitionDialog
        isOpen
        projectSlug="p"
        activeMethodology="none"
        bundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );
    expect(await screen.findByTestId('transition-preview-retry')).toBeInTheDocument();
    unmount();

    mockedPreview.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    renderHomeProject();
    expect(await screen.findByTestId('transition-preview-retry')).toBeInTheDocument();
  });
});
