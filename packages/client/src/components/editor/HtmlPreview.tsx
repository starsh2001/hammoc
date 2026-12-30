import { useRef, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import type { HtmlPreviewAccess } from '@hammoc/shared';
import { useFileStore } from '../../stores/fileStore';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { generateUUID } from '../../utils/uuid';
import { ConfirmModal } from '../ConfirmModal';
import { fileSystemApi } from '../../services/api/fileSystem';

interface HtmlPreviewProps {
  content: string;
}

// `secrets`: also the sensitive places (credentials, keys, Hammoc's data) every lower level refuses.
const ACCESS_LEVELS: HtmlPreviewAccess[] = ['standard', 'data', 'outside', 'secrets', 'full'];
type BlockedKind = 'data' | 'outside' | 'secrets';
const BASE_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms';

export function HtmlPreview({ content }: HtmlPreviewProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.openFile);
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);

  // Story BS-49: how far this preview is let out of its isolation — chosen in a warning
  // dialog, only with the security-override switch on (the server checks the same switch).
  // Back to standard for another file.
  const overrideOn = usePreferencesStore((s) => s.preferences.securityOverrideEnabled !== false);
  const fileKey = openFile ? `${openFile.projectSlug}:${openFile.path}` : '';
  const [accessFor, setAccessFor] = useState<{ key: string; level: HtmlPreviewAccess }>({ key: '', level: 'standard' });
  const access: HtmlPreviewAccess = overrideOn && accessFor.key === fileKey ? accessFor.level : 'standard';
  // Forgotten, not just hidden, on another file or with the switch off — coming back (or
  // turning the switch on again) must ask again (BS-49 QA SEC-004).
  useEffect(() => {
    setAccessFor({ key: '', level: 'standard' });
  }, [fileKey, overrideOn]);
  const [blocked, setBlocked] = useState<Set<BlockedKind>>(() => new Set());
  const [choosing, setChoosing] = useState(false);
  const [choice, setChoice] = useState<HtmlPreviewAccess>('standard');

  const actionUrl = openFile
    ? `/api/projects/${openFile.projectSlug}/fs/html-preview`
    : undefined;

  // Every submission mounts a fresh form + iframe under a name no document can guess. The
  // previewed document can rename its own window (window.name) and open a same-origin window
  // under the iframe's name, so a fixed or reused target could land the preview in that window
  // instead (RU-12.2 v2 verify12 new-A, verify13 #31).
  const frameName = useMemo(
    () => `hammoc-html-preview-${generateUUID()}`,
    [content, actionUrl, openFile?.path, access],
  );

  useEffect(() => {
    setBlocked(new Set());
    if (formRef.current && inputRef.current && actionUrl) {
      inputRef.current.value = content;
      formRef.current.submit();
    }
  }, [frameName, content, actionUrl]);

  // A preview that goes (re-rendered, another level, closed) takes its asset grant back with
  // it — the server mints one per submission, and the page's token must not outlive it.
  // React runs no cleanup when the tab closes or reloads — `pagehide` covers that (QA REL-002).
  useEffect(() => {
    const slug = openFile?.projectSlug;
    if (!slug) return;
    const revoke = () => { void fileSystemApi.revokeHtmlPreview(slug, frameName).catch(() => undefined); };
    window.addEventListener('pagehide', revoke);
    return () => {
      window.removeEventListener('pagehide', revoke);
      revoke();
    };
  }, [frameName, openFile?.projectSlug]);

  // The preview reports what it was not let read (the server's support script) — only this
  // preview's own frame is heard.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const kind = (event.data as { hammocPreviewBlocked?: unknown } | null)?.hammocPreviewBlocked;
      if (kind !== 'data' && kind !== 'outside' && kind !== 'secrets') return;
      setBlocked((prev) => (prev.has(kind) ? prev : new Set(prev).add(kind)));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  if (!actionUrl) return null;

  const blockedNote = blocked.has('secrets')
    ? t('editor.htmlAccess.blockedSecrets')
    : blocked.has('outside')
    ? t('editor.htmlAccess.blockedOutside')
    : blocked.has('data')
      ? t('editor.htmlAccess.blockedData')
      : null;

  return (
    <div key={frameName} className="flex-1 min-h-0 flex flex-col bg-white">
      {overrideOn && (
        <div
          className={`flex items-center gap-2 px-3 py-1 text-xs border-b ${
            access === 'standard'
              ? 'bg-gray-50 dark:bg-surface-raised border-gray-200 dark:border-surface-line text-gray-600 dark:text-gray-300'
              : 'bg-red-50 dark:bg-red-950 border-red-200 dark:border-red-900 text-red-700 dark:text-red-300'
          }`}
          data-testid="html-preview-access-bar"
        >
          <ShieldAlert className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">
            {blockedNote ?? t(`editor.htmlAccess.level.${access}`)}
          </span>
          <button
            type="button"
            className="ml-auto shrink-0 rounded px-2 py-0.5 hover:bg-black/5 dark:hover:bg-white/10 font-medium"
            // The dialog opens on the level in effect — never one the page's own report picked
            // (a page can post any report; BS-49 QA UX-001).
            onClick={() => { setChoice(access); setChoosing(true); }}
            data-testid="html-preview-access-button"
          >
            {t('editor.htmlAccess.button')}
          </button>
        </div>
      )}
      <form
        ref={formRef}
        action={actionUrl}
        method="POST"
        target={frameName}
        style={{ display: 'none' }}
      >
        <textarea name="content" ref={inputRef} defaultValue={content} />
        {/* Lets the server resolve relative CSS/images against this file's folder (RU-12.2 v2 #22). */}
        <input type="hidden" name="path" value={openFile?.path ?? ''} readOnly />
        <input type="hidden" name="access" value={access} readOnly />
        <input type="hidden" name="previewId" value={frameName} readOnly />
      </form>
      <iframe
        ref={frameRef}
        name={frameName}
        // `full` runs the page as Hammoc itself — the one level without an opaque origin.
        sandbox={access === 'full' ? `${BASE_SANDBOX} allow-same-origin` : BASE_SANDBOX}
        className="w-full flex-1 min-h-0 border-0"
        title={t('editor.htmlPreviewTitle')}
      />
      <ConfirmModal
        isOpen={choosing}
        title={t('editor.htmlAccess.dialogTitle')}
        message={t('editor.htmlAccess.dialogMessage')}
        confirmText={t('editor.htmlAccess.apply')}
        variant="danger"
        onConfirm={() => {
          setChoosing(false);
          setAccessFor({ key: fileKey, level: choice });
        }}
        onCancel={() => setChoosing(false)}
      >
        <div role="radiogroup" className="mt-3 space-y-2" data-testid="html-preview-access-levels">
          {ACCESS_LEVELS.map((level) => (
            <label key={level} className="flex items-start gap-2 text-sm cursor-pointer">
              <input
                type="radio"
                name="html-preview-access"
                value={level}
                checked={choice === level}
                onChange={() => setChoice(level)}
                className="mt-1"
              />
              <span>
                <span className={`font-medium ${level === 'full' || level === 'secrets' ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-white'}`}>
                  {t(`editor.htmlAccess.option.${level}`)}
                </span>
                <span className="block text-xs text-gray-500 dark:text-gray-300">
                  {t(`editor.htmlAccess.risk.${level}`)}
                </span>
              </span>
            </label>
          ))}
        </div>
      </ConfirmModal>
    </div>
  );
}
