/**
 * Transcript retention — how long Claude Code keeps chat transcripts
 * (`cleanupPeriodDays` in ~/.claude/settings.json, engine default 30 days).
 *
 * When an engine starts, transcripts unused for longer are deleted, and
 * Hammoc's session list reads those transcripts — so this is how long session
 * history lives. Shortening it deletes history at the next engine start, so a
 * shorter value asks once more before it is saved. Codex keeps its sessions;
 * there is no counterpart to set.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import {
  CLAUDE_TRANSCRIPT_RETENTION_DEFAULT_DAYS as DEFAULT_DAYS,
  CLAUDE_TRANSCRIPT_RETENTION_RANGE as RANGE,
  type HarnessTranscriptRetentionResponse,
} from '@hammoc/shared';
import { ApiError } from '../../../services/api/client';
import { EngineSkippedNotice } from './EngineSkippedNotice';
import {
  getTranscriptRetention,
  updateTranscriptRetention,
} from '../../../services/api/harnessTranscriptRetentionApi';

interface Props {
  projectSlug: string;
}

const PRESETS = [
  { days: 30, key: 'default' },
  { days: 365, key: 'year' },
  { days: 3650, key: 'decade' },
] as const;

const OVERRIDE_PATH = {
  local: '.claude/settings.local.json',
  project: '.claude/settings.json',
} as const;

const WARN_CLASS =
  'rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-sm text-amber-900 dark:text-amber-100';
const BUTTON_CLASS =
  'px-3 py-2 text-sm rounded-lg text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-50';

function parseDays(raw: string): number | null {
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return n >= RANGE.min && n <= RANGE.max ? n : null;
}

export function TranscriptRetentionPanel({ projectSlug }: Props) {
  const { t } = useTranslation('settings');
  const [data, setData] = useState<HarnessTranscriptRetentionResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  /** A shorter value waiting for the "this deletes history" confirmation (null = clear the setting). */
  const [pendingShrink, setPendingShrink] = useState<number | null | undefined>(undefined);

  const load = useCallback(async () => {
    try {
      const res = await getTranscriptRetention(projectSlug);
      setData(res);
      setDraft(String(res.userDays ?? DEFAULT_DAYS));
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [projectSlug]);

  useEffect(() => {
    void load();
  }, [load]);

  const effective = data?.userDays ?? DEFAULT_DAYS;
  const parsed = parseDays(draft);
  const invalid = draft.trim() !== '' && parsed === null;
  const dirty = parsed !== null && parsed !== effective;

  const save = async (days: number | null) => {
    if (!data) return;
    setPendingShrink(undefined);
    setSaving(true);
    setStale(false);
    try {
      await updateTranscriptRetention({ days, expectedMtime: data.mtime, expectedVersion: data.version }, projectSlug);
      toast.success(t('toast.settingSaved'));
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
        setStale(true);
        await load();
      } else {
        toast.error(err instanceof Error && err.message ? err.message : t('toast.settingSavedFailed'));
      }
    } finally {
      setSaving(false);
    }
  };

  /** Shortening deletes history at the next engine start — confirm it first. */
  const request = (days: number | null) => {
    if ((days ?? DEFAULT_DAYS) < effective) setPendingShrink(days);
    else void save(days);
  };

  if (loadError) {
    return (
      <div className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-sm text-red-900 dark:text-red-100">
        {t('harness.transcripts.loadFailed', { message: loadError })}
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex items-center gap-2 text-gray-500 dark:text-gray-300">
        <Loader2 className="w-4 h-4 animate-spin" />
        <span className="text-sm">{t('project.loading')}</span>
      </div>
    );
  }

  const busy = saving || data.userFileInvalid;
  // A user file the engine skips (comments / trailing commas) has its own notice with the rewrite (RU-10.1.2 v2 #18).
  const userFileSkipped = data.engineSkipped?.some((f) => f.target === 'user-settings') ?? false;

  return (
    <div className="flex flex-col gap-3 min-w-0" data-testid="transcript-retention-panel">
      <div>
        <label htmlFor="transcript-retention-days" className="block text-sm font-medium text-gray-900 dark:text-white mb-1">
          {t('harness.transcripts.label')}
        </label>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {t('harness.transcripts.description', { default: DEFAULT_DAYS })}
        </p>
      </div>

      <EngineSkippedNotice files={data.engineSkipped} onNormalized={() => load()} />
      {data.userFileInvalid && !userFileSkipped && (
        <div role="status" className={WARN_CLASS} data-testid="transcript-retention-invalid-file">
          {t('harness.transcripts.invalidFile')}
        </div>
      )}
      {stale && (
        <div role="status" className={WARN_CLASS} data-testid="transcript-retention-stale">
          {t('harness.transcripts.staleWrite')}
        </div>
      )}

      <p className="text-sm text-gray-700 dark:text-gray-300" data-testid="transcript-retention-current">
        {data.userDays !== undefined
          ? t('harness.transcripts.current', { days: data.userDays })
          : t('harness.transcripts.currentDefault', { default: DEFAULT_DAYS })}
      </p>

      <form
        className="flex items-center gap-2 flex-wrap"
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty && parsed !== null) request(parsed);
        }}
      >
        <input
          id="transcript-retention-days"
          type="number"
          inputMode="numeric"
          min={RANGE.min}
          max={RANGE.max}
          step={1}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          disabled={busy}
          aria-invalid={invalid}
          data-testid="transcript-retention-input"
          className="w-28 px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500
                     disabled:opacity-50 disabled:cursor-not-allowed"
        />
        <span className="text-sm text-gray-700 dark:text-gray-300">{t('harness.transcripts.unit')}</span>
        <button
          type="submit"
          disabled={busy || !dirty}
          data-testid="transcript-retention-save"
          className="px-3 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {t('harness.transcripts.save')}
        </button>
        {data.userDays !== undefined && (
          <button
            type="button"
            onClick={() => request(null)}
            disabled={busy}
            data-testid="transcript-retention-reset"
            className={BUTTON_CLASS}
          >
            {t('harness.transcripts.reset', { default: DEFAULT_DAYS })}
          </button>
        )}
      </form>
      <div className="flex flex-wrap gap-1.5">
        {PRESETS.map((preset) => (
          <button
            key={preset.key}
            type="button"
            onClick={() => setDraft(String(preset.days))}
            disabled={busy}
            data-testid={`transcript-retention-preset-${preset.days}`}
            className="px-2.5 py-1 text-xs rounded-full border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-50"
          >
            {t(`harness.transcripts.preset.${preset.key}`)}
          </button>
        ))}
      </div>
      {invalid && (
        <p className="text-xs text-red-600 dark:text-red-400" data-testid="transcript-retention-error">
          {t('harness.transcripts.invalid', RANGE)}
        </p>
      )}

      {pendingShrink !== undefined && (
        <div role="alert" className={`${WARN_CLASS} flex flex-col gap-2`} data-testid="transcript-retention-shrink-confirm">
          <p>
            {t('harness.transcripts.shrinkConfirm', { from: effective, to: pendingShrink ?? DEFAULT_DAYS })}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void save(pendingShrink)}
              disabled={saving}
              data-testid="transcript-retention-shrink-ok"
              className="px-3 py-1.5 text-sm rounded-lg bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50"
            >
              {t('harness.transcripts.shrinkOk')}
            </button>
            <button
              type="button"
              onClick={() => setPendingShrink(undefined)}
              disabled={saving}
              className={BUTTON_CLASS}
            >
              {t('harness.transcripts.cancel')}
            </button>
          </div>
        </div>
      )}

      {data.overrides.map((o) => (
        <div key={o.target} role="status" className={WARN_CLASS} data-testid={`transcript-retention-override-${o.target}`}>
          {t('harness.transcripts.override', { file: OVERRIDE_PATH[o.target], days: o.days })}
        </div>
      ))}

      <ul className="list-disc pl-5 space-y-1 text-xs text-gray-500 dark:text-gray-400">
        <li>{t('harness.transcripts.note.scope')}</li>
        <li>{t('harness.transcripts.note.timing')}</li>
        <li>{t('harness.transcripts.note.codex')}</li>
      </ul>
    </div>
  );
}
