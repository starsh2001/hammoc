/**
 * Story BS-50: the Google Drive destination form — sign-in (device code) and folder choice.
 *
 * One hook + one view, shared by Settings › Backup and the backup assistant's google-drive card
 * so both judge and draw the same flow. The tokens never reach the browser: a sign-in is an
 * opaque `loginId` the server swaps for the token on save, and a stored sign-in is used by
 * the server when no `loginId` is sent.
 *
 *   idle ──sign in──▶ waiting (code + google.com/device, polled) ──▶ signed in ──▶ folder chosen
 *                       └──▶ denied / expired / failed ──retry──▶ waiting
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlertTriangle, Copy, ExternalLink, Loader2, LogIn } from 'lucide-react';
import type { BackupGdriveDestination, BackupGdriveFolder } from '@hammoc/shared';
import { backupApi } from '../../services/api/backupApi';

const NEW_FOLDER = '__new__';

type LoginStatus = 'idle' | 'starting' | 'waiting' | 'denied' | 'expired' | 'failed';

interface PendingLogin {
  loginId: string;
  userCode: string;
  verificationUrl: string;
  intervalMs: number;
}

export interface GoogleDriveDraft {
  status: LoginStatus;
  errorMessage?: string;
  pending: PendingLogin | null;
  /** A finished sign-in not saved yet. */
  signedIn: { loginId: string; account?: string } | null;
  /** The account to show — the fresh sign-in's, else the saved destination's. */
  account?: string;
  /** Whether any sign-in is usable (fresh, or the one stored with the saved destination). */
  hasSignIn: boolean;
  /** The stored sign-in was refused when listing folders — the person must sign in again. */
  storedSignInRefused: boolean;
  /** The folders to offer — the saved one first when the listing lacks it. */
  folders: BackupGdriveFolder[];
  choice: string;
  newName: string;
  /** Enough to save: a usable sign-in and a folder (picked, or a name for a new one). */
  ready: boolean;
  setChoice: (value: string) => void;
  setNewName: (value: string) => void;
  startLogin: () => Promise<void>;
  cancelLogin: () => void;
  /**
   * The destination to save, creating the new folder first when that is the choice. Null when
   * it could not be built (the failure is already toasted).
   */
  resolve: (options?: { existingOnly?: boolean }) => Promise<{ destination: BackupGdriveDestination; secrets: { gdriveLogin?: string } } | null>;
  /** The save went through — the fresh sign-in is now the stored one. */
  afterSave: () => void;
}

/**
 * @param saved the saved destination when it is a Google Drive one
 * @param storedSignIn whether the server holds a sign-in for it (`hasCredentials`)
 */
export function useGoogleDriveDraft(saved: BackupGdriveDestination | undefined, storedSignIn: boolean): GoogleDriveDraft {
  const { t } = useTranslation('settings');
  const [status, setStatus] = useState<LoginStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | undefined>();
  const [pending, setPending] = useState<PendingLogin | null>(null);
  const [signedIn, setSignedIn] = useState<{ loginId: string; account?: string } | null>(null);
  const [folders, setFolders] = useState<BackupGdriveFolder[] | null>(null);
  const [storedSignInRefused, setStoredSignInRefused] = useState(false);
  /** The person's own pick; null = not picked yet, so the default below applies. */
  const [picked, setPicked] = useState<string | null>(null);
  const [newName, setNewName] = useState(() => t('backup.gdrive.defaultFolderName'));
  const savedFolderId = saved?.folderId;

  // The saved folder stays on the list and stays the default until the person picks another —
  // whether or not the folder list has arrived, failed, or lacks it (the list shows top-level
  // folders only, so one moved inside another Hammoc folder is not on it). The settings load
  // after the first render, so the default is derived each render, never frozen at mount.
  // Only a fresh sign-in into ANOTHER account drops it: that account cannot open the folder.
  const otherAccount = Boolean(signedIn && saved && signedIn.account && saved.account && signedIn.account !== saved.account);
  const savedFolder = saved && !otherAccount ? { id: saved.folderId, name: saved.folderName } : undefined;
  const listed = folders ?? [];
  const shownFolders = savedFolder && !listed.some((folder) => folder.id === savedFolder.id) ? [savedFolder, ...listed] : listed;
  const defaultChoice = savedFolder?.id ?? (listed.length === 1 ? listed[0].id : NEW_FOLDER);
  const choice = picked !== null && (picked === NEW_FOLDER || shownFolders.some((folder) => folder.id === picked)) ? picked : defaultChoice;
  const setChoice = useCallback((value: string) => setPicked(value), []);

  // A saved destination with a stored sign-in: list its folders so the choice can change
  // without signing in again.
  useEffect(() => {
    if (!savedFolderId || !storedSignIn || signedIn) return;
    let cancelled = false;
    setStoredSignInRefused(false);
    backupApi
      .listGdriveFolders()
      .then((result) => {
        if (cancelled) return;
        if (result.ok) setFolders(result.folders);
        else if (result.reason === 'signed-out') setStoredSignInRefused(true);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [savedFolderId, storedSignIn, signedIn]);

  // Poll while waiting, at the interval Google asked for.
  useEffect(() => {
    if (status !== 'waiting' || !pending) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const result = await backupApi.pollGdriveLogin(pending.loginId);
        if (cancelled) return;
        if (result.state === 'pending') {
          setPending({ ...pending }); // re-arm the timer
        } else if (result.state === 'done') {
          setSignedIn({ loginId: pending.loginId, ...(result.account ? { account: result.account } : {}) });
          setStoredSignInRefused(false);
          setFolders(result.folders);
          setPending(null);
          setStatus('idle');
        } else if (result.state === 'failed') {
          // A dropped request to Google is worth another try at the next tick.
          if (result.reason === 'network') setPending({ ...pending });
          else {
            setErrorMessage(result.errorMessage);
            setPending(null);
            setStatus('failed');
          }
        } else {
          setPending(null);
          setStatus(result.state === 'denied' ? 'denied' : 'expired');
        }
      } catch {
        if (!cancelled) setPending({ ...pending });
      }
    }, pending.intervalMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [status, pending]);

  const startLogin = useCallback(async () => {
    setStatus('starting');
    setErrorMessage(undefined);
    try {
      const result = await backupApi.startGdriveLogin();
      if (!result.ok) {
        setErrorMessage(result.errorMessage);
        setStatus('failed');
        return;
      }
      setPending({
        loginId: result.loginId,
        userCode: result.userCode,
        verificationUrl: result.verificationUrl,
        intervalMs: result.intervalMs,
      });
      setStatus('waiting');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setStatus('failed');
    }
  }, []);

  const cancelLogin = useCallback(() => {
    if (pending) void backupApi.cancelGdriveLogin(pending.loginId).catch(() => undefined);
    setPending(null);
    setStatus('idle');
  }, [pending]);

  const hasSignIn = Boolean(signedIn) || (storedSignIn && !storedSignInRefused && Boolean(saved));
  const ready = hasSignIn && (choice === NEW_FOLDER ? newName.trim().length > 0 : shownFolders.some((f) => f.id === choice));

  const resolve = useCallback(async (options?: { existingOnly?: boolean }) => {
    const loginId = signedIn?.loginId;
    const account = signedIn ? signedIn.account : saved?.account;
    let folder: BackupGdriveFolder | undefined;
    if (choice === NEW_FOLDER) {
      // Reconnecting adopts a repository that already exists — a new, empty folder holds none.
      if (options?.existingOnly) {
        toast.error(t('backup.gdrive.reconnectNeedsFolder'));
        return null;
      }
      try {
        const created = await backupApi.createGdriveFolder(newName.trim(), loginId);
        if (!created.ok) {
          if (created.reason === 'signed-out') setStoredSignInRefused(true);
          toast.error(t('backup.gdrive.createFolderFailed', { message: created.errorMessage ?? created.reason }));
          return null;
        }
        folder = created.folder;
        setFolders((list) => [...(list ?? []), created.folder]);
        setPicked(created.folder.id);
      } catch (err) {
        toast.error(t('backup.gdrive.createFolderFailed', { message: err instanceof Error ? err.message : String(err) }));
        return null;
      }
    } else {
      folder = shownFolders.find((f) => f.id === choice);
    }
    if (!folder) return null;
    return {
      destination: {
        kind: 'gdrive' as const,
        folderId: folder.id,
        folderName: folder.name,
        ...(account ? { account } : {}),
      },
      secrets: loginId ? { gdriveLogin: loginId } : {},
    };
  }, [signedIn, saved, choice, newName, shownFolders, t]);

  const afterSave = useCallback(() => setSignedIn(null), []);

  return {
    status,
    errorMessage,
    pending,
    signedIn,
    account: signedIn ? signedIn.account : saved?.account,
    hasSignIn,
    storedSignInRefused,
    folders: shownFolders,
    choice,
    newName,
    ready,
    setChoice,
    setNewName,
    startLogin,
    cancelLogin,
    resolve,
    afterSave,
  };
}

interface GoogleDriveDestinationFormProps {
  draft: GoogleDriveDraft;
  /** This build carries a Google OAuth client. */
  available: boolean;
}

export function GoogleDriveDestinationForm({ draft, available }: GoogleDriveDestinationFormProps) {
  const { t } = useTranslation('settings');

  const buttonClass =
    'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs border border-gray-300 ' +
    'dark:border-surface-line-strong text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle ' +
    'transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
  const inputClass =
    'w-full px-3 py-2 rounded-md text-sm bg-white dark:bg-surface-sunken border border-gray-300 ' +
    'dark:border-surface-line-strong text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500';
  const hintClass = 'block mt-1 text-[11px] leading-snug text-gray-500 dark:text-gray-400';

  if (!available) {
    return (
      <div
        className="flex items-start gap-2 p-3 rounded-md bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800"
        data-testid="backup-gdrive-unavailable"
      >
        <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
        <p className="text-xs text-amber-800 dark:text-amber-200">{t('backup.gdrive.unavailable')}</p>
      </div>
    );
  }

  const copyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      toast.success(t('backup.copied'));
    } catch {
      toast.error(t('backup.copyFailed'));
    }
  };

  const signingIn = draft.status === 'starting' || draft.status === 'waiting';

  return (
    <div className="space-y-3" data-testid="backup-gdrive-form">
      {/* ── account ── */}
      {draft.hasSignIn && !signingIn ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-gray-500 dark:text-gray-400">{t('backup.gdrive.account')}</span>
          <span className="font-medium text-gray-900 dark:text-white break-all" data-testid="backup-gdrive-account">
            {draft.account ?? t('backup.gdrive.accountUnknown')}
          </span>
          <button type="button" className={buttonClass} onClick={() => void draft.startLogin()} data-testid="backup-gdrive-relogin">
            {t('backup.gdrive.switchAccount')}
          </button>
        </div>
      ) : !signingIn ? (
        <div className="space-y-2">
          {draft.storedSignInRefused && (
            <p className="text-xs text-amber-700 dark:text-amber-300" data-testid="backup-gdrive-signed-out">
              {t('backup.verify.gdriveSignedOut')}
            </p>
          )}
          <button type="button" className={buttonClass} onClick={() => void draft.startLogin()} data-testid="backup-gdrive-login">
            <LogIn className="w-3.5 h-3.5" />
            {t('backup.gdrive.signIn')}
          </button>
          <span className={hintClass}>{t('backup.gdrive.signInHint')}</span>
        </div>
      ) : null}

      {/* ── waiting for approval on another device ── */}
      {draft.status === 'starting' && (
        <p className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          {t('backup.gdrive.starting')}
        </p>
      )}
      {draft.status === 'waiting' && draft.pending && (
        <div
          className="space-y-2 p-3 rounded-md border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20"
          data-testid="backup-gdrive-code"
        >
          <p className="text-xs text-blue-900 dark:text-blue-100">{t('backup.gdrive.codeInstructions')}</p>
          <a
            href={draft.pending.verificationUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 dark:text-blue-300 underline break-all"
          >
            {draft.pending.verificationUrl}
            <ExternalLink className="w-3 h-3 shrink-0" />
          </a>
          <div className="flex flex-wrap items-center gap-2">
            <code
              className="text-lg font-mono font-semibold tracking-widest px-3 py-1 rounded bg-white dark:bg-surface-sunken text-gray-900 dark:text-white"
              data-testid="backup-gdrive-user-code"
            >
              {draft.pending.userCode}
            </code>
            <button type="button" className={buttonClass} onClick={() => void copyCode(draft.pending!.userCode)}>
              <Copy className="w-3.5 h-3.5" />
              {t('backup.copy')}
            </button>
          </div>
          <div className="flex items-center gap-2">
            <span className="flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-300">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              {t('backup.gdrive.waiting')}
            </span>
            <button type="button" className={buttonClass} onClick={draft.cancelLogin} data-testid="backup-gdrive-cancel">
              {t('backup.gdrive.cancel')}
            </button>
          </div>
        </div>
      )}
      {(draft.status === 'denied' || draft.status === 'expired' || draft.status === 'failed') && (
        <div className="text-xs space-y-1" role="alert" data-testid="backup-gdrive-login-error">
          <p className="text-amber-700 dark:text-amber-300">{t(`backup.gdrive.loginError.${draft.status}`)}</p>
          {draft.errorMessage && (
            <p className="text-gray-500 dark:text-gray-400 font-mono [overflow-wrap:anywhere]">{draft.errorMessage}</p>
          )}
        </div>
      )}

      {/* ── folder ── */}
      {draft.hasSignIn && !signingIn && (
        <fieldset className="space-y-1.5" data-testid="backup-gdrive-folders">
          <legend className="block text-xs text-gray-500 dark:text-gray-400 mb-1">{t('backup.gdrive.folder')}</legend>
          {draft.folders.map((folder) => (
            <label key={folder.id} className="flex items-center gap-2 text-sm text-gray-800 dark:text-gray-100">
              <input
                type="radio"
                checked={draft.choice === folder.id}
                onChange={() => draft.setChoice(folder.id)}
              />
              <span className="break-all">{folder.name}</span>
            </label>
          ))}
          <label className="flex items-center gap-2 text-sm text-gray-800 dark:text-gray-100">
            <input
              type="radio"
              checked={draft.choice === NEW_FOLDER}
              onChange={() => draft.setChoice(NEW_FOLDER)}
              data-testid="backup-gdrive-new-folder"
            />
            <span>{t('backup.gdrive.newFolder')}</span>
          </label>
          {draft.choice === NEW_FOLDER && (
            <label className="block pl-6">
              <span className="sr-only">{t('backup.gdrive.newFolderName')}</span>
              <input
                className={inputClass}
                value={draft.newName}
                onChange={(e) => draft.setNewName(e.target.value)}
                placeholder={t('backup.gdrive.defaultFolderName')}
                data-testid="backup-gdrive-new-folder-name"
              />
            </label>
          )}
          <span className={hintClass}>{t('backup.gdrive.folderHint')}</span>
        </fieldset>
      )}
    </div>
  );
}
