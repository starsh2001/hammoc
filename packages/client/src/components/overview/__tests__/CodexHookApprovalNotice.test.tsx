/**
 * CodexHookApprovalNotice Tests
 * [Source: Story BS-40 - Task 7.1 / 9.4]
 */

import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CodexHookState, ProjectSettingsApiResponse } from '@hammoc/shared';

const { mockNavigate, listeners, mockSocket } = vi.hoisted(() => {
  const listeners: Record<string, (data: unknown) => void> = {};
  return {
    mockNavigate: vi.fn(),
    listeners,
    mockSocket: {
      on: vi.fn((event: string, cb: (data: unknown) => void) => { listeners[event] = cb; }),
      off: vi.fn(),
    },
  };
});

vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual('react-router-dom')),
  useNavigate: () => mockNavigate,
}));
vi.mock('../../../services/socket', () => ({ getSocket: () => mockSocket }));
vi.mock('../../../services/api/codexHooksApi', () => ({ fetchCodexHookState: vi.fn() }));
vi.mock('../../../services/api/projects', () => ({
  projectsApi: { getSettings: vi.fn(), updateSettings: vi.fn() },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { CodexHookApprovalNotice } from '../CodexHookApprovalNotice';
import { fetchCodexHookState } from '../../../services/api/codexHooksApi';
import { projectsApi } from '../../../services/api/projects';
import { toast } from 'sonner';

const mockFetch = vi.mocked(fetchCodexHookState);
const mockGetSettings = vi.mocked(projectsApi.getSettings);
const mockUpdateSettings = vi.mocked(projectsApi.updateSettings);

function state(over: Partial<CodexHookState> = {}): CodexHookState {
  return {
    availability: 'ok',
    hasProjectHookFiles: true,
    hookFiles: [],
    projectTrust: 'trusted',
    hooks: [],
    warnings: [],
    errors: [],
    pendingCount: 2,
    needsAttention: true,
    signature: 'sig-a',
    ...over,
  };
}

function settings(extra: Partial<ProjectSettingsApiResponse> = {}): ProjectSettingsApiResponse {
  return { effectiveModel: '', effectivePermissionMode: 'default', _overrides: [], ...extra } as ProjectSettingsApiResponse;
}

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('CodexHookApprovalNotice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(listeners)) delete listeners[k];
    mockFetch.mockResolvedValue(state());
    mockGetSettings.mockResolvedValue(settings());
  });

  it('pending hooks: count message from a summary read', async () => {
    render(<CodexHookApprovalNotice projectSlug="slug" />);

    expect(await screen.findByTestId('codex-hook-notice-message')).toHaveTextContent('Codex 훅 2개가 승인되지 않아 실행되지 않습니다.');
    expect(mockFetch).toHaveBeenCalledWith('slug', true);
  });

  it('untrusted project: the trust message', async () => {
    mockFetch.mockResolvedValue(state({ projectTrust: 'untrusted', pendingCount: null }));
    render(<CodexHookApprovalNotice projectSlug="slug" />);

    expect(await screen.findByTestId('codex-hook-notice-message')).toHaveTextContent(
      'Codex 가 이 프로젝트를 신뢰하지 않아 프로젝트 훅이 실행되지 않습니다.',
    );
  });

  it.each([
    ['nothing pending', state({ needsAttention: false, signature: null, pendingCount: 0 })],
    ['Codex missing', state({ availability: 'cli-missing', needsAttention: false, signature: null })],
  ])('renders nothing when %s', async (_label, s) => {
    mockFetch.mockResolvedValue(s);
    const { container } = render(<CodexHookApprovalNotice projectSlug="slug" />);
    await settle();

    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing while the read fails or the settings are unknown', async () => {
    mockFetch.mockRejectedValue(new Error('down'));
    const first = render(<CodexHookApprovalNotice projectSlug="slug" />);
    await settle();
    expect(first.container).toBeEmptyDOMElement();
    first.unmount();

    mockFetch.mockResolvedValue(state());
    mockGetSettings.mockRejectedValue(new Error('down'));
    const second = render(<CodexHookApprovalNotice projectSlug="slug" />);
    await settle();
    expect(second.container).toBeEmptyDOMElement();
  });

  it('hidden at this very signature → silent; a different pending set → shown again', async () => {
    mockGetSettings.mockResolvedValue(settings({ codexHookNoticeDismissed: 'sig-a' }));
    const { container, unmount } = render(<CodexHookApprovalNotice projectSlug="slug" />);
    await settle();
    expect(container).toBeEmptyDOMElement();
    unmount();

    mockFetch.mockResolvedValue(state({ signature: 'sig-b' }));
    render(<CodexHookApprovalNotice projectSlug="slug" />);
    expect(await screen.findByTestId('codex-hook-notice')).toBeInTheDocument();
  });

  it('review deep-links to the Codex side of the hooks panel', async () => {
    render(<CodexHookApprovalNotice projectSlug="slug" />);
    fireEvent.click(await screen.findByTestId('codex-hook-notice-review'));

    expect(mockNavigate).toHaveBeenCalledWith('/project/slug/settings?section=hooks&engine=codex');
  });

  it('hide stores the current signature, then disappears', async () => {
    mockUpdateSettings.mockResolvedValue(settings({ codexHookNoticeDismissed: 'sig-a' }));
    render(<CodexHookApprovalNotice projectSlug="slug" />);
    fireEvent.click(await screen.findByTestId('codex-hook-notice-hide'));

    await waitFor(() => expect(screen.queryByTestId('codex-hook-notice')).not.toBeInTheDocument());
    expect(mockUpdateSettings).toHaveBeenCalledWith('slug', { codexHookNoticeDismissed: 'sig-a' });
  });

  it('a failed save keeps the notice and toasts', async () => {
    mockUpdateSettings.mockRejectedValue(new Error('500'));
    render(<CodexHookApprovalNotice projectSlug="slug" />);
    fireEvent.click(await screen.findByTestId('codex-hook-notice-hide'));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(screen.getByTestId('codex-hook-notice')).toBeInTheDocument();
  });

  it('follows a hide made on another device', async () => {
    render(<CodexHookApprovalNotice projectSlug="slug" />);
    await screen.findByTestId('codex-hook-notice');

    act(() => listeners['project:settings-changed']?.({ projectSlug: 'slug', settings: settings({ codexHookNoticeDismissed: 'sig-a' }) }));

    await waitFor(() => expect(screen.queryByTestId('codex-hook-notice')).not.toBeInTheDocument());
  });
});
