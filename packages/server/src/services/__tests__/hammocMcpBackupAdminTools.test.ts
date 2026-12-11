/**
 * Story 61.9: unit coverage for the Hammoc MCP backup additions via injected fake deps —
 * snapshots (row / path caps, a failure relayed, the current alert), diff (result relayed),
 * maintenance guidance (not set up), targets (protected / invalid refusals, empty call),
 * capacity refresh (not-ready) and threshold, cancel (nothing running / in-place restore),
 * loss-alert ack (interval mismatch), rescan, the restic manual path (R4) and the disconnect (R5,
 * RU-13.4 v2 #29).
 */
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BackupRunState, BackupSettingsSummary, BackupSnapshotSummary } from '@hammoc/shared';
import {
  BACKUP_ADMIN_TOOL_LIMITS,
  HAMMOC_BACKUP_BINARY_PATH_TOOL,
  HAMMOC_BACKUP_BINARY_RESCAN_TOOL,
  HAMMOC_BACKUP_CANCEL_TOOL,
  HAMMOC_BACKUP_CAPACITY_REFRESH_TOOL,
  HAMMOC_BACKUP_CAPACITY_THRESHOLD_TOOL,
  HAMMOC_BACKUP_DISCONNECT_TOOL,
  HAMMOC_BACKUP_LOSS_ALERT_ACK_TOOL,
  HAMMOC_BACKUP_MAINTENANCE_GUIDANCE_TOOL,
  HAMMOC_BACKUP_SNAPSHOTS_TOOL,
  HAMMOC_BACKUP_SNAPSHOT_DIFF_TOOL,
  HAMMOC_BACKUP_TARGETS_UPDATE_TOOL,
  registerBackupAdminTools,
  type BackupAdminToolDeps,
} from '../hammocMcpBackupAdminTools.js';
import type { BackupBinaryEnvelope } from '../backupAdminService.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const autoClaude: McpCallCeiling = { provider: 'claude', mode: 'auto', codex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' } };

function makeGateDeps(ceiling: McpCallCeiling = bypass): GradeGateDeps {
  return {
    gradeOf,
    isReadTool: (name) => classifyHammocMcpTool(name) === 'read',
    isRunLaunchTool: (name) => RUNNER_LAUNCH_TOOL_NAMES.has(name),
    ceilingOf: () => ceiling,
    runningTurnSessions: () => [],
    runningRunnerTrees: () => [],
    getSessionPermissionMode: () => 'bypassPermissions',
    takeRunLevelGrant: () => undefined,
  };
}

const SUMMARY = {
  machineId: 'm1',
  hasCredentials: true,
  passwordAcknowledged: true,
  enabled: true,
  includeFileHistory: false,
  classificationDecisions: { global: {}, project: {} },
  schedule: { interval: 'daily', consecutiveFailures: 0 },
  lossThresholds: { removedMin: 1, ratioMin: 0.1, removedExtreme: 10, cleanupAgeDays: 30 },
  capacityThresholds: {},
  lossAlert: { fromId: 'aaaaaaaa', toId: 'bbbbbbbb', removed: 50, detectedAt: 1, acknowledged: false },
} as unknown as BackupSettingsSummary;

const ENVELOPE: BackupBinaryEnvelope = {
  binary: { installed: true, resolvedPath: '/opt/restic', version: 'restic 0.19.1', versionSupported: true, minVersion: '0.17.0', setupCommands: { install: '' }, manualPath: true },
  settings: { ...SUMMARY, manualResticPath: '/opt/restic' },
  ready: true,
};

const RUNNING: BackupRunState = { status: 'cancelling', operation: 'restore', restoreDetail: { snapshotId: 'aaaaaaaa', mode: 'in-place' }, report: { included: [], excluded: [], redacted: [], unclassified: [] } } as unknown as BackupRunState;

const snap = (i: number, paths = 1): BackupSnapshotSummary => ({ id: `${i}`.padStart(8, '0'), foreign: false, paths: Array.from({ length: paths }, (_, j) => `/p${j}`), time: 1000 - i });

function makeDeps(over: Partial<BackupAdminToolDeps> = {}): BackupAdminToolDeps {
  return {
    setBinaryPath: vi.fn(async () => ENVELOPE),
    rescanBinary: vi.fn(async () => ENVELOPE),
    listSnapshots: vi.fn(async () => ({ ok: true, snapshots: [snap(1, BACKUP_ADMIN_TOOL_LIMITS.pathsPerSnapshot + 5), snap(2)] })),
    readSummary: vi.fn(async () => SUMMARY),
    diffSnapshots: vi.fn(async (fromId: string, toId: string) => ({ ok: true, diff: { fromId, toId, added: 1, removed: 2, changed: 3, entries: [], entriesTruncated: false } })),
    maintenanceGuidance: vi.fn(async () => ({ ok: true, guidance: { repositoryPath: '/b/hammoc/m1', destinationKind: 'local' as const, steps: [{ id: 'forget' as const, commands: ['restic forget'] }] } })),
    setTargets: vi.fn(async () => ({ settings: { ...SUMMARY, includeFileHistory: true } })),
    refreshCapacity: vi.fn(async () => ({ ok: true, settings: { ...SUMMARY, capacity: { last: { measuredAt: 1, totalBytes: 99 }, history: [] } } })),
    setCapacityThreshold: vi.fn(async (warnBytes: number | null) => ({ ...SUMMARY, capacityThresholds: warnBytes === null ? {} : { warnBytes } })),
    cancelRun: vi.fn(() => RUNNING),
    acknowledgeLossAlert: vi.fn(async () => ({ summary: { ...SUMMARY, lossAlert: { ...SUMMARY.lossAlert!, acknowledged: true } } })),
    disconnect: vi.fn(async () => ({ ...SUMMARY, machineId: 'm2', hasCredentials: false, passwordAcknowledged: false, enabled: false })),
    ...over,
  };
}

function capture(deps: BackupAdminToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerBackupAdminTools(server, deps, gate);
  return tools;
}

const CTX = { sessionId: '00000000-0000-4000-8000-000000000001', projectSlug: 'proj', projectPath: '/abs/proj' };
const run = (tools: Map<string, Captured>, name: string, args: Record<string, unknown>) =>
  tools.get(name)!.handler(args, { authInfo: { extra: { hammoc: CTX } } });

describe('registration (AC 1)', () => {
  it('registers the eleven tools; none takes a project or a secret', () => {
    const tools = capture(makeDeps());
    expect(tools.size).toBe(11);
    for (const t of tools.values()) {
      const keys = Object.keys(t.config.inputSchema ?? {});
      expect(keys).not.toContain('projectSlug');
      expect(keys.some((k) => /password|secret|key/i.test(k))).toBe(false);
    }
    expect(tools.get(HAMMOC_BACKUP_MAINTENANCE_GUIDANCE_TOOL)!.config.description).toMatch(/Hammoc never runs a cleanup command/);
    expect(tools.get(HAMMOC_BACKUP_LOSS_ALERT_ACK_TOOL)!.config.description).toMatch(/Only when the person said they meant that deletion/);
  });
});

describe('reads (AC 9)', () => {
  it('lists snapshots newest first with the path cap, and carries the unacknowledged alert', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_BACKUP_SNAPSHOTS_TOOL, {});
    const body = r.structuredContent as { snapshots: Array<{ paths: string[]; pathsTruncated?: boolean; pathCount?: number }>; total: number; lossAlert?: unknown };
    expect(body.total).toBe(2);
    expect(body.snapshots[0].paths).toHaveLength(BACKUP_ADMIN_TOOL_LIMITS.pathsPerSnapshot);
    expect(body.snapshots[0]).toMatchObject({ pathsTruncated: true, pathCount: BACKUP_ADMIN_TOOL_LIMITS.pathsPerSnapshot + 5 });
    expect(body.lossAlert).toMatchObject({ fromId: 'aaaaaaaa', toId: 'bbbbbbbb' });
  });

  it('caps the snapshot rows and relays a listing failure', async () => {
    const many = makeDeps({ listSnapshots: vi.fn(async () => ({ ok: true, snapshots: Array.from({ length: BACKUP_ADMIN_TOOL_LIMITS.snapshotRows + 1 }, (_, i) => snap(i)) })) });
    expect((await run(capture(many), HAMMOC_BACKUP_SNAPSHOTS_TOOL, {})).structuredContent).toMatchObject({ truncated: true, total: BACKUP_ADMIN_TOOL_LIMITS.snapshotRows + 1 });
    const down = makeDeps({ listSnapshots: vi.fn(async () => ({ ok: false, reason: 'binary-missing' as const })) });
    const r = await run(capture(down), HAMMOC_BACKUP_SNAPSHOTS_TOOL, {});
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/hammoc_backup_install/);
    // Story 64.1 AC 7: every repository-failure reason carries why + what to do next.
    const refusedKeys = makeDeps({ listSnapshots: vi.fn(async () => ({ ok: false, reason: 'credentials-rejected' as const })) });
    const k = await run(capture(refusedKeys), HAMMOC_BACKUP_SNAPSHOTS_TOOL, {});
    expect(k.content[0].text).toMatch(/refused the password or keys — a person re-enters them \(hammoc_backup_request_input/);
  });

  it('relays a diff and the guidance; no destination yet is a defined refusal', async () => {
    const tools = capture(makeDeps());
    expect((await run(tools, HAMMOC_BACKUP_SNAPSHOT_DIFF_TOOL, { from: 'aaaaaaaa', to: 'bbbbbbbb' })).structuredContent).toMatchObject({ diff: { added: 1, removed: 2, changed: 3 } });
    const g = await run(tools, HAMMOC_BACKUP_MAINTENANCE_GUIDANCE_TOOL, {});
    expect(g.content[0].text).toMatch(/a person runs these steps by hand/);
    const notReady = await run(capture(makeDeps({ maintenanceGuidance: vi.fn(async () => ({ ok: false, reason: 'not-ready' as const })) })), HAMMOC_BACKUP_MAINTENANCE_GUIDANCE_TOOL, {});
    expect(notReady.isError).toBe(true);
  });
});

describe('changes (AC 11)', () => {
  it('saves targets, refuses an empty call, and turns a protected / invalid entry into a defined refusal', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_BACKUP_TARGETS_UPDATE_TOOL, { includeFileHistory: true })).content[0].text).toMatch(/next backup round/);
    expect((await run(tools, HAMMOC_BACKUP_TARGETS_UPDATE_TOOL, {})).content[0].text).toMatch(/Nothing to change/);
    for (const rejected of ['protected-entry', 'invalid-name'] as const) {
      const refusing = makeDeps({ setTargets: vi.fn(async () => ({ settings: SUMMARY, rejected })) });
      const r = await run(capture(refusing), HAMMOC_BACKUP_TARGETS_UPDATE_TOOL, { classification: { scope: 'global', name: 'secrets.json', decision: 'include' } });
      expect(r.isError, rejected).toBe(true);
      expect(r.content[0].text).toMatch(/refused/);
      if (rejected === 'protected-entry') expect(r.content[0].text).toMatch(/leave it as it is/);
    }
  });

  it('measures now (not-ready relayed) and sets / clears the threshold in bytes', async () => {
    const tools = capture(makeDeps());
    expect((await run(tools, HAMMOC_BACKUP_CAPACITY_REFRESH_TOOL, {})).structuredContent).toMatchObject({ last: { totalBytes: 99 } });
    const notReady = await run(capture(makeDeps({ refreshCapacity: vi.fn(async () => ({ ok: false, settings: SUMMARY, reason: 'not-ready' as const })) })), HAMMOC_BACKUP_CAPACITY_REFRESH_TOOL, {});
    expect(notReady.content[0].text).toMatch(/not set up/);
    expect((await run(tools, HAMMOC_BACKUP_CAPACITY_THRESHOLD_TOOL, { warnBytes: 1073741824 })).structuredContent).toEqual({ message: expect.any(String), capacityThresholds: { warnBytes: 1073741824 } });
    expect((await run(tools, HAMMOC_BACKUP_CAPACITY_THRESHOLD_TOOL, { warnBytes: null })).structuredContent).toEqual({ message: expect.any(String), capacityThresholds: {} });
  });

  it('cancels with the partial-restore notice; nothing running is not an error', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_BACKUP_CANCEL_TOOL, {});
    expect(r.structuredContent).toMatchObject({ run: { status: 'cancelling', operation: 'restore' }, notice: expect.stringMatching(/restored so far stay/) });
    const idle = makeDeps({ cancelRun: vi.fn(() => ({ ...RUNNING, status: 'idle', operation: undefined, restoreDetail: undefined }) as BackupRunState) });
    const r2 = await run(capture(idle), HAMMOC_BACKUP_CANCEL_TOOL, {});
    expect(r2.isError).toBeUndefined();
    expect(r2.content[0].text).toMatch(/Nothing was running/);
  });

  it('acknowledges the alert, and relays an interval mismatch as ignored', async () => {
    expect((await run(capture(makeDeps()), HAMMOC_BACKUP_LOSS_ALERT_ACK_TOOL, { fromId: 'aaaaaaaa', toId: 'bbbbbbbb' })).structuredContent).toMatchObject({ lossAlert: { acknowledged: true } });
    const stale = makeDeps({ acknowledgeLossAlert: vi.fn(async () => ({ summary: SUMMARY, ignored: true as const })) });
    const ignored = await run(capture(stale), HAMMOC_BACKUP_LOSS_ALERT_ACK_TOOL, { fromId: 'cccccccc', toId: 'dddddddd' });
    expect(ignored.structuredContent).toMatchObject({ ignored: 'interval-mismatch' });
    expect(ignored.content[0].text).toMatch(/Read the current interval from `lossAlert`/);
  });
});

describe('disconnect (R5, RU-13.4 v2 #29)', () => {
  const REPO = '/b/hammoc/m1';
  const connected = () => makeDeps({ readSummary: vi.fn(async () => ({ ...SUMMARY, repositoryPath: REPO }) as BackupSettingsSummary) });

  it('is a confirm-graded destructive tool that tells the model to ask about the stored password first', () => {
    const t = capture(makeDeps()).get(HAMMOC_BACKUP_DISCONNECT_TOOL)!;
    expect(gradeOf(HAMMOC_BACKUP_DISCONNECT_TOOL)).toBe('R5');
    expect(t.config.annotations).toMatchObject({ destructiveHint: true });
    expect(Object.keys(t.config.inputSchema ?? {})).toEqual(['confirm']);
    expect(t.config.description).toMatch(/NOT deleted/);
    expect(t.config.description).toMatch(/ask the person whether they have stored that password/);
  });

  it('disconnects when `confirm` restates the repository path, and answers the path it left', async () => {
    const deps = connected();
    const r = await run(capture(deps), HAMMOC_BACKUP_DISCONNECT_TOOL, { confirm: REPO });
    expect(r.isError).toBeUndefined();
    expect(deps.disconnect).toHaveBeenCalledTimes(1);
    expect(r.structuredContent).toMatchObject({ previousRepositoryPath: REPO, enabled: false, hasCredentials: false });
  });

  it('refuses a `confirm` that is not the repository path, and refuses with no destination', async () => {
    const deps = connected();
    const wrong = await run(capture(deps), HAMMOC_BACKUP_DISCONNECT_TOOL, { confirm: '/somewhere/else' });
    expect(wrong.isError).toBe(true);
    const none = makeDeps();
    const nothing = await run(capture(none), HAMMOC_BACKUP_DISCONNECT_TOOL, { confirm: REPO });
    expect(nothing.isError).toBe(true);
    expect(nothing.content[0].text).toMatch(/nothing to disconnect/);
    expect(deps.disconnect).not.toHaveBeenCalled();
    expect(none.disconnect).not.toHaveBeenCalled();
  });

  it('RU-13.4 v2 #30: the wired disconnect takes down the card it orphans in this conversation', async () => {
    const { backupSettingsService } = await import('../backupSettingsService.js');
    const { backupSetupInputLedger } = await import('../backupSetupService.js');
    const { notificationService } = await import('../notificationService.js');
    // Owed, never sent — no notice may leave a unit test.
    const spies = [
      vi.spyOn(notificationService, 'shouldNotify').mockReturnValue(false),
      vi.spyOn(notificationService, 'notifyBackupSetupInput').mockResolvedValue(undefined as never),
      vi.spyOn(backupSettingsService, 'getSummary').mockResolvedValue({ ...SUMMARY, repositoryPath: REPO } as BackupSettingsSummary),
      vi.spyOn(backupSettingsService, 'disconnectDestination').mockResolvedValue({ ...SUMMARY, enabled: false, hasCredentials: false }),
    ];
    try {
      backupSetupInputLedger.resetForTests();
      backupSetupInputLedger.request(CTX.sessionId, 'repository-password', CTX.projectSlug);
      const tools = new Map<string, Captured>();
      registerBackupAdminTools(
        { registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }) } as unknown as McpServer,
        undefined,
        makeGateDeps(),
      );

      const r = await run(tools, HAMMOC_BACKUP_DISCONNECT_TOOL, { confirm: REPO });

      expect(r.isError).toBeUndefined();
      expect(backupSettingsService.disconnectDestination).toHaveBeenCalledTimes(1);
      expect(backupSetupInputLedger.get(CTX.sessionId)).toBeNull();
    } finally {
      backupSetupInputLedger.resetForTests();
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('restic binary (AC 4)', () => {
  it('sets / clears the manual path only from a Bypass session, reporting what it resolves to', async () => {
    const deps = makeDeps();
    const refused = await run(capture(deps, makeGateDeps(autoClaude)), HAMMOC_BACKUP_BINARY_PATH_TOOL, { path: null });
    expect(refused.isError).toBe(true);
    expect(deps.setBinaryPath).not.toHaveBeenCalled();
    const tools = capture(deps);
    const r = await run(tools, HAMMOC_BACKUP_BINARY_PATH_TOOL, { path: '/opt/restic' });
    expect(r.structuredContent).toMatchObject({ binary: { resolvedPath: '/opt/restic', version: 'restic 0.19.1' }, manualResticPath: '/opt/restic', ready: true });
    await run(tools, HAMMOC_BACKUP_BINARY_PATH_TOOL, { path: '' });
    expect(deps.setBinaryPath).toHaveBeenLastCalledWith(null);
  });

  it('rescans from an Auto session (R2) without touching the saved path', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps, makeGateDeps(autoClaude)), HAMMOC_BACKUP_BINARY_RESCAN_TOOL, {});
    expect(r.isError).toBeUndefined();
    expect(deps.rescanBinary).toHaveBeenCalledTimes(1);
    expect(deps.setBinaryPath).not.toHaveBeenCalled();
  });
});
