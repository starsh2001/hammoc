/**
 * Story BS-49: the warning dialog for an opening a security block stopped (askSecurityOverride).
 * Mounted once in App. "Open anyway" is the danger button; closing or cancelling opens nothing.
 */

import { useTranslation } from 'react-i18next';
import { ConfirmModal } from './ConfirmModal';
import { useSecurityOverrideStore } from '../stores/securityOverrideStore';

export function SecurityOverrideDialog() {
  const { t } = useTranslation('common');
  const pending = useSecurityOverrideStore((s) => s.pending);
  const answer = useSecurityOverrideStore((s) => s.answer);
  if (!pending) return null;
  return (
    <ConfirmModal
      isOpen
      title={t(`securityOverride.${pending.kind}.title`)}
      // The target is shown on its own below the explanation (the message line keeps no breaks).
      message={t(`securityOverride.${pending.kind}.message`, { target: '' }).trim()}
      confirmText={t('securityOverride.openAnyway')}
      variant="danger"
      onConfirm={() => answer(true)}
      onCancel={() => answer(false)}
    >
      <code
        className="block rounded bg-gray-100 dark:bg-surface-subtle px-2 py-1 text-xs font-mono break-all text-gray-800 dark:text-gray-100"
        data-testid="security-override-target"
      >
        {pending.target}
      </code>
    </ConfirmModal>
  );
}
