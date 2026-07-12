import { useRef, useEffect } from 'react';
import { useFileStore } from '../../stores/fileStore';

interface HtmlPreviewProps {
  content: string;
}

export function HtmlPreview({ content }: HtmlPreviewProps) {
  const openFile = useFileStore((s) => s.openFile);
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const actionUrl = openFile
    ? `/api/projects/${openFile.projectSlug}/fs/html-preview`
    : undefined;

  useEffect(() => {
    if (formRef.current && inputRef.current && actionUrl) {
      inputRef.current.value = content;
      formRef.current.submit();
    }
  }, [content, actionUrl]);

  if (!actionUrl) return null;

  return (
    <div className="flex-1 min-h-0 bg-white">
      <form
        ref={formRef}
        action={actionUrl}
        method="POST"
        target="hammoc-html-preview"
        style={{ display: 'none' }}
      >
        <textarea name="content" ref={inputRef} defaultValue={content} />
      </form>
      <iframe
        name="hammoc-html-preview"
        sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms"
        className="w-full h-full border-0"
        title="HTML Preview"
      />
    </div>
  );
}
