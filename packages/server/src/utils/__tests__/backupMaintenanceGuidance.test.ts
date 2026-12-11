/**
 * Story 49.6 (Task 6.2/8.4): the display-only proof, module half.
 *
 * Two properties are pinned here: the generator is PURE (its source imports neither the
 * wrapper nor child_process — the strings have no road to a process from inside this
 * module), and the strings it emits never contain the repository password (the `<password>`
 * placeholder is the only thing standing where one would go). The service half — "the new
 * service's entire wrapper traffic is stats" — lives in backupCapacityService.test.ts, and
 * the wrapper's own exhaustive argv test pins `forget`/`prune` at zero unchanged.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { BackupDestination } from '@hammoc/shared';
import { buildMaintenanceGuidance, DEFAULT_KEEP_WITHIN } from '../backupMaintenanceGuidance.js';
import { buildRepositoryPath } from '../../services/backupSettingsService.js';

const LOCAL: BackupDestination = { kind: 'local', path: 'D:\\backup' };
const S3: BackupDestination = {
  kind: 's3',
  endpoint: 's3.us-west-004.backblazeb2.com',
  region: 'us-west-004',
  bucket: 'hammoc-backup',
};

const NAS: BackupDestination = {
  kind: 'nas',
  protocol: 'ftp',
  address: 'nas.local',
  user: 'backup',
  path: 'backups',
};

const allText = (destination: BackupDestination, platform: NodeJS.Platform): string => {
  const guidance = buildMaintenanceGuidance({ destination, machineId: 'machine-1', platform });
  return [guidance.repositoryPath, ...guidance.steps.flatMap((step) => step.commands)].join('\n');
};

describe('backupMaintenanceGuidance', () => {
  it('is a pure module: no wrapper, no child_process, no resticService in its imports (Task 6.2)', () => {
    const source = fs.readFileSync(
      fileURLToPath(new URL('../backupMaintenanceGuidance.ts', import.meta.url)),
      'utf-8',
    );
    const importLines = source.split('\n').filter((line) => /^\s*import\b/.test(line) || /\bfrom\s+'/.test(line));
    for (const line of importLines) {
      expect(line).not.toMatch(/child_process/);
      expect(line).not.toMatch(/resticService/);
    }
    // require() as a bypass is pinned too — the module has no runtime process channel.
    expect(source).not.toMatch(/require\s*\(/);
  });

  it('uses buildRepositoryPath — one repository-string convention, not a second copy', () => {
    const guidance = buildMaintenanceGuidance({ destination: LOCAL, machineId: 'machine-1', platform: 'win32' });
    expect(guidance.repositoryPath).toBe(buildRepositoryPath(LOCAL, 'machine-1'));
    const s3Guidance = buildMaintenanceGuidance({ destination: S3, machineId: 'machine-1', platform: 'win32' });
    expect(s3Guidance.repositoryPath).toBe(buildRepositoryPath(S3, 'machine-1'));
  });

  it('never embeds a password — the placeholder points at the existing re-reveal (AC3)', () => {
    for (const platform of ['win32', 'linux'] as const) {
      for (const destination of [LOCAL, S3]) {
        const guidance = buildMaintenanceGuidance({ destination, machineId: 'machine-1', platform });
        const passwordStep = guidance.steps.find((step) => step.id === 'env-password')!;
        expect(passwordStep.commands).toHaveLength(1);
        expect(passwordStep.commands[0]).toContain('<password>');
        // The generator cannot leak what it never receives: its input type carries no
        // credential, and no command line mentions the password env var except the placeholder.
        const passwordLines = guidance.steps
          .flatMap((step) => step.commands)
          .filter((command) => command.includes('RESTIC_PASSWORD'));
        expect(passwordLines).toEqual(passwordStep.commands);
      }
    }
  });

  it('cleanup is forget --keep-within + prune, in the platform-independent restic form', () => {
    const guidance = buildMaintenanceGuidance({ destination: LOCAL, machineId: 'machine-1', platform: 'win32' });
    expect(guidance.steps.find((s) => s.id === 'forget')?.commands).toEqual([
      `restic forget --keep-within ${DEFAULT_KEEP_WITHIN}`,
    ]);
    expect(guidance.steps.find((s) => s.id === 'prune')?.commands).toEqual(['restic prune']);
  });

  it('includes the stale-lock procedure: unlock, direct deletion, and the --no-lock note (AC4)', () => {
    const local = buildMaintenanceGuidance({ destination: LOCAL, machineId: 'machine-1', platform: 'win32' });
    expect(local.steps.find((s) => s.id === 'unlock')?.commands).toEqual(['restic unlock']);
    // Local destination: a copyable deletion line aimed at the repository's locks/ directory.
    const localDelete = local.steps.find((s) => s.id === 'delete-locks')!;
    expect(localDelete.commands).toHaveLength(1);
    expect(localDelete.commands[0]).toContain('locks');
    // S3: lock objects are removed in the bucket console — no local command to hand out.
    const s3Delete = buildMaintenanceGuidance({ destination: S3, machineId: 'machine-1', platform: 'win32' })
      .steps.find((s) => s.id === 'delete-locks')!;
    expect(s3Delete.commands).toEqual([]);
    // The reassurance step exists and is informational (no command).
    expect(local.steps.find((s) => s.id === 'no-lock-reads')?.commands).toEqual([]);
  });

  it('speaks the platform shell: $env: on win32, export elsewhere; S3 adds delete-capable key lines', () => {
    expect(allText(LOCAL, 'win32')).toContain('$env:RESTIC_REPOSITORY = ');
    expect(allText(LOCAL, 'linux')).toContain('export RESTIC_REPOSITORY=');
    const s3Text = allText(S3, 'win32');
    expect(s3Text).toContain('AWS_ACCESS_KEY_ID');
    expect(s3Text).toContain('<delete-capable-access-key-id>');
    expect(s3Text).toContain('AWS_DEFAULT_REGION');
    // Local destinations have no S3 step at all.
    const localGuidance = buildMaintenanceGuidance({ destination: LOCAL, machineId: 'machine-1', platform: 'win32' });
    expect(localGuidance.steps.some((s) => s.id === 'env-s3-keys')).toBe(false);
  });

  it('NAS adds the remote definition with a password placeholder and no local lock command (Story BS-23)', () => {
    const guidance = buildMaintenanceGuidance({ destination: NAS, machineId: 'machine-1', platform: 'linux' });
    expect(guidance.destinationKind).toBe('nas');
    expect(guidance.repositoryPath).toBe(buildRepositoryPath(NAS, 'machine-1'));
    const nasStep = guidance.steps.find((s) => s.id === 'env-nas')!;
    expect(nasStep.commands).toContain('export RCLONE_CONFIG_HAMMOCNAS_TYPE="ftp"');
    expect(nasStep.commands).toContain('export RCLONE_CONFIG_HAMMOCNAS_HOST="nas.local"');
    expect(nasStep.commands.some((c) => c.includes('RCLONE_CONFIG_HAMMOCNAS_PASS') && c.includes('<'))).toBe(true);
    // Lock files live at the destination — console/file-browser work, no command line.
    expect(guidance.steps.find((s) => s.id === 'delete-locks')?.commands).toEqual([]);
    expect(guidance.steps.some((s) => s.id === 'env-s3-keys')).toBe(false);
    // Local/S3 guidance has no NAS step.
    expect(buildMaintenanceGuidance({ destination: S3, machineId: 'm', platform: 'linux' }).steps.some((s) => s.id === 'env-nas')).toBe(false);
  });

  it('SFTP guidance carries the host-key pin, so a pasted command still refuses an impostor server', () => {
    const sftp = { ...NAS, protocol: 'sftp' as const, hostKey: { algorithm: 'ssh-ed25519', key: 'AAAA', fingerprint: 'SHA256:x' } };
    const pinned = buildMaintenanceGuidance({ destination: sftp, machineId: 'm', platform: 'linux', nasKnownHostsFile: '/k' });
    const commands = pinned.steps.find((s) => s.id === 'env-nas')!.commands;
    expect(commands).toContain('export RCLONE_CONFIG_HAMMOCNAS_KNOWN_HOSTS_FILE="/k"');
    expect(commands).toContain('export RCLONE_CONFIG_HAMMOCNAS_HOST_KEY_ALGORITHMS="ssh-ed25519"');
  });

  it('leaves the lock wildcard outside the quotes on POSIX, so the shell expands it (RU-13.4 v2 #17)', () => {
    const linuxLocal: BackupDestination = { kind: 'local', path: '/mnt/my backup' };
    const command = buildMaintenanceGuidance({ destination: linuxLocal, machineId: 'm', platform: 'linux' })
      .steps.find((s) => s.id === 'delete-locks')!.commands[0];
    expect(command).toBe('rm -f "/mnt/my backup/hammoc/m/locks"/*');
    // No `*` inside any quoted span — a quoted wildcard is a literal file name to sh.
    const quotedSpans = command.match(/"[^"]*"/g) ?? [];
    expect(quotedSpans.some((span) => span.includes('*'))).toBe(false);
  });

  it('NAS guidance sets the same empty rclone config and connector PATH the wrapper does (RU-13.4 v2 #18)', () => {
    const linux = buildMaintenanceGuidance({
      destination: NAS,
      machineId: 'm',
      platform: 'linux',
      nasConnectorDir: '/home/u/.hammoc/bin',
    }).steps.find((s) => s.id === 'env-nas')!.commands;
    expect(linux).toContain('export RCLONE_CONFIG="/dev/null"');
    expect(linux).toContain('export PATH="/home/u/.hammoc/bin:$PATH"');

    const windows = buildMaintenanceGuidance({
      destination: NAS,
      machineId: 'm',
      platform: 'win32',
      nasConnectorDir: 'C:\\Users\\u\\.hammoc\\bin',
    }).steps.find((s) => s.id === 'env-nas')!.commands;
    expect(windows).toContain('$env:RCLONE_CONFIG = "NUL"');
    expect(windows).toContain('$env:PATH = "C:\\Users\\u\\.hammoc\\bin;$env:PATH"');
  });

  it('is deterministic — identical inputs, identical strings (a pure function, testable as one)', () => {
    const a = buildMaintenanceGuidance({ destination: S3, machineId: 'machine-1', platform: 'win32' });
    const b = buildMaintenanceGuidance({ destination: S3, machineId: 'machine-1', platform: 'win32' });
    expect(a).toEqual(b);
  });
});
