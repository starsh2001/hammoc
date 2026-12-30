// Story 1.2: SDK types for ChatService
export * from './types/sdk.js';

// Story 1.3: Streaming types for StreamHandler
export * from './types/streaming.js';

// Story 1.4: WebSocket types for Socket.io
export * from './types/websocket.js';

// Story 5.5: Attachment, ImageAttachment, IMAGE_CONSTRAINTS
export * from './types/message.js';
export * from './constants/index.js';

// Story 1.6: Session types for session management
// Story 3.3: Session List API types (SessionListItem, SessionListResponse, SESSION_ERRORS)
export * from './types/session.js';

// ISSUE-134: post-turn background task tracking (surviving tasks + liveness)
export * from './types/backgroundTask.js';

// Story 1.7: CLI status types for CLI Status API
export * from './types/cli.js';

// Story 2.1: Auth types for Password Configuration
export {
  AuthConfig,
  PasswordValidationResult,
  MIN_PASSWORD_LENGTH,
  SETUP_CODE_QUERY_PARAM,
  AuthConfigError,
} from './types/auth.js';

// Story 2.2: Login types
export {
  LoginRequest,
  LoginResponse,
  RateLimitInfo,
  RateLimitErrorResponse,
  LOGIN_ERRORS,
} from './types/auth.js';

// Story 2.4: Logout types and error codes
export {
  LogoutResponse,
  AuthStatus,
  AUTH_ERROR_CODES,
  SetupPasswordRequest,
  SetupPasswordResponse,
} from './types/auth.js';

// Story 2.5: Auth error messages
export { AUTH_ERROR_MESSAGES } from './types/auth.js';

// Change password types
export type { ChangePasswordRequest, ChangePasswordResponse } from './types/auth.js';

// Story 3.1: Project types for Project List API
// Story 3.6: Extended with project creation types
export {
  Methodology,
  ProjectInfo,
  ProjectListResponse,
  PROJECT_ERRORS,
  CreateProjectRequest,
  CreateProjectResponse,
  DeleteProjectResponse,
  ValidatePathRequest,
  ValidatePathResponse,
  ValidatePathErrorCode,
  BmadVersionsResponse,
  ProjectSettings,
  UpdateProjectSettingsRequest,
  ProjectSettingsApiResponse,
  HammocToolCatalog,
  SetupBmadRequest,
  SetupBmadResponse,
  MethodologyBundle,
  MethodologyBundlesResponse,
  SetupMethodologyRequest,
  SetupMethodologyResponse,
  MethodologyTransitionEntry,
  MethodologyTransitionPreview,
  TransitionMethodologyRequest,
  TransitionMethodologyResponse,
  DEFAULT_METHODOLOGY_LOOP_MAX,
  METHODOLOGY_LOOP_MAX_RANGE,
  METHODOLOGY_LOOP_MAX_KEYS,
  MethodologyLoopMaxKey,
  CODEX_MAX_AGENT_THREADS_RANGE,
  // Story 62.2: hand edits to protected files wait for a person
  PROTECTED_PROJECT_SETTINGS_KEYS,
  ProtectedProjectSettingsKey,
  ExternalSettingChange,
  ProjectSettingsExternalChanges,
  ProjectSettingsExternalChangeRequest,
  SessionPermissionExternalChangeResponse,
  SessionPermissionExternalChangeRequest,
  // Story 60.1: representative agent residence
  RepresentativeOpenResponse,
  // Story 60.5: representative row summary
  RepresentativeSummary,
  // Story 63.2: Hami news
  RepresentativeNewsOutcome,
  RepresentativeNewsItem,
  RepresentativeNewsList,
  RepresentativeNewsPreview,
  RepresentativeNewsReadRequest,
  RepresentativeNewsReadResponse,
  // Story 63.5: a background Hami conversation from the side tab
  RepresentativeStartConversationRequest,
  RepresentativeStartConversationResponse,
  // BS-47: the representative's permission choice
  RepresentativePermission,
  REPRESENTATIVE_PERMISSION_SETTINGS,
  resolveRepresentativePermission,
  // Story BS-35: project relocation
  RelocationProvider,
  RelocationNoteLevel,
  RelocationNote,
  RelocationProviderSummary,
  RelocationBlockerReason,
  RelocationBlocker,
  RelocationPlanView,
  RelocationPlanRequest,
  RelocationApplyRequest,
  RelocationRejection,
  RelocationRejectionDetails,
  RelocationPlanResponse,
  RelocationStartResponse,
  RelocationJournalStatus,
  RelocationRecord,
  RelocationSettleProblem,
  RelocationNotUndoableReason,
  RelocationListResponse,
  RelocationForgetResponse,
  RelocationKind,
  RelocationWarning,
  ProjectRelocationProgressEvent,
  ProjectRelocatedEvent,
  ProjectRelocationFailedEvent,
  // SR-D v2 #15: reconnect catch-up of finished relocations
  RelocationFinishedEvent,
  RelocationEventsResponse,
  // RU-09.1.1 v2 #29: project created / deleted broadcast
  ProjectListChangeEvent,
} from './types/project.js';

// Story 5.1: SlashCommand types for command autocomplete
// Story 9.8: StarCommand, CommandsResponse types
// Story BS-19: side-effect / billing confirm list + name matcher
export { SlashCommand, StarCommand, CommandsResponse, SnippetItem } from './types/command.js';
export {
  SIDE_EFFECT_CONFIRM_COMMANDS,
  parseSlashCommandName,
  matchSideEffectCommand,
} from './types/command.js';

// User Preferences types (server-side settings)
export {
  CommandFavoriteEntry,
  UserPreferences,
  PromptHistoryData,
  DEFAULT_PREFERENCES,
  DEFAULT_PERMISSION_MODE,
  PreferencesApiResponse,
  TelegramSettings,
  TelegramSettingsApiResponse,
  UpdateTelegramSettingsRequest,
  WebPushSettings,
  WebPushSettingsApiResponse,
  WebPushSubscribeRequest,
  SupportedLanguage,
  SUPPORTED_LANGUAGES,
  PermissionSyncPolicy,
  resolveSessionPermissionMemory,
  resolveChainMaxItems,
  CLAUDE_TURN_LIMITS,
  ClaudeTurnLimitKey,
  isValidClaudeTurnLimit,
  NUMERIC_PREFERENCE_RANGES,
  NumericPreferenceRange,
  NumericPreferenceKey,
  isValidNumericPreference,
  resolveBackgroundWatchdogMinutes,
  resolveBackgroundStaleNoticeMinutes,
  resolveSdkIdleTimeoutMs,
  resolveSdkMaxResidentEngines,
  resolveChatTimeoutMs,
  resolveTransientAutoRetryLimit,
  resolveLargeFileThresholdMb,
  LARGE_FILE_THRESHOLD_MB_DEFAULT,
  LARGE_FILE_THRESHOLD_MB_MAX,
  DEFAULT_ASSISTANT_NAME,
  ASSISTANT_NAME_MAX_LENGTH,
  resolveAssistantName,
  resolveAssistantEnabled,
  HtmlPreviewAccess,
  HamiBubbleKind,
  SystemPromptSectionsResponse,
  ProjectSystemPromptResponse,
  CodexInstructionsSectionsResponse,
  CodexInstructionsPreviewResponse,
} from './types/preferences.js';

// Story 3.5: History types for Session History Loading
export {
  RawJSONLMessage,
  HistoryMessage,
  PaginationInfo,
  HistoryMessagesResponse,
  PaginationOptions,
  ContentBlock,
  TextContentBlock,
  ThinkingContentBlock,
  ToolUseContentBlock,
  ToolResultContentBlock,
  ImageContentBlock,
  DocumentContentBlock,
} from './types/history.js';

// Story 11.1: File System types for file read and directory list API
export * from './types/fileSystem.js';

// Story 34.1: System Browse types for directory-only system browse API (Epic 34)
export * from './types/systemBrowse.js';

// Story 12.1: BMad Status types for BMad Dashboard API
export * from './types/bmadStatus.js';

// Story 43.2: Methodology status envelope (unified methodology-status endpoint)
export * from './types/methodologyStatus.js';

// Story 42.1: GroveSpec status types for the unified methodology-status payload
export * from './types/grovespecStatus.js';
// GroveSpec 1.0: format 2 status types (the second member of the GroveSpec response family)
export * from './types/grovespecStatusV2.js';
// Story BS-52: moving a project onto a newer bundled GroveSpec
export * from './types/grovespecUpgrade.js';
// ISSUE-195: project archive (packed into one file, originals removed, restorable)
export * from './types/projectArchive.js';
// ISSUE-196: Codex image cleanup (pictures cut from finished Codex records)
export * from './types/codexImageCleanup.js';
// Story BS-54: moving a project onto a newer bundled WeaveDoc (and a schema-3 mine onto schema 4)
export * from './types/weavedocUpgrade.js';

// Story 45.1: WeaveDoc status types for the unified methodology-status payload
export * from './types/weavedocStatus.js';
export * from './types/weavedocRuntime.js';

// Story 55.5: story-catalog extraction (methodology asset, ex-queue namespace)
export { extractStoryNumbers, StoryCatalogInfo } from './utils/storyCatalog.js';
// RU-11.2 v2 verify27: one rule for prd.epicFilePattern (dashboard, catalog, settings preview)
export { epicFilePatternToRegExp } from './utils/bmadEpicFilePattern.js';

// Story 16.1: Git types (Epic 16)
export * from './types/git.js';

// Story 17.1: Terminal PTY types (Epic 17)
export * from './types/terminal.js';

// Story 20.1: Dashboard types
export * from './types/dashboard.js';

// Story 21.1: Board types (Epic 21)
export * from './types/board.js';
// Story 61.3: board badge judgment + card actions (shared by the board screen and the board tools)
export { statusMatches, statusName } from './utils/statusMatch.js';
export {
  BOARD_BADGE_RULES,
  BOARD_BADGE_IDS,
  BOARD_FALLBACK_BADGE_ID,
  BOARD_CARD_ACTION_IDS,
  resolveBoardBadgeId,
  boardCardActionsFor,
  boardCardActionPlan,
  boardIssueFile,
} from './utils/boardCardActions.js';
export type {
  BoardBadgeRule,
  BoardCardActionId,
  BoardCardAction,
  BoardCardActionContext,
  BoardCardActionPlan,
} from './utils/boardCardActions.js';

// Story 61.13: methodology dashboard next steps + actions (shared by the overview screens and
// the methodology tools)
export * from './utils/boardCategory.js';
export * from './utils/bmadNextSteps.js';
export * from './utils/grovespecTree.js';
export * from './utils/grovespecNextSteps.js';
export * from './utils/weavedocOffers.js';
export * from './utils/weavedocActions.js';
export * from './utils/weavedocOpenItems.js';
export * from './utils/weavedocArtifacts.js';
export * from './utils/weavedocBoard.js';
export * from './utils/weavedocIds.js';
export * from './utils/methodologyDashboardActions.js';
// ISSUE-193: the dashboard loop cards' derivations + generated runner sources (shared with the
// G2 accessory module, which offers the same loops on the glasses)
export * from './utils/hammocScriptSource.js';
export * from './utils/grovespecLoop.js';
// GroveSpec 1.0 (format 2): the next step and loop state read from the runtime's own answer
export * from './utils/grovespecV2.js';
export * from './utils/bmadLoop.js';

// RU-05.1 v2 #14: a project's folder name (project list cards, Hami lists, confirmation notices)
export * from './utils/projectFolderName.js';

// Logger types (shared between server and client)
export { LogLevel, parseLogLevel } from './types/logger.js';

// Story 28.0.5: Harness workbench shared types (Epic 28 common infra)
export * from './types/harness.js';

// Story 31.3: Observability — MCP call log + token attribution (Epic 31)
export * from './types/observability.js';

// Story 29.1: Markdown H2 split/append helpers (shared by server & client)
export {
  splitMarkdownByH2,
  appendMarkdownSections,
  createFenceState,
  advanceFenceState,
  MarkdownH2Section,
  MarkdownFenceState,
} from './utils/markdownSections.js';

// tool_result content sanitization (shared by server engines & client render)
export { sanitizeToolResultContent } from './utils/toolResultContent.js';

// Interrupt / empty-turn filler detection (shared by historyParser & MessageArea)
export { INTERRUPT_FILLER_TEXTS, isInterruptFillerText } from './utils/interruptFiller.js';

// Story 57.2: turn-end messages diff (server computes, client applies)
export {
  computeMessagesDiff,
  applyMessagesDiff,
  messagesEqual,
  wireEqual,
} from './utils/messagesDiff.js';
export type { MessagesSplice, MessagesDiff } from './utils/messagesDiff.js';

// Story 57.3: session-entry history window (server cuts, client groups/combines)
export {
  HISTORY_WINDOW_SIZE,
  getBaseUuid,
  computeTurnGroups,
  alignWindowStart,
  summarizeHistoryPrefix,
  cutHistoryWindow,
  sliceHistoryPrefix,
  toolBlockIdOf,
} from './utils/historyWindow.js';
export type { TurnGroup, HistoryPrefixSummary, HistoryWindowCut, HistoryPrefixPage } from './utils/historyWindow.js';
// Story 61.6: where an edited message's new branch starts (chat screen + MCP edit tool)
export { editBranchTarget } from './utils/editBranch.js';
export type { EditBranchTarget } from './utils/editBranch.js';
export {
  TASK_CHECKLIST_TOOLS,
  TASK_RESULT_PATTERNS,
  isTaskChecklistTool,
  isFailedTaskToolResult,
  normalizeTaskStatus,
  parseTaskListRows,
  replayTaskChecklist,
  buildTaskChecklistSnapshots,
  historyTaskKey,
  collectHistoryTaskToolCalls,
} from './utils/taskChecklist.js';
export type { TaskChecklistStatus, TaskChecklistRow, TaskToolCall } from './utils/taskChecklist.js';

// Codex async questions: answer format + open-question rule (server engine, history summary, client)
export {
  CODEX_ASYNC_QUESTION_TOOL,
  formatCodexAnswer,
  parseCodexAnswer,
  codexQuestionTitles,
  isCodexQuestion,
  findCodexAnswer,
  findCodexCardPicks,
  findCodexPick,
  findOpenCodexQuestions,
} from './utils/codexAsyncQuestion.js';
export type { CodexCardPick } from './utils/codexAsyncQuestion.js';

// Story 30.3: Harness Export/Import bundle DTOs
export * from './types/harnessBundle.js';

// Story 31.1: BMad core-config.yaml editor DTOs (Epic 31)
export * from './types/bmadCoreConfig.js';

// Story 31.2: SessionStart context-builder DTOs (Epic 31)
export * from './types/contextBuilder.js';

// Story 31.4: Plugin marketplace catalog DTOs (Epic 31)
export * from './types/marketplace.js';

// Story BS-8: Multi-account management DTOs (credential store + switch)
export * from './types/accounts.js';

// Story 49.1: Session backup domain contract — restic binary status, destination,
// secret-free settings summary, verify reasons (Epic 49)
export * from './types/backup.js';

// Story 50.1: Prompt scheduling — reservation ledger domain contract (Epic 50)
export * from './types/promptSchedule.js';

// ISSUE-193: G2 glasses accessory (Settings › Accessories › G2)
export * from './types/g2.js';

// Story 54.3: Script-runner hub surface (Epic 54)
export * from './types/scriptRunner.js';

// Disk-space monitor — low-space warnings and the runner's disk wait (2026-10-11)
export * from './types/diskSpace.js';

// Story BS-53: safe restart — restart without cutting running work
export * from './types/safeRestart.js';
