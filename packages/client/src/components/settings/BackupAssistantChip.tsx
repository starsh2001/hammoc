/**
 * Story BS-39: "Let AI set up backup" — the Settings › Backup entry to the setup assistant.
 *
 * Backup is machine-wide, so the setup is the assistant's job (2026-10-23): the chip opens a
 * new conversation in Hami's residence — creating it on first use, as Hami's other entries
 * do — and sends `%backup-setup`. Hami's own settings (engine, model, permission) apply.
 * With the assistant turned off there is nobody to hand it to; the chip says where to turn
 * it on.
 *
 * Story 61.2: when Hami has its "backup" tool bundle off, the conversation would have no
 * backup tools — the chip says so (and opens Hami's screen, whose settings turn it on)
 * instead of opening it.
 */

import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ChevronRight, Sparkles } from 'lucide-react';
import { resolveAssistantEnabled } from '@hammoc/shared';
import { useProjectStore } from '../../stores/projectStore';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { useRepresentativeName } from '../../hooks/useRepresentativeName';
import { useOpenHami } from '../../hooks/useOpenHami';
import { startSessionWithPrompt } from '../../utils/startSessionWithPrompt';
import { representativeApi } from '../../services/api/representative';
import { projectsApi } from '../../services/api/projects';

export function BackupAssistantChip() {
  const { t } = useTranslation(['settings', 'common']);
  const navigate = useNavigate();
  const name = useRepresentativeName();
  const hamiOn = usePreferencesStore((s) => resolveAssistantEnabled(s.preferences));
  const { open: openHami } = useOpenHami();
  const [toolsOff, setToolsOff] = useState(false);
  // Opening the residence and checking its bundles are round trips — a second tap meanwhile
  // must not open a second conversation.
  const [starting, setStarting] = useState(false);

  // Dispatch first, navigate after — the send must survive a Back press.
  const start = async () => {
    if (!hamiOn || starting) return;
    setToolsOff(false);
    setStarting(true);
    try {
      const { projectSlug, created } = await representativeApi.open();
      // startSessionWithPrompt finds the working folder in the project list, so a residence
      // that just came into being must be in the list first.
      const { projects, fetchProjects } = useProjectStore.getState();
      if (created || !projects.some((p) => p.projectSlug === projectSlug)) await fetchProjects();
      // Unknown bundles — open it; the snippet itself says what to do when the tools are missing.
      const settings = await projectsApi.getSettings(projectSlug).catch(() => null);
      if (settings?.effectiveHammocTools && !settings.effectiveHammocTools.bundles.includes('backup')) {
        setToolsOff(true);
        return;
      }
      const sessionId = startSessionWithPrompt({ projectSlug, prompt: '%backup-setup' });
      navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
    } catch {
      toast.error(t('common:hami.openFailed', { name }));
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
    <button
      type="button"
      onClick={() => void start()}
      disabled={!hamiOn || starting}
      data-testid="backup-assistant-chip"
      className="group w-full flex items-center gap-3 px-3 py-2.5 rounded-lg border border-dashed border-purple-300/80 dark:border-purple-400/30 bg-purple-50/40 dark:bg-purple-500/[0.06] hover:bg-purple-50 dark:hover:bg-purple-500/10 hover:border-purple-400 dark:hover:border-purple-400/60 transition-colors text-left disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:bg-purple-50/40"
    >
      <Sparkles className="w-4 h-4 text-purple-600 dark:text-purple-400 flex-shrink-0" />
      <div className="flex-1 min-w-0">
        <p className="text-sm text-gray-800 dark:text-gray-100 truncate">{t('backup.assistant.title', { name })}</p>
        <p className="text-xs text-gray-500 dark:text-gray-400 break-words">
          {hamiOn ? t('backup.assistant.subtitle') : t('backup.assistant.hamiOff', { name })}
        </p>
      </div>
      <ChevronRight className="w-4 h-4 text-purple-500 dark:text-purple-400 flex-shrink-0 transition-transform group-hover:translate-x-0.5" />
    </button>
    {!hamiOn && (
      <button
        type="button"
        onClick={() => navigate('/settings/global')}
        className="self-start text-xs text-purple-700 underline dark:text-purple-300"
        data-testid="backup-assistant-hami-off"
      >
        {t('backup.assistant.hamiOffLink')}
      </button>
    )}
    {toolsOff && (
      <p role="alert" className="text-xs text-amber-700 dark:text-amber-300 break-words" data-testid="backup-assistant-tools-off">
        {t('backup.assistant.toolsOff', { name })}{' '}
        <button type="button" onClick={() => void openHami()} className="underline">
          {t('backup.assistant.toolsOffLink', { name })}
        </button>
      </p>
    )}
    </div>
  );
}
