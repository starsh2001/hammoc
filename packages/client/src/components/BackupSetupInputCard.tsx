/**
 * Story BS-39: the secret-input card the backup setup assistant puts above the chat input.
 *
 * The AI asks for a card (`hammoc_backup_request_input`); the server holds the request per
 * session and pushes it to the session's room, so every viewer — and a reload — shows the
 * same card. What the user types goes straight to the backup REST endpoints (the same save
 * and acknowledgement the settings screen uses); the conversation only ever receives one of
 * the fixed progress messages below, which have no place for a secret.
 *
 * Pinned above the input rather than drawn at the tool call: one component, independent of
 * the engine's message shapes and of the live-stream vs. history render paths.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Copy, Eye, KeyRound, Loader2, X } from 'lucide-react';
import type {
  BackupDestination,
  BackupPasswordResponse,
  BackupSetupInputRequest,
  BackupSetupInputState,
  BackupVerifyFailureReason,
} from '@hammoc/shared';
import { backupApi, type BackupStatusPayload } from '../services/api/backupApi';
import { getSocket } from '../services/socket';
import { VERIFY_REASON_KEY } from './settings/BackupSettingsSection';
import { GoogleDriveDestinationForm, useGoogleDriveDraft } from './settings/GoogleDriveDestinationForm';

interface BackupSetupInputCardProps {
  sessionId: string | undefined;
  /** An AI reply is running — sending now would land inside it, so actions wait. */
  isStreaming: boolean;
  /** Send a chat message as the user (the page's normal send path). */
  onSend: (content: string) => void;
}

export function BackupSetupInputCard({ sessionId, isStreaming, onSend }: BackupSetupInputCardProps) {
  const { t } = useTranslation('chat');
  const [request, setRequest] = useState<BackupSetupInputRequest | null>(null);
  const [destination, setDestination] = useState<BackupDestination | undefined>();
  const [nasPassword, setNasPassword] = useState('');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [revealed, setRevealed] = useState<BackupPasswordResponse | null>(null);
  const [stored, setStored] = useState(false);
  const [busy, setBusy] = useState(false);

  // REST once on entry, the socket afterwards; a reconnect re-reads what it may have missed.
  // The server pushes every change, in order, so a push that landed while a read was in flight
  // is at least as new as that read — the read's answer is dropped then (RU-13.5 v2 #8).
  useEffect(() => {
    setRequest(null);
    if (!sessionId) return;
    let cancelled = false;
    let pushes = 0;
    const read = () => {
      const seen = pushes;
      backupApi
        .getSetupInput(sessionId)
        .then((state) => {
          if (!cancelled && pushes === seen) setRequest(state.request);
        })
        .catch(() => {});
    };
    read();
    const socket = getSocket();
    const onChange = (state: BackupSetupInputState) => {
      if (state.sessionId !== sessionId) return;
      pushes += 1;
      setRequest(state.request);
    };
    socket.on('backup:setup-input', onChange);
    socket.on('connect', read);
    return () => {
      cancelled = true;
      socket.off('backup:setup-input', onChange);
      socket.off('connect', read);
    };
  }, [sessionId]);

  // A new request starts from an empty card; the storage card needs to say what it signs in to.
  useEffect(() => {
    setNasPassword('');
    setAccessKeyId('');
    setSecretAccessKey('');
    setRevealed(null);
    setStored(false);
    setDestination(undefined);
    if (request?.kind !== 'storage-credentials') return;
    let cancelled = false;
    backupApi
      .status()
      .then((payload) => {
        if (!cancelled) setDestination(payload.settings.destination);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [request?.id, request?.kind]);

  /** Take the card down everywhere, then tell the AI — in a fixed sentence, never a value. */
  const finish = useCallback(
    async (message: string) => {
      if (!sessionId || !request) return;
      const state = await backupApi.resolveSetupInput(sessionId, request.id);
      // The server answers with what is still pending: a newer request the AI raised meanwhile
      // survives the resolve, and so must its card (RU-13.5 v2 #8). Only the card that was
      // resolved is replaced — one the socket already moved on from is left as it is.
      setRequest((current) => (current?.id === request.id ? state.request : current));
      onSend(message);
    },
    [sessionId, request, onSend],
  );

  const run = useCallback(
    async (action: () => Promise<void>) => {
      setBusy(true);
      try {
        await action();
      } catch {
        toast.error(t('backupSetupCard.actionFailed'));
      } finally {
        setBusy(false);
      }
    },
    [t],
  );

  if (!sessionId || !request) return null;

  // Story BS-50: a Google Drive destination's "storage credential" is a sign-in — the same
  // sign-in body as the google-drive card.
  const isGdriveCard = request.kind === 'google-drive' || (request.kind === 'storage-credentials' && destination?.kind === 'gdrive');
  const isNas = destination?.kind === 'nas';
  const isS3 = destination?.kind === 's3';
  const credentialsComplete = isNas ? nasPassword.length > 0 : isS3 ? accessKeyId.length > 0 && secretAccessKey.length > 0 : false;
  const actionsDisabled = busy || isStreaming;
  // The card's own state on the server, not this screen's: every viewer and a reload show the
  // same failure line and "notify the AI" (RU-13.5 v2 #21).
  const failure = request.lastFailure;

  const saveCredentials = () =>
    run(async () => {
      if (!destination) return;
      // The save sends the whole destination, so it must be the one stored NOW — the copy read
      // when the card opened may have been edited since (settings screen, MCP). If it was, the
      // typed secret belongs to the destination the card showed, not to the new one: show the
      // new destination and let the user enter its secret, rather than restore the old address
      // or pair the secret with an address it was not typed for (RU-13.5 v2 #9).
      const current = (await backupApi.status()).settings.destination;
      if (JSON.stringify(current) !== JSON.stringify(destination)) {
        setDestination(current);
        setNasPassword('');
        setAccessKeyId('');
        setSecretAccessKey('');
        toast.error(t('backupSetupCard.destinationChanged'));
        return;
      }
      const payload = await backupApi.setDestination(
        destination,
        isNas ? { nasPassword } : { s3AccessKeyId: accessKeyId, s3SecretAccessKey: secretAccessKey },
        undefined,
        { sessionId, requestId: request.id },
      );
      // Written server-side; drop the in-card copies so they do not linger in the DOM.
      setNasPassword('');
      setAccessKeyId('');
      setSecretAccessKey('');
      if (payload.verify?.ok) {
        await finish(t('backupSetupCard.message.credentialsSaved'));
      } else {
        // The server pinned this verdict on the card and pushes it to the room; take it from the
        // answer too so this screen does not wait on the push. A card the AI replaced meanwhile
        // is left as it is.
        const lastFailure = payload.verify?.reason ?? 'unknown';
        setRequest((current) => (current?.id === request.id ? { ...current, lastFailure } : current));
      }
    });

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t('backupSetupCard.copied'));
    } catch {
      toast.error(t('backupSetupCard.copyFailed'));
    }
  };

  const inputClass =
    'w-full px-2.5 py-1.5 rounded-md text-sm bg-white dark:bg-surface-sunken border border-gray-300 ' +
    'dark:border-surface-line-strong text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500';
  const primaryClass =
    'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-blue-600 hover:bg-blue-700 ' +
    'text-white disabled:opacity-50 disabled:cursor-not-allowed';
  const secondaryClass =
    'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs border border-gray-300 dark:border-surface-line-strong ' +
    'text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle disabled:opacity-50 disabled:cursor-not-allowed';

  return (
    <div className="px-3 sm:px-4 pb-2" data-testid="backup-setup-input-card">
      <div className="max-w-4xl mx-auto rounded-lg border border-purple-300 dark:border-purple-400/40 bg-purple-50/60 dark:bg-purple-500/[0.08] p-3 space-y-2.5">
        <div className="flex items-start gap-2">
          <KeyRound className="w-4 h-4 mt-0.5 text-purple-600 dark:text-purple-400 shrink-0" />
          <p className="flex-1 min-w-0 text-sm font-medium text-gray-900 dark:text-white">
            {isGdriveCard
              ? t('backupSetupCard.gdrive.title')
              : request.kind === 'storage-credentials'
                ? t('backupSetupCard.storage.title')
                : t('backupSetupCard.password.title')}
          </p>
          <button
            type="button"
            onClick={() => void run(() => finish(t('backupSetupCard.message.skipped')))}
            disabled={actionsDisabled}
            aria-label={t('backupSetupCard.skip')}
            title={t('backupSetupCard.skip')}
            data-testid="backup-setup-input-skip"
            className="p-1 rounded text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {isGdriveCard ? (
          <GoogleDriveCardBody
            sessionId={sessionId}
            requestId={request.id}
            failure={failure}
            actionsDisabled={actionsDisabled}
            busy={busy}
            run={run}
            finish={finish}
            onFailure={(lastFailure) =>
              setRequest((current) => (current?.id === request.id ? { ...current, lastFailure } : current))
            }
          />
        ) : request.kind === 'storage-credentials' ? (
          <div className="space-y-2">
            {destination && (
              <p className="text-xs text-gray-700 dark:text-gray-300 break-words">
                {isNas
                  ? t('backupSetupCard.storage.nasTarget', { user: destination.user, address: destination.address })
                  : isS3
                    ? t('backupSetupCard.storage.s3Target', { bucket: destination.bucket, endpoint: destination.endpoint })
                    : null}
              </p>
            )}
            {isNas && (
              <label className="block text-xs text-gray-600 dark:text-gray-400">
                {t('backupSetupCard.storage.nasPassword')}
                <input
                  type="password"
                  autoComplete="off"
                  value={nasPassword}
                  onChange={(e) => setNasPassword(e.target.value)}
                  className={`${inputClass} mt-1`}
                  data-testid="backup-setup-input-nas-password"
                />
              </label>
            )}
            {isS3 && (
              <>
                <label className="block text-xs text-gray-600 dark:text-gray-400">
                  {t('backupSetupCard.storage.accessKeyId')}
                  <input
                    type="text"
                    autoComplete="off"
                    value={accessKeyId}
                    onChange={(e) => setAccessKeyId(e.target.value)}
                    className={`${inputClass} mt-1`}
                    data-testid="backup-setup-input-access-key-id"
                  />
                </label>
                <label className="block text-xs text-gray-600 dark:text-gray-400">
                  {t('backupSetupCard.storage.secretAccessKey')}
                  <input
                    type="password"
                    autoComplete="off"
                    value={secretAccessKey}
                    onChange={(e) => setSecretAccessKey(e.target.value)}
                    className={`${inputClass} mt-1`}
                    data-testid="backup-setup-input-secret-access-key"
                  />
                </label>
              </>
            )}
            <p className="text-[11px] text-gray-500 dark:text-gray-400">{t('backupSetupCard.storage.privacy')}</p>
            {failure && (
              <div className="text-xs text-red-700 dark:text-red-300 space-y-1.5" data-testid="backup-setup-input-failure">
                <p>{t('backupSetupCard.storage.failed', { reason: t(VERIFY_REASON_KEY[failure], { ns: 'settings' }) })}</p>
                <button
                  type="button"
                  className={secondaryClass}
                  disabled={actionsDisabled}
                  onClick={() => void run(() => finish(t('backupSetupCard.message.credentialsFailed', { reason: failure })))}
                  data-testid="backup-setup-input-notify"
                >
                  {t('backupSetupCard.storage.notifyAi')}
                </button>
              </div>
            )}
            <button
              type="button"
              className={primaryClass}
              disabled={actionsDisabled || !credentialsComplete}
              onClick={() => void saveCredentials()}
              data-testid="backup-setup-input-save"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{busy ? t('backupSetupCard.storage.saving') : t('backupSetupCard.storage.save')}</span>
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-xs text-gray-700 dark:text-gray-300">{t('backupSetupCard.password.why')}</p>
            {revealed?.password ? (
              <dl className="space-y-1.5 text-xs" data-testid="backup-setup-input-revealed">
                {(
                  [
                    ['password', revealed.password],
                    ['machineId', revealed.machineId],
                    ['repositoryPath', revealed.repositoryPath],
                  ] as const
                ).map(([key, value]) =>
                  value ? (
                    <div key={key} className="flex items-center gap-2 min-w-0">
                      <dt className="shrink-0 text-gray-500 dark:text-gray-400">{t(`backupSetupCard.password.${key}`)}</dt>
                      <dd className="flex-1 min-w-0 font-mono text-gray-900 dark:text-gray-100 break-all">{value}</dd>
                      <button
                        type="button"
                        className="shrink-0 p-1 rounded text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100"
                        onClick={() => void copy(value)}
                        aria-label={t('backupSetupCard.password.copy', { label: t(`backupSetupCard.password.${key}`) })}
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : null,
                )}
              </dl>
            ) : (
              <button
                type="button"
                className={secondaryClass}
                disabled={busy}
                onClick={() => void run(async () => setRevealed(await backupApi.revealPassword()))}
                data-testid="backup-setup-input-reveal"
              >
                <Eye className="w-3.5 h-3.5" />
                {t('backupSetupCard.password.reveal')}
              </button>
            )}
            <label className="flex items-start gap-2 text-xs text-gray-700 dark:text-gray-300">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={stored}
                disabled={!revealed?.password}
                onChange={(e) => setStored(e.target.checked)}
                data-testid="backup-setup-input-stored"
              />
              {t('backupSetupCard.password.stored')}
            </label>
            <button
              type="button"
              className={primaryClass}
              disabled={actionsDisabled || !stored}
              onClick={() =>
                void run(async () => {
                  await backupApi.acknowledgePassword();
                  await finish(t('backupSetupCard.message.passwordStored'));
                })
              }
              data-testid="backup-setup-input-confirm"
            >
              {t('backupSetupCard.password.confirm')}
            </button>
          </div>
        )}

        {isStreaming && (
          <p className="text-[11px] text-gray-500 dark:text-gray-400" data-testid="backup-setup-input-wait">
            {t('backupSetupCard.waitForAi')}
          </p>
        )}
      </div>
    </div>
  );
}

interface GoogleDriveCardBodyProps {
  sessionId: string;
  requestId: string;
  failure: BackupVerifyFailureReason | undefined;
  actionsDisabled: boolean;
  busy: boolean;
  run: (action: () => Promise<void>) => Promise<void>;
  finish: (message: string) => Promise<void>;
  onFailure: (reason: BackupVerifyFailureReason) => void;
}

/**
 * Story BS-50: sign in to Google, pick or create the folder, save — the settings screen's
 * Google Drive form, saved through the same REST save with this card as its origin (so a
 * failed check is pinned on the card for every viewer).
 */
function GoogleDriveCardBody({ sessionId, requestId, failure, actionsDisabled, busy, run, finish, onFailure }: GoogleDriveCardBodyProps) {
  const { t } = useTranslation('chat');
  const [status, setStatus] = useState<BackupStatusPayload | null>(null);
  useEffect(() => {
    let cancelled = false;
    backupApi
      .status()
      .then((payload) => {
        if (!cancelled) setStatus(payload);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [requestId]);
  const saved = status?.settings.destination?.kind === 'gdrive' ? status.settings.destination : undefined;
  const draft = useGoogleDriveDraft(saved, Boolean(saved && status?.settings.hasCredentials));
  const available = status?.binary.gdriveAvailable === true;

  const save = () =>
    run(async () => {
      const resolved = await draft.resolve();
      if (!resolved) return;
      const payload = await backupApi.setDestination(resolved.destination, resolved.secrets, undefined, { sessionId, requestId });
      draft.afterSave();
      setStatus(payload);
      if (payload.verify?.ok) await finish(t('backupSetupCard.message.googleDriveSaved'));
      else onFailure(payload.verify?.reason ?? 'unknown');
    });

  const primaryClass =
    'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-blue-600 hover:bg-blue-700 ' +
    'text-white disabled:opacity-50 disabled:cursor-not-allowed';
  const secondaryClass =
    'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs border border-gray-300 dark:border-surface-line-strong ' +
    'text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle disabled:opacity-50 disabled:cursor-not-allowed';

  return (
    <div className="space-y-2" data-testid="backup-setup-input-gdrive">
      <p className="text-xs text-gray-700 dark:text-gray-300">{t('backupSetupCard.gdrive.why')}</p>
      {status && <GoogleDriveDestinationForm draft={draft} available={available} />}
      {status?.binary.connectorInstalled === false && (
        <p className="text-xs text-amber-700 dark:text-amber-300">{t('backupSetupCard.gdrive.connectorMissing')}</p>
      )}
      {failure && (
        <div className="text-xs text-red-700 dark:text-red-300 space-y-1.5" data-testid="backup-setup-input-failure">
          <p>{t('backupSetupCard.storage.failed', { reason: t(VERIFY_REASON_KEY[failure], { ns: 'settings' }) })}</p>
          <button
            type="button"
            className={secondaryClass}
            disabled={actionsDisabled}
            onClick={() => void run(() => finish(t('backupSetupCard.message.credentialsFailed', { reason: failure })))}
            data-testid="backup-setup-input-notify"
          >
            {t('backupSetupCard.storage.notifyAi')}
          </button>
        </div>
      )}
      {available && (
        <button
          type="button"
          className={primaryClass}
          disabled={actionsDisabled || !draft.ready}
          onClick={() => void save()}
          data-testid="backup-setup-input-save"
        >
          {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          <span>{busy ? t('backupSetupCard.storage.saving') : t('backupSetupCard.storage.save')}</span>
        </button>
      )}
    </div>
  );
}
