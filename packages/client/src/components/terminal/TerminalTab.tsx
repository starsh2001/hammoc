/**
 * TerminalTab - Multi-terminal management with session tabs
 * Story 17.3: Terminal Tab
 */

import { useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Minus, Terminal, X, ShieldAlert } from 'lucide-react';
import { useTerminal } from '../../hooks/useTerminal';
import { useTerminalStore } from '../../stores/terminalStore';
import { TerminalEmulator } from './TerminalEmulator';
import { measureTerminalSize } from './terminalSize';
import { EmptyStateIcon } from '../EmptyStateIcon';

interface TerminalTabProps {
  projectSlug: string;
}

const MAX_TERMINALS = 5;

function getShellName(shellPath: string): string {
  const name = shellPath.replace(/\\/g, '/').split('/').pop() || shellPath;
  return name.replace(/\.exe$/i, '');
}

export function TerminalTab({ projectSlug }: TerminalTabProps) {
  const { t } = useTranslation('common');
  const {
    terminalId: activeTerminalId,
    terminals,
    status: _status,
    shell: _shell,
    terminalAccess,
    create,
    closeById,
    switchTerminal,
    listTerminals,
  } = useTerminal(projectSlug);

  const fontSize = useTerminalStore((s) => s.fontSize);
  const increaseFontSize = useTerminalStore((s) => s.increaseFontSize);
  const decreaseFontSize = useTerminalStore((s) => s.decreaseFontSize);
  const resetFontSize = useTerminalStore((s) => s.resetFontSize);
  const clearTerminalsForProjectChange = useTerminalStore(
    (s) => s.clearTerminalsForProjectChange
  );
  const setActiveTerminalId = useTerminalStore((s) => s.setActiveTerminalId);

  const tabsRef = useRef<HTMLDivElement>(null);

  // The new shell starts at the size of the screen that will show it (RU-12.2 v2
  // verify20 #39) — measured on the terminal area the emulator will fill.
  const terminalAreaRef = useRef<HTMLDivElement>(null);
  const handleCreate = useCallback(() => {
    const area = terminalAreaRef.current;
    create(area ? measureTerminalSize(area, fontSize) : undefined);
  }, [create, fontSize]);

  // Project change detection + restore existing server sessions
  useEffect(() => {
    clearTerminalsForProjectChange(projectSlug);
    listTerminals();
  }, [projectSlug, clearTerminalsForProjectChange, listTerminals]);

  // Auto-select first terminal when active one is removed
  useEffect(() => {
    if (terminals.size > 0 && !activeTerminalId) {
      const firstId = terminals.keys().next().value;
      if (firstId) {
        setActiveTerminalId(firstId);
      }
    }
  }, [terminals.size, activeTerminalId, setActiveTerminalId]);

  // Tabs keep their own width and the row scrolls sideways when they overflow
  // (RU-12.2 v2 #43), so bring the active tab into view whenever it changes.
  useEffect(() => {
    tabsRef.current
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTerminalId]);

  // Build terminal entries array for tab bar (needed by useCallback hooks below)
  const terminalEntries = Array.from(terminals.entries());

  // Shell name counter for display (e.g., "bash 1", "bash 2")
  const getTerminalLabel = useCallback(
    (terminalId: string, shellPath: string) => {
      const name = getShellName(shellPath);
      const sameShellTerminals = terminalEntries.filter(
        ([, s]) => getShellName(s.shell) === name
      );
      if (sameShellTerminals.length <= 1) return name;
      const index = sameShellTerminals.findIndex(([id]) => id === terminalId);
      return `${name} ${index + 1}`;
    },
    [terminalEntries]
  );

  // Keyboard navigation for tab bar
  const handleTabKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const ids = terminalEntries.map(([id]) => id);
      const currentIndex = activeTerminalId ? ids.indexOf(activeTerminalId) : -1;

      switch (e.key) {
        case 'ArrowLeft': {
          e.preventDefault();
          const prevIndex = currentIndex > 0 ? currentIndex - 1 : ids.length - 1;
          switchTerminal(ids[prevIndex]);
          break;
        }
        case 'ArrowRight': {
          e.preventDefault();
          const nextIndex = currentIndex < ids.length - 1 ? currentIndex + 1 : 0;
          switchTerminal(ids[nextIndex]);
          break;
        }
        case 'Delete': {
          e.preventDefault();
          if (activeTerminalId) {
            closeById(activeTerminalId);
          }
          break;
        }
      }
    },
    [terminalEntries, activeTerminalId, switchTerminal, closeById]
  );

  // Story 17.5: Show warning when terminal access is denied
  if (terminalAccess && !terminalAccess.allowed) {
    const message = !terminalAccess.enabled
      ? t('terminal.disabledMessage')
      : t('terminal.securityMessage');
    const description = !terminalAccess.enabled
      ? t('terminal.disabledDescription')
      : t('terminal.securityDescription');

    return (
      <div className="flex flex-col items-center justify-center h-full p-8 text-center" role="alert">
        <div className="p-4 bg-amber-100 dark:bg-amber-900/30 rounded-2xl mb-4">
          <ShieldAlert className="w-10 h-10 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        </div>
        <p className="text-base font-medium text-gray-900 dark:text-white mb-2">{message}</p>
        <p className="text-sm text-gray-500 dark:text-gray-300 max-w-sm">{description}</p>
      </div>
    );
  }

  const activeSession = activeTerminalId ? terminals.get(activeTerminalId) ?? null : null;

  // Status badge renderer
  const renderStatusBadge = () => {
    if (!activeSession) return null;

    switch (activeSession.status) {
      case 'connected':
        return (
          <span className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-300">
            <span className="w-2 h-2 rounded-full bg-green-500" />
            {t('terminal.connected')}
          </span>
        );
      case 'disconnected':
        return (
          <span className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-300">
            <span className="w-2 h-2 rounded-full bg-red-500" />
            {t('terminal.disconnectedBadge')}
          </span>
        );
      case 'exited':
        return (
          <span className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-300">
            <span className="w-2 h-2 rounded-full bg-gray-400" />
            {t('terminal.exitedBadge', { exitCode: activeSession.exitCode ?? '?' })}
          </span>
        );
      default:
        return null;
    }
  };

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2 border-b border-gray-300 dark:border-surface-line flex-shrink-0">
        <div className="flex items-center gap-3">
          {/* Shell info */}
          {activeSession && (
            <span className="text-sm font-medium text-gray-700 dark:text-gray-200">
              {getShellName(activeSession.shell)}
            </span>
          )}
          {/* Status badge */}
          {renderStatusBadge()}
        </div>

        <div className="flex items-center gap-1">
          {/* Font size controls */}
          <div className="flex items-center gap-0.5 mr-2">
            <button
              onClick={decreaseFontSize}
              className="p-1 text-gray-500 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle rounded transition-colors"
              aria-label={t('terminal.fontDecrease')}
              title={t('terminal.fontDecreaseTooltip')}
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={resetFontSize}
              className="px-1 py-0.5 text-xs tabular-nums text-gray-500 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle rounded transition-colors min-w-[2rem] text-center"
              aria-label={t('terminal.fontReset')}
              title={t('terminal.fontResetTooltip')}
            >
              {fontSize}
            </button>
            <button
              onClick={increaseFontSize}
              className="p-1 text-gray-500 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle rounded transition-colors"
              aria-label={t('terminal.fontIncrease')}
              title={t('terminal.fontIncreaseTooltip')}
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* New terminal button */}
          <button
            onClick={handleCreate}
            disabled={terminals.size >= MAX_TERMINALS}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
              terminals.size >= MAX_TERMINALS
                ? 'opacity-50 cursor-not-allowed text-gray-500 dark:text-gray-400'
                : 'text-gray-600 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle'
            }`}
          >
            <Plus className="w-3.5 h-3.5" />
            {t('terminal.newTerminal')}
          </button>
        </div>
      </div>

      {/* Terminal session tabs. Tabs do not shrink and labels do not wrap, so a row
          wider than the screen scrolls sideways instead of folding "bash 1" onto two
          lines (RU-12.2 v2 #43 — same rule as the project tab row). */}
      {terminals.size > 0 && (
        <div
          ref={tabsRef}
          role="tablist"
          className="flex items-center gap-1 px-2 py-1 border-b border-gray-300 dark:border-surface-line flex-shrink-0 overflow-x-auto"
          onKeyDown={handleTabKeyDown}
        >
          {terminalEntries.map(([id, session]) => {
            const isActive = id === activeTerminalId;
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
                className={`flex flex-shrink-0 items-center gap-1.5 px-2.5 py-1 text-xs rounded cursor-pointer transition-colors ${
                  isActive
                    ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 border-b-2 border-blue-500'
                    : 'text-gray-500 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle'
                }`}
              >
                <Terminal className="w-3 h-3" />
                <span className="whitespace-nowrap">{getTerminalLabel(id, session.shell)}</span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    closeById(id);
                  }}
                  className="ml-1 p-0.5 rounded hover:bg-gray-200 dark:hover:bg-surface-hover"
                  aria-label={t('terminal.closeTabAria', { name: getTerminalLabel(id, session.shell) })}
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Terminal emulator area */}
      <div ref={terminalAreaRef} className="flex-1 min-h-0">
        {activeTerminalId ? (
          <TerminalEmulator terminalId={activeTerminalId} />
        ) : (
          <div className="flex flex-col items-center justify-center h-full p-8 text-center">
            <EmptyStateIcon icon={Terminal} className="mb-4" />
            <p className="text-sm font-medium text-gray-700 dark:text-gray-200 mb-1">
              {t('terminal.emptyMessage')}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-300 mb-4">
              {t('terminal.emptyHelpText')}
            </p>
            <button
              onClick={handleCreate}
              className="flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600 rounded-lg transition-colors"
            >
              <Plus className="w-4 h-4" />
              {t('terminal.newTerminal')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
