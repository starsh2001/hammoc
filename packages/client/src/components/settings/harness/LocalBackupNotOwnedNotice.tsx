/**
 * RU-10.1.2 v2 #29: this project's local-only backup folder
 * (`~/.claude/local-disabled/<slug>/`) is not known to be its own, so its
 * turned-off local items are not listed and nothing is written there
 * (verify16 new-A). The hook and MCP panels say so here, in the person's
 * language — apart from the invalid-config list, since nothing is invalid.
 * Its owner record cannot be read (`unknown` — repair or restore it), or it
 * names another folder (`other` — those items are that folder's; no repair is
 * suggested). Renders nothing otherwise.
 */

import { useTranslation } from 'react-i18next';
import type { HarnessLocalBackupNotOwned } from '@hammoc/shared';

interface LocalBackupNotOwnedNoticeProps {
  notOwned: HarnessLocalBackupNotOwned | null | undefined;
}

export function LocalBackupNotOwnedNotice({ notOwned }: LocalBackupNotOwnedNoticeProps) {
  const { t } = useTranslation('settings');
  if (!notOwned) return null;
  return (
    <div
      role="status"
      data-testid="local-backup-not-owned-notice"
      data-holder={notOwned.holder}
      className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-sm text-amber-900 dark:text-amber-100"
    >
      <p className="font-medium">{t('harness.localBackupNotOwned.title')}</p>
      <p className="mt-1 text-xs">
        {notOwned.holder === 'unknown'
          ? t('harness.localBackupNotOwned.unknown')
          : t('harness.localBackupNotOwned.other')}
      </p>
      <code className="mt-1 block font-mono text-xs break-all">{notOwned.ownerFile}</code>
    </div>
  );
}
