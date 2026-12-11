/**
 * Story 28.3: MCP server editor modal.
 *
 * Two-mode editor: a Form view that exposes type-aware fields (stdio:
 * command/args; sse/http/ws: url; http/sse: headers; all: env) and a Raw view that
 * dumps the `mcpServers.<name>` object as pretty JSON. Saves run on a 300ms
 * debounce and surface STALE_WRITE conflicts via a banner that reloads the
 * latest disk contents.
 *
 * Plugin sources are read-only (the toggle is hidden by the panel; the form
 * inputs disable). Raw-mode parse failures lock the user inside Raw until the
 * JSON parses again — exactly the SkillEditor pattern.
 */

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import { Loader2, X, Eye, EyeOff } from 'lucide-react';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { oneDark } from '@codemirror/theme-one-dark';
import type {
  HarnessExternalChangeEvent,
  HarnessMcpCard,
  HarnessMcpReadResponse,
  HarnessMcpServerConfig,
  HarnessMcpServerType,
  HarnessMcpSource,
} from '@hammoc/shared';
import { useTheme } from '../../../hooks/useTheme';
import { ApiError } from '../../../services/api/client';
import { deleteMcp, readMcp, updateMcp } from '../../../services/api/harnessMcpsApi';
import { useHarnessMcpStore } from '../../../stores/harnessMcpStore';
import { useSecretOnSharedDialogStore } from '../../../stores/secretOnSharedDialogStore';
import { getSocket } from '../../../services/socket';
import {
  getActionLabelKey,
  routeToLocal,
  appendGitignorePattern,
  describeSiblingNotIgnorable,
  REQUIRED_LOCAL_PATTERN,
} from '../../../services/secretOnSharedRouter';
import { EditorDeleteConfirm } from './EditorDeleteConfirm';

const LazyCodeMirror = lazy(() => import('@uiw/react-codemirror'));
const lazyJsonExt = (): Promise<Extension> =>
  import('@codemirror/lang-json').then((m) => m.json());

interface Props {
  card: HarnessMcpCard;
  projectSlug: string;
  /**
   * Source to open on instead of the card's active one — the scope a server was just added
   * to, which a higher-priority scope holding the same name would otherwise hide
   * (RU-11.1.2 v2 verify9 신규-A).
   */
  initialScope?: HarnessMcpSource['scope'];
  onClose(): void;
}

type EditorMode = 'form' | 'raw';

interface SaveState {
  isSaving: boolean;
  mtime: string;
  /**
   * RU-15.1 v2 #3: content version of the file as last read or written — sent with the
   * mtime so a write that kept the mtime (coarse-mtime volume) is still caught. Absent
   * from an older server: the mtime alone then guards, as before.
   */
  version?: string;
  staleBanner: boolean;
  /**
   * Story 28.3 AC5: 외부 변경 감지(또는 STALE_WRITE) 시 디스크에서 다시 읽은 내용.
   * 사용자가 staleBanner 의 "Reload" 버튼을 누르면 이 값이 폼/Raw draft 로 적용된다.
   * "Overwrite" 버튼을 누르면 현재 draft 가 expectedMtime 없이 강제 저장된다.
   */
  freshFromDisk: HarnessMcpReadResponse | null;
}

const DEBOUNCE_MS = 300;

function basename(p: string): string {
  return p.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
}

const ENV_REF_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;
const PLAIN_SECRET_LEN = 32;

/**
 * The server fields the form owns — the server's form save replaces these and keeps the rest.
 * `enabled` is not one: the form has no switch for it (RU-10.1.2 v2 #30).
 */
const FORM_FIELDS = ['type', 'command', 'args', 'url', 'headers', 'env'] as const;

/** An absent value, an empty list and an empty object say the same thing to the engine. */
function isEmptyFormValue(value: unknown): boolean {
  if (value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  return !!value && typeof value === 'object' && Object.keys(value).length === 0;
}

/** Whether the entry's field and the form's field mean the same — the server's form save rule. */
function sameFormMeaning(field: (typeof FORM_FIELDS)[number], written: unknown, sent: unknown): boolean {
  if (field === 'type') return (written ?? 'stdio') === (sent ?? 'stdio');
  if (field === 'args' || field === 'headers' || field === 'env') {
    if (isEmptyFormValue(written) && isEmptyFormValue(sent)) return true;
  }
  return JSON.stringify(written) === JSON.stringify(sent);
}

const SERVER_TYPES: readonly HarnessMcpServerType[] = ['stdio', 'sse', 'http', 'ws'];

/** The engine sends headers on http and sse servers (RU-11.1.2 #7). */
function takesHeaders(type: HarnessMcpServerType): boolean {
  return type === 'http' || type === 'sse';
}

interface FormDrafts {
  type: HarnessMcpServerType;
  command: string;
  args: string;
  url: string;
  headers: Record<string, string>;
  env: Record<string, string>;
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
}

function draftsFromConfig(cfg: HarnessMcpServerConfig): FormDrafts {
  return {
    type: SERVER_TYPES.includes(cfg.type as HarnessMcpServerType) ? (cfg.type as HarnessMcpServerType) : 'stdio',
    command: typeof cfg.command === 'string' ? cfg.command : '',
    args: Array.isArray(cfg.args) ? cfg.args.filter((a) => typeof a === 'string').join('\n') : '',
    url: typeof cfg.url === 'string' ? cfg.url : '',
    headers: stringRecord(cfg.headers),
    env: stringRecord(cfg.env),
  };
}

function configFromDrafts(d: FormDrafts): HarnessMcpServerConfig {
  const cfg: HarnessMcpServerConfig = {};
  if (d.type !== 'stdio') cfg.type = d.type;
  if (d.type === 'stdio') {
    if (d.command.trim()) cfg.command = d.command;
    const args = d.args.split(/\r?\n/).filter((s) => s.trim() !== '');
    if (args.length > 0) cfg.args = args;
  } else {
    if (d.url.trim()) cfg.url = d.url;
    if (takesHeaders(d.type) && Object.keys(d.headers).length > 0) {
      cfg.headers = { ...d.headers };
    }
  }
  if (Object.keys(d.env).length > 0) cfg.env = { ...d.env };
  return cfg;
}

function parseRawEntry(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The raw text with the form's fields written into it the way the server's form save
 * merges them — the entry's other fields stay (RU-11.1.2 #5).
 */
function patchRawEntry(raw: string, cfg: HarnessMcpServerConfig): string {
  const entry = parseRawEntry(raw);
  if (!entry) return raw;
  // The form shows what the text already says — the text stays as written.
  if (JSON.stringify(configFromDrafts(draftsFromConfig(entry as HarnessMcpServerConfig))) === JSON.stringify(cfg)) {
    return raw;
  }
  const next: Record<string, unknown> = { ...entry };
  for (const field of FORM_FIELDS) {
    // A field whose meaning the form keeps stays as the text writes it (RU-10.1.2 v2 #30).
    if (sameFormMeaning(field, entry[field], cfg[field])) continue;
    if (cfg[field] !== undefined) next[field] = cfg[field];
    else delete next[field];
  }
  return JSON.stringify(next, null, 2);
}

export function McpEditor({ card, projectSlug, initialScope, onClose }: Props) {
  const { t } = useTranslation('settings');
  // Escape closes it like × (RU-11.3 v2 #25).
  useOverlayEscape(true, onClose);
  const { resolvedTheme } = useTheme();
  const reload = useHarnessMcpStore((s) => s.load);
  // A deleted server, like a toggled one, is gone from the next user message (RU-11.1.2 #25).
  const announceWritten = useHarnessMcpStore((s) => s.showFreshSpawnBanner);

  const [selectedSource, setSelectedSource] = useState<HarnessMcpSource>(
    () =>
      (initialScope !== undefined ? card.sources.find((s) => s.scope === initialScope) : undefined) ??
      card.sources.find((s) => s.scope === card.activeScope) ??
      card.sources[0],
  );
  const [data, setData] = useState<HarnessMcpReadResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<EditorMode>('form');
  const [save, setSave] = useState<SaveState>({
    isSaving: false,
    mtime: '',
    staleBanner: false,
    freshFromDisk: null,
  });

  const isReadOnly = selectedSource.scope === 'plugin';

  // Story 30.7 (Task D.1-D.4): inline alert state for the
  // `.gitignore` pattern-missing flow. When set, the user sees a confirm/
  // cancel prompt; confirming appends `**/.claude/**/*.local.*` and retries
  // the sibling save. Cancel surfaces the fallback-hint and aborts.
  const [gitignorePrompt, setGitignorePrompt] = useState<
    | null
    | {
        siblingRelativePath: string;
        retry: () => Promise<void>;
      }
  >(null);

  const [typeDraft, setTypeDraft] = useState<HarnessMcpServerType>('stdio');
  const [commandDraft, setCommandDraft] = useState('');
  const [argsDraft, setArgsDraft] = useState('');
  const [urlDraft, setUrlDraft] = useState('');
  const [headersDraft, setHeadersDraft] = useState<Record<string, string>>({});
  const [envDraft, setEnvDraft] = useState<Record<string, string>>({});
  const [rawDraft, setRawDraft] = useState('');
  const [rawParseError, setRawParseError] = useState(false);
  const [maskedFields, setMaskedFields] = useState<Set<string>>(new Set());
  const [pendingTypeChange, setPendingTypeChange] = useState<HarnessMcpServerType | null>(null);
  const [jsonExt, setJsonExt] = useState<Extension | null>(null);

  // Reads and writes run one at a time, each with the file generation the one before it
  // left — an edit typed while a save is in flight no longer goes out with the mtime
  // that save replaced (RU-11.1.2 #9), and a source's read lands after the writes queued
  // for the source before it.
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const generationRef = useRef<{ mtime: string; version?: string }>({ mtime: '' });
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A save waiting out the debounce — sent at once on close, a mode or a source switch (#8).
  const pendingSaveRef = useRef<(() => Promise<void>) | null>(null);

  const enqueue = useCallback((run: () => Promise<void>): Promise<void> => {
    const next = writeChainRef.current.then(run);
    writeChainRef.current = next.catch(() => {});
    return next;
  }, []);

  const adoptSaved = useCallback((res: { mtime: string; version?: string }) => {
    generationRef.current = { mtime: res.mtime, version: res.version };
    setSave({ isSaving: false, mtime: res.mtime, version: res.version, staleBanner: false, freshFromDisk: null });
  }, []);

  const applyDrafts = useCallback((d: FormDrafts) => {
    setTypeDraft(d.type);
    setCommandDraft(d.command);
    setArgsDraft(d.args);
    setUrlDraft(d.url);
    setHeadersDraft(d.headers);
    setEnvDraft(d.env);
  }, []);

  const cancelPendingSave = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    pendingSaveRef.current = null;
  }, []);

  const flushPendingSave = useCallback(() => {
    const pending = pendingSaveRef.current;
    cancelPendingSave();
    if (pending) void enqueue(pending);
  }, [cancelPendingSave, enqueue]);

  const scheduleSave = useCallback((run: () => Promise<void>) => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    pendingSaveRef.current = run;
    saveTimer.current = setTimeout(flushPendingSave, DEBOUNCE_MS);
  }, [flushPendingSave]);

  // Lazy-load the json grammar once.
  useEffect(() => {
    let alive = true;
    void lazyJsonExt().then((ext) => {
      if (alive) setJsonExt(ext);
    });
    return () => {
      alive = false;
    };
  }, []);

  // Fetch entry whenever the user picks a different source. A read for a source the user
  // has since left is dropped (RU-11.1.2 #15).
  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setError(null);
    void enqueue(async () => {
      if (cancelled) return;
      try {
        const res = await readMcp(card.name, {
          scope: selectedSource.scope,
          projectSlug: selectedSource.projectSlug ?? projectSlug,
          pluginKey: selectedSource.pluginKey,
          fileKind: selectedSource.sourceFileKind,
        });
        if (cancelled) return;
        setData(res);
        applyDrafts(draftsFromConfig(res.config));
        setRawDraft(res.raw);
        adoptSaved(res);
      } catch (err) {
        if (!cancelled) setError(err instanceof ApiError ? err.message : (err as Error).message);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [adoptSaved, applyDrafts, card.name, enqueue, projectSlug, selectedSource]);

  const buildConfig = useCallback(
    (): HarnessMcpServerConfig => configFromDrafts({
      type: typeDraft,
      command: commandDraft,
      args: argsDraft,
      url: urlDraft,
      headers: headersDraft,
      env: envDraft,
    }),
    [typeDraft, commandDraft, argsDraft, urlDraft, headersDraft, envDraft],
  );

  // Story 30.7 (Task C.4): when the server hard-blocks the save with
  // `HARNESS_SECRET_ON_SHARED`, open the cross-panel dialog with the mcp
  // domain's label + a real routing callback. The routing call invokes
  // `secretOnSharedRouter.routeToLocal('mcp', …)` which performs a
  // share-scope pre-check and dispatches the sibling-save via the
  // `{scope:'local'}` body branch on the existing update route.
  // - gitignorePatternMissing → opens the inline gitignore-append prompt
  //   below; the prompt's "Confirm" retries the same routing call.
  // - apiError → surfaces a network-style toast.
  // The `onMarkNotSecret` callback just closes the dialog — re-saving will
  // re-trigger the block (per-save opt-out is the original intent).
  const performMoveToLocal = useCallback(
    async (cfgForRoute: HarnessMcpServerConfig): Promise<void> => {
      if (selectedSource.scope !== 'project') {
        // User scope (`~/.claude`) is not git-tracked, so the server's
        // share-scope guard never fires here — reaching this branch would
        // be a server-side bug, not a UX path we need to explain. Just
        // close the dialog silently to avoid a confusing toast.
        useSecretOnSharedDialogStore.getState().close();
        return;
      }
      const result = await routeToLocal({
        domain: 'mcp',
        projectSlug: selectedSource.projectSlug ?? projectSlug,
        card: { name: card.name, expectedMtime: generationRef.current.mtime },
        payload: { mcpConfig: cfgForRoute },
      });
      if (result.ok) {
        // The server now lives in this project's local entry, which takes over from the shared
        // one; this editor is bound to the shared source and holds the secret, so it closes —
        // like the hook move — without sending a change still waiting out the debounce
        // (RU-11.1.2 v2 #46).
        cancelPendingSave();
        void reload(projectSlug);
        onClose();
        return;
      }
      if (result.reason === 'gitignorePatternMissing') {
        setGitignorePrompt({
          siblingRelativePath: result.siblingRelativePath,
          retry: () => performMoveToLocal(cfgForRoute),
        });
        return;
      }
      if (result.reason === 'siblingNotIgnorable') {
        const { key, params } = describeSiblingNotIgnorable(result.siblingRelativePath, result.cause);
        setError(t(key, params));
        return;
      }
      setError(t('harness.tools.secretOnShared.routing.apiErrorToast'));
    },
    [cancelPendingSave, card.name, onClose, projectSlug, reload, selectedSource.projectSlug, selectedSource.scope, t],
  );

  const handleSecretOnSharedError = useCallback((err: unknown, cfgForRoute: HarnessMcpServerConfig): boolean => {
    if (!(err instanceof ApiError) || err.code !== 'HARNESS_SECRET_ON_SHARED') {
      return false;
    }
    const details = (err.details ?? {}) as {
      relativePath?: string;
      lines?: number[];
      paths?: string[];
    };
    const locations = [
      ...(details.lines?.map((n) => `line ${n}`) ?? []),
      ...(details.paths ?? []),
    ];
    const fileName = selectedSource.sourceFileKind === 'mcp.json'
      ? '.mcp.json'
      : '.claude/settings.json';
    const fallbackPath = selectedSource.scope === 'project'
      ? fileName
      : `~/${fileName}`;
    useSecretOnSharedDialogStore.getState().open({
      origin: 'mcp',
      targetPath: details.relativePath ?? fallbackPath,
      secretLocations: locations,
      actionLabelKey: getActionLabelKey('mcp'),
      onMoveToLocal: () => {
        void performMoveToLocal(cfgForRoute);
      },
      onMarkNotSecret: () => {
        useSecretOnSharedDialogStore.getState().close();
      },
    });
    return true;
  }, [performMoveToLocal, selectedSource.scope, selectedSource.sourceFileKind]);

  // Disk has been updated under us. Fetch the fresh content but **do not**
  // auto-apply it to drafts or auto-bump the mtime — the user must explicitly
  // pick Reload (overwrite their drafts with disk) or Overwrite (force-save
  // their drafts over disk).
  const showDiskVersion = useCallback(async (source: HarnessMcpSource) => {
    const fresh = await readMcp(card.name, {
      scope: source.scope,
      projectSlug: source.projectSlug ?? projectSlug,
      pluginKey: source.pluginKey,
      fileKind: source.sourceFileKind,
    });
    setSave((s) => ({ ...s, staleBanner: true, freshFromDisk: fresh }));
  }, [card.name, projectSlug]);

  const scheduleFormSave = useCallback(
    (cfg: HarnessMcpServerConfig) => {
      if (isReadOnly) return;
      const source = selectedSource;
      scheduleSave(async () => {
        // Validate at the boundary to keep the inline error consistent with the
        // save attempt — the server applies the same checks via Zod.
        const type = cfg.type ?? 'stdio';
        if (type === 'stdio' && !cfg.command) return;
        if (type !== 'stdio' && !cfg.url) return;
        setSave((s) => ({ ...s, isSaving: true, staleBanner: false }));
        try {
          const { mtime, version } = generationRef.current;
          const res = await updateMcp(
            card.name,
            {
              scope: source.scope as 'project' | 'user' | 'local',
              projectSlug: source.projectSlug ?? projectSlug,
            },
            { config: cfg, expectedMtime: mtime, ...(version !== undefined ? { expectedVersion: version } : {}) },
          );
          adoptSaved(res);
          void reload(projectSlug);
        } catch (err) {
          setSave((s) => ({ ...s, isSaving: false }));
          if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
            await showDiskVersion(source);
          } else if (!handleSecretOnSharedError(err, cfg)) {
            setError(err instanceof ApiError ? err.message : (err as Error).message);
          }
        }
      });
    },
    [adoptSaved, card.name, handleSecretOnSharedError, isReadOnly, projectSlug, reload, scheduleSave, selectedSource, showDiskVersion],
  );

  const scheduleRawSave = useCallback(
    (next: string) => {
      if (isReadOnly) return;
      const source = selectedSource;
      scheduleSave(async () => {
        try {
          JSON.parse(next);
          setRawParseError(false);
        } catch {
          setRawParseError(true);
          return;
        }
        setSave((s) => ({ ...s, isSaving: true, staleBanner: false }));
        try {
          const { mtime, version } = generationRef.current;
          const res = await updateMcp(
            card.name,
            {
              scope: source.scope as 'project' | 'user' | 'local',
              projectSlug: source.projectSlug ?? projectSlug,
            },
            { raw: next, expectedMtime: mtime, ...(version !== undefined ? { expectedVersion: version } : {}) },
          );
          adoptSaved(res);
          void reload(projectSlug);
        } catch (err) {
          setSave((s) => ({ ...s, isSaving: false }));
          if (err instanceof ApiError && err.code === 'HARNESS_PARSE_ERROR') {
            setRawParseError(true);
            return;
          }
          if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
            // See scheduleFormSave: stash the fresh disk content so the
            // staleBanner can offer Reload / Overwrite — do not silently
            // bump the mtime.
            await showDiskVersion(source);
          } else {
            // Raw mode: parse the JSON back to a config so the router can
            // forward it via the {scope:'local'} sibling-save path. If the
            // parse fails (the user just typed garbage), fall back to the
            // generic error toast.
            let rawCfg: HarnessMcpServerConfig | null = null;
            try {
              rawCfg = JSON.parse(next) as HarnessMcpServerConfig;
            } catch {
              rawCfg = null;
            }
            if (rawCfg && handleSecretOnSharedError(err, rawCfg)) {
              return;
            }
            setError(err instanceof ApiError ? err.message : (err as Error).message);
          }
        }
      });
    },
    [adoptSaved, card.name, handleSecretOnSharedError, isReadOnly, projectSlug, reload, scheduleSave, selectedSource, showDiskVersion],
  );

  // Closing the editor (×, backdrop, Esc) sends the change still waiting out the debounce (#8).
  useEffect(() => () => flushPendingSave(), [flushPendingSave]);

  // Subscribe to external-change events so disk edits made while the editor
  // is open surface the reload/overwrite choice immediately, not just on
  // the next save attempt. Plugin sources never fire watcher events so we
  // skip the wiring there.
  useEffect(() => {
    if (isReadOnly) return;
    const socket = getSocket();
    const targetBasename = basename(selectedSource.absoluteFile);
    const handler = (payload: HarnessExternalChangeEvent) => {
      if (payload.scope !== selectedSource.scope) return;
      if (basename(payload.path) !== targetBasename) return;
      // Refetch and surface the staleBanner only when the on-disk mtime has
      // actually moved — avoids a no-op banner when the watcher event was
      // raised by our own save (writeFileNoOp flips the suppress window but
      // can race on slow filesystems).
      void readMcp(card.name, {
        scope: selectedSource.scope,
        projectSlug: selectedSource.projectSlug ?? projectSlug,
        pluginKey: selectedSource.pluginKey,
        fileKind: selectedSource.sourceFileKind,
      })
        .then((fresh) => {
          setSave((s) => {
            if (!s.mtime) return s;
            // In the engine's `~/.claude.json` the version names this scope's section and the
            // engine rewrites other keys all the time — the same axis the server guards a save
            // on (SR-C v2 verify 신규-A). Elsewhere a change that kept the mtime still shows
            // in the content version (RU-15.1 v2 #3).
            const moved = selectedSource.sourceFileKind === 'claude.json' && s.version !== undefined
              ? fresh.version !== s.version
              : fresh.mtime !== s.mtime || fresh.version !== s.version;
            if (!moved) return s;
            return { ...s, staleBanner: true, freshFromDisk: fresh };
          });
        })
        .catch(() => {
          // Silent — a missing file mid-flight just means the next save
          // will take the create path.
        });
    };
    socket.on('harness:external-change', handler);
    return () => {
      socket.off('harness:external-change', handler);
    };
  }, [card.name, isReadOnly, projectSlug, selectedSource]);

  const applyReloadFromDisk = useCallback(() => {
    const fresh = save.freshFromDisk;
    if (!fresh) return;
    cancelPendingSave();
    setData(fresh);
    applyDrafts(draftsFromConfig(fresh.config));
    setRawDraft(fresh.raw);
    setRawParseError(false);
    adoptSaved(fresh);
  }, [adoptSaved, applyDrafts, cancelPendingSave, save.freshFromDisk]);

  const commitOverwrite = useCallback(async () => {
    if (isReadOnly) return;
    cancelPendingSave();
    const source = selectedSource;
    const body = mode === 'raw'
      ? { raw: rawDraft }
      : { config: buildConfig() };
    let cfgForRoute: HarnessMcpServerConfig | null = null;
    if (mode === 'raw') {
      try {
        cfgForRoute = JSON.parse(rawDraft) as HarnessMcpServerConfig;
      } catch {
        cfgForRoute = null;
      }
    } else {
      cfgForRoute = buildConfig();
    }
    setSave((s) => ({ ...s, isSaving: true }));
    await enqueue(async () => {
      try {
        // No expectedMtime → server skips the STALE_WRITE check and our
        // drafts win over whatever showed up on disk.
        const res = await updateMcp(
          card.name,
          {
            scope: source.scope as 'project' | 'user' | 'local',
            projectSlug: source.projectSlug ?? projectSlug,
          },
          body,
        );
        adoptSaved(res);
        void reload(projectSlug);
      } catch (err) {
        setSave((s) => ({ ...s, isSaving: false }));
        if (!cfgForRoute || !handleSecretOnSharedError(err, cfgForRoute)) {
          setError(err instanceof ApiError ? err.message : (err as Error).message);
        }
      }
    });
  }, [
    adoptSaved,
    buildConfig,
    cancelPendingSave,
    card.name,
    enqueue,
    handleSecretOnSharedError,
    isReadOnly,
    mode,
    projectSlug,
    rawDraft,
    reload,
    selectedSource,
  ]);

  // Story 28.3 AC1(d): delete the server from the source picked — a turned-off one from its
  // backup, which the server resolves (RU-11.1.2 #25). A change still waiting out the
  // debounce is dropped, and the delete waits for the writes in flight so it carries the
  // generation they left.
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const handleDelete = useCallback(async () => {
    if (isReadOnly) return;
    setDeleteConfirmOpen(false);
    cancelPendingSave();
    const source = selectedSource;
    setSave((s) => ({ ...s, isSaving: true }));
    await enqueue(async () => {
      try {
        const { mtime, version } = generationRef.current;
        await deleteMcp(
          card.name,
          {
            scope: source.scope as 'project' | 'user' | 'local',
            projectSlug: source.projectSlug ?? projectSlug,
          },
          { expectedMtime: mtime, ...(version !== undefined ? { expectedVersion: version } : {}) },
        );
        void reload(projectSlug);
        announceWritten();
        onClose();
      } catch (err) {
        setSave((s) => ({ ...s, isSaving: false }));
        if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
          // The file moved since it was read — show the disk version; delete again after a reload.
          await showDiskVersion(source);
        } else {
          setError(err instanceof ApiError ? err.message : (err as Error).message);
        }
      }
    });
  }, [announceWritten, cancelPendingSave, card.name, enqueue, isReadOnly, onClose, projectSlug, reload, selectedSource, showDiskVersion]);

  // Both views edit one entry: each opens with what the other changed, and a save still
  // waiting goes out first (RU-11.1.2 #5).
  const switchMode = (next: EditorMode) => {
    if (next === mode) return;
    flushPendingSave();
    if (next === 'raw') {
      setRawDraft((prev) => patchRawEntry(prev, buildConfig()));
    } else {
      const entry = parseRawEntry(rawDraft);
      if (entry) applyDrafts(draftsFromConfig(entry as HarnessMcpServerConfig));
    }
    setMode(next);
  };

  const switchSource = (next: HarnessMcpSource) => {
    // Edits to the source being left are saved to it before the next one is read.
    flushPendingSave();
    setSelectedSource(next);
  };

  // Type switching warns when changing would discard fields.
  const handleTypeRequest = (next: HarnessMcpServerType) => {
    if (next === typeDraft) return;
    const cur = typeDraft;
    const losingStdio = cur === 'stdio' && next !== 'stdio' && (commandDraft || argsDraft.trim());
    const losingNetwork = cur !== 'stdio' && next === 'stdio' && urlDraft;
    const losingHeaders = takesHeaders(cur) && !takesHeaders(next) && Object.keys(headersDraft).length > 0;
    if (losingStdio || losingNetwork || losingHeaders) {
      setPendingTypeChange(next);
      return;
    }
    applyTypeChange(next);
  };

  const applyTypeChange = (next: HarnessMcpServerType) => {
    if (next === 'stdio') {
      setUrlDraft('');
    }
    if (next !== 'stdio') {
      setCommandDraft('');
      setArgsDraft('');
    }
    if (!takesHeaders(next)) {
      setHeadersDraft({});
    }
    setTypeDraft(next);
    setPendingTypeChange(null);
    setTimeout(() => {
      const cfg: HarnessMcpServerConfig = {
        ...(next !== 'stdio' ? { type: next } : {}),
        ...(next === 'stdio' ? {} : { url: urlDraft }),
      };
      if (takesHeaders(next) && Object.keys(headersDraft).length > 0) cfg.headers = { ...headersDraft };
      if (Object.keys(envDraft).length > 0) cfg.env = { ...envDraft };
      scheduleFormSave(cfg);
    }, 0);
  };

  // Form validation
  const commandInvalid = typeDraft === 'stdio' && commandDraft.trim() === '';
  const urlInvalid = typeDraft !== 'stdio' && urlDraft.trim() === '';

  const codeMirrorTheme = resolvedTheme === 'dark' ? oneDark : 'light';
  const codeMirrorExtensions: Extension[] = [EditorView.lineWrapping];
  if (jsonExt) codeMirrorExtensions.push(jsonExt);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="mcp-editor-title"
        className="bg-white dark:bg-surface-raised rounded-2xl shadow-2xl max-w-3xl w-full min-w-0 max-h-[85vh] flex flex-col mx-4 ring-1 ring-gray-200 dark:ring-gray-700"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-gray-100 dark:border-surface-line/50 flex-shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <h2
              id="mcp-editor-title"
              className="text-base font-semibold text-gray-900 dark:text-gray-100 truncate"
            >
              {card.name}
            </h2>
            {card.sources.length > 1 && (
              <select
                value={`${selectedSource.scope}#${selectedSource.pluginKey ?? ''}`}
                onChange={(e) => {
                  const [scope, pluginKey] = e.target.value.split('#');
                  const next = card.sources.find(
                    (s) => s.scope === scope && (s.pluginKey ?? '') === pluginKey,
                  );
                  if (next) switchSource(next);
                }}
                className="min-w-0 text-xs px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-100"
              >
                {card.sources.map((src) => (
                  <option
                    key={`${src.scope}#${src.pluginKey ?? ''}`}
                    value={`${src.scope}#${src.pluginKey ?? ''}`}
                  >
                    {`${t(`harness.mcp.scopeBadge.${src.scope}`)}${
                      src.pluginKey ? ` (${src.pluginKey})` : ''
                    }`}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className="flex items-center gap-2">
            <ModeToggle
              mode={mode}
              onChange={switchMode}
              disabled={rawParseError}
              t={t}
            />
            <button
              type="button"
              aria-label={t('harness.mcp.editor.close', { defaultValue: 'Close' })}
              onClick={onClose}
              className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="overflow-y-auto flex-1 min-h-0 px-5 py-4 space-y-4">
          {save.staleBanner && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
            >
              <p>{t('harness.mcp.editor.staleBanner')}</p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={applyReloadFromDisk}
                  disabled={!save.freshFromDisk || save.isSaving}
                  className="inline-flex items-center rounded bg-amber-600 hover:bg-amber-700 px-2 py-1 text-white text-[11px] font-medium disabled:opacity-50"
                >
                  {t('harness.mcp.editor.staleReload', { defaultValue: 'Reload from disk' })}
                </button>
                <button
                  type="button"
                  onClick={() => void commitOverwrite()}
                  disabled={save.isSaving}
                  className="inline-flex items-center rounded border border-amber-600 text-amber-800 dark:text-amber-100 hover:bg-amber-100 dark:hover:bg-amber-800/40 px-2 py-1 text-[11px] font-medium disabled:opacity-50"
                >
                  {t('harness.mcp.editor.staleOverwrite', { defaultValue: 'Overwrite disk version' })}
                </button>
              </div>
            </div>
          )}
          {rawParseError && (
            <div
              role="alert"
              className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-xs text-red-800 dark:text-red-200"
            >
              {t('harness.mcp.editor.rawParseError')}
            </div>
          )}
          {error && (
            <div
              role="alert"
              className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-xs text-red-800 dark:text-red-200"
            >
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
                      await appendGitignorePattern(
                        selectedSource.projectSlug ?? projectSlug,
                        REQUIRED_LOCAL_PATTERN,
                      );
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
          {isLoading && (
            <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
              <Loader2 className="w-4 h-4 animate-spin" />
              {t('harness.mcp.editor.loading', { defaultValue: 'Loading…' })}
            </div>
          )}

          {!isLoading && data && mode === 'form' && (
            <section className="space-y-3">
              <div>
                <label className="block text-xs text-gray-600 dark:text-gray-300 mb-1">
                  {t('harness.mcp.editor.type')}
                </label>
                <select
                  value={typeDraft}
                  disabled={isReadOnly}
                  onChange={(e) => handleTypeRequest(e.target.value as HarnessMcpServerType)}
                  className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-sm font-mono text-gray-900 dark:text-gray-100 disabled:opacity-60"
                >
                  <option value="stdio">stdio</option>
                  <option value="sse">sse</option>
                  <option value="http">http</option>
                  <option value="ws">ws</option>
                </select>
              </div>

              {typeDraft === 'stdio' && (
                <>
                  <div>
                    <label
                      htmlFor="mcp-command"
                      className="block text-xs text-gray-600 dark:text-gray-300 mb-1"
                    >
                      {t('harness.mcp.editor.command')}
                    </label>
                    <input
                      id="mcp-command"
                      type="text"
                      value={commandDraft}
                      disabled={isReadOnly}
                      onChange={(e) => {
                        setCommandDraft(e.target.value);
                        scheduleFormSave({
                          ...buildConfig(),
                          command: e.target.value,
                        });
                      }}
                      aria-invalid={commandInvalid}
                      className={`w-full px-2 py-1 rounded border bg-white dark:bg-gray-900 text-sm font-mono text-gray-900 dark:text-gray-100 ${
                        commandInvalid ? 'border-red-400' : 'border-gray-300 dark:border-gray-600'
                      } disabled:opacity-60`}
                    />
                    {commandInvalid && (
                      <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                        {t('harness.mcp.editor.required.command')}
                      </p>
                    )}
                  </div>
                  <div>
                    <label
                      htmlFor="mcp-args"
                      className="block text-xs text-gray-600 dark:text-gray-300 mb-1"
                    >
                      {t('harness.mcp.editor.args')}
                    </label>
                    <textarea
                      id="mcp-args"
                      rows={3}
                      value={argsDraft}
                      disabled={isReadOnly}
                      onChange={(e) => {
                        setArgsDraft(e.target.value);
                        const args = e.target.value
                          .split(/\r?\n/)
                          .filter((s) => s.trim() !== '');
                        scheduleFormSave({ ...buildConfig(), args });
                      }}
                      className="w-full px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-sm font-mono text-gray-900 dark:text-gray-100 disabled:opacity-60"
                    />
                  </div>
                </>
              )}

              {typeDraft !== 'stdio' && (
                <>
                  <div>
                    <label
                      htmlFor="mcp-url"
                      className="block text-xs text-gray-600 dark:text-gray-300 mb-1"
                    >
                      {t('harness.mcp.editor.url')}
                    </label>
                    <input
                      id="mcp-url"
                      type="text"
                      value={urlDraft}
                      disabled={isReadOnly}
                      onChange={(e) => {
                        setUrlDraft(e.target.value);
                        scheduleFormSave({ ...buildConfig(), url: e.target.value });
                      }}
                      aria-invalid={urlInvalid}
                      className={`w-full px-2 py-1 rounded border bg-white dark:bg-gray-900 text-sm font-mono text-gray-900 dark:text-gray-100 ${
                        urlInvalid ? 'border-red-400' : 'border-gray-300 dark:border-gray-600'
                      } disabled:opacity-60`}
                    />
                    {urlInvalid && (
                      <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                        {t('harness.mcp.editor.required.url', { type: typeDraft })}
                      </p>
                    )}
                  </div>
                </>
              )}

              {takesHeaders(typeDraft) && (
                <KeyValueRows
                  label={t('harness.mcp.editor.headers')}
                  rows={headersDraft}
                  onChange={(next) => {
                    setHeadersDraft(next);
                    scheduleFormSave({ ...buildConfig(), headers: next });
                  }}
                  masked={maskedFields}
                  onToggleMask={(k) => {
                    setMaskedFields((prev) => {
                      const set = new Set(prev);
                      const id = `headers.${k}`;
                      if (set.has(id)) set.delete(id);
                      else set.add(id);
                      return set;
                    });
                  }}
                  prefix="headers"
                  isReadOnly={isReadOnly}
                  t={t}
                />
              )}

              <KeyValueRows
                label={t('harness.mcp.editor.env')}
                rows={envDraft}
                onChange={(next) => {
                  setEnvDraft(next);
                  scheduleFormSave({ ...buildConfig(), env: next });
                }}
                masked={maskedFields}
                onToggleMask={(k) => {
                  setMaskedFields((prev) => {
                    const set = new Set(prev);
                    const id = `env.${k}`;
                    if (set.has(id)) set.delete(id);
                    else set.add(id);
                    return set;
                  });
                }}
                prefix="env"
                isReadOnly={isReadOnly}
                t={t}
              />
            </section>
          )}

          {!isLoading && data && mode === 'raw' && (
            <section className="space-y-2">
              <div className="border border-gray-200 dark:border-gray-700 rounded min-h-[400px]">
                <Suspense fallback={<EditorFallback t={t} />}>
                  <LazyCodeMirror
                    value={rawDraft}
                    extensions={codeMirrorExtensions}
                    theme={codeMirrorTheme}
                    readOnly={isReadOnly}
                    height="400px"
                    onChange={(value: string) => {
                      setRawDraft(value);
                      scheduleRawSave(value);
                    }}
                    basicSetup={{ lineNumbers: true, foldGutter: false, tabSize: 2 }}
                  />
                </Suspense>
              </div>
            </section>
          )}
        </div>

        {!isReadOnly && (
          <div className="flex items-center px-5 py-3 border-t border-gray-100 dark:border-surface-line/50 flex-shrink-0">
            <button
              type="button"
              data-testid="mcp-editor-delete"
              onClick={() => setDeleteConfirmOpen(true)}
              disabled={save.isSaving || isLoading || !data}
              className="px-3 py-1.5 text-sm rounded-md text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 disabled:opacity-50"
            >
              {t('harness.mcp.editor.delete.label')}
            </button>
          </div>
        )}

        {deleteConfirmOpen && (
          <EditorDeleteConfirm
            message={t('harness.mcp.editor.delete.confirm', {
              name: card.name,
              scope: t(`harness.mcp.scopeBadge.${selectedSource.scope}`),
            })}
            submitLabel={t('harness.mcp.editor.delete.submit')}
            cancelLabel={t('button.cancel', { ns: 'common' })}
            onCancel={() => setDeleteConfirmOpen(false)}
            onConfirm={() => void handleDelete()}
          />
        )}

        {pendingTypeChange && (
          <TypeChangeConfirm
            from={typeDraft}
            to={pendingTypeChange}
            onCancel={() => setPendingTypeChange(null)}
            onConfirm={() => applyTypeChange(pendingTypeChange)}
            t={t}
          />
        )}
      </div>
    </div>
  );
}

function EditorFallback({ t }: { t: (key: string, opts?: Record<string, unknown>) => string }) {
  return (
    <div className="flex items-center justify-center h-[200px] text-sm text-gray-500 dark:text-gray-400">
      <Loader2 className="w-4 h-4 animate-spin mr-2" />
      {t('harness.mcp.editor.loadingEditor', { defaultValue: 'Loading editor…' })}
    </div>
  );
}

function ModeToggle({
  mode,
  onChange,
  disabled,
  t,
}: {
  mode: EditorMode;
  onChange(next: EditorMode): void;
  disabled: boolean;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  return (
    <div className="inline-flex rounded-md border border-gray-300 dark:border-gray-600 text-xs overflow-hidden">
      <button
        type="button"
        onClick={() => onChange('form')}
        disabled={disabled}
        title={disabled ? t('harness.mcp.editor.rawParseError') : undefined}
        className={
          'px-2 py-1 ' + (mode === 'form'
            ? 'bg-blue-600 text-white'
            : 'bg-white dark:bg-gray-900 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800') + (disabled ? ' opacity-50 cursor-not-allowed' : '')
        }
      >
        {t('harness.mcp.editor.modeForm', { defaultValue: 'Form' })}
      </button>
      <button
        type="button"
        onClick={() => onChange('raw')}
        className={
          'px-2 py-1 ' + (mode === 'raw'
            ? 'bg-blue-600 text-white'
            : 'bg-white dark:bg-gray-900 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800')
        }
      >
        {t('harness.mcp.editor.modeRaw', { defaultValue: 'Raw' })}
      </button>
    </div>
  );
}

function TypeChangeConfirm({
  from,
  to,
  onCancel,
  onConfirm,
  t,
}: {
  from: HarnessMcpServerType;
  to: HarnessMcpServerType;
  onCancel(): void;
  onConfirm(): void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  // Opened over the editor — Escape cancels this, not the editor (RU-11.3 v2 #25).
  useOverlayEscape(true, onCancel);
  return (
    <div
      className="absolute inset-0 z-10 flex items-center justify-center bg-black/40"
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="bg-white dark:bg-surface-raised rounded-xl shadow-xl max-w-md w-full mx-4 ring-1 ring-gray-200 dark:ring-gray-700 p-4"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100 mb-2">
          {t('harness.mcp.editor.typeChange.title')}
        </h3>
        <p className="text-xs text-gray-700 dark:text-gray-200 mb-4">
          {t('harness.mcp.editor.typeChange.intro', { from, to })}
        </p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t('harness.mcp.editor.typeChange.cancel', { defaultValue: 'Cancel' })}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="px-3 py-1.5 text-sm rounded-md bg-blue-600 hover:bg-blue-700 text-white"
          >
            {t('harness.mcp.editor.typeChange.submit', { defaultValue: 'Continue' })}
          </button>
        </div>
      </div>
    </div>
  );
}

interface KeyValueRowsProps {
  label: string;
  rows: Record<string, string>;
  onChange(next: Record<string, string>): void;
  masked: Set<string>;
  onToggleMask(key: string): void;
  prefix: string;
  isReadOnly: boolean;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

function KeyValueRows({
  label,
  rows,
  onChange,
  masked,
  onToggleMask,
  prefix,
  isReadOnly,
  t,
}: KeyValueRowsProps) {
  const entries = Object.entries(rows);
  const [draftKey, setDraftKey] = useState('');
  const [draftValue, setDraftValue] = useState('');
  // The name an add was refused for — it already has a row (RU-11.1.2 v2 #43).
  const [duplicateKey, setDuplicateKey] = useState<string | null>(null);
  const hasRow = (key: string) => Object.prototype.hasOwnProperty.call(rows, key);
  const duplicateShown = duplicateKey !== null && hasRow(duplicateKey);

  const updateValue = (key: string, value: string) => {
    onChange({ ...rows, [key]: value });
  };
  const removeKey = (key: string) => {
    const next = { ...rows };
    delete next[key];
    onChange(next);
  };
  const addRow = () => {
    // The name is what the engine gets — surrounding spaces would make a second,
    // look-alike key (RU-11.1.2 v2 #43).
    const key = draftKey.trim();
    if (!key) return;
    if (hasRow(key)) {
      // Never overwrite the existing value — say why nothing was added and point at its row.
      setDuplicateKey(key);
      return;
    }
    onChange({ ...rows, [key]: draftValue });
    setDraftKey('');
    setDraftValue('');
    setDuplicateKey(null);
  };

  return (
    <div className="space-y-2">
      <h4 className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">{label}</h4>
      <div className="space-y-1">
        {entries.map(([k, v]) => {
          const id = `${prefix}.${k}`;
          const isMasked = masked.has(id);
          const isEnvRef = ENV_REF_RE.test(v);
          const isLikelySecret = !isEnvRef && v.length >= PLAIN_SECRET_LEN;
          return (
            <div key={k} className="flex items-center gap-1">
              <input
                type="text"
                value={k}
                disabled
                data-duplicate={duplicateShown && duplicateKey === k ? 'true' : undefined}
                className={
                  'px-2 py-1 rounded border bg-gray-50 dark:bg-gray-800 text-xs font-mono w-1/3 disabled:opacity-100 '
                  + (duplicateShown && duplicateKey === k
                    ? 'border-red-500 ring-1 ring-red-500 dark:border-red-400 dark:ring-red-400'
                    : 'border-gray-300 dark:border-gray-600')
                }
              />
              <input
                type={isMasked ? 'password' : 'text'}
                value={v}
                disabled={isReadOnly}
                onChange={(e) => updateValue(k, e.target.value)}
                className="flex-1 min-w-0 px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-xs font-mono text-gray-900 dark:text-gray-100 disabled:opacity-60"
              />
              <button
                type="button"
                aria-label={t('harness.mcp.editor.maskToggle', { defaultValue: 'Show / hide value' })}
                onClick={() => onToggleMask(k)}
                className="p-1 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300"
              >
                {isMasked ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
              </button>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => removeKey(k)}
                  className="px-2 py-1 text-xs text-red-600 hover:text-red-800"
                  aria-label={t('harness.mcp.editor.removeRow', { defaultValue: 'Remove row' })}
                >
                  ×
                </button>
              )}
              {isEnvRef && (
                <span className="text-[10px] text-blue-600 dark:text-blue-400" title={t('harness.mcp.secret.envRefMarker') as string}>
                  ${'{}'}
                </span>
              )}
              {isLikelySecret && (
                <span className="text-[10px] text-amber-600 dark:text-amber-400" title={t('harness.mcp.secret.marker') as string}>
                  ●
                </span>
              )}
            </div>
          );
        })}
      </div>
      {!isReadOnly && (
        <div className="flex items-center gap-1">
          <input
            type="text"
            value={draftKey}
            onChange={(e) => {
              setDraftKey(e.target.value);
              setDuplicateKey(null);
            }}
            placeholder={t(`harness.mcp.editor.${prefix}Key`, { defaultValue: 'Key' }) as string}
            className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-xs font-mono text-gray-900 dark:text-gray-100 w-1/3"
          />
          <input
            type="text"
            value={draftValue}
            onChange={(e) => setDraftValue(e.target.value)}
            placeholder={t(`harness.mcp.editor.${prefix}Value`, { defaultValue: 'Value' }) as string}
            className="flex-1 min-w-0 px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-xs font-mono text-gray-900 dark:text-gray-100"
          />
          {/* Only the value input gives way on a narrow editor — the button keeps one line (RU-11.1.2 v2 #36). */}
          <button
            type="button"
            onClick={addRow}
            data-testid={`mcp-editor-${prefix}-add`}
            className="shrink-0 whitespace-nowrap px-2 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-800"
          >
            {t('harness.mcp.editor.addRow', { defaultValue: '+ Add' })}
          </button>
        </div>
      )}
      {!isReadOnly && duplicateShown && (
        <p role="alert" data-testid={`mcp-editor-${prefix}-duplicate`} className="text-xs text-red-600 dark:text-red-400">
          {t('harness.mcp.editor.duplicateKey', { key: duplicateKey })}
        </p>
      )}
    </div>
  );
}
