/**
 * Whether the CLI screen mirror should be shown: CLI engine in effect AND the `cliPtyMirror`
 * preference ON (default ON). Kept apart from the mirror itself so the chat page can decide
 * before fetching the xterm-backed mirror chunk (Story BS-28).
 */

import { resolveEngineMode } from '@hammoc/shared';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { useChatStore } from '../../stores/chatStore';

export function useCliPtyMirrorActive(): boolean {
  const engineModeOverride = useChatStore((s) => s.projectSettings?.engineModeOverride);
  const globalEngineMode = usePreferencesStore((s) => s.preferences.engineMode);
  const cliPtyMirror = usePreferencesStore((s) => s.preferences.cliPtyMirror ?? true);
  // ISSUE-132: same resolver the server spawns from — while CLI mode is blocked this
  // reads a stored 'cli' back as 'sdk', so the UI never claims an engine the turn is not on.
  const isCliMode = resolveEngineMode(engineModeOverride, globalEngineMode) === 'cli';
  return isCliMode && cliPtyMirror;
}
