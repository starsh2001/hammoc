/**
 * Story 49.1: supertest coverage for /api/backup.
 *
 * Two properties carry most of the weight here:
 *
 *  - **Graceful shape** — with restic absent every endpoint answers 200 with a reason, so the
 *    settings screen renders guidance rather than an error banner (and server boot never depends
 *    on restic being installed).
 *  - **Exactly two secret-bearing surfaces** — the destination save that mints the password, and
 *    the explicit re-reveal. The suite drives every endpoint and asserts the password appears in
 *    those two responses and nowhere else, so a third surface turns the suite red.
 *
 * The settings service is the real one (its secret projection is what is under test); only the
 * restic wrapper is stubbed, since no test may create a restic process.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import type { BackupBinaryStatus, BackupVerifyResult } from '@hammoc/shared';

const stub = vi.hoisted(() => ({
  binary: {
    installed: false,
    minVersion: '0.14.0',
    setupCommands: { install: 'winget install --id restic.restic -e' },
  } as BackupBinaryStatus,
  verify: { ok: false, reason: 'binary-missing' } as BackupVerifyResult,
  listSnapshotCallCount: 0,
  listSnapshotsCalls(): number {
    return this.listSnapshotCallCount;
  },
  // Story 49.4 stubs.
  snapshots: [] as Array<Record<string, unknown>>,
  diffLines: [] as string[],
  diffCode: 0,
  reconnect: { ok: false, rejected: 'machine-id-required' } as Record<string, unknown>,
  // Story 49.6 stubs.
  statsCallCount: 0,
  statsResult: {
    ok: true,
    stats: { total_size: 233_934, snapshots_count: 2 },
    raw: { code: 0, stdout: '', stderr: '' },
  } as Record<string, unknown>,
  // Managed install stubs (restic, and the Story BS-23 connector).
  installResult: { ok: false, reason: 'download-failed' } as Record<string, unknown>,
  connectorInstallResult: { ok: false, reason: 'download-failed' } as Record<string, unknown>,
}));

vi.mock('../../services/resticService.js', async (importOriginal) => {
  // Pure helpers (classifier, path mapping) come through unchanged — only the process-creating
  // service object is stubbed, since no route test may create a restic process.
  const original = await importOriginal<typeof import('../../services/resticService.js')>();
  return {
    ...original,
    resticService: {
      getBinaryStatus: vi.fn(async () => stub.binary),
      verifyConnection: vi.fn(async () => stub.verify),
      invalidateResolvedPath: vi.fn(),
      // Story 49.2: the runner reaches the destination before starting. Empty and reachable here,
      // so `POST /run` gets as far as the first-backup notice rather than a transport failure.
      listSnapshots: vi.fn(async () => {
        stub.listSnapshotCallCount += 1;
        return { ok: true, snapshots: stub.snapshots, raw: { code: 0, stdout: '[]', stderr: '' } };
      }),
      backup: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' })),
      // Story 49.4: the read side.
      restore: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' })),
      diff: vi.fn(
        async (
          _from: string,
          _to: string,
          options?: { onLine?: (line: string, stream: 'stdout' | 'stderr') => void },
        ) => {
          for (const line of stub.diffLines) options?.onLine?.(line, 'stdout');
          return { code: stub.diffCode, stdout: '', stderr: '' };
        },
      ),
      reconnectRepository: vi.fn(async () => stub.reconnect),
      // Story 49.6: the capacity meter's one wrapper call.
      stats: vi.fn(async () => {
        stub.statsCallCount += 1;
        return stub.statsResult;
      }),
    },
  };
});

vi.mock('../../services/resticInstallService.js', async (importOriginal) => {
  // The path helper stays real (the resolver consults it); only the downloader is stubbed —
  // no route test may reach github.com.
  const original = await importOriginal<typeof import('../../services/resticInstallService.js')>();
  return {
    ...original,
    resticInstallService: { install: vi.fn(async () => stub.installResult) },
    rcloneInstallService: { install: vi.fn(async () => stub.connectorInstallResult) },
  };
});

/** Socket.io is not running under supertest; the runner tolerates that and so must the mock. */
vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => {
    throw new Error('Socket.io not initialized');
  },
  // Story 49.4: the in-place restore guards, quiet by default under supertest.
  getActiveStreamStartTimes: () => new Map<string, number>(),
  getActiveSessionCountsByProject: () => new Map<string, number>(),
  evictIdleResidentEnginesForRestore: async () => ({ recycled: [], skipped: [] }),
}));

import backupRoutes from '../backup.js';
import { generateKeyPairSync } from 'node:crypto';
import { fingerprintOf } from '../../utils/sshHostKeyProbe.js';

/** An ed25519 SSH public-key blob (string "ssh-ed25519" + string raw key), base64. */
const HOST_KEY_RAW = (() => {
  const raw = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const str = (b: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return Buffer.concat([str(Buffer.from('ssh-ed25519')), str(raw)]);
})();
const HOST_KEY_BLOB = HOST_KEY_RAW.toString('base64');
const HOST_KEY_FINGERPRINT = fingerprintOf(HOST_KEY_RAW);
import { backupSettingsService } from '../../services/backupSettingsService.js';
import { resticService } from '../../services/resticService.js';
import { BackupScheduleService } from '../../services/backupScheduleService.js';
import { GdriveAuthError, googleDriveAuthService } from '../../services/googleDriveAuthService.js';

const INSTALLED: BackupBinaryStatus = {
  installed: true,
  resolvedPath: '/usr/bin/restic',
  version: 'restic 0.19.1 compiled with go1.26.4 on linux/amd64',
  versionSupported: true,
  minVersion: '0.14.0',
  setupCommands: { install: 'sudo apt install restic' },
};

describe('Backup routes (Story 49.1, supertest)', () => {
  let app: express.Application;
  let tmpHome: string;
  let tmpDest: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-route-home-'));
    tmpDest = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-route-dest-'));
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
    backupSettingsService.resetCacheForTests();

    stub.binary = {
      installed: false,
      minVersion: '0.14.0',
      setupCommands: { install: 'winget install --id restic.restic -e' },
    };
    stub.verify = { ok: false, reason: 'binary-missing' };
    stub.listSnapshotCallCount = 0;
    stub.snapshots = [];
    stub.diffLines = [];
    stub.diffCode = 0;
    stub.reconnect = { ok: false, rejected: 'machine-id-required' };
    stub.statsCallCount = 0;
    stub.statsResult = {
      ok: true,
      stats: { total_size: 233_934, snapshots_count: 2 },
      raw: { code: 0, stdout: '', stderr: '' },
    };
    stub.installResult = { ok: false, reason: 'download-failed' };

    app = express();
    app.use(express.json());
    app.use('/api/backup', backupRoutes);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    backupSettingsService.resetCacheForTests();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpDest, { recursive: true, force: true });
  });

  describe('managed install (POST /binary/install)', () => {
    it('installs, clears the manual path, and answers the fresh binary envelope', async () => {
      // A stale manual override must not shadow the file the owner just asked for.
      await backupSettingsService.setManualResticPath('C:/stale/restic.exe');
      stub.installResult = { ok: true, binaryPath: path.join(tmpHome, '.hammoc', 'bin', 'restic') };
      stub.binary = INSTALLED;

      const res = await request(app).post('/api/backup/binary/install').expect(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.reason).toBeUndefined();
      expect(res.body.binary.installed).toBe(true);
      expect(res.body.settings.manualResticPath).toBeUndefined();
      expect(res.body).toHaveProperty('ready');
    });

    it('a failed install is 200 + reason and leaves the manual path untouched', async () => {
      await backupSettingsService.setManualResticPath('C:/mine/restic.exe');
      stub.installResult = { ok: false, reason: 'checksum-mismatch' };

      const res = await request(app).post('/api/backup/binary/install').expect(200);
      expect(res.body).toMatchObject({ ok: false, reason: 'checksum-mismatch' });
      // A failed download is no reason to discard the owner's stored override.
      expect(res.body.settings.manualResticPath).toBe('C:/mine/restic.exe');
    });
  });

  describe('Google Drive destination (Story BS-50)', () => {
    const GDRIVE = { kind: 'gdrive', folderId: 'F1', folderName: 'Hammoc Backup', account: 'typed@by-client.example' };

    beforeEach(() => {
      vi.spyOn(googleDriveAuthService, 'isConfigured').mockReturnValue(true);
    });

    it('a build without a Google client refuses a Drive destination and saves nothing', async () => {
      vi.mocked(googleDriveAuthService.isConfigured).mockReturnValue(false);
      await request(app).put('/api/backup/destination').send({ destination: GDRIVE }).expect(400);
      expect((await backupSettingsService.getSummary()).destination).toBeUndefined();
      await request(app).post('/api/backup/reconnect').send({ destination: GDRIVE, password: 'pw' }).expect(400);
    });

    it('PUT /destination swaps the sign-in for its token, takes the account from the sign-in, and never echoes the token', async () => {
      vi.spyOn(googleDriveAuthService, 'finishedLogin').mockReturnValue({ refreshToken: '1//refresh-secret', account: 'me@example.com' });
      stub.binary = { ...INSTALLED, connectorInstalled: true };
      stub.verify = { ok: true };
      const res = await request(app).put('/api/backup/destination').send({ destination: GDRIVE, gdriveLogin: 'login-1' }).expect(200);
      expect(res.body.settings.destination).toEqual({ kind: 'gdrive', folderId: 'F1', folderName: 'Hammoc Backup', account: 'me@example.com' });
      expect(res.body.settings.hasCredentials).toBe(true);
      expect(res.body.settings.repositoryPath).toMatch(/^rclone:hammocgdrive:hammoc\//);
      expect(JSON.stringify(res.body)).not.toContain('refresh-secret');
      expect((await backupSettingsService.readCredentials()).gdriveRefreshToken).toBe('1//refresh-secret');
    });

    it('an expired sign-in is refused and nothing is saved; a folder id outside Drive\'s alphabet is refused', async () => {
      vi.spyOn(googleDriveAuthService, 'finishedLogin').mockReturnValue(null);
      await request(app).put('/api/backup/destination').send({ destination: GDRIVE, gdriveLogin: 'gone' }).expect(400);
      expect((await backupSettingsService.getSummary()).destination).toBeUndefined();
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: { ...GDRIVE, folderId: 'a b"c' } })
        .expect(400);
    });

    it('moving to another kind erases the Google token', async () => {
      await backupSettingsService.setDestination(GDRIVE as never, { gdriveRefreshToken: 'RT' });
      await backupSettingsService.setDestination({ kind: 'local', path: tmpDest });
      expect((await backupSettingsService.readCredentials()).gdriveRefreshToken).toBeUndefined();
    });

    it('a reconnect without a fresh sign-in runs on the stored one, which the form shows as usable', async () => {
      await backupSettingsService.setDestination(GDRIVE as never, { gdriveRefreshToken: 'RT-stored' });
      stub.reconnect = { ok: false, rejected: 'machine-id-required' };
      vi.mocked(resticService.reconnectRepository).mockClear();
      await request(app)
        .post('/api/backup/reconnect')
        .send({ destination: GDRIVE, password: 'pw-from-the-old-machine' })
        .expect(200);
      expect(vi.mocked(resticService.reconnectRepository).mock.calls[0][0]).toMatchObject({ gdriveRefreshToken: 'RT-stored' });
    });

    it('a saved sign-in is forgotten from memory once its token is stored', async () => {
      vi.spyOn(googleDriveAuthService, 'finishedLogin').mockReturnValue({ refreshToken: '1//refresh-secret', account: 'me@example.com' });
      const cancel = vi.spyOn(googleDriveAuthService, 'cancelLogin');
      stub.binary = { ...INSTALLED, connectorInstalled: true };
      stub.verify = { ok: true };
      await request(app).put('/api/backup/destination').send({ destination: GDRIVE, gdriveLogin: 'login-1' }).expect(200);
      expect(cancel).toHaveBeenCalledWith('login-1');
    });

    it('folder calls answer a refused stored sign-in gracefully', async () => {
      vi.spyOn(googleDriveAuthService, 'listFolders').mockRejectedValue(new GdriveAuthError('signed-out', 'refused'));
      const res = await request(app).post('/api/backup/gdrive/folders').send({}).expect(200);
      expect(res.body).toEqual({ ok: false, reason: 'signed-out', errorMessage: 'refused' });
    });
  });

  describe('NAS destination + connector (Story BS-23)', () => {
    it('POST /connector/install answers the same envelope shape as the restic install', async () => {
      stub.connectorInstallResult = { ok: true, binaryPath: path.join(tmpHome, '.hammoc', 'bin', 'rclone') };
      stub.binary = { ...INSTALLED, connectorInstalled: true };
      const res = await request(app).post('/api/backup/connector/install').expect(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.binary.connectorInstalled).toBe(true);
      expect(res.body).toHaveProperty('settings');
      expect(res.body).toHaveProperty('ready');

      stub.connectorInstallResult = { ok: false, reason: 'checksum-mismatch' };
      const failed = await request(app).post('/api/backup/connector/install').expect(200);
      expect(failed.body).toMatchObject({ ok: false, reason: 'checksum-mismatch' });
    });

    it('PUT /destination accepts a NAS body, stores the password as a secret, and never echoes it', async () => {
      stub.binary = { ...INSTALLED, connectorInstalled: true };
      stub.verify = { ok: true };
      const res = await request(app)
        .put('/api/backup/destination')
        .send({
          destination: {
            kind: 'nas',
            protocol: 'sftp',
            address: 'nas.local',
            port: 2222,
            user: 'backup',
            path: '/b',
            // A submitted fingerprint is never trusted — the stored one is derived from the key.
            hostKey: { algorithm: 'ssh-ed25519', key: HOST_KEY_BLOB, fingerprint: 'SHA256:forged' },
          },
          nasPassword: 'nas pass!1',
        })
        .expect(200);
      expect(res.body.settings.destination).toEqual({
        kind: 'nas',
        protocol: 'sftp',
        address: 'nas.local',
        port: 2222,
        user: 'backup',
        path: '/b',
        hostKey: { algorithm: 'ssh-ed25519', key: HOST_KEY_BLOB, fingerprint: HOST_KEY_FINGERPRINT },
      });
      expect(res.body.settings.hasCredentials).toBe(true);
      expect(res.body.settings.repositoryPath).toMatch(/^rclone:hammocnas:\/b\/hammoc\//);
      expect(JSON.stringify(res.body)).not.toContain('nas pass!1');
      const status = await request(app).get('/api/backup/status').expect(200);
      expect(JSON.stringify(status.body)).not.toContain('nas pass!1');
    });

    it('refuses an SFTP destination without a confirmed host key, or with a key that is not what it claims (host-key pin)', async () => {
      const sftp = { kind: 'nas', protocol: 'sftp', address: 'nas.local', user: 'u' };
      await request(app).put('/api/backup/destination').send({ destination: sftp }).expect(400);
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: { ...sftp, hostKey: { algorithm: 'ecdsa-sha2-nistp256', key: HOST_KEY_BLOB } } })
        .expect(400);
      await request(app)
        .post('/api/backup/reconnect')
        .send({ destination: sftp, password: 'p', machineId: 'm' })
        .expect(400);
    });

    it('refuses an address that is not one host — whitespace, commas or wildcards would widen the pin', async () => {
      for (const address of ['nas.local\n* ssh-ed25519 AAAA', 'nas,*', 'nas *', '*']) {
        await request(app)
          .put('/api/backup/destination')
          .send({ destination: { kind: 'nas', protocol: 'sftp', address, user: 'u', hostKey: { algorithm: 'ssh-ed25519', key: HOST_KEY_BLOB } } })
          .expect(400);
      }
      await request(app).post('/api/backup/nas/host-key').send({ address: 'a,b' }).expect(400);
    });

    it('drops a host key sent with a non-SFTP NAS destination', async () => {
      stub.binary = { ...INSTALLED, connectorInstalled: true };
      stub.verify = { ok: true };
      const res = await request(app)
        .put('/api/backup/destination')
        .send({
          destination: { kind: 'nas', protocol: 'ftp', address: 'nas.local', user: 'u', hostKey: { algorithm: 'ssh-ed25519', key: HOST_KEY_BLOB } },
        })
        .expect(200);
      expect(res.body.settings.destination.hostKey).toBeUndefined();
    });

    it('POST /nas/host-key answers the graceful shape when nothing listens', async () => {
      const res = await request(app).post('/api/backup/nas/host-key').send({ address: '127.0.0.1', port: 1 }).expect(200);
      expect(res.body).toMatchObject({ ok: false, reason: 'network' });
      await request(app).post('/api/backup/nas/host-key').send({ address: '' }).expect(400);
    });

    it('refuses an unknown NAS protocol with 400 — SMB is not offered until measured (AC14)', async () => {
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'nas', protocol: 'smb', address: 'nas.local', user: 'u' } })
        .expect(400);
    });
  });

  describe('graceful shape with restic absent (AC1, AC5 of Task 4)', () => {
    it('answers 200 + reason on every endpoint', async () => {
      const status = await request(app).get('/api/backup/status').expect(200);
      expect(status.body.binary.installed).toBe(false);
      expect(status.body.binary.setupCommands.install).toBeTruthy();
      expect(status.body.ready).toBe(false);

      await request(app).post('/api/backup/binary/rescan').expect(200);
      await request(app).post('/api/backup/binary').send({ manualResticPath: null }).expect(200);

      const verify = await request(app).post('/api/backup/verify').expect(200);
      expect(verify.body.verify).toEqual({ ok: false, reason: 'binary-missing' });

      const enabled = await request(app).put('/api/backup/enabled').send({ enabled: true }).expect(200);
      expect(enabled.body.settings.enabled).toBe(false);

      const password = await request(app).get('/api/backup/password').expect(200);
      expect(password.body).toEqual({ reason: 'not-configured' });

      // Story 49.2's three. A refused run is 200 with a flag, not an error — the screen shows
      // guidance, not a banner.
      const run = await request(app).post('/api/backup/run').send({}).expect(200);
      expect(run.body).toMatchObject({ started: false, rejected: 'not-ready' });
      expect(run.body.run.status).toBe('idle');

      const cancel = await request(app).post('/api/backup/run/cancel').expect(200);
      expect(cancel.body.run.status).toBe('idle');

      const targets = await request(app)
        .put('/api/backup/targets')
        .send({ includeFileHistory: true })
        .expect(200);
      expect(targets.body.settings.includeFileHistory).toBe(true);
    });

    it('GET /status carries the runner state so a reconnecting browser catches up', async () => {
      const status = await request(app).get('/api/backup/status').expect(200);
      expect(status.body.run).toEqual({
        status: 'idle',
        report: { unclassified: [], ignored: [] },
      });
      // Story 49.3: the scheduler view rides along. With no interval armed there is no
      // nextDueAt, but the field itself is always present.
      expect(status.body.schedule).toEqual({});
      // The first-backup determination needs a remote round-trip and must NOT ride this
      // endpoint — the settings screen hits it every time it opens.
      expect(stub.listSnapshotsCalls()).toBe(0);
    });

    it('still saves a destination and reports the verification failure as a reason', async () => {
      const res = await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(200);
      expect(res.body.verify).toEqual({ ok: false, reason: 'binary-missing' });
      expect(res.body.settings.destination).toEqual({ kind: 'local', path: tmpDest });
    });

    // ISSUE-135: the wiped-home case. A fresh install pointed at the old destination must not
    // quietly create a second repository beside the one holding the owner's history.
    it('holds the save back when the destination already holds another machine’s repository', async () => {
      await fs.mkdir(path.join(tmpDest, 'hammoc', 'the-old-machine'), { recursive: true });

      const held = await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(200);
      expect(held.body.existingMachineIds).toEqual(['the-old-machine']);
      expect(held.body.settings.destination).toBeUndefined();
      // No round-trip was attempted — there is no configured destination to verify.
      expect(held.body.verify).toBeUndefined();

      const confirmed = await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest }, confirmNewIdentity: true })
        .expect(200);
      expect(confirmed.body.existingMachineIds).toBeUndefined();
      expect(confirmed.body.settings.destination).toEqual({ kind: 'local', path: tmpDest });
    });
  });

  describe('request validation', () => {
    it('rejects a malformed destination body', async () => {
      await request(app).put('/api/backup/destination').send({ destination: { kind: 'ftp' } }).expect(400);
      await request(app).put('/api/backup/enabled').send({ enabled: 'yes' }).expect(400);
    });

    it('rejects an out-of-enum schedule interval with 400 (Story 49.3 AC1)', async () => {
      // A malformed body is a format error, not a graceful-shape refusal — same line as
      // the `enabled` boolean above.
      await request(app).put('/api/backup/schedule').send({ interval: '90m' }).expect(400);
      await request(app).put('/api/backup/schedule').send({}).expect(400);
    });

    it('rejects a local destination that is not an existing directory', async () => {
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: path.join(tmpDest, 'nope') } })
        .expect(400);

      const filePath = path.join(tmpDest, 'a-file');
      await fs.writeFile(filePath, 'x', 'utf-8');
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: filePath } })
        .expect(400);
    });
  });

  describe('the password gate (AC3, hard constraint 6)', () => {
    beforeEach(() => {
      stub.binary = INSTALLED;
      stub.verify = { ok: true };
    });

    it('refuses to enable before the gate is acknowledged, and accepts after', async () => {
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(200);
      await backupSettingsService.markVerified();

      const refused = await request(app).put('/api/backup/enabled').send({ enabled: true }).expect(200);
      expect(refused.body.settings.enabled).toBe(false);
      // The refusal is readable off the summary itself — no separate reason enum is invented.
      expect(refused.body.settings.passwordAcknowledged).toBe(false);
      expect(refused.body.ready).toBe(false);

      await request(app).post('/api/backup/password/acknowledge').expect(200);
      const accepted = await request(app).put('/api/backup/enabled').send({ enabled: true }).expect(200);
      expect(accepted.body.settings.enabled).toBe(true);
      expect(accepted.body.ready).toBe(true);
    });
  });

  describe('secret-bearing surfaces are exactly two (AC3)', () => {
    beforeEach(() => {
      stub.binary = INSTALLED;
      stub.verify = { ok: true };
    });

    it('the creating destination save reveals the password; a re-save does not', async () => {
      const first = await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(200);
      expect(typeof first.body.password).toBe('string');
      expect(first.body.password.length).toBeGreaterThanOrEqual(40);

      const again = await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(200);
      expect(again.body.password).toBeUndefined();
    });

    it('GET /password re-reveals on explicit request only', async () => {
      const created = await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(200);

      const revealed = await request(app).get('/api/backup/password').expect(200);
      expect(revealed.body.password).toBe(created.body.password);
    });

    it('no other response path carries the password', async () => {
      const created = await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(200);
      const password: string = created.body.password;
      expect(password).toBeTruthy();

      // Every remaining surface, including the error path. A third secret-bearing endpoint
      // turns this red.
      const others = [
        await request(app).get('/api/backup/status'),
        await request(app).post('/api/backup/verify'),
        await request(app).post('/api/backup/binary/rescan'),
        await request(app).post('/api/backup/binary').send({ manualResticPath: null }),
        // Managed installs, on their failure path (the stub's default) — still secret-free.
        await request(app).post('/api/backup/binary/install'),
        await request(app).post('/api/backup/connector/install'),
        await request(app).post('/api/backup/password/acknowledge'),
        await request(app).put('/api/backup/enabled').send({ enabled: true }),
        await request(app).put('/api/backup/enabled').send({ enabled: 'bogus' }),
        await request(app).put('/api/backup/destination').send({ destination: { kind: 'ftp' } }),
        // Story 49.2's three, including their refusal paths. A third secret-bearing endpoint
        // turns this red rather than passing review.
        await request(app).post('/api/backup/run').send({}),
        await request(app).post('/api/backup/run').send({ acknowledgeFirstBackup: 'yes' }),
        await request(app).post('/api/backup/run/cancel'),
        await request(app).put('/api/backup/targets').send({ includeFileHistory: false }),
        await request(app)
          .put('/api/backup/targets')
          .send({ classification: { scope: 'global', name: 'config.json', decision: 'include' } }),
        // Story 49.3's one, plus its rejection path.
        await request(app).put('/api/backup/schedule').send({ interval: 'daily' }),
        await request(app).put('/api/backup/schedule').send({ interval: 'hourly' }),
        // Story 49.4's five read/restore/reconnect surfaces, including refusal paths.
        // NOTE the count change: password-carrying BODIES are now exactly THREE — the two
        // 49.1 response surfaces plus the reconnect REQUEST body (the owner types the stored
        // password back in; AC9). No response surface was added: the assertions below prove
        // the reconnect RESPONSE stays secret-free even though its request carried a secret.
        await request(app).get('/api/backup/snapshots'),
        await request(app).get('/api/backup/snapshots/diff?from=deadbeef&to=cafebabe'),
        await request(app).post('/api/backup/restore').send({ snapshotId: 'deadbeef', mode: 'folder' }),
        await request(app).post('/api/backup/restore/cancel'),
        await request(app)
          .post('/api/backup/reconnect')
          .send({ destination: { kind: 'local', path: tmpDest }, password }),
        await request(app).post('/api/backup/reconnect/discover').send({ path: tmpDest }),
        // Story 49.5's one, including the mismatch-ignored path.
        await request(app)
          .post('/api/backup/loss-alert/ack')
          .send({ fromId: 'deadbeef', toId: 'cafebabe' }),
        // RU-13.4 v2 #12's dismissal of the "check did not run" notice.
        await request(app).post('/api/backup/loss-detection-failure/dismiss').send({ since: 1 }),
        // Story 49.6's three. The maintenance guidance is the one to watch: it is exactly
        // where a password WOULD be convenient, and the <password> placeholder is the
        // designed refusal — the count of password-carrying bodies stays at three.
        await request(app).post('/api/backup/capacity/refresh'),
        await request(app).put('/api/backup/capacity/threshold').send({ warnBytes: 1024 }),
        await request(app).put('/api/backup/capacity/threshold').send({ warnBytes: 'huge' }),
        await request(app).get('/api/backup/maintenance-guidance'),
        // RU-13.4 v2 #29's disconnect — last, since it erases the password the others carry.
        await request(app).delete('/api/backup/destination'),
      ];

      for (const res of others) {
        expect(JSON.stringify(res.body)).not.toContain(password);
      }
    });

    it('GET /status never carries a secret, including S3 keys', async () => {
      await request(app)
        .put('/api/backup/destination')
        .send({
          destination: { kind: 's3', endpoint: 'e.example', bucket: 'bk' },
          s3AccessKeyId: 'AKIAEXAMPLEKEY',
          s3SecretAccessKey: 'super-secret-value',
        })
        .expect(200);

      const status = await request(app).get('/api/backup/status').expect(200);
      const body = JSON.stringify(status.body);
      expect(body).not.toContain('AKIAEXAMPLEKEY');
      expect(body).not.toContain('super-secret-value');
      expect(status.body.settings.hasCredentials).toBe(true);
    });
  });

  describe('PUT /targets (Story 49.2 AC1, AC2c)', () => {
    it('records an owner decision and withdraws it again', async () => {
      const included = await request(app)
        .put('/api/backup/targets')
        .send({ classification: { scope: 'global', name: 'mystery.json', decision: 'include' } })
        .expect(200);
      expect(included.body.settings.classificationDecisions.global).toEqual({
        'mystery.json': 'include',
      });
      expect(included.body.rejected).toBeUndefined();

      const withdrawn = await request(app)
        .put('/api/backup/targets')
        .send({ classification: { scope: 'global', name: 'mystery.json', decision: null } })
        .expect(200);
      // Withdrawing returns the entry to unclassified: left out again, reported again. That is
      // what "I take it back" has to mean.
      expect(withdrawn.body.settings.classificationDecisions.global).toEqual({});
    });

    it('refuses an include that would overturn a code constant', async () => {
      const res = await request(app)
        .put('/api/backup/targets')
        .send({ classification: { scope: 'global', name: 'config.json', decision: 'include' } })
        .expect(200);

      // Hard constraint 4 must not degrade into a settings toggle.
      expect(res.body.rejected).toBe('protected-entry');
      expect(res.body.settings.classificationDecisions.global).toEqual({});
    });

    it('refuses a name that is not a single top-level entry', async () => {
      for (const name of ['..', 'a/b', '']) {
        const res = await request(app)
          .put('/api/backup/targets')
          .send({ classification: { scope: 'project', name, decision: 'ignore' } })
          .expect(200);
        expect(res.body.rejected).toBe('invalid-name');
      }
    });
  });

  describe('PUT /schedule (Story 49.3 AC1)', () => {
    it('persists the interval and answers the secret-free summary', async () => {
      const saved = await request(app)
        .put('/api/backup/schedule')
        .send({ interval: '6h' })
        .expect(200);
      expect(saved.body.settings.schedule).toMatchObject({ interval: '6h', consecutiveFailures: 0 });

      // Round-trips through GET /status too — the persisted value, not an in-memory echo.
      const status = await request(app).get('/api/backup/status').expect(200);
      expect(status.body.settings.schedule.interval).toBe('6h');
    });

    it("'manual' is the off switch — no separate toggle exists", async () => {
      await request(app).put('/api/backup/schedule').send({ interval: 'daily' }).expect(200);
      const off = await request(app)
        .put('/api/backup/schedule')
        .send({ interval: 'manual' })
        .expect(200);
      expect(off.body.settings.schedule.interval).toBe('manual');
    });
  });

  // RU-13.5 v2 verify8 신규-B: "next due" is computed from the settings, and the screen keeps the
  // last view it was handed — so every answer that hands back changed settings carries the view.
  describe('settings answers carry the scheduler view', () => {
    beforeEach(async () => {
      stub.binary = INSTALLED;
      stub.verify = { ok: true };
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(200);
      await backupSettingsService.markVerified();
      await request(app).post('/api/backup/password/acknowledge').expect(200);
      await request(app).put('/api/backup/schedule').send({ interval: '6h' }).expect(200);
    });

    it('PUT /enabled answers the view of the state it leaves behind — on, then off', async () => {
      const on = await request(app).put('/api/backup/enabled').send({ enabled: true }).expect(200);
      expect(on.body.settings.enabled).toBe(true);
      expect(typeof on.body.schedule?.nextDueAt).toBe('number');

      const off = await request(app).put('/api/backup/enabled').send({ enabled: false }).expect(200);
      expect(off.body.settings.enabled).toBe(false);
      expect(off.body.schedule).toBeDefined();
      expect(off.body.schedule.nextDueAt).toBeUndefined();
    });

    // RU-13.4 v2 #29: the disconnect answers the status envelope of a destination-less state.
    it('DELETE /destination disconnects: no destination, off, no secrets, no next run', async () => {
      await request(app).put('/api/backup/enabled').send({ enabled: true }).expect(200);
      const before = await request(app).get('/api/backup/status').expect(200);
      expect(typeof before.body.schedule.nextDueAt).toBe('number');
      // Stands in for the repository restic created there (restic is stubbed here).
      await fs.mkdir(before.body.settings.repositoryPath, { recursive: true });

      const res = await request(app).delete('/api/backup/destination').expect(200);

      expect(res.body.settings.destination).toBeUndefined();
      expect(res.body.settings.enabled).toBe(false);
      expect(res.body.settings.hasCredentials).toBe(false);
      expect(res.body.settings.passwordAcknowledged).toBe(false);
      expect(res.body.settings.machineId).not.toBe(before.body.settings.machineId);
      expect(res.body.settings.schedule.interval).toBe('6h');
      expect(res.body.ready).toBe(false);
      expect(res.body.schedule).toEqual({});
      expect(await backupSettingsService.readCredentials()).toEqual({});
      // The repository folder is left as it is — no restic call, nothing deleted.
      await expect(fs.stat(before.body.settings.repositoryPath)).resolves.toBeTruthy();
      expect((await request(app).get('/api/backup/password').expect(200)).body).toEqual({ reason: 'not-configured' });
    });

    // RU-13.5 v2 verify11 #18: the save clears the stamp, then verifies. A schedule tick landing
    // between the two must not book a failure against the destination nor hold it off a cycle.
    it('a schedule tick between the save and its verification is not a failure', async () => {
      await request(app).put('/api/backup/enabled').send({ enabled: true }).expect(200);
      const otherDest = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-route-dest2-'));
      let answer!: () => void;
      const held = new Promise<void>((resolve) => {
        answer = resolve;
      });
      vi.mocked(resticService.verifyConnection).mockImplementationOnce(async (target) => {
        await held; // a slow NAS / S3 round-trip
        await backupSettingsService.markVerified(Date.now(), target);
        return { ok: true };
      });
      const scheduler = new BackupScheduleService({
        notify: { failureStreak: async () => {}, recovered: async () => {} },
      });
      try {
        const callsBefore = vi.mocked(resticService.verifyConnection).mock.calls.length;
        const saving = request(app)
          .put('/api/backup/destination')
          .send({ destination: { kind: 'local', path: otherDest } })
          .then((res) => res);
        await vi.waitFor(() =>
          expect(vi.mocked(resticService.verifyConnection).mock.calls.length).toBe(callsBefore + 1),
        );
        expect((await backupSettingsService.getSummary()).lastVerifiedAt).toBeUndefined();

        await scheduler.checkOnce(); // save → tick → verdict
        expect((await backupSettingsService.getSummary()).schedule.consecutiveFailures).toBe(0);
        expect((await scheduler.getState()).lastSkip).toBeUndefined();

        answer();
        expect((await saving).status).toBe(200);
        await scheduler.checkOnce(); // the next tick judges the verified, empty repository
        expect((await scheduler.getState()).lastSkip?.reason).toBe('first-backup-pending');
        expect((await backupSettingsService.getSummary()).schedule.consecutiveFailures).toBe(0);
      } finally {
        answer();
        scheduler.resetForTests();
        await fs.rm(otherDest, { recursive: true, force: true });
      }
    });

    // RU-13.5 v2 verify12 #18: the same gap through the AI conversation's save
    // (`hammoc_backup_set_destination`) — it used to save without verifying, leaving the
    // destination unjudged until a separate verify call, and a tick in between counted it.
    it('a schedule tick after the MCP tool saves a destination is not a failure either', async () => {
      await request(app).put('/api/backup/enabled').send({ enabled: true }).expect(200);
      const otherDest = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-route-dest3-'));
      const { registerBackupTools, HAMMOC_BACKUP_SET_DESTINATION_TOOL } = await import(
        '../../services/hammocMcpBackupTools.js'
      );
      const tools = new Map<string, (args: unknown, extra: unknown) => Promise<{ structuredContent?: Record<string, unknown> }>>();
      registerBackupTools({
        registerTool: (name: string, _config: unknown, handler: (args: unknown, extra: unknown) => Promise<never>) =>
          tools.set(name, handler),
      } as unknown as Parameters<typeof registerBackupTools>[0]);
      let answer!: () => void;
      const held = new Promise<void>((resolve) => {
        answer = resolve;
      });
      vi.mocked(resticService.verifyConnection).mockImplementationOnce(async (target) => {
        await held; // the round-trip has not answered yet when the tick lands
        await backupSettingsService.markVerified(Date.now(), target);
        return { ok: true };
      });
      const scheduler = new BackupScheduleService({
        notify: { failureStreak: async () => {}, recovered: async () => {} },
      });
      try {
        const callsBefore = vi.mocked(resticService.verifyConnection).mock.calls.length;
        const saving = tools.get(HAMMOC_BACKUP_SET_DESTINATION_TOOL)!({ kind: 'local', path: otherDest }, {});
        await vi.waitFor(
          () => expect(vi.mocked(resticService.verifyConnection).mock.calls.length).toBe(callsBefore + 1),
          { timeout: 2000 },
        );
        expect((await backupSettingsService.getSummary()).destination).toEqual({ kind: 'local', path: otherDest });
        expect((await backupSettingsService.getSummary()).lastVerifiedAt).toBeUndefined();

        await scheduler.checkOnce(); // save → tick → verdict
        expect((await backupSettingsService.getSummary()).schedule.consecutiveFailures).toBe(0);
        expect((await scheduler.getState()).lastSkip).toBeUndefined();

        answer();
        expect((await saving).structuredContent).toMatchObject({ saved: true, verify: { ok: true } });
        await scheduler.checkOnce(); // the next tick judges the verified, empty repository
        expect((await scheduler.getState()).lastSkip?.reason).toBe('first-backup-pending');
        expect((await backupSettingsService.getSummary()).schedule.consecutiveFailures).toBe(0);
      } finally {
        answer();
        scheduler.resetForTests();
        await fs.rm(otherDest, { recursive: true, force: true });
      }
    });

    // RU-13.5 v2 verify14 #18 (owner answer Q47 ⓐ): an S3 saved from the conversation has no keys
    // yet, so a tick before the owner fills the storage-credentials card is refused as not-ready
    // and counted. Once the card's save verifies that same repository, the first backup must not
    // wait out the 6h cycle — the failure stays counted, the suppression goes.
    it('a not-ready refusal before the credentials card stops holding the schedule once it verifies', async () => {
      await request(app).put('/api/backup/enabled').send({ enabled: true }).expect(200);
      const { registerBackupTools, HAMMOC_BACKUP_SET_DESTINATION_TOOL } = await import(
        '../../services/hammocMcpBackupTools.js'
      );
      const tools = new Map<string, (args: unknown, extra: unknown) => Promise<{ structuredContent?: Record<string, unknown> }>>();
      registerBackupTools({
        registerTool: (name: string, _config: unknown, handler: (args: unknown, extra: unknown) => Promise<never>) =>
          tools.set(name, handler),
      } as unknown as Parameters<typeof registerBackupTools>[0]);
      const s3 = { kind: 's3', endpoint: 'https://s3.example', bucket: 'bk' } as const;
      const scheduler = new BackupScheduleService({
        notify: { failureStreak: async () => {}, recovered: async () => {} },
      });
      try {
        const saved = await tools.get(HAMMOC_BACKUP_SET_DESTINATION_TOOL)!(s3, {});
        expect(saved.structuredContent).toMatchObject({ saved: true });
        expect((await backupSettingsService.getSummary()).hasCredentials).toBe(false);

        await scheduler.checkOnce(); // the card is not filled yet
        expect((await scheduler.getState()).lastSkip?.reason).toBe('not-ready');
        expect((await backupSettingsService.getSummary()).schedule.consecutiveFailures).toBe(1);

        await new Promise((resolve) => setTimeout(resolve, 5)); // the card is filled after the refusal
        vi.mocked(resticService.verifyConnection).mockImplementationOnce(async (target) => {
          await backupSettingsService.markVerified(Date.now(), target);
          return { ok: true };
        });
        await request(app)
          .put('/api/backup/destination')
          .send({ destination: s3, s3AccessKeyId: 'AKIAEXAMPLEKEY', s3SecretAccessKey: 'secret-value' })
          .expect(200);
        await request(app).post('/api/backup/password/acknowledge').expect(200);
        const verified = await backupSettingsService.getSummary();
        expect(typeof verified.lastVerifiedAt).toBe('number');

        await scheduler.checkOnce(); // the next tick, not the next cycle
        expect((await scheduler.getState()).lastSkip?.reason).toBe('first-backup-pending');
        expect((await backupSettingsService.getSummary()).schedule.consecutiveFailures).toBe(1);
      } finally {
        scheduler.resetForTests();
      }
    });

    it('PUT /destination answers the view too, matching the settings it returns', async () => {
      await request(app).put('/api/backup/enabled').send({ enabled: true }).expect(200);
      const otherDest = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-route-dest2-'));
      try {
        const saved = await request(app)
          .put('/api/backup/destination')
          .send({ destination: { kind: 'local', path: otherDest } })
          .expect(200);
        expect(saved.body.schedule).toBeDefined();
        expect(typeof saved.body.schedule.nextDueAt === 'number').toBe(saved.body.settings.enabled === true);
      } finally {
        await fs.rm(otherDest, { recursive: true, force: true });
      }
    });
  });

  describe('browse + restore routes (Story 49.4)', () => {
    beforeEach(async () => {
      stub.binary = INSTALLED;
      const { backupRunService } = await import('../../services/backupRunService.js');
      backupRunService.resetForTests();
    });

    it('GET /snapshots maps restic fields and judges foreign per snapshot', async () => {
      const machineId = (await backupSettingsService.getSummary()).machineId;
      stub.snapshots = [
        {
          id: 'a'.repeat(64),
          short_id: 'aaaaaaaa',
          time: '2026-09-14T10:00:00+09:00',
          hostname: machineId,
          paths: [path.join(tmpHome, '.claude', 'projects')],
          summary: { total_files_processed: 42, total_bytes_processed: 1234 },
        },
        {
          id: 'b'.repeat(64),
          short_id: 'bbbbbbbb',
          time: '2026-09-13T10:00:00+09:00',
          hostname: 'someone-else',
          paths: ['D:/other/home/.claude/projects'],
        },
      ];

      const res = await request(app).get('/api/backup/snapshots').expect(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.snapshots).toHaveLength(2);
      // Newest first; restic raw names do not leak into the shared shape.
      expect(res.body.snapshots[0]).toMatchObject({
        shortId: 'aaaaaaaa',
        foreign: false,
        sizeBytes: 1234,
        fileCount: 42,
      });
      expect(res.body.snapshots[0].short_id).toBeUndefined();
      expect(res.body.snapshots[1]).toMatchObject({ shortId: 'bbbbbbbb', foreign: true });
    });

    it('GET /snapshots/diff aggregates the stream and validates ids', async () => {
      stub.diffLines = [
        '{"message_type":"change","path":"/C/x/a","modifier":"+"}',
        '{"message_type":"change","path":"/C/x/b","modifier":"-"}',
        '{"message_type":"change","path":"/C/x/c","modifier":"M"}',
        '{"message_type":"statistics","changed_files":1}',
      ];
      const res = await request(app)
        .get('/api/backup/snapshots/diff?from=deadbeef&to=cafebabe')
        .expect(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.diff).toMatchObject({ added: 1, removed: 1, changed: 1, entriesTruncated: false });

      await request(app).get('/api/backup/snapshots/diff?from=deadbeef').expect(400);
      await request(app).get('/api/backup/snapshots/diff?from=nope!&to=cafebabe').expect(400);
    });

    it('POST /restore validates the body and passes refusals through gracefully', async () => {
      await request(app).post('/api/backup/restore').send({ mode: 'in-place' }).expect(400);
      await request(app)
        .post('/api/backup/restore')
        .send({ snapshotId: 'deadbeef', mode: 'sideways' })
        .expect(400);

      // Ready settings, but the snapshot does not exist — a graceful refusal, state untouched.
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(200);
      const res = await request(app)
        .post('/api/backup/restore')
        .send({ snapshotId: 'deadbeef', mode: 'folder', targetPath: path.join(tmpDest, 'out') })
        .expect(200);
      expect(res.body).toMatchObject({ started: false, rejected: 'snapshot-missing' });
      expect(res.body.run.status).toBe('idle');

      const cancel = await request(app).post('/api/backup/restore/cancel').expect(200);
      expect(cancel.body.run.status).toBe('idle');
    });

    it('POST /reconnect validates and forwards; discover lists local candidates', async () => {
      await request(app).post('/api/backup/reconnect').send({ password: 'x' }).expect(400);
      await request(app)
        .post('/api/backup/reconnect')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(400);

      const refused = await request(app)
        .post('/api/backup/reconnect')
        .send({ destination: { kind: 'local', path: tmpDest }, password: 'pw' })
        .expect(200);
      expect(refused.body).toMatchObject({ ok: false, rejected: 'machine-id-required' });

      await request(app).post('/api/backup/reconnect/discover').send({}).expect(400);
      await fs.mkdir(path.join(tmpDest, 'hammoc', 'machine-1'), { recursive: true });
      await fs.mkdir(path.join(tmpDest, 'hammoc', 'machine-2'), { recursive: true });
      const discovered = await request(app)
        .post('/api/backup/reconnect/discover')
        .send({ path: tmpDest })
        .expect(200);
      expect(discovered.body.candidates.sort()).toEqual(['machine-1', 'machine-2']);
    });

    it('GET /password carries machine id + repository path once configured (AC9)', async () => {
      stub.verify = { ok: true };
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(200);
      const res = await request(app).get('/api/backup/password').expect(200);
      expect(typeof res.body.password).toBe('string');
      expect(typeof res.body.machineId).toBe('string');
      expect(res.body.repositoryPath).toContain(res.body.machineId);
    });

    it('still has NO delete route — listing is read-only (hard constraint 1)', async () => {
      stub.snapshots = [{ id: 'a'.repeat(64) }];
      await request(app).delete('/api/backup/snapshots').expect(404);
      await request(app).delete(`/api/backup/snapshots/${'a'.repeat(64)}`).expect(404);
      await request(app).delete('/api/backup').expect(404);
    });
  });

  describe('mass-loss alert surface (Story 49.5)', () => {
    const ALERT = {
      fromId: 'deadbeef',
      toId: 'cafebabe',
      fromTime: 1_700_000_000_000,
      toTime: 1_700_100_000_000,
      removed: 9914,
      removedRatio: 0.99,
      detectedAt: 1_700_100_000_500,
      acknowledged: false,
    };

    it('GET /status carries the effective thresholds — defaults with no override on file', async () => {
      const status = await request(app).get('/api/backup/status').expect(200);
      expect(status.body.settings.lossThresholds).toEqual({
        removedMin: 500,
        ratioMin: 0.1,
        removedExtreme: 5000,
        cleanupAgeDays: 30,
      });
      expect(status.body.settings.lossAlert).toBeUndefined();
    });

    it('a recorded alert flows on /status — one round-trip draws the banner', async () => {
      await backupSettingsService.recordLossAlert(ALERT);
      const status = await request(app).get('/api/backup/status').expect(200);
      expect(status.body.settings.lossAlert).toEqual(ALERT);
      // No new remote round-trip was added to status (the 49.1 line, held).
      expect(stub.listSnapshotsCalls()).toBe(0);
    });

    it('POST /loss-alert/ack acknowledges the matching interval and persists it', async () => {
      await backupSettingsService.recordLossAlert(ALERT);
      const res = await request(app)
        .post('/api/backup/loss-alert/ack')
        .send({ fromId: 'deadbeef', toId: 'cafebabe' })
        .expect(200);
      expect(res.body.ignored).toBeUndefined();
      expect(res.body.settings.lossAlert.acknowledged).toBe(true);

      // Persisted, not in-memory: a fresh status read agrees (two browsers, one truth).
      const status = await request(app).get('/api/backup/status').expect(200);
      expect(status.body.settings.lossAlert.acknowledged).toBe(true);
    });

    it('ignores an interval mismatch — a stale banner cannot erase a newer alert', async () => {
      await backupSettingsService.recordLossAlert(ALERT);
      const res = await request(app)
        .post('/api/backup/loss-alert/ack')
        .send({ fromId: 'deadbeef', toId: 'feedf00d' })
        .expect(200);
      expect(res.body.ignored).toBe('interval-mismatch');
      expect(res.body.settings.lossAlert.acknowledged).toBe(false);
    });

    it('is idempotent — acknowledging twice stays acknowledged, no error', async () => {
      await backupSettingsService.recordLossAlert(ALERT);
      await request(app)
        .post('/api/backup/loss-alert/ack')
        .send({ fromId: 'deadbeef', toId: 'cafebabe' })
        .expect(200);
      const again = await request(app)
        .post('/api/backup/loss-alert/ack')
        .send({ fromId: 'deadbeef', toId: 'cafebabe' })
        .expect(200);
      expect(again.body.settings.lossAlert.acknowledged).toBe(true);
    });

    it('rejects a malformed ack body with 400 — format errors are not graceful shapes', async () => {
      await request(app).post('/api/backup/loss-alert/ack').send({}).expect(400);
      await request(app)
        .post('/api/backup/loss-alert/ack')
        .send({ fromId: 'not-hex!', toId: 'cafebabe' })
        .expect(400);
    });

    // RU-13.4 v2 #12 (verify3): only the owner takes the "check did not run" notice down.
    it('POST /loss-detection-failure/dismiss takes the named notice down and persists it', async () => {
      await backupSettingsService.recordLossDetectionFailure(1_000);
      const res = await request(app)
        .post('/api/backup/loss-detection-failure/dismiss')
        .send({ since: 1_000 })
        .expect(200);
      expect(res.body.ignored).toBeUndefined();
      expect(res.body.settings.lossDetectionFailure).toBeUndefined();
      const status = await request(app).get('/api/backup/status').expect(200);
      expect(status.body.settings.lossDetectionFailure).toBeUndefined();
    });

    it('ignores a dismissal naming another stretch, and rejects a malformed body', async () => {
      await backupSettingsService.recordLossDetectionFailure(1_000);
      const res = await request(app)
        .post('/api/backup/loss-detection-failure/dismiss')
        .send({ since: 999 })
        .expect(200);
      expect(res.body.ignored).toBe('stretch-mismatch');
      expect(res.body.settings.lossDetectionFailure).toEqual({ since: 1_000, lastAt: 1_000 });
      await request(app).post('/api/backup/loss-detection-failure/dismiss').send({}).expect(400);
      await request(app).post('/api/backup/loss-detection-failure/dismiss').send({ since: 'x' }).expect(400);
    });

    it('the same interval is not re-recorded; a new interval replaces the record', async () => {
      expect((await backupSettingsService.recordLossAlert(ALERT)).recorded).toBe(true);
      // Same interval, even after acknowledgement — refused, which is the no-re-notify basis.
      await backupSettingsService.acknowledgeLossAlert('deadbeef', 'cafebabe');
      expect((await backupSettingsService.recordLossAlert(ALERT)).recorded).toBe(false);

      const newer = { ...ALERT, fromId: 'cafebabe', toId: 'feedf00d' };
      expect((await backupSettingsService.recordLossAlert(newer)).recorded).toBe(true);
      const status = await request(app).get('/api/backup/status').expect(200);
      expect(status.body.settings.lossAlert.fromId).toBe('cafebabe');
      expect(status.body.settings.lossAlert.acknowledged).toBe(false);
    });

    it('threshold overrides in backup.json surface as the effective values', async () => {
      // The file-only advanced setting: written directly, no screen and no endpoint.
      const settingsPath = path.join(tmpHome, '.hammoc', 'backup.json');
      const raw = JSON.parse(await fs.readFile(settingsPath, 'utf-8').catch(() => '{}'));
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      const machineId = (await backupSettingsService.getSummary()).machineId;
      await fs.writeFile(
        settingsPath,
        JSON.stringify({ ...raw, machineId, lossThresholds: { removedMin: 3 } }),
        'utf-8',
      );
      const status = await request(app).get('/api/backup/status').expect(200);
      expect(status.body.settings.lossThresholds).toEqual({
        removedMin: 3,
        ratioMin: 0.1,
        removedExtreme: 5000,
        cleanupAgeDays: 30,
      });
    });
  });

  describe('capacity + maintenance guidance (Story 49.6)', () => {
    /** Open every readiness axis so measureNow gets past the gate. */
    const makeReady = async (): Promise<void> => {
      stub.binary = INSTALLED;
      stub.verify = { ok: true };
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(200);
      await backupSettingsService.acknowledgePassword();
      await backupSettingsService.markVerified();
    };

    it('POST /capacity/refresh refuses without measuring when backup is not ready', async () => {
      const res = await request(app).post('/api/backup/capacity/refresh').expect(200);
      expect(res.body.ok).toBe(false);
      expect(res.body.reason).toBe('not-ready');
      expect(stub.statsCallCount).toBe(0);
      // The summary still rides back — the screen redraws from the same envelope.
      expect(res.body.settings.machineId).toBeTruthy();
    });

    it('POST /capacity/refresh measures, persists, and /status carries it with zero remote calls', async () => {
      await makeReady();
      const res = await request(app).post('/api/backup/capacity/refresh').expect(200);
      expect(res.body.ok).toBe(true);
      expect(stub.statsCallCount).toBe(1);
      expect(res.body.settings.capacity.last.totalBytes).toBe(233_934);
      expect(res.body.settings.capacity.history).toHaveLength(1);

      stub.listSnapshotCallCount = 0;
      stub.statsCallCount = 0;
      const status = await request(app).get('/api/backup/status').expect(200);
      expect(status.body.settings.capacity.last.totalBytes).toBe(233_934);
      // Status carries PERSISTED values only — no stats, no listing (the 49.1 split, held).
      expect(stub.statsCallCount).toBe(0);
      expect(stub.listSnapshotsCalls()).toBe(0);
    });

    it('a failed measurement answers 200 + classified reason, previous state intact', async () => {
      await makeReady();
      await request(app).post('/api/backup/capacity/refresh').expect(200);
      stub.statsResult = {
        ok: false,
        reason: 'repo-locked',
        raw: { code: 11, stdout: '', stderr: '' },
      };
      const res = await request(app).post('/api/backup/capacity/refresh').expect(200);
      expect(res.body.ok).toBe(false);
      expect(res.body.reason).toBe('repo-locked');
      // The earlier measurement survives — a failed refresh erases nothing.
      expect(res.body.settings.capacity.last.totalBytes).toBe(233_934);
    });

    it('PUT /capacity/threshold sets, clears, and 400s malformed bodies', async () => {
      const set = await request(app)
        .put('/api/backup/capacity/threshold')
        .send({ warnBytes: 5_000_000_000 })
        .expect(200);
      expect(set.body.settings.capacityThresholds).toEqual({ warnBytes: 5_000_000_000 });

      const cleared = await request(app)
        .put('/api/backup/capacity/threshold')
        .send({ warnBytes: null })
        .expect(200);
      expect(cleared.body.settings.capacityThresholds).toEqual({});

      await request(app).put('/api/backup/capacity/threshold').send({}).expect(400);
      await request(app).put('/api/backup/capacity/threshold').send({ warnBytes: -1 }).expect(400);
      await request(app).put('/api/backup/capacity/threshold').send({ warnBytes: 1.5 }).expect(400);
      await request(app).put('/api/backup/capacity/threshold').send({ warnBytes: 'big' }).expect(400);
    });

    it('GET /maintenance-guidance answers not-ready without a destination', async () => {
      const res = await request(app).get('/api/backup/maintenance-guidance').expect(200);
      expect(res.body).toEqual({ ok: false, reason: 'not-ready' });
    });

    it('GET /maintenance-guidance ships the display-only strings — no password, no process', async () => {
      stub.binary = INSTALLED;
      stub.verify = { ok: true };
      const created = await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 'local', path: tmpDest } })
        .expect(200);
      const password: string = created.body.password;

      const res = await request(app).get('/api/backup/maintenance-guidance').expect(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.guidance.repositoryPath).toContain('hammoc');
      const text = JSON.stringify(res.body);
      // The cleanup commands exist ONLY as text here (hard constraint 1)…
      expect(text).toContain('restic forget');
      expect(text).toContain('restic prune');
      expect(text).toContain('restic unlock');
      // …and the password is a placeholder, never the value (the three-surface count holds).
      expect(text).toContain('<password>');
      expect(text).not.toContain(password);
      // Read-only: no wrapper traffic at all.
      expect(stub.statsCallCount).toBe(0);
      expect(stub.listSnapshotsCalls()).toBe(0);
    });

    it('still has NO delete or cleanup route (hard constraint 1, re-pinned for 49.6)', async () => {
      await request(app).delete('/api/backup/capacity').expect(404);
      await request(app).post('/api/backup/forget').expect(404);
      await request(app).post('/api/backup/prune').expect(404);
      await request(app).post('/api/backup/unlock').expect(404);
      await request(app).post('/api/backup/maintenance-guidance').expect(404); // GET-only
    });
  });
  describe('setup assistant input card (Story BS-39)', () => {
    it('reads the pending card for a session and takes it down only with the current id', async () => {
      const { backupSetupInputLedger } = await import('../../services/backupSetupService.js');
      backupSetupInputLedger.resetForTests();
      const empty = await request(app).get('/api/backup/setup-input/sess-a').expect(200);
      expect(empty.body).toEqual({ sessionId: 'sess-a', request: null });

      const pending = backupSetupInputLedger.request('sess-a', 'storage-credentials');
      const read = await request(app).get('/api/backup/setup-input/sess-a').expect(200);
      expect(read.body.request).toMatchObject({ id: pending.id, kind: 'storage-credentials' });
      await request(app).get('/api/backup/setup-input/sess-b').expect(200, { sessionId: 'sess-b', request: null });

      const stale = await request(app).post('/api/backup/setup-input/sess-a/resolve').send({ id: 'old' }).expect(200);
      expect(stale.body.request).toMatchObject({ id: pending.id });
      await request(app).post('/api/backup/setup-input/sess-a/resolve').send({}).expect(400);
      const cleared = await request(app).post('/api/backup/setup-input/sess-a/resolve').send({ id: pending.id }).expect(200);
      expect(cleared.body).toEqual({ sessionId: 'sess-a', request: null });
    });

    // RU-13.5 v2 #21: the verdict of a save made from a card is read back by every viewer.
    it('a card save that fails its check pins the reason on that card; a stale card id marks nothing', async () => {
      const { backupSetupInputLedger } = await import('../../services/backupSetupService.js');
      backupSetupInputLedger.resetForTests();
      const s3 = { kind: 's3', endpoint: 'https://s3.example', bucket: 'bk' };
      await request(app).put('/api/backup/destination').send({ destination: s3 }).expect(200);
      const pending = backupSetupInputLedger.request('sess-a', 'storage-credentials');
      stub.verify = { ok: false, reason: 'credentials-rejected' };

      await request(app)
        .put('/api/backup/destination')
        .send({ destination: s3, s3AccessKeyId: 'AK', s3SecretAccessKey: 'SK', setupInput: { sessionId: 'sess-a', requestId: pending.id } })
        .expect(200);
      const read = await request(app).get('/api/backup/setup-input/sess-a').expect(200);
      expect(read.body.request).toMatchObject({ id: pending.id, lastFailure: 'credentials-rejected' });
      expect(JSON.stringify(read.body)).not.toContain('SK');

      const newer = backupSetupInputLedger.request('sess-a', 'storage-credentials');
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: s3, s3AccessKeyId: 'AK', s3SecretAccessKey: 'SK', setupInput: { sessionId: 'sess-a', requestId: pending.id } })
        .expect(200);
      const after = await request(app).get('/api/backup/setup-input/sess-a').expect(200);
      expect(after.body.request).toEqual({ id: newer.id, kind: 'storage-credentials', requestedAt: newer.requestedAt });
    });

    // RU-13.4 v2 #30: a card is bound to the destination already saved.
    it('a disconnect takes down the card it orphans', async () => {
      const { backupSetupInputLedger } = await import('../../services/backupSetupService.js');
      backupSetupInputLedger.resetForTests();
      await request(app).put('/api/backup/destination').send({ destination: { kind: 'local', path: tmpDest } }).expect(200);
      backupSetupInputLedger.request('sess-a', 'repository-password');

      await request(app).delete('/api/backup/destination').expect(200);

      await request(app).get('/api/backup/setup-input/sess-a').expect(200, { sessionId: 'sess-a', request: null });
    });

    it('a save onto a local folder takes down the storage-credentials card and keeps the password card', async () => {
      const { backupSetupInputLedger } = await import('../../services/backupSetupService.js');
      backupSetupInputLedger.resetForTests();
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 's3', endpoint: 'https://s3.example', bucket: 'bk' } })
        .expect(200);
      backupSetupInputLedger.request('sess-a', 'storage-credentials');
      const password = backupSetupInputLedger.request('sess-b', 'repository-password');

      await request(app).put('/api/backup/destination').send({ destination: { kind: 'local', path: tmpDest } }).expect(200);

      await request(app).get('/api/backup/setup-input/sess-a').expect(200, { sessionId: 'sess-a', request: null });
      const kept = await request(app).get('/api/backup/setup-input/sess-b').expect(200);
      expect(kept.body.request).toMatchObject({ id: password.id, kind: 'repository-password' });
    });

    it('the Hami destination tool saving a local folder takes the storage-credentials card down too', async () => {
      const { backupSetupInputLedger } = await import('../../services/backupSetupService.js');
      const { registerBackupTools, HAMMOC_BACKUP_SET_DESTINATION_TOOL } = await import('../../services/hammocMcpBackupTools.js');
      backupSetupInputLedger.resetForTests();
      const tools = new Map<string, (args: unknown, extra: unknown) => Promise<{ structuredContent?: Record<string, unknown> }>>();
      registerBackupTools({
        registerTool: (name: string, _config: unknown, handler: (args: unknown, extra: unknown) => Promise<never>) =>
          tools.set(name, handler),
      } as unknown as Parameters<typeof registerBackupTools>[0]);
      await tools.get(HAMMOC_BACKUP_SET_DESTINATION_TOOL)!({ kind: 's3', endpoint: 'https://s3.example', bucket: 'bk' }, {});
      backupSetupInputLedger.request('sess-a', 'storage-credentials');

      const saved = await tools.get(HAMMOC_BACKUP_SET_DESTINATION_TOOL)!({ kind: 'local', path: tmpDest }, {});

      expect(saved.structuredContent).toMatchObject({ saved: true });
      await request(app).get('/api/backup/setup-input/sess-a').expect(200, { sessionId: 'sess-a', request: null });
    });

    it('a reconnect that adopts a local repository takes the storage-credentials card down', async () => {
      const { backupSetupInputLedger } = await import('../../services/backupSetupService.js');
      backupSetupInputLedger.resetForTests();
      await request(app)
        .put('/api/backup/destination')
        .send({ destination: { kind: 's3', endpoint: 'https://s3.example', bucket: 'bk' } })
        .expect(200);
      backupSetupInputLedger.request('sess-a', 'storage-credentials');
      // Stands in for the adopted reconnect's settings write (restic is stubbed here).
      vi.mocked(resticService.reconnectRepository).mockImplementationOnce(async (req) => {
        const { summary } = await backupSettingsService.setDestination(req.destination, undefined, { confirmNewIdentity: true });
        return { ok: true, settings: summary, snapshotCount: 1 };
      });

      await request(app)
        .post('/api/backup/reconnect')
        .send({ destination: { kind: 'local', path: tmpDest }, password: 'pw-from-the-old-machine', machineId: 'adopted' })
        .expect(200);

      await request(app).get('/api/backup/setup-input/sess-a').expect(200, { sessionId: 'sess-a', request: null });
    });
  });
});
