/**
 * ExternalChangeNotice — Story 62.2 (Epic 62 decision 3): "changed outside Hammoc — apply /
 * discard", shown on the screen that displays a protected value.
 *
 * A value that can widen what a project's conversations may do (permission mode, Codex
 * approval × sandbox, engine fallback, the Hammoc tool bundles, the remembered permission of
 * a conversation, the context-builder manifest) is not used when its file is edited outside Hammoc. Until a
 * person answers here, the last accepted value stays in use. Apply = the file's value becomes
 * the setting; Discard = the file goes back to the setting. Presentational only — the caller
 * owns the request and refreshes its view from the answer.
 */

import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2 } from 'lucide-react';
import {
  HAMMOC_TOOL_BUNDLES,
  isHammocToolSelection,
  type ProjectSettingsExternalChanges,
  type ProtectedProjectSettingsKey,
} from '@hammoc/shared';

/** Permission modes the settings screens name (`global.permissionModeLabel.*`). */
const PERMISSION_MODE_LABEL_KEYS: Record<string, string> = {
  plan: 'global.permissionModeLabel.plan',
  default: 'global.permissionModeLabel.default',
  acceptEdits: 'global.permissionModeLabel.acceptEdits',
  auto: 'global.permissionModeLabel.auto',
  bypassPermissions: 'global.permissionModeLabel.bypass',
};

/**
 * A waiting value, ready to show: removed / on-off / JSON, and a token — a permission mode
 * by the same name the settings screens give it (`kind: 'permissionMode'`), anything else
 * (Codex policies, as their selects show them) as is.
 */
export function formatExternalValue(
  value: unknown,
  t: (key: string) => string,
  kind?: 'permissionMode',
): string {
  if (value === null || value === undefined) return t('externalChange.removed');
  if (typeof value === 'boolean') return t(value ? 'externalChange.on' : 'externalChange.off');
  if (typeof value === 'string' && kind === 'permissionMode' && PERMISSION_MODE_LABEL_KEYS[value]) {
    return t(PERMISSION_MODE_LABEL_KEYS[value]);
  }
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  return JSON.stringify(value);
}

/**
 * Story 61.2 (AC 14): a waiting tool-bundle value by the names the Hammoc tools card gives
 * it — the preset, or for custom its bundles and the "hard to undo" switch. A value of no
 * known shape (it is not used either way) shows as JSON.
 */
export function formatHammocToolsValue(value: unknown, t: (key: string) => string): string {
  if (value === null || value === undefined) return t('externalChange.removed');
  if (!isHammocToolSelection(value)) return JSON.stringify(value);
  const preset = t(`harness.mcp.hammocTools.preset.${value.preset}`);
  if (value.preset !== 'custom') return preset;
  const parts = [preset];
  const bundles = HAMMOC_TOOL_BUNDLES.filter((b) => value.bundles.includes(b.id)).map((b) => t(`harness.mcp.hammocTools.bundle.${b.id}`));
  if (bundles.length > 0) parts.push(bundles.join(', '));
  if (value.allowIrreversible) parts.push(t('harness.mcp.hammocTools.irreversible.label'));
  return parts.join(' · ');
}

/** One line per waiting protected settings field, in `keys` order. */
export function settingsExternalChangeLines(
  changes: ProjectSettingsExternalChanges | undefined,
  keys: readonly ProtectedProjectSettingsKey[],
  t: (key: string) => string,
): ExternalChangeLine[] {
  return keys
    .filter((k) => changes?.[k] !== undefined)
    .map((k) => ({
      label: t(`externalChange.field.${k}`),
      value: k === 'hammocToolsOverride'
        ? formatHammocToolsValue(changes?.[k]?.value, t)
        : formatExternalValue(changes?.[k]?.value, t, k === 'permissionModeOverride' ? 'permissionMode' : undefined),
    }));
}

export interface ExternalChangeLine {
  /** What the value is (already translated). */
  label: string;
  /** The value found in the file, ready to show. */
  value: string;
}

interface ExternalChangeNoticeProps {
  lines: ExternalChangeLine[];
  busy?: boolean;
  onAccept: () => void;
  onDiscard: () => void;
  testId: string;
  /** Override the default description (e.g. the manifest, which has no per-field lines). */
  description?: string;
}

export function ExternalChangeNotice({ lines, busy, onAccept, onDiscard, testId, description }: ExternalChangeNoticeProps) {
  const { t } = useTranslation('settings');
  return (
    <div
      role="status"
      className="rounded-lg border border-amber-400 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-100"
      data-testid={testId}
    >
      <div className="flex items-start gap-2">
        <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{t('externalChange.title')}</p>
          <p className="mt-0.5">{description ?? t('externalChange.description')}</p>
          {lines.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {lines.map((line) => (
                <li key={line.label} className="break-words">
                  <span>{line.label}: </span>
                  <code className="break-all rounded bg-amber-100 px-1 dark:bg-amber-950/60">{line.value}</code>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="mt-2 flex flex-wrap justify-end gap-2">
        {busy && <Loader2 size={14} className="self-center animate-spin" aria-hidden="true" />}
        <button
          type="button"
          onClick={onDiscard}
          disabled={busy}
          className="rounded border border-amber-500 px-2 py-1 text-amber-900 hover:bg-amber-100 disabled:opacity-50 dark:text-amber-100 dark:hover:bg-amber-900/50"
          data-testid={`${testId}-discard`}
        >
          {t('externalChange.discard')}
        </button>
        <button
          type="button"
          onClick={onAccept}
          disabled={busy}
          className="rounded bg-amber-600 px-2 py-1 text-white hover:bg-amber-500 disabled:opacity-50"
          data-testid={`${testId}-accept`}
        >
          {t('externalChange.accept')}
        </button>
      </div>
    </div>
  );
}

/**
 * RU-09.1.1 v2 #7: the record of the accepted values (`~/.hammoc/guarded`) cannot be read or is
 * broken. Nothing can be accepted or discarded meanwhile, so there are no buttons — the
 * project runs on the narrower values until the record is restored.
 *
 * `heldByMove` (RU-09.1.1 v2 #71): the record is not used because an unfinished move of the
 * project holds it — its way back is undoing or settling that move, not a backup restore.
 */
export function GuardedRecordUnreadableNotice({ testId, description, heldByMove = false }: { testId: string; description?: string; heldByMove?: boolean }) {
  const { t } = useTranslation('settings');
  const key = heldByMove ? 'externalChange.recordHeldByMove' : 'externalChange.recordUnreadable';
  return (
    <div
      role="status"
      className="rounded-lg border border-amber-400 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-100"
      data-testid={testId}
    >
      <div className="flex items-start gap-2">
        <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{t(`${key}.title`)}</p>
          <p className="mt-0.5 break-words">{description ?? t(`${key}.description`)}</p>
        </div>
      </div>
    </div>
  );
}
