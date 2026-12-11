import { useTranslation } from 'react-i18next';
import { useChatStore } from '../stores/chatStore';

/**
 * Session-provider-aware assistant display name for message cards.
 *
 * A session's assistant identity follows its engine provider (fixed at birth):
 * codex sessions read "Codex" — a proper noun, locale-invariant — while claude
 * sessions keep the locale's `messageBubble.assistantName` ("Claude"). Before
 * this, the name was a fixed locale string, so codex conversations were
 * mislabeled "Claude" (Story 41.4 gated the controls but missed the speaker
 * label).
 */
export function useAssistantName(): string {
  const { t } = useTranslation('chat');
  const provider = useChatStore((s) => s.currentSessionProvider);
  return provider === 'codex' ? 'Codex' : t('messageBubble.assistantName');
}
