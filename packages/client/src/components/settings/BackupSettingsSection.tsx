/**
 * BackupSettingsSection (Story 49.1, Epic 49)
 *
 * Settings › Backup — six blocks, in the order the owner has to satisfy them:
 * restic status → destination → append-only credential guidance → password gate →
 * verification result → running a backup (Story 49.2, in {@link BackupRunSection}).
 *
 * Two things this screen refuses to do:
 *  - It never drives a package manager. "Not installed" renders as guidance plus the managed
 *    install button — the SERVER downloads the pinned restic into `~/.hammoc/bin` (added after
 *    Epic 49 when winget's portable install proved able to report success while creating no
 *    `restic` command at all); the platform package-manager one-liner stays as the fallback.
 *  - It never treats the password gate as cosmetic. The activation toggle is disabled until the
 *    owner confirms they stored the password, and the server enforces the same rule — losing the
 *    password means the whole backup is unrecoverable, which is too expensive to leave to a
 *    screen remembering to disable a switch.
 *
 * Local destination paths reuse DirectoryBrowserDialog (Epic 34) rather than introducing a
 * second path-entry UI.
 *
 * Story BS-23 adds the NAS destination for owners who know neither S3 nor rclone: every kind
 * carries a one-line description, every field an example, and the connector (rclone) appears
 * only when NAS is chosen — under a role name, with a one-click managed install.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Archive,
  Check,
  Copy,
  Download,
  Eye,
  FolderOpen,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import type {
  BackupBinaryInstallFailureReason,
  BackupDestination,
  BackupNasHostKey,
  BackupNasProtocol,
  BackupScheduleInterval,
  BackupScheduleSkipReason,
  BackupVerifyFailureReason,
} from '@hammoc/shared';
import { BACKUP_DESTINATION_KINDS, BACKUP_NAS_PROTOCOLS, BACKUP_SCHEDULE_INTERVALS } from '@hammoc/shared';
import { useBackupStore } from '../../stores/backupStore';
import { DirectoryBrowserDialog } from '../files/DirectoryBrowserDialog';
import { ConfirmModal } from '../ConfirmModal';
import { BackupRunSection } from './BackupRunSection';
import { BackupRestoreSection } from './BackupRestoreSection';
import { BackupCapacitySection } from './BackupCapacitySection';
import { BackupLossAlertBanner } from '../BackupLossAlertBanner';
import { BackupAssistantChip } from './BackupAssistantChip';
import { GoogleDriveDestinationForm, useGoogleDriveDraft } from './GoogleDriveDestinationForm';
import { formatDateTime } from '../../utils/formatters';

/**
 * Skip reason → `settings` translation key (Story 49.3 AC7). `first-backup-pending` is worded
 * as an instruction, not a note: an empty repository plus an armed schedule skips forever
 * until the owner runs one manual backup, and only the screen can break that silence.
 */
const SKIP_REASON_KEY: Record<BackupScheduleSkipReason, string> = {
  overlap: 'backup.schedule.skip.overlap',
  'not-ready': 'backup.schedule.skip.notReady',
  'first-backup-pending': 'backup.schedule.skip.firstBackupPending',
};

/** Managed-install failure reason → `settings` translation key. Same enum-in, string-out rule. */
const INSTALL_REASON_KEY: Record<BackupBinaryInstallFailureReason, string> = {
  'unsupported-platform': 'backup.binary.installFailed.unsupportedPlatform',
  'download-failed': 'backup.binary.installFailed.downloadFailed',
  'checksum-mismatch': 'backup.binary.installFailed.checksumMismatch',
  'write-failed': 'backup.binary.installFailed.writeFailed',
};

/** Verification failure reason → `settings` translation key. Server sends the enum; we localize. */
export const VERIFY_REASON_KEY: Record<BackupVerifyFailureReason, string> = {
  'binary-missing': 'backup.verify.binaryMissing',
  'version-unsupported': 'backup.verify.versionUnsupported',
  'connector-missing': 'backup.verify.connectorMissing',
  'host-key-mismatch': 'backup.verify.hostKeyMismatch',
  'repository-missing': 'backup.verify.repositoryMissing',
  'credentials-rejected': 'backup.verify.credentialsRejected',
  'bucket-missing': 'backup.verify.bucketMissing',
  network: 'backup.verify.network',
  'permission-denied': 'backup.verify.permissionDenied',
  'repo-locked': 'backup.verify.repoLocked',
  'gdrive-signed-out': 'backup.verify.gdriveSignedOut',
  unknown: 'backup.verify.unknown',
};

/** Shown in the port hint so "leave empty" has a concrete meaning. WebDAV's port rides its URL. */
const NAS_DEFAULT_PORT: Record<Exclude<BackupNasProtocol, 'webdav'>, number> = { ftp: 21, sftp: 22 };

export function BackupSettingsSection() {
  const { t } = useTranslation('settings');
  const {
    binary,
    settings,
    ready,
    verify,
    revealedPassword,
    isLoading,
    isBusy,
    loadError,
    schedule,
    load,
    setBinaryPath,
    installBinary,
    isInstallingBinary,
    binaryInstallError,
    installConnector,
    probeNasHostKey,
    isInstallingConnector,
    connectorInstallError,
    rescanBinary,
    setDestination,
    disconnectDestination,
    verifyConnection,
    clearVerifyResult,
    revealPassword,
    acknowledgePassword,
    setEnabled,
    setScheduleInterval,
    reconnectResult,
    reconnectCandidates,
    existingMachineIds,
    reconnect,
    discoverReconnect,
    clearReconnect,
  } = useBackupStore();

  const [manualPathDraft, setManualPathDraft] = useState('');
  const [kind, setKind] = useState<BackupDestination['kind']>('local');
  const [localPath, setLocalPath] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [region, setRegion] = useState('');
  const [bucket, setBucket] = useState('');
  const [prefix, setPrefix] = useState('');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  // Story BS-23: the NAS draft. The password is held like the S3 keys — in memory, cleared
  // after a save, never echoed back from the server.
  const [nasProtocol, setNasProtocol] = useState<BackupNasProtocol>('sftp');
  const [nasAddress, setNasAddress] = useState('');
  const [nasPort, setNasPort] = useState('');
  const [nasUser, setNasUser] = useState('');
  const [nasPassword, setNasPassword] = useState('');
  const [nasPath, setNasPath] = useState('');
  const [browserOpen, setBrowserOpen] = useState(false);
  const [stored, setStored] = useState(false);
  // Story 49.4 (AC9): the reconnect doorway — collapsed by default, password held in memory only.
  const [reconnectOpen, setReconnectOpen] = useState(false);
  const [reconnectPassword, setReconnectPassword] = useState('');
  const [reconnectMachineId, setReconnectMachineId] = useState('');
  // BS-23 host-key pin: the SFTP server identity confirmed in this form (reused for the
  // "create a new repository anyway" re-save, which follows before anything is stored), the
  // pending "is this your server?" prompt, and the probe in flight.
  const [confirmedHostKey, setConfirmedHostKey] = useState<{ address: string; port: number; hostKey: BackupNasHostKey } | null>(null);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<{ hostKey: BackupNasHostKey; changed: boolean; proceed: () => void } | null>(null);
  const [probingHostKey, setProbingHostKey] = useState(false);
  // RU-13.4 v2 #29: the disconnect confirmation.
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  // Story BS-50: the Google Drive sign-in and folder choice.
  const savedGdrive = settings?.destination?.kind === 'gdrive' ? settings.destination : undefined;
  const gdrive = useGoogleDriveDraft(savedGdrive, Boolean(savedGdrive && settings?.hasCredentials));
  // NAS and Google Drive reach their storage through the connector (BS-23 · BS-50).
  const needsConnector = kind === 'nas' || kind === 'gdrive';

  useEffect(() => {
    void load();
  }, [load]);

  // Seed the form from persisted state once it arrives, so re-opening the section shows the
  // configured destination rather than empty fields. Keyed on the destination's CONTENT: every
  // status refresh (connector install, verify, a round ending) brings a new summary object, and
  // re-seeding on each one threw away the owner's edits mid-form (RU-13.5 v2 #1). Only a
  // destination that actually changed on the server replaces the form.
  const savedDestinationKey = JSON.stringify(settings?.destination ?? null);
  useEffect(() => {
    const destination = JSON.parse(savedDestinationKey) as BackupDestination | null;
    if (!destination) return;
    setKind(destination.kind);
    if (destination.kind === 'local') {
      setLocalPath(destination.path);
    } else if (destination.kind === 's3') {
      setEndpoint(destination.endpoint);
      setRegion(destination.region ?? '');
      setBucket(destination.bucket);
      setPrefix(destination.prefix ?? '');
    } else if (destination.kind === 'nas') {
      setNasProtocol(destination.protocol);
      setNasAddress(destination.address);
      setNasPort(destination.port !== undefined ? String(destination.port) : '');
      setNasUser(destination.user);
      setNasPath(destination.path ?? '');
    }
  }, [savedDestinationKey]);

  useEffect(() => {
    setManualPathDraft(settings?.manualResticPath ?? '');
  }, [settings?.manualResticPath]);

  const copy = useCallback(
    async (value: string) => {
      try {
        await navigator.clipboard.writeText(value);
        toast.success(t('backup.copied'));
      } catch {
        toast.error(t('backup.copyFailed'));
      }
    },
    [t],
  );

  // Empty = the protocol default; anything else must be a whole port number — never a
  // silent partial read ("22a" as 22) or a silent fallback to the default.
  const nasPortText = nasPort.trim();
  const nasPortValid =
    nasProtocol === 'webdav' ||
    nasPortText === '' ||
    (/^\d+$/.test(nasPortText) && Number(nasPortText) >= 1 && Number(nasPortText) <= 65535);

  // The form's draft as a destination — ONE builder for the save and the reconnect, which both
  // submit the same fields (a second copy would be the same form twice, and would drift).
  // Google Drive builds its destination asynchronously (a new folder is created first) —
  // `withConfirmedDestination` asks the Drive draft for it, so this builder covers the rest.
  const buildDraft = useCallback((): Exclude<BackupDestination, { kind: 'gdrive' }> => {
    if (kind === 'local') return { kind: 'local', path: localPath.trim() };
    if (kind === 's3') {
      return {
        kind: 's3',
        endpoint: endpoint.trim(),
        bucket: bucket.trim(),
        ...(region.trim() ? { region: region.trim() } : {}),
        ...(prefix.trim() ? { prefix: prefix.trim() } : {}),
      };
    }
    return {
      kind: 'nas',
      protocol: nasProtocol,
      address: nasAddress.trim(),
      user: nasUser.trim(),
      ...(nasProtocol !== 'webdav' && nasPortText !== '' ? { port: Number(nasPortText) } : {}),
      ...(nasPath.trim() ? { path: nasPath.trim() } : {}),
    };
  }, [kind, localPath, endpoint, bucket, region, prefix, nasProtocol, nasAddress, nasPortText, nasUser, nasPath]);

  // Only secrets the owner typed this time — an empty field means "keep what is stored".
  const buildDraftSecrets = useCallback(
    () => ({
      ...(accessKeyId ? { s3AccessKeyId: accessKeyId } : {}),
      ...(secretAccessKey ? { s3SecretAccessKey: secretAccessKey } : {}),
      ...(nasPassword ? { nasPassword } : {}),
    }),
    [accessKeyId, secretAccessKey, nasPassword],
  );

  const draftComplete =
    kind === 'local'
      ? localPath.trim().length > 0
      : kind === 's3'
        ? endpoint.trim().length > 0 && bucket.trim().length > 0
        : kind === 'gdrive'
          ? gdrive.ready && binary?.gdriveAvailable === true
          : nasAddress.trim().length > 0 && nasUser.trim().length > 0 && nasPortValid;

  /**
   * BS-23 host-key pin: run `action` with the form's destination — for SFTP, carrying the
   * server identity the owner confirmed. The server is asked for its key on EVERY save: the
   * same key already confirmed for this address and port (stored, or earlier in this form)
   * goes through silently; a new one is shown for confirmation — and a DIFFERENT one than the
   * stored key as a warning, since that is either a reinstalled NAS or an impostor. Re-saving
   * is how the owner accepts a reinstalled NAS, so a stored key is never reused unasked.
   * Cancelling, or a server that cannot be read, runs nothing.
   */
  const withConfirmedDestination = useCallback(
    async (
      action: (destination: BackupDestination, secrets?: { gdriveLogin?: string }) => Promise<void>,
      options?: { existingOnly?: boolean },
    ) => {
      // A new attempt begins here — before the host-key read, which can end it without a verdict
      // (unreachable server, a cancelled prompt): the previous attempt's result must not stay
      // under the new destination as if it were this one's (RU-13.5 v2 verify14 #20).
      clearVerifyResult();
      if (kind === 'gdrive') {
        const resolved = await gdrive.resolve(options);
        return resolved ? action(resolved.destination, resolved.secrets) : undefined;
      }
      const draft = buildDraft();
      if (draft.kind !== 'nas' || draft.protocol !== 'sftp') return action(draft);
      const port = draft.port ?? 22;
      const saved = settings?.destination;
      const storedKey =
        saved?.kind === 'nas' && saved.protocol === 'sftp' && saved.address === draft.address && (saved.port ?? 22) === port
          ? saved.hostKey
          : undefined;
      const formKey =
        confirmedHostKey?.address === draft.address && confirmedHostKey.port === port ? confirmedHostKey.hostKey : undefined;
      // Only the PROBE's failure is "server unreachable" — the action's own errors (a failed
      // save or reconnect request) are the action's to report, so it runs outside this try.
      let result: Awaited<ReturnType<typeof probeNasHostKey>>;
      setProbingHostKey(true);
      try {
        result = await probeNasHostKey({
          address: draft.address,
          ...(draft.port !== undefined ? { port } : {}),
          // The pinned algorithm first: a server that merely ADDED a key type still shows
          // the key that was confirmed, not a "changed" warning.
          ...((storedKey ?? formKey) ? { preferAlgorithm: (storedKey ?? formKey)!.algorithm } : {}),
        });
      } catch {
        result = { ok: false, reason: 'network' };
      } finally {
        setProbingHostKey(false);
      }
      if (!result.ok) {
        toast.error(
          result.reason === 'network'
            ? t('backup.hostKey.unreachable')
            : t('backup.hostKey.notSftp', { message: result.errorMessage ?? '' }),
        );
        return;
      }
      const probed = result.hostKey;
      // The key blob is the identity; `ssh-rsa` and `rsa-sha2-*` name the same RSA key.
      const same = (known?: BackupNasHostKey) => known?.key === probed.key;
      if (same(storedKey) || same(formKey)) return action({ ...draft, hostKey: probed });
      setHostKeyPrompt({
        hostKey: probed,
        // Either confirmed key counts: one confirmed earlier in this form (no destination stored
        // yet, e.g. a reconnect that was refused) is just as much "the server you confirmed
        // before", and a different answer must warn, not ask as if first met (RU-13.5 v2 #12).
        changed: storedKey !== undefined || formKey !== undefined,
        proceed: () => {
          setConfirmedHostKey({ address: draft.address, port, hostKey: probed });
          void action({ ...draft, hostKey: probed });
        },
      });
    },
    [kind, gdrive, buildDraft, settings?.destination, confirmedHostKey, probeNasHostKey, clearVerifyResult, t],
  );

  const handleSaveDestination = useCallback(
    (confirmNewIdentity?: boolean) =>
      withConfirmedDestination(async (destination, gdriveSecrets) => {
        try {
          await setDestination(destination, { ...buildDraftSecrets(), ...gdriveSecrets }, confirmNewIdentity);
          // Secrets are written; drop the in-form copies so they do not linger in the DOM.
          setAccessKeyId('');
          setSecretAccessKey('');
          setNasPassword('');
          if (gdriveSecrets) gdrive.afterSave();
        } catch {
          toast.error(t('backup.destination.saveFailed'));
        }
      }),
    [withConfirmedDestination, buildDraftSecrets, setDestination, gdrive, t],
  );

  const handleDisconnect = useCallback(async () => {
    setDisconnectOpen(false);
    try {
      await disconnectDestination();
      // The acknowledgement went with the password; the form's tick must not stand for it.
      setStored(false);
      toast.success(t('backup.destination.disconnected'));
    } catch {
      toast.error(t('backup.destination.disconnectFailed'));
    }
  }, [disconnectDestination, t]);

  const handleAcknowledge = useCallback(async () => {
    try {
      await acknowledgePassword();
    } catch (err) {
      // The store reports most failures itself; this one rejects so no success follows it.
      toast.error(t('backup.requestFailed', { message: err instanceof Error ? err.message : String(err) }));
      return;
    }
    setStored(false);
    toast.success(t('backup.password.acknowledged'));
  }, [acknowledgePassword, t]);

  // Reuses the destination form drafts — the reconnect destination IS a destination.
  const handleReconnect = useCallback(
    () =>
      withConfirmedDestination((destination, gdriveSecrets) =>
        reconnect({
          destination,
          password: reconnectPassword,
          ...(reconnectMachineId.trim() ? { machineId: reconnectMachineId.trim() } : {}),
          ...buildDraftSecrets(),
          ...gdriveSecrets,
        }),
        { existingOnly: true },
      ),
    [withConfirmedDestination, buildDraftSecrets, reconnectPassword, reconnectMachineId, reconnect],
  );

  if (isLoading && !binary) {
    return (
      <section className="space-y-3" data-testid="backup-settings-section">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">{t('backup.title')}</h3>
        <div className="flex items-center justify-center py-6">
          <Loader2 className="w-5 h-5 animate-spin text-gray-400 dark:text-gray-500" />
        </div>
      </section>
    );
  }

  const versionBlocked = binary?.installed === true && binary.versionSupported === false;
  const gateOpen = settings?.passwordAcknowledged === true;

  // A backup can start only when the feature is on AND every readiness axis still holds. The
  // second half matters on its own: readiness is lost after enabling when a re-verification
  // fails or restic is uninstalled, and the server refuses the run either way.
  const canRun = ready && settings?.enabled === true;
  // Name the ONE axis that is blocking, rather than a generic "not ready".
  //
  // These are short strings of their own rather than the long explanations the blocks above
  // already show. Reusing those put the identical sentence on screen twice — a pointer belongs
  // next to the disabled button, while the full explanation stays in the block that owns the axis.
  const blockedReason = canRun
    ? ''
    : binary?.installed !== true
      ? t('backup.run.blocked.notInstalled')
      : versionBlocked
        ? t('backup.run.blocked.versionUnsupported')
        : !settings?.destination
          ? t('backup.run.blocked.noDestination')
          : (settings.destination.kind === 'nas' || settings.destination.kind === 'gdrive') && binary?.connectorInstalled !== true
            ? t('backup.run.blocked.connectorMissing')
          : !settings?.hasCredentials
            ? t('backup.run.blocked.noCredentials')
            : !gateOpen
              ? t('backup.run.blocked.gateNotAcknowledged')
              : settings?.lastVerifiedAt === undefined
                ? t('backup.run.blocked.notVerified')
                : t('backup.run.blocked.notEnabled');

  // No `id`/`htmlFor` anywhere below: SettingsPage renders each section TWICE (desktop pane +
  // mobile accordion), so any id would be duplicated in the document and every label would bind
  // to whichever copy came first — on mobile, the label would point at the desktop input.
  // Wrapping the input in its label gives implicit association, which is duplicate-safe.
  const inputClass =
    'w-full px-3 py-2 rounded-md text-sm bg-white dark:bg-surface-sunken border border-gray-300 ' +
    'dark:border-surface-line-strong text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500';
  const labelClass = 'block text-xs text-gray-500 dark:text-gray-400 mb-1';
  const hintClass = 'block mt-1 text-[11px] leading-snug text-gray-500 dark:text-gray-400';
  const buttonClass =
    'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs border border-gray-300 ' +
    'dark:border-surface-line-strong text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle ' +
    'transition-colors disabled:opacity-50 disabled:cursor-not-allowed';

  // A failed status read replaces the whole screen. Rendering the blocks without data would show
  // "restic not installed" — a corrupt backup.json the server deliberately refused to paper over
  // would read as an install problem, and every action below would fail against the same file.
  if (loadError) {
    return (
      <section className="space-y-3" data-testid="backup-settings-section">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">{t('backup.title')}</h3>
        <div
          className="flex items-start gap-2 p-3 rounded-md bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800"
          data-testid="backup-load-error"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 text-red-500 shrink-0" />
          <div className="text-xs space-y-2">
            <p className="text-red-700 dark:text-red-300">{t('backup.loadFailed')}</p>
            <p className="text-gray-500 dark:text-gray-400 font-mono [overflow-wrap:anywhere]">{loadError}</p>
            <button type="button" className={buttonClass} disabled={isLoading} onClick={() => void load()}>
              <RefreshCw className="w-3.5 h-3.5" />
              {t('backup.retry')}
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="space-y-8" data-testid="backup-settings-section">
      <div>
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white flex items-center gap-2">
          <Archive className="w-4 h-4" />
          {t('backup.title')}
        </h3>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t('backup.description')}</p>
        {/* Story BS-39: hand the whole setup (or a later check/change) to an AI conversation */}
        <div className="mt-3">
          <BackupAssistantChip />
        </div>
      </div>

      {/* Mass-loss alert banner (Story 49.5) — no autoLoad: this section already loads on open */}
      <BackupLossAlertBanner />

      {/* ── 1. restic status ── */}
      <div className="space-y-3" data-testid="backup-binary-block">
        <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200">{t('backup.binary.title')}</h4>

        {binary?.installed ? (
          <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-sm">
            <dt className="text-gray-500 dark:text-gray-400">{t('backup.binary.path')}</dt>
            <dd className="text-gray-900 dark:text-white break-all font-mono text-xs">{binary.resolvedPath}</dd>
            <dt className="text-gray-500 dark:text-gray-400">{t('backup.binary.version')}</dt>
            <dd className="text-gray-900 dark:text-white break-all">{binary.version}</dd>
          </dl>
        ) : (
          <div className="space-y-2" data-testid="backup-binary-missing">
            <p className="text-sm text-gray-600 dark:text-gray-300">{t('backup.binary.notInstalled')}</p>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                className={buttonClass}
                disabled={isInstallingBinary}
                onClick={() => void installBinary()}
                data-testid="backup-binary-install"
              >
                {isInstallingBinary ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                <span>{isInstallingBinary ? t('backup.binary.installing') : t('backup.binary.autoInstall')}</span>
              </button>
              <span className="text-xs text-gray-500 dark:text-gray-400">
                {t('backup.binary.autoInstallHint')}
              </span>
            </div>
            {/* The command takes only the width the button leaves (and wraps inside it): sized by its
                own one-line width, it squeezed the button until a CJK label broke between letters. */}
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 text-xs px-2 py-1.5 rounded bg-gray-100 dark:bg-surface-subtle text-gray-700 dark:text-gray-300 font-mono">
                {binary?.setupCommands.install}
              </code>
              <button
                type="button"
                className={buttonClass}
                onClick={() => void copy(binary?.setupCommands.install ?? '')}
                aria-label={t('backup.binary.copyInstallAriaLabel')}
              >
                <Copy className="w-3.5 h-3.5" />
                {t('backup.copy')}
              </button>
            </div>
          </div>
        )}

        {versionBlocked && (
          <div
            className="flex items-start gap-2 p-3 rounded-md bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800"
            data-testid="backup-version-blocked"
          >
            <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
            <div className="space-y-2">
              <p className="text-xs text-amber-700 dark:text-amber-300">
                {t('backup.binary.versionUnsupported', { min: binary?.minVersion })}
              </p>
              {/* The managed download shadows the too-old PATH binary — one click replaces it. */}
              <button
                type="button"
                className={buttonClass}
                disabled={isInstallingBinary}
                onClick={() => void installBinary()}
                data-testid="backup-binary-install-upgrade"
              >
                {isInstallingBinary ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                <span>{isInstallingBinary ? t('backup.binary.installing') : t('backup.binary.autoInstall')}</span>
              </button>
            </div>
          </div>
        )}

        {binaryInstallError && (
          <div
            className="flex items-start gap-2 p-3 rounded-md bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800"
            data-testid="backup-binary-install-error"
          >
            <AlertTriangle className="w-4 h-4 mt-0.5 text-red-500 shrink-0" />
            <div className="text-xs space-y-1">
              <p className="text-red-700 dark:text-red-300">
                {t(INSTALL_REASON_KEY[binaryInstallError.reason])}
              </p>
              {binaryInstallError.errorMessage && (
                <p className="text-gray-500 dark:text-gray-400 font-mono [overflow-wrap:anywhere]">
                  {binaryInstallError.errorMessage}
                </p>
              )}
            </div>
          </div>
        )}

        <div className="flex flex-col sm:flex-row sm:items-end gap-2">
          <label className="flex-1 block">
            <span className={labelClass}>{t('backup.binary.manualPath')}</span>
            <input
              className={inputClass}
              value={manualPathDraft}
              onChange={(e) => setManualPathDraft(e.target.value)}
              placeholder={t('backup.binary.manualPathPlaceholder')}
            />
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              className={buttonClass}
              disabled={isBusy}
              onClick={() => void setBinaryPath(manualPathDraft.trim() || null)}
            >
              {t('backup.binary.saveManualPath')}
            </button>
            <button
              type="button"
              className={buttonClass}
              disabled={isBusy}
              onClick={() => void rescanBinary()}
              aria-label={t('backup.binary.rescanAriaLabel')}
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {t('backup.binary.rescan')}
            </button>
          </div>
        </div>
      </div>

      {/* ── 2. destination ── */}
      <div className="space-y-3" data-testid="backup-destination-block">
        <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200">{t('backup.destination.title')}</h4>

        {/* Every kind says what it is in one line (BS-23 AC15) — the owner picks by meaning,
            not by a format name they may never have heard of. */}
        <div className="grid gap-2 sm:grid-cols-2" role="tablist" aria-label={t('backup.destination.title')}>
          {BACKUP_DESTINATION_KINDS.map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={kind === value}
              data-testid={`backup-destination-kind-${value}`}
              onClick={() => setKind(value)}
              className={`text-left px-3 py-2 rounded-md border transition-colors ${
                kind === value
                  ? 'bg-blue-50 dark:bg-blue-900/30 border-blue-400'
                  : 'border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-subtle'
              }`}
            >
              <span
                className={`block text-xs font-medium ${
                  kind === value ? 'text-blue-700 dark:text-blue-300' : 'text-gray-700 dark:text-gray-200'
                }`}
              >
                {t(`backup.destination.${value}`)}
              </span>
              <span className="block mt-0.5 text-[11px] leading-snug text-gray-500 dark:text-gray-400">
                {t(`backup.destination.${value}Hint`)}
              </span>
            </button>
          ))}
        </div>

        {needsConnector && (
          // The connector appears HERE and only here: a local/S3 owner never meets it, and a
          // NAS or Google Drive owner meets it as a role ("connector"), not as a tool to learn.
          <div
            className={`flex items-start gap-2 p-3 rounded-md border ${
              binary?.connectorInstalled
                ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800'
                : 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800'
            }`}
            data-testid="backup-connector-block"
          >
            {binary?.connectorInstalled ? (
              <Check className="w-4 h-4 mt-0.5 text-green-500 shrink-0" />
            ) : (
              <Download className="w-4 h-4 mt-0.5 text-blue-500 shrink-0" />
            )}
            <div className="text-xs space-y-2 flex-1">
              <p className="font-medium text-gray-800 dark:text-gray-100">{t('backup.connector.title')}</p>
              {binary?.connectorInstalled ? (
                <p className="text-green-700 dark:text-green-300">{t('backup.connector.installed')}</p>
              ) : (
                <>
                  <p className="text-gray-600 dark:text-gray-300">{t('backup.connector.missing')}</p>
                  <button
                    type="button"
                    className={buttonClass}
                    disabled={isInstallingConnector}
                    onClick={() => void installConnector()}
                    data-testid="backup-connector-install"
                  >
                    {isInstallingConnector ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    <span>{isInstallingConnector ? t('backup.connector.installing') : t('backup.connector.install')}</span>
                  </button>
                </>
              )}
              {connectorInstallError && (
                <div data-testid="backup-connector-install-error">
                  <p className="text-red-700 dark:text-red-300">
                    {t(INSTALL_REASON_KEY[connectorInstallError.reason])}
                  </p>
                  {connectorInstallError.errorMessage && (
                    <p className="text-gray-500 dark:text-gray-400 font-mono [overflow-wrap:anywhere]">
                      {connectorInstallError.errorMessage}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {kind === 'local' ? (
          <div>
            <span className={labelClass}>{t('backup.destination.localPath')}</span>
            <div className="flex gap-2">
              <label className="flex-1 block">
                <span className="sr-only">{t('backup.destination.localPath')}</span>
                <input className={inputClass} value={localPath} readOnly />
              </label>
              <button
                type="button"
                className={buttonClass}
                onClick={() => setBrowserOpen(true)}
                aria-label={t('backup.destination.browseAriaLabel')}
              >
                <FolderOpen className="w-3.5 h-3.5" />
                {t('backup.destination.browse')}
              </button>
            </div>
          </div>
        ) : kind === 's3' ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className={labelClass}>{t('backup.destination.endpoint')}</span>
              <input
                className={inputClass}
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder={t('backup.destination.endpointPlaceholder')}
              />
              <span className={hintClass}>{t('backup.destination.endpointHint')}</span>
            </label>
            <label className="block">
              <span className={labelClass}>{t('backup.destination.region')}</span>
              <input
                className={inputClass}
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                placeholder={t('backup.destination.regionPlaceholder')}
              />
              <span className={hintClass}>{t('backup.destination.regionHint')}</span>
            </label>
            <label className="block">
              <span className={labelClass}>{t('backup.destination.bucket')}</span>
              <input
                className={inputClass}
                value={bucket}
                onChange={(e) => setBucket(e.target.value)}
                placeholder={t('backup.destination.bucketPlaceholder')}
              />
              <span className={hintClass}>{t('backup.destination.bucketHint')}</span>
            </label>
            <label className="block">
              <span className={labelClass}>{t('backup.destination.prefix')}</span>
              <input
                className={inputClass}
                value={prefix}
                onChange={(e) => setPrefix(e.target.value)}
                placeholder={t('backup.destination.prefixPlaceholder')}
              />
              <span className={hintClass}>{t('backup.destination.prefixHint')}</span>
            </label>
            <label className="block">
              <span className={labelClass}>{t('backup.destination.accessKeyId')}</span>
              <input
                className={inputClass}
                value={accessKeyId}
                onChange={(e) => setAccessKeyId(e.target.value)}
                autoComplete="off"
                placeholder={t('backup.destination.accessKeyIdPlaceholder')}
                data-testid="backup-s3-access-key-id"
              />
              <span className={hintClass}>{t('backup.destination.accessKeyHint')}</span>
            </label>
            <label className="block">
              <span className={labelClass}>{t('backup.destination.secretAccessKey')}</span>
              <input
                type="password"
                className={inputClass}
                value={secretAccessKey}
                onChange={(e) => setSecretAccessKey(e.target.value)}
                autoComplete="off"
                placeholder={t('backup.destination.secretAccessKeyPlaceholder')}
                data-testid="backup-s3-secret-access-key"
              />
            </label>
          </div>
        ) : kind === 'gdrive' ? (
          <GoogleDriveDestinationForm draft={gdrive} available={binary?.gdriveAvailable === true} />
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="backup-nas-form">
            <label className="block">
              <span className={labelClass}>{t('backup.destination.nasProtocol')}</span>
              <select
                className={inputClass}
                value={nasProtocol}
                onChange={(e) => setNasProtocol(e.target.value as BackupNasProtocol)}
                data-testid="backup-nas-protocol"
              >
                {BACKUP_NAS_PROTOCOLS.map((value) => (
                  <option key={value} value={value}>
                    {t(`backup.destination.nasProtocols.${value}`)}
                  </option>
                ))}
              </select>
              <span className={hintClass}>{t('backup.destination.nasProtocolHint')}</span>
            </label>
            <label className="block">
              <span className={labelClass}>
                {t(nasProtocol === 'webdav' ? 'backup.destination.nasUrl' : 'backup.destination.nasAddress')}
              </span>
              <input
                className={inputClass}
                value={nasAddress}
                onChange={(e) => setNasAddress(e.target.value)}
                placeholder={t(
                  nasProtocol === 'webdav'
                    ? 'backup.destination.nasUrlPlaceholder'
                    : 'backup.destination.nasAddressPlaceholder',
                )}
                data-testid="backup-nas-address"
              />
              {nasProtocol === 'sftp' &&
                settings?.destination?.kind === 'nas' &&
                settings.destination.protocol === 'sftp' &&
                settings.destination.hostKey &&
                settings.destination.address === nasAddress.trim() &&
                (settings.destination.port ?? 22) === (nasPortText === '' ? 22 : Number(nasPortText)) && (
                  <span className={hintClass} data-testid="backup-nas-host-key">
                    {t('backup.hostKey.confirmed', { fingerprint: settings.destination.hostKey.fingerprint })}
                  </span>
                )}
            </label>
            {nasProtocol !== 'webdav' && (
              <label className="block">
                <span className={labelClass}>{t('backup.destination.nasPort')}</span>
                <input
                  className={inputClass}
                  inputMode="numeric"
                  value={nasPort}
                  onChange={(e) => setNasPort(e.target.value)}
                  placeholder={String(NAS_DEFAULT_PORT[nasProtocol])}
                  aria-invalid={!nasPortValid || undefined}
                  data-testid="backup-nas-port"
                />
                {nasPortValid ? (
                  <span className={hintClass}>
                    {t('backup.destination.nasPortHint', { port: NAS_DEFAULT_PORT[nasProtocol] })}
                  </span>
                ) : (
                  <span className="block mt-1 text-[11px] leading-snug text-red-600 dark:text-red-400" role="alert" data-testid="backup-nas-port-invalid">
                    {t('backup.destination.nasPortInvalid')}
                  </span>
                )}
              </label>
            )}
            <label className="block">
              <span className={labelClass}>{t('backup.destination.nasUser')}</span>
              <input
                className={inputClass}
                value={nasUser}
                onChange={(e) => setNasUser(e.target.value)}
                autoComplete="off"
                placeholder={t('backup.destination.nasUserPlaceholder')}
                data-testid="backup-nas-user"
              />
              <span className={hintClass}>{t('backup.destination.nasUserHint')}</span>
            </label>
            <label className="block">
              <span className={labelClass}>{t('backup.destination.nasPassword')}</span>
              <input
                type="password"
                className={inputClass}
                value={nasPassword}
                onChange={(e) => setNasPassword(e.target.value)}
                autoComplete="off"
                placeholder={t('backup.destination.nasPasswordPlaceholder')}
                data-testid="backup-nas-password"
              />
              <span className={hintClass}>{t('backup.destination.nasPasswordHint')}</span>
            </label>
            <label className="block">
              <span className={labelClass}>{t('backup.destination.nasPath')}</span>
              <input
                className={inputClass}
                value={nasPath}
                onChange={(e) => setNasPath(e.target.value)}
                placeholder={t('backup.destination.nasPathPlaceholder')}
              />
              <span className={hintClass}>{t('backup.destination.nasPathHint')}</span>
            </label>
            {nasProtocol === 'ftp' && (
              <p
                className="sm:col-span-2 text-xs text-amber-700 dark:text-amber-300"
                data-testid="backup-nas-ftp-plaintext"
              >
                {t('backup.destination.nasFtpPlaintext')}
              </p>
            )}
          </div>
        )}

        {settings?.repositoryPath && (
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {t('backup.destination.repositoryPath')}:{' '}
            <span className="font-mono break-all">{settings.repositoryPath}</span>
          </p>
        )}

        <div className="flex gap-2">
          <button
            type="button"
            className={buttonClass}
            disabled={isBusy || probingHostKey || !draftComplete}
            onClick={() => void handleSaveDestination()}
          >
            {(isBusy || probingHostKey) && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{t('backup.destination.save')}</span>
          </button>
          <button
            type="button"
            className={buttonClass}
            disabled={isBusy || !settings?.destination}
            onClick={() => void verifyConnection()}
          >
            {t('backup.destination.verify')}
          </button>
          {settings?.destination && (
            <button
              type="button"
              className={buttonClass}
              disabled={isBusy}
              onClick={() => setDisconnectOpen(true)}
              data-testid="backup-destination-disconnect"
            >
              {t('backup.destination.disconnect')}
            </button>
          )}
        </div>
      </div>

      {/* ── 2.4 a repository already lives at this destination (ISSUE-135) ──
          The save was held back server-side. After a wiped home this is the fork in the road:
          adopt the repository that holds the owner's history, or knowingly start a second one
          beside it. Left unasked, the obvious move — re-entering the destination — silently
          strands the old repository under a machine id nobody will ever look for. */}
      {existingMachineIds && existingMachineIds.length > 0 && (
        <div
          className="space-y-2 p-3 rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20"
          data-testid="backup-existing-repository-prompt"
        >
          <h4 className="text-xs font-semibold text-amber-900 dark:text-amber-200">
            {t('backup.existingRepository.title')}
          </h4>
          <p className="text-xs text-amber-800 dark:text-amber-300">
            {t('backup.existingRepository.body', { count: existingMachineIds.length })}
          </p>
          <ul className="text-xs font-mono text-amber-900 dark:text-amber-200 space-y-0.5">
            {existingMachineIds.map((candidate) => (
              <li key={candidate} className="break-all">
                {candidate}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              className={buttonClass}
              data-testid="backup-existing-repository-adopt"
              onClick={() => {
                setReconnectOpen(true);
                // One candidate needs no choosing — prefill it so the owner only types the
                // password they stored alongside it.
                if (existingMachineIds.length === 1) setReconnectMachineId(existingMachineIds[0]);
              }}
            >
              {t('backup.existingRepository.adopt')}
            </button>
            <button
              type="button"
              className={buttonClass}
              data-testid="backup-existing-repository-create"
              disabled={isBusy}
              onClick={() => void handleSaveDestination(true)}
            >
              {t('backup.existingRepository.createNew')}
            </button>
          </div>
        </div>
      )}

      {/* ── 2.5 reconnect to an existing repository (Story 49.4 AC9) ──
          Always reachable (ISSUE-135). It used to appear only while the destination was unset
          or unverified, which hid it at the worst moment: an owner who had already re-entered
          a destination after a wiped home — the obvious thing to do — could no longer see the
          way back to the repository holding their history. The panel is collapsed to a single
          button, so keeping it present costs nothing. */}
      <div className="space-y-3" data-testid="backup-reconnect-block">
        {!reconnectOpen ? (
          <button
            type="button"
            className={buttonClass}
            data-testid="backup-reconnect-open"
            onClick={() => setReconnectOpen(true)}
          >
            {t('backup.reconnect.open')}
          </button>
        ) : (
          <div className="space-y-3 p-3 rounded-md border border-gray-200 dark:border-surface-line-subtle">
            <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200">
              {t('backup.reconnect.title')}
            </h4>
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('backup.reconnect.body')}</p>

            {kind === 'local' ? (
              <div className="flex flex-wrap items-end gap-2">
                <button
                  type="button"
                  className={buttonClass}
                  data-testid="backup-reconnect-discover"
                  disabled={isBusy || !localPath.trim()}
                  onClick={() => void discoverReconnect(localPath.trim())}
                >
                  {t('backup.reconnect.discover')}
                </button>
                {reconnectCandidates && reconnectCandidates.length === 0 && (
                  <span className="text-xs text-gray-500 dark:text-gray-400">
                    {t('backup.reconnect.noCandidates')}
                  </span>
                )}
                {reconnectCandidates && reconnectCandidates.length > 0 && (
                  <label className="block">
                    <span className={labelClass}>{t('backup.reconnect.machineId')}</span>
                    <select
                      className={inputClass}
                      value={reconnectMachineId}
                      onChange={(e) => setReconnectMachineId(e.target.value)}
                    >
                      <option value="">—</option>
                      {reconnectCandidates.map((candidate) => (
                        <option key={candidate} value={candidate}>
                          {candidate}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            ) : (
              <label className="block sm:max-w-md">
                <span className={labelClass}>{t('backup.reconnect.machineId')}</span>
                <input
                  className={inputClass}
                  value={reconnectMachineId}
                  onChange={(e) => setReconnectMachineId(e.target.value)}
                  placeholder={t('backup.reconnect.machineIdManualHint')}
                />
              </label>
            )}

            <label className="block sm:max-w-md">
              <span className={labelClass}>{t('backup.reconnect.password')}</span>
              <input
                type="password"
                className={inputClass}
                data-testid="backup-reconnect-password"
                value={reconnectPassword}
                onChange={(e) => setReconnectPassword(e.target.value)}
                autoComplete="off"
              />
            </label>

            <div className="flex gap-2">
              <button
                type="button"
                className={buttonClass}
                data-testid="backup-reconnect-submit"
                disabled={isBusy || probingHostKey || !reconnectPassword || !draftComplete}
                onClick={() => void handleReconnect()}
              >
                {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{t('backup.reconnect.submit')}</span>
              </button>
              <button
                type="button"
                className={buttonClass}
                onClick={() => {
                  setReconnectOpen(false);
                  setReconnectPassword('');
                  clearReconnect();
                }}
              >
                {t('backup.reconnect.close')}
              </button>
            </div>

            {reconnectResult && (
              <div
                className={`flex items-start gap-2 p-3 rounded-md border text-xs ${
                  reconnectResult.ok
                    ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800'
                    : 'bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800'
                }`}
                data-testid="backup-reconnect-result"
              >
                {reconnectResult.ok ? (
                  <Check className="w-4 h-4 mt-0.5 text-green-500 shrink-0" />
                ) : (
                  <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
                )}
                <div className="space-y-1">
                  {reconnectResult.ok ? (
                    <p className="text-green-700 dark:text-green-300">
                      {t('backup.reconnect.ok', { count: reconnectResult.snapshotCount ?? 0 })}
                    </p>
                  ) : (
                    <>
                      <p className="text-amber-700 dark:text-amber-300">
                        {reconnectResult.rejected === 'path-evidence-mismatch'
                          ? t('backup.reconnect.pathMismatch')
                          : reconnectResult.rejected === 'no-snapshots'
                            ? t('backup.reconnect.noSnapshots')
                            : reconnectResult.rejected === 'machine-id-required'
                              ? t('backup.reconnect.machineIdRequired')
                              : reconnectResult.rejected === 'repository-not-found'
                                ? t('backup.reconnect.repositoryNotFound')
                                : t(
                                    VERIFY_REASON_KEY[
                                      (reconnectResult.rejected ?? 'unknown') as BackupVerifyFailureReason
                                    ] ?? 'backup.verify.unknown',
                                  )}
                      </p>
                      {reconnectResult.rejected === 'path-evidence-mismatch' && (
                        <p className="text-gray-600 dark:text-gray-300">
                          {t('backup.restore.foreignExplanation')}
                        </p>
                      )}
                      {reconnectResult.errorMessage && (
                        <p className="text-gray-500 dark:text-gray-400 font-mono [overflow-wrap:anywhere]">
                          {reconnectResult.errorMessage}
                        </p>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── 3. delete-protection guidance — honest per kind (BS-23 AC11) ──
          S3 can be given an append-only key; a folder or a NAS account cannot. Showing the B2
          key recipe to a NAS owner would describe a protection they do not have. */}
      {kind === 's3' ? (
        <div
          className="flex items-start gap-2 p-3 rounded-md bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800"
          data-testid="backup-append-only-note"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 text-blue-500 shrink-0" />
          <div className="text-xs text-blue-800 dark:text-blue-200 space-y-1">
            <p className="font-medium">{t('backup.appendOnly.title')}</p>
            <p>{t('backup.appendOnly.body')}</p>
          </div>
        </div>
      ) : (
        <div
          className="flex items-start gap-2 p-3 rounded-md bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800"
          data-testid="backup-no-delete-guarantee-note"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
          <div className="text-xs text-amber-800 dark:text-amber-200 space-y-1">
            <p className="font-medium">{t('backup.appendOnly.noGuaranteeTitle')}</p>
            <p>{t('backup.appendOnly.noGuaranteeBody')}</p>
          </div>
        </div>
      )}

      {/* ── 4. password gate ── */}
      <div className="space-y-3" data-testid="backup-password-block">
        <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200">{t('backup.password.title')}</h4>
        <p className="text-xs text-red-600 dark:text-red-400">{t('backup.password.warning')}</p>

        {revealedPassword ? (
          <div className="space-y-2" data-testid="backup-password-reveal">
            <div className="flex items-center gap-2">
              <code className="flex-1 text-xs px-2 py-1.5 rounded bg-gray-100 dark:bg-surface-subtle text-gray-900 dark:text-gray-100 font-mono break-all">
                {revealedPassword}
              </code>
              <button
                type="button"
                className={buttonClass}
                onClick={() => void copy(revealedPassword)}
                aria-label={t('backup.password.copyAriaLabel')}
              >
                <Copy className="w-3.5 h-3.5" />
                {t('backup.copy')}
              </button>
            </div>
            {/* Story 49.4 (AC9): reconnecting after home loss needs password + machine id +
                repository path, so "store this elsewhere" shows all three together. */}
            {settings?.machineId && (
              <dl
                className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-xs"
                data-testid="backup-password-triple"
              >
                <dt className="text-gray-500 dark:text-gray-400">{t('backup.password.machineId')}</dt>
                <dd className="font-mono text-gray-900 dark:text-gray-100 break-all">{settings.machineId}</dd>
                {settings.repositoryPath && (
                  <>
                    <dt className="text-gray-500 dark:text-gray-400">{t('backup.password.repositoryPath')}</dt>
                    <dd className="font-mono text-gray-900 dark:text-gray-100 break-all">{settings.repositoryPath}</dd>
                  </>
                )}
              </dl>
            )}
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('backup.password.storeTriple')}</p>
            <label className="flex items-center gap-2 text-xs text-gray-700 dark:text-gray-200">
              <input type="checkbox" checked={stored} onChange={(e) => setStored(e.target.checked)} />
              {t('backup.password.storedConfirm')}
            </label>
            <button
              type="button"
              className={buttonClass}
              disabled={!stored || isBusy}
              onClick={() => void handleAcknowledge()}
            >
              <Check className="w-3.5 h-3.5" />
              {t('backup.password.acknowledge')}
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            {/* Same as the install-command row: the sentence wraps in the leftover width. */}
            <span className="min-w-0 flex-1 text-xs text-gray-500 dark:text-gray-400">
              {gateOpen ? t('backup.password.gateOpen') : t('backup.password.gateClosed')}
            </span>
            <button
              type="button"
              className={buttonClass}
              disabled={isBusy || !settings?.hasCredentials}
              onClick={() => void revealPassword()}
              aria-label={t('backup.password.revealAriaLabel')}
            >
              <Eye className="w-3.5 h-3.5" />
              {t('backup.password.reveal')}
            </button>
          </div>
        )}

        <label className="flex items-center gap-2 text-sm text-gray-800 dark:text-gray-100">
          <input
            type="checkbox"
            data-testid="backup-enabled-toggle"
            checked={settings?.enabled === true}
            // The gate guards turning backups ON. Turning them OFF must always be possible —
            // readiness drops after enabling (a failed re-verify, restic uninstalled), and a
            // switch frozen in the on position is the owner's only way to stop backups.
            disabled={isBusy || (settings?.enabled !== true && (!gateOpen || !ready))}
            onChange={(e) => void setEnabled(e.target.checked)}
          />
          {t('backup.enabled')}
        </label>
        {!gateOpen && <p className="text-xs text-gray-500 dark:text-gray-400">{t('backup.enabledBlocked')}</p>}
      </div>

      {/* ── 5. verification result ── */}
      {verify && (
        <div
          className={`flex items-start gap-2 p-3 rounded-md border ${
            verify.ok
              ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800'
              : 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800'
          }`}
          data-testid="backup-verify-result"
        >
          {verify.ok ? (
            <Check className="w-4 h-4 mt-0.5 text-green-500 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 mt-0.5 text-red-500 shrink-0" />
          )}
          <div className="text-xs space-y-1">
            <p className={verify.ok ? 'text-green-700 dark:text-green-300' : 'text-red-700 dark:text-red-300'}>
              {verify.ok ? t('backup.verify.ok') : t(VERIFY_REASON_KEY[verify.reason ?? 'unknown'])}
            </p>
            {verify.errorMessage && (
              <p className="text-gray-500 dark:text-gray-400 font-mono [overflow-wrap:anywhere]">{verify.errorMessage}</p>
            )}
          </div>
        </div>
      )}

      {/* ── 6. running a backup (Story 49.2) ── */}
      <BackupRunSection canRun={canRun} blockedReason={blockedReason} buttonClass={buttonClass} />

      {/* ── 7. schedule (Story 49.3) ── */}
      <div
        className="space-y-3 pt-3 border-t border-gray-200 dark:border-surface-line-subtle"
        data-testid="backup-schedule-section"
      >
        <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200">
          {t('backup.schedule.title')}
        </h4>

        <label className="block sm:max-w-xs">
          <span className={labelClass}>{t('backup.schedule.interval')}</span>
          <select
            className={inputClass}
            data-testid="backup-schedule-interval"
            value={settings?.schedule?.interval ?? 'manual'}
            disabled={isBusy}
            onChange={(e) => void setScheduleInterval(e.target.value as BackupScheduleInterval)}
          >
            {BACKUP_SCHEDULE_INTERVALS.map((value) => (
              <option key={value} value={value}>
                {t(`backup.schedule.intervals.${value}`)}
              </option>
            ))}
          </select>
        </label>

        {/* The choice saves even while the feature is off — it arms the moment backup is
            enabled — but the screen must say the schedule is not running right now. */}
        {settings?.enabled !== true && settings?.schedule?.interval !== undefined && settings.schedule.interval !== 'manual' && (
          <p
            className="text-xs text-amber-700 dark:text-amber-300"
            data-testid="backup-schedule-disabled-note"
          >
            {t('backup.schedule.featureDisabled')}
          </p>
        )}

        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
          <dt className="text-gray-500 dark:text-gray-400">{t('backup.schedule.lastSuccess')}</dt>
          <dd className="text-gray-900 dark:text-white" data-testid="backup-schedule-last-success">
            {settings?.schedule?.lastSuccessAt !== undefined
              ? formatDateTime(settings.schedule.lastSuccessAt)
              : t('backup.schedule.noSuccessYet')}
          </dd>
          {schedule.nextDueAt !== undefined && (
            <>
              <dt className="text-gray-500 dark:text-gray-400">{t('backup.schedule.nextDue')}</dt>
              <dd className="text-gray-900 dark:text-white" data-testid="backup-schedule-next-due">
                {formatDateTime(schedule.nextDueAt)}
              </dd>
            </>
          )}
          {(settings?.schedule?.consecutiveFailures ?? 0) > 0 && (
            <>
              <dt className="text-gray-500 dark:text-gray-400">
                {t('backup.schedule.consecutiveFailures')}
              </dt>
              <dd
                className="text-red-600 dark:text-red-400"
                data-testid="backup-schedule-failures"
              >
                {settings?.schedule?.consecutiveFailures}
              </dd>
            </>
          )}
        </dl>

        {schedule.lastSkip &&
          (schedule.lastSkip.reason === 'first-backup-pending' ? (
            // An instruction, not a note (AC7): the scheduler never acknowledges the first
            // backup on the owner's behalf, so this state persists until they act.
            <div
              className="flex items-start gap-2 p-3 rounded-md bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800"
              data-testid="backup-schedule-skip"
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
              <p className="text-xs text-amber-700 dark:text-amber-300">
                {t('backup.schedule.skip.firstBackupPending')}
              </p>
            </div>
          ) : (
            <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="backup-schedule-skip">
              {t('backup.schedule.skipLabel')}: {t(SKIP_REASON_KEY[schedule.lastSkip.reason])}
            </p>
          ))}

        {/* Always visible (AC6): the scheduler lives inside the server process, full stop. */}
        <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="backup-schedule-limit">
          {t('backup.schedule.limit')}
        </p>
      </div>

      {/* ── 8. browse + restore (Story 49.4) ── */}
      <BackupRestoreSection buttonClass={buttonClass} inputClass={inputClass} labelClass={labelClass} />

      {/* ── 9. capacity + manual maintenance (Story 49.6) ── */}
      <BackupCapacitySection buttonClass={buttonClass} inputClass={inputClass} labelClass={labelClass} />

      <ConfirmModal
        isOpen={hostKeyPrompt !== null}
        title={t(hostKeyPrompt?.changed ? 'backup.hostKey.changedTitle' : 'backup.hostKey.promptTitle')}
        message={t(hostKeyPrompt?.changed ? 'backup.hostKey.changedBody' : 'backup.hostKey.promptBody')}
        confirmText={t('backup.hostKey.promptConfirm')}
        variant={hostKeyPrompt?.changed ? 'danger' : 'default'}
        onConfirm={() => {
          const prompt = hostKeyPrompt;
          setHostKeyPrompt(null);
          prompt?.proceed();
        }}
        onCancel={() => setHostKeyPrompt(null)}
      >
        {hostKeyPrompt && (
          <div className="space-y-2 text-xs" data-testid="backup-host-key-prompt">
            <p className="font-mono break-all rounded bg-gray-100 dark:bg-surface-sunken px-2 py-1.5 text-gray-900 dark:text-white">
              {hostKeyPrompt.hostKey.fingerprint}
            </p>
            {/* "Confirm as is on a trusted network" fits a FIRST contact only — never a changed key. */}
            {!hostKeyPrompt.changed && <p className="text-gray-500 dark:text-gray-400">{t('backup.hostKey.promptHint')}</p>}
          </div>
        )}
      </ConfirmModal>

      <ConfirmModal
        isOpen={disconnectOpen}
        title={t('backup.destination.disconnectTitle')}
        message={t('backup.destination.disconnectBody')}
        confirmText={t('backup.destination.disconnectConfirm')}
        variant="danger"
        onConfirm={() => void handleDisconnect()}
        onCancel={() => setDisconnectOpen(false)}
      >
        {settings && (
          <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="backup-disconnect-machine-id">
            {t('backup.destination.disconnectMachineId')}{' '}
            <span className="font-mono break-all text-gray-900 dark:text-white">{settings.machineId}</span>
          </p>
        )}
      </ConfirmModal>

      <DirectoryBrowserDialog
        isOpen={browserOpen}
        onClose={() => setBrowserOpen(false)}
        onSelect={(absolutePath) => {
          setLocalPath(absolutePath);
          setBrowserOpen(false);
        }}
      />
    </section>
  );
}
