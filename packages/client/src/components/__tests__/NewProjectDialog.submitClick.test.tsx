/**
 * NewProjectDialog — "Create" click with focus still in the path input
 * [Source: RU-04.2.2 v2 verify2 #15]
 *
 * Runs against the REAL project store (only the HTTP layer is mocked): the bug
 * lives between the store's `isValidating` flag and the footer button, which
 * the store-mocked suite cannot see. Pressing the button blurs the input first;
 * a blur that starts a validation used to disable the button between pointerdown
 * and pointerup, and a disabled button receives no click.
 */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ValidatePathResponse } from '@hammoc/shared';
import { NewProjectDialog } from '../NewProjectDialog';
import { useProjectStore } from '../../stores/projectStore';
import { projectsApi } from '../../services/api/projects';

vi.mock('../../services/api/projects', () => ({
  projectsApi: {
    list: vi.fn(),
    create: vi.fn(),
    validatePath: vi.fn(),
    methodologyBundles: vi.fn(),
  },
}));

const initialStoreState = useProjectStore.getState();

const VALID: ValidatePathResponse = { valid: true, exists: true, isProject: false };

/** validatePath calls answered by hand, in order. */
function controlledValidation() {
  const pending: Array<(r: ValidatePathResponse) => void> = [];
  vi.mocked(projectsApi.validatePath).mockImplementation(
    () => new Promise<ValidatePathResponse>((resolve) => pending.push(resolve)),
  );
  return {
    get calls() {
      return vi.mocked(projectsApi.validatePath).mock.calls.length;
    },
    resolveAll: () => pending.splice(0).forEach((resolve) => resolve(VALID)),
  };
}

describe('NewProjectDialog — Create click while the path input is focused (RU-04.2.2 v2 verify2 #15)', () => {
  const onClose = vi.fn();
  const onSuccess = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useProjectStore.setState(initialStoreState, true);
    vi.mocked(projectsApi.methodologyBundles).mockResolvedValue({ bundles: [] } as never);
    vi.mocked(projectsApi.list).mockResolvedValue({ projects: [] } as never);
    vi.mocked(projectsApi.create).mockResolvedValue({
      project: { projectSlug: 'new-slug' },
      isExisting: false,
    } as never);
  });

  async function openAndType(path: string) {
    const user = userEvent.setup();
    render(<NewProjectDialog isOpen={true} onClose={onClose} onSuccess={onSuccess} />);
    const input = screen.getByLabelText('프로젝트 경로');
    await waitFor(() => expect(useProjectStore.getState().isFetchingBundles).toBe(false));
    await user.click(input);
    await user.type(input, path);
    return { user, input, createButton: () => screen.getByRole('button', { name: '생성' }) };
  }

  it('creates on the first click after the debounced validation already settled', async () => {
    const validation = controlledValidation();
    const { user, input, createButton } = await openAndType('/tmp/newproj');

    await waitFor(() => expect(validation.calls).toBe(1), { timeout: 2000 });
    validation.resolveAll();
    await waitFor(() => expect(createButton()).toBeEnabled());
    expect(input).toHaveFocus();

    await user.click(createButton());
    validation.resolveAll();

    await waitFor(() => expect(projectsApi.create).toHaveBeenCalledTimes(1));
    expect(onSuccess).toHaveBeenCalledWith('new-slug', false, undefined, undefined);
  });

  // RU-13.6 v2 verify30 #40: the failure code rides along — the list page decides by it whether
  // a "reinstall from the card menu" hint is true.
  it('passes the methodology failure code along with its reason', async () => {
    vi.mocked(projectsApi.create).mockResolvedValue({
      project: { projectSlug: 'new-slug' },
      isExisting: false,
      bmadSetupError: 'reason',
      bmadSetupErrorCode: 'METHODOLOGY_SETUP_FAILED',
    } as never);
    const validation = controlledValidation();
    const { user, createButton } = await openAndType('/tmp/newproj');
    await waitFor(() => expect(validation.calls).toBe(1), { timeout: 2000 });
    validation.resolveAll();
    await waitFor(() => expect(createButton()).toBeEnabled());

    await user.click(createButton());
    validation.resolveAll();

    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('new-slug', false, 'reason', 'METHODOLOGY_SETUP_FAILED'));
  });

  it('creates on the first click made before the debounce fired', async () => {
    const validation = controlledValidation();
    const { user, createButton } = await openAndType('/tmp/newproj');

    // Inside the 400ms debounce window: no validation has been sent yet.
    expect(validation.calls).toBe(0);
    await user.click(createButton());
    validation.resolveAll();

    await waitFor(() => expect(projectsApi.create).toHaveBeenCalledTimes(1));
    expect(vi.mocked(projectsApi.create).mock.calls[0][0]).toMatchObject({ path: '/tmp/newproj' });
  });

  it('does not re-validate an already validated path on blur', async () => {
    const validation = controlledValidation();
    const { user } = await openAndType('/tmp/newproj');

    await waitFor(() => expect(validation.calls).toBe(1), { timeout: 2000 });
    validation.resolveAll();
    await waitFor(() => expect(useProjectStore.getState().pathValidation).toEqual(VALID));

    await user.tab();

    expect(validation.calls).toBe(1);
  });
});

/** First validatePath fails in transport (no server answer), later ones answer "valid". */
function transientFailureThenValid() {
  vi.mocked(projectsApi.validatePath)
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValue(VALID);
}

describe('NewProjectDialog — a transient validation failure is not a verdict (RU-04.2.2 v2 verify3 #16)', () => {
  const onClose = vi.fn();
  const onSuccess = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useProjectStore.setState(initialStoreState, true);
    vi.mocked(projectsApi.methodologyBundles).mockResolvedValue({ bundles: [] } as never);
    vi.mocked(projectsApi.list).mockResolvedValue({ projects: [] } as never);
    vi.mocked(projectsApi.create).mockResolvedValue({
      project: { projectSlug: 'new-slug' },
      isExisting: false,
    } as never);
  });

  async function openTypeAndFail(path: string) {
    transientFailureThenValid();
    const user = userEvent.setup();
    render(<NewProjectDialog isOpen={true} onClose={onClose} onSuccess={onSuccess} />);
    const input = screen.getByLabelText('프로젝트 경로');
    await waitFor(() => expect(useProjectStore.getState().isFetchingBundles).toBe(false));
    await user.click(input);
    await user.type(input, path);
    // The debounced check fails in transport and leaves its error placeholder.
    await waitFor(() => expect(useProjectStore.getState().pathValidation?.valid).toBe(false), {
      timeout: 2000,
    });
    expect(projectsApi.validatePath).toHaveBeenCalledTimes(1);
    return { user, input };
  }

  it('asks again on blur and creates on the next click', async () => {
    const { user } = await openTypeAndFail('/tmp/newproj');

    await user.tab();
    // The blur alone asks again — the placeholder did not count as settled.
    await waitFor(() => expect(useProjectStore.getState().pathValidation).toEqual(VALID));
    expect(projectsApi.validatePath).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: '생성' }));

    await waitFor(() => expect(projectsApi.create).toHaveBeenCalledTimes(1));
    expect(onSuccess).toHaveBeenCalledWith('new-slug', false, undefined, undefined);
  });

  it('asks again on Enter instead of replaying the failure', async () => {
    const { user } = await openTypeAndFail('/tmp/newproj');

    await user.keyboard('{Enter}');

    await waitFor(() => expect(projectsApi.create).toHaveBeenCalledTimes(1));
    expect(vi.mocked(projectsApi.validatePath).mock.calls.length).toBe(2);
  });
});
