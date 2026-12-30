/**
 * Story 28.5: Slash command editor.
 *
 * Two modes:
 *   - Form: separate inputs for the four optional frontmatter keys
 *     (description, argument-hint, allowed-tools, model) + a CodeMirror
 *     markdown editor for the body. Friendly inline validations cover the
 *     argument-hint placeholder shape, the description length cap, and the
 *     three AC4 cross-frontmatter consistency warnings.
 *   - Raw: a single CodeMirror buffer with frontmatter + body. Frontmatter
 *     parse errors surface a banner that disables the toggle back to Form
 *     until the user fixes the YAML.
 *
 * STALE_WRITE handling mirrors the 28.4 HookEditor reload/overwrite banner.
 */

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import { HelpCircle, Loader2, Maximize2, X } from 'lucide-react';
import type { Extension } from '@codemirror/state';
import type {
  HarnessCommandCard,
  HarnessCommandFrontmatter,
  HarnessCommandModel,
  HarnessCommandReadResponse,
  HarnessCommandUpdateRequest,
} from '@hammoc/shared';
import { ApiError } from '../../../services/api/client';
import {
  deleteCommand,
  readCommand,
  updateCommand,
} from '../../../services/api/harnessCommandsApi';
import { useHarnessCommandStore } from '../../../stores/harnessCommandStore';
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
import { useHarnessSubscription } from '../../../hooks/useHarnessSubscription';
import { useTheme } from '../../../hooks/useTheme';

const LazyCodeMirror = lazy(() => import('@uiw/react-codemirror'));
const lazyBodyExtensions = (): Promise<Extension[]> =>
  Promise.all([
    import('@codemirror/view').then((m) => m.EditorView.lineWrapping),
    loadMarkdownLanguage(),
    import('./commandTokenHighlight').then((m) => m.commandTokenHighlightExtension),
  ]);

interface Props {
  card: HarnessCommandCard;
  projectSlug: string;
  onClose(): void;
}

type EditorMode = 'form' | 'raw';

const DEBOUNCE_MS = 300;
const ARGUMENT_HINT_DEBOUNCE_MS = 100;
const DESCRIPTION_MAX = 256;

const POSITIONAL_RE = /\$([1-9]\d*)\b/;
const ARGUMENTS_ALL_RE = /\$ARGUMENTS\b/;
const FILE_REF_RE = /(?:^|\s)@([\w./-]+)/;
const BASH_EXEC_RE = /!`[^`]+`/;
const PLUGIN_ROOT_RE = /\$\{CLAUDE_PLUGIN_ROOT\}/;
const ALLOWED_BASH_RE = /\bBash(\s*\(|\b)/;

interface ArgumentHintCheck {
  status: 'ok' | 'invalid';
}

function checkArgumentHint(value: string): ArgumentHintCheck {
  if (!value) return { status: 'ok' };
  // Bracket balance — every `[` must have a matching `]` after it on the same string.
  let depth = 0;
  for (const ch of value) {
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth < 0) return { status: 'invalid' };
    }
  }
  return { status: depth === 0 ? 'ok' : 'invalid' };
}

function basename(p: string): string {
  return p.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
}

/** A part of the screen a save writes. */
type SavePart = 'frontmatter' | 'body' | 'raw';

/** One save — `raw` alone, or the frontmatter and/or the body, written in one request. */
type SaveEdit = Pick<HarnessCommandUpdateRequest, 'frontmatter' | 'body' | 'raw'>;

function partsOf(edit: SaveEdit): SavePart[] {
  if (edit.raw !== undefined) return ['raw'];
  return [
    ...(edit.frontmatter !== undefined ? ['frontmatter' as const] : []),
    ...(edit.body !== undefined ? ['body' as const] : []),
  ];
}

const OFFERED_MODELS: readonly HarnessCommandModel[] = ['inherit', 'sonnet', 'opus', 'haiku'];

/** `seen` plus `model` when it is a model the file names outside the offered aliases. */
function withOffAliasModel(seen: string[], model: string): string[] {
  if (!model || (OFFERED_MODELS as readonly string[]).includes(model) || seen.includes(model)) return seen;
  return [...seen, model];
}

interface FormDrafts {
  description: string;
  argumentHint: string;
  allowedTools: string;
  /** Any model the file names — an offered alias or another one, kept as written (RU-10.1.1 verify6 new-19b). */
  model: string;
}

function draftsFrom(res: HarnessCommandReadResponse): FormDrafts {
  return {
    description: res.frontmatter.description ?? '',
    argumentHint: res.frontmatter['argument-hint'] ?? '',
    allowedTools: res.frontmatter['allowed-tools'] ?? '',
    model: res.frontmatter.model ?? '',
  };
}

function frontmatterFrom(d: FormDrafts): HarnessCommandFrontmatter {
  const fm: HarnessCommandFrontmatter = {};
  if (d.description) fm.description = d.description;
  if (d.argumentHint) fm['argument-hint'] = d.argumentHint;
  if (d.allowedTools) fm['allowed-tools'] = d.allowedTools;
  if (d.model) fm.model = d.model;
  return fm;
}

export function CommandEditor({ card, projectSlug, onClose }: Props) {
  const { t } = useTranslation('settings');
  // Escape closes it like × (RU-11.3 v2 #25).
  useOverlayEscape(true, onClose);
  const reload = useHarnessCommandStore((s) => s.load);
  const notifyChanged = useHarnessCommandStore((s) => s.notifySlashCommandsChanged);
  // The editors follow the app theme: CodeMirror's default light theme paints only a white
  // background, so under the dark theme the inherited light text was unreadable, and the
  // highlights' dark-editor colors never applied (RU-11.1.1 v2 #37).
  const { resolvedTheme } = useTheme();
  const codeMirrorTheme = resolvedTheme === 'dark' ? 'dark' : 'light';

  const [data, setData] = useState<HarnessCommandReadResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<EditorMode>('form');
  const [staleBanner, setStaleBanner] = useState(false);
  const [freshFromDisk, setFreshFromDisk] = useState<HarnessCommandReadResponse | null>(null);
  const [bodyExtensions, setBodyExtensions] = useState<Extension[] | null>(null);
  const [rawParseError, setRawParseError] = useState(false);
  const [showTokenGuide, setShowTokenGuide] = useState(false);
  // Story 30.7 (Task D.1-D.4): see McpEditor for prompt contract.
  const [gitignorePrompt, setGitignorePrompt] = useState<
    | null
    | { siblingRelativePath: string; retry: () => Promise<void> }
  >(null);

  // Form drafts
  const [descriptionDraft, setDescriptionDraft] = useState<string>('');
  const [argHintDraft, setArgHintDraft] = useState<string>('');
  const [allowedToolsDraft, setAllowedToolsDraft] = useState<string>('');
  const [modelDraft, setModelDraft] = useState<string>('');
  // Every model outside the offered aliases this editor has read from the file for this
  // card: picking another alias does not take the one the file named off the list, so it
  // can be picked back (RU-11.1.1 v2 #38).
  const [offAliasModels, setOffAliasModels] = useState<string[]>([]);
  const [bodyDraft, setBodyDraft] = useState<string>('');
  const [rawDraft, setRawDraft] = useState<string>('');
  const [argHintCheck, setArgHintCheck] = useState<ArgumentHintCheck>({ status: 'ok' });

  const isReadOnly = card.scope === 'plugin' || card.isBmadMirror;

  // A save is built from the screen as it is when the save goes out, not from the render
  // that scheduled it (RU-11.1.1 v2 #1); every write runs after the one before it and
  // sends the file generation that one left (#6), whichever closure — the expansion
  // overlay's included (#4) — asked for it.
  const formRef = useRef<FormDrafts>({ description: '', argumentHint: '', allowedTools: '', model: '' });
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
  const argHintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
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

  /**
   * Show `res` in both modes and take its generation — the screen is the file again,
   * except a `heldForm`: a frontmatter held back from the write (#26) stays on screen and
   * dirty, so it goes out once its hint is fixed (RU-11.1.1 v2 verify10 new-C).
   */
  const applyFresh = useCallback((res: HarnessCommandReadResponse, heldForm?: FormDrafts) => {
    const drafts = heldForm ?? draftsFrom(res);
    formRef.current = drafts;
    bodyRef.current = res.body;
    rawRef.current = res.raw;
    dirtyRef.current.clear();
    if (heldForm) dirtyRef.current.add('frontmatter');
    clearSaveTimer();
    generationRef.current = { mtime: res.mtime, version: res.version };
    // The editor now stands on this read: a stale banner about an older disk is over, and
    // its Reload would only put that older read back (RU-11.1.1 v2 verify22 new-A).
    setStaleBanner(false);
    setFreshFromDisk(null);
    setData(res);
    setDescriptionDraft(drafts.description);
    setArgHintDraft(drafts.argumentHint);
    setAllowedToolsDraft(drafts.allowedTools);
    setModelDraft(drafts.model);
    setOffAliasModels((seen) => withOffAliasModel(seen, drafts.model));
    setBodyDraft(res.body);
    setRawDraft(res.raw);
    // The hint check follows the value now on screen — a file read in (open, Reload,
    // Raw→Form) is checked at once, and a check still waiting on older typing is dropped
    // (RU-11.1.1 v2 verify9 new-B).
    if (argHintTimer.current) clearTimeout(argHintTimer.current);
    argHintTimer.current = null;
    setArgHintCheck(checkArgumentHint(drafts.argumentHint));
  }, [clearSaveTimer]);

  /**
   * The save of the screen's `parts` — `raw` alone, else the frontmatter and/or the body.
   * The frontmatter stays unsent while its argument-hint is malformed: it stays dirty and
   * goes out once the hint is fixed (Story 28.5 AC3(a) "save disabled", RU-11.1.1 v2 #26).
   */
  const editOf = useCallback((parts: ReadonlySet<SavePart>): SaveEdit | null => {
    if (parts.has('raw')) return { raw: rawRef.current };
    const sendFrontmatter = parts.has('frontmatter')
      && checkArgumentHint(formRef.current.argumentHint).status === 'ok';
    if (!sendFrontmatter && !parts.has('body')) return null;
    return {
      ...(sendFrontmatter ? { frontmatter: frontmatterFrom(formRef.current) } : {}),
      ...(parts.has('body') ? { body: bodyRef.current } : {}),
    };
  }, []);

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
        const res = await readCommand(card);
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
      const fresh = await readCommand(card).catch(() => null);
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
      const res = await updateCommand(card, {
        ...edit,
        // Overwrite omits the generation → the server skips the STALE_WRITE check.
        ...(force ? {} : { expectedMtime: sent.mtime, expectedVersion: sent.version }),
      });
      if (generationRef.current === sent) generationRef.current = { mtime: res.mtime, version: res.version };
      if (!current()) return false;
      if (seq === editSeqRef.current) {
        // A part held back (a malformed argument-hint's frontmatter — #26) stays dirty;
        // the raw file is the whole file.
        if (edit.raw !== undefined) dirtyRef.current.clear();
        else for (const part of partsOf(edit)) dirtyRef.current.delete(part);
      }
      lastWriteOkRef.current = true;
      if (edit.raw !== undefined) setRawParseError(false);
      setStaleBanner(false);
      setFreshFromDisk(null);
      setError(null);
      notifyChanged();
      void reload(projectSlug);
      return true;
    } catch (err) {
      if (!current()) return false;
      lastWriteOkRef.current = false;
      // The refused parts are still on screen and still not on disk (Overwrite cleared them
      // when it took the screen).
      for (const part of partsOf(edit)) dirtyRef.current.add(part);
      if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
        const fresh = await readCommand(card).catch(() => null);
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
      // Story 30.7 (Task C.2): server hard-blocked because the command
      // file is git-tracked and contains a plaintext secret. Open the
      // cross-panel dialog with the command domain's label + a real
      // env-ref routing callback. The callback hits
      // `POST /api/harness/commands/replace-secret-with-env-ref` which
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
            let fresh: HarnessCommandReadResponse | null = null;
            let sent: SaveEdit | null = null;
            for (;;) {
              const seq = editSeqRef.current;
              const held = editOf(dirtyRef.current);
              if (!held) break;
              sent = held;
              const { mtime, version } = generationRef.current;
              const result = await routeToLocal({
                domain: 'command',
                projectSlug,
                card: { relativePath: card.relativePath, expectedMtime: mtime, expectedVersion: version },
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
                  const disk = await readCommand(card).catch(() => null);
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
              fresh = await readCommand(card).catch(() => null);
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
              // A frontmatter left out of the write (malformed hint — #26) is not in the
              // file read back: the screen keeps it instead of taking the file's.
              const heldForm = sent && sent.raw === undefined && sent.frontmatter === undefined
                && dirtyRef.current.has('frontmatter')
                ? formRef.current
                : undefined;
              boundaryRef.current += 1;
              applyFresh(fresh, heldForm);
              lastWriteOkRef.current = true;
            }
            notifyChanged();
            void reload(projectSlug);
          });
        };
        let chosen = false;
        const dialog: SecretOnSharedDialogPayload = {
          origin: 'command',
          targetPath:
            details.relativePath
            ?? (card.scope === 'project'
              ? `.claude/commands/${card.relativePath}`
              : `~/.claude/commands/${card.relativePath}`),
          secretLocations: locations,
          actionLabelKey: getActionLabelKey('command'),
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
    if (patch.argumentHint !== undefined) setArgHintDraft(next.argumentHint);
    if (patch.allowedTools !== undefined) setAllowedToolsDraft(next.allowedTools);
    if (patch.model !== undefined) setModelDraft(next.model);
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
      label: `${card.slashName} — ${t('harness.command.editor.bodyTitle', { defaultValue: 'Body (markdown)' })}`,
      content: bodyDraft,
      isMarkdown: true,
      readOnly: isReadOnly,
      projectSlug,
      onChange: editBody,
    });
  };

  const expandRaw = () => {
    useTextExpansionStore.getState().open({
      label: `${card.slashName} — ${t('harness.command.editor.rawTitle', { defaultValue: 'Raw' })}`,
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
    // A held-back frontmatter (#26) would be replaced by the file's — fix the hint first.
    if (mode === 'form' && checkArgumentHint(formRef.current.argumentHint).status !== 'ok') return;
    setIsLoading(true);
    await flushPendingSave();
    if (lastWriteOkRef.current) {
      await enqueue(async () => {
        try {
          applyFresh(await readCommand(card));
          setMode(next);
        } catch (err) {
          setError(err instanceof ApiError ? err.message : (err as Error).message);
        }
      });
    }
    setIsLoading(false);
  };

  const handleArgHintChange = (value: string) => {
    if (argHintTimer.current) clearTimeout(argHintTimer.current);
    argHintTimer.current = setTimeout(() => {
      setArgHintCheck(checkArgumentHint(value));
    }, ARGUMENT_HINT_DEBOUNCE_MS);
    editForm({ argumentHint: value });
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
    // A malformed argument-hint is not written by Overwrite either — its frontmatter stays
    // dirty until fixed (#26).
    const hintOk = checkArgumentHint(formRef.current.argumentHint).status === 'ok';
    if (mode !== 'raw' && !hintOk) dirtyRef.current.add('frontmatter');
    const edit: SaveEdit = mode === 'raw'
      ? { raw: rawRef.current }
      : { ...(hintOk ? { frontmatter: frontmatterFrom(formRef.current) } : {}), body: bodyRef.current };
    await enqueue(async () => {
      if (boundary !== boundaryRef.current) return;
      if (disk) generationRef.current = { mtime: disk.mtime, version: disk.version };
      await saveNowRef.current(edit, boundary, seq, true);
    });
  };

  const handleDelete = async () => {
    if (isReadOnly) return;
    // The scope slot shows the badge word ("Project" / "Global"), not the raw scope id.
    const scope = t(`harness.command.scopeBadge.${card.scope}`);
    if (!window.confirm(
      t('harness.command.editor.delete.confirm', {
        slashName: card.slashName,
        scope,
        defaultValue: `Delete ${card.slashName} from ${scope}?`,
      }),
    )) {
      return;
    }
    boundaryRef.current += 1;
    clearSaveTimer();
    dirtyRef.current.clear();
    await enqueue(async () => {
      try {
        const { mtime, version } = generationRef.current;
        await deleteCommand({
          scope: card.scope as 'project' | 'user',
          projectSlug: card.projectSlug,
          relativePath: card.relativePath,
          expectedMtime: mtime,
          expectedVersion: version,
        });
        notifyChanged();
        await reload(projectSlug);
        onClose();
      } catch (err) {
        setError(err instanceof ApiError ? err.message : (err as Error).message);
      }
    });
  };

  const consistencyWarnings = useMemo(() => {
    const warnings: Array<'argumentsWithoutHint' | 'bashWithoutAllowedTool' | 'pluginRootInNonPlugin'> = [];
    const hasArgs = POSITIONAL_RE.test(bodyDraft) || ARGUMENTS_ALL_RE.test(bodyDraft);
    if (hasArgs && !argHintDraft) warnings.push('argumentsWithoutHint');
    if (BASH_EXEC_RE.test(bodyDraft) && !ALLOWED_BASH_RE.test(allowedToolsDraft)) {
      warnings.push('bashWithoutAllowedTool');
    }
    if (PLUGIN_ROOT_RE.test(bodyDraft) && card.scope !== 'plugin') {
      warnings.push('pluginRootInNonPlugin');
    }
    return warnings;
  }, [allowedToolsDraft, argHintDraft, bodyDraft, card.scope]);

  const tokenClasses = useMemo(() => {
    return {
      args: POSITIONAL_RE.test(bodyDraft),
      argumentsAll: ARGUMENTS_ALL_RE.test(bodyDraft),
      fileRefs: FILE_REF_RE.test(bodyDraft),
      bashExec: BASH_EXEC_RE.test(bodyDraft),
      pluginRoot: PLUGIN_ROOT_RE.test(bodyDraft),
    };
  }, [bodyDraft]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('harness.command.editor.frontmatterTitle', { defaultValue: 'Edit slash command' })}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl max-h-[85vh] overflow-y-auto rounded-lg bg-white dark:bg-gray-900 p-5 shadow-lg flex flex-col gap-4"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100 font-mono truncate">
              {card.slashName}
            </h2>
            {card.isBmadMirror && (
              <span
                className="inline-flex items-center text-xs px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200"
                title={t('harness.command.bmadMirrorMarker', {
                  defaultValue: '.bmad-core mirror — managed by BMad v4',
                })}
              >
                .bmad-core
              </span>
            )}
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

        {card.isBmadMirror && (
          <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-100">
            {t('harness.command.editor.bmadMirrorReadOnly', {
              defaultValue: 'This file is a .bmad-core mirror — edit via /BMad agent commands instead.',
            })}
          </div>
        )}

        {staleBanner && (
          <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-100 flex items-center justify-between gap-2">
            <span>
              {/* Shown by a refused save and by a watcher event alike, and the screen keeps the
                  draft either way — so the sentence names neither (RU-11.1.1 v2 verify16 new-B). */}
              {t('harness.command.editor.staleBanner', {
                defaultValue: 'This command was changed externally. Your edits are still on screen — reload from disk or overwrite with your edits.',
              })}
            </span>
            <span className="flex gap-2">
              <button type="button" onClick={handleReload} className="underline">
                {t('harness.command.editor.staleReload', { defaultValue: 'Reload' })}
              </button>
              <button type="button" onClick={handleOverwrite} className="underline">
                {t('harness.command.editor.staleOverwrite', { defaultValue: 'Overwrite' })}
              </button>
            </span>
          </div>
        )}

        {rawParseError && (
          <div role="alert" className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-xs text-red-900 dark:text-red-100">
            {t('harness.command.editor.rawParseError', {
              defaultValue: 'Frontmatter cannot be parsed — fix the YAML to return to Form mode.',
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

        <div className="flex items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => void switchMode('form')}
            disabled={rawParseError}
            data-testid="cmd-mode-form"
            className={`px-2 py-1 rounded-md ${mode === 'form' ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-200' : 'text-gray-600 dark:text-gray-400'}`}
          >
            {t('harness.command.editor.formToggle')}
          </button>
          <button
            type="button"
            onClick={() => void switchMode('raw')}
            disabled={mode === 'form' && argHintCheck.status === 'invalid'}
            data-testid="cmd-mode-raw"
            className={`px-2 py-1 rounded-md ${mode === 'raw' ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-200' : 'text-gray-600 dark:text-gray-400'}`}
          >
            {t('harness.command.editor.rawToggle', { defaultValue: 'Raw' })}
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
                {t('harness.command.editor.frontmatterTitle', { defaultValue: 'Frontmatter' })}
              </legend>
              <label className="flex flex-col gap-1">
                <span className="text-xs text-gray-700 dark:text-gray-300">
                  {t('harness.command.editor.descriptionLabel', { defaultValue: 'Description' })}
                </span>
                <input
                  type="text"
                  value={descriptionDraft}
                  onChange={(e) => editForm({ description: e.target.value })}
                  data-testid="cmd-frontmatter-description"
                  className="rounded border border-gray-300 dark:border-gray-700 px-2 py-1 bg-white dark:bg-gray-800"
                />
                {descriptionDraft.length > DESCRIPTION_MAX && (
                  <span data-testid="cmd-description-too-long" className="text-xs text-amber-700 dark:text-amber-300">
                    {t('harness.command.editor.descriptionTooLong', {
                      defaultValue: 'Description longer than 256 characters may be truncated in the palette preview.',
                    })}
                  </span>
                )}
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs text-gray-700 dark:text-gray-300">
                  {t('harness.command.editor.argumentHintLabel', { defaultValue: 'Argument hint' })}
                </span>
                <input
                  type="text"
                  value={argHintDraft}
                  onChange={(e) => handleArgHintChange(e.target.value)}
                  placeholder="[arg1] [arg2]"
                  data-testid="cmd-frontmatter-argument-hint"
                  aria-invalid={argHintCheck.status === 'invalid' ? 'true' : 'false'}
                  className="rounded border border-gray-300 dark:border-gray-700 px-2 py-1 bg-white dark:bg-gray-800 font-mono text-xs"
                />
                {argHintCheck.status === 'invalid' && (
                  <span data-testid="cmd-argument-hint-invalid" className="text-xs text-red-600 dark:text-red-400">
                    {t('harness.command.editor.argumentHint.invalidPlaceholder', {
                      defaultValue: 'Use [name] placeholder format only — unbalanced brackets detected.',
                    })}{' '}
                    {t('harness.command.editor.argumentHint.notSaved', {
                      defaultValue: 'The frontmatter is not saved until this is fixed.',
                    })}
                  </span>
                )}
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs text-gray-700 dark:text-gray-300">
                  {t('harness.command.editor.allowedToolsLabel', { defaultValue: 'Allowed tools' })}
                </span>
                <textarea
                  value={allowedToolsDraft}
                  onChange={(e) => editForm({ allowedTools: e.target.value })}
                  rows={2}
                  placeholder="Read, Edit, Bash(git:*)"
                  data-testid="cmd-frontmatter-allowed-tools"
                  className="rounded border border-gray-300 dark:border-gray-700 px-2 py-1 bg-white dark:bg-gray-800 font-mono text-xs"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs text-gray-700 dark:text-gray-300">
                  {t('harness.command.editor.modelLabel', { defaultValue: 'Model' })}
                </span>
                <select
                  value={modelDraft}
                  onChange={(e) => editForm({ model: e.target.value })}
                  data-testid="cmd-frontmatter-model"
                  className="rounded border border-gray-300 dark:border-gray-700 px-2 py-1 bg-white dark:bg-gray-800"
                >
                  <option value="">—</option>
                  {/* A model the file names outside the offered aliases stays selectable as
                      written — also after another alias was picked (#38). */}
                  {withOffAliasModel(offAliasModels, modelDraft).map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                  <option value="inherit">inherit</option>
                  <option value="sonnet">sonnet</option>
                  <option value="opus">opus</option>
                  <option value="haiku">haiku</option>
                </select>
              </label>
            </fieldset>

            {consistencyWarnings.length > 0 && (
              <div role="status" data-testid="cmd-consistency-warnings" className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-100">
                <ul className="list-disc ml-4">
                  {consistencyWarnings.map((w) => (
                    <li key={w} data-warning={w}>
                      {t(`harness.command.editor.warnings.${w}`, {
                        defaultValue:
                          w === 'argumentsWithoutHint'
                            ? 'This command uses $1 / $ARGUMENTS but argument-hint is unset.'
                            : w === 'bashWithoutAllowedTool'
                              ? 'This command uses !`...` shell execution but allowed-tools does not include Bash.'
                              : '${CLAUDE_PLUGIN_ROOT} only resolves in plugin bundles.',
                      })}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-100">
                  {t('harness.command.editor.bodyTitle', { defaultValue: 'Body (markdown)' })}
                </h3>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={expandBody}
                    aria-label={t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                    title={t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                    data-testid="cmd-body-expand"
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs rounded border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"
                  >
                    <Maximize2 className="w-3 h-3" />
                    {t('editor.expand', { ns: 'common', defaultValue: 'Expand' })}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowTokenGuide((v) => !v)}
                    aria-expanded={showTokenGuide}
                    aria-controls="cmd-token-guide-drawer"
                    data-testid="cmd-token-guide-toggle"
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs rounded text-gray-600 hover:text-blue-700 dark:text-gray-300 dark:hover:text-blue-300"
                    title={t('harness.command.editor.tokenGuide.title', {
                      defaultValue: 'Dynamic substitution tokens',
                    })}
                  >
                    <HelpCircle className="w-3.5 h-3.5" />
                    <span>
                      {t('harness.command.editor.tokenGuide.title', {
                        defaultValue: 'Dynamic substitution tokens',
                      })}
                    </span>
                  </button>
                </div>
              </div>
              {showTokenGuide && (
                <div
                  id="cmd-token-guide-drawer"
                  data-testid="cmd-token-guide-drawer"
                  role="region"
                  aria-label={t('harness.command.editor.tokenGuide.title', {
                    defaultValue: 'Dynamic substitution tokens',
                  })}
                  className="rounded-md border border-blue-200 dark:border-blue-800 bg-blue-50/60 dark:bg-blue-950/40 px-3 py-2 text-xs text-gray-800 dark:text-gray-100"
                >
                  <ul className="space-y-1">
                    <li>
                      <code className="cm-cmd-token cm-cmd-token-args font-mono">$1, $2</code>
                      <span className="ml-1 text-gray-700 dark:text-gray-300">
                        — {t('harness.command.editor.tokenGuide.positionalArgs', {
                          defaultValue: 'first/second positional argument from the slash command',
                        })}
                      </span>
                    </li>
                    <li>
                      <code className="cm-cmd-token cm-cmd-token-argumentsAll font-mono">$ARGUMENTS</code>
                      <span className="ml-1 text-gray-700 dark:text-gray-300">
                        — {t('harness.command.editor.tokenGuide.argumentsAll', {
                          defaultValue: 'full argument string passed to the command',
                        })}
                      </span>
                    </li>
                    <li>
                      <code className="cm-cmd-token cm-cmd-token-fileRefs font-mono">@path/to/file</code>
                      <span className="ml-1 text-gray-700 dark:text-gray-300">
                        — {t('harness.command.editor.tokenGuide.fileRefs', {
                          defaultValue: 'inserts file contents at runtime',
                        })}
                      </span>
                    </li>
                    <li>
                      <code className="cm-cmd-token cm-cmd-token-bashExec font-mono">!`command`</code>
                      <span className="ml-1 text-gray-700 dark:text-gray-300">
                        — {t('harness.command.editor.tokenGuide.bashExec', {
                          defaultValue: 'executes a shell command and inserts the output',
                        })}
                      </span>
                    </li>
                    <li>
                      <code className="cm-cmd-token cm-cmd-token-pluginRoot font-mono">{'${CLAUDE_PLUGIN_ROOT}'}</code>
                      <span className="ml-1 text-gray-700 dark:text-gray-300">
                        — {t('harness.command.editor.tokenGuide.pluginRoot', {
                          defaultValue: 'plugin bundle root (plugin commands only)',
                        })}
                      </span>
                    </li>
                  </ul>
                  <a
                    href="https://docs.claude.com/en/docs/claude-code/slash-commands"
                    target="_blank"
                    rel="noreferrer"
                    className="mt-2 inline-block text-blue-700 dark:text-blue-300 underline"
                  >
                    {t('harness.command.editor.tokenGuide.docsLink', {
                      defaultValue: 'Official documentation',
                    })}
                  </a>
                </div>
              )}
              <div
                data-testid="cmd-body-tokens"
                data-uses-args={tokenClasses.args ? 'true' : 'false'}
                data-uses-arguments-all={tokenClasses.argumentsAll ? 'true' : 'false'}
                data-uses-file-refs={tokenClasses.fileRefs ? 'true' : 'false'}
                data-uses-bash-exec={tokenClasses.bashExec ? 'true' : 'false'}
                data-uses-plugin-root={tokenClasses.pluginRoot ? 'true' : 'false'}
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
                data-testid="cmd-raw-expand"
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
                  data-testid="cmd-raw-editor"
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
              {t('harness.command.editor.delete.label', { defaultValue: 'Delete command' })}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
