import { describe, it, expect } from 'vitest';
import {
  stripMcpPrefix,
  isHammocMcpTool,
  classifyHammocMcpTool,
  mcpReadFreeGate,
  clampPermissionMode,
  codexPermissionCap,
  runLevelOf,
  isRunLevel,
  needsRunLevelChoice,
  takeLaunchRunLevel,
  RUNNER_SPAWN_TOOL_NAME,
  SESSION_START_TOOL_NAME,
  BOARD_CARD_ACTION_TOOL_NAME,
  SESSION_FORK_TOOL_NAME,
  METHODOLOGY_ACTION_TOOL_NAME,
  codexCapForMode,
  clampCodexPolicy,
  capExceededError,
  mcpToolError,
  toolResult,
  confirmationPendingResult,
  AWAITING_PERSON_PREFIX,
  deferredResultOf,
  resultSummary,
  MCP_CHAIN_ITEM_CAP,
  KNOWN_HAMMOC_MCP_TOOLS,
  HAMMOC_MCP_PREFIX,
  PERMISSION_MODE_VALUES,
  HAMMOC_MCP_TOOL_GRADES,
  RUNNER_LAUNCH_TOOL_NAMES,
  gradeOf,
} from '../mcpToolPolicy.js';
import type { PermissionMode } from '@hammoc/shared';
import { CHAIN_MAX_ITEMS } from '@hammoc/shared';

// Story 40.2 — the read/side-effect classification, escalation clamp, and cap-exceeded
// contract are pure judgments, so they are covered directly here without the pre-red
// websocket harness (mirrors the runtimeParamStrategy precedent).
// Story 55.5 — the queue tools (hammoc_queue_run/status/stop) and the session
// orchestration pair (hammoc_session_spawn/wait) retired: rosters shrank, the 'queue'
// cap kind and the per-turn spawn budget seam were removed, and the cross-registrar
// helpers (toolResult / PERMISSION_MODE_VALUES) migrated here from the deleted
// hammocMcpQueueTools.ts.

describe('mcpToolPolicy — prefix normalization (Task 2)', () => {
  it('strips the mcp__<server>__ prefix, preserving underscores in the bare tool name', () => {
    expect(stripMcpPrefix('mcp__hammoc__hammoc_snippet_list')).toBe('hammoc_snippet_list');
    expect(stripMcpPrefix('mcp__other__some_long_tool_name')).toBe('some_long_tool_name');
  });

  it('is a no-op on an already-bare tool name', () => {
    expect(stripMcpPrefix('hammoc_snippet_list')).toBe('hammoc_snippet_list');
    expect(stripMcpPrefix('Bash')).toBe('Bash');
  });

  it('recognizes only this server’s tools as hammoc MCP tools', () => {
    expect(isHammocMcpTool(`${HAMMOC_MCP_PREFIX}hammoc_chain_push`)).toBe(true);
    expect(isHammocMcpTool('mcp__other__hammoc_chain_push')).toBe(false); // spoofed name, different server
    expect(isHammocMcpTool('Bash')).toBe(false);
  });
});

describe('mcpToolPolicy — read/side-effect classification (Task 2)', () => {
  const READ = [
    'hammoc_snippet_list',
    'hammoc_snippet_read',
    'hammoc_session_list',
    'hammoc_usage_status',
    'hammoc_project_list', // project/session MCP surface expansion
    'hammoc_session_status',
    'hammoc_session_history',
    'hammoc_session_usage',
    'hammoc_task_list', // ISSUE-134
    'hammoc_schedule_list', // 50.2
    'hammoc_runner_list', // 55.1
    'hammoc_runner_status', // 55.1
    'hammoc_project_asset_list', // 58.1
    'hammoc_backup_status', // BS-39
    'hammoc_backup_request_input', // BS-39 — fixed-kind card, no backup state change
    'hammoc_overview', // 60.3 — memory-only cross-project readout
    'hammoc_board_list', // 61.3 (R1)
    'hammoc_board_issue_read', // 61.3 (R1)
    // 61.4 — project management (R1)
    'hammoc_project_validate_path',
    'hammoc_project_browse_folders',
    'hammoc_project_methodology_options',
    'hammoc_project_settings_read',
    'hammoc_project_instructions_preview',
    'hammoc_project_commands_list',
    'hammoc_project_methodology_transition_preview',
    'hammoc_project_relocation_list',
    // ISSUE-195
    'hammoc_project_archive_preview',
    'hammoc_project_archive_list',
    // ISSUE-196
    'hammoc_codex_image_cleanup_preview',
    // 61.5 — session tidy (R1)
    'hammoc_session_export',
    'hammoc_task_output',
    'hammoc_chain_list',
    // 61.6 — conversation flow (R1)
    'hammoc_session_summarize_from',
    'hammoc_session_branches',
    'hammoc_session_rewind_preview',
    // 61.7 — Git reads (R1)
    'hammoc_git_status',
    'hammoc_git_log',
    'hammoc_git_branches',
    // 61.8 — runner assets / snippet / schedule reads (R1)
    'hammoc_runner_script_list',
    'hammoc_runner_script_read',
    'hammoc_runner_instance_source',
    'hammoc_runner_error_stops',
    'hammoc_snippet_expand',
    'hammoc_schedule_auto_resume_status',
    // 61.9 — global settings / account / engine / server / backup reads (R1)
    'hammoc_settings_read',
    'hammoc_settings_instructions_template',
    'hammoc_account_info',
    'hammoc_engine_status',
    'hammoc_codex_models',
    'hammoc_codex_usage',
    'hammoc_server_status',
    'hammoc_backup_snapshots',
    'hammoc_backup_snapshot_diff',
    'hammoc_backup_maintenance_guidance',
    // 61.10 — harness workbench reads (R1)
    'hammoc_harness_claude_md_read',
    'hammoc_harness_items_list',
    'hammoc_harness_item_read',
    'hammoc_harness_permissions_read',
    'hammoc_harness_share_scope',
    'hammoc_harness_lint',
    'hammoc_harness_onboarding_status',
    'hammoc_harness_bmad_config_read',
    'hammoc_harness_observability',
    'hammoc_harness_token_count_exact',
    'hammoc_harness_marketplace_catalog',
    'hammoc_harness_tool_bundles_read',
    'hammoc_harness_hooks_read',
    'hammoc_harness_mcp_servers_read',
    'hammoc_harness_plugins_list',
    'hammoc_harness_codex_hooks_read',
    'hammoc_harness_context_builder_read',
    // 61.15 — transcript retention read
    'hammoc_harness_transcript_retention_read',
    // 61.13 — methodology dashboard reads
    'hammoc_methodology_status',
    'hammoc_methodology_story_catalog',
    'hammoc_grovespec_review_evidence',
    'hammoc_methodology_next_steps',
    // 61.11 — the dashboard's per-project counts
    'hammoc_dashboard_status',
    // RU-05.1 v2 #13 — a confirmation card's outcome by card id
    'hammoc_confirmation_status',
  ];
  const SIDE_EFFECT = [
    'hammoc_chain_push',
    'hammoc_snippet_inject',
    'hammoc_snippet_create',
    'hammoc_session_summarize',
    'hammoc_project_register', // project/session MCP surface expansion
    'hammoc_session_stop',
    'hammoc_board_update',
    'hammoc_schedule_create', // 50.2
    'hammoc_schedule_cancel', // 50.2
    'hammoc_runner_spawn', // 55.1
    'hammoc_runner_wait', // 55.1
    'hammoc_runner_stop', // 55.1
    'hammoc_runner_dry_run', // 55.2 — preview still executes script code (CPU), so gated
    'hammoc_project_ask', // 58.2 — spawns a runner instance + a model turn
    'hammoc_project_relocate', // BS-35 — moves a project folder and rewrites its records
    'hammoc_backup_install', // BS-39
    'hammoc_backup_set_destination', // BS-39
    'hammoc_backup_verify', // BS-39
    'hammoc_backup_configure', // BS-39
    'hammoc_backup_run', // BS-39
    'hammoc_session_start', // 60.3 — a new conversation as a one-step runner launch
    // 61.3 — board (hammoc_board_update above, reserved since 40.2)
    'hammoc_board_issue_create',
    'hammoc_board_story_status',
    'hammoc_board_card_action',
    'hammoc_board_issue_delete',
    'hammoc_board_attachment_delete',
    'hammoc_board_issues_migrate',
    // 61.4 — project management
    'hammoc_project_methodology_install',
    'hammoc_grovespec_upgrade', // BS-52
    'hammoc_weavedoc_upgrade', // BS-54
    'hammoc_project_settings_update',
    'hammoc_project_permission_settings_update',
    'hammoc_project_methodology_transition',
    'hammoc_project_delete',
    'hammoc_project_relocation_backup_delete',
    // ISSUE-195
    'hammoc_project_archive',
    'hammoc_project_archive_restore',
    'hammoc_project_archive_delete',
    // ISSUE-196
    'hammoc_codex_image_cleanup',
    'hammoc_codex_image_cleanup_cancel',
    // 61.5 — session tidy + permission mode
    'hammoc_session_rename',
    'hammoc_session_pin',
    'hammoc_session_mark_all_read',
    'hammoc_task_kill',
    'hammoc_chain_reorder',
    'hammoc_chain_remove',
    'hammoc_chain_clear',
    'hammoc_session_delete',
    'hammoc_session_cleanup_phantom',
    'hammoc_session_permission_mode',
    // ISSUE-192 — a conversation's engine
    'hammoc_session_mcp_reload',
    'hammoc_session_engine_restart',
    // 61.6 — conversation flow
    'hammoc_session_send',
    'hammoc_session_steer',
    'hammoc_session_edit_branch',
    'hammoc_session_rewind_files',
    // 61.12 — fork
    'hammoc_session_fork',
    // 61.8 — runner assets / snippet / schedule
    'hammoc_runner_script_create',
    'hammoc_runner_script_update',
    'hammoc_runner_script_delete',
    'hammoc_runner_pause',
    'hammoc_runner_resume',
    'hammoc_runner_instance_delete',
    'hammoc_runner_release_session',
    'hammoc_runner_restore_failure_release',
    'hammoc_snippet_update',
    'hammoc_snippet_delete',
    'hammoc_snippet_copy',
    'hammoc_schedule_cancel_any',
    // 61.9 — global settings / account / engine / backup
    'hammoc_settings_update',
    'hammoc_settings_permission_update',
    'hammoc_settings_cli_path',
    'hammoc_notification_settings_update',
    'hammoc_notification_test',
    'hammoc_accounts_reconcile',
    'hammoc_codex_reset_credit_use',
    'hammoc_codex_install',
    'hammoc_backup_binary_path',
    'hammoc_backup_targets_update',
    'hammoc_backup_capacity_refresh',
    'hammoc_backup_capacity_threshold',
    'hammoc_backup_cancel',
    'hammoc_backup_loss_alert_ack',
    'hammoc_backup_binary_rescan',
    'hammoc_backup_disconnect', // RU-13.4 v2 #29
    // 61.10 — harness workbench
    'hammoc_harness_claude_md_write',
    'hammoc_harness_body_update',
    'hammoc_harness_secret_env_ref',
    'hammoc_harness_bundled_skill_toggle',
    'hammoc_harness_output_style_apply',
    'hammoc_harness_output_styles_list', // RU-05.4 #10 — boots the engine (SessionStart hooks)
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
    'hammoc_harness_hook_write',
    'hammoc_harness_hook_copy',
    'hammoc_harness_mcp_server_write',
    'hammoc_harness_mcp_server_copy',
    'hammoc_harness_plugin_toggle',
    'hammoc_harness_context_builder_write',
    'hammoc_harness_codex_hook_revoke',
    'hammoc_harness_hook_delete',
    'hammoc_harness_mcp_server_delete',
    // 61.15 — transcript retention change
    'hammoc_harness_transcript_retention_set',
    // 61.13 — methodology dashboard action
    'hammoc_methodology_action_run',
  ];
  // Story 55.5: retired tools must be OUT of the known catalog entirely — an unknown
  // (retired) name still classifies side-effect, which is the fail-closed default.
  const RETIRED = [
    'hammoc_queue_run',
    'hammoc_queue_status',
    'hammoc_queue_stop',
    'hammoc_session_spawn',
    'hammoc_session_wait',
  ];

  it.each(READ)('classifies %s as read (free)', (tool) => {
    expect(classifyHammocMcpTool(tool)).toBe('read');
    expect(classifyHammocMcpTool(`${HAMMOC_MCP_PREFIX}${tool}`)).toBe('read'); // FQ form too
  });

  it.each(SIDE_EFFECT)('classifies %s as side-effect (gated)', (tool) => {
    expect(classifyHammocMcpTool(tool)).toBe('side-effect');
    expect(classifyHammocMcpTool(`${HAMMOC_MCP_PREFIX}${tool}`)).toBe('side-effect');
  });

  it('defaults an UNKNOWN hammoc tool to side-effect (fail-closed)', () => {
    expect(classifyHammocMcpTool('hammoc_some_future_tool')).toBe('side-effect');
    expect(classifyHammocMcpTool(`${HAMMOC_MCP_PREFIX}hammoc_delete_everything`)).toBe('side-effect');
  });

  it.each(RETIRED)('drops retired tool %s from the known catalog (55.5)', (tool) => {
    expect(KNOWN_HAMMOC_MCP_TOOLS.has(tool)).toBe(false);
    // A retired name is now just an unknown → side-effect (fail-closed), never read-free.
    expect(classifyHammocMcpTool(tool)).toBe('side-effect');
  });

  it('keeps the read and side-effect rosters disjoint and both inside the known catalog', () => {
    for (const tool of READ) expect(KNOWN_HAMMOC_MCP_TOOLS.has(tool)).toBe(true);
    for (const tool of SIDE_EFFECT) expect(KNOWN_HAMMOC_MCP_TOOLS.has(tool)).toBe(true);
    expect(KNOWN_HAMMOC_MCP_TOOLS.size).toBe(READ.length + SIDE_EFFECT.length);
  });
});

describe('mcpToolPolicy — mcpReadFreeGate (Task 4 seam)', () => {
  it('allows a hammoc read tool immediately (free, no prompt), preserving input', () => {
    const result = mcpReadFreeGate(`${HAMMOC_MCP_PREFIX}hammoc_snippet_list`, { foo: 1 });
    expect(result).toEqual({ behavior: 'allow', updatedInput: { foo: 1 } });
  });

  it('normalizes nullish input to an empty object on allow', () => {
    const result = mcpReadFreeGate(`${HAMMOC_MCP_PREFIX}hammoc_session_list`, undefined);
    expect(result).toEqual({ behavior: 'allow', updatedInput: {} });
  });

  it('returns null for a hammoc side-effect tool (falls through to the existing permission flow)', () => {
    expect(mcpReadFreeGate(`${HAMMOC_MCP_PREFIX}hammoc_chain_push`, {})).toBeNull();
  });

  it('returns null for an unknown hammoc tool (fail-closed → gated by the existing flow)', () => {
    expect(mcpReadFreeGate(`${HAMMOC_MCP_PREFIX}hammoc_future`, {})).toBeNull();
  });

  it('returns null for a RETIRED hammoc tool name (55.5 — no read-free leak)', () => {
    expect(mcpReadFreeGate(`${HAMMOC_MCP_PREFIX}hammoc_queue_status`, {})).toBeNull();
  });

  it('does NOT touch built-in tools or non-hammoc MCP tools (regression 0)', () => {
    expect(mcpReadFreeGate('Read', {})).toBeNull();
    expect(mcpReadFreeGate('Bash', { command: 'ls' })).toBeNull();
    expect(mcpReadFreeGate('mcp__other__list_things', {})).toBeNull();
  });
});

describe('mcpToolPolicy — clampPermissionMode escalation clamp (Task 3)', () => {
  const ask: PermissionMode = 'default';
  const auto: PermissionMode = 'acceptEdits';
  const bypass: PermissionMode = 'bypassPermissions';
  const plan: PermissionMode = 'plan';
  const dontAsk: PermissionMode = 'dontAsk';

  it('inherits the session mode when no mode is requested', () => {
    expect(clampPermissionMode(ask)).toEqual({ ok: true, mode: 'default' });
    expect(clampPermissionMode(bypass)).toEqual({ ok: true, mode: 'bypassPermissions' });
  });

  it('REJECTS an Ask session requesting Bypass (escalation)', () => {
    const r = clampPermissionMode(ask, bypass);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/escalation/i);
  });

  it('allows an Auto session requesting Auto (equal)', () => {
    expect(clampPermissionMode(auto, auto)).toEqual({ ok: true, mode: 'acceptEdits' });
  });

  it('allows narrowing: a Bypass session requesting Ask', () => {
    expect(clampPermissionMode(bypass, ask)).toEqual({ ok: true, mode: 'default' });
  });

  it('REJECTS a Plan session requesting any broader mode (Plan holds execution)', () => {
    expect(clampPermissionMode(plan, auto).ok).toBe(false);
    expect(clampPermissionMode(plan, bypass).ok).toBe(false);
    expect(clampPermissionMode(plan, ask).ok).toBe(false);
  });

  it('allows a Plan session requesting Plan, and any session narrowing to Plan', () => {
    expect(clampPermissionMode(plan, plan)).toEqual({ ok: true, mode: 'plan' });
    expect(clampPermissionMode(bypass, plan)).toEqual({ ok: true, mode: 'plan' });
    expect(clampPermissionMode(ask, plan)).toEqual({ ok: true, mode: 'plan' });
  });

  // dontAsk is CLI-only and prompt-skipping → Bypass tier on the APPROVAL axis.
  it('treats dontAsk as Bypass-tier: dontAsk session + Ask request is a narrowing (allowed)', () => {
    expect(clampPermissionMode(dontAsk, ask)).toEqual({ ok: true, mode: 'default' });
  });

  it('treats dontAsk as Bypass-tier: Ask session + dontAsk request is a widening (rejected)', () => {
    const r = clampPermissionMode(ask, dontAsk);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/escalation/i);
  });

  it('allows an Auto session narrowing to Ask, and rejects Auto→Bypass', () => {
    expect(clampPermissionMode(auto, ask)).toEqual({ ok: true, mode: 'default' });
    expect(clampPermissionMode(auto, bypass).ok).toBe(false);
  });

  // RU-05.1 v2 #3 (owner decision 2026-10-27): `auto` is its own step between
  // acceptEdits and Bypass — an Edit automatically session may not plant an
  // auto (classifier-approved Bash) turn, and an auto session may not request Bypass.
  it('ranks auto strictly between acceptEdits and Bypass', () => {
    const r = clampPermissionMode('acceptEdits', 'auto');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/escalation/i);
    expect(clampPermissionMode('auto', 'acceptEdits')).toEqual({ ok: true, mode: 'acceptEdits' });
    expect(clampPermissionMode('auto', 'auto')).toEqual({ ok: true, mode: 'auto' });
    expect(clampPermissionMode('auto', bypass).ok).toBe(false);
    expect(clampPermissionMode(bypass, 'auto')).toEqual({ ok: true, mode: 'auto' });
  });

  // RU-13.3 v2 verify28 신규-A: each refusal branch names itself with a machine-readable
  // code (a human surface translates it); the English sentence for the model is unchanged.
  it.each([
    [plan, ask, 'plan-held', /session is in Plan mode/],
    [dontAsk, bypass, 'dont-ask', /auto-denies unapproved tools/],
    [ask, bypass, 'broader', /is broader than the current session mode "default"/],
    [ask, dontAsk, 'broader', /is broader than the current session mode "default"/],
  ] as const)('a %s session refusing %s carries code %s', (session, requested, code, sentence) => {
    const r = clampPermissionMode(session, requested);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe(code);
      expect(r.reason).toMatch(sentence);
    }
  });

  it('PERMISSION_MODE_VALUES mirrors the full clampable vocabulary (migrated helper, 55.5)', () => {
    // Every enum value must round-trip the clamp as an equal-mode request.
    for (const mode of PERMISSION_MODE_VALUES) {
      expect(clampPermissionMode(mode, mode)).toEqual({ ok: true, mode });
    }
  });

  // RU-05 #7 / SR-B #9: the RESULT axis — dontAsk auto-DENIES unapproved
  // tools while bypass/auto/acceptEdits auto-APPROVE, so a dontAsk session
  // (the runner's pinned unattended mode since Epic 52–55) requesting any
  // auto-approving mode is a widening the approval-axis rank cannot see.
  it('REJECTS a dontAsk session requesting any auto-approving mode (result-axis widening)', () => {
    for (const requested of [bypass, 'auto' as PermissionMode, auto]) {
      const r = clampPermissionMode(dontAsk, requested);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/auto-den/i);
    }
  });

  it('a dontAsk session may stay dontAsk or narrow (default/plan)', () => {
    expect(clampPermissionMode(dontAsk, dontAsk)).toEqual({ ok: true, mode: 'dontAsk' });
    expect(clampPermissionMode(dontAsk, ask)).toEqual({ ok: true, mode: 'default' });
    expect(clampPermissionMode(dontAsk, plan)).toEqual({ ok: true, mode: 'plan' });
    expect(clampPermissionMode(dontAsk)).toEqual({ ok: true, mode: 'dontAsk' }); // inherit
  });
});

describe('mcpToolPolicy — inherited cap-exceeded contract (Task 5)', () => {
  it('wraps a message as an MCP tool-error result (isError + text content)', () => {
    const err = mcpToolError('boom');
    expect(err.isError).toBe(true);
    expect(err.content).toEqual([{ type: 'text', text: 'boom' }]);
  });

  it('wraps a success payload as text + structuredContent (toolResult — migrated helper, 55.5)', () => {
    const payload = { a: 1 };
    // RU-05.1 v2 #8: the note also rides the structured result (`message`, first) — engines hand
    // the model that, not the text block; the text block keeps note + the bare payload.
    const r = toolResult('note', payload);
    expect(r).toEqual({
      content: [{ type: 'text', text: `note\n${JSON.stringify(payload)}` }],
      structuredContent: { message: 'note', a: 1 },
    });
    expect(Object.keys(r.structuredContent)).toEqual(['message', 'a']);
    expect(payload).toEqual({ a: 1 }); // the caller's object is not mutated
    // Empty note = bare JSON text (no leading newline) and no `message`.
    const bare = toolResult('', payload);
    expect(bare.content[0].text).toBe(JSON.stringify(payload));
    expect(bare.structuredContent).toEqual({ a: 1 });
  });

  it('RU-05.1 v2 #8: a confirmation card result carries its guidance as `message` once', () => {
    const r = confirmationPendingResult({
      cardId: 'card-1',
      action: 'hammoc_runner_resume',
      target: { projectSlug: 'app' },
      asked: 'resume run "nightly" (project "app")',
      shownInSessionId: 'sess-1',
      callerSessionId: 'sess-1',
      duplicate: false,
      statusTool: 'hammoc_runner_status',
    });
    const s = r.structuredContent as Record<string, unknown>;
    expect(Object.keys(s)).toEqual(['message', 'confirmation']);
    expect(s.message).toMatch(new RegExp(`^${AWAITING_PERSON_PREFIX}`));
    // the text block names the guidance once, then the payload without a second copy
    const text = r.content[0].text;
    expect(text.split(AWAITING_PERSON_PREFIX).length - 1).toBe(1);
    expect(text).toBe(`${s.message as string}\n${JSON.stringify({ confirmation: s.confirmation })}`);
    // the card's own result reading is the whole note (RU-05.1 v2 #9)
    expect(deferredResultOf(r).ok).toBe(true);
    expect(resultSummary(r)).toBe(s.message);
  });

  it('builds a chain cap-exceeded error naming the item limit and that it is not MCP-specific', () => {
    const detail = `${MCP_CHAIN_ITEM_CAP} of ${MCP_CHAIN_ITEM_CAP} items already queued`;
    const err = capExceededError('chain', detail);
    expect(err.isError).toBe(true);
    const text = err.content[0].text;
    expect(text).toContain(String(MCP_CHAIN_ITEM_CAP));
    expect(text).toMatch(/chain/i);
    expect(text).toContain(detail);
    expect(text).toMatch(/existing Hammoc limit/i); // AC3: names WHY, inherited not new
  });

  it('MCP_CHAIN_ITEM_CAP mirrors the shared chain cap', () => {
    expect(MCP_CHAIN_ITEM_CAP).toBe(CHAIN_MAX_ITEMS);
  });

  // Story 50.2 — schedule cap phrasing: the ledger limit value is NOT mirrored here; it
  // arrives via `detail` (single source of truth = promptScheduleService.MAX_ACTIVE_ENTRIES).
  it('builds a schedule cap-exceeded error naming the ledger limit and the cancel path', () => {
    const err = capExceededError('schedule', '20 of 20 active reservation(s)');
    expect(err.isError).toBe(true);
    const text = err.content[0].text;
    expect(text).toMatch(/prompt-schedule ledger/i);
    expect(text).toMatch(/active-reservation limit/i);
    expect(text).toContain('20 of 20 active reservation(s)');
    expect(text).toContain('hammoc_schedule_cancel'); // re-plannable: names the way out
  });

  it('keeps the chain cap phrasing unchanged by the schedule branch (AC7 regression)', () => {
    expect(capExceededError('chain', 'd').content[0].text).toMatch(/existing Hammoc limit/i);
  });
});

// ── BS-38: Codex session cap derivation ──────────────────────────────────────────────────
describe('codexPermissionCap (BS-38)', () => {
  const approvals = ['untrusted', 'on-request', 'auto', 'never'] as const;
  const sandboxes = ['read-only', 'workspace-write', 'danger-full-access'] as const;
  const expected: Record<string, PermissionMode> = {
    'never|danger-full-access': 'bypassPermissions',
    'never|workspace-write': 'acceptEdits',
    'never|read-only': 'default',
    // BS-44: the auto-review judges side-effect tools — Full stays Auto.
    // RU-05.1 v2 #2: over a read-only sandbox Auto would hand down the edits it forbids.
    'auto|read-only': 'default',
    'auto|workspace-write': 'auto',
    'auto|danger-full-access': 'auto',
  };

  for (const approval of approvals) {
    for (const sandbox of sandboxes) {
      const want = expected[`${approval}|${sandbox}`] ?? 'default';
      it(`${approval} × ${sandbox} → ${want}`, () => {
        expect(codexPermissionCap(approval, sandbox)).toBe(want);
      });
    }
  }

  it('never derives plan, and absent policies fall to the fully-asking default', () => {
    expect(codexPermissionCap(undefined, undefined)).toBe('default');
    expect(codexPermissionCap('never', undefined)).toBe('default');
    for (const a of approvals) for (const s of sandboxes) expect(codexPermissionCap(a, s)).not.toBe('plan');
  });

  it('feeds the unchanged clamp: no derived cap lets a child run wider than the Codex policy', () => {
    // untrusted/on-request ask before side effects → a child may not request Bypass/Auto
    expect(clampPermissionMode(codexPermissionCap('on-request', 'danger-full-access'), 'bypassPermissions').ok).toBe(false);
    expect(clampPermissionMode(codexPermissionCap('untrusted', 'workspace-write'), 'acceptEdits').ok).toBe(false);
    // never × workspace-write → edits auto, but not full bypass
    expect(clampPermissionMode(codexPermissionCap('never', 'workspace-write'), 'acceptEdits').ok).toBe(true);
    expect(clampPermissionMode(codexPermissionCap('never', 'workspace-write'), 'bypassPermissions').ok).toBe(false);
    // never × danger-full-access is the only Bypass-wide cap
    expect(clampPermissionMode(codexPermissionCap('never', 'danger-full-access'), 'bypassPermissions').ok).toBe(true);
    // BS-44: an Auto conversation hands down Auto, never Bypass — whatever its sandbox
    expect(clampPermissionMode(codexPermissionCap('auto', 'workspace-write'), 'auto').ok).toBe(true);
    expect(clampPermissionMode(codexPermissionCap('auto', 'danger-full-access'), 'bypassPermissions').ok).toBe(false);
  });
});

describe('run levels — a script run never waits for an approval', () => {
  it('only Auto and Bypass are run levels', () => {
    expect(runLevelOf('auto')).toBe('auto');
    expect(runLevelOf('bypassPermissions')).toBe('bypassPermissions');
    for (const mode of ['default', 'acceptEdits', 'plan', 'dontAsk', undefined] as const) {
      expect(runLevelOf(mode)).toBeUndefined();
    }
    expect(isRunLevel('auto')).toBe(true);
    expect(isRunLevel('default')).toBe(false);
    expect(isRunLevel(undefined)).toBe(false);
  });

  it('the runner launch below a run level needs the level choice; other tools and run-level callers do not', () => {
    expect(RUNNER_SPAWN_TOOL_NAME).toBe('mcp__hammoc__hammoc_runner_spawn');
    expect(needsRunLevelChoice(RUNNER_SPAWN_TOOL_NAME, 'default')).toBe(true);
    // A Codex conversation short of never × full access reads as below (codexPermissionCap).
    expect(needsRunLevelChoice(RUNNER_SPAWN_TOOL_NAME, codexPermissionCap('on-request', 'danger-full-access'))).toBe(true);
    expect(needsRunLevelChoice(RUNNER_SPAWN_TOOL_NAME, 'auto')).toBe(false);
    expect(needsRunLevelChoice(RUNNER_SPAWN_TOOL_NAME, codexPermissionCap('never', 'danger-full-access'))).toBe(false);
    // BS-44: a Codex Auto conversation launches its runner at Auto, no choice card
    expect(needsRunLevelChoice(RUNNER_SPAWN_TOOL_NAME, codexPermissionCap('auto', 'workspace-write'))).toBe(false);
    // RU-05.1 v2 #2: a read-only Auto conversation has no run level to hand a launch
    expect(runLevelOf(codexPermissionCap('auto', 'read-only'))).toBeUndefined();
    expect(clampPermissionMode(codexPermissionCap('auto', 'read-only'), 'auto').ok).toBe(false);
    expect(needsRunLevelChoice('mcp__hammoc__hammoc_chain_push', 'default')).toBe(false);
  });

  it('Story 60.3: starting a new conversation is a runner launch too — same rule', () => {
    expect(SESSION_START_TOOL_NAME).toBe('mcp__hammoc__hammoc_session_start');
    expect(needsRunLevelChoice(SESSION_START_TOOL_NAME, 'default')).toBe(true);
    expect(needsRunLevelChoice(SESSION_START_TOOL_NAME, 'acceptEdits')).toBe(true);
    expect(needsRunLevelChoice(SESSION_START_TOOL_NAME, codexPermissionCap('on-request', 'workspace-write'))).toBe(true);
    expect(needsRunLevelChoice(SESSION_START_TOOL_NAME, 'auto')).toBe(false);
    expect(needsRunLevelChoice(SESSION_START_TOOL_NAME, 'bypassPermissions')).toBe(false);
    expect(needsRunLevelChoice(SESSION_START_TOOL_NAME, codexPermissionCap('auto', 'workspace-write'))).toBe(false);
    // the bare name and the read-only overview never ask for a level
    expect(needsRunLevelChoice('hammoc_session_start', 'default')).toBe(false);
    expect(needsRunLevelChoice('mcp__hammoc__hammoc_overview', 'default')).toBe(false);
  });

  it('Story 61.3: a board card action starts a run — its approval card asks for a level too', () => {
    expect(needsRunLevelChoice(BOARD_CARD_ACTION_TOOL_NAME, 'default')).toBe(true);
    expect(needsRunLevelChoice(BOARD_CARD_ACTION_TOOL_NAME, codexPermissionCap('on-request', 'workspace-write'))).toBe(true);
    expect(needsRunLevelChoice(BOARD_CARD_ACTION_TOOL_NAME, 'bypassPermissions')).toBe(false);
    expect(needsRunLevelChoice('mcp__hammoc__hammoc_board_update', 'default')).toBe(false);
  });

  it('Story 64.3: "no level picked" names the known permission (a run-level card may ask); an unknown one does not', () => {
    const none = { takeRunLevelGrant: () => undefined };
    const noLevel = takeLaunchRunLevel('s', { ...none, getSessionPermissionMode: () => 'acceptEdits' });
    expect(noLevel).toMatchObject({ ok: false, callerMode: 'acceptEdits' });
    expect(!noLevel.ok && noLevel.error.content[0].text).toMatch(/no permission level was picked/);
    const unknown = takeLaunchRunLevel('s', { ...none, getSessionPermissionMode: () => undefined });
    expect(unknown.ok).toBe(false);
    expect(unknown).not.toHaveProperty('callerMode');
    expect(takeLaunchRunLevel('s', { ...none, getSessionPermissionMode: () => 'auto' })).toEqual({ ok: true, runLevel: 'auto' });
  });
});

describe('Codex policy cap for chained / scheduled work', () => {
  it('maps every product mode to a Codex policy no wider than it', () => {
    expect(codexCapForMode('bypassPermissions')).toEqual({ approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' });
    expect(codexCapForMode('auto')).toEqual({ approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' });
    expect(codexCapForMode('acceptEdits')).toEqual({ approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' });
    for (const mode of ['default', 'plan', 'dontAsk', undefined] as const) {
      expect(codexCapForMode(mode)).toEqual({ approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' });
    }
  });

  it('clamps axis by axis: the approval that asks more, the sandbox that reaches less', () => {
    const wide = { approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const };
    const narrow = { approvalPolicy: 'untrusted' as const, sandboxPolicy: 'read-only' as const };
    expect(clampCodexPolicy(wide, narrow)).toEqual(narrow);
    expect(clampCodexPolicy(narrow, wide)).toEqual(narrow);
    // mixed: each axis independently
    expect(
      clampCodexPolicy(
        { approvalPolicy: 'on-request', sandboxPolicy: 'danger-full-access' },
        { approvalPolicy: 'never', sandboxPolicy: 'workspace-write' },
      ),
    ).toEqual({ approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' });
  });

  it('BS-44: approval breadth is untrusted < on-request < auto < never', () => {
    const autoWrite = codexCapForMode('auto');
    // a Claude Auto conversation's work never runs unasked on Codex: never × full → auto × write
    expect(clampCodexPolicy({ approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' }, autoWrite)).toEqual(autoWrite);
    // narrower policies under an Auto cap stay as they are
    expect(clampCodexPolicy({ approvalPolicy: 'on-request', sandboxPolicy: 'read-only' }, autoWrite))
      .toEqual({ approvalPolicy: 'on-request', sandboxPolicy: 'read-only' });
    // an Auto policy under a never cap stays auto; under an asking cap it asks
    expect(clampCodexPolicy({ approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' }, { approvalPolicy: 'never', sandboxPolicy: 'workspace-write' }).approvalPolicy).toBe('auto');
    expect(clampCodexPolicy({ approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' }, codexCapForMode('acceptEdits')).approvalPolicy).toBe('untrusted');
  });
});

// Story 61.1 — the grade roster. The 36 pre-Epic-61 tools are `existing`, the reserved
// board name is not a registered tool, and retired names stay out.
/** Story 61.3: the board tools and their grades — the first graded rows. */
const BOARD_GRADES: Record<string, string> = {
  hammoc_board_list: 'R1',
  hammoc_board_issue_read: 'R1',
  hammoc_board_issue_create: 'R2',
  hammoc_board_update: 'R2',
  hammoc_board_story_status: 'R2',
  hammoc_board_card_action: 'R2',
  hammoc_board_issue_delete: 'R5',
  hammoc_board_attachment_delete: 'R5',
  hammoc_board_issues_migrate: 'R5',
};

const PROJECT_ADMIN_GRADES: Record<string, string> = {
  hammoc_project_validate_path: 'R1',
  hammoc_project_browse_folders: 'R1',
  hammoc_project_methodology_options: 'R1',
  hammoc_project_settings_read: 'R1',
  hammoc_project_instructions_preview: 'R1',
  hammoc_project_commands_list: 'R1',
  hammoc_project_methodology_transition_preview: 'R1',
  hammoc_project_relocation_list: 'R1',
  hammoc_project_methodology_install: 'R2',
  hammoc_grovespec_upgrade: 'R2', // BS-52
  hammoc_weavedoc_upgrade: 'R2', // BS-54
  hammoc_project_settings_update: 'R2',
  hammoc_project_permission_settings_update: 'R3',
  hammoc_project_methodology_transition: 'R5',
  hammoc_project_delete: 'R5',
  hammoc_project_relocation_backup_delete: 'R5',
};

const SESSION_TIDY_GRADES: Record<string, string> = {
  hammoc_session_export: 'R1',
  hammoc_task_output: 'R1',
  hammoc_chain_list: 'R1',
  hammoc_session_rename: 'R2',
  hammoc_session_pin: 'R2',
  hammoc_session_mark_all_read: 'R2',
  hammoc_task_kill: 'R2',
  hammoc_chain_reorder: 'R2',
  hammoc_session_mcp_reload: 'R2',
  hammoc_session_engine_restart: 'R2',
  hammoc_session_permission_mode: 'R3',
  hammoc_chain_remove: 'R5',
  hammoc_chain_clear: 'R5',
  hammoc_session_delete: 'R5',
  hammoc_session_cleanup_phantom: 'R5',
};

const CONVERSATION_FLOW_GRADES: Record<string, string> = {
  hammoc_session_summarize_from: 'R1',
  hammoc_session_branches: 'R1',
  hammoc_session_rewind_preview: 'R1',
  hammoc_session_send: 'R2',
  hammoc_session_steer: 'R2',
  hammoc_session_edit_branch: 'R2',
  hammoc_session_rewind_files: 'R5',
};

const GIT_READ_GRADES: Record<string, string> = {
  hammoc_git_status: 'R1',
  hammoc_git_log: 'R1',
  hammoc_git_branches: 'R1',
};

const HARNESS_GRADES_61_10: Record<string, string> = {
  hammoc_harness_claude_md_read: 'R1',
  hammoc_harness_items_list: 'R1',
  hammoc_harness_item_read: 'R1',
  hammoc_harness_output_styles_list: 'R2', // RU-05.4 #10
  hammoc_harness_permissions_read: 'R1',
  hammoc_harness_share_scope: 'R1',
  hammoc_harness_lint: 'R1',
  hammoc_harness_onboarding_status: 'R1',
  hammoc_harness_bmad_config_read: 'R1',
  hammoc_harness_observability: 'R1',
  hammoc_harness_token_count_exact: 'R1',
  hammoc_harness_marketplace_catalog: 'R1',
  hammoc_harness_tool_bundles_read: 'R1',
  hammoc_harness_claude_md_write: 'R2',
  hammoc_harness_body_update: 'R2',
  hammoc_harness_secret_env_ref: 'R2',
  hammoc_harness_bundled_skill_toggle: 'R2',
  hammoc_harness_output_style_apply: 'R2',
  hammoc_harness_gitignore_local_pattern: 'R2',
  hammoc_harness_bmad_config_update: 'R2',
  hammoc_harness_tokenizer_set: 'R2',
  hammoc_harness_lint_rules_update: 'R2',
  hammoc_harness_permissions_update: 'R3',
  hammoc_harness_tool_bundles_update: 'R3',
  hammoc_harness_item_write: 'R4',
  hammoc_harness_item_copy: 'R4',
  hammoc_harness_skill_file_write: 'R4',
  hammoc_harness_item_delete: 'R5',
};

const HARNESS_GRADES_61_14: Record<string, string> = {
  hammoc_harness_hooks_read: 'R1',
  hammoc_harness_mcp_servers_read: 'R1',
  hammoc_harness_plugins_list: 'R1',
  hammoc_harness_codex_hooks_read: 'R1',
  hammoc_harness_context_builder_read: 'R1',
  hammoc_harness_hook_write: 'R4',
  hammoc_harness_hook_copy: 'R4',
  hammoc_harness_mcp_server_write: 'R4',
  hammoc_harness_mcp_server_copy: 'R4',
  hammoc_harness_plugin_toggle: 'R4',
  hammoc_harness_context_builder_write: 'R4',
  hammoc_harness_codex_hook_revoke: 'R4',
  hammoc_harness_hook_delete: 'R5',
  hammoc_harness_mcp_server_delete: 'R5',
};

const SETTINGS_BACKUP_GRADES_61_9: Record<string, string> = {
  hammoc_settings_read: 'R1',
  hammoc_settings_instructions_template: 'R1',
  hammoc_account_info: 'R1',
  hammoc_engine_status: 'R1',
  hammoc_codex_models: 'R1',
  hammoc_codex_usage: 'R1',
  hammoc_server_status: 'R1',
  hammoc_backup_snapshots: 'R1',
  hammoc_backup_snapshot_diff: 'R1',
  hammoc_backup_maintenance_guidance: 'R1',
  hammoc_settings_update: 'R2',
  hammoc_notification_settings_update: 'R2',
  hammoc_notification_test: 'R2',
  hammoc_accounts_reconcile: 'R2',
  hammoc_codex_install: 'R2',
  hammoc_backup_targets_update: 'R2',
  hammoc_backup_capacity_refresh: 'R2',
  hammoc_backup_capacity_threshold: 'R2',
  hammoc_backup_cancel: 'R2',
  hammoc_backup_loss_alert_ack: 'R2',
  hammoc_backup_binary_rescan: 'R2',
  hammoc_settings_permission_update: 'R3',
  hammoc_settings_cli_path: 'R4',
  hammoc_backup_binary_path: 'R4',
  hammoc_codex_reset_credit_use: 'R5',
};

const RUNNER_SNIPPET_SCHEDULE_GRADES: Record<string, string> = {
  hammoc_runner_script_list: 'R1',
  hammoc_runner_script_read: 'R1',
  hammoc_runner_instance_source: 'R1',
  hammoc_runner_error_stops: 'R1',
  hammoc_snippet_expand: 'R1',
  hammoc_schedule_auto_resume_status: 'R1',
  hammoc_runner_script_create: 'R2',
  hammoc_runner_script_update: 'R2',
  hammoc_runner_pause: 'R2',
  hammoc_runner_resume: 'R2',
  hammoc_runner_release_session: 'R2',
  hammoc_runner_restore_failure_release: 'R2',
  hammoc_snippet_update: 'R2',
  hammoc_snippet_copy: 'R2',
  hammoc_runner_script_delete: 'R5',
  hammoc_runner_instance_delete: 'R5',
  hammoc_snippet_delete: 'R5',
  hammoc_schedule_cancel_any: 'R5',
};

describe('grade roster (Story 61.1)', () => {
  it('lists the 36 existing tools as existing — exactly 36, the rest graded (Story 61.3)', () => {
    const existing = [...HAMMOC_MCP_TOOL_GRADES].filter(([, g]) => g === 'existing').map(([n]) => n);
    expect(existing).toHaveLength(36);
    expect(existing.some((n) => n.startsWith('hammoc_board_'))).toBe(false);
    expect(gradeOf('hammoc_snippet_list')).toBe('existing');
    expect(gradeOf(`${HAMMOC_MCP_PREFIX}hammoc_overview`)).toBe('existing');
    expect(gradeOf(`${HAMMOC_MCP_PREFIX}hammoc_session_start`)).toBe('existing');
  });

  it('grades the nine board tools (Story 61.3) — the reserved hammoc_board_update is now R2', () => {
    for (const [name, grade] of Object.entries(BOARD_GRADES)) expect(gradeOf(name)).toBe(grade);
    expect(HAMMOC_MCP_TOOL_GRADES.size).toBe(36 + 9 + 14 + 13 + 8 + 3 + 18 + 25 + 28 + 5 + 14 + 2 + 1 + 1 + 1 + 2 + 1 + 1 + 5 + 3); // + ISSUE-196's three Codex image-cleanup tools + ISSUE-195's five project-archive tools + BS-54's WeaveDoc upgrade + BS-52's GroveSpec upgrade + Story 61.11's dashboard status + RU-05.1 v2 #13's confirmation status + RU-13.4 v2 #29's backup disconnect + ISSUE-192's engine MCP reload / restart
    expect(classifyHammocMcpTool('hammoc_board_update')).toBe('side-effect');
    expect(classifyHammocMcpTool('hammoc_board_list')).toBe('read');
    expect(classifyHammocMcpTool('hammoc_board_issue_read')).toBe('read');
  });

  it('grades the fourteen project-admin tools (Story 61.4) — R1 eight are READ_TOOLS, the rest side-effect', () => {
    for (const [name, grade] of Object.entries(PROJECT_ADMIN_GRADES)) {
      expect(gradeOf(name)).toBe(grade);
      expect(classifyHammocMcpTool(name)).toBe(grade === 'R1' ? 'read' : 'side-effect');
    }
    expect(Object.values(PROJECT_ADMIN_GRADES).filter((g) => g === 'R1')).toHaveLength(8);
    expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}hammoc_project_delete`)).toBe(false);
  });

  it('grades the thirteen session-tidy / permission-mode tools (Story 61.5) — R1 three are READ_TOOLS, the rest side-effect', () => {
    for (const [name, grade] of Object.entries(SESSION_TIDY_GRADES)) {
      expect(gradeOf(name)).toBe(grade);
      expect(classifyHammocMcpTool(name)).toBe(grade === 'R1' ? 'read' : 'side-effect');
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}${name}`)).toBe(false);
    }
    expect(Object.values(SESSION_TIDY_GRADES).filter((g) => g === 'R1')).toHaveLength(3);
  });

  it('grades the seven conversation-flow tools (Story 61.6) — R1 three are READ_TOOLS, none launches a run', () => {
    for (const [name, grade] of Object.entries(CONVERSATION_FLOW_GRADES)) {
      expect(gradeOf(name)).toBe(grade);
      expect(classifyHammocMcpTool(name)).toBe(grade === 'R1' ? 'read' : 'side-effect');
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}${name}`)).toBe(false);
    }
    expect(Object.values(CONVERSATION_FLOW_GRADES).filter((g) => g === 'R1')).toHaveLength(3);
  });

  it('grades the fork R2 and makes it a run launch (Story 61.12)', () => {
    expect(gradeOf('hammoc_session_fork')).toBe('R2');
    expect(classifyHammocMcpTool('hammoc_session_fork')).toBe('side-effect');
    expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}hammoc_session_fork`)).toBe(true);
  });

  it('grades the three Git read tools (Story 61.7) — all R1 READ_TOOLS, none launches a run', () => {
    for (const [name, grade] of Object.entries(GIT_READ_GRADES)) {
      expect(gradeOf(name)).toBe(grade);
      expect(classifyHammocMcpTool(name)).toBe('read');
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}${name}`)).toBe(false);
    }
  });

  it('grades the eighteen runner / snippet / schedule tools (Story 61.8) — six R1 reads, none launches a run', () => {
    for (const [name, grade] of Object.entries(RUNNER_SNIPPET_SCHEDULE_GRADES)) {
      expect(gradeOf(name)).toBe(grade);
      expect(classifyHammocMcpTool(name)).toBe(grade === 'R1' ? 'read' : 'side-effect');
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}${name}`)).toBe(false);
    }
    expect(Object.values(RUNNER_SNIPPET_SCHEDULE_GRADES).filter((g) => g === 'R1')).toHaveLength(6);
    expect(Object.values(RUNNER_SNIPPET_SCHEDULE_GRADES).filter((g) => g === 'R5')).toHaveLength(4);
  });

  it('grades the twenty-five settings / account / engine / backup tools (Story 61.9) — ten R1 reads, none launches a run', () => {
    for (const [name, grade] of Object.entries(SETTINGS_BACKUP_GRADES_61_9)) {
      expect(gradeOf(name)).toBe(grade);
      expect(classifyHammocMcpTool(name)).toBe(grade === 'R1' ? 'read' : 'side-effect');
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}${name}`)).toBe(false);
    }
    const count = (g: string) => Object.values(SETTINGS_BACKUP_GRADES_61_9).filter((v) => v === g).length;
    expect([count('R1'), count('R2'), count('R3'), count('R4'), count('R5')]).toEqual([10, 11, 1, 2, 1]);
    // The existing hammoc_usage_status and the seven BS-39 backup tools stay existing (hard constraint 6).
    for (const name of ['hammoc_usage_status', 'hammoc_backup_status', 'hammoc_backup_install', 'hammoc_backup_run']) {
      expect(gradeOf(name)).toBe('existing');
    }
  });

  // RU-13.4 v2 #29: disconnecting the backup destination erases this PC's stored secrets — a
  // confirm-graded change, not a run launch.
  it('grades hammoc_backup_disconnect R5, side-effect, no run launch', () => {
    expect(gradeOf('hammoc_backup_disconnect')).toBe('R5');
    expect(classifyHammocMcpTool('hammoc_backup_disconnect')).toBe('side-effect');
    expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}hammoc_backup_disconnect`)).toBe(false);
  });

  it('grades the twenty-eight harness tools (Story 61.10) — twelve R1 reads (the output style list is R2, RU-05.4 #10), every frontmatter-capable write R4, none launches a run', () => {
    for (const [name, grade] of Object.entries(HARNESS_GRADES_61_10)) {
      expect(gradeOf(name)).toBe(grade);
      expect(classifyHammocMcpTool(name)).toBe(grade === 'R1' ? 'read' : 'side-effect');
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}${name}`)).toBe(false);
    }
    const count = (g: string) => Object.values(HARNESS_GRADES_61_10).filter((v) => v === g).length;
    expect([count('R1'), count('R2'), count('R3'), count('R4'), count('R5')]).toEqual([12, 10, 2, 3, 1]);
  });

  it('grades the fourteen harness code-run / guard tools (Story 61.14) — five R1 reads, seven R4 changes, two R5 deletes, none launches a run', () => {
    for (const [name, grade] of Object.entries(HARNESS_GRADES_61_14)) {
      expect(gradeOf(name)).toBe(grade);
      expect(classifyHammocMcpTool(name)).toBe(grade === 'R1' ? 'read' : 'side-effect');
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}${name}`)).toBe(false);
    }
    const count = (g: string) => Object.values(HARNESS_GRADES_61_14).filter((v) => v === g).length;
    expect([count('R1'), count('R2'), count('R3'), count('R4'), count('R5')]).toEqual([5, 0, 0, 7, 2]);
  });

  it('grades the two transcript retention tools (Story 61.15) — the read R1, the change R5 (a shorter value deletes transcripts), neither launches a run', () => {
    const grades: Record<string, string> = { hammoc_harness_transcript_retention_read: 'R1', hammoc_harness_transcript_retention_set: 'R5' };
    for (const [name, grade] of Object.entries(grades)) {
      expect(gradeOf(name)).toBe(grade);
      expect(classifyHammocMcpTool(name)).toBe(grade === 'R1' ? 'read' : 'side-effect');
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}${name}`)).toBe(false);
    }
  });

  it('grades the five methodology tools (Story 61.13) — four R1 reads, the action run R2 and the only one that launches a run', () => {
    const grades: Record<string, string> = {
      hammoc_methodology_status: 'R1',
      hammoc_methodology_story_catalog: 'R1',
      hammoc_grovespec_review_evidence: 'R1',
      hammoc_methodology_next_steps: 'R1',
      hammoc_methodology_action_run: 'R2',
    };
    for (const [name, grade] of Object.entries(grades)) {
      expect(gradeOf(name)).toBe(grade);
      expect(classifyHammocMcpTool(name)).toBe(grade === 'R1' ? 'read' : 'side-effect');
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}${name}`)).toBe(name === 'hammoc_methodology_action_run');
    }
  });

  it.each(['hammoc_queue_run', 'hammoc_queue_status', 'hammoc_queue_stop', 'hammoc_session_spawn', 'hammoc_session_wait'])(
    'keeps retired %s out of the roster',
    (name) => {
      expect(gradeOf(name)).toBeUndefined();
    },
  );

  it('roster = the known catalog', () => {
    expect([...HAMMOC_MCP_TOOL_GRADES.keys()].sort()).toEqual([...KNOWN_HAMMOC_MCP_TOOLS].sort());
  });

  it('exposes the run-launch names with the mcp__hammoc__ prefix — the board card action joins (Story 61.3)', () => {
    expect([...RUNNER_LAUNCH_TOOL_NAMES].sort()).toEqual(
      [RUNNER_SPAWN_TOOL_NAME, SESSION_START_TOOL_NAME, BOARD_CARD_ACTION_TOOL_NAME, SESSION_FORK_TOOL_NAME, METHODOLOGY_ACTION_TOOL_NAME].sort(),
    );
    expect(METHODOLOGY_ACTION_TOOL_NAME).toBe('mcp__hammoc__hammoc_methodology_action_run'); // Story 61.13
    expect(SESSION_FORK_TOOL_NAME).toBe('mcp__hammoc__hammoc_session_fork'); // Story 61.12
    expect(needsRunLevelChoice(SESSION_FORK_TOOL_NAME, 'default')).toBe(true);
    expect(BOARD_CARD_ACTION_TOOL_NAME).toBe('mcp__hammoc__hammoc_board_card_action');
  });
});
