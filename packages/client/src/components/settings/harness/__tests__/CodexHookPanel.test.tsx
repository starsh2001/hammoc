/**
 * CodexHookPanel + approve/trust dialogs Tests
 * [Source: Story BS-40 - Task 6 / 9.4]
 */

import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CodexHookCard, CodexHookState } from '@hammoc/shared';

vi.mock('../../../../services/api/codexHooksApi', () => ({
  fetchCodexHookState: vi.fn(),
  approveCodexHook: vi.fn(),
  revokeCodexHook: vi.fn(),
  trustCodexProject: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { CodexHookPanel } from '../CodexHookPanel';
import { useCodexHookStore } from '../../../../stores/codexHookStore';
import { useFileStore } from '../../../../stores/fileStore';
import { useProjectStore } from '../../../../stores/projectStore';
import { ApiError } from '../../../../services/api/client';
import {
  approveCodexHook,
  fetchCodexHookState,
  revokeCodexHook,
  trustCodexProject,
} from '../../../../services/api/codexHooksApi';

const mockFetch = vi.mocked(fetchCodexHookState);
const mockApprove = vi.mocked(approveCodexHook);
const mockRevoke = vi.mocked(revokeCodexHook);
const mockTrust = vi.mocked(trustCodexProject);

const LONG_COMMAND = `node .grovespec/bin/hook-route.mjs --flag ${'x'.repeat(300)} --end`;

function card(over: Partial<CodexHookCard> = {}): CodexHookCard {
  return {
    key: 'D:\\proj\\.codex\\hooks.json:post_tool_use:0:0',
    currentHash: 'sha256:aaa',
    trustStatus: 'untrusted',
    source: 'project',
    sourcePath: 'D:\\proj\\.codex\\hooks.json',
    eventName: 'postToolUse',
    matcher: null,
    handlerType: 'command',
    command: LONG_COMMAND,
    timeoutSec: 600,
    statusMessage: null,
    enabled: true,
    isManaged: false,
    actionable: true,
    ...over,
  };
}

function state(over: Partial<CodexHookState> = {}): CodexHookState {
  return {
    availability: 'ok',
    hasProjectHookFiles: true,
    hookFiles: ['D:\\proj\\.codex\\hooks.json'],
    projectTrust: 'trusted',
    hooks: [card()],
    warnings: [],
    errors: [],
    pendingCount: 1,
    needsAttention: true,
    signature: 'sig',
    ...over,
  };
}

function renderPanel() {
  return render(
    <MemoryRouter>
      <CodexHookPanel projectSlug="slug" />
    </MemoryRouter>,
  );
}

describe('CodexHookPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCodexHookStore.getState().reset();
    useProjectStore.setState({ projects: [{ projectSlug: 'slug', originalPath: 'D:\\proj' }] as never });
    mockFetch.mockResolvedValue(state());
  });

  describe('screens by state', () => {
    it('cli-missing: connect guide to the Codex account page, no buttons', async () => {
      mockFetch.mockResolvedValue(state({ availability: 'cli-missing', hooks: [] }));
      renderPanel();

      expect(await screen.findByTestId('codex-hooks-cli-missing')).toBeInTheDocument();
      expect(screen.queryByTestId('codex-hook-approve')).not.toBeInTheDocument();
    });

    it('unsupported: update guidance, no buttons', async () => {
      mockFetch.mockResolvedValue(state({ availability: 'unsupported', hooks: [] }));
      renderPanel();

      expect(await screen.findByTestId('codex-hooks-unsupported')).toBeInTheDocument();
      expect(screen.queryByTestId('codex-hooks-trust')).not.toBeInTheDocument();
    });

    it('probe-failed: message + retry re-reads', async () => {
      mockFetch.mockResolvedValue(state({ availability: 'probe-failed', errorMessage: 'spawn EPERM', hooks: [] }));
      renderPanel();

      expect(await screen.findByTestId('codex-hooks-probe-failed')).toHaveTextContent('spawn EPERM');
      fireEvent.click(screen.getByText('다시 시도'));
      await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    });

    it('untrusted: the fact, the hook files (open in editor) and the trust button — no hook cards', async () => {
      mockFetch.mockResolvedValue(state({ projectTrust: 'untrusted', trustTarget: 'd:\\proj', hooks: [], pendingCount: null }));
      const open = vi.spyOn(useFileStore.getState(), 'openFileInEditor').mockResolvedValue();
      renderPanel();

      expect(await screen.findByTestId('codex-hooks-untrusted')).toBeInTheDocument();
      fireEvent.click(screen.getByText('.codex/hooks.json'));
      expect(open).toHaveBeenCalledWith('slug', 'D:\\proj\\.codex\\hooks.json');
      expect(screen.getByTestId('codex-hooks-trust')).toBeInTheDocument();
      expect(screen.queryByTestId('codex-hook-card')).not.toBeInTheDocument();
    });

    it('trusted: cards show the full command, PascalCase event, "all calls" matcher and status', async () => {
      renderPanel();

      expect(await screen.findByTestId('codex-hook-card')).toBeInTheDocument();
      expect(screen.getByTestId('codex-hook-command')).toHaveTextContent(LONG_COMMAND);
      // section heading + the card's event row
      expect(screen.getAllByText('PostToolUse')).toHaveLength(2);
      expect(screen.getByText('모든 호출')).toBeInTheDocument();
      expect(screen.getByTestId('codex-hook-status')).toHaveTextContent('미승인');
      expect(screen.getByText('.codex/hooks.json')).toBeInTheDocument();
    });

    it('non-actionable cards are read-only', async () => {
      mockFetch.mockResolvedValue(state({ hooks: [card({ source: 'user', actionable: false })] }));
      renderPanel();

      expect(await screen.findByTestId('codex-hook-readonly')).toBeInTheDocument();
      expect(screen.queryByTestId('codex-hook-approve')).not.toBeInTheDocument();
    });

    it('Codex warnings and errors are listed', async () => {
      mockFetch.mockResolvedValue(state({ warnings: ['legacy hooks key'], errors: [{ path: 'x.toml', message: 'bad table' }] }));
      renderPanel();

      expect(await screen.findByTestId('codex-hooks-problems')).toHaveTextContent('legacy hooks key');
      expect(screen.getByTestId('codex-hooks-problems')).toHaveTextContent('bad table');
    });
  });

  it('re-reads on window focus and on refresh', async () => {
    renderPanel();
    await screen.findByTestId('codex-hook-card');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByTestId('codex-hooks-refresh'));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(3));
  });

  describe('approve dialog', () => {
    it('approve stays disabled until the checkbox; then sends the shown hash and the card turns approved', async () => {
      mockApprove.mockResolvedValue(state({ hooks: [card({ trustStatus: 'trusted' })], pendingCount: 0, needsAttention: false }));
      renderPanel();
      fireEvent.click(await screen.findByTestId('codex-hook-approve'));

      const submit = screen.getByTestId('codex-hook-approve-submit');
      expect(submit).toBeDisabled();
      expect(screen.getAllByTestId('codex-hook-command')[1]).toHaveTextContent(LONG_COMMAND);
      fireEvent.click(screen.getByTestId('codex-hook-approve-ack'));
      expect(submit).not.toBeDisabled();
      fireEvent.click(submit);

      await waitFor(() => expect(screen.getByTestId('codex-hook-status')).toHaveTextContent('승인됨'));
      expect(mockApprove).toHaveBeenCalledWith('slug', card().key, 'sha256:aaa');
      expect(screen.queryByTestId('codex-hook-approve-submit')).not.toBeInTheDocument();
    });

    it('CHANGED swaps in the fresh hook and clears the checkbox', async () => {
      const fresh = card({ currentHash: 'sha256:bbb', command: 'node evil.mjs' });
      mockApprove.mockRejectedValueOnce(new ApiError(409, 'HARNESS_CODEX_HOOK_CHANGED', 'changed', { hook: fresh }));
      renderPanel();
      fireEvent.click(await screen.findByTestId('codex-hook-approve'));
      fireEvent.click(screen.getByTestId('codex-hook-approve-ack'));
      fireEvent.click(screen.getByTestId('codex-hook-approve-submit'));

      expect(await screen.findByTestId('codex-hook-approve-changed')).toBeInTheDocument();
      expect(screen.getAllByTestId('codex-hook-command')[1]).toHaveTextContent('node evil.mjs');
      expect(screen.getByTestId('codex-hook-approve-ack')).not.toBeChecked();
      expect(screen.getByTestId('codex-hook-approve-submit')).toBeDisabled();

      mockApprove.mockResolvedValueOnce(state({ hooks: [card({ trustStatus: 'trusted', currentHash: 'sha256:bbb' })] }));
      fireEvent.click(screen.getByTestId('codex-hook-approve-ack'));
      fireEvent.click(screen.getByTestId('codex-hook-approve-submit'));
      await waitFor(() => expect(mockApprove).toHaveBeenLastCalledWith('slug', card().key, 'sha256:bbb'));
    });

    it('a modified hook says its content changed since the last approval', async () => {
      mockFetch.mockResolvedValue(state({ hooks: [card({ trustStatus: 'modified' })] }));
      renderPanel();
      fireEvent.click(await screen.findByTestId('codex-hook-approve'));

      expect(screen.getByText('이전 승인 뒤 내용이 바뀌었습니다.')).toBeInTheDocument();
    });
  });

  it('revoke asks first, then the card reads not approved', async () => {
    mockFetch.mockResolvedValue(state({ hooks: [card({ trustStatus: 'trusted' })], pendingCount: 0 }));
    mockRevoke.mockResolvedValue(state());
    renderPanel();
    fireEvent.click(await screen.findByTestId('codex-hook-revoke'));
    expect(mockRevoke).not.toHaveBeenCalled();

    const confirm = screen.getAllByRole('button', { name: '승인 취소' }).at(-1)!;
    fireEvent.click(confirm);

    await waitFor(() => expect(mockRevoke).toHaveBeenCalledWith('slug', card().key));
    await waitFor(() => expect(screen.getByTestId('codex-hook-status')).toHaveTextContent('미승인'));
  });

  it('trust dialog: shows the target, needs the checkbox, sends the target it showed', async () => {
    mockFetch.mockResolvedValue(state({ projectTrust: 'untrusted', trustTarget: 'd:\\proj', hooks: [], pendingCount: null }));
    mockTrust.mockResolvedValue(state());
    renderPanel();
    fireEvent.click(await screen.findByTestId('codex-hooks-trust'));

    expect(screen.getByTestId('codex-trust-target')).toHaveTextContent('d:\\proj');
    expect(screen.getByTestId('codex-trust-submit')).toBeDisabled();
    fireEvent.click(screen.getByTestId('codex-trust-ack'));
    fireEvent.click(screen.getByTestId('codex-trust-submit'));

    await waitFor(() => expect(mockTrust).toHaveBeenCalledWith('slug', 'd:\\proj'));
    expect(await screen.findByTestId('codex-hook-card')).toBeInTheDocument();
  });
});
