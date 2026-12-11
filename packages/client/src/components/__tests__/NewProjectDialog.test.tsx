/**
 * NewProjectDialog Tests
 * [Source: Story 3.6 - Task 6]
 */

import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BrowseResponse } from '@hammoc/shared';
import { NewProjectDialog } from '../NewProjectDialog';
import { useProjectStore } from '../../stores/projectStore';
import { systemBrowseApi } from '../../services/api/systemBrowse.js';
import { resetServerPathExampleCache } from '../../hooks/useServerPathExample';

// Mock the project store. The real zustand hook also exposes `getState` (the
// dialog reads the LIVE fetching flag through it), so the mock mirrors that by
// delegating to the hook mock — per-test mockReturnValue overrides flow through.
vi.mock('../../stores/projectStore', () => {
  const hook = vi.fn();
  (hook as unknown as { getState: () => unknown }).getState = () => hook();
  return { useProjectStore: hook };
});

// Mock the system browse API consumed by the directory browser dialog (Story 34.2)
vi.mock('../../services/api/systemBrowse.js', () => ({
  systemBrowseApi: {
    browse: vi.fn(),
    mkdir: vi.fn(),
    rename: vi.fn(),
  },
}));

describe('NewProjectDialog', () => {
  const mockOnClose = vi.fn();
  const mockOnSuccess = vi.fn();
  const mockCreateProject = vi.fn();
  const mockValidatePath = vi.fn();
  const mockClearCreateError = vi.fn();
  const mockClearPathValidation = vi.fn();
  const mockAbortCreation = vi.fn();
  const mockFetchMethodologyBundles = vi.fn();

  const defaultStoreState = {
    isCreating: false,
    createError: null,
    pathValidation: null,
    isValidating: false,
    createProject: mockCreateProject,
    validatePath: mockValidatePath,
    clearCreateError: mockClearCreateError,
    clearPathValidation: mockClearPathValidation,
    abortCreation: mockAbortCreation,
    methodologyBundles: [{ methodology: 'bmad', versions: ['4.44.3'] }],
    isFetchingBundles: false,
    fetchMethodologyBundles: mockFetchMethodologyBundles,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useProjectStore).mockReturnValue(defaultStoreState);
    // Each test asks for the server home afresh — a home kept from an earlier test would land
    // its example after that test ended.
    resetServerPathExampleCache();
  });

  afterEach(() => {
    // Unmount before the mocks are reset: an answer still on its way (the server home for the
    // path example) would otherwise re-render the dialog against a reset store mock.
    cleanup();
    vi.resetAllMocks();
  });

  // RU-06.2 v2 #19: the path example comes from the server's home, not the browser's OS.
  describe('path example', () => {
    it('follows the server home format even when the browser runs another OS', async () => {
      const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
      vi.mocked(systemBrowseApi.browse).mockResolvedValue({
        path: null, parent: null, home: '/home/kim', isDriveRoots: true, entries: [],
      } as BrowseResponse);

      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);

      await waitFor(() =>
        expect(document.getElementById('project-path')).toHaveAttribute('placeholder', '/home/kim/my-project'),
      );
      platform.mockRestore();
    });

    it('does not ask the server while the dialog is closed', () => {
      render(<NewProjectDialog isOpen={false} onClose={mockOnClose} onSuccess={mockOnSuccess} />);

      expect(systemBrowseApi.browse).not.toHaveBeenCalled();
    });
  });

  describe('Rendering', () => {
    it('renders when isOpen is true', () => {
      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(screen.getByText('새 프로젝트')).toBeInTheDocument();
    });

    it('does not render when isOpen is false', () => {
      render(
        <NewProjectDialog isOpen={false} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('renders path input field', () => {
      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.getByLabelText('프로젝트 경로')).toBeInTheDocument();
    });

    it('defaults the methodology picker to the first installable methodology', () => {
      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      const select = screen.getByLabelText('방법론') as HTMLSelectElement;
      expect(select).toBeInTheDocument();
      expect(select.value).toBe('bmad');
      // Version sub-select is visible for a selected (non-None) methodology
      expect(screen.getByLabelText('버전')).toBeInTheDocument();
    });

    // RU-04.2.2 v2 verify12 신규-A (#22): the version picker kept the indent and the
    // short box of its days as a checkbox sub-option, so it sat 4px in from the
    // methodology picker above it and fell under the dialog's 44px touch target.
    // jsdom computes no layout, so this pins the classes that decide it; the real
    // alignment is re-read in the Z layout sweep's new-project shots.
    it('lines the version picker up with the methodology picker: same left edge, same box height', () => {
      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      const methodology = screen.getByLabelText('방법론');
      const version = screen.getByLabelText('버전');
      const sizing = (el: HTMLElement) =>
        el.className.split(/\s+/).filter((c) => /^(w-|min-h-|py-|px-)/.test(c)).sort();
      expect(sizing(version)).toEqual(sizing(methodology));
      expect(sizing(version)).toContain('min-h-[44px]');
      const offset = /^-?(m|p)(l|x|s)-/;
      expect(version.parentElement!.className.split(/\s+/).filter((c) => offset.test(c))).toEqual([]);
      expect(methodology.parentElement!.className.split(/\s+/).filter((c) => offset.test(c))).toEqual([]);
    });

    it('renders cancel and create buttons', () => {
      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.getByRole('button', { name: '취소' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '생성' })).toBeInTheDocument();
    });

    it('shows a load error with retry when the bundles fetch failed (not a silent None-only picker)', async () => {
      // A failed fetch must not masquerade as "no methodologies exist": without
      // the error surface, submitting would silently create a plain project
      // against the documented "defaults to the first installable" behavior.
      const user = userEvent.setup();
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        methodologyBundles: [],
        isFetchingBundles: false,
        bundlesError: '서버 오류',
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.getByText('방법론 목록을 불러오지 못했습니다.')).toBeInTheDocument();
      expect(screen.queryByLabelText('방법론')).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: '다시 시도' }));
      // Once from the open effect + once from the retry button.
      expect(mockFetchMethodologyBundles).toHaveBeenCalledTimes(2);
    });

    it('blocks submit while the bundles fetch has failed (button disabled + Enter guarded)', async () => {
      // Same hazard as submitting mid-load through a different door: with the
      // picker never initialized the selection is stuck at 'none', so a submit
      // would silently create a plain project. The error banner offers retry.
      const user = userEvent.setup();
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        methodologyBundles: [],
        isFetchingBundles: false,
        bundlesError: '서버 오류',
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      const pathInput = screen.getByLabelText('프로젝트 경로');
      await user.type(pathInput, '/Users/user/new-project');

      expect(screen.getByRole('button', { name: '생성' })).toBeDisabled();
      await user.keyboard('{Enter}');
      expect(mockCreateProject).not.toHaveBeenCalled();
    });
  });

  describe('User Interactions', () => {
    it('calls onClose when cancel button clicked', async () => {
      const user = userEvent.setup();
      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      await user.click(screen.getByRole('button', { name: '취소' }));

      expect(mockOnClose).toHaveBeenCalled();
    });

    it('calls onClose when close icon clicked', async () => {
      const user = userEvent.setup();
      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      await user.click(screen.getByLabelText('닫기'));

      expect(mockOnClose).toHaveBeenCalled();
    });

    it('calls onClose when Escape pressed', async () => {
      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      fireEvent.keyDown(screen.getByRole('dialog').querySelector('div')!, { key: 'Escape' });

      expect(mockOnClose).toHaveBeenCalled();
    });

    it('switches methodology to None and hides the version selector', async () => {
      const user = userEvent.setup();
      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      const select = screen.getByLabelText('방법론') as HTMLSelectElement;
      expect(select.value).toBe('bmad');
      expect(screen.getByLabelText('버전')).toBeInTheDocument();

      await user.selectOptions(select, 'none');
      expect(select.value).toBe('none');
      // Version selector is hidden when None is chosen
      expect(screen.queryByLabelText('버전')).not.toBeInTheDocument();
    });

    it('validates path on blur', async () => {
      const user = userEvent.setup();
      mockValidatePath.mockResolvedValue({ valid: true, exists: true, isProject: false });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      const input = screen.getByLabelText('프로젝트 경로');
      await user.type(input, '/Users/test/project');
      await user.tab(); // blur

      expect(mockValidatePath).toHaveBeenCalledWith('/Users/test/project');
    });
  });

  describe('Form Submission', () => {
    it('disables create button for empty path', () => {
      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      const createButton = screen.getByRole('button', { name: '생성' });
      expect(createButton).toBeDisabled();
    });

    it('creates project successfully', async () => {
      const user = userEvent.setup();
      mockValidatePath.mockResolvedValue({ valid: true, exists: true, isProject: false });
      mockCreateProject.mockResolvedValue({
        project: { projectSlug: 'new-slug', originalPath: '/test' },
        isExisting: false,
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      const input = screen.getByLabelText('프로젝트 경로');
      await user.type(input, '/Users/test/project');
      await user.click(screen.getByRole('button', { name: '생성' }));

      await waitFor(() => {
        expect(mockCreateProject).toHaveBeenCalledWith('/Users/test/project', {
          methodology: 'bmad',
          methodologyVersion: '4.44.3',
        });
      });

      await waitFor(() => {
        expect(mockOnSuccess).toHaveBeenCalledWith('new-slug', false, undefined, undefined);
      });
    });

    it('submits methodology none when None is selected (installs nothing)', async () => {
      const user = userEvent.setup();
      mockValidatePath.mockResolvedValue({ valid: true, exists: true, isProject: false });
      mockCreateProject.mockResolvedValue({
        project: { projectSlug: 'new-slug', originalPath: '/test' },
        isExisting: false,
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      await user.selectOptions(screen.getByLabelText('방법론'), 'none');
      await user.type(screen.getByLabelText('프로젝트 경로'), '/Users/test/project');
      await user.click(screen.getByRole('button', { name: '생성' }));

      await waitFor(() => {
        expect(mockCreateProject).toHaveBeenCalledWith('/Users/test/project', {
          methodology: 'none',
          methodologyVersion: undefined,
        });
      });
    });

    it('ignores submit while methodology bundles are still loading (pre-init guard)', async () => {
      // Before the picker initializes, selectedMethodology is still 'none' — a
      // submit in that window would silently create a PLAIN project against the
      // documented "defaults to the first installable methodology" behavior.
      // Enter bypasses the disabled footer button, so the handler must guard too.
      const user = userEvent.setup();
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        methodologyBundles: [],
        isFetchingBundles: true,
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.getByRole('button', { name: '생성' })).toBeDisabled();

      await user.type(screen.getByLabelText('프로젝트 경로'), '/Users/test/project{Enter}');
      expect(mockCreateProject).not.toHaveBeenCalled();
    });

    it('submits with Enter key', async () => {
      const user = userEvent.setup();
      mockValidatePath.mockResolvedValue({ valid: true, exists: true, isProject: false });
      mockCreateProject.mockResolvedValue({
        project: { projectSlug: 'new-slug', originalPath: '/test' },
        isExisting: false,
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      const input = screen.getByLabelText('프로젝트 경로');
      await user.type(input, '/Users/test/project{Enter}');

      await waitFor(() => {
        expect(mockCreateProject).toHaveBeenCalled();
      });
    });
  });

  describe('Existing Project Warning', () => {
    it('shows warning for existing project', () => {
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        pathValidation: {
          valid: true,
          exists: true,
          isProject: true,
          projectSlug: 'existing-slug',
        },
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.getByText(/이미 프로젝트로 등록되어 있습니다/)).toBeInTheDocument();
    });

    it('disables "생성" button while existing-project warning is shown', () => {
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        pathValidation: {
          valid: true,
          exists: true,
          isProject: true,
          projectSlug: 'existing-slug',
        },
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      const submit = screen.getByRole('button', { name: '생성' });
      expect(submit).toBeDisabled();
    });
  });

  // Story 48.2 — a directory that already follows a methodology keeps it: the
  // picker is pinned to the detection and nothing is installed.
  describe('Detected Methodology Compliance (Story 48.2)', () => {
    const detectedValidation = {
      valid: true,
      exists: true,
      isProject: false,
      detectedMethodology: 'grovespec' as const,
    };

    it('pins the picker to the detected methodology and hides the version select', () => {
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        pathValidation: detectedValidation,
      });

      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);

      expect(screen.getByText(/이미 GroveSpec이\(가\) 적용되어 있습니다/)).toBeInTheDocument();

      const select = screen.getByLabelText('방법론') as HTMLSelectElement;
      expect(select.value).toBe('grovespec');
      expect(select).toBeDisabled();
      // Nothing gets installed, so there is no version to choose.
      expect(screen.queryByLabelText('버전')).not.toBeInTheDocument();
    });

    it('submits the detected methodology as is (not none)', async () => {
      const user = userEvent.setup();
      mockCreateProject.mockResolvedValue({
        project: { projectSlug: 'new-slug', originalPath: '/test' },
        isExisting: false,
      });
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        pathValidation: detectedValidation,
      });

      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);

      await user.type(screen.getByLabelText('프로젝트 경로'), '/Users/test/grove-project');
      await user.click(screen.getByRole('button', { name: '생성' }));

      await waitFor(() => {
        expect(mockCreateProject).toHaveBeenCalledWith('/Users/test/grove-project', {
          methodology: 'grovespec',
          methodologyVersion: undefined,
        });
      });
    });

    it('pins the payload from the re-validation result, not from the rendered state', async () => {
      // With `pathValidation` already in the store, submit takes the branch that
      // SKIPS re-validation — so the case above never exercises the debounce
      // window. Here the store holds nothing and the payload must come from the
      // validation the submit handler awaits itself.
      const user = userEvent.setup();
      mockValidatePath.mockResolvedValue(detectedValidation);
      mockCreateProject.mockResolvedValue({
        project: { projectSlug: 'new-slug', originalPath: '/test' },
        isExisting: false,
      });

      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);

      // Nothing is rendered as detected (pathValidation is null), and the picker
      // still shows the default BMad — yet the payload must follow the disk.
      expect((screen.getByLabelText('방법론') as HTMLSelectElement).value).toBe('bmad');

      await user.type(screen.getByLabelText('프로젝트 경로'), '/Users/test/grove-project');
      await user.click(screen.getByRole('button', { name: '생성' }));

      await waitFor(() => {
        expect(mockCreateProject).toHaveBeenCalledWith('/Users/test/grove-project', {
          methodology: 'grovespec',
          methodologyVersion: undefined,
        });
      });
    });

    it('restores the user selection when the detection disappears', async () => {
      // Evidence that the detection derives an effective value instead of
      // overwriting the picker state: the user's own "None" survives.
      const user = userEvent.setup();

      const { rerender } = render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      await user.selectOptions(screen.getByLabelText('방법론'), 'none');
      expect((screen.getByLabelText('방법론') as HTMLSelectElement).value).toBe('none');

      // Path edited to a directory that already follows GroveSpec
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        pathValidation: detectedValidation,
      });
      rerender(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);
      expect((screen.getByLabelText('방법론') as HTMLSelectElement).value).toBe('grovespec');

      // ...and then to a clean directory
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        pathValidation: { valid: true, exists: true, isProject: false },
      });
      rerender(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);
      expect((screen.getByLabelText('방법론') as HTMLSelectElement).value).toBe('none');
    });

    it('applies no compliance UI at all for an already-registered project', () => {
      // That screen already blocks creation; a picker locked for no visible
      // reason would only blur what is actually blocking.
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        pathValidation: {
          valid: true,
          exists: true,
          isProject: true,
          projectSlug: 'existing-slug',
          detectedMethodology: 'grovespec' as const,
        },
      });

      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);

      expect(screen.queryByText(/적용되어 있습니다/)).not.toBeInTheDocument();
      const select = screen.getByLabelText('방법론') as HTMLSelectElement;
      expect(select).not.toBeDisabled();
      expect(select.value).toBe('bmad');
      expect(screen.getByLabelText('버전')).toBeInTheDocument();
    });

    // Story 48.3 — coexisting markers add a line INSIDE this same notice; no
    // second box and no second alert region.
    it('adds the multiple-marker line to the existing notice and keeps the picker pinned', () => {
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        pathValidation: {
          ...detectedValidation,
          detectedMethodologies: ['grovespec', 'weavedoc'] as const,
        },
      });

      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);

      const notices = screen.getAllByRole('alert');
      expect(notices).toHaveLength(1);
      expect(notices[0]).toHaveTextContent('이미 GroveSpec이(가) 적용되어 있습니다');
      expect(notices[0]).toHaveTextContent('방법론 마커가 여러 개 감지되었습니다');
      expect(notices[0]).toHaveTextContent('GroveSpec, WeaveDoc');

      // Multiple markers do not change which one is active, so the pin holds.
      const select = screen.getByLabelText('방법론') as HTMLSelectElement;
      expect(select.value).toBe('grovespec');
      expect(select).toBeDisabled();
    });
  });

  // RU-04.1 v2 verify13 new-A: the server refuses a methodology at the user's home (its
  // commands and skills would reach every project), so the dialog picks None and says why.
  describe('Home folder (RU-04.1 v2 verify13 new-A)', () => {
    const homeValidation = { valid: true, exists: true, isProject: false, isHomeDirectory: true as const };

    it('locks the picker at None, hides the version and explains why', () => {
      vi.mocked(useProjectStore).mockReturnValue({ ...defaultStoreState, pathValidation: homeValidation });

      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);

      expect(screen.getByTestId('home-directory-notice')).toHaveTextContent('홈 폴더라서 방법론을 설치하지 않습니다');
      const select = screen.getByLabelText('방법론') as HTMLSelectElement;
      expect(select.value).toBe('none');
      expect(select).toBeDisabled();
      expect(screen.queryByLabelText('버전')).not.toBeInTheDocument();
    });

    it('submits none from the validation the submit awaits, even while the picker still shows BMad', async () => {
      const user = userEvent.setup();
      mockValidatePath.mockResolvedValue(homeValidation);
      mockCreateProject.mockResolvedValue({
        project: { projectSlug: 'home-slug', originalPath: '/home/me' },
        isExisting: false,
      });

      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);
      expect((screen.getByLabelText('방법론') as HTMLSelectElement).value).toBe('bmad');

      await user.type(screen.getByLabelText('프로젝트 경로'), '/home/me');
      await user.click(screen.getByRole('button', { name: '생성' }));

      await waitFor(() => {
        expect(mockCreateProject).toHaveBeenCalledWith('/home/me', { methodology: 'none', methodologyVersion: undefined });
      });
    });

    it('a methodology already detected at the home keeps the detection notice instead', () => {
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        pathValidation: { ...homeValidation, detectedMethodology: 'bmad' as const },
      });

      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);

      expect(screen.queryByTestId('home-directory-notice')).not.toBeInTheDocument();
      expect((screen.getByLabelText('방법론') as HTMLSelectElement).value).toBe('bmad');
    });
  });

  describe('Error Handling', () => {
    it('shows validation error', () => {
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        pathValidation: {
          valid: false,
          exists: false,
          isProject: false,
          error: '지정한 경로가 존재하지 않습니다.',
        },
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.getByText(/존재하지 않습니다/)).toBeInTheDocument();
    });

    it('shows create error', () => {
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        createError: '프로젝트 생성 중 오류가 발생했습니다.',
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.getByText('프로젝트 생성 중 오류가 발생했습니다.')).toBeInTheDocument();
    });
  });

  describe('Loading States', () => {
    it('shows validating indicator', () => {
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        isValidating: true,
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.getByText('경로 확인 중...')).toBeInTheDocument();
    });

    it('shows creating state on button', () => {
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        isCreating: true,
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.getByRole('button', { name: /생성 중/ })).toBeInTheDocument();
    });

    it('disables inputs while creating', () => {
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        isCreating: true,
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.getByLabelText('프로젝트 경로')).toBeDisabled();
      expect(screen.getByLabelText('방법론')).toBeDisabled();
    });
  });

  describe('Cancel During Creation', () => {
    it('shows confirmation when canceling via close button during creation', async () => {
      const user = userEvent.setup();
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        isCreating: true,
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      // Click the close icon button (which is not disabled)
      await user.click(screen.getByLabelText('닫기'));

      expect(confirmSpy).toHaveBeenCalledWith('프로젝트 생성이 진행 중입니다. 취소하시겠습니까?');
      expect(mockOnClose).not.toHaveBeenCalled();

      confirmSpy.mockRestore();
    });

    it('aborts creation when confirmed via close button', async () => {
      const user = userEvent.setup();
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        isCreating: true,
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      // Click the close icon button
      await user.click(screen.getByLabelText('닫기'));

      expect(mockAbortCreation).toHaveBeenCalled();
      expect(mockOnClose).toHaveBeenCalled();

      confirmSpy.mockRestore();
    });
  });

  describe('Late completion after cancel (RU-04.2.2 v2 #11)', () => {
    it('does not navigate or close a reopened dialog when the cancelled create finishes late', async () => {
      const user = userEvent.setup();
      mockValidatePath.mockResolvedValue({ valid: true, exists: true, isProject: false });
      let finishCreate!: (value: unknown) => void;
      mockCreateProject.mockImplementation(() => new Promise((resolve) => { finishCreate = resolve; }));

      const { rerender } = render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );
      await user.type(screen.getByLabelText('프로젝트 경로'), '/Users/test/project');
      await user.click(screen.getByRole('button', { name: '생성' }));
      await waitFor(() => expect(mockCreateProject).toHaveBeenCalled());

      // Closed and opened again while the create was still in flight.
      rerender(<NewProjectDialog isOpen={false} onClose={mockOnClose} onSuccess={mockOnSuccess} />);
      rerender(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);
      mockOnClose.mockClear();

      finishCreate({ project: { projectSlug: 'new-slug', originalPath: '/test' }, isExisting: false });
      await new Promise((r) => setTimeout(r, 0));

      expect(mockOnSuccess).not.toHaveBeenCalled();
      expect(mockOnClose).not.toHaveBeenCalled();
    });
  });

  describe('Accessibility', () => {
    it('has correct ARIA attributes', () => {
      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveAttribute('aria-modal', 'true');
      expect(dialog).toHaveAttribute('aria-labelledby', 'new-project-title');
    });

    it('marks input as invalid when create error exists', () => {
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        createError: 'Error message',
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      const input = screen.getByLabelText('프로젝트 경로');
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(input).toHaveAttribute('aria-describedby', 'path-error');
    });

    it('has role=alert for error messages', () => {
      vi.mocked(useProjectStore).mockReturnValue({
        ...defaultStoreState,
        createError: 'Error message',
      });

      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      expect(screen.getByRole('alert')).toBeInTheDocument();
    });

    it('has minimum touch target size (44x44px)', () => {
      render(
        <NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />
      );

      const buttons = screen.getAllByRole('button');
      buttons.forEach((button) => {
        // Check that buttons have min-h-[44px] or min-w-[44px] classes
        expect(
          button.className.includes('min-h-[44px]') ||
            button.className.includes('min-w-[44px]') ||
            button.className.includes('p-2')
        ).toBe(true);
      });
    });
  });

  describe('Directory Browser Integration (Story 34.2)', () => {
    const browseHome: BrowseResponse = {
      path: '/home/u',
      parent: '/home',
      home: '/home/u',
      isDriveRoots: false,
      entries: [{ name: 'proj', path: '/home/u/proj', hasChildren: false }],
    };

    beforeEach(() => {
      vi.mocked(systemBrowseApi.browse).mockImplementation((p?: string) => {
        // no-arg → drive-roots view (only the home field is consumed by the dialog)
        if (!p) {
          return Promise.resolve({
            ...browseHome,
            path: null,
            parent: null,
            isDriveRoots: true,
            entries: [],
          });
        }
        return Promise.resolve(browseHome);
      });
    });

    it('renders the Browse button (AC1)', () => {
      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);

      expect(screen.getByText('찾아보기')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '디렉토리 찾아보기' })).toBeInTheDocument();
    });

    it('opens the directory browser dialog on Browse click (AC1)', async () => {
      const user = userEvent.setup();
      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);

      await user.click(screen.getByRole('button', { name: '디렉토리 찾아보기' }));

      expect(await screen.findByText('디렉토리 선택')).toBeInTheDocument();
      // Let the dialog's async load settle (tree content) before the test ends.
      await screen.findByText('proj');
    });

    // RU-09.2.1 v2 #28: the click leaves focus on "Browse" inside this dialog, so
    // Esc used to reach this dialog's handler and close both — losing the input.
    it('Esc right after opening the browser closes only the browser and keeps the typed path', async () => {
      const user = userEvent.setup();
      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);
      await user.type(screen.getByLabelText('프로젝트 경로'), '/typed');

      const browse = screen.getByRole('button', { name: '디렉토리 찾아보기' });
      await user.click(browse);
      expect(await screen.findByText('디렉토리 선택')).toBeInTheDocument();
      await user.keyboard('{Escape}');

      expect(screen.queryByText('디렉토리 선택')).not.toBeInTheDocument();
      expect(mockOnClose).not.toHaveBeenCalled();
      expect((screen.getByLabelText('프로젝트 경로') as HTMLInputElement).value).toBe('/typed');
      // Focus is back on "Browse", so the next Esc closes the new project dialog.
      expect(document.activeElement).toBe(browse);
    });

    it('fills the path input and runs existing validation when a path is selected (AC7)', async () => {
      const user = userEvent.setup();
      mockValidatePath.mockResolvedValue({ valid: true, exists: true, isProject: false });
      render(<NewProjectDialog isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} />);

      await user.click(screen.getByRole('button', { name: '디렉토리 찾아보기' }));

      // Pick a folder in the browser tree, then confirm.
      await user.click(await screen.findByText('proj'));
      await user.click(screen.getByRole('button', { name: '이 경로 선택' }));

      // Selection flows through the existing handlePathChange → input is filled...
      await waitFor(() =>
        expect((screen.getByLabelText('프로젝트 경로') as HTMLInputElement).value).toBe('/home/u/proj'),
      );
      // ...and the existing debounced validatePath runs on the selected path (AC7).
      await waitFor(() => expect(mockValidatePath).toHaveBeenCalledWith('/home/u/proj'), {
        timeout: 1500,
      });
    });
  });
});
