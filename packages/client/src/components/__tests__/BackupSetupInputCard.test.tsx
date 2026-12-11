/**
 * Story BS-39 (AC16–20): the secret-input card above the chat input — both modes, the failed
 * check and "tell the AI", actions held while the AI is replying, skip, and the rule that the
 * chat message never carries what was typed.
 */

import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BackupSetupInputState } from '@hammoc/shared';

const { listeners, mockSocket, api } = vi.hoisted(() => {
  const listeners: Record<string, (data: unknown) => void> = {};
  return {
    listeners,
    mockSocket: {
      on: vi.fn((event: string, cb: (data: unknown) => void) => {
        listeners[event] = cb;
      }),
      off: vi.fn(),
    },
    api: {
      getSetupInput: vi.fn(),
      resolveSetupInput: vi.fn(),
      status: vi.fn(),
      setDestination: vi.fn(),
      revealPassword: vi.fn(),
      acknowledgePassword: vi.fn(),
    },
  };
});

vi.mock('../../services/socket', () => ({ getSocket: () => mockSocket }));
vi.mock('../../services/api/backupApi', () => ({ backupApi: api }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
  }),
}));

import { BackupSetupInputCard } from '../BackupSetupInputCard';

const NAS = { kind: 'nas', protocol: 'sftp', address: 'nas.local', user: 'alice', hostKey: { algorithm: 'ssh-ed25519', key: 'K', fingerprint: 'SHA256:x' } };
const SECRET = 'hunter2-secret';

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function mount(kind: 'storage-credentials' | 'repository-password' | null, isStreaming = false) {
  api.getSetupInput.mockResolvedValue({ sessionId: 's1', request: kind ? { id: 'r1', kind, requestedAt: 1 } : null });
  const onSend = vi.fn();
  const view = render(<BackupSetupInputCard sessionId="s1" isStreaming={isStreaming} onSend={onSend} />);
  await settle();
  return { onSend, view };
}

describe('BackupSetupInputCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.status.mockResolvedValue({ settings: { destination: NAS } });
    api.resolveSetupInput.mockResolvedValue({ sessionId: 's1', request: null });
  });

  it('renders nothing without a pending request, and appears when the socket pushes one', async () => {
    await mount(null);
    expect(screen.queryByTestId('backup-setup-input-card')).toBeNull();
    act(() => {
      listeners['backup:setup-input']({ sessionId: 'other', request: { id: 'x', kind: 'repository-password', requestedAt: 1 } } satisfies BackupSetupInputState);
    });
    expect(screen.queryByTestId('backup-setup-input-card')).toBeNull();
    act(() => {
      listeners['backup:setup-input']({ sessionId: 's1', request: { id: 'x', kind: 'repository-password', requestedAt: 1 } } satisfies BackupSetupInputState);
    });
    expect(screen.getByTestId('backup-setup-input-card')).toBeInTheDocument();
  });

  it('storage credentials: saves through the destination route, then sends a fixed message without the secret', async () => {
    api.setDestination.mockResolvedValue({ verify: { ok: true } });
    const { onSend } = await mount('storage-credentials');
    expect(screen.getByText('backupSetupCard.storage.nasTarget:{"user":"alice","address":"nas.local"}')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('backup-setup-input-nas-password'), { target: { value: SECRET } });
    fireEvent.click(screen.getByTestId('backup-setup-input-save'));
    await settle();

    // The save names the card it came from so the server can pin its verdict there (#21).
    expect(api.setDestination).toHaveBeenCalledWith(NAS, { nasPassword: SECRET }, undefined, { sessionId: 's1', requestId: 'r1' });
    expect(api.resolveSetupInput).toHaveBeenCalledWith('s1', 'r1');
    expect(onSend).toHaveBeenCalledWith('backupSetupCard.message.credentialsSaved');
    expect(JSON.stringify(onSend.mock.calls)).not.toContain(SECRET);
    expect(screen.queryByTestId('backup-setup-input-card')).toBeNull();
  });

  it('a failed check shows the reason, allows retry, and "tell the AI" sends only the reason', async () => {
    api.setDestination.mockResolvedValue({ verify: { ok: false, reason: 'credentials-rejected' } });
    const { onSend } = await mount('storage-credentials');
    fireEvent.change(screen.getByTestId('backup-setup-input-nas-password'), { target: { value: SECRET } });
    fireEvent.click(screen.getByTestId('backup-setup-input-save'));
    await settle();

    expect(screen.getByTestId('backup-setup-input-failure')).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
    expect((screen.getByTestId('backup-setup-input-nas-password') as HTMLInputElement).value).toBe('');

    fireEvent.click(screen.getByTestId('backup-setup-input-notify'));
    await settle();
    expect(onSend).toHaveBeenCalledWith('backupSetupCard.message.credentialsFailed:{"reason":"credentials-rejected"}');
    expect(JSON.stringify(onSend.mock.calls)).not.toContain(SECRET);
  });

  // RU-13.5 v2 #21: the failure belongs to the card, not to the screen that pressed save.
  describe('the failure line follows the server-held card', () => {
    it('a card that never saved shows the failure and "tell the AI" from a push', async () => {
      const { onSend } = await mount('storage-credentials');
      expect(screen.queryByTestId('backup-setup-input-failure')).toBeNull();
      act(() => {
        listeners['backup:setup-input']({
          sessionId: 's1',
          request: { id: 'r1', kind: 'storage-credentials', requestedAt: 1, lastFailure: 'network' },
        } satisfies BackupSetupInputState);
      });
      expect(screen.getByTestId('backup-setup-input-failure')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('backup-setup-input-notify'));
      await settle();
      expect(onSend).toHaveBeenCalledWith('backupSetupCard.message.credentialsFailed:{"reason":"network"}');
    });

    it('a reload reads the failure from the entry read', async () => {
      api.getSetupInput.mockResolvedValue({
        sessionId: 's1',
        request: { id: 'r1', kind: 'storage-credentials', requestedAt: 1, lastFailure: 'credentials-rejected' },
      });
      render(<BackupSetupInputCard sessionId="s1" isStreaming={false} onSend={vi.fn()} />);
      await settle();
      expect(screen.getByTestId('backup-setup-input-failure')).toBeInTheDocument();
    });

    it('a push that clears the failure (a later save passed elsewhere) takes the line down', async () => {
      api.setDestination.mockResolvedValue({ verify: { ok: false, reason: 'network' } });
      await mount('storage-credentials');
      fireEvent.change(screen.getByTestId('backup-setup-input-nas-password'), { target: { value: SECRET } });
      fireEvent.click(screen.getByTestId('backup-setup-input-save'));
      await settle();
      expect(screen.getByTestId('backup-setup-input-failure')).toBeInTheDocument();
      act(() => {
        listeners['backup:setup-input']({
          sessionId: 's1',
          request: { id: 'r1', kind: 'storage-credentials', requestedAt: 1 },
        } satisfies BackupSetupInputState);
      });
      expect(screen.queryByTestId('backup-setup-input-failure')).toBeNull();
    });
  });

  it('repository password: reveal, confirm storage, acknowledge, then the fixed message', async () => {
    api.revealPassword.mockResolvedValue({ password: SECRET, machineId: 'm-1', repositoryPath: 'E:\\b\\hammoc\\m-1' });
    api.acknowledgePassword.mockResolvedValue({});
    const { onSend } = await mount('repository-password');

    expect(screen.getByTestId('backup-setup-input-confirm')).toBeDisabled();
    fireEvent.click(screen.getByTestId('backup-setup-input-reveal'));
    await settle();
    expect(screen.getByTestId('backup-setup-input-revealed')).toHaveTextContent(SECRET);

    fireEvent.click(screen.getByTestId('backup-setup-input-stored'));
    fireEvent.click(screen.getByTestId('backup-setup-input-confirm'));
    await settle();

    expect(api.acknowledgePassword).toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledWith('backupSetupCard.message.passwordStored');
    expect(JSON.stringify(onSend.mock.calls)).not.toContain(SECRET);
  });

  it('holds every sending action while the AI is replying', async () => {
    await mount('storage-credentials', true);
    fireEvent.change(screen.getByTestId('backup-setup-input-nas-password'), { target: { value: SECRET } });
    expect(screen.getByTestId('backup-setup-input-save')).toBeDisabled();
    expect(screen.getByTestId('backup-setup-input-skip')).toBeDisabled();
    expect(screen.getByTestId('backup-setup-input-wait')).toBeInTheDocument();
  });

  it('skip clears the request and sends the skipped message', async () => {
    const { onSend } = await mount('repository-password');
    fireEvent.click(screen.getByTestId('backup-setup-input-skip'));
    await settle();
    expect(api.resolveSetupInput).toHaveBeenCalledWith('s1', 'r1');
    expect(onSend).toHaveBeenCalledWith('backupSetupCard.message.skipped');
  });

  // RU-13.5 v2 #8: a REST answer must not erase a newer request the socket already delivered.
  it('a late entry read does not take down a card the socket pushed meanwhile', async () => {
    let answer: (state: BackupSetupInputState) => void = () => {};
    api.getSetupInput.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<BackupSetupInputCard sessionId="s1" isStreaming={false} onSend={vi.fn()} />);
    act(() => {
      listeners['backup:setup-input']({ sessionId: 's1', request: { id: 'r1', kind: 'repository-password', requestedAt: 2 } });
    });
    // The read was answered before the request existed, and arrives after the push.
    await act(async () => answer({ sessionId: 's1', request: null }));
    await settle();
    expect(screen.getByTestId('backup-setup-input-card')).toBeInTheDocument();
  });

  it('completing a card keeps the newer request the server still holds', async () => {
    api.resolveSetupInput.mockResolvedValue({ sessionId: 's1', request: { id: 'r2', kind: 'repository-password', requestedAt: 3 } });
    const { onSend } = await mount('repository-password');
    fireEvent.click(screen.getByTestId('backup-setup-input-skip'));
    await settle();
    expect(onSend).toHaveBeenCalledWith('backupSetupCard.message.skipped');
    expect(screen.getByTestId('backup-setup-input-card')).toBeInTheDocument();
  });

  // RU-13.5 v2 #9: the card must not write back the destination it read when it opened.
  it('refuses to save when the destination changed since the card opened, and shows the new one', async () => {
    const { toast } = await import('sonner');
    await mount('storage-credentials');
    api.status.mockResolvedValue({ settings: { destination: { ...NAS, address: 'nas2.local' } } });

    fireEvent.change(screen.getByTestId('backup-setup-input-nas-password'), { target: { value: SECRET } });
    fireEvent.click(screen.getByTestId('backup-setup-input-save'));
    await settle();

    expect(api.setDestination).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('backupSetupCard.destinationChanged');
    expect(screen.getByText('backupSetupCard.storage.nasTarget:{"user":"alice","address":"nas2.local"}')).toBeInTheDocument();
    expect((screen.getByTestId('backup-setup-input-nas-password') as HTMLInputElement).value).toBe('');
  });
});
