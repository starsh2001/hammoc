/**
 * Stories 28.5 AC6(c) / 28.6 AC6(b): the first confirmation of a command or agent copy
 * whose file the server found secret-looking values in. It lists the matched lines and
 * enables the copy only once the user ticks the acknowledgement — apart from the
 * name-conflict dialog, which opens afterwards only when the target really has that
 * name (RU-11.1.1 v2 #23; MCP's `McpSecretConfirmDialog` is the same flow).
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import { X } from 'lucide-react';

export interface SecretLinePreview {
  line: number;
  snippet: string;
}

interface Props {
  domain: 'command' | 'agent';
  lines: SecretLinePreview[];
  errorMessage?: string;
  onConfirm(): void;
  onClose(): void;
}

const SNIPPET_MAX = 120;

/** The matched lines of `raw` (1-based numbers, as the server reports them). */
export function secretLinePreviews(lines: number[], raw: string | null): SecretLinePreview[] {
  const split = raw?.split(/\r?\n/) ?? [];
  return lines.map((line) => {
    const text = (split[line - 1] ?? '').trim();
    return { line, snippet: text.length > SNIPPET_MAX ? `${text.slice(0, SNIPPET_MAX)}…` : text };
  });
}

export function CopySecretConfirmDialog({ domain, lines, errorMessage, onConfirm, onClose }: Props) {
  const { t } = useTranslation('settings');
  // Escape closes it like × and Cancel (RU-11.3 v2 #25).
  useOverlayEscape(true, onClose);
  const [acknowledged, setAcknowledged] = useState(false);
  const k = `harness.${domain}.copy.secret`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="copy-secret-confirm-title"
        data-testid="copy-secret-confirm"
        className="bg-white dark:bg-surface-raised rounded-2xl shadow-2xl max-w-lg w-full max-h-[85vh] flex flex-col mx-4 ring-1 ring-gray-200 dark:ring-gray-700"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-gray-100 dark:border-surface-line/50">
          <h2
            id="copy-secret-confirm-title"
            className="text-base font-semibold text-gray-900 dark:text-gray-100"
          >
            {t(`${k}.title`, { defaultValue: 'Sensitive content detected' })}
          </h2>
          <button
            type="button"
            aria-label={t(`${k}.cancel`, { defaultValue: 'Cancel' })}
            onClick={onClose}
            className="p-1.5 -mr-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-3 text-sm text-gray-700 dark:text-gray-200 overflow-y-auto">
          <p>{t(`${k}.intro`)}</p>
          {lines.length > 0 && (
            // `overflow-wrap: anywhere` lowers the list's min-content width: an unbreakable token
            // line would otherwise pin the flex panel at full width and push its side margins off
            // screen (RU-11.1.1 v2 verify16 new-E). The lines are sentences, so no `break-all`
            // (RU-13.2 v2 #20); `break-word` alone would not lower the min-content width.
            <ul className="list-disc ml-5 text-xs font-mono [overflow-wrap:anywhere]">
              {lines.map(({ line, snippet }) => (
                <li key={line} className="text-amber-700 dark:text-amber-300">
                  {t(`${k}.linePreview`, { line, snippet, defaultValue: `Line ${line}: ${snippet}` })}
                </li>
              ))}
            </ul>
          )}
          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
              className="mt-1"
            />
            <span>{t(`${k}.ack`)}</span>
          </label>
          {errorMessage && (
            <div
              role="alert"
              className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-xs text-red-800 dark:text-red-200"
            >
              {errorMessage}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-gray-100 dark:border-surface-line/50">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t(`${k}.cancel`, { defaultValue: 'Cancel' })}
          </button>
          <button
            type="button"
            onClick={() => {
              if (!acknowledged) return;
              onConfirm();
            }}
            disabled={!acknowledged}
            className="px-3 py-1.5 text-sm rounded-md bg-amber-600 hover:bg-amber-700 text-white disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {t(`${k}.submit`, { defaultValue: 'Copy' })}
          </button>
        </div>
      </div>
    </div>
  );
}
