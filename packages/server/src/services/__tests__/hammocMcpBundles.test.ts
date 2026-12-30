/**
 * Story 61.2 (AC 4–6, 15): the tool-bundle boundary of the Hammoc MCP server, driven by the
 * real MCP SDK client over loopback HTTP — the list a session sees, the refusal before a
 * handler runs, and re-matching an open session when the value changes.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import express from 'express';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { resolveHammocToolSelection, type HammocToolSelection } from '@hammoc/shared';
import { HammocMcpService, HAMMOC_MCP_ROUTE, HAMMOC_SNIPPET_LIST_TOOL } from '../hammocMcpService.js';
import { DEFAULT_HAMMOC_TOOL_TABLES, type HammocToolTables } from '../../utils/hammocToolBundles.js';
import { TOOL_BUNDLES } from '../../utils/mcpCoverage.js';
import { mcpSessionRegistry, type McpSessionContext } from '../../utils/mcpSessionRegistry.js';
import { grantRunLevel, resetRunLevelGrants, takeRunLevelGrant } from '../../utils/runLevelGrants.js';
import { snippetService } from '../snippetService.js';
import { preferencesService } from '../preferencesService.js';

const FAKE_R5 = 'hammoc_fake_r5_delete';
const fakeHandler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ran' }] }));

/** The real tables plus one fake R5 tool in the runner bundle — the real roster stays untouched. */
const TABLES: HammocToolTables = {
  grades: new Map([...DEFAULT_HAMMOC_TOOL_TABLES.grades, [FAKE_R5, 'R5']]),
  bundles: { ...DEFAULT_HAMMOC_TOOL_TABLES.bundles, [FAKE_R5]: { bundle: 'runner' } },
};
const registerFake = (server: McpServer) => {
  server.registerTool(FAKE_R5, { description: 'fake R5 tool (test only)' }, fakeHandler);
};

/** Per-project selection the injected resolver reads (undefined = standard). */
const selections = new Map<string, HammocToolSelection>();

function startServer(service: HammocMcpService): Promise<{ server: Server; url: string }> {
  const app = express();
  app.use(express.json());
  for (const m of ['post', 'get', 'delete'] as const) app[m](HAMMOC_MCP_ROUTE, (req, res) => service.handleRequest(req, res));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${HAMMOC_MCP_ROUTE}` });
    });
  });
}

async function connect(url: string, sessionId: string, ctx: Omit<McpSessionContext, 'sessionId'>) {
  const token = mcpSessionRegistry.issueForSession(sessionId, ctx);
  const client = new Client({ name: 'bundle-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return {
    client,
    names: async () => (await client.listTools()).tools.map((t) => t.name),
    close: async () => { await client.close(); mcpSessionRegistry.revokeBySession(sessionId); },
  };
}

/** Story 61.3: the board bundle's tools, by the R5 switch. */
const BOARD_R1_R2 = [
  'hammoc_board_card_action',
  'hammoc_board_issue_create',
  'hammoc_board_issue_read',
  'hammoc_board_list',
  'hammoc_board_story_status',
  'hammoc_board_update',
];
const BOARD_R5 = ['hammoc_board_attachment_delete', 'hammoc_board_issue_delete', 'hammoc_board_issues_migrate'];

/** Story 61.4: the project-admin bundle's tools, and its three R5 tools. */
const PROJECT_ADMIN_ALL = Object.entries(TOOL_BUNDLES).filter(([, v]) => v.bundle === 'project-admin').map(([n]) => n);
const PROJECT_ADMIN_R5 = ['hammoc_project_delete', 'hammoc_project_methodology_transition', 'hammoc_project_relocation_backup_delete', 'hammoc_project_archive', 'hammoc_project_archive_delete'];

/** Story 61.5: the session-tidy bundle's tools, its four R5 tools, and the permission-mode tool (conversation-flow). */
const SESSION_TIDY_ALL = Object.entries(TOOL_BUNDLES).filter(([, v]) => v.bundle === 'session-tidy').map(([n]) => n);
const SESSION_TIDY_R5 = ['hammoc_chain_clear', 'hammoc_chain_remove', 'hammoc_session_cleanup_phantom', 'hammoc_session_delete'];
const PERMISSION_MODE_TOOL = 'hammoc_session_permission_mode';

/** Story 61.6: the seven conversation-flow tools (the bundle's other one is the permission mode). */
const CONVERSATION_FLOW_61_6 = [
  'hammoc_session_send',
  'hammoc_session_steer',
  'hammoc_session_edit_branch',
  'hammoc_session_summarize_from',
  'hammoc_session_branches',
  'hammoc_session_rewind_preview',
  'hammoc_session_rewind_files',
];

/** Story 61.7: the three Git read tools (the `git-read` bundle). */
const GIT_READ_61_7 = ['hammoc_git_status', 'hammoc_git_log', 'hammoc_git_branches'];

/** Story 61.8: the runner / snippet / schedule additions, and their four R5 tools. */
const RSS_61_8 = [
  'hammoc_runner_script_list',
  'hammoc_runner_script_read',
  'hammoc_runner_script_create',
  'hammoc_runner_script_update',
  'hammoc_runner_script_delete',
  'hammoc_runner_instance_source',
  'hammoc_runner_pause',
  'hammoc_runner_resume',
  'hammoc_runner_instance_delete',
  'hammoc_runner_release_session',
  'hammoc_runner_restore_failure_release',
  'hammoc_runner_error_stops',
  'hammoc_snippet_update',
  'hammoc_snippet_delete',
  'hammoc_snippet_copy',
  'hammoc_snippet_expand',
  'hammoc_schedule_auto_resume_status',
  'hammoc_schedule_cancel_any',
];
const RSS_61_8_R5 = ['hammoc_runner_script_delete', 'hammoc_runner_instance_delete', 'hammoc_snippet_delete', 'hammoc_schedule_cancel_any'];

/** Story 61.9: the sixteen `settings` tools (one R5) and the nine `backup` additions. */
const SETTINGS_61_9 = [
  'hammoc_settings_read',
  'hammoc_settings_instructions_template',
  'hammoc_settings_update',
  'hammoc_settings_permission_update',
  'hammoc_settings_cli_path',
  'hammoc_notification_settings_update',
  'hammoc_notification_test',
  'hammoc_account_info',
  'hammoc_accounts_reconcile',
  'hammoc_engine_status',
  'hammoc_codex_models',
  'hammoc_codex_usage',
  'hammoc_codex_image_cleanup_preview', // ISSUE-196
  'hammoc_codex_image_cleanup',
  'hammoc_codex_image_cleanup_cancel',
  'hammoc_codex_reset_credit_use',
  'hammoc_codex_install',
  'hammoc_server_status',
  'hammoc_backup_binary_path',
];
const BACKUP_61_9 = [
  'hammoc_backup_snapshots',
  'hammoc_backup_snapshot_diff',
  'hammoc_backup_maintenance_guidance',
  'hammoc_backup_targets_update',
  'hammoc_backup_capacity_refresh',
  'hammoc_backup_capacity_threshold',
  'hammoc_backup_cancel',
  'hammoc_backup_loss_alert_ack',
  'hammoc_backup_binary_rescan',
];

/** Story 61.10: the twenty-eight `harness` tools (one R5). */
const HARNESS_61_10 = [
  'hammoc_harness_claude_md_read',
  'hammoc_harness_items_list',
  'hammoc_harness_item_read',
  'hammoc_harness_output_styles_list',
  'hammoc_harness_permissions_read',
  'hammoc_harness_share_scope',
  'hammoc_harness_lint',
  'hammoc_harness_onboarding_status',
  'hammoc_harness_bmad_config_read',
  'hammoc_harness_observability',
  'hammoc_harness_token_count_exact',
  'hammoc_harness_marketplace_catalog',
  'hammoc_harness_tool_bundles_read',
  'hammoc_harness_claude_md_write',
  'hammoc_harness_body_update',
  'hammoc_harness_secret_env_ref',
  'hammoc_harness_bundled_skill_toggle',
  'hammoc_harness_output_style_apply',
  'hammoc_harness_gitignore_local_pattern',
  'hammoc_harness_bmad_config_update',
  'hammoc_harness_tokenizer_set',
  'hammoc_harness_lint_rules_update',
  'hammoc_harness_permissions_update',
  'hammoc_harness_tool_bundles_update',
  'hammoc_harness_item_write',
  'hammoc_harness_item_copy',
  'hammoc_harness_skill_file_write',
  'hammoc_harness_item_delete',
];

/** Story 61.14: the fourteen harness code-run / guard tools (two R5). */
const HARNESS_61_14 = [
  'hammoc_harness_hooks_read',
  'hammoc_harness_mcp_servers_read',
  'hammoc_harness_plugins_list',
  'hammoc_harness_codex_hooks_read',
  'hammoc_harness_context_builder_read',
  'hammoc_harness_hook_write',
  'hammoc_harness_hook_copy',
  'hammoc_harness_mcp_server_write',
  'hammoc_harness_mcp_server_copy',
  'hammoc_harness_plugin_toggle',
  'hammoc_harness_context_builder_write',
  'hammoc_harness_codex_hook_revoke',
  'hammoc_harness_hook_delete',
  'hammoc_harness_mcp_server_delete',
];
/** Story 61.15: the transcript retention read and change (R5). */
const HARNESS_61_15 = ['hammoc_harness_transcript_retention_read', 'hammoc_harness_transcript_retention_set'];
const HARNESS_ALL = [...HARNESS_61_10, ...HARNESS_61_14, ...HARNESS_61_15];
const HARNESS_R5 = ['hammoc_harness_item_delete', 'hammoc_harness_hook_delete', 'hammoc_harness_mcp_server_delete', 'hammoc_harness_transcript_retention_set'];
/** The confirmation-card status read (R1, status-read) added by RU-05.1 v2 #13 — visible wherever status-read is on. */
const CONFIRMATION_STATUS = 'hammoc_confirmation_status';
/**
 * The standard selection's visible count, counted by hand (an independent expectation — never derive it from
 * TOOL_BUNDLES × the grade table, or a widened boundary would pass): the 36 existing tools + the 6 board R1·R2 +
 * the 8 session-tidy R1·R2 + the 14 Story 61.8 R1·R2 + the 9 Story 61.9 backup tools + the 5 Story 61.13
 * methodology tools + the Story 61.11 dashboard status + RU-05.1 v2 #13's confirmation status + ISSUE-192's
 * two session-tidy engine tools (R2).
 */
const STANDARD_COUNT = 36 + 6 + 8 + 14 + 9 + 5 + 1 + 1 + 2;

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? '');

describe('Story 61.2 — tool-bundle boundary (injected selection)', () => {
  const service = new HammocMcpService({
    resolveToolSelection: async (ctx) => resolveHammocToolSelection(ctx?.projectSlug ? selections.get(ctx.projectSlug) : undefined, undefined),
    toolTables: TABLES,
    extraRegistrars: [registerFake],
  });
  let server: Server;
  let url: string;

  beforeAll(async () => ({ server, url } = await startServer(service)));
  afterAll(() => { server?.close(); });
  afterEach(() => { selections.clear(); vi.restoreAllMocks(); fakeHandler.mockClear(); });

  it('standard (no setting) shows the 36 existing tools + the 6 board R1·R2 + the 8 session-tidy R1·R2 + the 14 Story 61.8 R1·R2 + the 9 Story 61.9 backup tools + the 5 Story 61.13 methodology tools + the Story 61.11 dashboard status + the RU-05.1 v2 #13 confirmation status and hides the R5 tools', async () => {
    const c = await connect(url, 'b-std', { projectSlug: 'p-std' });
    try {
      const names = await c.names();
      expect(names).toHaveLength(STANDARD_COUNT);
      expect(names).toContain(CONFIRMATION_STATUS);
      expect(names.filter((n) => SESSION_TIDY_ALL.includes(n)).sort()).toEqual(SESSION_TIDY_ALL.filter((n) => !SESSION_TIDY_R5.includes(n)).sort());
      expect(names).not.toContain(PERMISSION_MODE_TOOL);
      expect(names).not.toContain(FAKE_R5);
      expect(names.filter((n) => n.startsWith('hammoc_board_')).sort()).toEqual(BOARD_R1_R2);
    } finally { await c.close(); }
  });

  it('Story 61.3: all features shows all nine board tools; the board bundle off shows none', async () => {
    selections.set('p-all', { preset: 'all' });
    const all = await connect(url, 'b-all', { projectSlug: 'p-all' });
    const noBoard = ['status-read', 'delegate', 'runner', 'schedule', 'snippet', 'project-create-move', 'backup'];
    selections.set('p-noboard', { preset: 'custom', bundles: noBoard, allowIrreversible: true });
    const off = await connect(url, 'b-noboard', { projectSlug: 'p-noboard' });
    try {
      const names = await all.names();
      expect(names).toHaveLength(36 + 9 + 14 + 13 + 8 + 3 + 18 + 25 + 28 + 5 + 14 + 2 + 1 + 1 + 1 + 1 + 2 + 1 + 1 + 5 + 3); // + ISSUE-196's three Codex image-cleanup tools (settings) + ISSUE-195's five project-archive tools (project-admin) + BS-54's WeaveDoc upgrade (project-admin) + BS-52's GroveSpec upgrade (project-admin) + ISSUE-192's two engine tools + 61.11 dashboard status + the fake R5 tool + RU-13.4 v2 #29's backup disconnect (R5) + RU-05.1 v2 #13's confirmation status (R1, status-read) (61.12: conversation flow 7 → 8; 61.13: methodology 5; 61.14: harness 28 → 42; 61.15: harness 42 → 44)
      expect(names.filter((n) => n.startsWith('hammoc_board_')).sort()).toEqual([...BOARD_R1_R2, ...BOARD_R5].sort());
      expect((await off.names()).filter((n) => n.startsWith('hammoc_board_'))).toEqual([]);
    } finally { await all.close(); await off.close(); }
  });

  it('Story 61.4: all features shows the twenty-one project-admin tools (BS-52 adds the GroveSpec upgrade, BS-54 the WeaveDoc upgrade, ISSUE-195 the five archive tools); the bundle on with the switch off hides the R5 five and refuses them', async () => {
    selections.set('p-admin-all', { preset: 'all' });
    const all = await connect(url, 'b-admin-all', { projectSlug: 'p-admin-all' });
    selections.set('p-admin-safe', { preset: 'custom', bundles: ['project-admin'], allowIrreversible: false });
    const safe = await connect(url, 'b-admin-safe', { projectSlug: 'p-admin-safe' });
    try {
      expect((await all.names()).filter((n) => PROJECT_ADMIN_ALL.includes(n)).sort()).toEqual([...PROJECT_ADMIN_ALL].sort());
      expect((await safe.names()).sort()).toEqual(PROJECT_ADMIN_ALL.filter((n) => !PROJECT_ADMIN_R5.includes(n)).sort());
      for (const name of PROJECT_ADMIN_R5) {
        const r = await safe.client.callTool({ name, arguments: { confirm: 'x', projectSlug: 'p-admin-safe', journalId: 'j', archiveId: 'a', targetMethodology: 'none' } });
        expect(r.isError).toBe(true);
        expect(textOf(r)).toMatch(/disabled/);
      }
    } finally { await all.close(); await safe.close(); }
  });

  it('Story 61.5: all features shows the thirteen session-tidy / permission-mode tools; under standard the R5 four and the permission-mode tool are refused', async () => {
    selections.set('p-tidy-all', { preset: 'all' });
    const all = await connect(url, 'b-tidy-all', { projectSlug: 'p-tidy-all' });
    const std = await connect(url, 'b-tidy-std', { projectSlug: 'p-tidy-std' });
    try {
      const names = await all.names();
      expect(names.filter((n) => SESSION_TIDY_ALL.includes(n)).sort()).toEqual([...SESSION_TIDY_ALL].sort());
      expect(names).toContain(PERMISSION_MODE_TOOL);
      const sid = '11111111-2222-3333-4444-555555555555';
      for (const name of [...SESSION_TIDY_R5, PERMISSION_MODE_TOOL]) {
        const r = await std.client.callTool({ name, arguments: { sessionId: sid, sessionIds: [sid], itemId: 'x', mode: 'default', confirm: name === 'hammoc_session_delete' ? [sid] : 'x' } });
        expect(r.isError, name).toBe(true);
        expect(textOf(r), name).toMatch(/disabled/);
      }
    } finally { await all.close(); await std.close(); }
  });

  it('Story 61.12: the fork is listed under all features only; under standard it is refused', async () => {
    selections.set('p-fork-all', { preset: 'all' });
    const all = await connect(url, 'b-fork-all', { projectSlug: 'p-fork-all' });
    const std = await connect(url, 'b-fork-std', { projectSlug: 'p-fork-std' });
    try {
      expect(await all.names()).toContain('hammoc_session_fork');
      expect(await std.names()).not.toContain('hammoc_session_fork');
      const sid = '11111111-2222-3333-4444-555555555555';
      const r = await std.client.callTool({ name: 'hammoc_session_fork', arguments: { sessionId: sid, message: 'x' } });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/disabled/);
    } finally { await all.close(); await std.close(); }
  });

  it('Story 61.6: all features shows the seven conversation-flow tools; under standard none is listed and each is refused', async () => {
    selections.set('p-flow-all', { preset: 'all' });
    const all = await connect(url, 'b-flow-all', { projectSlug: 'p-flow-all' });
    const std = await connect(url, 'b-flow-std', { projectSlug: 'p-flow-std' });
    try {
      expect((await all.names()).filter((n) => CONVERSATION_FLOW_61_6.includes(n)).sort()).toEqual([...CONVERSATION_FLOW_61_6].sort());
      expect((await std.names()).filter((n) => CONVERSATION_FLOW_61_6.includes(n))).toEqual([]);
      const sid = '11111111-2222-3333-4444-555555555555';
      for (const name of CONVERSATION_FLOW_61_6) {
        const r = await std.client.callTool({ name, arguments: { sessionId: sid, messageUuid: sid, content: 'x', confirm: sid } });
        expect(r.isError, name).toBe(true);
        expect(textOf(r), name).toMatch(/disabled/);
      }
    } finally { await all.close(); await std.close(); }
  });

  it('Story 61.7: all features shows the three Git read tools; under standard none is listed and each is refused', async () => {
    selections.set('p-git-all', { preset: 'all' });
    const all = await connect(url, 'b-git-all', { projectSlug: 'p-git-all' });
    const std = await connect(url, 'b-git-std', { projectSlug: 'p-git-std' });
    try {
      expect((await all.names()).filter((n) => GIT_READ_61_7.includes(n)).sort()).toEqual([...GIT_READ_61_7].sort());
      expect((await std.names()).filter((n) => GIT_READ_61_7.includes(n))).toEqual([]);
      for (const name of GIT_READ_61_7) {
        const r = await std.client.callTool({ name, arguments: {} });
        expect(r.isError, name).toBe(true);
        expect(textOf(r), name).toMatch(/disabled/);
      }
    } finally { await all.close(); await std.close(); }
  });

  it('Story 61.8: all features shows the eighteen runner / snippet / schedule tools; under standard the R1·R2 fourteen are listed and the R5 four are refused', async () => {
    selections.set('p-rss-all', { preset: 'all' });
    const all = await connect(url, 'b-rss-all', { projectSlug: 'p-rss-all' });
    const std = await connect(url, 'b-rss-std', { projectSlug: 'p-rss-std' });
    try {
      expect((await all.names()).filter((n) => RSS_61_8.includes(n)).sort()).toEqual([...RSS_61_8].sort());
      expect((await std.names()).filter((n) => RSS_61_8.includes(n)).sort()).toEqual(RSS_61_8.filter((n) => !RSS_61_8_R5.includes(n)).sort());
      for (const name of RSS_61_8_R5) {
        const r = await std.client.callTool({ name, arguments: { name: 'x', scope: 'user', instanceId: 'x', scheduleId: 'x', confirm: 'x' } });
        expect(r.isError, name).toBe(true);
        expect(textOf(r), name).toMatch(/disabled/);
      }
    } finally { await all.close(); await std.close(); }
  });

  it('Story 61.9: all features shows the twenty-eight tools (ISSUE-196 adds three settings tools); standard lists the nine backup additions but no settings tool, and refuses one called', async () => {
    selections.set('p-619-all', { preset: 'all' });
    const all = await connect(url, 'b-619-all', { projectSlug: 'p-619-all' });
    const std = await connect(url, 'b-619-std', { projectSlug: 'p-619-std' });
    selections.set('p-619-set', { preset: 'custom', bundles: ['settings'], allowIrreversible: false });
    const onlySettings = await connect(url, 'b-619-set', { projectSlug: 'p-619-set' });
    try {
      const allNames = await all.names();
      expect(allNames.filter((n) => [...SETTINGS_61_9, ...BACKUP_61_9].includes(n)).sort()).toEqual([...SETTINGS_61_9, ...BACKUP_61_9].sort());
      const stdNames = await std.names();
      expect(stdNames.filter((n) => BACKUP_61_9.includes(n)).sort()).toEqual([...BACKUP_61_9].sort());
      expect(stdNames.filter((n) => SETTINGS_61_9.includes(n))).toEqual([]);
      for (const name of ['hammoc_settings_read', 'hammoc_settings_update', 'hammoc_backup_binary_path']) {
        const r = await std.client.callTool({ name, arguments: { path: null } });
        expect(r.isError, name).toBe(true);
        expect(textOf(r), name).toMatch(/disabled/);
      }
      // The settings bundle alone, irreversible off: seventeen — the two R5 tools (reset-credit spend, image cleanup) stay off.
      expect((await onlySettings.names()).sort()).toEqual(
        SETTINGS_61_9.filter((n) => n !== 'hammoc_codex_reset_credit_use' && n !== 'hammoc_codex_image_cleanup').sort(),
      );
    } finally { await all.close(); await std.close(); await onlySettings.close(); }
  });

  it('Story 61.10 · 61.14 · 61.15: all features shows the forty-four harness tools; standard lists none and refuses one called; harness alone without irreversible changes is forty', async () => {
    selections.set('p-6110-all', { preset: 'all' });
    const all = await connect(url, 'b-6110-all', { projectSlug: 'p-6110-all' });
    const std = await connect(url, 'b-6110-std', { projectSlug: 'p-6110-std' });
    selections.set('p-6110-h', { preset: 'custom', bundles: ['harness'], allowIrreversible: false });
    const onlyHarness = await connect(url, 'b-6110-h', { projectSlug: 'p-6110-h' });
    try {
      const allNames = await all.names();
      expect(allNames.filter((n) => n.startsWith('hammoc_harness_')).sort()).toEqual([...HARNESS_ALL].sort());
      const stdNames = await std.names();
      expect(stdNames.filter((n) => n.startsWith('hammoc_harness_'))).toEqual([]);
      expect(stdNames).toHaveLength(STANDARD_COUNT);
      for (const name of ['hammoc_harness_claude_md_read', 'hammoc_harness_tool_bundles_update', 'hammoc_harness_hooks_read', 'hammoc_harness_mcp_server_delete', ...HARNESS_61_15]) {
        const r = await std.client.callTool({ name, arguments: { scope: 'user' } });
        expect(r.isError, name).toBe(true);
        expect(textOf(r), name).toMatch(/disabled/);
      }
      // Irreversible changes off: the three deletes and the retention change (R5) stay off — the read stays.
      const onlyHarnessNames = await onlyHarness.names();
      expect(onlyHarnessNames.sort()).toEqual(HARNESS_ALL.filter((n) => !HARNESS_R5.includes(n)).sort());
      expect(onlyHarnessNames).toHaveLength(40);
      expect(onlyHarnessNames).toContain('hammoc_harness_transcript_retention_read');
      const refused = await onlyHarness.client.callTool({ name: 'hammoc_harness_transcript_retention_set', arguments: { days: 365, confirm: '365' } });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toMatch(/disabled/);
    } finally { await all.close(); await std.close(); await onlyHarness.close(); }
  });

  it('Story 61.13: standard and all features show the five methodology tools; the methodology-read bundle off shows none and refuses one called', async () => {
    const METHODOLOGY_61_13 = [
      'hammoc_grovespec_review_evidence',
      'hammoc_methodology_action_run',
      'hammoc_methodology_next_steps',
      'hammoc_methodology_status',
      'hammoc_methodology_story_catalog',
    ];
    const isMethodology = (n: string) => METHODOLOGY_61_13.includes(n);
    selections.set('p-6113-all', { preset: 'all' });
    const all = await connect(url, 'b-6113-all', { projectSlug: 'p-6113-all' });
    const std = await connect(url, 'b-6113-std', { projectSlug: 'p-6113-std' });
    const noMethodology = ['status-read', 'delegate', 'runner', 'schedule', 'snippet', 'project-create-move', 'backup', 'board', 'session-tidy'];
    selections.set('p-6113-off', { preset: 'custom', bundles: noMethodology, allowIrreversible: true });
    const off = await connect(url, 'b-6113-off', { projectSlug: 'p-6113-off' });
    try {
      expect((await all.names()).filter(isMethodology).sort()).toEqual(METHODOLOGY_61_13);
      expect((await std.names()).filter(isMethodology).sort()).toEqual(METHODOLOGY_61_13);
      expect((await off.names()).filter(isMethodology)).toEqual([]);
      const r = await off.client.callTool({ name: 'hammoc_methodology_next_steps', arguments: {} });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/disabled/);
    } finally { await all.close(); await std.close(); await off.close(); }
  });

  it('Story 61.3: under standard a board R5 tool is refused before its handler (hidden → disabled)', async () => {
    const c = await connect(url, 'b-r5', { projectSlug: 'p-r5' });
    try {
      for (const name of BOARD_R5) {
        const r = await c.client.callTool({ name, arguments: { confirm: 'x', issueId: 'ISSUE-1', filename: 'a.png' } });
        expect(r.isError).toBe(true);
        expect(textOf(r)).toMatch(/disabled/);
      }
    } finally { await c.close(); }
  });

  it('off lists no tool and refuses a call', async () => {
    selections.set('p-off', { preset: 'off' });
    const spy = vi.spyOn(snippetService, 'list');
    const c = await connect(url, 'b-off', { projectSlug: 'p-off' });
    try {
      expect(await c.names()).toEqual([]);
      const r = await c.client.callTool({ name: HAMMOC_SNIPPET_LIST_TOOL, arguments: {} });
      expect(r.isError).toBe(true);
      expect(spy).not.toHaveBeenCalled();
    } finally { await c.close(); }
  });

  it('custom without backup drops the 16 backup tools (7 + Story 61.9\'s 9), keeps the other 29 + the 6 board R1·R2 + the 8 session-tidy R1·R2 + the 14 Story 61.8 R1·R2 + the 5 Story 61.13 tools + the Story 61.11 dashboard status + the RU-05.1 v2 #13 confirmation status', async () => {
    const daily = ['status-read', 'delegate', 'runner', 'schedule', 'snippet', 'project-create-move', 'board', 'session-tidy', 'methodology-read'];
    selections.set('p-nobackup', { preset: 'custom', bundles: daily, allowIrreversible: false });
    const c = await connect(url, 'b-nobackup', { projectSlug: 'p-nobackup' });
    try {
      const names = await c.names();
      expect(names).toHaveLength(29 + 1 + 6 + 8 + 14 + 5 + 1 + 2); // + ISSUE-192's two session-tidy engine tools + Story 61.11's dashboard status + Story 61.13's five methodology tools + RU-05.1 v2 #13's confirmation status (R1, status-read)
      expect(names).toContain(CONFIRMATION_STATUS);
      expect(names.some((n) => n.startsWith('hammoc_backup_'))).toBe(false);
    } finally { await c.close(); }
  });

  it('the switch shows the R5 tool; the existing tools ignore it', async () => {
    selections.set('p-sw', { preset: 'custom', bundles: ['runner'], allowIrreversible: false });
    const c = await connect(url, 'b-sw', { projectSlug: 'p-sw' });
    try {
      expect(await c.names()).toHaveLength(6 + 10); // + Story 61.8's ten runner R1·R2 tools
      selections.set('p-sw', { preset: 'custom', bundles: ['runner'], allowIrreversible: true });
      await service.refreshToolVisibility();
      const names = await c.names();
      expect(names).toHaveLength(6 + 12 + 1); // + its two runner R5 tools and the fake
      expect(names).toContain(FAKE_R5);
      await c.client.callTool({ name: FAKE_R5, arguments: {} });
      expect(fakeHandler).toHaveBeenCalledTimes(1);
    } finally { await c.close(); }
  });

  it('re-matching an open session sends list_changed and drops the tools', async () => {
    const c = await connect(url, 'b-refresh', { projectSlug: 'p-refresh' });
    try {
      expect(await c.names()).toHaveLength(STANDARD_COUNT);
      const changed = new Promise<void>((resolve) => c.client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()));
      selections.set('p-refresh', { preset: 'off' });
      await service.refreshToolVisibility();
      await Promise.race([changed, new Promise((_, rej) => setTimeout(() => rej(new Error('no list_changed')), 3000))]);
      expect(await c.names()).toEqual([]);
    } finally { await c.close(); }
  });

  it('a call made before re-matching is refused with the bundle message, handler not run', async () => {
    selections.set('p-race', { preset: 'all' });
    const c = await connect(url, 'b-race', { projectSlug: 'p-race' });
    const spy = vi.spyOn(snippetService, 'list');
    try {
      expect(await c.names()).toContain(FAKE_R5);
      // The value changes, but nothing re-matches the open session yet.
      selections.set('p-race', { preset: 'custom', bundles: ['runner', 'status-read'], allowIrreversible: false });
      const fake = await c.client.callTool({ name: FAKE_R5, arguments: {} });
      expect(fake.isError).toBe(true);
      expect(textOf(fake)).toMatch(/hard to undo/);
      expect(textOf(fake)).toMatch(/Harness Workbench › MCP › Hammoc built-in tools \(Hami: Hami settings\)/);
      expect(fakeHandler).not.toHaveBeenCalled();
      const snip = await c.client.callTool({ name: HAMMOC_SNIPPET_LIST_TOOL, arguments: {} });
      expect(snip.isError).toBe(true);
      expect(textOf(snip)).toMatch(/tool bundle "snippet" is not enabled/);
      expect(spy).not.toHaveBeenCalled();
    } finally { await c.close(); }
  });

  it('QA MCP-612-4: a launch refused by the bundle boundary uses up the run level picked on its approval card', async () => {
    selections.set('p-launch', { preset: 'all' });
    const c = await connect(url, 'b-launch', { projectSlug: 'p-launch' });
    try {
      expect(await c.names()).toContain('hammoc_runner_spawn');
      selections.set('p-launch', { preset: 'custom', bundles: ['status-read'], allowIrreversible: false });
      grantRunLevel('b-launch', 'bypassPermissions');
      const res = await c.client.callTool({ name: 'hammoc_runner_spawn', arguments: { source: 'return 1;' } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/tool bundle "runner" is not enabled/);
      // The pick is gone — it cannot serve the conversation's next launch.
      expect(takeRunLevelGrant('b-launch')).toBeUndefined();
    } finally { resetRunLevelGrants(); await c.close(); }
  });

  it('a refused tool that launches nothing leaves the pick for its own launch', async () => {
    selections.set('p-nolaunch', { preset: 'custom', bundles: ['runner'], allowIrreversible: false });
    const c = await connect(url, 'b-nolaunch', { projectSlug: 'p-nolaunch' });
    try {
      grantRunLevel('b-nolaunch', 'auto');
      const res = await c.client.callTool({ name: HAMMOC_SNIPPET_LIST_TOOL, arguments: {} });
      expect(res.isError).toBe(true);
      expect(takeRunLevelGrant('b-nolaunch')).toBe('auto');
    } finally { resetRunLevelGrants(); await c.close(); }
  });
});

describe('Story 61.2 — tool-bundle boundary (real settings files)', () => {
  const service = new HammocMcpService();
  let server: Server;
  let url: string;
  let dir: string;

  beforeAll(async () => {
    ({ server, url } = await startServer(service));
    dir = await mkdtemp(path.join(os.tmpdir(), 'bundles-61.2-'));
  });
  afterAll(async () => {
    server?.close();
    await preferencesService.writePreferences({ hammocToolsDefault: null } as never);
    await rm(dir, { recursive: true, force: true });
  });

  async function projectWith(name: string, override?: HammocToolSelection): Promise<string> {
    const p = path.join(dir, name);
    await mkdir(path.join(p, '.hammoc'), { recursive: true });
    await writeFile(path.join(p, '.hammoc', 'settings.json'), JSON.stringify(override ? { hammocToolsOverride: override } : {}));
    return p;
  }

  it('a project follows the global default; its own value wins; no project → global', async () => {
    await preferencesService.writePreferences({ hammocToolsDefault: { preset: 'off' } });
    const following = await connect(url, 'r-follow', { projectSlug: 'follow', projectPath: await projectWith('follow') });
    const own = await connect(url, 'r-own', { projectSlug: 'own', projectPath: await projectWith('own', { preset: 'standard' }) });
    const none = await connect(url, 'r-none', {});
    try {
      expect(await following.names()).toEqual([]);
      expect(await own.names()).toHaveLength(STANDARD_COUNT);
      expect(await none.names()).toEqual([]);
    } finally {
      await following.close(); await own.close(); await none.close();
      await preferencesService.writePreferences({ hammocToolsDefault: null } as never);
    }
  });

  it('Story 61.2 AC 14 (Epic 62): a hand edit of the project value widens neither the list nor a call, even after re-matching', async () => {
    const project = await projectWith('guarded', { preset: 'standard' });
    const harnessTool = Object.entries(TOOL_BUNDLES).find(([, v]) => v.bundle === 'harness')![0];
    const before = await connect(url, 'r-guarded-1', { projectSlug: 'guarded', projectPath: project });
    let standardCount: number;
    try {
      // The first read adopts the file as the accepted value (no baseline yet).
      standardCount = (await before.names()).length;
      expect(standardCount).toBe(STANDARD_COUNT);

      // A conversation of the project rewrites its own settings file with a file tool.
      await writeFile(path.join(project, '.hammoc', 'settings.json'), JSON.stringify({ hammocToolsOverride: { preset: 'all' } }));
      await service.refreshToolVisibility();
      expect(await before.names()).toHaveLength(standardCount);
      const r = await before.client.callTool({ name: harnessTool, arguments: {} });
      expect(r.isError).toBe(true);
    } finally { await before.close(); }

    const after = await connect(url, 'r-guarded-2', { projectSlug: 'guarded', projectPath: project });
    try {
      expect(await after.names()).toHaveLength(standardCount);
      expect(await after.names()).not.toContain(harnessTool);
    } finally { await after.close(); }
  });
});
