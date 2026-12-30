/**
 * GrovespecVersionSetting — Project Settings › "GroveSpec 설정": the same
 * upgrade the dashboard banner offers (Story BS-52), for a person who looks for
 * it among the settings. It reads the status once (no polling here) and says
 * so when nothing newer is bundled.
 */

import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import type { GrovespecAnyStatusResponse } from '@hammoc/shared';
import { useMethodologyStatus } from '../../hooks/useMethodologyStatus';
import { GrovespecUpgradePanel } from '../overview/grovespec/GrovespecUpgradePanel';

export function GrovespecVersionSetting({ projectSlug }: { projectSlug: string }) {
  const { t } = useTranslation('common');
  const { status, methodology, isLoading, error, retry } = useMethodologyStatus(projectSlug);
  const data = methodology === 'grovespec' ? (status as GrovespecAnyStatusResponse | null) : null;

  return (
    <div data-testid="grovespec-version-setting">
      <h3 className="block text-sm font-medium text-gray-900 dark:text-white mb-1">{t('grovespecUpgrade.settingsTitle')}</h3>
      <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">{t('grovespecUpgrade.settingsDescription')}</p>
      {isLoading && !data ? (
        <div className="flex items-center gap-2 text-gray-500 dark:text-gray-300">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span className="text-sm">{t('loading')}</span>
        </div>
      ) : error && !data ? (
        <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
      ) : (
        <GrovespecUpgradePanel projectSlug={projectSlug} offer={data?.upgrade} onSettled={retry} surface="settings" />
      )}
    </div>
  );
}
