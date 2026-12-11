/**
 * HammocScript editor (Story 54.5, AC1–AC3) — the one CodeMirror editor for
 * scripts: ad-hoc source, saved-script view/edit, and edit-and-resume. It adds
 * the whitelist lint (warnings only — running is never blocked), `api.`
 * completion and an API reference panel, all fed by the shared API
 * definition. CodeMirror and the HammocScript extensions load lazily.
 */

import { lazy, Suspense, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BookOpen, ChevronDown, ChevronRight } from 'lucide-react';
import type { Extension } from '@codemirror/state';
import { HAMMOC_SCRIPT_API_MEMBERS, HAMMOC_SCRIPT_HANDLE_MEMBERS, type HammocScriptApiMember } from '@hammoc/shared';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useTheme } from '../../hooks/useTheme';
import type { HammocLintIssue } from '../../utils/hammocScript/lint';

const LazyCodeMirror = lazy(() => import('@uiw/react-codemirror'));

type EditorModule = typeof import('../../utils/hammocScript/extensions');
type ThemeModule = typeof import('@codemirror/theme-one-dark');

interface Props {
  value: string;
  onChange?: (value: string) => void;
  readOnly?: boolean;
  minHeight?: string;
  'aria-label': string;
}

function useEditorModules(): { editor: EditorModule | null; theme: ThemeModule | null } {
  const [modules, setModules] = useState<{ editor: EditorModule | null; theme: ThemeModule | null }>({ editor: null, theme: null });
  useEffect(() => {
    let alive = true;
    void Promise.all([import('../../utils/hammocScript/extensions'), import('@codemirror/theme-one-dark')]).then(
      ([editor, theme]) => {
        if (alive) setModules({ editor, theme });
      },
    );
    return () => {
      alive = false;
    };
  }, []);
  return modules;
}

export function HammocScriptEditor({ value, onChange, readOnly = false, minHeight, 'aria-label': ariaLabel }: Props) {
  const { t } = useTranslation('common');
  const { resolvedTheme } = useTheme();
  const isMobile = useIsMobile();
  const { editor, theme } = useEditorModules();
  const [referenceOpen, setReferenceOpen] = useState(false);

  const extensions = useMemo<Extension[]>(() => {
    if (!editor) return [];
    const message = (issue: HammocLintIssue) =>
      issue.kind === 'unavailable'
        ? t('runnerHub.editor.lint.unavailable', { name: issue.name, reason: issue.reason ?? '' })
        : issue.kind === 'unknownApiMember'
          ? t('runnerHub.editor.lint.unknownApiMember', { name: issue.name })
          : t('runnerHub.editor.lint.unknownGlobal', { name: issue.name });
    const describe = (name: string, handle: boolean) => t(handle ? `runnerHub.editor.api.handle.${name}` : `runnerHub.editor.api.${name}`);
    return editor.hammocScriptExtensions(message, describe);
  }, [editor, t]);

  const deferred = useDeferredValue(value);
  const warningCount = useMemo(() => (editor ? editor.lintHammocScript(deferred).length : null), [editor, deferred]);

  const height = minHeight ?? (isMobile ? '160px' : '240px');
  const fallback = readOnly ? (
    <pre className="p-2 text-xs whitespace-pre-wrap break-words">{value}</pre>
  ) : (
    <textarea
      className="w-full p-2 text-sm font-mono bg-white dark:bg-surface-page text-gray-900 dark:text-gray-100 focus:outline-none"
      rows={10}
      value={value}
      onChange={(e) => onChange?.(e.target.value)}
      aria-label={ariaLabel}
    />
  );

  return (
    <div className="space-y-1" data-testid="hammoc-script-editor">
      <div className={isMobile ? 'flex flex-col gap-2' : 'flex gap-2 items-start'}>
        <div className="flex-1 min-w-0 rounded border border-gray-300 dark:border-surface-line overflow-hidden">
          <Suspense fallback={fallback}>
            <LazyCodeMirror
              value={value}
              onChange={onChange}
              editable={!readOnly}
              readOnly={readOnly}
              extensions={extensions}
              theme={resolvedTheme === 'dark' && theme ? theme.oneDark : 'light'}
              minHeight={height}
              maxHeight="60vh"
              aria-label={ariaLabel}
            />
          </Suspense>
        </div>
        {referenceOpen && (
          <ApiReference className={isMobile ? 'w-full' : 'w-72 flex-shrink-0 max-h-[60vh] overflow-auto'} />
        )}
      </div>
      <div className="flex items-center gap-2 flex-wrap text-xs">
        <span
          role="status"
          className={warningCount ? 'text-amber-700 dark:text-amber-300' : 'text-gray-500 dark:text-gray-400'}
          data-testid="hammoc-lint-summary"
        >
          {/* Nothing to say when there is nothing wrong. */}
          {warningCount ? t('runnerHub.editor.lintSummary', { count: warningCount }) : ''}
        </span>
        <button
          type="button"
          className="ml-auto inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline"
          aria-expanded={referenceOpen}
          onClick={() => setReferenceOpen((open) => !open)}
          data-testid="hammoc-api-reference-toggle"
        >
          {referenceOpen ? <ChevronDown className="w-3 h-3" aria-hidden="true" /> : <ChevronRight className="w-3 h-3" aria-hidden="true" />}
          <BookOpen className="w-3 h-3" aria-hidden="true" />
          {t('runnerHub.editor.reference')}
        </button>
      </div>
    </div>
  );
}

function ApiReference({ className }: { className: string }) {
  const { t } = useTranslation('common');
  const group = (title: string, members: readonly HammocScriptApiMember[], handle: boolean) => (
    <div className="space-y-1">
      <p className="font-semibold text-gray-800 dark:text-gray-100">{title}</p>
      <ul className="space-y-1.5">
        {members.map((member) => (
          <li key={member.name} data-testid="hammoc-api-reference-member">
            <code className="block font-mono text-[11px] text-blue-700 dark:text-blue-300 break-words">
              {handle ? `handle.${member.signature}` : `api.${member.signature}`}
            </code>
            <span className="text-gray-600 dark:text-gray-300">
              {t(handle ? `runnerHub.editor.api.handle.${member.name}` : `runnerHub.editor.api.${member.name}`)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
  return (
    <aside
      className={`${className} rounded border border-gray-300 dark:border-surface-line bg-gray-50 dark:bg-surface-page p-2 space-y-3 text-xs`}
      aria-label={t('runnerHub.editor.reference')}
      data-testid="hammoc-api-reference"
    >
      {group(t('runnerHub.editor.referenceApi'), HAMMOC_SCRIPT_API_MEMBERS, false)}
      {group(t('runnerHub.editor.referenceHandle'), HAMMOC_SCRIPT_HANDLE_MEMBERS, true)}
      <p className="text-gray-500 dark:text-gray-400">{t('runnerHub.editor.referenceNote')}</p>
    </aside>
  );
}
