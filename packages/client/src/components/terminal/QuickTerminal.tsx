/**
 * QuickTerminal Component
 * Content-only panel for quick terminal access (rendered inside QuickPanel)
 * Supports multi-terminal tabs with create/close/switch.
 * [Source: Story 17.4 - Task 3, Story 19.1 - Task 7]
 */

import { useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Minus, Plus, ShieldAlert, Terminal, X } from 'lucide-react';
import { useTerminal } from '../../hooks/useTerminal';
import { useTerminalStore } from '../../stores/terminalStore';
import { TerminalEmulator } from './TerminalEmulator';
import { measureTerminalSize } from './terminalSize';

const MAX_TERMINALS = 5;

function getShellName(shellPath: string): string {
  const name = shellPath.replace(/\\/g, '/').split('/').pop() || shellPath;
  return name.replace(/\.exe$/i, '');
}

interface QuickTerminalProps {
  projectSlug: string;
}

export function QuickTerminal({
  projectSlug,
}: QuickTerminalProps) {
  const { t } = useTranslation('common');
  const { terminalId, terminals, terminalAccess, create, closeById, switchTerminal, listTerminals } = useTerminal(projectSlug);

  // Restore existing server sessions on mount
  useEffect(() => {
    listTerminals();
  }, [listTerminals]);

  const fontSize = useTerminalStore((s) => s.fontSize);
  const increaseFontSize = useTerminalStore((s) => s.increaseFontSize);
  const decreaseFontSize = useTerminalStore((s) => s.decreaseFontSize);
  const resetFontSize = useTerminalStore((s) => s.resetFontSize);

  const terminalEntries = Array.from(terminals.entries());

  // The new shell starts at the size of the screen that will show it (RU-12.2 v2
  // verify20 #39) — measured on the terminal area the emulator will fill.
  const terminalAreaRef = useRef<HTMLDivElement>(null);
  const handleCreate = useCallback(() => {
    const area = terminalAreaRef.current;
    create(area ? measureTerminalSize(area, fontSize) : undefined);
  }, [create, fontSize]);

  const getTerminalLabel = useCallback(
    (tid: string, shellPath: string) => {
      const name = getShellName(shellPath);
      const sameShell = terminalEntries.filter(([, s]) => getShellName(s.shell) === name);
      if (sameShell.length <= 1) return name;
      const index = sameShell.findIndex(([id]) => id === tid);
      return `${name} ${index + 1}`;
    },
    [terminalEntries]
  );

  const handleTabKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const ids = terminalEntries.map(([id]) => id);
      const currentIndex = terminalId ? ids.indexOf(terminalId) : -1;

      switch (e.key) {
        case 'ArrowLeft': {
          e.preventDefault();
          const prev = currentIndex > 0 ? currentIndex - 1 : ids.length - 1;
          switchTerminal(ids[prev]);
          break;
        }
        case 'ArrowRight': {
          e.preventDefault();
          const next = currentIndex < ids.length - 1 ? currentIndex + 1 : 0;
          switchTerminal(ids[next]);
          break;
        }
        case 'Delete': {
          e.preventDefault();
          if (terminalId) closeById(terminalId);
          break;
        }
      }
    },
    [terminalEntries, terminalId, switchTerminal, closeById]
  );

  // Story 17.5 / RU-12.2 #40: a blocked terminal shows only the warning, like the
  // project terminal tab — no font controls, "new terminal" button or session tabs.
  if (terminalAccess && !terminalAccess.allowed) {
    return (
      <div className="flex flex-col items-center justify-center h-full p-6 text-center" role="alert">
        <ShieldAlert className="w-8 h-8 text-amber-500 dark:text-amber-400 mb-3" aria-hidden="true" />
        <p className="text-sm font-medium text-gray-900 dark:text-white mb-1">
          {!terminalAccess.enabled
            ? t('terminal.disabledMessage')
            : t('terminal.securityMessage')}
        </p>
        <p className="text-xs text-gray-500 dark:text-gray-300">
          {!terminalAccess.enabled
            ? t('terminal.disabledDescriptionShort')
            : t('terminal.securityDescriptionShort')}
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      {/* Header: font controls + new terminal + navigate link */}
      <div className="flex items-center justify-between px-4 py-1.5 border-b border-gray-300 dark:border-surface-line">
        <div className="flex items-center gap-0.5">
          <button
            onClick={decreaseFontSize}
            className="p-1 text-gray-500 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle rounded transition-colors"
            aria-label={t('terminal.fontDecrease')}
          >
            <Minus className="w-3 h-3" />
          </button>
          <button
            onClick={resetFontSize}
            className="px-1 py-0.5 text-xs tabular-nums text-gray-500 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle rounded transition-colors min-w-[1.75rem] text-center"
            aria-label={t('terminal.fontReset')}
          >
            {fontSize}
          </button>
          <button
            onClick={increaseFontSize}
            className="p-1 text-gray-500 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle rounded transition-colors"
            aria-label={t('terminal.fontIncrease')}
          >
            <Plus className="w-3 h-3" />
          </button>
        </div>
        <div className="flex items-center gap-1.5">
          {/* New terminal button */}
          <button
            onClick={handleCreate}
            disabled={terminals.size >= MAX_TERMINALS}
            className="flex items-center gap-1 px-2 py-1 text-xs text-gray-600 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            aria-label={t('terminal.newTerminal')}
          >
            <Plus className="w-3 h-3" />
            <Terminal className="w-3 h-3" />
          </button>
        </div>
      </div>

      {/* Terminal session tabs (only when multiple terminals) */}
      {terminals.size > 0 && (
        <div
          role="tablist"
          className="flex items-center gap-0.5 px-2 py-1 border-b border-gray-300 dark:border-surface-line flex-shrink-0 overflow-x-auto"
          onKeyDown={handleTabKeyDown}
        >
          {terminalEntries.map(([id, session]) => {
            const isActive = id === terminalId;
            return (
              <div
                key={id}
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                onClick={() => switchTerminal(id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    switchTerminal(id);
                  }
                }}
                className={`flex items-center gap-1 px-2 py-0.5 text-xs rounded cursor-pointer transition-colors ${
                  isActive
                    ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300'
                    : 'text-gray-500 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle'
                }`}
              >
                <Terminal className="w-3 h-3" />
                <span className="truncate max-w-[6rem]">{getTerminalLabel(id, session.shell)}</span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    closeById(id);
                  }}
                  className="ml-0.5 p-0.5 rounded hover:bg-gray-200 dark:hover:bg-surface-hover"
                  aria-label={t('terminal.closeTabAria', { name: getTerminalLabel(id, session.shell) })}
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Terminal area */}
      <div ref={terminalAreaRef} className="flex-1 min-h-0">
        {terminalId ? (
          <TerminalEmulator terminalId={terminalId} />
        ) : (
          <div className="flex flex-col items-center justify-center h-full p-6 text-center">
            <div className="p-3 bg-gray-100 dark:bg-surface-raised rounded-2xl mb-3">
              <Terminal className="w-8 h-8 text-gray-500 dark:text-gray-400" />
            </div>
            <p className="text-sm text-gray-500 dark:text-gray-300 mb-3">
              {t('terminal.emptyMessage')}
            </p>
            <button
              onClick={handleCreate}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600 rounded-lg transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              {t('terminal.newTerminal')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
