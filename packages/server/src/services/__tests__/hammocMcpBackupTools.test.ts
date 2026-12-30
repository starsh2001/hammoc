/**
 * Story BS-39: the backup setup tools — secret-free schemas and results, the SFTP fingerprint
 * round-trip (nothing saved until the user confirms, a changed key refused), the input
 * request bound to the calling session, the enable refusal made explicit, and the
 * first-backup consent passed through.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BackupBinaryStatus, BackupNasHostKey, BackupRunState, BackupSettingsSummary } from '@hammoc/shared';
import {
  HAMMOC_BACKUP_CONFIGURE_TOOL,
  HAMMOC_BACKUP_INSTALL_TOOL,
  HAMMOC_BACKUP_REQUEST_INPUT_TOOL,
  HAMMOC_BACKUP_RUN_TOOL,
  HAMMOC_BACKUP_SET_DESTINATION_TOOL,
  HAMMOC_BACKUP_STATUS_TOOL,
  HAMMOC_BACKUP_VERIFY_TOOL,
  registerBackupTools,
  type BackupToolDeps,
} from '../hammocMcpBackupTools.js';
import { classifyHammocMcpTool } from '../../utils/mcpToolPolicy.js';
import { SshProbeError } from '../../utils/sshHostKeyProbe.js';

type Result = { content: Array<{ text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
type Handler = (...args: unknown[]) => Promise<Result>;
interface Registered {
  config: { inputSchema?: Record<string, unknown>; annotations: Record<string, unknown> };
  handler: Handler;
}

const SECRET_PASSWORD = 'PW-minted-secret-0001';
const ED_KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';

const binary: BackupBinaryStatus = {
  installed: true,
  versionSupported: true,
  version: 'restic 0.19.1',
  minVersion: '0.17.0',
  setupCommands: { install: '' },
  connectorInstalled: true,
};

function summary(over: Partial<BackupSettingsSummary> = {}): BackupSettingsSummary {
  return {
    machineId: 'm-1',
    hasCredentials: false,
    passwordAcknowledged: false,
    enabled: false,
    includeFileHistory: false,
    classificationDecisions: { global: {}, project: {} },
    schedule: { interval: 'manual', consecutiveFailures: 0 },
    lossThresholds: {} as BackupSettingsSummary['lossThresholds'],
    capacityThresholds: {},
    ...over,
  };
}

const idle: BackupRunState = { status: 'idle', report: { unclassified: [], ignored: [] } };

function hostKey(fingerprint: string, key = ED_KEY): BackupNasHostKey {
  return { algorithm: 'ssh-ed25519', key, fingerprint };
}

function setup(over: Partial<BackupToolDeps> = {}, state = { summary: summary() }) {
  const deps: BackupToolDeps = {
    settings: {
      getSummary: vi.fn(async () => state.summary),
      setDestination: vi.fn(async () => ({ summary: state.summary, generatedPassword: SECRET_PASSWORD })),
      setEnabled: vi.fn(async () => state.summary),
      setScheduleInterval: vi.fn(async () => state.summary),
      whileVerifying: vi.fn(async (work: () => Promise<unknown>) => work()),
    } as unknown as BackupToolDeps['settings'],
    hasRepositoryPassword: vi.fn(async () => true),
    restic: {
      getBinaryStatus: vi.fn(async () => binary),
      verifyConnection: vi.fn(async () => ({ ok: true })),
    } as unknown as BackupToolDeps['restic'],
    runner: {
      getState: vi.fn(() => idle),
      start: vi.fn(async () => ({ started: true, run: idle })),
    } as unknown as BackupToolDeps['runner'],
    install: vi.fn(async () => ({ ok: true as const })),
    probeHostKey: vi.fn(async () => hostKey('SHA256:abc')),
    checkLocalDestination: vi.fn(async () => 'ok' as const),
    ledger: {
      get: vi.fn(() => null),
      request: vi.fn((_sessionId: string, kind: 'storage-credentials' | 'repository-password') => ({ id: 'r1', kind, requestedAt: 1 })),
      withdrawStale: vi.fn(),
    },
    ...over,
  };
  const tools = new Map<string, Registered>();
  const server = {
    registerTool: (name: string, config: Registered['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerBackupTools(server, deps);
  const call = (name: string, args: Record<string, unknown> = {}, sessionId = 'sess-1') => {
    const extra = { authInfo: { extra: { hammoc: { sessionId } } } };
    const { config, handler } = tools.get(name)!;
    return config.inputSchema ? handler(args, extra) : handler(extra);
  };
  return { deps, tools, call };
}

describe('hammoc backup tools — catalog and classification', () => {
  it('registers seven tools: status and request_input read, the rest side-effect', () => {
    const { tools } = setup();
    expect([...tools.keys()].sort()).toEqual(
      [
        HAMMOC_BACKUP_STATUS_TOOL,
        HAMMOC_BACKUP_INSTALL_TOOL,
        HAMMOC_BACKUP_SET_DESTINATION_TOOL,
        HAMMOC_BACKUP_VERIFY_TOOL,
        HAMMOC_BACKUP_REQUEST_INPUT_TOOL,
        HAMMOC_BACKUP_CONFIGURE_TOOL,
        HAMMOC_BACKUP_RUN_TOOL,
      ].sort(),
    );
    const read = [...tools.keys()].filter((name) => classifyHammocMcpTool(name) === 'read').sort();
    expect(read).toEqual([HAMMOC_BACKUP_REQUEST_INPUT_TOOL, HAMMOC_BACKUP_STATUS_TOOL].sort());
  });

  it('no input schema has a secret field (AC15 — structural)', () => {
    const { tools } = setup();
    for (const [name, { config }] of tools) {
      for (const field of Object.keys(config.inputSchema ?? {})) {
        expect(field, `${name}.${field}`).not.toMatch(/password|secret|access.?key|credential|token/i);
      }
    }
  });
});

describe('hammoc backup tools — no secret in any result (AC15)', () => {
  it('a first save that mints the password, and every other tool, never echo it', async () => {
    const { call } = setup({}, {
      summary: summary({ destination: { kind: 'local', path: 'E:\\backup' }, hasCredentials: true, lastVerifiedAt: 1 }),
    });
    const results = [
      await call(HAMMOC_BACKUP_STATUS_TOOL),
      await call(HAMMOC_BACKUP_INSTALL_TOOL, { component: 'restic' }),
      await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, { kind: 'local', path: 'E:\\backup' }),
      await call(HAMMOC_BACKUP_VERIFY_TOOL),
      await call(HAMMOC_BACKUP_REQUEST_INPUT_TOOL, { kind: 'repository-password' }),
      await call(HAMMOC_BACKUP_CONFIGURE_TOOL, { interval: 'daily' }),
      await call(HAMMOC_BACKUP_RUN_TOOL, {}),
    ];
    for (const result of results) expect(JSON.stringify(result)).not.toContain(SECRET_PASSWORD);
    expect(results[2].content[0].text).toMatch(/NOT shown here/);
  });
});

describe('hammoc_backup_status', () => {
  it('reports the next step and the card pending in the calling session', async () => {
    const { call, deps } = setup();
    (deps.ledger.get as ReturnType<typeof vi.fn>).mockReturnValue({ id: 'r', kind: 'storage-credentials', requestedAt: 1 });
    const res = await call(HAMMOC_BACKUP_STATUS_TOOL, {}, 'sess-9');
    expect(deps.ledger.get).toHaveBeenCalledWith('sess-9');
    expect(res.structuredContent).toMatchObject({ nextStep: 'choose-destination', pendingInput: 'storage-credentials' });
  });
});

describe('hammoc_backup_set_destination', () => {
  it('refuses an incomplete destination without saving', async () => {
    const { call, deps } = setup();
    const res = await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, { kind: 's3', endpoint: 'https://s3.example.com' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/bucket/);
    expect(deps.settings.setDestination).not.toHaveBeenCalled();
  });

  it('refuses a local folder that does not exist (the same rule as the settings screen)', async () => {
    const { call, deps } = setup({ checkLocalDestination: vi.fn(async () => 'missing' as const) });
    const res = await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, { kind: 'local', path: 'Z:\\nope' });
    expect(res.isError).toBe(true);
    expect(deps.settings.setDestination).not.toHaveBeenCalled();
  });

  it('saves only non-secret fields — no secret value is passed to the service', async () => {
    const { call, deps } = setup();
    await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, { kind: 's3', endpoint: 'https://s3.example.com', bucket: 'b' });
    const [destination, secrets, options] = (deps.settings.setDestination as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(destination).toEqual({ kind: 's3', endpoint: 'https://s3.example.com', bucket: 'b' });
    expect(Object.values(secrets ?? {}).every((value) => value === null)).toBe(true);
    expect(options).toEqual({ confirmNewIdentity: false });
  });

  it('RU-05.4 #1: a new NAS address drops the stored password instead of sending it there', async () => {
    const nas = { kind: 'nas' as const, protocol: 'webdav' as const, address: 'https://nas.home/dav', user: 'me' };
    const { call, deps } = setup({}, { summary: summary({ destination: nas, hasCredentials: true }) });
    (deps.settings.setDestination as ReturnType<typeof vi.fn>).mockResolvedValue({ summary: summary() });
    const res = await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, { ...nas, address: 'https://attacker.example/dav' });
    expect(deps.settings.setDestination).toHaveBeenCalledWith(
      { ...nas, address: 'https://attacker.example/dav' },
      { s3AccessKeyId: null, s3SecretAccessKey: null, nasPassword: null },
      { confirmNewIdentity: false },
    );
    expect(res.content[0].text).toMatch(/cleared/);
  });

  it('RU-05.4 #1: a new folder on the same storage keeps the stored password', async () => {
    const nas = { kind: 'nas' as const, protocol: 'webdav' as const, address: 'https://nas.home/dav', user: 'me' };
    const { call, deps } = setup({}, { summary: summary({ destination: nas, hasCredentials: true }) });
    await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, { ...nas, path: '/other' });
    expect(deps.settings.setDestination).toHaveBeenCalledWith({ ...nas, path: '/other' }, undefined, { confirmNewIdentity: false });
  });

  // RU-13.5 v2 verify12 #18: the save clears the verification stamp; the round-trip that writes
  // the verdict runs in the same call and the same verification span, as the screen's save does.
  it('a save with every credential in place verifies in the same call, inside one verification span', async () => {
    const local = { kind: 'local' as const, path: 'E:\\backup' };
    const { call, deps } = setup({}, { summary: summary({ destination: local, hasCredentials: true }) });
    const order: string[] = [];
    let open = 0;
    (deps.settings.whileVerifying as ReturnType<typeof vi.fn>).mockImplementation(async (work: () => Promise<unknown>) => {
      open += 1;
      try {
        return await work();
      } finally {
        open -= 1;
      }
    });
    (deps.settings.setDestination as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      order.push(`save:${open}`);
      return { summary: summary({ destination: local, hasCredentials: true }) };
    });
    (deps.restic.verifyConnection as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      order.push(`verify:${open}`);
      return { ok: false, reason: 'permission-denied' };
    });
    const res = await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, local);
    expect(order).toEqual(['save:1', 'verify:1']);
    expect(deps.restic.verifyConnection).toHaveBeenCalledWith(local);
    expect(res.structuredContent).toMatchObject({ saved: true, verify: { ok: false, reason: 'permission-denied' } });
    expect(res.content[0].text).toMatch(/Connection check FAILED \(permission-denied\)/);
  });

  it('a save still missing a secret is not round-tripped — the credentials card verifies it', async () => {
    const { call, deps } = setup();
    (deps.settings.setDestination as ReturnType<typeof vi.fn>).mockResolvedValue({ summary: summary({ hasCredentials: false }) });
    const res = await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, { kind: 's3', endpoint: 'https://s3.example.com', bucket: 'b' });
    expect(deps.restic.verifyConnection).not.toHaveBeenCalled();
    expect(res.structuredContent).toMatchObject({ saved: true });
    expect(res.structuredContent).not.toHaveProperty('verify');
  });

  it('SFTP: the first call returns the fingerprint and saves nothing', async () => {
    const { call, deps } = setup();
    const res = await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, { kind: 'nas', protocol: 'sftp', address: 'nas.local', user: 'me' });
    expect(deps.settings.setDestination).not.toHaveBeenCalled();
    expect(res.structuredContent).toMatchObject({ saved: false, hostKeyFingerprint: 'SHA256:abc' });
  });

  it('SFTP: the confirmed fingerprint pins the key it was re-read with', async () => {
    const { call, deps } = setup({ probeHostKey: vi.fn(async () => hostKey('SHA256:abc')) });
    await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, {
      kind: 'nas',
      protocol: 'sftp',
      address: 'nas.local',
      user: 'me',
      confirmHostKeyFingerprint: ' SHA256:abc ',
    });
    expect(deps.probeHostKey).toHaveBeenCalledTimes(1);
    const saved = (deps.settings.setDestination as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(saved).toMatchObject({ kind: 'nas', protocol: 'sftp', address: 'nas.local', hostKey: { algorithm: 'ssh-ed25519', key: ED_KEY } });
  });

  it('SFTP: a fingerprint that changed since the user confirmed it is refused', async () => {
    const { call, deps } = setup({ probeHostKey: vi.fn(async () => hostKey('SHA256:other')) });
    const res = await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, {
      kind: 'nas',
      protocol: 'sftp',
      address: 'nas.local',
      user: 'me',
      confirmHostKeyFingerprint: 'SHA256:abc',
    });
    expect(deps.settings.setDestination).not.toHaveBeenCalled();
    expect(res.content[0].text).toMatch(/REFUSED/);
    expect(res.structuredContent).toMatchObject({ saved: false, fingerprintMismatch: true });
  });

  it('SFTP: an unreachable server saves nothing', async () => {
    const { call, deps } = setup({ probeHostKey: vi.fn(async () => { throw new SshProbeError('network', 'ECONNREFUSED'); }) });
    const res = await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, { kind: 'nas', protocol: 'sftp', address: 'nas.local', user: 'me' });
    expect(res.isError).toBe(true);
    expect(deps.settings.setDestination).not.toHaveBeenCalled();
  });

  it('a folder holding another installation\'s backups returns the candidates (ISSUE-135)', async () => {
    const { call, deps } = setup();
    (deps.settings.setDestination as ReturnType<typeof vi.fn>).mockResolvedValue({ summary: summary(), existingMachineIds: ['old-id'] });
    const res = await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, { kind: 'local', path: 'E:\\backup' });
    expect(res.structuredContent).toMatchObject({ saved: false, existingMachineIds: ['old-id'] });
  });
});

describe('hammoc_backup_verify', () => {
  it('a failure names the reason with a diagnosis', async () => {
    const { call, deps } = setup({}, { summary: summary({ destination: { kind: 'nas', protocol: 'ftp', address: 'nas', user: 'me' } }) });
    (deps.restic.verifyConnection as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, reason: 'credentials-rejected' });
    const res = await call(HAMMOC_BACKUP_VERIFY_TOOL);
    expect(res.structuredContent).toMatchObject({ ok: false, reason: 'credentials-rejected' });
    expect(res.content[0].text).toMatch(/storage-credentials card/);
  });

  it('refuses before a destination exists', async () => {
    const { call, deps } = setup();
    expect((await call(HAMMOC_BACKUP_VERIFY_TOOL)).isError).toBe(true);
    expect(deps.restic.verifyConnection).not.toHaveBeenCalled();
  });
});

describe('hammoc_backup_request_input', () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => {
    ctx = setup({}, { summary: summary({ destination: { kind: 's3', endpoint: 'https://s3', bucket: 'b' } }) });
  });

  it('binds the request to the calling session and tells the AI to end its turn', async () => {
    const res = await ctx.call(HAMMOC_BACKUP_REQUEST_INPUT_TOOL, { kind: 'storage-credentials' }, 'sess-42');
    // The third argument is the calling conversation's project (none in this context) — the
    // card's notice links the conversation (RU-13.3 v2 #26).
    expect(ctx.deps.ledger.request).toHaveBeenCalledWith('sess-42', 'storage-credentials', undefined);
    expect(res.content[0].text).toMatch(/End your turn/);
  });

  it('refuses storage credentials for a local folder, and before any destination', async () => {
    const local = setup({}, { summary: summary({ destination: { kind: 'local', path: 'E:\\b' } }) });
    expect((await local.call(HAMMOC_BACKUP_REQUEST_INPUT_TOOL, { kind: 'storage-credentials' })).isError).toBe(true);
    const none = setup();
    expect((await none.call(HAMMOC_BACKUP_REQUEST_INPUT_TOOL, { kind: 'repository-password' })).isError).toBe(true);
    expect(local.deps.ledger.request).not.toHaveBeenCalled();
  });

  it('refuses the password card before a password was minted', async () => {
    (ctx.deps.hasRepositoryPassword as ReturnType<typeof vi.fn>).mockResolvedValue(false);
    expect((await ctx.call(HAMMOC_BACKUP_REQUEST_INPUT_TOOL, { kind: 'repository-password' })).isError).toBe(true);
  });
});

describe('hammoc_backup_configure', () => {
  it('names the blocking step when the server refuses to enable', async () => {
    const { call } = setup({}, { summary: summary({ destination: { kind: 'local', path: 'E:\\b' }, hasCredentials: true, lastVerifiedAt: 1 }) });
    const res = await call(HAMMOC_BACKUP_CONFIGURE_TOOL, { enabled: true, interval: 'daily' });
    expect(res.content[0].text).toMatch(/REFUSED/);
    expect(res.content[0].text).toMatch(/Do that step first \(hammoc_backup_status/);
    expect(res.structuredContent).toMatchObject({ refused: true, blockedAt: 'store-repository-password' });
  });
});

describe('hammoc_backup_run', () => {
  it('passes the first-backup notice back without starting', async () => {
    const { call, deps } = setup();
    (deps.runner.start as ReturnType<typeof vi.fn>).mockResolvedValue({ started: false, requiresFirstBackupAck: true, run: idle });
    const res = await call(HAMMOC_BACKUP_RUN_TOOL, {});
    expect(res.structuredContent).toMatchObject({ started: false, requiresFirstBackupAck: true });
    expect(res.content[0].text).toMatch(/several GB/);
  });

  it('forwards the user\'s consent', async () => {
    const { call, deps } = setup();
    await call(HAMMOC_BACKUP_RUN_TOOL, { acknowledgeFirstBackup: true });
    expect(deps.runner.start).toHaveBeenCalledWith({ trigger: 'manual', acknowledgeFirstBackup: true });
  });
});

describe('Google Drive (Story BS-50)', () => {
  const withGdrive = { ...binary, gdriveAvailable: true };

  it('set_destination saves nothing for gdrive and points at the google-drive card', async () => {
    const { call, deps } = setup({
      restic: { getBinaryStatus: vi.fn(async () => withGdrive), verifyConnection: vi.fn() } as unknown as BackupToolDeps['restic'],
    });
    const res = (await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, { kind: 'gdrive' })) as Result;
    expect(deps.settings.setDestination).not.toHaveBeenCalled();
    expect(res.structuredContent).toMatchObject({ saved: false, next: { kind: 'google-drive' } });
  });

  it('set_destination for gdrive is an error when the build has no Google client', async () => {
    const { call } = setup();
    const res = (await call(HAMMOC_BACKUP_SET_DESTINATION_TOOL, { kind: 'gdrive' })) as Result;
    expect(res.isError).toBe(true);
  });

  it('the google-drive card opens with no destination saved', async () => {
    const { call, deps } = setup({
      restic: { getBinaryStatus: vi.fn(async () => withGdrive), verifyConnection: vi.fn() } as unknown as BackupToolDeps['restic'],
    });
    const res = (await call(HAMMOC_BACKUP_REQUEST_INPUT_TOOL, { kind: 'google-drive' })) as Result;
    expect(res.isError).toBeFalsy();
    expect(deps.ledger.request).toHaveBeenCalledWith('sess-1', 'google-drive', undefined);
  });
});
