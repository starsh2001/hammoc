/**
 * Story 61.2: "Hammoc built-in tools" — which Hammoc MCP tools a project's conversations get.
 *
 * One card, two variants (SM decision 7):
 *  - `workbench` (Harness Workbench › MCP, top): a scope switch (this project / global
 *    default), the presets with "Follow global default (now: X)" first in project scope,
 *    the bundles and the "hard to undo" switch always shown. Saves on every change.
 *  - `hami` (Hami settings dialog): presets only, bundles and switch behind "Choose by
 *    bundle"; no follow option — a person's pick is always written. Joins the dialog's save.
 *
 * Preset matching and the resolved bundles come from @hammoc/shared and tool counts from the
 * settings response's catalog — the card computes no rule of its own.
 *
 * Both variants show the accepted project value; a hand edit of it waits in a "changed
 * outside Hammoc" notice above the card until a person applies or discards it (AC 14).
 */

import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  HAMMOC_TOOL_BUNDLES,
  HAMMOC_TOOL_BUNDLE_GROUPS,
  HAMMOC_TOOL_PRESETS,
  matchHammocToolPreset,
  resolveHammocToolSelection,
  type HammocToolCatalog,
  type HammocToolSelection,
  type ProjectSettingsApiResponse,
  type ProtectedProjectSettingsKey,
} from '@hammoc/shared';
import { projectsApi } from '../../../services/api/projects';
import { getSocket } from '../../../services/socket';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useProjectSettingsExternalChange } from '../../../hooks/useProjectSettingsExternalChange';
import { ExternalChangeNotice, GuardedRecordUnreadableNotice, settingsExternalChangeLines } from '../ExternalChangeNotice';

/**
 * Story 61.2 (AC 14) on Epic 62's protection: the project tool-bundle value edited outside
 * Hammoc is not used until a person answers on the card that shows it (workbench and Hami
 * dialog). The global default lives in ~/.hammoc/preferences.json, outside any project, so
 * it has no such notice.
 */
export const HAMMOC_TOOLS_PROTECTED_KEYS: readonly ProtectedProjectSettingsKey[] = ['hammocToolsOverride'];

export interface HammocToolsCardProps {
  variant: 'workbench' | 'hami';
  /** The value stored at this scope; undefined = follows the global default (when `followGlobal` is given). */
  value: HammocToolSelection | undefined;
  /** Offer "Follow global default (now: X)" with the global value — project scope only. */
  followGlobal?: { current: HammocToolSelection | undefined };
  catalog: HammocToolCatalog | undefined;
  /** null = follow the global default. */
  onChange: (next: HammocToolSelection | null) => void;
  disabled?: boolean;
  /** Rendered between the header and the presets (the workbench scope switch). */
  scopeSwitch?: ReactNode;
}

const pill = (on: boolean) =>
  `px-2.5 py-1.5 rounded-lg border text-xs sm:text-sm font-medium text-left transition-colors disabled:opacity-60 ${
    on
      ? 'border-cyan-500 bg-cyan-50 text-cyan-800 dark:border-cyan-400/60 dark:bg-cyan-500/15 dark:text-cyan-200'
      : 'border-gray-300 text-gray-700 hover:bg-gray-50 dark:border-surface-line-strong dark:text-gray-200 dark:hover:bg-surface-subtle'
  }`;

export function HammocToolsCard({ variant, value, followGlobal, catalog, onChange, disabled, scopeSwitch }: HammocToolsCardProps) {
  const { t } = useTranslation('settings');
  const [expanded, setExpanded] = useState(variant === 'workbench');

  const resolved = resolveHammocToolSelection(value, followGlobal?.current);
  const following = !!followGlobal && value === undefined;
  const on = new Set<string>(resolved.bundles);

  const commit = (bundles: Iterable<string>, allowIrreversible: boolean) => {
    const picked = new Set(bundles);
    const ordered = HAMMOC_TOOL_BUNDLES.map((b) => b.id).filter((id) => picked.has(id));
    const preset = matchHammocToolPreset(ordered, allowIrreversible);
    onChange(preset === 'custom' ? { preset: 'custom', bundles: ordered, allowIrreversible } : { preset });
  };
  const toggleBundle = (id: string) => {
    const next = new Set(on);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    commit(next, resolved.allowIrreversible);
  };

  const presetName = (p: string) => t(`harness.mcp.hammocTools.preset.${p}`);
  const globalNow = followGlobal ? presetName(resolveHammocToolSelection(undefined, followGlobal.current).preset) : '';

  const enabledCount = catalog
    ? resolved.bundles.reduce((sum, id) => {
        const c = catalog.bundles[id];
        return c ? sum + c.toolCount - (resolved.allowIrreversible ? 0 : c.irreversibleCount) : sum;
      }, 0)
    : undefined;

  const presetOptions: Array<{ key: string; selected: boolean; label: string; onPick: () => void }> = [
    ...(followGlobal
      ? [{ key: 'follow', selected: following, label: t('harness.mcp.hammocTools.preset.follow', { current: globalNow }), onPick: () => onChange(null) }]
      : []),
    ...HAMMOC_TOOL_PRESETS.map((p) => ({
      key: p,
      selected: !following && resolved.preset === p,
      label: presetName(p),
      onPick: () => onChange({ preset: p }),
    })),
    // Custom shows only while the bundles match no preset.
    ...(!following && resolved.preset === 'custom'
      ? [{ key: 'custom', selected: true, label: presetName('custom'), onPick: () => undefined }]
      : []),
  ];

  const isHami = variant === 'hami';

  return (
    <section
      data-testid={`hammoc-tools-card-${variant}`}
      className={isHami ? '' : 'rounded-md border border-cyan-200 dark:border-cyan-400/30 bg-white dark:bg-gray-900 p-3 flex flex-col gap-3'}
    >
      <div className={isHami ? 'mb-2' : ''}>
        <div className="flex flex-wrap items-center gap-2">
          <h3 className={isHami ? 'text-xs font-semibold text-gray-500 dark:text-gray-400' : 'font-semibold text-gray-900 dark:text-gray-100'}>
            {isHami ? t('harness.mcp.hammocTools.hamiTitle') : t('harness.mcp.hammocTools.title')}
          </h3>
          <span className="inline-flex rounded px-1.5 py-0.5 text-[11px] font-medium bg-cyan-100 text-cyan-800 dark:bg-cyan-500/15 dark:text-cyan-200">
            {isHami ? t('harness.mcp.hammocTools.hamiBadge') : t('harness.mcp.hammocTools.badge')}
          </span>
        </div>
        {!isHami && <p className="mt-1 text-xs text-gray-500 dark:text-gray-400 break-words">{t('harness.mcp.hammocTools.subtitle')}</p>}
      </div>

      {scopeSwitch}

      <div>
        {!isHami && (
          <p className="mb-1.5 text-xs font-medium text-gray-600 dark:text-gray-300">
            {followGlobal ? t('harness.mcp.hammocTools.presetLabel') : t('harness.mcp.hammocTools.presetLabelGlobal')}
          </p>
        )}
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('harness.mcp.hammocTools.presetLabel')}>
          {presetOptions.map((o) => (
            <button
              key={o.key}
              type="button"
              role="radio"
              aria-checked={o.selected}
              disabled={disabled}
              onClick={o.onPick}
              data-testid={`hammoc-tools-preset-${o.key}`}
              className={`${pill(o.selected)} max-w-full break-words`}
            >
              {o.label}
            </button>
          ))}
        </div>
        {isHami && <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-400">{t('harness.mcp.hammocTools.hamiNote')}</p>}
      </div>

      {isHami && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          data-testid="hammoc-tools-expand"
          className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-cyan-700 hover:text-cyan-900 dark:text-cyan-300 dark:hover:text-cyan-100"
        >
          {expanded ? <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" /> : <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />}
          {t('harness.mcp.hammocTools.expand')}
        </button>
      )}

      {expanded && (
        <div className={`flex flex-col gap-3 ${isHami ? 'mt-2' : ''}`}>
          {HAMMOC_TOOL_BUNDLE_GROUPS.map((group) => (
            <fieldset key={group} className="min-w-0">
              <legend className="mb-1 text-xs font-medium text-gray-600 dark:text-gray-300">
                {t(`harness.mcp.hammocTools.group.${group}`)}
              </legend>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {HAMMOC_TOOL_BUNDLES.filter((b) => b.group === group).map((b) => {
                  const count = catalog?.bundles[b.id]?.toolCount;
                  return (
                    <label key={b.id} className="flex items-start gap-2 min-w-0 rounded-md px-2 py-1.5 hover:bg-gray-50 dark:hover:bg-surface-subtle cursor-pointer">
                      <input
                        type="checkbox"
                        checked={on.has(b.id)}
                        disabled={disabled}
                        onChange={() => toggleBundle(b.id)}
                        data-testid={`hammoc-tools-bundle-${b.id}`}
                        className="mt-0.5 h-4 w-4 shrink-0 rounded border-gray-300 dark:border-surface-line-strong text-cyan-600 focus:ring-cyan-500"
                      />
                      <span className="min-w-0">
                        <span className="block text-sm text-gray-900 dark:text-gray-100 break-words">
                          {t(`harness.mcp.hammocTools.bundle.${b.id}`)}
                          {count !== undefined && (
                            <span className="ml-1.5 text-xs text-gray-500 dark:text-gray-400 tabular-nums">
                              {t('harness.mcp.hammocTools.toolCount', { count })}
                            </span>
                          )}
                        </span>
                        <span className="mt-0.5 flex flex-wrap gap-1">
                          {b.tags.map((tag) => (
                            <span key={tag} className="inline-flex rounded bg-gray-100 dark:bg-gray-800 px-1 py-px text-[10px] text-gray-600 dark:text-gray-300">
                              {t(`harness.mcp.hammocTools.tag.${tag}`)}
                            </span>
                          ))}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          ))}

          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              role="switch"
              checked={resolved.allowIrreversible}
              disabled={disabled}
              onChange={(e) => commit(on, e.target.checked)}
              data-testid="hammoc-tools-irreversible"
              className="mt-0.5 h-4 w-4 shrink-0 rounded border-gray-300 dark:border-surface-line-strong text-cyan-600 focus:ring-cyan-500"
            />
            <span className="min-w-0">
              <span className="block text-sm font-medium text-gray-900 dark:text-white">{t('harness.mcp.hammocTools.irreversible.label')}</span>
              <span className="block mt-0.5 text-xs text-gray-500 dark:text-gray-400 break-words">{t('harness.mcp.hammocTools.irreversible.description')}</span>
            </span>
          </label>
        </div>
      )}

      {enabledCount !== undefined && catalog && (
        <p className={`text-xs text-gray-600 dark:text-gray-300 tabular-nums ${isHami ? 'mt-2' : ''}`} data-testid="hammoc-tools-count">
          {t('harness.mcp.hammocTools.enabledCount', { on: enabledCount, total: catalog.totalTools })}
        </p>
      )}

      {!isHami && <p className="text-xs text-gray-500 dark:text-gray-400 break-words">{t('harness.mcp.hammocTools.applyNote')}</p>}
    </section>
  );
}

/**
 * The workbench card with its data: the project's settings (value, catalog) and the global
 * default from the preferences store. This project → project settings PATCH; global default →
 * the preferences store (synced like every other preference). Another device's change arrives
 * through `project:settings-changed` / `preferences:changed`.
 */
export function WorkbenchHammocToolsCard({ projectSlug }: { projectSlug: string }) {
  const { t } = useTranslation('settings');
  const [settings, setSettings] = useState<ProjectSettingsApiResponse | null>(null);
  const [scope, setScope] = useState<'project' | 'global'>('project');
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const globalValue = usePreferencesStore((s) => s.preferences.hammocToolsDefault);
  const updatePreferences = usePreferencesStore((s) => s.updatePreferences);

  useEffect(() => {
    let cancelled = false;
    // A broadcast is a save that happened after this read was sent: once one landed,
    // the read's answer is older and must not put the previous selection back — the
    // next bundle toggle would save that whole stale set (SR-D v2 #12).
    let broadcastSeen = false;
    setSettings(null);
    projectsApi.getSettings(projectSlug).then((s) => { if (!cancelled && !broadcastSeen) setSettings(s); }).catch(() => undefined);
    const socket = getSocket();
    const handler = (data: { projectSlug: string; settings: ProjectSettingsApiResponse }) => {
      if (data.projectSlug !== projectSlug) return;
      broadcastSeen = true;
      setSettings(data.settings);
    };
    socket.on('project:settings-changed', handler);
    return () => {
      cancelled = true;
      socket.off('project:settings-changed', handler);
    };
  }, [projectSlug]);

  const externalChange = useProjectSettingsExternalChange(
    projectSlug,
    settings,
    (next) => setSettings(next),
    HAMMOC_TOOLS_PROTECTED_KEYS,
  );

  const saveProject = async (next: HammocToolSelection | null) => {
    if (!settings) return;
    const previous = settings;
    const optimistic = { ...settings };
    if (next) optimistic.hammocToolsOverride = next;
    else delete optimistic.hammocToolsOverride;
    setSettings(optimistic);
    setError(false);
    setSaving(true);
    try {
      setSettings(await projectsApi.updateSettings(projectSlug, { hammocToolsOverride: next }));
    } catch {
      setSettings(previous);
      setError(true);
    } finally {
      setSaving(false);
    }
  };

  const scopeSwitch = (
    <div role="tablist" aria-label={t('harness.mcp.hammocTools.scope.label')} className="inline-flex self-start rounded-lg border border-gray-200 dark:border-gray-700 p-0.5">
      {(['project', 'global'] as const).map((s) => (
        <button
          key={s}
          type="button"
          role="tab"
          aria-selected={scope === s}
          onClick={() => setScope(s)}
          data-testid={`hammoc-tools-scope-${s}`}
          className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
            scope === s ? 'bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900' : 'text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white'
          }`}
        >
          {t(`harness.mcp.hammocTools.scope.${s}`)}
        </button>
      ))}
    </div>
  );

  return (
    <div className="flex flex-col gap-1.5">
      {settings?.guardedRecordUnreadable && <GuardedRecordUnreadableNotice testId="hammoc-tools-guarded-unreadable" heldByMove={settings.guardedRecordHeldByMove === true} />}
      {settings && externalChange.pendingKeys.length > 0 && (
        <ExternalChangeNotice
          lines={settingsExternalChangeLines(settings.externalChanges, HAMMOC_TOOLS_PROTECTED_KEYS, t)}
          busy={externalChange.busy}
          onAccept={() => void externalChange.accept()}
          onDiscard={() => void externalChange.discard()}
          testId="hammoc-tools-external-change"
        />
      )}
      <HammocToolsCard
        variant="workbench"
        value={scope === 'project' ? settings?.hammocToolsOverride : globalValue}
        followGlobal={scope === 'project' ? { current: globalValue } : undefined}
        catalog={settings?.hammocToolCatalog}
        disabled={!settings || saving}
        scopeSwitch={scopeSwitch}
        onChange={(next) => {
          if (scope === 'project') void saveProject(next);
          else if (next) updatePreferences({ hammocToolsDefault: next });
        }}
      />
      {error && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400" data-testid="hammoc-tools-save-error">
          {t('harness.mcp.hammocTools.saveError')}
        </p>
      )}
    </div>
  );
}

/** Story 61.2 (AC 12): where the plugin panel's `hammoc` card points for the tools themselves. */
export function HammocToolsPluginNotice({ projectSlug }: { projectSlug: string }) {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();
  return (
    <p className="text-xs text-gray-600 dark:text-gray-300 break-words" data-testid="hammoc-plugin-tools-notice">
      {t('harness.plugin.hammocToolsNotice')}{' '}
      <button
        type="button"
        onClick={() => navigate(`/project/${projectSlug}/settings?section=mcps`)}
        className="underline text-cyan-700 hover:text-cyan-900 dark:text-cyan-300 dark:hover:text-cyan-100"
      >
        {t('harness.plugin.hammocToolsLink')}
      </button>
    </p>
  );
}
