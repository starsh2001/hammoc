/**
 * Settings › Accessories › G2 (ISSUE-193) — the Even Realities G2 glasses accessory.
 *
 * Turns the server's G2 module on/off, takes the Soniox key (verified with one temporary-key
 * issue before it is saved), shows the pairing QR on demand (it holds the E2E key, so it is
 * fetched only when shown and dropped when closed), re-mints the room keys, and shows the relay
 * connection. The relay address sits under Advanced.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ExternalLink, Loader2, QrCode, RefreshCw, X } from 'lucide-react';
import QRCode from 'qrcode';
import type { G2Status } from '@hammoc/shared';
import { g2Api } from '../../services/api/g2Api';
import { ApiError } from '../../services/api/client';
import { ConfirmModal } from '../ConfirmModal';

const SONIOX_CONSOLE_URL = 'https://console.soniox.com';
/** How often the open section refreshes the relay state. */
const STATUS_POLL_MS = 5000;

const inputClass =
  'w-full max-w-md min-w-0 flex-1 px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong ' +
  'bg-white dark:bg-surface-raised text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500';
const primaryButton =
  'shrink-0 whitespace-nowrap inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-blue-600 text-white ' +
  'hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors';
const secondaryButton =
  'shrink-0 whitespace-nowrap inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium ' +
  'text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-surface-line-strong ' +
  'hover:bg-gray-100 dark:hover:bg-surface-subtle disabled:opacity-50 transition-colors';
const dangerButton =
  'shrink-0 whitespace-nowrap px-4 py-2 rounded-lg text-sm font-medium text-red-600 dark:text-red-400 ' +
  'hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-50 transition-colors';
const labelClass = 'block text-sm font-medium text-gray-900 dark:text-white mb-2';
const hintClass = 'mt-1 text-xs text-gray-500 dark:text-gray-300';

function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return err instanceof Error ? err.message : String(err);
}

export function G2AccessorySection() {
  const { t } = useTranslation('settings');
  const [status, setStatus] = useState<G2Status | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);

  const [keyDraft, setKeyDraft] = useState('');
  const [editingKey, setEditingKey] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [keyCheck, setKeyCheck] = useState<{ ok: boolean; error?: string } | null>(null);

  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrLoading, setQrLoading] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  const [relayDraft, setRelayDraft] = useState('');

  const refresh = useCallback(async () => {
    try {
      const next = await g2Api.status();
      setStatus(next);
      setLoadError(false);
      return next;
    } catch {
      setLoadError(true);
      return null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void refresh().then((s) => {
      if (!cancelled && s) setRelayDraft(s.relayUrl);
    });
    const timer = setInterval(() => void refresh(), STATUS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [refresh]);

  const apply = useCallback(async (action: () => Promise<G2Status>, successMessage?: string) => {
    setBusy(true);
    try {
      const next = await action();
      setStatus(next);
      if (successMessage) toast.success(successMessage);
      return next;
    } catch (err) {
      toast.error(t('g2.saveFailed', { error: errorText(err) }));
      return null;
    } finally {
      setBusy(false);
    }
  }, [t]);

  if (!status) {
    return loadError ? (
      <p className="text-sm text-red-600 dark:text-red-400">{t('g2.loadFailed')}</p>
    ) : (
      <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-300">
        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
      </div>
    );
  }

  const handleToggle = () =>
    void apply(() => g2Api.update({ enabled: !status.enabled }), t(status.enabled ? 'g2.toggledOff' : 'g2.toggledOn'));

  const handleSaveKey = async () => {
    const key = keyDraft.trim();
    if (!key) return;
    setVerifying(true);
    setKeyCheck(null);
    try {
      const next = await g2Api.saveSonioxKey(key);
      setStatus(next);
      setKeyDraft('');
      setEditingKey(false);
      toast.success(t('g2.soniox.savedToast'));
    } catch (err) {
      setKeyCheck({ ok: false, error: errorText(err) });
    } finally {
      setVerifying(false);
    }
  };

  const handleCheckKey = async () => {
    setVerifying(true);
    setKeyCheck(null);
    try {
      const result = await g2Api.verifySonioxKey();
      setKeyCheck(result.ok ? { ok: true } : { ok: false, error: result.error });
    } catch (err) {
      setKeyCheck({ ok: false, error: errorText(err) });
    } finally {
      setVerifying(false);
    }
  };

  const handleRemoveKey = () => {
    setKeyCheck(null);
    void apply(() => g2Api.deleteSonioxKey(), t('g2.soniox.removedToast'));
  };

  const handleShowQr = async () => {
    setQrLoading(true);
    try {
      const { text } = await g2Api.pairing();
      setQrDataUrl(await QRCode.toDataURL(text, { width: 320, margin: 4, errorCorrectionLevel: 'M' }));
    } catch {
      toast.error(t('g2.pairing.loadFailed'));
    } finally {
      setQrLoading(false);
    }
  };

  const handleReset = async () => {
    setConfirmReset(false);
    setQrDataUrl(null);
    await apply(() => g2Api.resetIdentity(), t('g2.reset.done'));
  };

  const handleSaveRelay = async (url: string | null) => {
    const value = url?.trim() ?? null;
    if (value !== null && !/^wss:\/\/\S+$/i.test(value)) {
      toast.error(t('g2.advanced.invalid'));
      return;
    }
    setQrDataUrl(null);
    const next = await apply(() => g2Api.update({ relayUrl: value }), t('toast.settingSaved'));
    if (next) setRelayDraft(next.relayUrl);
  };

  const relayDot =
    !status.enabled ? 'bg-gray-400' : status.relay === 'connected' ? 'bg-green-500' : status.relay === 'connecting' ? 'bg-amber-500' : 'bg-red-500';
  const relayLabel = !status.enabled ? t('g2.relayState.off') : t(`g2.relayState.${status.relay}`);
  const showKeyInput = !status.hasSonioxKey || editingKey;

  return (
    <div className="space-y-8" data-testid="g2-accessory-section">
      <p className="text-sm text-gray-600 dark:text-gray-300">{t('g2.intro')}</p>

      {/* On / off */}
      <div>
        <div className="flex items-center gap-3">
          <input
            type="checkbox"
            id="g2-enabled"
            data-testid="g2-enabled"
            checked={status.enabled}
            onChange={handleToggle}
            disabled={busy}
            className="w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong
                       text-blue-600 focus:ring-blue-500 disabled:opacity-50 disabled:cursor-not-allowed"
          />
          <label htmlFor="g2-enabled" className="text-sm font-medium text-gray-900 dark:text-white">
            {t('g2.enable')}
          </label>
        </div>
        <p className={`${hintClass} ml-7`}>{t('g2.enableHint')}</p>
      </div>

      {/* Relay connection */}
      <div>
        <span className={labelClass}>{t('g2.relayStatus')}</span>
        <div className="flex flex-wrap items-center gap-2 text-sm text-gray-700 dark:text-gray-200" data-testid="g2-relay-state">
          <span className={`inline-block w-2.5 h-2.5 rounded-full ${relayDot}`} aria-hidden="true" />
          <span>{relayLabel}</span>
          {status.enabled && status.relay === 'connected' && (
            <span className="text-gray-500 dark:text-gray-300">· {t('g2.glassesConnected', { count: status.clients })}</span>
          )}
        </div>
        {status.enabled && status.relayError && status.relay !== 'connected' && (
          <p className={`${hintClass} break-all`}>{t('g2.relayError', { error: status.relayError })}</p>
        )}
      </div>

      {/* Soniox key */}
      <div>
        <label htmlFor="g2-soniox-key" className={labelClass}>{t('g2.soniox.title')}</label>
        {showKeyInput ? (
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="g2-soniox-key"
              data-testid="g2-soniox-key"
              type="password"
              autoComplete="off"
              value={keyDraft}
              onChange={(e) => {
                setKeyDraft(e.target.value);
                setKeyCheck(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleSaveKey();
              }}
              placeholder={t('g2.soniox.placeholder')}
              className={inputClass}
            />
            <button
              type="button"
              data-testid="g2-soniox-save"
              onClick={() => void handleSaveKey()}
              disabled={!keyDraft.trim() || verifying}
              className={primaryButton}
            >
              {verifying && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
              {verifying ? t('g2.soniox.verifying') : t('g2.soniox.saveVerify')}
            </button>
            {editingKey && (
              <button
                type="button"
                onClick={() => {
                  setEditingKey(false);
                  setKeyDraft('');
                  setKeyCheck(null);
                }}
                className={secondaryButton}
              >
                {t('common:button.cancel')}
              </button>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-gray-700 dark:text-gray-200" data-testid="g2-soniox-saved">
              {t('g2.soniox.saved', { hint: status.sonioxKeyHint ?? '' })}
            </span>
            <button type="button" onClick={() => void handleCheckKey()} disabled={verifying} className={secondaryButton}>
              {verifying && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
              {t('g2.soniox.check')}
            </button>
            <button type="button" onClick={() => setEditingKey(true)} disabled={busy} className={secondaryButton}>
              {t('g2.soniox.change')}
            </button>
            <button type="button" onClick={handleRemoveKey} disabled={busy} className={dangerButton}>
              {t('g2.soniox.remove')}
            </button>
          </div>
        )}
        <div aria-live="polite">
          {keyCheck && (
            <p className={`mt-2 text-sm break-all ${keyCheck.ok ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
              {keyCheck.ok ? t('g2.soniox.checkOk') : t('g2.soniox.checkFailed', { error: keyCheck.error })}
            </p>
          )}
        </div>
        <p className={hintClass}>{t('g2.soniox.hint')}</p>
        <a
          href={SONIOX_CONSOLE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-1 inline-flex items-center gap-1 text-xs text-blue-600 dark:text-blue-400 hover:underline"
        >
          {t('g2.soniox.getKey')}
          <ExternalLink className="w-3 h-3" aria-hidden="true" />
        </a>
      </div>

      {/* Pairing */}
      <div>
        <span className={labelClass}>{t('g2.pairing.title')}</span>
        <p className="text-sm text-gray-600 dark:text-gray-300 mb-3">{t('g2.pairing.hint')}</p>
        {!status.enabled && <p className={`${hintClass} mb-3`}>{t('g2.pairing.offHint')}</p>}
        {qrDataUrl ? (
          <div className="inline-flex flex-col items-start gap-3" data-testid="g2-pairing-qr">
            <img
              src={qrDataUrl}
              alt={t('g2.pairing.qrAlt')}
              width={320}
              height={320}
              className="max-w-full h-auto rounded-lg border border-gray-300 dark:border-surface-line-strong bg-white"
            />
            <p className="text-xs text-amber-700 dark:text-amber-300 max-w-xs">{t('g2.pairing.warning')}</p>
            <button type="button" onClick={() => setQrDataUrl(null)} className={secondaryButton} data-testid="g2-pairing-close">
              <X className="w-4 h-4" aria-hidden="true" />
              {t('g2.pairing.close')}
            </button>
          </div>
        ) : (
          <button
            type="button"
            data-testid="g2-pairing-show"
            onClick={() => void handleShowQr()}
            disabled={qrLoading}
            className={primaryButton}
          >
            {qrLoading ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <QrCode className="w-4 h-4" aria-hidden="true" />}
            {t('g2.pairing.show')}
          </button>
        )}
      </div>

      {/* New keys */}
      <div>
        <span className={labelClass}>{t('g2.reset.title')}</span>
        <button
          type="button"
          data-testid="g2-reset-open"
          onClick={() => setConfirmReset(true)}
          disabled={busy}
          className={secondaryButton}
        >
          <RefreshCw className="w-4 h-4" aria-hidden="true" />
          {t('g2.reset.button')}
        </button>
        <p className={hintClass}>{t('g2.reset.hint')}</p>
      </div>

      {/* Advanced */}
      <details className="group">
        <summary className="cursor-pointer text-sm font-medium text-gray-900 dark:text-white select-none">
          {t('g2.advanced.title')}
        </summary>
        <div className="mt-4">
          <label htmlFor="g2-relay-url" className={labelClass}>{t('g2.advanced.relayUrl')}</label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="g2-relay-url"
              data-testid="g2-relay-url"
              type="text"
              value={relayDraft}
              onChange={(e) => setRelayDraft(e.target.value)}
              placeholder={status.defaultRelayUrl}
              className={inputClass}
            />
            <button
              type="button"
              onClick={() => void handleSaveRelay(relayDraft)}
              disabled={busy || !relayDraft.trim() || relayDraft.trim() === status.relayUrl}
              className={primaryButton}
            >
              {t('common:button.save')}
            </button>
            {status.relayUrl !== status.defaultRelayUrl && (
              <button type="button" onClick={() => void handleSaveRelay(null)} disabled={busy} className={secondaryButton}>
                {t('g2.advanced.useDefault')}
              </button>
            )}
          </div>
          <p className={hintClass}>{t('g2.advanced.relayUrlHint', { url: status.defaultRelayUrl })}</p>
        </div>
      </details>

      <ConfirmModal
        isOpen={confirmReset}
        title={t('g2.reset.confirmTitle')}
        message={t('g2.reset.confirmMessage')}
        confirmText={t('g2.reset.button')}
        cancelText={t('common:button.cancel')}
        variant="danger"
        onConfirm={() => void handleReset()}
        onCancel={() => setConfirmReset(false)}
      />
    </div>
  );
}
