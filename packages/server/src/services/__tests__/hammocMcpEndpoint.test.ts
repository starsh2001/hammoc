/**
 * Story 40.1 (Task 2 / Task 10): endpoint roundtrip + guard coverage for the Hammoc MCP
 * server, driven by the REAL MCP SDK client (the same client family the Claude engine uses)
 * against an ephemeral loopback server. Deterministic — no external API, no owner subscription
 * (snippetService.list is spied), so this runs in the normal suite, not `.integration.test.ts`.
 *
 * Proves:
 *  - handshake + tools/list exposes `hammoc_snippet_list`
 *  - a tool call is BOUND to the calling token's session/project (the spike's core claim):
 *    the wrapped service is invoked with the token's projectSlug, and the JSON-RPC result
 *    carries the snippet payload back
 *  - the loopback+token guard rejects no-token and bad-token initialize attempts (401),
 *    the terminal-HTTP-error path that yields graceful degradation (AC3). The non-loopback
 *    rejection is covered deterministically by the mcpSessionRegistry unit test (supertest
 *    can't forge a non-loopback peer without a proxy-trust dance).
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { SnippetListResponse } from '@hammoc/shared';
import { hammocMcpService, HAMMOC_MCP_ROUTE, HAMMOC_SNIPPET_LIST_TOOL, MCP_TRANSPORT_IDLE_MS } from '../hammocMcpService.js';
import {
  HAMMOC_CHAIN_PUSH_TOOL,
  HAMMOC_SNIPPET_READ_TOOL,
  HAMMOC_SNIPPET_INJECT_TOOL,
  HAMMOC_SNIPPET_CREATE_TOOL,
} from '../hammocMcpChainSnippetTools.js';
import {
  HAMMOC_SESSION_LIST_TOOL,
  HAMMOC_SESSION_SUMMARIZE_TOOL,
  HAMMOC_USAGE_STATUS_TOOL,
  HAMMOC_SESSION_STATUS_TOOL,
  HAMMOC_SESSION_HISTORY_TOOL,
  HAMMOC_SESSION_USAGE_TOOL,
  HAMMOC_SESSION_STOP_TOOL,
  HAMMOC_TASK_LIST_TOOL,
} from '../hammocMcpSessionTools.js';
import {
  HAMMOC_PROJECT_LIST_TOOL,
  HAMMOC_PROJECT_REGISTER_TOOL,
  HAMMOC_PROJECT_ASSET_LIST_TOOL,
} from '../hammocMcpProjectTools.js';
import {
  HAMMOC_SCHEDULE_CREATE_TOOL,
  HAMMOC_SCHEDULE_LIST_TOOL,
  HAMMOC_SCHEDULE_CANCEL_TOOL,
} from '../hammocMcpScheduleTools.js';
import {
  HAMMOC_RUNNER_SPAWN_TOOL,
  HAMMOC_RUNNER_LIST_TOOL,
  HAMMOC_RUNNER_STATUS_TOOL,
  HAMMOC_RUNNER_WAIT_TOOL,
  HAMMOC_RUNNER_STOP_TOOL,
  HAMMOC_RUNNER_DRY_RUN_TOOL,
  HAMMOC_SESSION_START_TOOL,
} from '../hammocMcpRunnerTools.js';
import { HAMMOC_DASHBOARD_STATUS_TOOL, HAMMOC_OVERVIEW_TOOL } from '../hammocMcpOverviewTools.js';
import { HAMMOC_CONFIRMATION_STATUS_TOOL } from '../../utils/mcpToolPolicy.js';
import { projectService } from '../projectService.js';
import {
  HAMMOC_BOARD_LIST_TOOL,
  HAMMOC_BOARD_ISSUE_READ_TOOL,
  HAMMOC_BOARD_ISSUE_CREATE_TOOL,
  HAMMOC_BOARD_UPDATE_TOOL,
  HAMMOC_BOARD_STORY_STATUS_TOOL,
  HAMMOC_BOARD_CARD_ACTION_TOOL,
  HAMMOC_BOARD_ISSUE_DELETE_TOOL,
  HAMMOC_BOARD_ATTACHMENT_DELETE_TOOL,
  HAMMOC_BOARD_ISSUES_MIGRATE_TOOL,
} from '../hammocMcpBoardTools.js';
import {
  HAMMOC_GROVESPEC_UPGRADE_TOOL,
  HAMMOC_WEAVEDOC_UPGRADE_TOOL,
  HAMMOC_PROJECT_BROWSE_FOLDERS_TOOL,
  HAMMOC_PROJECT_COMMANDS_LIST_TOOL,
  HAMMOC_PROJECT_DELETE_TOOL,
  HAMMOC_PROJECT_INSTRUCTIONS_PREVIEW_TOOL,
  HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL,
  HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL,
  HAMMOC_PROJECT_PERMISSION_SETTINGS_UPDATE_TOOL,
  HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL,
  HAMMOC_PROJECT_RELOCATION_LIST_TOOL,
  HAMMOC_PROJECT_ARCHIVE_PREVIEW_TOOL,
  HAMMOC_PROJECT_ARCHIVE_LIST_TOOL,
  HAMMOC_PROJECT_ARCHIVE_TOOL,
  HAMMOC_PROJECT_ARCHIVE_RESTORE_TOOL,
  HAMMOC_PROJECT_ARCHIVE_DELETE_TOOL,
  HAMMOC_PROJECT_SETTINGS_READ_TOOL,
  HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL,
  HAMMOC_PROJECT_TRANSITION_PREVIEW_TOOL,
  HAMMOC_PROJECT_TRANSITION_TOOL,
  HAMMOC_PROJECT_VALIDATE_PATH_TOOL,
} from '../hammocMcpProjectAdminTools.js';
import {
  HAMMOC_SESSION_EXPORT_TOOL,
  HAMMOC_TASK_OUTPUT_TOOL,
  HAMMOC_CHAIN_LIST_TOOL,
  HAMMOC_SESSION_RENAME_TOOL,
  HAMMOC_SESSION_PIN_TOOL,
  HAMMOC_SESSION_MARK_ALL_READ_TOOL,
  HAMMOC_TASK_KILL_TOOL,
  HAMMOC_CHAIN_REORDER_TOOL,
  HAMMOC_CHAIN_REMOVE_TOOL,
  HAMMOC_CHAIN_CLEAR_TOOL,
  HAMMOC_SESSION_DELETE_TOOL,
  HAMMOC_SESSION_CLEANUP_PHANTOM_TOOL,
  HAMMOC_SESSION_PERMISSION_MODE_TOOL,
  HAMMOC_SESSION_MCP_RELOAD_TOOL,
  HAMMOC_SESSION_ENGINE_RESTART_TOOL,
} from '../hammocMcpSessionTidyTools.js';
import {
  HAMMOC_SESSION_SEND_TOOL,
  HAMMOC_SESSION_STEER_TOOL,
  HAMMOC_SESSION_EDIT_BRANCH_TOOL,
  HAMMOC_SESSION_SUMMARIZE_FROM_TOOL,
  HAMMOC_SESSION_BRANCHES_TOOL,
  HAMMOC_SESSION_REWIND_PREVIEW_TOOL,
  HAMMOC_SESSION_REWIND_FILES_TOOL,
  HAMMOC_SESSION_FORK_TOOL,
} from '../hammocMcpConversationFlowTools.js';
import { HAMMOC_GIT_STATUS_TOOL, HAMMOC_GIT_LOG_TOOL, HAMMOC_GIT_BRANCHES_TOOL } from '../hammocMcpGitReadTools.js';
import {
  HAMMOC_RUNNER_SCRIPT_LIST_TOOL,
  HAMMOC_RUNNER_SCRIPT_READ_TOOL,
  HAMMOC_RUNNER_SCRIPT_CREATE_TOOL,
  HAMMOC_RUNNER_SCRIPT_UPDATE_TOOL,
  HAMMOC_RUNNER_SCRIPT_DELETE_TOOL,
  HAMMOC_RUNNER_INSTANCE_SOURCE_TOOL,
  HAMMOC_RUNNER_PAUSE_TOOL,
  HAMMOC_RUNNER_RESUME_TOOL,
  HAMMOC_RUNNER_INSTANCE_DELETE_TOOL,
  HAMMOC_RUNNER_RELEASE_SESSION_TOOL,
  HAMMOC_RUNNER_RESTORE_FAILURE_RELEASE_TOOL,
  HAMMOC_RUNNER_ERROR_STOPS_TOOL,
} from '../hammocMcpRunnerAssetTools.js';
import {
  HAMMOC_SNIPPET_UPDATE_TOOL,
  HAMMOC_SNIPPET_DELETE_TOOL,
  HAMMOC_SNIPPET_COPY_TOOL,
  HAMMOC_SNIPPET_EXPAND_TOOL,
  HAMMOC_SCHEDULE_AUTO_RESUME_STATUS_TOOL,
  HAMMOC_SCHEDULE_CANCEL_ANY_TOOL,
} from '../hammocMcpSnippetScheduleTools.js';
import {
  HAMMOC_SETTINGS_READ_TOOL,
  HAMMOC_SETTINGS_INSTRUCTIONS_TEMPLATE_TOOL,
  HAMMOC_SETTINGS_UPDATE_TOOL,
  HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL,
  HAMMOC_SETTINGS_CLI_PATH_TOOL,
  HAMMOC_NOTIFICATION_SETTINGS_UPDATE_TOOL,
  HAMMOC_NOTIFICATION_TEST_TOOL,
} from '../hammocMcpSettingsTools.js';
import {
  HAMMOC_ACCOUNT_INFO_TOOL,
  HAMMOC_ACCOUNTS_RECONCILE_TOOL,
  HAMMOC_ENGINE_STATUS_TOOL,
  HAMMOC_CODEX_MODELS_TOOL,
  HAMMOC_CODEX_USAGE_TOOL,
  HAMMOC_CODEX_RESET_CREDIT_USE_TOOL,
  HAMMOC_CODEX_INSTALL_TOOL,
  HAMMOC_CODEX_IMAGE_CLEANUP_PREVIEW_TOOL,
  HAMMOC_CODEX_IMAGE_CLEANUP_TOOL,
  HAMMOC_CODEX_IMAGE_CLEANUP_CANCEL_TOOL,
  HAMMOC_SERVER_STATUS_TOOL,
} from '../hammocMcpAccountEngineTools.js';
import {
  HAMMOC_BACKUP_BINARY_PATH_TOOL,
  HAMMOC_BACKUP_SNAPSHOTS_TOOL,
  HAMMOC_BACKUP_SNAPSHOT_DIFF_TOOL,
  HAMMOC_BACKUP_MAINTENANCE_GUIDANCE_TOOL,
  HAMMOC_BACKUP_TARGETS_UPDATE_TOOL,
  HAMMOC_BACKUP_CAPACITY_REFRESH_TOOL,
  HAMMOC_BACKUP_CAPACITY_THRESHOLD_TOOL,
  HAMMOC_BACKUP_CANCEL_TOOL,
  HAMMOC_BACKUP_LOSS_ALERT_ACK_TOOL,
  HAMMOC_BACKUP_BINARY_RESCAN_TOOL,
  HAMMOC_BACKUP_DISCONNECT_TOOL,
} from '../hammocMcpBackupAdminTools.js';
import {
  HAMMOC_HARNESS_CLAUDE_MD_READ_TOOL,
  HAMMOC_HARNESS_ITEMS_LIST_TOOL,
  HAMMOC_HARNESS_ITEM_READ_TOOL,
  HAMMOC_HARNESS_OUTPUT_STYLES_LIST_TOOL,
  HAMMOC_HARNESS_PERMISSIONS_READ_TOOL,
  HAMMOC_HARNESS_SHARE_SCOPE_TOOL,
  HAMMOC_HARNESS_LINT_TOOL,
  HAMMOC_HARNESS_ONBOARDING_STATUS_TOOL,
  HAMMOC_HARNESS_BMAD_CONFIG_READ_TOOL,
  HAMMOC_HARNESS_OBSERVABILITY_TOOL,
  HAMMOC_HARNESS_TOKEN_COUNT_EXACT_TOOL,
  HAMMOC_HARNESS_MARKETPLACE_CATALOG_TOOL,
  HAMMOC_HARNESS_TOOL_BUNDLES_READ_TOOL,
  HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL,
  HAMMOC_HARNESS_BODY_UPDATE_TOOL,
  HAMMOC_HARNESS_SECRET_ENV_REF_TOOL,
  HAMMOC_HARNESS_BUNDLED_SKILL_TOGGLE_TOOL,
  HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL,
  HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL,
  HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL,
  HAMMOC_HARNESS_TOKENIZER_SET_TOOL,
  HAMMOC_HARNESS_LINT_RULES_UPDATE_TOOL,
  HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL,
  HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL,
  HAMMOC_HARNESS_ITEM_WRITE_TOOL,
  HAMMOC_HARNESS_ITEM_COPY_TOOL,
  HAMMOC_HARNESS_SKILL_FILE_WRITE_TOOL,
  HAMMOC_HARNESS_ITEM_DELETE_TOOL,
  HAMMOC_HARNESS_TRANSCRIPT_RETENTION_READ_TOOL,
  HAMMOC_HARNESS_TRANSCRIPT_RETENTION_SET_TOOL,
} from '../hammocMcpHarnessTools.js';
import {
  HAMMOC_HARNESS_HOOKS_READ_TOOL,
  HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL,
  HAMMOC_HARNESS_PLUGINS_LIST_TOOL,
  HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL,
  HAMMOC_HARNESS_CONTEXT_BUILDER_READ_TOOL,
  HAMMOC_HARNESS_HOOK_WRITE_TOOL,
  HAMMOC_HARNESS_HOOK_COPY_TOOL,
  HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL,
  HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL,
  HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL,
  HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL,
  HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL,
  HAMMOC_HARNESS_HOOK_DELETE_TOOL,
  HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL,
} from '../hammocMcpHarnessCodeTools.js';
import {
  HAMMOC_METHODOLOGY_STATUS_TOOL,
  HAMMOC_METHODOLOGY_STORY_CATALOG_TOOL,
  HAMMOC_GROVESPEC_REVIEW_EVIDENCE_TOOL,
  HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL,
  HAMMOC_METHODOLOGY_ACTION_RUN_TOOL,
} from '../hammocMcpMethodologyTools.js';

// Story 61.6 — the seven conversation-flow tools (+ Story 61.12's fork).
const CONVERSATION_FLOW_TOOLS = [
  HAMMOC_SESSION_FORK_TOOL,
  HAMMOC_SESSION_SEND_TOOL,
  HAMMOC_SESSION_STEER_TOOL,
  HAMMOC_SESSION_EDIT_BRANCH_TOOL,
  HAMMOC_SESSION_SUMMARIZE_FROM_TOOL,
  HAMMOC_SESSION_BRANCHES_TOOL,
  HAMMOC_SESSION_REWIND_PREVIEW_TOOL,
  HAMMOC_SESSION_REWIND_FILES_TOOL,
];

// Story 61.5 — the twelve session-tidy tools + the conversation's permission mode.
const SESSION_TIDY_TOOLS = [
  HAMMOC_SESSION_EXPORT_TOOL,
  HAMMOC_TASK_OUTPUT_TOOL,
  HAMMOC_CHAIN_LIST_TOOL,
  HAMMOC_SESSION_RENAME_TOOL,
  HAMMOC_SESSION_PIN_TOOL,
  HAMMOC_SESSION_MARK_ALL_READ_TOOL,
  HAMMOC_TASK_KILL_TOOL,
  HAMMOC_CHAIN_REORDER_TOOL,
  HAMMOC_CHAIN_REMOVE_TOOL,
  HAMMOC_CHAIN_CLEAR_TOOL,
  HAMMOC_SESSION_DELETE_TOOL,
  HAMMOC_SESSION_CLEANUP_PHANTOM_TOOL,
  HAMMOC_SESSION_PERMISSION_MODE_TOOL,
  HAMMOC_SESSION_MCP_RELOAD_TOOL,
  HAMMOC_SESSION_ENGINE_RESTART_TOOL,
];

// Story 61.4 — the fourteen project-admin tools; Story BS-52 adds the GroveSpec upgrade, Story BS-54 the WeaveDoc upgrade.
const PROJECT_ADMIN_TOOLS = [
  HAMMOC_PROJECT_VALIDATE_PATH_TOOL,
  HAMMOC_PROJECT_BROWSE_FOLDERS_TOOL,
  HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL,
  HAMMOC_PROJECT_SETTINGS_READ_TOOL,
  HAMMOC_PROJECT_INSTRUCTIONS_PREVIEW_TOOL,
  HAMMOC_PROJECT_COMMANDS_LIST_TOOL,
  HAMMOC_PROJECT_TRANSITION_PREVIEW_TOOL,
  HAMMOC_PROJECT_RELOCATION_LIST_TOOL,
  HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL,
  HAMMOC_GROVESPEC_UPGRADE_TOOL,
  HAMMOC_WEAVEDOC_UPGRADE_TOOL,
  HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL,
  HAMMOC_PROJECT_PERMISSION_SETTINGS_UPDATE_TOOL,
  HAMMOC_PROJECT_TRANSITION_TOOL,
  HAMMOC_PROJECT_DELETE_TOOL,
  HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL,
  HAMMOC_PROJECT_ARCHIVE_PREVIEW_TOOL,
  HAMMOC_PROJECT_ARCHIVE_LIST_TOOL,
  HAMMOC_PROJECT_ARCHIVE_TOOL,
  HAMMOC_PROJECT_ARCHIVE_RESTORE_TOOL,
  HAMMOC_PROJECT_ARCHIVE_DELETE_TOOL,
];
import { preferencesService } from '../preferencesService.js';
import { HAMMOC_PROJECT_ASK_TOOL } from '../hammocMcpProjectAskTools.js';
import { HAMMOC_PROJECT_RELOCATE_TOOL } from '../hammocMcpProjectRelocateTools.js';
import {
  HAMMOC_BACKUP_CONFIGURE_TOOL,
  HAMMOC_BACKUP_INSTALL_TOOL,
  HAMMOC_BACKUP_REQUEST_INPUT_TOOL,
  HAMMOC_BACKUP_RUN_TOOL,
  HAMMOC_BACKUP_SET_DESTINATION_TOOL,
  HAMMOC_BACKUP_STATUS_TOOL,
  HAMMOC_BACKUP_VERIFY_TOOL,
} from '../hammocMcpBackupTools.js';
import { mcpSessionRegistry } from '../../utils/mcpSessionRegistry.js';
import { snippetService } from '../snippetService.js';

function startServer(): Promise<{ server: Server; url: string }> {
  const app = express();
  app.use(express.json());
  // Mirror the app.ts mount (POST/GET/DELETE on the single MCP path).
  app.post(HAMMOC_MCP_ROUTE, (req, res) => hammocMcpService.handleRequest(req, res));
  app.get(HAMMOC_MCP_ROUTE, (req, res) => hammocMcpService.handleRequest(req, res));
  app.delete(HAMMOC_MCP_ROUTE, (req, res) => hammocMcpService.handleRequest(req, res));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}${HAMMOC_MCP_ROUTE}` });
    });
  });
}

function initializeBody() {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'probe', version: '0.0.0' },
    },
  };
}

describe('Hammoc MCP endpoint (Story 40.1)', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    const started = await startServer();
    server = started.server;
    url = started.url;
  });

  afterAll(() => {
    server?.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('handshakes, lists the snippet tool, and binds the call to the token session/project', async () => {
    const stub: SnippetListResponse = {
      snippets: [{ scope: 'user', name: 'greeting', mtime: '2026-07-13T00:00:00.000Z', size: 12 }],
    };
    const listSpy = vi.spyOn(snippetService, 'list').mockResolvedValue(stub);

    const token = mcpSessionRegistry.issueForSession('sess-endpoint-1', {
      projectSlug: 'bound-proj',
      projectPath: '/p/bound',
    });

    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });

    try {
      await client.connect(transport);

      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toContain(HAMMOC_SNIPPET_LIST_TOOL);

      const result = await client.callTool({ name: HAMMOC_SNIPPET_LIST_TOOL, arguments: {} });

      // Binding proof: the wrapped service was scoped to the TOKEN's project, not any arg.
      expect(listSpy).toHaveBeenCalledWith({ projectSlug: 'bound-proj' });

      // Roundtrip proof: the tool payload came back over JSON-RPC intact, naming whose project scope it is.
      expect(result.structuredContent).toMatchObject({ projectSlug: 'bound-proj', snippets: stub.snippets });
      expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
    } finally {
      await client.close();
      mcpSessionRegistry.revokeBySession('sess-endpoint-1');
    }
  });

  // RU-05.1 v2 #12: the snippet tools took no project argument, so a `projectSlug` the model sent
  // was dropped on the wire and the call read / wrote the CALLING project's snippets.
  it("RU-05.1 v2 #12: snippet_list and snippet_create act on the project `projectSlug` names, not the caller's", async () => {
    const card = (name: string) => ({ scope: 'project' as const, name, mtime: '2026-11-17T00:00:00.000Z', size: 3 });
    const listSpy = vi.spyOn(snippetService, 'list').mockImplementation(async ({ projectSlug }) => ({
      snippets: projectSlug === 'proj-b' ? [card('b-only')] : projectSlug === 'bound-proj' ? [card('a-only')] : [],
    }));
    const createSpy = vi.spyOn(snippetService, 'create').mockResolvedValue({ success: true, size: 5, mtime: '2026-11-17T00:00:00.000Z' });
    vi.spyOn(projectService, 'resolveProjectInfo').mockImplementation(async (slug: string) =>
      slug === 'proj-b' ? { projectSlug: 'proj-b', originalPath: '/p/b', sessionCount: 0, lastModified: '', isBmadProject: false } : null,
    );
    const token = mcpSessionRegistry.issueForSession('sess-endpoint-s12', { projectSlug: 'bound-proj', projectPath: '/p/bound' });
    const client = new Client({ name: 's12-client', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    try {
      await client.connect(transport);
      const other = await client.callTool({ name: HAMMOC_SNIPPET_LIST_TOOL, arguments: { projectSlug: 'proj-b' } });
      expect(other.isError).toBeFalsy();
      const otherBody = other.structuredContent as { projectSlug: string; snippets: Array<{ name: string }>; notice?: string };
      expect(otherBody.projectSlug).toBe('proj-b');
      expect(otherBody.snippets.map((s) => s.name)).toEqual(['b-only']);
      expect(otherBody.notice).toMatch(/another project is reference material/);
      expect(listSpy).toHaveBeenLastCalledWith({ projectSlug: 'proj-b' });

      const own = await client.callTool({ name: HAMMOC_SNIPPET_LIST_TOOL, arguments: {} });
      expect((own.structuredContent as { snippets: Array<{ name: string }> }).snippets.map((s) => s.name)).toEqual(['a-only']);

      const unknown = await client.callTool({ name: HAMMOC_SNIPPET_LIST_TOOL, arguments: { projectSlug: 'no-such-proj' } });
      expect(unknown.isError).toBe(true);
      expect((unknown.content as Array<{ text: string }>)[0].text).toMatch(/not registered/);

      const created = await client.callTool({
        name: HAMMOC_SNIPPET_CREATE_TOOL,
        arguments: { name: 'made-there', content: 'hello', projectSlug: 'proj-b' },
      });
      expect(created.isError).toBeFalsy();
      expect(createSpy).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'proj-b', name: 'made-there' }, { content: 'hello' });
      expect(createSpy).not.toHaveBeenCalledWith(expect.objectContaining({ projectSlug: 'bound-proj' }), expect.anything());
    } finally {
      await client.close();
      mcpSessionRegistry.revokeBySession('sess-endpoint-s12');
    }
  });

  it('rejects an initialize with no token (401 — graceful degradation, not a crash)', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify(initializeBody()),
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error?: { message?: string } };
    expect(body.error?.message).toMatch(/token/i);
  });

  it('rejects an initialize with an unknown token (401)', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer definitely-not-a-real-token',
      },
      body: JSON.stringify(initializeBody()),
    });
    expect(res.status).toBe(401);
  });

  // Story 55.5 — the retired orchestration tools (queue run/status/stop, session spawn/wait)
  // are GONE from the surface: registration removed, so a call is the MCP standard
  // unknown-tool failure (no tombstone stub — SM Decision 1).
  it('fails a retired tool call with the MCP standard unknown-tool error', async () => {
    const token = mcpSessionRegistry.issueForSession('sess-endpoint-q1', { projectSlug: 'q-proj' });
    const client = new Client({ name: 'q-client', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    try {
      await client.connect(transport);
      for (const retired of ['hammoc_queue_run', 'hammoc_queue_status', 'hammoc_session_spawn', 'hammoc_session_wait']) {
        // The SDK surfaces the server's unknown-tool McpError as an isError tool
        // result whose text carries the -32602 "Tool ... not found" detail.
        const result = await client.callTool({ name: retired, arguments: {} });
        expect(result.isError).toBe(true);
        expect((result.content as Array<{ text: string }>)[0].text).toMatch(/not found/i);
      }
    } finally {
      await client.close();
      mcpSessionRegistry.revokeBySession('sess-endpoint-q1');
    }
  });

  // Full tool-surface exposure over the wire (Epic 40 completed at 12; Story 46.2 made it
  // 13; the project/session MCP surface expansion = 19; task_list = 20; Story 50.2 schedule
  // create/list/cancel = 23; Story 55.1 runner spawn/list/status/wait/stop = 28; Story 55.2
  // runner dry_run = 29; Story 55.5 RETIRED queue run/status/stop + session spawn/wait = 24;
  // Story 58.1 project_asset_list = 25; Story 58.2 project_ask = 26; Story BS-35
  // project_relocate = 27; Story BS-39 backup setup tools = 34; Story 60.3 session_start +
  // overview = 36; Story 61.3 board tools = 45; Story 61.4 project-admin tools = 59; Story 61.5
  // session-tidy + permission mode = 72; Story 61.6 conversation flow = 79; Story 61.7 Git reads = 82; Story 61.8 runner / snippet / schedule = 100; Story 61.9 settings / account / engine / backup = 125; Story 61.10 harness workbench = 153; Story 61.12 fork = 154; Story 61.13 methodology = 159; Story 61.14 harness code-run / guard surface = 173; Story 61.15 transcript retention = 175; Story 61.11 dashboard status = 176; RU-05.1 v2 #13 confirmation status = 177; RU-13.4 v2 #29 backup disconnect = 178; ISSUE-192 engine MCP reload / restart = 180; Story BS-52 GroveSpec upgrade = 181; Story BS-54 WeaveDoc upgrade = 182; ISSUE-195 project archive = 187; ISSUE-196 Codex image cleanup = 190 — listed
  // under the all-features selection, as the standard one hides the three R5 board tools and
  // the project-admin bundle)
  // + the FIRST array-typed arg schema of Epic 40 (z.array serialization + content roundtrip),
  // covered deterministically (every call below stops at a validation judgment BEFORE any
  // side effect).
  it('lists all one hundred ninety tools with chain_push args (incl. the array) serialized to JSON Schema', async () => {
    // The all-features selection (Story 61.3, AC 11): the server reads the global default per call.
    const realPrefs = preferencesService.getEffectivePreferences.bind(preferencesService);
    vi.spyOn(preferencesService, 'getEffectivePreferences').mockImplementation(async () => ({
      ...(await realPrefs()),
      hammocToolsDefault: { preset: 'all' },
    }));
    const token = mcpSessionRegistry.issueForSession('sess-endpoint-c1', { projectSlug: 'c-proj' });
    const client = new Client({ name: 'c-client', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      // Story 61.12: the fork's args (messageUuid / projectSlug / wait optional) — no readOnlyHint.
      const fork = tools.tools.find((t) => t.name === HAMMOC_SESSION_FORK_TOOL)!;
      expect(Object.keys(fork.inputSchema.properties ?? {}).sort()).toEqual(['message', 'messageUuid', 'projectSlug', 'sessionId', 'wait']);
      expect([...(fork.inputSchema.required ?? [])].sort()).toEqual(['message', 'sessionId']);
      expect(fork.annotations?.readOnlyHint).toBeUndefined();
      expect(names.sort()).toEqual(
        [
          HAMMOC_SNIPPET_LIST_TOOL,
          HAMMOC_CHAIN_PUSH_TOOL,
          HAMMOC_SNIPPET_READ_TOOL,
          HAMMOC_SNIPPET_INJECT_TOOL,
          HAMMOC_SNIPPET_CREATE_TOOL,
          HAMMOC_SESSION_LIST_TOOL,
          HAMMOC_SESSION_SUMMARIZE_TOOL,
          HAMMOC_USAGE_STATUS_TOOL,
          HAMMOC_SESSION_STATUS_TOOL,
          HAMMOC_SESSION_HISTORY_TOOL,
          HAMMOC_SESSION_USAGE_TOOL,
          HAMMOC_SESSION_STOP_TOOL,
          HAMMOC_PROJECT_LIST_TOOL,
          HAMMOC_PROJECT_REGISTER_TOOL,
          HAMMOC_PROJECT_ASSET_LIST_TOOL,
          HAMMOC_TASK_LIST_TOOL,
          HAMMOC_SCHEDULE_CREATE_TOOL,
          HAMMOC_SCHEDULE_LIST_TOOL,
          HAMMOC_SCHEDULE_CANCEL_TOOL,
          HAMMOC_RUNNER_SPAWN_TOOL,
          HAMMOC_RUNNER_LIST_TOOL,
          HAMMOC_RUNNER_STATUS_TOOL,
          HAMMOC_RUNNER_WAIT_TOOL,
          HAMMOC_RUNNER_STOP_TOOL,
          HAMMOC_RUNNER_DRY_RUN_TOOL,
          HAMMOC_PROJECT_ASK_TOOL,
          HAMMOC_PROJECT_RELOCATE_TOOL,
          HAMMOC_BACKUP_STATUS_TOOL,
          HAMMOC_BACKUP_INSTALL_TOOL,
          HAMMOC_BACKUP_SET_DESTINATION_TOOL,
          HAMMOC_BACKUP_VERIFY_TOOL,
          HAMMOC_BACKUP_REQUEST_INPUT_TOOL,
          HAMMOC_BACKUP_CONFIGURE_TOOL,
          HAMMOC_BACKUP_RUN_TOOL,
          HAMMOC_SESSION_START_TOOL,
          HAMMOC_OVERVIEW_TOOL,
          HAMMOC_DASHBOARD_STATUS_TOOL,
          HAMMOC_CONFIRMATION_STATUS_TOOL,
          HAMMOC_BOARD_LIST_TOOL,
          HAMMOC_BOARD_ISSUE_READ_TOOL,
          HAMMOC_BOARD_ISSUE_CREATE_TOOL,
          HAMMOC_BOARD_UPDATE_TOOL,
          HAMMOC_BOARD_STORY_STATUS_TOOL,
          HAMMOC_BOARD_CARD_ACTION_TOOL,
          HAMMOC_BOARD_ISSUE_DELETE_TOOL,
          HAMMOC_BOARD_ATTACHMENT_DELETE_TOOL,
          HAMMOC_BOARD_ISSUES_MIGRATE_TOOL,
          ...PROJECT_ADMIN_TOOLS,
          ...SESSION_TIDY_TOOLS,
          ...CONVERSATION_FLOW_TOOLS,
          HAMMOC_GIT_STATUS_TOOL,
          HAMMOC_GIT_LOG_TOOL,
          HAMMOC_GIT_BRANCHES_TOOL,
          HAMMOC_RUNNER_SCRIPT_LIST_TOOL,
          HAMMOC_RUNNER_SCRIPT_READ_TOOL,
          HAMMOC_RUNNER_SCRIPT_CREATE_TOOL,
          HAMMOC_RUNNER_SCRIPT_UPDATE_TOOL,
          HAMMOC_RUNNER_SCRIPT_DELETE_TOOL,
          HAMMOC_RUNNER_INSTANCE_SOURCE_TOOL,
          HAMMOC_RUNNER_PAUSE_TOOL,
          HAMMOC_RUNNER_RESUME_TOOL,
          HAMMOC_RUNNER_INSTANCE_DELETE_TOOL,
          HAMMOC_RUNNER_RELEASE_SESSION_TOOL,
          HAMMOC_RUNNER_RESTORE_FAILURE_RELEASE_TOOL,
          HAMMOC_RUNNER_ERROR_STOPS_TOOL,
          HAMMOC_SNIPPET_UPDATE_TOOL,
          HAMMOC_SNIPPET_DELETE_TOOL,
          HAMMOC_SNIPPET_COPY_TOOL,
          HAMMOC_SNIPPET_EXPAND_TOOL,
          HAMMOC_SCHEDULE_AUTO_RESUME_STATUS_TOOL,
          HAMMOC_SCHEDULE_CANCEL_ANY_TOOL,
          HAMMOC_SETTINGS_READ_TOOL,
          HAMMOC_SETTINGS_INSTRUCTIONS_TEMPLATE_TOOL,
          HAMMOC_SETTINGS_UPDATE_TOOL,
          HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL,
          HAMMOC_SETTINGS_CLI_PATH_TOOL,
          HAMMOC_NOTIFICATION_SETTINGS_UPDATE_TOOL,
          HAMMOC_NOTIFICATION_TEST_TOOL,
          HAMMOC_ACCOUNT_INFO_TOOL,
          HAMMOC_ACCOUNTS_RECONCILE_TOOL,
          HAMMOC_ENGINE_STATUS_TOOL,
          HAMMOC_CODEX_MODELS_TOOL,
          HAMMOC_CODEX_USAGE_TOOL,
          HAMMOC_CODEX_RESET_CREDIT_USE_TOOL,
          HAMMOC_CODEX_INSTALL_TOOL,
          HAMMOC_CODEX_IMAGE_CLEANUP_PREVIEW_TOOL,
          HAMMOC_CODEX_IMAGE_CLEANUP_TOOL,
          HAMMOC_CODEX_IMAGE_CLEANUP_CANCEL_TOOL,
          HAMMOC_SERVER_STATUS_TOOL,
          HAMMOC_BACKUP_BINARY_PATH_TOOL,
          HAMMOC_BACKUP_SNAPSHOTS_TOOL,
          HAMMOC_BACKUP_SNAPSHOT_DIFF_TOOL,
          HAMMOC_BACKUP_MAINTENANCE_GUIDANCE_TOOL,
          HAMMOC_BACKUP_TARGETS_UPDATE_TOOL,
          HAMMOC_BACKUP_CAPACITY_REFRESH_TOOL,
          HAMMOC_BACKUP_CAPACITY_THRESHOLD_TOOL,
          HAMMOC_BACKUP_CANCEL_TOOL,
          HAMMOC_BACKUP_LOSS_ALERT_ACK_TOOL,
          HAMMOC_BACKUP_BINARY_RESCAN_TOOL,
          HAMMOC_BACKUP_DISCONNECT_TOOL,
          HAMMOC_HARNESS_CLAUDE_MD_READ_TOOL,
          HAMMOC_HARNESS_ITEMS_LIST_TOOL,
          HAMMOC_HARNESS_ITEM_READ_TOOL,
          HAMMOC_HARNESS_OUTPUT_STYLES_LIST_TOOL,
          HAMMOC_HARNESS_PERMISSIONS_READ_TOOL,
          HAMMOC_HARNESS_SHARE_SCOPE_TOOL,
          HAMMOC_HARNESS_LINT_TOOL,
          HAMMOC_HARNESS_ONBOARDING_STATUS_TOOL,
          HAMMOC_HARNESS_BMAD_CONFIG_READ_TOOL,
          HAMMOC_HARNESS_OBSERVABILITY_TOOL,
          HAMMOC_HARNESS_TOKEN_COUNT_EXACT_TOOL,
          HAMMOC_HARNESS_MARKETPLACE_CATALOG_TOOL,
          HAMMOC_HARNESS_TOOL_BUNDLES_READ_TOOL,
          HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL,
          HAMMOC_HARNESS_BODY_UPDATE_TOOL,
          HAMMOC_HARNESS_SECRET_ENV_REF_TOOL,
          HAMMOC_HARNESS_BUNDLED_SKILL_TOGGLE_TOOL,
          HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL,
          HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL,
          HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL,
          HAMMOC_HARNESS_TOKENIZER_SET_TOOL,
          HAMMOC_HARNESS_LINT_RULES_UPDATE_TOOL,
          HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL,
          HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL,
          HAMMOC_HARNESS_ITEM_WRITE_TOOL,
          HAMMOC_HARNESS_ITEM_COPY_TOOL,
          HAMMOC_HARNESS_SKILL_FILE_WRITE_TOOL,
          HAMMOC_HARNESS_ITEM_DELETE_TOOL,
          // Story 61.14 — harness code-run / guard surface
          HAMMOC_HARNESS_HOOKS_READ_TOOL,
          HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL,
          HAMMOC_HARNESS_PLUGINS_LIST_TOOL,
          HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL,
          HAMMOC_HARNESS_CONTEXT_BUILDER_READ_TOOL,
          HAMMOC_HARNESS_HOOK_WRITE_TOOL,
          HAMMOC_HARNESS_HOOK_COPY_TOOL,
          HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL,
          HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL,
          HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL,
          HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL,
          HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL,
          HAMMOC_HARNESS_HOOK_DELETE_TOOL,
          HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL,
          HAMMOC_HARNESS_TRANSCRIPT_RETENTION_READ_TOOL,
          HAMMOC_HARNESS_TRANSCRIPT_RETENTION_SET_TOOL,
          HAMMOC_METHODOLOGY_STATUS_TOOL,
          HAMMOC_METHODOLOGY_STORY_CATALOG_TOOL,
          HAMMOC_GROVESPEC_REVIEW_EVIDENCE_TOOL,
          HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL,
          HAMMOC_METHODOLOGY_ACTION_RUN_TOOL,
        ].sort(),
      );

      // RU-05.1 v2 #12: every snippet tool names its project with `projectSlug` — none drops it.
      for (const name of [
        HAMMOC_SNIPPET_LIST_TOOL,
        HAMMOC_SNIPPET_READ_TOOL,
        HAMMOC_SNIPPET_CREATE_TOOL,
        HAMMOC_SNIPPET_UPDATE_TOOL,
        HAMMOC_SNIPPET_DELETE_TOOL,
        HAMMOC_SNIPPET_COPY_TOOL,
        HAMMOC_SNIPPET_EXPAND_TOOL,
        HAMMOC_SNIPPET_INJECT_TOOL,
      ]) {
        const t = tools.tools.find((x) => x.name === name)!;
        expect(Object.keys(t.inputSchema.properties ?? {}), name).toContain('projectSlug');
      }
      // RU-05.1 v2 #13: no tool tells the model, unconditionally, never to send a card's request
      // again — the ledger reuses only an OPEN card, so the instruction holds while it is open.
      for (const t of tools.tools) {
        for (const m of (t.description ?? '').matchAll(/(send it again|same request again)(.{0,40})/g)) {
          expect(m[2], `${t.name}: "${m[0]}"`).toMatch(/^ while that card is open/);
        }
      }
      const status = tools.tools.find((t) => t.name === HAMMOC_CONFIRMATION_STATUS_TOOL)!;
      expect(status.annotations).toMatchObject({ readOnlyHint: true });
      expect(status.inputSchema.required).toEqual(['cardId']);

      const push = tools.tools.find((t) => t.name === HAMMOC_CHAIN_PUSH_TOOL)!;
      const props = (push.inputSchema as {
        properties?: Record<string, { type?: string; items?: { type?: string }; enum?: string[] }>;
        required?: string[];
      }).properties!;
      expect(Object.keys(props).sort()).toEqual(['interruptRun', 'permissionMode', 'projectSlug', 'prompts', 'sessionId']);
      expect(props.prompts.type).toBe('array');
      expect(props.prompts.items?.type).toBe('string');
      expect((push.inputSchema as { required?: string[] }).required).toEqual(['prompts']);
      // The shared permission-mode enum roundtrips (zod v4 raw shape → JSON Schema — the
      // Task 1 spike regression pin, carried by chain_push since the queue tools retired).
      expect(props.permissionMode.enum).toEqual(
        expect.arrayContaining(['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan', 'dontAsk']),
      );

      // create's scope enum excludes bundled at the wire level too (AC5 schema guard).
      const create = tools.tools.find((t) => t.name === HAMMOC_SNIPPET_CREATE_TOOL)!;
      const createProps = (create.inputSchema as { properties?: Record<string, { enum?: string[] }> }).properties!;
      expect(createProps.scope.enum).toEqual(['project', 'user']);

      // usage_status is argument-free; session_list carries bounded pagination args.
      const usage = tools.tools.find((t) => t.name === HAMMOC_USAGE_STATUS_TOOL)!;
      expect(usage.annotations).toMatchObject({ readOnlyHint: true });
      const list = tools.tools.find((t) => t.name === HAMMOC_SESSION_LIST_TOOL)!;
      const listProps = (list.inputSchema as { properties?: Record<string, unknown> }).properties!;
      expect(Object.keys(listProps).sort()).toEqual(['includeEmpty', 'limit', 'projectSlug']);
      // Story 60.3: session_start's arguments; overview is argument-free and read-only.
      const start = tools.tools.find((t) => t.name === HAMMOC_SESSION_START_TOOL)!;
      const startSchema = start.inputSchema as { properties?: Record<string, { enum?: string[] }>; required?: string[] };
      expect(Object.keys(startSchema.properties!).sort()).toEqual(['engine', 'message', 'projectSlug', 'wait']);
      expect(startSchema.required).toEqual(['message']);
      expect(startSchema.properties!.engine.enum).toEqual(['claude', 'codex']);
      const overview = tools.tools.find((t) => t.name === HAMMOC_OVERVIEW_TOOL)!;
      expect(overview.annotations).toMatchObject({ readOnlyHint: true });
      // Story 61.3: the card action's arguments (the shared action ids) and an R5 tool's confirm.
      const card = tools.tools.find((t) => t.name === HAMMOC_BOARD_CARD_ACTION_TOOL)!;
      const cardSchema = card.inputSchema as { properties?: Record<string, { enum?: string[] }>; required?: string[] };
      expect(Object.keys(cardSchema.properties!).sort()).toEqual(['action', 'engine', 'itemId', 'projectSlug', 'wait']);
      expect(cardSchema.required?.sort()).toEqual(['action', 'itemId']);
      expect(cardSchema.properties!.action.enum).toContain('quick-fix');
      const del = tools.tools.find((t) => t.name === HAMMOC_BOARD_ISSUE_DELETE_TOOL)!;
      expect(del.annotations).toMatchObject({ destructiveHint: true });
      expect((del.inputSchema as { required?: string[] }).required).toEqual(expect.arrayContaining(['issueId', 'confirm']));
    } finally {
      await client.close();
      mcpSessionRegistry.revokeBySession('sess-endpoint-c1');
    }
  });

  it('roundtrips array content intact: chain_push validation judgments see the exact elements', async () => {
    const token = mcpSessionRegistry.issueForSession('sess-endpoint-c2', {
      projectSlug: 'c-proj-2',
      projectPath: '/p/c-proj-2',
    });
    const client = new Client({ name: 'c-client-2', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    try {
      await client.connect(transport);

      // A whitespace-only element at index 1 → index-specific rejection (array content parsed).
      const blank = await client.callTool({
        name: HAMMOC_CHAIN_PUSH_TOOL,
        arguments: { prompts: ['ok', '   '] },
      });
      expect(blank.isError).toBe(true);
      expect((blank.content as Array<{ text: string }>)[0].text).toMatch(/index 1/);

      // A non-UUID cross-session target → rejected before any existence check or push.
      const badTarget = await client.callTool({
        name: HAMMOC_CHAIN_PUSH_TOOL,
        arguments: { prompts: ['fine'], sessionId: 'not-a-uuid' },
      });
      expect(badTarget.isError).toBe(true);
      expect((badTarget.content as Array<{ text: string }>)[0].text).toMatch(/not a valid session id/i);
    } finally {
      await client.close();
      mcpSessionRegistry.revokeBySession('sess-endpoint-c2');
    }
  });

  it('rejects schema-violating chain_push args before the handler (array expected)', async () => {
    const token = mcpSessionRegistry.issueForSession('sess-endpoint-c3', { projectSlug: 'c-proj-3' });
    const client = new Client({ name: 'c-client-3', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    try {
      await client.connect(transport);
      const result = await client.callTool({
        name: HAMMOC_CHAIN_PUSH_TOOL,
        arguments: { prompts: 'not-an-array' },
      });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ text: string }>)[0].text;
      expect(text).toMatch(/Input validation error/i);
      expect(text).toMatch(/prompts/);
    } finally {
      await client.close();
      mcpSessionRegistry.revokeBySession('sess-endpoint-c3');
    }
  });

  it('snippet_read roundtrips content + the derived arg schema as structuredContent', async () => {
    vi.spyOn(snippetService, 'read').mockResolvedValue({
      scope: 'user',
      name: 'demo',
      content: 'Do {arg1} and {arg2}\n---\nThen {context}',
      mtime: '2026-07-15T00:00:00.000Z',
      size: 40,
      absolutePath: '/home/.hammoc/snippets/demo.md',
    });
    const token = mcpSessionRegistry.issueForSession('sess-endpoint-c4', { projectSlug: 'c-proj-4' });
    const client = new Client({ name: 'c-client-4', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    try {
      await client.connect(transport);
      const result = await client.callTool({
        name: HAMMOC_SNIPPET_READ_TOOL,
        arguments: { name: 'demo', scope: 'user' },
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        scope: 'user',
        name: 'demo',
        argSchema: { argCount: 2, expectsContext: true, promptCount: 2 },
      });
    } finally {
      await client.close();
      mcpSessionRegistry.revokeBySession('sess-endpoint-c4');
    }
  });

  // Story 40.2 — DNS-rebinding guard. The TRAP: legitimate local clients send NO Origin (the
  // handshake test above already proves that path succeeds). Only a cross-origin BROWSER request
  // (an Origin that is not loopback) is rejected — and before the token is even weighed (403).
  it('rejects a cross-origin browser initialize (Origin: evil) with 403, no session touched', async () => {
    const token = mcpSessionRegistry.issueForSession('sess-origin', { projectSlug: 'p' });
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
          Origin: 'http://evil.example.com',
        },
        body: JSON.stringify(initializeBody()),
      });
      expect(res.status).toBe(403);
    } finally {
      mcpSessionRegistry.revokeBySession('sess-origin');
    }
  });

  // RU-16 verify6 new-A (A1) — MCP SDK 1.32 caps a JSON-RPC batch at 100 messages. Hammoc hands
  // the SDK its own pre-parsed body, so the cap must still be reached through that path.
  it('rejects a JSON-RPC batch of 101 messages with 400 / -32600', async () => {
    const token = mcpSessionRegistry.issueForSession('sess-batch', { projectSlug: 'p' });
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    };
    try {
      const init = await fetch(url, { method: 'POST', headers, body: JSON.stringify(initializeBody()) });
      expect(init.status).toBe(200);
      const sid = init.headers.get('mcp-session-id');
      expect(sid).toBeTruthy();
      await init.body?.cancel();

      const batch = Array.from({ length: 101 }, (_, i) => ({ jsonrpc: '2.0', id: i + 2, method: 'ping' }));
      const res = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': sid!, 'mcp-protocol-version': '2025-06-18' },
        body: JSON.stringify(batch),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: { code?: number } };
      expect(body.error?.code).toBe(-32600);
    } finally {
      mcpSessionRegistry.revokeBySession('sess-batch');
    }
  });

  // Story 40.2 — idle sweep of crash-orphaned transports. A live session is refreshed on each
  // request and shielded by keepSid; only a transport idle past the threshold with no protection
  // is reaped. Driven with an injected `now` so no wall-clock wait is needed.
  it('sweepIdleTransports keeps fresh/keepSid transports and reaps the idle one', async () => {
    // Deterministic baseline — reap anything a prior test left dangling.
    hammocMcpService.sweepIdleTransports({ now: Number.MAX_SAFE_INTEGER });

    const token = mcpSessionRegistry.issueForSession('sess-sweep', { projectSlug: 'p' });
    const client = new Client({ name: 'sweep-client', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    try {
      await client.connect(transport);
      const sid = transport.sessionId;
      expect(sid).toBeTruthy();
      expect(hammocMcpService.activeSessionCount).toBe(1);

      // Not idle (now = present) → nothing reaped.
      expect(hammocMcpService.sweepIdleTransports({ now: Date.now() })).toBe(0);
      expect(hammocMcpService.activeSessionCount).toBe(1);

      // Idle past the threshold BUT protected by keepSid → still not reaped.
      const future = Date.now() + MCP_TRANSPORT_IDLE_MS + 1000;
      expect(hammocMcpService.sweepIdleTransports({ now: future, keepSid: sid })).toBe(0);
      expect(hammocMcpService.activeSessionCount).toBe(1);

      // Idle past the threshold, unprotected → reaped.
      expect(hammocMcpService.sweepIdleTransports({ now: future })).toBe(1);
      expect(hammocMcpService.activeSessionCount).toBe(0);
    } finally {
      try { await client.close(); } catch { /* transport already reaped */ }
      mcpSessionRegistry.revokeBySession('sess-sweep');
    }
  });
});
