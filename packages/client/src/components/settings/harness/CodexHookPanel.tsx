/**
 * Story BS-40: the Codex side of "Harness Workbench → Hooks".
 *
 * Read and approve only — Codex hook files belong to whatever installed them
 * (GroveSpec, WeaveDoc, …) and the file editor. The panel shows what Codex
 * itself reports for this project: the project trust, then every hook it sees
 * with its approval state. Unmanaged project hooks can be approved (one at a
 * time, after reviewing the full command) or have their approval revoked;
 * every other hook is read-only and managed in the Codex CLI's `/hooks`.
 *
 * Each read starts a short-lived Codex app-server, so the state is read when
 * the tab opens, when the window regains focus, after every write, and on the
 * refresh button — never prefetched with the rest of the workbench.
 */

import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { RefreshCw } from 'lucide-react';
import type { CodexHookCard, CodexHookTrustStatus } from '@hammoc/shared';
import { useCodexHookStore } from '../../../stores/codexHookStore';
import { useFileStore } from '../../../stores/fileStore';
import { useProjectStore } from '../../../stores/projectStore';
import { EngineConnectNotice } from '../GlobalSettingsSection';
import { ConfirmModal } from '../../ConfirmModal';
import { CodexHookApproveDialog, CodexHookFacts, codexEventLabel } from './CodexHookApproveDialog';
import { CodexProjectTrustDialog } from './CodexProjectTrustDialog';

const STATUS_STYLE: Record<CodexHookTrustStatus, string> = {
  trusted: 'bg-green-50 text-green-800 dark:bg-green-900/30 dark:text-green-300',
  untrusted: 'bg-amber-50 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300',
  modified: 'bg-red-50 text-red-800 dark:bg-red-900/30 dark:text-red-300',
  managed: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300',
};

const normalize = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

/** Project-relative when the file sits inside the project, else as Codex reports it. */
function relativeTo(root: string | undefined, file: string): string {
  if (!root) return file;
  const r = normalize(root);
  const f = normalize(file);
  return f.toLowerCase().startsWith(r.toLowerCase() + '/') ? f.slice(r.length + 1) : file;
}

interface Props {
  projectSlug: string;
}

export function CodexHookPanel({ projectSlug }: Props) {
  const { t } = useTranslation('settings');
  const state = useCodexHookStore((s) => (s.projectSlug === projectSlug ? s.state : null));
  const isLoading = useCodexHookStore((s) => s.isLoading);
  const loadError = useCodexHookStore((s) => (s.projectSlug === projectSlug ? s.loadError : undefined));
  const pending = useCodexHookStore((s) => s.pending);
  const projectRoot = useProjectStore((s) => s.projects.find((p) => p.projectSlug === projectSlug)?.originalPath);

  const [approving, setApproving] = useState<CodexHookCard | null>(null);
  const [revoking, setRevoking] = useState<CodexHookCard | null>(null);
  const [trustOpen, setTrustOpen] = useState(false);

  const reload = () => void useCodexHookStore.getState().load(projectSlug);

  useEffect(() => {
    void useCodexHookStore.getState().load(projectSlug);
    const onFocus = () => void useCodexHookStore.getState().load(projectSlug);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [projectSlug]);

  const openFile = (file: string) => void useFileStore.getState().openFileInEditor(projectSlug, file);

  const approve = async (hook: CodexHookCard) => {
    const result = await useCodexHookStore.getState().approve(projectSlug, hook.key, hook.currentHash);
    if (result.ok) toast.success(t('harness.hook.codex.toast.approved'));
    return result;
  };

  const confirmRevoke = async () => {
    const hook = revoking;
    setRevoking(null);
    if (!hook) return;
    const result = await useCodexHookStore.getState().revoke(projectSlug, hook.key);
    if (result.ok) toast.success(t('harness.hook.codex.toast.revoked'));
    else {
      toast.error(result.message);
      reload();
    }
  };

  const trust = async (trustTarget: string) => {
    const result = await useCodexHookStore.getState().trustProject(projectSlug, trustTarget);
    if (result.ok) toast.success(t('harness.hook.codex.toast.trusted'));
    else if (result.code === 'HARNESS_CODEX_HOOK_CHANGED') reload();
    return result;
  };

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="min-w-0 flex-1 basis-64 text-xs text-gray-600 dark:text-gray-400">{t('harness.hook.codex.intro')}</p>
      <button
        type="button"
        data-testid="codex-hooks-refresh"
        onClick={reload}
        disabled={isLoading}
        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-60"
      >
        <RefreshCw className={'w-3.5 h-3.5' + (isLoading ? ' animate-spin' : '')} aria-hidden="true" />
        {t('harness.hook.codex.refresh')}
      </button>
    </div>
  );

  const notice = (text: string, testId: string, retry = false) => (
    <div
      data-testid={testId}
      className="p-4 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/10 text-sm text-amber-800 dark:text-amber-300 break-words"
    >
      <p>{text}</p>
      {retry && (
        <button
          type="button"
          onClick={reload}
          className="mt-2 text-sm font-medium text-blue-600 dark:text-blue-400 underline hover:no-underline"
        >
          {t('harness.hook.codex.retry')}
        </button>
      )}
    </div>
  );

  let body: ReactNode;
  if (!state) {
    body = loadError
      ? notice(t('harness.hook.codex.loadFailed', { message: loadError }), 'codex-hooks-load-failed', true)
      : <p className="text-sm text-gray-500 dark:text-gray-400" data-testid="codex-hooks-loading">{t('harness.hook.codex.loading')}</p>;
  } else if (state.availability === 'cli-missing') {
    body = <EngineConnectNotice message={t('harness.hook.codex.cliMissing')} testId="codex-hooks-cli-missing" to="/settings/account/codex" />;
  } else if (state.availability === 'unsupported') {
    body = notice(t('harness.hook.codex.unsupported'), 'codex-hooks-unsupported');
  } else if (state.availability === 'probe-failed') {
    body = notice(t('harness.hook.codex.probeFailed', { message: state.errorMessage ?? '' }), 'codex-hooks-probe-failed', true);
  } else {
    const events = [...new Set(state.hooks.map((h) => h.eventName))];
    body = (
      <div className="flex flex-col gap-3">
        {state.projectTrust === 'untrusted' && (
          <div
            data-testid="codex-hooks-untrusted"
            className="p-4 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/10 text-sm text-amber-900 dark:text-amber-200 space-y-2 min-w-0"
          >
            <p className="font-medium">{t('harness.hook.codex.trust.untrusted')}</p>
            {state.hookFiles.length > 0 && (
              <div className="min-w-0">
                <div className="text-xs">{t('harness.hook.codex.trust.files')}</div>
                <ul className="mt-1 space-y-1">
                  {state.hookFiles.map((file) => (
                    <li key={file} className="min-w-0">
                      <button
                        type="button"
                        onClick={() => openFile(file)}
                        className="text-left text-xs font-mono break-all text-blue-600 dark:text-blue-400 underline hover:no-underline"
                      >
                        {relativeTo(projectRoot, file)}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {state.hasProjectHookFiles && state.trustTarget && (
              <button
                type="button"
                data-testid="codex-hooks-trust"
                onClick={() => setTrustOpen(true)}
                disabled={pending !== null}
                className="px-3 py-1.5 text-xs font-medium rounded-md bg-amber-600 hover:bg-amber-700 text-white disabled:opacity-60"
              >
                {t('harness.hook.codex.trust.button')}
              </button>
            )}
          </div>
        )}
        {state.projectTrust === 'trusted' && (
          <p className="text-xs text-gray-600 dark:text-gray-400" data-testid="codex-hooks-trusted">
            {t('harness.hook.codex.trust.trusted')}
          </p>
        )}
        {(state.warnings.length > 0 || state.errors.length > 0) && (
          <ul
            data-testid="codex-hooks-problems"
            className="rounded-md border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-3 py-2 text-xs text-red-800 dark:text-red-300 space-y-1"
          >
            {state.warnings.map((w, i) => <li key={`w${i}`}>{w}</li>)}
            {state.errors.map((e, i) => <li key={`e${i}`}><code className="font-mono">{e.path}</code> — {e.message}</li>)}
          </ul>
        )}
        {state.projectTrust !== 'untrusted' && state.hooks.length === 0 && (
          <p className="text-sm text-gray-500 dark:text-gray-400" data-testid="codex-hooks-empty">
            {t('harness.hook.codex.empty')}
          </p>
        )}
        {events.map((event) => (
          <section key={event} className="min-w-0">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100 mb-2">{codexEventLabel(event)}</h3>
            <div className="flex flex-col gap-2">
              {state.hooks.filter((h) => h.eventName === event).map((hook) => (
                <article
                  key={hook.key}
                  data-testid="codex-hook-card"
                  className="min-w-0 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-surface-raised p-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      data-testid="codex-hook-status"
                      className={'px-2 py-0.5 text-xs rounded-md ' + STATUS_STYLE[hook.trustStatus]}
                    >
                      {t(`harness.hook.codex.status.${hook.trustStatus}`)}
                    </span>
                    <span className="px-2 py-0.5 text-xs rounded-md bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300">
                      {t('harness.hook.codex.card.source', { source: hook.source })}
                    </span>
                    {!hook.enabled && (
                      <span className="px-2 py-0.5 text-xs rounded-md bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400">
                        {t('harness.hook.codex.card.disabled')}
                      </span>
                    )}
                  </div>
                  <CodexHookFacts hook={hook} displayPath={relativeTo(projectRoot, hook.sourcePath)} />
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {t('harness.hook.codex.card.timeout', { seconds: hook.timeoutSec })}
                    {hook.statusMessage ? ` · ${t('harness.hook.codex.card.statusMessage', { message: hook.statusMessage })}` : ''}
                  </p>
                  {hook.actionable ? (
                    <div className="flex flex-wrap gap-2">
                      {(hook.trustStatus === 'untrusted' || hook.trustStatus === 'modified') && (
                        <button
                          type="button"
                          data-testid="codex-hook-approve"
                          onClick={() => setApproving(hook)}
                          disabled={pending !== null}
                          className="px-3 py-1.5 text-xs font-medium rounded-md bg-blue-600 dark:bg-blue-500 text-white hover:bg-blue-700 disabled:opacity-60"
                        >
                          {t('harness.hook.codex.action.approve')}
                        </button>
                      )}
                      {hook.trustStatus === 'trusted' && (
                        <button
                          type="button"
                          data-testid="codex-hook-revoke"
                          onClick={() => setRevoking(hook)}
                          disabled={pending !== null}
                          className="px-3 py-1.5 text-xs rounded-md border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-60"
                        >
                          {t('harness.hook.codex.action.revoke')}
                        </button>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="codex-hook-readonly">
                      {t('harness.hook.codex.card.readOnly')}
                    </p>
                  )}
                </article>
              ))}
            </div>
          </section>
        ))}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 min-w-0" data-testid="codex-hook-panel">
      {header}
      {body}
      {approving && (
        <CodexHookApproveDialog hook={approving} onApprove={approve} onClose={() => setApproving(null)} />
      )}
      {trustOpen && state?.trustTarget && (
        <CodexProjectTrustDialog
          trustTarget={state.trustTarget}
          hookFiles={state.hookFiles}
          onOpenFile={openFile}
          onTrust={trust}
          onClose={() => setTrustOpen(false)}
        />
      )}
      <ConfirmModal
        isOpen={revoking !== null}
        title={t('harness.hook.codex.revokeDialog.title')}
        message={t('harness.hook.codex.revokeDialog.message')}
        confirmText={t('harness.hook.codex.action.revoke')}
        cancelText={t('harness.hook.codex.dialog.cancel')}
        variant="danger"
        onConfirm={() => void confirmRevoke()}
        onCancel={() => setRevoking(null)}
      />
    </div>
  );
}
