/**
 * Story 31.1: glob key widget (1 key: prd.epicFilePattern). Text input + a
 * live match preview (AC2.d): on change, 500ms-debounced, it lists the PRD
 * shard folder (`prd.prdShardedLocation`, one level — where the dashboard,
 * the story catalog and the bmad-auto runtime look) and counts the files the
 * shared epic-file rule selects, with up to 5 sample paths. The count is the
 * number of epic files those readers take from the pattern (RU-11.2 v2
 * verify27 — it used to search the whole project with its own glob rule). A
 * pattern without `{n}`, or no readable shard folder, shows why there is no
 * count instead. The save itself routes through the store's 300ms debounce
 * like the other scalar widgets.
 */

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { epicFilePatternToRegExp } from '@hammoc/shared';
import {
  useBmadCoreConfigStore,
  getAtPath,
  textAtPath,
  type BmadKeyDef,
} from '../../../../stores/bmadCoreConfigStore';
import { fileSystemApi } from '../../../../services/api/fileSystem';

const PREVIEW_DEBOUNCE_MS = 500;

type GlobPreview =
  | { kind: 'count'; count: number; samples: string[] }
  | { kind: 'noNumber' }
  | { kind: 'noShardFolder' };

export function BmadGlobWidget({ keyDef, projectSlug }: { keyDef: BmadKeyDef; projectSlug: string }) {
  const { t } = useTranslation('settings');
  const value = useBmadCoreConfigStore((s) => textAtPath(s.knownKeys, keyDef.path));
  const sharded = useBmadCoreConfigStore((s) => getAtPath(s.knownKeys, ['prd', 'prdSharded']) === true);
  const shardLocation = useBmadCoreConfigStore((s) => textAtPath(s.knownKeys, ['prd', 'prdShardedLocation']));
  const patchKey = useBmadCoreConfigStore((s) => s.patchKey);
  const [draft, setDraft] = useState<string>(value);
  const [preview, setPreview] = useState<GlobPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!draft.trim()) {
      setPreview(null);
      setLoading(false);
      return;
    }
    // The readers use the saved value as written, so the preview tests the draft untrimmed.
    const re = epicFilePatternToRegExp(draft);
    if (!re) {
      setPreview({ kind: 'noNumber' });
      setLoading(false);
      return;
    }
    const folder = shardLocation.trim();
    if (!sharded || !folder) {
      setPreview({ kind: 'noShardFolder' });
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    debounceRef.current = setTimeout(async () => {
      try {
        const res = await fileSystemApi.listDirectory(projectSlug, folder);
        if (cancelled) return;
        const matches = res.entries.filter((e) => e.type === 'file' && re.test(e.name));
        const base = folder.replace(/[\\/]+$/, '');
        setPreview({
          kind: 'count',
          count: matches.length,
          samples: matches.slice(0, 5).map((m) => `${base}/${m.name}`),
        });
      } catch {
        if (!cancelled) setPreview({ kind: 'noShardFolder' });
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [draft, projectSlug, sharded, shardLocation]);

  return (
    <div className="py-1.5" data-testid={`bmad-key-${keyDef.id}`}>
      <label className="block text-sm font-medium text-gray-800 dark:text-gray-200">
        {t(`harness.bmad.keys.${keyDef.id}.label`)}
      </label>
      <p className="mt-0.5 mb-1 text-xs text-gray-500 dark:text-gray-400">
        {t(`harness.bmad.keys.${keyDef.id}.description`)}
      </p>
      <input
        type="text"
        className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-2 py-1 text-sm text-gray-900 dark:text-gray-100 focus:border-blue-500 focus:outline-none"
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          patchKey(keyDef.path, e.target.value);
        }}
        data-testid={`bmad-input-${keyDef.id}`}
      />
      <div className="mt-1 text-xs text-gray-500 dark:text-gray-400" data-testid="bmad-glob-preview">
        {loading ? (
          <span className="flex items-center gap-1">
            <Loader2 size={12} className="animate-spin" />
            {t('harness.bmad.widgets.glob.matching')}
          </span>
        ) : preview?.kind === 'count' ? (
          <>
            <span>{t('harness.bmad.widgets.glob.matchPreview', { count: preview.count })}</span>
            {preview.samples.length > 0 && (
              <span className="ml-1 text-gray-500 dark:text-gray-400">— {preview.samples.join(', ')}</span>
            )}
          </>
        ) : preview?.kind === 'noNumber' ? (
          <span>{t('harness.bmad.widgets.glob.noNumber')}</span>
        ) : preview?.kind === 'noShardFolder' ? (
          <span>{t('harness.bmad.widgets.glob.noShardFolder')}</span>
        ) : null}
      </div>
    </div>
  );
}
