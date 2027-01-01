/**
 * ChatPage - Chat page layout with header, message area, and input area
 * [Source: Story 4.1 - Task 1, Story 4.2 - Task 7, Story 4.5 - Task 8]
 *
 * Features:
 * - Three-part layout: header, messages, input
 * - Auto-scroll to new messages
 * - Dark/light theme support
 * - Error handling with retry
 * - Accessibility support (ARIA, keyboard navigation)
 * - Chat input with streaming state support
 * - Real-time streaming support (Story 4.5)
 */

import { useState, useEffect, useCallback, useMemo, useRef, useId, Suspense } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlertCircle } from 'lucide-react';
import { useNavigate, useParams, Navigate } from 'react-router-dom';
import { useMessageStore, resetHistoryPrefixRequest } from '../stores/messageStore';
import { useChatStore, effectiveClaudeEffort, pinnedRunSettings, claudeDefaultPicks, codexDefaultPicks, pinnedCodexDefaultPicks } from '../stores/chatStore';
import { useProjectStore } from '../stores/projectStore';
import { useFileStore } from '../stores/fileStore';
import { useSessionStore } from '../stores/sessionStore';
import { useChainStore } from '../stores/chainStore';
import type { Attachment, ClientToServerEvents, CodexApprovalPolicy, CodexSandboxPolicy, EngineFallbackEvent, EngineProvider, ProjectSettingsApiResponse, PromptChainHalt, PromptChainItem } from '@hammoc/shared';
import {
  resolveChainMaxItems,
  CODEX_APPROVAL_POLICIES,
  CODEX_SANDBOX_POLICIES,
  DEFAULT_CODEX_APPROVAL_POLICY,
  DEFAULT_CODEX_SANDBOX_POLICY,
  resolveCodexPolicyDefault,
  resolveEngineMode,
  isClaudeAvailable,
  resolveAssistantEnabled,
  resolveRepresentativePermission,
} from '@hammoc/shared';
import type { EditSubmitParams } from '../components/MessageBubble';
import { projectsApi } from '../services/api/projects';
import { sessionsApi } from '../services/api/sessions';
import { useStreaming } from '../hooks/useStreaming';
import { useSlashCommands } from '../hooks/useSlashCommands';
import { useSnippets } from '../hooks/useSnippets';
import { useFavoriteCommands } from '../hooks/useFavoriteCommands';
import { useStarFavorites } from '../hooks/useStarFavorites';
import { selectProjectListKnown } from '../hooks/useProjectMentions';
import { useActiveAgent } from '../hooks/useActiveAgent';
import { useOverlayEscape } from '../hooks/useOverlayEscape';
import { getSocket } from '../services/socket';
import { generateUUID, isUuid } from '../utils/uuid';
import { consumeStartedSend } from '../utils/startedSends';
import { createNewSessionId, takeCreatedSession } from '../utils/createdSessions';
import { buildForkSendOptions } from '../utils/forkSendOptions';
import { getAgentId } from '../utils/agentUtils';
import { debugLog, debugLogger } from '../utils/debugLogger';
import { ChatHeader } from '../components/ChatHeader';
import { MessageArea, type MessageAreaHandle } from '../components/MessageArea';
import { ScrollProvider, type ScrollContextValue } from '../contexts/ScrollContext';
import { InputArea } from '../components/InputArea';
import { useCliPtyMirrorActive } from '../components/terminal/cliPtyMirrorGate';
import { lazyChunk } from '../utils/chunkReload';
import { PendingToolsIndicator } from '../components/PendingToolsIndicator';
import { BackgroundTasksBar } from '../components/BackgroundTasksBar';
import { ChatInput } from '../components/ChatInput';
import { HistoryMessageList } from '../components/HistoryMessageList';
import { CodexQuestionAnswerContext } from '../components/CodexAsyncQuestionCard';
import { editBranchTarget, findOpenCodexQuestions } from '@hammoc/shared';
import { MessageListSkeleton } from '../components/MessageListSkeleton';
import { ErrorState } from '../components/ErrorState';
import { NewSessionWelcome } from '../components/NewSessionWelcome';
import { QuickPanel, useHamiTabShown } from '../components/panel/QuickPanel';
import { usePanelStore, type QuickPanelType } from '../stores/panelStore';
import { useHamiTabStore } from '../stores/hamiTabStore';
import { useRepresentativeName } from '../hooks/useRepresentativeName';
import { usePreferencesStore } from '../stores/preferencesStore';
import { usePanelShortcuts } from '../hooks/usePanelShortcuts';
import { useTerminalStore } from '../stores/terminalStore';
import { useGitStatus } from '../hooks/useGitStatus';
import { useCliStatus } from '../hooks/useCliStatus';
import { useCodexStatus } from '../hooks/useCodexStatus';
import { useIsMobile } from '../hooks/useIsMobile';
import { ConfirmModal } from '../components/ConfirmModal';
import { PromptChainBanner } from '../components/PromptChainBanner';
import { BudgetWarningBanner } from '../components/BudgetWarningBanner';
import { SessionExpiryBanner } from '../components/SessionExpiryBanner';
import { RunnerOwnershipBanner } from '../components/RunnerOwnershipBanner';
import { BackupSetupInputCard } from '../components/BackupSetupInputCard';
import { HumanConfirmationCards } from '../components/HumanConfirmationCard';
import { SessionPermissionExternalChangeNotice } from '../components/SessionPermissionExternalChangeNotice';
import { DiskSpaceBanner } from '../components/DiskSpaceBanner';
import { SafeRestartBanner } from '../components/SafeRestartBanner';
import { WeakPasswordBanner } from '../components/WeakPasswordBanner';
import { HamiNewsBar } from '../components/representative/HamiNewsBar';
import { HamiWelcome } from '../components/representative/HamiWelcome';
import { HamiSettingsDialog } from '../components/representative/HamiSettingsDialog';
import { HamiFloatingButton, useHamiFabAllowed } from '../components/representative/HamiFloatingButton';
import { HamiPanelBody, HamiPanelTitle } from '../components/representative/HamiSidePanel';
import { formatModelId } from '../components/ModelSelector';
import { ScheduleCreateDialog } from '../components/settings/ScheduleCreateDialog';
import { useEdgeSwipe } from '../hooks/useEdgeSwipe';
import { useMessageTree } from '../hooks/useMessageTree';
import { getBaseUuid } from '../utils/messageTree';
import { useTaskChecklistSnapshots } from '../hooks/useTaskChecklist';
import { findSupersededTaskCards, taskCardSlotsFromHistory } from '../utils/taskChecklist';
import { conversationHasBranches, conversationOnOldBranch } from '../utils/windowedHistory';
import { readHideIntermediateSteps, writeHideIntermediateSteps } from '../utils/intermediateSteps';


// The CLI screen mirror is an xterm — fetched only while the mirror is actually active
// (CLI engine + preference ON), so SDK-mode chats never download the terminal emulator.
const CliPtyMirrorPanel = lazyChunk('overlay:cli-pty-mirror', () =>
  import('../components/terminal/CliPtyMirror').then((m) => ({ default: m.MirrorPanel })),
);

/**
 * Send-moment execution context for a chain item, mirroring sendMessage's
 * provider branch: a codex session rides the codex-native axes (sandbox ×
 * approval policy + codex model/effort/service tier) and NOTHING from the Claude
 * vocabulary; a claude session keeps the pre-existing three fields. Without
 * this branch a codex chain turn reached the server with no policy axes, so
 * every drained turn fell back to the engine's pinned 'untrusted' default and
 * approval prompts reappeared mid-chain regardless of the UI setting.
 */
/** BS-46: an engine's display name — proper nouns, the same in every language. */
function providerDisplayName(provider: EngineProvider): string {
  return provider === 'codex' ? 'Codex' : 'Claude';
}

function buildChainExecutionContext() {
  const chat = useChatStore.getState();
  // RU-03.2.1 v2 #5: an unborn conversation's item carries the picked engine, as
  // sendMessage's first send does — without it the server ran the item on the
  // default engine. A born conversation's record decides, so it is omitted then.
  const birth = useMessageStore.getState().messages.length === 0 ? { provider: chat.currentSessionProvider } : {};
  // BS-47: a pinned project's settings, as for a direct send.
  if (chat.runSettingsPinned) {
    const run = pinnedRunSettings(chat.currentSessionProvider, chat.projectSettings, usePreferencesStore.getState().preferences);
    return { ...run, ...(chat.currentSessionProvider === 'codex' ? pinnedCodexDefaultPicks(run) : {}), ...birth };
  }
  if (chat.currentSessionProvider === 'codex') {
    return {
      ...birth,
      ...(chat.selectedCodexModel ? { model: chat.selectedCodexModel } : {}),
      // RU-08 v2 verify48 신규-A: an axis set back to Default says so, as a send does.
      ...codexDefaultPicks(chat),
      ...(chat.selectedCodexEffort ? { codexEffort: chat.selectedCodexEffort } : {}),
      ...(chat.selectedCodexServiceTier ? { codexServiceTier: chat.selectedCodexServiceTier } : {}),
      codexSandboxPolicy: chat.codexSandboxPolicy,
      codexApprovalPolicy: chat.codexApprovalPolicy,
    };
  }
  return {
    ...birth,
    permissionMode: chat.permissionMode,
    model: chat.selectedModel || (chat.projectSettings?.modelOverride ?? usePreferencesStore.getState().preferences.defaultModel ?? ''),
    // Explicit-pick markers for the session record (SessionIndexEntry.claudeModel/
    // claudeEffort) — a chained turn is often the only send carrying a mid-stream pick.
    ...(chat.selectedModel && chat.modelTouched ? { modelExplicit: true } : {}),
    effort: effectiveClaudeEffort(chat),
    ...(chat.selectedEffort && chat.effortTouched ? { effortExplicit: true } : {}),
    // RU-01.2.1 v2 #58: an axis set back to Default clears the recorded pick, as a send does.
    ...claudeDefaultPicks(chat).model,
    ...claudeDefaultPicks(chat).effort,
  };
}

/**
 * Whether the CURRENT session's engine can take a mid-turn steered message:
 * Codex (turn/steer RPC) and the Claude SDK engine (persistent prompt queue)
 * can; the Claude CLI engine (PTY — no side channel) cannot. Server-side
 * feature-detect is the authority; this only decides the send-button shape,
 * and a miss falls back through steer:unavailable → chain. A script runner's
 * turn is steered like any other (Story 59.2 — the run stops after that step).
 */
function sessionSupportsSteering(): boolean {
  const chat = useChatStore.getState();
  if (chat.currentSessionProvider === 'codex') return true;
  const prefs = usePreferencesStore.getState().preferences;
  return resolveEngineMode(chat.projectSettings?.engineModeOverride, prefs.engineMode) !== 'cli';
}

/**
 * The chain's queued work — what the server's cap counts. Failed items moved to the
 * disk record are only on display here, so every cap check (the page's pre-check, the
 * input's gate and its full hint) counts without them (SR-B #11, RU-03.2.1 v2 #13).
 */
function pendingChainLength(items: readonly PromptChainItem[]): number {
  return items.filter((i) => i.status !== 'failed').length;
}

/**
 * The chain has work the drain is about to run: it is not stopped on a failure and it
 * holds a waiting or sending item — or this tab has queued an add the list has not shown
 * back yet. A message sent then goes behind that work, so prompts run in the order they
 * were sent (RU-03.2.1 v2 #47). A stopped chain waits for a person, not for a new message:
 * a send then goes out at once (RU-01.2.1 v2 #53, owner answer Q48 ⓑ).
 */
function chainAboutToDrain(
  items: readonly PromptChainItem[],
  halt: PromptChainHalt | null,
  unconfirmedAdds: number,
): boolean {
  if (halt) return false;
  return unconfirmedAdds > 0 || items.some((i) => i.status === 'pending' || i.status === 'sending');
}

/**
 * A conversation address names an engine UUID — an unborn conversation's too (the new-
 * conversation buttons mint it). Any other id (a typed `/session/new`, an old bookmark) is
 * not a conversation: opening it as an unborn one would hand that id to the engine on the
 * first send (RU-03.2.1 v2 verify10 #20). It goes back to the session list, with a word.
 */
export function ChatPage() {
  const { t } = useTranslation('chat');
  const { projectSlug, sessionId } = useParams<{ projectSlug: string; sessionId: string }>();
  const malformed = !!projectSlug && !!sessionId && !isUuid(sessionId);
  useEffect(() => {
    if (malformed) toast.info(t('invalidSessionAddress'), { id: 'chat-invalid-session-address' });
  }, [malformed, t]);
  if (malformed) return <Navigate to={`/project/${projectSlug}/sessions`} replace />;
  return <ChatConversation />;
}

function ChatConversation() {
  const { t } = useTranslation('chat');
  const { projectSlug, sessionId } = useParams<{
    projectSlug: string;
    sessionId: string;
  }>();
  const navigate = useNavigate();

  const {
    messages,
    isLoading: storeLoading,
    currentProjectSlug: storeProjectSlug,
    currentSessionId: storeSessionId,
    error,
    historyProgress,
    clearMessages,
    windowStart: historyWindowStart,
    prefixSummary,
    isLoadingPrefix,
    requestEarlierMessages,
  } = useMessageStore(useShallow((s) => ({
    messages: s.messages,
    isLoading: s.isLoading,
    currentProjectSlug: s.currentProjectSlug,
    currentSessionId: s.currentSessionId,
    error: s.error,
    historyProgress: s.historyProgress,
    clearMessages: s.clearMessages,
    windowStart: s.windowStart,
    prefixSummary: s.prefixSummary,
    isLoadingPrefix: s.isLoadingPrefix,
    requestEarlierMessages: s.requestEarlierMessages,
  })));

  // Treat as loading when the store hasn't caught up with the new route params yet.
  // useEffect sets isLoading=true after render, so the first frame would flash
  // the EmptyState (new-session icon) before the skeleton appears.
  // Guard with !!sessionId so initial null store state doesn't mismatch undefined params.
  const isSessionMismatch = !!sessionId && (storeSessionId !== sessionId || storeProjectSlug !== projectSlug);
  const isLoading = storeLoading || isSessionMismatch;

  // Story 57.4: selector subscription — a whole-store subscription re-rendered this page
  // (and the whole history list under it) on every streaming chunk. The chunk array
  // itself is read by the streaming area and the pending-tools bar directly.
  const { isStreaming, compactionPhase, streamingSessionId, sendMessage, abortStreaming: _abortStreaming, abortResponse, permissionMode, setPermissionMode, selectedModel, setSelectedModel, resetSelectedModel, setSelectedEffort, resetSelectedEffort, resetPermissionMode, activeModel, contextUsage, resetContextUsage, clearStreamingSegments, rewindFiles, isRewinding, lastDryRunResult, setIsRewinding, clearLastDryRunResult, isSummarizing, summarizingMessageUuid, setSummarizing, editingMessageUuid, editingIsSummary, isBranchViewerMode, enterBranchViewer, exitBranchViewer } = useChatStore(useShallow((s) => ({
    isStreaming: s.isStreaming,
    compactionPhase: s.compactionPhase,
    streamingSessionId: s.streamingSessionId,
    sendMessage: s.sendMessage,
    abortStreaming: s.abortStreaming,
    abortResponse: s.abortResponse,
    permissionMode: s.permissionMode,
    setPermissionMode: s.setPermissionMode,
    selectedModel: s.selectedModel,
    setSelectedModel: s.setSelectedModel,
    resetSelectedModel: s.resetSelectedModel,
    setSelectedEffort: s.setSelectedEffort,
    resetSelectedEffort: s.resetSelectedEffort,
    resetPermissionMode: s.resetPermissionMode,
    activeModel: s.activeModel,
    contextUsage: s.contextUsage,
    resetContextUsage: s.resetContextUsage,
    clearStreamingSegments: s.clearStreamingSegments,
    rewindFiles: s.rewindFiles,
    isRewinding: s.isRewinding,
    lastDryRunResult: s.lastDryRunResult,
    setIsRewinding: s.setIsRewinding,
    clearLastDryRunResult: s.clearLastDryRunResult,
    isSummarizing: s.isSummarizing,
    summarizingMessageUuid: s.summarizingMessageUuid,
    setSummarizing: s.setSummarizing,
    editingMessageUuid: s.editingMessageUuid,
    editingIsSummary: s.editingIsSummary,
    isBranchViewerMode: s.isBranchViewerMode,
    enterBranchViewer: s.enterBranchViewer,
    exitBranchViewer: s.exitBranchViewer,
  })));
  const hasStreamingSegments = useChatStore((s) => s.streamingSegments.length > 0);
  const { projects, fetchProjects, hasListed: projectListRead, error: projectListError } = useProjectStore();
  const { sessions, renameSession, fetchSessions } = useSessionStore();
  // The session name, the runner banner and the input lock all read the
  // project's session list — which only the side panel used to load, so a
  // phone opening a session directly (no panel) showed none of them. Load it
  // here when this project's list is not in the store yet.
  useEffect(() => {
    if (!projectSlug) return;
    const store = useSessionStore.getState();
    if (store.currentProjectSlug !== projectSlug || store.sessions.length === 0) {
      void fetchSessions(projectSlug, { limit: 20, skipIfFresh: true });
    }
  }, [projectSlug, fetchSessions]);
  // Get session name from sessionStore (populated when coming from session list)
  const sessionName = useMemo(() => {
    return sessions.find((s) => s.sessionId === sessionId)?.name;
  }, [sessions, sessionId]);
  // Story 53.3: this session's runner ownership. Ownership locks nothing a person
  // types (ISSUE-161 — their turns and the runner's take turns); it drives the
  // banner and keeps edit-into-a-branch closed (the server refuses it too).
  // Once this conversation's join has answered, its answer (and the ownership
  // changes after it) decides; the list's value only bridges the time before —
  // the list holds only the newest sessions, and a runner conversation pushed out
  // of it read as unowned (RU-03.2.1 v2 verify23 #29, replacing 53.3 SM Decision 2).
  const viewedRunnerOwner = useSessionStore((s) => s.viewedRunnerOwner);
  const runnerOwner = useMemo(() => {
    if (viewedRunnerOwner && viewedRunnerOwner.sessionId === sessionId) return viewedRunnerOwner.owner ?? undefined;
    return sessions.find((s) => s.sessionId === sessionId)?.runnerOwner;
  }, [sessions, sessionId, viewedRunnerOwner]);

  // Handle session rename
  const handleRenameSession = useCallback((name: string | null) => {
    if (projectSlug && sessionId) {
      renameSession(projectSlug, sessionId, name);
    }
  }, [projectSlug, sessionId, renameSession]);

  // Handle session export (all branches → Markdown download)
  const [isExporting, setIsExporting] = useState(false);
  const handleExport = useCallback(async () => {
    if (!projectSlug || !sessionId || isExporting) return;
    setIsExporting(true);
    try {
      await sessionsApi.exportSession(projectSlug, sessionId, sessionName || undefined);
      toast.success(t('session.exportSuccess'));
    } catch {
      toast.error(t('session.exportError'));
    } finally {
      setIsExporting(false);
    }
  }, [projectSlug, sessionId, sessionName, isExporting, t]);

  // ISSUE-192: apply MCP / harness changes to this conversation's running engine. Reload attaches
  // newly configured MCP servers without a restart; restart closes the engine (after the turn when
  // busy) so the next message continues on a new one. The server's answer becomes one toast.
  const handleReloadMcp = useCallback(async () => {
    if (!projectSlug || !sessionId) return;
    try {
      const r = await sessionsApi.reloadMcp(projectSlug, sessionId);
      if (r.outcome !== 'reloaded') {
        toast.info(t(r.outcome === 'per-turn' ? 'engineControl.mcpPerTurn' : 'engineControl.noEngine'));
        return;
      }
      const failed = Object.keys(r.errors);
      const parts = [
        r.added.length > 0 ? t('engineControl.mcpAdded', { names: r.added.join(', ') }) : t('engineControl.mcpNothingNew'),
        ...(r.reconnected.length > 0 ? [t('engineControl.mcpReconnected', { names: r.reconnected.join(', ') })] : []),
        ...(r.removed.length > 0 ? [t('engineControl.mcpRemoved', { names: r.removed.join(', ') })] : []),
        ...(failed.length > 0 ? [t('engineControl.mcpFailed', { names: failed.join(', ') })] : []),
      ];
      (failed.length > 0 ? toast.warning : toast.success)(parts.join(' · '));
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t('engineControl.requestFailed'));
    }
  }, [projectSlug, sessionId, t]);
  const handleRestartEngine = useCallback(async () => {
    if (!projectSlug || !sessionId) return;
    try {
      const r = await sessionsApi.restartEngine(projectSlug, sessionId);
      if (r.outcome === 'no-engine') toast.info(t('engineControl.noEngine'));
      else toast.success(t(r.outcome === 'closed' ? 'engineControl.restartClosed' : 'engineControl.restartScheduled'));
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t('engineControl.requestFailed'));
    }
  }, [projectSlug, sessionId, t]);

  // BS-21: session-scoped schedule entry — the page owns the dialog's open
  // state (same idiom as the fork dialog) and injects the current route as the
  // dialog's starting point. Success feedback is a toast: unlike the settings
  // panel there is no schedule list on this screen to refetch.
  const [isScheduleDialogOpen, setIsScheduleDialogOpen] = useState(false);
  const handleSchedulePrompt = useCallback(() => setIsScheduleDialogOpen(true), []);
  const handleScheduleCreated = useCallback(() => {
    toast.success(t('schedule.createSuccess'));
  }, [t]);

  // Get working directory and isBmadProject from project
  const currentProject = useMemo(() => {
    return projects.find((p) => p.projectSlug === projectSlug);
  }, [projects, projectSlug]);

  const workingDirectory = currentProject?.originalPath || '';
  const isBmadProject = currentProject?.isBmadProject ?? false;

  // Story 60.1: in the representative's residence the header offers its note,
  // opened in the shared file editor (which keeps its unsaved-edit confirmation).
  const isRepresentativeResidence = currentProject?.isRepresentativeResidence === true;
  // Before the project list is known this conversation may still be the residence's —
  // "not known yet" is not "not the residence" (RU-03.2.2 v2 verify30 #30).
  const projectListKnown = useProjectStore(selectProjectListKnown);
  const residenceUnknown = !currentProject && !projectListKnown;
  // RU-03.2.1 v2 verify51 #49: the list has three states — read, being read, failed. The `@`
  // list above counts a failure as known (waiting brings no pick); this page does not: a
  // failed read decides neither "not the residence" nor "no working directory". Until the
  // list is read the screen does not take the conversation's kind for granted, and while
  // the read failed it says so with a retry — the input holds no send for a wait that
  // will not end.
  const projectListFailed = !currentProject && projectListError !== null;
  const residenceUndecided = !currentProject && (projectListFailed || !(projectListRead || projects.length > 0));
  const handleOpenNote = useCallback(() => {
    if (projectSlug) useFileStore.getState().requestFileNavigation(projectSlug, 'NOTE.md');
  }, [projectSlug]);
  const openNote = isRepresentativeResidence ? handleOpenNote : undefined;
  // BS-45: the residence's conversations show as the assistant, under its name.
  const assistantNameValue = useRepresentativeName();
  const assistantName = isRepresentativeResidence ? assistantNameValue : undefined;

  // BS-47: the representative's conversations send the residence's settings (Hami
  // settings) — never this conversation's picks; its input bar has no pickers.
  useEffect(() => {
    useChatStore.getState().setRunSettingsPinned(isRepresentativeResidence);
    return () => useChatStore.getState().setRunSettingsPinned(false);
  }, [isRepresentativeResidence]);

  // BS-47: with the assistant turned off, its screens are closed — back to the project list.
  const assistantEnabled = usePreferencesStore((s) => resolveAssistantEnabled(s.preferences));
  useEffect(() => {
    if (isRepresentativeResidence && !assistantEnabled) navigate('/', { replace: true });
  }, [isRepresentativeResidence, assistantEnabled, navigate]);

  // BS-46: the engine fallback handled this conversation's failed turn. Moved →
  // follow the message to the conversation that now answers it; not moved → say why.
  useEffect(() => {
    if (!projectSlug || !sessionId) return;
    const socket = getSocket();
    const onFallback = (event: EngineFallbackEvent) => {
      if (event.sessionId !== sessionId) return;
      const names = { from: providerDisplayName(event.fromProvider), to: providerDisplayName(event.toProvider) };
      if (event.outcome === 'moved' && event.toSessionId) {
        toast.info(t(`engineFallback.moved.${event.reason}`, names));
        navigate(`/project/${projectSlug}/session/${encodeURIComponent(event.toSessionId)}`);
      } else if (event.skipReason) {
        toast.warning(t(`engineFallback.skipped.${event.skipReason}`, names));
      }
    };
    socket.on('session:engine-fallback', onFallback);
    return () => { socket.off('session:engine-fallback', onFallback); };
  }, [projectSlug, sessionId, navigate, t]);

  // RU-03.2.1 v2 #36: the notice above reaches only screens already in the
  // conversation's room. A screen this tab brought here with its own send (Hami
  // card / tab, dashboard start) can arrive after it went out; the server records
  // the move on the conversation BEFORE telling anyone. Follow it from the record
  // — once, and only for that send's screen (a later visit keeps seeing just the
  // "moved · open" line, E7).
  // RU-03.2.1 v2 verify29 #38: the join's history settles loading even when the join
  // hands over a turn that is still running or just ended and not yet re-read — that
  // history can predate the move record. Only the history the turn end settles carries it
  // (the turn-end re-read reads the record), so the decision waits while this
  // conversation's turn is open; a move recorded later reaches this screen, now in
  // the room, as the notice above. The screen claims the mark on arrival and holds
  // it only while it shows this conversation: leaving (another conversation, a
  // follow by the notice, closing) drops it, so coming back never moves again.
  const startedSendRef = useRef<{ sessionId: string; held: boolean } | null>(null);
  // Story 66.4: whether this tab made the open conversation's id (an empty conversation).
  const createdSessionRef = useRef<{ sessionId: string; created: boolean } | null>(null);
  const turnOpenHere = useChatStore((s) => !!sessionId && s.isStreaming
    && (s.streamingSessionId === sessionId || s.rekeyedSessionId === sessionId));
  useEffect(() => {
    if (!projectSlug || !sessionId) return;
    // Kept across StrictMode's effect re-run (same instance, same conversation).
    if (startedSendRef.current?.sessionId !== sessionId) {
      startedSendRef.current = { sessionId, held: consumeStartedSend(sessionId) };
    }
    if (!startedSendRef.current.held) return;
    if (storeSessionId !== sessionId || storeLoading || error || turnOpenHere) return;
    startedSendRef.current.held = false;
    const handoff = [...useMessageStore.getState().messages].reverse()
      .find((m) => m.type === 'system' && m.subtype === 'engine-notice' && m.notice?.kind === 'engine_handoff')?.notice;
    if (handoff?.kind !== 'engine_handoff') return;
    const names = { from: providerDisplayName(handoff.fromProvider), to: providerDisplayName(handoff.toProvider) };
    toast.info(t(`engineFallback.moved.${handoff.reason}`, names));
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(handoff.toSessionId)}`);
  }, [projectSlug, sessionId, storeSessionId, storeLoading, error, turnOpenHere, navigate, t]);

  // Fetch projects if not loaded (for direct URL navigation)
  useEffect(() => {
    if (projects.length === 0) {
      fetchProjects();
    }
  }, [projects.length, fetchProjects]);

  // Fetch project settings for override application (Story 10.3)
  // Story 44.2: the provider seed needs to know when this fetch SETTLED — but the
  // store value cannot tell "failed" from "still loading" (both are null), so the
  // effect tracks settlement in local state explicitly (failure counts as settled).
  // RU-03.2.1 v2 #44: settled for THIS project — the state names the project whose read
  // settled, so the render that switches projects already reads "not settled".
  const setProjectSettings = useChatStore((s) => s.setProjectSettings);
  const [projectSettingsSettledFor, setProjectSettingsSettledFor] = useState<string | null>(null);
  const projectSettingsSettled = projectSettingsSettledFor === (projectSlug ?? '');
  useEffect(() => {
    if (!projectSlug) {
      setProjectSettings(null, null);
      setProjectSettingsSettledFor('');
      return;
    }

    setProjectSettingsSettledFor(null);
    // Another project's values are not this one's: until this read settles there are
    // none (the same project's stay — the read only refreshes them).
    if (useChatStore.getState().projectSettingsSlug !== projectSlug) setProjectSettings(null, projectSlug);
    let cancelled = false;
    // The conversation-switch reset resolved the mode and model before this fetch
    // settled (no project settings, or another project's), so the project defaults
    // would never apply without this re-resolve. Only an axis still on its default
    // chain is re-resolved — a remembered mode / recorded model from the join
    // answer, or a pick made meanwhile, wins over a late settings arrival.
    const settle = (settings: ProjectSettingsApiResponse | null) => {
      setProjectSettings(settings, projectSlug);
      setProjectSettingsSettledFor(projectSlug);
      const chat = useChatStore.getState();
      if (!chat.permissionTouched) chat.resetPermissionMode('project-settings-loaded');
      if (!chat.modelTouched) chat.resetSelectedModel();
    };
    projectsApi.getSettings(projectSlug)
      .then((settings) => { if (!cancelled) settle(settings); })
      .catch(() => { if (!cancelled) settle(null); });

    return () => { cancelled = true; };
  }, [projectSlug, setProjectSettings]);

  // BS-47: Hami settings changed (another device's save arrives as a broadcast; this
  // device's save calls refreshProjectSettings) — the next send carries the new values.
  // Every conversation screen follows the broadcast, not only the residence's: a Claude
  // send without a pick carries the project's model / effort override (SR-D v2 #10).
  const refreshProjectSettings = useCallback(() => {
    if (!projectSlug) return;
    projectsApi.getSettings(projectSlug)
      .then((settings) => {
        // A reply that lands after the screen moved to another project is not its settings.
        if (useChatStore.getState().projectSettingsSlug === projectSlug) setProjectSettings(settings, projectSlug);
      })
      .catch(() => {});
  }, [projectSlug, setProjectSettings]);
  useEffect(() => {
    if (!projectSlug) return;
    const socket = getSocket();
    const onChanged = (data: { projectSlug: string; settings: ProjectSettingsApiResponse }) => {
      if (data.projectSlug === projectSlug) setProjectSettings(data.settings, projectSlug);
    };
    socket.on('project:settings-changed', onChanged);
    return () => { socket.off('project:settings-changed', onChanged); };
  }, [projectSlug, setProjectSettings]);

  // Initialize streaming event handlers
  useStreaming();

  // Fetch slash commands for autocomplete (Story 5.1)
  const { commands, starCommands, refresh: refreshCommands } = useSlashCommands(projectSlug);

  // Fetch snippets for autocomplete (ISSUE-54)
  const { snippets, refresh: refreshSnippets } = useSnippets(workingDirectory || undefined);

  // Command favorites (Story 9.4/9.5)
  const { favoriteCommands, addFavorite, removeFavorite, reorderFavorites, isFavorite } = useFavoriteCommands();

  // Toggle favorite command handler (Story 9.5, BS-1)
  const handleToggleFavorite = useCallback((command: string) => {
    if (isFavorite(command)) {
      const entry = favoriteCommands.find((e) => e.command === command);
      if (entry) removeFavorite(entry);
    } else {
      if (favoriteCommands.length >= 20) {
        toast.warning(t('favorites.maxReached'));
        return;
      }
      // Look up scope from loaded commands
      const cmd = commands.find((c) => c.command === command);
      // Plugin-scope slash commands (Story 28.5) are stored as 'global' favorites —
      // the favorites table only carries project/global, and plugin overrides are
      // user-installed bundles which conceptually live alongside global commands.
      const favScope = cmd?.scope === 'plugin' ? 'global' : cmd?.scope;
      addFavorite(command, favScope);
    }
  }, [isFavorite, addFavorite, removeFavorite, favoriteCommands, commands, t]);

  // Active agent detection (Story 8.5)
  // Story 57.3: agent commands before the history window come from the prefix summary.
  const { activeAgent } = useActiveAgent(messages, commands, prefixSummary?.agentCommands ?? null);

  // Star favorites per agent (Story 9.11)
  const activeAgentId = useMemo(() => {
    if (!activeAgent) return null;
    return getAgentId(activeAgent.command);
  }, [activeAgent]);

  // Current agent's star commands (Story 9.9)
  const activeAgentStarCommands = useMemo(() => {
    if (!activeAgentId) return undefined;
    return starCommands[activeAgentId] ?? [];
  }, [activeAgentId, starCommands]);

  const { starFavorites, addStarFavorite, removeStarFavorite, reorderStarFavorites, isStarFavorite } = useStarFavorites(activeAgentId);

  const handleToggleStarFavorite = useCallback((command: string) => {
    if (!activeAgent) return;
    if (isStarFavorite(command)) {
      removeStarFavorite(command);
    } else {
      if (starFavorites.length >= 10) {
        toast.warning(t('starFavorites.maxReached'));
        return;
      }
      addStarFavorite(command);
    }
  }, [activeAgent, isStarFavorite, addStarFavorite, removeStarFavorite, starFavorites.length]);

  // Remove star favorite (Story 9.12)
  const handleRemoveStarFavorite = useCallback((command: string) => {
    if (!activeAgent) return;
    removeStarFavorite(command);
  }, [activeAgent, removeStarFavorite]);

  const [agentListOpenTrigger, setAgentListOpenTrigger] = useState(0);
  const handleAgentIndicatorClick = useCallback(() => {
    setAgentListOpenTrigger((prev) => prev + 1);
  }, []);

  // Imperative ref for MessageArea scroll functions (used by ScrollProvider)
  const messageAreaRef = useRef<MessageAreaHandle>(null);
  const scrollContextValue = useMemo<ScrollContextValue>(() => ({
    scrollToElement: (...args) => messageAreaRef.current?.scrollToElement(...args) ?? Promise.resolve(null),
    scrollToBottom: (...args) => messageAreaRef.current?.scrollToBottom(...args),
    adjustScrollBy: (dy) => messageAreaRef.current?.adjustScrollBy(dy),
  }), []);

  // Chain mode toggle — when ON, sending during streaming queues to server chain
  const [chainModeState, setChainMode] = useState(false);
  // BS-47: no prompt chain on the Hami screen (its input bar has no chain button).
  const chainMode = chainModeState && !isRepresentativeResidence;

  // Each outstanding steer keeps its own original text until its correlated
  // delivery or failure arrives. Replies may arrive after another steer is sent.
  const pendingSteersRef = useRef(new Map<string, string>());

  // Chain adds this tab emitted that the conversation's chain list has not shown back
  // yet — the server reads settings before it queues, so two refusals of steers landing
  // together could otherwise let the second send overtake the first's add (RU-03.2.1 v2
  // #47). Each add is released by its own answer: the server answers after the room's
  // list that holds the item (or after refusing it), so that list is already in the
  // chain store then. Any chain:update before it may have been built before the add
  // reached the server, and releasing on it reopened the gap (verify48). An answer lost
  // to a disconnect rejects and releases too. The count is the conversation's: an answer
  // for one left behind never touches the next one's.
  const unconfirmedChainAddsRef = useRef({ count: 0 });
  const emitChainAdd = useCallback((payload: Parameters<ClientToServerEvents['chain:add']>[0]) => {
    const socket = getSocket();
    if (!socket) return;
    const adds = unconfirmedChainAddsRef.current;
    adds.count += 1;
    const release = () => { adds.count -= 1; };
    socket.emitWithAck('chain:add', payload).then(release, release);
  }, []);
  useEffect(() => {
    unconfirmedChainAddsRef.current = { count: 0 };
  }, [sessionId]);

  // Ctrl-hold temporary chain mode — activate while Ctrl is held, revert on release
  const ctrlChainRef = useRef(false);
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Control' && !ctrlChainRef.current && !chainMode) {
        ctrlChainRef.current = true;
        setChainMode(true);
      }
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Control' && ctrlChainRef.current) {
        ctrlChainRef.current = false;
        setChainMode(false);
      }
    };
    // Also deactivate when window loses focus (e.g., Ctrl+Tab)
    const handleBlur = () => {
      if (ctrlChainRef.current) {
        ctrlChainRef.current = false;
        setChainMode(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, [chainMode]);

  // ── Story 44.2: provider-seed settle gate for sends ──
  // The URL-param / pending-agent auto-send fires from a 100ms timeout that
  // races the seed's async inputs (prefs + project settings + engine status
  // fetches). The board's bare execution follows the default-provider chain
  // SOLELY through this gate (SM Decision 3 — no board wiring): when the seed
  // has not settled yet, the dispatch is stashed and replayed right after the
  // seed decision becomes final. seedSettledKey marks WHICH session's seed is
  // final; the ref mirrors it for reads inside stale timeout closures.
  // RU-03.2.1 v2 #11·#12: every send waits the same way — a person's first send
  // too (it went out on the reset engine, Claude, before the seed decided), and
  // for the working directory (the project list may arrive late; a send without
  // it was dropped, its text already gone from the input).
  const [seedSettledKey, setSeedSettledKey] = useState<string | null>(null);
  const providerSeedSettled = !!sessionId && seedSettledKey === sessionId;
  // Mirrored at render, like the working directory below: the input's held submit
  // (verify16 #23) goes out from a child effect, which runs before this page's effects.
  const providerSeedSettledRef = useRef(false);
  providerSeedSettledRef.current = providerSeedSettled;
  const workingDirectoryRef = useRef(workingDirectory);
  workingDirectoryRef.current = workingDirectory;
  // RU-03.2.1 v2 #44: a pinned conversation (Hami) sends the project's settings — before
  // this project's read settled they are not known yet (the store has none, or the
  // defaults stand in), so its sends wait for it like an unborn one waits for its engine.
  const pinnedSettingsKnown = !isRepresentativeResidence || projectSettingsSettled;
  const pinnedSettingsKnownRef = useRef(pinnedSettingsKnown);
  pinnedSettingsKnownRef.current = pinnedSettingsKnown;
  /** Sends held until readyToSend — replayed in order once it holds. */
  const pendingSendsRef = useRef<Array<() => void>>([]);
  /** readyToSend as render state — the input holds a person's submit until it is true
   *  (RU-03.2.1 v2 verify16 #23); only the page's own auto-sends wait in pendingSendsRef. */
  const sendReady = !!workingDirectory && (providerSeedSettled || messages.length > 0) && pinnedSettingsKnown;
  /** The send's working directory is known, an unborn conversation's engine is decided,
   *  and a pinned conversation's settings are known. */
  const readyToSend = useCallback(() =>
    !!workingDirectoryRef.current
      && (providerSeedSettledRef.current || useMessageStore.getState().messages.length > 0)
      && pinnedSettingsKnownRef.current,
  []);

  // Internal send — sends directly to server (non-chain-mode sends).
  const internalSend = useCallback(
    (content: string, attachments?: Attachment[]) => {
      const currentMessages = useMessageStore.getState().messages;
      sendMessage(content, {
        workingDirectory: workingDirectory!,
        sessionId,
        resume: currentMessages.length > 0,
        attachments,
      });
    },
    [sendMessage, workingDirectory, sessionId]
  );

  // RU-03.2.1 v2 verify16 #24: a send that goes out brings the view back to the bottom
  // and follows it again — the sender's message and its answer appear in front of them,
  // wherever they had scrolled (a held send does this when it actually goes out).
  const followSentMessage = useCallback(() => {
    messageAreaRef.current?.scrollToBottom({ smooth: false });
  }, []);

  // Handle message send. Returns false when the send was dropped (nothing will go out),
  // true when it went out or is held to go out once ready.
  const handleSendMessage = useCallback(
    (content: string, attachments?: Attachment[]): boolean => {
      if (!sessionId) {
        debugLogger.error('Cannot send message: sessionId not found');
        return false;
      }
      if (!readyToSend()) {
        pendingSendsRef.current.push(() => handleSendMessageRef.current(content, attachments));
        return true;
      }

      // Send to the server's chain buffer; the server handles the drain.
      const queueToChain = (): boolean => {
        // SR-B #11: the server's cap counts PENDING work only (failed items
        // moved to the disk record are out of its memory list), while the
        // broadcast list here carries those failures for display — counting
        // them made this pre-check refuse adds the server would accept,
        // silently (the "chain full" hint only renders mid-stream).
        if (pendingChainLength(useChainStore.getState().chainItems) >= resolveChainMaxItems(usePreferencesStore.getState().preferences)) {
          return false;
        }
        emitChainAdd({
          sessionId,
          content,
          workingDirectory: workingDirectory!,
          ...buildChainExecutionContext(),
          // RU-03.2.1 v2 #1: the item's turn sends them, as a direct send does —
          // the input box has already let go of them.
          ...(attachments?.length
            ? { images: attachments.map((a) => ({ mimeType: a.mimeType, data: a.data, name: a.name })) }
            : {}),
        });
        followSentMessage();
        return true;
      };

      // Chain mode: queue it.
      if (chainMode) return queueToChain();

      // Mid-turn steering: a non-chain send while a turn is RUNNING is injected
      // into that turn (the engine folds it in at its next generation boundary)
      // instead of being rejected by the server's turn-in-progress guard.
      // Attachments can't ride the steer channel — the input gate keeps the
      // send locked in that case, so this branch is text-only by construction.
      if (useChatStore.getState().isStreaming && !attachments?.length && sessionSupportsSteering()) {
        // Story BS-32: this tab's own id — how it recognizes its steer in a later
        // steer:dropped (and restores the text into its input; other viewers don't).
        const steerId = generateUUID();
        pendingSteersRef.current.set(steerId, content);
        useChatStore.getState().registerOwnSteer(steerId);
        getSocket()?.emit('chat:steer', { sessionId, content, steerId });
        followSentMessage();
        return true;
      }

      // RU-03.2.1 v2 #47: chain items are waiting for the drain (the gap between a turn's
      // end and the next item, or a refused steer's add not shown back yet) — a direct
      // send would start its turn first and push them back. It goes behind them instead.
      const chain = useChainStore.getState();
      if (chainAboutToDrain(chain.chainItems, chain.halt, unconfirmedChainAddsRef.current.count)) {
        return queueToChain();
      }

      // Non-chain mode: send directly
      internalSend(content, attachments);
      followSentMessage();
      return true;
    },
    [chainMode, internalSend, workingDirectory, sessionId, readyToSend, followSentMessage, emitChainAdd]
  );

  // Handle abort — abortResponse handles fetch+clear internally
  const handleAbort = useCallback(() => {
    if (useChatStore.getState().isStreaming) {
      abortResponse();
    } else if (useChainStore.getState().chainItems.length > 0 && sessionId) {
      // Not streaming but chain is pending (gap between chain items) —
      // emit chain:clear so the server cancels the next scheduled drain.
      getSocket()?.emit('chain:clear', { sessionId });
      useChainStore.getState().clearChainItems();
    }
  }, [abortResponse, sessionId]);

  // Handle BMad agent selection (Story 8.3) - Quick Launch
  const handleAgentSelect = useCallback((agentCommand: string) => {
    const currentMessages = useMessageStore.getState().messages;
    const currentIsStreaming = useChatStore.getState().isStreaming;

    if (currentMessages.length === 0 && !currentIsStreaming) {
      // Empty session: send agent command directly
      handleSendMessage(agentCommand);
    } else {
      // Active session: start new session immediately (no confirmation). Like the
      // new-session button, the running turn (a person's, a chain's or a runner's)
      // goes on in the background — RU-03.2.1 v2 #4: this used to stop it on the
      // server and drop the chain.
      useChainStore.getState().clearChainItems();
      clearMessages();
      clearStreamingSegments();
      resetSelectedModel();
      resetSelectedEffort();
      resetPermissionMode('agent-launch');
      pendingAgentCommandRef.current = agentCommand;
      const newSessionId = createNewSessionId();
      navigate(`/project/${projectSlug}/session/${encodeURIComponent(newSessionId)}`);
    }
  }, [handleSendMessage, clearMessages, clearStreamingSegments, resetSelectedModel, resetSelectedEffort, resetPermissionMode, navigate, projectSlug]);

  // Ref to keep latest handleSendMessage for use in callbacks
  const handleSendMessageRef = useRef(handleSendMessage);
  useEffect(() => { handleSendMessageRef.current = handleSendMessage; }, [handleSendMessage]);

  // Held sends go out once they can (readyToSend). Declared after the ref update
  // above, so a replay calls the handler of this very commit.
  useEffect(() => {
    if (!providerSeedSettled || !workingDirectory || !pinnedSettingsKnown) return;
    const held = pendingSendsRef.current.splice(0);
    for (const send of held) send();
  }, [providerSeedSettled, workingDirectory, pinnedSettingsKnown]);

  // Steer fallback — the server could not inject into a running turn (turn just
  // ended, stopping stream, engine without steer, or an engine-level rejection).
  // Re-route the SAME text through a next-turn path: chain when a turn is still
  // live (so it fires right after), plain send when the session is idle.
  useEffect(() => {
    const socket = getSocket();
    if (!socket || !sessionId) return;
    const handleSteerUnavailable = (data: { sessionId: string; reason: string; steerId?: string }) => {
      if (data.sessionId !== sessionId || !data.steerId) return;
      const content = pendingSteersRef.current.get(data.steerId);
      pendingSteersRef.current.delete(data.steerId);
      if (!content) return;
      // Story 59.2: the steer into a script run's conversation could not be
      // recorded — nothing reached the conversation, so the text goes back to
      // the input box instead of another path (hard constraint 4).
      if (data.reason === 'interjection-unrecorded') {
        useChatStore.getState().restoreInput(content);
        toast.error(t('runnerLock.interjectionUnrecorded'));
        return;
      }
      if (useChatStore.getState().isStreaming && workingDirectory) {
        emitChainAdd({
          sessionId,
          content,
          workingDirectory,
          ...buildChainExecutionContext(),
        });
      } else if (!handleSendMessageRef.current(content)) {
        // The send path refused it (e.g. it would queue behind waiting chain items and
        // the chain is full) — nothing went out, so the text goes back to the input box.
        useChatStore.getState().restoreInput(content);
      }
    };
    const handleSteerDelivered = (data: { sessionId: string; steerId?: string }) => {
      if (data.sessionId === sessionId && data.steerId) pendingSteersRef.current.delete(data.steerId);
    };
    socket.on('steer:unavailable', handleSteerUnavailable);
    socket.on('user:steered', handleSteerDelivered);
    return () => {
      socket.off('steer:unavailable', handleSteerUnavailable);
      socket.off('user:steered', handleSteerDelivered);
      pendingSteersRef.current.clear();
    };
  }, [sessionId, workingDirectory, t, emitChainAdd]);

  // Forced viewer disconnect ("disconnect other devices") or the conversation's delete:
  // the server already detached this socket from the session room — leave the view too,
  // or the next reconnect/refresh would silently re-join and defeat the kick.
  useEffect(() => {
    const socket = getSocket();
    if (!socket || !sessionId) return;
    const handleKicked = (data: { sessionId: string }) => {
      if (data.sessionId !== sessionId) return;
      toast.info(t('session.kickedNotice'));
      navigate(`/project/${projectSlug}/sessions`);
    };
    // RU-09.1.2 v2 verify21 신규-A (#47): the conversation was deleted (from another screen or
    // an AI tool) — the server already put this socket out of its room; staying would show a
    // deleted conversation with a live input box.
    const handleDeleted = (data: { sessionId: string }) => {
      if (data.sessionId !== sessionId) return;
      toast.info(t('session.deletedNotice'));
      navigate(`/project/${projectSlug}/sessions`);
    };
    socket.on('session:kicked', handleKicked);
    socket.on('session:deleted', handleDeleted);
    return () => {
      socket.off('session:kicked', handleKicked);
      socket.off('session:deleted', handleDeleted);
    };
  }, [sessionId, projectSlug, navigate, t]);

  // Handle manual compaction (on Codex the engine maps '/compact' to its own
  // compaction request)
  const handleCompact = useCallback(() => {
    if (!workingDirectory || isStreaming || messages.length === 0 || !readyToSend()) return;
    sendMessage('/compact', {
      workingDirectory,
      sessionId,
      resume: true,
    });
  }, [sendMessage, workingDirectory, sessionId, isStreaming, messages.length, readyToSend]);

  // Story 27.1: Messages are now delivered via stream:history on session:join.
  // On mount, set session context and handle auto-send from URL params.
  useEffect(() => {
    if (projectSlug && sessionId) {
      // Bind chainStore to this session so chain:update filters correctly even
      // if messageStore is momentarily cleared during unmount/remount cycles.
      useChainStore.getState().bindSession(sessionId);
      // Set session context so stream:history / stream:complete-messages can match.
      // Show the skeleton (isLoading) until the server's authoritative stream:history arrives,
      // then render the whole transcript in one paint. A local last-seen pre-paint was tried
      // here and reverted: entering a session whose conversation had advanced painted the stale
      // snapshot first and the missing turns visibly popped in a beat later (two-stage render).
      // Story 66.4: an id this tab just made is an empty conversation from the start (SM
      // decision 6) — claimed once, kept across StrictMode's effect re-run.
      if (createdSessionRef.current?.sessionId !== sessionId) {
        createdSessionRef.current = { sessionId, created: takeCreatedSession(sessionId) };
      }
      useMessageStore.getState().openSession(projectSlug, sessionId, createdSessionRef.current.created);
      resetHistoryPrefixRequest();

      // Clear stale segments from previous session
      const chat = useChatStore.getState();
      if (chat.streamingSegments.length > 0 && !chat.isStreaming) {
        clearStreamingSegments();
      }
      // Reset branch viewer on session switch
      if (chat.isBranchViewerMode) {
        exitBranchViewer({ skipEmit: true });
      }
      // Story 57.4: an open edit (and its draft) belongs to the previous session.
      if (chat.editingMessageUuid) {
        chat.setEditingMessageUuid(null);
      }

      // Auto-send pending agent command after navigation (Story 8.3)
      // Use a short delay to allow stream:history to arrive first.
      // Story 44.2: every auto-send dispatch goes through the seed gate —
      // when the provider seed hasn't settled yet, the dispatch is stashed
      // (params captured, URL stripped) and replayed right after settle so the
      // first payload assembly reads the seeded provider, never the reset value.
      // RU-03.2.1 v2 #12: it waits for the working directory as well — its chain
      // prompts need it, and a send without it was dropped.
      const dispatchAfterSeed = (fire: () => void) => {
        if (providerSeedSettledRef.current && workingDirectoryRef.current) {
          fire();
        } else {
          pendingSendsRef.current.push(fire);
        }
      };
      // Cleared on session switch/unmount below: a stale instance's timer firing
      // into the NEXT session would consume (and strip) that session's URL params
      // on dead refs — the params would be lost before the live instance reads them.
      const autoSendTimeoutId = setTimeout(() => {
        if (pendingAgentCommandRef.current) {
          const command = pendingAgentCommandRef.current;
          pendingAgentCommandRef.current = null;
          dispatchAfterSeed(() => handleSendMessageRef.current(command));
        } else {
          // Auto-send agent command from URL search params (Story 12.3)
          const searchParams = new URLSearchParams(window.location.search);
          const agentParam = searchParams.get('agent');
          const taskParam = searchParams.get('task');
          const engineParam = searchParams.get('engine');
          const chainPrompts = searchParams.getAll('chain');
          if ((agentParam || taskParam) && useMessageStore.getState().messages.length === 0) {
            window.history.replaceState(null, '', window.location.pathname);
            dispatchAfterSeed(() => {
              // A deferred dispatch must not fire into a session that turned
              // out to be born — history may have arrived during the wait.
              if (useMessageStore.getState().messages.length !== 0) return;
              if (agentParam) {
                // Legacy: separate agent + task params
                handleSendMessageRef.current(agentParam);
                const wd = workingDirectoryRef.current;
                if (sessionId && wd) {
                  const chainOpts = {
                    workingDirectory: wd,
                    ...buildChainExecutionContext(),
                  };
                  if (taskParam) {
                    getSocket()?.emit('chain:add', { sessionId, content: taskParam, ...chainOpts });
                  }
                  for (const prompt of chainPrompts) {
                    getSocket()?.emit('chain:add', { sessionId, content: prompt, ...chainOpts });
                  }
                }
              } else if (taskParam) {
                // Story 41.5 → 44.2: board execution actions ride ?engine=.
                // BOTH explicit values ('claude' AND 'codex') are honored and
                // mark the selection as touched — explicit specification wins
                // over the seed. Unknown/absent values follow the seed result
                // (previously "unknown ⇒ claude"; the two explicit values keep
                // that contract complete under a configurable default).
                if (engineParam === 'codex' || engineParam === 'claude') {
                  useChatStore.getState().setCurrentSessionProvider(engineParam);
                }
                // Snippet-based: task includes agent activation via multi-prompt resolution
                handleSendMessageRef.current(taskParam);
              }
            });
          }
        }
      }, 100);
      return () => {
        clearTimeout(autoSendTimeoutId);
        // Session switch: a stashed dispatch belongs to the OLD session — drop it.
        pendingSendsRef.current = [];
      };
    }
  }, [projectSlug, sessionId, clearStreamingSegments]);

  // History-delivery watchdog. The transcript arrives ONLY as a server push
  // (stream:history) after session:join — there is no HTTP
  // fallback — so a join or reply lost to a dying connection would leave the
  // skeleton forever. The old fail-safe simply cleared isLoading, which rendered
  // the empty NEW-SESSION view over an existing session (and a send from that
  // view skipped resume).
  //
  // 2026-09-11 rework: a single 5s re-join was not enough — during a connection
  // flap the server can accept the join but suppress the delivery mid-flight
  // (socket observed dead for a moment), and a plain same-socket re-join was
  // deduped into a no-op. Now: re-join every 5s with forceReplay (bypasses the
  // server dedup; delivery is idempotent), surface a retryable 'timeout' error
  // at 10s for user feedback, and KEEP retrying behind the error screen — the
  // view recovers automatically the moment the conversation's history arrives.
  // Re-arms whenever loading restarts (session switch, manual retry).
  //
  // Story 66.4: a long transcript's first read can take longer than 10s. While it
  // moves the server says so (session:history-progress, every 2s it advanced) and
  // each notice restarts both clocks — the error means "10s without a word", and a
  // read that stops (or a server that hangs) still fails exactly as before.
  useEffect(() => {
    const watching = storeLoading || error === 'timeout';
    if (!watching || !sessionId) return;
    const rejoinIntervalId = setInterval(() => {
      const store = useMessageStore.getState();
      if (store.currentSessionId !== sessionId) return;
      if (!store.isLoading && store.error !== 'timeout') return;
      debugLog.chatpage('history watchdog: re-joining session (forced replay)', { sessionId });
      getSocket()?.emit('session:join', sessionId, projectSlug, { forceReplay: true });
    }, 5000);
    let failTimeoutId: ReturnType<typeof setTimeout> | undefined;
    if (storeLoading) {
      failTimeoutId = setTimeout(() => {
        const store = useMessageStore.getState();
        if (store.isLoading && store.currentSessionId === sessionId) {
          debugLog.chatpage('history watchdog: delivery timed out → load-error state (auto-retry continues)', { sessionId });
          store.setLoadError(sessionId, 'timeout');
        }
      }, 10000);
    }
    return () => {
      clearInterval(rejoinIntervalId);
      if (failTimeoutId) clearTimeout(failTimeoutId);
    };
  }, [storeLoading, error, sessionId, projectSlug, historyProgress]);

  // Clean up on component unmount (not on sessionId change):
  // - Clear messages
  // - Detach socket from server-side stream (session:leave)
  // - Clear client-side streaming state (without aborting server-side stream,
  //   which continues in background for reconnection support)
  useEffect(() => {
    return () => {
      debugLog.chatpage('DEDUP ChatPage UNMOUNT cleanup', {
        isStreaming: useChatStore.getState().isStreaming,
        segCount: useChatStore.getState().streamingSegments.length,
        msgCount: useMessageStore.getState().messages.length,
      });
      clearMessages();
      useChainStore.getState().clearChainItems();
      const socket = getSocket();
      // Story 25.9: Cancel in-progress summary on session leave
      if (useChatStore.getState().isSummarizing) {
        socket.emit('session:cancel-summary', { sessionId: sessionIdRef.current || '' });
        useChatStore.getState().setSummarizing(false, null);
      }
      socket.emit('session:leave', sessionIdRef.current || '');
      if (useChatStore.getState().isStreaming) {
        useChatStore.getState().abortStreaming();
      }
    };
  }, [clearMessages]);

  // Clean up previous session's streaming state when sessionId changes
  // (e.g., direct URL change navigation).
  // Uses cleanup function so it runs with the OLD sessionId on re-run.
  // Unmount cleanup is handled by the separate effect above.
  useEffect(() => {
    return () => {
      // Story 41.4: codex-birth REKEY navigation is the SAME live session
      // continuing under its server-minted id (threadId), not a session
      // switch — clearing the streaming state here would blank the running
      // turn and null streamingSessionId, which downstream resets key on.
      const chat = useChatStore.getState();
      if (chat.rekeyedSessionId && chat.isStreaming && chat.streamingSessionId === chat.rekeyedSessionId) {
        return;
      }
      // A mode of the conversation being left: chain mode (and the Ctrl hold's mark) does not
      // follow the screen into another one — its send would go out as a chain add there
      // (RU-03.2.1 v2 verify23 #28). Nor does the runner owner its join reported (#29).
      ctrlChainRef.current = false;
      setChainMode(false);
      useSessionStore.getState().setViewedRunnerOwner(null);
      // Leave the session room on the server so stale stream events stop arriving
      const socket = getSocket();
      // RU-03.2.1 v2 #2: a summary in progress belongs to the session being left —
      // cancel it and release the lock, as unmount does (the server ends it on leave
      // without a result, so the lock stayed on every conversation after).
      if (useChatStore.getState().isSummarizing) {
        socket.emit('session:cancel-summary', { sessionId: sessionId || '' });
        useChatStore.getState().setSummarizing(false, null);
      }
      socket.emit('session:leave', sessionId || '');
      // Clear chain store immediately to avoid stale data during session switch
      useChainStore.getState().clearChainItems();
      // Clear client-side streaming state (don't abort server stream — it continues in background)
      if (useChatStore.getState().isStreaming) {
        debugLog.chatpage('sessionId change cleanup → abortStreaming', { oldSessionId: sessionId });
        useChatStore.getState().abortStreaming();
      }
      // Clear stale result error AFTER abort to prevent late events from re-setting it
      useChatStore.setState({ lastResultError: null });
    };
  }, [sessionId]);

  // Probe for active background stream on session mount
  // Must also handle case where socket connects AFTER this effect runs (fresh page load)
  // Skip if already streaming (e.g., navigated from /new to real sessionId mid-stream)
  useEffect(() => {
    if (!sessionId) return;

    const socket = getSocket();
    let isInitialConnect = true; // Track whether this is first connect or reconnect
    let hasJoined = false; // Prevent duplicate session:join (React Strict Mode / rapid navigation)

    const emitJoin = () => {
      const isStreaming = useChatStore.getState().isStreaming;
      debugLog.chatpage('DEDUP emitJoin', {
        sessionId,
        isStreaming,
        hasJoined,
        segCount: useChatStore.getState().streamingSegments.length,
        msgCount: useMessageStore.getState().messages.length,
      });
      debugLog.chatpage('emitJoin', { sessionId, isStreaming });
      // Prevent duplicate join for the same effect lifecycle. Note: we used
      // to also skip when isStreaming to avoid duplicate buffer replay, but
      // that prevented re-joining the session room after a socket reconnect
      // (mobile sleep/wake, forced server disconnect) and broke cross-device
      // sync. stream:history and stream:buffer-replay handlers are idempotent
      // — setMessages() replaces, buffer-replay rebuilds segments from scratch —
      // so a redundant replay on re-join is harmless.
      if (hasJoined) return;
      hasJoined = true;
      socket.emit('session:join', sessionId, projectSlug);
      // Story 66.4: asked — unknown becomes loading (a shown conversation stays shown).
      useMessageStore.getState().markHistoryLoading(sessionId);
    };

    const handleConnect = () => {
      const chatState = useChatStore.getState();
      debugLog.chatpage('handleConnect', {
        isInitialConnect,
        isStreaming: chatState.isStreaming,
        streamingSessionId: chatState.streamingSessionId,
        sessionId,
        projectSlug,
        socketConnected: socket.connected,
        msgCount: useMessageStore.getState().messages.length,
      });
      // On reconnection, allow re-joining (server needs to know we're back)
      if (!isInitialConnect) {
        hasJoined = false;
      }
      emitJoin();

      // Story 27.1: On reconnection, emitJoin() above re-joins the session room,
      // which triggers stream:history from the server with current buffer data.
      isInitialConnect = false;
    };

    if (socket.connected) {
      handleConnect();
    }
    socket.on('connect', handleConnect);

    return () => {
      socket.off('connect', handleConnect);
    };
  }, [sessionId, projectSlug]);

  // Reset context usage on session change
  useEffect(() => {
    resetContextUsage();
  }, [sessionId, resetContextUsage]);

  // Story 41.4: provider resolution on session switch. Reset to the default
  // ('claude' + codex control defaults), then seed from the session-list cache
  // when it already knows this session is codex. Live join/replay payloads
  // (stream:history / buffer-replay / session:created|resumed) override later —
  // the precedence is payloads > list cache > default (SM decision 6).
  useEffect(() => {
    const chatState = useChatStore.getState();
    // Rekey navigation (codex birth URL swap): the "new" sessionId is the
    // session we are ALREADY streaming — resetting would flip the live codex
    // controls back to claude mid-turn and wipe the user's model/policy
    // selections. Consume the rekey marker and keep the state as-is.
    if (chatState.rekeyedSessionId === sessionId || chatState.streamingSessionId === sessionId) {
      chatState.clearRekeyedSessionId();
      return;
    }
    chatState.resetCodexSessionState();
    // The claude axes start over the same way, whichever screen opened this
    // conversation: the previous conversation's mode and model / effort picks
    // must not carry over. The default chain stands until the join answer
    // restores this conversation's remembered mode / recorded picks, and the
    // project-settings arrival re-resolves whatever is still on the chain.
    chatState.resetSelectedModel();
    chatState.resetSelectedEffort();
    chatState.resetPermissionMode('session-switch');
    const cached = useSessionStore.getState().sessions.find((s) => s.sessionId === sessionId);
    if (cached?.provider === 'codex') {
      chatState.setCurrentSessionProvider('codex');
    } else if (cached) {
      // The index records the discriminator only for codex, so an entry without
      // one is claude — the same rule sessionService.getSessionProvider applies.
      // Resolved but not "touched": the identity lock belongs to codex's
      // explicit marker and to a human click, and the 44.2 seed must still own
      // an unborn session.
      chatState.resolveSessionProvider('claude');
    }
  }, [sessionId]);

  const handleBack = useCallback(() => {
    if (projectSlug) {
      navigate(`/project/${projectSlug}/sessions`);
    }
  }, [navigate, projectSlug]);

  // Unified panel state (Story 19.1, 19.3, 19.4)
  const { activePanel: storedPanel, lastActivePanel: storedLastPanel, openPanel, togglePanel, closePanel,
          panelWidth, setPanelWidth, isDragging, panelSide, togglePanelSide, swipeFrom, applyDefaults: applyPanelDefaults } = usePanelStore();
  // BS-45: the Hami screen has one panel of its own (BS-47: the Hami side panel —
  // past conversations and projects). Whatever asked for another panel (Alt+2–4, a
  // swipe, a panel left open in another project) opens it under the sessions type,
  // and the store follows so the choice sticks.
  // Story 63.5: with the assistant off there is no Hami tab — a remembered or open
  // one reads (and becomes) the sessions tab, a switch from another device included.
  const hamiTabShown = useHamiTabShown();
  const asShownPanel = (panel: QuickPanelType): QuickPanelType =>
    isRepresentativeResidence || (panel === 'hami' && !hamiTabShown) ? 'sessions' : panel;
  const activePanel: QuickPanelType | null = storedPanel && asShownPanel(storedPanel);
  const lastActivePanel: QuickPanelType = asShownPanel(storedLastPanel);
  useEffect(() => {
    if (storedPanel && activePanel !== storedPanel) openPanel('sessions');
  }, [activePanel, storedPanel, openPanel]);
  // Story 63.5: the lift above the file editor lasts while Hami's tab stays open.
  const hamiRaised = useHamiTabStore((s) => s.raised);
  useEffect(() => {
    if (hamiRaised && activePanel !== 'hami') useHamiTabStore.getState().clearRaised();
  }, [hamiRaised, activePanel]);
  const panelDefaultOpen = usePreferencesStore((s) => s.preferences.panelDefaultOpen);
  const panelDefaultSide = usePreferencesStore((s) => s.preferences.panelDefaultSide);
  const prefsLoaded = usePreferencesStore((s) => s.loaded);
  const chainMaxItemsPref = usePreferencesStore((s) => s.preferences.chainMaxItems);
  const chainMax = resolveChainMaxItems({ chainMaxItems: chainMaxItemsPref });
  const defaultModel = usePreferencesStore((s) => s.preferences.defaultModel);
  const projectModelOverride = useChatStore((s) => s.projectSettings?.modelOverride);
  const engineDefaultModel = useChatStore((s) => s.projectSettings?.engineDefaultModel);
  // Show configured default model immediately in ModelSelector; fall back to last SDK-reported model.
  // Project-level modelOverride wins over global defaultModel so the selector label reflects
  // what the server will actually send (effectiveModel = modelOverride ?? globalDefault).
  // With nothing sent, the model the engine reported for this conversation is what it actually ran;
  // before the first report, the server's reading of the engine's environment / settings
  // (RU-03.3 v2 verify14 #33). Absent both, ModelSelector floors to the pinned engine's default.
  const effectiveActiveModel = projectModelOverride || defaultModel || activeModel || engineDefaultModel;
  // BS-46: the effort chain mirrors the model's — the project override shows (and
  // sends) until the user picks an effort in this session.
  const shownEffort = useChatStore((s) => effectiveClaudeEffort(s));
  useEffect(() => {
    if (!prefsLoaded) return;
    applyPanelDefaults({ panelDefaultOpen, panelDefaultSide });
  }, [applyPanelDefaults, panelDefaultOpen, panelDefaultSide, prefsLoaded]);
  usePanelShortcuts(asShownPanel);
  const isMobile = useIsMobile();

  // ── Story 44.2: default-provider chain seed for the UNBORN session ──
  // Chain = project providerOverride ?? global defaultProvider ?? 'claude' —
  // the client mirror of the server's computeEffectiveProvider (same idiom as
  // the model chain above and the engineMode chain below). Availability is
  // consumed LOCALLY from the two status hooks (no global predicate — 44.4
  // owns that single-sourcing): codex = installed+authenticated, claude =
  // authenticated or API key. Runs ONCE per session key after every input
  // settles; later availability recovery or settings changes never re-flip a
  // settled seed (SM Decision 2) — recovery re-enables the card and the user
  // picks. A skip (touched / born / rekey-live) still marks the seed settled:
  // the auto-send gate only needs the decision to be FINAL.
  // Residence exception (RU-03.2.1 v2 verify33 #40): the Hami screen has no
  // engine card — the engine follows the Hami settings' order "from the next
  // message you send" (manual §5.8) — so neither SM Decision 2 reason holds
  // there. Until the first send goes out, the residence seed follows its
  // inputs (settings order, engine availability) and its notice follows too.
  const projectProviderOverride = useChatStore((s) => s.projectSettings?.providerOverride);
  const globalDefaultProvider = usePreferencesStore((s) => s.preferences.defaultProvider);
  const { cliStatus, isLoading: cliStatusLoading } = useCliStatus();
  const { codexStatus, isLoading: codexStatusLoading } = useCodexStatus();
  const providerSeededSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!sessionId) return;
    const reseed = providerSeededSessionRef.current === sessionId;
    if (reseed && !isRepresentativeResidence) return;
    // All seed inputs must settle first — failure counts as settled (both
    // status hooks end isLoading in finally; projectSettingsSettled flips on
    // then AND catch; prefs loaded flips even when the fetch fails).
    if (!prefsLoaded || !projectSettingsSettled || cliStatusLoading || codexStatusLoading) return;
    // Empty history before the join reply is unknown, not evidence of a new session.
    if (storeSessionId !== sessionId || storeLoading || error) return;

    const chatState = useChatStore.getState();
    // Reuse the 41.4 session-switch guards: a rekeyed / live-streaming session
    // already has an authoritative identity; a user touch outranks the seed
    // structurally; a BORN session known to the list cache is identity-locked.
    // Born = the cache knows the session's SUBSTANCE (messages recorded, a
    // provider discriminator, or a live stream) — NOT mere list presence:
    // an unborn session can appear in the server list with messageCount 0
    // before its first send (join/prompt-history side effects), and treating
    // that echo as "born" silently disabled the seed whenever the session
    // list had been visited (2026-07-21 live-verification finding).
    const isRekeyOrLive =
      chatState.rekeyedSessionId === sessionId || chatState.streamingSessionId === sessionId;
    const cached = useSessionStore.getState().sessions.find((s) => s.sessionId === sessionId);
    const bornInCache = !!cached
      && ((cached.messageCount ?? 0) > 0 || cached.provider !== undefined || cached.isStreaming === true);
    const bornInHistory = useMessageStore.getState().messages.length > 0 || chatState.codexSettingsRestored;
    const seedable = !isRekeyOrLive && !chatState.providerSelectionTouched && !bornInCache && !bornInHistory;
    // A residence re-seed stops once a send has gone out (isStreaming flips at the
    // send, before the server confirms) — the first send's engine never moves under it.
    if (reseed && (!seedable || chatState.isStreaming)) return;
    providerSeededSessionRef.current = sessionId;
    if (seedable) {
      const configured: EngineProvider =
        projectProviderOverride ?? globalDefaultProvider ?? 'claude';
      const codexAvailable = codexStatus?.cliInstalled === true && codexStatus?.authenticated === true;
      const claudeAvailable = cliStatus != null && isClaudeAvailable(cliStatus);
      let decided: EngineProvider = configured;
      let notice: Parameters<typeof chatState.seedSessionProvider>[1] = null;
      if (configured === 'codex' && !codexAvailable) {
        if (claudeAvailable) {
          decided = 'claude';
          notice = {
            configured: 'codex',
            reason: codexStatus?.cliInstalled !== true ? 'codex-not-installed' : 'codex-not-authenticated',
          };
        }
        // Both unavailable → keep the chain value, no notice (there is nowhere
        // to fall back to; blocking/guide UI is 44.4's scope).
      } else if (configured === 'claude' && !claudeAvailable) {
        if (codexAvailable) {
          decided = 'codex';
          notice = { configured: 'claude', reason: 'claude-not-connected' };
        }
      }
      chatState.seedSessionProvider(decided, notice);
    }
    setSeedSettledKey(sessionId);
  }, [
    sessionId, prefsLoaded, projectSettingsSettled, cliStatusLoading, codexStatusLoading,
    projectProviderOverride, globalDefaultProvider, cliStatus, codexStatus,
    storeSessionId, storeLoading, error, isRepresentativeResidence,
  ]);

  // ── Story 44.3: codex runtime-defaults chain seed ──
  // Client mirror of the server's computeEffectiveCodexDefaults: per axis
  // `project codex*Override > global codexDefault* > floor` ('' for model/effort/service tier
  // = Codex config default; pinned constants for the policy axes). Shares the
  // 44.2 settle gate (no new gate) and runs in the SAME settle pass as the
  // provider seed above (source order within one commit) — the auto-send stash
  // replays only on the NEXT render (providerSeedSettled state), so a deep-link
  // first send always reads the seeded values. Only confirmed new sessions
  // use defaults; existing sessions restore all axes from their runtime snapshot.
  const codexSeededSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!sessionId) return;
    if (codexSeededSessionRef.current === sessionId) return;
    if (!prefsLoaded || !projectSettingsSettled || cliStatusLoading || codexStatusLoading) return;
    if (storeSessionId !== sessionId || storeLoading || error) return;

    codexSeededSessionRef.current = sessionId;

    // Axes the person already picked are kept by the store's per-axis seed
    // (RU-03.2.1 v2 #37) - no whole-seed skip here.
    const chatState = useChatStore.getState();

    // Chain inputs read at fire time (post-settle values; the once-ref makes
    // this the only firing that matters, so getState() cannot go stale).
    const projSettings = chatState.projectSettings;
    const prefs = usePreferencesStore.getState().preferences;
    // Open axes: '' falls through like absence (server-resolver mirror — a
    // hand-edited '' must degrade to the next link, never shadow it).
    const model = projSettings?.codexModelOverride || prefs.codexDefaultModel || '';
    const effort = projSettings?.codexEffortOverride || prefs.codexDefaultEffort || '';
    const serviceTier = projSettings?.codexServiceTierOverride || prefs.codexDefaultServiceTier || '';
    // Closed axes: per-link membership defense (server-resolver mirror — an
    // out-of-vocabulary stored value makes that link absent, pinned floor last).
    const pickPolicy = <T extends string>(vocab: readonly T[], fallback: T, ...links: Array<T | undefined>): T => {
      for (const v of links) if (v !== undefined && vocab.includes(v)) return v;
      return fallback;
    };
    // The global link may hold the `'latest'` sentinel ("what I last picked in
    // chat"); unwrap it through the shared resolver BEFORE the membership
    // filter — server mirror, so the seeded value matches what the engine gets.
    const approvalPolicy: CodexApprovalPolicy = pickPolicy(
      CODEX_APPROVAL_POLICIES, DEFAULT_CODEX_APPROVAL_POLICY,
      projSettings?.codexApprovalPolicyOverride,
      resolveCodexPolicyDefault(prefs.codexDefaultApprovalPolicy, prefs.lastCodexApprovalPolicy),
    );
    const sandboxPolicy: CodexSandboxPolicy = pickPolicy(
      CODEX_SANDBOX_POLICIES, DEFAULT_CODEX_SANDBOX_POLICY,
      projSettings?.codexSandboxPolicyOverride,
      resolveCodexPolicyDefault(prefs.codexDefaultSandboxPolicy, prefs.lastCodexSandboxPolicy),
    );

    // Born discriminator: the 44.2 cache-substance test, extended with the live
    // signals available at settle (a rekeyed/streaming session and an
    // already-delivered history are born truth the cache may not know yet).
    const isRekeyOrLive =
      chatState.rekeyedSessionId === sessionId || chatState.streamingSessionId === sessionId;
    const cached = useSessionStore.getState().sessions.find((s) => s.sessionId === sessionId);
    const bornInCache = !!cached
      && ((cached.messageCount ?? 0) > 0 || cached.provider !== undefined || cached.isStreaming === true);
    const born = bornInCache || isRekeyOrLive || useMessageStore.getState().messages.length > 0 || chatState.codexSettingsRestored;

    if (!born) {
      chatState.seedCodexDefaults({ model, effort, serviceTier, approvalPolicy, sandboxPolicy });
    }
  }, [sessionId, prefsLoaded, projectSettingsSettled, cliStatusLoading, codexStatusLoading, storeSessionId, storeLoading, error]);

  // Edge swipe to open/close panel on mobile
  const { openPanelWithSwipe, closePanelWithSwipe } = usePanelStore();
  const handleEdgeSwipeOpen = useCallback((from: 'left' | 'right') => {
    openPanelWithSwipe(lastActivePanel, from);
  }, [openPanelWithSwipe, lastActivePanel]);
  const handleEdgeSwipeClose = useCallback((toward: 'left' | 'right') => {
    closePanelWithSwipe(toward);
  }, [closePanelWithSwipe]);
  useEdgeSwipe({
    isOpen: activePanel !== null,
    enabled: isMobile,
    onOpen: handleEdgeSwipeOpen,
    onClose: handleEdgeSwipeClose,
  });

  // Track viewport width for panel overlay detection
  const MIN_CONTENT_WIDTH = 480;
  const [windowWidth, setWindowWidth] = useState(
    () => typeof window !== 'undefined' ? window.innerWidth : 1024
  );
  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Panel switches to full-screen overlay when content area would be too narrow.
  // A property of the width, not of the panel being open (RU-03.2.1 v2 verify25 #30):
  // read "only while open", closing the panel flipped it to sidebar mode in the same
  // render, so its back handler took the mode-switch cleanup — an unchecked
  // history.back() that undid a move made from inside the panel — instead of the
  // normal close, and Forward could not reopen it.
  const panelOverlay = isMobile || windowWidth - panelWidth < MIN_CONTENT_WIDTH;

  const handlePanelWidthChange = useCallback((width: number) => {
    setPanelWidth(width);
  }, [setPanelWidth]);

  const handlePanelReopen = useCallback(() => {
    openPanel(lastActivePanel);
  }, [openPanel, lastActivePanel]);

  const chatAreaStyle = !panelOverlay && activePanel
    ? { [panelSide === 'right' ? 'paddingRight' : 'paddingLeft']: `${panelWidth}px` }
    : undefined;
  const chatAreaTransition = !panelOverlay && !isDragging
    ? 'transition-[padding-left,padding-right] duration-300 ease-in-out'
    : '';


  // Ref to store pending agent command for auto-send after navigation (Story 8.3)
  const pendingAgentCommandRef = useRef<string | null>(null);

  // Stable callback for ChatInput to read fresh chain length from store
  const getChainLength = useCallback(() => pendingChainLength(useChainStore.getState().chainItems), []);

  // Keep latest sessionId in ref for cleanup (useEffect closures capture stale values)
  const sessionIdRef = useRef(sessionId);
  useEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);

  const { changedFileCount } = useGitStatus(projectSlug);

  // Story 17.5: Terminal access state (read from store directly to avoid useTerminal side-effects)
  const terminalAccess = useTerminalStore((state) => state.terminalAccess);
  const isTerminalAccessible = terminalAccess?.allowed ?? true;

  const handleNavigateToTab = useCallback(() => {
    const panelType = usePanelStore.getState().activePanel;
    if (!panelType) return;
    const url = `/project/${projectSlug}/${panelType}`;
    if (panelOverlay) {
      // Mobile overlay: closing the panel triggers history.back() via the
      // overlay back handler. Navigate only after that popstate settles.
      const onPop = () => {
        window.removeEventListener('popstate', onPop);
        navigate(url, { replace: true });
      };
      window.addEventListener('popstate', onPop);
      usePanelStore.setState({ activePanel: null });
    } else {
      navigate(url, { replace: true });
      usePanelStore.setState({ activePanel: null });
    }
  }, [navigate, projectSlug, panelOverlay]);

  const handleSessionSelect = useCallback((selectedSessionId: string) => {
    if (panelOverlay) closePanel();
    if (!projectSlug) return;
    // Don't navigate if selecting the current session
    if (selectedSessionId === sessionId) return;
    useChainStore.getState().clearChainItems();
    clearMessages();
    clearStreamingSegments();
    resetSelectedModel();
    resetSelectedEffort();
    resetPermissionMode('session-select');
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(selectedSessionId)}`, { replace: true });
  }, [panelOverlay, closePanel, sessionId, clearMessages, clearStreamingSegments, resetSelectedModel, resetSelectedEffort, resetPermissionMode, navigate, projectSlug]);

  const handleNewSession = useCallback(() => {
    if (!projectSlug) return;
    useChainStore.getState().clearChainItems();
    clearMessages();
    clearStreamingSegments();
    resetSelectedModel();
    resetSelectedEffort();
    resetPermissionMode('new-session');
    const newSessionId = createNewSessionId();
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(newSessionId)}`);
  }, [clearMessages, clearStreamingSegments, resetSelectedModel, resetSelectedEffort, resetPermissionMode, navigate, projectSlug]);

  const handleRetry = useCallback(() => {
    // Story 27.1: Re-join session to trigger stream:history from server.
    // Back to the loading skeleton — which also re-arms the history watchdog,
    // so a retry that goes unanswered fails back to this error state instead
    // of hanging. Leave first: it clears the server's same-socket join dedup
    // AND destroys the session buffer, forcing a fresh transcript parse (the
    // failed attempt may have joined the room with a broken/empty state).
    if (projectSlug && sessionId) {
      useMessageStore.getState().retryHistoryLoad(sessionId);
      const socket = getSocket();
      socket.emit('session:leave', sessionId);
      socket.emit('session:join', sessionId, projectSlug);
    }
  }, [projectSlug, sessionId]);

  // Story 57.3: pull the page before the history window (top reach / list button).
  const handleLoadEarlier = useCallback(() => {
    void requestEarlierMessages();
  }, [requestEarlierMessages]);

  const handleRefresh = useCallback(() => {
    window.location.reload();
  }, []);

  // Header toggle: leave tool calls, thinking and task notices out of the message list.
  const [hideIntermediateSteps, setHideIntermediateSteps] = useState(readHideIntermediateSteps);
  const handleToggleIntermediateSteps = useCallback(() => {
    const next = !hideIntermediateSteps;
    messageAreaRef.current?.holdReadingPosition();
    writeHideIntermediateSteps(next);
    setHideIntermediateSteps(next);
  }, [hideIntermediateSteps]);

  const { displayMessages, turnGroups, branchPoints: _branchPoints, navigateBranch, isBranchNavigationDisabled } = useMessageTree(messages, scrollContextValue.scrollToElement);

  // The text of the settled list's last bubble when it is the assistant's — the error card
  // under it leaves out a body that only repeats it (RU-03.2.1 v2 verify23 #27).
  const lastDisplayed = displayMessages[displayMessages.length - 1];
  const lastAssistantText = lastDisplayed?.type === 'assistant' ? lastDisplayed.content : undefined;

  // Back-to-back task checklist cards collapse to the newest one. Derived from
  // the DISPLAYED (branch-filtered) messages, since that is what actually
  // renders — a card on a hidden branch must not supersede a visible one.
  const taskChecklistSnapshots = useTaskChecklistSnapshots();
  const supersededTaskCards = useMemo(
    () => findSupersededTaskCards(taskCardSlotsFromHistory(displayMessages, taskChecklistSnapshots)),
    [displayMessages, taskChecklistSnapshots]
  );

  // Codex async questions still unanswered anywhere in the conversation — MessageArea pins them
  // at the bottom (the history list leaves them out of their turn). Questions before the loaded
  // window arrive in the server's prefix summary (open within the prefix); the window may still
  // hold their answer.
  const openCodexQuestions = useMemo(
    () => findOpenCodexQuestions(displayMessages, prefixSummary?.openCodexQuestions ?? []),
    [displayMessages, prefixSummary]
  );

  // True when viewing a non-latest (non-active) branch via pagination.
  // SDK cannot operate on non-active branch messages, so all actions and input must be disabled.
  // Story 57.3: the whole conversation = the prefix summary + the loaded window.
  const isOnOldBranch = useMemo(() =>
    conversationOnOldBranch(displayMessages, prefixSummary),
    [displayMessages, prefixSummary]
  );

  const hasBranches = useMemo(() =>
    conversationHasBranches(displayMessages, prefixSummary),
    [displayMessages, prefixSummary]
  );

  // Story 25.7: Edit submit handler — truncate old branch, add optimistic message,
  // then send edit to server. Truncation also happens in handleSessionInit (useStreaming)
  // for passive viewers receiving session:resumed with resumeSessionAt.
  const handleEditSubmit = useCallback((params: EditSubmitParams) => {
    if (!workingDirectory || !sessionId) {
      debugLogger.error('Cannot edit message: workingDirectory or sessionId not found');
      return;
    }

    const msgs = useMessageStore.getState().messages;
    const editedMsg = msgs.find(
      (m) => m.id === params.messageUuid || m.id.startsWith(params.messageUuid),
    );
    // Root-level edit branching is not supported — SDK's resumeSessionAt only
    // accepts assistant UUIDs, and there is no assistant before the first user message.
    // Story 61.6: the rule is shared with the MCP edit tool (editBranchTarget).
    const target = editBranchTarget({ parentId: params.parentId, branchInfo: editedMsg?.branchInfo });
    if (!target) {
      debugLogger.error('Cannot edit root message: root-level branching is not supported');
      return;
    }
    const branchPointId = target.resumeSessionAt;

    // Truncate old branch messages at the branch point.
    if (branchPointId) {
      const bpId = branchPointId;
      const branchIdx = msgs.findIndex((m) => m.id === bpId || m.id.startsWith(bpId));
      if (branchIdx !== -1) {
        let lastPartIdx = branchIdx;
        for (let i = branchIdx + 1; i < msgs.length; i++) {
          if (msgs[i].id.startsWith(bpId)) {
            lastPartIdx = i;
          } else {
            break;
          }
        }
        useMessageStore.setState({ messages: msgs.slice(0, lastPartIdx + 1) });
      }
    }

    sendMessage(params.newText, {
      workingDirectory,
      sessionId,
      resume: true,
      resumeSessionAt: branchPointId,
      expectedBranchTotal: target.expectedBranchTotal,
    });
  }, [workingDirectory, sessionId, sendMessage]);

  // CLI engine mode: fork/rewind/summarize are SDK-only operations — hide their
  // UI when the project is configured for CLI mode (the buttons stay hidden
  // regardless of streaming state so the UX is consistent).
  const engineModeOverride = useChatStore((s) => s.projectSettings?.engineModeOverride);
  const globalEngineMode = usePreferencesStore((s) => s.preferences.engineMode);
  // ISSUE-132: same resolver the server spawns from — while CLI mode is blocked this
  // reads a stored 'cli' back as 'sdk', so the UI never claims an engine the turn is not on.
  const isCliMode = resolveEngineMode(engineModeOverride, globalEngineMode) === 'cli';
  const cliPtyMirrorActive = useCliPtyMirrorActive();

  // Story 41.4/41.5: codex sessions hide the server-guarded non-goals the same
  // way — edit-as-branch / rewind / summarize / export stay hidden (blocked
  // server-side). Fork returned in 41.5 within the fidelity ceiling: HEAD fork
  // only — the affordance renders on the LAST assistant message exclusively.
  const isCodexSession = useChatStore((s) => s.currentSessionProvider) === 'codex';

  // Story 25.8: Rewind code — dryRun 2-step flow
  const [rewindMessageUuid, setRewindMessageUuid] = useState<string | null>(null);

  const handleRewind = useCallback((messageUuid: string) => {
    if (!workingDirectory || !sessionId) return;
    setRewindMessageUuid(messageUuid);
    rewindFiles(sessionId, workingDirectory, messageUuid, true);
  }, [workingDirectory, sessionId, rewindFiles]);

  const handleRewindConfirm = useCallback(() => {
    if (!workingDirectory || !sessionId || !rewindMessageUuid) return;
    clearLastDryRunResult();
    rewindFiles(sessionId, workingDirectory, rewindMessageUuid, false);
    setRewindMessageUuid(null);
  }, [workingDirectory, sessionId, rewindMessageUuid, rewindFiles, clearLastDryRunResult]);

  const handleRewindCancel = useCallback(() => {
    clearLastDryRunResult();
    setIsRewinding(false);
    setRewindMessageUuid(null);
  }, [clearLastDryRunResult, setIsRewinding]);

  // Story 25.9: Handle summarize button click (or cancel if already summarizing)
  const handleSummarize = useCallback((messageUuid: string) => {
    if (!sessionId) return;
    const socket = getSocket();
    // If already summarizing, cancel
    if (isSummarizing) {
      socket.emit('session:cancel-summary', { sessionId });
      setSummarizing(false, null);
      return;
    }
    setSummarizing(true, messageUuid);
    socket.emit('session:generate-summary', { sessionId, messageUuid });
  }, [sessionId, isSummarizing, setSummarizing]);

  // Story 57.4: a summary result opens its target's edit form from the store (the
  // bubble may be virtualized out) — bring the target into view.
  useEffect(() => {
    if (editingIsSummary && editingMessageUuid) {
      void scrollContextValue.scrollToElement(editingMessageUuid, { block: 'nearest', smooth: true });
    }
  }, [editingIsSummary, editingMessageUuid, scrollContextValue]);

  // Story 25.11: Fork session dialog state & handler
  const [forkTargetMessageId, setForkTargetMessageId] = useState<string | null>(null);
  const [forkPromptText, setForkPromptText] = useState('');
  const isForkingRef = useRef(false);
  const [isForking, setIsForking] = useState(false);

  const handleForkClick = useCallback((assistantMessageId: string) => {
    setForkTargetMessageId(assistantMessageId);
    setForkPromptText('');
  }, []);

  const handleForkConfirm = useCallback(() => {
    // RU-03.2.1 v2 #44: a pinned conversation's settings not known yet — the dialog stays.
    if (!workingDirectory || !sessionId || !forkTargetMessageId || isForkingRef.current || !readyToSend()) return;
    // RU-03.2.1 v2 #7: a turn started elsewhere while the dialog was open — a send now
    // would take over its live display and be refused by the server. The dialog (and
    // its text) stays until the turn ends.
    if (useChatStore.getState().isStreaming) return;
    const assistantUuid = getBaseUuid(forkTargetMessageId);
    const prompt = forkPromptText.trim() || t('fork.prompt');
    isForkingRef.current = true;
    setIsForking(true);
    // Story 41.5: codex forks are HEAD-only — no resumeSessionAt on the payload
    // (the server rejects it); claude forks keep the branch point unchanged.
    sendMessage(prompt, {
      workingDirectory,
      ...buildForkSendOptions(isCodexSession ? 'codex' : 'claude', sessionId, assistantUuid),
    });
    setForkTargetMessageId(null);
  }, [workingDirectory, sessionId, forkTargetMessageId, forkPromptText, sendMessage, t, isCodexSession, readyToSend]);

  const handleForkCancel = useCallback(() => {
    setForkTargetMessageId(null);
    setForkPromptText('');
  }, []);

  // RU-03.2.1 v2 verify10 #22: the dialog is an overlay like the others — Escape closes it
  // through the shared stack, which also marks the key as handled so a turn streaming
  // meanwhile (#7 keeps the dialog open) is not stopped by the same Escape.
  useOverlayEscape(forkTargetMessageId !== null, handleForkCancel);
  const forkDialogTitleId = useId();

  // Story 25.11: Navigate to forked session when forkedSessionId is set
  const forkedSessionId = useChatStore((s) => s.forkedSessionId);
  const clearForkedSessionId = useChatStore((s) => s.clearForkedSessionId);

  useEffect(() => {
    if (forkedSessionId && projectSlug) {
      clearForkedSessionId();
      isForkingRef.current = false;
      setIsForking(false);
      navigate(`/project/${projectSlug}/session/${encodeURIComponent(forkedSessionId)}`);
    }
  }, [forkedSessionId, projectSlug, clearForkedSessionId, navigate]);

  // Story 41.4: a codex birth replaces the client-preallocated UUID with the
  // codex threadId (the Hammoc sessionId IS the threadId). Swap the URL in
  // place (replace, not push — the unborn UUID is not a history entry worth
  // keeping) so refreshes land on the real record. Claude engines honor the
  // preallocated id, so this effect never fires for them.
  const rekeyedSessionId = useChatStore((s) => s.rekeyedSessionId);

  useEffect(() => {
    if (rekeyedSessionId && projectSlug && rekeyedSessionId !== sessionId) {
      // Deliberately NOT cleared here: the marker must survive into the
      // navigation commit so the session-switch cleanup + reset effects can
      // recognize the rekey (the reset effect consumes it).
      navigate(`/project/${projectSlug}/session/${encodeURIComponent(rekeyedSessionId)}`, { replace: true });
    }
  }, [rekeyedSessionId, projectSlug, sessionId, navigate]);

  // Story 25.11: Clean up isForkingRef on error or unexpected stream end during fork
  const lastResultError = useChatStore((s) => s.lastResultError);
  useEffect(() => {
    if (lastResultError && isForkingRef.current) {
      isForkingRef.current = false;
      setIsForking(false);
      toast.error(t('fork.error'));
    }
  }, [lastResultError, t]);

  // If streaming ended while forking but no forkedSessionId arrived, clean up
  useEffect(() => {
    if (!isStreaming && isForkingRef.current) {
      // Give a brief window for session:forked to arrive after stream completes
      const timeoutId = setTimeout(() => {
        if (isForkingRef.current && !useChatStore.getState().forkedSessionId) {
          isForkingRef.current = false;
      setIsForking(false);
          toast.error(t('fork.error'));
        }
      }, 2000);
      return () => clearTimeout(timeoutId);
    }
  }, [isStreaming, t]);

  // BS-47: the Hami screen's input bar shows what this conversation runs on (engine,
  // model, permission — all from the Hami settings) and opens those settings.
  const [hamiSettingsOpen, setHamiSettingsOpen] = useState(false);
  const currentProvider = useChatStore((s) => s.currentSessionProvider);
  const pinnedSettings = useChatStore((s) => s.projectSettings);
  const runSettingsLine = useMemo(() => {
    if (!isRepresentativeResidence) return undefined;
    const engine = providerDisplayName(currentProvider);
    const open = {
      actionLabel: t('common:hami.settings.title', { name: assistantNameValue }),
      onOpen: () => setHamiSettingsOpen(true),
    };
    // RU-03.2.1 v2 #44: before the Hami settings are read, the model and permission are
    // not known — the defaults (or the last project's values) are not shown as Hami's.
    if (!projectSettingsSettled) return { label: engine, ...open };
    const prefs = usePreferencesStore.getState().preferences;
    const run = pinnedRunSettings(currentProvider, pinnedSettings, prefs);
    const model = run.model ? (currentProvider === 'codex' ? run.model : formatModelId(run.model)) : '';
    const permission = resolveRepresentativePermission(pinnedSettings ?? {}) === 'bypass' ? 'Bypass' : 'Auto';
    return {
      label: `${model ? `${engine} ${model}` : engine} · ${t('common:hami.runLine.permission', { mode: permission })}`,
      ...open,
    };
  }, [isRepresentativeResidence, projectSettingsSettled, currentProvider, pinnedSettings, assistantNameValue, t]);

  // BS-47: "Hami from anywhere" — in every project conversation but the Hami screen's own.
  const hamiFabAllowed = useHamiFabAllowed();
  // Story 63.5: the button (and Alt+H) opens and closes this panel's Hami tab.
  // RU-03.2.1 v2 verify51 #49: not before the list says this is not the Hami screen.
  const hamiFab = hamiFabAllowed && !isRepresentativeResidence && !residenceUndecided
    ? <HamiFloatingButton surface="panel" />
    : undefined;

  // RU-03.2.1 v2 verify51 #49: the project list read failed — nothing can be sent here
  // (no working directory) until it is read; say so and offer the read again. The list
  // screen shows the same failure the same way.
  const projectListErrorBanner = projectListFailed ? (
    <div
      role="alert"
      data-testid="project-list-error-banner"
      className="content-container banner-full-mobile w-full border-b bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-200 border-red-300 dark:border-red-700"
    >
      <div className="flex items-center gap-2 px-4 py-2 text-sm">
        <AlertCircle className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
        <p className="min-w-0 flex-1 break-words">{t('notification:project.loadError')}</p>
        <button
          type="button"
          onClick={() => { void fetchProjects(); }}
          data-testid="project-list-retry"
          className="shrink-0 rounded px-2 py-1 font-medium hover:bg-red-200 dark:hover:bg-red-800/60"
        >
          {t('common:button.retry')}
        </button>
      </div>
    </div>
  ) : null;

  // Redirect if required params are missing (MUST be after all hooks)
  if (!projectSlug || !sessionId) {
    return <Navigate to="/" replace />;
  }

  const quickPanelElement = (
    <QuickPanel
      activePanel={activePanel}
      onClose={closePanel}
      onReopen={handlePanelReopen}
      onSwitchPanel={openPanel}
      terminalAccessible={isTerminalAccessible}
      projectSlug={projectSlug}
      currentSessionId={sessionId}
      onSelectSession={handleSessionSelect}
      onNavigateToTab={handleNavigateToTab}
      panelWidth={panelWidth}
      onWidthChange={handlePanelWidthChange}
      isMobile={panelOverlay}
      gitChangedCount={changedFileCount}
      panelSide={panelSide}
      onToggleSide={togglePanelSide}
      swipeFrom={swipeFrom}
      aboveEditor={activePanel === 'hami' && hamiRaised}
      custom={isRepresentativeResidence ? {
        label: t('common:hami.panel.label', { name: assistantNameValue }),
        header: <HamiPanelTitle />,
        body: (
          <HamiPanelBody
            projectSlug={projectSlug}
            currentSessionId={sessionId}
            onSelectSession={handleSessionSelect}
          />
        ),
      } : undefined}
    />
  );

  // Story 53.3: runner-ownership surface — banner while the instance drives
  // (ownership × the live streaming signal), thin lock bar while it merely
  // holds. No
  // ownership = render nothing (hard constraint 2).
  const streamingRunnerTurn = useChatStore((s) => s.streamingRunnerTurn);
  const runnerBannerElement = runnerOwner ? (
    <RunnerOwnershipBanner owner={runnerOwner} driving={isStreaming} runnerTurn={streamingRunnerTurn} projectSlug={projectSlug} sessionId={sessionId} />
  ) : null;

  const chainItems = useChainStore((state) => state.chainItems);
  const chainHalt = useChainStore((state) => state.halt);
  const promptChainBannerElement = chainItems.length > 0 ? (
    <PromptChainBanner
      pendingPrompts={chainItems}
      halt={chainHalt}
      onResume={() => {
        // RU-01.2.1 v2 #53: a failure stopped the chain — the person lets its waiting items go on.
        if (sessionId) getSocket()?.emit('chain:resume', { sessionId });
      }}
      onCancel={() => {
        if (sessionId) getSocket()?.emit('chain:clear', { sessionId });
      }}
      onRemove={(id) => {
        if (sessionId) getSocket()?.emit('chain:remove', { sessionId, id });
      }}
      onReorder={(ids) => {
        if (sessionId) getSocket()?.emit('chain:reorder', { sessionId, ids });
      }}
      onRetry={(id) => {
        // RU-03.3 v2 #28: the server re-queues the failed item's own text and attachments
        // with the execution context a chain:add from this screen would carry now.
        // RU-03.2.1 v2 #44: not before a pinned conversation's settings are known.
        if (sessionId && workingDirectory && readyToSend()) {
          getSocket()?.emit('chain:retry', { sessionId, id, workingDirectory, ...buildChainExecutionContext() });
        }
      }}
    />
  ) : null;

  // Loading state
  if (isLoading) {
    // Story 66.4 (AC 6): a turn of this conversation that is already running (the join's
    // status and replay come before a history still being read) shows under the skeleton —
    // the history slot stays a skeleton until the history arrives. Read-only, like the input.
    const runningTurnShown = !isSessionMismatch && (turnOpenHere || hasStreamingSegments);
    return (
      <div
        data-testid="chat-page"
        className={`h-dvh flex flex-col overflow-hidden bg-white dark:bg-surface-page ${chatAreaTransition}`}
        style={chatAreaStyle}
      >
        <ChatHeader projectSlug={workingDirectory || projectSlug} sessionTitle={sessionId} sessionName={sessionName} onBack={handleBack} onNewSession={handleNewSession} activePanel={activePanel} lastActivePanel={lastActivePanel} onTogglePanel={togglePanel} panelSide={panelSide} gitChangedCount={changedFileCount} terminalAccessible={isTerminalAccessible}onRenameSession={handleRenameSession} activeAgent={activeAgent ? { name: activeAgent.name, command: activeAgent.command, icon: activeAgent.icon } : null} onAgentIndicatorClick={handleAgentIndicatorClick} isBmadProject={isBmadProject} onOpenNote={openNote} assistantName={assistantName} />
        {promptChainBannerElement}
        <BudgetWarningBanner />
        <SessionExpiryBanner sessionExpiresAt={cliStatus?.sessionExpiresAt} accessTokenExpiresAt={cliStatus?.accessTokenExpiresAt} />
        <SafeRestartBanner />
        <DiskSpaceBanner />
        <WeakPasswordBanner />
        <main
          role="main"
          aria-label={t('chatPage.ariaLabel')}
          className="flex-1 flex flex-col min-h-0 overflow-hidden"
        >
          {runningTurnShown ? (
            <CodexQuestionAnswerContext.Provider value={null}>
              <MessageArea
                isStreaming={isStreaming && !!streamingSessionId}
                compactionPhase={compactionPhase}
                hideIntermediateSteps={hideIntermediateSteps}
              >
                <div data-testid="history-loading-skeleton">
                  <MessageListSkeleton />
                </div>
              </MessageArea>
            </CodexQuestionAnswerContext.Provider>
          ) : (
            <section
              role="log"
              aria-label={t('messageArea.ariaLabel')}
              aria-live="polite"
              data-testid="message-area"
              className="flex-1 overflow-y-auto"
            >
              <div className="content-container p-4">
                <MessageListSkeleton />
              </div>
            </section>
          )}
        </main>
        <InputArea disabled>
          <ChatInput
            onSend={handleSendMessage}
            runSettingsLine={runSettingsLine}
            disabled
            promptHistoryEnabled={false}
            actionsDisabled
            isStreaming={isStreaming}
            onAbort={handleAbort}
            placeholder={t('chatPage.loadingPlaceholder')}
            commands={commands}
            onCommandRefresh={refreshCommands}
            snippets={snippets}
            onSnippetRefresh={refreshSnippets}
            projectSlug={projectSlug}
            permissionMode={permissionMode}
            onPermissionModeChange={setPermissionMode}
            selectedModel={selectedModel}
            onModelChange={setSelectedModel}
            activeModel={effectiveActiveModel}
            selectedEffort={shownEffort}
            onEffortChange={setSelectedEffort}
            isBmadProject={isBmadProject}
            onAgentSelect={handleAgentSelect}
            agentListOpenTrigger={agentListOpenTrigger}
            activeAgentCommand={activeAgent?.command}
            starCommands={activeAgentStarCommands}
            activeAgent={activeAgent}
            isFavorite={isFavorite}
            onToggleFavorite={handleToggleFavorite}
            favoriteCommands={favoriteCommands}
            onReorderFavorites={reorderFavorites}
            onRemoveFavorite={removeFavorite}

            isStarFavorite={isStarFavorite}
            onToggleStarFavorite={handleToggleStarFavorite}
            starFavorites={starFavorites}
            onReorderStarFavorites={reorderStarFavorites}
            onRemoveStarFavorite={handleRemoveStarFavorite}

          />
        </InputArea>
        {quickPanelElement}
      </div>
    );
  }

  // Error state
  if (error) {
    return (
      <div
        data-testid="chat-page"
        className={`h-dvh flex flex-col overflow-hidden bg-white dark:bg-surface-page ${chatAreaTransition}`}
        style={chatAreaStyle}
      >
        <ChatHeader projectSlug={workingDirectory || projectSlug} sessionTitle={sessionId} sessionName={sessionName} onBack={handleBack} onNewSession={handleNewSession} activePanel={activePanel} lastActivePanel={lastActivePanel} onTogglePanel={togglePanel} panelSide={panelSide} gitChangedCount={changedFileCount} terminalAccessible={isTerminalAccessible}onRenameSession={handleRenameSession} activeAgent={activeAgent ? { name: activeAgent.name, command: activeAgent.command, icon: activeAgent.icon } : null} onAgentIndicatorClick={handleAgentIndicatorClick} isBmadProject={isBmadProject} onOpenNote={openNote} assistantName={assistantName} />
        {promptChainBannerElement}
        <main
          role="main"
          aria-label={t('chatPage.ariaLabel')}
          className="flex-1 flex flex-col min-h-0 overflow-hidden"
        >
          <section
            role="log"
            aria-label={t('messageArea.ariaLabel')}
            data-testid="message-area"
            className="flex-1 flex items-center justify-center"
          >
            <ErrorState errorType={error} onRetry={handleRetry} />
          </section>
        </main>
        <InputArea disabled>
          <ChatInput
            onSend={handleSendMessage}
            runSettingsLine={runSettingsLine}
            disabled
            promptHistoryEnabled={false}
            actionsDisabled
            isStreaming={isStreaming}
            onAbort={handleAbort}
            placeholder={t('chatPage.errorPlaceholder')}
            commands={commands}
            onCommandRefresh={refreshCommands}
            snippets={snippets}
            onSnippetRefresh={refreshSnippets}
            projectSlug={projectSlug}
            permissionMode={permissionMode}
            onPermissionModeChange={setPermissionMode}
            selectedModel={selectedModel}
            onModelChange={setSelectedModel}
            activeModel={effectiveActiveModel}
            selectedEffort={shownEffort}
            onEffortChange={setSelectedEffort}
            isBmadProject={isBmadProject}
            onAgentSelect={handleAgentSelect}
            agentListOpenTrigger={agentListOpenTrigger}
            activeAgentCommand={activeAgent?.command}
            starCommands={activeAgentStarCommands}
            activeAgent={activeAgent}
            isFavorite={isFavorite}
            onToggleFavorite={handleToggleFavorite}
            favoriteCommands={favoriteCommands}
            onReorderFavorites={reorderFavorites}
            onRemoveFavorite={removeFavorite}

            isStarFavorite={isStarFavorite}
            onToggleStarFavorite={handleToggleStarFavorite}
            starFavorites={starFavorites}
            onReorderStarFavorites={reorderStarFavorites}
            onRemoveStarFavorite={handleRemoveStarFavorite}

          />
        </InputArea>
        {quickPanelElement}
      </div>
    );
  }

  // Unified messages / empty-session view.
  // Both states share the same JSX tree so that ChatInput is never unmounted
  // during the empty→messages transition (which would lose typed text and
  // dismiss the mobile keyboard).
  const isEmpty = messages.length === 0;

  return (
    <ScrollProvider value={scrollContextValue}>
    <div
      data-testid="chat-page"
      className={`h-dvh flex flex-col overflow-hidden bg-white dark:bg-surface-page ${chatAreaTransition}`}
      style={chatAreaStyle}
    >
      <ChatHeader
        projectSlug={workingDirectory || projectSlug}
        sessionTitle={sessionId} sessionName={sessionName}
        // Codex unborn: the preallocated id dies at birth (codex mints the
        // threadId) — claude keeps its preallocated id, so no pending there.
        sessionIdPending={isCodexSession && isEmpty}
        onBack={handleBack}
        onNewSession={handleNewSession}
        activePanel={activePanel}
        lastActivePanel={lastActivePanel}
        onTogglePanel={togglePanel}
        panelSide={panelSide}
        gitChangedCount={changedFileCount}
        terminalAccessible={isTerminalAccessible}
        onRefresh={handleRefresh}
        onRenameSession={handleRenameSession}
        activeAgent={activeAgent ? { name: activeAgent.name, command: activeAgent.command, icon: activeAgent.icon } : null}
        onAgentIndicatorClick={handleAgentIndicatorClick}
        isBmadProject={isBmadProject}
        hasBranches={hasBranches}
        isBranchViewerMode={isBranchViewerMode}
        onEnterBranchViewer={enterBranchViewer}
        onExitBranchViewer={exitBranchViewer}
        isStreaming={isStreaming}
        intermediateStepsHidden={hideIntermediateSteps}
        onToggleIntermediateSteps={handleToggleIntermediateSteps}
        onExport={handleExport}
        // BS-21 (AC3): an unborn session's URL id is not a confirmed identifier
        // (codex mints the real threadId at first send) — withholding the
        // callback is the whole gate; the header renders no entry without it.
        onSchedulePrompt={isEmpty ? undefined : handleSchedulePrompt}
        // ISSUE-192: only a born Claude conversation keeps an engine across turns — Codex (and an
        // unborn conversation) start a fresh engine with the next message anyway.
        onReloadMcp={isEmpty || isCodexSession ? undefined : handleReloadMcp}
        onRestartEngine={isEmpty || isCodexSession ? undefined : handleRestartEngine}
        onOpenNote={openNote}
        assistantName={assistantName}
      />
      {runnerBannerElement}
      {promptChainBannerElement}
      <BudgetWarningBanner />
      <SessionExpiryBanner sessionExpiresAt={cliStatus?.sessionExpiresAt} accessTokenExpiresAt={cliStatus?.accessTokenExpiresAt} />
      <SafeRestartBanner />
      {/* A disk Hammoc works on is nearly full (app-wide feed). */}
      <DiskSpaceBanner />
      <WeakPasswordBanner />
      {projectListErrorBanner}
      {/* Story 63.3: the Hami news bar — its chips open the decisions and unread pages. */}
      {isRepresentativeResidence && <HamiNewsBar projectSlug={projectSlug} />}

      <main
        role="main"
        aria-label={t('chatPage.ariaLabel')}
        className="flex-1 flex flex-col min-h-0 overflow-hidden"
      >
        {/* Codex async question cards answer through the same send path as the input
            (steer into a running turn, else a new turn) — read-only wherever the input is. */}
        <CodexQuestionAnswerContext.Provider value={isOnOldBranch || isBranchViewerMode ? null : handleSendMessage}>
        <MessageArea
          ref={isEmpty ? undefined : messageAreaRef}
          scrollDependencies={isEmpty ? undefined : [messages]}
          hasEarlierMessages={historyWindowStart > 0}
          isLoadingMore={isLoadingPrefix}
          onLoadEarlier={handleLoadEarlier}
          openCodexQuestions={openCodexQuestions}
          hideIntermediateSteps={hideIntermediateSteps}
          lastAssistantText={lastAssistantText}
          isStreaming={isStreaming && !!streamingSessionId}
          compactionPhase={compactionPhase}
          isForking={isForking}
          floatingAction={hamiFab}
          emptyState={
            // Story 66.4 (AC 7): past the loading and error returns above the history is
            // settled, and an empty list there is the empty state (the server's empty
            // history or an id this tab just made) — never drawn over a running turn.
            isEmpty && !isStreaming && !hasStreamingSegments ? (
              // Story 41.4: the unborn-session empty state is the ONE allowed
              // engine-selection surface — it dies with the first send, which
              // structurally guarantees birth-only selection (Hard Constraint 1).
              // BS-47: a Hami conversation picks no engine (Hami settings decide).
              // RU-03.2.1 v2 verify51 #49: neither, before the list tells which it is —
              // an engine picked on the wrong one would outlive the list's answer.
              residenceUndecided ? (
                projectListFailed ? undefined : (
                  <div className="content-container w-full p-4" data-testid="welcome-pending">
                    <MessageListSkeleton count={2} />
                  </div>
                )
              ) : isRepresentativeResidence ? <HamiWelcome /> : <NewSessionWelcome />
            ) : undefined
          }
        >
          {/* Story 57.4: the settled list is its own memoized component — a streaming
              chunk re-renders only the streaming area inside MessageArea. */}
          {isEmpty ? null : (
            <HistoryMessageList
              messages={displayMessages}
              turnGroups={turnGroups}
              prefixSummary={prefixSummary}
              supersededTaskCards={supersededTaskCards}
              hideIntermediateSteps={hideIntermediateSteps}
              isStreaming={isStreaming}
              isBranchViewerMode={isBranchViewerMode}
              isOnOldBranch={isOnOldBranch}
              isCliMode={isCliMode}
              isCodexSession={isCodexSession}
              isBranchNavigationDisabled={isBranchNavigationDisabled}
              isRewinding={isRewinding}
              isSummarizing={isSummarizing}
              summarizingMessageUuid={summarizingMessageUuid}
              isEditing={!!editingMessageUuid}
              onNavigateBranch={navigateBranch}
              onEditSubmit={runnerOwner ? undefined : handleEditSubmit}
              onRewind={handleRewind}
              onSummarize={handleSummarize}
              onFork={handleForkClick}
            />
          )}
        </MessageArea>
        </CodexQuestionAnswerContext.Provider>
      </main>

      {cliPtyMirrorActive && (
        <Suspense fallback={null}>
          <CliPtyMirrorPanel />
        </Suspense>
      )}

      {isStreaming && <PendingToolsIndicator />}
      {/* ISSUE-134: the same bar for the window AFTER the turn — self-gates on
          "not streaming" + "the server still sees outstanding background tasks". */}
      <BackgroundTasksBar />
      {/* Story BS-39: the backup setup assistant's secret-input card, pinned above the input */}
      {/* Story 64.2: an AI's request a person confirms (pinned like the backup card) */}
      <HumanConfirmationCards sessionId={sessionId} isStreaming={isStreaming} />
      <BackupSetupInputCard sessionId={sessionId} isStreaming={isStreaming} onSend={handleSendMessage} />
      {/* Story 62.2: the remembered permission mode was edited outside Hammoc — next to the picker */}
      <SessionPermissionExternalChangeNotice projectSlug={projectSlug} sessionId={sessionId} onAccepted={setPermissionMode} />

      <InputArea>
        <ChatInput
          onSend={handleSendMessage}
          sendReady={sendReady}
          sendBlocked={projectListFailed}
          controlsPending={residenceUndecided}
          runSettingsLine={runSettingsLine}
          // Story 63.4: Hami's input names projects with `@` (Epic 63 hard constraint 5 ⑶).
          projectMentions={isRepresentativeResidence}
          projectMentionsPending={residenceUnknown}
          isStreaming={isStreaming}
          onAbort={handleAbort}
          // Unborn = the server's authoritative (post-loading) history came back
          // empty — the draft then lives in the per-project new-session slot.
          isUnbornSession={isEmpty}
          actionsDisabled={isOnOldBranch || isBranchViewerMode}
          // Only pass state-specific placeholders; when idle, leave it undefined so
          // ChatInput's own default (incl. the touch swipe-up history hint) applies.
          placeholder={isStreaming ? t('chatPage.streaming') : isBranchViewerMode ? t('chatPage.branchViewer') : isOnOldBranch ? t('chatPage.oldBranch') : assistantName ? t('common:hami.inputPlaceholder', { name: assistantName }) : undefined}
          commands={commands}
          onCommandRefresh={refreshCommands}
          snippets={snippets}
          onSnippetRefresh={refreshSnippets}
          projectSlug={projectSlug}
          permissionMode={permissionMode}
          onPermissionModeChange={setPermissionMode}
          selectedModel={selectedModel}
          onModelChange={setSelectedModel}
          activeModel={effectiveActiveModel}
          selectedEffort={shownEffort}
          onEffortChange={setSelectedEffort}
          isBmadProject={isBmadProject}
          onAgentSelect={handleAgentSelect}
          agentListOpenTrigger={agentListOpenTrigger}
          activeAgentCommand={activeAgent?.command}
          starCommands={activeAgentStarCommands}
          activeAgent={activeAgent}
          contextUsage={contextUsage}
          onNewSession={handleNewSession}
          onCompact={handleCompact}
          isFavorite={isFavorite}
          onToggleFavorite={handleToggleFavorite}
          favoriteCommands={favoriteCommands}
          onReorderFavorites={reorderFavorites}
          onRemoveFavorite={removeFavorite}
          isStarFavorite={isStarFavorite}
          onToggleStarFavorite={handleToggleStarFavorite}
          starFavorites={starFavorites}
          onReorderStarFavorites={reorderStarFavorites}
          onRemoveStarFavorite={handleRemoveStarFavorite}

          chainMode={chainMode}
          onChainModeToggle={() => { if (!ctrlChainRef.current) setChainMode((prev) => !prev); }}
          chainCount={pendingChainLength(chainItems)}
          chainMax={chainMax}
          getChainLength={getChainLength}
          canSteer={isCodexSession || !isCliMode}
        />
      </InputArea>
      {quickPanelElement}

      {isRepresentativeResidence && (
        <HamiSettingsDialog
          isOpen={hamiSettingsOpen}
          onClose={() => setHamiSettingsOpen(false)}
          projectSlug={projectSlug}
          onSaved={refreshProjectSettings}
        />
      )}

      {/* BS-21: schedule-create dialog pre-filled with THIS session */}
      {isScheduleDialogOpen && (
        <ScheduleCreateDialog
          initial={{ projectSlug, sessionId }}
          onClose={() => setIsScheduleDialogOpen(false)}
          onCreated={handleScheduleCreated}
        />
      )}

      {/* Story 25.8: Rewind confirmation dialog */}
      <ConfirmModal
        isOpen={!!lastDryRunResult}
        title={t('rewind.confirmTitle')}
        message={t('rewind.confirmMessage')}
        confirmText={t('rewind.confirm')}
        cancelText={t('rewind.cancel')}
        onConfirm={handleRewindConfirm}
        onCancel={handleRewindCancel}
      >
        {lastDryRunResult && (
          <div className="text-sm text-gray-600 dark:text-gray-300">
            <p className="mb-2 font-medium">
              {t('rewind.dryRunSummary', {
                count: lastDryRunResult.filesChanged?.length ?? 0,
                insertions: lastDryRunResult.insertions ?? 0,
                deletions: lastDryRunResult.deletions ?? 0,
              })}
            </p>
            {lastDryRunResult.filesChanged && lastDryRunResult.filesChanged.length > 0 && (
              <>
                <p className="mb-1 text-xs text-gray-500 dark:text-gray-400">{t('rewind.fileList')}</p>
                <ul className="max-h-60 overflow-y-auto text-xs font-mono space-y-0.5">
                  {lastDryRunResult.filesChanged.map((file) => (
                    <li key={file} className="truncate text-gray-700 dark:text-gray-200">{file}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
      </ConfirmModal>

      {/* Story 25.11: Fork session prompt dialog */}
      {forkTargetMessageId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={handleForkCancel}>
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={forkDialogTitleId}
            className="w-full max-w-md mx-4 bg-white dark:bg-gray-800 rounded-lg shadow-xl p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id={forkDialogTitleId} className="text-lg font-semibold text-gray-900 dark:text-white mb-4">
              {t('fork.dialogTitle')}
            </h3>
            {/* Story 41.5: label honesty — codex forks start from the session's
                latest point (HEAD fork), not the clicked message's past state */}
            {isCodexSession && (
              <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
                {t('fork.codexHeadNote')}
              </p>
            )}
            <textarea
              className="w-full h-24 px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg
                         bg-white dark:bg-gray-700 text-gray-900 dark:text-white
                         placeholder-gray-400 dark:placeholder-gray-500
                         focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
              placeholder={t('fork.promptPlaceholder')}
              value={forkPromptText}
              onChange={(e) => setForkPromptText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleForkConfirm();
                }
              }}
              autoFocus
            />
            <div className="flex justify-end gap-2 mt-4">
              <button
                onClick={handleForkCancel}
                className="px-4 py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg"
              >
                {t('fork.dialogCancel')}
              </button>
              <button
                onClick={handleForkConfirm}
                disabled={isStreaming}
                className="px-4 py-2 text-sm text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {t('fork.dialogConfirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
    </ScrollProvider>
  );
}
