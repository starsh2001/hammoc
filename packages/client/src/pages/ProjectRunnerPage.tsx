/**
 * Runner hub (Story 54.3, AC1/AC2/AC8) — the project's runner tab: the
 * isolation banner when scripts cannot run here, the restore-failure rows,
 * the instance list, and the new-instance panel (saved scripts + ad-hoc
 * source) with its dry-run result.
 */

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Plus, ShieldOff } from 'lucide-react';
import type { RunnerDryRunResult } from '@hammoc/shared';
import { useScriptRunnerHub } from '../hooks/useScriptRunnerHub';
import { useScriptRunnerStore } from '../stores/scriptRunnerStore';
import { useProjectStore } from '../stores/projectStore';
import { RunnerInstanceList } from '../components/scriptRunner/RunnerInstanceList';
import { RestoreFailurePanel } from '../components/scriptRunner/RestoreFailurePanel';
import { RunnerLaunchPanel } from '../components/scriptRunner/RunnerLaunchPanel';
import { DryRunResultPanel } from '../components/scriptRunner/DryRunResultPanel';

export function RunnerIsolationBanner({ reason }: { reason?: string }) {
  const { t } = useTranslation('common');
  return (
    <div
      role="alert"
      className="rounded-lg border border-red-300 dark:border-red-700/60 bg-red-50 dark:bg-red-900/20 p-3 space-y-1"
      data-testid="runner-isolation-banner"
    >
      <p className="flex items-center gap-1.5 text-sm font-semibold text-red-800 dark:text-red-200">
        <ShieldOff className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
        {t('runnerHub.isolation.title')}
      </p>
      <p className="text-xs text-red-800/80 dark:text-red-200/80">{t('runnerHub.isolation.description')}</p>
      {reason && <p className="text-xs font-mono text-red-700 dark:text-red-300 break-words">{t('runnerHub.isolation.reason', { reason })}</p>}
    </div>
  );
}

export function ProjectRunnerPage() {
  const { projectSlug } = useParams<{ projectSlug: string }>();
  if (!projectSlug) return null;
  // Keyed by project (RU-15.2 v2 #8): the router reuses this element across
  // projects, so without the key a saved script's open source, edit buffer
  // and mtime — and the dry-run result — carried over to a same-named
  // script of the next project.
  return <RunnerHub key={projectSlug} projectSlug={projectSlug} />;
}

function RunnerHub({ projectSlug }: { projectSlug: string }) {
  const { t } = useTranslation('common');
  const storyCatalogEnabled = useProjectStore(
    (s) => s.projects.find((project) => project.projectSlug === projectSlug)?.methodology === 'bmad',
  );
  const { refresh } = useScriptRunnerHub(projectSlug);
  const list = useScriptRunnerStore((s) => (s.projectSlug === projectSlug ? s.list : null));
  const listError = useScriptRunnerStore((s) => (s.projectSlug === projectSlug ? s.listError : null));
  const scripts = useScriptRunnerStore((s) => (s.projectSlug === projectSlug ? s.scripts : null));
  const scriptsError = useScriptRunnerStore((s) => (s.projectSlug === projectSlug ? s.scriptsError : null));
  const fetchScripts = useScriptRunnerStore((s) => s.fetchScripts);
  const [dryRun, setDryRun] = useState<{ label: string; result: RunnerDryRunResult } | null>(null);

  useEffect(() => {
    void fetchScripts(projectSlug);
  }, [projectSlug, fetchScripts]);

  const reloadScripts = useCallback(() => {
    void fetchScripts(projectSlug);
    refresh();
  }, [projectSlug, fetchScripts, refresh]);

  const executionBlocked = list?.isolation.available === false;
  // One cause is told in one place (RU-15.2 v2 verify31 신규-A): a 404 means
  // the project itself cannot be resolved, and with no list the red line at
  // the top already says so — the same sentence in the launch panel, with a
  // retry that can only get the same 404, is noise. The list read still
  // unanswered counts as the same 404 (the two reads race), so the panel
  // never flashes it. The store keeps the error: the re-registration refetch
  // reads it as "the library was read" (#31).
  const projectGoneShownAbove =
    scriptsError?.status === 404 && !list && (listError === null || listError.status === 404);
  const panelScriptsError = projectGoneShownAbove ? null : scriptsError;

  return (
    <div className="content-container px-4 py-4 space-y-4" data-testid="project-runner-page">
      {executionBlocked && <RunnerIsolationBanner reason={list?.isolation.reason} />}
      {listError && !list && (
        <p className="text-sm text-red-600 dark:text-red-400" role="alert">
          {listError.message}
        </p>
      )}
      {/* A failed REFETCH keeps the last list (RU-15.2 v2 #10) — say so; the
          hub hook retries it on a timer. */}
      {listError && list && (
        <p
          role="status"
          className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm leading-relaxed text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200"
          data-testid="runner-list-stale"
        >
          {t('runnerHub.list.refreshFailed')}
        </p>
      )}
      {list && <RestoreFailurePanel projectSlug={projectSlug} failures={list.restoreFailures} onReleased={refresh} />}
      <div className="grid gap-6 lg:grid-cols-2 items-start">
        <section aria-labelledby="runner-instances-title" className="space-y-3 min-w-0">
          <div className="flex items-center gap-2">
            <h2 id="runner-instances-title" className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              {t('runnerHub.list.title')}
            </h2>
            {/* On a phone the launch panel sits below the whole list — one tap
                takes the user there instead of a long scroll. */}
            <button
              type="button"
              onClick={() => document.getElementById('runner-launch')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              className="lg:hidden ml-auto inline-flex items-center gap-1 px-3 py-1.5 rounded text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white"
              data-testid="runner-jump-launch"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              {t('runnerHub.list.newRun')}
            </button>
          </div>
          {list ? (
            <RunnerInstanceList projectSlug={projectSlug} instances={list.instances} onDeleted={refresh} />
          ) : (
            !listError && <p className="text-sm text-gray-500 dark:text-gray-400">{t('runnerHub.loading')}</p>
          )}
        </section>
        <div id="runner-launch" className="space-y-4 min-w-0 scroll-mt-4">
          <RunnerLaunchPanel
            projectSlug={projectSlug}
            storyCatalogEnabled={storyCatalogEnabled}
            scripts={scripts}
            scriptsError={panelScriptsError}
            instances={list?.instances ?? []}
            executionBlocked={executionBlocked}
            onDryRun={(label, result) => setDryRun({ label, result })}
            onScriptsChanged={reloadScripts}
          />
          {dryRun && <DryRunResultPanel label={dryRun.label} result={dryRun.result} onClose={() => setDryRun(null)} />}
        </div>
      </div>
    </div>
  );
}
