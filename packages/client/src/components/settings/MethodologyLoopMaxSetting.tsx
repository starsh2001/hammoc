/**
 * MethodologyLoopMaxSetting — the dashboard loop iteration cap field, shown
 * under Project Settings › "BMad 설정" / "GroveSpec 설정".
 *
 * Edits nothing inside the methodology's own files: the value lives in the
 * project's Hammoc settings (`.hammoc/settings.json`, one key per methodology)
 * and only sets the `@loop max=` of that methodology's loop card — every
 * runner on the card uses it. Unset = DEFAULT_METHODOLOGY_LOOP_MAX.
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import {
  DEFAULT_METHODOLOGY_LOOP_MAX,
  METHODOLOGY_LOOP_MAX_RANGE,
  type MethodologyLoopMaxKey,
} from '@hammoc/shared';
import { projectsApi } from '../../services/api/projects';
import { useMethodologyLoopMax } from '../../hooks/useMethodologyLoopMax';

function parseLoopMax(raw: string): number | null {
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return n >= METHODOLOGY_LOOP_MAX_RANGE.min && n <= METHODOLOGY_LOOP_MAX_RANGE.max ? n : null;
}

export function MethodologyLoopMaxSetting({
  projectSlug,
  settingKey,
}: {
  projectSlug: string;
  settingKey: MethodologyLoopMaxKey;
}) {
  const { t } = useTranslation('settings');
  const { loopMax, isOverride, apply } = useMethodologyLoopMax(projectSlug, settingKey);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  // Follow the stored value (first load, another device's change, a save).
  useEffect(() => {
    if (loopMax !== undefined) setDraft(String(loopMax));
  }, [loopMax]);

  const parsed = parseLoopMax(draft);
  const invalid = draft.trim() !== '' && parsed === null;
  const dirty = parsed !== null && parsed !== loopMax;

  const save = async (value: number | null) => {
    setSaving(true);
    try {
      apply(await projectsApi.updateSettings(projectSlug, { [settingKey]: value }));
      toast.success(t('toast.settingSaved'));
    } catch {
      toast.error(t('toast.settingSavedFailed'));
    } finally {
      setSaving(false);
    }
  };

  if (loopMax === undefined) {
    return (
      <div className="flex items-center gap-2 text-gray-500 dark:text-gray-300">
        <Loader2 className="w-4 h-4 animate-spin" />
        <span className="text-sm">{t('project.loading')}</span>
      </div>
    );
  }

  return (
    <div className="space-y-8">
      <div>
        <label
          htmlFor="methodology-loop-max"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-1"
        >
          {t('harness.loopMax.label')}
          {isOverride && (
            <span className="ml-2 text-xs text-blue-600 dark:text-blue-400 font-normal">
              {t('project.projectOverride')}
            </span>
          )}
        </label>
        <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">
          {t('harness.loopMax.description', { default: DEFAULT_METHODOLOGY_LOOP_MAX })}
        </p>
        <form
          className="flex items-center gap-2 flex-wrap"
          onSubmit={(e) => {
            e.preventDefault();
            if (dirty && parsed !== null) void save(parsed);
          }}
        >
          <input
            id="methodology-loop-max"
            type="number"
            inputMode="numeric"
            min={METHODOLOGY_LOOP_MAX_RANGE.min}
            max={METHODOLOGY_LOOP_MAX_RANGE.max}
            step={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={saving}
            aria-invalid={invalid}
            data-testid="loop-max-input"
            className="w-28 px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                       bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                       focus:outline-none focus:ring-2 focus:ring-blue-500
                       disabled:opacity-50 disabled:cursor-not-allowed"
          />
          <button
            type="submit"
            disabled={saving || !dirty}
            data-testid="loop-max-save"
            className="px-3 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {t('harness.loopMax.save')}
          </button>
          {isOverride && (
            <button
              type="button"
              onClick={() => void save(null)}
              disabled={saving}
              data-testid="loop-max-reset"
              className="px-3 py-2 text-sm rounded-lg text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-50"
            >
              {t('harness.loopMax.reset', { default: DEFAULT_METHODOLOGY_LOOP_MAX })}
            </button>
          )}
        </form>
        {invalid && (
          <p className="mt-1 text-xs text-red-600 dark:text-red-400" data-testid="loop-max-error">
            {t('harness.loopMax.invalid', METHODOLOGY_LOOP_MAX_RANGE)}
          </p>
        )}
      </div>
    </div>
  );
}
