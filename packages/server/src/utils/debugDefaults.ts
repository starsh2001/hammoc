/**
 * Debug toggle resolution (Story BS-6 debug settings panel) — one rule for every toggle:
 * the stored preference wins once set; without one the original env var is the default
 * ("Only explicit UI toggles override"). The server's gates and the panel's display both
 * read from here, so an explicit OFF closes what the env var opened and the panel shows
 * the env-derived state instead of a blanket OFF (RU-13.1 v2 #43).
 */

import { LogLevel, type UserPreferences } from '@hammoc/shared';
import { getDefaultLogLevel } from './logger.js';

type LogLevelName = 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'VERBOSE';

/** What each debug toggle is when its preference is unset (its env var). */
export interface DebugToggleDefaults {
  cliTrace: boolean;
  ptyDump: boolean;
  /** Its own env var only — the resolved PTY dump also turns it on (see resolveDebugToggles). */
  toolTrace: boolean;
  testEndpoints: boolean;
}

/** Every debug option's value without a preference — sent to the panel under HAMMOC_DEBUG. */
export interface DebugDefaults extends DebugToggleDefaults {
  /** The logger's level without a stored preference (LOG_LEVEL, else the mode default). */
  serverLogLevel: LogLevelName;
}

export function readDebugToggleDefaults(): DebugToggleDefaults {
  return {
    cliTrace: !!process.env.HAMMOC_CLI_DEBUG,
    ptyDump: !!process.env.HAMMOC_CLI_PTY_DUMP,
    toolTrace: !!process.env.HAMMOC_CLI_TOOL_TRACE,
    testEndpoints: process.env.ENABLE_TEST_ENDPOINTS === 'true',
  };
}

export function readDebugDefaults(): DebugDefaults {
  return { ...readDebugToggleDefaults(), serverLogLevel: LogLevel[getDefaultLogLevel()] as LogLevelName };
}

type DebugTogglePrefs = Pick<UserPreferences, 'debugCliTrace' | 'debugPtyDump' | 'debugToolTrace' | 'debugTestEndpoints'>;

/** The effective debug toggles: preference first, env default when unset. */
export function resolveDebugToggles(prefs: DebugTogglePrefs, defaults: DebugToggleDefaults = readDebugToggleDefaults()) {
  const ptyDump = prefs.debugPtyDump ?? defaults.ptyDump;
  return {
    cliTrace: prefs.debugCliTrace ?? defaults.cliTrace,
    ptyDump,
    // Tool trace rides along with PTY dump when its own preference is unset (the original env coupling).
    toolTrace: prefs.debugToolTrace ?? (defaults.toolTrace || ptyDump),
    testEndpoints: prefs.debugTestEndpoints ?? defaults.testEndpoints,
  };
}
