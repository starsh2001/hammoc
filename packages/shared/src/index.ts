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

// Story 1.7: CLI status types for CLI Status API
export * from './types/cli.js';

// Story 2.1: Auth types for Password Configuration
export {
  AuthConfig,
  PasswordValidationResult,
  MIN_PASSWORD_LENGTH,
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
  ProjectInfo,
  ProjectListResponse,
  PROJECT_ERRORS,
  CreateProjectRequest,
  CreateProjectResponse,
  DeleteProjectResponse,
  ValidatePathRequest,
  ValidatePathResponse,
  BmadVersionsResponse,
  ProjectSettings,
  UpdateProjectSettingsRequest,
  ProjectSettingsApiResponse,
  SetupBmadRequest,
  SetupBmadResponse,
} from './types/project.js';

// Story 5.1: SlashCommand types for command autocomplete
// Story 9.8: StarCommand, CommandsResponse types
export { SlashCommand, StarCommand, CommandsResponse, SnippetItem } from './types/command.js';

// User Preferences types (server-side settings)
export {
  CommandFavoriteEntry,
  UserPreferences,
  PromptHistoryData,
  DEFAULT_PREFERENCES,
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
  SystemPromptSectionsResponse,
  ProjectSystemPromptResponse,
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

// Story 15.1: Queue Runner types
export * from './types/queue.js';

// Story 15.1: Queue script parser
export { parseQueueScript, serializeQueueItems } from './utils/queueParser.js';

// Story 15.5: Queue template utilities
export { extractStoryNumbers, generateQueueFromTemplate } from './utils/queueTemplateUtils.js';

// Story 16.1: Git types (Epic 16)
export * from './types/git.js';

// Story 17.1: Terminal PTY types (Epic 17)
export * from './types/terminal.js';

// Story 20.1: Dashboard types
export * from './types/dashboard.js';

// Story 21.1: Board types (Epic 21)
export * from './types/board.js';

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
  MarkdownH2Section,
} from './utils/markdownSections.js';

// tool_result content sanitization (shared by server engines & client render)
export { sanitizeToolResultContent } from './utils/toolResultContent.js';

// Interrupt / empty-turn filler detection (shared by historyParser & MessageArea)
export { INTERRUPT_FILLER_TEXTS, isInterruptFillerText } from './utils/interruptFiller.js';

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
