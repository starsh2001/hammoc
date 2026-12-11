/**
 * HarnessOnboardingBanner — overview notice for a project whose harness is
 * still empty (Story BS-29).
 *
 * Lists which of the four onboarding axes are missing (git repository · root
 * `.gitignore` · the engine's root rules file · project hooks) and offers two
 * actions:
 * start an onboarding session that runs `%harness-onboarding`, or dismiss the
 * banner for this project for good (stored in the project settings, so other
 * devices and tabs follow through the `project:settings-changed` feed).
 *
 * Silent unless both answers are in: the status fetch failing or still loading,
 * or the dismiss state being unknown, renders nothing — a wrong guess would
 * either nag a project that dismissed it or flash a banner that then vanishes.
 * Status is fetched on every mount, so returning to the overview after the
 * onboarding session reflects the files it created.
 *
 * Engine-aware (Story BS-33): the rules-file and hooks axes differ per engine
 * (CLAUDE.md + `.claude/` vs AGENTS.md + `.codex/`), so the banner judges and
 * launches with the same engine — the dashboard's pick, or, when omitted, the
 * project's default engine on both the status check and the launch.
 */

import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';
import type { EngineProvider, HarnessOnboardingStatus, ProjectSettingsApiResponse } from '@hammoc/shared';
import { fetchOnboardingStatus } from '../../services/api/harnessOnboardingApi';
import { projectsApi } from '../../services/api/projects';
import { getSocket } from '../../services/socket';
import { startSessionWithPrompt } from '../../utils/startSessionWithPrompt';

const AXES = ['gitRepo', 'gitignore', 'rulesFile', 'projectHooks'] as const;

const RULES_FILE: Record<EngineProvider, string> = { claude: 'CLAUDE.md', codex: 'AGENTS.md' };

interface HarnessOnboardingBannerProps {
  projectSlug: string;
  /** Engine override (dashboard pick) — omitted = the project's default engine. */
  engine?: EngineProvider;
}

export function HarnessOnboardingBanner({ projectSlug, engine }: HarnessOnboardingBannerProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const [status, setStatus] = useState<HarnessOnboardingStatus | null>(null);
  // undefined = not known yet (settings still loading or the fetch failed).
  const [dismissed, setDismissed] = useState<boolean | undefined>(undefined);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setStatus(null);
    fetchOnboardingStatus(projectSlug, engine)
      .then((s) => {
        if (!cancelled) setStatus(s);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectSlug, engine]);

  useEffect(() => {
    let cancelled = false;
    setDismissed(undefined);
    projectsApi
      .getSettings(projectSlug)
      .then((s) => {
        if (!cancelled) setDismissed(s.harnessOnboardingDismissed === true);
      })
      .catch(() => {});

    const socket = getSocket();
    const handler = (data: { projectSlug: string; settings: ProjectSettingsApiResponse }) => {
      if (data.projectSlug === projectSlug) setDismissed(data.settings.harnessOnboardingDismissed === true);
    };
    socket.on('project:settings-changed', handler);
    return () => {
      cancelled = true;
      socket.off('project:settings-changed', handler);
    };
  }, [projectSlug]);

  if (!status?.anyMissing || dismissed !== false) return null;

  const missing = AXES.filter((axis) => status[axis] === 'missing');

  // Dispatch first, navigate after — the send must survive a Back press.
  const start = () => {
    const sessionId = startSessionWithPrompt({ projectSlug, prompt: '%harness-onboarding', engine });
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
  };

  // Hide only once the server has stored it: a failed save keeps the banner.
  // The PATCH origin is excluded from the broadcast, so apply the response here.
  const dismiss = async () => {
    setSaving(true);
    try {
      const settings = await projectsApi.updateSettings(projectSlug, { harnessOnboardingDismissed: true });
      setDismissed(settings.harnessOnboardingDismissed === true);
    } catch {
      toast.error(t('overview.harnessOnboarding.dismissFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="px-6 pt-6" data-testid="harness-onboarding-banner">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3 bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-4">
        <div className="min-w-0 flex-1 basis-64">
          <p className="flex items-center gap-2 text-xs font-medium text-gray-700 dark:text-gray-200">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            <span className="min-w-0 break-words">{t('overview.harnessOnboarding.title')}</span>
          </p>
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {missing.map((axis) => (
              <li
                key={axis}
                data-testid={`harness-onboarding-missing-${axis}`}
                className="px-2 py-0.5 text-xs rounded-md bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-300"
              >
                {t(`overview.harnessOnboarding.missing.${axis}`, { file: RULES_FILE[status.engine] })}
              </li>
            ))}
          </ul>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="harness-onboarding-start"
            onClick={start}
            className="px-3 py-1.5 text-xs font-medium rounded-md bg-blue-600 dark:bg-blue-500 text-white hover:bg-blue-700 dark:hover:bg-blue-600 cursor-pointer"
          >
            {t('overview.harnessOnboarding.start')}
          </button>
          <button
            type="button"
            data-testid="harness-onboarding-dismiss"
            onClick={() => void dismiss()}
            disabled={saving}
            className="px-3 py-1.5 text-xs rounded-md border border-gray-300 dark:border-surface-line text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
          >
            {t('overview.harnessOnboarding.dismiss')}
          </button>
        </div>
      </div>
    </div>
  );
}
