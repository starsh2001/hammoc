/**
 * SettingsPage Component
 * Full-page settings with sidebar nav (desktop) and accordion (mobile)
 * [Source: Story 10.1 - Task 2]
 *
 * Grouped nav: "Global" and "Account" are collapsible parents whose submenu
 * holds a Claude and a Codex subpage each. Global keeps its own page (the
 * engine-neutral settings); Account is a pure expander — clicking it lands on
 * the Claude subpage (and bare /settings/account redirects there). Accessories (ISSUE-193)
 * is another pure expander, with a G2 subpage.
 */

import { useState, useRef, useEffect } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Settings, Bell, Send, Wrench, HelpCircle, Info, UserCog, User, Archive, Clock, ListOrdered, Glasses, ChevronDown, type LucideIcon } from 'lucide-react';
import { LayoutToggleButton } from '../components/LayoutToggleButton';
import { SettingsSection } from '../components/SettingsSection';
import { useIsMobile } from '../hooks/useIsMobile';
import { GlobalSettingsSection } from '../components/settings/GlobalSettingsSection';
import { ClaudeGlobalSettingsSection } from '../components/settings/ClaudeGlobalSettingsSection';
import { CodexGlobalSettingsSection } from '../components/settings/CodexGlobalSettingsSection';
import { TelegramSettingsSection } from '../components/settings/TelegramSettingsSection';
import { WebPushSettingsSection } from '../components/settings/WebPushSettingsSection';
import { HelpSection } from '../components/settings/HelpSection';
import { AboutSection } from '../components/settings/AboutSection';
import { AdvancedSettingsSection } from '../components/settings/AdvancedSettingsSection';
import { BackupSettingsSection } from '../components/settings/BackupSettingsSection';
import { ScheduleSettingsSection } from '../components/settings/ScheduleSettingsSection';
import { RunnerSettingsSection } from '../components/settings/RunnerSettingsSection';
import { AccountSettingsSection } from '../components/settings/AccountSettingsSection';
import { CodexAccountSection } from '../components/settings/CodexAccountSection';
import { UserSettingsSection } from '../components/settings/UserSettingsSection';
import { G2AccessorySection } from '../components/settings/G2AccessorySection';

/** Sections that render content. Group children use `<group>-<engine>` ids;
 *  their URL form swaps the first hyphen for a slash (global-claude ⇄ global/claude). */
type SectionId =
  | 'global'
  | 'global-claude'
  | 'global-codex'
  | 'notifications'
  | 'account-claude'
  | 'account-codex'
  | 'user'
  | 'backup'
  | 'schedules'
  | 'runner'
  | 'accessories-g2'
  | 'advanced'
  | 'help'
  | 'about';

interface ChildDef {
  id: SectionId;
  titleKey: string;
}

interface SectionDef {
  id: string;
  titleKey: string;
  icon: LucideIcon;
  /** Present on collapsible parents. */
  children?: readonly ChildDef[];
  /** Parents only: whether the parent itself is a content page (Global) or a
   *  pure expander whose click lands on the first child (Account). */
  hasContent?: boolean;
}

const sectionDefs: readonly SectionDef[] = [
  {
    id: 'global',
    titleKey: 'tabs.global',
    icon: Settings,
    hasContent: true,
    children: [
      { id: 'global-claude', titleKey: 'tabs.globalClaude' },
      { id: 'global-codex', titleKey: 'tabs.globalCodex' },
    ],
  },
  { id: 'notifications', titleKey: 'tabs.notifications', icon: Bell },
  {
    id: 'account',
    titleKey: 'tabs.account',
    icon: UserCog,
    hasContent: false,
    children: [
      { id: 'account-claude', titleKey: 'tabs.accountClaude' },
      { id: 'account-codex', titleKey: 'tabs.accountCodex' },
    ],
  },
  { id: 'user', titleKey: 'tabs.user', icon: User },
  { id: 'backup', titleKey: 'tabs.backup', icon: Archive },
  // Story 50.4: the prompt-schedule ledger is machine-scoped (~/.hammoc) and its
  // entries cross projects, so its panel lives in GLOBAL settings (the backup precedent).
  { id: 'schedules', titleKey: 'tabs.schedules', icon: Clock },
  // Script-runner behavior trade-offs (2026-10-09) — global: a run's choices
  // are the user's, whichever project it runs in.
  { id: 'runner', titleKey: 'tabs.runner', icon: ListOrdered },
  // ISSUE-193: hardware that drives this Hammoc — a pure expander, one page per accessory.
  {
    id: 'accessories',
    titleKey: 'tabs.accessories',
    icon: Glasses,
    hasContent: false,
    children: [{ id: 'accessories-g2', titleKey: 'tabs.accessoriesG2' }],
  },
  { id: 'advanced', titleKey: 'tabs.advanced', icon: Wrench },
  { id: 'help', titleKey: 'tabs.help', icon: HelpCircle },
  { id: 'about', titleKey: 'tabs.about', icon: Info },
];

const contentIds: readonly string[] = sectionDefs.flatMap((s) => [
  ...(s.children && !s.hasContent ? [] : [s.id]),
  ...(s.children ?? []).map((c) => c.id),
]);

/** 'global-claude' → 'global/claude'; ids without a group prefix pass through. */
const sectionPathOf = (id: SectionId): string => id.replace('-', '/');

const groupOf = (id: string): string | undefined =>
  sectionDefs.find((s) => s.children && (s.id === id || s.children.some((c) => c.id === id)))?.id;

const titleKeyOf = (id: SectionId): string => {
  for (const s of sectionDefs) {
    if (s.id === id) return s.titleKey;
    const child = s.children?.find((c) => c.id === id);
    if (child) return child.titleKey;
  }
  return 'tabs.global';
};

export function SettingsPage() {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();
  // One layout renders at a time. CSS-only hiding kept BOTH React trees
  // mounted, so the entry section's effects (account refresh, usage fetch,
  // login flow listeners) ran twice and duplicated DOM ids made a mobile
  // label click toggle the HIDDEN desktop checkbox instead of the visible one.
  // This hook is the ONLY layout gate — the containers below must not hide
  // themselves with CSS breakpoints again: `md` (>= 48rem) and this query
  // (max-width: 767px) disagree at fractional widths (zoom/DPR, e.g. 767.5px),
  // where the mounted desktop tree would also be CSS-hidden and the page goes
  // blank; `hidden md:*` is also the extension-injected `.hidden` trap (e9fafe82).
  const isMobile = useIsMobile();
  const { tab, sub } = useParams<{ tab?: string; sub?: string }>();
  const requested = sub ? `${tab}-${sub}` : tab;
  // A pure-expander group (Account, Accessories) has no page of its own — its first child stands in.
  const expanderLanding = sectionDefs.find((s) => s.id === tab && s.children && !s.hasContent)?.children?.[0]?.id;
  const activeSection: SectionId =
    requested && contentIds.includes(requested)
      ? (requested as SectionId)
      : expanderLanding ?? 'global';

  // Bare /settings/account (or /settings/accessories) — land on its first child.
  useEffect(() => {
    if (expanderLanding && !sub) {
      navigate(`/settings/${sectionPathOf(expanderLanding)}`, { replace: true });
    }
  }, [expanderLanding, sub, navigate]);

  // One-shot re-login request from the session-expiry banner. The Claude account section
  // latches it on mount; clearing it here keeps a reload or a Back visit from starting
  // another login.
  const location = useLocation();
  const reloginRequested = (location.state as { relogin?: unknown } | null)?.relogin === true;
  useEffect(() => {
    if (reloginRequested) {
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [reloginRequested, location.pathname, navigate]);

  // Collapsible submenu state (desktop sidebar + mobile accordion share it).
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => {
    const group = groupOf(activeSection);
    return new Set(group ? [group] : []);
  });

  // Deep links / redirects into a child keep its group expanded.
  useEffect(() => {
    const group = groupOf(activeSection);
    if (group) {
      setOpenGroups((prev) => (prev.has(group) ? prev : new Set(prev).add(group)));
    }
  }, [activeSection]);

  const openGroup = (id: string) =>
    setOpenGroups((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
  const closeGroup = (id: string) =>
    setOpenGroups((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });

  // Mobile accordion state
  const [expandedSection, setExpandedSection] = useState<SectionId | null>(activeSection);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  // A route change inside the settings page (an in-section link such as
  // "connect account") moves the accordion to its target; mobile taps only
  // expand and never change the route, so they are unaffected.
  const lastRoutedSectionRef = useRef(activeSection);
  useEffect(() => {
    if (lastRoutedSectionRef.current === activeSection) return;
    lastRoutedSectionRef.current = activeSection;
    setExpandedSection(activeSection);
    pendingScrollRef.current = activeSection;
  }, [activeSection]);

  // "The area the reader is looking at" is one fact with two sources: desktop reads the
  // route, the mobile accordion its expanded section — and accordion taps never touch the
  // route. So on a mobile → desktop swap (turning a phone, widening the window) carry the
  // expanded section over: desktop draws it in the very render that swaps the layout (an
  // account section's login in flight re-attaches instead of reading as "left"), and the
  // route follows by a history-less replace. `from` pins the carry to the route it was taken
  // on — once the route moves (our replace landing, or any later navigation) the route rules
  // again. A collapsed accordion carries nothing: desktop shows the route's area as before.
  // The desktop → mobile swap carries the other way: the accordion's own state (expanded
  // section, open groups) can drift from the desktop body while on desktop — collapsed on
  // mobile before widening, or the sidebar group header folded on desktop — so the swap
  // render expands the area desktop was drawing and opens its group, and the mobile layout
  // mounts it in the same commit.
  const [layoutSeen, setLayoutSeen] = useState(isMobile);
  const [carried, setCarried] = useState<{ section: SectionId; from: SectionId } | null>(null);
  const desktopSection: SectionId =
    carried && carried.from === activeSection ? carried.section : activeSection;
  if (layoutSeen !== isMobile) {
    setLayoutSeen(isMobile);
    if (isMobile) {
      setCarried(null);
      if (expandedSection !== desktopSection) setExpandedSection(desktopSection);
      const group = groupOf(desktopSection);
      if (group && !openGroups.has(group)) setOpenGroups((prev) => new Set(prev).add(group));
    } else {
      setCarried(
        expandedSection && expandedSection !== activeSection
          ? { section: expandedSection, from: activeSection }
          : null,
      );
    }
  }
  useEffect(() => {
    if (!carried) return;
    if (carried.from === activeSection) {
      navigate(`/settings/${sectionPathOf(carried.section)}`, { replace: true });
    } else {
      setCarried(null);
    }
  }, [carried, activeSection, navigate]);

  const handleBack = () => {
    navigate(-1);
  };

  const pendingScrollRef = useRef<string | null>(null);

  const toggleSection = (id: SectionId) => {
    const isOpening = expandedSection !== id;
    setExpandedSection(prev => prev === id ? null : id);
    pendingScrollRef.current = isOpening ? id : null;
  };

  /** Desktop parent click: navigate + expand; a repeat click on the already
   *  active group header collapses the submenu. */
  const handleParentNav = (section: SectionDef) => {
    const children = section.children!;
    const isOpen = openGroups.has(section.id);
    const activeWithin = activeSection === section.id || children.some((c) => c.id === activeSection);
    const collapseToggle = section.hasContent ? isOpen && activeSection === section.id : isOpen && activeWithin;
    if (collapseToggle) {
      closeGroup(section.id);
      return;
    }
    openGroup(section.id);
    if (section.hasContent) {
      if (activeSection !== section.id) navigate(`/settings/${section.id}`);
    } else if (!activeWithin) {
      navigate(`/settings/${sectionPathOf(children[0].id)}`);
    }
  };

  /** Mobile parent tap: first tap opens the group (and the parent's own content
   *  when it has one); while open, a tap re-focuses the parent content, and a
   *  tap on the focused/contentless open header collapses the whole group. */
  const handleParentToggle = (section: SectionDef) => {
    const isOpen = openGroups.has(section.id);
    if (!isOpen) {
      openGroup(section.id);
      if (section.hasContent) setExpandedSection(section.id as SectionId);
      pendingScrollRef.current = section.id;
      return;
    }
    if (section.hasContent && expandedSection !== section.id) {
      setExpandedSection(section.id as SectionId);
      pendingScrollRef.current = section.id;
      return;
    }
    closeGroup(section.id);
    if (expandedSection && groupOf(expandedSection) === section.id) {
      setExpandedSection(null);
    }
    pendingScrollRef.current = null;
  };

  // Scroll after React has rendered the expanded content
  useEffect(() => {
    const targetId = pendingScrollRef.current;
    if (!targetId) return;
    pendingScrollRef.current = null;

    requestAnimationFrame(() => {
      const el = document.getElementById(`settings-section-${targetId}`);
      const container = scrollContainerRef.current;
      if (el && container) {
        const elRect = el.getBoundingClientRect();
        const containerRect = container.getBoundingClientRect();
        const scrollTarget = container.scrollTop + (elRect.top - containerRect.top);
        container.scrollTop = scrollTarget;
      }
    });
  }, [expandedSection, openGroups]);

  const renderSectionContent = (sectionId: SectionId) => {
    switch (sectionId) {
      case 'global':
        return <GlobalSettingsSection />;
      case 'global-claude':
        return <ClaudeGlobalSettingsSection />;
      case 'global-codex':
        return <CodexGlobalSettingsSection />;
      case 'notifications':
        return (
          <>
            <h3 className="text-sm font-semibold text-gray-900 dark:text-white mb-4 flex items-center gap-2">
              <Bell className="w-4 h-4" />
              {t('webPush.title')}
            </h3>
            <WebPushSettingsSection />
            <hr className="my-8 border-gray-300 dark:border-surface-line-strong" />
            <h3 className="text-sm font-semibold text-gray-900 dark:text-white mb-4 flex items-center gap-2">
              <Send className="w-4 h-4" />
              Telegram
            </h3>
            <TelegramSettingsSection />
          </>
        );
      case 'backup':
        return <BackupSettingsSection />;
      case 'schedules':
        return <ScheduleSettingsSection />;
      case 'runner':
        return <RunnerSettingsSection />;
      case 'accessories-g2':
        return <G2AccessorySection />;
      case 'advanced':
        return <AdvancedSettingsSection />;
      case 'account-claude':
        return <AccountSettingsSection reloginRequested={reloginRequested} />;
      case 'account-codex':
        return <CodexAccountSection />;
      case 'user':
        return <UserSettingsSection />;
      case 'help':
        return <HelpSection />;
      case 'about':
        return <AboutSection />;
    }
  };

  return (
    <div className="h-dvh flex flex-col bg-[var(--bg-page)] transition-colors duration-200">
      {/* Header */}
      <header className="flex-shrink-0 sticky top-0 z-10 bg-[var(--bg-footer)] border-b border-gray-300 dark:border-surface-line">
        <div className="content-container flex items-center px-4 py-3 min-h-14">
          <button
            onClick={handleBack}
            className="p-2 -ml-2 mr-3 hover:bg-gray-100 dark:hover:bg-surface-subtle rounded-lg
                       text-gray-700 dark:text-gray-200
                       focus:outline-none focus:ring-2 focus:ring-blue-500"
            aria-label={t('page.backAriaLabel')}
          >
            <ArrowLeft className="w-5 h-5" aria-hidden="true" />
          </button>
          <h1 className="text-lg font-semibold text-gray-900 dark:text-white flex-1">{t('page.title')}</h1>
          <LayoutToggleButton surface="light" className="hidden sm:block!" />
        </div>
      </header>

      {/* Desktop layout: sidebar + content */}
      {!isMobile && (
      <div className="content-container flex flex-1 overflow-hidden w-full">
        {/* Fixed width: sized by its labels, the menu widened when the selected
            label turned font-medium (or a group opened) and pushed the content
            sideways. Labels wrap inside it instead. */}
        <nav className="flex-shrink-0 w-72 border-r border-gray-300 dark:border-surface-line overflow-y-auto py-4 px-3">
          {sectionDefs.map(section => (
            <div key={section.id}>
              <button
                onClick={() => section.children ? handleParentNav(section) : navigate(`/settings/${section.id}`)}
                aria-expanded={section.children ? openGroups.has(section.id) : undefined}
                className={`flex items-start gap-3 w-full px-4 py-2.5 text-left text-sm rounded-lg transition-colors mb-1
                  ${activeSection === section.id
                    ? 'bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300 font-medium'
                    : 'text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle'
                  }`}
              >
                <section.icon className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
                <span className="min-w-0">{t(section.titleKey)}</span>
                {section.children && (
                  <ChevronDown
                    className={`w-4 h-4 mt-0.5 ml-auto flex-shrink-0 text-gray-400 dark:text-gray-500 transition-transform duration-200 ${
                      openGroups.has(section.id) ? '' : '-rotate-90'
                    }`}
                    aria-hidden="true"
                  />
                )}
              </button>
              {section.children && openGroups.has(section.id) && section.children.map(child => (
                <button
                  key={child.id}
                  onClick={() => navigate(`/settings/${sectionPathOf(child.id)}`)}
                  className={`flex items-start w-full pl-11 pr-4 py-2 text-left text-sm rounded-lg transition-colors mb-1
                    ${activeSection === child.id
                      ? 'bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300 font-medium'
                      : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle'
                    }`}
                >
                  <span className="min-w-0">{t(child.titleKey)}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>
        <main className="flex-1 min-w-0 overflow-y-auto p-6">
          <h2 className="text-base font-semibold text-gray-900 dark:text-white mb-4">
            {t(titleKeyOf(desktopSection))}
          </h2>
          {renderSectionContent(desktopSection)}
        </main>
      </div>
      )}

      {/* Mobile layout: accordion (group children render indented under their parent) */}
      {isMobile && (
      <div ref={scrollContainerRef} className="content-container flex-1 overflow-y-auto w-full" style={{ scrollBehavior: 'auto' }}>
        {sectionDefs.map(section => {
          if (!section.children) {
            return (
              <SettingsSection
                key={section.id}
                sectionId={section.id}
                title={t(section.titleKey)}
                icon={section.icon}
                isExpanded={expandedSection === section.id}
                onToggle={() => toggleSection(section.id as SectionId)}
              >
                {renderSectionContent(section.id as SectionId)}
              </SettingsSection>
            );
          }
          const isGroupOpen = openGroups.has(section.id);
          return (
            <div key={section.id}>
              {section.hasContent ? (
                <SettingsSection
                  sectionId={section.id}
                  title={t(section.titleKey)}
                  icon={section.icon}
                  isExpanded={expandedSection === section.id}
                  onToggle={() => handleParentToggle(section)}
                >
                  {renderSectionContent(section.id as SectionId)}
                </SettingsSection>
              ) : (
                <div className="border-b border-gray-300 dark:border-surface-line">
                  <button
                    id={`settings-section-${section.id}`}
                    type="button"
                    onClick={() => handleParentToggle(section)}
                    aria-expanded={isGroupOpen}
                    className="w-full flex items-center justify-between px-4 py-3
                               text-gray-900 dark:text-white hover:bg-gray-50 dark:hover:bg-surface-raised
                               transition-colors scroll-mt-14"
                  >
                    <div className="flex items-center gap-3">
                      <section.icon className="w-5 h-5 text-gray-500 dark:text-gray-300" aria-hidden="true" />
                      <span className="text-sm font-medium">{t(section.titleKey)}</span>
                    </div>
                    <ChevronDown
                      className={`w-4 h-4 text-gray-500 dark:text-gray-400 transition-transform duration-200 ${
                        isGroupOpen ? 'rotate-180' : ''
                      }`}
                      aria-hidden="true"
                    />
                  </button>
                </div>
              )}
              {isGroupOpen && (
                <div className="pl-4 border-b border-gray-300 dark:border-surface-line">
                  {section.children.map(child => (
                    <SettingsSection
                      key={child.id}
                      sectionId={child.id}
                      title={t(child.titleKey)}
                      icon={section.icon}
                      isExpanded={expandedSection === child.id}
                      onToggle={() => toggleSection(child.id)}
                    >
                      {renderSectionContent(child.id)}
                    </SettingsSection>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
      )}
    </div>
  );
}
