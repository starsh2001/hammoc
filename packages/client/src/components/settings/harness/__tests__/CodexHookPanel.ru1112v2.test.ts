/**
 * RU-11.1.2 v2 #20 regression test — the Codex hook store: a read that began before an
 * approval and answers after it does not put the pre-approval state back.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CodexHookState } from '@hammoc/shared';

vi.mock('../../../../services/api/codexHooksApi', () => ({
  fetchCodexHookState: vi.fn(),
  approveCodexHook: vi.fn(),
  revokeCodexHook: vi.fn(),
  trustCodexProject: vi.fn(),
}));

import { useCodexHookStore } from '../../../../stores/codexHookStore';
import { approveCodexHook, fetchCodexHookState } from '../../../../services/api/codexHooksApi';

function state(pendingCount: number): CodexHookState {
  return {
    availability: 'ok',
    hasProjectHookFiles: true,
    hookFiles: [],
    projectTrust: 'trusted',
    hooks: [],
    warnings: [],
    errors: [],
    pendingCount,
    needsAttention: pendingCount > 0,
    signature: pendingCount > 0 ? 'sig' : null,
  };
}

describe('codexHookStore — RU-11.1.2 v2 #20', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useCodexHookStore.getState().reset();
  });

  it('a read that began before the approval does not overwrite its result', async () => {
    vi.mocked(fetchCodexHookState).mockResolvedValueOnce(state(1));
    await useCodexHookStore.getState().load('slug');
    let answerRead!: (s: CodexHookState) => void;
    vi.mocked(fetchCodexHookState).mockImplementationOnce(() => new Promise((res) => { answerRead = res; }));
    const reading = useCodexHookStore.getState().load('slug');
    vi.mocked(approveCodexHook).mockResolvedValueOnce(state(0));
    await useCodexHookStore.getState().approve('slug', 'k', 'h');
    answerRead(state(1));
    await reading;
    const s = useCodexHookStore.getState();
    expect(s.state?.pendingCount).toBe(0);
    expect(s.isLoading).toBe(false);
  });
});
