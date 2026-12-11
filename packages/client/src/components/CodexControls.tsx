/**
 * CodexControls — Codex-NATIVE input accessory controls (Epic 41, Story 41.4).
 *
 * Two compact cycle buttons in PermissionModeSelector's visual idiom:
 *   - Sandbox policy: read-only → workspace-write → danger-full-access
 *   - Approval policy: untrusted → on-request → auto → never
 *
 * These are the Codex engine's own axes — never conflated with Claude's
 * permission mode (Epic 41 two-axis vocabulary). Values write the chatStore
 * codex control state and take effect from the NEXT send (the per-turn process
 * re-asserts policies on every thread/start·resume — measured).
 *
 * `danger-full-access` is destructive-adjacent (lifts sandboxing entirely):
 * warning styling + an explicit confirm on selection. Approval `auto` hands
 * approvals to Codex's auto-review (BS-44): Claude Auto's cyan, no confirm.
 * Approval `never` skips ALL approvals (measured: zero approval
 * ServerRequests): amber caution styling, no confirm — the Codex analog of
 * Claude's Bypass presentation.
 */

import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CodexSandboxPolicy, CodexApprovalPolicy } from '@hammoc/shared';
import { CODEX_SANDBOX_POLICIES, CODEX_APPROVAL_POLICIES } from '@hammoc/shared';
import { ConfirmModal } from './ConfirmModal';

/** Forward cycle order for the approval axis — also consumed by ChatInput's
 *  Shift+Tab handler on codex sessions (same muscle memory, engine-native axis). */
export const CODEX_APPROVAL_CYCLE: readonly CodexApprovalPolicy[] = CODEX_APPROVAL_POLICIES;

const NEUTRAL_COLOR =
  'bg-gray-50 border-gray-400 text-gray-700 dark:bg-surface-raised dark:border-gray-400 dark:text-gray-200';
const CAUTION_COLOR =
  'bg-amber-100 border-amber-500 text-amber-700 dark:bg-amber-900/40 dark:border-amber-400 dark:text-amber-300';
/** Claude Auto's color (PermissionModeSelector) — the Codex `auto` is its counterpart. */
const AUTO_COLOR =
  'bg-cyan-100 border-cyan-500 text-cyan-700 dark:bg-cyan-900/40 dark:border-cyan-400 dark:text-cyan-300';
const DANGER_COLOR =
  'bg-red-100 border-red-500 text-red-700 dark:bg-red-900/40 dark:border-red-400 dark:text-red-300';

const SANDBOX_STYLE: Record<CodexSandboxPolicy, string> = {
  'read-only': NEUTRAL_COLOR,
  'workspace-write': NEUTRAL_COLOR,
  'danger-full-access': DANGER_COLOR,
};

const APPROVAL_STYLE: Record<CodexApprovalPolicy, string> = {
  untrusted: NEUTRAL_COLOR,
  'on-request': NEUTRAL_COLOR,
  auto: AUTO_COLOR,
  never: CAUTION_COLOR,
};

interface CodexControlsProps {
  sandboxPolicy: CodexSandboxPolicy;
  onSandboxPolicyChange: (policy: CodexSandboxPolicy) => void;
  approvalPolicy: CodexApprovalPolicy;
  onApprovalPolicyChange: (policy: CodexApprovalPolicy) => void;
  disabled?: boolean;
  /**
   * Render just one of the two buttons. Lets ChatInput slot the model selector
   * BETWEEN them so the codex row mirrors the claude row position-for-position
   * (approval ↔ permission mode, model ↔ model, sandbox in the third slot).
   * Omitted = both (original pair rendering, kept for tests/back-compat).
   */
  only?: 'sandbox' | 'approval';
}

const BUTTON_BASE = `
  h-[28px] px-1.5 min-w-[44px] flex-shrink-0 self-center text-[10px] font-semibold rounded-md transition-all
  border
  focus:outline-none focus:ring-2 focus:ring-offset-1
  disabled:opacity-50 disabled:cursor-not-allowed
  hover:brightness-95 dark:hover:brightness-110
  active:brightness-90 dark:active:brightness-125
  select-none
`;

export function CodexControls({
  sandboxPolicy,
  onSandboxPolicyChange,
  approvalPolicy,
  onApprovalPolicyChange,
  disabled,
  only,
}: CodexControlsProps) {
  const { t } = useTranslation('chat');
  const [pendingDanger, setPendingDanger] = useState(false);

  const handleSandboxClick = useCallback(() => {
    if (disabled) return;
    const idx = CODEX_SANDBOX_POLICIES.indexOf(sandboxPolicy);
    const next = CODEX_SANDBOX_POLICIES[(idx + 1) % CODEX_SANDBOX_POLICIES.length];
    if (next === 'danger-full-access') {
      // Destructive-adjacent: explicit confirm before promising no sandbox.
      setPendingDanger(true);
      return;
    }
    onSandboxPolicyChange(next);
  }, [disabled, sandboxPolicy, onSandboxPolicyChange]);

  const handleApprovalClick = useCallback(() => {
    if (disabled) return;
    const idx = CODEX_APPROVAL_CYCLE.indexOf(approvalPolicy);
    onApprovalPolicyChange(CODEX_APPROVAL_CYCLE[(idx + 1) % CODEX_APPROVAL_CYCLE.length]);
  }, [disabled, approvalPolicy, onApprovalPolicyChange]);

  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
  }, []);

  const sandboxLabel = t(`codexControls.sandbox.${sandboxPolicy}.label`);
  const sandboxDescription = t(`codexControls.sandbox.${sandboxPolicy}.description`);
  const approvalLabel = t(`codexControls.approval.${approvalPolicy}.label`);
  const approvalDescription = t(`codexControls.approval.${approvalPolicy}.description`);

  const showSandbox = only !== 'approval';
  const showApproval = only !== 'sandbox';

  return (
    <>
      {/* Approval policy cycle button — claude permission-mode slot analog */}
      {showApproval && (
        <button
          type="button"
          tabIndex={-1}
          onClick={handleApprovalClick}
          onPointerDown={handlePointerDown}
          disabled={disabled}
          title={`${t('codexControls.approvalTitle')}: ${approvalPolicy} — ${approvalDescription}`}
          aria-label={t('codexControls.approvalAria', { label: approvalLabel, description: approvalDescription })}
          data-testid="codex-approval-selector"
          className={`${BUTTON_BASE} ${APPROVAL_STYLE[approvalPolicy]}`}
        >
          {approvalLabel}
        </button>
      )}

      {/* Sandbox policy cycle button */}
      {showSandbox && (
        <button
          type="button"
          tabIndex={-1}
          onClick={handleSandboxClick}
          onPointerDown={handlePointerDown}
          disabled={disabled}
          title={`${t('codexControls.sandboxTitle')}: ${sandboxPolicy} — ${sandboxDescription}`}
          aria-label={t('codexControls.sandboxAria', { label: sandboxLabel, description: sandboxDescription })}
          data-testid="codex-sandbox-selector"
          className={`${BUTTON_BASE} ${SANDBOX_STYLE[sandboxPolicy]}`}
        >
          {sandboxLabel}
        </button>
      )}

      {/* danger-full-access confirm — the one selection that lifts sandboxing */}
      {showSandbox && (
        <ConfirmModal
          isOpen={pendingDanger}
          title={t('codexControls.dangerConfirmTitle')}
          message={t('codexControls.dangerConfirmMessage')}
          confirmText={t('codexControls.dangerConfirmButton')}
          cancelText={t('codexControls.dangerCancelButton')}
          variant="danger"
          onConfirm={() => {
            setPendingDanger(false);
            onSandboxPolicyChange('danger-full-access');
          }}
          onCancel={() => setPendingDanger(false)}
        />
      )}
    </>
  );
}
