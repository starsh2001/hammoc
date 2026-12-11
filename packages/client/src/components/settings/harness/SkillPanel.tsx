import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import { useClickOutside } from '../../../hooks/useClickOutside';
import { toast } from 'sonner';
import {
  HAMMOC_PLUGIN_KEY,
  type HarnessSkillCard,
  type HarnessSkillCopyRequest,
  type HarnessSkillMalformedEntry,
  type HarnessSkillSource,
  type HarnessSkillSourceScope,
  type LintIssue,
} from '@hammoc/shared';
import { useHarnessSkillStore } from '../../../stores/harnessSkillStore';
import { useHarnessSubscription } from '../../../hooks/useHarnessSubscription';
import { ApiError } from '../../../services/api/client';
import { deleteSkill } from '../../../services/api/harnessSkillsApi';
import { useFileStore } from '../../../stores/fileStore';
import { navigateToFixSession, LINT_RULE_SNIPPET } from '../../../utils/harnessFixNavigation';
import { SkillEditor } from './SkillEditor';
import { SkillCopyConflictDialog } from './SkillCopyConflictDialog';
import { CardShareBadge } from './CardShareBadge';
import { LintMarker } from './LintMarker';
import { LintIssueList } from './LintIssueList';
import { useCardLintIssues, useDomainLintIssues } from '../../../hooks/useCardLintIssues';

function SkillLintMarker({
  name,
  onActivate,
}: {
  name: string;
  onActivate: (issue: LintIssue) => void;
}) {
  const issues = useCardLintIssues('skill', name);
  return <LintMarker issues={issues} onActivate={onActivate} />;
}

interface Props {
  projectSlug: string;
  onOpenLintPreferences?: () => void;
}

interface CopyMenuAction {
  key: 'toUser' | 'toProject' | 'overrideToProject' | 'overrideToUser';
  request: Omit<HarnessSkillCopyRequest, 'onConflict' | 'targetName'>;
}

/** A malformed skill's name: its folder leaf (server-side `malformedCardName`). */
function malformedLeaf(absoluteRoot: string): string {
  const segs = absoluteRoot.split(/[\\/]/);
  return segs[segs.length - 1] || absoluteRoot;
}

/** Story 40.6: is this source the Hammoc-shipped plugin bundle? */
function isBundledSource(src: HarnessSkillSource): boolean {
  return src.scope === 'plugin' && src.pluginKey === HAMMOC_PLUGIN_KEY;
}

export function buildCopyActions(card: HarnessSkillCard, projectSlug: string): CopyMenuAction[] {
  const actions: CopyMenuAction[] = [];
  const active = card.sources.find((s) => s.scope === card.activeScope);
  if (!active) return actions;
  if (active.scope === 'project') {
    actions.push({
      key: 'toUser',
      request: {
        sourceScope: 'project',
        sourceProjectSlug: projectSlug,
        sourceName: card.name,
        targetScope: 'user',
      },
    });
  } else if (active.scope === 'user') {
    actions.push({
      key: 'toProject',
      request: {
        sourceScope: 'user',
        sourceName: card.name,
        targetScope: 'project',
        targetProjectSlug: projectSlug,
      },
    });
  } else {
    actions.push({
      key: 'overrideToProject',
      request: {
        sourceScope: 'plugin',
        // The project whose loaded install the list showed this from — the copy reads that install,
        // not the user one (RU-10.1.2 v2 verify20).
        sourceProjectSlug: active.projectSlug ?? projectSlug,
        sourcePluginKey: active.pluginKey,
        sourceName: card.name,
        targetScope: 'project',
        targetProjectSlug: projectSlug,
      },
    });
    actions.push({
      key: 'overrideToUser',
      request: {
        sourceScope: 'plugin',
        // The project whose loaded install the list showed this from — the copy reads that install,
        // not the user one (RU-10.1.2 v2 verify20).
        sourceProjectSlug: active.projectSlug ?? projectSlug,
        sourcePluginKey: active.pluginKey,
        sourceName: card.name,
        targetScope: 'user',
      },
    });
  }
  return actions;
}

export function SkillPanel({ projectSlug, onOpenLintPreferences }: Props) {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();

  const cards = useHarnessSkillStore((s) => s.cards);
  const malformed = useHarnessSkillStore((s) => s.malformed);
  const bundledDisabled = useHarnessSkillStore((s) => s.bundledDisabled);
  const isLoading = useHarnessSkillStore((s) => s.isLoading);
  const loaded = useHarnessSkillStore((s) => s.loaded);
  const error = useHarnessSkillStore((s) => s.error);
  const load = useHarnessSkillStore((s) => s.load);
  const copy = useHarnessSkillStore((s) => s.copy);
  const toggleBundled = useHarnessSkillStore((s) => s.toggleBundled);
  const handleExternalChange = useHarnessSkillStore((s) => s.handleExternalChange);

  const lintIssues = useDomainLintIssues('skill');

  const [openCard, setOpenCard] = useState<HarnessSkillCard | null>(null);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  // The copy menu closes like the app's other menus: Escape (the shared overlay stack)
  // and a press outside the open card's ⋮ wrapper (which holds the button, so pressing
  // the same ⋮ again stays a toggle).
  const menuWrapRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => setOpenMenu(null), []);
  useOverlayEscape(openMenu !== null, closeMenu);
  useClickOutside(menuWrapRef, closeMenu);
  const [conflictAction, setConflictAction] = useState<CopyMenuAction | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [pendingFixIssue, setPendingFixIssue] = useState<LintIssue | null>(null);

  // Malformed skills never produce a card — their lint cardName is the skill
  // directory leaf (server-side `malformedCardName`).
  const findMalformedRoot = (cardName: string): string | undefined =>
    malformed.find((m) => malformedLeaf(m.absoluteRoot) === cardName)?.absoluteRoot;

  const handleActivateLintIssue = (issue: LintIssue) => {
    const target = cards.find((c) => c.name === issue.cardName);
    if (target) {
      setOpenCard(target);
      return;
    }
    // No card to open — show the raw SKILL.md in the global editor overlay
    // (same behavior as the malformed banner's go-to action).
    const root = findMalformedRoot(issue.cardName);
    if (root) {
      useFileStore.getState().openFileInEditor(projectSlug, `${root}/SKILL.md`);
    }
  };

  const resolveSkillFilePath = useCallback(
    (cardName: string, scope: 'project' | 'user' | 'local' | 'plugin') => {
      const card = cards.find((c) => c.name === cardName);
      const source = card?.sources.find((s) => s.scope === scope);
      return source ? `${source.absoluteRoot}/SKILL.md` : undefined;
    },
    [cards],
  );

  const launchFixSession = useCallback(
    (snippetName: string, filePath: string, errorDetail: string, currentValue?: string) => {
      const args = [filePath, errorDetail];
      if (currentValue) args.push(currentValue);
      navigateToFixSession(navigate, projectSlug, snippetName, args);
    },
    [navigate, projectSlug],
  );

  // The conflict dialog asks about a same-name skill at the target, so it opens only when
  // the server finds one: the first try skips on conflict, and only a skipped answer — or
  // a refusal to copy a skill folder onto itself, which needs a new name — opens it
  // (Story 28.2 AC4, RU-11.1.1 v2 #23). A copy that happened says so (#21).
  const runCopy = useCallback(async (
    action: CopyMenuAction,
    onConflict: 'overwrite' | 'skip' | 'rename',
    targetName: string,
    fixIssue: LintIssue | null,
    probe = false,
  ) => {
    setCopyError(null);
    try {
      const res = await copy({ ...action.request, targetName, onConflict } as HarnessSkillCopyRequest);
      if (probe && res.skipped) {
        setConflictAction(action);
        setPendingFixIssue(fixIssue);
        return;
      }
      setConflictAction(null);
      setPendingFixIssue(null);
      if (res.skipped) return;
      toast.success(t('harness.skill.copy.conflict.success', {
        name: res.finalName,
        targetScope: t(`harness.skill.scopeBadge.${action.request.targetScope}`),
      }));

      if (fixIssue) {
        await load(projectSlug);
        const refreshedCards = useHarnessSkillStore.getState().cards;
        const newCard = refreshedCards.find((c) => c.name === res.finalName);
        const newSource = newCard?.sources.find((s) => s.scope === 'project');
        if (newSource) {
          const snippetName = LINT_RULE_SNIPPET[fixIssue.ruleId];
          const errorDetail = fixIssue.messageI18nVars
            ? Object.values(fixIssue.messageI18nVars).join(' ')
            : fixIssue.ruleId;
          launchFixSession(snippetName, `${newSource.absoluteRoot}/SKILL.md`, errorDetail);
        }
      }
    } catch (err) {
      const message = err instanceof ApiError && err.code === 'HARNESS_WRITE_ERROR'
        && (err.details as { cause?: string } | undefined)?.cause === 'cross-device'
        ? t('harness.skill.copy.error.crossDevice')
        : err instanceof ApiError && err.code === 'HARNESS_SKILL_NAME_CONFLICT'
          // Skip and overwrite meet a name conflict only when the target is the source
          // folder itself; rename meets it for a name already in use (RU-11.1.1 v2 verify10 new-D)
          // — the dialog's own input check already passed, so say the name is taken (verify16 new-C).
          ? t(onConflict === 'rename'
            ? 'harness.skill.copy.conflict.nameInUse'
            : 'harness.skill.copy.conflict.sameFolder')
          : (err as Error).message;
      if (probe && !(err instanceof ApiError && err.code === 'HARNESS_SKILL_NAME_CONFLICT')) {
        // No dialog is open for a failed first try — say it where the user is.
        toast.error(message);
        return;
      }
      setConflictAction(action);
      setPendingFixIssue(fixIssue);
      setCopyError(message);
    }
  }, [copy, launchFixSession, load, projectSlug, t]);

  const handleFixLintIssue = useCallback(
    (issue: LintIssue) => {
      if (issue.cardScope === 'plugin') {
        const card = cards.find((c) => c.name === issue.cardName);
        const pluginSource = card?.sources.find((s) => s.scope === 'plugin');
        if (pluginSource) {
          // The issue rides with this copy — and with the conflict dialog only if one
          // opens — so it never waits for an unrelated later copy (RU-11.1.1 v2 #20).
          void runCopy({
            key: 'overrideToProject',
            request: {
              sourceScope: 'plugin',
              // The install the list showed this skill from (RU-10.1.2 v2 verify20).
              sourceProjectSlug: pluginSource.projectSlug ?? projectSlug,
              sourcePluginKey: pluginSource.pluginKey,
              sourceName: card!.name,
              targetScope: 'project',
              targetProjectSlug: projectSlug,
            },
          }, 'skip', card!.name, issue, true);
        }
        return;
      }
      const filePath = resolveSkillFilePath(issue.cardName, issue.cardScope);
      if (!filePath) {
        // Malformed skill — no card source to resolve; fall back to the
        // malformed entry (same fix path as the malformed banner's action).
        const root = findMalformedRoot(issue.cardName);
        if (root) {
          const errorDetail = issue.messageI18nVars
            ? Object.values(issue.messageI18nVars).join(' ')
            : issue.ruleId;
          launchFixSession('fix-malformed-skill', `${root}/SKILL.md`, errorDetail);
        }
        return;
      }
      const snippetName = LINT_RULE_SNIPPET[issue.ruleId];
      const errorDetail = issue.messageI18nVars
        ? Object.values(issue.messageI18nVars).join(' ')
        : issue.ruleId;
      launchFixSession(snippetName, filePath, errorDetail);
    },
    [cards, malformed, projectSlug, resolveSkillFilePath, launchFixSession, runCopy],
  );

  const handleFixMalformed = useCallback(
    (absoluteRoot: string, reason: string) => {
      launchFixSession('fix-malformed-skill', `${absoluteRoot}/SKILL.md`, reason);
    },
    [launchFixSession],
  );

  const handleGoToMalformed = useCallback(
    (absoluteRoot: string) => {
      useFileStore.getState().openFileInEditor(projectSlug, `${absoluteRoot}/SKILL.md`);
    },
    [projectSlug],
  );

  // A malformed skill has no card (and so no editor) — its row is where it is removed.
  // Project / global only: plugin skills are read-only.
  const handleDeleteMalformed = useCallback(
    async (m: HarnessSkillMalformedEntry) => {
      if (m.scope === 'plugin') return;
      const path = m.absoluteRoot;
      if (
        !window.confirm(
          t('harness.skill.malformed.delete.confirm', {
            scope: t(`harness.skill.scopeBadge.${m.scope}`),
            path,
          }),
        )
      ) {
        return;
      }
      try {
        await deleteSkill(malformedLeaf(path), { scope: m.scope, projectSlug: m.projectSlug });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
        return;
      }
      toast.success(t('harness.skill.malformed.delete.success', { path }));
      await load(projectSlug);
    },
    [t, load, projectSlug],
  );

  useEffect(() => {
    void load(projectSlug);
  }, [load, projectSlug]);

  // A reconnect re-reads the list: a change made while the connection was down sent no event.
  useHarnessSubscription(projectSlug, handleExternalChange, () => void load(projectSlug));

  const cardKeys = useMemo(() => cards.map((c) => `${c.name}#${c.activeScope}`), [cards]);

  const isForbidden = error?.code === 'HARNESS_FORBIDDEN';

  // Story 40.6: hammoc-bundled sources label as "Bundled" instead of the
  // generic plugin badge — including the active/shadowed tooltip wording.
  const scopeLabel = useCallback(
    (scope: HarnessSkillSourceScope, sources: HarnessSkillSource[]) => {
      if (scope === 'plugin' && sources.some(isBundledSource)) {
        return t('harness.skill.scopeBadge.bundled');
      }
      return t(`harness.skill.scopeBadge.${scope}`);
    },
    [t],
  );

  const handleOpenCopyMenu = (action: CopyMenuAction) => {
    setOpenMenu(null);
    void runCopy(action, 'skip', action.request.sourceName, null, true);
  };

  const handleConflictSubmit = (resolution: {
    onConflict: 'overwrite' | 'skip' | 'rename';
    targetName: string;
  }) => {
    if (!conflictAction) return;
    // "Skip" keeps what the target has — the first try already skipped, nothing to send.
    if (resolution.onConflict === 'skip') {
      setConflictAction(null);
      setCopyError(null);
      setPendingFixIssue(null);
      return;
    }
    void runCopy(conflictAction, resolution.onConflict, resolution.targetName, pendingFixIssue);
  };

  return (
    <div className="flex flex-col gap-4">
      {isForbidden && (
        <div className="rounded-md border border-yellow-300 bg-yellow-50 dark:border-yellow-700 dark:bg-yellow-900/30 px-3 py-2 text-sm text-yellow-900 dark:text-yellow-100">
          {t('harness.plugin.readonly.forbidden')}
        </div>
      )}

      {error?.code === 'HARNESS_STALE_WRITE' && (
        <div
          data-testid="bundled-stale-banner"
          className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-sm text-amber-900 dark:text-amber-100"
        >
          {t('harness.skill.bundled.staleWrite')}
        </div>
      )}

      {isLoading && cards.length === 0 && (
        <div className="flex flex-col gap-2">
          {[0, 1, 2].map((n) => (
            <div
              key={n}
              className="h-24 animate-pulse rounded-md bg-gray-100 dark:bg-gray-800"
            />
          ))}
        </div>
      )}

      {/* A failure the panel has no banner for shows as a list error (RU-11.1.1 v2 verify33
          new-A) — before, a 500 or a lost connection left only the empty state below. */}
      {error && !isForbidden && error.code !== 'HARNESS_STALE_WRITE' && (
        <div role="alert" className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-xs text-red-900 dark:text-red-100">
          {error.message}
        </div>
      )}

      {/* "None" only for a list that was read and is empty (RU-11.1.1 v2 verify33 new-A). */}
      {loaded && !isForbidden && cards.length === 0 && (
        <div className="rounded-md border border-dashed border-gray-300 dark:border-gray-700 p-6 text-sm text-gray-600 dark:text-gray-400">
          <p className="font-medium text-gray-800 dark:text-gray-200">
            {t('harness.skill.empty.title')}
          </p>
          <p className="mt-1">{t('harness.skill.empty.description')}</p>
        </div>
      )}

      {malformed.length > 0 && (
        <div className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-sm text-amber-900 dark:text-amber-100">
          <p className="font-medium">{t('harness.skill.malformed.title')}</p>
          <ul className="mt-1 space-y-1 ml-5 list-disc">
            {malformed.map((m, idx) => (
              <li key={`${m.absoluteRoot}#${idx}`} className="text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0">
                    <code className="font-mono">{m.absoluteRoot}</code> — {m.reason}
                  </span>
                  <button
                    type="button"
                    data-testid="malformed-fix-btn"
                    onClick={() => handleFixMalformed(m.absoluteRoot, m.reason)}
                    className="px-2 py-0.5 text-xs rounded text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 font-medium"
                  >
                    {t('harness.skill.malformed.action.fix')}
                  </button>
                  <button
                    type="button"
                    data-testid="malformed-goto-btn"
                    onClick={() => handleGoToMalformed(m.absoluteRoot)}
                    className="px-2 py-0.5 text-xs rounded text-gray-600 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700"
                  >
                    {t('harness.skill.malformed.action.goToFile')}
                  </button>
                  {m.scope !== 'plugin' && (
                    <button
                      type="button"
                      data-testid="malformed-delete-btn"
                      onClick={() => void handleDeleteMalformed(m)}
                      className="px-2 py-0.5 text-xs rounded text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30"
                    >
                      {t('harness.skill.malformed.action.delete')}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {lintIssues.length > 0 && (
        <LintIssueList
          issues={lintIssues}
          onActivate={handleActivateLintIssue}
          onFix={handleFixLintIssue}
          onOpenRulePreferences={onOpenLintPreferences}
        />
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {cards.map((card, idx) => {
          const actions = buildCopyActions(card, projectSlug);
          const cardKey = cardKeys[idx];
          return (
            <div
              key={cardKey}
              className="rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-3 flex flex-col gap-2 cursor-pointer hover:border-blue-300 dark:hover:border-blue-700"
              onClick={() => setOpenCard(card)}
              role="button"
              aria-label={t('harness.skill.cardOpen', { name: card.name, defaultValue: `Open ${card.name}` })}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold text-gray-900 dark:text-gray-100 truncate">
                    {card.name}
                  </div>
                  {card.description && (
                    <div className="text-xs text-gray-500 dark:text-gray-400 line-clamp-2">
                      {card.description}
                    </div>
                  )}
                </div>
                {actions.length > 0 && (
                  <div ref={openMenu === cardKey ? menuWrapRef : undefined} className="relative" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      aria-label={t('harness.skill.copy.menuLabel', { defaultValue: 'Copy actions' })}
                      aria-expanded={openMenu === cardKey}
                      onClick={() => setOpenMenu((curr) => (curr === cardKey ? null : cardKey))}
                      className="px-2 py-1 text-gray-500 hover:text-gray-700 dark:hover:text-gray-300 rounded hover:bg-gray-100 dark:hover:bg-gray-800"
                    >
                      ⋮
                    </button>
                    {openMenu === cardKey && (
                      <ul className="absolute right-0 top-7 z-10 min-w-[14rem] rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-lg text-sm">
                        {actions.map((action) => (
                          <li key={action.key}>
                            <button
                              type="button"
                              onClick={() => handleOpenCopyMenu(action)}
                              className="block w-full text-left px-3 py-2 text-gray-900 dark:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-800"
                            >
                              {t(`harness.skill.copy.${action.key}.label`)}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                {card.sources.map((src) => (
                  <ScopeBadge
                    key={`${src.scope}#${src.pluginKey ?? ''}`}
                    source={src}
                    isActive={src.scope === card.activeScope}
                    activeScopeLabel={scopeLabel(
                      card.activeScope,
                      card.sources.filter((s) => s.scope === card.activeScope),
                    )}
                    shadowedScopeLabel={scopeLabel(src.scope, [src])}
                    tooltipKey="harness.skill.activeSourceTooltip"
                  />
                ))}
                {card.sources.some((s) => s.scope === 'project') && (
                  <CardShareBadge
                    projectSlug={projectSlug}
                    scope="project"
                    relativePath={`.claude/skills/${card.name}/SKILL.md`}
                  />
                )}
                <SkillLintMarker name={card.name} onActivate={handleActivateLintIssue} />
                {card.version && (
                  <span className="text-gray-500 dark:text-gray-400 font-mono">{card.version}</span>
                )}
                {card.sources.some(isBundledSource) && (
                  <label
                    className="ml-auto inline-flex items-center cursor-pointer"
                    title={t('harness.skill.bundled.toggleHint')}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <input
                      type="checkbox"
                      data-testid="bundled-toggle"
                      checked
                      aria-label={t('harness.skill.bundled.toggleOff', { name: card.name })}
                      onChange={() => {
                        void toggleBundled(card.name, true);
                      }}
                      className="h-4 w-4"
                    />
                  </label>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {bundledDisabled.length > 0 && (
        <div
          data-testid="bundled-disabled-section"
          className="rounded-md border border-gray-200 dark:border-gray-700 p-3"
        >
          <p className="text-sm font-medium text-gray-700 dark:text-gray-300">
            {t('harness.skill.bundled.disabledSectionTitle')}
          </p>
          <div className="mt-2 grid grid-cols-1 lg:grid-cols-2 gap-3">
            {bundledDisabled.map((entry) => (
              <div
                key={entry.name}
                className="rounded-md border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/60 p-3 opacity-70 flex flex-col gap-2"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-semibold text-gray-900 dark:text-gray-100 truncate">
                      {entry.name}
                    </div>
                    {entry.description && (
                      <div className="text-xs text-gray-500 dark:text-gray-400 line-clamp-2">
                        {entry.description}
                      </div>
                    )}
                  </div>
                  <label
                    className="inline-flex items-center cursor-pointer"
                    title={t('harness.skill.bundled.toggleHint')}
                  >
                    <input
                      type="checkbox"
                      data-testid="bundled-enable-toggle"
                      checked={false}
                      aria-label={t('harness.skill.bundled.toggleOn', { name: entry.name })}
                      onChange={() => {
                        void toggleBundled(entry.name, false);
                      }}
                      className="h-4 w-4"
                    />
                  </label>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="inline-flex rounded px-1.5 py-0.5 font-medium bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200">
                    {t('harness.skill.scopeBadge.bundled')}
                  </span>
                  <span className="text-gray-500 dark:text-gray-400">
                    {t('harness.skill.bundled.disabledBadge')}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {openCard && (
        <SkillEditor
          card={openCard}
          projectSlug={projectSlug}
          onClose={() => setOpenCard(null)}
        />
      )}

      {conflictAction && (
        <SkillCopyConflictDialog
          defaultName={conflictAction.request.sourceName}
          targetScope={conflictAction.request.targetScope}
          errorMessage={copyError}
          onSubmit={handleConflictSubmit}
          onClose={() => {
            setConflictAction(null);
            setCopyError(null);
            setPendingFixIssue(null);
          }}
        />
      )}
    </div>
  );
}

function ScopeBadge({
  source,
  isActive,
  activeScopeLabel,
  shadowedScopeLabel,
  tooltipKey,
}: {
  source: HarnessSkillSource;
  isActive: boolean;
  activeScopeLabel: string;
  shadowedScopeLabel: string;
  tooltipKey: string;
}) {
  const { t } = useTranslation('settings');
  // Story 40.6 (AC4): the hammoc-shipped bundle gets its own "Bundled" badge in
  // an amber tone, distinct from the purple generic-plugin badge.
  const bundled = isBundledSource(source);
  const scopeColor: Record<HarnessSkillSourceScope, string> = {
    project: 'bg-orange-100 dark:bg-orange-900/40 text-orange-800 dark:text-orange-200',
    user: 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200',
    plugin: 'bg-purple-100 dark:bg-purple-900/40 text-purple-800 dark:text-purple-200',
  };
  const colorClass = bundled
    ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200'
    : scopeColor[source.scope];
  return (
    <span
      className={`inline-flex rounded px-1.5 py-0.5 font-medium ${colorClass} ${
        isActive ? '' : 'opacity-50'
      }`}
      title={
        isActive
          ? undefined
          : t(tooltipKey, {
              active: activeScopeLabel,
              shadowed: shadowedScopeLabel,
            })
      }
    >
      {bundled
        ? t('harness.skill.scopeBadge.bundled')
        : source.scope === 'plugin'
          ? t('harness.skill.scopeBadge.pluginWithKey', {
              key: source.pluginKey,
              defaultValue: t('harness.skill.scopeBadge.plugin'),
            })
          : t(`harness.skill.scopeBadge.${source.scope}`)}
    </span>
  );
}
