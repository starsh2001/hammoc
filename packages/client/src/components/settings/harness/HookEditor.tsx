/**
 * Story 28.4: Hook editor modal.
 *
 * Two-mode editor:
 *   - Form: 9-event dropdown + matcher (regex live-validated) + type radio
 *           (`command` | `prompt` — prompt may be disabled by spike result) +
 *           multi-line body + timeout. PreToolUse + command shows an extra
 *           collapsible "decision builder" panel that emits a single
 *           `printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse",...}}'` snippet.
 *   - Raw : single hook entry + parent matcher group, JSON-encoded.
 *
 * 300ms debounced auto-save with STALE_WRITE reload/overwrite resolution. New
 * hooks (no card yet) use the manual "Save" button via createHook; existing
 * hooks auto-save through updateHook.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import type {
  HarnessExternalChangeEvent,
  HarnessHookCard,
  HarnessHookConfig,
  HarnessHookEvent,
  HarnessHookReadResponse,
  HarnessHookSourceLocation,
  HarnessHookType,
  HarnessHookUpdateRequest,
  HarnessHookUpdateResponse,
} from '@hammoc/shared';
import { HARNESS_HOOK_EVENTS } from '@hammoc/shared';
import { ApiError } from '../../../services/api/client';
import {
  createHook,
  deleteHook,
  listHooks,
  readHook,
  updateHook,
} from '../../../services/api/harnessHooksApi';
import { useHarnessHookStore } from '../../../stores/harnessHookStore';
import { useSecretOnSharedDialogStore } from '../../../stores/secretOnSharedDialogStore';
import {
  getActionLabelKey,
  routeToLocal,
  appendGitignorePattern,
  describeSiblingNotIgnorable,
  REQUIRED_LOCAL_PATTERN,
} from '../../../services/secretOnSharedRouter';
import { getSocket } from '../../../services/socket';
import { EditorDeleteConfirm } from './EditorDeleteConfirm';

interface ExistingProps {
  card: HarnessHookCard;
  createForEvent?: never;
  projectSlug: string;
  /** Story 31.2 (AC3.b): true when this entry is managed by the context builder. */
  managedByContextBuilder?: boolean;
  onClose(): void;
}

interface CreateProps {
  card?: never;
  createForEvent: HarnessHookEvent;
  projectSlug: string;
  onClose(): void;
}

type Props = ExistingProps | CreateProps;

const DEBOUNCE_MS = 300;
const MATCHER_DEBOUNCE_MS = 100;

type PreToolUseDecision = 'allow' | 'deny' | 'ask';

/**
 * A shell line printing a PreToolUse decision the way the engine reads one: `hookEventName`
 * is required and the reason is `permissionDecisionReason` — without them the engine logs a
 * validation error and drops the decision, so the tool runs anyway (RU-11.1.2 #22).
 */
function decisionSnippet(decision: PreToolUseDecision, reason?: string, updatedInput?: unknown): string {
  const output: Record<string, unknown> = { hookEventName: 'PreToolUse', permissionDecision: decision };
  if (reason) output.permissionDecisionReason = reason;
  if (updatedInput !== undefined) output.updatedInput = updatedInput;
  // A `'` in the reason or input must not end the shell quote (RU-11.1.2 #13). `printf '%s\n'`
  // prints its argument as is — the engine runs hooks with `/bin/sh`, and the `echo` of dash
  // (Debian, the Docker image) and macOS turns the JSON's `\n`, `\\`, `\t` into the characters
  // they name, so a reason with a line break or an input with a backslash came out as broken
  // JSON or another value and the decision was dropped (RU-11.1.2 verify5 #22).
  return `printf '%s\\n' ${shellSingleQuote(JSON.stringify({ hookSpecificOutput: output }))}`;
}

const PRE_TOOL_USE_TEMPLATES: Record<PreToolUseDecision, string> = {
  allow: decisionSnippet('allow'),
  deny: decisionSnippet('deny', 'reason'),
  ask: decisionSnippet('ask'),
};

/**
 * The decision line in front of an existing body. The engine reads the hook's whole stdout
 * as one JSON document — anything the body prints beside it turns the output into plain
 * text and the decision is lost without a trace — so the body still runs, its stdout sent
 * to stderr (RU-11.1.2 #22).
 */
function prependDecision(snippet: string, body: string): string {
  return body.trim() === '' ? snippet : `${snippet}\n{\n${body}\n} >&2`;
}

function basename(p: string): string {
  return p.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
}

/** The form's fields as a hook config — null while the body is empty. */
function buildHookConfig(type: HarnessHookType, body: string, timeout: string): HarnessHookConfig | null {
  if (!body) return null;
  const config: HarnessHookConfig = { type };
  if (type === 'command') config.command = body;
  else config.prompt = body;
  if (timeout.trim() !== '') {
    const n = Number.parseInt(timeout, 10);
    if (Number.isFinite(n) && n >= 0) config.timeout = n;
  }
  return config;
}

/** Identity of the form fields a save writes — equal keys mean nothing to save. */
function configKey(config: HarnessHookConfig | null): string {
  return JSON.stringify(config ? [config.type, config.command ?? config.prompt ?? '', config.timeout ?? null] : null);
}

/** `configKey` of a config read from disk, through the same form conversion a draft takes. */
function diskConfigKey(config: HarnessHookConfig): string {
  return configKey(buildHookConfig(
    config.type,
    config.command ?? config.prompt ?? '',
    config.timeout !== undefined ? String(config.timeout) : '',
  ));
}

/** The hook fields the form owns — the server's form save replaces these and keeps the rest. */
const FORM_FIELDS = ['type', 'command', 'prompt', 'timeout'] as const;

interface RawHook {
  matcher?: unknown;
  hooks: [Record<string, unknown>];
}

function parseRawHookText(raw: string): RawHook | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const hooks = (parsed as { hooks?: unknown }).hooks;
    if (!Array.isArray(hooks) || hooks.length !== 1) return null;
    const entry = hooks[0] as unknown;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    return parsed as RawHook;
  } catch {
    return null;
  }
}

/** The form drafts a raw `{ matcher?, hooks: [<hook>] }` text stands for — null when it does not parse. */
function formDraftsFromRaw(raw: string): { matcher: string; type: HarnessHookType; body: string; timeout: string } | null {
  const parsed = parseRawHookText(raw);
  if (!parsed) return null;
  const entry = parsed.hooks[0];
  const type: HarnessHookType = entry.type === 'prompt' ? 'prompt' : 'command';
  const body = type === 'command' ? entry.command : entry.prompt;
  return {
    matcher: typeof parsed.matcher === 'string' ? parsed.matcher : '',
    type,
    body: typeof body === 'string' ? body : '',
    timeout: typeof entry.timeout === 'number' ? String(entry.timeout) : '',
  };
}

/**
 * The raw text with the form's fields written into it the way the server's form save
 * merges them — the hook's other fields stay (RU-11.1.2 #4).
 */
function patchRawHook(raw: string, config: HarnessHookConfig | null, matcher: string): string {
  const parsed = parseRawHookText(raw);
  if (!parsed) return raw;
  const entry: Record<string, unknown> = { ...parsed.hooks[0] };
  if (config) {
    for (const field of FORM_FIELDS) {
      if (config[field] !== undefined) entry[field] = config[field];
      else delete entry[field];
    }
  }
  const next: Record<string, unknown> = { ...parsed, hooks: [entry] };
  if (matcher === '') delete next.matcher;
  else next.matcher = matcher;
  // Nothing changed — the text stays as the user or the server wrote it.
  if (JSON.stringify(next) === JSON.stringify(parsed)) return raw;
  return JSON.stringify(next, null, 2);
}

/**
 * A raw text's hook part, its group matcher left out — two texts with the same key differ in
 * the matcher at most. A text that does not parse is its own key.
 */
function rawHookKey(raw: string): string {
  const parsed = parseRawHookText(raw);
  if (!parsed) return raw;
  const { matcher: _matcher, ...rest } = parsed;
  return JSON.stringify(rest);
}

/** Single-quotes `text` for a POSIX shell — a `'` inside closes, escapes and reopens the quote. */
function shellSingleQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * What the editor knows its hook to be on disk — its group's matcher and the fields the
 * panel reads. Hooks carry no id, so "Overwrite" finds its hook again by these instead of
 * trusting a position an outside edit may have shifted (RU-11.1.2 #11).
 */
interface KnownHook {
  matcher: string;
  config: HarnessHookConfig | null;
}

function knownHook(matcher: unknown, config: HarnessHookConfig | null): KnownHook {
  return { matcher: typeof matcher === 'string' ? matcher : '', config };
}

function knownHookKey(known: KnownHook): string {
  const c = known.config;
  return JSON.stringify([known.matcher, c?.type ?? null, c?.command ?? null, c?.prompt ?? null, c?.timeout ?? null]);
}

/** The hook a raw text stands for, its fields read the way the server reads a hook entry. */
function knownHookFromRaw(raw: string): KnownHook | null {
  const parsed = parseRawHookText(raw);
  if (!parsed) return null;
  const entry = parsed.hooks[0];
  let config: HarnessHookConfig | null = null;
  if (entry.type === 'command' || entry.type === 'prompt') {
    config = { type: entry.type };
    if (typeof entry.command === 'string') config.command = entry.command;
    if (typeof entry.prompt === 'string') config.prompt = entry.prompt;
    if (typeof entry.timeout === 'number' && Number.isFinite(entry.timeout)) config.timeout = entry.timeout;
  }
  return knownHook(parsed.matcher, config);
}

/**
 * The save the disk refused, for "Overwrite" to send again (#10). `rawHook` is a Raw text
 * saved by the Form/Raw switch: it writes the hook only and keeps the group matcher on disk
 * (verify25 신규-A), so its retry does too (verify26 신규-A).
 */
type StaleKind = 'config' | 'matcher' | 'raw' | 'rawHook';

export function HookEditor(props: Props) {
  const { t } = useTranslation('settings');
  const reload = useHarnessHookStore((s) => s.load);
  // A written hook, like a toggled one, takes effect from the next user message — the panel
  // says so with the same banner (RU-11.1.2 #23).
  const announceWritten = useHarnessHookStore((s) => s.showFreshSpawnBanner);
  const promptTypeSupport = useHarnessHookStore((s) => s.promptTypeSupport);

  const isCreateMode = !props.card;
  const card = props.card;
  const managedByContextBuilder = !isCreateMode && (props as ExistingProps).managedByContextBuilder === true;

  const [event, setEvent] = useState<HarnessHookEvent>(
    isCreateMode ? props.createForEvent : card!.event,
  );
  const [matcher, setMatcher] = useState<string>(card?.matcher ?? '');
  const [type, setType] = useState<HarnessHookType>(card?.config.type ?? 'command');
  const [bodyDraft, setBodyDraft] = useState<string>(
    card?.config.command ?? card?.config.prompt ?? '',
  );
  const [timeoutDraft, setTimeoutDraft] = useState<string>(
    card?.config.timeout !== undefined ? String(card.config.timeout) : '',
  );

  const [matcherError, setMatcherError] = useState<string | null>(null);
  const [bodyError, setBodyError] = useState<string | null>(null);

  const [mode, setMode] = useState<'form' | 'raw'>('form');
  const [rawDraft, setRawDraft] = useState<string>('');
  const [rawParseError, setRawParseError] = useState(false);

  const [mtime, setMtime] = useState<string>(card?.mtime ?? '');
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Story 30.7 (Task D.1-D.4): see McpEditor for prompt contract.
  const [gitignorePrompt, setGitignorePrompt] = useState<
    | null
    | { siblingRelativePath: string; retry: () => Promise<void> }
  >(null);
  const [staleBanner, setStaleBanner] = useState(false);
  const [freshFromDisk, setFreshFromDisk] = useState<{
    matcher?: string;
    config: HarnessHookConfig;
    raw: string;
    mtime: string;
    version?: string;
    // Where it was read — the hook's position now, which an outside edit may have moved (#11).
    at: HarnessHookSourceLocation;
    // The size of its group, when the hook list was read to place it (RU-11.1.2 v2 #44).
    groupSize?: number;
  } | null>(null);
  // The save the disk version refused — "Overwrite" sends that one again (RU-11.1.2 #10).
  const [staleKind, setStaleKind] = useState<StaleKind | null>(null);
  // "Overwrite" found no single hook on disk matching the one being edited (#11).
  const [targetMissing, setTargetMissing] = useState(false);

  // Where the hook sits now. An "only this hook" matcher save moves it into a new group,
  // and every later read and write follows it there (RU-11.1.2 #1).
  const [loc, setLoc] = useState<HarnessHookSourceLocation | undefined>(card);

  const [splitFromGroup, setSplitFromGroup] = useState(false);
  const [siblingsBanner, setSiblingsBanner] = useState<number | null>(null);

  const [decisionPanelOpen, setDecisionPanelOpen] = useState(false);
  const [decisionMode, setDecisionMode] = useState<PreToolUseDecision>('allow');
  const [decisionReason, setDecisionReason] = useState('');
  const [decisionUpdatedInput, setDecisionUpdatedInput] = useState('');
  const [decisionUpdatedInputError, setDecisionUpdatedInputError] = useState<string | null>(null);
  const [decisionInsertMode, setDecisionInsertMode] = useState<'prepend' | 'replace'>('prepend');

  const [siblingCount, setSiblingCount] = useState<number>(0);

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const matcherDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Writes run one at a time, each with the file generation and position the one before
  // it left — an edit typed while a save is in flight no longer goes out with the mtime
  // that save replaced (RU-11.1.2 #9).
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const mtimeRef = useRef<string>(card?.mtime ?? '');
  // RU-15.1 v2 #3: the content version of the file as last read or written — sent with
  // the mtime so a write that kept the mtime (coarse-mtime volume) is still caught.
  // Absent from an older server: the mtime alone then guards, as before.
  const versionRef = useRef<string | undefined>(card?.version);
  const locRef = useRef<HarnessHookSourceLocation | undefined>(card);
  // The form fields as last read or queued for writing — the auto-save sends only a change
  // from them, so opening the editor or switching modes writes nothing (RU-11.1.2 #4, #6).
  const queuedKeyRef = useRef<string | null>(card ? diskConfigKey(card.config) : null);
  // A form change waiting out the debounce — sent at once on close or a switch to Raw (#8).
  const pendingConfigRef = useRef<HarnessHookConfig | null>(null);
  // The Raw text as it stood on disk when Raw was entered or last read or written — a switch
  // to the form saves a Raw edit that differs from it whole (RU-11.1.2 v2 #48).
  const rawBaselineRef = useRef('');
  // The hook as last read or written — what "Overwrite" looks for on disk (#11).
  const knownRef = useRef<KnownHook | null>(card ? knownHook(card.matcher, card.config) : null);
  // How many hooks its matcher group held as last seen (RU-11.1.2 v2 #44): an outside delete
  // of the edited hook shrinks the group, a change in place does not. Unknown from an older
  // server that sends no group size.
  const knownGroupSizeRef = useRef<number | undefined>(card?.groupHookCount);

  const isReadOnly = card?.scope === 'plugin';

  const adoptGeneration = useCallback((nextMtime: string, nextVersion: string | undefined) => {
    mtimeRef.current = nextMtime;
    versionRef.current = nextVersion;
    setMtime(nextMtime);
  }, []);

  // The hook now sits in the group the server extracted it into.
  const followSplit = useCallback((from: HarnessHookSourceLocation, res: HarnessHookUpdateResponse) => {
    if (typeof res.newGroupIndex !== 'number' || typeof res.newHookIndex !== 'number') return;
    const next = { ...from, groupIndex: res.newGroupIndex, hookIndex: res.newHookIndex };
    locRef.current = next;
    knownGroupSizeRef.current = 1;
    setLoc(next);
    setSplitFromGroup(false);
    toast.success(t('harness.hook.editor.matcher.applyOption.afterSplitToast'));
  }, [t]);

  const moveTo = useCallback((next: HarnessHookSourceLocation) => {
    locRef.current = next;
    setLoc(next);
  }, []);

  const enqueueWrite = useCallback((run: () => Promise<void>): Promise<void> => {
    const next = writeChainRef.current.then(run);
    writeChainRef.current = next.catch(() => {});
    return next;
  }, []);

  // --- Initial load (existing card) ----------------------------------------

  useEffect(() => {
    if (isCreateMode || !card) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await readHook(card);
        if (cancelled) return;
        setMatcher(res.matcher ?? '');
        setType(res.config.type);
        setBodyDraft(res.config.command ?? res.config.prompt ?? '');
        setTimeoutDraft(res.config.timeout !== undefined ? String(res.config.timeout) : '');
        queuedKeyRef.current = diskConfigKey(res.config);
        knownRef.current = knownHook(res.matcher, res.config);
        adoptGeneration(res.mtime, res.version);
        rawBaselineRef.current = res.raw;
        setRawDraft(res.raw);
      } catch (err) {
        // 404 — card was deleted externally. Surface the error and bail out.
        setSaveError(err instanceof ApiError ? err.message : (err as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [adoptGeneration, card, isCreateMode]);

  // --- Sibling count discovery (existing card, edit mode) ------------------
  // Pulled from the store's cardsByEvent — count cards in the same matcher
  // group (same scope + projectSlug + file + groupIndex) excluding ourselves. A turned-off
  // hook's coordinates index the backup file, so its group numbers are that file's — a
  // card of the other file at the same number is no sibling (RU-11.1.2 #28 신규-A).
  // The group may also hold hooks the panel lists no card for (`http`, `agent`) — the
  // server's group size counts them, as the matcher save does (RU-11.1.2 #37); counting
  // the cards is the fallback for an older server that sends no size.
  const cardsForEvent = useHarnessHookStore((s) => s.cardsByEvent[event] ?? []);
  useEffect(() => {
    if (isCreateMode || !loc) return;
    const sameGroup = cardsForEvent.filter(
      (c) =>
        c.scope === loc.scope &&
        (c.projectSlug ?? '') === (loc.projectSlug ?? '') &&
        c.disabledByBackup === loc.disabledByBackup &&
        c.groupIndex === loc.groupIndex,
    );
    const self = sameGroup.find((c) => c.hookIndex === loc.hookIndex);
    // The list still has the edited hook where it is: its group size is the one now known.
    const known = knownRef.current;
    if (
      self &&
      typeof self.groupHookCount === 'number' &&
      known &&
      knownHookKey(knownHook(self.matcher, self.config)) === knownHookKey(known)
    ) {
      knownGroupSizeRef.current = self.groupHookCount;
    }
    const siblings =
      typeof self?.groupHookCount === 'number'
        ? Math.max(0, self.groupHookCount - 1)
        : sameGroup.filter((c) => c.hookIndex !== loc.hookIndex).length;
    setSiblingCount(siblings);
  }, [cardsForEvent, loc, isCreateMode]);

  // --- Matcher live validation --------------------------------------------

  const validateMatcher = useCallback((value: string) => {
    if (value === '') {
      setMatcherError(null);
      return true;
    }
    try {
      // eslint-disable-next-line no-new
      new RegExp(value);
      setMatcherError(null);
      return true;
    } catch {
      setMatcherError(t('harness.hook.editor.matcher.invalidRegex'));
      return false;
    }
  }, [t]);

  useEffect(() => {
    if (matcherDebounceRef.current) clearTimeout(matcherDebounceRef.current);
    matcherDebounceRef.current = setTimeout(() => {
      validateMatcher(matcher);
    }, MATCHER_DEBOUNCE_MS);
    return () => {
      if (matcherDebounceRef.current) clearTimeout(matcherDebounceRef.current);
    };
  }, [matcher, validateMatcher]);

  // --- Body validation -----------------------------------------------------

  useEffect(() => {
    if (!bodyDraft) {
      setBodyError(
        type === 'command'
          ? t('harness.hook.editor.required.command')
          : t('harness.hook.editor.required.prompt'),
      );
    } else {
      setBodyError(null);
    }
  }, [bodyDraft, type, t]);

  // --- Auto-save (existing card) -------------------------------------------

  // Hooks have no id: the hooks on disk, in the same file and event as `at`, that match what
  // the edited one last was — exactly one is the hook being edited (#11).
  // `sameFile` also gets the cards of that file and event as listed (none read: nothing known).
  const findKnownHook = useCallback(async (
    at: HarnessHookSourceLocation,
    sameFile?: (cards: HarnessHookCard[]) => void,
  ): Promise<HarnessHookCard[]> => {
    const known = knownRef.current;
    if (!known) return [];
    const list = await listHooks(props.projectSlug);
    const cards = (list.cardsByEvent[at.event] ?? []).filter(
      (c) =>
        c.scope === at.scope &&
        (c.projectSlug ?? '') === (at.projectSlug ?? '') &&
        c.disabledByBackup === at.disabledByBackup,
    );
    sameFile?.(cards);
    return cards.filter((c) => knownHookKey(knownHook(c.matcher, c.config)) === knownHookKey(known));
  }, [props.projectSlug]);

  // `refused` is the save the disk just refused (null: none to send again — a refused delete).
  // A change seen on disk (`undefined`) only refreshes the disk version: the refusal already
  // recorded stays until that save goes through or the banner is closed (RU-11.1.2 v2 #33).
  const loadFreshFromDisk = useCallback(async (refused: StaleKind | null | undefined) => {
    const recordRefusal = () => {
      if (refused !== undefined) setStaleKind(refused);
    };
    let at = locRef.current;
    if (!at) return;
    try {
      let res: HarnessHookReadResponse | null = null;
      try {
        res = await readHook(at);
      } catch (err) {
        if (!(err instanceof ApiError && err.code === 'HARNESS_HOOK_NOT_FOUND')) throw err;
      }
      // The read answers with whatever hook sits at the position. When the position is gone
      // or holds a hook other than the one last known there, an outside edit may have moved
      // the edited hook: find it by content, as "Overwrite" does (#11, #44). No match while
      // the position still holds a hook means that hook — the edited one — was changed in
      // place — unless its group no longer holds as many hooks as it did: then the edited hook
      // was deleted and a later one moved up into its place (#44, verify22). A lost hook, or
      // one no longer told apart from a twin, offers "Add as a new hook".
      const known = knownRef.current;
      let groupSize: number | undefined;
      if (!res || (known && knownHookKey(knownHook(res.matcher, res.config)) !== knownHookKey(known))) {
        let sameFile: HarnessHookCard[] = [];
        const matches = await findKnownHook(at, (cards) => {
          sameFile = cards;
        });
        const there = sameFile.find((c) => c.groupIndex === at!.groupIndex && c.hookIndex === at!.hookIndex);
        const resized =
          typeof there?.groupHookCount === 'number' &&
          knownGroupSizeRef.current !== undefined &&
          there.groupHookCount !== knownGroupSizeRef.current;
        if (matches.length === 1) {
          at = { ...at, groupIndex: matches[0].groupIndex, hookIndex: matches[0].hookIndex };
          groupSize = matches[0].groupHookCount;
          res = await readHook(at);
        } else if (!res || matches.length > 1 || resized) {
          setFreshFromDisk(null);
          recordRefusal();
          setTargetMissing(true);
          setStaleBanner(true);
          return;
        } else {
          groupSize = there?.groupHookCount;
        }
      }
      setFreshFromDisk({ matcher: res.matcher, config: res.config, raw: res.raw, mtime: res.mtime, version: res.version, at, groupSize });
      recordRefusal();
      setTargetMissing(false);
      setStaleBanner(true);
    } catch (err) {
      // The disk version could not be read — say so rather than leave the edit unsaved unseen.
      setSaveError(err instanceof ApiError ? err.message : (err as Error).message);
    }
  }, [findKnownHook]);

  // Story 30.7 (Task C.3): when the server hard-blocks a save with
  // `HARNESS_SECRET_ON_SHARED`, open the cross-panel dialog with the hook
  // domain's label + a real sibling-save routing callback. The callback
  // hits `PUT /api/harness/hooks/<event>/<group>/<hook>?scope=project&projectSlug=…`
  // with `{scope:'local'}` body which writes the hook into
  // `.claude/settings.local.json`. NOTE (S1): this editor uses
  // `setSaveError` (not `setError`) — the polled grep in Task F.5 must
  // OR-match both names so the fallback removal verification finds the
  // patched call site here.
  const handleSecretOnSharedError = useCallback(
    (err: unknown, hookConfig: HarnessHookConfig | null, hookRaw?: string, keepGroupMatcher?: boolean): boolean => {
      if (!(err instanceof ApiError) || err.code !== 'HARNESS_SECRET_ON_SHARED') {
        return false;
      }
      const details = (err.details ?? {}) as {
        relativePath?: string;
        lines?: number[];
        paths?: string[];
        localSiblingExists?: boolean;
      };
      const locations = [
        ...(details.lines?.map((n) => `line ${n}`) ?? []),
        ...(details.paths ?? []),
      ];
      const at = locRef.current;
      const fallbackPath = at
        ? at.scope === 'project'
          ? '.claude/settings.json'
          : at.scope === 'local'
            ? '.claude/settings.local.json'
            : '~/.claude/settings.json'
        : '.claude/settings.json';
      // A shared card is moved: the original leaves the shared file (RU-11.3 v2 #5).
      const movesShared = at?.scope === 'project';
      const routeHook = async () => {
        if (!at) {
          // A new hook (RU-11.1.2 #12): created in the local file as typed — there is no
          // original to move.
          if (!hookConfig) return null;
          return routeToLocal({
            domain: 'hook',
            projectSlug: props.projectSlug,
            card: { hookEvent: event },
            payload: { hookRaw: JSON.stringify(matcher ? { matcher, hooks: [hookConfig] } : { hooks: [hookConfig] }) },
          });
        }
        // user-scope writes never trigger the share-scope guard, and
        // missing config indicates a server-side bug — close silently
        // to avoid confusing fallback noise.
        // A local card (the shared check refused its own file) is saved where it is.
        if ((at.scope !== 'project' && at.scope !== 'local') || (!hookConfig && hookRaw === undefined)) {
          return null;
        }
        let original: { groupIndex: number; hookIndex: number; mtime: string; version?: string } = {
          groupIndex: at.groupIndex,
          hookIndex: at.hookIndex,
          mtime: mtimeRef.current,
          version: versionRef.current,
        };
        if (movesShared) {
          // The move removes the original from the shared file, so it is found the way
          // "Overwrite" finds its hook — by what it last was, not by a position an outside
          // edit may have shifted (RU-11.1.2 #11). None or several: nothing is touched.
          const matches = await findKnownHook(at);
          if (matches.length !== 1) return 'originalNotFound' as const;
          const [m] = matches;
          original = { groupIndex: m.groupIndex, hookIndex: m.hookIndex, mtime: m.mtime, version: m.version };
        }
        return routeToLocal({
          domain: 'hook',
          projectSlug: props.projectSlug,
          card: {
            hookEvent: at.event,
            hookScope: at.scope,
            hookGroupIndex: original.groupIndex,
            hookIndex: original.hookIndex,
            disabledByBackup: at.disabledByBackup,
            matcher,
            expectedMtime: original.mtime,
            ...(original.version !== undefined ? { expectedVersion: original.version } : {}),
          },
          payload: hookRaw !== undefined ? { hookRaw } : { hookConfig },
        });
      };
      const performMoveToLocal = async (): Promise<void> => {
        let result: Awaited<ReturnType<typeof routeHook>>;
        try {
          result = await routeHook();
        } catch (err) {
          // The hook list read for finding the original failed — nothing was written.
          setSaveError(err instanceof ApiError ? err.message : (err as Error).message);
          return;
        }
        if (!result) {
          useSecretOnSharedDialogStore.getState().close();
          return;
        }
        if (result === 'originalNotFound') {
          setSaveError(t('harness.tools.secretOnShared.routing.originalNotFound'));
          return;
        }
        if (result.ok) {
          void reload(props.projectSlug);
          announceWritten();
          // The new hook is saved — nothing left for the create form to do. A moved hook
          // now lives in the local file: the editor's position names a hook that left, so
          // it closes without sending a change still waiting out the debounce.
          if (!at || movesShared) {
            if (debounceRef.current) clearTimeout(debounceRef.current);
            debounceRef.current = null;
            pendingConfigRef.current = null;
            props.onClose();
          }
          return;
        }
        if (result.reason === 'stale') {
          // Same as a same-file STALE save: show the disk version, write nothing.
          await loadFreshFromDisk(hookRaw !== undefined ? (keepGroupMatcher ? 'rawHook' : 'raw') : 'config');
          return;
        }
        if (result.reason === 'gitignorePatternMissing') {
          setGitignorePrompt({
            siblingRelativePath: result.siblingRelativePath,
            retry: performMoveToLocal,
          });
          return;
        }
        if (result.reason === 'siblingNotIgnorable') {
          const { key, params } = describeSiblingNotIgnorable(result.siblingRelativePath, result.cause);
          setSaveError(t(key, params));
          return;
        }
        setSaveError(t('harness.tools.secretOnShared.routing.apiErrorToast'));
      };
      useSecretOnSharedDialogStore.getState().open({
        origin: 'hook',
        targetPath: details.relativePath ?? fallbackPath,
        secretLocations: locations,
        // The guidance names where the move really goes (RU-11.3 v2 #22).
        ...(at?.disabledByBackup ? { disabledByBackup: true } : {}),
        ...(details.localSiblingExists !== undefined ? { localSiblingExists: details.localSiblingExists } : {}),
        actionLabelKey: getActionLabelKey('hook', { disabledByBackup: at?.disabledByBackup }),
        ...(movesShared ? { consequenceKey: 'harness.tools.secretOnShared.moveHookConsequence' } : {}),
        onMoveToLocal: () => {
          void performMoveToLocal();
        },
        onMarkNotSecret: () => {
          useSecretOnSharedDialogStore.getState().close();
        },
      });
      return true;
    },
    [announceWritten, event, findKnownHook, loadFreshFromDisk, matcher, props, reload, t],
  );

  const buildConfigFromDraft = useCallback(
    (): HarnessHookConfig | null => buildHookConfig(type, bodyDraft, timeoutDraft),
    [type, bodyDraft, timeoutDraft],
  );

  const saveConfig = useCallback(
    (next: HarnessHookConfig): Promise<void> => {
      if (!card || isReadOnly) return Promise.resolve();
      queuedKeyRef.current = configKey(next);
      return enqueueWrite(async () => {
        const at = locRef.current!;
        try {
          setIsSaving(true);
          setSaveError(null);
          const res = await updateHook(at, {
            config: next,
            expectedMtime: mtimeRef.current,
            ...(versionRef.current !== undefined ? { expectedVersion: versionRef.current } : {}),
          });
          adoptGeneration(res.mtime, res.version);
          // The cards show what the file now holds, like every other write here (RU-11.1.2 v2 #47).
          void reload(props.projectSlug);
          announceWritten();
          knownRef.current = knownHook(knownRef.current?.matcher, next);
          setStaleBanner(false);
          setFreshFromDisk(null);
          setStaleKind(null);
        } catch (err) {
          // Not on disk — the next change saves again.
          queuedKeyRef.current = null;
          if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
            await loadFreshFromDisk('config');
          } else if (!handleSecretOnSharedError(err, next)) {
            setSaveError(err instanceof ApiError ? err.message : (err as Error).message);
          }
        } finally {
          setIsSaving(false);
        }
      });
    },
    [adoptGeneration, announceWritten, card, enqueueWrite, handleSecretOnSharedError, isReadOnly, loadFreshFromDisk, props.projectSlug, reload],
  );

  const saveMatcher = useCallback(
    (next: string | null): Promise<void> => {
      if (!card || isReadOnly) return Promise.resolve();
      const split = splitFromGroup;
      const configForSecret = buildConfigFromDraft();
      return enqueueWrite(async () => {
        const at = locRef.current!;
        try {
          setIsSaving(true);
          setSaveError(null);
          const body: HarnessHookUpdateRequest = {
            matcher: next,
            expectedMtime: mtimeRef.current,
            ...(versionRef.current !== undefined ? { expectedVersion: versionRef.current } : {}),
            ...(split ? { splitFromGroup: true } : {}),
          };
          const res = await updateHook(at, body);
          adoptGeneration(res.mtime, res.version);
          followSplit(at, res);
          void reload(props.projectSlug);
          announceWritten();
          knownRef.current = knownHook(next ?? '', knownRef.current?.config ?? null);
          setStaleBanner(false);
          setFreshFromDisk(null);
          setStaleKind(null);
          if (typeof res.affectedSiblings === 'number') {
            setSiblingsBanner(res.affectedSiblings);
          } else {
            setSiblingsBanner(null);
          }
        } catch (err) {
          if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
            await loadFreshFromDisk('matcher');
          } else if (!handleSecretOnSharedError(err, configForSecret)) {
            setSaveError(err instanceof ApiError ? err.message : (err as Error).message);
          }
        } finally {
          setIsSaving(false);
        }
      });
    },
    [adoptGeneration, announceWritten, buildConfigFromDraft, card, enqueueWrite, followSplit, handleSecretOnSharedError, isReadOnly, loadFreshFromDisk, props.projectSlug, reload, splitFromGroup],
  );

  const saveRaw = useCallback(
    (next: string, opts?: { keepGroupMatcher?: boolean }): Promise<void> => {
      if (!card || isReadOnly) return Promise.resolve();
      // The form takes these values when it opens again — nothing left there to save. Marked
      // before the write is queued, so a switch to the form while it is on its way queues no
      // form save of the same values (RU-11.1.2 v2 #48).
      const drafts = formDraftsFromRaw(next);
      const writtenKey = drafts ? configKey(buildHookConfig(drafts.type, drafts.body, drafts.timeout)) : null;
      const keyBefore = queuedKeyRef.current;
      if (writtenKey !== null) queuedKeyRef.current = writtenKey;
      return enqueueWrite(async () => {
        const at = locRef.current!;
        // The server writes a Raw text's matcher over the whole group's. A save that keeps the
        // group matcher sends the one on disk — as the writes before it left it — so a matcher
        // edit stays for "Save matcher", its scope choice and its regex check (RU-11.1.2 v2
        // verify25 신규-A).
        const sent = opts?.keepGroupMatcher ? patchRawHook(next, null, knownRef.current?.matcher ?? '') : next;
        try {
          setIsSaving(true);
          setSaveError(null);
          const res = await updateHook(at, {
            raw: sent,
            expectedMtime: mtimeRef.current,
            ...(versionRef.current !== undefined ? { expectedVersion: versionRef.current } : {}),
          });
          adoptGeneration(res.mtime, res.version);
          void reload(props.projectSlug);
          announceWritten();
          rawBaselineRef.current = sent;
          knownRef.current = knownHookFromRaw(sent) ?? knownRef.current;
          setStaleBanner(false);
          setFreshFromDisk(null);
          setStaleKind(null);
        } catch (err) {
          // Not on disk — the form's values stand where they stood before.
          if (writtenKey !== null && queuedKeyRef.current === writtenKey) queuedKeyRef.current = keyBefore;
          if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
            await loadFreshFromDisk(opts?.keepGroupMatcher ? 'rawHook' : 'raw');
          } else if (!handleSecretOnSharedError(err, null, sent, opts?.keepGroupMatcher)) {
            // Raw mode: the router re-submits the typed JSON as is via the
            // {scope:'local'} sibling save, every field included (RU-10.1.2 #5).
            setSaveError(err instanceof ApiError ? err.message : (err as Error).message);
          }
        } finally {
          setIsSaving(false);
        }
      });
    },
    [adoptGeneration, announceWritten, card, enqueueWrite, handleSecretOnSharedError, isReadOnly, loadFreshFromDisk, props.projectSlug, reload],
  );

  const saveConfigRef = useRef(saveConfig);
  saveConfigRef.current = saveConfig;

  const cancelPendingSave = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = null;
    pendingConfigRef.current = null;
  }, []);

  const flushPendingSave = useCallback(() => {
    const pending = pendingConfigRef.current;
    cancelPendingSave();
    if (pending) void saveConfigRef.current(pending);
  }, [cancelPendingSave]);

  // Schedule a debounced save when the form's fields differ from what is on disk or queued.
  useEffect(() => {
    if (isCreateMode || isReadOnly) return;
    if (mode !== 'form') {
      flushPendingSave();
      return;
    }
    const cfg = buildConfigFromDraft();
    if (matcherError || !cfg || configKey(cfg) === queuedKeyRef.current) {
      cancelPendingSave();
      return;
    }
    if (debounceRef.current) clearTimeout(debounceRef.current);
    pendingConfigRef.current = cfg;
    debounceRef.current = setTimeout(flushPendingSave, DEBOUNCE_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bodyDraft, timeoutDraft, type, mode]);

  // Closing the editor (×, backdrop, Esc) sends the change still waiting out the debounce (#8).
  useEffect(() => () => flushPendingSave(), [flushPendingSave]);

  // --- External change subscription ---------------------------------------

  useEffect(() => {
    if (isCreateMode || !loc) return;
    const socket = getSocket();
    const handler = (payload: HarnessExternalChangeEvent) => {
      if (payload.scope !== loc.scope) return;
      if (basename(payload.path).toLowerCase() !== basename(loc.absoluteFile).toLowerCase()) {
        return;
      }
      if (payload.mtime && payload.mtime !== mtime) {
        // Keeps the refused save, if any — "Overwrite" still sends that one (#33).
        void loadFreshFromDisk(undefined);
      }
    };
    socket.on('harness:external-change', handler);
    return () => {
      socket.off('harness:external-change', handler);
    };
  }, [loc, isCreateMode, mtime, loadFreshFromDisk]);

  // --- ESC close ----------------------------------------------------------

  useOverlayEscape(true, props.onClose);

  // --- Manual create (create mode) ----------------------------------------

  const handleCreate = useCallback(async () => {
    if (!isCreateMode) return;
    if (matcherError) return;
    const cfg = buildConfigFromDraft();
    if (!cfg) return;
    try {
      setIsSaving(true);
      setSaveError(null);
      const res = await createHook({
        scope: 'project',
        projectSlug: props.projectSlug,
        event,
        matcher: matcher || undefined,
        config: cfg,
      });
      // Refresh the panel list and close.
      void reload(props.projectSlug);
      announceWritten();
      props.onClose();
      void res; // res unused but documents the contract
    } catch (err) {
      if (!handleSecretOnSharedError(err, cfg)) {
        setSaveError(err instanceof ApiError ? err.message : (err as Error).message);
      }
    } finally {
      setIsSaving(false);
    }
  }, [
    isCreateMode,
    matcherError,
    buildConfigFromDraft,
    handleSecretOnSharedError,
    props,
    event,
    matcher,
    reload,
    announceWritten,
  ]);

  // --- Delete (existing card) ----------------------------------------------
  // Story 28.3/28.4 AC1(d): a hook is deleted from the file it lives in — a turned-off one
  // from its backup (RU-11.1.2 #25). A change still waiting out the debounce is dropped, and
  // the delete waits for the writes in flight so it carries the generation they left.

  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  const handleDelete = useCallback(async () => {
    if (isCreateMode || isReadOnly) return;
    setDeleteConfirmOpen(false);
    cancelPendingSave();
    setIsSaving(true);
    setSaveError(null);
    await enqueueWrite(async () => {
      const at = locRef.current;
      if (!at || at.scope === 'plugin') return;
      try {
        await deleteHook({
          scope: at.scope,
          projectSlug: at.projectSlug ?? props.projectSlug,
          event: at.event,
          groupIndex: at.groupIndex,
          hookIndex: at.hookIndex,
          expectedMtime: mtimeRef.current,
          ...(versionRef.current !== undefined ? { expectedVersion: versionRef.current } : {}),
          ...(at.disabledByBackup ? { disabledByBackup: true } : {}),
        });
        void reload(props.projectSlug);
        announceWritten();
        props.onClose();
      } catch (err) {
        if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
          // The file moved since it was read — show the disk version; delete again after a reload.
          await loadFreshFromDisk(null);
        } else {
          setSaveError(err instanceof ApiError ? err.message : (err as Error).message);
        }
      } finally {
        setIsSaving(false);
      }
    });
  }, [announceWritten, cancelPendingSave, enqueueWrite, isCreateMode, isReadOnly, loadFreshFromDisk, props, reload]);

  // --- Form / Raw switch ----------------------------------------------------
  // Both views edit one hook: each opens with what the other changed (RU-11.1.2 #4).

  const switchToRaw = () => {
    if (mode === 'raw') return;
    const next = patchRawHook(rawDraft, buildConfigFromDraft(), matcher);
    rawBaselineRef.current = next;
    setRawDraft(next);
    setRawParseError(false);
    setMode('raw');
  };

  const switchToForm = () => {
    if (mode === 'form' || rawParseError) return;
    const drafts = formDraftsFromRaw(rawDraft);
    if (drafts) {
      setMatcher(drafts.matcher);
      setType(drafts.type);
      setBodyDraft(drafts.body);
      setTimeoutDraft(drafts.timeout);
    }
    // The switch already saves the form's fields; a Raw edit not yet saved goes out whole
    // instead, so a field the form does not show is not left behind on screen only
    // (RU-11.1.2 v2 #48). The matcher belongs to the group: a matcher changed here or in the
    // form stays in the form's matcher field, unsaved, for "Save matcher" to apply with the
    // scope chosen there — the switch writes the hook only (verify25 신규-A).
    if (rawHookKey(rawDraft) !== rawHookKey(rawBaselineRef.current)) {
      void saveRaw(rawDraft, { keepGroupMatcher: true });
    }
    setMode('form');
  };

  // --- Stale banner actions -----------------------------------------------

  const handleReloadFromDisk = () => {
    if (!freshFromDisk) return;
    cancelPendingSave();
    moveTo(freshFromDisk.at);
    setMatcher(freshFromDisk.matcher ?? '');
    setType(freshFromDisk.config.type);
    setBodyDraft(freshFromDisk.config.command ?? freshFromDisk.config.prompt ?? '');
    setTimeoutDraft(
      freshFromDisk.config.timeout !== undefined ? String(freshFromDisk.config.timeout) : '',
    );
    rawBaselineRef.current = freshFromDisk.raw;
    setRawDraft(freshFromDisk.raw);
    setRawParseError(false);
    queuedKeyRef.current = diskConfigKey(freshFromDisk.config);
    knownRef.current = knownHook(freshFromDisk.matcher, freshFromDisk.config);
    if (freshFromDisk.groupSize !== undefined) knownGroupSizeRef.current = freshFromDisk.groupSize;
    adoptGeneration(freshFromDisk.mtime, freshFromDisk.version);
    setStaleBanner(false);
    setFreshFromDisk(null);
    setStaleKind(null);
    setTargetMissing(false);
  };

  const handleOverwriteDisk = () => {
    if (!card || isReadOnly) return;
    // The save the disk refused goes again (#10); a change seen on disk without a save of
    // ours is answered with the open view's content.
    const kind: StaleKind = staleKind ?? (mode === 'raw' ? 'raw' : 'config');
    let body: HarnessHookUpdateRequest = {};
    let configForSecret: HarnessHookConfig | null = null;
    let rawForSecret: string | undefined;
    // A refused Raw save's text, made when its write's turn comes — a switch save's keeps
    // the group matcher as the writes before it left it, as the switch save did (verify26 신규-A).
    let rawText: (() => string) | null = null;
    let writtenKey: string | null = null;
    let written: (known: KnownHook | null) => KnownHook | null;
    if (kind === 'raw' || kind === 'rawHook') {
      if (rawParseError) return;
      const draft = rawDraft;
      rawText = kind === 'rawHook' ? () => patchRawHook(draft, null, knownRef.current?.matcher ?? '') : () => draft;
      const drafts = formDraftsFromRaw(draft);
      if (drafts) writtenKey = configKey(buildHookConfig(drafts.type, drafts.body, drafts.timeout));
      written = (known) => (rawForSecret !== undefined ? knownHookFromRaw(rawForSecret) : null) ?? known;
    } else if (kind === 'matcher') {
      if (matcherError) return;
      const next = matcher === '' ? null : matcher;
      body = { matcher: next, ...(splitFromGroup ? { splitFromGroup: true } : {}) };
      configForSecret = buildConfigFromDraft();
      written = (known) => knownHook(next ?? '', known?.config ?? null);
    } else {
      const cfg = buildConfigFromDraft();
      if (!cfg) return;
      cancelPendingSave();
      body = { config: cfg };
      configForSecret = cfg;
      writtenKey = configKey(cfg);
      queuedKeyRef.current = writtenKey;
      written = (known) => knownHook(known?.matcher, cfg);
    }
    setTargetMissing(false);
    void enqueueWrite(async () => {
      const at = locRef.current!;
      if (rawText) {
        rawForSecret = rawText();
        body = { raw: rawForSecret };
      }
      try {
        setIsSaving(true);
        setSaveError(null);
        // Find the hook being edited again by what it last was on disk and write there under
        // that file's current generation — never at a position an outside edit may have
        // handed to another hook (#11).
        const matches = await findKnownHook(at);
        if (matches.length !== 1) {
          // Gone, changed, or no longer told apart from a twin — nothing is written.
          if (kind === 'config') queuedKeyRef.current = null;
          setTargetMissing(true);
          return;
        }
        const found = matches[0];
        const target = { ...at, groupIndex: found.groupIndex, hookIndex: found.hookIndex };
        moveTo(target);
        if (typeof found.groupHookCount === 'number') knownGroupSizeRef.current = found.groupHookCount;
        const res = await updateHook(target, {
          ...body,
          expectedMtime: found.mtime,
          ...(found.version !== undefined ? { expectedVersion: found.version } : {}),
        });
        adoptGeneration(res.mtime, res.version);
        followSplit(target, res);
        void reload(props.projectSlug);
        announceWritten();
        if (rawForSecret !== undefined) rawBaselineRef.current = rawForSecret;
        knownRef.current = written(knownRef.current);
        if (writtenKey !== null) queuedKeyRef.current = writtenKey;
        setStaleBanner(false);
        setFreshFromDisk(null);
        setStaleKind(null);
      } catch (err) {
        if (kind === 'config') queuedKeyRef.current = null;
        if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
          // Changed again since the lookup — show that version, write nothing.
          await loadFreshFromDisk(kind);
        } else if (!handleSecretOnSharedError(err, configForSecret, rawForSecret, kind === 'rawHook')) {
          setSaveError(err instanceof ApiError ? err.message : (err as Error).message);
        }
      } finally {
        setIsSaving(false);
      }
    });
  };

  // The hook as the editor shows it now, as a raw `{ matcher?, hooks: [<hook>] }` text —
  // the open Raw text, or the form's fields written into the hook as last read.
  const currentHookText = (): string | null => {
    if (mode === 'raw') return rawParseError ? null : rawDraft;
    const cfg = buildConfigFromDraft();
    if (!cfg || matcherError) return null;
    const patched = patchRawHook(rawDraft, cfg, matcher);
    if (parseRawHookText(patched)) return patched;
    return JSON.stringify(matcher ? { matcher, hooks: [cfg] } : { hooks: [cfg] });
  };

  // "Overwrite" found no hook to write over (#11): the edit is kept as a new hook in the
  // same file — the backup file for a turned-off hook, so it stays off.
  const handleAddAsNew = () => {
    if (!card || isReadOnly) return;
    const text = currentHookText();
    if (text === null) return;
    cancelPendingSave();
    void enqueueWrite(async () => {
      const at = locRef.current!;
      try {
        setIsSaving(true);
        setSaveError(null);
        const res = await createHook({
          scope: at.scope as 'project' | 'user' | 'local',
          ...(at.scope !== 'user' ? { projectSlug: at.projectSlug ?? props.projectSlug } : {}),
          event: at.event,
          raw: text,
          ...(at.disabledByBackup ? { disabledByBackup: true } : {}),
        });
        moveTo({ ...at, groupIndex: res.newGroupIndex, hookIndex: res.newHookIndex });
        // A new hook gets a group of its own.
        knownGroupSizeRef.current = 1;
        adoptGeneration(res.mtime, res.version);
        announceWritten();
        knownRef.current = knownHookFromRaw(text);
        const drafts = formDraftsFromRaw(text);
        queuedKeyRef.current = drafts ? configKey(buildHookConfig(drafts.type, drafts.body, drafts.timeout)) : null;
        setStaleBanner(false);
        setFreshFromDisk(null);
        setStaleKind(null);
        setTargetMissing(false);
        void reload(props.projectSlug);
      } catch (err) {
        if (!handleSecretOnSharedError(err, null, text)) {
          setSaveError(err instanceof ApiError ? err.message : (err as Error).message);
        }
      } finally {
        setIsSaving(false);
      }
    });
  };

  // --- Decision builder helpers -------------------------------------------

  const validateUpdatedInput = useCallback((value: string): boolean => {
    if (value.trim() === '') {
      setDecisionUpdatedInputError(null);
      return true;
    }
    try {
      JSON.parse(value);
      setDecisionUpdatedInputError(null);
      return true;
    } catch {
      setDecisionUpdatedInputError(t('harness.hook.editor.decisionForm.updatedInputInvalid'));
      return false;
    }
  }, [t]);

  const generateDecisionSnippet = useCallback(() => {
    const ok = validateUpdatedInput(decisionUpdatedInput);
    if (!ok) return;
    let updatedInput: unknown;
    if (decisionMode === 'allow' && decisionUpdatedInput.trim() !== '') {
      try {
        updatedInput = JSON.parse(decisionUpdatedInput);
      } catch {
        return;
      }
    }
    const snippet = decisionSnippet(decisionMode, decisionReason.trim(), updatedInput);
    setBodyDraft(decisionInsertMode === 'replace' ? snippet : prependDecision(snippet, bodyDraft));
    setDecisionPanelOpen(false);
  }, [
    validateUpdatedInput,
    decisionMode,
    decisionReason,
    decisionUpdatedInput,
    decisionInsertMode,
    bodyDraft,
  ]);

  const handleQuickTemplate = (key: PreToolUseDecision) => {
    setBodyDraft(prependDecision(PRE_TOOL_USE_TEMPLATES[key], bodyDraft));
  };

  // --- Render --------------------------------------------------------------

  const matcherIsIgnored = !(event === 'PreToolUse' || event === 'PostToolUse');
  const isPromptDisabled = promptTypeSupport === 'unsupported';
  const showSiblingRadio = !isCreateMode && siblingCount >= 1;
  const showDecisionPanel = mode === 'form' && type === 'command' && event === 'PreToolUse';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onClick={props.onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="hook-editor-title"
        className="bg-white dark:bg-surface-raised rounded-2xl shadow-2xl max-w-3xl w-full max-h-[85vh] flex flex-col mx-4 ring-1 ring-gray-200 dark:ring-gray-700"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-gray-100 dark:border-surface-line/50">
          <h2
            id="hook-editor-title"
            className="text-base font-semibold text-gray-900 dark:text-gray-100"
          >
            {isCreateMode
              ? t('harness.hook.editor.createTitle', {
                  event,
                  defaultValue: `New ${event} hook`,
                })
              : t('harness.hook.editor.editTitle', {
                  event: card!.event,
                  defaultValue: `Edit ${card!.event} hook`,
                })}
          </h2>
          <div className="flex items-center gap-2">
            {!isCreateMode && (
              <div className="inline-flex rounded border border-gray-300 dark:border-gray-600 text-xs">
                <button
                  type="button"
                  className={`px-2 py-1 ${
                    mode === 'form'
                      ? 'bg-blue-50 dark:bg-blue-900/40 text-blue-700 dark:text-blue-200'
                      : 'text-gray-700 dark:text-gray-300'
                  }`}
                  onClick={switchToForm}
                  disabled={mode === 'raw' && rawParseError}
                >
                  {t('harness.hook.editor.modeForm', { defaultValue: 'Form' })}
                </button>
                <button
                  type="button"
                  className={`px-2 py-1 ${
                    mode === 'raw'
                      ? 'bg-blue-50 dark:bg-blue-900/40 text-blue-700 dark:text-blue-200'
                      : 'text-gray-700 dark:text-gray-300'
                  }`}
                  onClick={switchToRaw}
                >
                  {t('harness.hook.editor.modeRaw', { defaultValue: 'Raw' })}
                </button>
              </div>
            )}
            <button
              type="button"
              aria-label={t('harness.hook.editor.close', { defaultValue: 'Close' })}
              onClick={props.onClose}
              className="p-1.5 -mr-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="px-5 py-4 overflow-y-auto flex-1 space-y-4">
          {managedByContextBuilder && (
            <div
              role="alert"
              className="rounded-md border border-blue-300 bg-blue-50 dark:border-blue-700 dark:bg-blue-900/30 px-3 py-2 text-sm text-blue-900 dark:text-blue-100"
              data-testid="hook-editor-context-builder-warning"
            >
              {t('harness.hook.managedBadge.editWarning', {
                defaultValue:
                  'This entry is managed by the Hammoc context builder — editing it directly will break sync. Edit it from the Context Builder panel instead.',
              })}
            </div>
          )}
          {staleBanner && (
            <div
              role="alert"
              className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-sm text-amber-900 dark:text-amber-100"
            >
              {targetMissing ? (
                <>
                  <p className="font-medium">{t('harness.hook.editor.staleTargetMissing')}</p>
                  <div className="mt-1 flex gap-2">
                    <button
                      type="button"
                      onClick={handleAddAsNew}
                      className="px-2.5 py-1 text-xs rounded-md bg-amber-600 hover:bg-amber-700 text-white"
                    >
                      {t('harness.hook.editor.staleAddAsNew')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTargetMissing(false);
                        // Back to the conflict banner — or, with no disk version of the hook
                        // to reload, away: the next refused save brings it back.
                        if (!freshFromDisk) {
                          setStaleBanner(false);
                          setStaleKind(null);
                        }
                      }}
                      className="px-2.5 py-1 text-xs rounded-md border border-amber-400 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-800/50"
                    >
                      {t('button.cancel', { ns: 'common' })}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p className="font-medium">{t('harness.hook.editor.staleBanner')}</p>
                  <div className="mt-1 flex gap-2">
                    <button
                      type="button"
                      onClick={handleReloadFromDisk}
                      className="px-2.5 py-1 text-xs rounded-md bg-amber-600 hover:bg-amber-700 text-white"
                    >
                      {t('harness.hook.editor.staleReload')}
                    </button>
                    <button
                      type="button"
                      onClick={handleOverwriteDisk}
                      className="px-2.5 py-1 text-xs rounded-md border border-amber-400 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-800/50"
                    >
                      {t('harness.hook.editor.staleOverwrite')}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {saveError && (
            <div
              role="alert"
              className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-sm text-red-800 dark:text-red-200"
            >
              {saveError}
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
                    setSaveError(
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
                      await appendGitignorePattern(props.projectSlug, REQUIRED_LOCAL_PATTERN);
                      await retry();
                    } catch (err) {
                      setSaveError(err instanceof ApiError ? err.message : (err as Error).message);
                    }
                  }}
                  className="px-2 py-1 text-xs rounded-md bg-amber-600 hover:bg-amber-700 text-white"
                >
                  {t('harness.tools.shareBadge.gitignorePatternMissing.confirmCta')}
                </button>
              </div>
            </div>
          )}

          {siblingsBanner !== null && (
            <div className="rounded-md border border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/30 px-3 py-2 text-xs text-blue-800 dark:text-blue-200">
              {t('harness.hook.editor.matcher.sharedWithSiblings', {
                count: siblingsBanner,
                defaultValue: `This matcher is shared with ${siblingsBanner} other hook(s) in the same group.`,
              })}
            </div>
          )}

          {mode === 'form' ? (
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t('harness.hook.editor.event', { defaultValue: 'Event' })}
                </label>
                <select
                  value={event}
                  onChange={(e) => setEvent(e.target.value as HarnessHookEvent)}
                  disabled={isReadOnly || !isCreateMode}
                  className="w-full px-2 py-1.5 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-sm font-mono"
                >
                  {HARNESS_HOOK_EVENTS.map((ev) => (
                    <option key={ev} value={ev}>
                      {t(`harness.hook.events.${ev}`, { defaultValue: ev })}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t('harness.hook.editor.matcherLabel', { defaultValue: 'Matcher' })}
                </label>
                <input
                  type="text"
                  value={matcher}
                  onChange={(e) => setMatcher(e.target.value)}
                  disabled={isReadOnly}
                  placeholder={
                    matcherIsIgnored
                      ? t('harness.hook.editor.matcher.ignoredOnEvent', {
                          event,
                          defaultValue: `${event} ignores matcher`,
                        })
                      : 'Write|Edit|Bash'
                  }
                  className="w-full px-2 py-1.5 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-sm font-mono"
                  aria-invalid={!!matcherError}
                />
                {matcherError && (
                  <p className="mt-1 text-xs text-red-600 dark:text-red-400">{matcherError}</p>
                )}
                {!matcherError && matcherIsIgnored && matcher.trim() === '' && (
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    {t('harness.hook.editor.matcher.ignoredOnEvent', {
                      event,
                      defaultValue: `${event} ignores matcher`,
                    })}
                  </p>
                )}
                {!matcherError && !matcherIsIgnored && matcher.trim() === '' && (
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    {t('harness.hook.editor.matcher.matchAllHint', {
                      defaultValue: '(Empty matcher = match all calls.)',
                    })}
                  </p>
                )}
                {showSiblingRadio && (
                  <div className="mt-2 space-y-1">
                    <p className="text-xs font-medium text-gray-700 dark:text-gray-300">
                      {t('harness.hook.editor.matcher.applyOption.title', {
                        defaultValue: 'Apply matcher change to:',
                      })}
                    </p>
                    <label className="flex items-center gap-2 text-xs cursor-pointer">
                      <input
                        type="radio"
                        name="apply-option"
                        checked={!splitFromGroup}
                        onChange={() => setSplitFromGroup(false)}
                      />
                      <span>
                        {/* "All N hooks in this group" — the group counts this hook too (RU-11.1.2 #28). */}
                        {t('harness.hook.editor.matcher.applyOption.sharedWithSiblings', {
                          count: siblingCount + 1,
                        })}
                      </span>
                    </label>
                    <label className="flex items-center gap-2 text-xs cursor-pointer">
                      <input
                        type="radio"
                        name="apply-option"
                        checked={splitFromGroup}
                        onChange={() => setSplitFromGroup(true)}
                      />
                      <span>
                        {t('harness.hook.editor.matcher.applyOption.splitFromGroup', {
                          defaultValue: 'Only this hook (extract into its own group)',
                        })}
                      </span>
                    </label>
                  </div>
                )}
                {!isCreateMode && card && !isReadOnly && (
                  <button
                    type="button"
                    onClick={() => {
                      if (matcherError) return;
                      void saveMatcher(matcher === '' ? null : matcher);
                    }}
                    // An invalid regex keeps the save off, as "Create hook" does (RU-11.1.2 #27).
                    disabled={!!matcherError}
                    className="mt-2 px-2.5 py-1 text-xs rounded-md bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50"
                  >
                    {t('harness.hook.editor.matcher.saveButton', { defaultValue: 'Save matcher' })}
                  </button>
                )}
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t('harness.hook.editor.type', { defaultValue: 'Type' })}
                </label>
                <div className="flex items-center gap-4">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="hook-type"
                      checked={type === 'command'}
                      onChange={() => setType('command')}
                      disabled={isReadOnly}
                    />
                    <span>{t('harness.hook.type.command')}</span>
                  </label>
                  <label
                    className={`inline-flex items-center gap-2 ${
                      isPromptDisabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
                    }`}
                    title={
                      isPromptDisabled
                        ? t('harness.hook.editor.promptTypeUnsupported', {
                            defaultValue: 'This CLI version does not support prompt-type hooks.',
                          })
                        : undefined
                    }
                  >
                    <input
                      type="radio"
                      name="hook-type"
                      checked={type === 'prompt'}
                      onChange={() => setType('prompt')}
                      disabled={isReadOnly || isPromptDisabled}
                    />
                    <span>{t('harness.hook.type.prompt')}</span>
                  </label>
                </div>
                {type === 'prompt' && (
                  <p className="mt-1 text-xs text-violet-700 dark:text-violet-300">
                    {t('harness.hook.banner.promptCost')}
                  </p>
                )}
              </div>

              {showDecisionPanel && (
                <div className="rounded-md border border-blue-200 dark:border-blue-800 bg-blue-50/50 dark:bg-blue-900/10">
                  <button
                    type="button"
                    className="w-full text-left px-3 py-2 text-sm font-medium text-blue-800 dark:text-blue-200 flex items-center justify-between"
                    onClick={() => setDecisionPanelOpen((v) => !v)}
                  >
                    <span>
                      {t('harness.hook.editor.decisionForm.title', {
                        defaultValue: 'PreToolUse decision builder',
                      })}
                    </span>
                    <span>{decisionPanelOpen ? '−' : '+'}</span>
                  </button>
                  {!decisionPanelOpen && (
                    <p className="px-3 pb-2 text-xs text-blue-700 dark:text-blue-300">
                      {t('harness.hook.editor.decisionForm.collapsedHint', {
                        defaultValue:
                          'Build a permissionDecision JSON via form, or use a quick template below.',
                      })}
                    </p>
                  )}
                  {decisionPanelOpen && (
                    <div className="px-3 pb-3 space-y-3 text-sm">
                      <div>
                        <p className="text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                          {t('harness.hook.editor.decisionForm.decisionLabel')}
                        </p>
                        <div className="flex items-center gap-3 text-xs">
                          {(['allow', 'deny', 'ask'] as const).map((d) => (
                            <label
                              key={d}
                              className="inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <input
                                type="radio"
                                name="decision"
                                checked={decisionMode === d}
                                onChange={() => setDecisionMode(d)}
                              />
                              <span>{t(`harness.hook.editor.decisionForm.decision${d.charAt(0).toUpperCase()}${d.slice(1)}`)}</span>
                            </label>
                          ))}
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                          {t('harness.hook.editor.decisionForm.reasonLabel')}
                        </label>
                        <textarea
                          rows={2}
                          value={decisionReason}
                          onChange={(e) => setDecisionReason(e.target.value)}
                          placeholder={t('harness.hook.editor.decisionForm.reasonPlaceholder')}
                          className="w-full px-2 py-1.5 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-xs font-mono"
                        />
                      </div>

                      {decisionMode === 'allow' && (
                        <div>
                          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                            {t('harness.hook.editor.decisionForm.updatedInputLabel')}
                          </label>
                          <textarea
                            rows={3}
                            value={decisionUpdatedInput}
                            onChange={(e) => {
                              setDecisionUpdatedInput(e.target.value);
                              validateUpdatedInput(e.target.value);
                            }}
                            placeholder={t('harness.hook.editor.decisionForm.updatedInputPlaceholder')}
                            className="w-full px-2 py-1.5 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-xs font-mono"
                            aria-invalid={!!decisionUpdatedInputError}
                          />
                          {decisionUpdatedInputError && (
                            <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                              {decisionUpdatedInputError}
                            </p>
                          )}
                        </div>
                      )}

                      <div>
                        <p className="text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                          {t('harness.hook.editor.decisionForm.insertModeLabel', {
                            defaultValue: 'Insert mode',
                          })}
                        </p>
                        <div className="flex items-center gap-3 text-xs">
                          {(['prepend', 'replace'] as const).map((m) => (
                            <label
                              key={m}
                              className="inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <input
                                type="radio"
                                name="insert-mode"
                                checked={decisionInsertMode === m}
                                onChange={() => setDecisionInsertMode(m)}
                              />
                              <span>
                                {t(
                                  `harness.hook.editor.decisionForm.insertMode${m.charAt(0).toUpperCase()}${m.slice(1)}`,
                                )}
                              </span>
                            </label>
                          ))}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={generateDecisionSnippet}
                        disabled={!!decisionUpdatedInputError}
                        className="px-3 py-1 text-xs rounded-md bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50"
                      >
                        {t('harness.hook.editor.decisionForm.generateButton', {
                          defaultValue: 'Generate shell snippet from form',
                        })}
                      </button>
                    </div>
                  )}

                  <div className="px-3 pb-3 text-xs">
                    <p className="font-medium text-gray-700 dark:text-gray-300 mb-1">
                      {t('harness.hook.editor.decisionTemplate.label', {
                        defaultValue: 'Quick templates',
                      })}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {(['allow', 'deny', 'ask'] as const).map((k) => (
                        <button
                          key={k}
                          type="button"
                          onClick={() => handleQuickTemplate(k)}
                          className="px-2 py-0.5 rounded border border-blue-300 dark:border-blue-700 bg-white dark:bg-blue-900/20 text-blue-700 dark:text-blue-200"
                        >
                          {t(`harness.hook.editor.decisionTemplate.${k}`)}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {type === 'command'
                    ? t('harness.hook.editor.command', { defaultValue: 'Command' })
                    : t('harness.hook.editor.prompt', { defaultValue: 'Prompt' })}
                </label>
                <textarea
                  rows={6}
                  value={bodyDraft}
                  onChange={(e) => setBodyDraft(e.target.value)}
                  disabled={isReadOnly}
                  className="w-full px-2 py-1.5 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-sm font-mono"
                  aria-invalid={!!bodyError}
                />
                {bodyError && (
                  <p className="mt-1 text-xs text-red-600 dark:text-red-400">{bodyError}</p>
                )}
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t('harness.hook.editor.timeout', { defaultValue: 'Timeout (seconds)' })}
                </label>
                <input
                  type="number"
                  min={0}
                  value={timeoutDraft}
                  onChange={(e) => setTimeoutDraft(e.target.value)}
                  disabled={isReadOnly}
                  className="w-32 px-2 py-1.5 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-sm font-mono"
                />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  {t('harness.hook.editor.timeoutHint', {
                    defaultValue: '0 or empty = use Claude Code default.',
                  })}
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {rawParseError && (
                <p className="text-xs text-amber-700 dark:text-amber-300">
                  {t('harness.hook.editor.rawParseError')}
                </p>
              )}
              <textarea
                rows={20}
                value={rawDraft}
                onChange={(e) => {
                  setRawDraft(e.target.value);
                  try {
                    JSON.parse(e.target.value);
                    setRawParseError(false);
                  } catch {
                    setRawParseError(true);
                  }
                }}
                disabled={isReadOnly}
                className="w-full px-2 py-1.5 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-xs font-mono"
              />
              {!isCreateMode && card && !isReadOnly && (
                <button
                  type="button"
                  onClick={() => {
                    if (rawParseError) return;
                    void saveRaw(rawDraft);
                  }}
                  disabled={rawParseError}
                  className="px-2.5 py-1 text-xs rounded-md bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50"
                >
                  {t('harness.hook.editor.rawSaveButton', { defaultValue: 'Save raw JSON' })}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-gray-100 dark:border-surface-line/50">
          {!isCreateMode && !isReadOnly && (
            <button
              type="button"
              data-testid="hook-editor-delete"
              onClick={() => setDeleteConfirmOpen(true)}
              disabled={isSaving}
              className="mr-auto px-3 py-1.5 text-sm rounded-md text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 disabled:opacity-50"
            >
              {t('harness.hook.editor.delete.label')}
            </button>
          )}
          {isSaving && (
            <span className="text-xs text-gray-500 dark:text-gray-400">
              {t('harness.hook.editor.saving', { defaultValue: 'Saving…' })}
            </span>
          )}
          {isCreateMode && (
            <button
              type="button"
              onClick={handleCreate}
              disabled={!!matcherError || !!bodyError || isSaving}
              className="px-3 py-1.5 text-sm rounded-md bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50"
            >
              {t('harness.hook.editor.create', { defaultValue: 'Create hook' })}
            </button>
          )}
          <button
            type="button"
            onClick={props.onClose}
            className="px-3 py-1.5 text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t('harness.hook.editor.close', { defaultValue: 'Close' })}
          </button>
        </div>
        {deleteConfirmOpen && (
          <EditorDeleteConfirm
            message={t('harness.hook.editor.delete.confirm', { event: loc?.event ?? event })}
            submitLabel={t('harness.hook.editor.delete.submit')}
            cancelLabel={t('button.cancel', { ns: 'common' })}
            onCancel={() => setDeleteConfirmOpen(false)}
            onConfirm={() => void handleDelete()}
          />
        )}
      </div>
    </div>
  );
}
