/**
 * RU-11.1.2 #25 (Story 28.3 AC1(d)): "Add server" of the MCP panel.
 *
 * Asks what a server needs to run — name, scope (project `.mcp.json` / this PC's local
 * scope / global), type and its command or URL — and writes it through the same update
 * route the editor saves with (a name the scope's file does not hold is created there).
 * Environment variables and headers are added in the editor the panel opens next.
 * A name the scope already holds — turned off included — is refused here: the update route
 * would edit that entry instead of creating one.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import type { HarnessMcpCard, HarnessMcpServerConfig, HarnessMcpServerType } from '@hammoc/shared';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import { ApiError } from '../../../services/api/client';
import { updateMcp } from '../../../services/api/harnessMcpsApi';

type CreateScope = 'project' | 'local' | 'user';

interface Props {
  projectSlug: string;
  cards: HarnessMcpCard[];
  onCreated(name: string, scope: CreateScope): void;
  onClose(): void;
}

// OS-reserved characters + trailing dot/space — mirrors the server-side validation.
// eslint-disable-next-line no-control-regex
const RESERVED_RE = /[\\/<>:"|?*\x00-\x1F]|[. ]$/;

const SCOPES: readonly CreateScope[] = ['project', 'local', 'user'];
const TYPES: readonly HarnessMcpServerType[] = ['stdio', 'sse', 'http', 'ws'];

export function McpCreateDialog({ projectSlug, cards, onCreated, onClose }: Props) {
  const { t } = useTranslation('settings');
  useOverlayEscape(true, onClose);
  const [name, setName] = useState('');
  const [scope, setScope] = useState<CreateScope>('project');
  const [type, setType] = useState<HarnessMcpServerType>('stdio');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [url, setUrl] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmed = name.trim();
  const nameInvalid = trimmed !== '' && RESERVED_RE.test(trimmed);
  const nameTaken = trimmed !== ''
    && cards.some((c) => c.name === trimmed && c.sources.some((s) => s.scope === scope));
  const targetMissing = type === 'stdio' ? command.trim() === '' : url.trim() === '';
  const canSubmit = trimmed !== '' && !nameInvalid && !nameTaken && !targetMissing && !isSubmitting;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const config: HarnessMcpServerConfig = {};
    if (type === 'stdio') {
      config.command = command.trim();
      const argList = args.split(/\r?\n/).filter((a) => a.trim() !== '');
      if (argList.length > 0) config.args = argList;
    } else {
      config.type = type;
      config.url = url.trim();
    }
    setIsSubmitting(true);
    setError(null);
    try {
      await updateMcp(trimmed, { scope, projectSlug }, { config });
      onCreated(trimmed, scope);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'HARNESS_SECRET_ON_SHARED') {
        setError(t('harness.mcp.create.secretOnShared'));
      } else if (err instanceof ApiError && err.code === 'HARNESS_PATH_DENIED') {
        setError(t('harness.mcp.create.nameInvalid'));
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const inputClass = 'w-full px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-sm font-mono text-gray-900 dark:text-gray-100';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="mcp-create-title"
        className="bg-white dark:bg-surface-raised rounded-2xl shadow-2xl max-w-lg w-full max-h-[85vh] flex flex-col mx-4 ring-1 ring-gray-200 dark:ring-gray-700"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-gray-100 dark:border-surface-line/50">
          <h2 id="mcp-create-title" className="text-base font-semibold text-gray-900 dark:text-gray-100">
            {t('harness.mcp.create.title')}
          </h2>
          <button
            type="button"
            aria-label={t('harness.mcp.editor.close')}
            onClick={onClose}
            className="p-1.5 -mr-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-4 overflow-y-auto flex-1 space-y-3">
          <div>
            <label htmlFor="mcp-create-name" className="block text-xs text-gray-600 dark:text-gray-300 mb-1">
              {t('harness.mcp.create.name')}
            </label>
            <input
              id="mcp-create-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              aria-invalid={nameInvalid || nameTaken}
              className={inputClass}
            />
            {nameInvalid && (
              <p className="mt-1 text-xs text-red-600 dark:text-red-400">{t('harness.mcp.create.nameInvalid')}</p>
            )}
            {nameTaken && (
              <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                {t('harness.mcp.create.nameTaken', { scope: t(`harness.mcp.scopeBadge.${scope}`) })}
              </p>
            )}
          </div>

          <div>
            <label htmlFor="mcp-create-scope" className="block text-xs text-gray-600 dark:text-gray-300 mb-1">
              {t('harness.mcp.create.scope')}
            </label>
            <select
              id="mcp-create-scope"
              value={scope}
              onChange={(e) => setScope(e.target.value as CreateScope)}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-sm text-gray-900 dark:text-gray-100"
            >
              {SCOPES.map((s) => (
                <option key={s} value={s}>{t(`harness.mcp.scopeBadge.${s}`)}</option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="mcp-create-type" className="block text-xs text-gray-600 dark:text-gray-300 mb-1">
              {t('harness.mcp.editor.type')}
            </label>
            <select
              id="mcp-create-type"
              value={type}
              onChange={(e) => setType(e.target.value as HarnessMcpServerType)}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-sm font-mono text-gray-900 dark:text-gray-100"
            >
              {TYPES.map((ty) => (
                <option key={ty} value={ty}>{ty}</option>
              ))}
            </select>
          </div>

          {type === 'stdio' ? (
            <>
              <div>
                <label htmlFor="mcp-create-command" className="block text-xs text-gray-600 dark:text-gray-300 mb-1">
                  {t('harness.mcp.editor.command')}
                </label>
                <input
                  id="mcp-create-command"
                  type="text"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor="mcp-create-args" className="block text-xs text-gray-600 dark:text-gray-300 mb-1">
                  {t('harness.mcp.editor.args')}
                </label>
                <textarea
                  id="mcp-create-args"
                  rows={3}
                  value={args}
                  onChange={(e) => setArgs(e.target.value)}
                  className={inputClass}
                />
              </div>
            </>
          ) : (
            <div>
              <label htmlFor="mcp-create-url" className="block text-xs text-gray-600 dark:text-gray-300 mb-1">
                {t('harness.mcp.editor.url')}
              </label>
              <input
                id="mcp-create-url"
                type="text"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                className={inputClass}
              />
            </div>
          )}

          <p className="text-xs text-gray-500 dark:text-gray-400">{t('harness.mcp.create.hint')}</p>

          {error && (
            <div
              role="alert"
              className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-xs text-red-800 dark:text-red-200 break-words"
            >
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-gray-100 dark:border-surface-line/50">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t('button.cancel', { ns: 'common' })}
          </button>
          <button
            type="button"
            data-testid="mcp-create-submit"
            onClick={() => void handleSubmit()}
            disabled={!canSubmit}
            className="px-3 py-1.5 text-sm rounded-md bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {t('harness.mcp.create.submit')}
          </button>
        </div>
      </div>
    </div>
  );
}
