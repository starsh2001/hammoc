/**
 * Story 61.1 — the coverage ledger of Epic 61 (decision 6, hard constraint 9). Every REST
 * route (method + full mounted path), every client→server realtime event, and every action
 * the client screen assembles into a prompt is linked to one of:
 *
 *   · tools    — Hammoc MCP tool(s) that do it (an existing tool, or a graded new one)
 *   · excluded — one of the seven decision-3 categories, with a one-line reason
 *
 * There is no third state (Story 61.11 — the epic ended with nothing "planned"): a new route
 * or event lands with its tool, or with the reason it stays out (decision 6).
 *
 * A tool that covers only some forms of a route lists the missing forms under `gaps`, each
 * with its own link (or the earlier decision that closed that form — `closedBy`).
 *
 * The ledger test (utils/__tests__/mcpCoverage.test.ts) scans app.ts, the mounted route
 * files and `ClientToServerEvents`; a route or event missing here fails it, and so does a
 * line here that no longer exists in code. Pure data — no imports from services.
 */

import type { HammocToolBundleId } from '@hammoc/shared';

export const EXCLUSION_CATEGORIES = [
  'security',
  'decision',
  'disconnect',
  'dev-only',
  'alternative',
  'browser-only',
  'infrastructure',
] as const;
export type ExclusionCategory = (typeof EXCLUSION_CATEGORIES)[number];

export interface CoverageLinks {
  tools?: readonly string[];
  excluded?: { category: ExclusionCategory; reason: string };
  /** An earlier decision that closed this form (gaps only — e.g. an Epic Out of Scope). */
  closedBy?: string;
}

export interface CoverageGap extends CoverageLinks {
  /** The form of the route/event the linked tools do not cover. */
  form: string;
}

export interface CoverageEntry extends CoverageLinks {
  gaps?: readonly CoverageGap[];
  note?: string;
}

export interface ClientAssembledAction extends CoverageLinks {
  /** Client component file that assembles the prompt (relative to packages/client/src). */
  surface: string;
  action: string;
}

// ── builders (keep the table one line per entry) ──

const tool = (...tools: string[]): CoverageLinks => ({ tools });
const excluded = (category: ExclusionCategory, reason: string): CoverageLinks => ({ excluded: { category, reason } });

// Recurring reasons.
const AUTH = 'Hammoc sign-in and password are the person\'s (decision 3)';
const ACCOUNT_LOGIN = 'Claude / Codex account sign-in and sign-out are the person\'s (decision 3)';
const FILES_ALT =
  "another project's files: read with the agent's own tools (find them via hammoc_project_asset_list) or hammoc_project_ask; change them in a new conversation there (hammoc_session_start) — decision 5";
const GIT_ALT =
  "another project's Git diff / writes: read diffs with the agent's own tools (find the project via hammoc_project_asset_list) or hammoc_project_ask; change in a new conversation there (hammoc_session_start) — repo hooks and checkpoints then apply (decision 5)";
const HARNESS_FILE_ALT =
  'generic harness file access reaches credentials and settings commands: use the target-specific tools and the agent\'s own file tools (decision 5)';
// Story 61.10 SM decision 5: the one settings-file form opened by dedicated tools.
const PERMISSIONS_FORM =
  'the permission rules of a settings file (`permissions`, its sub-key `defaultMode` included) are read by hammoc_harness_permissions_read and changed by hammoc_harness_permissions_update (only those key paths)';
const HOST_FOLDER_ALT =
  'host folder writes: hammoc_project_register creates a missing folder, hammoc_project_relocate moves a registered project (decision 5)';
const WEAVEDOC_READ_ALT =
  "a project's WeaveDoc search and a truth's evidence: run `weavedoc search` / `weavedoc truth evidence` there or read the mine's cards with the agent's own tools (find it via hammoc_project_asset_list), or ask with hammoc_project_ask (decision 5)";
// RU-05.1 v2 verify24 carry-over B: the workbench's skill-folder delete (RU-11.1.1 v2 verify29) has no MCP tool.
const SKILL_DELETE_ALT =
  "deleting a project / user skill folder: the agent removes `.claude/skills/<name>` or `~/.claude/skills/<name>` with its own file tools; hammoc_harness_item_delete deletes commands and agents only (decision 5)";
const TERMINAL_ALT = "terminals: the agent runs commands with its own shell tool (decision 3)";
const SERVE = 'serves bytes to the browser (decision 3)';
const SCREEN_SYNC = 'screen subscription / room / sync for a browser view (decision 3)';
const DEBUG = 'debug surface, mounted only in development or with test endpoints on (decision 3)';
const INFRA = 'infrastructure path, not a user action (decision 3)';
// Story 62.2 (Epic 62 decision 3 / Epic 61 decision 3): accepting or discarding a hand edit of
// a protected value is the person's acceptance itself — opened by no MCP tool.
const GUARDED_ANSWER =
  "a person's accept / discard of a protected value changed outside Hammoc, on the screen that shows it — the acceptance itself (Epic 62 decision 3)";
const PROMPT_HISTORY =
  "the chat input box's history and unsent draft — screen state kept on the server only to follow the person across devices; sent prompts are read with hammoc_session_history (decision 3)";

/**
 * REST routes. Keys are `METHOD /full/path` exactly as mounted (express path syntax).
 * HEAD at 61.1 had 259; the two `transcript-retention` lines came with the retention feature
 * (00531a3d) and link to Story 61.15's tools.
 */
export const ROUTE_COVERAGE: Readonly<Record<string, CoverageEntry>> = {
  // ── direct app.ts registrations ──
  'POST /mcp': excluded('infrastructure', 'the MCP transport itself (decision 3)'),
  'GET /mcp': excluded('infrastructure', 'the MCP transport itself (decision 3)'),
  'DELETE /mcp': excluded('infrastructure', 'the MCP transport itself (decision 3)'),
  'GET /health': excluded('infrastructure', INFRA),
  'GET /api/health': excluded('infrastructure', INFRA),
  'GET *': excluded('infrastructure', 'SPA fallback that serves the screen (decision 3)'),

  // ── auth.ts ──
  'POST /api/auth/login': excluded('security', AUTH),
  'GET /api/auth/status': excluded('security', AUTH),
  'POST /api/auth/setup': excluded('security', 'first-setup code and password are the person\'s (decision 3)'),
  'POST /api/auth/change-password': excluded('security', AUTH),
  'POST /api/auth/logout': excluded('security', AUTH),

  // ── cli.ts (mounted at /api) ──
  'GET /api/cli-status': tool('hammoc_engine_status'),
  'GET /api/codex-status': tool('hammoc_engine_status'),
  'POST /api/codex/install': tool('hammoc_codex_install'),
  'GET /api/codex-models': tool('hammoc_codex_models'),
  'GET /api/codex-usage': tool('hammoc_codex_usage'),
  'GET /api/codex-reset-credits': { ...tool('hammoc_codex_usage'), note: 'includeResetCredits: true' },
  'POST /api/codex-reset-credits/consume': tool('hammoc_codex_reset_credit_use'),
  // ISSUE-196: Codex image cleanup
  'GET /api/codex/image-cleanup/preview': tool('hammoc_codex_image_cleanup_preview'),
  'GET /api/codex/image-cleanup': tool('hammoc_codex_image_cleanup_preview'),
  'POST /api/codex/image-cleanup': tool('hammoc_codex_image_cleanup'),
  'POST /api/codex/image-cleanup/cancel': tool('hammoc_codex_image_cleanup_cancel'),

  // ── projects.ts ──
  'GET /api/projects': tool('hammoc_project_list'),
  'POST /api/projects': tool('hammoc_project_register'),
  'GET /api/projects/bmad-versions': tool('hammoc_project_methodology_options'),
  'GET /api/projects/methodology-bundles': tool('hammoc_project_methodology_options'),
  'POST /api/projects/:projectSlug/setup-bmad': tool('hammoc_project_methodology_install'),
  'POST /api/projects/:projectSlug/setup-methodology': tool('hammoc_project_methodology_install'),
  'POST /api/projects/:projectSlug/grovespec-upgrade': tool('hammoc_grovespec_upgrade'),
  'POST /api/projects/:projectSlug/weavedoc-upgrade': tool('hammoc_weavedoc_upgrade'),
  'GET /api/projects/:projectSlug/methodology-transition/preview': tool('hammoc_project_methodology_transition_preview'),
  'POST /api/projects/:projectSlug/transition-methodology': tool('hammoc_project_methodology_transition'),
  'POST /api/projects/:projectSlug/relocate/plan': tool('hammoc_project_relocate'),
  'POST /api/projects/:projectSlug/relocate': tool('hammoc_project_relocate'),
  'DELETE /api/projects/:projectSlug': tool('hammoc_project_delete'),
  'GET /api/projects/:projectSlug/archive/preview': tool('hammoc_project_archive_preview'),
  'POST /api/projects/:projectSlug/archive': tool('hammoc_project_archive'),
  'GET /api/projects/:projectSlug/settings': {
    ...tool('hammoc_project_settings_read'),
    gaps: [{ form: 'effectiveHammocTools / hammocToolCatalog (Hammoc tool bundles — Story 61.2)', ...tool('hammoc_harness_tool_bundles_read') }],
  },
  'POST /api/projects/:projectSlug/settings/external-change': excluded('decision', GUARDED_ANSWER),
  'GET /api/projects/:projectSlug/sessions/:sessionId/permission-external-change': excluded('decision', GUARDED_ANSWER),
  'POST /api/projects/:projectSlug/sessions/:sessionId/permission-external-change': excluded('decision', GUARDED_ANSWER),
  'PATCH /api/projects/:projectSlug/settings': {
    ...tool('hammoc_project_settings_update', 'hammoc_project_permission_settings_update'),
    gaps: [
      { form: 'hammocToolsOverride (Hammoc tool bundles — changed only by the 61.10 tool)', ...tool('hammoc_harness_tool_bundles_update') },
      {
        form: 'codexHookNoticeDismissed (hide the Codex hook approval notice)',
        ...excluded('decision', 'hiding it takes away the person\'s cue to judge pending Codex hooks — part of the hook-approval flow (decision 3)'),
      },
    ],
  },
  'GET /api/projects/:projectSlug/system-prompt': tool('hammoc_project_instructions_preview'),
  'GET /api/projects/:projectSlug/codex-instructions': tool('hammoc_project_instructions_preview'),
  'POST /api/projects/:projectSlug/open-explorer': excluded('browser-only', 'opens the OS file explorer on the person\'s screen (decision 3)'),
  'POST /api/projects/validate-path': tool('hammoc_project_validate_path'),

  // ── sessions.ts ──
  'GET /api/projects/:projectSlug/sessions': tool('hammoc_session_list'),
  'POST /api/projects/:projectSlug/sessions/delete-batch': tool('hammoc_session_delete'),
  'POST /api/projects/:projectSlug/sessions/read-all': tool('hammoc_session_mark_all_read'),
  'POST /api/projects/:projectSlug/sessions/kick-all-viewers': excluded('browser-only', 'disconnects browser viewers (decision 3)'),
  'POST /api/projects/:projectSlug/sessions/:sessionId/kick-viewers': excluded('browser-only', 'disconnects browser viewers (decision 3)'),
  'POST /api/projects/:projectSlug/sessions/cleanup-phantom': tool('hammoc_session_cleanup_phantom'),
  'POST /api/projects/:projectSlug/sessions/:sessionId/engine/mcp-reload': tool('hammoc_session_mcp_reload'),
  'POST /api/projects/:projectSlug/sessions/:sessionId/engine/restart': tool('hammoc_session_engine_restart'),
  'DELETE /api/projects/:projectSlug/sessions/:sessionId': tool('hammoc_session_delete'),
  'GET /api/projects/:projectSlug/sessions/:sessionId/export': tool('hammoc_session_export'),
  'PATCH /api/projects/:projectSlug/sessions/:sessionId/name': tool('hammoc_session_rename'),
  'PATCH /api/projects/:projectSlug/sessions/:sessionId/pin': tool('hammoc_session_pin'),
  'PUT /api/projects/:projectSlug/sessions/:sessionId/origin': excluded('browser-only', "a dashboard button's own record of the conversation it started — a tool's launch is a run the runner list already shows"),
  'DELETE /api/projects/:projectSlug/sessions/:sessionId/origin': excluded('browser-only', "the dashboard note's \"stop tracking\" — it only changes what that screen's button does next"),
  'GET /api/projects/:projectSlug/session-origins': excluded('browser-only', "the dashboard's \"already started\" note under its buttons — a tool reads conversations with hammoc_session_list and runs with hammoc_runner_list"),
  'GET /api/projects/:projectSlug/sessions/:sessionId/background-tasks': tool('hammoc_task_list'),
  'GET /api/projects/:projectSlug/sessions/:sessionId/background-tasks/:toolUseId/output': tool('hammoc_task_output'),
  'POST /api/projects/:projectSlug/sessions/:sessionId/background-tasks/:toolUseId/kill': tool('hammoc_task_kill'),
  'GET /api/projects/:projectSlug/sessions/:sessionId/prompt-history': excluded('browser-only', PROMPT_HISTORY),
  'PUT /api/projects/:projectSlug/sessions/:sessionId/prompt-history': excluded('browser-only', PROMPT_HISTORY),

  // ── commands.ts ──
  'GET /api/projects/:projectSlug/commands': tool('hammoc_project_commands_list'),

  // ── preferences.ts ──
  'GET /api/preferences/telegram': tool('hammoc_settings_read'),
  'PATCH /api/preferences/telegram': {
    ...tool('hammoc_notification_settings_update'),
    gaps: [
      { form: 'botToken / chatId fields (where alerts go)', ...excluded('security', 'the alert destination is the person\'s (decision 3)') },
      { form: 'baseUrl (where the links in an alert point)', ...excluded('security', 'a changed link base could send the person to another site — set by the person, like the destination (61.9 SM decision 4)') },
    ],
  },
  'POST /api/preferences/telegram/test': {
    ...tool('hammoc_notification_test'),
    gaps: [{ form: 'botToken / chatId overrides (test an unsaved destination)', ...excluded('security', 'sending to a destination other than the saved one is the person\'s (61.9 SM decision 4)') }],
  },
  'GET /api/preferences/webpush': tool('hammoc_settings_read'),
  'PATCH /api/preferences/webpush': tool('hammoc_notification_settings_update'),
  'POST /api/preferences/webpush/subscribe': excluded('browser-only', 'registers this browser for web push (decision 3)'),
  'DELETE /api/preferences/webpush/subscribe': excluded('browser-only', 'unregisters this browser from web push (decision 3)'),
  'POST /api/preferences/webpush/test': tool('hammoc_notification_test'),
  'GET /api/preferences/system-prompt': tool('hammoc_settings_instructions_template'),
  'GET /api/preferences/codex-instructions': tool('hammoc_settings_instructions_template'),
  'GET /api/preferences': {
    ...tool('hammoc_settings_read'),
    gaps: [{ form: 'hammocToolsDefault (Hammoc tool bundles — read by the 61.10 tool)', ...tool('hammoc_harness_tool_bundles_read') }],
  },
  'PATCH /api/preferences': {
    ...tool('hammoc_settings_update', 'hammoc_settings_permission_update', 'hammoc_settings_cli_path'),
    gaps: [
      { form: 'hammocToolsDefault (Hammoc tool bundles — changed only by the 61.10 tool)', ...tool('hammoc_harness_tool_bundles_update') },
      { form: "harnessLintRules (the harness lint panel's rule toggles)", ...tool('hammoc_harness_lint_rules_update') },
      { form: "observabilityTokenizer (the observability panel's approximation tokenizer)", ...tool('hammoc_harness_tokenizer_set') },
      { form: 'debugCliTrace / debugPtyDump / debugToolTrace / debugServerLogLevel / debugClientLogLevel', ...excluded('dev-only', 'diagnostics fields the screen shows only with HAMMOC_DEBUG; one records the raw PTY screen to a file (decision 3)') },
      { form: 'diffLayout', ...excluded('browser-only', "each browser's own diff layout — never synced across devices (decision 3)") },
      { form: '_systemPromptMigrated / _systemPromptMigrationDone / permissionSyncPolicy / onboardingComplete', ...excluded('infrastructure', 'internal markers Hammoc writes itself, not a setting a person changes (decision 3)') },
      { form: "lastPermissionMode / lastCodexApprovalPolicy / lastCodexSandboxPolicy (what 'latest' remembers from chat)", ...tool('hammoc_settings_permission_update') },
      { form: 'backgroundStopDelayMs / planModeBypassBehavior (no settings control writes them)', ...excluded('infrastructure', 'only the wholesale merge carries these fields — no screen sets them (61.9 AC 7)') },
      { form: 'telegram / webPush objects written wholesale', ...tool('hammoc_notification_settings_update') },
    ],
    note: 'split by grade: ordinary fields R2 (settings_update), permission fields R3 (settings_permission_update), cliBinaryPath (Claude CLI executable path) R4 (settings_cli_path); each tool takes only its allow-listed fields',
  },

  // ── account.ts / accounts.ts ──
  'GET /api/account': tool('hammoc_account_info'),
  'POST /api/account/refresh': { ...tool('hammoc_account_info'), note: 'refresh: true' },
  'GET /api/account/usage': tool('hammoc_usage_status'),
  'POST /api/account/usage/refresh': { ...tool('hammoc_usage_status'), note: 'the tool always probes live' },
  'GET /api/accounts': tool('hammoc_account_info'),
  'POST /api/accounts/switch': excluded('security', 'switching the signed-in account is the person\'s (decision 3)'),
  'POST /api/accounts/reconcile': tool('hammoc_accounts_reconcile'),
  'DELETE /api/accounts/:key': excluded('security', 'deleting a saved account is the person\'s (decision 3)'),

  // ── fileSystem.ts ──
  'POST /api/projects/:projectSlug/fs/html-preview': excluded('browser-only', 'HTML preview for the screen (decision 3)'),
  'GET /api/html-preview-assets/:token/*': excluded('browser-only', 'relative CSS/images of the HTML preview, behind a per-preview token (RU-12.2 v2 #22)'),
  'GET /api/projects/:projectSlug/fs/read': excluded('alternative', FILES_ALT),
  'GET /api/projects/:projectSlug/fs/raw': excluded('browser-only', SERVE),
  'GET /api/projects/:projectSlug/fs/list': excluded('alternative', FILES_ALT),
  'GET /api/projects/:projectSlug/fs/locate': excluded('browser-only', 'resolves a clicked chat link to a file or folder for the screen (Story BS-48)'),
  'POST /api/projects/:projectSlug/fs/html-preview/revoke': excluded('browser-only', "the editor takes back a closed HTML preview's asset grant (Story BS-49)"),
  'POST /api/projects/:projectSlug/fs/network-grant': excluded('security', "opening a network share past its block is the person's, after a warning (Story BS-49)"),
  'GET /api/projects/:projectSlug/external-image': excluded('security', "showing an external image past the CSP is the person's, after a warning (Story BS-49)"),
  'GET /api/projects/:projectSlug/fs/tree': excluded('alternative', FILES_ALT),
  'GET /api/projects/:projectSlug/fs/search': excluded('alternative', FILES_ALT),
  'PUT /api/projects/:projectSlug/fs/write': excluded('alternative', FILES_ALT),
  'POST /api/projects/:projectSlug/fs/create': excluded('alternative', FILES_ALT),
  'DELETE /api/projects/:projectSlug/fs/delete': excluded('alternative', FILES_ALT),
  'PATCH /api/projects/:projectSlug/fs/rename': excluded('alternative', FILES_ALT),
  'POST /api/projects/:projectSlug/fs/copy': excluded('alternative', FILES_ALT),
  'POST /api/projects/:projectSlug/fs/upload': excluded('browser-only', 'multipart upload from the browser (decision 3)'),

  // ── bmadStatus.ts / methodologyStatus.ts ──
  // bmad-status is methodology-status's BMad branch (same provider) — one tool covers both.
  'GET /api/projects/:projectSlug/bmad-status': tool('hammoc_methodology_status'),
  'GET /api/projects/:projectSlug/story-catalog': tool('hammoc_methodology_story_catalog'),
  'GET /api/projects/:projectSlug/methodology-status': {
    ...tool('hammoc_project_asset_list', 'hammoc_methodology_status'),
    note: 'hammoc_project_asset_list carries the summary (documents, epics, nodes, counts); hammoc_methodology_status only the detail the summary leaves out',
  },
  'GET /api/projects/:projectSlug/grovespec/review-evidence/:nodeId': tool('hammoc_grovespec_review_evidence'),
  // WeaveDoc 0.12.0 on-demand runtime reads (dashboard search, a truth's evidence).
  'GET /api/projects/:projectSlug/weavedoc/search': excluded('alternative', WEAVEDOC_READ_ALT),
  'GET /api/projects/:projectSlug/weavedoc/truths/:truthId/evidence': excluded('alternative', WEAVEDOC_READ_ALT),

  // ── git.ts ──
  'GET /api/projects/:projectSlug/git/status': tool('hammoc_git_status'),
  'GET /api/projects/:projectSlug/git/log': tool('hammoc_git_log'),
  'GET /api/projects/:projectSlug/git/branches': tool('hammoc_git_branches'),
  'GET /api/projects/:projectSlug/git/diff': excluded('alternative', GIT_ALT),
  'POST /api/projects/:projectSlug/git/init': excluded('alternative', GIT_ALT),
  'POST /api/projects/:projectSlug/git/stage': excluded('alternative', GIT_ALT),
  'POST /api/projects/:projectSlug/git/unstage': excluded('alternative', GIT_ALT),
  'POST /api/projects/:projectSlug/git/commit': excluded('alternative', GIT_ALT),
  'POST /api/projects/:projectSlug/git/push': excluded('alternative', GIT_ALT),
  'POST /api/projects/:projectSlug/git/pull': excluded('alternative', GIT_ALT),
  'POST /api/projects/:projectSlug/git/checkout': excluded('alternative', GIT_ALT),
  'POST /api/projects/:projectSlug/git/branch': excluded('alternative', GIT_ALT),

  // ── dashboard.ts / representative.ts ──
  'GET /api/dashboard/status': tool('hammoc_dashboard_status'),
  'POST /api/representative/open': excluded('browser-only', 'opening Hami\'s screen creates the home only when a person opens it (decision 3, Epic 60 hard constraint 6)'),
  'GET /api/representative/summary': tool('hammoc_overview'),
  'GET /api/representative/news': {
    ...tool('hammoc_overview', 'hammoc_dashboard_status'),
    note: "stopped and ended runs are hammoc_overview, conversations that ended while nobody watched are hammoc_dashboard_status's unreadSessionCount — which items a person has read is that person's screen record",
  },
  'GET /api/representative/news/preview': tool('hammoc_session_history', 'hammoc_runner_status'),
  'POST /api/representative/news/read': {
    ...tool('hammoc_session_mark_all_read'),
    gaps: [{ form: "one item · a runner item's read", ...excluded('browser-only', "a person reading Hami's news — reading is the person's explicit act (Epic 63 hard constraint 3)") }],
  },
  'POST /api/representative/conversations': excluded('browser-only', "a person hands Hami a new job from the side tab or the project list's Hami card — the person's own message under Hami's settings (Epic 63 decision 9); a model reaches another project with hammoc_project_ask or hammoc_session_start"),

  // ── board.ts ──
  'GET /api/projects/:projectSlug/board': tool('hammoc_board_list'),
  'GET /api/projects/:projectSlug/board/next-num': tool('hammoc_board_list'),
  'GET /api/projects/:projectSlug/board/issues': tool('hammoc_board_list'),
  'POST /api/projects/:projectSlug/board/issues': tool('hammoc_board_issue_create'),
  'PATCH /api/projects/:projectSlug/board/issues/:issueId': tool('hammoc_board_update'),
  'DELETE /api/projects/:projectSlug/board/issues/:issueId': tool('hammoc_board_issue_delete'),
  'GET /api/projects/:projectSlug/board/issues-legacy-count': tool('hammoc_board_list'),
  'POST /api/projects/:projectSlug/board/issues-migrate': tool('hammoc_board_issues_migrate'),
  'PATCH /api/projects/:projectSlug/board/stories/:storyId': tool('hammoc_board_story_status'),
  'POST /api/projects/:projectSlug/board/issues/:issueId/attachments': excluded('browser-only', 'multipart attachment upload from the browser (decision 3)'),
  'GET /api/projects/:projectSlug/board/issues/:issueId/attachments': tool('hammoc_board_issue_read'),
  'GET /api/projects/:projectSlug/board/issues/:issueId/attachments/:filename': excluded('browser-only', SERVE),
  'DELETE /api/projects/:projectSlug/board/issues/:issueId/attachments/:filename': tool('hammoc_board_attachment_delete'),

  // ── scriptRunner.ts / scriptRunnerGlobal.ts ──
  'GET /api/projects/:projectSlug/runner/instances': tool('hammoc_runner_list'),
  'GET /api/projects/:projectSlug/runner/last-logs': { ...tool('hammoc_runner_list'), note: 'each row carries lastLog' },
  'POST /api/projects/:projectSlug/runner/instances': tool('hammoc_runner_spawn'),
  'GET /api/projects/:projectSlug/runner/instances/:instanceId': tool('hammoc_runner_status'),
  'GET /api/projects/:projectSlug/runner/instances/:instanceId/source': tool('hammoc_runner_instance_source'),
  'POST /api/projects/:projectSlug/runner/instances/:instanceId/pause': tool('hammoc_runner_pause'),
  'POST /api/projects/:projectSlug/runner/instances/:instanceId/resume': tool('hammoc_runner_resume'),
  'POST /api/projects/:projectSlug/runner/instances/:instanceId/abort': tool('hammoc_runner_stop'),
  'DELETE /api/projects/:projectSlug/runner/instances/:instanceId': tool('hammoc_runner_instance_delete'),
  'POST /api/projects/:projectSlug/runner/instances/:instanceId/release-session': tool('hammoc_runner_release_session'),
  'POST /api/projects/:projectSlug/runner/dry-run': tool('hammoc_runner_dry_run'),
  'POST /api/projects/:projectSlug/runner/restore-failures/:instanceId/release': tool('hammoc_runner_restore_failure_release'),
  'GET /api/projects/:projectSlug/runner/scripts': tool('hammoc_runner_script_list'),
  'POST /api/projects/:projectSlug/runner/scripts': tool('hammoc_runner_script_create'),
  'GET /api/projects/:projectSlug/runner/scripts/:name': tool('hammoc_runner_script_read'),
  'PUT /api/projects/:projectSlug/runner/scripts/:name': tool('hammoc_runner_script_update'),
  'DELETE /api/projects/:projectSlug/runner/scripts/:name': tool('hammoc_runner_script_delete'),
  'GET /api/runner/runs': {
    ...tool('hammoc_overview', 'hammoc_runner_list'),
    note: "Hami's runs page: in progress / stopped / recently ended across projects is hammoc_overview; a project's rows with their stop and end times are hammoc_runner_list",
  },

  // ── images.ts ──
  'GET /api/projects/:projectSlug/sessions/:sessionId/images/:filename': excluded('browser-only', SERVE),

  // ── harness.ts ──
  'GET /api/harness/list': excluded('alternative', HARNESS_FILE_ALT),
  'GET /api/harness/read': { ...excluded('alternative', HARNESS_FILE_ALT), note: PERMISSIONS_FORM },
  'PUT /api/harness/write': { ...excluded('alternative', HARNESS_FILE_ALT), note: PERMISSIONS_FORM },
  'POST /api/harness/patch-structured': { ...excluded('alternative', HARNESS_FILE_ALT), note: PERMISSIONS_FORM },
  'GET /api/harness/plugins': tool('hammoc_harness_plugins_list'),
  'POST /api/harness/plugins/toggle': tool('hammoc_harness_plugin_toggle'),
  'POST /api/harness/skills/bundled-toggle': tool('hammoc_harness_bundled_skill_toggle'),
  'POST /api/harness/skills/copy': tool('hammoc_harness_item_copy'),
  'GET /api/harness/skills': tool('hammoc_harness_items_list'),
  'GET /api/harness/skills/:name/bundle/*': tool('hammoc_harness_item_read'),
  'PUT /api/harness/skills/:name/bundle/*': tool('hammoc_harness_skill_file_write'),
  'GET /api/harness/skills/:name': tool('hammoc_harness_item_read'),
  'PUT /api/harness/skills/:name': tool('hammoc_harness_body_update', 'hammoc_harness_item_write'),
  'DELETE /api/harness/skills/:name': excluded('alternative', SKILL_DELETE_ALT),
  'POST /api/harness/mcps/copy': tool('hammoc_harness_mcp_server_copy'),
  'GET /api/harness/mcps': tool('hammoc_harness_mcp_servers_read'),
  'GET /api/harness/mcps/:name': tool('hammoc_harness_mcp_servers_read'),
  'PUT /api/harness/mcps/:name': tool('hammoc_harness_mcp_server_write'),
  'DELETE /api/harness/mcps/:name': tool('hammoc_harness_mcp_server_delete'),
  'POST /api/harness/hooks/copy': tool('hammoc_harness_hook_copy'),
  'POST /api/harness/hooks': tool('hammoc_harness_hook_write'),
  'GET /api/harness/hooks': tool('hammoc_harness_hooks_read'),
  'GET /api/harness/hooks/:event/:groupIndex/:hookIndex': tool('hammoc_harness_hooks_read'),
  'PUT /api/harness/hooks/:event/:groupIndex/:hookIndex': tool('hammoc_harness_hook_write'),
  'DELETE /api/harness/hooks/:event/:groupIndex/:hookIndex': tool('hammoc_harness_hook_delete'),
  'POST /api/harness/commands/copy-directory': tool('hammoc_harness_item_copy'),
  'POST /api/harness/commands/copy': tool('hammoc_harness_item_copy'),
  'POST /api/harness/commands/replace-secret-with-env-ref': tool('hammoc_harness_secret_env_ref'),
  'POST /api/harness/commands': tool('hammoc_harness_item_write'),
  'GET /api/harness/commands': tool('hammoc_harness_items_list'),
  'GET /api/harness/commands/*': tool('hammoc_harness_item_read'),
  'PUT /api/harness/commands/*': tool('hammoc_harness_body_update', 'hammoc_harness_item_write'),
  'DELETE /api/harness/commands/*': tool('hammoc_harness_item_delete'),
  'POST /api/harness/agents/copy': tool('hammoc_harness_item_copy'),
  'POST /api/harness/agents/replace-secret-with-env-ref': tool('hammoc_harness_secret_env_ref'),
  'POST /api/harness/agents': tool('hammoc_harness_item_write'),
  'GET /api/harness/agents': tool('hammoc_harness_items_list'),
  'GET /api/harness/agents/:name': tool('hammoc_harness_item_read'),
  'PUT /api/harness/agents/:name': tool('hammoc_harness_body_update', 'hammoc_harness_item_write'),
  'DELETE /api/harness/agents/:name': tool('hammoc_harness_item_delete'),
  'GET /api/harness/output-styles': tool('hammoc_harness_output_styles_list'),
  'PUT /api/harness/output-styles/active': tool('hammoc_harness_output_style_apply'),
  'GET /api/harness/transcript-retention': tool('hammoc_harness_transcript_retention_read'),
  'PUT /api/harness/transcript-retention': tool('hammoc_harness_transcript_retention_set'),
  'POST /api/harness/engine-json/normalize': excluded('decision', "removes the person's comments from a file the engine skips — the person confirms it in the harness panel (RU-10.1.2 v2 #18)"),
  'GET /api/harness/claude-md': tool('hammoc_harness_claude_md_read'),
  'PUT /api/harness/claude-md': tool('hammoc_harness_claude_md_write'),
  'POST /api/harness/claude-md': tool('hammoc_harness_claude_md_write'),
  'GET /api/harness/share-scope': tool('hammoc_harness_share_scope'),
  'POST /api/harness/share-scope/:projectSlug/append-gitignore': {
    ...tool('hammoc_harness_gitignore_local_pattern'),
    gaps: [{ form: "any pattern other than the screen's one local-file pattern", ...excluded('decision', 'the screen only ever adds that one pattern; any other could take a harness file the person shares out of git (61.10 SM decision 7)') }],
  },
  'GET /api/harness/lint': tool('hammoc_harness_lint'),
  'GET /api/harness/onboarding-status': tool('hammoc_harness_onboarding_status'),
  'GET /api/harness/codex-hooks': tool('hammoc_harness_codex_hooks_read'),
  'POST /api/harness/codex-hooks/approve': excluded('decision', 'approving a Codex project hook is the person\'s (BS-40, decision 3)'),
  'POST /api/harness/codex-hooks/revoke': tool('hammoc_harness_codex_hook_revoke'),
  'POST /api/harness/codex-hooks/trust-project': excluded('decision', 'trusting a Codex project is the person\'s (BS-40, decision 3)'),
  'POST /api/harness/bundle/export': excluded('browser-only', 'harness bundle ZIP download (decision 3)'),
  'POST /api/harness/bundle/import/preview': excluded('browser-only', 'harness bundle ZIP upload (decision 3)'),
  'POST /api/harness/bundle/import/apply': excluded('browser-only', 'harness bundle ZIP upload (decision 3)'),
  'GET /api/harness/bundle/plugin-deps': { ...tool('hammoc_harness_plugins_list'), note: "the enabled plugins' dependency list — the same service function, returned with the plugin list" },
  'GET /api/harness/bmad-config/:projectSlug': tool('hammoc_harness_bmad_config_read'),
  'PUT /api/harness/bmad-config/:projectSlug/raw': tool('hammoc_harness_bmad_config_update'),
  'PATCH /api/harness/bmad-config/:projectSlug': tool('hammoc_harness_bmad_config_update'),
  'GET /api/harness/context-builder/:projectSlug': tool('hammoc_harness_context_builder_read'),
  'POST /api/harness/context-builder/:projectSlug/disable': tool('hammoc_harness_context_builder_write'),
  'PUT /api/harness/context-builder/:projectSlug': tool('hammoc_harness_context_builder_write'),
  'POST /api/harness/context-builder/:projectSlug/external-change': excluded('decision', GUARDED_ANSWER),
  'GET /api/harness/observability/tokenizer-pref': tool('hammoc_harness_observability'),
  'PUT /api/harness/observability/tokenizer-pref': tool('hammoc_harness_tokenizer_set'),
  'GET /api/harness/observability/:projectSlug/mcp-calls': tool('hammoc_harness_observability'),
  'GET /api/harness/observability/:projectSlug/token-attribution': tool('hammoc_harness_observability'),
  'POST /api/harness/observability/:projectSlug/exact-count': tool('hammoc_harness_token_count_exact'),
  'GET /api/harness/marketplace/:projectSlug/catalog': tool('hammoc_harness_marketplace_catalog'),

  // ── snippets.ts ──
  // RU-05.1 v2 #12: every snippet tool takes `projectSlug` — another project's project scope is the same tool.
  'GET /api/snippets': tool('hammoc_snippet_list'),
  'POST /api/snippets/copy': tool('hammoc_snippet_copy'),
  'POST /api/snippets/resolve': tool('hammoc_snippet_expand'),
  'GET /api/snippets/:scope/:name': tool('hammoc_snippet_read'),
  'POST /api/snippets/:scope/:name': tool('hammoc_snippet_create'),
  'PUT /api/snippets/:scope/:name': {
    ...tool('hammoc_snippet_update'),
    gaps: [{ form: 'a name with no file yet (the screen creates it)', ...tool('hammoc_snippet_create') }],
  },
  'DELETE /api/snippets/:scope/:name': tool('hammoc_snippet_delete'),

  // ── systemBrowse.ts / diskSpace.ts ──
  'GET /api/system/browse': tool('hammoc_project_browse_folders'),
  'POST /api/system/browse/mkdir': excluded('alternative', HOST_FOLDER_ALT),
  'POST /api/system/browse/rename': excluded('alternative', HOST_FOLDER_ALT),
  'GET /api/system/disk-space': tool('hammoc_server_status'),

  // ── backup.ts ──
  'GET /api/backup/status': tool('hammoc_backup_status'),
  'POST /api/backup/binary': { ...tool('hammoc_backup_binary_path'), note: 'manual binary path — R4 (an executable Hammoc runs)' },
  'POST /api/backup/binary/install': tool('hammoc_backup_install'),
  'POST /api/backup/binary/rescan': tool('hammoc_backup_binary_rescan'),
  'POST /api/backup/connector/install': tool('hammoc_backup_install'),
  'POST /api/backup/nas/host-key': { ...tool('hammoc_backup_set_destination'), note: 'the host-key pin flow (confirmHostKeyFingerprint)' },
  'POST /api/backup/gdrive/login': excluded('security', 'the person signs in to their Google account on the google-drive card (BS-50) — the AI cannot sign in for them'),
  'POST /api/backup/gdrive/login/:loginId/poll': excluded('security', 'the google-drive card waits for the person\'s Google sign-in (BS-50)'),
  'DELETE /api/backup/gdrive/login/:loginId': excluded('security', 'the person cancels their Google sign-in on the google-drive card (BS-50)'),
  'POST /api/backup/gdrive/folders': excluded('security', 'the person picks a folder after their Google sign-in on the google-drive card (BS-50)'),
  'POST /api/backup/gdrive/folder': excluded('security', 'the person creates a folder in their Google Drive on the google-drive card (BS-50)'),
  'PUT /api/backup/destination': tool('hammoc_backup_set_destination'),
  'DELETE /api/backup/destination': tool('hammoc_backup_disconnect'),
  'POST /api/backup/verify': tool('hammoc_backup_verify'),
  'GET /api/backup/password': excluded('security', 'showing the backup repository password is the person\'s (decision 3)'),
  'POST /api/backup/password/acknowledge': excluded('security', 'the person confirms they stored the repository password they were shown (decision 3)'),
  'PUT /api/backup/enabled': tool('hammoc_backup_configure'),
  'POST /api/backup/run': tool('hammoc_backup_run'),
  'POST /api/backup/run/cancel': tool('hammoc_backup_cancel'),
  'PUT /api/backup/targets': tool('hammoc_backup_targets_update'),
  'PUT /api/backup/schedule': tool('hammoc_backup_configure'),
  'GET /api/backup/snapshots': tool('hammoc_backup_snapshots'),
  'GET /api/backup/snapshots/diff': tool('hammoc_backup_snapshot_diff'),
  'POST /api/backup/restore': excluded('decision', 'a restore overwrites or writes files — the person decides (decision 3)'),
  'POST /api/backup/restore/cancel': { ...tool('hammoc_backup_cancel'), note: 'the same cancel as a backup round — operation-agnostic' },
  'POST /api/backup/reconnect': excluded('security', 'reconnecting takes the existing repository password (decision 3)'),
  'POST /api/backup/reconnect/discover': excluded('security', 'the first step of reconnecting with the existing repository password, and it lists folders under any host path (61.9 SM decision 10)'),
  'POST /api/backup/loss-alert/ack': tool('hammoc_backup_loss_alert_ack'),
  'POST /api/backup/loss-detection-failure/dismiss': excluded('decision', 'dismissing it takes away the person\'s cue that some backups were never checked for mass loss — the notice exists so the person sees it (RU-13.4 v2 #12, decision 3)'),
  'POST /api/backup/capacity/refresh': tool('hammoc_backup_capacity_refresh'),
  'PUT /api/backup/capacity/threshold': tool('hammoc_backup_capacity_threshold'),
  'GET /api/backup/maintenance-guidance': tool('hammoc_backup_maintenance_guidance'),
  'GET /api/backup/setup-input/:sessionId': {
    ...tool('hammoc_backup_status'),
    note: 'backup_status reports the card pending in the calling conversation',
    gaps: [{ form: "another conversation's pending card", ...excluded('browser-only', "that conversation's screen reads it to draw its card; the card's work is the person's (61.9 SM decision 11)") }],
  },
  'POST /api/backup/setup-input/:sessionId/resolve': excluded('security', 'the person takes down the secret-input card after typing the secret (decision 3)'),

  // ── confirmations.ts (Story 64.2) ──
  // RU-05.1 v2 #13 (replaces Epic 64 decision 14 here): a target's own read tool cannot tell a
  // denied card from an open one, so the outcome is read by card id.
  'GET /api/confirmations/:sessionId': {
    ...tool('hammoc_confirmation_status'),
    note: "one card by the id the raising tool's result carries, for a conversation that was handed it — the screen reads all of its conversation's cards to draw them",
  },
  'GET /api/confirmations/:sessionId/:cardId/source': excluded('browser-only', 'the card shows a person the edited code (and the long input values) they approve — the AI that sent them already has them (Epic 64 decision 14)'),

  // ── promptSchedule.ts ──
  'GET /api/prompt-schedules': tool('hammoc_schedule_list'),
  // Story 64.5: another project's existing conversation — the same tool, after a person's confirmation card.
  'POST /api/prompt-schedules': tool('hammoc_schedule_create'),
  'GET /api/prompt-schedules/auto-resume-decision': tool('hammoc_schedule_auto_resume_status'),
  'POST /api/prompt-schedules/:id/cancel': {
    ...tool('hammoc_schedule_cancel'),
    gaps: [{ form: 'a reservation the caller neither created nor is targeted by', ...tool('hammoc_schedule_cancel_any') }],
  },

  // ── relocations.ts ──
  'GET /api/relocations': tool('hammoc_project_relocation_list'),
  'GET /api/relocations/events': excluded('browser-only', "a reconnecting browser's catch-up of the relocation socket events it missed — a tool waits on its own move with hammoc_project_relocate"),
  'POST /api/relocations/:journalId/undo': tool('hammoc_project_relocate'),
  'DELETE /api/relocations/:journalId/backup': tool('hammoc_project_relocation_backup_delete'),

  // ── projectArchives.ts (ISSUE-195) ──
  'GET /api/project-archives': tool('hammoc_project_archive_list'),
  'POST /api/project-archives/:archiveId/restore': tool('hammoc_project_archive_restore'),
  'DELETE /api/project-archives/:archiveId': tool('hammoc_project_archive_delete'),

  // ── g2.ts (ISSUE-193 — Settings › Accessories › G2) ──
  'GET /api/g2': excluded('browser-only', 'the G2 accessory settings screen\'s own status poll (relay state, connected glasses); turning the accessory on is the person\'s'),
  'PUT /api/g2': excluded('security', 'turning the G2 accessory on opens a remote way into this Hammoc, and the relay address decides where it leads — both are the person\'s'),
  'POST /api/g2/soniox': excluded('security', 'the person enters their Soniox API key on the G2 settings screen'),
  'POST /api/g2/soniox/verify': excluded('security', 'checks the person\'s saved Soniox API key on the G2 settings screen'),
  'DELETE /api/g2/soniox': excluded('security', 'the person removes their Soniox API key on the G2 settings screen'),
  'GET /api/g2/pairing': excluded('security', 'the pairing QR holds the E2E key that lets a phone drive this Hammoc — shown only to the person on the settings screen'),
  'POST /api/g2/identity/reset': excluded('security', 'new pairing keys cut off every paired phone — the person\'s call on the G2 settings screen'),

  // ── server.ts ──
  'GET /api/server/info': tool('hammoc_server_status'),
  'POST /api/server/restart': excluded('disconnect', 'a restart cuts every conversation, the caller\'s included (decision 3)'),
  'GET /api/server/check-update': { ...tool('hammoc_server_status'), note: 'checkUpdate: true — the route\'s local-IP gate does not apply to a call from a session on this host (61.9 SM decision 7)' },
  'POST /api/server/update': excluded('disconnect', 'an update restarts the server and cuts every conversation (decision 3)'),
  'GET /api/server/build-status': tool('hammoc_server_status'),
  // Story BS-53: the safe restart ends in a restart too — it cuts the calling conversation's turn
  // or tells it to stop (decision 3); the plan's read only serves the screen that runs it.
  'GET /api/server/safe-restart': excluded('disconnect', 'the plan it reads only leads to a restart, which cuts every conversation (decision 3)'),
  'GET /api/server/safe-restart/activity': excluded('disconnect', 'counts what an immediate restart would cut — only the restart screen asks before restarting (decision 3)'),
  'POST /api/server/safe-restart': excluded('disconnect', 'a safe restart asks every running conversation, the caller\'s included, to stop, then restarts (decision 3)'),
  'POST /api/server/safe-restart/cancel': excluded('disconnect', 'part of the safe restart, which restarts the server (decision 3)'),
  'POST /api/server/safe-restart/now': excluded('disconnect', 'restarts the server at once and cuts every conversation (decision 3)'),
  'POST /api/server/safe-restart/stop-turn': excluded('disconnect', 'part of the safe restart, which restarts the server (decision 3)'),

  // ── config.ts ──
  'POST /api/config/api-key': excluded('security', 'saving the Anthropic API key is the person\'s (decision 3)'),

  // ── debug.ts ──
  'POST /api/debug/log': excluded('dev-only', DEBUG),
  'POST /api/debug/kill-ws': excluded('dev-only', DEBUG),
  'POST /api/debug/fail-next-chain-item': excluded('dev-only', DEBUG),
  'POST /api/debug/runner-own': excluded('dev-only', DEBUG),
  'POST /api/debug/runner-release': excluded('dev-only', DEBUG),
};

/** Client → server realtime events (`ClientToServerEvents`). */
export const EVENT_COVERAGE: Readonly<Record<string, CoverageEntry>> = {
  'chat:send': {
    ...tool('hammoc_session_start'),
    gaps: [
      { form: 'send to an existing conversation right away (images, model, effort)', ...tool('hammoc_session_send') },
      { form: 'edit a message into a new branch (resumeSessionAt)', ...tool('hammoc_session_edit_branch') },
      { form: 'fork from a message (forkSession)', ...tool('hammoc_session_fork') },
      { form: 'fork a Codex conversation (latest point only)', closedBy: 'Story 55.3 — the runner fork is Claude-only (recorded as a gap by Story 61.12)' },
    ],
    note: 'the payload also carries rewindToMessageUuid, which no screen sends today (file rewind goes through session:rewind-files)',
  },
  'chat:abort': {
    ...tool('hammoc_session_stop'),
    note: 'the same action — both run stopSessionTurn (stop the turn, clear its queue, drop its failure records); no screen stops a turn and keeps its queue',
  },
  'permission:respond': excluded('decision', 'answering an approval or question card is the person\'s (hard constraint 2)'),
  'permission:mode-change': {
    ...tool('hammoc_session_permission_mode'),
    note: "Claude conversations only — a Codex conversation's approval × sandbox rides each message and the server keeps no per-conversation value",
  },
  'session:join': excluded('browser-only', SCREEN_SYNC),
  'session:leave': excluded('browser-only', SCREEN_SYNC),
  'presence:report': excluded('browser-only', "this browser's own screen state — which conversation it shows and whether a person is at it (Story 63.1)"),
  'connection:probe': excluded('infrastructure', "a screen resume's round-trip check that the connection is alive — connection upkeep, not a person's action (Story 66.1)"),
  'connection:resume-report': excluded('infrastructure', "a screen resume's timing report, written to the server log — connection diagnostics, not a person's action (Story 66.1)"),
  'stream:resync': excluded('browser-only', SCREEN_SYNC),
  'stream:load-prefix': excluded('browser-only', SCREEN_SYNC),
  'cli:request-screen-frame': excluded('browser-only', SCREEN_SYNC),
  'cli:debug-log': excluded('dev-only', 'development log relay (decision 3)'),
  'project:join': excluded('browser-only', SCREEN_SYNC),
  'project:leave': excluded('browser-only', SCREEN_SYNC),
  'terminal:create': excluded('alternative', TERMINAL_ALT),
  'terminal:input': excluded('alternative', TERMINAL_ALT),
  'terminal:resize': excluded('alternative', TERMINAL_ALT),
  'terminal:ack': excluded('alternative', TERMINAL_ALT),
  'terminal:close': excluded('alternative', TERMINAL_ALT),
  'terminal:list': excluded('alternative', TERMINAL_ALT),
  'terminal:access:request': excluded('alternative', TERMINAL_ALT),
  'dashboard:subscribe': excluded('browser-only', SCREEN_SYNC),
  'dashboard:unsubscribe': excluded('browser-only', SCREEN_SYNC),
  'decisions:subscribe': excluded('browser-only', SCREEN_SYNC),
  'decisions:unsubscribe': excluded('browser-only', SCREEN_SYNC),
  'decisions:respond': excluded('decision', 'answering an approval, question or human confirmation card is the person\'s (hard constraint 2, Epic 64 hard constraint 1)'),
  'chat:steer': tool('hammoc_session_steer'),
  'codex:writer-lock:retry': excluded('decision', "ending another program's process holding a Codex conversation is the person's confirmed choice on the error card (RU-08 v2 #19 owner decision)"),
  'chain:add': {
    ...tool('hammoc_chain_push', 'hammoc_session_send'),
    note: "a queued item with a picked model / effort is hammoc_session_send queueing into a busy conversation; the screen's Codex approval × sandbox picks ride a tool's item only as the calling session's ceiling",
  },
  'chain:remove': tool('hammoc_chain_remove'),
  'chain:retry': {
    ...tool('hammoc_chain_list', 'hammoc_chain_push', 'hammoc_chain_remove'),
    gaps: [
      {
        form: "the failed item's attachments (kept only in the server's failure record — RU-03.3 v2 #28)",
        ...excluded('alternative', "an agent re-queues the failure's text with hammoc_chain_push; the attachments a person sent go again only with that person's own send-again on the screen"),
      },
    ],
    note: 'the screen re-queues a failure whole (text + attachments, current execution context); an agent reads it with hammoc_chain_list, queues its text again with hammoc_chain_push and drops the failure with hammoc_chain_remove',
  },
  'chain:clear': tool('hammoc_chain_clear'),
  'chain:resume': excluded('decision', "continuing a chain a failure stopped is the person's call on the banner (RU-01.2.1 v2 #53, owner answer Q48 ⓑ — \"a person presses it\"); hammoc_chain_list and the push results tell an agent the chain is stopped"),
  'chain:reorder': { ...tool('hammoc_chain_reorder', 'hammoc_chain_list'), note: 'hammoc_chain_list reads the waiting ids to order' },
  'session:rewind-files': tool('hammoc_session_rewind_preview', 'hammoc_session_rewind_files'),
  'session:generate-summary': tool('hammoc_session_summarize', 'hammoc_session_summarize_from'),
  'session:cancel-summary': { ...tool('hammoc_session_summarize_from'), note: 'cancelling the tool call stops its summary' },
  'messages:switch-branch': {
    ...tool('hammoc_session_branches'),
    note: "the screen switches only its own socket's view; the tool reads the same branch and changes no view",
  },
  'snippets:list': { ...tool('hammoc_snippet_list'), note: 'same snippet listing as the chat autocomplete' },
  'file:watch': excluded('browser-only', SCREEN_SYNC),
  'file:unwatch': excluded('browser-only', SCREEN_SYNC),
  'harness:subscribe': excluded('browser-only', SCREEN_SYNC),
  'harness:unsubscribe': excluded('browser-only', SCREEN_SYNC),
  'auth:start': excluded('security', ACCOUNT_LOGIN),
  'auth:select-method': excluded('security', ACCOUNT_LOGIN),
  'auth:submit-code': excluded('security', ACCOUNT_LOGIN),
  'auth:cancel': { ...excluded('security', ACCOUNT_LOGIN), note: 'abandons the sign-in the person started on that screen' },
  'auth:logout': excluded('security', ACCOUNT_LOGIN),
  'account:capture-retry': {
    ...excluded('security', ACCOUNT_LOGIN),
    note: "the account-not-saved notice's \"try again\" — re-captures the credential the person just signed in with",
  },
  'codex-auth:start': excluded('security', ACCOUNT_LOGIN),
  'codex-auth:cancel': { ...excluded('security', ACCOUNT_LOGIN), note: 'abandons the Codex sign-in the person started on that screen' },
  'codex-auth:logout': excluded('security', ACCOUNT_LOGIN),
};

/**
 * Actions the client screen assembles into a prompt and sends with `chat:send` / `chain:add`
 * (mostly through utils/startSessionWithPrompt.ts). Not reachable by the source scan — kept
 * by hand; the survey method is recorded in Story 61.1's Dev Agent Record.
 */
export const CLIENT_ASSEMBLED_ACTIONS: readonly ClientAssembledAction[] = [
  // Board card menu (pages/ProjectBoardPage.tsx, items in components/board/CardContextMenu.tsx)
  { surface: 'pages/ProjectBoardPage.tsx', action: 'Quick Fix (issue)', ...tool('hammoc_board_card_action') },
  { surface: 'pages/ProjectBoardPage.tsx', action: 'Continue as GroveSpec work (issue)', ...tool('hammoc_board_card_action') },
  { surface: 'pages/ProjectBoardPage.tsx', action: 'Promote to story / epic (issue)', ...tool('hammoc_board_card_action') },
  { surface: 'pages/ProjectBoardPage.tsx', action: 'Resume dev (in-progress issue)', ...tool('hammoc_board_card_action') },
  { surface: 'pages/ProjectBoardPage.tsx', action: 'Workflow badge action (story — validate / start dev with status change / resume dev / mark done / apply QA fixes / QA review)', ...tool('hammoc_board_card_action') },
  { surface: 'pages/ProjectBoardPage.tsx', action: 'Validate only (story)', ...tool('hammoc_board_card_action') },
  { surface: 'pages/ProjectBoardPage.tsx', action: 'Validate & Fix (story)', ...tool('hammoc_board_card_action') },
  { surface: 'pages/ProjectBoardPage.tsx', action: 'Commit and complete (story / issue)', ...tool('hammoc_board_card_action') },
  { surface: 'pages/ProjectBoardPage.tsx', action: 'Request QA review (story)', ...tool('hammoc_board_card_action') },
  { surface: 'pages/ProjectBoardPage.tsx', action: 'Create next story (epic)', ...tool('hammoc_board_card_action') },
  // Methodology dashboards
  { surface: 'components/overview/NextStepRecommender.tsx', action: 'Run the recommended next step (BMad)', ...tool('hammoc_methodology_action_run') },
  { surface: 'components/overview/DocumentStatusCard.tsx', action: 'Create a missing document (PRD / architecture / …)', ...tool('hammoc_methodology_action_run') },
  { surface: 'components/overview/grovespec/GrovespecNextStepCard.tsx', action: 'Run the GroveSpec next-step skill', ...tool('hammoc_methodology_action_run') },
  { surface: 'components/overview/weavedoc/WeavedocOfferCard.tsx', action: 'Run a WeaveDoc offer skill', ...tool('hammoc_methodology_action_run') },
  { surface: 'components/overview/weavedoc/WeavedocOpenItemsCard.tsx', action: 'Act on a WeaveDoc open item (answer a waiting document question, accept a delta, …)', ...tool('hammoc_methodology_action_run') },
  { surface: 'pages/WeavedocOverview.tsx', action: 'Re-attest a legacy WeaveDoc project', ...tool('hammoc_methodology_action_run') },
  // Harness / backup
  { surface: 'components/overview/HarnessOnboardingBanner.tsx', action: 'Start harness onboarding (%harness-onboarding)', ...tool('hammoc_session_start') },
  { surface: 'components/settings/BackupAssistantChip.tsx', action: 'Start the backup assistant (%backup-setup)', ...tool('hammoc_session_start') },
  // Git tab / Quick Git panel — both open a new conversation with ?task=%split-commit
  { surface: 'components/git/GitTab.tsx', action: 'Split changes into logical commits (%split-commit in a new conversation)', ...tool('hammoc_session_start') },
  { surface: 'components/git/QuickGitPanel.tsx', action: 'Split changes into logical commits (%split-commit in a new conversation)', ...tool('hammoc_session_start') },
  // Chat screen (pages/ChatPage.tsx)
  { surface: 'pages/ChatPage.tsx', action: 'Quick-launch an agent (agent command as the first message)', ...tool('hammoc_session_start') },
  { surface: 'pages/ChatPage.tsx', action: 'Auto-send from ?agent= / ?task= / ?chain= link parameters', ...tool('hammoc_session_start', 'hammoc_chain_push') },
  { surface: 'pages/ChatPage.tsx', action: 'Compact the conversation (/compact)', ...tool('hammoc_session_send') },
  { surface: 'pages/ChatPage.tsx', action: 'Edit a message into a new branch', ...tool('hammoc_session_edit_branch') },
  // A Codex conversation's latest-point fork stays the screen's (the chat:send gap above).
  { surface: 'pages/ChatPage.tsx', action: 'Fork from a message', ...tool('hammoc_session_fork') },
  { surface: 'components/CodexAsyncQuestionCard.tsx', action: "Answer a Codex question card by sending the answer", ...excluded('decision', 'answering a question card is the person\'s (hard constraint 2)') },
  { surface: 'components/BackupSetupInputCard.tsx', action: 'Tell the AI the secret-input card is done / skipped', ...excluded('security', 'part of the person\'s secret-input card (decision 3)') },
];

/**
 * Every registered Hammoc tool → its decision-7 feature bundle (Story 61.2). This table is the
 * ONLY place a tool's bundle is decided (hard constraint 11): the server hides and refuses a
 * tool whose bundle is off for the calling project, and the settings card counts tools per
 * bundle from here. A story that adds a tool adds its row here with its bundle, alongside its
 * grade row in `HAMMOC_MCP_TOOL_GRADES`.
 *
 * Confirmed: 61.3 board → `board` · 61.4 project management (incl. its new-project reads —
 * path check, host folder browse, methodology options) → `project-admin` · 61.5 session tidy
 * (rename, pin, read marks, export, background-task output / stop, the chain queue, delete,
 * phantom cleanup) → `session-tidy`, and another conversation's permission mode →
 * `conversation-flow` (it changes how that conversation runs — not daily tidying) · 61.6
 * conversation flow (send, steer, edit into a branch, summarize from a message, read
 * branches, file rewind) → `conversation-flow` · 61.7 Git reads (status, log, branches — any
 * project's) → `git-read` · 61.8 runner assets and run controls (saved scripts, a run's source,
 * pause / resume, delete, release a conversation or a restore failure's locks, error stops) →
 * `runner`, snippet update / delete / copy / expand → `snippet`, the auto-resume judgment and
 * cancelling another session's reservation → `schedule` · 61.9 global settings, notifications,
 * account / engine / server state, the Codex reset credit and managed install, and the restic
 * manual path (an executable Hammoc runs — R4, kept out of the daily-work group) → `settings`;
 * the other backup additions (snapshots, diff, maintenance guidance, targets, capacity, cancel,
 * loss-alert acknowledgement, binary rescan) → `backup` · 61.10 the harness workbench (CLAUDE.md,
 * skills / commands / agents, output styles, permission rules, share scope, lint, onboarding,
 * core-config, observability, the marketplace catalog) and the Hammoc tool-bundle setting →
 * `harness` · 61.12 fork a conversation into a new one → `conversation-flow` · 61.13 methodology
 * reads (detail status, story catalog, review evidence) and the dashboard next steps (list and
 * run) → `methodology-read` · 61.14 hooks / MCP servers / plugins / context builder / Codex hook
 * revocation → `harness` · 61.15 transcript retention (read and change) → `harness` · 61.11 the
 * dashboard's per-project counts → `status-read`.
 */
export const TOOL_BUNDLES: Readonly<Record<string, { bundle: HammocToolBundleId }>> = {
  // status-read (10) — Story 61.11 adds 1
  hammoc_overview: { bundle: 'status-read' },
  hammoc_dashboard_status: { bundle: 'status-read' },
  hammoc_confirmation_status: { bundle: 'status-read' },
  hammoc_project_list: { bundle: 'status-read' },
  hammoc_project_asset_list: { bundle: 'status-read' },
  hammoc_session_list: { bundle: 'status-read' },
  hammoc_session_status: { bundle: 'status-read' },
  hammoc_session_history: { bundle: 'status-read' },
  hammoc_session_usage: { bundle: 'status-read' },
  hammoc_usage_status: { bundle: 'status-read' },
  hammoc_task_list: { bundle: 'status-read' },
  // delegate (5)
  hammoc_session_start: { bundle: 'delegate' },
  hammoc_chain_push: { bundle: 'delegate' },
  hammoc_session_stop: { bundle: 'delegate' },
  hammoc_session_summarize: { bundle: 'delegate' },
  hammoc_project_ask: { bundle: 'delegate' },
  // runner (18) — Story 61.8 adds 12
  hammoc_runner_spawn: { bundle: 'runner' },
  hammoc_runner_list: { bundle: 'runner' },
  hammoc_runner_status: { bundle: 'runner' },
  hammoc_runner_wait: { bundle: 'runner' },
  hammoc_runner_stop: { bundle: 'runner' },
  hammoc_runner_dry_run: { bundle: 'runner' },
  hammoc_runner_script_list: { bundle: 'runner' },
  hammoc_runner_script_read: { bundle: 'runner' },
  hammoc_runner_script_create: { bundle: 'runner' },
  hammoc_runner_script_update: { bundle: 'runner' },
  hammoc_runner_script_delete: { bundle: 'runner' },
  hammoc_runner_instance_source: { bundle: 'runner' },
  hammoc_runner_pause: { bundle: 'runner' },
  hammoc_runner_resume: { bundle: 'runner' },
  hammoc_runner_instance_delete: { bundle: 'runner' },
  hammoc_runner_release_session: { bundle: 'runner' },
  hammoc_runner_restore_failure_release: { bundle: 'runner' },
  hammoc_runner_error_stops: { bundle: 'runner' },
  // schedule (5) — Story 61.8 adds 2
  hammoc_schedule_create: { bundle: 'schedule' },
  hammoc_schedule_list: { bundle: 'schedule' },
  hammoc_schedule_cancel: { bundle: 'schedule' },
  hammoc_schedule_auto_resume_status: { bundle: 'schedule' },
  hammoc_schedule_cancel_any: { bundle: 'schedule' },
  // snippet (8) — Story 61.8 adds 4
  hammoc_snippet_list: { bundle: 'snippet' },
  hammoc_snippet_read: { bundle: 'snippet' },
  hammoc_snippet_create: { bundle: 'snippet' },
  hammoc_snippet_inject: { bundle: 'snippet' },
  hammoc_snippet_update: { bundle: 'snippet' },
  hammoc_snippet_delete: { bundle: 'snippet' },
  hammoc_snippet_copy: { bundle: 'snippet' },
  hammoc_snippet_expand: { bundle: 'snippet' },
  // backup (17) — Story 61.9 adds 9, RU-13.4 v2 #29 adds hammoc_backup_disconnect
  hammoc_backup_status: { bundle: 'backup' },
  hammoc_backup_install: { bundle: 'backup' },
  hammoc_backup_set_destination: { bundle: 'backup' },
  hammoc_backup_verify: { bundle: 'backup' },
  hammoc_backup_request_input: { bundle: 'backup' },
  hammoc_backup_configure: { bundle: 'backup' },
  hammoc_backup_run: { bundle: 'backup' },
  hammoc_backup_snapshots: { bundle: 'backup' },
  hammoc_backup_snapshot_diff: { bundle: 'backup' },
  hammoc_backup_maintenance_guidance: { bundle: 'backup' },
  hammoc_backup_targets_update: { bundle: 'backup' },
  hammoc_backup_capacity_refresh: { bundle: 'backup' },
  hammoc_backup_capacity_threshold: { bundle: 'backup' },
  hammoc_backup_cancel: { bundle: 'backup' },
  hammoc_backup_loss_alert_ack: { bundle: 'backup' },
  hammoc_backup_binary_rescan: { bundle: 'backup' },
  hammoc_backup_disconnect: { bundle: 'backup' },
  // project-create-move (2)
  hammoc_project_register: { bundle: 'project-create-move' },
  hammoc_project_relocate: { bundle: 'project-create-move' },
  // board (9) — Story 61.3
  hammoc_board_list: { bundle: 'board' },
  hammoc_board_issue_read: { bundle: 'board' },
  hammoc_board_issue_create: { bundle: 'board' },
  hammoc_board_update: { bundle: 'board' },
  hammoc_board_story_status: { bundle: 'board' },
  hammoc_board_card_action: { bundle: 'board' },
  hammoc_board_issue_delete: { bundle: 'board' },
  hammoc_board_attachment_delete: { bundle: 'board' },
  hammoc_board_issues_migrate: { bundle: 'board' },
  // project-admin (21) — Story 61.4 · ISSUE-195 (project archive)
  hammoc_project_validate_path: { bundle: 'project-admin' },
  hammoc_project_browse_folders: { bundle: 'project-admin' },
  hammoc_project_methodology_options: { bundle: 'project-admin' },
  hammoc_project_settings_read: { bundle: 'project-admin' },
  hammoc_project_instructions_preview: { bundle: 'project-admin' },
  hammoc_project_commands_list: { bundle: 'project-admin' },
  hammoc_project_methodology_transition_preview: { bundle: 'project-admin' },
  hammoc_project_relocation_list: { bundle: 'project-admin' },
  hammoc_project_methodology_install: { bundle: 'project-admin' },
  hammoc_grovespec_upgrade: { bundle: 'project-admin' },
  hammoc_weavedoc_upgrade: { bundle: 'project-admin' },
  hammoc_project_settings_update: { bundle: 'project-admin' },
  hammoc_project_permission_settings_update: { bundle: 'project-admin' },
  hammoc_project_methodology_transition: { bundle: 'project-admin' },
  hammoc_project_delete: { bundle: 'project-admin' },
  hammoc_project_relocation_backup_delete: { bundle: 'project-admin' },
  hammoc_project_archive_preview: { bundle: 'project-admin' },
  hammoc_project_archive_list: { bundle: 'project-admin' },
  hammoc_project_archive: { bundle: 'project-admin' },
  hammoc_project_archive_restore: { bundle: 'project-admin' },
  hammoc_project_archive_delete: { bundle: 'project-admin' },
  // session-tidy (14) — Story 61.5 · ISSUE-192 (the engine's MCP reload / restart)
  hammoc_session_export: { bundle: 'session-tidy' },
  hammoc_task_output: { bundle: 'session-tidy' },
  hammoc_chain_list: { bundle: 'session-tidy' },
  hammoc_session_rename: { bundle: 'session-tidy' },
  hammoc_session_pin: { bundle: 'session-tidy' },
  hammoc_session_mark_all_read: { bundle: 'session-tidy' },
  hammoc_task_kill: { bundle: 'session-tidy' },
  hammoc_chain_reorder: { bundle: 'session-tidy' },
  hammoc_chain_remove: { bundle: 'session-tidy' },
  hammoc_chain_clear: { bundle: 'session-tidy' },
  hammoc_session_delete: { bundle: 'session-tidy' },
  hammoc_session_cleanup_phantom: { bundle: 'session-tidy' },
  hammoc_session_mcp_reload: { bundle: 'session-tidy' },
  hammoc_session_engine_restart: { bundle: 'session-tidy' },
  // conversation-flow (9) — Story 61.5 (permission mode) · Story 61.6 · Story 61.12 (fork)
  hammoc_session_permission_mode: { bundle: 'conversation-flow' },
  hammoc_session_send: { bundle: 'conversation-flow' },
  hammoc_session_steer: { bundle: 'conversation-flow' },
  hammoc_session_edit_branch: { bundle: 'conversation-flow' },
  hammoc_session_summarize_from: { bundle: 'conversation-flow' },
  hammoc_session_branches: { bundle: 'conversation-flow' },
  hammoc_session_rewind_preview: { bundle: 'conversation-flow' },
  hammoc_session_rewind_files: { bundle: 'conversation-flow' },
  hammoc_session_fork: { bundle: 'conversation-flow' },
  // git-read (3) — Story 61.7
  hammoc_git_status: { bundle: 'git-read' },
  hammoc_git_log: { bundle: 'git-read' },
  hammoc_git_branches: { bundle: 'git-read' },
  // settings (16) — Story 61.9
  hammoc_settings_read: { bundle: 'settings' },
  hammoc_settings_instructions_template: { bundle: 'settings' },
  hammoc_settings_update: { bundle: 'settings' },
  hammoc_settings_permission_update: { bundle: 'settings' },
  hammoc_settings_cli_path: { bundle: 'settings' },
  hammoc_notification_settings_update: { bundle: 'settings' },
  hammoc_notification_test: { bundle: 'settings' },
  hammoc_account_info: { bundle: 'settings' },
  hammoc_accounts_reconcile: { bundle: 'settings' },
  hammoc_engine_status: { bundle: 'settings' },
  hammoc_codex_models: { bundle: 'settings' },
  hammoc_codex_usage: { bundle: 'settings' },
  hammoc_codex_reset_credit_use: { bundle: 'settings' },
  hammoc_codex_install: { bundle: 'settings' },
  hammoc_codex_image_cleanup_preview: { bundle: 'settings' },
  hammoc_codex_image_cleanup: { bundle: 'settings' },
  hammoc_codex_image_cleanup_cancel: { bundle: 'settings' },
  hammoc_server_status: { bundle: 'settings' },
  hammoc_backup_binary_path: { bundle: 'settings' },
  // harness (44) — Story 61.10 · 61.14 · 61.15
  hammoc_harness_claude_md_read: { bundle: 'harness' },
  hammoc_harness_items_list: { bundle: 'harness' },
  hammoc_harness_item_read: { bundle: 'harness' },
  hammoc_harness_output_styles_list: { bundle: 'harness' },
  hammoc_harness_permissions_read: { bundle: 'harness' },
  hammoc_harness_share_scope: { bundle: 'harness' },
  hammoc_harness_lint: { bundle: 'harness' },
  hammoc_harness_onboarding_status: { bundle: 'harness' },
  hammoc_harness_bmad_config_read: { bundle: 'harness' },
  hammoc_harness_observability: { bundle: 'harness' },
  hammoc_harness_token_count_exact: { bundle: 'harness' },
  hammoc_harness_marketplace_catalog: { bundle: 'harness' },
  hammoc_harness_tool_bundles_read: { bundle: 'harness' },
  hammoc_harness_claude_md_write: { bundle: 'harness' },
  hammoc_harness_body_update: { bundle: 'harness' },
  hammoc_harness_secret_env_ref: { bundle: 'harness' },
  hammoc_harness_bundled_skill_toggle: { bundle: 'harness' },
  hammoc_harness_output_style_apply: { bundle: 'harness' },
  hammoc_harness_gitignore_local_pattern: { bundle: 'harness' },
  hammoc_harness_bmad_config_update: { bundle: 'harness' },
  hammoc_harness_tokenizer_set: { bundle: 'harness' },
  hammoc_harness_lint_rules_update: { bundle: 'harness' },
  hammoc_harness_permissions_update: { bundle: 'harness' },
  hammoc_harness_tool_bundles_update: { bundle: 'harness' },
  hammoc_harness_item_write: { bundle: 'harness' },
  hammoc_harness_item_copy: { bundle: 'harness' },
  hammoc_harness_skill_file_write: { bundle: 'harness' },
  hammoc_harness_item_delete: { bundle: 'harness' },
  hammoc_harness_hooks_read: { bundle: 'harness' },
  hammoc_harness_mcp_servers_read: { bundle: 'harness' },
  hammoc_harness_plugins_list: { bundle: 'harness' },
  hammoc_harness_codex_hooks_read: { bundle: 'harness' },
  hammoc_harness_context_builder_read: { bundle: 'harness' },
  hammoc_harness_hook_write: { bundle: 'harness' },
  hammoc_harness_hook_copy: { bundle: 'harness' },
  hammoc_harness_mcp_server_write: { bundle: 'harness' },
  hammoc_harness_mcp_server_copy: { bundle: 'harness' },
  hammoc_harness_plugin_toggle: { bundle: 'harness' },
  hammoc_harness_context_builder_write: { bundle: 'harness' },
  hammoc_harness_codex_hook_revoke: { bundle: 'harness' },
  hammoc_harness_hook_delete: { bundle: 'harness' },
  hammoc_harness_mcp_server_delete: { bundle: 'harness' },
  hammoc_harness_transcript_retention_read: { bundle: 'harness' },
  hammoc_harness_transcript_retention_set: { bundle: 'harness' },
  // methodology-read (5)
  hammoc_methodology_status: { bundle: 'methodology-read' },
  hammoc_methodology_story_catalog: { bundle: 'methodology-read' },
  hammoc_grovespec_review_evidence: { bundle: 'methodology-read' },
  hammoc_methodology_next_steps: { bundle: 'methodology-read' },
  hammoc_methodology_action_run: { bundle: 'methodology-read' },
};
