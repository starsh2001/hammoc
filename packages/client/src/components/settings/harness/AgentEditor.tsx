/**
 * Story 28.6: Sub-agent editor.
 *
 * Two modes:
 *   - Form: separate inputs for the 4 required + 1 optional frontmatter
 *     fields (name read-only / description / model / color / tools 3-state) +
 *     a CodeMirror markdown editor for the body. The `<example>` template
 *     button (AC4) inserts a skeleton at the cursor; an `<example>` highlight
 *     ViewPlugin (AC2.b) decorates blocks in the body editor.
 *   - Raw: a single CodeMirror buffer with frontmatter + body. Frontmatter
 *     parse errors surface a banner that disables the toggle back to Form
 *     until the user fixes the YAML.
 *
 * STALE_WRITE handling mirrors the 28.5 CommandEditor reload/overwrite banner.
 * After a successful save the user sees a toast — "Saved. Available via Task
 * tool from your next message." (AC3.b).
 */

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import { Loader2, Maximize2, X } from 'lucide-react';
import type { Extension } from '@codemirror/state';
import type {
  HarnessAgentCard,
  HarnessAgentColor,
  HarnessAgentFrontmatter,
  HarnessAgentModel,
  HarnessAgentReadResponse,
  HarnessAgentToolsState,
  HarnessAgentUpdateRequest,
} from '@hammoc/shared';
import { ApiError } from '../../../services/api/client';
import {
  deleteAgent,
  readAgent,
  updateAgent,
} from '../../../services/api/harnessAgentsApi';
import { useHarnessAgentStore } from '../../../stores/harnessAgentStore';
import { useHarnessSubscription } from '../../../hooks/useHarnessSubscription';
import { useTheme } from '../../../hooks/useTheme';
import {
  useSecretOnSharedDialogStore,
  type SecretOnSharedDialogPayload,
} from '../../../stores/secretOnSharedDialogStore';
import {
  getActionLabelKey,
  routeToLocal,
  describeEnvRefFailure,
  appendGitignorePattern,
  REQUIRED_LOCAL_PATTERN,
} from '../../../services/secretOnSharedRouter';
import { useTextExpansionStore } from '../../../stores/textExpansionStore';
import { loadMarkdownLanguage } from '../../../utils/languageExtension';

const LazyCodeMirror = lazy(() => import('@uiw/react-codemirror'));
const lazyBodyExtensions = (): Promise<Extension[]> =>
  Promise.all([
    import('@codemirror/view').then((m) => m.EditorView.lineWrapping),
    loadMarkdownLanguage(),
    import('./agentExampleHighlight').then((m) => m.agentExampleHighlightExtension),
  ]);

interface Props {
  card: HarnessAgentCard;
  projectSlug: string;
  onClose(): void;
}

type EditorMode = 'form' | 'raw';

const DEBOUNCE_MS = 300;
const NO_EXAMPLE_DEBOUNCE_MS = 100;

const COLORS: HarnessAgentColor[] = ['blue', 'cyan', 'green', 'yellow', 'magenta', 'red'];
const COLOR_HEX: Record<HarnessAgentColor, string> = {
  blue: '#3b82f6',
  cyan: '#06b6d4',
  green: '#22c55e',
  yellow: '#eab308',
  magenta: '#d946ef',
  red: '#ef4444',
};

const MODELS: HarnessAgentModel[] = ['inherit', 'sonnet', 'opus', 'haiku'];

/** `seen` plus `model` when it is a model the file names outside the offered aliases. */
function withOffAliasModel(seen: string[], model: string): string[] {
  if (!model || (MODELS as string[]).includes(model) || seen.includes(model)) return seen;
  return [...seen, model];
}

/** A color the file names outside the offered six (or none) shows as neutral gray. */
function colorHex(color: string): string {
  return COLOR_HEX[color as HarnessAgentColor] ?? '#9ca3af';
}

/** Tools that the harness exposes via Task tool — used as autocomplete hints. */
const TOOL_SUGGESTIONS = [
  'Read',
  'Edit',
  'Write',
  'Glob',
  'Grep',
  'Bash',
  'WebSearch',
  'WebFetch',
  'TodoWrite',
];

const EXAMPLE_TEMPLATE = `<example>
context: <어떤 상황에서 이 에이전트가 호출되어야 하는지 한 줄>
user: "<사용자 발화 예시>"
assistant: "<이 에이전트가 처리하는 응답의 첫 마디 + Task tool 호출 의도>"
commentary: <자동 선택 트리거링 품질을 위한 짧은 설명>
</example>`;

const EXAMPLE_BLOCK_RE = /<example[\s>][\s\S]*?<\/example>/i;

function basename(p: string): string {
  return p.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
}

/** A part of the screen a save writes. */
type SavePart = 'frontmatter' | 'body' | 'raw';

/** One save — `raw` alone, or the frontmatter and/or the body, written in one request. */
type SaveEdit = Pick<HarnessAgentUpdateRequest, 'frontmatter' | 'toolsState' | 'body' | 'raw'>;

function partsOf(edit: SaveEdit): SavePart[] {
  if (edit.raw !== undefined) return ['raw'];
  return [
    ...(edit.frontmatter !== undefined ? ['frontmatter' as const] : []),
    ...(edit.body !== undefined ? ['body' as const] : []),
  ];
}

/** `model` / `color` are `''` when the file names none — a save leaves them absent (RU-10.1.1 verify6 #19). */
interface FormDrafts {
  description: string;
  model: string;
  color: string;
  toolsState: HarnessAgentToolsState;
  tools: string[];
}

function draftsFrom(res: HarnessAgentReadResponse): FormDrafts {
  return {
    description: res.frontmatter.description,
    model: res.frontmatter.model ?? '',
    color: res.frontmatter.color ?? '',
    toolsState: res.toolsState,
    tools: res.frontmatter.tools ?? [],
  };
}

function frontmatterEdit(name: string, d: FormDrafts): Required<Pick<SaveEdit, 'frontmatter' | 'toolsState'>> {
  const fm: HarnessAgentFrontmatter = {
    name,
    description: d.description,
    ...(d.model ? { model: d.model } : {}),
    ...(d.color ? { color: d.color } : {}),
  };
  if (d.toolsState === 'populated') {
    fm.tools = d.tools;
  } else if (d.toolsState === 'empty') {
    fm.tools = [];
  }
  return { frontmatter: fm, toolsState: d.toolsState };
}

export function AgentEditor({ card, projectSlug, onClose }: Props) {
  const { t } = useTranslation('settings');
  // Escape closes it like × (RU-11.3 v2 #25).
  useOverlayEscape(true, onClose);
  const reload = useHarnessAgentStore((s) => s.load);
  // The editors follow the app theme: CodeMirror's default light theme paints only a white
  // background, so under the dark theme the inherited light text was unreadable, and the
  // example highlight's dark-editor colors never applied (RU-11.1.1 v2 #37).
  const { resolvedTheme } = useTheme();
  const codeMirrorTheme = resolvedTheme === 'dark' ? 'dark' : 'light';

  const [data, setData] = useState<HarnessAgentReadResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<EditorMode>('form');
  const [staleBanner, setStaleBanner] = useState(false);
  const [freshFromDisk, setFreshFromDisk] = useState<HarnessAgentReadResponse | null>(null);
  const [bodyExtensions, setBodyExtensions] = useState<Extension[] | null>(null);
  const [rawParseError, setRawParseError] = useState(false);
  const [savedToast, setSavedToast] = useState(false);
  const [exampleInsertedToast, setExampleInsertedToast] = useState(false);
  const [hasExampleNow, setHasExampleNow] = useState(true);
  // Story 30.7 (Task D.1-D.4): see McpEditor for the prompt's contract.
  const [gitignorePrompt, setGitignorePrompt] = useState<
    | null
    | { siblingRelativePath: string; retry: () => Promise<void> }
  >(null);

  // Form drafts
  const [descriptionDraft, setDescriptionDraft] = useState<string>('');
  const [modelDraft, setModelDraft] = useState<string>('');
  // Every model outside the offered aliases this editor has read from the file for this
  // card: picking another alias does not take the one the file named off the list, so it
  // can be picked back (RU-11.1.1 v2 #38).
  const [offAliasModels, setOffAliasModels] = useState<string[]>([]);
  const [colorDraft, setColorDraft] = useState<string>('');
  const [toolsStateDraft, setToolsStateDraft] = useState<HarnessAgentToolsState>('omitted');
  const [toolsDraft, setToolsDraft] = useState<string[]>([]);
  const [bodyDraft, setBodyDraft] = useState<string>('');
  const [rawDraft, setRawDraft] = useState<string>('');

  const descriptionRef = useRef<HTMLTextAreaElement | null>(null);

  const isReadOnly = card.scope === 'plugin';

  // A save is built from the screen as it is when the save goes out, not from the render
  // that scheduled it (RU-11.1.1 v2 #1); every write runs after the one before it and
  // sends the file generation that one left (#6), whichever closure — the expansion
  // overlay's included (#4) — asked for it.
  const formRef = useRef<FormDrafts>({
    description: '', model: '', color: '', toolsState: 'omitted', tools: [],
  });
  const bodyRef = useRef('');
  const rawRef = useRef('');
  const generationRef = useRef<{ mtime: string; version?: string }>({ mtime: card.mtime, version: card.version });
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  // One save is one request: what waits is not a batch of per-kind saves but the parts of
  // the screen not yet on disk, and a save writes them all at once from the screen. A
  // refused save leaves nothing behind to hand back — the screen and its dirty parts stay
  // as they are (RU-11.1.1 v2 verify6 new-E, and the batch remainders of verify new-2 ·
  // verify2 new-A · verify3 new-B · verify4 new-C · verify5 new-D).
  const dirtyRef = useRef(new Set<SavePart>());
  /** Bumped by every edit: a save clears the dirty parts only if nothing was typed while it was out. */
  const editSeqRef = useRef(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Bumped by Reload, Overwrite, Delete and the secret dialog's replacement: a save asked
   * for before one of them is superseded, and the answer to one already out is ignored. */
  const boundaryRef = useRef(0);
  /** False while the last write was refused — a mode switch waits until that is resolved. */
  const lastWriteOkRef = useRef(true);
  /** True while a secret refusal is unresolved: nothing goes out on its own, and edits join
   * the draft the dialog's choice settles. */
  const holdingRef = useRef(false);

  const enqueue = useCallback((run: () => Promise<void>): Promise<void> => {
    writeChainRef.current = writeChainRef.current.then(run).catch(() => {});
    return writeChainRef.current;
  }, []);

  const clearSaveTimer = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
  }, []);

  /** Show `res` in both modes and take its generation — the screen is the file again. */
  const applyFresh = useCallback((res: HarnessAgentReadResponse) => {
    const drafts = draftsFrom(res);
    formRef.current = drafts;
    bodyRef.current = res.body;
    rawRef.current = res.raw;
    dirtyRef.current.clear();
    clearSaveTimer();
    generationRef.current = { mtime: res.mtime, version: res.version };
    // The editor now stands on this read: a stale banner about an older disk is over, and
    // its Reload would only put that older read back (RU-11.1.1 v2 verify22 new-A).
    setStaleBanner(false);
    setFreshFromDisk(null);
    setData(res);
    setDescriptionDraft(drafts.description);
    setModelDraft(drafts.model);
    setOffAliasModels((seen) => withOffAliasModel(seen, drafts.model));
    setColorDraft(drafts.color);
    setToolsStateDraft(drafts.toolsState);
    setToolsDraft(drafts.tools);
    setBodyDraft(res.body);
    setRawDraft(res.raw);
    setHasExampleNow(EXAMPLE_BLOCK_RE.test(drafts.description));
  }, [clearSaveTimer]);

  /** The save of the screen's `parts` — `raw` alone, else the frontmatter and/or the body. */
  const editOf = useCallback((parts: ReadonlySet<SavePart>): SaveEdit | null => {
    if (parts.has('raw')) return { raw: rawRef.current };
    if (parts.size === 0) return null;
    return {
      ...(parts.has('frontmatter') ? frontmatterEdit(card.name, formRef.current) : {}),
      ...(parts.has('body') ? { body: bodyRef.current } : {}),
    };
  }, [card.name]);

  useEffect(() => {
    let alive = true;
    void lazyBodyExtensions().then((exts) => {
      if (alive) setBodyExtensions(exts);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setError(null);
    setOffAliasModels([]);
    void enqueue(async () => {
      try {
        const res = await readAgent(card);
        if (!cancelled) applyFresh(res);
      } catch (err) {
        if (!cancelled) setError(err instanceof ApiError ? err.message : (err as Error).message);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [applyFresh, card, enqueue]);

  // External edits surface as a stale banner. The read waits for our own writes, so a
  // watcher event for one of them finds its generation already adopted.
  const checkDisk = () => {
    void enqueue(async () => {
      const fresh = await readAgent(card).catch(() => null);
      const known = generationRef.current;
      if (fresh && (fresh.mtime !== known.mtime
        || (fresh.version !== undefined && known.version !== undefined && fresh.version !== known.version))) {
        setStaleBanner(true);
        setFreshFromDisk(fresh);
      }
    });
  };
  // A reconnect re-checks too: a change made while the connection was down sent no event (#14).
  useHarnessSubscription(projectSlug, (payload) => {
    if (payload.scope !== 'user' && payload.scope !== 'project') return;
    if (!payload.path.includes(basename(card.absoluteFile))) return;
    checkDisk();
  }, checkDisk);

  // AC4.c friendly warning — debounced check for `<example>` matches in the description:
  // the engine picks a sub-agent by its description (the body is the sub-agent's own
  // system prompt), and "+ Add example" inserts there (RU-11.1.1 v2 #25).
  useEffect(() => {
    const timer = setTimeout(() => {
      setHasExampleNow(EXAMPLE_BLOCK_RE.test(descriptionDraft));
    }, NO_EXAMPLE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [descriptionDraft]);

  /** End the hold: the draft it kept stays dirty and goes out with the next save. */
  const releaseHold = useCallback(() => {
    holdingRef.current = false;
  }, []);

  /**
   * Write `edit` under the generation the write before left (or none — Overwrite). Its
   * answer counts only while no Reload, Overwrite, Delete or dialog replacement came after
   * `boundary`: past one, the screen and the dirty parts belong to that, so nothing here
   * is put back or shown (RU-11.1.1 v2 verify6 new-E). A success clears the dirty parts
   * unless something was typed since `seq`. Its generation is the disk's, not the screen's:
   * the next write — a Delete clicked meanwhile included — is made on it, unless a Reload
   * since put another read and its generation on screen (verify7 new-F).
   */
  const saveNow = async (edit: SaveEdit, boundary: number, seq: number, force = false): Promise<boolean> => {
    if (isReadOnly) return true;
    const current = () => boundary === boundaryRef.current;
    try {
      const sent = generationRef.current;
      const res = await updateAgent(card, {
        ...edit,
        // Overwrite omits the generation → the server skips the STALE_WRITE check.
        ...(force ? {} : { expectedMtime: sent.mtime, expectedVersion: sent.version }),
      });
      if (generationRef.current === sent) generationRef.current = { mtime: res.mtime, version: res.version };
      if (!current()) return false;
      if (seq === editSeqRef.current) dirtyRef.current.clear();
      lastWriteOkRef.current = true;
      if (edit.raw !== undefined) setRawParseError(false);
      setStaleBanner(false);
      setFreshFromDisk(null);
      setError(null);
      setSavedToast(true);
      setTimeout(() => setSavedToast(false), 2500);
      void reload(projectSlug);
      return true;
    } catch (err) {
      if (!current()) return false;
      lastWriteOkRef.current = false;
      // The refused parts are still on screen and still not on disk (Overwrite cleared them
      // when it took the screen).
      for (const part of partsOf(edit)) dirtyRef.current.add(part);
      if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
        const fresh = await readAgent(card).catch(() => null);
        if (fresh && current()) {
          setStaleBanner(true);
          setFreshFromDisk(fresh);
        }
        return false;
      }
      if (err instanceof ApiError && err.code === 'HARNESS_PARSE_ERROR') {
        setRawParseError(true);
        return false;
      }
      // Story 30.7 (Task C.1): the server hard-blocked the save because
      // the agent file is git-tracked and contains a plaintext secret.
      // Open the cross-panel dialog with the agent domain's label + a
      // real env-ref routing callback. The callback hits
      // `POST /api/harness/agents/replace-secret-with-env-ref` which
      // walks the body via `applyPolicyToText` (Story 30.5 single source
      // of truth) and writes the placeholder-rewritten file back.
      if (err instanceof ApiError && err.code === 'HARNESS_SECRET_ON_SHARED') {
        const details = (err.details ?? {}) as {
          relativePath?: string;
          lines?: number[];
          paths?: string[];
        };
        const locations = [
          ...(details.lines?.map((n) => `line ${n}`) ?? []),
          ...(details.paths ?? []),
        ];
        // The dialog holds the refused draft; edits made meanwhile join it.
        holdingRef.current = true;
        clearSaveTimer();
        const performMoveToLocal = async (): Promise<void> => {
          if (card.scope !== 'project') {
            // User scope is not git-tracked — share-scope guard cannot
            // fire here. Close silently to avoid confusing fallback noise.
            useSecretOnSharedDialogStore.getState().close();
            releaseHold();
            return;
          }
          await enqueue(async () => {
            // The held draft goes out with its secrets replaced, in one write on top of the
            // file the write before left; one typed meanwhile goes out the same way after it
            // instead of past it. Only then does the editor take the file and its generation
            // (RU-11.1.1 v2 #17), so the reload erases nothing unsaved.
            let fresh: HarnessAgentReadResponse | null = null;
            for (;;) {
              const seq = editSeqRef.current;
              const held = editOf(dirtyRef.current);
              if (!held) break;
              const { mtime, version } = generationRef.current;
              const result = await routeToLocal({
                domain: 'agent',
                projectSlug,
                card: { name: card.name, expectedMtime: mtime, expectedVersion: version },
                // The file on disk holds neither this edit nor its secret.
                payload: { edit: held },
              });
              if (!result.ok) {
                // Not written: the draft stays dirty for the next save.
                releaseHold();
                if (result.reason === 'gitignorePatternMissing') {
                  setGitignorePrompt({
                    siblingRelativePath: result.siblingRelativePath,
                    retry: () => {
                      holdingRef.current = true;
                      clearSaveTimer();
                      return performMoveToLocal();
                    },
                  });
                  return;
                }
                if (result.reason === 'serverRejected' && result.code === 'HARNESS_STALE_WRITE') {
                  // The file changed while the dialog was up: the same banner a refused plain
                  // save meets, not a communication error (RU-11.1.1 v2 verify21 new-A).
                  const disk = await readAgent(card).catch(() => null);
                  if (disk) {
                    setStaleBanner(true);
                    setFreshFromDisk(disk);
                  }
                  return;
                }
                const shown = describeEnvRefFailure(result);
                setError('text' in shown ? shown.text : t(shown.key, shown.params));
                return;
              }
              fresh = await readAgent(card).catch(() => null);
              if (!fresh) {
                // Written, but its generation is unknown: the draft stays dirty, and the next
                // save meets the stale banner.
                releaseHold();
                break;
              }
              generationRef.current = { mtime: fresh.mtime, version: fresh.version };
              if (seq === editSeqRef.current) break;
            }
            releaseHold();
            if (fresh) {
              boundaryRef.current += 1;
              applyFresh(fresh);
              lastWriteOkRef.current = true;
            }
            void reload(projectSlug);
          });
        };
        let chosen = false;
        const dialog: SecretOnSharedDialogPayload = {
          origin: 'agent',
          targetPath: details.relativePath ?? `.claude/agents/${card.name}.md`,
          secretLocations: locations,
          actionLabelKey: getActionLabelKey('agent'),
          onMoveToLocal: () => {
            chosen = true;
            void performMoveToLocal();
          },
          onMarkNotSecret: () => {
            useSecretOnSharedDialogStore.getState().close();
          },
        };
        // Cancel, "not a secret" or any other close ends the hold: the draft stays dirty,
        // goes out with the next save and meets the guard again.
        const unsubscribe = useSecretOnSharedDialogStore.subscribe((s) => {
          if (s.payload === dialog) return;
          unsubscribe();
          if (!chosen) releaseHold();
        });
        useSecretOnSharedDialogStore.getState().open(dialog);
        return false;
      }
      setError(err instanceof ApiError ? err.message : (err as Error).message);
      return false;
    }
  };
  const saveNowRef = useRef(saveNow);
  saveNowRef.current = saveNow;

  /** Send the dirty parts of the screen now, as one save; resolves once all queued writes have landed. */
  const flushPendingSave = useCallback((): Promise<void> => {
    clearSaveTimer();
    if (dirtyRef.current.size === 0) return writeChainRef.current;
    // The save is built when its turn comes, from the screen as it then is. One asked for
    // before Reload, Overwrite or Delete takes nothing — what was typed after the click
    // goes out with its own debounce, behind them (verify5 new-D) — and while a secret
    // refusal is unresolved nothing goes out past its dialog (verify4 new-C).
    const boundary = boundaryRef.current;
    return enqueue(async () => {
      if (boundary !== boundaryRef.current || holdingRef.current) return;
      const seq = editSeqRef.current;
      const edit = editOf(dirtyRef.current);
      if (edit) await saveNowRef.current(edit, boundary, seq);
    });
  }, [clearSaveTimer, editOf, enqueue]);

  const markEdited = useCallback((part: SavePart) => {
    if (isReadOnly) return;
    dirtyRef.current.add(part);
    editSeqRef.current += 1;
    // A secret refusal is unresolved: the edit joins the draft its dialog settles.
    if (holdingRef.current) return;
    clearSaveTimer();
    saveTimer.current = setTimeout(() => void flushPendingSave(), DEBOUNCE_MS);
  }, [clearSaveTimer, flushPendingSave, isReadOnly]);

  const editForm = (patch: Partial<FormDrafts>) => {
    const next = { ...formRef.current, ...patch };
    formRef.current = next;
    if (patch.description !== undefined) setDescriptionDraft(next.description);
    if (patch.model !== undefined) setModelDraft(next.model);
    if (patch.color !== undefined) setColorDraft(next.color);
    if (patch.toolsState !== undefined) setToolsStateDraft(next.toolsState);
    if (patch.tools !== undefined) setToolsDraft(next.tools);
    markEdited('frontmatter');
  };

  const editBody = useCallback((next: string) => {
    bodyRef.current = next;
    setBodyDraft(next);
    markEdited('body');
  }, [markEdited]);

  const editRaw = useCallback((next: string) => {
    rawRef.current = next;
    setRawDraft(next);
    markEdited('raw');
  }, [markEdited]);

  // Closing the editor sends the edit still waiting out the debounce.
  useEffect(() => () => void flushPendingSave(), [flushPendingSave]);

  // Close any expansion overlay this editor opened when the modal unmounts.
  useEffect(() => {
    return () => {
      if (useTextExpansionStore.getState().isOpen) {
        useTextExpansionStore.getState().close();
      }
    };
  }, []);

  const expandBody = () => {
    useTextExpansionStore.getState().open({
      label: `${card.name} — ${t('harness.agent.editor.bodyTitle', { defaultValue: 'System prompt (markdown)' })}`,
      content: bodyDraft,
      isMarkdown: true,
      readOnly: isReadOnly,
      projectSlug,
      onChange: editBody,
    });
  };

  const expandRaw = () => {
    useTextExpansionStore.getState().open({
      label: `${card.name} — ${t('harness.agent.editor.rawToggle', { defaultValue: 'Raw' })}`,
      content: rawDraft,
      isMarkdown: true,
      readOnly: isReadOnly,
      projectSlug,
      onChange: editRaw,
    });
  };

  // Form and Raw show one file: a switch first lands the waiting save, then shows the
  // file as the server now parses it — so neither side keeps an older copy that its next
  // save would write back (RU-11.1.1 v2 #3). A refused save keeps the current mode.
  const switchMode = async (next: EditorMode) => {
    if (next === mode) return;
    setIsLoading(true);
    await flushPendingSave();
    if (lastWriteOkRef.current) {
      await enqueue(async () => {
        try {
          applyFresh(await readAgent(card));
          setMode(next);
        } catch (err) {
          setError(err instanceof ApiError ? err.message : (err as Error).message);
        }
      });
    }
    setIsLoading(false);
  };

  const handleInsertExample = () => {
    const ta = descriptionRef.current;
    const current = formRef.current.description;
    let next = current;
    if (ta) {
      const cursor = ta.selectionStart ?? current.length;
      const before = current.slice(0, cursor);
      const after = current.slice(cursor);
      const sep = before.length > 0 && !before.endsWith('\n') ? '\n\n' : '';
      next = `${before}${sep}${EXAMPLE_TEMPLATE}\n\n${after}`;
    } else {
      next = `${current ? `${current}\n\n` : ''}${EXAMPLE_TEMPLATE}\n`;
    }
    setExampleInsertedToast(true);
    setTimeout(() => setExampleInsertedToast(false), 2000);
    editForm({ description: next });
  };

  // Reload makes the screen, its dirty parts and the generation the disk's; a save already
  // out finds the boundary moved and leaves them alone.
  const handleReload = () => {
    if (!freshFromDisk) return;
    boundaryRef.current += 1;
    applyFresh(freshFromDisk);
    lastWriteOkRef.current = true;
    setRawParseError(false);
    setStaleBanner(false);
    setFreshFromDisk(null);
  };

  // "Overwrite" writes everything the current mode shows at the click, in one forced
  // request — in Form both the frontmatter and the body, so a refused body edit is not
  // dropped with the banner (#8). What is typed after the click is a new dirty part,
  // saved after it. Overwriting means "my edits on top of the file the banner showed", so
  // the editor takes that file's generation as its base first: a forced write the secret
  // guard refuses then leaves the dialog's substitution — and any later save — based on
  // the disk the user chose to overwrite, not the generation from before the external
  // change, which would only meet the same banner again (RU-11.1.1 v2 verify22 new-A).
  const handleOverwrite = async () => {
    if (isReadOnly) return;
    boundaryRef.current += 1;
    const boundary = boundaryRef.current;
    const seq = editSeqRef.current;
    const disk = freshFromDisk;
    clearSaveTimer();
    dirtyRef.current.clear();
    const edit: SaveEdit = mode === 'raw'
      ? { raw: rawRef.current }
      : { ...frontmatterEdit(card.name, formRef.current), body: bodyRef.current };
    await enqueue(async () => {
      if (boundary !== boundaryRef.current) return;
      if (disk) generationRef.current = { mtime: disk.mtime, version: disk.version };
      await saveNowRef.current(edit, boundary, seq, true);
    });
  };

  const handleDelete = async () => {
    if (isReadOnly) return;
    // The scope slot shows the badge word ("Project" / "Global"), not the raw scope id.
    const scope = t(`harness.agent.scopeBadge.${card.scope}`);
    if (
      !window.confirm(
        t('harness.agent.editor.delete.confirm', {
          name: card.name,
          scope,
          defaultValue: `Delete ${card.name} from ${scope}?`,
        }),
      )
    ) {
      return;
    }
    boundaryRef.current += 1;
    clearSaveTimer();
    dirtyRef.current.clear();
    await enqueue(async () => {
      try {
        const { mtime, version } = generationRef.current;
        await deleteAgent({
          scope: card.scope as 'project' | 'user',
          projectSlug: card.projectSlug,
          name: card.name,
          expectedMtime: mtime,
          expectedVersion: version,
        });
        await reload(projectSlug);
        onClose();
      } catch (err) {
        setError(err instanceof ApiError ? err.message : (err as Error).message);
      }
    });
  };

  const handleAddTool = () => {
    editForm({ tools: [...formRef.current.tools, ''], toolsState: 'populated' });
  };
  const handleUpdateTool = (idx: number, value: string) => {
    editForm({ tools: formRef.current.tools.map((tool, i) => (i === idx ? value : tool)) });
  };
  const handleRemoveTool = (idx: number) => {
    editForm({ tools: formRef.current.tools.filter((_, i) => i !== idx) });
  };

  // A read-only (plugin) agent cannot take the example the warning asks for.
  const showNoExampleWarning = !hasExampleNow && !isReadOnly;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('harness.agent.editor.frontmatterTitle', {
        defaultValue: 'Edit sub-agent',
      })}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl max-h-[85vh] overflow-y-auto rounded-lg bg-white dark:bg-gray-900 p-5 shadow-lg flex flex-col gap-4"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between">
          <div className="flex items-center gap-2 min-w-0">
            <span
              aria-label={t('harness.agent.editor.colorPicker.label', {
                defaultValue: 'Agent color',
              })}
              className="inline-block w-3.5 h-3.5 rounded-full flex-shrink-0"
              style={{ backgroundColor: colorHex(colorDraft) }}
            />
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100 font-mono truncate">
              {card.name}
            </h2>
            <span
              className={
                'inline-flex rounded px-1.5 py-0.5 text-xs font-medium ' +
                (card.scope === 'project'
                  ? 'bg-orange-100 dark:bg-orange-900/40 text-orange-800 dark:text-orange-200'
                  : card.scope === 'user'
                    ? 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200'
                    : 'bg-purple-100 dark:bg-purple-900/40 text-purple-800 dark:text-purple-200')
              }
            >
              {card.scope === 'plugin'
                ? t('harness.agent.scopeBadge.pluginWithKey', {
                    key: card.pluginKey,
                    defaultValue: `Plugin: ${card.pluginKey}`,
                  })
                : t(`harness.agent.scopeBadge.${card.scope}`, {
                    defaultValue: card.scope === 'project' ? 'Project' : 'Global',
                  })}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('button.close', { ns: 'common' })}
            className="p-1 text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        {isReadOnly && (
          <div role="alert" className="rounded-md border border-purple-300 bg-purple-50 dark:border-purple-700 dark:bg-purple-900/30 px-3 py-2 text-xs text-purple-900 dark:text-purple-100">
            {t('harness.agent.banner.pluginReadOnly', {
              defaultValue:
                'This is a plugin-provided agent — use Override-clone to customize.',
            })}
          </div>
        )}

        {staleBanner && (
          <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-100 flex items-center justify-between gap-2">
            <span>
              {/* Shown by a refused save and by a watcher event alike, and the screen keeps the
                  draft either way — so the sentence names neither (RU-11.1.1 v2 verify16 new-B). */}
              {t('harness.agent.editor.staleBanner', {
                defaultValue:
                  'This agent was changed externally. Your edits are still on screen — reload from disk or overwrite with your edits.',
              })}
            </span>
            <span className="flex gap-2">
              <button type="button" onClick={handleReload} className="underline">
                {t('harness.agent.editor.staleReload', { defaultValue: 'Reload' })}
              </button>
              <button type="button" onClick={handleOverwrite} className="underline">
                {t('harness.agent.editor.staleOverwrite', { defaultValue: 'Overwrite' })}
              </button>
            </span>
          </div>
        )}

        {rawParseError && (
          <div role="alert" className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-xs text-red-900 dark:text-red-100">
            {t('harness.agent.editor.rawParseError', {
              defaultValue:
                'Frontmatter cannot be parsed — fix the YAML to return to Form mode.',
            })}
          </div>
        )}

        {error && (
          <div role="alert" className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-xs text-red-900 dark:text-red-100">
            {error}
          </div>
        )}

        {gitignorePrompt && (
          <div
            role="alert"
            data-testid="gitignore-pattern-missing-alert"
            className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-100 flex flex-col gap-2"
          >
            <p className="font-semibold">
              {t('harness.tools.shareBadge.gitignorePatternMissing.toastTitle')}
            </p>
            <p>
              {t('harness.tools.shareBadge.gitignorePatternMissing.toastDetail', {
                pattern: REQUIRED_LOCAL_PATTERN,
                sibling: gitignorePrompt.siblingRelativePath,
              })}
            </p>
            <div className="flex gap-2 self-end">
              <button
                type="button"
                data-testid="gitignore-pattern-missing-cancel"
                onClick={() => {
                  setError(
                    t('harness.tools.shareBadge.gitignorePatternMissing.fallbackHint', {
                      pattern: REQUIRED_LOCAL_PATTERN,
                    }),
                  );
                  setGitignorePrompt(null);
                }}
                className="px-2 py-1 text-xs rounded-md text-amber-900 dark:text-amber-100 hover:bg-amber-100 dark:hover:bg-amber-800/40"
              >
                {t('button.cancel', { ns: 'common' })}
              </button>
              <button
                type="button"
                data-testid="gitignore-pattern-missing-confirm"
                onClick={async () => {
                  const retry = gitignorePrompt.retry;
                  setGitignorePrompt(null);
                  try {
                    await appendGitignorePattern(projectSlug, REQUIRED_LOCAL_PATTERN);
                    await retry();
                  } catch (err) {
                    setError(err instanceof ApiError ? err.message : (err as Error).message);
                  }
                }}
                className="px-2 py-1 text-xs rounded-md bg-amber-600 hover:bg-amber-700 text-white"
              >
                {t('harness.tools.shareBadge.gitignorePatternMissing.confirmCta')}
              </button>
            </div>
          </div>
        )}

        {savedToast && (
          <div role="status" data-testid="agent-saved-toast" className="rounded-md border border-blue-300 bg-blue-50 dark:border-blue-700 dark:bg-blue-900/30 px-3 py-2 text-xs text-blue-900 dark:text-blue-100">
            {t('harness.agent.banner.appliesNextMessage', {
              defaultValue:
                'Saved. Available via Task tool from your next message.',
            })}
          </div>
        )}

        <div className="flex items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => void switchMode('form')}
            disabled={rawParseError}
            data-testid="agent-mode-form"
            className={`px-2 py-1 rounded-md ${mode === 'form' ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-200' : 'text-gray-600 dark:text-gray-400'}`}
          >
            {t('harness.agent.editor.formToggle')}
          </button>
          <button
            type="button"
            onClick={() => void switchMode('raw')}
            data-testid="agent-mode-raw"
            className={`px-2 py-1 rounded-md ${mode === 'raw' ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-200' : 'text-gray-600 dark:text-gray-400'}`}
          >
            {t('harness.agent.editor.rawToggle', { defaultValue: 'Raw' })}
          </button>
        </div>

        {isLoading && (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="w-5 h-5 animate-spin text-gray-500 dark:text-gray-400" />
          </div>
        )}

        {!isLoading && data && mode === 'form' && (
          <>
            <fieldset disabled={isReadOnly} className="flex flex-col gap-3 text-sm">
              <legend className="font-semibold text-gray-800 dark:text-gray-100">
                {t('harness.agent.editor.frontmatterTitle', {
                  defaultValue: 'Frontmatter',
                })}
              </legend>
              {/* name — read-only on edit (AC2.a) */}
              <label className="flex flex-col gap-1">
                <span className="text-xs text-gray-700 dark:text-gray-300">
                  {t('harness.agent.editor.nameLabel', { defaultValue: 'Name' })}
                </span>
                <input
                  type="text"
                  value={card.name}
                  disabled
                  data-testid="agent-frontmatter-name"
                  className="rounded border border-gray-300 dark:border-gray-700 px-2 py-1 bg-gray-100 dark:bg-gray-800 font-mono text-xs cursor-not-allowed"
                />
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  {t('harness.agent.editor.nameReadOnlyHint', {
                    defaultValue:
                      'Renaming requires copy + delete. Open the source via the ⋮ menu.',
                  })}
                </span>
              </label>
              {/* description */}
              <label className="flex flex-col gap-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-gray-700 dark:text-gray-300">
                    {t('harness.agent.editor.descriptionLabel', {
                      defaultValue: 'Description',
                    })}
                  </span>
                  <button
                    type="button"
                    onClick={handleInsertExample}
                    data-testid="agent-insert-example"
                    className="text-xs px-2 py-0.5 rounded bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/50"
                  >
                    {t('harness.agent.editor.exampleTemplate.button', {
                      defaultValue: '+ Add example',
                    })}
                  </button>
                </div>
                <textarea
                  ref={descriptionRef}
                  value={descriptionDraft}
                  onChange={(e) => editForm({ description: e.target.value })}
                  rows={4}
                  data-testid="agent-frontmatter-description"
                  className="rounded border border-gray-300 dark:border-gray-700 px-2 py-1 bg-white dark:bg-gray-800 text-xs font-mono"
                />
                {descriptionDraft.length === 0 && (
                  <span data-testid="agent-description-required" className="text-xs text-red-600 dark:text-red-400">
                    {t('harness.agent.editor.description.required', {
                      defaultValue: 'Description is required.',
                    })}
                  </span>
                )}
                {exampleInsertedToast && (
                  <span data-testid="agent-example-inserted-toast" className="text-xs text-blue-600 dark:text-blue-300">
                    {t('harness.agent.editor.exampleTemplate.inserted', {
                      defaultValue: 'Example template inserted at cursor.',
                    })}
                  </span>
                )}
                {showNoExampleWarning && (
                  <span role="status" data-testid="agent-no-example-warning" className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-100">
                    {t('harness.agent.editor.warnings.noExampleBlock', {
                      defaultValue:
                        'The description has no <example> blocks — auto-selection quality may suffer. Use the + Add example button to insert a template.',
                    })}
                  </span>
                )}
              </label>
              {/* model */}
              <label className="flex flex-col gap-1">
                <span className="text-xs text-gray-700 dark:text-gray-300">
                  {t('harness.agent.editor.modelLabel', { defaultValue: 'Model' })}
                </span>
                <select
                  value={modelDraft}
                  onChange={(e) => editForm({ model: e.target.value })}
                  data-testid="agent-frontmatter-model"
                  className="rounded border border-gray-300 dark:border-gray-700 px-2 py-1 bg-white dark:bg-gray-800"
                >
                  <option value="">
                    {t('harness.agent.editor.modelOptions.unset', { defaultValue: 'Not set (engine default)' })}
                  </option>
                  {/* A model the file names outside the offered aliases stays selectable as
                      written — also after another alias was picked (#38). */}
                  {withOffAliasModel(offAliasModels, modelDraft).map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                  {MODELS.map((m) => (
                    <option key={m} value={m}>
                      {t(`harness.agent.editor.modelOptions.${m}`, { defaultValue: m })}
                    </option>
                  ))}
                </select>
              </label>
              {/* color picker */}
              <fieldset className="flex flex-col gap-1">
                <legend className="text-xs text-gray-700 dark:text-gray-300">
                  {t('harness.agent.editor.colorLabel', { defaultValue: 'Color' })}
                </legend>
                <div
                  role="radiogroup"
                  aria-label={t('harness.agent.editor.colorPicker.label', {
                    defaultValue: 'Choose agent card color',
                  })}
                  data-testid="agent-color-picker"
                  className="flex items-center gap-1.5"
                >
                  {COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      role="radio"
                      aria-checked={colorDraft === c}
                      data-color={c}
                      data-testid={`agent-color-${c}`}
                      title={t(`harness.agent.color.${c}`, { defaultValue: c })}
                      onClick={() => editForm({ color: c })}
                      className={
                        'w-7 h-7 rounded-full border-2 transition-transform ' +
                        (colorDraft === c
                          ? 'border-gray-900 dark:border-gray-100 scale-110'
                          : 'border-transparent hover:scale-105')
                      }
                      style={{ backgroundColor: COLOR_HEX[c] }}
                    />
                  ))}
                </div>
              </fieldset>
              {/* tools 3-state */}
              <fieldset className="flex flex-col gap-1">
                <legend className="text-xs text-gray-700 dark:text-gray-300">
                  {t('harness.agent.editor.toolsRadio.label', {
                    defaultValue: 'Tool access',
                  })}
                </legend>
                <div role="radiogroup" data-testid="agent-tools-radio" className="flex flex-col gap-1.5 text-xs">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="agent-tools-state"
                      value="omitted"
                      checked={toolsStateDraft === 'omitted'}
                      onChange={() => editForm({ toolsState: 'omitted' })}
                    />
                    <span>
                      {t('harness.agent.editor.toolsRadio.omitted', {
                        defaultValue: 'All allowed (key omitted)',
                      })}
                    </span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="agent-tools-state"
                      value="empty"
                      checked={toolsStateDraft === 'empty'}
                      onChange={() => editForm({ toolsState: 'empty' })}
                    />
                    <span>
                      {t('harness.agent.editor.toolsRadio.empty', {
                        defaultValue: 'Disabled (empty array)',
                      })}
                    </span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="agent-tools-state"
                      value="populated"
                      checked={toolsStateDraft === 'populated'}
                      onChange={() => editForm({ toolsState: 'populated' })}
                    />
                    <span>
                      {t('harness.agent.editor.toolsRadio.populated', {
                        defaultValue: 'Custom allow-list',
                      })}
                    </span>
                  </label>
                </div>
                {toolsStateDraft === 'empty' && (
                  <span data-testid="agent-tools-empty-warning" className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                    {t('harness.agent.editor.toolsRadio.emptyWarning', {
                      defaultValue:
                        'This option creates an agent with no tool access — was that intentional?',
                    })}
                  </span>
                )}
                {toolsStateDraft === 'populated' && (
                  <div className="flex flex-col gap-1 mt-2">
                    {toolsDraft.map((tool, idx) => (
                      <div key={`tool-${idx}`} className="flex items-center gap-2">
                        <input
                          type="text"
                          list="agent-tool-suggestions"
                          value={tool}
                          data-testid={`agent-tool-input-${idx}`}
                          onChange={(e) => handleUpdateTool(idx, e.target.value)}
                          className="flex-1 rounded border border-gray-300 dark:border-gray-700 px-2 py-1 text-xs font-mono bg-white dark:bg-gray-800"
                        />
                        <button
                          type="button"
                          onClick={() => handleRemoveTool(idx)}
                          aria-label={t('harness.agent.editor.toolsRadio.removeTool', {
                            tool,
                            defaultValue: `Remove ${tool}`,
                          })}
                          className="text-xs text-red-600 dark:text-red-400 hover:underline"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={handleAddTool}
                      data-testid="agent-add-tool"
                      className="text-xs px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200 self-start hover:bg-gray-200 dark:hover:bg-gray-700"
                    >
                      {t('harness.agent.editor.toolsRadio.addTool', {
                        defaultValue: 'Add tool',
                      })}
                    </button>
                    <datalist id="agent-tool-suggestions">
                      {TOOL_SUGGESTIONS.map((s) => (
                        <option key={s} value={s} />
                      ))}
                    </datalist>
                  </div>
                )}
              </fieldset>
            </fieldset>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-100">
                  {t('harness.agent.editor.bodyTitle', {
                    defaultValue: 'System prompt (markdown)',
                  })}
                </h3>
                <button
                  type="button"
                  onClick={expandBody}
                  aria-label={t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                  title={t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                  data-testid="agent-body-expand"
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs rounded border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"
                >
                  <Maximize2 className="w-3 h-3" />
                  {t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                </button>
              </div>
              <div
                data-testid="agent-body-editor"
                className="rounded border border-gray-300 dark:border-gray-700 overflow-hidden"
              >
                <Suspense fallback={<div className="p-3 text-xs text-gray-500 dark:text-gray-400">{t('common:editor.loadingEditor')}</div>}>
                  <LazyCodeMirror
                    value={bodyDraft}
                    onChange={editBody}
                    extensions={bodyExtensions ?? []}
                    editable={!isReadOnly}
                    height="240px"
                    theme={codeMirrorTheme}
                    basicSetup={{ lineNumbers: false }}
                  />
                </Suspense>
              </div>
            </div>
          </>
        )}

        {!isLoading && data && mode === 'raw' && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-end">
              <button
                type="button"
                onClick={expandRaw}
                aria-label={t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                title={t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                data-testid="agent-raw-expand"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs rounded border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"
              >
                <Maximize2 className="w-3 h-3" />
                {t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
              </button>
            </div>
            <div className="rounded border border-gray-300 dark:border-gray-700 overflow-hidden">
            <Suspense fallback={<div className="p-3 text-xs text-gray-500 dark:text-gray-400">{t('common:editor.loadingEditor')}</div>}>
              <LazyCodeMirror
                value={rawDraft}
                onChange={editRaw}
                extensions={bodyExtensions ?? []}
                editable={!isReadOnly}
                height="360px"
                theme={codeMirrorTheme}
                basicSetup={{ lineNumbers: true }}
                data-testid="agent-raw-editor"
              />
            </Suspense>
            </div>
          </div>
        )}

        {!isReadOnly && (
          <div className="flex items-center justify-between pt-2 border-t border-gray-200 dark:border-gray-700">
            <button
              type="button"
              onClick={handleDelete}
              className="px-2 py-1 text-xs rounded-md text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30"
            >
              {t('harness.agent.editor.delete.label', {
                defaultValue: 'Delete agent',
              })}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
