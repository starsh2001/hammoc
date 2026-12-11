/**
 * NewProjectDialog — a failed create's error does not outlive its request
 * [Source: RU-04.2.2 v2 verify20 new-A (verdict #31)]
 *
 * Runs against the REAL project store (only the HTTP layer is mocked): the
 * create error lives in the store and is cleared only through its actions, which
 * the store-mocked suite replaces wholesale. After a create fails, changing any
 * input that makes up the request (path typed or browsed, methodology, version)
 * must drop the old failure message — it described a request that no longer
 * exists, and it used to stay on screen over (and hide) the new path's own state.
 */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ValidatePathResponse } from '@hammoc/shared';
import { NewProjectDialog } from '../NewProjectDialog';
import { useProjectStore } from '../../stores/projectStore';
import { projectsApi } from '../../services/api/projects';
import { ApiError } from '../../services/api/client';

vi.mock('../../services/api/projects', () => ({
  projectsApi: {
    list: vi.fn(),
    create: vi.fn(),
    validatePath: vi.fn(),
    methodologyBundles: vi.fn(),
  },
}));

// The directory browser is a separate component; stand it in with one button
// that hands a picked path back through the dialog's onSelect.
vi.mock('../files/DirectoryBrowserDialog', () => ({
  DirectoryBrowserDialog: ({ onSelect }: { onSelect: (p: string) => void }) => (
    <button type="button" onClick={() => onSelect('/picked/dir')}>
      pick-stub
    </button>
  ),
}));

const initialStoreState = useProjectStore.getState();

const VALID: ValidatePathResponse = { valid: true, exists: true, isProject: false };
const CREATE_FAILED = '이 경로에 프로젝트 폴더를 만들 수 없습니다 (ENOENT).';

describe('NewProjectDialog — a create error is dropped when the request changes (RU-04.2.2 v2 verify20 new-A)', () => {
  const onClose = vi.fn();
  const onSuccess = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useProjectStore.setState(initialStoreState, true);
    vi.mocked(projectsApi.methodologyBundles).mockResolvedValue({
      bundles: [
        { methodology: 'bmad', versions: ['4.44.3', '4.44.2'] },
        { methodology: 'grovespec', versions: ['0.19.0'] },
      ],
    } as never);
    vi.mocked(projectsApi.list).mockResolvedValue({ projects: [] } as never);
    vi.mocked(projectsApi.validatePath).mockResolvedValue(VALID);
    vi.mocked(projectsApi.create).mockRejectedValue(
      new ApiError(500, 'PROJECT_CREATE_FAILED', CREATE_FAILED),
    );
  });

  /** Open, type a path, press Create, and wait for the failure message. */
  async function failCreate() {
    const user = userEvent.setup();
    render(<NewProjectDialog isOpen={true} onClose={onClose} onSuccess={onSuccess} />);
    await waitFor(() => expect(screen.getByLabelText('방법론')).toHaveValue('bmad'));
    const input = screen.getByLabelText('프로젝트 경로');
    await user.type(input, '/proc/hammoc-nope/x');
    await user.click(screen.getByRole('button', { name: '생성' }));
    await waitFor(() => expect(screen.getByText(CREATE_FAILED)).toBeInTheDocument());
    return { user, input };
  }

  it('drops the error when the path is edited', async () => {
    const { user, input } = await failCreate();
    await user.type(input, 'y');
    expect(screen.queryByText(CREATE_FAILED)).not.toBeInTheDocument();
    expect(useProjectStore.getState().createError).toBeNull();
  });

  it('drops the error when a path is picked from the directory browser', async () => {
    const { user, input } = await failCreate();
    await user.click(screen.getByRole('button', { name: '디렉토리 찾아보기' }));
    await user.click(screen.getByRole('button', { name: 'pick-stub' }));
    expect(input).toHaveValue('/picked/dir');
    expect(screen.queryByText(CREATE_FAILED)).not.toBeInTheDocument();
  });

  it('drops the error when the methodology is changed', async () => {
    const { user } = await failCreate();
    await user.selectOptions(screen.getByLabelText('방법론'), 'grovespec');
    expect(screen.queryByText(CREATE_FAILED)).not.toBeInTheDocument();
  });

  it('drops the error when the version is changed', async () => {
    const { user } = await failCreate();
    await user.selectOptions(screen.getByLabelText('버전'), '4.44.2');
    expect(screen.queryByText(CREATE_FAILED)).not.toBeInTheDocument();
  });

  it('shows the edited path\'s own rejection instead of the old create error', async () => {
    const { user, input } = await failCreate();
    vi.mocked(projectsApi.validatePath).mockResolvedValue({
      valid: false,
      exists: true,
      isProject: false,
      error: '경로가 파일이며 디렉토리가 아닙니다.',
    });
    await user.clear(input);
    await user.type(input, '/etc/hosts');
    await waitFor(
      () => expect(screen.getByText('경로가 파일이며 디렉토리가 아닙니다.')).toBeInTheDocument(),
      { timeout: 2000 },
    );
    expect(screen.queryByText(CREATE_FAILED)).not.toBeInTheDocument();
  });
});
