/**
 * CodexControls Tests (Epic 41, Story 41.4 — Task 6.5)
 *
 * Codex-native sandbox × approval cycle buttons: forward cycling, the
 * danger-full-access explicit confirm (cancel keeps the prior value), and the
 * approval cycle used by ChatInput's Shift+Tab handler.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CodexControls, CODEX_APPROVAL_CYCLE } from '../CodexControls';

const baseProps = {
  sandboxPolicy: 'workspace-write' as const,
  onSandboxPolicyChange: vi.fn(),
  approvalPolicy: 'untrusted' as const,
  onApprovalPolicyChange: vi.fn(),
};

describe('CodexControls', () => {
  it('renders sandbox and approval buttons with the current labels', () => {
    render(<CodexControls {...baseProps} />);
    expect(screen.getByTestId('codex-sandbox-selector')).toHaveTextContent('Write');
    expect(screen.getByTestId('codex-approval-selector')).toHaveTextContent('Ask');
  });

  it('cycles the approval policy forward on click (untrusted → on-request → auto → never)', async () => {
    const onApprovalPolicyChange = vi.fn();
    const { rerender } = render(<CodexControls {...baseProps} onApprovalPolicyChange={onApprovalPolicyChange} />);

    await userEvent.click(screen.getByTestId('codex-approval-selector'));
    expect(onApprovalPolicyChange).toHaveBeenCalledWith('on-request');

    rerender(<CodexControls {...baseProps} approvalPolicy="on-request" onApprovalPolicyChange={onApprovalPolicyChange} />);
    await userEvent.click(screen.getByTestId('codex-approval-selector'));
    expect(onApprovalPolicyChange).toHaveBeenLastCalledWith('auto');

    rerender(<CodexControls {...baseProps} approvalPolicy="auto" onApprovalPolicyChange={onApprovalPolicyChange} />);
    await userEvent.click(screen.getByTestId('codex-approval-selector'));
    expect(onApprovalPolicyChange).toHaveBeenLastCalledWith('never');

    rerender(<CodexControls {...baseProps} approvalPolicy="never" onApprovalPolicyChange={onApprovalPolicyChange} />);
    await userEvent.click(screen.getByTestId('codex-approval-selector'));
    expect(onApprovalPolicyChange).toHaveBeenLastCalledWith('untrusted'); // wrap
  });

  it('cycles the sandbox policy without confirm for non-danger values', async () => {
    const onSandboxPolicyChange = vi.fn();
    render(<CodexControls {...baseProps} sandboxPolicy="read-only" onSandboxPolicyChange={onSandboxPolicyChange} />);

    // read-only → workspace-write: no confirm dialog
    await userEvent.click(screen.getByTestId('codex-sandbox-selector'));
    expect(onSandboxPolicyChange).toHaveBeenCalledWith('workspace-write');
  });

  it('requires an explicit confirm before selecting danger-full-access', async () => {
    const onSandboxPolicyChange = vi.fn();
    render(<CodexControls {...baseProps} sandboxPolicy="workspace-write" onSandboxPolicyChange={onSandboxPolicyChange} />);

    // workspace-write → danger-full-access is the next cycle step ⇒ confirm gate
    await userEvent.click(screen.getByTestId('codex-sandbox-selector'));
    expect(onSandboxPolicyChange).not.toHaveBeenCalled();

    // ko locale (test i18n): confirm button = '전체 접근 사용'
    await userEvent.click(screen.getByRole('button', { name: '전체 접근 사용' }));
    expect(onSandboxPolicyChange).toHaveBeenCalledWith('danger-full-access');
  });

  it('cancelling the danger confirm keeps the prior sandbox value', async () => {
    const onSandboxPolicyChange = vi.fn();
    render(<CodexControls {...baseProps} sandboxPolicy="workspace-write" onSandboxPolicyChange={onSandboxPolicyChange} />);

    await userEvent.click(screen.getByTestId('codex-sandbox-selector'));
    await userEvent.click(screen.getByRole('button', { name: '취소' }));

    expect(onSandboxPolicyChange).not.toHaveBeenCalled();
  });

  it('exports the approval cycle in the shared union order (Shift+Tab contract)', () => {
    expect(CODEX_APPROVAL_CYCLE).toEqual(['untrusted', 'on-request', 'auto', 'never']);
  });

  it('shows Auto in Claude Auto cyan, with no confirm on selection (BS-44)', async () => {
    const onApprovalPolicyChange = vi.fn();
    const { rerender } = render(<CodexControls {...baseProps} approvalPolicy="on-request" onApprovalPolicyChange={onApprovalPolicyChange} />);
    await userEvent.click(screen.getByTestId('codex-approval-selector'));
    expect(onApprovalPolicyChange).toHaveBeenCalledWith('auto');
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(<CodexControls {...baseProps} approvalPolicy="auto" onApprovalPolicyChange={onApprovalPolicyChange} />);
    const button = screen.getByTestId('codex-approval-selector');
    expect(button).toHaveTextContent('Auto');
    expect(button.className).toContain('bg-cyan-100');
  });

  it('does nothing when disabled', async () => {
    const onSandboxPolicyChange = vi.fn();
    const onApprovalPolicyChange = vi.fn();
    render(
      <CodexControls
        {...baseProps}
        onSandboxPolicyChange={onSandboxPolicyChange}
        onApprovalPolicyChange={onApprovalPolicyChange}
        disabled
      />,
    );

    await userEvent.click(screen.getByTestId('codex-sandbox-selector'));
    await userEvent.click(screen.getByTestId('codex-approval-selector'));
    expect(onSandboxPolicyChange).not.toHaveBeenCalled();
    expect(onApprovalPolicyChange).not.toHaveBeenCalled();
  });
});
