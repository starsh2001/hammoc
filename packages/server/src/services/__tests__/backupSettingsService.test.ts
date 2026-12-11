/**
 * Story 49.1: backupSettingsService — persistence, secret projection, machine identity,
 * the password gate, and the repository path convention.
 *
 * Every test redirects the home root with HAMMOC_HOME_OVERRIDE to its own tmp directory, so the
 * suite never touches the real `~/.hammoc` (AC8). There is no remote destination anywhere here
 * and no restic process is created.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import type { BackupBinaryStatus } from '@hammoc/shared';
import {
  backupSettingsService,
  buildRepositoryPath,
  hasRequiredCredentials,
  isBackupReady,
  snapshotPathEvidenceMatches,
  BackupSettingsCorruptError,
} from '../backupSettingsService.js';

/**
 * Logger capture for the no-secret-in-logs assertion (AC3).
 *
 * It has to be a module mock, not a spy: the service binds its logger at import time, so a spy
 * installed inside a test observes nothing and the assertion passes over an empty array — a
 * guard that does not guard. Spying on console or process.stdout does not work either, because
 * vitest has already replaced console and routes output to its reporter rather than the stream.
 */
const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => {
    const record = (message: string, ...args: unknown[]) =>
      logLines.push([message, ...args].map(String).join(' '));
    return { error: record, warn: record, info: record, debug: record, verbose: record };
  },
}));

/** Fixed base instant for capacity measurements (Story 49.6) — arithmetic stays readable. */
const NOW_BASE = Date.UTC(2026, 8, 1);

const readyBinary: BackupBinaryStatus = {
  installed: true,
  versionSupported: true,
  minVersion: '0.14.0',
  setupCommands: { install: 'winget install --id restic.restic -e' },
};

describe('backupSettingsService', () => {
  let tmpHome: string;
  const settingsPath = () => path.join(tmpHome, '.hammoc', 'backup.json');
  const credentialsPath = () => path.join(tmpHome, '.hammoc', 'backup-credentials.json');

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-svc-home-'));
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
    backupSettingsService.resetCacheForTests();
    logLines.length = 0;
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    backupSettingsService.resetCacheForTests();
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  describe('home isolation (AC8)', () => {
    it('writes under the override, not the real home', async () => {
      await backupSettingsService.ensureSettings();
      await expect(fs.stat(settingsPath())).resolves.toBeTruthy();
      expect(settingsPath().startsWith(tmpHome)).toBe(true);
    });
  });

  describe('machine identity (AC4)', () => {
    it('mints once and never again', async () => {
      const first = await backupSettingsService.getMachineId();
      expect(first).toMatch(/^[0-9a-f-]{36}$/);

      backupSettingsService.resetCacheForTests();
      const second = await backupSettingsService.getMachineId();
      expect(second).toBe(first);
    });

    it('refuses to regenerate when the settings file is unreadable', async () => {
      await backupSettingsService.ensureSettings();
      await fs.writeFile(settingsPath(), '{ this is not json', 'utf-8');
      backupSettingsService.resetCacheForTests();

      // Silently treating a corrupt file as absent would mint a new id and orphan the
      // repository — at the moment a restore is most likely needed.
      await expect(backupSettingsService.ensureSettings()).rejects.toBeInstanceOf(
        BackupSettingsCorruptError,
      );
    });

    it('matchesThisMachine is fail-closed', async () => {
      const mine = await backupSettingsService.getMachineId();
      expect(await backupSettingsService.matchesThisMachine(mine)).toBe(true);
      expect(await backupSettingsService.matchesThisMachine('some-other-machine')).toBe(false);
      // Unknown identity is exactly what hard constraint 3 refuses. Each absence gets its own
      // case so "unknown treated as a match" cannot slip back in untested.
      expect(await backupSettingsService.matchesThisMachine(undefined)).toBe(false);
      expect(await backupSettingsService.matchesThisMachine(null)).toBe(false);
      expect(await backupSettingsService.matchesThisMachine('')).toBe(false);
    });
  });

  describe('same-machine judgment + reconnect adoption (Story 49.4 AC3/AC9)', () => {
    it('path evidence: a snapshot path under the current home matches, prefix tricks do not', () => {
      const home = 'C:\\Users\\owner';
      expect(snapshotPathEvidenceMatches(['C:\\Users\\owner\\.claude\\projects'], home)).toBe(true);
      // Windows folds case (the projectSlugKey reason).
      expect(snapshotPathEvidenceMatches(['c:\\users\\OWNER\\.hammoc'], home)).toBe(
        process.platform === 'win32',
      );
      // `C:\Users\owner` must not claim `C:\Users\owner-two` — separator-appended compare.
      expect(snapshotPathEvidenceMatches(['C:\\Users\\owner-two\\.hammoc'], home)).toBe(false);
      expect(snapshotPathEvidenceMatches(['D:\\elsewhere\\.hammoc'], home)).toBe(false);
      // Fail-closed on absence.
      expect(snapshotPathEvidenceMatches([], home)).toBe(false);
      expect(snapshotPathEvidenceMatches(undefined, home)).toBe(false);
    });

    it('isSnapshotFromThisMachine requires BOTH host identity and path evidence', async () => {
      const mine = await backupSettingsService.getMachineId();
      const homePath = (p: string) => path.join(tmpHome, p);

      expect(
        await backupSettingsService.isSnapshotFromThisMachine({
          hostname: mine,
          paths: [homePath('.claude/projects')],
        }),
      ).toBe(true);
      // Right id, wrong home: the "same machine id, different home" forgery is refused —
      // hard constraint 3's stated reason is about paths.
      expect(
        await backupSettingsService.isSnapshotFromThisMachine({
          hostname: mine,
          paths: ['D:/someone/else/.claude/projects'],
        }),
      ).toBe(false);
      // Right home, wrong id.
      expect(
        await backupSettingsService.isSnapshotFromThisMachine({
          hostname: 'other-machine',
          paths: [homePath('.claude/projects')],
        }),
      ).toBe(false);
      // Fail-closed.
      expect(await backupSettingsService.isSnapshotFromThisMachine({})).toBe(false);
    });

    // RU-13.4 v2 verify17 신규-C: a pass reading back a round's repository judges against the
    // identity the round ran under — a reconnect adopted meanwhile must not make it foreign.
    it("isSnapshotFromThisMachine judges against a round's machine id when one is handed in", async () => {
      const mine = await backupSettingsService.getMachineId();
      const homePath = (p: string) => path.join(tmpHome, p);
      const paths = [homePath('.claude/projects')];

      expect(
        await backupSettingsService.isSnapshotFromThisMachine({ hostname: 'round-machine', paths }, 'round-machine'),
      ).toBe(true);
      // The id configured now does not stand in for the round's.
      expect(
        await backupSettingsService.isSnapshotFromThisMachine({ hostname: mine, paths }, 'round-machine'),
      ).toBe(false);
      // Path evidence is still required, and an absent host still refuses.
      expect(
        await backupSettingsService.isSnapshotFromThisMachine(
          { hostname: 'round-machine', paths: ['D:/someone/else/.claude/projects'] },
          'round-machine',
        ),
      ).toBe(false);
      expect(await backupSettingsService.isSnapshotFromThisMachine({ paths }, 'round-machine')).toBe(false);
    });

    it('adoptReconnected persists destination + machine id + password and opens the gate', async () => {
      const dest = { kind: 'local' as const, path: tmpHome };
      const summary = await backupSettingsService.adoptReconnected({
        destination: dest,
        machineId: 'adopted-machine-id',
        password: 'the-stored-copy',
      });
      expect(summary.machineId).toBe('adopted-machine-id');
      expect(summary.destination).toEqual(dest);
      expect(summary.passwordAcknowledged).toBe(true);
      expect(typeof summary.lastVerifiedAt).toBe('number');
      expect(summary.enabled).toBe(false); // untouched — reconnecting arms nothing
      // The cache followed the adoption, so subsequent env builds use the adopted id.
      expect(await backupSettingsService.getMachineId()).toBe('adopted-machine-id');
      expect(await backupSettingsService.revealPassword()).toBe('the-stored-copy');
    });

    it('discoverLocalMachineIds lists directories under <path>/hammoc, empty on absence', async () => {
      expect(await backupSettingsService.discoverLocalMachineIds(tmpHome)).toEqual([]);
      await fs.mkdir(path.join(tmpHome, 'hammoc', 'id-one'), { recursive: true });
      await fs.mkdir(path.join(tmpHome, 'hammoc', 'id-two'), { recursive: true });
      await fs.writeFile(path.join(tmpHome, 'hammoc', 'stray-file'), 'x', 'utf-8');
      const found = await backupSettingsService.discoverLocalMachineIds(tmpHome);
      expect(found.sort()).toEqual(['id-one', 'id-two']); // files are not candidates
    });
  });

  describe('minting a second identity beside an existing repository (ISSUE-135)', () => {
    const dest = () => ({ kind: 'local' as const, path: tmpHome });

    it('holds the save back and names the candidates instead of minting', async () => {
      await fs.mkdir(path.join(tmpHome, 'hammoc', 'the-old-machine'), { recursive: true });

      const result = await backupSettingsService.setDestination(dest());

      expect(result.existingMachineIds).toEqual(['the-old-machine']);
      expect(result.generatedPassword).toBeUndefined();
      // Nothing persisted: no destination, no password. This is what keeps the old repository
      // reachable — the owner can still adopt it.
      expect(result.summary.destination).toBeUndefined();
      expect(await backupSettingsService.revealPassword()).toBeUndefined();
    });

    it('proceeds once the owner confirms a new repository is what they meant', async () => {
      await fs.mkdir(path.join(tmpHome, 'hammoc', 'the-old-machine'), { recursive: true });

      const result = await backupSettingsService.setDestination(dest(), undefined, {
        confirmNewIdentity: true,
      });

      expect(result.existingMachineIds).toBeUndefined();
      expect(typeof result.generatedPassword).toBe('string');
      expect(result.summary.destination).toEqual(dest());
    });

    it('stays silent when the only repository there belongs to this machine', async () => {
      const mine = await backupSettingsService.getMachineId();
      await fs.mkdir(path.join(tmpHome, 'hammoc', mine), { recursive: true });

      const result = await backupSettingsService.setDestination(dest());

      expect(result.existingMachineIds).toBeUndefined();
      expect(typeof result.generatedPassword).toBe('string');
    });

    it('stays silent on a re-save, where no new identity is being created', async () => {
      await backupSettingsService.setDestination(dest());
      await fs.mkdir(path.join(tmpHome, 'hammoc', 'someone-else'), { recursive: true });

      const again = await backupSettingsService.setDestination(dest());

      expect(again.existingMachineIds).toBeUndefined();
      expect(again.summary.destination).toEqual(dest());
    });

    it('never prompts for S3 — listing a bucket is a remote round-trip', async () => {
      await fs.mkdir(path.join(tmpHome, 'hammoc', 'the-old-machine'), { recursive: true });

      const result = await backupSettingsService.setDestination({
        kind: 's3',
        endpoint: 'https://s3.example',
        bucket: 'b',
      });

      expect(result.existingMachineIds).toBeUndefined();
      expect(typeof result.generatedPassword).toBe('string');
    });
  });

  describe('disconnecting the destination (RU-13.4 v2 #29)', () => {
    const s3 = { kind: 's3' as const, endpoint: 'https://s3.example', bucket: 'b' };
    const nas = { kind: 'nas' as const, protocol: 'ftp' as const, address: 'nas.local', user: 'u', path: '/backups' };

    it('erases the destination and every stored secret, switches off, and mints a new machine id', async () => {
      await backupSettingsService.setDestination(s3, { s3AccessKeyId: 'AKIAKEY', s3SecretAccessKey: 'secret-value' });
      await backupSettingsService.acknowledgePassword();
      await backupSettingsService.markVerified();
      await backupSettingsService.setEnabled(true, readyBinary);
      await backupSettingsService.setScheduleInterval('daily');
      await backupSettingsService.recordRunOutcome('failure');
      await backupSettingsService.recordRunOutcome('success');
      await backupSettingsService.recordRunOutcome('failure');
      await backupSettingsService.setClassificationDecision('global', 'notes', 'include');
      const before = await backupSettingsService.getSummary();
      expect(before.enabled).toBe(true);
      expect(before.schedule.lastSuccessAt).toBeDefined();

      const summary = await backupSettingsService.disconnectDestination();

      expect(await backupSettingsService.readCredentials()).toEqual({});
      const secrets = await fs.readFile(credentialsPath(), 'utf-8');
      expect(secrets).not.toContain('AKIAKEY');
      expect(secrets).not.toContain('secret-value');
      expect(summary.destination).toBeUndefined();
      expect(summary.repositoryPath).toBeUndefined();
      expect(summary.lastVerifiedAt).toBeUndefined();
      expect(summary.enabled).toBe(false);
      expect(summary.hasCredentials).toBe(false);
      expect(summary.passwordAcknowledged).toBe(false);
      expect(await backupSettingsService.revealPassword()).toBeUndefined();
      // A new identity, on disk and in the cache alike.
      expect(summary.machineId).not.toBe(before.machineId);
      expect(await backupSettingsService.getMachineId()).toBe(summary.machineId);
      const onDisk = JSON.parse(await fs.readFile(settingsPath(), 'utf-8'));
      expect(onDisk.machineId).toBe(summary.machineId);
      expect(onDisk.destination).toBeUndefined();
      // The person's choices and the failure record stay; the old repository's success goes.
      expect(summary.schedule).toEqual({ interval: 'daily', consecutiveFailures: 1 });
      expect(summary.classificationDecisions.global).toEqual({ notes: 'include' });
      // The repository the stamp vouched for is remembered as seen (#16).
      expect(onDisk.confirmedRepositories).toContain(buildRepositoryPath(s3, before.machineId));
    });

    it('a save of the same local folder afterwards finds the old repository as an existing one', async () => {
      const dest = { kind: 'local' as const, path: tmpHome };
      await backupSettingsService.setDestination(dest);
      const oldId = await backupSettingsService.getMachineId();
      await fs.mkdir(path.join(tmpHome, 'hammoc', oldId), { recursive: true });

      await backupSettingsService.disconnectDestination();
      const again = await backupSettingsService.setDestination(dest);

      // The ISSUE-135 prompt — reconnect to the old repository, or start a new one — not a new
      // password silently aimed at the old repository's path.
      expect(again.existingMachineIds).toEqual([oldId]);
      expect(again.generatedPassword).toBeUndefined();
      expect(again.summary.destination).toBeUndefined();
    });

    it('a round that started before the disconnect does not credit its success', async () => {
      await backupSettingsService.setDestination(s3, { s3AccessKeyId: 'k', s3SecretAccessKey: 's' });
      const start = await backupSettingsService.readRoundStart();
      await backupSettingsService.recordRunOutcome('failure');

      await backupSettingsService.disconnectDestination();
      await backupSettingsService.recordRunOutcome('success', start.key);

      const summary = await backupSettingsService.getSummary();
      expect(summary.schedule.lastSuccessAt).toBeUndefined();
      expect(summary.schedule.consecutiveFailures).toBe(0);
      // The round kept the key it read at its start.
      expect(start.key?.credentials.s3AccessKeyId).toBe('k');
    });

    it('a save of another destination kind erases the secrets that kind does not use', async () => {
      await backupSettingsService.setDestination(s3, { s3AccessKeyId: 'AKIAKEY', s3SecretAccessKey: 'secret-value' });
      const password = await backupSettingsService.revealPassword();

      await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      expect(await backupSettingsService.readCredentials()).toEqual({ repositoryPassword: password });

      await backupSettingsService.setDestination(nas, { nasPassword: 'nas-pw' });
      await backupSettingsService.setDestination(s3, { s3AccessKeyId: 'AKIAKEY2', s3SecretAccessKey: 'secret-2' });
      expect(await backupSettingsService.readCredentials()).toEqual({
        repositoryPassword: password,
        s3AccessKeyId: 'AKIAKEY2',
        s3SecretAccessKey: 'secret-2',
      });

      await backupSettingsService.setDestination(nas, { nasPassword: 'nas-pw' });
      expect(await backupSettingsService.readCredentials()).toEqual({ repositoryPassword: password, nasPassword: 'nas-pw' });
    });

    it('a reconnect to another destination kind erases the secrets that kind does not use', async () => {
      await backupSettingsService.setDestination(s3, { s3AccessKeyId: 'AKIAKEY', s3SecretAccessKey: 'secret-value' });

      await backupSettingsService.adoptReconnected({
        destination: { kind: 'local', path: tmpHome },
        machineId: 'the-old-machine',
        password: 'stored-password',
      });

      expect(await backupSettingsService.readCredentials()).toEqual({ repositoryPassword: 'stored-password' });
    });
  });

  describe('repository path convention (hard constraint 2)', () => {
    it('shapes local and S3 repositories', () => {
      expect(buildRepositoryPath({ kind: 'local', path: '/mnt/backup' }, 'abc-123')).toBe(
        path.join('/mnt/backup', 'hammoc', 'abc-123'),
      );
      expect(
        buildRepositoryPath({ kind: 's3', endpoint: 's3.example.com', bucket: 'bk' }, 'abc-123'),
      ).toBe('s3:s3.example.com/bk/hammoc/abc-123');
      expect(
        buildRepositoryPath(
          { kind: 's3', endpoint: 'https://s3.example.com/', bucket: 'bk', prefix: '/team/' },
          'abc-123',
        ),
      ).toBe('s3:https://s3.example.com/bk/team/hammoc/abc-123');
      // A plain-HTTP endpoint keeps its scheme: restic treats scheme-less `s3:host/…` as HTTPS.
      expect(
        buildRepositoryPath({ kind: 's3', endpoint: 'http://nas.lan:9000', bucket: 'bk' }, 'abc-123'),
      ).toBe('s3:http://nas.lan:9000/bk/hammoc/abc-123');
      // Story BS-23: NAS rides the rclone backend under the one fixed remote name.
      expect(
        buildRepositoryPath(
          { kind: 'nas', protocol: 'ftp', address: 'nas.local', user: 'u', path: '/backups' },
          'abc-123',
        ),
      ).toBe('rclone:hammocnas:/backups/hammoc/abc-123');
    });

    it('surfaces the repository path only once a destination exists', async () => {
      let summary = await backupSettingsService.getSummary();
      // Not an empty string — the screen must be able to tell "unconfigured" from
      // "configured with a blank path".
      expect(summary.repositoryPath).toBeUndefined();
      expect(summary.destination).toBeUndefined();

      await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      summary = await backupSettingsService.getSummary();
      expect(summary.repositoryPath).toBe(path.join(tmpHome, 'hammoc', summary.machineId));
    });
  });

  describe('secret handling (AC2, AC3)', () => {
    it('keeps secrets out of the summary projection entirely', async () => {
      const { generatedPassword } = await backupSettingsService.setDestination(
        { kind: 's3', endpoint: 'e.example', bucket: 'bk' },
        { s3AccessKeyId: 'AKIAEXAMPLEKEY', s3SecretAccessKey: 'super-secret-value' },
      );
      expect(generatedPassword).toBeTruthy();

      const serialized = JSON.stringify(await backupSettingsService.getSummary());
      expect(serialized).not.toContain(generatedPassword!);
      expect(serialized).not.toContain('AKIAEXAMPLEKEY');
      expect(serialized).not.toContain('super-secret-value');
      expect(serialized).not.toContain('repositoryPassword');
    });

    it('stores secrets in their own file, and the non-secret file holds none', async () => {
      const { generatedPassword } = await backupSettingsService.setDestination(
        { kind: 's3', endpoint: 'e.example', bucket: 'bk' },
        { s3AccessKeyId: 'AKIAEXAMPLEKEY', s3SecretAccessKey: 'super-secret-value' },
      );

      // The split is what lets 49.2 exclude one filename instead of redacting fields.
      const body = await fs.readFile(settingsPath(), 'utf-8');
      expect(body).not.toContain(generatedPassword!);
      expect(body).not.toContain('AKIAEXAMPLEKEY');
      expect(body).not.toContain('super-secret-value');

      const secrets = await fs.readFile(credentialsPath(), 'utf-8');
      expect(secrets).toContain(generatedPassword!);
      expect(secrets).toContain('AKIAEXAMPLEKEY');
    });

    it('mints the password once — a re-save does not produce a second reveal', async () => {
      const first = await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      expect(first.generatedPassword).toBeTruthy();

      const second = await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      expect(second.generatedPassword).toBeUndefined();
      expect(await backupSettingsService.revealPassword()).toBe(first.generatedPassword);
    });

    it('a re-minted password closes the gate again', async () => {
      await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      await backupSettingsService.acknowledgePassword();
      const kept = await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      // Same password, so the acknowledgement stands.
      expect(kept.summary.passwordAcknowledged).toBe(true);

      // backup.json survives, the secret file does not (49.2 backs up the one and not the other).
      await fs.rm(credentialsPath());
      const reminted = await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      expect(reminted.generatedPassword).toBeTruthy();
      expect(reminted.summary.passwordAcknowledged).toBe(false);
    });

    it('generates a high-entropy password', async () => {
      const { generatedPassword } = await backupSettingsService.setDestination({
        kind: 'local',
        path: tmpHome,
      });
      // 32 random bytes in base64url. Readability is not a goal — the gate forces external storage.
      expect(generatedPassword!.length).toBeGreaterThanOrEqual(40);
      expect(generatedPassword!).toMatch(/^[A-Za-z0-9_-]+$/);
    });

    it('never writes a password to the log (AC3), including on the error path', async () => {
      const { generatedPassword } = await backupSettingsService.setDestination({
        kind: 'local',
        path: tmpHome,
      });
      await backupSettingsService.acknowledgePassword();
      await backupSettingsService.setEnabled(true, readyBinary);
      await backupSettingsService.markVerified();
      await backupSettingsService.clearVerified();
      // Error path: hardening a path that cannot exist makes the warn branch fire.
      await backupSettingsService.setManualResticPath(path.join(tmpHome, 'restic'));

      // Lower bound — an empty capture would satisfy the loop below trivially.
      expect(logLines.length).toBeGreaterThan(0);
      for (const line of logLines) {
        expect(line).not.toContain(generatedPassword!);
      }
    });
  });

  describe('credential completeness (AC2)', () => {
    it('local needs only the password; s3 needs the key pair too', () => {
      expect(hasRequiredCredentials(undefined, { repositoryPassword: 'p' })).toBe(false);
      expect(hasRequiredCredentials({ kind: 'local', path: '/x' }, {})).toBe(false);
      // Reading this axis as "are the S3 keys set" would leave a local destination permanently
      // un-enablable, since isBackupReady gates on it.
      expect(hasRequiredCredentials({ kind: 'local', path: '/x' }, { repositoryPassword: 'p' })).toBe(true);
      expect(
        hasRequiredCredentials({ kind: 's3', endpoint: 'e', bucket: 'b' }, { repositoryPassword: 'p' }),
      ).toBe(false);
      expect(
        hasRequiredCredentials(
          { kind: 's3', endpoint: 'e', bucket: 'b' },
          { repositoryPassword: 'p', s3AccessKeyId: 'k', s3SecretAccessKey: 's' },
        ),
      ).toBe(true);
      // Story BS-23: nas needs the storage account's password.
      const nas = { kind: 'nas', protocol: 'sftp', address: 'h', user: 'u' } as const;
      expect(hasRequiredCredentials(nas, { repositoryPassword: 'p' })).toBe(false);
      expect(hasRequiredCredentials(nas, { repositoryPassword: 'p', nasPassword: 'n' })).toBe(true);
    });

    it('the NAS password is stored in the secrets file only and never projected (Story BS-23)', async () => {
      const result = await backupSettingsService.setDestination(
        { kind: 'nas', protocol: 'sftp', address: 'nas.local', user: 'backup', path: '/b' },
        { nasPassword: 'nas pass!1' },
      );
      expect(JSON.stringify(result.summary)).not.toContain('nas pass!1');
      expect(result.summary.hasCredentials).toBe(true);
      expect(result.summary.repositoryPath).toMatch(/^rclone:hammocnas:\/b\/hammoc\//);
      const settingsBody = await fs.readFile(settingsPath(), 'utf-8');
      expect(settingsBody).not.toContain('nas pass!1');
      const credentials = await backupSettingsService.readCredentials();
      expect(credentials.nasPassword).toBe('nas pass!1');
    });
  });

  describe('password gate (AC3, hard constraint 6)', () => {
    it('refuses to enable while the gate is shut — enforced in the service, not the UI', async () => {
      await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      await backupSettingsService.markVerified();

      let summary = await backupSettingsService.getSummary();
      expect(summary.passwordAcknowledged).toBe(false);
      expect(isBackupReady(summary, readyBinary)).toBe(false);

      summary = await backupSettingsService.setEnabled(true, readyBinary);
      expect(summary.enabled).toBe(false);

      // …and the persisted file agrees; the refusal is not merely in the response.
      const persisted = JSON.parse(await fs.readFile(settingsPath(), 'utf-8'));
      expect(persisted.enabled).toBe(false);
    });

    it('enables once every readiness axis holds', async () => {
      await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      await backupSettingsService.acknowledgePassword();
      await backupSettingsService.markVerified();

      const summary = await backupSettingsService.setEnabled(true, readyBinary);
      expect(summary.enabled).toBe(true);
      expect(isBackupReady(summary, readyBinary)).toBe(true);
    });

    it('isBackupReady fails on each axis independently', async () => {
      await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      await backupSettingsService.acknowledgePassword();
      const summary = await backupSettingsService.markVerified();

      expect(isBackupReady(summary, readyBinary)).toBe(true);
      expect(isBackupReady(summary, { ...readyBinary, installed: false })).toBe(false);
      expect(isBackupReady(summary, { ...readyBinary, versionSupported: false })).toBe(false);
      expect(isBackupReady({ ...summary, destination: undefined }, readyBinary)).toBe(false);
      expect(isBackupReady({ ...summary, hasCredentials: false }, readyBinary)).toBe(false);
      expect(isBackupReady({ ...summary, passwordAcknowledged: false }, readyBinary)).toBe(false);
      expect(isBackupReady({ ...summary, lastVerifiedAt: undefined }, readyBinary)).toBe(false);
    });

    it('the connector axis exists for NAS only (Story BS-23)', async () => {
      await backupSettingsService.setDestination(
        { kind: 'nas', protocol: 'ftp', address: 'nas.local', user: 'u' },
        { nasPassword: 'n' },
      );
      await backupSettingsService.acknowledgePassword();
      const nasSummary = await backupSettingsService.markVerified();
      expect(isBackupReady(nasSummary, readyBinary)).toBe(false); // connectorInstalled absent
      expect(isBackupReady(nasSummary, { ...readyBinary, connectorInstalled: true })).toBe(true);
      // A local destination never needs the connector.
      const local = { ...nasSummary, destination: { kind: 'local', path: tmpHome } as const };
      expect(isBackupReady(local, { ...readyBinary, connectorInstalled: false })).toBe(true);
    });

    it('a new destination clears the previous verification stamp', async () => {
      await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      await backupSettingsService.markVerified();
      expect((await backupSettingsService.getSummary()).lastVerifiedAt).toBeTypeOf('number');

      // The old timestamp vouched for a different repository.
      await backupSettingsService.setDestination({ kind: 's3', endpoint: 'e', bucket: 'b' });
      expect((await backupSettingsService.getSummary()).lastVerifiedAt).toBeUndefined();
    });
  });

  describe('file permission hardening (AC2)', () => {
    it.runIf(process.platform !== 'win32')('narrows both files to 0600 on unix', async () => {
      await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      const settingsMode = (await fs.stat(settingsPath())).mode & 0o777;
      const credentialsMode = (await fs.stat(credentialsPath())).mode & 0o777;
      expect(settingsMode).toBe(0o600);
      expect(credentialsMode).toBe(0o600);
    });

    it.runIf(process.platform === 'win32')('writes both files on windows without blocking on icacls', async () => {
      // icacls failure is deliberately non-fatal, so the assertion is that the write lands —
      // the resulting ACL is not something this suite can portably check.
      await backupSettingsService.setDestination({ kind: 'local', path: tmpHome });
      await expect(fs.stat(settingsPath())).resolves.toBeTruthy();
      await expect(fs.stat(credentialsPath())).resolves.toBeTruthy();
    });
  });

  describe('manual restic path', () => {
    it('round-trips and clears', async () => {
      let summary = await backupSettingsService.setManualResticPath('C:/tools/restic.exe');
      expect(summary.manualResticPath).toBe('C:/tools/restic.exe');
      summary = await backupSettingsService.setManualResticPath(null);
      expect(summary.manualResticPath).toBeUndefined();
    });
  });

  describe('mass-loss detection failure ledger (RU-13.4 v2 #12)', () => {
    it('records a stretch once, keeps its start, and rides the summary', async () => {
      expect(await backupSettingsService.recordLossDetectionFailure(100)).toEqual({ first: true });
      expect(await backupSettingsService.recordLossDetectionFailure(200)).toEqual({ first: false });
      expect((await backupSettingsService.getSummary()).lossDetectionFailure).toEqual({ since: 100, lastAt: 200 });
    });

    // verify3: a later pass that judges did not judge the failed stretch — the notice stays
    // until the owner dismisses it; the pass only ends the stretch so the next failure speaks.
    it('a judging pass ends the stretch but keeps the notice; the next failure is a new first', async () => {
      await backupSettingsService.recordLossDetectionFailure(100);
      await backupSettingsService.markLossDetectionJudged(150);
      await backupSettingsService.markLossDetectionJudged(160); // the first judgment is the end
      expect((await backupSettingsService.getSummary()).lossDetectionFailure).toEqual({
        since: 100,
        lastAt: 100,
        judgedAt: 150,
      });

      expect(await backupSettingsService.recordLossDetectionFailure(300)).toEqual({ first: true });
      // The older unchecked start is kept — the owner has not dismissed it.
      expect((await backupSettingsService.getSummary()).lossDetectionFailure).toEqual({ since: 100, lastAt: 300 });
    });

    it('a judging pass with no notice on file writes nothing', async () => {
      await backupSettingsService.markLossDetectionJudged(150);
      expect((await backupSettingsService.getSummary()).lossDetectionFailure).toBeUndefined();
    });

    it('only the owner takes it down — and a stale dismissal cannot erase a newer notice', async () => {
      await backupSettingsService.recordLossDetectionFailure(100);
      const stale = await backupSettingsService.dismissLossDetectionFailure(99);
      expect(stale.ignored).toBe(true);
      expect(stale.summary.lossDetectionFailure).toEqual({ since: 100, lastAt: 100 });

      const done = await backupSettingsService.dismissLossDetectionFailure(100);
      expect(done.ignored).toBeUndefined();
      expect(done.summary.lossDetectionFailure).toBeUndefined();
      expect(await backupSettingsService.recordLossDetectionFailure(300)).toEqual({ first: true });
    });
  });

  describe('schedule ledger (Story 49.3 AC1/AC3/AC5)', () => {
    it('normalizes a pre-49.3 file to manual / zero failures', async () => {
      // A 49.1-era body: no `schedule` key at all.
      await backupSettingsService.ensureSettings();
      const summary = await backupSettingsService.getSummary();
      expect(summary.schedule).toEqual({ interval: 'manual', consecutiveFailures: 0 });
    });

    it('persists the interval without touching the ledger', async () => {
      await backupSettingsService.recordRunOutcome('failure');
      const summary = await backupSettingsService.setScheduleInterval('6h');
      expect(summary.schedule.interval).toBe('6h');
      // A cadence change is no reason to erase failure history.
      expect(summary.schedule.consecutiveFailures).toBe(1);
    });

    it('counts failures, crosses the threshold exactly once, and resets on success', async () => {
      const first = await backupSettingsService.recordRunOutcome('failure');
      expect(first).toEqual({ consecutiveFailures: 1, crossedThreshold: false, recovered: false });
      const second = await backupSettingsService.recordRunOutcome('failure');
      expect(second.crossedThreshold).toBe(false);
      const third = await backupSettingsService.recordRunOutcome('failure');
      expect(third).toEqual({ consecutiveFailures: 3, crossedThreshold: true, recovered: false });
      // The fourth failure of the SAME streak must not re-cross — that is the anti-fatigue rule.
      const fourth = await backupSettingsService.recordRunOutcome('failure');
      expect(fourth).toEqual({ consecutiveFailures: 4, crossedThreshold: false, recovered: false });

      const success = await backupSettingsService.recordRunOutcome('success');
      expect(success).toEqual({ consecutiveFailures: 0, crossedThreshold: false, recovered: true });
      const summary = await backupSettingsService.getSummary();
      expect(summary.schedule.consecutiveFailures).toBe(0);
      expect(typeof summary.schedule.lastSuccessAt).toBe('number');
    });

    it('does not report recovery for a streak that was never notified', async () => {
      await backupSettingsService.recordRunOutcome('failure');
      await backupSettingsService.recordRunOutcome('failure');
      const success = await backupSettingsService.recordRunOutcome('success');
      expect(success.recovered).toBe(false);
    });

    it('persists counter and notified flag across a reload (daily-reboot machines)', async () => {
      await backupSettingsService.recordRunOutcome('failure');
      await backupSettingsService.recordRunOutcome('failure');
      await backupSettingsService.recordRunOutcome('failure');

      // Simulate a server restart: only the on-disk file survives.
      backupSettingsService.resetCacheForTests();
      const afterReboot = await backupSettingsService.recordRunOutcome('failure');
      expect(afterReboot.consecutiveFailures).toBe(4);
      // The flag survived too — no second notification for the same streak.
      expect(afterReboot.crossedThreshold).toBe(false);
    });

    it('keeps the notified flag OUT of the summary projection', async () => {
      await backupSettingsService.recordRunOutcome('failure');
      const summary = await backupSettingsService.getSummary();
      expect(JSON.stringify(summary)).not.toContain('failureStreakNotified');
    });

    // RU-13.4 v2 #25: the last success vouches for one repository, like the verification stamp.
    describe('a last success belongs to the repository it was taken on', () => {
      const destA = () => ({ kind: 'local' as const, path: path.join(tmpHome, 'dest-a') });
      const destB = () => ({ kind: 'local' as const, path: path.join(tmpHome, 'dest-b') });
      const succeedOn = async (destination: ReturnType<typeof destA>) => {
        await backupSettingsService.setDestination(destination);
        await backupSettingsService.setScheduleInterval('weekly');
        await backupSettingsService.recordRunOutcome('failure');
        await backupSettingsService.recordRunOutcome('success');
        await backupSettingsService.recordRunOutcome('failure');
      };

      it('drops it when another destination is saved, keeping the interval and the streak', async () => {
        await succeedOn(destA());
        expect(typeof (await backupSettingsService.getSummary()).schedule.lastSuccessAt).toBe('number');

        const { summary } = await backupSettingsService.setDestination(destB());

        expect(summary.schedule.lastSuccessAt).toBeUndefined();
        expect(summary.schedule.interval).toBe('weekly');
        expect(summary.schedule.consecutiveFailures).toBe(1);
      });

      it('keeps it when the same repository is saved again', async () => {
        await succeedOn(destA());
        const before = (await backupSettingsService.getSummary()).schedule.lastSuccessAt;

        const { summary } = await backupSettingsService.setDestination(destA());

        expect(summary.schedule.lastSuccessAt).toBe(before);
      });

      it('drops it when a reconnect adopts another repository, keeps it for the same one', async () => {
        await succeedOn(destA());
        const machineId = await backupSettingsService.getMachineId();
        const same = await backupSettingsService.adoptReconnected({ destination: destA(), machineId, password: 'p' });
        expect(typeof same.schedule.lastSuccessAt).toBe('number');

        const other = await backupSettingsService.adoptReconnected({
          destination: destA(),
          machineId: 'another-machine-id',
          password: 'p',
        });
        expect(other.schedule.lastSuccessAt).toBeUndefined();
        expect(other.schedule.interval).toBe('weekly');
      });

      // verify14: a round that started on A and ends after B was saved.
      it('does not credit a round that wrote to a repository no longer configured', async () => {
        await succeedOn(destA());
        const machineId = await backupSettingsService.getMachineId();
        await backupSettingsService.setDestination(destB());

        const record = await backupSettingsService.recordRunOutcome('success', { destination: destA(), machineId });

        const { schedule } = await backupSettingsService.getSummary();
        expect(schedule.lastSuccessAt).toBeUndefined();
        expect(schedule.consecutiveFailures).toBe(0);
        expect(record.consecutiveFailures).toBe(0);
      });

      it('credits a round that wrote to the configured repository', async () => {
        await succeedOn(destA());
        const machineId = await backupSettingsService.getMachineId();
        await backupSettingsService.setDestination(destB());

        await backupSettingsService.recordRunOutcome('success', { destination: destB(), machineId });

        expect(typeof (await backupSettingsService.getSummary()).schedule.lastSuccessAt).toBe('number');
      });
    });
  });

  // RU-13.4 v2 #27: NAS entries of the "repositories seen here" record written before the key
  // named the server.
  describe('old-form NAS repository entries', () => {
    const NAS = { kind: 'nas' as const, protocol: 'ftp' as const, address: '192.168.0.10', user: 'alice' };
    const OTHER_NAS = { kind: 'nas' as const, protocol: 'sftp' as const, address: '192.168.0.20', port: 2222, user: 'bob' };

    const writeLegacyRecord = async (entries: (machineId: string) => string[]) => {
      await backupSettingsService.setDestination(NAS);
      const body = JSON.parse(await fs.readFile(settingsPath(), 'utf-8'));
      await fs.writeFile(settingsPath(), JSON.stringify({ ...body, confirmedRepositories: entries(body.machineId) }));
      backupSettingsService.resetCacheForTests();
      return body.machineId as string;
    };

    it('carries the configured NAS entry over to the new key and drops the other old NAS entries', async () => {
      const localKey = path.join(tmpHome, 'local-dest', 'hammoc', 'x');
      const machineId = await writeLegacyRecord((id) => [
        `rclone:hammocnas:hammoc/${id}`,
        `rclone:hammocnas:elsewhere/hammoc/${id}`,
        localKey,
      ]);

      // The configured NAS is still protected…
      expect(await backupSettingsService.hasConfirmedRepository(NAS)).toBe(true);
      // …another NAS behind the same folder is not, and neither is the dropped old entry's folder.
      expect(await backupSettingsService.hasConfirmedRepository(OTHER_NAS)).toBe(false);
      expect(await backupSettingsService.hasConfirmedRepository({ ...NAS, path: 'elsewhere' })).toBe(false);

      // The next write persists the new form; local entries are untouched.
      await backupSettingsService.markVerified(Date.now(), NAS);
      const stored = JSON.parse(await fs.readFile(settingsPath(), 'utf-8')).confirmedRepositories as string[];
      expect(stored).toEqual([`nas:ftp://alice@192.168.0.10:21:hammoc/${machineId}`, localKey]);
    });

    it('drops every old NAS entry when the configured destination is not a NAS', async () => {
      await writeLegacyRecord((id) => [`rclone:hammocnas:hammoc/${id}`]);
      const body = JSON.parse(await fs.readFile(settingsPath(), 'utf-8'));
      await fs.writeFile(
        settingsPath(),
        JSON.stringify({ ...body, destination: { kind: 'local', path: path.join(tmpHome, 'disk') } }),
      );

      expect(await backupSettingsService.hasConfirmedRepository(NAS)).toBe(false);
    });
  });

  describe('concurrent writers (RU-13.4 v2 #3)', () => {
    it('overlapping updates from different writers all land — none erases another', async () => {
      await backupSettingsService.ensureSettings();
      // The shape a finished round produces: the ledger write, the detached capacity record
      // and the mass-loss record, all at once — plus a screen save.
      await Promise.all([
        backupSettingsService.recordRunOutcome('failure'),
        backupSettingsService.recordCapacityMeasurement({ measuredAt: NOW_BASE, totalBytes: 42 }),
        backupSettingsService.recordLossAlert({
          fromId: 'aaaa1111',
          toId: 'bbbb2222',
          fromTime: NOW_BASE - 1,
          toTime: NOW_BASE,
          removed: 900,
          detectedAt: NOW_BASE,
          acknowledged: false,
        }),
        backupSettingsService.setIncludeFileHistory(true),
      ]);

      const summary = await backupSettingsService.getSummary();
      expect(summary.schedule.consecutiveFailures).toBe(1);
      expect(summary.capacity?.last).toEqual({ measuredAt: NOW_BASE, totalBytes: 42 });
      expect(summary.lossAlert?.toId).toBe('bbbb2222');
      expect(summary.includeFileHistory).toBe(true);
    });

    it('never truncates a live settings file in place — a reader can only see a whole file', async () => {
      await backupSettingsService.ensureSettings();
      await backupSettingsService.setDestination({ kind: 'local', path: path.join(tmpHome, 'dest') });
      const writeSpy = vi.spyOn(fs, 'writeFile');

      await backupSettingsService.recordCapacityMeasurement({ measuredAt: NOW_BASE, totalBytes: 1 });
      await backupSettingsService.setDestination(
        { kind: 'local', path: path.join(tmpHome, 'dest') },
        undefined,
        { confirmNewIdentity: true },
      );

      // Every write went to a temp file that is then renamed into place; the live files
      // themselves are never opened for writing (that truncation is what a reader caught).
      const written = writeSpy.mock.calls.map((call) => path.resolve(String(call[0])));
      expect(written.length).toBeGreaterThan(0);
      expect(written).not.toContain(path.resolve(settingsPath()));
      expect(written).not.toContain(path.resolve(credentialsPath()));
      // And no temp file is left behind.
      const leftovers = (await fs.readdir(path.join(tmpHome, '.hammoc'))).filter((name) => name.endsWith('.tmp'));
      expect(leftovers).toEqual([]);
    });
  });

  describe('capacity ledger + threshold (Story 49.6 AC1/AC2)', () => {
    const measurement = (measuredAt: number, totalBytes: number) => ({ measuredAt, totalBytes });

    it('is absent until the first measurement; the effective threshold defaults to UNSET', async () => {
      const summary = await backupSettingsService.getSummary();
      expect(summary.capacity).toBeUndefined();
      // Unset threshold = no card — the no-cleanup default (hard constraint 7).
      expect(summary.capacityThresholds).toEqual({});
    });

    it('records last + history and derives monthly growth from the two ends', async () => {
      const day = 24 * 60 * 60 * 1000;
      await backupSettingsService.recordCapacityMeasurement(measurement(NOW_BASE, 1_000_000));
      const summary = await backupSettingsService.recordCapacityMeasurement(
        measurement(NOW_BASE + 15 * day, 1_500_000),
      );
      expect(summary.capacity?.last?.totalBytes).toBe(1_500_000);
      expect(summary.capacity?.history).toHaveLength(2);
      // (500,000 bytes / 15 days) × 30 days — computed at summary time, never persisted.
      expect(summary.capacity?.monthlyGrowthBytes).toBe(1_000_000);
      const persisted = JSON.parse(await fs.readFile(settingsPath(), 'utf-8')) as Record<string, unknown>;
      expect(JSON.stringify(persisted)).not.toContain('monthlyGrowthBytes');
    });

    it('gives no growth line with fewer than two points', async () => {
      const summary = await backupSettingsService.recordCapacityMeasurement(measurement(NOW_BASE, 1_000));
      expect(summary.capacity?.monthlyGrowthBytes).toBeUndefined();
    });

    it('caps the history at 60, dropping the oldest first', async () => {
      for (let i = 0; i < 63; i++) {
        await backupSettingsService.recordCapacityMeasurement(measurement(NOW_BASE + i, 1_000 + i));
      }
      const summary = await backupSettingsService.getSummary();
      expect(summary.capacity?.history).toHaveLength(60);
      expect(summary.capacity?.history[0]?.measuredAt).toBe(NOW_BASE + 3);
      expect(summary.capacity?.last?.measuredAt).toBe(NOW_BASE + 62);
    });

    it('sets and clears the threshold; clearing removes the key rather than storing a zero', async () => {
      let summary = await backupSettingsService.setCapacityThreshold(5_000_000_000);
      expect(summary.capacityThresholds).toEqual({ warnBytes: 5_000_000_000 });
      summary = await backupSettingsService.setCapacityThreshold(null);
      expect(summary.capacityThresholds).toEqual({});
      const persisted = JSON.parse(await fs.readFile(settingsPath(), 'utf-8')) as Record<string, unknown>;
      expect(persisted.capacityThresholds).toBeUndefined();
    });

    it('leaves the 49.5 lossThresholds untouched — parallel keys, not an extension', async () => {
      await backupSettingsService.setCapacityThreshold(5_000_000_000);
      const summary = await backupSettingsService.getSummary();
      expect(summary.lossThresholds.removedMin).toBe(500);
      const persisted = JSON.parse(await fs.readFile(settingsPath(), 'utf-8')) as Record<string, unknown>;
      expect(persisted.lossThresholds).toBeUndefined(); // never written by the capacity path
    });
  });
});
