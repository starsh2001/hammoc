/**
 * CodexHookApprovalNotice — overview notice for Codex project hooks that Codex
 * will not run yet (Story BS-40).
 *
 * Shown whatever engine the dashboard uses: methodology bundles register their
 * hooks for Claude and Codex together, so a Claude-first project still has
 * Codex hooks that stay off until approved. Conditions come from the server's
 * summary read — Codex installed, project hook files present, and the project
 * untrusted or at least one hook awaiting approval.
 *
 * "Hide" stores the signature of the pending set at that moment in the project
 * settings (other devices and tabs follow through `project:settings-changed`);
 * the notice returns once the pending set differs — a new hook, a changed
 * hook, or a change in project trust. It is separate from the harness
 * onboarding banner, whose dismissal is permanent.
 *
 * Silent while either answer is missing or failed, like the onboarding banner.
 */

import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import type { CodexHookState, ProjectSettingsApiResponse } from '@hammoc/shared';
import { fetchCodexHookState } from '../../services/api/codexHooksApi';
import { projectsApi } from '../../services/api/projects';
import { getSocket } from '../../services/socket';

interface CodexHookApprovalNoticeProps {
  projectSlug: string;
}

export function CodexHookApprovalNotice({ projectSlug }: CodexHookApprovalNoticeProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const [state, setState] = useState<CodexHookState | null>(null);
  // undefined = not known yet; null = never hidden.
  const [hiddenAt, setHiddenAt] = useState<string | null | undefined>(undefined);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setState(null);
    fetchCodexHookState(projectSlug, true)
      .then((s) => {
        if (!cancelled) setState(s);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectSlug]);

  useEffect(() => {
    let cancelled = false;
    setHiddenAt(undefined);
    projectsApi
      .getSettings(projectSlug)
      .then((s) => {
        if (!cancelled) setHiddenAt(s.codexHookNoticeDismissed ?? null);
      })
      .catch(() => {});

    const socket = getSocket();
    const handler = (data: { projectSlug: string; settings: ProjectSettingsApiResponse }) => {
      if (data.projectSlug === projectSlug) setHiddenAt(data.settings.codexHookNoticeDismissed ?? null);
    };
    socket.on('project:settings-changed', handler);
    return () => {
      cancelled = true;
      socket.off('project:settings-changed', handler);
    };
  }, [projectSlug]);

  if (!state?.needsAttention || !state.signature || hiddenAt === undefined || hiddenAt === state.signature) return null;

  const message =
    state.projectTrust === 'untrusted'
      ? t('overview.codexHookNotice.untrusted')
      : t('overview.codexHookNotice.pending', { count: state.pendingCount ?? 0 });

  // Hide only once the server has stored it: a failed save keeps the notice.
  // The PATCH origin is excluded from the broadcast, so apply the response here.
  const hide = async () => {
    setSaving(true);
    try {
      const settings = await projectsApi.updateSettings(projectSlug, { codexHookNoticeDismissed: state.signature });
      setHiddenAt(settings.codexHookNoticeDismissed ?? null);
    } catch {
      toast.error(t('overview.codexHookNotice.hideFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="px-6 pt-6" data-testid="codex-hook-notice">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3 bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-4">
        <p className="min-w-0 flex-1 basis-64 flex items-center gap-2 text-xs font-medium text-gray-700 dark:text-gray-200">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          <span className="min-w-0 break-words" data-testid="codex-hook-notice-message">
            {message}
          </span>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="codex-hook-notice-review"
            onClick={() => navigate(`/project/${projectSlug}/settings?section=hooks&engine=codex`)}
            className="px-3 py-1.5 text-xs font-medium rounded-md bg-blue-600 dark:bg-blue-500 text-white hover:bg-blue-700 dark:hover:bg-blue-600 cursor-pointer"
          >
            {t('overview.codexHookNotice.review')}
          </button>
          <button
            type="button"
            data-testid="codex-hook-notice-hide"
            onClick={() => void hide()}
            disabled={saving}
            className="px-3 py-1.5 text-xs rounded-md border border-gray-300 dark:border-surface-line text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
          >
            {t('overview.codexHookNotice.hide')}
          </button>
        </div>
      </div>
    </div>
  );
}
