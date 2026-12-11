/**
 * useRepresentativeName — the representative's name as the screens show it
 * (BS-45): the `assistantName` preference through the shared resolver (trim,
 * length cap, default "Hami"), so every screen and the server agree on one rule.
 *
 * Not to be confused with useAssistantName — the engine name ("Claude"/"Codex")
 * on message cards.
 */

import { resolveAssistantName } from '@hammoc/shared';
import { usePreferencesStore } from '../stores/preferencesStore';

export function useRepresentativeName(): string {
  return usePreferencesStore((s) => resolveAssistantName(s.preferences));
}
