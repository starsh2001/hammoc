import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { RUNNER_RUN_LEVEL_REQUIRED, type RunnerInstanceRow } from '@hammoc/shared';

vi.mock('../../services/api/scriptRunner', () => ({
  scriptRunnerApi: { createInstance: vi.fn() },
}));

import { scriptRunnerApi } from '../../services/api/scriptRunner';
import { ApiError } from '../../services/api/client';
import { useRunnerLaunch } from '../useRunnerLaunch';

const ROW = { instanceId: 'i1', displayName: 'ad-hoc #1' } as RunnerInstanceRow;
const create = vi.mocked(scriptRunnerApi.createInstance);

describe('useRunnerLaunch — a run never waits for an approval', () => {
  beforeEach(() => create.mockReset());

  it('launches straight away when the project setting already is a run level', async () => {
    create.mockResolvedValue({ instance: ROW });
    const { result } = renderHook(() => useRunnerLaunch('proj'));
    expect(await result.current.launch({ source: 'return 1;' })).toBe(ROW);
    expect(create).toHaveBeenCalledTimes(1);
    expect(result.current.dialog).toBeNull();
  });

  it('asks for the level when the server refuses, then launches again with the pick', async () => {
    create
      .mockRejectedValueOnce(new ApiError(409, RUNNER_RUN_LEVEL_REQUIRED, 'pick', { effectivePermissionMode: 'default' }))
      .mockResolvedValueOnce({ instance: ROW });
    const { result, rerender } = renderHook(() => useRunnerLaunch('proj'));
    let launched: Promise<RunnerInstanceRow | null>;
    act(() => {
      launched = result.current.launch({ source: 'return 1;', label: 'x' });
    });
    await waitFor(() => expect(result.current.dialog).not.toBeNull());
    rerender();
    render(<>{result.current.dialog}</>);
    act(() => screen.getByTestId('runner-run-level-bypass').click());
    expect(await launched!).toBe(ROW);
    expect(create).toHaveBeenLastCalledWith('proj', { source: 'return 1;', label: 'x', runLevel: 'bypassPermissions' });
  });

  it('cancelling the pick starts nothing', async () => {
    create.mockRejectedValueOnce(new ApiError(409, RUNNER_RUN_LEVEL_REQUIRED, 'pick'));
    const { result } = renderHook(() => useRunnerLaunch('proj'));
    let launched: Promise<RunnerInstanceRow | null>;
    act(() => {
      launched = result.current.launch({ source: 'return 1;' });
    });
    await waitFor(() => expect(result.current.dialog).not.toBeNull());
    render(<>{result.current.dialog}</>);
    act(() => screen.getByRole('button', { name: '취소' }).click());
    expect(await launched!).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('other refusals propagate to the caller', async () => {
    create.mockRejectedValueOnce(new ApiError(400, 'RUNNER_INVALID_LABEL', 'bad'));
    const { result } = renderHook(() => useRunnerLaunch('proj'));
    await expect(result.current.launch({ source: 'return 1;' })).rejects.toMatchObject({ code: 'RUNNER_INVALID_LABEL' });
  });
});
