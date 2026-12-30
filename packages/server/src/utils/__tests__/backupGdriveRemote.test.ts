/** Story BS-50: the Google Drive remote — repository string, identity key, env definition. */

import { describe, it, expect } from 'vitest';
import {
  buildGdriveRemoteEnv,
  buildGdriveRepositoryPath,
  gdriveRepositoryKey,
  rcloneTokenJson,
} from '../backupGdriveRemote.js';
import { buildRepositoryPath, repositoryKey } from '../../services/backupSettingsService.js';

const DEST = { kind: 'gdrive', folderId: 'F1', folderName: 'Hammoc Backup' } as const;

describe('backupGdriveRemote', () => {
  it('uses the shared hammoc/<machineId> convention under the folder', () => {
    expect(buildGdriveRepositoryPath('m1')).toBe('rclone:hammocgdrive:hammoc/m1');
    expect(buildRepositoryPath(DEST, 'm1')).toBe('rclone:hammocgdrive:hammoc/m1');
  });

  it('keys a repository on the folder id, so two folders never read as one place', () => {
    expect(gdriveRepositoryKey(DEST, 'm1')).toBe('gdrive:F1:hammoc/m1');
    expect(repositoryKey({ ...DEST, folderId: 'F2' }, 'm1')).not.toBe(repositoryKey(DEST, 'm1'));
  });

  it('defines the remote with the drive.file scope and the folder as root', () => {
    const env = buildGdriveRemoteEnv(DEST, { clientId: 'cid', clientSecret: 'cs' }, { accessToken: 'a', refreshToken: 'r', expiresAt: 0 });
    expect(env).toEqual({
      RCLONE_CONFIG_HAMMOCGDRIVE_TYPE: 'drive',
      RCLONE_CONFIG_HAMMOCGDRIVE_CLIENT_ID: 'cid',
      RCLONE_CONFIG_HAMMOCGDRIVE_CLIENT_SECRET: 'cs',
      RCLONE_CONFIG_HAMMOCGDRIVE_SCOPE: 'drive.file',
      RCLONE_CONFIG_HAMMOCGDRIVE_ROOT_FOLDER_ID: 'F1',
      RCLONE_CONFIG_HAMMOCGDRIVE_TOKEN: rcloneTokenJson({ accessToken: 'a', refreshToken: 'r', expiresAt: 0 }),
    });
    expect(JSON.parse(env.RCLONE_CONFIG_HAMMOCGDRIVE_TOKEN)).toEqual({
      access_token: 'a',
      token_type: 'Bearer',
      refresh_token: 'r',
      expiry: '1970-01-01T00:00:00.000Z',
    });
  });
});
