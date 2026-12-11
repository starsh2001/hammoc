/**
 * Story 28.2: Skill editor modal.
 *
 * Combines: a frontmatter form (name / description / version), a CodeMirror
 * markdown body editor with a preview toggle, a "Raw edit" toggle that opens
 * the entire SKILL.md in a single editor instance, and a bundle resource
 * tree (references / examples / scripts / assets) where text files open in
 * inline CodeMirror editors.
 *
 * Save behavior is debounce-driven (300ms) — the editor owns its draft state
 * locally, calls the harness skill API directly, and only refreshes the store
 * (`useHarnessSkillStore.load`) after the response lands so the panel sees
 * the new mtime.
 */

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import { Loader2, Maximize2, X, Eye, Pencil } from 'lucide-react';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { oneDark } from '@codemirror/theme-one-dark';
import type {
  HarnessSkillBundleEntry,
  HarnessSkillCard,
  HarnessSkillReadResponse,
  HarnessSkillSource,
  HarnessSkillSourceScope,
} from '@hammoc/shared';
import { useTheme } from '../../../hooks/useTheme';
import { ApiError } from '../../../services/api/client';
import {
  readBundleFile,
  readSkill,
  updateSkill,
  writeBundleFile,
} from '../../../services/api/harnessSkillsApi';
import { useHarnessSkillStore } from '../../../stores/harnessSkillStore';
import { useTextExpansionStore } from '../../../stores/textExpansionStore';
import { MarkdownRenderer } from '../../MarkdownRenderer';
import { loadMarkdownLanguage } from '../../../utils/languageExtension';

const LazyCodeMirror = lazy(() => import('@uiw/react-codemirror'));

interface Props {
  card: HarnessSkillCard;
  projectSlug: string;
  onClose(): void;
}

type EditorMode = 'form' | 'raw';

interface SaveState {
  isSaving: boolean;
  staleBanner: boolean;
}

/** The file generation a write must name — mtime + content version (RU-15.1 v2 #3). */
interface Generation {
  mtime: string;
  version?: string;
}

interface SkillForm {
  name: string;
  description: string;
  version: string;
  body: string;
}

/**
 * A waiting save carries the source (and bundle file) it was typed for, and the epoch of
 * the drafts it was typed on — a STALE reload replaces those drafts with the file on disk.
 */
type SkillSave =
  | { kind: 'form'; source: HarnessSkillSource; epoch: number; form: SkillForm }
  | { kind: 'raw'; source: HarnessSkillSource; epoch: number; raw: string }
  | { kind: 'bundle'; source: HarnessSkillSource; epoch: number; key: string; relativePath: string; content: string };

interface OpenBundleRef {
  key: string;
  relativePath: string;
  source: HarnessSkillSource;
}

const DEBOUNCE_MS = 300;

/** Bundle files of different sources share relative paths — their generations must not. */
function bundleKey(source: HarnessSkillSource, relativePath: string): string {
  return `${source.scope}\0${source.pluginKey ?? ''}\0${relativePath}`;
}

export function SkillEditor({ card, projectSlug, onClose }: Props) {
  const { t } = useTranslation('settings');
  // Escape closes it like × (RU-11.3 v2 #25).
  useOverlayEscape(true, onClose);
  const { resolvedTheme } = useTheme();
  const reload = useHarnessSkillStore((s) => s.load);

  // The user can pick any source from the dropdown; the active one starts
  // selected. Switching sources reloads the read response.
  const [selectedSource, setSelectedSource] = useState<HarnessSkillSource>(
    () => card.sources.find((s) => s.scope === card.activeScope) ?? card.sources[0],
  );
  const [data, setData] = useState<HarnessSkillReadResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<EditorMode>('form');
  const [showPreview, setShowPreview] = useState(false);
  const [save, setSave] = useState<SaveState>({ isSaving: false, staleBanner: false });
  const [markdownExt, setMarkdownExt] = useState<Extension | null>(null);

  const isReadOnly = selectedSource.scope === 'plugin';
  // The card's ⋮ menu builds its copy actions from the active source only (buildCopyActions in
  // SkillPanel), so the read-only band names Override-clone only when the picked plugin copy is
  // that source. A plugin copy hidden behind an override points at the writable source in the
  // picker; one hidden behind another plugin says which copy the menu clones (RU-11.1.1 v2 verify17 new-A′).
  const activeSource = card.sources.find((s) => s.scope === card.activeScope);
  let readOnlyHint: string | null = null;
  if (isReadOnly) {
    const pickedIsActive = !activeSource
      || (activeSource.scope === selectedSource.scope
        && (activeSource.pluginKey ?? '') === (selectedSource.pluginKey ?? ''));
    if (pickedIsActive) {
      readOnlyHint = t('harness.skill.editor.pluginReadOnly');
    } else if (activeSource.scope === 'plugin') {
      readOnlyHint = t('harness.skill.editor.pluginReadOnlyOtherPlugin', { plugin: activeSource.pluginKey ?? '' });
    } else {
      readOnlyHint = t('harness.skill.editor.pluginReadOnlyShadowed', { source: labelForScope(activeSource.scope, t) });
    }
  }

  // Local drafts — diverge from `data` between the user's edit and the
  // post-save reload.
  const [nameDraft, setNameDraft] = useState('');
  const [descDraft, setDescDraft] = useState('');
  const [versionDraft, setVersionDraft] = useState('');
  const [bodyDraft, setBodyDraft] = useState('');
  const [rawDraft, setRawDraft] = useState('');
  const [rawParseError, setRawParseError] = useState(false);

  // Bundle file panel state: which file is open and its content.
  const [openBundle, setOpenBundle] = useState<HarnessSkillBundleEntry | null>(null);
  const [bundleContent, setBundleContent] = useState<string>('');
  const [bundleLoading, setBundleLoading] = useState(false);
  const [bundleSaveState, setBundleSaveState] = useState<SaveState>({ isSaving: false, staleBanner: false });
  const [bundleIsBinary, setBundleIsBinary] = useState(false);

  // Saves are built from refs, not from the render that scheduled them, so the
  // expansion overlay's long-lived callback writes the latest drafts under the latest
  // generation (RU-11.1.1 v2 #4). Reads and writes run one at a time, each write naming
  // the generation the one before it left (#6); each bundle file keeps its own
  // generation and its own waiting save (#18 #19).
  const selectedSourceRef = useRef(selectedSource);
  selectedSourceRef.current = selectedSource;
  const formRef = useRef<SkillForm>({ name: '', description: '', version: '', body: '' });
  const generationRef = useRef<Generation>({ mtime: '' });
  const bundleGenRef = useRef(new Map<string, Generation>());
  const openBundleRef = useRef<OpenBundleRef | null>(null);
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const pendingRef = useRef<{ form?: SkillSave; raw?: SkillSave; bundles: Map<string, SkillSave> }>({
    bundles: new Map(),
  });
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** False while the last SKILL.md write was refused — a mode switch waits until that is resolved. */
  const lastWriteOkRef = useRef(true);
  // A STALE reload puts the file on disk on screen. A save typed before it was built on
  // the text that reload replaced; sent under the reloaded generation it would silently
  // undo the outside change the screen now shows, so it is dropped (RU-11.1.1 v2 verify
  // new-1). SKILL.md has one epoch, each bundle file its own.
  const skillMdEpochRef = useRef(0);
  const bundleEpochRef = useRef(new Map<string, number>());

  const enqueue = useCallback((run: () => Promise<void>): Promise<void> => {
    writeChainRef.current = writeChainRef.current.then(run).catch(() => {});
    return writeChainRef.current;
  }, []);

  const writeTarget = (source: HarnessSkillSource) => ({
    scope: source.scope as 'project' | 'user',
    projectSlug: source.projectSlug ?? projectSlug,
  });
  const readTarget = (source: HarnessSkillSource) => ({
    scope: source.scope,
    projectSlug: source.projectSlug ?? projectSlug,
    pluginKey: source.pluginKey,
  });

  /** Show `res` in both modes and take its generation. */
  const applyFresh = useCallback((res: HarnessSkillReadResponse) => {
    const form = {
      name: res.frontmatter.name,
      description: res.frontmatter.description,
      version: res.frontmatter.version ?? '',
      body: res.body,
    };
    formRef.current = form;
    generationRef.current = { mtime: res.skillMdMtime, version: res.skillMdVersion };
    setData(res);
    setNameDraft(form.name);
    setDescDraft(form.description);
    setVersionDraft(form.version);
    setBodyDraft(form.body);
    setRawDraft(res.raw);
  }, []);

  // Load the markdown extension lazily once.
  useEffect(() => {
    let alive = true;
    void loadMarkdownLanguage().then((ext) => {
      if (alive) setMarkdownExt(ext);
    });
    return () => { alive = false; };
  }, []);

  // Fetch SKILL.md whenever the user picks a different source. The read waits for the
  // writes queued for the source left behind, and an answer for a source the user has
  // since left is dropped (#18).
  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setError(null);
    setOpenBundle(null);
    openBundleRef.current = null;
    const source = selectedSource;
    void enqueue(async () => {
      try {
        const res = await readSkill(card.name, {
          scope: source.scope,
          projectSlug: source.projectSlug ?? projectSlug,
          pluginKey: source.pluginKey,
        });
        if (cancelled) return;
        applyFresh(res);
        setSave({ isSaving: false, staleBanner: false });
      } catch (err) {
        if (!cancelled) setError(err instanceof ApiError ? err.message : (err as Error).message);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [applyFresh, card.name, enqueue, projectSlug, selectedSource]);

  const saveBundleNow = async (p: Extract<SkillSave, { kind: 'bundle' }>): Promise<boolean> => {
    const isOpen = () => openBundleRef.current?.key === p.key;
    if (isOpen()) setBundleSaveState({ isSaving: true, staleBanner: false });
    try {
      const gen = bundleGenRef.current.get(p.key) ?? { mtime: '' };
      const res = await writeBundleFile(card.name, p.relativePath, writeTarget(p.source), {
        content: p.content,
        expectedMtime: gen.mtime,
        expectedVersion: gen.version,
      });
      // The answer updates only its own file (#18).
      bundleGenRef.current.set(p.key, { mtime: res.mtime, version: res.version });
      if (isOpen()) setBundleSaveState({ isSaving: false, staleBanner: false });
      return true;
    } catch (err) {
      if (isOpen()) setBundleSaveState((s) => ({ ...s, isSaving: false }));
      if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
        // Like SKILL.md: the latest contents are loaded, so later saves are not refused
        // forever (#7).
        const fresh = await readBundleFile(card.name, p.relativePath, readTarget(p.source)).catch(() => null);
        if (fresh) {
          bundleGenRef.current.set(p.key, { mtime: fresh.mtime, version: fresh.version });
          bundleEpochRef.current.set(p.key, (bundleEpochRef.current.get(p.key) ?? 0) + 1);
        }
        if (isOpen()) {
          if (fresh) setBundleContent(fresh.content ?? '');
          setBundleSaveState((s) => ({ ...s, staleBanner: true }));
        }
      } else {
        setError(err instanceof ApiError ? err.message : (err as Error).message);
      }
      return false;
    }
  };

  const saveNow = async (p: SkillSave): Promise<boolean> => {
    if (p.source.scope === 'plugin') return true;
    const epoch = p.kind === 'bundle' ? bundleEpochRef.current.get(p.key) ?? 0 : skillMdEpochRef.current;
    if (p.epoch !== epoch) return true;
    if (p.kind === 'bundle') return saveBundleNow(p);
    if (p.kind === 'form' && (!p.form.name.trim() || !p.form.description.trim())) return true;
    if (p.kind === 'raw') {
      // Local frontmatter sniff so we surface a parse error without a round-trip.
      const opener = /^---\r?\n/;
      const closer = /\n---\r?\n/;
      if (!(opener.test(p.raw) && closer.test(p.raw.replace(opener, '')))) {
        setRawParseError(true);
        lastWriteOkRef.current = false;
        return false;
      }
      setRawParseError(false);
    }
    setSave({ isSaving: true, staleBanner: false });
    try {
      const { mtime, version } = generationRef.current;
      const res = await updateSkill(
        card.name,
        writeTarget(p.source),
        p.kind === 'form'
          ? {
            frontmatter: { name: p.form.name, description: p.form.description, version: p.form.version },
            body: p.form.body,
            expectedMtime: mtime,
            expectedVersion: version,
          }
          : { raw: p.raw, expectedMtime: mtime, expectedVersion: version },
      );
      generationRef.current = { mtime: res.mtime, version: res.version };
      lastWriteOkRef.current = true;
      setSave({ isSaving: false, staleBanner: false });
      // Refresh the store so the panel sees the new mtime/labels.
      void reload(projectSlug);
      return true;
    } catch (err) {
      lastWriteOkRef.current = false;
      setSave((s) => ({ ...s, isSaving: false }));
      if (p.kind === 'raw' && err instanceof ApiError && err.code === 'HARNESS_PARSE_ERROR') {
        setRawParseError(true);
        return false;
      }
      if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
        // Pull fresh data so the editor matches disk — Raw as well as Form, as the
        // banner says; otherwise every later save names the refused generation (#7).
        const fresh = await readSkill(card.name, readTarget(p.source)).catch(() => null);
        if (fresh) {
          skillMdEpochRef.current += 1;
          applyFresh(fresh);
          setRawParseError(false);
          lastWriteOkRef.current = true;
        }
        setSave((s) => ({ ...s, staleBanner: true }));
      } else {
        setError(err instanceof ApiError ? err.message : (err as Error).message);
      }
      return false;
    }
  };
  const saveNowRef = useRef(saveNow);
  saveNowRef.current = saveNow;

  const cancelPendingSave = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    pendingRef.current = { bundles: new Map() };
  }, []);

  /** Send every waiting save now; resolves once all queued writes have landed. */
  const flushPendingSave = useCallback((): Promise<void> => {
    const { form, raw, bundles } = pendingRef.current;
    cancelPendingSave();
    const saves = [form, raw, ...bundles.values()].filter((p): p is SkillSave => p !== undefined);
    if (saves.length === 0) return writeChainRef.current;
    return enqueue(async () => {
      for (const p of saves) await saveNowRef.current(p);
    });
  }, [cancelPendingSave, enqueue]);

  const scheduleSave = useCallback((p: SkillSave) => {
    if (p.source.scope === 'plugin') return;
    const pending = pendingRef.current;
    if (p.kind === 'bundle') pending.bundles.set(p.key, p);
    else pending[p.kind] = p;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void flushPendingSave(), DEBOUNCE_MS);
  }, [flushPendingSave]);

  const editForm = useCallback((patch: Partial<SkillForm>) => {
    const next = { ...formRef.current, ...patch };
    formRef.current = next;
    if (patch.name !== undefined) setNameDraft(next.name);
    if (patch.description !== undefined) setDescDraft(next.description);
    if (patch.version !== undefined) setVersionDraft(next.version);
    if (patch.body !== undefined) setBodyDraft(next.body);
    scheduleSave({ kind: 'form', source: selectedSourceRef.current, epoch: skillMdEpochRef.current, form: next });
  }, [scheduleSave]);

  const editRaw = useCallback((next: string) => {
    setRawDraft(next);
    scheduleSave({ kind: 'raw', source: selectedSourceRef.current, epoch: skillMdEpochRef.current, raw: next });
  }, [scheduleSave]);

  const editBundle = useCallback((next: string) => {
    const open = openBundleRef.current;
    if (!open) return;
    setBundleContent(next);
    scheduleSave({
      kind: 'bundle',
      source: open.source,
      epoch: bundleEpochRef.current.get(open.key) ?? 0,
      key: open.key,
      relativePath: open.relativePath,
      content: next,
    });
  }, [scheduleSave]);

  // Closing the editor sends the edits still waiting out the debounce (#10).
  useEffect(() => () => void flushPendingSave(), [flushPendingSave]);

  // Close any expansion overlay opened from this editor when the modal
  // unmounts (e.g. close button or backdrop click).
  useEffect(() => {
    return () => {
      if (useTextExpansionStore.getState().isOpen) {
        useTextExpansionStore.getState().close();
      }
    };
  }, []);

  const expandBody = () => {
    useTextExpansionStore.getState().open({
      label: `${card.name} — ${t('harness.skill.editor.body.title', { defaultValue: 'Body' })}`,
      content: bodyDraft,
      isMarkdown: true,
      readOnly: isReadOnly,
      projectSlug: selectedSource.scope === 'project' ? projectSlug : null,
      basePath: selectedSource.absoluteRoot,
      onChange: (value) => editForm({ body: value }),
    });
  };

  const expandRaw = () => {
    useTextExpansionStore.getState().open({
      label: `${card.name} — ${t('harness.skill.editor.raw.title', { defaultValue: 'Raw' })}`,
      content: rawDraft,
      isMarkdown: true,
      readOnly: isReadOnly,
      projectSlug: selectedSource.scope === 'project' ? projectSlug : null,
      basePath: selectedSource.absoluteRoot,
      onChange: editRaw,
    });
  };

  const expandBundle = () => {
    if (!openBundle || bundleIsBinary) return;
    useTextExpansionStore.getState().open({
      label: `${card.name} — ${openBundle.relativePath}`,
      content: bundleContent,
      isMarkdown: openBundle.relativePath.toLowerCase().endsWith('.md'),
      readOnly: isReadOnly,
      projectSlug: selectedSource.scope === 'project' ? projectSlug : null,
      basePath: selectedSource.absoluteRoot,
      onChange: editBundle,
    });
  };

  // Form validation
  const nameInvalid = nameDraft.trim() === '';
  const descInvalid = descDraft.trim() === '';

  // Form and Raw show one SKILL.md: a switch first lands the waiting save, then shows
  // the file as the server reads it. The client no longer rebuilds Raw from the three
  // form fields (which dropped every other frontmatter key and wrote unquoted or
  // broken YAML) nor parses Raw line by line (which read block scalars as `|`) —
  // RU-11.1.1 v2 #2 #15 #16. A refused save keeps the current mode.
  const handleModeChange = async (next: EditorMode) => {
    if (mode === next) return;
    // A form the server would not save (required fields) is not left for Raw.
    if (mode === 'form' && (nameInvalid || descInvalid)) return;
    setIsLoading(true);
    await flushPendingSave();
    if (lastWriteOkRef.current) {
      const source = selectedSource;
      await enqueue(async () => {
        try {
          applyFresh(await readSkill(card.name, readTarget(source)));
          setMode(next);
        } catch (err) {
          setError(err instanceof ApiError ? err.message : (err as Error).message);
        }
      });
    }
    setIsLoading(false);
  };

  const handleSourceChange = (next: HarnessSkillSource) => {
    // Edits to the source being left are saved to it before the next one is read.
    void flushPendingSave();
    setSelectedSource(next);
  };

  // Bundle file open / save -----------------------------------------------
  const handleOpenBundle = (entry: HarnessSkillBundleEntry) => {
    const source = selectedSource;
    const key = bundleKey(source, entry.relativePath);
    openBundleRef.current = { key, relativePath: entry.relativePath, source };
    setOpenBundle(entry);
    setBundleContent('');
    setBundleSaveState({ isSaving: false, staleBanner: false });
    if (entry.isBinary) {
      setBundleIsBinary(true);
      setBundleLoading(false);
      return;
    }
    setBundleIsBinary(false);
    // No editor until this file's own contents arrive — typing into the previous
    // file's text would save it under this file's name.
    setBundleLoading(true);
    // The read follows the file's own waiting save, so it shows what that save wrote.
    void flushPendingSave();
    void enqueue(async () => {
      try {
        const res = await readBundleFile(card.name, entry.relativePath, readTarget(source));
        bundleGenRef.current.set(key, { mtime: res.mtime, version: res.version });
        // An answer for a file the user has since left is not shown (#18).
        if (openBundleRef.current?.key !== key) return;
        setBundleContent(res.content ?? '');
        setBundleLoading(false);
      } catch (err) {
        if (openBundleRef.current?.key === key) {
          setError(err instanceof ApiError ? err.message : (err as Error).message);
          setOpenBundle(null);
          openBundleRef.current = null;
        }
      }
    });
  };

  const codeMirrorTheme = resolvedTheme === 'dark' ? oneDark : 'light';

  const codeMirrorExtensions = useMemo<Extension[]>(() => {
    const exts: Extension[] = [EditorView.lineWrapping];
    if (markdownExt) exts.push(markdownExt);
    return exts;
  }, [markdownExt]);

  const modeToggleBlockedBy = rawParseError
    ? t('harness.skill.editor.rawParseError')
    : mode === 'form' && nameInvalid
      ? t('harness.skill.editor.required.name')
      : mode === 'form' && descInvalid
        ? t('harness.skill.editor.required.description')
        : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="skill-editor-title"
        className="bg-white dark:bg-surface-raised rounded-2xl shadow-2xl max-w-3xl w-full max-h-[85vh] flex flex-col mx-4 ring-1 ring-gray-200 dark:ring-gray-700"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-gray-100 dark:border-surface-line/50 flex-shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <h2 id="skill-editor-title" className="text-base font-semibold text-gray-900 dark:text-gray-100 truncate">
              {card.name}
            </h2>
            <select
              value={`${selectedSource.scope}#${selectedSource.pluginKey ?? ''}`}
              onChange={(e) => {
                const [scope, pluginKey] = e.target.value.split('#');
                const next = card.sources.find(
                  (s) => s.scope === scope && (s.pluginKey ?? '') === pluginKey,
                );
                if (next) handleSourceChange(next);
              }}
              className="min-w-0 text-xs px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-100"
            >
              {card.sources.map((src) => (
                <option key={`${src.scope}#${src.pluginKey ?? ''}`} value={`${src.scope}#${src.pluginKey ?? ''}`}>
                  {`${labelForScope(src.scope, t)}${src.pluginKey ? ` (${src.pluginKey})` : ''}`}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-2">
            <ModeToggle
              mode={mode}
              onChange={(next) => void handleModeChange(next)}
              blockedBy={modeToggleBlockedBy}
              t={t}
            />
            <button
              type="button"
              aria-label={t('harness.skill.editor.close', { defaultValue: 'Close' })}
              onClick={onClose}
              className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="overflow-y-auto flex-1 min-h-0 px-5 py-4 space-y-4">
          {/* The body editors only take CodeMirror's read-only flag and look editable, so say
              why keys do nothing and where to edit (RU-11.1.1 v2 verify16 new-D). */}
          {readOnlyHint && (
            <div role="alert" className="rounded-md border border-purple-300 bg-purple-50 dark:border-purple-700 dark:bg-purple-900/30 px-3 py-2 text-xs text-purple-900 dark:text-purple-100">
              {readOnlyHint}
            </div>
          )}
          {save.staleBanner && (
            <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
              {t('harness.skill.editor.staleBanner')}
            </div>
          )}
          {rawParseError && (
            <div role="alert" className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-xs text-red-800 dark:text-red-200">
              {t('harness.skill.editor.rawParseError')}
            </div>
          )}
          {error && (
            <div role="alert" className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-xs text-red-800 dark:text-red-200">
              {error}
            </div>
          )}
          {isLoading && (
            <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
              <Loader2 className="w-4 h-4 animate-spin" />
              {t('harness.skill.editor.loading', { defaultValue: 'Loading…' })}
            </div>
          )}

          {!isLoading && data && mode === 'form' && (
            <>
              {/* Frontmatter form */}
              <section className="space-y-3">
                <h3 className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">
                  {t('harness.skill.editor.frontmatter.title')}
                </h3>
                <div>
                  <label htmlFor="skill-fm-name" className="block text-xs text-gray-600 dark:text-gray-300 mb-1">
                    {t('harness.skill.editor.frontmatter.name')}
                  </label>
                  <input
                    id="skill-fm-name"
                    type="text"
                    value={nameDraft}
                    disabled={isReadOnly}
                    onChange={(e) => editForm({ name: e.target.value })}
                    aria-invalid={nameInvalid}
                    className={`w-full px-2 py-1 rounded border bg-white dark:bg-gray-900 text-sm text-gray-900 dark:text-gray-100 ${
                      nameInvalid ? 'border-red-400' : 'border-gray-300 dark:border-gray-600'
                    } disabled:opacity-60`}
                  />
                  {nameInvalid && (
                    <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                      {t('harness.skill.editor.required.name')}
                    </p>
                  )}
                </div>
                <div>
                  <label htmlFor="skill-fm-description" className="block text-xs text-gray-600 dark:text-gray-300 mb-1">
                    {t('harness.skill.editor.frontmatter.description')}
                  </label>
                  <textarea
                    id="skill-fm-description"
                    value={descDraft}
                    rows={3}
                    disabled={isReadOnly}
                    onChange={(e) => editForm({ description: e.target.value })}
                    aria-invalid={descInvalid}
                    className={`w-full px-2 py-1 rounded border bg-white dark:bg-gray-900 text-sm font-mono ${
                      descInvalid ? 'border-red-400' : 'border-gray-300 dark:border-gray-600'
                    } disabled:opacity-60`}
                  />
                  {descInvalid && (
                    <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                      {t('harness.skill.editor.required.description')}
                    </p>
                  )}
                </div>
                <div>
                  <label htmlFor="skill-fm-version" className="block text-xs text-gray-600 dark:text-gray-300 mb-1">
                    {t('harness.skill.editor.frontmatter.version')}
                  </label>
                  <input
                    id="skill-fm-version"
                    type="text"
                    value={versionDraft}
                    disabled={isReadOnly}
                    onChange={(e) => editForm({ version: e.target.value })}
                    className="w-full px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-sm font-mono text-gray-900 dark:text-gray-100 disabled:opacity-60"
                    placeholder={t('harness.skill.editor.frontmatter.versionPlaceholder', { defaultValue: '0.1.0' })}
                  />
                </div>
              </section>

              {/* Body editor / preview */}
              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">
                    {t('harness.skill.editor.body.title')}
                  </h3>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={expandBody}
                      aria-label={t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                      title={t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                      data-testid="skill-body-expand"
                      className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-800"
                    >
                      <Maximize2 className="w-3 h-3" />
                      {t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowPreview((p) => !p)}
                      className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-800"
                      aria-pressed={showPreview}
                    >
                      {showPreview ? <Pencil className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                      <span>
                        {showPreview
                          ? t('harness.skill.editor.body.editLabel', { defaultValue: 'Edit' })
                          : t('harness.skill.editor.body.previewLabel', { defaultValue: 'Preview' })}
                      </span>
                    </button>
                  </div>
                </div>
                <div className="border border-gray-200 dark:border-gray-700 rounded min-h-[200px]">
                  {showPreview ? (
                    <div className="prose prose-sm dark:prose-invert max-w-none p-3">
                      <MarkdownRenderer
                        content={bodyDraft}
                        projectSlug={selectedSource.scope === 'project' ? projectSlug : null}
                        basePath={selectedSource.absoluteRoot}
                      />
                    </div>
                  ) : (
                    <Suspense fallback={<EditorFallback t={t} />}>
                      <LazyCodeMirror
                        value={bodyDraft}
                        extensions={codeMirrorExtensions}
                        theme={codeMirrorTheme}
                        readOnly={isReadOnly}
                        height="300px"
                        onChange={(value: string) => editForm({ body: value })}
                        basicSetup={{ lineNumbers: true, foldGutter: false, tabSize: 2 }}
                      />
                    </Suspense>
                  )}
                </div>
                {save.isSaving && (
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {t('harness.skill.editor.saving', { defaultValue: 'Saving…' })}
                  </p>
                )}
              </section>

              {/* Bundle file tree */}
              <BundleSection
                entries={data.bundleEntries}
                truncatedAtDepth={data.truncatedAtDepth}
                openBundle={openBundle}
                bundleContent={bundleContent}
                bundleIsBinary={bundleIsBinary}
                bundleSaveState={bundleSaveState}
                isReadOnly={isReadOnly}
                codeMirrorExtensions={codeMirrorExtensions}
                codeMirrorTheme={codeMirrorTheme}
                onOpen={handleOpenBundle}
                bundleLoading={bundleLoading}
                onChange={editBundle}
                onExpand={expandBundle}
                t={t}
              />
            </>
          )}

          {!isLoading && data && mode === 'raw' && (
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">
                  {t('harness.skill.editor.raw.title')}
                </h3>
                <button
                  type="button"
                  onClick={expandRaw}
                  aria-label={t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                  title={t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                  data-testid="skill-raw-expand"
                  className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-800"
                >
                  <Maximize2 className="w-3 h-3" />
                  {t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                </button>
              </div>
              <div className="border border-gray-200 dark:border-gray-700 rounded min-h-[400px]">
                <Suspense fallback={<EditorFallback t={t} />}>
                  <LazyCodeMirror
                    value={rawDraft}
                    extensions={codeMirrorExtensions}
                    theme={codeMirrorTheme}
                    readOnly={isReadOnly}
                    height="400px"
                    onChange={editRaw}
                    basicSetup={{ lineNumbers: true, foldGutter: false, tabSize: 2 }}
                  />
                </Suspense>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

function EditorFallback({ t }: { t: (key: string, opts?: Record<string, unknown>) => string }) {
  return (
    <div className="flex items-center justify-center h-[200px] text-sm text-gray-500 dark:text-gray-400">
      <Loader2 className="w-4 h-4 animate-spin mr-2" />
      {t('harness.skill.editor.loadingEditor', { defaultValue: 'Loading editor…' })}
    </div>
  );
}

function ModeToggle({
  mode,
  onChange,
  blockedBy,
  t,
}: {
  mode: EditorMode;
  onChange(next: EditorMode): void;
  /** Why switching is not possible now, or null. */
  blockedBy: string | null;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  // AC2: when the raw frontmatter is broken, neither direction is allowed — Form
  // because returning would silently lose the user's pending raw edits, Raw because
  // it's already the active mode and disabling it makes the constraint visually
  // consistent. A form missing a required field stays too: the server would not
  // save it, so Raw could not show it.
  const disabled = blockedBy !== null;
  return (
    <div className="inline-flex rounded-md border border-gray-300 dark:border-gray-600 text-xs overflow-hidden">
      <button
        type="button"
        onClick={() => onChange('form')}
        disabled={disabled}
        title={blockedBy ?? undefined}
        className={
          'px-2 py-1 ' + (mode === 'form'
            ? 'bg-blue-600 text-white'
            : 'bg-white dark:bg-gray-900 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800') + (disabled ? ' opacity-50 cursor-not-allowed' : '')
        }
      >
        {t('harness.skill.editor.modeForm', { defaultValue: 'Form' })}
      </button>
      <button
        type="button"
        onClick={() => onChange('raw')}
        disabled={disabled}
        title={blockedBy ?? undefined}
        className={
          'px-2 py-1 ' + (mode === 'raw'
            ? 'bg-blue-600 text-white'
            : 'bg-white dark:bg-gray-900 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800') + (disabled ? ' opacity-50 cursor-not-allowed' : '')
        }
      >
        {t('harness.skill.editor.modeRaw', { defaultValue: 'Raw' })}
      </button>
    </div>
  );
}

function labelForScope(
  scope: HarnessSkillSourceScope,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  return t(`harness.skill.scopeBadge.${scope}`);
}

function BundleSection({
  entries,
  truncatedAtDepth,
  openBundle,
  bundleContent,
  bundleIsBinary,
  bundleLoading,
  bundleSaveState,
  isReadOnly,
  codeMirrorExtensions,
  codeMirrorTheme,
  onOpen,
  onChange,
  onExpand,
  t,
}: {
  entries: HarnessSkillBundleEntry[];
  truncatedAtDepth: boolean;
  openBundle: HarnessSkillBundleEntry | null;
  bundleContent: string;
  bundleIsBinary: boolean;
  /** The opened file's contents are still being read — no editor to type into yet. */
  bundleLoading: boolean;
  bundleSaveState: SaveState;
  isReadOnly: boolean;
  codeMirrorExtensions: Extension[];
  codeMirrorTheme: 'light' | typeof oneDark;
  onOpen(entry: HarnessSkillBundleEntry): void;
  onChange(value: string): void;
  onExpand(): void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  if (entries.length === 0 && !truncatedAtDepth) return null;
  return (
    <section className="space-y-2">
      <h3 className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">
        {t('harness.skill.bundle.title', { defaultValue: 'Bundle resources' })}
      </h3>
      {truncatedAtDepth && (
        <p className="text-xs text-amber-700 dark:text-amber-300">
          {t('harness.skill.bundle.truncatedAtDepth', {
            defaultValue: 'Bundle tree was truncated at the depth limit.',
          })}
        </p>
      )}
      <ul className="text-sm divide-y divide-gray-100 dark:divide-gray-800 border border-gray-200 dark:border-gray-700 rounded">
        {entries.map((entry) => {
          const isOpen = openBundle?.relativePath === entry.relativePath;
          return (
            <li key={entry.relativePath}>
              <button
                type="button"
                disabled={entry.isBinary}
                onClick={() => onOpen(entry)}
                className={`w-full text-left px-3 py-1.5 flex items-center justify-between gap-2 hover:bg-gray-50 dark:hover:bg-gray-800 ${
                  isOpen ? 'bg-blue-50 dark:bg-blue-900/30' : ''
                } ${entry.isBinary ? 'cursor-not-allowed text-gray-500 dark:text-gray-400' : ''}`}
              >
                <span className="font-mono truncate">{entry.relativePath}</span>
                <span className="text-xs text-gray-500 dark:text-gray-400 flex-shrink-0">
                  {entry.isBinary
                    ? t('harness.skill.bundle.binaryReadOnly')
                    : entry.isTruncated
                      ? t('harness.skill.bundle.truncated')
                      : `${entry.size} B`}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {openBundle && !bundleIsBinary && bundleLoading && <EditorFallback t={t} />}
      {openBundle && !bundleIsBinary && !bundleLoading && (
        <>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onExpand}
              aria-label={t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
              title={t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
              data-testid="skill-bundle-expand"
              className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-800"
            >
              <Maximize2 className="w-3 h-3" />
              {t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
            </button>
          </div>
          <div className="border border-gray-200 dark:border-gray-700 rounded min-h-[200px]">
            <Suspense fallback={<EditorFallback t={t} />}>
              <LazyCodeMirror
                value={bundleContent}
                extensions={codeMirrorExtensions}
                theme={codeMirrorTheme}
                readOnly={isReadOnly}
                height="200px"
                onChange={(value: string) => onChange(value)}
                basicSetup={{ lineNumbers: true, foldGutter: false, tabSize: 2 }}
              />
            </Suspense>
          </div>
        </>
      )}
      {openBundle && bundleIsBinary && (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {t('harness.skill.bundle.binaryReadOnly')}
        </p>
      )}
      {bundleSaveState.staleBanner && (
        <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
          {t('harness.skill.editor.staleBanner')}
        </div>
      )}
    </section>
  );
}
