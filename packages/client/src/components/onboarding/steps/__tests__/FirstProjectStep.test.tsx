// @vitest-environment jsdom
/**
 * FirstProjectStep — RU-06.2 v2 #7: the submit judged the CURRENT path by a validation answer
 * that belonged to the previous one (the answer carries no path).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { ValidatePathResponse } from '@hammoc/shared';
import { FirstProjectStep } from '../FirstProjectStep';
import { useProjectStore } from '../../../../stores/projectStore';
import { projectsApi } from '../../../../services/api/projects';
import { systemBrowseApi } from '../../../../services/api/systemBrowse';
import { resetServerPathExampleCache } from '../../../../hooks/useServerPathExample';
import { ApiError } from '../../../../services/api/client';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('../../../../services/api/projects', () => ({
  projectsApi: { list: vi.fn(), create: vi.fn(), validatePath: vi.fn() },
}));

vi.mock('../../../../services/api/systemBrowse', () => ({
  systemBrowseApi: { browse: vi.fn(), mkdir: vi.fn(), rename: vi.fn() },
}));

// Stand the directory browser in with one button that hands a picked path back through onSelect.
vi.mock('../../../files/DirectoryBrowserDialog', () => ({
  DirectoryBrowserDialog: ({ onSelect }: { onSelect: (p: string) => void }) => (
    <button type="button" onClick={() => onSelect('/picked/dir')}>pick-stub</button>
  ),
}));

const valid: ValidatePathResponse = { valid: true, exists: true, isProject: false };
const invalid: ValidatePathResponse = { valid: false, exists: false, isProject: false, error: 'no such folder' };

describe('FirstProjectStep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useProjectStore.getState().clearPathValidation();
    useProjectStore.getState().clearCreateError();
    resetServerPathExampleCache();
  });

  // RU-06.2 v2 #19: the example followed the BROWSER's OS (and its non-Windows branch was a
  // macOS path), so a remote browser showed a format the server could not use.
  it.each([
    ['C:\\Users\\kim', 'C:\\Users\\kim\\my-project'],
    ['/home/kim', '/home/kim/my-project'],
    ['/Users/kim', '/Users/kim/my-project'],
  ])('the path example follows the server home %s, not the browser OS', async (home, example) => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(home.startsWith('C:') ? 'MacIntel' : 'Win32');
    vi.mocked(systemBrowseApi.browse).mockResolvedValue({
      path: null, parent: null, home, isDriveRoots: true, entries: [],
    });

    render(<FirstProjectStep onNext={vi.fn()} onSkip={vi.fn()} />);

    await waitFor(() => expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', example));
    platform.mockRestore();
  });

  it('shows no OS-guessed example while the server home is unknown', async () => {
    vi.mocked(systemBrowseApi.browse).mockRejectedValue(new TypeError('Failed to fetch'));

    render(<FirstProjectStep onNext={vi.fn()} onSkip={vi.fn()} />);

    await waitFor(() => expect(systemBrowseApi.browse).toHaveBeenCalled());
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', '');
  });

  it("a late answer for the previous path does not decide the current path's submit", async () => {
    let answerA!: (v: ValidatePathResponse) => void;
    vi.mocked(projectsApi.validatePath).mockImplementation((path: string) =>
      path === '/a'
        ? new Promise((resolve) => { answerA = resolve; })
        : Promise.resolve(invalid),
    );
    const onNext = vi.fn();
    render(<FirstProjectStep onNext={onNext} onSkip={vi.fn()} />);
    const input = screen.getByRole('textbox');

    fireEvent.change(input, { target: { value: '/a' } });
    await waitFor(() => expect(projectsApi.validatePath).toHaveBeenCalledWith('/a'), { timeout: 2000 });

    // Edit to B before A's (slow) answer, then A answers "valid".
    fireEvent.change(input, { target: { value: '/b' } });
    await act(async () => { answerA(valid); });

    // Submit before B's own debounced check runs.
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('no such folder'));
    expect(projectsApi.validatePath).toHaveBeenCalledWith('/b');
    expect(projectsApi.create).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
  });

  it('a transient validation failure is asked again on submit, not replayed (RU-04.2.2 v2 verify3 #16)', async () => {
    vi.mocked(projectsApi.validatePath)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue(valid);
    vi.mocked(projectsApi.create).mockResolvedValue({
      project: { projectSlug: 'new-slug' },
      isExisting: false,
    } as never);
    const onNext = vi.fn();
    render(<FirstProjectStep onNext={onNext} onSkip={vi.fn()} />);
    const input = screen.getByRole('textbox');

    fireEvent.change(input, { target: { value: '/a' } });
    await waitFor(() => expect(useProjectStore.getState().pathValidation?.valid).toBe(false), { timeout: 2000 });

    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });

    await waitFor(() => expect(onNext).toHaveBeenCalledTimes(1));
    expect(projectsApi.validatePath).toHaveBeenCalledTimes(2);
  });

  // RU-06.2 v2 #28 (verify21 new-A): a failed create's error outlived its request — the path
  // change cleared the step's own error and the path verdict but not the store's create error,
  // so the old failure stayed over a corrected path and hid that path's own rejection.
  describe('a create error is dropped when the path changes', () => {
    const CREATE_FAILED = '이 경로에 프로젝트 폴더를 만들 수 없습니다 (ENOENT).';

    async function failCreate() {
      vi.mocked(projectsApi.validatePath).mockResolvedValue(valid);
      vi.mocked(projectsApi.create).mockRejectedValue(
        new ApiError(500, 'PROJECT_CREATE_FAILED', CREATE_FAILED),
      );
      render(<FirstProjectStep onNext={vi.fn()} onSkip={vi.fn()} />);
      const input = screen.getByRole('textbox');
      fireEvent.change(input, { target: { value: '/proc/hammoc-nope/x' } });
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(CREATE_FAILED));
      return input;
    }

    it('drops the error when the path is edited', async () => {
      const input = await failCreate();
      fireEvent.change(input, { target: { value: '/proc/hammoc-nope/xy' } });
      expect(screen.queryByText(CREATE_FAILED)).not.toBeInTheDocument();
      expect(input).toHaveAttribute('aria-invalid', 'false');
      expect(useProjectStore.getState().createError).toBeNull();
    });

    it('drops the error when a path is picked from the directory browser', async () => {
      const input = await failCreate();
      fireEvent.click(screen.getByRole('button', { name: 'common:newProjectDialog.browseAria' }));
      fireEvent.click(screen.getByRole('button', { name: 'pick-stub' }));
      expect(input).toHaveValue('/picked/dir');
      expect(screen.queryByText(CREATE_FAILED)).not.toBeInTheDocument();
    });

    it("shows the edited path's own rejection instead of the old create error", async () => {
      const input = await failCreate();
      vi.mocked(projectsApi.validatePath).mockResolvedValue({
        valid: false, exists: true, isProject: false, error: '경로가 파일이며 디렉토리가 아닙니다.',
      });
      fireEvent.change(input, { target: { value: '/etc/hostname' } });
      await waitFor(
        () => expect(screen.getByRole('alert')).toHaveTextContent('경로가 파일이며 디렉토리가 아닙니다.'),
        { timeout: 2000 },
      );
      expect(screen.queryByText(CREATE_FAILED)).not.toBeInTheDocument();
    });
  });
});
