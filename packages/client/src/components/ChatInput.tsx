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
import { toast } from 'sonner';
import { Send, Square, Loader2, Paperclip, X, Lock, Link2, Plus, Mic, FileText } from 'lucide-react';
import { useWebSocket } from '../hooks/useWebSocket';
import { useChatStore } from '../stores/chatStore';
import { useClickOutside } from '../hooks/useClickOutside';
import { usePromptHistory } from '../hooks/usePromptHistory';
import { CommandPalette } from './CommandPalette';
import { filterCommands } from './CommandPalette';
import { StarCommandPalette, filterStarCommands } from './StarCommandPalette';
import { SnippetPalette, filterSnippets } from './SnippetPalette';
import { PromptHistoryPalette } from './PromptHistoryPalette';
import { PermissionModeSelector, PERMISSION_CYCLE } from './PermissionModeSelector';
import { ModelSelector } from './ModelSelector';
import { BmadAgentButton } from './BmadAgentButton';
import { FavoritesPopup } from './FavoritesPopup';
import { FavoritesChipBar } from './FavoritesChipBar';
import { ContextUsageDisplay } from './ContextUsageDisplay';
import { UsageStatusBar } from './UsageStatusBar';
import { useSpeechRecognition, getSpeechLang } from '../hooks/useSpeechRecognition';
import type { SlashCommand, StarCommand, SnippetItem, Attachment, PermissionMode, ChatUsage, CommandFavoriteEntry, ThinkingEffort } from '@hammoc/shared';
import { IMAGE_CONSTRAINTS, PDF_CONSTRAINTS, ATTACHMENT_TOTAL_MAX_SIZE_BYTES, ATTACHMENT_ACCEPT_STRING } from '@hammoc/shared';
import { generateUUID } from '../utils/uuid';
import { debugLogger } from '../utils/debugLogger';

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
    button: 'bg-gray-600 hover:bg-gray-700 dark:bg-gray-500 dark:hover:bg-[#2d3a4a]',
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

// Swipe-up-to-open-history thresholds (px) — deliberate upward motion with
// bounded horizontal drift, so taps and sideways pans never trigger it.
const HISTORY_SWIPE_MIN_DISTANCE = 40;
const HISTORY_SWIPE_MAX_DRIFT = 60;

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
  /** Message send callback */
  onSend: (content: string, attachments?: Attachment[]) => void;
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
  /** Permission mode change callback */
  onPermissionModeChange?: (mode: PermissionMode) => void;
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
  /** Whether the session is queue-locked (Story 15.4) */
  queueLocked?: boolean;
  /** Whether all input actions are disabled (e.g. viewing non-active branch) */
  actionsDisabled?: boolean;
  /** Prompt chain mode — queue messages during streaming (Story 12.3) */
  chainMode?: boolean;
  /** Toggle chain mode callback */
  onChainModeToggle?: () => void;
  /** Number of prompts currently in the chain (for UI display, may be stale) */
  chainCount?: number;
  /** Maximum chain size (default 10) */
  chainMax?: number;
  /** Returns fresh chain length from ref (bypasses React render cycle staleness) */
  getChainLength?: () => number;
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
  queueLocked = false,
  actionsDisabled = false,
  chainMode = false,
  onChainModeToggle,
  chainCount = 0,
  chainMax = 10,
  getChainLength,
}: ChatInputProps) {
  const { t, i18n } = useTranslation('chat');
  // Session lock state (another browser took over this session)
  const isSessionLocked = useChatStore((s) => s.isSessionLocked);
  const subscriptionRateLimit = useChatStore((s) => s.subscriptionRateLimit);
  // Local state
  const [content, setContent] = useState('');
  const [showConnectionWarning, setShowConnectionWarning] = useState(false);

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
  const [attachments, setAttachments] = useState<ClientAttachment[]>([]);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  // WebSocket connection status
  const { isConnected } = useWebSocket();

  // Abort feedback state
  const [isAborting, setIsAborting] = useState(false);
  useEffect(() => {
    if (!isStreaming) setIsAborting(false);
  }, [isStreaming]);

  // Speech recognition (voice-to-text)
  const handleSpeechTranscript = useCallback((text: string) => {
    setContent((prev) => (prev ? prev + ' ' + text : text));
    // adjustHeight runs via useEffect on content change — no manual resize needed
  }, []);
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

  // Stop speech recognition when input becomes locked
  useEffect(() => {
    if ((queueLocked || actionsDisabled || isSessionLocked) && speechRecognition.isListening) {
      speechRecognition.stop();
    }
  }, [queueLocked, actionsDisabled, isSessionLocked, speechRecognition.isListening, speechRecognition.stop]);

  // Detect touch device (mobile) - Enter becomes newline, send via button only
  const isTouchDevice = useMemo(() => window.matchMedia('(pointer: coarse)').matches, []);

  // Prompt history + draft persistence (ArrowUp/Down navigation + session draft)
  const { addToHistory, navigateUp, navigateDown, resetNavigation, getHistory, hasHistory, isNavigating, saveDraft, clearDraft } = usePromptHistory(setContent);

  // Prompt history palette (touch devices) — opened by swiping up on the empty input.
  // Touch counterpart of ArrowUp history navigation; mobile keyboards have no arrow keys.
  const [showHistory, setShowHistory] = useState(false);
  const [historyItems, setHistoryItems] = useState<string[]>([]);

  // Refs
  const textareaRef = useRef<HTMLTextAreaElement>(null);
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
    if (!start || isSessionLocked || queueLocked || actionsDisabled) return;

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
  }, [content, isSessionLocked, queueLocked, actionsDisabled, getHistory, showHistory]);

  // The palette's premise is an empty input. Content can arrive through
  // programmatic paths that never fire onChange (voice transcript, a late
  // server draft restore) — close the palette the moment that premise breaks,
  // so it cannot overlap a content-driven palette or silently overwrite the
  // injected text on entry tap.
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

  // Get mode colors based on current permission mode
  const modeColors = useMemo(() => {
    if (!permissionMode) return DEFAULT_MODE_COLORS;
    return MODE_COLORS[permissionMode] || DEFAULT_MODE_COLORS;
  }, [permissionMode]);

  // Update showCommands based on content
  // Only show palette when content starts with "/" and has no space (still typing the command)
  useEffect(() => {
    if (content.startsWith('/') && !content.includes(' ') && commands.length > 0) {
      setShowCommands(true);
      setShowFavorites(false);
      setShowStarCommands(false);
      setShowSnippets(false);
      onCommandRefresh?.();
    } else if (content.startsWith('*') && !content.includes(' ') && activeAgent && starCommands && starCommands.length > 0) {
      setShowStarCommands(true);
      setShowCommands(false);
      setShowFavorites(false);
      setShowSnippets(false);
    } else if (content.startsWith('%') && !content.includes(' ')) {
      setShowSnippets(true);
      setShowCommands(false);
      setShowStarCommands(false);
      setShowFavorites(false);
      onSnippetRefresh?.();
    } else {
      setShowCommands(false);
      setShowStarCommands(false);
      setShowSnippets(false);
    }
  }, [content, commands.length, activeAgent, starCommands, snippets.length, onCommandRefresh, onSnippetRefresh]);

  // Reset selectedIndex when filter changes
  useEffect(() => {
    setSelectedIndex(0);
  }, [commandFilter]);

  // Reset starSelectedIndex when star filter changes (Story 9.9)
  useEffect(() => {
    setStarSelectedIndex(0);
  }, [starCommandFilter]);

  // Reset snippetSelectedIndex when snippet filter changes (ISSUE-54)
  useEffect(() => {
    setSnippetSelectedIndex(0);
  }, [snippetFilter]);

  // Height adjustment - textarea grows up to max-height, then scrolls internally.
  // Uses '0px' instead of 'auto' to minimize layout thrash that can trigger
  // visualViewport resize events on mobile (the debounced handler in MessageArea
  // provides the primary protection).
  const adjustHeight = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    textarea.style.height = '0px';
    const scrollH = Math.max(textarea.scrollHeight, 28);
    textarea.style.height = `${scrollH}px`;
  }, []);

  // Adjust height on content change
  useEffect(() => {
    adjustHeight();
  }, [content, adjustHeight]);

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

  // Process files for attachment (Story 5.5, PDF: Story BS-11)
  const processFiles = useCallback(async (files: File[]) => {
    const attachableFiles = files.filter(f => f.type.startsWith('image/') || f.type === 'application/pdf');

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

    // Check count limit against current state (shared cap across images + PDFs)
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

    // Read files and create attachments
    const newAttachments: ClientAttachment[] = [];
    for (const file of toAdd) {
      const isPdf = file.type === 'application/pdf';
      try {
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
    if (newAttachments.length > 0) {
      setAttachments(current => [...current, ...newAttachments]);
    }
  }, [showValidationError, attachments]);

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
    setAttachments(prev => prev.filter(a => a.id !== id));
  }, []);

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
    const files = Array.from(e.dataTransfer.files).filter(f => f.type.startsWith('image/') || f.type === 'application/pdf');
    if (files.length > 0) {
      processFiles(files);
    }
  }, [processFiles]);

  // Clipboard paste handler (Story 5.5, PDF: Story BS-11 — best-effort, falls back to text paste)
  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const items = Array.from(e.clipboardData.items);
    const fileItems = items.filter(item => item.type.startsWith('image/') || item.type === 'application/pdf');
    if (fileItems.length === 0) return; // Let default text paste happen

    e.preventDefault();
    const files = fileItems
      .map(item => item.getAsFile())
      .filter((f): f is File => f !== null)
      .map(f => {
        // Clipboard files have no filename, assign a default
        const ext = f.type.split('/')[1] || 'png';
        return new File([f], `clipboard-file-${Date.now()}.${ext}`, { type: f.type });
      });
    if (files.length > 0) {
      processFiles(files);
    }
  }, [processFiles]);

  // Command palette: close on outside click
  useClickOutside(commandPaletteAreaRef, useCallback(() => {
    if (showCommands) setShowCommands(false);
    if (showStarCommands) setShowStarCommands(false);
    if (showSnippets) setShowSnippets(false);
    if (showHistory) setShowHistory(false);
  }, [showCommands, showStarCommands, showSnippets, showHistory]));

  // Favorites popup: close on outside click (Story 9.6)
  useClickOutside(favoritesContainerRef, useCallback(() => {
    if (showFavorites) setShowFavorites(false);
  }, [showFavorites]));

  // Favorites popup: toggle handler (Story 9.6)
  const handleToggleFavorites = useCallback(() => {
    setShowFavorites((prev) => {
      if (!prev) {
        setShowCommands(false);      // Mutual exclusion
        setShowStarCommands(false);   // Mutual exclusion (Story 9.9)
        setShowSnippets(false);       // Mutual exclusion (ISSUE-54)
      }
      return !prev;
    });
  }, []);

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

  // Favorites popup: command select handler (Story 9.6)
  const handleFavoriteSelect = useCallback((command: string) => {
    setContent(command + ' ');
    setShowFavorites(false);
    textareaRef.current?.focus();
  }, []);

  // Star favorite popup select handler (Story 9.12)
  const handleStarFavoriteSelect = useCallback((command: string) => {
    const text = '*' + command + ' ';
    setContent(text);
    setShowFavorites(false);
    selectPlaceholders(text);
  }, [selectPlaceholders]);

  // Star command selection handler (Story 9.9)
  const handleStarCommandSelect = useCallback((command: string) => {
    const text = '*' + command + ' ';
    setContent(text);
    setShowStarCommands(false);
    setStarSelectedIndex(0);
    selectPlaceholders(text);
  }, [selectPlaceholders]);

  // Snippet selection handler (ISSUE-54)
  const handleSnippetSelect = useCallback((snippet: SnippetItem) => {
    setContent('%' + snippet.name + ' ');
    setShowSnippets(false);
    setSnippetSelectedIndex(0);
    textareaRef.current?.focus();
  }, []);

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
    setContent(command.command + ' ');
    setShowCommands(false);
    setSelectedIndex(0);
    textareaRef.current?.focus();
  }, []);

  // Submit handler
  const handleSubmit = useCallback(() => {
    if (isSessionLocked || queueLocked || actionsDisabled) return;
    const trimmedContent = content.trim();
    if (!trimmedContent) return;
    // Block submit during streaming when chain mode is OFF (no queuing available)
    if (isStreaming && !chainMode) return;
    // Block submit when chain is full — uses getChainLength() for fresh ref-based
    // value that bypasses React's async rendering (chainCount prop can be stale).
    if (chainMode && (getChainLength?.() ?? chainCount) >= chainMax) return;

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
      return;
    }

    // Warn (but don't block) if API is unhealthy
    const apiHealth = useChatStore.getState().apiHealth;
    if (apiHealth && !apiHealth.healthy) {
      toast.warning(t('errors.apiUnhealthy'), {
        id: 'api-health-warning',
        duration: 5000,
      });
    }

    // Stop voice recognition before sending
    speechRecognition.stop();

    addToHistory(trimmedContent);
    onSend(trimmedContent, attachments.length > 0 ? attachments : undefined);
    setContent('');
    clearDraft();
    setAttachments([]);

    // Reset height after clearing
    if (textareaRef.current) {
      textareaRef.current.style.height = '0px';
    }
  }, [content, isConnected, isSessionLocked, isStreaming, queueLocked, actionsDisabled, onSend, attachments, chainMode, chainMax, getChainLength, chainCount, speechRecognition.stop, clearDraft]);

  // Keyboard handler
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // Ignore Enter during IME composition (Korean input)
      // Check both nativeEvent.isComposing and the event's isComposing property
      const isComposing = e.nativeEvent?.isComposing ?? (e as unknown as KeyboardEvent).isComposing;
      if (isComposing) return;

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
          const filtered = filterCommands(commands, commandFilter);
          if (filtered[selectedIndex]) {
            handleCommandSelect(filtered[selectedIndex]);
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
          const filtered = filterStarCommands(starCommands ?? [], starCommandFilter);
          if (filtered[starSelectedIndex]) {
            handleStarCommandSelect(filtered[starSelectedIndex].command);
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
          const filtered = filterSnippets(snippets, snippetFilter);
          if (filtered[snippetSelectedIndex]) {
            handleSnippetSelect(filtered[snippetSelectedIndex]);
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setShowSnippets(false);
          return;
        }
      }

      // Shift+Tab: cycle permission mode
      if (e.key === 'Tab' && e.shiftKey && permissionMode && onPermissionModeChange) {
        e.preventDefault();
        const idx = PERMISSION_CYCLE.indexOf(permissionMode);
        onPermissionModeChange(PERMISSION_CYCLE[(idx + 1) % PERMISSION_CYCLE.length]);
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
        textareaRef.current?.blur();
        return;
      }

      // Prompt history navigation (ArrowUp/Down when no palette is open)
      if (e.key === 'ArrowUp' && !e.shiftKey) {
        const textarea = e.currentTarget;
        // Only activate when cursor is at the very start or input is empty
        if (textarea.selectionStart === 0 && textarea.selectionEnd === 0) {
          const result = navigateUp(content);
          if (result !== null) {
            e.preventDefault();
            setContent(result);
          }
          return;
        }
      }

      if (e.key === 'ArrowDown' && !e.shiftKey) {
        const textarea = e.currentTarget;
        // Only activate when cursor is at the very end or navigating history
        if (isNavigating && textarea.selectionStart === textarea.value.length) {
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
    [handleSubmit, showCommands, showFavorites, showStarCommands, showSnippets, showHistory, filteredCommandsCount, filteredStarCommandsCount, filteredSnippetsCount, commands, commandFilter, selectedIndex, handleCommandSelect, starCommands, starCommandFilter, starSelectedIndex, handleStarCommandSelect, snippets, snippetFilter, snippetSelectedIndex, handleSnippetSelect, content, navigateUp, navigateDown, isNavigating, isTouchDevice, permissionMode, onPermissionModeChange]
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
  const isButtonDisabled = !content.trim() || isChainFull || !isConnected;

  const isAttachDisabled = attachments.length >= IMAGE_CONSTRAINTS.MAX_COUNT;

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

      {/* Attachment preview area (Story 5.5, PDF: Story BS-11) */}
      {attachments.length > 0 && (
        <div
          className="flex gap-2 overflow-x-auto py-1 px-1"
          data-testid="image-preview-area"
        >
          {attachments.map(attachment => (
            <div key={attachment.id} className="relative flex-shrink-0 flex flex-col items-center gap-1">
              <div className="relative w-16 h-16">
                {attachment.type === 'pdf' ? (
                  <div
                    className="w-16 h-16 flex flex-col rounded border border-gray-300 dark:border-[#455568] items-center justify-center gap-0.5 text-gray-500 dark:text-gray-300 bg-gray-100 dark:bg-[#253040] p-1"
                    data-testid="pdf-attachment-preview"
                  >
                    <FileText size={20} aria-hidden="true" />
                    <span className="text-[10px] leading-tight">{formatBytes(attachment.size)}</span>
                  </div>
                ) : (
                  <>
                    <img
                      src={attachment.preview}
                      alt={attachment.name}
                      className="w-16 h-16 object-cover rounded border border-gray-300 dark:border-[#455568]"
                      onError={(e) => {
                        const target = e.currentTarget;
                        target.style.display = 'none';
                        const fallback = target.nextElementSibling as HTMLElement;
                        if (fallback) fallback.style.display = 'flex';
                      }}
                    />
                    <div
                      className="w-16 h-16 rounded border border-gray-300 dark:border-[#455568] items-center justify-center text-xs text-gray-500 dark:text-gray-300 bg-gray-100 dark:bg-[#253040] p-1 text-center break-all"
                      style={{ display: 'none' }}
                    >
                      {attachment.name}
                    </div>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => handleRemoveAttachment(attachment.id)}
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

      {/* Favorites chip bar + popup wrapper (Story 9.7, 9.12) */}
      {((favoriteCommands && favoriteCommands.length > 0) || (activeAgent && starFavorites && starFavorites.length > 0)) && (
        <div ref={favoritesContainerRef} className="relative">
          <FavoritesChipBar
            favoriteCommands={favoriteCommands || []}
            commands={commands}
            onExecute={(cmd) => {
              setContent(cmd + ' ');
              setShowFavorites(false);
              textareaRef.current?.focus();
            }}
            onOpenDialog={handleToggleFavorites}
            starFavorites={starFavorites}
            activeAgent={activeAgent}
            onExecuteStarFavorite={(cmd) => {
              const text = '*' + cmd + ' ';
              setContent(text);
              setShowFavorites(false);
              selectPlaceholders(text);
            }}
            disabled={queueLocked || actionsDisabled}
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

      {/* Hidden file input (Story 5.5) */}
      <input
        ref={fileInputRef}
        type="file"
        accept={ATTACHMENT_ACCEPT_STRING}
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
          className={`relative flex items-center rounded-lg transition-colors duration-150
                     ${chainMode
                       ? 'bg-violet-50 dark:bg-violet-950/30 border border-violet-300 dark:border-violet-700 focus-within:ring-2 focus-within:ring-violet-500 dark:focus-within:ring-violet-400'
                       : `bg-white dark:bg-[#263240] border border-gray-300 dark:border-[#455568] focus-within:ring-2 ${modeColors.ring} ${modeColors.border}`}`}
          onClick={() => { if (!isTouchDevice) textareaRef.current?.focus(); }}
        >
          <textarea
            ref={textareaRef}
            value={content}
            onChange={(e) => {
              if (isSessionLocked || queueLocked || actionsDisabled) return;
              setContent(e.target.value);
              saveDraft(e.target.value);
              resetNavigation();
              if (showHistory) setShowHistory(false);
            }}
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
            disabled={isSessionLocked || queueLocked || actionsDisabled || undefined}
            placeholder={isSessionLocked ? t('input.lockedOtherBrowser') : queueLocked ? t('input.queueControlled') : isStreaming && chainMode ? (isChainFull ? t('input.chainFull') : t('input.chainAdd')) : placeholder || (isTouchDevice && hasHistory ? t('input.historyHint') : t('input.placeholder'))}
            role={showCommands || showStarCommands || showSnippets ? 'combobox' : undefined}
            aria-label={t('input.ariaLabel')}
            aria-describedby="input-hint"
            aria-expanded={showCommands || showStarCommands || showSnippets ? true : undefined}
            aria-controls={showCommands ? 'command-palette' : showStarCommands ? 'star-command-palette' : showSnippets ? 'snippet-palette' : undefined}
            aria-activedescendant={
              showCommands && filteredCommandsCount > 0 ? `command-option-${selectedIndex}` :
              showStarCommands && filteredStarCommandsCount > 0 ? `star-command-option-${starSelectedIndex}` :
              showSnippets && filteredSnippetsCount > 0 ? `snippet-option-${snippetSelectedIndex}` :
              undefined
            }
            aria-autocomplete={showCommands || showStarCommands || showSnippets ? 'list' : undefined}
            rows={1}
            className={`w-full resize-none py-1 pl-2 bg-transparent
                       text-gray-900 dark:text-gray-100
                       placeholder-gray-500 dark:placeholder-gray-400
                       focus:outline-none
                       disabled:cursor-not-allowed
                       overflow-y-auto overscroll-contain
                       ${speechRecognition.isSupported ? 'pr-8' : 'pr-2'}`}
            style={{ minHeight: '22px', maxHeight: '120px' }}
          />
          {/* Voice input button inside textarea area */}
          {speechRecognition.isSupported && (
            <button
              type="button"
              onClick={speechRecognition.toggle}
              onPointerDown={preventFocusLoss}
              disabled={queueLocked || actionsDisabled || isSessionLocked}
              aria-label={speechRecognition.isListening ? t('input.stopVoice') : t('input.startVoice')}
              className={`absolute right-1 top-1/2 -translate-y-1/2 flex items-center justify-center rounded-full
                         ${speechRecognition.isListening
                           ? 'text-emerald-600 dark:text-emerald-400'
                           : content.trim()
                             ? 'text-gray-400 dark:text-gray-500 hover:text-gray-500 dark:hover:text-gray-400'
                             : 'text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300'}
                         disabled:opacity-50 disabled:cursor-not-allowed
                         focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1
                         transition-all duration-150`}
              style={{ height: '44px', width: '36px' }}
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
        </div>
        <span id="input-hint" className="sr-only">
          {t('input.hint')}
        </span>
      </div>

      {/* Button row */}
      <div className="flex items-center gap-1 sm:gap-2 mt-[1px] ml-[-2px] min-w-0">
        {/* Permission mode selector (Story 5.2) */}
        {permissionMode && onPermissionModeChange && (
          <PermissionModeSelector
            mode={permissionMode}
            onModeChange={onPermissionModeChange}
            disabled={queueLocked || actionsDisabled}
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
            disabled={queueLocked || actionsDisabled}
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
            disabled={queueLocked || actionsDisabled}
          />
        )}

        {/* Prompt chain mode toggle (Story 12.3) */}
        {onChainModeToggle && (
          <button
            type="button"
            tabIndex={-1}
            onClick={onChainModeToggle}
            onPointerDown={preventFocusLoss}
            disabled={queueLocked || actionsDisabled}
            aria-label={chainMode ? t('chainMode.off') : t('chainMode.on')}
            aria-pressed={chainMode}
            title={t('input.promptChainTitle')}
            className={`relative p-1 rounded-md flex-shrink-0 flex items-center justify-center transition-all duration-150 cursor-pointer
                       ${chainMode
                         ? 'bg-violet-600 hover:bg-violet-700 dark:bg-violet-500 dark:hover:bg-violet-600 text-white'
                         : 'text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#253040]'}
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
        {/* Subscription rate limit glow dots */}
        <UsageStatusBar rateLimit={subscriptionRateLimit} />
        {/* Context usage donut indicator (always visible) */}
        <div className="ml-2">
          <ContextUsageDisplay
            contextUsage={contextUsage ?? null}
            onNewSession={onNewSession}
            onCompact={onCompact}
            disabled={queueLocked || actionsDisabled}
          />
        </div>

        {/* Attach button (Story 5.5) */}
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          onPointerDown={preventFocusLoss}
          disabled={isAttachDisabled || queueLocked || actionsDisabled}
          aria-label={t('input.attachImage')}
          className="p-1 rounded-md flex-shrink-0 flex items-center justify-center
                     text-gray-500 dark:text-gray-300
                     hover:text-gray-700 dark:hover:text-gray-200
                     hover:bg-gray-100 dark:hover:bg-[#253040]
                     disabled:opacity-50 disabled:cursor-not-allowed
                     focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2
                     transition-all duration-150"
          style={{ height: '28px', width: '28px' }}
        >
          <Paperclip size={16} aria-hidden="true" />
        </button>

        {isSessionLocked ? (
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
        ) : isStreaming && onAbort && !chainMode ? (
          <button
            type="button"
            onClick={() => { setIsAborting(true); onAbort!(); }}
            onPointerDown={preventFocusLoss}
            disabled={isAborting || queueLocked || actionsDisabled}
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
            aria-label={chainMode ? t('input.addToChain') : t('input.send')}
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
              : <Send size={16} aria-hidden="true" />}
          </button>
        )}
        </div>
      </div>
    </div>
  );
}
