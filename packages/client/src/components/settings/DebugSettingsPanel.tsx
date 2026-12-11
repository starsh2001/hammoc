/**
 * DebugSettingsPanel - diagnostic toggles surfaced under the HAMMOC_DEBUG gate (Story BS-6).
 *
 * Rendered inside AdvancedSettingsSection ONLY when the server reports isDebugMode (i.e.
 * HAMMOC_DEBUG=1). Lets an operator flip every diagnostic option at runtime instead of
 * setting individual env vars and restarting the server.
 *
 * Two effect classes:
 *  - Session-start (CLI trace / PTY dump / tool trace): take effect on the NEXT CLI session,
 *    so each shows a "next session" badge.
 *  - Runtime (server/client log level, test endpoints): take effect immediately.
 *
 * Reads/writes preferences directly (same pattern as CliModeSettingsPanel). One display rule for
 * every option, the same one the server resolves with: the stored preference, else the server's
 * env-derived default (`defaults`, from GET /api/server/info under HAMMOC_DEBUG) — so an option an
 * env var turned on shows as on (RU-13.1 v2 #43).
 */

import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LogLevel } from '@hammoc/shared';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { getDebugLogLevel } from '../../utils/debugLogger';

type LogLevelName = 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'VERBOSE';
const LOG_LEVEL_OPTIONS: LogLevelName[] = ['ERROR', 'WARN', 'INFO', 'DEBUG', 'VERBOSE'];

/** Each option's value when its preference is unset, as the server resolves it (env-derived). */
export interface DebugDefaults {
  cliTrace: boolean;
  ptyDump: boolean;
  /** Its own env var only — the shown PTY dump also turns it on (server rule). */
  toolTrace: boolean;
  testEndpoints: boolean;
  serverLogLevel: LogLevelName;
}

/** Before the server info arrives (or from an older server): the env-free defaults. */
const FALLBACK_DEFAULTS: DebugDefaults = {
  cliTrace: false, ptyDump: false, toolTrace: false, testEndpoints: false, serverLogLevel: 'INFO',
};

// Session-start toggles — each carries a "next session" badge because the CLI engine only
// reads these at spawn time.
const SESSION_TOGGLES: {
  key: 'debugCliTrace' | 'debugPtyDump' | 'debugToolTrace';
  labelKey: string;
  descKey: string;
}[] = [
  { key: 'debugCliTrace', labelKey: 'advanced.debugCliTrace', descKey: 'advanced.debugCliTraceDesc' },
  { key: 'debugPtyDump', labelKey: 'advanced.debugPtyDump', descKey: 'advanced.debugPtyDumpDesc' },
  { key: 'debugToolTrace', labelKey: 'advanced.debugToolTrace', descKey: 'advanced.debugToolTraceDesc' },
];

function NextSessionBadge() {
  const { t } = useTranslation('settings');
  return (
    <span className="text-xs px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300">
      {t('advanced.nextSession')}
    </span>
  );
}

export function DebugSettingsPanel({ defaults = FALLBACK_DEFAULTS }: { defaults?: DebugDefaults }) {
  const { t } = useTranslation('settings');
  const { preferences, updatePreference } = usePreferencesStore();

  const ptyDump = preferences.debugPtyDump ?? defaults.ptyDump;
  const toggleValue = {
    debugCliTrace: preferences.debugCliTrace ?? defaults.cliTrace,
    debugPtyDump: ptyDump,
    debugToolTrace: preferences.debugToolTrace ?? (defaults.toolTrace || ptyDump),
  };
  // Server log level: the stored preference, else the server's level without one (LOG_LEVEL / mode default).
  const serverLevel: LogLevelName = preferences.debugServerLogLevel ?? defaults.serverLogLevel;
  // Client log level: stored preference, or the live logger's active level (env/dev-derived).
  const clientLevel: LogLevelName =
    preferences.debugClientLogLevel ?? (LogLevel[getDebugLogLevel()] as LogLevelName);

  const selectClass =
    'w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong ' +
    'bg-white dark:bg-surface-raised text-gray-900 dark:text-white text-sm ' +
    'focus:outline-none focus:ring-2 focus:ring-blue-500';

  return (
    <div className="space-y-3">
      {/* Session-start toggles */}
      {SESSION_TOGGLES.map(({ key, labelKey, descKey }) => (
        <label key={key} className="flex items-start gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={toggleValue[key]}
            onChange={(e) => {
              updatePreference(key, e.target.checked);
              toast.success(t('toast.settingChanged', { label: t(labelKey) }));
            }}
            className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
          />
          <div>
            <span className="text-sm text-gray-900 dark:text-white">
              {t(labelKey)} <NextSessionBadge />
            </span>
            <p className="text-xs text-gray-500 dark:text-gray-300">{t(descKey)}</p>
          </div>
        </label>
      ))}

      {/* Server log level — immediate effect */}
      <div>
        <label htmlFor="debug-server-log-level" className="block text-sm text-gray-900 dark:text-white mb-1">
          {t('advanced.debugServerLogLevel')}
        </label>
        <select
          id="debug-server-log-level"
          value={serverLevel}
          onChange={(e) => {
            updatePreference('debugServerLogLevel', e.target.value as LogLevelName);
            toast.success(t('toast.settingChanged', { label: t('advanced.debugServerLogLevel') }));
          }}
          className={selectClass}
        >
          {LOG_LEVEL_OPTIONS.map((lvl) => (
            <option key={lvl} value={lvl}>{lvl}</option>
          ))}
        </select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('advanced.debugServerLogLevelDesc')}
        </p>
      </div>

      {/* Client log level — immediate effect */}
      <div>
        <label htmlFor="debug-client-log-level" className="block text-sm text-gray-900 dark:text-white mb-1">
          {t('advanced.debugClientLogLevel')}
        </label>
        <select
          id="debug-client-log-level"
          value={clientLevel}
          onChange={(e) => {
            updatePreference('debugClientLogLevel', e.target.value as LogLevelName);
            toast.success(t('toast.settingChanged', { label: t('advanced.debugClientLogLevel') }));
          }}
          className={selectClass}
        >
          {LOG_LEVEL_OPTIONS.map((lvl) => (
            <option key={lvl} value={lvl}>{lvl}</option>
          ))}
        </select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('advanced.debugClientLogLevelDesc')}
        </p>
      </div>

      {/* Test endpoints — immediate effect */}
      <label className="flex items-start gap-3 cursor-pointer">
        <input
          type="checkbox"
          checked={preferences.debugTestEndpoints ?? defaults.testEndpoints}
          onChange={(e) => {
            updatePreference('debugTestEndpoints', e.target.checked);
            toast.success(t('toast.settingChanged', { label: t('advanced.debugTestEndpoints') }));
          }}
          className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
        />
        <div>
          <span className="text-sm text-gray-900 dark:text-white">{t('advanced.debugTestEndpoints')}</span>
          <p className="text-xs text-gray-500 dark:text-gray-300">{t('advanced.debugTestEndpointsDesc')}</p>
        </div>
      </label>
    </div>
  );
}
