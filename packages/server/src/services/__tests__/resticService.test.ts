/**
 * Story 49.1: resticService — whitelist enforcement, binary resolution, version gate,
 * failure classification.
 *
 * The centrepiece is the exhaustive argv check. Epic 49 hangs the whole of hard constraint 1
 * ("Hammoc never runs a restic command that deletes") on this one test rather than on a
 * documented promise, so the test is written to fail loudly rather than pass quietly — see the
 * two guards in the exhaustive block.
 *
 * No test spawns a real restic. The process seam is injected and spied on, which is what makes
 * the judgment "what argv went out" rather than "did it run", and what lets CI pass with no
 * restic installed.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import {
  ResticService,
  ResticCommandRejectedError,
  ALLOWED_SUBCOMMANDS,
  VERSION_PROBE_ARGV,
  MIN_RESTIC_VERSION,
  classifyResticFailure,
  parseResticVersion,
  versionAtLeast,
  summarizeStderr,
  resticFailureReason,
  defaultResticSpawn,
  type ResticProcessResult,
} from '../resticService.js';
import { backupSettingsService } from '../backupSettingsService.js';
import { getManagedResticPath, getManagedRclonePath } from '../resticInstallService.js';
import { GdriveAuthError, googleDriveAuthService } from '../googleDriveAuthService.js';

/**
 * Logger capture for the no-secret-in-logs assertion (AC3).
 *
 * A module mock, not a spy: both services bind their logger at import time, so a spy installed
 * inside a test would observe nothing and the assertion would pass over an empty array. The
 * lower-bound check in that test is what proves the capture is live.
 */
const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => {
    const record = (message: string, ...args: unknown[]) =>
      logLines.push([message, ...args].map(String).join(' '));
    return { error: record, warn: record, info: record, debug: record, verbose: record };
  },
}));

/**
 * A binary path that exists on every machine, so resolution is deterministic without restic
 * being installed. Nothing is ever executed — the spawn seam is replaced.
 */
const FAKE_BINARY = process.execPath;

const okResult: ResticProcessResult = { code: 0, stdout: 'restic 0.19.1 compiled with go1.26.4 on windows/amd64', stderr: '' };

/**
 * The key a round planned — this machine's id and stored credentials, a destination the test
 * names (RU-13.4 v2 #25, verify16).
 */
const roundRepository = async (destPath = 'C:/tmp/dest') => ({
  destination: { kind: 'local' as const, path: destPath },
  machineId: await backupSettingsService.getMachineId(),
  credentials: await backupSettingsService.readCredentials(),
});

describe('resticService', () => {
  let tmpHome: string;
  let observed: string[][];
  let service: ResticService;
  let spawnSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'restic-svc-home-'));
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
    backupSettingsService.resetCacheForTests();

    observed = [];
    spawnSpy = vi.fn(async (_binaryPath: string, argv: readonly string[]) => {
      observed.push([...argv]);
      return okResult;
    });
    service = new ResticService({ spawnRestic: spawnSpy as never });

    // Manual path keeps resolution off the host PATH entirely.
    await backupSettingsService.setManualResticPath(FAKE_BINARY);
    logLines.length = 0;
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    backupSettingsService.resetCacheForTests();
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  describe('command whitelist (AC5 — hard constraint 1)', () => {
    it('ALLOWED_SUBCOMMANDS is exactly the seven repository subcommands', () => {
      // Verbatim against the epic's hard constraint 1. A change to this list is a change to the
      // constraint and must surface as a failing test, not as a quiet edit.
      expect([...ALLOWED_SUBCOMMANDS]).toEqual([
        'init',
        'backup',
        'snapshots',
        'diff',
        'restore',
        'stats',
        'check',
      ]);
      expect(ALLOWED_SUBCOMMANDS).toHaveLength(7);
      // `version` is NOT a member. It is admitted by array equality instead — see below.
      expect(ALLOWED_SUBCOMMANDS as readonly string[]).not.toContain('version');
      expect(ALLOWED_SUBCOMMANDS as readonly string[]).not.toContain('forget');
      expect(ALLOWED_SUBCOMMANDS as readonly string[]).not.toContain('prune');
      expect(ALLOWED_SUBCOMMANDS as readonly string[]).not.toContain('unlock');
    });

    /**
     * Argv fixtures for every method that creates a process.
     *
     * This map exists so the exhaustive assertion below cannot pass vacuously. Enumerating the
     * instance's methods alone proves nothing: a method called with no arguments may throw
     * before reaching the spawn seam, leaving the spy with an empty set that satisfies every
     * "all observed argv are allowed" assertion trivially. The map forces each spawning method
     * to be driven with real arguments, and the completeness check below turns a newly added
     * method into a red test rather than a silent coverage hole.
     */
    const SPAWNING_METHODS: Record<string, (s: ResticService) => Promise<unknown>> = {
      getBinaryStatus: (s) => s.getBinaryStatus(),
      initRepository: (s) => s.initRepository({ kind: 'local', path: 'C:/tmp/dest' }),
      verifyConnection: (s) => s.verifyConnection({ kind: 'local', path: 'C:/tmp/dest' }),
      // Story 49.2 added both of these. Adding a public method turns this block red until it
      // is listed here with real arguments — which is the mechanism, not an inconvenience.
      listSnapshots: (s) => s.listSnapshots({ kind: 'local', path: 'C:/tmp/dest' }),
      backup: async (s) =>
        s.backup({ fileListPath: 'C:/tmp/list.txt', excludePatterns: ['C:/tmp/x/**/*.db'], repository: await roundRepository() }),
      // Story 49.4: the two read-side methods (Task 2.3), plus the reconnect probe (AC9) —
      // all three ride the same single gateway, and all three join the exhaustive check here.
      restore: async (s) =>
        s.restore({
          snapshotId: 'deadbeef',
          subtree: '/C/Users/owner/.hammoc',
          targetDir: 'C:/Users/owner/.hammoc',
          includePaths: ['/backup.json'],
          repository: await roundRepository(),
        }),
      diff: (s) => s.diff('deadbeef', 'cafebabe'),
      // Story 49.6: the ONE method that story adds. `forget`/`prune`/`unlock` still have no
      // method — the flat-argv assertions below stay unchanged, which is AC6's regression pin.
      stats: (s) => s.stats(),
      reconnectRepository: (s) =>
        s.reconnectRepository({
          destination: { kind: 'local', path: 'C:/tmp/dest' },
          password: 'stored-password',
          machineId: 'machine-1',
        }),
    };

    /** Public methods that deliberately create no process. Listed so they are classified, not ignored. */
    const NON_SPAWNING_METHODS = ['invalidateResolvedPath', 'resolveResticPath'];

    /**
     * Internals: the enforcement gateway and its helpers.
     *
     * TypeScript's `private` is erased at runtime, so the prototype exposes these too. They are
     * named here rather than filtered by a pattern so that adding one is a visible, deliberate
     * line in a diff — the point of the guard is that no method joins this class without someone
     * deciding which bucket it belongs in.
     */
    const INTERNAL_METHODS = ['assertArgvAllowed', 'buildEnv', 'scrub', 'run', 'resolveConnectorDir', 'lookUpResticOnPath', 'runVerification'];

    /** Test-only seam, listed so it is classified rather than silently unclassified. */
    const TEST_SEAM_METHODS: string[] = [];

    it('every method on the class is classified', () => {
      const methods = Object.getOwnPropertyNames(ResticService.prototype).filter(
        (name) => name !== 'constructor',
      );
      const classified = new Set([
        ...Object.keys(SPAWNING_METHODS),
        ...NON_SPAWNING_METHODS,
        ...INTERNAL_METHODS,
        ...TEST_SEAM_METHODS,
      ]);
      const unclassified = methods.filter((name) => !classified.has(name));
      // A new method lands here as a failure until it is classified — which is the only way
      // "new methods are covered automatically" is actually true. Enumeration alone is not.
      expect(unclassified).toEqual([]);
    });

    it('every argv that reaches the process seam is whitelisted or the exact version probe', async () => {
      for (const drive of Object.values(SPAWNING_METHODS)) {
        await drive(service);
      }

      // Lower bound: a spy that saw nothing would satisfy every assertion below.
      expect(observed.length).toBeGreaterThan(0);

      for (const argv of observed) {
        const isVersionProbe =
          argv.length === VERSION_PROBE_ARGV.length &&
          argv.every((value, index) => value === VERSION_PROBE_ARGV[index]);
        const isWhitelisted = (ALLOWED_SUBCOMMANDS as readonly string[]).includes(argv[0] ?? '');
        expect(isVersionProbe || isWhitelisted).toBe(true);
      }

      const flat = observed.flat();
      expect(flat).not.toContain('forget');
      expect(flat).not.toContain('prune');
      expect(flat).not.toContain('unlock');
      expect(flat).not.toContain('key');
      expect(flat).not.toContain('rewrite');
    });

    it('never lets a global option take the lead position (49.2 argv invariant)', async () => {
      // 49.2 carries `--json` and `--no-lock`, which 49.1's wording ruled out entirely. The
      // property 49.1 was protecting is narrower than its wording: the whitelist judges argv[0],
      // so what must hold is that a flag never sits there. Asserted directly rather than left
      // implicit in the whitelist check, so the restatement has a test of its own.
      for (const drive of Object.values(SPAWNING_METHODS)) {
        await drive(service);
      }
      expect(observed.length).toBeGreaterThan(0);
      for (const argv of observed) {
        expect(argv[0]?.startsWith('-')).toBe(false);
      }
    });

    it('the only non-whitelisted argv observed is the version probe, and there is exactly one such form', async () => {
      for (const drive of Object.values(SPAWNING_METHODS)) {
        await drive(service);
      }

      const outsideWhitelist = observed.filter(
        (argv) => !(ALLOWED_SUBCOMMANDS as readonly string[]).includes(argv[0] ?? ''),
      );
      expect(outsideWhitelist.length).toBeGreaterThan(0); // the probe does run
      // Every one of them is byte-for-byte the probe. A second exception makes this red.
      const distinct = new Set(outsideWhitelist.map((argv) => JSON.stringify(argv)));
      expect([...distinct]).toEqual([JSON.stringify([...VERSION_PROBE_ARGV])]);
    });

    it('rejects a non-whitelisted subcommand without creating a process', async () => {
      // Reach the private gateway the way a future caller would — through the same enforcement
      // function every public method funnels into.
      const runPrivate = (service as unknown as {
        run: (argv: readonly string[]) => Promise<ResticProcessResult>;
      }).run.bind(service);

      await expect(runPrivate(['forget', '--keep-last', '1'])).rejects.toBeInstanceOf(
        ResticCommandRejectedError,
      );
      await expect(runPrivate(['prune'])).rejects.toBeInstanceOf(ResticCommandRejectedError);
      await expect(runPrivate(['unlock'])).rejects.toBeInstanceOf(ResticCommandRejectedError);
      expect(spawnSpy).not.toHaveBeenCalled();
    });

    it('refuses `version` with extra flags — the exception is array equality, not set membership', async () => {
      const runPrivate = (service as unknown as {
        run: (argv: readonly string[]) => Promise<ResticProcessResult>;
      }).run.bind(service);

      // If the exception had been implemented by adding 'version' to the whitelist, argv[0]
      // would match and these would sail through. That difference is the whole point.
      await expect(runPrivate(['version', '--json'])).rejects.toBeInstanceOf(ResticCommandRejectedError);
      await expect(runPrivate(['version', '--repo', 's3:evil/bucket'])).rejects.toBeInstanceOf(
        ResticCommandRejectedError,
      );
      expect(spawnSpy).not.toHaveBeenCalled();

      // …while the exact probe passes.
      await expect(runPrivate([...VERSION_PROBE_ARGV])).resolves.toBeTruthy();
      expect(observed).toEqual([['version']]);
    });

    it('never puts the repository, password or keys in argv', async () => {
      await backupSettingsService.setDestination(
        { kind: 's3', endpoint: 'endpoint.example', bucket: 'my-bucket', region: 'eu-central-1' },
        { s3AccessKeyId: 'AKIAEXAMPLEKEY', s3SecretAccessKey: 'super-secret-value' },
      );
      const password = await backupSettingsService.revealPassword();

      await service.listSnapshots();

      const flat = observed.flat().join(' ');
      expect(flat).not.toContain('my-bucket');
      expect(flat).not.toContain('AKIAEXAMPLEKEY');
      expect(flat).not.toContain('super-secret-value');
      expect(flat).not.toContain(password);
      expect(flat).not.toContain('-r');
      expect(observed).toEqual([['snapshots', '--no-lock', '--json']]);

      // They travel by environment instead.
      const env = spawnSpy.mock.calls[0]![2] as NodeJS.ProcessEnv;
      expect(env.RESTIC_REPOSITORY).toContain('my-bucket');
      expect(env.RESTIC_PASSWORD).toBe(password);
      expect(env.AWS_ACCESS_KEY_ID).toBe('AKIAEXAMPLEKEY');
      expect(env.AWS_SECRET_ACCESS_KEY).toBe('super-secret-value');
      expect(env.AWS_DEFAULT_REGION).toBe('eu-central-1');
    });

    it('inherits no RESTIC_*, AWS_* or RCLONE_* variable from the server environment', async () => {
      // restic ranks RESTIC_PASSWORD_FILE above RESTIC_PASSWORD. Inherited, it would silently
      // initialise the repository with a password other than the one Hammoc revealed.
      // RCLONE_* (Story BS-23): an owner's personal rclone config would blend into the remote
      // the wrapper defines for NAS destinations.
      const inherited = {
        RESTIC_PASSWORD_FILE: '/home/owner/.restic-pw',
        RESTIC_PASSWORD_COMMAND: 'pass show restic',
        RESTIC_REPOSITORY_FILE: '/home/owner/.restic-repo',
        AWS_SESSION_TOKEN: 'ambient-session-token',
        AWS_PROFILE: 'personal',
        RCLONE_CONFIG: '/home/owner/.config/rclone/rclone.conf',
        RCLONE_CONFIG_HAMMOCNAS_TYPE: 'drive',
      };
      Object.assign(process.env, inherited);
      try {
        await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
        await service.listSnapshots();
      } finally {
        for (const key of Object.keys(inherited)) delete process.env[key];
      }

      const env = spawnSpy.mock.calls[0]![2] as NodeJS.ProcessEnv;
      const namespaced = Object.keys(env).filter((key) => /^(RESTIC|AWS|RCLONE)_/i.test(key)).sort();
      // Only what the wrapper itself set.
      expect(namespaced).toEqual(['RESTIC_PASSWORD', 'RESTIC_REPOSITORY']);
      // The rest of the environment still reaches the child (PATH, SystemRoot, TEMP…).
      expect(Object.keys(env).length).toBeGreaterThan(namespaced.length);
    });

    describe('NAS destinations ride the rclone backend (Story BS-23)', () => {
      const NAS = {
        kind: 'nas',
        protocol: 'sftp',
        address: 'nas.local',
        port: 2222,
        user: 'backup',
        path: '/volume1/hammoc',
      } as const;

      it('defines the remote by env, puts the managed connector first on PATH, and keeps argv flat', async () => {
        const managed = getManagedRclonePath();
        await fs.mkdir(path.dirname(managed), { recursive: true });
        await fs.writeFile(managed, 'stub');
        await backupSettingsService.setDestination(NAS, { nasPassword: 'nas pass!1' });

        await service.listSnapshots();

        expect(observed).toEqual([['snapshots', '--no-lock', '--json']]);
        const env = spawnSpy.mock.calls[0]![2] as NodeJS.ProcessEnv;
        expect(env.RESTIC_REPOSITORY).toBe('rclone:hammocnas:/volume1/hammoc/hammoc/' + (await backupSettingsService.getMachineId()));
        expect(env.RCLONE_CONFIG_HAMMOCNAS_TYPE).toBe('sftp');
        expect(env.RCLONE_CONFIG_HAMMOCNAS_HOST).toBe('nas.local');
        expect(env.RCLONE_CONFIG_HAMMOCNAS_PORT).toBe('2222');
        expect(env.RCLONE_CONFIG_HAMMOCNAS_USER).toBe('backup');
        // rclone wants the obscured form — never the plaintext.
        expect(env.RCLONE_CONFIG_HAMMOCNAS_PASS).toBeTruthy();
        expect(env.RCLONE_CONFIG_HAMMOCNAS_PASS).not.toBe('nas pass!1');
        // The owner's personal rclone config is shut out.
        expect(env.RCLONE_CONFIG).toBe(process.platform === 'win32' ? 'NUL' : '/dev/null');
        const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path')!;
        expect(env[pathKey]!.split(path.delimiter)[0]).toBe(path.dirname(managed));
        // Nothing NAS-related in argv — no `-o rclone.program=…` (measured to break on Windows).
        expect(observed.flat().join(' ')).not.toMatch(/rclone|nas\.local|backup/);
        // Host-key pin: no confirmed key → a known_hosts file that is EMPTY (every server
        // refused), never an absent option (which rclone reads as "accept any key").
        expect(await fs.readFile(env.RCLONE_CONFIG_HAMMOCNAS_KNOWN_HOSTS_FILE!, 'utf-8')).toBe('');
        expect(env.RCLONE_CONFIG_HAMMOCNAS_HOST_KEY_ALGORITHMS).toBeUndefined();
      });

      it('pins a confirmed SFTP host key: its known_hosts line and its algorithm only', async () => {
        const key = Buffer.concat([
          Buffer.from([0, 0, 0, 11]),
          Buffer.from('ssh-ed25519'),
          Buffer.from([0, 0, 0, 32]),
          Buffer.alloc(32, 7),
        ]).toString('base64');
        await backupSettingsService.setDestination(
          { ...NAS, hostKey: { algorithm: 'ssh-ed25519', key, fingerprint: 'SHA256:x' } },
          { nasPassword: 'nas pass!1' },
        );

        await service.listSnapshots();

        const env = spawnSpy.mock.calls[0]![2] as NodeJS.ProcessEnv;
        expect(await fs.readFile(env.RCLONE_CONFIG_HAMMOCNAS_KNOWN_HOSTS_FILE!, 'utf-8')).toBe(`[nas.local]:2222 ssh-ed25519 ${key}\n`);
        expect(env.RCLONE_CONFIG_HAMMOCNAS_HOST_KEY_ALGORITHMS).toBe('ssh-ed25519');
      });

      it('scrubs both the plaintext and the obscured NAS password from output', async () => {
        await backupSettingsService.setDestination(NAS, { nasPassword: 'nas pass!1' });
        spawnSpy.mockImplementation(async (_b: string, _a: readonly string[], env: NodeJS.ProcessEnv) => ({
          code: 1,
          stdout: '',
          stderr: `rclone: CRITICAL: pass=${env.RCLONE_CONFIG_HAMMOCNAS_PASS} plain=nas pass!1\nFatal: x`,
        }));
        const listed = await service.listSnapshots();
        expect(listed.ok).toBe(false);
        expect(listed.raw.stderr).not.toContain('nas pass!1');
        expect(listed.raw.stderr).toMatch(/pass=\[redacted\] plain=\[redacted\]/);
      });

      it('verification names the missing connector as the one blocking axis, without a round-trip', async () => {
        await backupSettingsService.setDestination(NAS, { nasPassword: 'nas pass!1' });
        spawnSpy.mockClear();
        const verify = await service.verifyConnection();
        expect(verify).toEqual({ ok: false, reason: 'connector-missing' });
        // The version probe is the only process — no snapshots/init leg was attempted.
        expect(observed.filter((argv) => argv[0] !== 'version')).toEqual([]);
        expect((await service.getBinaryStatus()).connectorInstalled).toBe(false);
      });
    });

    describe('Google Drive destinations ride the rclone drive backend (Story BS-50)', () => {
      const GDRIVE = { kind: 'gdrive', folderId: 'folder_ID-1', folderName: 'Hammoc Backup', account: 'me@example.com' } as const;
      const TOKEN = { accessToken: 'ya29.fresh-access', refreshToken: '1//refresh-secret', expiresAt: Date.UTC(2030, 0, 1) };

      beforeEach(() => {
        process.env.HAMMOC_GOOGLE_CLIENT_ID = 'client-id.apps.googleusercontent.com';
        process.env.HAMMOC_GOOGLE_CLIENT_SECRET = 'client-secret';
      });
      afterEach(() => {
        delete process.env.HAMMOC_GOOGLE_CLIENT_ID;
        delete process.env.HAMMOC_GOOGLE_CLIENT_SECRET;
      });

      it('defines the remote by env with a freshly refreshed token, and the version probe never refreshes', async () => {
        const refresh = vi.spyOn(googleDriveAuthService, 'rcloneToken').mockResolvedValue(TOKEN);
        await backupSettingsService.setDestination(GDRIVE, { gdriveRefreshToken: TOKEN.refreshToken });

        await service.getBinaryStatus();
        expect(refresh).not.toHaveBeenCalled();

        await service.listSnapshots();
        expect(refresh).toHaveBeenCalledWith(TOKEN.refreshToken);
        const env = spawnSpy.mock.calls.find((call) => (call[1] as string[])[0] === 'snapshots')![2] as NodeJS.ProcessEnv;
        expect(env.RESTIC_REPOSITORY).toBe('rclone:hammocgdrive:hammoc/' + (await backupSettingsService.getMachineId()));
        expect(env.RCLONE_CONFIG_HAMMOCGDRIVE_TYPE).toBe('drive');
        expect(env.RCLONE_CONFIG_HAMMOCGDRIVE_SCOPE).toBe('drive.file');
        expect(env.RCLONE_CONFIG_HAMMOCGDRIVE_ROOT_FOLDER_ID).toBe('folder_ID-1');
        expect(env.RCLONE_CONFIG_HAMMOCGDRIVE_CLIENT_ID).toBe('client-id.apps.googleusercontent.com');
        expect(JSON.parse(env.RCLONE_CONFIG_HAMMOCGDRIVE_TOKEN!)).toEqual({
          access_token: TOKEN.accessToken,
          token_type: 'Bearer',
          refresh_token: TOKEN.refreshToken,
          expiry: '2030-01-01T00:00:00.000Z',
        });
        expect(env.RCLONE_CONFIG).toBe(process.platform === 'win32' ? 'NUL' : '/dev/null');
        expect(observed.flat().join(' ')).not.toMatch(/rclone|folder_ID|ya29/);
      });

      it('scrubs both tokens from output', async () => {
        vi.spyOn(googleDriveAuthService, 'rcloneToken').mockResolvedValue(TOKEN);
        await backupSettingsService.setDestination(GDRIVE, { gdriveRefreshToken: TOKEN.refreshToken });
        spawnSpy.mockImplementation(async (_b: string, argv: readonly string[]) =>
          argv[0] === 'version' ? okResult : { code: 1, stdout: '', stderr: `token ${TOKEN.accessToken} ${TOKEN.refreshToken}\nFatal: x` },
        );
        const listed = await service.listSnapshots();
        expect(listed.raw.stderr).not.toContain('ya29');
        expect(listed.raw.stderr).not.toContain('refresh-secret');
      });

      it('a refused sign-in ends as gdrive-signed-out before any restic process starts', async () => {
        vi.spyOn(googleDriveAuthService, 'rcloneToken').mockRejectedValue(new GdriveAuthError('signed-out', 'Google refused the stored sign-in (invalid_grant)'));
        await backupSettingsService.setDestination(GDRIVE, { gdriveRefreshToken: TOKEN.refreshToken });
        spawnSpy.mockClear();
        observed.length = 0;
        const listed = await service.listSnapshots();
        expect(listed.ok).toBe(false);
        expect(listed.ok ? undefined : listed.reason).toBe('gdrive-signed-out');
        expect(observed.filter((argv) => argv[0] !== 'version')).toEqual([]);
      });

      it('an unreachable Google token server is a network failure', async () => {
        vi.spyOn(googleDriveAuthService, 'rcloneToken').mockRejectedValue(new GdriveAuthError('network', 'fetch failed'));
        await backupSettingsService.setDestination(GDRIVE, { gdriveRefreshToken: TOKEN.refreshToken });
        const listed = await service.listSnapshots();
        expect(listed.ok ? undefined : listed.reason).toBe('network');
      });
    });
  });

  describe('binary status and version gate (AC1)', () => {
    it('reports the raw version string and passes a supported version', async () => {
      const status = await service.getBinaryStatus();
      expect(status.installed).toBe(true);
      expect(status.resolvedPath).toBe(FAKE_BINARY);
      expect(status.version).toBe('restic 0.19.1 compiled with go1.26.4 on windows/amd64');
      expect(status.versionSupported).toBe(true);
      expect(status.minVersion).toBe(MIN_RESTIC_VERSION);
    });

    it('blocks a version below the floor', async () => {
      spawnSpy.mockResolvedValue({ code: 0, stdout: 'restic 0.12.1 compiled with go1.16 on linux/amd64', stderr: '' });
      const status = await service.getBinaryStatus();
      expect(status.versionSupported).toBe(false);
    });

    it('reports not-installed (never throws) when the manual path does not exist', async () => {
      await backupSettingsService.setManualResticPath(path.join(tmpHome, 'no-such-restic'));
      const status = await service.getBinaryStatus();
      expect(status.installed).toBe(false);
      expect(status.setupCommands.install).toBeTruthy();
      expect(spawnSpy).not.toHaveBeenCalled();
    });

    it('parses and compares versions', () => {
      expect(parseResticVersion('restic 0.19.1 compiled with go1.26.4 on windows/amd64')).toBe('0.19.1');
      expect(parseResticVersion('not a version')).toBeNull();
      expect(versionAtLeast('0.14.0', '0.14.0')).toBe(true);
      expect(versionAtLeast('0.19.1', '0.14.0')).toBe(true);
      expect(versionAtLeast('0.13.9', '0.14.0')).toBe(false);
    });
  });

  describe('PATH resolution miss TTL', () => {
    it('trusts a miss for the cooldown, then looks again', async () => {
      // No manual path — this exercises the PATH branch.
      await backupSettingsService.setManualResticPath(null);
      const resolver = await import('../../utils/serverPathResolver.js');
      const resolveSpy = vi
        .spyOn(resolver, 'resolveCommandOnServerPathAsync')
        .mockResolvedValue({ resolved: null });

      const fresh = new ResticService({ spawnRestic: spawnSpy as never });
      expect(await fresh.resolveResticPath()).toBeNull();
      expect(resolveSpy).toHaveBeenCalledTimes(1);

      // Inside the cooldown the cached miss answers without a second lookup.
      expect(await fresh.resolveResticPath()).toBeNull();
      expect(resolveSpy).toHaveBeenCalledTimes(1);

      // Past it, restic may have been installed since boot — look again.
      vi.setSystemTime(Date.now() + 20_000);
      resolveSpy.mockResolvedValue({ resolved: FAKE_BINARY });
      expect(await fresh.resolveResticPath()).toBe(FAKE_BINARY);
      expect(resolveSpy).toHaveBeenCalledTimes(2);
      vi.useRealTimers();
    });

    // RU-13.4 v2 #22: the PATH leg runs on every backup entry point of a server without restic.
    it('looks restic up without blocking the event loop, one lookup for concurrent callers', async () => {
      await backupSettingsService.setManualResticPath(null);
      const resolver = await import('../../utils/serverPathResolver.js');
      const syncSpy = vi.spyOn(resolver, 'resolveCommandOnServerPath');
      let answer!: (value: { resolved: string | null }) => void;
      const asyncSpy = vi
        .spyOn(resolver, 'resolveCommandOnServerPathAsync')
        .mockImplementation(() => new Promise((resolve) => (answer = resolve)));

      const fresh = new ResticService({ spawnRestic: spawnSpy as never });
      const first = fresh.resolveResticPath();
      const second = fresh.getBinaryStatus();
      // While the lookup is pending, other work on the loop still runs.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await vi.waitFor(() => expect(asyncSpy).toHaveBeenCalledTimes(1));
      answer({ resolved: FAKE_BINARY });

      expect(await first).toBe(FAKE_BINARY);
      await second;
      expect(asyncSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy).not.toHaveBeenCalled();
    });

    it('a lookup started before invalidation does not write the cache', async () => {
      await backupSettingsService.setManualResticPath(null);
      const resolver = await import('../../utils/serverPathResolver.js');
      const answers: Array<(value: { resolved: string | null }) => void> = [];
      const asyncSpy = vi
        .spyOn(resolver, 'resolveCommandOnServerPathAsync')
        .mockImplementation(() => new Promise((resolve) => answers.push(resolve)));

      const fresh = new ResticService({ spawnRestic: spawnSpy as never });
      const stale = fresh.resolveResticPath();
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      fresh.invalidateResolvedPath(); // rescan: restic was just put on PATH
      const current = fresh.resolveResticPath();
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[1]({ resolved: FAKE_BINARY });
      expect(await current).toBe(FAKE_BINARY);
      answers[0]({ resolved: null }); // the older lookup lands late
      expect(await stale).toBeNull();

      expect(await fresh.resolveResticPath()).toBe(FAKE_BINARY);
      expect(asyncSpy).toHaveBeenCalledTimes(2);
    });

    it('invalidateResolvedPath forces an immediate re-resolve', async () => {
      await backupSettingsService.setManualResticPath(null);
      const resolver = await import('../../utils/serverPathResolver.js');
      const resolveSpy = vi
        .spyOn(resolver, 'resolveCommandOnServerPathAsync')
        .mockResolvedValue({ resolved: null });

      const fresh = new ResticService({ spawnRestic: spawnSpy as never });
      await fresh.resolveResticPath();
      fresh.invalidateResolvedPath();
      await fresh.resolveResticPath();
      expect(resolveSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('managed binary priority (managed install)', () => {
    it('~/.hammoc/bin outranks PATH, and the manual path outranks both', async () => {
      await backupSettingsService.setManualResticPath(null);
      const managed = getManagedResticPath();
      await fs.mkdir(path.dirname(managed), { recursive: true });
      await fs.writeFile(managed, 'stub');

      const resolver = await import('../../utils/serverPathResolver.js');
      const resolveSpy = vi
        .spyOn(resolver, 'resolveCommandOnServerPathAsync')
        .mockResolvedValue({ resolved: FAKE_BINARY });

      const fresh = new ResticService({ spawnRestic: spawnSpy as never });
      // The managed binary answers before PATH is even consulted.
      expect(await fresh.resolveResticPath()).toBe(managed);
      expect(resolveSpy).not.toHaveBeenCalled();

      // An explicit owner-typed path is the strongest intent — it wins over the managed file.
      await backupSettingsService.setManualResticPath(FAKE_BINARY);
      expect(await fresh.resolveResticPath()).toBe(FAKE_BINARY);
    });

    it('a managed file that appears mid-process is picked up without invalidation', async () => {
      await backupSettingsService.setManualResticPath(null);
      const resolver = await import('../../utils/serverPathResolver.js');
      vi.spyOn(resolver, 'resolveCommandOnServerPathAsync').mockResolvedValue({ resolved: null });

      const fresh = new ResticService({ spawnRestic: spawnSpy as never });
      expect(await fresh.resolveResticPath()).toBeNull();

      // The install button just wrote the file — the very next resolution must see it, even
      // though the PATH miss is still inside its cooldown window.
      const managed = getManagedResticPath();
      await fs.mkdir(path.dirname(managed), { recursive: true });
      await fs.writeFile(managed, 'stub');
      expect(await fresh.resolveResticPath()).toBe(managed);
    });
  });

  describe('failure classification (AC6)', () => {
    // Fixtures captured from real restic 0.19.1 runs — see
    // docs/spike-49.1-restic-append-only-lock.md §3.
    it('maps observed failures to their reason', () => {
      expect(
        classifyResticFailure(12, 'Fatal: wrong password or no key found'),
      ).toBe('credentials-rejected');
      expect(
        classifyResticFailure(
          1,
          'Fatal: unable to open repository at s3:s3.amazonaws.com/b: s3.getCredentials: no credentials found.',
        ),
      ).toBe('credentials-rejected');
      expect(classifyResticFailure(11, 'unable to create lock in backend: repository is already locked')).toBe(
        'repo-locked',
      );
      expect(classifyResticFailure(1, 'Fatal: ... NoSuchBucket: The specified bucket does not exist')).toBe(
        'bucket-missing',
      );
      expect(classifyResticFailure(1, 'dial tcp: lookup nope.example: no such host')).toBe('network');
      expect(classifyResticFailure(1, 'open /mnt/backup/config: permission denied')).toBe('permission-denied');
    });

    it('reads the connector line through restic\'s uniform rclone fatal (Story BS-23, rclone 1.75.1 fixtures)', () => {
      const tail = '\nFatal: unable to open repository at rclone:hammocnas:x: error talking HTTP to rclone: exit status 1';
      expect(
        classifyResticFailure(1, 'rclone: 2026/10/01 CRITICAL: Failed to create file system for "hammocnas:x": NewFs: failed to make FTP connection to "127.0.0.1:2121": 530 "Incorrect password, not logged in"' + tail),
      ).toBe('credentials-rejected');
      expect(
        classifyResticFailure(1, 'rclone: 2026/10/01 CRITICAL: Failed to create file system for "hammocnas:x": NewFs: couldn\'t connect SSH: ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password], no supported methods remain' + tail),
      ).toBe('credentials-rejected');
      expect(
        classifyResticFailure(1, 'rclone: 2026/10/01 CRITICAL: Failed to create file system for "hammocnas:x": read metadata failed: 401 Unauthorized: 401 Unauthorized' + tail),
      ).toBe('credentials-rejected');
      expect(
        classifyResticFailure(1, 'rclone: 2026/10/01 CRITICAL: Failed to create file system for "hammocnas:x": NewFs: failed to make FTP connection to "127.0.0.1:2199": dial tcp 127.0.0.1:2199: connectex: No connection could be made because the target machine actively refused it.' + tail),
      ).toBe('network');
      expect(
        classifyResticFailure(1, '{"message_type":"exit_error","code":1,"message":"Fatal: unable to open repository at rclone:hammocnas:x: cmd.Start: exec: \\"rclone\\": executable file not found in %PATH%"}'),
      ).toBe('connector-missing');
      // Host-key pin (captured from rclone 1.75.1 against `rclone serve sftp` with a swapped
      // key, and with no confirmed key): an identity verdict, never "network".
      expect(
        classifyResticFailure(1, 'rclone: 2026/10/02 CRITICAL: Failed to create file system for "hammocnas:hammoc/m": NewFs: couldn\'t connect SSH: ssh: handshake failed: knownhosts: key mismatch' + tail),
      ).toBe('host-key-mismatch');
      expect(
        classifyResticFailure(1, 'rclone: 2026/10/02 CRITICAL: Failed to create file system for "hammocnas:hammoc/m": NewFs: couldn\'t connect SSH: ssh: handshake failed: knownhosts: key is unknown' + tail),
      ).toBe('host-key-mismatch');
    });

    it('names an absent repository instead of "unknown" (RU-13.4 v2 #23)', () => {
      // Measured: the renamed repository folder of G-1.O3 O-03-12 2 (restic 0.19.1, exit 10).
      expect(
        classifyResticFailure(
          10,
          'Fatal: repository does not exist: unable to open config file: stat /tmp/n21-dest/hammoc/m/config: no such file or directory',
        ),
      ).toBe('repository-missing');
      expect(classifyResticFailure(10, '')).toBe('repository-missing');
      // restic before 0.17 exits 1 for the same absence.
      expect(
        classifyResticFailure(1, 'Fatal: unable to open config file: Stat: stat /mnt/backup/config: no such file or directory'),
      ).toBe('repository-missing');
      // The bucket's own absence also says "does not exist" — still its own reason.
      expect(classifyResticFailure(10, 'Fatal: ... NoSuchBucket: The specified bucket does not exist')).toBe(
        'bucket-missing',
      );
      // An unreachable endpoint fails the same config read — that is the network, not an absence.
      expect(
        classifyResticFailure(1, 'Fatal: unable to open config file: Stat: Get "https://s3.example/b/config": dial tcp: lookup s3.example: no such host'),
      ).toBe('network');
    });

    it('does not read a failed config read as an absent repository (RU-13.4 v2 new-B)', () => {
      // restic 0.17+ prints the bare prefix (exit 1) for a config read that failed for any
      // reason but absence — here a store still erroring when its retries ran out.
      expect(
        classifyResticFailure(1, 'Fatal: unable to open config file: Stat: Head "https://s3.example/b/config": 503 Service Unavailable'),
      ).toBe('unknown');
      expect(classifyResticFailure(1, 'Fatal: unable to open config file: We encountered an internal error. Please try again.')).toBe(
        'unknown',
      );
      // Before 0.17 the absence itself arrives as the bare prefix with a "not found" cause.
      expect(classifyResticFailure(1, 'Fatal: unable to open config file: Stat: The specified key does not exist.')).toBe(
        'repository-missing',
      );
      expect(classifyResticFailure(1, 'Fatal: unable to open config file: <config/> does not exist')).toBe('repository-missing');
      expect(
        classifyResticFailure(1, 'Fatal: unable to open config file: GetFileAttributesEx E:\\hammoc\\m\\config: The system cannot find the path specified.'),
      ).toBe('repository-missing');
    });

    it('falls to unknown rather than forcing a guess', () => {
      expect(classifyResticFailure(1, 'Fatal: something nobody has seen before')).toBe('unknown');
      expect(classifyResticFailure(null, '')).toBe('unknown');
    });

    it('summarizeStderr keeps the Fatal line and truncates', () => {
      expect(summarizeStderr('noise\nFatal: wrong password or no key found\nmore')).toBe(
        'Fatal: wrong password or no key found',
      );
      expect(summarizeStderr('')).toBeUndefined();
      expect(summarizeStderr(`Fatal: ${'x'.repeat(500)}`)!.length).toBeLessThanOrEqual(301);
    });

    it('summarizeStderr prefers the connector line — restic\'s rclone fatal is the same for every cause', () => {
      expect(
        summarizeStderr(
          'rclone: 2026/10/01 14:50:55 CRITICAL: Failed to create file system for "hammocnas:x": 530 "Incorrect password, not logged in"\nFatal: unable to open repository at rclone:hammocnas:x: error talking HTTP to rclone: exit status 1',
        ),
      ).toBe('Failed to create file system for "hammocnas:x": 530 "Incorrect password, not logged in"');
    });

    // RU-13.4 v2 #26: a `--json` run writes its failures as JSON lines on stderr.
    describe('summarizeStderr reads restic --json failure lines', () => {
      const EXIT_ERROR =
        '{"message_type":"exit_error","code":10,"message":"Fatal: repository does not exist: unable to open config file: stat /tmp/bk-dest/hammoc/m1/config: no such file or directory"}';
      const FILE_ERROR =
        '{"message_type":"error","error":{"message":"open C:\\\\home\\\\locked.json: Access is denied."},"during":"archival","item":"C:\\\\home\\\\locked.json"}';

      it('takes an exit_error line\'s message, never the raw JSON', () => {
        expect(summarizeStderr(EXIT_ERROR)).toBe(
          'Fatal: repository does not exist: unable to open config file: stat /tmp/bk-dest/hammoc/m1/config: no such file or directory',
        );
      });

      it('lets the fatal cause win over a file that could not be read before it', () => {
        expect(summarizeStderr(`${FILE_ERROR}\n${FILE_ERROR}\n${EXIT_ERROR}`)).toMatch(/^Fatal: repository does not exist/);
      });

      it('shows only the message text of a lone per-item error line', () => {
        expect(summarizeStderr(FILE_ERROR)).toBe('open C:\\home\\locked.json: Access is denied.');
      });

      it('keeps the connector line first and leaves broken JSON as it is', () => {
        expect(
          summarizeStderr(`rclone: 2026/10/01 14:50:55 CRITICAL: 530 not logged in\n${EXIT_ERROR}`),
        ).toBe('530 not logged in');
        expect(summarizeStderr('{not json at all')).toBe('{not json at all');
        expect(summarizeStderr('{"message_type":"status","percent_done":0.5}')).toBe('{"message_type":"status","percent_done":0.5}');
      });
    });

    // RU-13.4 v2 #28: a call cut off at the cap still names a missing bucket.
    describe('resticFailureReason', () => {
      const BUCKET_RETRY =
        'Load(<config/0000000000>, 0, 0) returned error, retrying after 1.2s: The specified bucket does not exist.';
      const CONFIG_404_RETRY =
        'Load(<config/0000000000>, 0, 0) returned error, retrying after 1s: unable to open config file: Stat: 404 Not Found';

      it('reads a missing bucket out of the retry chatter of a capped call', () => {
        expect(resticFailureReason({ code: null, stdout: '', stderr: BUCKET_RETRY, timedOut: true })).toBe('bucket-missing');
      });

      it('reads nothing else out of a capped call — repository absence included', () => {
        expect(resticFailureReason({ code: null, stdout: '', stderr: CONFIG_404_RETRY, timedOut: true })).toBe('network');
        expect(resticFailureReason({ code: 10, stdout: '', stderr: 'Fatal: repository does not exist', timedOut: true })).toBe('network');
        expect(resticFailureReason({ code: null, stdout: '', stderr: 'noise', timedOut: true })).toBe('network');
      });

      it('classifies a call that ended on its own as before', () => {
        expect(resticFailureReason({ code: 10, stdout: '', stderr: 'Fatal: repository does not exist' })).toBe('repository-missing');
      });
    });
  });

  describe('connection round-trip (AC6)', () => {
    const destination = { kind: 'local' as const, path: 'C:/tmp/dest' };

    /**
     * Default seam for this block: the version probe answers as the binary, and `snapshots`
     * answers with an empty-but-valid JSON array. 49.2 replaced `check` with a lock-free
     * listing as the first leg (AC8) — a `check` cut off at the cap leaves an exclusive lock
     * that nothing can remove on an append-only destination.
     */
    const respondTo = (
      bySubcommand: Record<
        string,
        ResticProcessResult | ((signal?: AbortSignal) => Promise<ResticProcessResult>)
      >,
    ) =>
      spawnSpy.mockImplementation(
        async (
          _bin: string,
          argv: readonly string[],
          _env: NodeJS.ProcessEnv,
          signal?: AbortSignal,
        ) => {
          observed.push([...argv]);
          if (argv[0] === 'version') return okResult;
          const answer = bySubcommand[argv[0] ?? ''];
          if (typeof answer === 'function') return answer(signal);
          return answer ?? { code: 0, stdout: '[]', stderr: '' };
        },
      );

    beforeEach(() => {
      respondTo({ snapshots: { code: 0, stdout: '[]', stderr: '' } });
    });

    it('lists first, and only inits when the repository is absent', async () => {
      respondTo({
        snapshots: {
          code: 10,
          stdout: '',
          stderr: 'Fatal: repository does not exist: unable to open config file',
        },
        init: { code: 0, stdout: '', stderr: '' },
      });

      const result = await service.verifyConnection(destination);
      expect(result.ok).toBe(true);
      // The listing precedes init — aiming a creation command at an existing repository would
      // be the wrong intent even where restic happens to refuse it.
      const subcommands = observed.map((argv) => argv[0]).filter((c) => c !== 'version');
      expect(subcommands).toEqual(['snapshots', 'init']);
      // And it never takes a lock, which is the entire point of the switch.
      expect(observed.find((argv) => argv[0] === 'snapshots')).toEqual([
        'snapshots',
        '--no-lock',
        '--json',
      ]);
    });

    // RU-13.5 v2 verify11 #18: while the round-trip is out, the settings service knows a
    // judgment is under way — the scheduler must not read the cleared stamp as a failure.
    it('runs the whole round-trip as a judgment in progress', async () => {
      const seen: number[] = [];
      respondTo({
        snapshots: async () => {
          seen.push(backupSettingsService.verificationActivity().inFlight);
          return { code: 12, stdout: '', stderr: 'Fatal: wrong password or no key found' };
        },
      });
      const before = backupSettingsService.verificationActivity();
      await service.verifyConnection(destination);
      expect(seen).toEqual([before.inFlight + 1]);
      const after = backupSettingsService.verificationActivity();
      expect(after.inFlight).toBe(before.inFlight);
      expect(after.transitions).toBe(before.transitions + 2);
    });

    it('does not init when the listing succeeds, and never runs check', async () => {
      const result = await service.verifyConnection(destination);
      expect(result.ok).toBe(true);
      expect(observed.map((argv) => argv[0])).not.toContain('init');
      expect(observed.map((argv) => argv[0])).not.toContain('check');
    });

    it('does not init over a repository whose config read fails for another cause (RU-13.4 v2 new-B)', async () => {
      respondTo({
        snapshots: {
          code: 1,
          stdout: '',
          stderr: 'Fatal: unable to open config file: Stat: Head "https://s3.example/b/config": 503 Service Unavailable',
        },
        init: { code: 0, stdout: '', stderr: '' },
      });

      const result = await service.verifyConnection(destination);

      expect(result).toMatchObject({ ok: false, reason: 'unknown' });
      expect(observed.map((argv) => argv[0])).not.toContain('init');
    });

    it('reports a classified reason and a scrubbed message on failure', async () => {
      respondTo({
        snapshots: { code: 12, stdout: '', stderr: 'Fatal: wrong password or no key found' },
      });

      const result = await service.verifyConnection(destination);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('credentials-rejected');
      expect(result.errorMessage).toBe('Fatal: wrong password or no key found');
    });

    /** A spawn stand-in for a restic stuck in backend retries: it settles only when killed. */
    const hangUntilKilled = (signal: AbortSignal | undefined, stderr: string) =>
      new Promise<ResticProcessResult>((resolve) => {
        signal?.addEventListener('abort', () => resolve({ code: null, stdout: '', stderr }));
      });

    it('kills a listing that never answers and reports network — without firing init', async () => {
      const signals: (AbortSignal | undefined)[] = [];
      respondTo({
        snapshots: (signal) => {
          signals.push(signal);
          // Retry chatter mentions the config file — read naively as "repository absent", it
          // would aim init at a destination that never answered.
          return hangUntilKilled(
            signal,
            'Load(<config/0000000000>, 0, 0) returned error, retrying after 1s: unable to open config file: dial tcp: connection refused',
          );
        },
      });
      const capped = new ResticService({ spawnRestic: spawnSpy as never, verifyLegTimeoutMs: 20 });
      await backupSettingsService.markVerified(); // a stale success the timeout must revoke

      const result = await capped.verifyConnection(destination);

      expect(result.ok).toBe(false);
      expect(result.reason).toBe('network');
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true); // the process was told to die, not abandoned
      expect(observed.map((argv) => argv[0])).not.toContain('init');
      expect((await backupSettingsService.getSummary()).lastVerifiedAt ?? null).toBeNull();
    });

    describe('a missing bucket restic retries until the cap (RU-13.4 v2 #28)', () => {
      const BUCKET_RETRY =
        'Load(<config/0000000000>, 0, 0) returned error, retrying after 1.2s: The specified bucket does not exist.';

      it('the connection check names it — without init, and revoking the stamp', async () => {
        respondTo({ snapshots: (signal) => hangUntilKilled(signal, BUCKET_RETRY) });
        const capped = new ResticService({ spawnRestic: spawnSpy as never, verifyLegTimeoutMs: 20 });
        await backupSettingsService.markVerified();

        const result = await capped.verifyConnection(destination);

        expect(result).toMatchObject({ ok: false, reason: 'bucket-missing' });
        expect(observed.map((argv) => argv[0])).not.toContain('init');
        expect((await backupSettingsService.getSummary()).lastVerifiedAt ?? null).toBeNull();
      });

      it('the listing and the capacity read name it too', async () => {
        respondTo({
          snapshots: (signal) => hangUntilKilled(signal, BUCKET_RETRY),
          stats: (signal) => hangUntilKilled(signal, BUCKET_RETRY),
        });
        const capped = new ResticService({ spawnRestic: spawnSpy as never, verifyLegTimeoutMs: 20 });
        await backupSettingsService.setDestination(destination);

        expect(await capped.listSnapshots(destination)).toMatchObject({ ok: false, reason: 'bucket-missing' });
        expect(await capped.stats({ timeoutMs: 20 })).toMatchObject({ ok: false, reason: 'bucket-missing' });
      });

      it('a capped absent-repository chatter stays network and never inits', async () => {
        respondTo({
          snapshots: (signal) =>
            hangUntilKilled(
              signal,
              'Load(<config/0000000000>, 0, 0) returned error, retrying after 1s: unable to open config file: Stat: 404 Not Found',
            ),
          init: { code: 0, stdout: '', stderr: '' },
        });
        const capped = new ResticService({ spawnRestic: spawnSpy as never, verifyLegTimeoutMs: 20 });

        expect(await capped.verifyConnection(destination)).toMatchObject({ ok: false, reason: 'network' });
        expect(observed.map((argv) => argv[0])).not.toContain('init');
      });
    });

    it('caps the init leg the same way', async () => {
      respondTo({
        snapshots: {
          code: 10,
          stdout: '',
          stderr: 'Fatal: repository does not exist: unable to open config file',
        },
        init: (signal) => hangUntilKilled(signal, ''),
      });
      const capped = new ResticService({ spawnRestic: spawnSpy as never, verifyLegTimeoutMs: 20 });

      const result = await capped.verifyConnection(destination);

      expect(result).toMatchObject({ ok: false, reason: 'network' });
      expect(observed.map((argv) => argv[0]).filter((c) => c !== 'version')).toEqual([
        'snapshots',
        'init',
      ]);
    });

    it('never caps backup — it is long-running by nature (49.1 REL-001 stands)', async () => {
      // A wrapper-wide cap would kill a first backup mid-run. 49.1 asserted this and 49.2 must
      // not weaken it, so the assertion is made on the ACTUAL long-running call, not a proxy.
      await service.backup({ fileListPath: 'C:/tmp/list.txt', excludePatterns: [], repository: await roundRepository() });
      const backupCalls = spawnSpy.mock.calls.filter((call) => (call[1] as string[])[0] === 'backup');
      expect(backupCalls).toHaveLength(1);
      for (const call of backupCalls) expect(call[3]).toBeUndefined();
    });

    it('caps the version probe — a binary that never answers cannot wedge the status (RU-13.4 v2 #15)', async () => {
      spawnSpy.mockImplementation(
        async (_bin: string, argv: readonly string[], _env: NodeJS.ProcessEnv, signal?: AbortSignal) => {
          observed.push([...argv]);
          return hangUntilKilled(signal, 'partial chatter restic 0.19.1');
        },
      );
      const capped = new ResticService({ spawnRestic: spawnSpy as never, verifyLegTimeoutMs: 20 });

      const status = await Promise.race([
        capped.getBinaryStatus(),
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 2_000)),
      ]);

      expect(status).not.toBe('hung');
      // Installed (the file is there), but no version was read — readiness stays closed.
      expect(status).toMatchObject({ installed: true });
      expect((status as { versionSupported?: boolean }).versionSupported).toBeUndefined();
      expect((status as { version?: string }).version).toBeUndefined();
    });

    it('does cap the lock-free listing — cutting it short leaves nothing behind', async () => {
      // The converse of the rule above. This call holds no lock, so bounding it costs nothing
      // and stops an unreachable destination from wedging a caller for minutes.
      await service.listSnapshots(destination);
      const listCall = spawnSpy.mock.calls.find((call) => (call[1] as string[])[0] === 'snapshots');
      expect(listCall?.[3]).toBeDefined();
    });

    it('keeps that cap even when a caller passes { timeoutMs: undefined } (QA REL-001)', async () => {
      // The runner did exactly this and silently disabled the cap: a plain spread let the
      // undefined-valued key overwrite the default. The merge now honours defined values only.
      await service.listSnapshots(destination, { timeoutMs: undefined });
      const listCall = spawnSpy.mock.calls.find((call) => (call[1] as string[])[0] === 'snapshots');
      expect(listCall?.[3]).toBeDefined();
    });

    it('drops a late verdict about a destination that is no longer configured (RU-13.4 v2 #11)', async () => {
      const first = { kind: 'local' as const, path: path.join(tmpHome, 'dest-a') };
      const second = { kind: 'local' as const, path: path.join(tmpHome, 'dest-b') };
      let releaseFirst: (() => void) | undefined;
      respondTo({
        snapshots: () =>
          new Promise<ResticProcessResult>((resolve) => {
            releaseFirst = () => resolve({ code: 0, stdout: '[]', stderr: '' });
          }),
      });

      await backupSettingsService.setDestination(first);
      const slowVerify = service.verifyConnection(first);
      for (let i = 0; i < 100 && !releaseFirst; i++) await new Promise((r) => setTimeout(r, 5));
      expect(releaseFirst).toBeDefined();

      // The owner saves B while A's round-trip is still out.
      await backupSettingsService.setDestination(second);
      releaseFirst!();
      expect(await slowVerify).toEqual({ ok: true });

      // A answered, but A is not what is configured — B stays unverified.
      const summary = await backupSettingsService.getSummary();
      expect(summary.destination).toEqual(second);
      expect(summary.lastVerifiedAt ?? null).toBeNull();
    });

    describe('a repository seen before is never re-created (RU-13.4 v2 #16)', () => {
      const ABSENT: ResticProcessResult = {
        code: 10,
        stdout: '',
        stderr: 'Fatal: repository does not exist: unable to open config file',
      };
      const mountPoint = () => ({ kind: 'local' as const, path: path.join(tmpHome, 'mnt-backup') });
      const subcommands = () => observed.map((argv) => argv[0]).filter((c) => c !== 'version');

      it('creates it the first time, then reports the unplugged disk instead of a second init', async () => {
        const dest = mountPoint();
        await backupSettingsService.setDestination(dest);
        respondTo({ snapshots: ABSENT, init: { code: 0, stdout: '', stderr: '' } });
        expect(await service.verifyConnection(dest)).toEqual({ ok: true });
        expect(subcommands()).toEqual(['snapshots', 'init']);

        // The disk is unplugged: the empty mount point answers "absent" again.
        observed.length = 0;
        const result = await service.verifyConnection(dest);

        expect(result).toEqual({ ok: false, reason: 'repository-missing' });
        expect(subcommands()).toEqual(['snapshots']);
        expect((await backupSettingsService.getSummary()).lastVerifiedAt ?? null).toBeNull();
      });

      // RU-13.4 v2 #27: a NAS repository string names no server — the record must.
      it('creates the repository on another NAS behind the same folder, still guards the one it saw', async () => {
        const managed = getManagedRclonePath();
        await fs.mkdir(path.dirname(managed), { recursive: true });
        await fs.writeFile(managed, 'stub');
        const oldNas = { kind: 'nas' as const, protocol: 'ftp' as const, address: '192.168.0.10', user: 'alice' };
        const newNas = { kind: 'nas' as const, protocol: 'sftp' as const, address: '192.168.0.20', port: 2222, user: 'bob' };

        await backupSettingsService.setDestination(oldNas, { nasPassword: 'a' });
        respondTo({ snapshots: ABSENT, init: { code: 0, stdout: '', stderr: '' } });
        expect(await service.verifyConnection(oldNas)).toEqual({ ok: true });

        await backupSettingsService.setDestination(newNas, { nasPassword: 'b' });
        observed.length = 0;
        expect(await service.verifyConnection(newNas)).toEqual({ ok: true });
        expect(subcommands()).toEqual(['snapshots', 'init']);

        // The new NAS's repository vanishes: that one is now a place seen before.
        observed.length = 0;
        expect(await service.verifyConnection(newNas)).toEqual({ ok: false, reason: 'repository-missing' });
        expect(subcommands()).toEqual(['snapshots']);
      });

      it('remembers a repository a listing reached, even after a failed check cleared the stamp', async () => {
        const dest = mountPoint();
        await backupSettingsService.setDestination(dest);
        respondTo({ snapshots: { code: 0, stdout: '[]', stderr: '' } });
        expect(await service.verifyConnection(dest)).toEqual({ ok: true });
        respondTo({ snapshots: { code: 1, stdout: '', stderr: 'dial tcp: connection refused' } });
        expect(await service.verifyConnection(dest)).toMatchObject({ ok: false, reason: 'network' });

        respondTo({ snapshots: ABSENT, init: { code: 0, stdout: '', stderr: '' } });
        observed.length = 0;
        expect(await service.verifyConnection(dest)).toEqual({ ok: false, reason: 'repository-missing' });
        expect(subcommands()).not.toContain('init');
      });

      it('takes a verification stamp written before the record existed as the same proof', async () => {
        const dest = mountPoint();
        await backupSettingsService.setDestination(dest);
        // A pre-fix backup.json: verified, but no record of the repository.
        const settingsPath = path.join(tmpHome, '.hammoc', 'backup.json');
        const body = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
        await fs.writeFile(settingsPath, JSON.stringify({ ...body, lastVerifiedAt: 1, confirmedRepositories: undefined }));

        respondTo({ snapshots: ABSENT, init: { code: 0, stdout: '', stderr: '' } });
        expect(await service.verifyConnection(dest)).toEqual({ ok: false, reason: 'repository-missing' });
        expect(subcommands()).not.toContain('init');
      });

      // verify3: the upgrade-path stamp is the only proof, and every failed check clears it —
      // the proof must outlive the first failure, or the next check `init`s the empty mount.
      describe('an upgraded install keeps that proof past its first failed check', () => {
        const writePreFixStamp = async () => {
          const settingsPath = path.join(tmpHome, '.hammoc', 'backup.json');
          const body = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
          await fs.writeFile(settingsPath, JSON.stringify({ ...body, lastVerifiedAt: 1, confirmedRepositories: undefined }));
        };

        it('checking twice with the disk still unplugged never inits', async () => {
          const dest = mountPoint();
          await backupSettingsService.setDestination(dest);
          await writePreFixStamp();

          respondTo({ snapshots: ABSENT, init: { code: 0, stdout: '', stderr: '' } });
          expect(await service.verifyConnection(dest)).toEqual({ ok: false, reason: 'repository-missing' });
          observed.length = 0;
          expect(await service.verifyConnection(dest)).toEqual({ ok: false, reason: 'repository-missing' });
          expect(subcommands()).toEqual(['snapshots']);
        });

        it('a first check that failed for another reason does not spend it either', async () => {
          const dest = mountPoint();
          await backupSettingsService.setDestination(dest);
          await writePreFixStamp();

          respondTo({ snapshots: { code: 1, stdout: '', stderr: 'dial tcp: connection refused' } });
          expect(await service.verifyConnection(dest)).toMatchObject({ ok: false, reason: 'network' });
          respondTo({ snapshots: ABSENT, init: { code: 0, stdout: '', stderr: '' } });
          observed.length = 0;
          expect(await service.verifyConnection(dest)).toEqual({ ok: false, reason: 'repository-missing' });
          expect(subcommands()).not.toContain('init');
        });

        it('moving to another destination and back does not spend it', async () => {
          const dest = mountPoint();
          await backupSettingsService.setDestination(dest);
          await writePreFixStamp();
          await backupSettingsService.setDestination({ kind: 'local', path: path.join(tmpHome, 'elsewhere') });
          await backupSettingsService.setDestination(dest);

          respondTo({ snapshots: ABSENT, init: { code: 0, stdout: '', stderr: '' } });
          expect(await service.verifyConnection(dest)).toEqual({ ok: false, reason: 'repository-missing' });
          expect(subcommands()).not.toContain('init');
        });
      });
    });

    it('reports binary-missing rather than throwing when restic is absent', async () => {
      await backupSettingsService.setManualResticPath(path.join(tmpHome, 'no-such-restic'));
      const result = await service.verifyConnection(destination);
      expect(result).toEqual({ ok: false, reason: 'binary-missing' });
    });
  });

  describe('secret scrubbing (AC3)', () => {
    it('never writes the password or keys to the log, including the failure path', async () => {
      await backupSettingsService.setDestination(
        { kind: 's3', endpoint: 'e.example', bucket: 'bk' },
        { s3AccessKeyId: 'AKIAEXAMPLEKEY', s3SecretAccessKey: 'super-secret-value' },
      );
      const password = (await backupSettingsService.revealPassword())!;
      logLines.length = 0;

      spawnSpy.mockImplementation(async (_bin: string, argv: readonly string[]) => {
        observed.push([...argv]);
        if (argv[0] === 'version') return okResult;
        return { code: 12, stdout: '', stderr: `Fatal: wrong password or no key found (${password})` };
      });

      // Drive the success and failure paths — the error path is the likeliest leak site.
      await service.getBinaryStatus();
      await service.listSnapshots();
      await service.verifyConnection();

      // Lower bound — an empty capture satisfies the loop below trivially.
      expect(logLines.length).toBeGreaterThan(0);
      for (const line of logLines) {
        expect(line).not.toContain(password);
        expect(line).not.toContain('AKIAEXAMPLEKEY');
        expect(line).not.toContain('super-secret-value');
      }
    });

    it('strips secret values out of stderr before it travels upward', async () => {
      await backupSettingsService.setDestination(
        { kind: 'local', path: 'C:/tmp/dest' },
      );
      const password = (await backupSettingsService.revealPassword())!;

      spawnSpy.mockImplementation(async (_bin: string, argv: readonly string[]) => {
        observed.push([...argv]);
        // A backend that echoes the password into its error text — the exact leak path the
        // scrubber exists for.
        return { code: 1, stdout: '', stderr: `Fatal: auth failed for ${password}` };
      });

      const result = await service.listSnapshots();
      expect(result.raw.stderr).not.toContain(password);
      expect(result.raw.stderr).toContain('[redacted]');
    });
  });

  describe('streaming, cancellation and the backup argv (Story 49.2)', () => {
    /**
     * A spawn stand-in that behaves like the real seam: it splits its script into lines and
     * feeds them to the hooks, exactly as the production implementation does with pipe chunks.
     */
    const streamingSpawn = (script: { stdout?: string[]; stderr?: string[]; code?: number }) =>
      vi.fn(
        async (
          _bin: string,
          argv: readonly string[],
          _env: NodeJS.ProcessEnv,
          _signal?: AbortSignal,
          hooks?: { onStdoutLine?: (l: string) => void; onStderrLine?: (l: string) => void },
        ) => {
          observed.push([...argv]);
          if (argv[0] === 'version') return okResult;
          for (const line of script.stdout ?? []) hooks?.onStdoutLine?.(line);
          for (const line of script.stderr ?? []) hooks?.onStderrLine?.(line);
          return {
            code: script.code ?? 0,
            stdout: hooks?.onStdoutLine ? '' : (script.stdout ?? []).join('\n'),
            stderr: (script.stderr ?? []).join('\n'),
          };
        },
      );

    it('builds the backup argv with the subcommand first and the machine identity from settings', async () => {
      await backupSettingsService.setDestination({ kind: 'local', path: 'C:/tmp/dest' });
      const machineId = (await backupSettingsService.getSummary()).machineId;

      await service.backup({
        fileListPath: 'C:/tmp/list.txt',
        excludePatterns: ['C:/codex/sessions/**/*.db', 'C:/codex/sessions/**/*.sqlite'],
        repository: await roundRepository(),
      });

      const argv = observed.find((a) => a[0] === 'backup')!;
      expect(argv[0]).toBe('backup');
      expect(argv).toContain('--json');
      // Without host-only grouping, adding one project orphans the parent snapshot and the
      // round re-reads every file (measured on 0.19.1 — spike 49.2 §0.2).
      expect(argv.slice(argv.indexOf('--group-by'), argv.indexOf('--group-by') + 2)).toEqual([
        '--group-by',
        'host',
      ]);
      // Host and tag come from settings, never from the caller — that is what makes hard
      // constraint 3's "same machine only" check trustworthy.
      expect(argv).toContain(machineId);
      expect(argv).toContain(`machine:${machineId}`);
      expect(argv).toContain('--files-from-verbatim');
      expect(argv).toContain('C:/tmp/list.txt');
      // Every exclude pattern is root-anchored; a bare one would match under every target root.
      for (const pattern of argv.filter((_, i) => argv[i - 1] === '--exclude')) {
        expect(pattern.startsWith('*')).toBe(false);
      }
    });

    // RU-13.4 v2 #25 (verify15): the round's repository is fixed when the round is planned. A
    // destination saved during preparation must not redirect the write — the ledger credits
    // the planned repository, so restic has to write exactly there.
    it('writes to the repository the round planned, not the destination configured at spawn', async () => {
      await backupSettingsService.setDestination({ kind: 'local', path: 'C:/tmp/dest-a' });
      const planned = await roundRepository('C:/tmp/dest-a');
      await backupSettingsService.setDestination({ kind: 'local', path: 'C:/tmp/dest-b' });

      await service.backup({ fileListPath: 'C:/tmp/list.txt', excludePatterns: [], repository: planned });

      const call = spawnSpy.mock.calls.find((c) => (c[1] as string[])[0] === 'backup')!;
      const env = call[2] as NodeJS.ProcessEnv;
      expect(env.RESTIC_REPOSITORY).toBe(path.join('C:/tmp/dest-a', 'hammoc', planned.machineId));
    });

    it('ends without spawning when the machine identity changed after the round was planned', async () => {
      await backupSettingsService.setDestination({ kind: 'local', path: 'C:/tmp/dest' });
      const planned = await roundRepository();

      const result = await service.backup({
        fileListPath: 'C:/tmp/list.txt',
        excludePatterns: [],
        repository: { ...planned, machineId: 'adopted-by-a-reconnect' },
      });

      expect(observed.some((argv) => argv[0] === 'backup')).toBe(false);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('machine identity changed');
    });

    // RU-13.4 v2 verify16: the round's key carries the credentials too. Fixing only the
    // repository string paired repository A with whatever keys were saved since — restic then
    // opened A with B's keys and the round ended "credentials rejected" (신규-A). Every call
    // of a round (and the mass-loss pass reading it back — 신규-B) runs on the key alone.
    describe('a round key is the whole repository (RU-13.4 v2 verify16)', () => {
      const destA = { kind: 's3' as const, endpoint: 'https://s3.a.example', bucket: 'bucket-a' };
      const destB = { kind: 's3' as const, endpoint: 'https://s3.b.example', bucket: 'bucket-b' };

      /** Plan a round on A with A's keys, then save B with B's keys — the preparation-window save. */
      const planOnAThenSaveB = async () => {
        await backupSettingsService.setDestination(destA, { s3AccessKeyId: 'KEY-A', s3SecretAccessKey: 'SECRET-A' });
        const planned = {
          destination: destA,
          machineId: await backupSettingsService.getMachineId(),
          credentials: await backupSettingsService.readCredentials(),
        };
        await backupSettingsService.setDestination(destB, { s3AccessKeyId: 'KEY-B', s3SecretAccessKey: 'SECRET-B' });
        return planned;
      };
      const envOf = (subcommand: string) =>
        spawnSpy.mock.calls.find((c) => (c[1] as string[])[0] === subcommand)![2] as NodeJS.ProcessEnv;

      it('opens the planned repository with the credentials read at the round start, not the ones saved since', async () => {
        const planned = await planOnAThenSaveB();

        await service.backup({ fileListPath: 'C:/tmp/list.txt', excludePatterns: [], repository: planned });

        const env = envOf('backup');
        expect(env.RESTIC_REPOSITORY).toContain('s3.a.example/bucket-a');
        expect(env.AWS_ACCESS_KEY_ID).toBe('KEY-A');
        expect(env.AWS_SECRET_ACCESS_KEY).toBe('SECRET-A');
        expect(env.RESTIC_PASSWORD).toBe(planned.credentials.repositoryPassword);
      });

      it('every call a round makes — listing, backup, restore, diff — runs on the key, whatever the files say now', async () => {
        const planned = await planOnAThenSaveB();

        await service.listSnapshots(planned);
        await service.backup({ fileListPath: 'C:/tmp/list.txt', excludePatterns: [], repository: planned });
        await service.restore({ snapshotId: 'aa', subtree: '/C/x', targetDir: 'C:/x', repository: planned });
        await service.diff('fromid', 'toid', {}, planned);

        for (const subcommand of ['snapshots', 'backup', 'restore', 'diff']) {
          const env = envOf(subcommand);
          expect(env.RESTIC_REPOSITORY, subcommand).toContain('s3.a.example/bucket-a');
          expect(env.AWS_ACCESS_KEY_ID, subcommand).toBe('KEY-A');
        }
      });

      it('a call without a key still opens the configured repository — the "destination now" surfaces', async () => {
        await planOnAThenSaveB();

        await service.stats();

        const env = envOf('stats');
        expect(env.RESTIC_REPOSITORY).toContain('s3.b.example/bucket-b');
        expect(env.AWS_ACCESS_KEY_ID).toBe('KEY-B');
      });
    });

    it('hands lines to the callback instead of accumulating stdout', async () => {
      const lines = [
        '{"message_type":"status","percent_done":0.5}',
        '{"message_type":"summary","snapshot_id":"abc"}',
      ];
      spawnSpy = streamingSpawn({ stdout: lines });
      service = new ResticService({ spawnRestic: spawnSpy as never });
      await backupSettingsService.setManualResticPath(FAKE_BINARY);

      const seen: Array<[string, string]> = [];
      const result = await service.backup(
        { fileListPath: 'C:/tmp/list.txt', excludePatterns: [], repository: await roundRepository() },
        { onLine: (line, stream) => seen.push([stream, line]) },
      );

      expect(seen.map(([, line]) => line)).toEqual(lines);
      // A multi-GB backup emits progress for tens of minutes; keeping a copy would be unbounded.
      expect(result.stdout).toBe('');
    });

    it('delivers stderr lines through the same callback — restic puts errors there', async () => {
      // Measured on 0.19.1: status/summary go to stdout, error/exit_error to stderr. Listening
      // to stdout alone would count zero read failures on every partially-failed run.
      spawnSpy = streamingSpawn({
        stdout: ['{"message_type":"summary","snapshot_id":"abc"}'],
        stderr: ['{"message_type":"error","error":{"message":"Access is denied."}}'],
        code: 3,
      });
      service = new ResticService({ spawnRestic: spawnSpy as never });
      await backupSettingsService.setManualResticPath(FAKE_BINARY);

      const seen: Array<[string, string]> = [];
      await service.backup(
        { fileListPath: 'C:/tmp/list.txt', excludePatterns: [], repository: await roundRepository() },
        { onLine: (line, stream) => seen.push([stream, line]) },
      );

      expect(seen.filter(([stream]) => stream === 'stderr')).toHaveLength(1);
      expect(seen.find(([stream]) => stream === 'stderr')![1]).toContain('"message_type":"error"');
    });

    it('scrubs secrets out of streamed lines before the caller sees them', async () => {
      await backupSettingsService.setDestination({ kind: 'local', path: 'C:/tmp/dest' });
      const password = (await backupSettingsService.revealPassword())!;

      spawnSpy = streamingSpawn({ stderr: [`Fatal: auth failed for ${password}`] });
      service = new ResticService({ spawnRestic: spawnSpy as never });
      await backupSettingsService.setManualResticPath(FAKE_BINARY);

      const seen: string[] = [];
      await service.backup(
        { fileListPath: 'C:/tmp/list.txt', excludePatterns: [], repository: await roundRepository() },
        { onLine: (line) => seen.push(line) },
      );

      expect(seen.length).toBeGreaterThan(0); // an empty capture would satisfy the loop below
      for (const line of seen) expect(line).not.toContain(password);
      expect(seen.join('\n')).toContain('[redacted]');
    });

    it('passes the caller cancel signal down to the process', async () => {
      const controller = new AbortController();
      const signals: (AbortSignal | undefined)[] = [];
      let spawned!: () => void;
      const hasSpawned = new Promise<void>((resolve) => {
        spawned = resolve;
      });
      spawnSpy = vi.fn(
        async (
          _bin: string,
          argv: readonly string[],
          _env: NodeJS.ProcessEnv,
          signal?: AbortSignal,
        ) => {
          observed.push([...argv]);
          if (argv[0] === 'version') return okResult;
          signals.push(signal);
          spawned();
          // Mirrors Node's spawn: an already-aborted signal ends the process immediately
          // rather than waiting for an event that has already fired.
          if (signal?.aborted) return { code: null, stdout: '', stderr: '' };
          return new Promise<ResticProcessResult>((resolve) => {
            signal?.addEventListener('abort', () =>
              resolve({ code: null, stdout: '', stderr: '' }),
            );
          });
        },
      );
      service = new ResticService({ spawnRestic: spawnSpy as never });
      await backupSettingsService.setManualResticPath(FAKE_BINARY);

      const running = service.backup(
        { fileListPath: 'C:/tmp/list.txt', excludePatterns: [], repository: await roundRepository() },
        { cancelSignal: controller.signal },
      );
      await hasSpawned; // cancel mid-run, which is the case that matters
      controller.abort();
      const result = await running;

      expect(signals[0]?.aborted).toBe(true);
      // Cancellation is not a timeout: only the cap's own timer may set that flag, or the
      // runner would report an owner-initiated stop as a network failure.
      expect(result.timedOut).toBeUndefined();
    });

    it('ends immediately when the cancel signal is already aborted before the spawn', async () => {
      // The scheduler (49.3) can cancel a round in the window between the request and the
      // process existing. Missing this case would leave the child running with nothing watching it.
      const controller = new AbortController();
      controller.abort();
      const result = await service.backup(
        { fileListPath: 'C:/tmp/list.txt', excludePatterns: [], repository: await roundRepository() },
        { cancelSignal: controller.signal },
      );
      const signal = spawnSpy.mock.calls.find(
        (call) => (call[1] as string[])[0] === 'backup',
      )?.[3] as AbortSignal | undefined;
      expect(signal?.aborted).toBe(true);
      expect(result.timedOut).toBeUndefined();
    });

  });

  describe('restore and diff argv (Story 49.4 Task 2.1/2.2)', () => {
    it('builds the adopted subtree form with --no-lock and root-anchored includes', async () => {
      await service.restore({
        snapshotId: 'deadbeefcafe',
        subtree: '/C/Users/owner/.hammoc',
        targetDir: 'C:/Users/owner/.hammoc',
        includePaths: ['/backup.json'],
      });
      const argv = observed.find((a) => a[0] === 'restore')!;
      // Spike 49.4 §0.2: the full-tree form restores real C:\Users ACLs onto synthesized
      // ancestors and fails the round — the wrapper only ever speaks the subtree form.
      expect(argv).toEqual([
        'restore',
        'deadbeefcafe:/C/Users/owner/.hammoc',
        '--json',
        '--no-lock',
        '--target',
        'C:/Users/owner/.hammoc',
        '--include',
        '/backup.json',
      ]);
    });

    it('never caps restore — multi-GB rounds, same policy as backup', async () => {
      await service.restore({ snapshotId: 'aa', subtree: '/C/x', targetDir: 'C:/x' });
      const call = spawnSpy.mock.calls.find((c) => (c[1] as string[])[0] === 'restore');
      expect(call?.[3]).toBeUndefined();
    });

    it('passes the cancel signal down to the restore process', async () => {
      const controller = new AbortController();
      controller.abort();
      const result = await service.restore(
        { snapshotId: 'aa', subtree: '/C/x', targetDir: 'C:/x' },
        { cancelSignal: controller.signal },
      );
      const signal = spawnSpy.mock.calls.find(
        (c) => (c[1] as string[])[0] === 'restore',
      )?.[3] as AbortSignal | undefined;
      expect(signal?.aborted).toBe(true);
      expect(result.timedOut).toBeUndefined();
    });

    it('builds the diff argv with --no-lock and DOES cap it', async () => {
      await service.diff('fromid', 'toid');
      const argv = observed.find((a) => a[0] === 'diff')!;
      expect(argv).toEqual(['diff', 'fromid', 'toid', '--json', '--no-lock']);
      // A diff fetches tree blobs from the destination; uncapped it would retry a dead
      // endpoint forever. Cutting it short leaves nothing behind (--no-lock).
      const call = spawnSpy.mock.calls.find((c) => (c[1] as string[])[0] === 'diff');
      expect(call?.[3]).toBeDefined();
    });

    it('toSnapshotInternalPath maps Windows absolute paths to tree form', async () => {
      const { toSnapshotInternalPath } = await import('../resticService.js');
      expect(toSnapshotInternalPath('C:\\Users\\o w\\한글')).toBe('/C/Users/o w/한글');
      expect(toSnapshotInternalPath('D:\\repo\\hammoc\\.hammoc\\')).toBe('/D/repo/hammoc/.hammoc');
      expect(toSnapshotInternalPath('/home/owner/.hammoc')).toBe('/home/owner/.hammoc');
    });
  });

  describe('stats argv and parsing (Story 49.6 Task 2)', () => {
    it('builds the raw-data argv with --no-lock and DOES cap it (spike 49.6)', async () => {
      // mockImplementationOnce, not mockResolvedValueOnce: the latter bypasses the default
      // implementation and the argv would never reach `observed`.
      spawnSpy.mockImplementationOnce(async (_bin: string, argv: readonly string[]) => {
        observed.push([...argv]);
        return { code: 0, stdout: '{"total_size":1}', stderr: '' };
      });
      await service.stats();
      const argv = observed.find((a) => a[0] === 'stats')!;
      // raw-data = post-dedup/post-compression occupancy (the default mode sums restore
      // sizes across snapshots and answers a different question — spike 49.6 §2).
      expect(argv).toEqual(['stats', '--json', '--no-lock', '--mode', 'raw-data']);
      // Capped by default: an uncapped stats would retry a dead destination forever, and
      // with --no-lock a capped one leaves nothing behind.
      const call = spawnSpy.mock.calls.find((c) => (c[1] as string[])[0] === 'stats');
      expect(call?.[3]).toBeDefined();
    });

    it('parses the raw-data fields on success', async () => {
      spawnSpy.mockResolvedValueOnce({
        code: 0,
        stdout:
          '{"total_size":233934,"total_uncompressed_size":1664073,"total_blob_count":41,"snapshots_count":2}',
        stderr: '',
      });
      const result = await service.stats();
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.stats.total_size).toBe(233934);
        expect(result.stats.snapshots_count).toBe(2);
      }
    });

    it('classifies a locked repository as repo-locked (exit 11 — the manual-procedure path)', async () => {
      spawnSpy.mockResolvedValueOnce({
        code: 11,
        stdout: '',
        stderr: 'Fatal: unable to create lock in backend: repository is already locked by PID 1',
      });
      const result = await service.stats();
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe('repo-locked');
    });

    it('answers unknown, not an exception, on unparseable output', async () => {
      spawnSpy.mockResolvedValueOnce({ code: 0, stdout: 'not-json', stderr: '' });
      const result = await service.stats();
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe('unknown');
    });
  });

  describe('reconnect (Story 49.4 AC9)', () => {
    const destination = { kind: 'local' as const, path: 'C:/tmp/old-dest' };

    const answerSnapshots = (result: ResticProcessResult) =>
      spawnSpy.mockImplementation(async (_bin: string, argv: readonly string[]) => {
        observed.push([...argv]);
        if (argv[0] === 'version') return okResult;
        return result;
      });

    it('probes with the CANDIDATE credentials, not the stored ones', async () => {
      answerSnapshots({ code: 0, stdout: '[]', stderr: '' });
      await service.reconnectRepository({
        destination,
        password: 'the-stored-copy',
        machineId: 'old-machine-id',
      });
      const call = spawnSpy.mock.calls.find((c) => (c[1] as string[])[0] === 'snapshots')!;
      const env = call[2] as NodeJS.ProcessEnv;
      expect(env.RESTIC_PASSWORD).toBe('the-stored-copy');
      expect(env.RESTIC_REPOSITORY).toContain('old-machine-id');
    });

    it('classifies a wrong password through the existing classifier and persists NOTHING', async () => {
      answerSnapshots({ code: 12, stdout: '', stderr: 'Fatal: wrong password or no key found' });
      const before = await backupSettingsService.getSummary();

      const result = await service.reconnectRepository({
        destination,
        password: 'wrong',
        machineId: 'old-machine-id',
      });

      expect(result.ok).toBe(false);
      expect(result.rejected).toBe('credentials-rejected');
      const after = await backupSettingsService.getSummary();
      expect(after.machineId).toBe(before.machineId);
      expect(after.destination).toEqual(before.destination);
      // The rejected candidate password was NOT written over the stored credential.
      expect(await backupSettingsService.revealPassword()).not.toBe('wrong');
    });

    it('names a machine id with no repository behind it — not an unplugged disk (RU-13.4 v2 #23)', async () => {
      // spike 49.4 §0.8: an absent machine-id path answers exit 10, the same code a vanished
      // repository gives — but here the disk is there and the typed id is wrong.
      answerSnapshots({ code: 10, stdout: '', stderr: 'Fatal: repository does not exist: unable to open config file' });
      const before = await backupSettingsService.getSummary();

      const result = await service.reconnectRepository({
        destination,
        password: 'the-stored-copy',
        machineId: 'no-such-machine-id',
      });

      expect(result).toMatchObject({ ok: false, rejected: 'repository-not-found' });
      expect((await backupSettingsService.getSummary()).machineId).toBe(before.machineId);
    });

    it('refuses adoption without path evidence — a different home is a different machine', async () => {
      answerSnapshots({
        code: 0,
        stdout: JSON.stringify([
          { id: 'a'.repeat(64), paths: ['D:/some/other/home/.claude/projects'] },
        ]),
        stderr: '',
      });
      const result = await service.reconnectRepository({
        destination,
        password: 'pw',
        machineId: 'old-machine-id',
      });
      expect(result).toMatchObject({ ok: false, rejected: 'path-evidence-mismatch' });
      expect((await backupSettingsService.getSummary()).machineId).not.toBe('old-machine-id');
    });

    it('refuses an empty repository — nothing to restore, no evidence either', async () => {
      answerSnapshots({ code: 0, stdout: '[]', stderr: '' });
      const result = await service.reconnectRepository({
        destination,
        password: 'pw',
        machineId: 'old-machine-id',
      });
      expect(result).toMatchObject({ ok: false, rejected: 'no-snapshots' });
    });

    it('adopts machine id + password + destination on matching evidence, opening the gate', async () => {
      answerSnapshots({
        code: 0,
        stdout: JSON.stringify([
          { id: 'a'.repeat(64), paths: [path.join(tmpHome, '.claude', 'projects')] },
          { id: 'b'.repeat(64), paths: [path.join(tmpHome, '.hammoc')] },
        ]),
        stderr: '',
      });

      const result = await service.reconnectRepository({
        destination,
        password: 'the-stored-copy',
        machineId: 'old-machine-id',
      });

      expect(result.ok).toBe(true);
      expect(result.snapshotCount).toBe(2);
      const summary = await backupSettingsService.getSummary();
      expect(summary.machineId).toBe('old-machine-id');
      expect(summary.destination).toEqual(destination);
      // The owner just TYPED the stored password — that is the AC3 acknowledgement.
      expect(summary.passwordAcknowledged).toBe(true);
      expect(await backupSettingsService.revealPassword()).toBe('the-stored-copy');
      // The machine-id cache followed the adoption (Task 5.3).
      expect(await backupSettingsService.getMachineId()).toBe('old-machine-id');
      // `enabled` is untouched — reconnecting is not arming the schedule.
      expect(summary.enabled).toBe(false);
    });

    it('requires a machine id when discovery is ambiguous, and auto-adopts a single candidate', async () => {
      // Zero candidates → refused before any remote call.
      const emptyDest = path.join(tmpHome, 'dest-empty');
      await fs.mkdir(emptyDest, { recursive: true });
      const refused = await service.reconnectRepository({
        destination: { kind: 'local', path: emptyDest },
        password: 'pw',
      });
      expect(refused).toMatchObject({ ok: false, rejected: 'machine-id-required' });

      // Exactly one candidate → used without being typed.
      const oneDest = path.join(tmpHome, 'dest-one');
      await fs.mkdir(path.join(oneDest, 'hammoc', 'the-only-id'), { recursive: true });
      answerSnapshots({
        code: 0,
        stdout: JSON.stringify([{ id: 'c'.repeat(64), paths: [path.join(tmpHome, '.hammoc')] }]),
        stderr: '',
      });
      const adopted = await service.reconnectRepository({
        destination: { kind: 'local', path: oneDest },
        password: 'pw',
      });
      expect(adopted.ok).toBe(true);
      expect((await backupSettingsService.getSummary()).machineId).toBe('the-only-id');
    });

    it('requires a machine id for S3 — there is no free listing to discover from', async () => {
      const result = await service.reconnectRepository({
        destination: { kind: 's3', endpoint: 'e.example', bucket: 'bk' },
        password: 'pw',
      });
      expect(result).toMatchObject({ ok: false, rejected: 'machine-id-required' });
    });
  });

  /**
   * These exercise the REAL process seam, not the injected stand-in.
   *
   * Line reassembly across pipe-chunk boundaries and the stderr tail cap only exist inside
   * `defaultResticSpawn`, so a stand-in cannot observe either — and both are the kind of thing
   * that looks right and is off by one stream. The child here is plain node, never restic;
   * argv whitelisting lives in `run` and is covered by the exhaustive block above.
   */
  describe('the real process seam (Story 49.2)', () => {
    const NODE_ENV_COPY = () => ({ ...process.env });

    it('reassembles lines that arrive split across chunks', async () => {
      // Written without trailing newlines between pieces and with a large payload, so the OS
      // pipe is guaranteed to break at least one line in half.
      const script = `
        const big = 'y'.repeat(70000);
        process.stdout.write('{"a":1}\\n' + big.slice(0, 100));
        setTimeout(() => process.stdout.write(big.slice(100) + '\\n{"b":2}\\n'), 10);
      `;
      const lines: string[] = [];
      const result = await defaultResticSpawn(
        process.execPath,
        ['-e', script],
        NODE_ENV_COPY(),
        undefined,
        { onStdoutLine: (line) => lines.push(line) },
      );

      expect(result.code).toBe(0);
      expect(lines[0]).toBe('{"a":1}');
      expect(lines[lines.length - 1]).toBe('{"b":2}');
      // The 70k line came back whole rather than as fragments.
      expect(lines.some((line) => line.length === 70_000)).toBe(true);
      // With a line hook, stdout is not also accumulated.
      expect(result.stdout).toBe('');
    });

    it('flushes a final line that never got its newline', async () => {
      const lines: string[] = [];
      await defaultResticSpawn(
        process.execPath,
        ['-e', "process.stdout.write('no trailing newline')"],
        NODE_ENV_COPY(),
        undefined,
        { onStdoutLine: (line) => lines.push(line) },
      );
      expect(lines).toEqual(['no trailing newline']);
    });

    it('keeps the tail of a very large stderr, not the head', async () => {
      // One stderr line per unreadable source file: a round that cannot read thousands of files
      // would otherwise hold megabytes purely to feed the failure classifier, which reads the end.
      const script = `
        process.stderr.write('HEAD-MARKER\\n');
        process.stderr.write('z'.repeat(200000));
        process.stderr.write('\\nFatal: the cause\\n');
      `;
      const result = await defaultResticSpawn(process.execPath, ['-e', script], NODE_ENV_COPY());

      expect(result.stderr).toContain('Fatal: the cause');
      expect(result.stderr).not.toContain('HEAD-MARKER');
      expect(result.stderr.length).toBeLessThanOrEqual(64 * 1024);
    });

    it('still accumulates stderr while streaming it, so failures stay classifiable', async () => {
      const seen: string[] = [];
      const result = await defaultResticSpawn(
        process.execPath,
        ['-e', "process.stderr.write('Fatal: wrong password or no key found\\n')"],
        NODE_ENV_COPY(),
        undefined,
        { onStderrLine: (line) => seen.push(line) },
      );
      expect(seen).toEqual(['Fatal: wrong password or no key found']);
      expect(classifyResticFailure(result.code, result.stderr)).toBe('credentials-rejected');
    });

    it('parses a snapshot listing, and reports a parse failure as a value not a throw', async () => {
      spawnSpy.mockImplementation(async (_bin: string, argv: readonly string[]) => {
        observed.push([...argv]);
        if (argv[0] === 'version') return okResult;
        return { code: 0, stdout: '[{"id":"deadbeef","short_id":"deadbeef"}]', stderr: '' };
      });
      const listed = await service.listSnapshots();
      expect(listed.ok).toBe(true);
      if (listed.ok) expect(listed.snapshots).toHaveLength(1);

      spawnSpy.mockImplementation(async (_bin: string, argv: readonly string[]) => {
        observed.push([...argv]);
        if (argv[0] === 'version') return okResult;
        return { code: 0, stdout: 'not json at all', stderr: '' };
      });
      const broken = await service.listSnapshots();
      expect(broken.ok).toBe(false);
      if (!broken.ok) expect(broken.reason).toBe('unknown');
    });

    it('classifies a missing repository and a wrong password off the listing (AC8)', async () => {
      // Both measured on 0.19.1 with `snapshots --no-lock --json` — the switch away from
      // `check` changes no classification.
      spawnSpy.mockImplementation(async (_bin: string, argv: readonly string[]) => {
        observed.push([...argv]);
        if (argv[0] === 'version') return okResult;
        return { code: 12, stdout: '', stderr: 'Fatal: wrong password or no key found' };
      });
      const rejected = await service.listSnapshots();
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.reason).toBe('credentials-rejected');

      // RU-13.4 v2 #23: the listing "Back up now", a schedule and a restore check first.
      spawnSpy.mockImplementation(async (_bin: string, argv: readonly string[]) => {
        observed.push([...argv]);
        if (argv[0] === 'version') return okResult;
        return { code: 10, stdout: '', stderr: 'Fatal: repository does not exist: unable to open config file' };
      });
      const absent = await service.listSnapshots();
      expect(absent.ok).toBe(false);
      if (!absent.ok) expect(absent.reason).toBe('repository-missing');
    });
  });
});
