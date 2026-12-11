import { useRef, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useFileStore } from '../../stores/fileStore';
import { generateUUID } from '../../utils/uuid';

interface HtmlPreviewProps {
  content: string;
}

export function HtmlPreview({ content }: HtmlPreviewProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.openFile);
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const actionUrl = openFile
    ? `/api/projects/${openFile.projectSlug}/fs/html-preview`
    : undefined;

  // Every submission mounts a fresh form + iframe under a name no document can guess. The
  // previewed document can rename its own window (window.name) and open a same-origin window
  // under the iframe's name, so a fixed or reused target could land the preview in that window
  // instead (RU-12.2 v2 verify12 new-A, verify13 #31).
  const frameName = useMemo(
    () => `hammoc-html-preview-${generateUUID()}`,
    [content, actionUrl, openFile?.path],
  );

  useEffect(() => {
    if (formRef.current && inputRef.current && actionUrl) {
      inputRef.current.value = content;
      formRef.current.submit();
    }
  }, [frameName, content, actionUrl]);

  if (!actionUrl) return null;

  return (
    <div key={frameName} className="flex-1 min-h-0 bg-white">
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
      </form>
      <iframe
        name={frameName}
        sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms"
        className="w-full h-full border-0"
        title={t('editor.htmlPreviewTitle')}
      />
    </div>
  );
}
