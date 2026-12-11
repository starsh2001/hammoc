// @vitest-environment jsdom
/**
 * Story 49.1: BackupSettingsSection — the three things the screen must not get wrong.
 *
 *  1. restic absent renders guidance (install command + manual path + rescan), not an error.
 *  2. The activation toggle stays disabled until the password gate is acknowledged. The server
 *     enforces the same rule; this asserts the screen does not contradict it.
 *  3. Each verification failure reason renders its own string, so a wrong cause never shows.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { BackupBinaryStatus, BackupSettingsSummary, BackupVerifyFailureReason } from '@hammoc/shared';
import { BackupSettingsSection } from '../BackupSettingsSection';
import { useBackupStore } from '../../../stores/backupStore';
import { toast } from 'sonner';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && Object.keys(opts).length > 0 ? `${key}:${JSON.stringify(opts)}` : key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// The directory browser is Epic 34's component, reused rather than reimplemented; its own
// suite covers it, so here it is reduced to a marker.
vi.mock('../../files/DirectoryBrowserDialog', () => ({
  DirectoryBrowserDialog: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="directory-browser" /> : null,
}));

// Story BS-39: the assistant chip has its own suite (it needs a router and the project list).
vi.mock('../BackupAssistantChip', () => ({
  BackupAssistantChip: () => <div data-testid="backup-assistant-chip" />,
}));

const load = vi.fn();

const MISSING_BINARY: BackupBinaryStatus = {
  installed: false,
  minVersion: '0.14.0',
  setupCommands: { install: 'winget install --id restic.restic -e' },
};

const INSTALLED_BINARY: BackupBinaryStatus = {
  installed: true,
  resolvedPath: '/usr/bin/restic',
  version: 'restic 0.19.1 compiled with go1.26.4 on linux/amd64',
  versionSupported: true,
  minVersion: '0.14.0',
  setupCommands: { install: 'sudo apt install restic' },
};

const BASE_SETTINGS: BackupSettingsSummary = {
  machineId: 'machine-1',
  hasCredentials: false,
  passwordAcknowledged: false,
  enabled: false,
  includeFileHistory: false,
  classificationDecisions: { global: {}, project: {} },
  schedule: { interval: 'manual', consecutiveFailures: 0 },
};

const HOST_KEY = {
  algorithm: 'ssh-ed25519',
  key: 'AAAAC3NzaC1lZDI1NTE5AAAAIAAAA',
  fingerprint: 'SHA256:CtPm+ehwmv8FC9jNxuqg5x2sHKiE7eroATpwHBb+Dc8',
};
const probeNasHostKey = vi.fn();

function seed(partial: Partial<ReturnType<typeof useBackupStore.getState>>): void {
  useBackupStore.setState({
    binary: MISSING_BINARY,
    settings: BASE_SETTINGS,
    ready: false,
    verify: null,
    revealedPassword: null,
    isLoading: false,
    isBusy: false,
    isInstallingBinary: false,
    binaryInstallError: null,
    isInstallingConnector: false,
    connectorInstallError: null,
    loadError: null,
    load,
    probeNasHostKey,
    ...partial,
  });
}

describe('BackupSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    load.mockResolvedValue(undefined);
    probeNasHostKey.mockResolvedValue({ ok: true, hostKey: HOST_KEY });
  });

  it('renders install guidance, a manual path field and a rescan button when restic is absent', async () => {
    seed({});
    render(<BackupSettingsSection />);

    await waitFor(() => expect(screen.getByTestId('backup-binary-missing')).toBeInTheDocument());
    expect(screen.getByText('winget install --id restic.restic -e')).toBeInTheDocument();
    expect(screen.getByLabelText('backup.binary.manualPath')).toBeInTheDocument();
    expect(screen.getByText('backup.binary.rescan')).toBeInTheDocument();
    // Guidance, not an error banner.
    expect(screen.queryByTestId('backup-verify-result')).not.toBeInTheDocument();
  });

  // RU-13.5 #14 / verify4 new-A: jsdom does no layout, so this pins the classes that decide it. A
  // text block sized by its own one-line width squeezes the button beside it on a phone until a
  // CJK label breaks between letters ("복/사", "비밀번호 보/기"); taking only the leftover width
  // (flex-1 from a zero basis, min-w-0 so it may wrap) leaves the button its full label width.
  it('lets the text beside a button take only the leftover width, so the button label never breaks', async () => {
    seed({});
    render(<BackupSettingsSection />);

    const command = await screen.findByText('winget install --id restic.restic -e');
    expect(command.className).toMatch(/(^|\s)flex-1(\s|$)/);
    expect(command.className).toMatch(/(^|\s)min-w-0(\s|$)/);
    // A spaced command wraps at its spaces (RU-13.2 v2 verify10 #20): break-all split it as
    // "instal / l". min-w-0 above lets the inherited overflow-wrap break a long token.
    expect(command.className).not.toMatch(/(^|\s)break-all(\s|$)/);

    const gateSentence = screen.getByText('backup.password.gateClosed');
    expect(gateSentence.className).toMatch(/(^|\s)flex-1(\s|$)/);
    expect(gateSentence.className).toMatch(/(^|\s)min-w-0(\s|$)/);
    // The sentence and the reveal button really are the two items of that row.
    expect(gateSentence.parentElement?.querySelector('[aria-label="backup.password.revealAriaLabel"]')).not.toBeNull();
  });

  it('offers the managed install when restic is absent and fires the store action', async () => {
    const installBinary = vi.fn().mockResolvedValue(undefined);
    seed({ installBinary });
    render(<BackupSettingsSection />);

    const button = await screen.findByTestId('backup-binary-install');
    fireEvent.click(button);
    expect(installBinary).toHaveBeenCalledTimes(1);
  });

  it('disables the install button and shows progress wording while installing', async () => {
    seed({ isInstallingBinary: true });
    render(<BackupSettingsSection />);

    const button = await screen.findByTestId('backup-binary-install');
    expect(button).toBeDisabled();
    expect(button.textContent).toContain('backup.binary.installing');
  });

  it('renders a distinct string for a failed managed install, manual guidance still on screen', async () => {
    seed({
      binaryInstallError: { reason: 'checksum-mismatch', errorMessage: 'digest mismatch' },
    });
    render(<BackupSettingsSection />);

    const error = await screen.findByTestId('backup-binary-install-error');
    expect(error.textContent).toContain('backup.binary.installFailed.checksumMismatch');
    expect(error.textContent).toContain('digest mismatch');
    // The fallback command survives the failure — the owner can still install by hand.
    expect(screen.getByText('winget install --id restic.restic -e')).toBeInTheDocument();
  });

  it('offers the managed install as the upgrade path when the version is blocked', async () => {
    const installBinary = vi.fn().mockResolvedValue(undefined);
    seed({ binary: { ...INSTALLED_BINARY, versionSupported: false }, installBinary });
    render(<BackupSettingsSection />);

    await waitFor(() => expect(screen.getByTestId('backup-version-blocked')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('backup-binary-install-upgrade'));
    expect(installBinary).toHaveBeenCalledTimes(1);
  });

  it('shows a failed status read as an error with a retry, not as "restic not installed"', async () => {
    seed({ binary: null, settings: null, loadError: 'Backup settings file is present but unreadable' });
    render(<BackupSettingsSection />);

    const block = await screen.findByTestId('backup-load-error');
    expect(block.textContent).toContain('backup.loadFailed');
    expect(block.textContent).toContain('Backup settings file is present but unreadable');
    expect(screen.queryByTestId('backup-binary-missing')).not.toBeInTheDocument();

    load.mockClear();
    fireEvent.click(screen.getByText('backup.retry'));
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('blocks on an unsupported version and says which version is required', async () => {
    seed({ binary: { ...INSTALLED_BINARY, versionSupported: false } });
    render(<BackupSettingsSection />);

    await waitFor(() => expect(screen.getByTestId('backup-version-blocked')).toBeInTheDocument());
    expect(screen.getByText(/backup\.binary\.versionUnsupported.*0\.14\.0/)).toBeInTheDocument();
  });

  it('keeps the activation toggle disabled until the password gate is acknowledged', async () => {
    seed({
      binary: INSTALLED_BINARY,
      settings: { ...BASE_SETTINGS, hasCredentials: true, destination: { kind: 'local', path: '/d' } },
      ready: false,
    });
    render(<BackupSettingsSection />);

    const toggle = await screen.findByTestId('backup-enabled-toggle');
    expect(toggle).toBeDisabled();
    expect(screen.getByText('backup.enabledBlocked')).toBeInTheDocument();
  });

  it('enables the toggle once the gate is open and every readiness axis holds', async () => {
    seed({
      binary: INSTALLED_BINARY,
      settings: {
        ...BASE_SETTINGS,
        destination: { kind: 'local', path: '/d' },
        hasCredentials: true,
        passwordAcknowledged: true,
        lastVerifiedAt: Date.now(),
      },
      ready: true,
    });
    render(<BackupSettingsSection />);

    expect(await screen.findByTestId('backup-enabled-toggle')).not.toBeDisabled();
  });

  it('keeps an enabled toggle switchable off after readiness is lost', async () => {
    // Enabled earlier, then a re-verify failed: readiness is gone but the owner must still be
    // able to turn backups off. The server accepts a disable unconditionally.
    seed({
      binary: INSTALLED_BINARY,
      settings: {
        ...BASE_SETTINGS,
        destination: { kind: 'local', path: '/d' },
        hasCredentials: true,
        passwordAcknowledged: true,
        enabled: true,
      },
      ready: false,
    });
    render(<BackupSettingsSection />);

    const toggle = await screen.findByTestId('backup-enabled-toggle');
    expect(toggle).toBeChecked();
    expect(toggle).not.toBeDisabled();
  });

  it('shows the one-time password with a confirmation checkbox gating the acknowledge button', async () => {
    seed({ binary: INSTALLED_BINARY, revealedPassword: 'one-time-secret-value' });
    render(<BackupSettingsSection />);

    await waitFor(() => expect(screen.getByTestId('backup-password-reveal')).toBeInTheDocument());
    expect(screen.getByText('one-time-secret-value')).toBeInTheDocument();
    // The acknowledge button cannot fire before the owner ticks "I stored it".
    expect(screen.getByText('backup.password.acknowledge').closest('button')).toBeDisabled();
  });

  // RU-13.5 v2 #11: a failed acknowledgement is reported, and no success toast follows it.
  it('reports a failed password acknowledgement instead of announcing success', async () => {
    const acknowledgePassword = vi.fn().mockRejectedValue(new Error('server restarting'));
    seed({ binary: INSTALLED_BINARY, revealedPassword: 'one-time-secret-value', acknowledgePassword });
    render(<BackupSettingsSection />);

    fireEvent.click(await screen.findByText('backup.password.storedConfirm'));
    fireEvent.click(screen.getByText('backup.password.acknowledge'));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('backup.requestFailed:{"message":"server restarting"}'),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  // RU-13.5 v2 #1: a status refresh that brings the same destination back must not reset a form
  // the owner is editing.
  it('keeps the owner\'s edits when a refresh brings back the same saved destination', async () => {
    const savedS3 = {
      ...BASE_SETTINGS,
      destination: { kind: 's3' as const, endpoint: 'https://s3.example', bucket: 'a' },
    };
    seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: false }, settings: savedS3 });
    render(<BackupSettingsSection />);

    fireEvent.click(await screen.findByTestId('backup-destination-kind-nas'));
    fireEvent.change(screen.getByTestId('backup-nas-address'), { target: { value: 'nas.local' } });
    // E.g. the connector install's envelope: a new summary object, same destination.
    act(() => useBackupStore.setState({ settings: { ...savedS3, destination: { ...savedS3.destination } } }));

    expect(screen.getByTestId('backup-connector-block')).toBeInTheDocument();
    expect((screen.getByTestId('backup-nas-address') as HTMLInputElement).value).toBe('nas.local');

    // A destination that really changed on the server still replaces the form.
    act(() =>
      useBackupStore.setState({
        settings: { ...savedS3, destination: { kind: 'local' as const, path: 'E:\\backup' } },
      }),
    );
    expect(screen.queryByTestId('backup-connector-block')).toBeNull();
  });

  const REASONS: BackupVerifyFailureReason[] = [
    'binary-missing',
    'version-unsupported',
    'connector-missing',
    'credentials-rejected',
    'bucket-missing',
    'network',
    'permission-denied',
    'repo-locked',
    'unknown',
  ];

  it.each(REASONS)('renders a distinct string for the %s failure reason', async (reason) => {
    seed({ binary: INSTALLED_BINARY, verify: { ok: false, reason } });
    render(<BackupSettingsSection />);

    const block = await screen.findByTestId('backup-verify-result');
    // Each reason maps to its own key — a shared fallback string would hide the real cause.
    expect(block.textContent).toContain(`backup.verify.${reason.replace(/-(.)/g, (_, c) => c.toUpperCase())}`);
  });

  it('shows the append-only key guidance for S3 and the honest no-protection note otherwise', async () => {
    seed({ binary: INSTALLED_BINARY });
    render(<BackupSettingsSection />);
    // The form starts on "this PC's folder" — a folder cannot be given an append-only key.
    expect(await screen.findByTestId('backup-no-delete-guarantee-note')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-append-only-note')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('backup-destination-kind-s3'));
    expect(screen.getByTestId('backup-append-only-note')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-no-delete-guarantee-note')).not.toBeInTheDocument();
  });

  describe('NAS destination (Story BS-23)', () => {
    it('offers three kinds, each with a one-line description', async () => {
      seed({ binary: INSTALLED_BINARY });
      render(<BackupSettingsSection />);
      for (const kind of ['local', 's3', 'nas']) {
        const tab = await screen.findByTestId(`backup-destination-kind-${kind}`);
        expect(tab.textContent).toContain(`backup.destination.${kind}`);
        expect(tab.textContent).toContain(`backup.destination.${kind}Hint`);
      }
    });

    it('gives every typed input in the S3 and NAS forms an example, credentials included (AC 16·17)', async () => {
      seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true } });
      render(<BackupSettingsSection />);
      const typedInputs = (form: Element) =>
        Array.from(form.querySelectorAll('input')).filter((input) => input.type !== 'checkbox');

      fireEvent.click(await screen.findByTestId('backup-destination-kind-s3'));
      expect(screen.getByTestId('backup-s3-access-key-id').getAttribute('placeholder')).toBe(
        'backup.destination.accessKeyIdPlaceholder',
      );
      expect(screen.getByTestId('backup-s3-secret-access-key').getAttribute('placeholder')).toBe(
        'backup.destination.secretAccessKeyPlaceholder',
      );
      const s3Form = screen.getByTestId('backup-s3-access-key-id').closest('div.grid')!;
      for (const input of typedInputs(s3Form)) {
        expect(input.getAttribute('placeholder'), input.outerHTML).toBeTruthy();
      }

      fireEvent.click(screen.getByTestId('backup-destination-kind-nas'));
      expect(screen.getByTestId('backup-nas-user').getAttribute('placeholder')).toBe(
        'backup.destination.nasUserPlaceholder',
      );
      expect(screen.getByTestId('backup-nas-password').getAttribute('placeholder')).toBe(
        'backup.destination.nasPasswordPlaceholder',
      );
      // The user name is the one credential whose shape varies by NAS — it gets a one-line hint too.
      expect(screen.getByTestId('backup-nas-user').closest('label')!.textContent).toContain(
        'backup.destination.nasUserHint',
      );
      for (const protocol of ['ftp', 'sftp', 'webdav']) {
        fireEvent.change(screen.getByTestId('backup-nas-protocol'), { target: { value: protocol } });
        for (const input of typedInputs(screen.getByTestId('backup-nas-form'))) {
          expect(input.getAttribute('placeholder'), `${protocol}: ${input.outerHTML}`).toBeTruthy();
        }
      }
    });

    it('shows the connector block with an install button only when NAS is chosen', async () => {
      const installConnector = vi.fn().mockResolvedValue(undefined);
      seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: false }, installConnector });
      render(<BackupSettingsSection />);

      await screen.findByTestId('backup-destination-block');
      // A local/S3 owner never meets the connector.
      expect(screen.queryByTestId('backup-connector-block')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('backup-destination-kind-s3'));
      expect(screen.queryByTestId('backup-connector-block')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('backup-destination-kind-nas'));
      expect(screen.getByTestId('backup-connector-block')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('backup-connector-install'));
      expect(installConnector).toHaveBeenCalledTimes(1);
    });

    it('reports the connector as installed and hides the install button once it is', async () => {
      seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true } });
      render(<BackupSettingsSection />);
      fireEvent.click(await screen.findByTestId('backup-destination-kind-nas'));
      expect(screen.getByTestId('backup-connector-block').textContent).toContain('backup.connector.installed');
      expect(screen.queryByTestId('backup-connector-install')).not.toBeInTheDocument();
    });

    it('submits the NAS draft with the password as a secret, then clears the password field', async () => {
      const setDestination = vi.fn().mockResolvedValue(undefined);
      seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true }, setDestination });
      render(<BackupSettingsSection />);
      fireEvent.click(await screen.findByTestId('backup-destination-kind-nas'));

      fireEvent.change(screen.getByTestId('backup-nas-protocol'), { target: { value: 'ftp' } });
      fireEvent.change(screen.getByTestId('backup-nas-address'), { target: { value: ' nas.local ' } });
      fireEvent.change(screen.getByTestId('backup-nas-user'), { target: { value: 'backup' } });
      const password = screen.getByTestId('backup-nas-password') as HTMLInputElement;
      fireEvent.change(password, { target: { value: 'nas pass!1' } });
      // FTP sends the password in the clear — said on screen, once, next to the choice.
      expect(screen.getByTestId('backup-nas-ftp-plaintext')).toBeInTheDocument();

      fireEvent.click(screen.getByText('backup.destination.save'));
      await waitFor(() => expect(setDestination).toHaveBeenCalledTimes(1));
      expect(setDestination).toHaveBeenCalledWith(
        { kind: 'nas', protocol: 'ftp', address: 'nas.local', user: 'backup' },
        { nasPassword: 'nas pass!1' },
        undefined,
      );
      await waitFor(() => expect(password.value).toBe(''));
    });

    it('keeps the save button disabled until address and user are filled', async () => {
      seed({ binary: INSTALLED_BINARY });
      render(<BackupSettingsSection />);
      fireEvent.click(await screen.findByTestId('backup-destination-kind-nas'));
      const save = screen.getByText('backup.destination.save').closest('button')!;
      expect(save).toBeDisabled();
      fireEvent.change(screen.getByTestId('backup-nas-address'), { target: { value: 'nas.local' } });
      expect(save).toBeDisabled();
      fireEvent.change(screen.getByTestId('backup-nas-user'), { target: { value: 'backup' } });
      expect(save).not.toBeDisabled();
    });

    it('takes a port only as a whole number 1–65535 — anything else is flagged and blocks the save', async () => {
      const setDestination = vi.fn().mockResolvedValue(undefined);
      seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true }, setDestination });
      render(<BackupSettingsSection />);
      fireEvent.click(await screen.findByTestId('backup-destination-kind-nas'));
      fireEvent.change(screen.getByTestId('backup-nas-address'), { target: { value: 'nas.local' } });
      fireEvent.change(screen.getByTestId('backup-nas-user'), { target: { value: 'backup' } });
      const save = screen.getByText('backup.destination.save').closest('button')!;
      const port = screen.getByTestId('backup-nas-port');
      for (const bad of ['22a', 'abc', '0', '70000']) {
        fireEvent.change(port, { target: { value: bad } });
        expect(screen.getByTestId('backup-nas-port-invalid')).toBeInTheDocument();
        expect(save).toBeDisabled();
      }
      fireEvent.change(port, { target: { value: ' 2222 ' } });
      expect(screen.queryByTestId('backup-nas-port-invalid')).toBeNull();
      // SFTP (the default) confirms the server first — the port is the one probed.
      fireEvent.click(save);
      fireEvent.click(await screen.findByText('backup.hostKey.promptConfirm'));
      await waitFor(() => expect(setDestination).toHaveBeenCalledTimes(1));
      expect(probeNasHostKey).toHaveBeenCalledWith({ address: 'nas.local', port: 2222 });
      expect(setDestination.mock.calls[0][0]).toMatchObject({ kind: 'nas', port: 2222 });
    });

    describe('SFTP host-key pin (trust on first use)', () => {
      const fillSftp = async () => {
        render(<BackupSettingsSection />);
        fireEvent.click(await screen.findByTestId('backup-destination-kind-nas'));
        fireEvent.change(screen.getByTestId('backup-nas-protocol'), { target: { value: 'sftp' } });
        fireEvent.change(screen.getByTestId('backup-nas-address'), { target: { value: 'nas.local' } });
        fireEvent.change(screen.getByTestId('backup-nas-user'), { target: { value: 'backup' } });
        return screen.getByText('backup.destination.save').closest('button')!;
      };
      const SAVED_SFTP = {
        ...BASE_SETTINGS,
        destination: { kind: 'nas' as const, protocol: 'sftp' as const, address: 'nas.local', user: 'backup', hostKey: HOST_KEY },
      };

      it('shows a first server\'s fingerprint and saves only after it is confirmed, carrying the key', async () => {
        const setDestination = vi.fn().mockResolvedValue(undefined);
        seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true }, setDestination });
        fireEvent.click(await fillSftp());
        expect((await screen.findByTestId('backup-host-key-prompt')).textContent).toContain(HOST_KEY.fingerprint);
        expect(screen.getByText('backup.hostKey.promptTitle')).toBeInTheDocument();
        expect(setDestination).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText('backup.hostKey.promptConfirm'));
        await waitFor(() => expect(setDestination).toHaveBeenCalledTimes(1));
        expect(setDestination.mock.calls[0][0]).toMatchObject({ protocol: 'sftp', hostKey: HOST_KEY });
      });

      it('cancelling the prompt saves nothing', async () => {
        const setDestination = vi.fn().mockResolvedValue(undefined);
        seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true }, setDestination });
        fireEvent.click(await fillSftp());
        await screen.findByTestId('backup-host-key-prompt');
        fireEvent.click(screen.getByText('button.cancel'));
        await waitFor(() => expect(screen.queryByTestId('backup-host-key-prompt')).toBeNull());
        expect(setDestination).not.toHaveBeenCalled();
      });

      it('re-saving against the SAME confirmed server asks nothing', async () => {
        const setDestination = vi.fn().mockResolvedValue(undefined);
        seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true }, settings: SAVED_SFTP, setDestination });
        render(<BackupSettingsSection />);
        fireEvent.click(await screen.findByText('backup.destination.save'));
        await waitFor(() => expect(setDestination).toHaveBeenCalledTimes(1));
        expect(probeNasHostKey).toHaveBeenCalledTimes(1);
        expect(screen.queryByTestId('backup-host-key-prompt')).toBeNull();
        expect(setDestination.mock.calls[0][0]).toMatchObject({ hostKey: HOST_KEY });
      });

      it('a DIFFERENT key than the stored one is a warning, not a routine confirmation', async () => {
        const setDestination = vi.fn().mockResolvedValue(undefined);
        const other = { ...HOST_KEY, key: 'AAAAC3NzaC1lZDI1NTE5AAAAIBBBB', fingerprint: 'SHA256:other' };
        probeNasHostKey.mockResolvedValueOnce({ ok: true, hostKey: other });
        seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true }, settings: SAVED_SFTP, setDestination });
        render(<BackupSettingsSection />);
        fireEvent.click(await screen.findByText('backup.destination.save'));
        expect(await screen.findByText('backup.hostKey.changedTitle')).toBeInTheDocument();
        expect(screen.getByTestId('backup-host-key-prompt').textContent).toContain('SHA256:other');
        // "Confirm as is on a trusted network" belongs to a first contact only.
        expect(screen.queryByText('backup.hostKey.promptHint')).toBeNull();
        expect(setDestination).not.toHaveBeenCalled();
      });

      // RU-13.5 v2 #12: no destination stored yet, but a key was confirmed in this form — a
      // different one answering next is a warning, not a second "first contact".
      it('a DIFFERENT key than the one confirmed earlier in this form is a warning too', async () => {
        const setDestination = vi.fn().mockResolvedValue(undefined);
        seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true }, setDestination });
        const save = await fillSftp();
        fireEvent.click(save);
        fireEvent.click(await screen.findByText('backup.hostKey.promptConfirm'));
        await waitFor(() => expect(setDestination).toHaveBeenCalledTimes(1));

        const other = { ...HOST_KEY, key: 'AAAAC3NzaC1lZDI1NTE5AAAAIBBBB', fingerprint: 'SHA256:other' };
        probeNasHostKey.mockResolvedValueOnce({ ok: true, hostKey: other });
        fireEvent.click(save);
        expect(await screen.findByText('backup.hostKey.changedTitle')).toBeInTheDocument();
        expect(screen.queryByText('backup.hostKey.promptHint')).toBeNull();
        expect(setDestination).toHaveBeenCalledTimes(1);
      });

      it('a server that cannot be read is reported and nothing is saved', async () => {
        const setDestination = vi.fn().mockResolvedValue(undefined);
        probeNasHostKey.mockResolvedValueOnce({ ok: false, reason: 'network' });
        seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true }, setDestination });
        fireEvent.click(await fillSftp());
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith('backup.hostKey.unreachable'));
        expect(setDestination).not.toHaveBeenCalled();
      });

      // RU-13.5 v2 verify14 #20: the attempt that ends at the host-key read has no verdict — the
      // previous attempt's "credentials rejected" must not stay under the new address.
      it('an attempt that ends at the host-key read leaves no previous verification result behind', async () => {
        const setDestination = vi.fn().mockResolvedValue(undefined);
        probeNasHostKey.mockResolvedValueOnce({ ok: false, reason: 'network' });
        seed({
          binary: { ...INSTALLED_BINARY, connectorInstalled: true },
          setDestination,
          verify: { ok: false, reason: 'credentials-rejected', errorMessage: 'permission denied (password)' },
        });
        const save = await fillSftp();
        expect(screen.getByTestId('backup-verify-result').textContent).toContain('backup.verify.credentialsRejected');
        fireEvent.click(save);
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith('backup.hostKey.unreachable'));
        expect(screen.queryByTestId('backup-verify-result')).toBeNull();
        expect(setDestination).not.toHaveBeenCalled();
      });

      it('asks a known server for its PINNED algorithm first, and compares by key — an added key type is no "changed" alarm', async () => {
        const setDestination = vi.fn().mockResolvedValue(undefined);
        const rsaPinned = { algorithm: 'rsa-sha2-512', key: 'AAAAB3NzaC1yc2EAAAA', fingerprint: 'SHA256:rsa' };
        // The server answers with the same RSA key, under the legacy algorithm name.
        probeNasHostKey.mockResolvedValueOnce({ ok: true, hostKey: { ...rsaPinned, algorithm: 'ssh-rsa' } });
        seed({
          binary: { ...INSTALLED_BINARY, connectorInstalled: true },
          settings: { ...SAVED_SFTP, destination: { ...SAVED_SFTP.destination, hostKey: rsaPinned } },
          setDestination,
        });
        render(<BackupSettingsSection />);
        fireEvent.click(await screen.findByText('backup.destination.save'));
        await waitFor(() => expect(setDestination).toHaveBeenCalledTimes(1));
        expect(probeNasHostKey).toHaveBeenCalledWith({ address: 'nas.local', preferAlgorithm: 'rsa-sha2-512' });
        expect(screen.queryByTestId('backup-host-key-prompt')).toBeNull();
      });

      it('a failing save after a matching probe is NOT reported as an unreachable server', async () => {
        const setDestination = vi.fn().mockRejectedValue(new Error('500'));
        seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true }, settings: SAVED_SFTP, setDestination });
        render(<BackupSettingsSection />);
        fireEvent.click(await screen.findByText('backup.destination.save'));
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith('backup.destination.saveFailed'));
        expect(toast.error).not.toHaveBeenCalledWith('backup.hostKey.unreachable');
      });

      it('shows the stored fingerprint only for the address AND port it was confirmed for', async () => {
        seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true }, settings: SAVED_SFTP });
        render(<BackupSettingsSection />);
        expect(await screen.findByTestId('backup-nas-host-key')).toBeInTheDocument();
        fireEvent.change(screen.getByTestId('backup-nas-port'), { target: { value: '2222' } });
        expect(screen.queryByTestId('backup-nas-host-key')).toBeNull();
      });

      it('FTP and WebDAV never ask', async () => {
        const setDestination = vi.fn().mockResolvedValue(undefined);
        seed({ binary: { ...INSTALLED_BINARY, connectorInstalled: true }, setDestination });
        const save = await fillSftp();
        fireEvent.change(screen.getByTestId('backup-nas-protocol'), { target: { value: 'ftp' } });
        fireEvent.click(save);
        await waitFor(() => expect(setDestination).toHaveBeenCalledTimes(1));
        expect(probeNasHostKey).not.toHaveBeenCalled();
      });
    });

    it('names the missing connector as the one blocking axis for a saved NAS destination', async () => {
      seed({
        binary: { ...INSTALLED_BINARY, connectorInstalled: false },
        settings: {
          ...BASE_SETTINGS,
          destination: { kind: 'nas', protocol: 'sftp', address: 'nas.local', user: 'u' },
          hasCredentials: true,
          passwordAcknowledged: true,
          lastVerifiedAt: Date.now(),
        },
        ready: false,
      });
      render(<BackupSettingsSection />);
      // The seeded destination selects the NAS kind, so the form shows the NAS fields.
      expect(await screen.findByTestId('backup-nas-form')).toBeInTheDocument();
      expect(screen.getByText('backup.run.blocked.connectorMissing')).toBeInTheDocument();
    });
  });

  describe('schedule (Story 49.3)', () => {
    it('offers the five discrete cadences and saves on change', async () => {
      const setScheduleInterval = vi.fn().mockResolvedValue(undefined);
      seed({ binary: INSTALLED_BINARY, schedule: {}, setScheduleInterval });
      render(<BackupSettingsSection />);

      const select = await screen.findByTestId('backup-schedule-interval');
      expect(select.querySelectorAll('option')).toHaveLength(5);

      fireEvent.change(select, { target: { value: '6h' } });
      expect(setScheduleInterval).toHaveBeenCalledWith('6h');
    });

    it('warns that the schedule is not running while the feature is off — but the choice stays', async () => {
      seed({
        binary: INSTALLED_BINARY,
        settings: { ...BASE_SETTINGS, enabled: false, schedule: { interval: '6h', consecutiveFailures: 0 } },
        schedule: {},
      });
      render(<BackupSettingsSection />);

      expect(await screen.findByTestId('backup-schedule-disabled-note')).toBeInTheDocument();
      expect(screen.getByTestId('backup-schedule-interval')).not.toBeDisabled();
    });

    it('shows no such warning when the interval is manual', async () => {
      seed({ binary: INSTALLED_BINARY, schedule: {} });
      render(<BackupSettingsSection />);
      await screen.findByTestId('backup-schedule-section');
      expect(screen.queryByTestId('backup-schedule-disabled-note')).not.toBeInTheDocument();
    });

    it('renders last success, next due, and hides a zero failure count', async () => {
      const lastSuccessAt = Date.UTC(2026, 8, 14, 3, 0, 0);
      const nextDueAt = lastSuccessAt + 6 * 3600_000;
      seed({
        binary: INSTALLED_BINARY,
        settings: {
          ...BASE_SETTINGS,
          enabled: true,
          schedule: { interval: '6h', lastSuccessAt, consecutiveFailures: 0 },
        },
        schedule: { nextDueAt },
      });
      render(<BackupSettingsSection />);

      const lastSuccess = await screen.findByTestId('backup-schedule-last-success');
      expect(lastSuccess.textContent).not.toBe('backup.schedule.noSuccessYet');
      expect(screen.getByTestId('backup-schedule-next-due')).toBeInTheDocument();
      expect(screen.queryByTestId('backup-schedule-failures')).not.toBeInTheDocument();
    });

    it('says "no successful backup yet" and shows a non-zero failure count', async () => {
      seed({
        binary: INSTALLED_BINARY,
        settings: { ...BASE_SETTINGS, schedule: { interval: '6h', consecutiveFailures: 2 } },
        schedule: {},
      });
      render(<BackupSettingsSection />);

      expect((await screen.findByTestId('backup-schedule-last-success')).textContent).toBe(
        'backup.schedule.noSuccessYet',
      );
      expect(screen.getByTestId('backup-schedule-failures').textContent).toBe('2');
    });

    it('renders first-backup-pending as an instruction, other skips as a note', async () => {
      seed({
        binary: INSTALLED_BINARY,
        schedule: { lastSkip: { at: Date.now(), reason: 'first-backup-pending' } },
      });
      const { unmount } = render(<BackupSettingsSection />);
      const instruction = await screen.findByTestId('backup-schedule-skip');
      expect(instruction.textContent).toContain('backup.schedule.skip.firstBackupPending');
      unmount();

      seed({
        binary: INSTALLED_BINARY,
        schedule: { lastSkip: { at: Date.now(), reason: 'overlap' } },
      });
      render(<BackupSettingsSection />);
      const note = await screen.findByTestId('backup-schedule-skip');
      expect(note.textContent).toContain('backup.schedule.skip.overlap');
    });

    it('always shows the server-off limitation (AC6)', async () => {
      seed({ binary: MISSING_BINARY, schedule: {} });
      render(<BackupSettingsSection />);
      expect((await screen.findByTestId('backup-schedule-limit')).textContent).toBe(
        'backup.schedule.limit',
      );
    });
  });

  /**
   * ISSUE-135: the way back to your own repository after a wiped home. Both halves matter —
   * the warning that stops a second identity from being minted, and the doorway that must
   * still be there for an owner who already walked past the warning.
   */
  describe('finding your own repository again (ISSUE-135)', () => {
    it('offers adoption when the destination already holds a foreign repository', async () => {
      const setDestination = vi.fn().mockResolvedValue(undefined);
      seed({ binary: INSTALLED_BINARY, existingMachineIds: ['the-old-machine'], setDestination });
      render(<BackupSettingsSection />);

      const prompt = await screen.findByTestId('backup-existing-repository-prompt');
      expect(prompt.textContent).toContain('the-old-machine');

      // Adopting opens the reconnect form rather than saving anything.
      fireEvent.click(screen.getByTestId('backup-existing-repository-adopt'));
      expect(await screen.findByTestId('backup-reconnect-password')).toBeTruthy();
      expect(setDestination).not.toHaveBeenCalled();

      // Creating anyway re-sends the same save WITH the confirmation.
      fireEvent.click(screen.getByTestId('backup-existing-repository-create'));
      await waitFor(() => expect(setDestination).toHaveBeenCalledTimes(1));
      expect(setDestination.mock.calls[0][2]).toBe(true);
    });

    it('keeps the reconnect doorway reachable after a destination is already verified', async () => {
      seed({
        binary: INSTALLED_BINARY,
        settings: {
          ...BASE_SETTINGS,
          destination: { kind: 'local', path: '/mnt/backup' },
          lastVerifiedAt: Date.now(),
        },
      });
      render(<BackupSettingsSection />);
      // Hiding it here was the trap: an owner who re-entered the destination after a wiped
      // home had no way back to the repository holding their history.
      expect(await screen.findByTestId('backup-reconnect-open')).toBeTruthy();
    });

    it('names a machine id with no repository behind it, not an unplugged disk (RU-13.4 v2 #23)', async () => {
      seed({
        binary: INSTALLED_BINARY,
        reconnectResult: { ok: false, rejected: 'repository-not-found' },
      });
      render(<BackupSettingsSection />);
      fireEvent.click(await screen.findByTestId('backup-reconnect-open'));

      const result = await screen.findByTestId('backup-reconnect-result');
      expect(result.textContent).toContain('backup.reconnect.repositoryNotFound');
      expect(result.textContent).not.toContain('backup.verify.repositoryMissing');
    });
  });

  // RU-13.4 v2 #29 (owner answer Q51 ⓑ): disconnecting a destination — one more button in the
  // destination's existing button row, behind a confirmation.
  describe('disconnecting the destination', () => {
    const connected = {
      ...BASE_SETTINGS,
      machineId: 'machine-old',
      destination: { kind: 'local' as const, path: '/mnt/backup' },
      repositoryPath: '/mnt/backup/hammoc/machine-old',
      hasCredentials: true,
    };

    it('offers no disconnect while there is no destination', async () => {
      seed({ binary: INSTALLED_BINARY });
      render(<BackupSettingsSection />);
      await screen.findByText('backup.destination.save');
      expect(screen.queryByTestId('backup-destination-disconnect')).not.toBeInTheDocument();
    });

    it('sits in the save / verify row and disconnects only after the confirmation, which names the machine id', async () => {
      const disconnectDestination = vi.fn().mockResolvedValue(undefined);
      seed({ binary: INSTALLED_BINARY, settings: connected, disconnectDestination });
      render(<BackupSettingsSection />);

      const button = await screen.findByTestId('backup-destination-disconnect');
      expect(button.parentElement).toBe(screen.getByText('backup.destination.save').closest('button')?.parentElement);
      fireEvent.click(button);
      expect(disconnectDestination).not.toHaveBeenCalled();
      expect(screen.getByText('backup.destination.disconnectBody')).toBeInTheDocument();
      expect(screen.getByTestId('backup-disconnect-machine-id').textContent).toContain('machine-old');

      fireEvent.click(screen.getByText('backup.destination.disconnectConfirm'));
      await waitFor(() => expect(disconnectDestination).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('backup.destination.disconnected'));
    });

    it('cancelling the confirmation disconnects nothing', async () => {
      const disconnectDestination = vi.fn().mockResolvedValue(undefined);
      seed({ binary: INSTALLED_BINARY, settings: connected, disconnectDestination });
      render(<BackupSettingsSection />);
      fireEvent.click(await screen.findByTestId('backup-destination-disconnect'));
      fireEvent.click(screen.getByText('button.cancel'));
      expect(disconnectDestination).not.toHaveBeenCalled();
    });

    it('reports a failed disconnect instead of announcing success', async () => {
      const disconnectDestination = vi.fn().mockRejectedValue(new Error('down'));
      seed({ binary: INSTALLED_BINARY, settings: connected, disconnectDestination });
      render(<BackupSettingsSection />);
      fireEvent.click(await screen.findByTestId('backup-destination-disconnect'));
      fireEvent.click(screen.getByText('backup.destination.disconnectConfirm'));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('backup.destination.disconnectFailed'));
      expect(toast.success).not.toHaveBeenCalled();
    });
  });
});
