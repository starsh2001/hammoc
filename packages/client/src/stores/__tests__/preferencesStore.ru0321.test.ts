/**
 * RU-03.2.1 v2 verify4 #18 — the boot preferences re-sync re-resolves the
 * permission mode only while the conversation's mode is still on the default
 * chain: a remembered mode the join answer delivered first (a direct open that
 * beat this fetch) or a pick made meanwhile stays.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { usePreferencesStore, __resetPreferencesWriteStateForTests } from '../preferencesStore';
import { preferencesApi } from '../../services/api/preferences';

vi.mock('../../services/api/preferences', () => ({
  preferencesApi: {
    get: vi.fn(),
    update: vi.fn().mockResolvedValue({}),
  },
}));
vi.mock('../../services/socket', () => ({
  getSocket: () => ({ on: vi.fn() }),
}));

const { chat } = vi.hoisted(() => ({
  chat: {
    permissionTouched: false,
    effortTouched: false,
    resetPermissionMode: vi.fn(),
    resetSelectedEffort: vi.fn(),
  },
}));
vi.mock('../chatStore', () => ({
  useChatStore: { getState: () => chat },
}));

describe('preferencesStore.init — the conversation-pinned permission mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetPreferencesWriteStateForTests();
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: false });
    usePreferencesStore.getState().setAuthenticated(true);
    vi.mocked(preferencesApi.get).mockResolvedValue({ permissionMode: 'auto' });
  });

  it('re-resolves a mode still on the default chain', async () => {
    chat.permissionTouched = false;
    await usePreferencesStore.getState().init();
    expect(chat.resetPermissionMode).toHaveBeenCalledWith('prefs-init');
  });

  it('leaves a mode the conversation already decided', async () => {
    chat.permissionTouched = true;
    await usePreferencesStore.getState().init();
    expect(chat.resetPermissionMode).not.toHaveBeenCalled();
  });
});
