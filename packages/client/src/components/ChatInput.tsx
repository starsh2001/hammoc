/**
 * ChatInput Component - Multiline text input for chat messages
 * [Source: Story 4.2 - Tasks 2-6, Story 4.7 - Task 4, Story 5.1 - Task 4, Story 5.5 - Tasks 2-5]
 *
 * Features:
 * - Auto-resizing textarea (1-5 lines)
 * - Enter to send, Shift+Enter for newline
 * - IME composition handling (Korean input)
 * - Streaming state disable support
 * - Connection status warning (Story 4.7)
 * - Slash command autocomplete (Story 5.1)
 * - Image attachment via button, drag & drop, clipboard paste (Story 5.5)
 */

import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { Send, Square, Loader2, Paperclip, X, Lock, Link2, Plus, Mic, FileText, ArrowUp, SlidersHorizontal } from 'lucide-react';
import { useWebSocket } from '../hooks/useWebSocket';
import { useChatStore } from '../stores/chatStore';
import { useClickOutside } from '../hooks/useClickOutside';
import { usePromptHistory } from '../hooks/usePromptHistory';
import { CommandPalette } from './CommandPalette';
import { filterCommands, isExactHiddenCommand } from './CommandPalette';
import { StarCommandPalette, filterStarCommands } from './StarCommandPalette';
import { SnippetPalette, filterSnippets } from './SnippetPalette';
import { PromptHistoryPalette } from './PromptHistoryPalette';
import { ProjectMentionPalette } from './ProjectMentionPalette';
import { ProjectMentionChips } from './ProjectMentionChips';
import { useProjectMentions, PROJECT_MENTION_LIST_ID, projectMentionOptionId } from '../hooks/useProjectMentions';
import { PermissionModeSelector, PERMISSION_CYCLE } from './PermissionModeSelector';
import { ModelSelector } from './ModelSelector';
import { CodexControls, CODEX_APPROVAL_CYCLE } from './CodexControls';
import { CodexModelSelector } from './CodexModelSelector';
import { BmadAgentButton } from './BmadAgentButton';
import { FavoritesPopup } from './FavoritesPopup';
import { FavoritesChipBar } from './FavoritesChipBar';
import { ContextUsageDisplay } from './ContextUsageDisplay';
import { UsageStatusBar, CodexUsageStatusBar } from './UsageStatusBar';
import { ConfirmModal } from './ConfirmModal';
import { useSpeechRecognition, getSpeechLang } from '../hooks/useSpeechRecognition';
import type { SlashCommand, StarCommand, SnippetItem, Attachment, PermissionMode, ChatUsage, CommandFavoriteEntry, ThinkingEffort } from '@hammoc/shared';
import { CHAIN_MAX_ITEMS, IMAGE_CONSTRAINTS, PDF_CONSTRAINTS, ATTACHMENT_TOTAL_MAX_SIZE_BYTES, ATTACHMENT_ACCEPT_STRING, TEXT_ATTACHMENT_MIME, isTextAttachmentFile, matchSideEffectCommand } from '@hammoc/shared';
import { generateUUID } from '../utils/uuid';
import { debugLogger } from '../utils/debugLogger';
import { useUnsavedEdit } from '../utils/unsavedEdits';
import { fitTextareaHeight } from '../utils/textareaHeight';

const CODEX_ATTACHMENT_ACCEPT_STRING = ATTACHMENT_ACCEPT_STRING.split(',').filter((type) => type !== 'application/pdf').join(',');

// One intake rule for drop and paste (RU-03.3 #29): image, PDF, or a text/code
// file by MIME *or* name — a .ts arrives as video/mp2t, a .md often with no MIME.
const isAttachableFile = (f: File) => f.type.startsWith('image/') || f.type === 'application/pdf' || isTextAttachmentFile(f.name, f.type);

// The input texts a palette row stands for — what picking it types (minus the
// trailing space), plus a slash command's aliases, as `isExactHiddenCommand`
// matches them (RU-03.3 v2 #40).
const commandRowTexts = (cmd: SlashCommand) => [cmd.command, ...(cmd.aliases ?? []).map((alias) => '/' + alias)];
const starRowTexts = (cmd: StarCommand) => ['*' + cmd.command];
const snippetRowTexts = (snippet: SnippetItem) => ['%' + snippet.name];

// The row of a palette's filtered list the input already names exactly — the one
// to highlight, so neither an earlier partial match nor a preview / description
// match stands in for a name typed out in full. A case-only difference still
// points at the row (picking it fixes the case); -1 when no row is named. Found in
// the filter's flat order, which is the order the palette draws and numbers.
function exactRowIndex<T>(rows: T[], input: string, texts: (row: T) => string[]): number {
  const exact = rows.findIndex((row) => texts(row).includes(input));
  if (exact >= 0) return exact;
  const lower = input.toLowerCase();
  return rows.findIndex((row) => texts(row).some((text) => text.toLowerCase() === lower));
}

// Extensions for clipboard files that arrive without a name; unknown MIME gets none.
const NAMELESS_FILE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv',
};

// Permission mode color mapping for focus ring and send button
const MODE_COLORS: Record<PermissionMode, { ring: string; border: string; button: string }> = {
  plan: {
    ring: 'focus-within:ring-blue-500/40 dark:focus-within:ring-blue-400/40',
    border: 'focus-within:border-blue-500 dark:focus-within:border-blue-400',
    button: 'bg-blue-600 hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600',
  },
  default: {
    ring: 'focus-within:ring-orange-500/40 dark:focus-within:ring-orange-400/40',
    border: 'focus-within:border-orange-500 dark:focus-within:border-orange-400',
    button: 'bg-orange-600 hover:bg-orange-700 dark:bg-orange-500 dark:hover:bg-orange-600',
  },
  acceptEdits: {
    ring: 'focus-within:ring-gray-500/40 dark:focus-within:ring-gray-400/40',
    border: 'focus-within:border-gray-500 dark:focus-within:border-gray-400',
    button: 'bg-gray-600 hover:bg-gray-700 dark:bg-gray-500 dark:hover:bg-surface-hover',
  },
  bypassPermissions: {
    ring: 'focus-within:ring-red-500/40 dark:focus-within:ring-red-400/40',
    border: 'focus-within:border-red-500 dark:focus-within:border-red-400',
    button: 'bg-red-600 hover:bg-red-700 dark:bg-red-500 dark:hover:bg-red-600',
  },
  auto: {
    ring: 'focus-within:ring-cyan-500/40 dark:focus-within:ring-cyan-400/40',
    border: 'focus-within:border-cyan-500 dark:focus-within:border-cyan-400',
    button: 'bg-cyan-600 hover:bg-cyan-700 dark:bg-cyan-500 dark:hover:bg-cyan-600',
  },
  dontAsk: {
    ring: 'focus-within:ring-yellow-500/40 dark:focus-within:ring-yellow-400/40',
    border: 'focus-within:border-yellow-500 dark:focus-within:border-yellow-400',
    button: 'bg-yellow-600 hover:bg-yellow-700 dark:bg-yellow-500 dark:hover:bg-yellow-600',
  },
};

const DEFAULT_MODE_COLORS = MODE_COLORS.default;
/** Hami's conversations (the run-settings line) — not a mode, Hami's sky. */
const HAMI_COLORS: (typeof MODE_COLORS)[PermissionMode] = {
  ring: 'focus-within:ring-sky-500/40 dark:focus-within:ring-sky-400/40',
  border: 'focus-within:border-sky-500 dark:focus-within:border-sky-400',
  button: 'bg-sky-600 hover:bg-sky-700 dark:bg-sky-500 dark:hover:bg-sky-600',
};

// Codex sessions have no permission mode — a fixed emerald identity replaces
// the per-mode focus ring/button colors (Story 41.4).
const CODEX_MODE_COLORS: (typeof MODE_COLORS)[PermissionMode] = {
  ring: 'focus-within:ring-emerald-500/40 dark:focus-within:ring-emerald-400/40',
  border: 'focus-within:border-emerald-500 dark:focus-within:border-emerald-400',
  button: 'bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-600',
};

// Swipe-up-to-open-history thresholds (px) — deliberate upward motion with
// bounded horizontal drift, so taps and sideways pans never trigger it.
const HISTORY_SWIPE_MIN_DISTANCE = 40;
const HISTORY_SWIPE_MAX_DRIFT = 60;

// The Codex writer-lock resends (`id`, and `id:back` for a refusal of one) an input box of
// this tab has handled. The server hands a kept resend again to every tab that opens the
// conversation (RU-01.2.1 v2 verify40 #52) — once handled here, a box drawn again leaves
// it alone, even holding the same text again.
const handledWriterLockResends = new Set<string>();

// Client-only extended attachment with preview URL and File reference
interface ClientAttachment extends Attachment {
  preview: string; // data:${mimeType};base64,${data} Data URL for img src — empty string for PDFs (no <img> preview)
  file: File; // Original File object reference (not sent to server)
}

/** Human-readable byte formatter (B / KB / MB) — small + local to avoid coupling. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Hangul (syllables, jamo, compatibility jamo) is at least half of the non-ASCII characters. */
function readsAsKorean(text: string): boolean {
  let nonAscii = 0;
  let hangul = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code < 0x80) continue;
    nonAscii++;
    if ((code >= 0xac00 && code <= 0xd7a3) || (code >= 0x1100 && code <= 0x11ff) || (code >= 0x3130 && code <= 0x318f)) hangul++;
  }
  return hangul > 0 && hangul * 2 >= nonAscii;
}

/**
 * Read a text/code attachment (Story BS-16): sniff binary (NUL byte in the
 * first 8KB), decode strict UTF-8 with an EUC-KR fallback (legacy Korean
 * Windows files), then re-encode as normalized UTF-8 base64. The bytes the
 * server writes into the project are exactly these, so the decode has to be
 * lossless or refused — never mangled. The mimeType is pinned to text/plain
 * here as well, which is what marks the entry as text on the wire.
 */
async function readTextFileNormalized(file: File): Promise<{ base64: string; bytes: number } | 'binary' | 'encoding'> {
  // FileReader instead of File.arrayBuffer() — same pattern as readFileAsBase64
  // below (works in every supported browser AND jsdom test envs).
  const arrayBuf = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
  const buf = new Uint8Array(arrayBuf);
  if (buf.subarray(0, 8192).includes(0)) return 'binary';
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      text = new TextDecoder('euc-kr', { fatal: true }).decode(buf);
    } catch {
      return 'encoding';
    }
    // A strict EUC-KR decode succeeding proves only that the bytes pair up — a
    // Latin-1 `Größe` (F6 DF) decodes cleanly to `Gr秤e`. Take it as Korean only
    // when Hangul makes up most of what is not ASCII; otherwise refuse rather
    // than mangle (RU-03.3 v2 #21).
    if (!readsAsKorean(text)) return 'encoding';
  }
  const utf8 = new TextEncoder().encode(text);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < utf8.length; i += CHUNK) {
    bin += String.fromCharCode(...utf8.subarray(i, i + CHUNK));
  }
  return { base64: btoa(bin), bytes: utf8.length };
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== 'string') {
        reject(new Error('FileReader result is not a string'));
        return;
      }
      const base64Data = result.split(',')[1];
      if (!base64Data) {
        reject(new Error('Failed to extract base64 data from Data URL'));
        return;
      }
      resolve(base64Data);
    };
    reader.onerror = () => reject(reader.error ?? new Error('FileReader error'));
    reader.readAsDataURL(file);
  });
}

interface ChatInputProps {
  /**
   * Message send callback. Returning false means the page refused it — nothing went
   * out — so the input keeps the text and attachments (RU-03.2.1 v2 verify16 #23).
   */
  onSend: (content: string, attachments?: Attachment[]) => boolean | void;
  /**
   * Whether the page can send right now (default true). False while an unborn
   * conversation's engine or the working directory is still being decided: a submit
   * then is held IN the input — text kept, editing locked, a waiting send button —
   * and goes out once this turns true (RU-03.2.1 v2 verify16 #23).
   */
  sendReady?: boolean;
  /**
   * The page cannot send and waiting will not change that (the project list read
   * failed — the page shows why and how to retry). A submit is not held then — the
   * text stays editable — and a held one is let go, its text back in the person's
   * hands: a hold is only for a wait that ends (RU-03.2.1 v2 verify51 #49).
   */
  sendBlocked?: boolean;
  /**
   * The conversation's kind is not known yet (the project list is still being read or
   * failed): the engine / model / permission controls keep their place but are not
   * shown — a pick made now could belong to a conversation that takes none (Hami)
   * (RU-03.2.1 v2 verify51 #49).
   */
  controlsPending?: boolean;
  /** Disabled state (during streaming) */
  disabled?: boolean;
  /** Placeholder text */
  placeholder?: string;
  /** Available slash commands for autocomplete */
  commands?: SlashCommand[];
  /** Refresh command list from server */
  onCommandRefresh?: () => void;
  /** Whether Claude is currently streaming a response */
  isStreaming?: boolean;
  /** Callback to abort the current response */
  onAbort?: () => void;
  /** Current permission mode */
  permissionMode?: PermissionMode;
  /** Permission mode change callback (`origin` = initiating affordance, for PERM-TRACE) */
  onPermissionModeChange?: (mode: PermissionMode, origin?: string) => void;
  /** Currently selected model */
  selectedModel?: string;
  /** Model change callback */
  onModelChange?: (model: string) => void;
  /** Actual model reported by SDK */
  activeModel?: string | null;
  /** Currently selected thinking effort */
  selectedEffort?: ThinkingEffort;
  /** Effort change callback */
  onEffortChange?: (effort: ThinkingEffort | undefined) => void;
  /** Whether current project is a BMad project */
  isBmadProject?: boolean;
  /** Callback when a BMad agent is selected */
  onAgentSelect?: (agentId: string) => void;
  /** External trigger to open agent list (increment to open) */
  agentListOpenTrigger?: number;
  /** Currently active agent command (for checkmark indicator) */
  activeAgentCommand?: string | null;
  /** Context usage data for donut indicator */
  contextUsage?: ChatUsage | null;
  /** Callback for new session (critical usage) */
  onNewSession?: () => void;
  /** Callback for context compaction */
  onCompact?: () => void;
  /** Check if a command is favorited (Story 9.5) */
  isFavorite?: (command: string) => boolean;
  /** Toggle favorite status for a command (Story 9.5) */
  onToggleFavorite?: (command: string) => void;
  /** Favorite command entries with scope (Story 9.6, BS-1) */
  favoriteCommands?: CommandFavoriteEntry[];
  /** Reorder favorites callback (Story 9.6, BS-1) */
  onReorderFavorites?: (commands: CommandFavoriteEntry[]) => void;
  /** Remove favorite callback (Story 9.6, BS-1) */
  onRemoveFavorite?: (entry: CommandFavoriteEntry) => void;
  /** Star commands for the active agent (Story 9.9) */
  starCommands?: StarCommand[];
  /** Active agent info for star command palette header (Story 9.9) */
  activeAgent?: SlashCommand | null;
  /** Check if a star command is favorited (Story 9.11) */
  isStarFavorite?: (command: string) => boolean;
  /** Toggle star favorite status (Story 9.11) */
  onToggleStarFavorite?: (command: string) => void;
  /** Star favorites for active agent (Story 9.12) */
  starFavorites?: string[];
  /** Reorder star favorites callback (Story 9.12) */
  onReorderStarFavorites?: (commands: string[]) => void;
  /** Remove star favorite callback (Story 9.12) */
  onRemoveStarFavorite?: (command: string) => void;
  /** Available snippets for autocomplete (ISSUE-54) */
  snippets?: SnippetItem[];
  /** Refresh snippet list from server (ISSUE-54) */
  onSnippetRefresh?: () => void;
  /** Project slug for snippet content preview */
  projectSlug?: string;
  /**
   * Whether the session is unborn (no messages yet — first send pending).
   * Routes the input draft to the per-project new-session slot so it survives
   * leaving a new session whose route UUID is never reachable again.
   */
  isUnbornSession?: boolean;
  /** Wait for session metadata before reading or writing prompt drafts. */
  promptHistoryEnabled?: boolean;
  /** Whether all input actions are disabled (e.g. viewing non-active branch) */
  actionsDisabled?: boolean;
  /** Prompt chain mode — queue messages during streaming (Story 12.3) */
  chainMode?: boolean;
  /** Toggle chain mode callback */
  onChainModeToggle?: () => void;
  /** Number of prompts currently in the chain (for UI display, may be stale) */
  chainCount?: number;
  /** Maximum chain size (default CHAIN_MAX_ITEMS) */
  chainMax?: number;
  /** Returns fresh chain length from ref (bypasses React render cycle staleness) */
  getChainLength?: () => number;
  /**
   * Mid-turn steering support (engine-dependent): when true and a turn is
   * streaming with chain mode OFF, typed text re-enables the send button and
   * the submit is injected into the RUNNING turn instead of being blocked.
   */
  canSteer?: boolean;
  /**
   * BS-47: the project pins this conversation's run settings (the representative's
   * conversations). The input keeps only attach / voice / send inside its box, in
   * the cyan identity, and this read-only line under it replaces the control row —
   * no permission, model, agent or chain controls.
   */
  runSettingsLine?: { label: string; actionLabel: string; onOpen: () => void };
  /**
   * Story 63.4: the `@` project reference — a project list at an `@` token, the
   * picks as chips in the box, and a reference line on send. The representative's
   * conversation turns it on; elsewhere `@` stays plain text.
   */
  projectMentions?: boolean;
  /**
   * The conversation may turn out to be the representative's — the project list it
   * is told by has not been read yet. The `@` list runs (showing that it is loading
   * and holding Enter / Tab) so a key pressed before the list arrives is not sent as
   * plain text; the input's layout still follows `projectMentions` alone, so an
   * ordinary conversation does not reflow when the list arrives (RU-03.2.2 v2 verify30 #30).
   */
  projectMentionsPending?: boolean;
}

export function ChatInput({
  onSend,
  disabled: _disabled = false,
  placeholder,
  commands = [],
  onCommandRefresh,
  isStreaming = false,
  onAbort,
  permissionMode,
  onPermissionModeChange,
  selectedModel,
  onModelChange,
  activeModel,
  selectedEffort,
  onEffortChange,
  isBmadProject,
  onAgentSelect,
  agentListOpenTrigger,
  activeAgentCommand,
  contextUsage,
  onNewSession,
  onCompact,
  isFavorite,
  onToggleFavorite,
  favoriteCommands,
  onReorderFavorites,
  onRemoveFavorite,
  starCommands,
  activeAgent,
  isStarFavorite,
  onToggleStarFavorite,
  starFavorites,
  onReorderStarFavorites,
  onRemoveStarFavorite,
  snippets = [],
  onSnippetRefresh,
  projectSlug,
  isUnbornSession = false,
  promptHistoryEnabled = true,
  actionsDisabled = false,
  chainMode = false,
  onChainModeToggle,
  chainCount = 0,
  chainMax = CHAIN_MAX_ITEMS,
  getChainLength,
  canSteer = false,
  runSettingsLine,
  projectMentions = false,
  projectMentionsPending = false,
  sendReady = true,
  sendBlocked = false,
  controlsPending = false,
}: ChatInputProps) {
  const { t, i18n } = useTranslation('chat');
  // A submit made before the page could send (sendReady), and the conversation it was
  // made in: it goes out when the page is ready, and only in that conversation.
  const routeParams = useParams<{ projectSlug: string; sessionId: string }>();
  const routeKey = `${routeParams.projectSlug ?? ''}:${routeParams.sessionId ?? ''}`;
  const [heldSubmit, setHeldSubmitState] = useState(false);
  const heldRouteRef = useRef<string | null>(null);
  // The same value, read at once by the writers that do not re-render with it (a voice
  // transcript, a file read finishing). A held submit is the message as it was sent:
  // nothing changes it — not typing, nor voice, history, chips, restores or attachments
  // (RU-03.2.1 v2 verify17 신규-보류중음성).
  const heldSubmitRef = useRef(false);
  const setHeldSubmit = useCallback((held: boolean) => {
    heldSubmitRef.current = held;
    setHeldSubmitState(held);
  }, []);
  // The one question every write to the message (text, attachments, `@` picks) asks
  // first: is a held message standing here? Read from refs, so a writer that runs
  // before the next render (a hook, a timer, a file read) gets the same answer. Once
  // another conversation is open the hold no longer covers this input — that
  // conversation's own draft restore must land (the hold is let go right after).
  // Every writer passes this gate instead of checking the hold itself, so no entry
  // can be missed (RU-03.2.1 v2 verify19 신규-보류중음성).
  const routeKeyRef = useRef(routeKey);
  routeKeyRef.current = routeKey;
  const isHoldingMessage = useCallback(
    () => heldSubmitRef.current && heldRouteRef.current === routeKeyRef.current,
    [],
  );
  // Session lock state (another browser took over this session)
  const isSessionLocked = useChatStore((s) => s.isSessionLocked);
  const subscriptionRateLimit = useChatStore((s) => s.subscriptionRateLimit);
  const codexRateLimit = useChatStore((s) => s.codexRateLimit);
  // Story 41.4: engine identity + Codex-native control state. On a codex
  // session the Claude control row (permission mode / model+effort / BMad) and
  // Claude-only affordances (attach, slash/star palettes, usage bar) are
  // replaced/hidden — no select-then-fail.
  const currentSessionProvider = useChatStore((s) => s.currentSessionProvider);
  const providerResolved = useChatStore((s) => s.providerResolved);
  const selectedCodexModel = useChatStore((s) => s.selectedCodexModel);
  const selectedCodexEffort = useChatStore((s) => s.selectedCodexEffort);
  const selectedCodexServiceTier = useChatStore((s) => s.selectedCodexServiceTier);
  const codexSandboxPolicy = useChatStore((s) => s.codexSandboxPolicy);
  const codexApprovalPolicy = useChatStore((s) => s.codexApprovalPolicy);
  const setSelectedCodexModel = useChatStore((s) => s.setSelectedCodexModel);
  const setSelectedCodexEffort = useChatStore((s) => s.setSelectedCodexEffort);
  const setSelectedCodexServiceTier = useChatStore((s) => s.setSelectedCodexServiceTier);
  const setCodexSandboxPolicy = useChatStore((s) => s.setCodexSandboxPolicy);
  const setCodexApprovalPolicy = useChatStore((s) => s.setCodexApprovalPolicy);
  // Engine-reported model only, session-scoped (contextUsage resets on session
  // switch) — the `activeModel` PROP folds in Claude preferences and the store
  // activeModel survives session switches; neither may feed the codex echo.
  const codexActiveModel = useChatStore((s) => s.contextUsage?.model ?? null);
  const isCodexSession = currentSessionProvider === 'codex';
  // Local state
  // The raw state setter is used only by the gate below: every text write in this
  // component and in the hooks it feeds goes through setContent, which drops the
  // write while a message is held (RU-03.2.1 v2 verify19 신규-보류중음성).
  const [content, setContentUngated] = useState('');
  const setContent = useCallback((next: string) => {
    if (isHoldingMessage()) return;
    setContentUngated(next);
  }, [isHoldingMessage]);
  const [showConnectionWarning, setShowConnectionWarning] = useState(false);
  /** Story BS-19 (AC9): the side-effect command awaiting confirmation, or null. */
  const [pendingSideEffect, setPendingSideEffect] = useState<string | null>(null);
  /** One-shot pass for the re-submit that follows a confirmation. A ref, not state,
   * so the re-entry sees it synchronously. */
  const sideEffectConfirmedRef = useRef(false);

  // Command palette state (Story 5.1)
  const [showCommands, setShowCommands] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);

  // Star command palette state (Story 9.9)
  const [showStarCommands, setShowStarCommands] = useState(false);
  const [starSelectedIndex, setStarSelectedIndex] = useState(0);

  // Snippet palette state (ISSUE-54)
  const [showSnippets, setShowSnippets] = useState(false);
  const [snippetSelectedIndex, setSnippetSelectedIndex] = useState(0);

  // Favorites popup state (Story 9.6)
  const [showFavorites, setShowFavorites] = useState(false);
  const favoritesContainerRef = useRef<HTMLDivElement>(null);

  // Image attachment state (Story 5.5)
  const [attachments, setAttachmentsState] = useState<ClientAttachment[]>([]);
  // The latest list, readable inside an async file read — the closure's snapshot
  // is from before the read started (RU-03.3 v2 #4). Every write goes through
  // setAttachments below so the two never drift. It is also the attachments' side of
  // the held-message gate: a held message keeps the files it was sent with.
  const attachmentsRef = useRef<ClientAttachment[]>([]);
  const setAttachments = useCallback((next: ClientAttachment[]) => {
    if (isHoldingMessage()) return;
    attachmentsRef.current = next;
    setAttachmentsState(next);
  }, [isHoldingMessage]);
  // The attachments of this input's last send, with its text. A refusal of that send
  // brings the text back but not the files (the server does not send them back), so
  // they are put back from here (RU-01.2.1 v2 verify2 #34).
  const lastSentRef = useRef<{ text: string; attachments: ClientAttachment[] } | null>(null);
  // What the last refusal put back here: the box before and after, and the files. The
  // Codex writer-lock card can resend that same message (RU-01.2.1 v2 verify38 #52) —
  // then the box gives the copy back as if it had sent it again, unless the person has
  // changed it since (`resentKept`: a refusal of that resend adds no second copy).
  const returnedRef = useRef<{ text: string; before: string; after: string; attachments: ClientAttachment[]; resentKept?: boolean } | null>(null);
  // File reads in flight. A send while one runs would leave the file out of this
  // message and drop it into the next (RU-03.3 v2 #5) — the ref answers the
  // submit guard synchronously, the state redraws the send button.
  const pendingReadsRef = useRef(0);
  const [isReadingFiles, setIsReadingFiles] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  // Attachments live only in this component (the text draft is saved elsewhere): a reload onto
  // a new build would drop them, so they hold that reload back like an unsaved edit (SR-D v2 #22).
  useUnsavedEdit(attachments.length > 0 || isReadingFiles);

  // WebSocket connection status
  const { isConnected } = useWebSocket();

  // Abort feedback state
  const [isAborting, setIsAborting] = useState(false);
  useEffect(() => {
    if (!isStreaming) setIsAborting(false);
  }, [isStreaming]);

  // Detect touch device (mobile) - Enter becomes newline, send via button only
  const isTouchDevice = useMemo(() => window.matchMedia('(pointer: coarse)').matches, []);

  // Prompt history + draft persistence (ArrowUp/Down navigation + session draft)
  const { addToHistory, navigateUp, navigateDown, resetNavigation, getHistory, hasHistory, isNavigating, saveDraft, clearDraft, draftSettled } = usePromptHistory(setContent, isUnbornSession, promptHistoryEnabled);

  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Story 63.4: the `@` project reference. Its edits (a pick, a chip's ×) go
  // through the same draft path as typing.
  const setContentAndDraft = useCallback((next: string) => {
    setContent(next);
    saveDraft(next);
  }, [saveDraft]);
  const mentions = useProjectMentions({ enabled: projectMentions || projectMentionsPending, text: content, setText: setContentAndDraft, textareaRef, locked: heldSubmit });
  const addMentions = mentions.addMentions;
  const resetMentions = mentions.reset;

  // Story BS-32: text a stop handed back (steers this tab sent that the turn
  // dropped unexecuted). Never overwrites what is being typed — it goes after a
  // blank line — and is saved through the same draft path as typing, so it
  // survives a session switch or a reload.
  const inputRestore = useChatStore((s) => s.inputRestore);
  const latestContentRef = useRef(content);
  latestContentRef.current = content;

  // Speech recognition (voice-to-text). The transcript is input like typing, so
  // it goes through the draft path too — set on screen only, a session switch
  // would drop it (RU-03.3 v2 #3). The ref is advanced here so two transcripts
  // landing before a re-render still append to each other.
  // A transcript of words said before a held submit (the recognizer finishes what it
  // heard after stop) waits for the hold to end, then lands where it would have had the
  // submit gone out at once — in the input after the message, never inside it.
  const heldTranscriptRef = useRef('');
  const handleSpeechTranscript = useCallback((text: string) => {
    if (heldSubmitRef.current) {
      heldTranscriptRef.current = heldTranscriptRef.current ? heldTranscriptRef.current + ' ' + text : text;
      return;
    }
    const prev = latestContentRef.current;
    const next = prev ? prev + ' ' + text : text;
    latestContentRef.current = next;
    setContentAndDraft(next);
    // adjustHeight runs via useEffect on content change — no manual resize needed
  }, [setContentAndDraft]);
  const speechRecognition = useSpeechRecognition({
    lang: getSpeechLang(i18n.language),
    onTranscript: handleSpeechTranscript,
  });

  // Show toast when speech recognition encounters an error
  useEffect(() => {
    if (speechRecognition.error) {
      const msg = speechRecognition.error === 'not-allowed'
        ? t('input.voiceDenied')
        : t('input.voiceError');
      toast.error(msg);
    }
  }, [speechRecognition.error, t]);

  // Stop speech recognition when input becomes locked (a held submit included)
  useEffect(() => {
    if ((actionsDisabled || isSessionLocked || heldSubmit) && speechRecognition.isListening) {
      speechRecognition.stop();
    }
  }, [actionsDisabled, isSessionLocked, heldSubmit, speechRecognition.isListening, speechRecognition.stop]);
  // The hold is over (sent, refused, or left behind in another conversation): the words
  // heard before it land now.
  useEffect(() => {
    if (heldSubmit || !heldTranscriptRef.current) return;
    const text = heldTranscriptRef.current;
    heldTranscriptRef.current = '';
    handleSpeechTranscript(text);
  }, [heldSubmit, handleSpeechTranscript]);
  // Story 63.4 (AC 10): a disabled input (the chat screen's loading / error stand-in)
  // leaves the request for the real input that replaces it — taken here, it would
  // vanish with the stand-in. A held submit leaves it for when the hold is over.
  const canTakeInputRestore = !actionsDisabled && promptHistoryEnabled && !heldSubmit;
  // RU-01.2.1 v2 verify38 #52: the writer-lock card resent the refused message — it is
  // on its way again, so the copy the refusal returned leaves the box, the way a send
  // empties it (and is kept for a refusal of the resend to bring back). A copy the
  // person has changed since stays: it is theirs now.
  // verify39: the server tells every viewer what went, and the box is matched against
  // that text — not only against its own memory of the return, which is gone once the
  // box is drawn again (a reload, another screen) while its saved draft still holds the
  // copy, and which another tab or device never had. Declared before the restore below:
  // a refusal of the resend arriving in the same render then finds the box taken back.
  // verify40: the resend is also handed to a box drawn after it went (the server gives it
  // again when the conversation is opened — the box was on another screen, or offline),
  // so each one is handled once per tab, by a box that can take input (the loading
  // stand-in leaves it for the real one). And a refusal of the resend comes back to the
  // tab that pressed the button only — every other box that took its copy back for that
  // resend is told (`back`) and puts the text and attachments back.
  const refusedInputResent = useChatStore((s) => s.refusedInputResent);
  // What the last resend took out of this box, for its refusal to bring back.
  const takenByResendRef = useRef<{ id: string; text: string; attachments: ClientAttachment[] } | null>(null);
  const routeSessionId = routeParams.sessionId;
  // The draft usePromptHistory puts in the box for this conversation shows in the render
  // after the one that opened it — a kept resend (here before the box: it comes with the
  // join, while the loading stand-in is up) is matched against that draft, not the empty
  // box before it.
  // verify41: and a box with no copy of the draft in this tab (a reload, a reopened
  // browser, another device) gets it only once the server's saved draft has been read —
  // the resend waits for that too, or it is used up on the empty box the draft then fills.
  useEffect(() => {
    const resend = refusedInputResent;
    if (!resend || !canTakeInputRestore || !draftSettled) return;
    if (routeSessionId && resend.sessionId !== routeSessionId) return;
    const key = resend.back ? `${resend.id}:back` : resend.id;
    if (handledWriterLockResends.has(key)) return;
    handledWriterLockResends.add(key);
    const current = latestContentRef.current;
    if (resend.back) {
      const taken = takenByResendRef.current;
      if (!taken || taken.id !== resend.id) return;
      takenByResendRef.current = null;
      // Back where a refusal puts it: the whole box, or after a blank line below what was typed since.
      const next = taken.text && current.trim() ? `${current.trimEnd()}\n\n${taken.text}` : taken.text || current;
      if (taken.text) {
        setContent(next);
        latestContentRef.current = next;
        saveDraft(next);
      }
      if (taken.attachments.length > 0) setAttachments([...attachmentsRef.current, ...taken.attachments]);
      if (lastSentRef.current?.text === taken.text) lastSentRef.current = null;
      returnedRef.current = { text: taken.text, before: current, after: next, attachments: taken.attachments };
      return;
    }
    const resent = resend.content;
    const takeBack = (before: string, attachments: ClientAttachment[]) => {
      setContent(before);
      latestContentRef.current = before;
      if (before) saveDraft(before);
      else clearDraft();
      takenByResendRef.current = { id: resend.id, text: resent, attachments };
    };
    const returned = returnedRef.current;
    if (returned && returned.text === resent) {
      if (current !== returned.after) {
        returned.resentKept = true;
        return;
      }
      returnedRef.current = null;
      takeBack(returned.before, returned.attachments);
      const taken = new Set(returned.attachments);
      setAttachments(attachmentsRef.current.filter((a) => !taken.has(a)));
      lastSentRef.current = returned.attachments.length > 0 ? { text: returned.text, attachments: returned.attachments } : null;
      return;
    }
    // No record of that return here: the copy is known by its text, where a refusal
    // puts it — the whole box, or after a blank line below what was typed before.
    if (!resent) return;
    if (current === resent) takeBack('', []);
    else if (current.endsWith(`\n\n${resent}`)) takeBack(current.slice(0, current.length - resent.length - 2), []);
  }, [refusedInputResent, canTakeInputRestore, draftSettled, routeSessionId, saveDraft, clearDraft, setAttachments]);
  useEffect(() => {
    if (!inputRestore || !canTakeInputRestore) return;
    const current = latestContentRef.current;
    const returned = returnedRef.current;
    // This tab pressed the resend and its refusal is here: what the resend took is back by
    // this way — a `back` delivered again later (a reconnect) adds no second copy.
    if (inputRestore.refused !== undefined && takenByResendRef.current?.text === inputRestore.refused) takenByResendRef.current = null;
    if (inputRestore.refused !== undefined && returned?.resentKept && returned.text === inputRestore.refused && inputRestore.text === inputRestore.refused) {
      // The card's resend of a message this box still holds (changed) was refused again.
      useChatStore.getState().consumeInputRestore(inputRestore.seq);
      return;
    }
    const replaces = inputRestore.replace || !current.trim();
    const next = replaces ? inputRestore.text : `${current.trimEnd()}\n\n${inputRestore.text}`;
    // A refused send of attachments alone hands back no text — what is typed stays (RU-03.3 v2 #31).
    if (inputRestore.text) {
      // A text replaced takes its tokens with it, so its picks go too — kept, a pick of
      // the same folder name would take the new text's token and push the project that
      // came with it out (RU-03.2.2 v2 verify24 신규-A). Text added below keeps them.
      if (replaces) resetMentions();
      setContent(next);
      saveDraft(next);
    }
    // Story 63.4: picks that came with the text become chips; an input without the
    // `@` reference keeps only the text.
    if (projectMentions && inputRestore.mentions?.length) addMentions(inputRestore.mentions);
    const sent = lastSentRef.current;
    const back = sent && inputRestore.refused === sent.text ? sent.attachments : [];
    if (back.length > 0) {
      lastSentRef.current = null;
      setAttachments([...attachmentsRef.current, ...back]);
    }
    if (inputRestore.refused !== undefined) {
      returnedRef.current = { text: inputRestore.refused, before: current, after: inputRestore.text ? next : current, attachments: back };
    }
    useChatStore.getState().consumeInputRestore(inputRestore.seq);
    // A picked suggestion is for editing before sending — put the caret at its end.
    if (inputRestore.replace) {
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(next.length, next.length);
      });
    }
  }, [inputRestore, saveDraft, canTakeInputRestore, projectMentions, addMentions, resetMentions, setAttachments]);

  // Prompt history palette (touch devices) — opened by swiping up on the empty input.
  // Touch counterpart of ArrowUp history navigation; mobile keyboards have no arrow keys.
  const [showHistory, setShowHistory] = useState(false);
  const [historyItems, setHistoryItems] = useState<string[]>([]);

  // Refs
  const fileInputRef = useRef<HTMLInputElement>(null);
  const commandPaletteAreaRef = useRef<HTMLDivElement>(null);
  const warningTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const validationTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const userHasFocusedRef = useRef(false);
  const historySwipeRef = useRef<{ x: number; y: number; identifier: number } | null>(null);

  // Swipe-up on the empty input opens the prompt history palette (touch only).
  // The empty-input guard mirrors the desktop cursor-at-start condition and
  // avoids fighting the textarea's own scroll once content spans multiple lines.
  const handleHistoryTouchStart = useCallback((e: React.TouchEvent<HTMLTextAreaElement>) => {
    if (!isTouchDevice || e.touches.length > 1) {
      historySwipeRef.current = null;
      return;
    }
    const touch = e.touches[0];
    historySwipeRef.current = { x: touch.clientX, y: touch.clientY, identifier: touch.identifier };
  }, [isTouchDevice]);

  const handleHistoryTouchEnd = useCallback((e: React.TouchEvent<HTMLTextAreaElement>) => {
    const start = historySwipeRef.current;
    historySwipeRef.current = null;
    // A held submit is the message as sent — its empty text is not an empty input
    // (RU-03.2.1 v2 verify18 신규-보류중음성). This is the palette's opening condition;
    // the hold's start closes any popup already open.
    if (!start || isSessionLocked || actionsDisabled || heldSubmit) return;

    let touch: React.Touch | undefined;
    for (let i = 0; i < e.changedTouches.length; i++) {
      if (e.changedTouches[i].identifier === start.identifier) {
        touch = e.changedTouches[i];
        break;
      }
    }
    if (!touch) return;

    const upward = start.y - touch.clientY;
    const drift = Math.abs(touch.clientX - start.x);
    const isSwipeUp = upward >= HISTORY_SWIPE_MIN_DISTANCE && drift <= HISTORY_SWIPE_MAX_DRIFT;

    if (isSwipeUp && !content.trim()) {
      setHistoryItems(getHistory());
      setShowHistory(true);
      setShowCommands(false);
      setShowStarCommands(false);
      setShowSnippets(false);
      setShowFavorites(false);
      return;
    }

    // Re-tapping the input while the palette is open dismisses it. The input
    // sits INSIDE the outside-tap container, so the generic close path can
    // never fire here — without this, only taps elsewhere would close it.
    if (showHistory && !isSwipeUp) {
      setShowHistory(false);
    }
  }, [content, isSessionLocked, actionsDisabled, heldSubmit, getHistory, showHistory]);

  // The palette's premise is an empty input. Content can arrive through
  // programmatic paths that never fire onChange (voice transcript, a late
  // server draft restore) — close the palette the moment that premise breaks,
  // so it cannot overlap a content-driven palette or silently overwrite the
  // injected text on entry tap. (A held submit closes it with every other popup,
  // where the hold starts.)
  useEffect(() => {
    if (showHistory && content.trim()) setShowHistory(false);
  }, [showHistory, content]);

  // Compute filter and filtered commands count for keyboard navigation
  const commandFilter = useMemo(() => {
    if (!content.startsWith('/')) return '';
    return content.slice(1);
  }, [content]);

  const filteredCommandsCount = useMemo(() => {
    if (!showCommands || commands.length === 0) return 0;
    return filterCommands(commands, commandFilter).length;
  }, [showCommands, commands, commandFilter]);

  // Star command filter (Story 9.9)
  const starCommandFilter = useMemo(() => {
    if (!content.startsWith('*')) return '';
    return content.slice(1);
  }, [content]);

  const filteredStarCommandsCount = useMemo(() => {
    if (!showStarCommands || !starCommands || starCommands.length === 0) return 0;
    return filterStarCommands(starCommands, starCommandFilter).length;
  }, [showStarCommands, starCommands, starCommandFilter]);

  // Snippet filter (ISSUE-54)
  const snippetFilter = useMemo(() => {
    if (!content.startsWith('%')) return '';
    return content.slice(1);
  }, [content]);

  const filteredSnippetsCount = useMemo(() => {
    if (!showSnippets || snippets.length === 0) return 0;
    return filterSnippets(snippets, snippetFilter).length;
  }, [showSnippets, snippets, snippetFilter]);

  // Get mode colors based on current permission mode.
  // Codex sessions have no permission mode — fixed emerald identity instead.
  const modeColors = useMemo(() => {
    if (runSettingsLine) return HAMI_COLORS;
    if (isCodexSession) return CODEX_MODE_COLORS;
    if (!permissionMode) return DEFAULT_MODE_COLORS;
    return MODE_COLORS[permissionMode] || DEFAULT_MODE_COLORS;
  }, [permissionMode, isCodexSession, runSettingsLine]);

  // Update showCommands based on content
  // Only show palette when content starts with "/" and has no space (still typing the command)
  // Codex sessions: slash/star palettes are Claude-engine command constructs —
  // never open them ('/'·'*' stay plain text). The snippet '%' palette is the
  // engine-agnostic Hammoc layer and stays available (Story 41.4).
  // The palette lists are refreshed ONCE per opening — when the input starts to
  // ask for a palette — not from the open/close effect below: that one re-runs on
  // every keystroke and on every list reply (a reply rebuilds the active agent
  // and its star commands, both its deps), so it refetched per key and, in an
  // agent session, in an endless loop. Kept apart from "the list is non-empty",
  // so a first fetch that failed is retried by typing `/` (RU-03.3 v2 #2·#13).
  const wantsCommandPalette = !isCodexSession && content.startsWith('/') && !content.includes(' ');
  const wantsSnippetPalette = content.startsWith('%') && !content.includes(' ');
  const commandPaletteAskedRef = useRef(false);
  const snippetPaletteAskedRef = useRef(false);
  useEffect(() => {
    if (wantsCommandPalette && !commandPaletteAskedRef.current) onCommandRefresh?.();
    commandPaletteAskedRef.current = wantsCommandPalette;
  }, [wantsCommandPalette, onCommandRefresh]);
  useEffect(() => {
    if (wantsSnippetPalette && !snippetPaletteAskedRef.current) onSnippetRefresh?.();
    snippetPaletteAskedRef.current = wantsSnippetPalette;
  }, [wantsSnippetPalette, onSnippetRefresh]);

  useEffect(() => {
    // A held message opens no palette: the effect re-runs on a list reply too, which
    // could arrive during the hold and reopen one closed when the hold started
    // (RU-03.2.1 v2 verify19 신규-보류중음성).
    if (heldSubmit) {
      setShowCommands(false);
      setShowStarCommands(false);
      setShowSnippets(false);
    // An exactly typed hidden command keeps the palette shut, so Enter sends what
    // was typed instead of a partial-match row (RU-03.3 v2 #24).
    } else if (wantsCommandPalette && commands.length > 0 && !isExactHiddenCommand(commands, content)) {
      setShowCommands(true);
      setShowFavorites(false);
      setShowStarCommands(false);
      setShowSnippets(false);
    } else if (!isCodexSession && content.startsWith('*') && !content.includes(' ') && activeAgent && starCommands && starCommands.length > 0) {
      setShowStarCommands(true);
      setShowCommands(false);
      setShowFavorites(false);
      setShowSnippets(false);
    } else if (wantsSnippetPalette) {
      setShowSnippets(true);
      setShowCommands(false);
      setShowStarCommands(false);
      setShowFavorites(false);
    } else {
      setShowCommands(false);
      setShowStarCommands(false);
      setShowSnippets(false);
    }
  }, [content, wantsCommandPalette, wantsSnippetPalette, commands, activeAgent, starCommands, isCodexSession, heldSubmit]);

  // Story 63.4: the `@` list shares the one-popup-at-a-time rule. The content
  // palettes cannot open with it (they need the text to start with their sign and
  // hold no space), so only the button / swipe ones need closing.
  useEffect(() => {
    if (!mentions.open) return;
    setShowFavorites(false);
    setShowHistory(false);
  }, [mentions.open]);

  // A palette's highlight goes back to a fixed row when its filter changes: the
  // row the input names exactly, else the first. The list arriving after the text
  // moves it too, once the named row shows up — but a list refresh that leaves the
  // named row where it was keeps a row the user arrowed to (RU-03.3 v2 #40).
  const commandExactIndex = useMemo(
    () => (showCommands ? exactRowIndex(filterCommands(commands, commandFilter), content, commandRowTexts) : -1),
    [showCommands, commands, commandFilter, content],
  );
  const starExactIndex = useMemo(
    () => (showStarCommands && starCommands ? exactRowIndex(filterStarCommands(starCommands, starCommandFilter), content, starRowTexts) : -1),
    [showStarCommands, starCommands, starCommandFilter, content],
  );
  const snippetExactIndex = useMemo(
    () => (showSnippets ? exactRowIndex(filterSnippets(snippets, snippetFilter), content, snippetRowTexts) : -1),
    [showSnippets, snippets, snippetFilter, content],
  );

  // Story 5.1
  useEffect(() => {
    setSelectedIndex(Math.max(commandExactIndex, 0));
  }, [commandFilter, commandExactIndex]);

  // Story 9.9
  useEffect(() => {
    setStarSelectedIndex(Math.max(starExactIndex, 0));
  }, [starCommandFilter, starExactIndex]);

  // ISSUE-54
  useEffect(() => {
    setSnippetSelectedIndex(Math.max(snippetExactIndex, 0));
  }, [snippetFilter, snippetExactIndex]);

  // Height adjustment - the textarea fits its content (the shown placeholder when
  // empty) at its current width, up to max-height, then scrolls internally. It is
  // measured again whenever the text, the placeholder or the width changes (the
  // effects below the placeholder) — never set by hand (RU-03.3 v2 #36).
  // A hidden copy measures, so the box on screen is never shrunk to be measured:
  // shrinking it for one layout let the chat list above grow and clamp its scroll
  // position, which jumped the list at the bottom on every keystroke (RU-03.3 v2
  // verify22 신규-A). The box's height is written once, with the final value.
  const adjustHeight = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    fitTextareaHeight(textarea, 28);
  }, []);

  // Auto-focus on mount.
  // Desktop: always focus. Mobile: never auto-focus on mount to prevent
  // the virtual keyboard from popping up when entering a streaming session.
  const shouldKeepFocus = isStreaming || chainCount > 0;
  useEffect(() => {
    if (!textareaRef.current) return;
    if (!isTouchDevice) {
      textareaRef.current.focus();
      userHasFocusedRef.current = true;
    }
  }, [isTouchDevice]);

  // Keep focus on mobile during streaming or while chain items are pending.
  // Without chainCount check, the keyboard dismisses during the 1s gap
  // between chain drain items (isStreaming briefly becomes false).
  useEffect(() => {
    if (!isTouchDevice || !shouldKeepFocus) return;

    const interval = setInterval(() => {
      if (userHasFocusedRef.current && textareaRef.current && document.activeElement !== textareaRef.current) {
        textareaRef.current.focus();
      }
    }, 100);

    return () => clearInterval(interval);
  }, [isTouchDevice, shouldKeepFocus]);

  // Clear timeouts on unmount
  useEffect(() => {
    return () => {
      if (warningTimeoutRef.current) {
        clearTimeout(warningTimeoutRef.current);
      }
      if (validationTimeoutRef.current) {
        clearTimeout(validationTimeoutRef.current);
      }
    };
  }, []);

  // Hide warning when connection is restored
  useEffect(() => {
    if (isConnected && showConnectionWarning) {
      setShowConnectionWarning(false);
      if (warningTimeoutRef.current) {
        clearTimeout(warningTimeoutRef.current);
        warningTimeoutRef.current = null;
      }
    }
  }, [isConnected, showConnectionWarning]);

  // Show validation error with auto-dismiss (Story 5.5)
  const showValidationError = useCallback((message: string) => {
    setValidationError(message);
    if (validationTimeoutRef.current) {
      clearTimeout(validationTimeoutRef.current);
    }
    validationTimeoutRef.current = setTimeout(() => {
      setValidationError(null);
      validationTimeoutRef.current = null;
    }, 3000);
  }, []);

  // Process files for attachment (Story 5.5, PDF: Story BS-11, codex: BS-14)
  const processFiles = useCallback(async (files: File[]) => {
    // A held submit's attachments are the ones it was sent with (a drop or a paste).
    // The attachment gate would drop the result anyway; this stops the READ itself —
    // a read in flight when the page gets ready refuses the held send (the submit
    // waits for reads), so the message would not go out.
    if (heldSubmitRef.current) return;
    // BS-14: codex accepts images only (png/jpeg/gif/webp — the measured accept
    // list). The upstream protocol has no document item type and silently drops
    // PDF content, so a PDF fails HERE at ingestion with the specific reason —
    // never mid-flight.
    if (isCodexSession && files.some(f => f.type === 'application/pdf')) {
      showValidationError(t('validation.codexPdfNotSupported'));
      return;
    }
    // BS-16 v2: text/code files are allowed on EVERY engine (incl. codex) — the
    // server persists them as project files and passes a path, not inline content.
    const isTextFile = (f: File) => f.type !== 'application/pdf' && !f.type.startsWith('image/') && isTextAttachmentFile(f.name, f.type);
    const attachableFiles = files.filter(f => f.type.startsWith('image/') || f.type === 'application/pdf' || isTextFile(f));

    if (files.length > 0 && attachableFiles.length === 0) {
      showValidationError(t('validation.onlyImages'));
      return;
    }

    for (const file of attachableFiles) {
      if (file.type === 'application/pdf') {
        if (!(PDF_CONSTRAINTS.ACCEPTED_TYPES as readonly string[]).includes(file.type)) {
          showValidationError(t('validation.unsupportedFormat'));
          return;
        }
        if (file.size > PDF_CONSTRAINTS.MAX_SIZE_BYTES) {
          showValidationError(t('validation.pdfTooLarge'));
          return;
        }
      } else if (isTextFile(file)) {
        // BS-16 v2: no artificial byte cap for text — the shared transport cap
        // below is the only ceiling (the file lands on disk, not in context).
      } else {
        if (!(IMAGE_CONSTRAINTS.ACCEPTED_TYPES as readonly string[]).includes(file.type)) {
          showValidationError(t('validation.unsupportedFormat'));
          return;
        }
        if (file.size > IMAGE_CONSTRAINTS.MAX_SIZE_BYTES) {
          showValidationError(t('validation.fileTooLarge'));
          return;
        }
      }
    }

    if (attachableFiles.length === 0) return;

    // Early check against current state (shared cap across images + PDFs) — the
    // final word is the re-check when the read files are merged, below.
    const attachments = attachmentsRef.current;
    const currentCount = attachments.length;
    const remaining = IMAGE_CONSTRAINTS.MAX_COUNT - currentCount;
    if (remaining <= 0) {
      showValidationError(t('validation.maxImagesExceeded'));
      return;
    }
    const toAdd = attachableFiles.slice(0, remaining);
    if (attachableFiles.length > remaining) {
      showValidationError(t('validation.maxImagesExceeded'));
    }

    // Combined raw-size cap: existing attachments + files being added (AC 9)
    const currentTotal = attachments.reduce((sum, a) => sum + a.size, 0);
    const addedTotal = toAdd.reduce((sum, f) => sum + f.size, 0);
    if (currentTotal + addedTotal > ATTACHMENT_TOTAL_MAX_SIZE_BYTES) {
      showValidationError(t('validation.attachmentsTooLarge'));
      return;
    }

    // BS-16 v2: no token gate — text attachments become project files (server
    // saves to .hammoc/uploads/ and passes a path), so they never occupy the
    // context window. The shared transport cap above is the only size limit.

    // Read files and create attachments
    const newAttachments: ClientAttachment[] = [];
    pendingReadsRef.current++;
    setIsReadingFiles(true);
    try {
      for (const file of toAdd) {
        const isPdf = file.type === 'application/pdf';
        try {
          if (isTextFile(file)) {
            const result = await readTextFileNormalized(file);
            if (result === 'binary') {
              showValidationError(t('validation.binaryFileNotSupported', { name: file.name }));
              continue;
            }
            if (result === 'encoding') {
              showValidationError(t('validation.textEncodingNotSupported', { name: file.name }));
              continue;
            }
            newAttachments.push({
              id: generateUUID(),
              type: 'text',
              name: file.name,
              size: result.bytes,
              // Normalized wire contract — always text/plain (shared TEXT_ATTACHMENT_MIME)
              mimeType: TEXT_ATTACHMENT_MIME,
              data: result.base64,
              preview: '',
              file,
            });
            continue;
          }
          const base64Data = await readFileAsBase64(file);
          newAttachments.push({
            id: generateUUID(),
            type: isPdf ? 'pdf' : 'image',
            name: file.name,
            size: file.size,
            mimeType: file.type,
            data: base64Data,
            // PDFs have no <img>-renderable preview — icon branch handles display
            preview: isPdf ? '' : `data:${file.type};base64,${base64Data}`,
            file,
          });
        } catch (err) {
          debugLogger.error('Failed to read attachment file', { error: err instanceof Error ? err.message : String(err), fileName: file.name });
          showValidationError(t('validation.failedToReadImage', { name: file.name }));
        }
      }
    } finally {
      pendingReadsRef.current--;
      if (pendingReadsRef.current === 0) setIsReadingFiles(false);
    }
    if (newAttachments.length === 0) return;

    // Re-check both caps against the list as it is NOW and the sizes as read:
    // another batch may have landed while this one was reading, and a text file
    // re-encoded to UTF-8 can outgrow its original size (EUC-KR Hangul ×1.5).
    // What passes here is what the server's own count/size check will see.
    const current = attachmentsRef.current;
    let total = current.reduce((sum, a) => sum + a.size, 0);
    const accepted: ClientAttachment[] = [];
    let overCount = false;
    let overSize = false;
    for (const attachment of newAttachments) {
      if (current.length + accepted.length >= IMAGE_CONSTRAINTS.MAX_COUNT) { overCount = true; break; }
      if (total + attachment.size > ATTACHMENT_TOTAL_MAX_SIZE_BYTES) { overSize = true; continue; }
      accepted.push(attachment);
      total += attachment.size;
    }
    if (overCount) showValidationError(t('validation.maxImagesExceeded'));
    else if (overSize) showValidationError(t('validation.attachmentsTooLarge'));
    if (accepted.length > 0) setAttachments([...current, ...accepted]);
  }, [showValidationError, setAttachments, isCodexSession, t]);

  // File input change handler (Story 5.5)
  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length > 0) {
      processFiles(files);
    }
    // Reset input so same file can be selected again
    e.target.value = '';
  }, [processFiles]);

  // Remove attachment (Story 5.5)
  const handleRemoveAttachment = useCallback((id: string) => {
    setAttachments(attachmentsRef.current.filter(a => a.id !== id));
  }, [setAttachments]);

  // Drag and drop handlers (Story 5.5)
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const files = Array.from(e.dataTransfer.files).filter(isAttachableFile);
    if (files.length > 0) {
      processFiles(files);
    }
  }, [processFiles]);

  // Clipboard paste handler (Story 5.5, PDF: Story BS-11 — best-effort; text pastes as usual, alongside any attached files)
  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    // BS-16: only FILE items attach — plain text pastes are string items
    // (getAsFile() is null) and fall through to the default input paste.
    // RU-03.3 #29: the files then pass the same rule as a drop, by name as
    // well as MIME, so a pasted .ts/.md/.json is not silently dropped.
    const pasted = Array.from(e.clipboardData.items)
      .map(item => item.getAsFile())
      .filter((f): f is File => f !== null && isAttachableFile(f));
    if (pasted.length === 0) return; // Let default text paste happen

    // RU-03.3 #22: apps like Excel/Word put a picture rendering next to the
    // copied text. When the clipboard carries real (non-whitespace) text, let
    // the default paste insert it at the caret and attach the files as well;
    // only a file-only paste is swallowed.
    if (!e.clipboardData.getData('text/plain').trim()) e.preventDefault();
    // RU-03.3 #29: a file copied from a file manager keeps its own name; only
    // nameless clipboard data (raw image bytes) gets one, distinct per file.
    const stamp = Date.now();
    const nameless = pasted.filter(f => !f.name).length;
    let n = 0;
    const files = pasted.map(f => {
      if (f.name) return f;
      n++;
      const ext = NAMELESS_FILE_EXTENSIONS[f.type];
      const name = `clipboard-file-${stamp}${nameless > 1 ? `-${n}` : ''}${ext ? `.${ext}` : ''}`;
      return new File([f], name, { type: f.type });
    });
    processFiles(files);
  }, [processFiles]);

  // Command palette: close on outside click
  useClickOutside(commandPaletteAreaRef, useCallback(() => {
    if (showCommands) setShowCommands(false);
    if (showStarCommands) setShowStarCommands(false);
    if (showSnippets) setShowSnippets(false);
    if (showHistory) setShowHistory(false);
    if (mentions.open) mentions.close();
  }, [showCommands, showStarCommands, showSnippets, showHistory, mentions]));

  // Favorites popup: close on outside click (Story 9.6)
  useClickOutside(favoritesContainerRef, useCallback(() => {
    if (showFavorites) setShowFavorites(false);
  }, [showFavorites]));

  // Favorites popup: toggle handler (Story 9.6)
  const closeMentionList = mentions.close;
  const handleToggleFavorites = useCallback(() => {
    if (!showFavorites) closeMentionList(); // Mutual exclusion (Story 63.4)
    setShowFavorites((prev) => {
      if (!prev) {
        setShowCommands(false);      // Mutual exclusion
        setShowStarCommands(false);   // Mutual exclusion (Story 9.9)
        setShowSnippets(false);       // Mutual exclusion (ISSUE-54)
      }
      return !prev;
    });
  }, [showFavorites, closeMentionList]);

  // Select all {placeholder}s in text after inserting into textarea
  // e.g. "*shard-doc {document} {destination} " → selects "{document} {destination}"
  const selectPlaceholders = useCallback((text: string) => {
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      const first = text.indexOf('{');
      const last = text.lastIndexOf('}');
      if (first !== -1 && last > first) {
        textarea.setSelectionRange(first, last + 1);
      } else {
        textarea.setSelectionRange(text.length, text.length);
      }
    });
  }, []);

  // Palette / favorites picks below set the input through the draft path, like
  // typing — set on screen only, a session switch would restore the text from
  // before the pick (RU-03.3 v2 #3).
  // Favorites popup: command select handler (Story 9.6)
  const handleFavoriteSelect = useCallback((command: string) => {
    setContentAndDraft(command + ' ');
    setShowFavorites(false);
    textareaRef.current?.focus();
  }, [setContentAndDraft]);

  // Star favorite popup select handler (Story 9.12)
  const handleStarFavoriteSelect = useCallback((command: string) => {
    const text = '*' + command + ' ';
    setContentAndDraft(text);
    setShowFavorites(false);
    selectPlaceholders(text);
  }, [selectPlaceholders, setContentAndDraft]);

  // Star command selection handler (Story 9.9)
  const handleStarCommandSelect = useCallback((command: string) => {
    const text = '*' + command + ' ';
    setContentAndDraft(text);
    setShowStarCommands(false);
    setStarSelectedIndex(0);
    selectPlaceholders(text);
  }, [selectPlaceholders, setContentAndDraft]);

  // Snippet selection handler (ISSUE-54)
  const handleSnippetSelect = useCallback((snippet: SnippetItem) => {
    setContentAndDraft('%' + snippet.name + ' ');
    setShowSnippets(false);
    setSnippetSelectedIndex(0);
    textareaRef.current?.focus();
  }, [setContentAndDraft]);

  // History entry tap — fill the input (not send), focus with cursor at end.
  const handleHistorySelect = useCallback((text: string) => {
    setContent(text);
    saveDraft(text);
    setShowHistory(false);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(text.length, text.length);
    });
  }, [saveDraft]);

  // Command selection handler (Story 5.1)
  const handleCommandSelect = useCallback((command: SlashCommand) => {
    setContentAndDraft(command.command + ' ');
    setShowCommands(false);
    setSelectedIndex(0);
    textareaRef.current?.focus();
  }, [setContentAndDraft]);

  // Submit handler. Returns false when the submit was refused WITHOUT any visible
  // reason (locked, empty, files still reading, turn running, chain full) — the
  // confirmed re-submit below reports that case, since its modal already closed.
  const handleSubmit = useCallback((): boolean => {
    // Story BS-19 (AC9): the confirmation gate is CONSUMED HERE, at the top, before
    // any guard can return. Every check below bails out early, so a gate cleared at
    // the send site would stay armed whenever the confirmed re-submit is bounced —
    // a socket drop while the modal is open is the easy one on mobile — and the NEXT
    // side-effect command, possibly a different one, would go out with no modal at
    // all. Consumed here, a bounced re-submit simply re-prompts.
    const sideEffectConfirmed = sideEffectConfirmedRef.current;
    sideEffectConfirmedRef.current = false;

    if (isSessionLocked || actionsDisabled) return false;
    const trimmedContent = content.trim();
    // Attachments with no text are a message too (RU-03.3 v2 #27).
    if (!trimmedContent && attachments.length === 0) return false;
    // A file still being read is not in `attachments` yet — sending now would
    // leave it out of this message and put it into the next (RU-03.3 v2 #5).
    if (pendingReadsRef.current > 0) return false;
    // During streaming with chain mode OFF, a TEXT-ONLY submit passes through
    // as a mid-turn steer (the page injects it into the running turn) when the
    // engine supports it; attachments can't ride the steer channel, and a
    // non-steerable engine keeps the old hard block.
    if (isStreaming && !chainMode && !(canSteer && attachments.length === 0)) return false;
    // Block submit when chain is full — uses getChainLength() for fresh ref-based
    // value that bypasses React's async rendering (chainCount prop can be stale).
    if (chainMode && (getChainLength?.() ?? chainCount) >= chainMax) return false;

    // RU-03.2.1 v2 verify51 #49: no wait ends this — the text stays here, editable.
    if (sendBlocked) return false;

    // RU-03.2.1 v2 verify16 #23: the page cannot send yet. The text stays HERE, locked,
    // until it can go — handed to the page now, it waited in a queue nothing showed,
    // and a conversation switch threw it away (the input had already let go of it).
    if (!sendReady) {
      heldRouteRef.current = routeKey;
      setHeldSubmit(true);
      // No popup stays over a held message — whatever is picked from one would change
      // it (the palettes, the prompt history, the favorites; the `@` list is shut by
      // its lock). Nothing reopens one while the hold stands (RU-03.2.1 v2 verify19
      // 신규-보류중음성).
      setShowCommands(false);
      setShowStarCommands(false);
      setShowSnippets(false);
      setShowHistory(false);
      setShowFavorites(false);
      // This tab now knows the draft: it is the held message. A stale server draft read
      // still in flight (it fills only an input it sees empty) must not write into a
      // message of attachments alone, as it does not after a send (RU-03.2.1 v2 verify18
      // 신규-보류중음성).
      saveDraft(content);
      // Taken as sent: the voice input stops here as it does for a send — what is said
      // after it is not this message (RU-03.2.1 v2 verify17 신규-보류중음성).
      speechRecognition.stop();
      return true;
    }

    // Show warning if not connected
    if (!isConnected) {
      setShowConnectionWarning(true);
      // Auto-hide warning after 3 seconds
      if (warningTimeoutRef.current) {
        clearTimeout(warningTimeoutRef.current);
      }
      warningTimeoutRef.current = setTimeout(() => {
        setShowConnectionWarning(false);
        warningTimeoutRef.current = null;
      }, 3000);
      return true;
    }

    // Warn (but don't block) if the Claude API is unhealthy — the probe watches the Claude API
    // only, so a Codex send is not affected by it (RU-13.6 verify7 new-C).
    const apiHealth = useChatStore.getState().apiHealth;
    if (!isCodexSession && apiHealth && !apiHealth.healthy) {
      toast.warning(t('errors.apiUnhealthy'), {
        id: 'api-health-warning',
        duration: 5000,
      });
    }

    // BS-14 (engine-flip edge): attachments staged before a pre-birth engine
    // flip survive in state, so re-validate against the EFFECTIVE engine's
    // accept list at the send moment — a PDF staged on Claude must not ride a
    // codex send. The attachment stays staged; the user removes it or flips back.
    // (BS-16 v2: text files are engine-agnostic disk files — no gate needed.)
    if (isCodexSession && attachments.some(a => a.type === 'pdf')) {
      showValidationError(t('validation.codexPdfNotSupported'));
      return true;
    }

    // Story BS-19 (AC9): side-effect / billing commands are confirmed before they
    // leave the composer. This is the last gate on the human send path — the ones
    // in the list either bypass the approval seam entirely (direct dispatch) or
    // start a fan-out that tool approval demonstrably does not stop.
    if (!sideEffectConfirmed) {
      const sideEffect = matchSideEffectCommand(trimmedContent);
      if (sideEffect) {
        setPendingSideEffect(sideEffect);
        return true;
      }
    }

    // Stop voice recognition before sending
    speechRecognition.stop();

    // Story 63.4: the picked projects ride the message as its last line (the guards
    // above judged the person's own words). History keeps what was sent.
    const outgoing = mentions.withReferences(trimmedContent);
    // The page refused it (nothing went out): the text and attachments stay where they are.
    if (onSend(outgoing, attachments.length > 0 ? attachments : undefined) === false) return false;
    addToHistory(outgoing);
    lastSentRef.current = attachments.length > 0 ? { text: outgoing, attachments } : null;
    returnedRef.current = null;
    setContent('');
    clearDraft();
    setAttachments([]);
    mentions.reset();
    return true;
  }, [content, isConnected, isSessionLocked, isStreaming, actionsDisabled, onSend, attachments, setAttachments, chainMode, chainMax, getChainLength, chainCount, canSteer, speechRecognition.stop, clearDraft, saveDraft, isCodexSession, showValidationError, t, mentions, sendReady, sendBlocked, routeKey, setHeldSubmit]);

  // The held submit goes out once the page can send — through the same submit, so every
  // guard judges it again then. Another conversation opened meanwhile: it is not sent
  // there; the text stays the held conversation's draft (it was never cleared). The wait
  // ended without the page becoming able to send (sendBlocked): the hold is let go and
  // the text is editable again — nothing went out (RU-03.2.1 v2 verify51 #49).
  useEffect(() => {
    if (!heldSubmit) return;
    if (heldRouteRef.current !== routeKey || sendBlocked) {
      heldRouteRef.current = null;
      setHeldSubmit(false);
      return;
    }
    if (!sendReady) return;
    heldRouteRef.current = null;
    setHeldSubmit(false);
    handleSubmit();
  }, [heldSubmit, sendReady, sendBlocked, routeKey, handleSubmit, setHeldSubmit]);

  // Story BS-19 (AC9): confirmed → replay the same submit with the gate opened once.
  // A replay refused without a visible reason (a turn started while the modal
  // was open, …) is reported — the modal is gone, so silence would read as sent
  // (RU-03.3 v2 #14). The text stays in the input.
  const handleSideEffectConfirm = useCallback(() => {
    setPendingSideEffect(null);
    sideEffectConfirmedRef.current = true;
    if (!handleSubmit()) toast.warning(t('slashConfirm.notSent'));
  }, [handleSubmit, t]);

  const handleSideEffectCancel = useCallback(() => {
    setPendingSideEffect(null);
    sideEffectConfirmedRef.current = false;
  }, []);

  // Keyboard handler
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // Ignore Enter during IME composition (Korean input)
      // Check both nativeEvent.isComposing and the event's isComposing property
      const isComposing = e.nativeEvent?.isComposing ?? (e as unknown as KeyboardEvent).isComposing;
      if (isComposing) return;

      // Project list keyboard navigation (Story 63.4)
      if (mentions.handleKeyDown(e)) return;

      // Enter (desktop, no Shift) on a highlighted palette row the input already
      // IS sends the input: picking that row would only append a space, which reads
      // as a dead Enter. The palette closes first and the send goes through the
      // usual submit (confirmation, hold, lock). Tab still completes, Enter on any
      // other row still picks it, and touch Enter (a newline there) still picks
      // (RU-03.3 v2 #40).
      const sendsAsTyped = (texts: string[]) =>
        e.key === 'Enter' && !e.shiftKey && !isTouchDevice && texts.includes(content);

      // Command palette keyboard navigation (Story 5.1)
      if (showCommands && filteredCommandsCount > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setSelectedIndex((prev) =>
            prev >= filteredCommandsCount - 1 ? 0 : prev + 1
          );
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setSelectedIndex((prev) =>
            prev <= 0 ? filteredCommandsCount - 1 : prev - 1
          );
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          const row = filterCommands(commands, commandFilter)[selectedIndex];
          if (row && sendsAsTyped(commandRowTexts(row))) {
            setShowCommands(false);
            handleSubmit();
          } else if (row) {
            handleCommandSelect(row);
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setShowCommands(false);
          return;
        }
      }

      // Star command palette keyboard navigation (Story 9.9)
      if (showStarCommands && filteredStarCommandsCount > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setStarSelectedIndex((prev) =>
            prev >= filteredStarCommandsCount - 1 ? 0 : prev + 1
          );
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setStarSelectedIndex((prev) =>
            prev <= 0 ? filteredStarCommandsCount - 1 : prev - 1
          );
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          const row = filterStarCommands(starCommands ?? [], starCommandFilter)[starSelectedIndex];
          if (row && sendsAsTyped(starRowTexts(row))) {
            setShowStarCommands(false);
            handleSubmit();
          } else if (row) {
            handleStarCommandSelect(row.command);
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setShowStarCommands(false);
          return;
        }
      }

      // Snippet palette keyboard navigation (ISSUE-54)
      if (showSnippets && filteredSnippetsCount > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setSnippetSelectedIndex((prev) =>
            prev >= filteredSnippetsCount - 1 ? 0 : prev + 1
          );
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setSnippetSelectedIndex((prev) =>
            prev <= 0 ? filteredSnippetsCount - 1 : prev - 1
          );
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          const row = filterSnippets(snippets, snippetFilter)[snippetSelectedIndex];
          if (row && sendsAsTyped(snippetRowTexts(row))) {
            setShowSnippets(false);
            handleSubmit();
          } else if (row) {
            handleSnippetSelect(row);
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setShowSnippets(false);
          return;
        }
      }

      // Shift+Tab: cycle permission mode (Claude) / approval policy (codex —
      // same muscle memory, engine-native axis; Story 41.4).
      if (e.key === 'Tab' && e.shiftKey && isCodexSession) {
        e.preventDefault();
        const idx = CODEX_APPROVAL_CYCLE.indexOf(codexApprovalPolicy);
        setCodexApprovalPolicy(CODEX_APPROVAL_CYCLE[(idx + 1) % CODEX_APPROVAL_CYCLE.length]);
        return;
      }
      if (e.key === 'Tab' && e.shiftKey && permissionMode && onPermissionModeChange) {
        e.preventDefault();
        const idx = PERMISSION_CYCLE.indexOf(permissionMode);
        const nextMode = PERMISSION_CYCLE[(idx + 1) % PERMISSION_CYCLE.length];
        debugLogger.info('PERM-TRACE shift-tab cycle', { from: permissionMode, to: nextMode });
        onPermissionModeChange(nextMode, 'shift-tab');
        return;
      }

      // Close favorites popup on Escape (Story 9.6)
      if (e.key === 'Escape' && showFavorites) {
        e.preventDefault();
        setShowFavorites(false);
        return;
      }

      // Close prompt history palette on Escape (mobile back button sends Escape)
      if (e.key === 'Escape' && showHistory) {
        e.preventDefault();
        setShowHistory(false);
        return;
      }

      // Mobile: back button sends Escape — blur textarea to dismiss keyboard cleanly
      if (e.key === 'Escape' && isTouchDevice) {
        e.preventDefault();
        textareaRef.current?.blur();
        return;
      }

      // Prompt history navigation (ArrowUp/Down when no palette is open) — not while a
      // submit is held. The text gate would drop the recalled entry, but the step would
      // still move the hook's own position in the history (its state, like the `@`
      // hook's picks), leaving it out of step with the input after the hold.
      // Entering history needs the cursor at the very start, so the user's own text
      // keeps normal line movement. Once stepping through recalled entries (left
      // the moment one is edited) there is no user text to protect: Up steps from
      // anywhere on the first line and Down from anywhere on the last, as a shell
      // does — a recalled entry lands with the cursor at its end, so the old
      // "cursor at start" rule cost a second Up per step (RU-03.3 v2 #25).
      if (e.key === 'ArrowUp' && !e.shiftKey && !heldSubmit) {
        const textarea = e.currentTarget;
        const atStart = textarea.selectionStart === 0 && textarea.selectionEnd === 0;
        const onFirstLine = isNavigating && !textarea.value.slice(0, textarea.selectionStart).includes('\n');
        if (atStart || onFirstLine) {
          const result = navigateUp(content);
          if (result !== null) {
            e.preventDefault();
            setContent(result);
          }
          return;
        }
      }

      if (e.key === 'ArrowDown' && !e.shiftKey && !heldSubmit) {
        const textarea = e.currentTarget;
        if (isNavigating && !textarea.value.slice(textarea.selectionEnd).includes('\n')) {
          const result = navigateDown();
          if (result !== null) {
            e.preventDefault();
            setContent(result);
          }
          return;
        }
      }

      if (e.key === 'Enter' && !e.shiftKey && !isTouchDevice) {
        e.preventDefault();
        handleSubmit();
      }
      // Shift+Enter (desktop) / Enter (mobile): default behavior (newline)
    },
    [mentions, handleSubmit, showCommands, showFavorites, showStarCommands, showSnippets, showHistory, filteredCommandsCount, filteredStarCommandsCount, filteredSnippetsCount, commands, commandFilter, selectedIndex, handleCommandSelect, starCommands, starCommandFilter, starSelectedIndex, handleStarCommandSelect, snippets, snippetFilter, snippetSelectedIndex, handleSnippetSelect, content, navigateUp, navigateDown, isNavigating, isTouchDevice, permissionMode, onPermissionModeChange, isCodexSession, codexApprovalPolicy, setCodexApprovalPolicy, heldSubmit]
  );

  // Button click handler
  const handleButtonClick = useCallback(() => {
    handleSubmit();
    // Refocus textarea after sending
    textareaRef.current?.focus();
  }, [handleSubmit]);

  // Mobile: blur textarea when keyboard is dismissed via back button/gesture.
  // On Android, dismissing the keyboard does NOT blur the textarea, so we detect
  // it via viewport height increase. Uses visualViewport API (keyboard/zoom only)
  // with a 100px threshold to ignore small layout shifts (toasts, status bars).
  useEffect(() => {
    if (!isTouchDevice) return;
    const vv = window.visualViewport;
    if (!vv) return;
    let lastHeight = vv.height;
    const handleResize = () => {
      const newHeight = vv.height;
      const delta = newHeight - lastHeight;
      if (delta > 100 && document.activeElement === textareaRef.current) {
        textareaRef.current?.blur();
      }
      lastHeight = newHeight;
    };
    vv.addEventListener('resize', handleResize);
    return () => vv.removeEventListener('resize', handleResize);
  }, [isTouchDevice]);

  // Prevent focus from moving to button on both desktop and mobile.
  const preventFocusLoss = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
  }, []);

  const isChainFull = chainMode && chainCount >= chainMax;
  // `actionsDisabled` (a non-active branch) and a file read in flight refuse the
  // submit, so the button must not look ready either (RU-03.3 v2 #5·#15). Text OR an
  // attachment makes a message (#27).
  const isButtonDisabled = (!content.trim() && attachments.length === 0) || isChainFull || !isConnected || actionsDisabled || isReadingFiles;

  // Typed text during a running turn (chain OFF, steerable engine, no staged
  // attachments) morphs the stop button back into a send button — pressing it
  // steers the turn. Empty input keeps the stop button (Claude Desktop idiom).
  // A script runner's turn is never steered: the server refuses it and the
  // text is queued behind that turn instead (ISSUE-161).
  const steerReady = isStreaming && !chainMode && canSteer && !!content.trim() && attachments.length === 0;
  // Chain mode follows the same rule: something to add (text or an attachment)
  // makes the slot the chain-add button, an empty input keeps the stop button
  // (RU-03.3 v2 #38 — chain mode used to hide stop outright).
  const chainAddReady = chainMode && (!!content.trim() || attachments.length > 0);
  // The same verdict as the submit gate, minus the typed text: when a send right
  // now would steer the turn, the empty input says so instead of the page's
  // streaming hint. A disabled branch refuses every send, so it never claims
  // steering there (RU-03.3 v2 #23).
  const steerAvailable = isStreaming && !chainMode && canSteer && attachments.length === 0 && !actionsDisabled;

  // The placeholder the empty box shows — it changes with the situation, and a long
  // one wraps on a narrow box, so the height is measured again when it changes.
  const shownPlaceholder = isSessionLocked ? t('input.lockedOtherBrowser') : isStreaming && chainMode ? (isChainFull ? t('input.chainFull', { max: chainMax }) : t('input.chainAdd')) : steerAvailable ? t('input.steerHint') : placeholder || (isTouchDevice && hasHistory ? t('input.historyHint') : t('input.placeholder'));

  // Fit the height when what the box shows changes: the text or the placeholder.
  useEffect(() => {
    adjustHeight();
  }, [content, shownPlaceholder, adjustHeight]);

  // ...and when its width changes (quick panel, window, rotation): the same content
  // wraps to another number of lines. Only a width change — setting the height wakes
  // the observer too.
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea || typeof ResizeObserver === 'undefined') return;
    let lastWidth: number | null = null;
    const observer = new ResizeObserver((entries) => {
      const next = entries[entries.length - 1]?.contentRect.width;
      if (next === undefined || next === lastWidth) return;
      lastWidth = next;
      adjustHeight();
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [adjustHeight]);

  const isAttachDisabled = attachments.length >= IMAGE_CONSTRAINTS.MAX_COUNT;

  // Attach button (Story 5.5; codex: BS-14 — image attachments are
  // measured-supported, so the button renders on every provider)
  const attachButton = (
    <button
      type="button"
      onClick={() => fileInputRef.current?.click()}
      onPointerDown={preventFocusLoss}
      disabled={isAttachDisabled || actionsDisabled || heldSubmit}
      aria-label={t('input.attachFile')}
      className="p-1 rounded-md flex-shrink-0 flex items-center justify-center
                 text-gray-500 dark:text-gray-300
                 hover:text-gray-700 dark:hover:text-gray-200
                 hover:bg-gray-100 dark:hover:bg-surface-subtle
                 disabled:opacity-50 disabled:cursor-not-allowed
                 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2
                 transition-all duration-150"
      style={{ height: '28px', width: '28px' }}
    >
      <Paperclip size={16} aria-hidden="true" />
    </button>
  );

  const sendButton = isSessionLocked ? (
    <button
      type="button"
      disabled
      onPointerDown={preventFocusLoss}
      aria-label={t('input.sessionLocked')}
      className="p-1 rounded-md flex-shrink-0 flex items-center justify-center
                 bg-gray-400 dark:bg-gray-600
                 text-white
                 opacity-50 cursor-not-allowed"
      style={{ height: '28px', width: '28px' }}
    >
      <Lock size={16} aria-hidden="true" />
    </button>
  ) : heldSubmit ? (
    // RU-03.2.1 v2 verify16 #23: the submit is held until the conversation is ready.
    <button
      type="button"
      disabled
      onPointerDown={preventFocusLoss}
      aria-label={t('input.sendWaiting')}
      title={t('input.sendWaiting')}
      data-testid="send-waiting"
      className={`p-1 rounded-md flex-shrink-0 flex items-center justify-center ${modeColors.button} text-white opacity-70 cursor-wait`}
      style={{ height: '28px', width: '28px' }}
    >
      <Loader2 size={16} className="animate-spin" aria-hidden="true" />
    </button>
  ) : isStreaming && onAbort && !chainAddReady && !steerReady ? (
    <button
      type="button"
      onClick={() => { setIsAborting(true); onAbort!(); }}
      onPointerDown={preventFocusLoss}
      disabled={isAborting || actionsDisabled}
      aria-label={t('input.abort')}
      className="p-1 rounded-md flex-shrink-0 flex items-center justify-center
                 bg-red-600 hover:bg-red-700
                 dark:bg-red-500 dark:hover:bg-red-600
                 text-white
                 disabled:opacity-50 disabled:cursor-not-allowed
                 focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-offset-2
                 transition-all duration-150"
      style={{ height: '28px', width: '28px' }}
    >
      {isAborting
        ? <Loader2 size={16} className="animate-spin" aria-hidden="true" />
        : <Square size={16} aria-hidden="true" />}
    </button>
  ) : (
    <button
      type="button"
      onClick={handleButtonClick}
      onPointerDown={preventFocusLoss}
      disabled={isButtonDisabled}
      aria-label={chainMode ? t('input.addToChain') : steerReady ? t('input.steer') : t('input.send')}
      className={`p-1 rounded-md flex-shrink-0 flex items-center justify-center
                 ${chainMode
                   ? 'bg-violet-600 hover:bg-violet-700 dark:bg-violet-500 dark:hover:bg-violet-600'
                   : modeColors.button}
                 text-white
                 disabled:opacity-50 disabled:cursor-not-allowed
                 focus:outline-none focus:ring-2 ${chainMode ? 'focus:ring-violet-500' : modeColors.ring} focus:ring-offset-2
                 transition-all duration-150`}
      style={{ height: '28px', width: '28px' }}
    >
      {chainMode
        ? <Plus size={16} aria-hidden="true" />
        /* Steering is a different act than opening a turn — an up-arrow
           (push into what's already running) rather than the paper plane. */
        : steerReady
        ? <ArrowUp size={16} aria-hidden="true" />
        : <Send size={16} aria-hidden="true" />}
    </button>
  );

  return (
    <div className="flex flex-col gap-3">
      {/* Connection warning */}
      {showConnectionWarning && (
        <div
          role="alert"
          aria-live="assertive"
          className="px-3 py-2 text-sm text-red-600 dark:text-red-400 bg-red-100 dark:bg-red-900/30 rounded-md"
          data-testid="connection-warning"
        >
          {t('errors.disconnected')}
        </div>
      )}

      {/* Attachment preview area (Story 5.5, PDF: Story BS-11, codex: BS-14).
          Visible on every provider — items staged before an engine flip stay in
          state; handleSubmit re-validates them against the EFFECTIVE engine's
          accept list at send (a Claude-staged PDF cannot ride a codex send). */}
      {attachments.length > 0 && (
        <div
          className="flex gap-2 overflow-x-auto py-1 px-1"
          data-testid="image-preview-area"
        >
          {attachments.map(attachment => (
            <div key={attachment.id} className="relative flex-shrink-0 flex flex-col items-center gap-1">
              <div className="relative w-16 h-16">
                {attachment.type !== 'image' ? (
                  <div
                    className="w-16 h-16 flex flex-col rounded border border-gray-300 dark:border-surface-line-strong items-center justify-center gap-0.5 text-gray-500 dark:text-gray-300 bg-gray-100 dark:bg-surface-subtle p-1"
                    data-testid={attachment.type === 'pdf' ? 'pdf-attachment-preview' : 'text-attachment-preview'}
                  >
                    <FileText size={20} aria-hidden="true" />
                    <span className="text-[10px] leading-tight">{formatBytes(attachment.size)}</span>
                  </div>
                ) : (
                  <>
                    <img
                      src={attachment.preview}
                      alt={attachment.name}
                      className="w-16 h-16 object-cover rounded border border-gray-300 dark:border-surface-line-strong"
                      onError={(e) => {
                        const target = e.currentTarget;
                        target.style.display = 'none';
                        const fallback = target.nextElementSibling as HTMLElement;
                        if (fallback) fallback.style.display = 'flex';
                      }}
                    />
                    <div
                      className="w-16 h-16 rounded border border-gray-300 dark:border-surface-line-strong items-center justify-center text-xs text-gray-500 dark:text-gray-300 bg-gray-100 dark:bg-surface-subtle p-1 text-center break-all"
                      style={{ display: 'none' }}
                    >
                      {attachment.name}
                    </div>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => handleRemoveAttachment(attachment.id)}
                  disabled={heldSubmit || undefined}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleRemoveAttachment(attachment.id);
                    }
                  }}
                  aria-label={t('attachment.remove', { name: attachment.name })}
                  className="absolute -top-1 -right-1 w-5 h-5 flex items-center justify-center
                             bg-gray-800 dark:bg-gray-200 text-white dark:text-gray-800
                             rounded-full hover:bg-red-600 dark:hover:bg-red-400
                             focus:outline-none focus:ring-2 focus:ring-red-500
                             transition-colors"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
              <span className="text-xs text-gray-500 dark:text-gray-300 truncate max-w-[64px]">
                {attachment.name}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Validation error (Story 5.5) */}
      {validationError && (
        <div
          role="alert"
          className="px-3 py-1 text-sm text-red-600 dark:text-red-400"
          data-testid="validation-error"
        >
          {validationError}
        </div>
      )}

      {/* Favorites chip bar + popup wrapper (Story 9.7, 9.12) — Claude-engine
          command constructs; hidden on codex (Story 41.4) */}
      {!isCodexSession && ((favoriteCommands && favoriteCommands.length > 0) || (activeAgent && starFavorites && starFavorites.length > 0)) && (
        <div ref={favoritesContainerRef} className="relative">
          <FavoritesChipBar
            favoriteCommands={favoriteCommands || []}
            commands={commands}
            onExecute={(cmd) => {
              setContentAndDraft(cmd + ' ');
              setShowFavorites(false);
              textareaRef.current?.focus();
            }}
            onOpenDialog={handleToggleFavorites}
            starFavorites={starFavorites}
            activeAgent={activeAgent}
            onExecuteStarFavorite={(cmd) => {
              const text = '*' + cmd + ' ';
              setContentAndDraft(text);
              setShowFavorites(false);
              selectPlaceholders(text);
            }}
            disabled={actionsDisabled || heldSubmit}
          />
          {showFavorites && (
            <FavoritesPopup
              favoriteCommands={favoriteCommands || []}
              commands={commands}
              onSelect={handleFavoriteSelect}
              onClose={() => setShowFavorites(false)}
              onReorder={onReorderFavorites || (() => { /* noop */ })}
              onRemoveFavorite={onRemoveFavorite || (() => { /* noop */ })}
              starFavorites={starFavorites}
              starCommands={starCommands}
              activeAgent={activeAgent}
              onReorderStarFavorites={onReorderStarFavorites}
              onRemoveStarFavorite={onRemoveStarFavorite}
              onSelectStarFavorite={handleStarFavoriteSelect}
            />
          )}
        </div>
      )}

      {/* Hidden file input: Codex accepts images and text/code, excluding PDF. */}
      <input
        ref={fileInputRef}
        type="file"
        accept={isCodexSession ? CODEX_ATTACHMENT_ACCEPT_STRING : ATTACHMENT_ACCEPT_STRING}
        multiple
        onChange={handleFileSelect}
        className="hidden"
        data-testid="file-input"
        aria-hidden="true"
        tabIndex={-1}
      />

      {/* Textarea row */}
      <div
        ref={commandPaletteAreaRef}
        className={`relative ${isDragging ? 'border-2 border-dashed border-blue-500 rounded-lg p-1' : ''}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        data-testid="chat-input-area"
      >
        {/* Command palette (Story 5.1) */}
        {showCommands && commands.length > 0 && (
          <CommandPalette
            commands={commands}
            filter={commandFilter}
            selectedIndex={selectedIndex}
            onSelect={handleCommandSelect}
            onClose={() => setShowCommands(false)}
            isFavorite={isFavorite}
            onToggleFavorite={onToggleFavorite}
          />
        )}

        {/* Snippet palette (ISSUE-54) */}
        {showSnippets && snippets.length > 0 && (
          <SnippetPalette
            snippets={snippets}
            filter={snippetFilter}
            selectedIndex={snippetSelectedIndex}
            onSelect={handleSnippetSelect}
            projectSlug={projectSlug}
          />
        )}

        {/* Project list (Story 63.4) */}
        {mentions.open && (
          <ProjectMentionPalette
            candidates={mentions.candidates}
            loading={mentions.loading}
            selectedIndex={mentions.selectedIndex}
            onSelect={mentions.pick}
          />
        )}

        {/* Prompt history palette — opened by swipe-up on the empty input (touch) */}
        {showHistory && (
          <PromptHistoryPalette
            items={historyItems}
            onSelect={handleHistorySelect}
            onClose={() => setShowHistory(false)}
          />
        )}

        {/* Star Command palette (Story 9.9) */}
        {showStarCommands && activeAgent && starCommands && starCommands.length > 0 && (
          <StarCommandPalette
            commands={starCommands}
            agent={activeAgent}
            filter={starCommandFilter}
            selectedIndex={starSelectedIndex}
            onSelect={handleStarCommandSelect}
            isStarFavorite={isStarFavorite}
            onToggleStarFavorite={onToggleStarFavorite}
          />
        )}

        <div
          className={`relative flex items-center ${projectMentions ? 'flex-wrap' : ''} rounded-lg transition-colors duration-150
                     ${chainMode
                       ? 'bg-violet-50 dark:bg-violet-950/30 border border-violet-300 dark:border-violet-700 focus-within:ring-2 focus-within:ring-violet-500 dark:focus-within:ring-violet-400'
                       : `bg-white dark:bg-surface-raised border ${runSettingsLine ? 'border-sky-400/70 dark:border-sky-400/40 pr-1.5 gap-0.5' : 'border-gray-300 dark:border-surface-line-strong'} focus-within:ring-2 ${modeColors.ring} ${modeColors.border}`}`}
          onClick={() => { if (!isTouchDevice) textareaRef.current?.focus(); }}
        >
          {/* Story 63.4: the picked projects, a row of their own above the text */}
          {mentions.chips.length > 0 && (
            <div className="basis-full min-w-0">
              <ProjectMentionChips chips={mentions.chips} onRemove={mentions.remove} disabled={heldSubmit} />
            </div>
          )}
          <textarea
            ref={textareaRef}
            value={content}
            onChange={(e) => {
              if (isSessionLocked || actionsDisabled) return;
              setContent(e.target.value);
              saveDraft(e.target.value);
              resetNavigation();
              if (showHistory) setShowHistory(false);
              mentions.syncCaret();
            }}
            onSelect={mentions.syncCaret}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onTouchStart={handleHistoryTouchStart}
            onTouchEnd={handleHistoryTouchEnd}
            onFocus={() => {
              userHasFocusedRef.current = true;
            }}
            onBlur={() => {
              userHasFocusedRef.current = false;
            }}
            disabled={isSessionLocked || actionsDisabled || undefined}
            readOnly={heldSubmit || undefined}
            placeholder={shownPlaceholder}
            role={showCommands || showStarCommands || showSnippets || mentions.open ? 'combobox' : undefined}
            aria-label={t('input.ariaLabel')}
            aria-describedby="input-hint"
            aria-expanded={showCommands || showStarCommands || showSnippets || mentions.open ? true : undefined}
            aria-controls={showCommands ? 'command-palette' : showStarCommands ? 'star-command-palette' : showSnippets ? 'snippet-palette' : mentions.open ? PROJECT_MENTION_LIST_ID : undefined}
            aria-activedescendant={
              showCommands && filteredCommandsCount > 0 ? `command-option-${selectedIndex}` :
              showStarCommands && filteredStarCommandsCount > 0 ? `star-command-option-${starSelectedIndex}` :
              showSnippets && filteredSnippetsCount > 0 ? `snippet-option-${snippetSelectedIndex}` :
              mentions.open && mentions.candidates.length > 0 ? projectMentionOptionId(mentions.selectedIndex) :
              undefined
            }
            aria-autocomplete={showCommands || showStarCommands || showSnippets || mentions.open ? 'list' : undefined}
            rows={1}
            className={`${projectMentions ? 'flex-1 min-w-0' : 'w-full'} resize-none py-1 pl-2 bg-transparent
                       text-gray-900 dark:text-gray-100
                       placeholder-gray-500 dark:placeholder-gray-400
                       focus:outline-none
                       disabled:cursor-not-allowed
                       overflow-y-auto overscroll-contain
                       ${speechRecognition.isSupported && !runSettingsLine ? 'pr-8' : 'pr-2'}`}
            style={{ minHeight: '22px', maxHeight: '120px' }}
          />
          {/* Voice input button inside textarea area */}
          {speechRecognition.isSupported && (
            <button
              type="button"
              onClick={speechRecognition.toggle}
              onPointerDown={preventFocusLoss}
              disabled={actionsDisabled || isSessionLocked || heldSubmit}
              aria-label={speechRecognition.isListening ? t('input.stopVoice') : t('input.startVoice')}
              className={`${runSettingsLine ? 'shrink-0' : 'absolute right-1 top-1/2 -translate-y-1/2'} flex items-center justify-center rounded-full
                         ${speechRecognition.isListening
                           ? 'text-emerald-600 dark:text-emerald-400'
                           : content.trim()
                             ? 'text-gray-400 dark:text-gray-500 hover:text-gray-500 dark:hover:text-gray-400'
                             : 'text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300'}
                         disabled:opacity-50 disabled:cursor-not-allowed
                         focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1
                         transition-all duration-150`}
              style={runSettingsLine ? { height: '32px', width: '32px' } : { height: '44px', width: '36px' }}
            >
              <span className="relative flex items-center justify-center">
                {speechRecognition.isListening && (
                  <span className="absolute inline-flex h-5 w-5 rounded-full bg-emerald-400/30 dark:bg-emerald-400/20 animate-ping" />
                )}
                <span className={`relative flex items-center justify-center h-5 w-5 rounded-full
                  ${speechRecognition.isListening ? 'bg-emerald-100 dark:bg-emerald-900/40' : ''}`}>
                  <Mic size={14} aria-hidden="true" />
                </span>
              </span>
            </button>
          )}
          {runSettingsLine && (
            <>
              {attachButton}
              {sendButton}
            </>
          )}
        </div>
        <span id="input-hint" className="sr-only">
          {t('input.hint')}
        </span>
      </div>

      {/* BS-47: pinned run settings — a read-only line in place of the control row */}
      {runSettingsLine && (
        <button
          type="button"
          onClick={runSettingsLine.onOpen}
          className="-mt-1.5 mx-auto flex max-w-full min-w-0 items-center gap-1.5 text-xs text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
          data-testid="run-settings-line"
        >
          <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{runSettingsLine.label}</span>
          <span className="shrink-0 text-sky-700 dark:text-sky-300/80">— {runSettingsLine.actionLabel}</span>
        </button>
      )}

      {/* Button row — codex sessions swap the Claude control trio (permission
          mode / model+effort / BMad agent) for the Codex-native accessory row
          (model + sandbox/approval policies). Story 41.4. */}
      {!runSettingsLine && (
      <div
        className={`flex items-center gap-1 sm:gap-2 mt-[1px] ml-[-2px] min-w-0${controlsPending ? ' invisible' : ''}`}
        data-testid="input-controls-row"
        aria-hidden={controlsPending || undefined}
      >
        {isCodexSession ? (
          <>
            {/* Slot-aligned with the claude row (permission → model → third):
                approval policy sits where claude's permission mode sits (its
                direct analog), the model selector matches claude's model slot,
                and the codex-only sandbox axis takes the third slot. */}
            <CodexControls
              only="approval"
              sandboxPolicy={codexSandboxPolicy}
              onSandboxPolicyChange={setCodexSandboxPolicy}
              approvalPolicy={codexApprovalPolicy}
              onApprovalPolicyChange={setCodexApprovalPolicy}
              disabled={actionsDisabled}
            />
            {/* Codex model selector (Story 41.4). activeModel comes from the
                STORE (the engine-reported model via context:usage) — never the
                activeModel prop, which folds in the Claude preference chain
                (project override → defaultModel) and would echo a Claude
                model as the codex "active" default. */}
            <CodexModelSelector
              model={selectedCodexModel}
              onModelChange={setSelectedCodexModel}
              activeModel={codexActiveModel}
              effort={selectedCodexEffort}
              onEffortChange={setSelectedCodexEffort}
              serviceTier={selectedCodexServiceTier}
              onServiceTierChange={setSelectedCodexServiceTier}
              projectSlug={projectSlug}
              disabled={actionsDisabled}
            />
            <CodexControls
              only="sandbox"
              sandboxPolicy={codexSandboxPolicy}
              onSandboxPolicyChange={setCodexSandboxPolicy}
              approvalPolicy={codexApprovalPolicy}
              onApprovalPolicyChange={setCodexApprovalPolicy}
              disabled={actionsDisabled}
            />
          </>
        ) : (
          <>
            {/* Permission mode selector (Story 5.2) */}
            {permissionMode && onPermissionModeChange && (
              <PermissionModeSelector
                mode={permissionMode}
                onModeChange={onPermissionModeChange}
                disabled={actionsDisabled}
              />
            )}

            {/* Model selector */}
            {selectedModel !== undefined && onModelChange && (
              <ModelSelector
                model={selectedModel}
                onModelChange={onModelChange}
                activeModel={activeModel}
                effort={selectedEffort}
                onEffortChange={onEffortChange}
                disabled={actionsDisabled}
              />
            )}

            {/* BMad agent button (Story 8.1) */}
            {isBmadProject && onAgentSelect && (
              <BmadAgentButton
                isBmadProject={isBmadProject}
                agents={commands.filter((cmd) => cmd.category === 'agent')}
                onAgentSelect={(agentCommand) => {
                  onAgentSelect(agentCommand);
                }}
                openTrigger={agentListOpenTrigger}
                activeAgentCommand={activeAgentCommand}
                disabled={actionsDisabled}
              />
            )}
          </>
        )}

        {/* Prompt chain mode toggle (Story 12.3) */}
        {onChainModeToggle && (
          <button
            type="button"
            tabIndex={-1}
            onClick={onChainModeToggle}
            onPointerDown={preventFocusLoss}
            disabled={actionsDisabled}
            aria-label={chainMode ? t('chainMode.off') : t('chainMode.on')}
            aria-pressed={chainMode}
            title={t('input.promptChainTitle')}
            className={`relative p-1 rounded-md flex-shrink-0 flex items-center justify-center transition-all duration-150 cursor-pointer
                       ${chainMode
                         ? 'bg-violet-600 hover:bg-violet-700 dark:bg-violet-500 dark:hover:bg-violet-600 text-white'
                         : 'text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle'}
                       disabled:opacity-50 disabled:cursor-not-allowed
                       focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2`}
            style={{ height: '28px', width: '28px' }}
          >
            <Link2 size={14} aria-hidden="true" />
            {chainMode && chainCount > 0 && (
              <span className="absolute -top-1.5 -right-1.5 min-w-[16px] h-[16px] flex items-center justify-center
                             text-[10px] font-bold leading-none bg-violet-400 dark:bg-violet-300 text-white dark:text-violet-900
                             rounded-full px-[3px]">
                {chainCount}
              </span>
            )}
          </button>
        )}

        <div className="flex-1" />

        {/* Right-side buttons */}
        <div className="flex items-center gap-1 sm:gap-2 flex-shrink-0 mr-[-2px]">
        {/* Usage glow dots — engine-matched (Story 44.5): claude sessions keep the
            subscription bar as-is; codex sessions show the codex face (seeded by
            per-turn pushes + the settings card's live read — no auto-read on
            session entry, so it stays empty until the first observation).

            Nothing renders until the provider is resolved. The post-reset
            default is 'claude', so an unresolved codex session would otherwise
            show Claude's subscription windows — reading 0% when the account has
            been idle on that engine, which is a statement about the wrong
            engine rather than missing data. Blank is the honest state, and it
            matches what both bars already do before their own data arrives. */}
        {!providerResolved ? null : isCodexSession
          ? <CodexUsageStatusBar rateLimit={codexRateLimit} />
          : <UsageStatusBar rateLimit={subscriptionRateLimit} />}
        {/* Context usage donut indicator (always visible — codex-correct: the
            adapter feeds Codex's own modelContextWindow into ChatUsage) */}
        <div className="ml-2">
          <ContextUsageDisplay
            contextUsage={contextUsage ?? null}
            onNewSession={onNewSession}
            onCompact={onCompact}
            disabled={actionsDisabled}
          />
        </div>

        {attachButton}
        {sendButton}
        </div>
      </div>
      )}

      {/* Story BS-19 (AC9/AC10): side-effect / billing confirmation. `code-review`
          gets its own copy because most of its levels are free and local — reusing
          the generic "this costs money" wording would scare people off a free run. */}
      <ConfirmModal
        isOpen={pendingSideEffect !== null}
        variant="danger"
        title={t('slashConfirm.title', { command: pendingSideEffect ?? '' })}
        message={
          pendingSideEffect === 'code-review'
            ? t('slashConfirm.codeReviewMessage')
            : t('slashConfirm.message')
        }
        confirmText={t('slashConfirm.confirm')}
        onConfirm={handleSideEffectConfirm}
        onCancel={handleSideEffectCancel}
      />
    </div>
  );
}
