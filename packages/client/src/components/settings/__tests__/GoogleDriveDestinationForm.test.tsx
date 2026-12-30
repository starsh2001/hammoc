/**
 * Story BS-50: the Google Drive sign-in and folder choice — device code shown, polled to done,
 * folder picked or created, and the destination built with the sign-in id (never a token).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { useState } from 'react';
import type { BackupGdriveDestination } from '@hammoc/shared';

const api = vi.hoisted(() => ({
  startGdriveLogin: vi.fn(),
  pollGdriveLogin: vi.fn(),
  cancelGdriveLogin: vi.fn(async () => ({ ok: true })),
  listGdriveFolders: vi.fn(),
  createGdriveFolder: vi.fn(),
}));
vi.mock('../../../services/api/backupApi', () => ({ backupApi: api }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => (key === 'backup.gdrive.defaultFolderName' ? 'Hammoc Backup' : key) }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { GoogleDriveDestinationForm, useGoogleDriveDraft } from '../GoogleDriveDestinationForm';

let resolved: Awaited<ReturnType<ReturnType<typeof useGoogleDriveDraft>['resolve']>> | undefined;

function Harness({
  saved,
  stored = false,
  available = true,
  existingOnly = false,
}: {
  saved?: BackupGdriveDestination;
  stored?: boolean;
  available?: boolean;
  existingOnly?: boolean;
}) {
  const draft = useGoogleDriveDraft(saved, stored);
  const [ready, setReady] = useState('');
  return (
    <div>
      <GoogleDriveDestinationForm draft={draft} available={available} />
      <span data-testid="ready">{String(draft.ready)}</span>
      <button
        type="button"
        onClick={async () => {
          resolved = await draft.resolve(existingOnly ? { existingOnly: true } : undefined);
          setReady('resolved');
        }}
      >
        resolve
      </button>
      <span data-testid="resolved">{ready}</span>
    </div>
  );
}

describe('GoogleDriveDestinationForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolved = undefined;
  });

  it('says it is unavailable when the build has no Google client', () => {
    render(<Harness available={false} />);
    expect(screen.getByTestId('backup-gdrive-unavailable')).toBeTruthy();
    expect(screen.queryByTestId('backup-gdrive-login')).toBeNull();
  });

  it('signs in with a device code, then saves into an existing Hammoc folder with the sign-in id', async () => {
    api.startGdriveLogin.mockResolvedValue({
      ok: true,
      loginId: 'L1',
      userCode: 'ABCD-EFGH',
      verificationUrl: 'https://www.google.com/device',
      expiresAt: Date.now() + 60_000,
      intervalMs: 5,
    });
    api.pollGdriveLogin
      .mockResolvedValueOnce({ state: 'pending' })
      .mockResolvedValueOnce({ state: 'done', account: 'me@example.com', folders: [{ id: 'F1', name: 'Hammoc Backup' }] });
    render(<Harness />);

    fireEvent.click(screen.getByTestId('backup-gdrive-login'));
    expect((await screen.findByTestId('backup-gdrive-user-code')).textContent).toBe('ABCD-EFGH');

    expect((await screen.findByTestId('backup-gdrive-account')).textContent).toBe('me@example.com');
    expect(api.pollGdriveLogin).toHaveBeenCalledWith('L1');
    // The only existing folder is preselected.
    await waitFor(() => expect(screen.getByTestId('ready').textContent).toBe('true'));

    fireEvent.click(screen.getByText('resolve'));
    await waitFor(() => expect(screen.getByTestId('resolved').textContent).toBe('resolved'));
    expect(resolved).toEqual({
      destination: { kind: 'gdrive', folderId: 'F1', folderName: 'Hammoc Backup', account: 'me@example.com' },
      secrets: { gdriveLogin: 'L1' },
    });
    expect(api.createGdriveFolder).not.toHaveBeenCalled();
  });

  it('a stored sign-in lists folders without signing in, and a new folder is created on resolve', async () => {
    api.listGdriveFolders.mockResolvedValue({ ok: true, folders: [] });
    api.createGdriveFolder.mockResolvedValue({ ok: true, folder: { id: 'NEW', name: 'My Backups' } });
    const saved = { kind: 'gdrive', folderId: 'OLD', folderName: 'Old', account: 'me@example.com' } as const;
    render(<Harness saved={saved} stored />);

    await waitFor(() => expect(api.listGdriveFolders).toHaveBeenCalledWith());
    fireEvent.click(await screen.findByTestId('backup-gdrive-new-folder'));
    fireEvent.change(screen.getByTestId('backup-gdrive-new-folder-name'), { target: { value: 'My Backups' } });
    fireEvent.click(screen.getByText('resolve'));
    await waitFor(() => expect(screen.getByTestId('resolved').textContent).toBe('resolved'));
    expect(api.createGdriveFolder).toHaveBeenCalledWith('My Backups', undefined);
    expect(resolved).toEqual({
      destination: { kind: 'gdrive', folderId: 'NEW', folderName: 'My Backups', account: 'me@example.com' },
      secrets: {},
    });
  });

  it('the saved folder stays listed and chosen when the settings arrive after mount and the folder list fails', async () => {
    api.listGdriveFolders.mockRejectedValue(new Error('timeout'));
    const saved = { kind: 'gdrive', folderId: 'OLD', folderName: 'Old', account: 'me@example.com' } as const;
    const { rerender } = render(<Harness />); // settings not loaded yet
    rerender(<Harness saved={saved} stored />);
    await waitFor(() => expect(api.listGdriveFolders).toHaveBeenCalled());
    const savedRadio = screen.getByText('Old').closest('label')!.querySelector('input')!;
    expect(savedRadio.checked).toBe(true);
    expect((screen.getByTestId('backup-gdrive-new-folder') as HTMLInputElement).checked).toBe(false);
    expect(screen.getByTestId('ready').textContent).toBe('true');
    fireEvent.click(screen.getByText('resolve'));
    await waitFor(() => expect(screen.getByTestId('resolved').textContent).toBe('resolved'));
    expect(api.createGdriveFolder).not.toHaveBeenCalled();
    expect(resolved).toEqual({
      destination: { kind: 'gdrive', folderId: 'OLD', folderName: 'Old', account: 'me@example.com' },
      secrets: {},
    });
  });

  it('a reconnect refuses a new folder instead of creating an empty one', async () => {
    api.listGdriveFolders.mockResolvedValue({ ok: true, folders: [] });
    render(<Harness saved={{ kind: 'gdrive', folderId: 'F', folderName: 'F' }} stored existingOnly />);
    fireEvent.click(await screen.findByTestId('backup-gdrive-new-folder'));
    fireEvent.click(screen.getByText('resolve'));
    await waitFor(() => expect(screen.getByTestId('resolved').textContent).toBe('resolved'));
    expect(api.createGdriveFolder).not.toHaveBeenCalled();
    expect(resolved).toBeNull();
  });

  it('a stored sign-in Google refused asks to sign in again', async () => {
    api.listGdriveFolders.mockResolvedValue({ ok: false, reason: 'signed-out' });
    render(<Harness saved={{ kind: 'gdrive', folderId: 'F', folderName: 'F' }} stored />);
    expect(await screen.findByTestId('backup-gdrive-signed-out')).toBeTruthy();
    expect(screen.getByTestId('backup-gdrive-login')).toBeTruthy();
    expect(screen.getByTestId('ready').textContent).toBe('false');
  });

  it('a declined sign-in says so', async () => {
    api.startGdriveLogin.mockResolvedValue({ ok: true, loginId: 'L', userCode: 'X', verificationUrl: 'u', expiresAt: 0, intervalMs: 5 });
    api.pollGdriveLogin.mockResolvedValue({ state: 'denied' });
    render(<Harness />);
    fireEvent.click(screen.getByTestId('backup-gdrive-login'));
    expect((await screen.findByTestId('backup-gdrive-login-error')).textContent).toContain('backup.gdrive.loginError.denied');
  });
});
