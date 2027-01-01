/**
 * PanelTabSwitcher - Tab switcher for quick panel header
 * Displays icon tabs for each panel type with keyboard navigation.
 * [Source: Story 19.2 - Task 2]
 * Story 63.5: the tabs come from the panel (panelTypes — Hami's while the assistant is on).
 * Story 66.5: Hami's tab carries the floating Hami button's notifications badge and Hami's
 * unread-replies dot — it reads the summary itself, so only while it is drawn.
 */

import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { QuickPanelType } from '../../stores/panelStore';
import { useDashboardStore } from '../../stores/dashboardStore';
import { useRepresentativeName } from '../../hooks/useRepresentativeName';
import { useRepresentativeSummary } from '../../hooks/useRepresentativeSummary';
import { PANEL_CONFIG } from './QuickPanel';

interface PanelTabSwitcherProps {
  /** The tabs shown, in order (QuickPanel's panelTypes). */
  types: QuickPanelType[];
  activePanel: QuickPanelType;
  onSwitchPanel: (type: QuickPanelType) => void;
  terminalAccessible?: boolean;
  /** Git changed file count for badge on git tab */
  gitChangedCount?: number;
}

/** The count badge at the icon's top-right — the Git tab's, and Hami's in the same shape. */
const COUNT_BADGE_CLASS = 'absolute -top-2 -right-2 bg-red-500 text-white text-xs rounded-full min-w-[18px] h-[18px] flex items-center justify-center leading-none px-1';

export function PanelTabSwitcher({
  types,
  activePanel,
  onSwitchPanel,
  terminalAccessible = true,
  gitChangedCount,
}: PanelTabSwitcherProps) {
  const { t } = useTranslation('common');
  const name = useRepresentativeName();
  const handleKeyDown = (e: React.KeyboardEvent) => {
    const enabledTypes = types.filter(
      pt => !(pt === 'terminal' && !terminalAccessible)
    );
    const currentIndex = enabledTypes.indexOf(activePanel);
    let nextIndex: number | null = null;

    switch (e.key) {
      case 'ArrowRight':
        nextIndex = (currentIndex + 1) % enabledTypes.length;
        break;
      case 'ArrowLeft':
        nextIndex = (currentIndex - 1 + enabledTypes.length) % enabledTypes.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = enabledTypes.length - 1;
        break;
      default:
        return;
    }

    e.preventDefault();
    const nextType = enabledTypes[nextIndex];
    onSwitchPanel(nextType);
    const target = (e.currentTarget as HTMLElement)
      .querySelector<HTMLElement>(`[data-testid="panel-tab-${nextType}"]`);
    target?.focus();
  };

  return (
    <div className="flex items-center gap-1" role="tablist" aria-label={t('panel.tabList')} onKeyDown={handleKeyDown}>
      {types.map(type => {
        const tab = {
          type,
          title: t(PANEL_CONFIG[type].titleKey, { name }),
          isActive: activePanel === type,
          isDisabled: type === 'terminal' && !terminalAccessible,
          onSelect: () => onSwitchPanel(type),
        };
        if (type === 'hami') return <HamiTab key={type} {...tab} />;
        return (
          <PanelTab key={type} {...tab} label={tab.title}>
            {type === 'git' && !!gitChangedCount && gitChangedCount > 0 && (
              <span className={COUNT_BADGE_CLASS}>
                {gitChangedCount}
              </span>
            )}
          </PanelTab>
        );
      })}
    </div>
  );
}

interface PanelTabProps {
  type: QuickPanelType;
  /** The tab's name — its tooltip. */
  title: string;
  /** The accessible name: the name, and what the tab's marks say. */
  label: string;
  isActive: boolean;
  isDisabled: boolean;
  onSelect: () => void;
  /** Marks drawn over the icon's corners (a badge, a dot) — absolute, the tab's box stays. */
  children?: ReactNode;
}

function PanelTab({ type, title, label, isActive, isDisabled, onSelect, children }: PanelTabProps) {
  const { t } = useTranslation('common');
  const IconComponent = PANEL_CONFIG[type].icon;
  return (
    <button
      role="tab"
      aria-selected={isActive}
      aria-label={label}
      aria-disabled={isDisabled}
      tabIndex={isActive ? 0 : -1}
      onClick={() => !isDisabled && onSelect()}
      disabled={isDisabled}
      className={`p-2 rounded-lg transition-colors
        ${isActive
          ? 'bg-blue-500/20 dark:bg-blue-900/30 text-blue-300 dark:text-blue-400'
          : 'text-white/70 dark:text-gray-300 hover:bg-white/10 dark:hover:bg-gray-700 hover:text-white dark:hover:text-gray-300'}
        ${isDisabled ? 'opacity-50 cursor-not-allowed hover:bg-transparent dark:hover:bg-transparent' : ''}
      `}
      title={isDisabled ? `${title} ${t('panel.disabledSuffix')}` : title}
      data-testid={`panel-tab-${type}`}
    >
      <div className="relative">
        <IconComponent className="w-5 h-5" aria-hidden="true" />
        {children}
      </div>
    </button>
  );
}

/**
 * Story 66.5: Hami's tab — the floating Hami button's badge (decisions + unread, from the same
 * summary) in the Git tab's place and shape, and Hami's unread-replies dot at the icon's
 * bottom-right in the button's color. The tab holds the summary and joins the room its live
 * values come on while it is drawn — with the assistant off there is no tab, and no read.
 */
function HamiTab(props: Omit<PanelTabProps, 'label' | 'children'>) {
  const { t } = useTranslation('common');
  const name = useRepresentativeName();
  const summary = useRepresentativeSummary();

  // The summary's live updates arrive on the dashboard room.
  useEffect(() => {
    const { subscribe, unsubscribe } = useDashboardStore.getState();
    subscribe();
    return unsubscribe;
  }, []);

  const total = (summary?.decisions ?? 0) + (summary?.unread ?? 0);
  // Hami's own share of the unread — absent from older servers.
  const replies = summary?.hamiReplies ?? 0;
  const label = [
    props.title,
    total > 0 ? t('hami.fab.counts', { count: total }) : '',
    replies > 0 ? t('hami.repliesBadge', { name, count: replies }) : '',
  ].filter(Boolean).join(' · ');

  return (
    <PanelTab {...props} label={label}>
      {total > 0 && (
        <span className={COUNT_BADGE_CLASS} data-testid="panel-tab-hami-badge" aria-hidden="true">
          {total > 99 ? '99+' : total}
        </span>
      )}
      {/* Anchored from the icon's top — its 20px box — so the line box under the glyph does not move it. */}
      {replies > 0 && (
        <span
          className="absolute top-3 -right-1 w-3 h-3 rounded-full bg-blue-500 dark:bg-blue-400 border-2 border-surface-header dark:border-surface-chrome"
          data-testid="panel-tab-hami-replies"
          aria-hidden="true"
        />
      )}
    </PanelTab>
  );
}
