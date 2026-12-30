/**
 * Story BS-39: Hammoc MCP backup setup tools — the ninth domain registrar. Seven tools that
 * let an AI conversation set up session backup through the SAME service calls the settings
 * screen makes, so every server rule (machine id, password minting, ISSUE-135's foreign
 * repository check, the SFTP host-key pin, the password-storage gate, the first-backup
 * notice) applies unchanged:
 *
 *   · hammoc_backup_status          (read)        — secret-free state + the one next step
 *   · hammoc_backup_install         (side-effect) — managed restic / connector install
 *   · hammoc_backup_set_destination (side-effect) — save the destination's non-secret fields
 *                                                   (+ the round-trip when nothing is missing)
 *   · hammoc_backup_verify          (side-effect) — the connection round-trip
 *   · hammoc_backup_request_input   (read)        — put a secret-input card in front of the user
 *   · hammoc_backup_configure       (side-effect) — enable + schedule, gate enforced by the server
 *   · hammoc_backup_run             (side-effect) — start a backup round
 *
 * ## No secret ever crosses the conversation
 *
 * The transcript goes to the model provider, sits on disk in plain text, and is itself a
 * backup target. So no input schema here has a secret field, and no result carries the
 * repository password, a NAS password or an S3 key — the minted password on a first save is
 * dropped on the floor. Secrets are typed into the input card, which posts straight to the
 * backup REST endpoints. The registrar test pins both directions.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  BackupBinaryStatus,
  BackupDestination,
  BackupNasHostKey,
  BackupRunState,
  BackupSettingsSummary,
  BackupVerifyFailureReason,
  BackupVerifyResult,
} from '@hammoc/shared';
import { BACKUP_DESTINATION_KINDS, BACKUP_NAS_PROTOCOLS, BACKUP_SCHEDULE_INTERVALS, BACKUP_SETUP_INPUT_KINDS } from '@hammoc/shared';
import { mcpToolError, toolResult } from '../utils/mcpToolPolicy.js';
import { contextFromExtra } from '../utils/mcpSessionRegistry.js';
import { checkLocalDestination, confirmedDestination, destinationSchema } from '../utils/backupDestinationRules.js';
import { probeSshHostKey, SshProbeError } from '../utils/sshHostKeyProbe.js';
import { backupSettingsService, type BackupDestinationSecrets } from './backupSettingsService.js';
import { backupRunService } from './backupRunService.js';
import { resticService } from './resticService.js';
import { backupSetupInputLedger, installBackupComponent, nextBackupSetupStep } from './backupSetupService.js';

export const HAMMOC_BACKUP_STATUS_TOOL = 'hammoc_backup_status';
export const HAMMOC_BACKUP_INSTALL_TOOL = 'hammoc_backup_install';
export const HAMMOC_BACKUP_SET_DESTINATION_TOOL = 'hammoc_backup_set_destination';
export const HAMMOC_BACKUP_VERIFY_TOOL = 'hammoc_backup_verify';
export const HAMMOC_BACKUP_REQUEST_INPUT_TOOL = 'hammoc_backup_request_input';
export const HAMMOC_BACKUP_CONFIGURE_TOOL = 'hammoc_backup_configure';
export const HAMMOC_BACKUP_RUN_TOOL = 'hammoc_backup_run';

export interface BackupToolDeps {
  settings: Pick<
    typeof backupSettingsService,
    'getSummary' | 'setDestination' | 'setEnabled' | 'setScheduleInterval' | 'whileVerifying'
  >;
  /** Whether a repository password has been minted — the password itself never leaves the service. */
  hasRepositoryPassword(): Promise<boolean>;
  restic: Pick<typeof resticService, 'getBinaryStatus' | 'verifyConnection'>;
  runner: Pick<typeof backupRunService, 'getState' | 'start'>;
  install: typeof installBackupComponent;
  probeHostKey(address: string, port: number, preferAlgorithm?: string): Promise<BackupNasHostKey>;
  checkLocalDestination: typeof checkLocalDestination;
  ledger: Pick<typeof backupSetupInputLedger, 'get' | 'request' | 'withdrawStale'>;
}

function defaultDeps(): BackupToolDeps {
  return {
    settings: backupSettingsService,
    hasRepositoryPassword: async () => Boolean(await backupSettingsService.revealPassword()),
    restic: resticService,
    runner: backupRunService,
    install: installBackupComponent,
    probeHostKey: (address, port, preferAlgorithm) => probeSshHostKey(address, port, undefined, preferAlgorithm),
    checkLocalDestination,
    ledger: backupSetupInputLedger,
  };
}

/** What a failed connection round-trip most likely means, in words the AI can relay. */
const VERIFY_HINT: Record<BackupVerifyFailureReason, string> = {
  'binary-missing': `the backup engine (restic) is not installed — ${HAMMOC_BACKUP_INSTALL_TOOL} { component: "restic" }`,
  'version-unsupported': `the installed restic is too old — ${HAMMOC_BACKUP_INSTALL_TOOL} { component: "restic" } installs a supported one`,
  'connector-missing': `the network-storage connector is not installed — ${HAMMOC_BACKUP_INSTALL_TOOL} { component: "connector" }`,
  'credentials-rejected': 'the storage refused the password or keys — ask the user to re-enter them on the storage-credentials card',
  'bucket-missing': 'the bucket does not exist — the user creates it in the storage provider\'s console, then verify again',
  network: 'the address could not be reached — check the address, the port and that the device is on and on the same network',
  'permission-denied': 'the account may not write to that folder — pick another folder or grant write permission on the storage',
  'repo-locked': 'another backup process holds the repository lock — wait a few minutes and verify again',
  'host-key-mismatch': 'the server answering at this address is not the one confirmed — save the destination again to re-confirm its fingerprint',
  'repository-missing': 'the backup repository that was here is not there now — ask the user to check the disk or network share is connected, then verify again (nothing new is created in its place)',
  'gdrive-signed-out': `the Google sign-in is no longer valid (revoked, expired or missing) — ${HAMMOC_BACKUP_REQUEST_INPUT_TOOL} { kind: "google-drive" } so the user signs in again`,
  unknown: 'an unexpected error — relay the summary below to the user',
};

const FIRST_BACKUP_NOTICE =
  'This is the first backup to this repository, so everything is uploaded — several GB and possibly tens of minutes. ' +
  'Later backups upload only what changed. The backup runs on the server; the user can close the window and it keeps going.';

/** A connection round-trip's verdict, in words the AI can relay. */
function describeVerify(verify: BackupVerifyResult): string {
  if (verify.ok) return 'Connection works — the repository is ready.';
  const reason = verify.reason ?? 'unknown';
  return `Connection check FAILED (${reason}): ${VERIFY_HINT[reason]}.${verify.errorMessage ? `\nSummary: ${verify.errorMessage}` : ''}`;
}

/** The same verdict as fields — the stderr summary arrives already scrubbed by the service. */
function verifyView(verify: BackupVerifyResult): Record<string, unknown> {
  if (verify.ok) return { ok: true };
  return { ok: false, reason: verify.reason ?? 'unknown', ...(verify.errorMessage ? { errorMessage: verify.errorMessage } : {}) };
}

/** The status view — secret-free by construction: the summary projection carries no secret. */
function describeState(
  summary: BackupSettingsSummary,
  binary: BackupBinaryStatus,
  run: BackupRunState,
): Record<string, unknown> {
  return {
    nextStep: nextBackupSetupStep(summary, binary, run),
    engine: {
      installed: binary.installed,
      ...(binary.version ? { version: binary.version } : {}),
      ...(binary.versionSupported !== undefined ? { versionSupported: binary.versionSupported } : {}),
      connectorInstalled: binary.connectorInstalled === true,
    },
    ...(summary.destination ? { destination: summary.destination } : {}),
    ...(summary.repositoryPath ? { repositoryPath: summary.repositoryPath } : {}),
    hasCredentials: summary.hasCredentials,
    ...(summary.lastVerifiedAt !== undefined ? { lastVerifiedAt: new Date(summary.lastVerifiedAt).toISOString() } : {}),
    repositoryPasswordStored: summary.passwordAcknowledged,
    enabled: summary.enabled,
    schedule: {
      interval: summary.schedule.interval,
      ...(summary.schedule.lastSuccessAt !== undefined
        ? { lastSuccessAt: new Date(summary.schedule.lastSuccessAt).toISOString() }
        : {}),
      consecutiveFailures: summary.schedule.consecutiveFailures,
    },
    run: {
      status: run.status,
      ...(run.operation ? { operation: run.operation } : {}),
      ...(run.progress?.percentDone !== undefined ? { percentDone: Math.round(run.progress.percentDone * 100) } : {}),
      ...(run.failure ? { failure: run.failure.reason } : {}),
    },
  };
}

/**
 * Where a destination's stored secret would be sent: the storage the NAS password or the S3 key
 * pair logs in to. The folder inside it (`path`, `prefix`) and the S3 region are not part of
 * it — the same login reaches them.
 */
function credentialIdentity(destination: BackupDestination | undefined): string | null {
  if (!destination) return null;
  if (destination.kind === 's3') return JSON.stringify(['s3', destination.endpoint, destination.bucket]);
  if (destination.kind === 'nas') {
    const port = destination.protocol === 'webdav' ? null : (destination.port ?? null);
    return JSON.stringify(['nas', destination.protocol, destination.address, port, destination.user]);
  }
  if (destination.kind === 'gdrive') return JSON.stringify(['gdrive', destination.account ?? null]);
  return JSON.stringify(['local']);
}

/**
 * RU-05.4 #1: the service MERGES credentials on a save, so a destination saved here with no
 * secrets keeps the stored ones. That is the settings screen's edit convenience (a person
 * retyping the address keeps their password), but in a conversation the model picks the new
 * address — and the stored password would follow it to whatever host it named. So when the
 * storage identity changes, the stored destination secrets are dropped (`null` deletes in the
 * service's patch) and the user re-enters them on the storage-credentials card.
 */
const DROP_DESTINATION_SECRETS = {
  s3AccessKeyId: null,
  s3SecretAccessKey: null,
  nasPassword: null,
} as unknown as BackupDestinationSecrets;

/** `SHA256:abc…` and `abc…` name the same fingerprint; whitespace from a chat paste is noise. */
function normalizeFingerprint(value: string): string {
  return value.trim().replace(/^SHA256:/i, '').replace(/\s+/g, '');
}

export function registerBackupTools(server: McpServer, deps: BackupToolDeps = defaultDeps()): void {
  const readState = async () => {
    const [summary, binary] = await Promise.all([deps.settings.getSummary(), deps.restic.getBinaryStatus()]);
    return { summary, binary, run: deps.runner.getState() };
  };

  server.registerTool(
    HAMMOC_BACKUP_STATUS_TOOL,
    {
      title: 'Read the backup setup state',
      description:
        'Secret-free state of Hammoc session backup: engine and connector installed, destination ' +
        '(non-secret fields), whether the storage credentials are present, last successful connection ' +
        'check, whether the user confirmed storing the repository password, enabled, schedule, run ' +
        'state, the secret-input card pending in this conversation, and `nextStep` — the one thing a ' +
        'guided setup does next (install-restic · choose-destination · install-connector · ' +
        'enter-credentials · verify · store-repository-password · enable · first-backup · done).',
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (extra) => {
      const { summary, binary, run } = await readState();
      const ctx = contextFromExtra(extra);
      const pending = ctx ? deps.ledger.get(ctx.sessionId) : null;
      return toolResult('', { ...describeState(summary, binary, run), pendingInput: pending?.kind ?? null });
    },
  );

  server.registerTool(
    HAMMOC_BACKUP_INSTALL_TOOL,
    {
      title: 'Install the backup engine or the network-storage connector',
      description:
        'Download and install a pinned, checksum-verified copy into Hammoc\'s own folder (~/.hammoc/bin). ' +
        '`restic` is the backup engine every destination needs; `connector` (rclone) is needed for ' +
        'a NAS or Google Drive destination.',
      inputSchema: {
        component: z.enum(['restic', 'connector']).describe('restic = backup engine; connector = NAS / Google Drive connector.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args: { component: 'restic' | 'connector' }) => {
      const result = await deps.install(args.component);
      if (!result.ok) {
        return mcpToolError(
          `Install failed (${result.reason})${result.errorMessage ? `: ${result.errorMessage}` : ''}. ` +
            'The user can retry, or install from Settings › Backup, which also shows manual install commands.',
        );
      }
      const { summary, binary, run } = await readState();
      return toolResult(`Installed ${args.component}.`, describeState(summary, binary, run));
    },
  );

  server.registerTool(
    HAMMOC_BACKUP_SET_DESTINATION_TOOL,
    {
      title: 'Save the backup destination (non-secret fields only)',
      description:
        'Save where backups go. Takes ONLY non-secret fields — passwords and keys are entered by the user ' +
        `on a card (${HAMMOC_BACKUP_REQUEST_INPUT_TOOL}), never in this call. ` +
        'kind "local": `path` (an existing folder, e.g. an external drive). ' +
        'kind "s3": `endpoint`, `bucket`, optional `region`/`prefix`. ' +
        'kind "nas": `protocol` (sftp · ftp · webdav), `address` (host; a full URL for webdav), `user`, ' +
        'optional `port` and `path`. ' +
        'kind "gdrive" (Google Drive): saves NOTHING here — only the user can sign in to their Google account, ' +
        `so this call tells you to show the google-drive card (${HAMMOC_BACKUP_REQUEST_INPUT_TOOL} { kind: "google-drive" }), ` +
        'where the user signs in, picks or creates the backup folder and saves. ' +
        'SFTP: the first call reads the server\'s fingerprint and saves NOTHING — show the fingerprint to ' +
        'the user, have them compare it with what their NAS shows, and only after they confirm call again ' +
        'with `confirmHostKeyFingerprint`. The server re-reads it then and saves only if it still matches. ' +
        'If the folder already holds backups from another Hammoc installation, nothing is saved and the ' +
        'candidates come back; `confirmNewIdentity: true` (after asking the user) creates a separate new ' +
        'repository anyway. A destination that is already set is replaced — confirm with the user first. ' +
        'When the saved destination has every credential it needs (a local folder; a NAS or S3 that kept its ' +
        'stored password or keys), the same call runs the connection check and returns it as `verify`; ' +
        `${HAMMOC_BACKUP_VERIFY_TOOL} runs it again.`,
      inputSchema: {
        kind: z.enum(BACKUP_DESTINATION_KINDS),
        path: z.string().optional().describe('local: the folder. nas: the folder on the storage (optional).'),
        endpoint: z.string().optional().describe('s3: the S3 endpoint URL.'),
        region: z.string().optional().describe('s3: region (optional).'),
        bucket: z.string().optional().describe('s3: bucket name.'),
        prefix: z.string().optional().describe('s3: folder inside the bucket (optional).'),
        protocol: z.enum(BACKUP_NAS_PROTOCOLS).optional().describe('nas: connection method.'),
        address: z.string().optional().describe('nas: host name or IP (webdav: full URL).'),
        port: z.number().int().min(1).max(65535).optional().describe('nas: port, when not the protocol default.'),
        user: z.string().optional().describe('nas: the account name.'),
        confirmHostKeyFingerprint: z
          .string()
          .optional()
          .describe('sftp: the SHA256 fingerprint the user confirmed, exactly as returned by the first call.'),
        confirmNewIdentity: z
          .boolean()
          .optional()
          .describe('Create a new repository although the folder holds other installations\' backups.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args: {
      kind: BackupDestination['kind'];
      path?: string;
      endpoint?: string;
      region?: string;
      bucket?: string;
      prefix?: string;
      protocol?: (typeof BACKUP_NAS_PROTOCOLS)[number];
      address?: string;
      port?: number;
      user?: string;
      confirmHostKeyFingerprint?: string;
      confirmNewIdentity?: boolean;
    }) => {
      // Story BS-50: a Google Drive destination is chosen by the person signing in — there is
      // nothing non-secret the AI could save on their behalf.
      if (args.kind === 'gdrive') {
        const { binary } = await readState();
        if (binary.gdriveAvailable !== true) {
          return mcpToolError('This Hammoc build cannot connect Google Drive yet (no Google sign-in client is configured). Nothing was saved — choose another destination kind.');
        }
        return toolResult(
          `Nothing was saved: Google Drive is connected by the user signing in. Call ${HAMMOC_BACKUP_REQUEST_INPUT_TOOL} ` +
            '{ kind: "google-drive" } — the card shows a short code the user enters at google.com/device on any device, ' +
            'then lets them pick or create the backup folder and saves the destination with its connection check.',
          { saved: false, next: { tool: HAMMOC_BACKUP_REQUEST_INPUT_TOOL, kind: 'google-drive' } },
        );
      }
      const draft =
        args.kind === 'local'
          ? { kind: 'local', path: args.path?.trim() }
          : args.kind === 's3'
            ? {
                kind: 's3',
                endpoint: args.endpoint?.trim(),
                bucket: args.bucket?.trim(),
                ...(args.region?.trim() ? { region: args.region.trim() } : {}),
                ...(args.prefix?.trim() ? { prefix: args.prefix.trim() } : {}),
              }
            : {
                kind: 'nas',
                protocol: args.protocol,
                address: args.address,
                user: args.user?.trim(),
                ...(args.port !== undefined && args.protocol !== 'webdav' ? { port: args.port } : {}),
                ...(args.path?.trim() ? { path: args.path.trim() } : {}),
              };
      const parsed = destinationSchema.safeParse(draft);
      if (!parsed.success) {
        const missing = parsed.error.issues.map((i) => i.path.join('.') || i.message).join(', ');
        return mcpToolError(`Destination incomplete or malformed (${missing}). Nothing was saved.`);
      }
      let destination = parsed.data as BackupDestination;

      if (destination.kind === 'local') {
        const local = await deps.checkLocalDestination(destination.path);
        if (local !== 'ok') {
          return mcpToolError(
            `"${destination.path}" ${local === 'missing' ? 'does not exist' : 'is not a folder'}. Nothing was saved — ` +
              'the folder must exist (for an external drive: plugged in, with the folder created).',
          );
        }
      }

      // SFTP host-key pin (BS-23) — the user, not the AI, decides whether this server is theirs.
      if (destination.kind === 'nas' && destination.protocol === 'sftp') {
        const port = destination.port ?? 22;
        const { summary } = await readState();
        const saved = summary.destination;
        const storedKey =
          saved?.kind === 'nas' && saved.protocol === 'sftp' && saved.address === destination.address && (saved.port ?? 22) === port
            ? saved.hostKey
            : undefined;
        let probed: BackupNasHostKey;
        try {
          probed = await deps.probeHostKey(destination.address, port, storedKey?.algorithm);
        } catch (err) {
          const reason = err instanceof SshProbeError ? err.reason : 'unknown';
          return mcpToolError(
            reason === 'network'
              ? `No SFTP server answered at ${destination.address}:${port}. Nothing was saved — check the address and port, or whether SFTP is enabled on the NAS.`
              : `${destination.address}:${port} answered, but not as an SFTP server. Nothing was saved — check that the port is the NAS's SFTP port (22 unless changed there), or choose the protocol the NAS offers (ftp / webdav).`,
          );
        }
        const confirmedNow =
          args.confirmHostKeyFingerprint !== undefined &&
          normalizeFingerprint(args.confirmHostKeyFingerprint) === normalizeFingerprint(probed.fingerprint);
        const alreadyPinned = storedKey?.key === probed.key;
        if (!confirmedNow && !alreadyPinned) {
          const mismatch = args.confirmHostKeyFingerprint !== undefined;
          return toolResult(
            mismatch
              ? 'REFUSED — nothing was saved. The server now presents a DIFFERENT fingerprint than the one confirmed. ' +
                  'Tell the user; do not retry with the new value unless they check it against the NAS again.'
              : 'Nothing was saved yet. Show this fingerprint to the user and ask them to compare it with the one ' +
                  'their NAS shows (its SSH/SFTP settings, or the admin screen). Only if they confirm, call again ' +
                  'with confirmHostKeyFingerprint set to it.' +
                  (storedKey ? ' NOTE: it differs from the fingerprint confirmed earlier for this address — a replaced NAS, or a different device.' : ''),
            { saved: false, hostKeyFingerprint: probed.fingerprint, algorithm: probed.algorithm, ...(mismatch ? { fingerprintMismatch: true } : {}) },
          );
        }
        destination = { ...destination, hostKey: probed };
      }

      const checked = confirmedDestination(destination);
      if (!checked) {
        return mcpToolError(
          'The server identity could not be confirmed, so nothing was saved (an SFTP destination is saved only with a confirmed fingerprint). ' +
            'Call again without confirmHostKeyFingerprint to read the fingerprint afresh and have the user compare it.',
        );
      }

      const before = (await deps.settings.getSummary()).destination;
      const storageChanged = credentialIdentity(before) !== credentialIdentity(checked);
      // The save clears the verification stamp; until a round-trip writes the verdict the
      // destination is not judged yet. Save and round-trip run in one verification span, in this
      // call — as the settings screen's save does — so a schedule tick in between does not read
      // the save as a failed destination (RU-13.5 v2 verify12 #18). A destination still missing
      // a secret has nothing to check yet: the storage-credentials card saves and verifies it
      // through the screen's save.
      const saved = await deps.settings.whileVerifying(async () => {
        const result = await deps.settings.setDestination(
          checked,
          storageChanged ? DROP_DESTINATION_SECRETS : undefined,
          { confirmNewIdentity: args.confirmNewIdentity === true },
        );
        if (result.existingMachineIds && result.existingMachineIds.length > 0) return result;
        if (!result.summary.hasCredentials) return result;
        return { ...result, verify: await deps.restic.verifyConnection(checked) };
      });
      const { generatedPassword, existingMachineIds } = saved;
      if (existingMachineIds && existingMachineIds.length > 0) {
        return toolResult(
          'Nothing was saved: this folder already holds backups from another Hammoc installation. If this is the ' +
            'same PC after a reinstall, the user should reconnect to that history from Settings › Backup › ' +
            '"Reconnect to an existing repository" (not available in this conversation). To create a separate, new ' +
            'repository anyway, ask the user and call again with confirmNewIdentity: true.',
          { saved: false, existingMachineIds },
        );
      }
      const { summary, binary, run } = await readState();
      // A save onto a local folder leaves no storage secret to ask for (RU-13.4 v2 #30).
      deps.ledger.withdrawStale(summary);
      const verify = 'verify' in saved ? saved.verify : undefined;
      const savedText = generatedPassword
        ? 'Saved. A repository password was generated for this PC — it is NOT shown here. After the connection ' +
          'check succeeds, the user stores it via the repository-password card.'
        : storageChanged && before && checked.kind !== 'local'
          ? 'Saved. The storage changed, so the password or keys stored for the previous one were cleared — the user ' +
            'enters the new one\'s on the storage-credentials card.'
          : 'Saved.';
      return toolResult(verify ? `${savedText}\n${describeVerify(verify)}` : savedText, {
        saved: true,
        ...(verify ? { verify: verifyView(verify) } : {}),
        ...describeState(summary, binary, run),
      });
    },
  );

  server.registerTool(
    HAMMOC_BACKUP_VERIFY_TOOL,
    {
      title: 'Check the connection to the backup destination',
      description:
        'Round-trip to the saved destination with the stored credentials; creates the repository there if ' +
        'it does not exist yet. Returns success, or the reason and a scrubbed one-line summary.',
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async () => {
      const { summary } = await readState();
      if (!summary.destination) return mcpToolError(`No destination is saved yet — ${HAMMOC_BACKUP_SET_DESTINATION_TOOL} first.`);
      const verify = await deps.restic.verifyConnection();
      const after = await readState();
      return toolResult(describeVerify(verify), {
        ...verifyView(verify),
        ...describeState(after.summary, after.binary, after.run),
      });
    },
  );

  server.registerTool(
    HAMMOC_BACKUP_REQUEST_INPUT_TOOL,
    {
      title: 'Ask the user to enter a secret on a card',
      description:
        'Show a card above the chat input of THIS conversation. `storage-credentials`: the user types the NAS ' +
        'password or the S3 key pair for the saved destination; the card saves it and runs the connection ' +
        'check itself. `repository-password`: the card shows the repository password so the user stores it ' +
        'somewhere safe and confirms. `google-drive`: the user signs in to Google (a code entered at ' +
        'google.com/device), picks or creates the backup folder and saves the destination — use it to choose ' +
        'Google Drive, and when a saved Google Drive destination lost its sign-in. The secret never enters the conversation — the card sends a fixed ' +
        'progress message when done. After calling this, END YOUR TURN and wait for that message.',
      inputSchema: { kind: z.enum(BACKUP_SETUP_INPUT_KINDS) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args: { kind: (typeof BACKUP_SETUP_INPUT_KINDS)[number] }, extra) => {
      const ctx = contextFromExtra(extra);
      if (!ctx) {
        return mcpToolError(
          'This tool needs a Hammoc chat session to show the card in (secrets are typed only into that card, never into a call) — ' +
            'call it from a Hammoc conversation, or the user enters it in Settings › Backup.',
        );
      }
      const { summary, binary } = await readState();
      if (args.kind === 'google-drive' && binary.gdriveAvailable !== true) {
        return mcpToolError('This Hammoc build cannot connect Google Drive yet (no Google sign-in client is configured).');
      }
      if (args.kind !== 'google-drive' && !summary.destination) {
        return mcpToolError(`No destination is saved yet — ${HAMMOC_BACKUP_SET_DESTINATION_TOOL} first.`);
      }
      if (args.kind === 'storage-credentials' && summary.destination?.kind === 'local') {
        return mcpToolError('A local folder needs no storage password — continue with the connection check.');
      }
      if (args.kind === 'repository-password' && !(await deps.hasRepositoryPassword())) {
        return mcpToolError(
          `No repository password exists yet — it is generated when the destination is saved (${HAMMOC_BACKUP_SET_DESTINATION_TOOL}); save it first.`,
        );
      }
      const request = deps.ledger.request(ctx.sessionId, args.kind, ctx.projectSlug);
      return toolResult(
        'The card is now shown above the chat input. End your turn here, briefly telling the user to fill it in. ' +
          'Their next message will say whether it was completed or skipped; then check the state again.',
        { requested: true, kind: request.kind },
      );
    },
  );

  server.registerTool(
    HAMMOC_BACKUP_CONFIGURE_TOOL,
    {
      title: 'Turn backups on/off and set the schedule',
      description:
        'Set `enabled` and/or `interval` (manual · 6h · 12h · daily · weekly; "manual" = no schedule). The server ' +
        'refuses to enable until every readiness step is done — including the user confirming they stored the ' +
        'repository password.',
      inputSchema: {
        enabled: z.boolean().optional(),
        interval: z.enum(BACKUP_SCHEDULE_INTERVALS).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args: { enabled?: boolean; interval?: (typeof BACKUP_SCHEDULE_INTERVALS)[number] }) => {
      if (args.enabled === undefined && args.interval === undefined) return mcpToolError('Pass `enabled`, `interval`, or both.');
      if (args.interval !== undefined) await deps.settings.setScheduleInterval(args.interval);
      if (args.enabled !== undefined) await deps.settings.setEnabled(args.enabled, await deps.restic.getBinaryStatus());
      const { summary, binary, run } = await readState();
      const state = describeState(summary, binary, run);
      if (args.enabled === true && !summary.enabled) {
        return toolResult(
          `REFUSED to enable — a readiness step is not done yet: ${String(state.nextStep)}. Do that step first (${HAMMOC_BACKUP_STATUS_TOOL} lists the steps), then enable again.`,
          {
            refused: true,
            blockedAt: state.nextStep,
            ...state,
          },
        );
      }
      return toolResult('Saved.', state);
    },
  );

  server.registerTool(
    HAMMOC_BACKUP_RUN_TOOL,
    {
      title: 'Start a backup now',
      description:
        'Start a backup round on the server (it runs in the background). The FIRST backup to a repository is ' +
        'refused with `requiresFirstBackupAck` until the user has heard its size/duration notice and agreed — ' +
        'then call again with acknowledgeFirstBackup: true.',
      inputSchema: { acknowledgeFirstBackup: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args: { acknowledgeFirstBackup?: boolean }) => {
      const result = await deps.runner.start({
        trigger: 'manual',
        ...(args.acknowledgeFirstBackup ? { acknowledgeFirstBackup: true } : {}),
      });
      if (result.started) {
        return toolResult(`Backup started. Follow it with ${HAMMOC_BACKUP_STATUS_TOOL}; it continues if the user leaves.`, {
          started: true,
        });
      }
      if (result.requiresFirstBackupAck) {
        return toolResult(`Not started yet. Tell the user: ${FIRST_BACKUP_NOTICE} If they agree, call again with acknowledgeFirstBackup: true.`, {
          started: false,
          requiresFirstBackupAck: true,
        });
      }
      if (result.rejected === 'relocating') return mcpToolError('A project is being moved to a new folder — try again when the move has finished.');
      const { summary, binary, run } = await readState();
      const state = describeState(summary, binary, run);
      if (result.rejected === 'not-ready') {
        return mcpToolError(
          `Backups are not ready or not enabled — next step: ${String(state.nextStep)} (${HAMMOC_BACKUP_STATUS_TOOL} lists the steps); start the backup after it.`,
        );
      }
      return toolResult(
        result.run.failure
          ? `The backup could not start (${result.run.failure.reason}).`
          : `A backup or restore is already running (one round at a time) — follow it with ${HAMMOC_BACKUP_STATUS_TOOL} and start again after it ends if still needed.`,
        { started: false, ...state },
      );
    },
  );
}
