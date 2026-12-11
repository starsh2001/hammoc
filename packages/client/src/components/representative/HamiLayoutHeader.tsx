/**
 * HamiLayoutHeader — the project layout's header when the project is the
 * representative's residence (BS-45). No tab bar, no folder name or path: the
 * Hami avatar, the assistant's name and its fixed tagline, and a thin cyan line
 * where a project's tabs would be. The name opens the rename dialog.
 */

import { useCallback, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, MoreVertical, NotebookPen, Pencil, RefreshCw, Settings } from 'lucide-react';
import { BrandLogo } from '../BrandLogo';
import { LayoutToggleButton } from '../LayoutToggleButton';
import { ConnectionStatusIndicator } from '../ConnectionStatusIndicator';
import { useWebSocket } from '../../hooks/useWebSocket';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';
import { useRepresentativeName } from '../../hooks/useRepresentativeName';
import { useFileStore } from '../../stores/fileStore';
import { HamiLine } from './HamiAvatar';
import { HamiSettingsDialog } from './HamiSettingsDialog';

interface HamiLayoutHeaderProps {
  projectSlug: string;
}

export function HamiLayoutHeader({ projectSlug }: HamiLayoutHeaderProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const name = useRepresentativeName();
  const { connectionStatus, reconnectAttempt, lastError, connect } = useWebSocket();
  const [renameOpen, setRenameOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useClickOutside(menuRef, () => setMenuOpen(false));
  // role="menu" — Escape closes it through the shared overlay stack (as the project header's).
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  useOverlayEscape(menuOpen, closeMenu);

  const openNote = () => useFileStore.getState().requestFileNavigation(projectSlug, 'NOTE.md');
  const iconButton = 'p-2 rounded-lg hover:bg-white/10 dark:hover:bg-surface-subtle text-white/80 dark:text-gray-200 transition-colors';
  const menuItem = 'w-full px-4 py-2 text-left text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle flex items-center gap-2';

  return (
    <>
    <header
      data-testid="hami-header"
      className="flex-shrink-0 sticky top-0 z-10 bg-surface-header dark:bg-surface-chrome"
    >
      <div className="content-container flex items-center justify-between px-4 py-3 min-h-14">
        <div className="flex items-stretch min-w-0 flex-1">
          <button
            onClick={() => navigate('/')}
            className="self-center p-2 -ml-2 mr-2 hover:bg-white/10 dark:hover:bg-surface-subtle rounded-lg text-white/80 dark:text-gray-200"
            aria-label={t('layout.goToProjectList')}
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <BrandLogo hami />
          <div className="w-px self-stretch bg-gray-200 dark:bg-surface-subtle mx-3" />
          <button
            type="button"
            onClick={() => setRenameOpen(true)}
            className="group flex items-center gap-2.5 min-w-0 self-center rounded-lg px-1 -mx-1 py-0.5 text-left hover:bg-white/10 dark:hover:bg-surface-subtle"
            aria-label={t('hami.rename.open', { name })}
            data-testid="hami-header-name"
          >
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-base font-semibold leading-tight text-white">
                <span className="truncate">{name}</span>
                <Pencil className="w-3.5 h-3.5 shrink-0 text-white/40 dark:text-gray-500 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" aria-hidden="true" />
              </span>
              <span className="block text-xs leading-tight text-white/60 dark:text-gray-400 truncate">{t('hami.tagline')}</span>
            </span>
          </button>
        </div>

        <div className="flex items-center gap-1 ml-4">
          <ConnectionStatusIndicator
            status={connectionStatus}
            reconnectAttempt={reconnectAttempt}
            lastError={lastError}
            onReconnect={connect}
            compact
          />
          <button
            onClick={openNote}
            className={`hidden sm:block! ${iconButton}`}
            aria-label={t('hami.note', { name })}
            title={t('hami.note', { name })}
            data-testid="hami-header-note-button"
          >
            <NotebookPen className="w-5 h-5" aria-hidden="true" />
          </button>
          <LayoutToggleButton className="hidden sm:block!" />
          <button onClick={() => window.location.reload()} aria-label={t('layout.refresh')} className={`hidden sm:block! ${iconButton}`}>
            <RefreshCw className="w-5 h-5" aria-hidden="true" />
          </button>
          <button onClick={() => navigate('/settings')} aria-label={t('project.settings')} className={`hidden sm:block! ${iconButton}`}>
            <Settings className="w-5 h-5" aria-hidden="true" />
          </button>
          {/* Narrow screen: overflow menu */}
          <div className="relative sm:hidden" ref={menuRef}>
            <button
              onClick={() => setMenuOpen(!menuOpen)}
              className={iconButton}
              aria-label={t('project.menuLabel')}
              aria-expanded={menuOpen}
              aria-haspopup="menu"
            >
              <MoreVertical className="w-5 h-5" />
            </button>
            {menuOpen && (
              <div
                role="menu"
                className="absolute right-0 top-full mt-2 w-52 bg-white dark:bg-surface-raised rounded-lg shadow-lg border border-gray-300 dark:border-surface-line z-50 py-1"
              >
                <button role="menuitem" onClick={() => { openNote(); setMenuOpen(false); }} className={menuItem}>
                  <NotebookPen className="w-4 h-4" />
                  {t('hami.note', { name })}
                </button>
                <button role="menuitem" onClick={() => { setRenameOpen(true); setMenuOpen(false); }} className={menuItem}>
                  <Pencil className="w-4 h-4" />
                  {t('hami.settings.title', { name })}
                </button>
                <button role="menuitem" onClick={() => window.location.reload()} className={menuItem}>
                  <RefreshCw className="w-4 h-4" />
                  {t('layout.refresh')}
                </button>
                <div className="border-t border-gray-300 dark:border-surface-line my-1" />
                <button role="menuitem" onClick={() => { navigate('/settings'); setMenuOpen(false); }} className={menuItem}>
                  <Settings className="w-4 h-4" />
                  {t('project.settings')}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
      <HamiLine />
    </header>
    <HamiSettingsDialog isOpen={renameOpen} onClose={() => setRenameOpen(false)} projectSlug={projectSlug} />
    </>
  );
}
