/**
 * Story 28.5: Slash command list panel inside "Harness Workbench → Commands".
 *
 * Layout: a single tree of `.claude/commands/**\/*.md` files merged across
 * project / global / plugin scopes. Internal nodes are directories (collapsible
 * + carry directory-level copy actions); leaf nodes are individual `.md` files
 * (open the editor on click + carry per-file copy actions).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import { useClickOutside } from '../../../hooks/useClickOutside';
import { ChevronDown, ChevronRight, FolderOpen, Lock, Plus } from 'lucide-react';
import { toast } from 'sonner';
import type {
  HarnessCommandCard,
  HarnessCommandCopyRequest,
  HarnessCommandSourceScope,
} from '@hammoc/shared';
import { useHarnessCommandStore } from '../../../stores/harnessCommandStore';
import { useFileStore } from '../../../stores/fileStore';
import { ApiError } from '../../../services/api/client';
import {
  copyCommandDirectory,
  createCommand,
  readCommand,
} from '../../../services/api/harnessCommandsApi';
import { useHarnessSubscription } from '../../../hooks/useHarnessSubscription';
import { navigateToFixSession, LINT_RULE_SNIPPET } from '../../../utils/harnessFixNavigation';
import { CommandEditor } from './CommandEditor';
import { CommandCopyConflictDialog } from './CommandCopyConflictDialog';
import { CommandDirectoryCopyDialog } from './CommandDirectoryCopyDialog';
import { CopySecretConfirmDialog, secretLinePreviews, type SecretLinePreview } from './CopySecretConfirmDialog';
import { COMMAND_PATH_ERROR_KEY, stripMdExtension, validateCommandPath } from './commandPathValidation';
import { CardShareBadge } from './CardShareBadge';
import { LintMarker } from './LintMarker';
import { LintIssueList } from './LintIssueList';
import { useCardLintIssues, useDomainLintIssues } from '../../../hooks/useCardLintIssues';
import { issueMatchesCard } from '../../../stores/harnessLintStore';
import type { LintIssue } from '@hammoc/shared';
import { useNavigate } from 'react-router-dom';

function CommandLintMarker({
  name,
  scope,
  pluginKey,
  onActivate,
}: {
  name: string;
  /** The card's scope — a same-name card of another scope has its own diagnostics (RU-11.3 v2 #20). */
  scope: LintIssue['cardScope'];
  /** A plugin card's plugin key — another plugin's same-name card has its own diagnostics (RU-10.2.1 v2 #20). */
  pluginKey?: string;
  onActivate: (issue: LintIssue) => void;
}) {
  const issues = useCardLintIssues('command', name, scope, pluginKey);
  return <LintMarker issues={issues} onActivate={onActivate} />;
}

interface Props {
  projectSlug: string;
  onOpenLintPreferences?: () => void;
}

interface CopyAction {
  key: 'toUser' | 'toProject' | 'overrideToProject' | 'overrideToUser';
  request: Omit<HarnessCommandCopyRequest, 'onConflict' | 'acknowledgedSecret'>;
  /** The copied file — read for the secret dialog's line previews. */
  source: HarnessCommandCard;
}

export function buildCopyActions(card: HarnessCommandCard, projectSlug: string): CopyAction[] {
  const actions: CopyAction[] = [];
  const source = card;
  const baseRequest = { sourceRelativePath: card.relativePath };
  if (card.scope === 'project') {
    actions.push({
      key: 'toUser',
      request: {
        sourceScope: 'project',
        sourceProjectSlug: card.projectSlug,
        ...baseRequest,
        targetScope: 'user',
      },
      source,
    });
  } else if (card.scope === 'user') {
    actions.push({
      key: 'toProject',
      request: {
        sourceScope: 'user',
        ...baseRequest,
        targetScope: 'project',
        targetProjectSlug: projectSlug,
      },
      source,
    });
  } else {
    actions.push({
      key: 'overrideToProject',
      request: {
        sourceScope: 'plugin',
        // The project whose loaded install the list showed this from — the copy reads that install,
        // not the user one (RU-10.1.2 v2 verify20).
        sourceProjectSlug: card.projectSlug ?? projectSlug,
        sourcePluginKey: card.pluginKey,
        ...baseRequest,
        targetScope: 'project',
        targetProjectSlug: projectSlug,
      },
      source,
    });
    actions.push({
      key: 'overrideToUser',
      request: {
        sourceScope: 'plugin',
        // The project whose loaded install the list showed this from — the copy reads that install,
        // not the user one (RU-10.1.2 v2 verify20).
        sourceProjectSlug: card.projectSlug ?? projectSlug,
        sourcePluginKey: card.pluginKey,
        ...baseRequest,
        targetScope: 'user',
      },
      source,
    });
  }
  return actions;
}

interface TreeNode {
  type: 'dir' | 'file';
  name: string;
  fullPath: string; // posix path under commands root for project/user, may collide across scopes — keyed below.
  children?: TreeNode[];
  card?: HarnessCommandCard;
}

interface ScopedTree {
  scope: HarnessCommandSourceScope;
  pluginKey?: string;
  projectSlug?: string;
  root: TreeNode;
  cards: HarnessCommandCard[];
}

function buildTrees(cards: HarnessCommandCard[]): ScopedTree[] {
  const buckets = new Map<string, ScopedTree>();
  for (const card of cards) {
    const key = `${card.scope}#${card.pluginKey ?? ''}#${card.projectSlug ?? ''}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        scope: card.scope,
        pluginKey: card.pluginKey,
        projectSlug: card.projectSlug,
        root: { type: 'dir', name: '', fullPath: '', children: [] },
        cards: [],
      };
      buckets.set(key, bucket);
    }
    bucket.cards.push(card);
    const segments = card.relativePath.split('/');
    let cursor = bucket.root;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      const isLast = i === segments.length - 1;
      const childPath = segments.slice(0, i + 1).join('/');
      if (isLast) {
        cursor.children!.push({ type: 'file', name: seg, fullPath: childPath, card });
        continue;
      }
      let dir = cursor.children!.find((c) => c.type === 'dir' && c.name === seg);
      if (!dir) {
        dir = { type: 'dir', name: seg, fullPath: childPath, children: [] };
        cursor.children!.push(dir);
      }
      cursor = dir;
    }
  }
  return Array.from(buckets.values());
}

export function CommandPanel({ projectSlug, onOpenLintPreferences }: Props) {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();

  const cards = useHarnessCommandStore((s) => s.cards);
  const malformed = useHarnessCommandStore((s) => s.malformed);
  const paletteVisibleCount = useHarnessCommandStore((s) => s.paletteVisibleCount);
  const isLoading = useHarnessCommandStore((s) => s.isLoading);
  const loaded = useHarnessCommandStore((s) => s.loaded);
  const error = useHarnessCommandStore((s) => s.error);
  const load = useHarnessCommandStore((s) => s.load);
  const copy = useHarnessCommandStore((s) => s.copy);
  const reportCopyFailure = useHarnessCommandStore((s) => s.reportCopyFailure);
  const handleExternalChange = useHarnessCommandStore((s) => s.handleExternalChange);
  const notifyChanged = useHarnessCommandStore((s) => s.notifySlashCommandsChanged);

  const lintIssues = useDomainLintIssues('command');

  const [openCard, setOpenCard] = useState<HarnessCommandCard | null>(null);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  // The copy menu closes like the app's other menus: Escape (the shared overlay stack)
  // and a press outside the open card's ⋮ wrapper (which holds the button, so pressing
  // the same ⋮ again stays a toggle).
  const menuWrapRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => setOpenMenu(null), []);
  useOverlayEscape(openMenu !== null, closeMenu);
  useClickOutside(menuWrapRef, closeMenu);

  const findMalformedFile = (cardName: string): string | undefined => {
    const entry = malformed.find((m) => {
      const stem = m.absoluteFile.replace(/.*[\\/]/, '').replace(/\.md$/, '');
      return stem === cardName;
    });
    return entry?.absoluteFile;
  };

  const handleActivateLintIssue = (issue: LintIssue) => {
    // The issue's own card — same-name cards of another scope or another
    // plugin are other files (RU-10.2.1 v2 verify13 new-A).
    const target = cards.find((c) => issueMatchesCard(issue, 'command', c.slashName, c.scope, c.pluginKey));
    if (target) {
      setOpenCard(target);
      return;
    }
    // Malformed files have no card to open — show the raw file in the global
    // editor overlay instead (same pattern as AgentPanel/SkillPanel).
    const malformedFile = findMalformedFile(issue.cardName);
    if (malformedFile) {
      useFileStore.getState().openFileInEditor(projectSlug, malformedFile);
    }
  };

  const handleFixLintIssue = (issue: LintIssue) => {
    if (issue.cardScope === 'plugin') return;
    const card = cards.find((c) => c.slashName === issue.cardName);
    const absFile = card?.absoluteFile ?? findMalformedFile(issue.cardName);
    if (!absFile) return;
    const snippetName = LINT_RULE_SNIPPET[issue.ruleId];
    const errorDetail = issue.messageI18nVars
      ? Object.values(issue.messageI18nVars).join(' ')
      : issue.ruleId;
    navigateToFixSession(navigate, projectSlug, snippetName, [absFile, errorDetail]);
  };

  const [pendingSecret, setPendingSecret] = useState<{
    action: CopyAction;
    lines: SecretLinePreview[];
    errorMessage?: string;
  } | null>(null);
  const [pendingConflict, setPendingConflict] = useState<{
    action: CopyAction;
    /** The secret confirmation already given — the dialog's choice keeps it. */
    acknowledgedSecret: boolean;
    /**
     * The command's name in the target scope — the file the server found there. A plugin
     * command is named with its plugin in front, the copy without (RU-10.1.1 v2 verify20 신규-A).
     */
    targetSlashName: string;
    errorMessage?: string;
  } | null>(null);
  const [pendingDirCopy, setPendingDirCopy] = useState<{
    sourceScope: HarnessCommandSourceScope;
    sourcePluginKey?: string;
    sourceProjectSlug?: string;
    sourceDirectoryPath: string;
    cardCount: number;
    targetScope: 'project' | 'user';
    /** Target files that already exist — learned from the server's per-file answer. */
    conflicts: string[];
    /** The server found secrets in the batch; the next Continue acknowledges them (#12). */
    secretNotice: boolean;
    errorMessage?: string;
  } | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  useEffect(() => {
    // Keep cached cards alive after this panel unmounts so re-entering the
    // workbench renders instantly while the store revalidates in the
    // background. `load()` is stale-while-revalidate.
    void load(projectSlug);
  }, [load, projectSlug]);

  // A reconnect re-reads the list: a change made while the connection was down sent no event.
  useHarnessSubscription(projectSlug, handleExternalChange, () => void load(projectSlug));

  const trees = useMemo(() => buildTrees(cards), [cards]);

  const toggleCollapse = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // The conflict dialog asks about a same-name file at the target, so it opens only when
  // the server finds one: the first try skips on conflict, and only a skipped answer opens
  // it (Story 28.5 AC6(a), RU-11.1.1 v2 #5 · #23). Secrets the server reports are confirmed
  // first, in their own dialog with the matched lines, and the confirmed retry is again a
  // skipping first try (AC6(c), #23).
  const handleStartCopy = (action: CopyAction) => {
    setOpenMenu(null);
    void runCopy(action, 'skip', undefined, false, true, true);
  };

  const runCopy = async (
    action: CopyAction,
    onConflict: 'overwrite' | 'skip' | 'rename',
    renamePath: string | undefined,
    acknowledgedSecret: boolean,
    probe = false,
    /** The first try, from the card menu — no dialog asked for it. */
    fromList = false,
  ) => {
    try {
      const res = await copy({
        ...action.request,
        ...(renamePath ? { targetRelativePath: renamePath } : {}),
        onConflict,
        acknowledgedSecret,
      } as HarnessCommandCopyRequest);
      setPendingSecret(null);
      if (probe && res.skipped) {
        setPendingConflict({ action, acknowledgedSecret, targetSlashName: res.target.slashName });
        return;
      }
      setPendingConflict(null);
      if (res.skipped) return;
      // Say the copy happened, and that a ${CLAUDE_PLUGIN_ROOT} reference may not work
      // outside its plugin (Story 28.2 AC4 · B-10-04, RU-11.1.1 v2 #21).
      const scope = t(`harness.command.scopeBadge.${action.request.targetScope}`);
      toast.success(t('harness.command.copy.result.success', { slashName: res.target.slashName, scope }));
      if (res.warnings?.includes('plugin-root-reference')) {
        toast.warning(t('harness.command.copy.result.pluginRootWarning', { scope }));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof ApiError) {
        if (err.code === 'HARNESS_FORBIDDEN' && (err.details as { cause?: string })?.cause === 'secret-not-acknowledged') {
          const lines = (err.details as { secretLines?: number[] }).secretLines ?? [];
          const raw = lines.length > 0 ? (await readCommand(action.source).catch(() => null))?.raw ?? null : null;
          setPendingConflict(null);
          setPendingSecret({ action, lines: secretLinePreviews(lines, raw) });
          return;
        }
        if (err.code === 'HARNESS_COMMAND_NAME_CONFLICT') {
          // The rename answer is refused inside the dialog it came from — the name it asks
          // about stays the target the first try found.
          setPendingConflict((s) => (s ? { ...s, acknowledgedSecret, errorMessage: message } : s));
          return;
        }
      }
      // A failed first try shows under the list; a refusal of a dialog's answer (the
      // conflict choice, or the copy after the secret confirmation) shows only in that
      // dialog, so closing it leaves nothing behind (RU-11.1.1 v2 verify21 new-B).
      if (fromList) {
        reportCopyFailure(err);
        return;
      }
      setPendingSecret((s) => (s ? { ...s, errorMessage: message } : s));
      setPendingConflict((s) => (s ? { ...s, errorMessage: message } : s));
    }
  };

  const handleSecretConfirm = () => {
    if (!pendingSecret) return;
    void runCopy(pendingSecret.action, 'skip', undefined, true, true);
  };

  const handleConflictSubmit = (
    choice: 'overwrite' | 'skip' | 'rename',
    renamePath?: string,
  ) => {
    if (!pendingConflict) return;
    // "Skip" keeps what the target has — the first try already skipped, nothing to send.
    if (choice === 'skip') {
      setPendingConflict(null);
      return;
    }
    void runCopy(pendingConflict.action, choice, renamePath, pendingConflict.acknowledgedSecret);
  };

  const handleDirectoryCopy = (
    scope: HarnessCommandSourceScope,
    sourcePluginKey: string | undefined,
    sourceProjectSlug: string | undefined,
    sourceDirectoryPath: string,
    cardCount: number,
  ) => {
    setOpenMenu(null);
    setPendingDirCopy({
      sourceScope: scope,
      sourcePluginKey,
      sourceProjectSlug,
      sourceDirectoryPath,
      cardCount,
      targetScope: scope === 'project' ? 'user' : 'project',
      conflicts: [],
      secretNotice: false,
    });
  };

  // The first Continue asks per file with no decisions: the server copies at once when
  // nothing at the target is taken, and otherwise answers with the taken files, which the
  // dialog then lists for a decision (RU-11.1.1 v2 #11). Secrets are acknowledged only
  // after the server reported them and the dialog showed so (#12).
  const handleDirectoryCopySubmit = async (
    onConflict: 'overwrite-all' | 'skip-all' | 'per-file',
    perFileChoices?: Record<string, 'overwrite' | 'skip' | 'rename'>,
    perFileRenames?: Record<string, string>,
  ) => {
    if (!pendingDirCopy) return;
    try {
      const res = await copyCommandDirectory({
        sourceScope: pendingDirCopy.sourceScope,
        sourcePluginKey: pendingDirCopy.sourcePluginKey,
        sourceProjectSlug: pendingDirCopy.sourceProjectSlug,
        sourceDirectoryPath: pendingDirCopy.sourceDirectoryPath,
        targetScope: pendingDirCopy.targetScope,
        targetProjectSlug: pendingDirCopy.targetScope === 'project' ? projectSlug : undefined,
        onConflict,
        perFileChoices,
        perFileRenames,
        acknowledgedSecret: pendingDirCopy.secretNotice,
      });
      notifyChanged();
      await load(projectSlug);
      setPendingDirCopy(null);
      // How many were copied and skipped (RU-11.1.1 v2 #21).
      toast.success(t('harness.command.copy.result.directorySuccess', {
        count: res.copied.length,
        skipped: res.skipped.length,
      }));
      if (res.warnings?.includes('plugin-root-reference')) {
        toast.warning(t('harness.command.copy.result.pluginRootWarning', {
          scope: t(`harness.command.scopeBadge.${pendingDirCopy.targetScope}`),
        }));
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'HARNESS_FORBIDDEN'
        && (err.details as { cause?: string } | undefined)?.cause === 'secret-not-acknowledged') {
        setPendingDirCopy((prev) => (prev ? { ...prev, secretNotice: true, errorMessage: undefined } : prev));
        return;
      }
      if (err instanceof ApiError && err.code === 'HARNESS_COMMAND_NAME_CONFLICT') {
        const reported = (err.details as { conflicts?: string[] })?.conflicts ?? [];
        setPendingDirCopy((prev) => {
          if (!prev) return prev;
          // A conflict found while deciding (a rename target already in use) joins the
          // list the user is deciding on instead of replacing it.
          const conflicts = [...prev.conflicts, ...reported.filter((c) => !prev.conflicts.includes(c))];
          return { ...prev, conflicts, errorMessage: prev.conflicts.length > 0 ? err.message : undefined };
        });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setPendingDirCopy((prev) => (prev ? { ...prev, errorMessage: message } : prev));
    }
  };

  const handleCreateSubmit = async (input: {
    scope: 'project' | 'user';
    directoryPath: string;
    fileName: string;
  }) => {
    const relativePath = `${commandPathOf(input.directoryPath, input.fileName)}.md`;
    // eslint-disable-next-line no-useless-catch -- rethrown on purpose: the create modal catches it and shows the error inline
    try {
      await createCommand({
        scope: input.scope,
        projectSlug: input.scope === 'project' ? projectSlug : undefined,
        relativePath,
        body: '',
      });
      notifyChanged();
      await load(projectSlug);
      setShowCreateModal(false);
    } catch (err) {
      // surface inline (the modal owns the error state)
      throw err;
    }
  };

  const renderTree = (tree: ScopedTree) => {
    const scopeKey = `${tree.scope}#${tree.pluginKey ?? ''}#${tree.projectSlug ?? ''}`;
    return (
      <section key={scopeKey} className="rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900">
        <header className="flex items-center justify-between px-3 py-2">
          <div className="flex items-center gap-2 text-sm font-medium">
            <span
              className={
                'inline-flex rounded px-1.5 py-0.5 text-xs font-medium ' +
                (tree.scope === 'project'
                  ? 'bg-orange-100 dark:bg-orange-900/40 text-orange-800 dark:text-orange-200'
                  : tree.scope === 'user'
                    ? 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200'
                    : 'bg-purple-100 dark:bg-purple-900/40 text-purple-800 dark:text-purple-200')
              }
            >
              {tree.scope === 'plugin'
                ? t('harness.command.scopeBadge.pluginWithKey', {
                    key: tree.pluginKey,
                    defaultValue: `Plugin: ${tree.pluginKey}`,
                  })
                : t(`harness.command.scopeBadge.${tree.scope}`, {
                    defaultValue: tree.scope === 'project' ? 'Project' : 'Global',
                  })}
            </span>
            <span className="text-xs text-gray-500 dark:text-gray-400">{tree.cards.length}</span>
          </div>
        </header>
        <ul className="px-3 pb-3 space-y-1" role="tree">
          {(tree.root.children ?? []).map((node) => renderNode(node, tree, scopeKey, 0))}
        </ul>
      </section>
    );
  };

  const renderNode = (node: TreeNode, tree: ScopedTree, parentKey: string, depth: number): JSX.Element => {
    const key = `${parentKey}::${node.fullPath}`;
    const indent = { paddingLeft: `${depth * 12}px` };
    if (node.type === 'dir') {
      const isCollapsed = collapsed.has(key);
      const cardCount = countLeaves(node);
      const dirEditableTarget: 'project' | 'user' = tree.scope === 'project' ? 'user' : 'project';
      return (
        <li key={key} role="treeitem" aria-expanded={!isCollapsed}>
          <div style={indent} className="flex items-center justify-between gap-2 py-0.5">
            <button
              type="button"
              onClick={() => toggleCollapse(key)}
              className="flex flex-1 min-w-0 items-center gap-1 text-xs text-gray-700 dark:text-gray-200 hover:text-blue-700 dark:hover:text-blue-300"
            >
              {isCollapsed ? <ChevronRight className="w-3 h-3 shrink-0" /> : <ChevronDown className="w-3 h-3 shrink-0" />}
              <FolderOpen className="w-3 h-3 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="font-mono truncate">{node.name}</span>
              <span className="shrink-0 text-gray-500 dark:text-gray-400">{cardCount}</span>
            </button>
            {/* eslint-disable-next-line no-constant-condition -- plugin dirs are copyable too; the scope check marks where a plugin-only exception would go */}
            {tree.scope !== 'plugin' || true /* plugin dirs also overrideable */ ? (
              <button
                type="button"
                onClick={() =>
                  handleDirectoryCopy(
                    tree.scope,
                    tree.pluginKey,
                    tree.projectSlug,
                    node.fullPath,
                    cardCount,
                  )
                }
                aria-label={t('harness.command.copy.directory.title', {
                  defaultValue: 'Copy entire directory',
                })}
                className="shrink-0 whitespace-nowrap text-xs px-1.5 py-0.5 rounded text-blue-600 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-900/30"
              >
                ⇒ {t(`harness.command.scopeBadge.${dirEditableTarget}`)}
              </button>
            ) : null}
          </div>
          {!isCollapsed && (
            <ul className="space-y-0.5">
              {(node.children ?? []).map((child) => renderNode(child, tree, parentKey, depth + 1))}
            </ul>
          )}
        </li>
      );
    }
    const card = node.card!;
    const actions = buildCopyActions(card, projectSlug);
    return (
      <li key={key} role="treeitem">
        <div style={indent} className="flex items-center justify-between gap-2 py-1">
          <button
            type="button"
            onClick={() => setOpenCard(card)}
            data-testid={`cmd-card-${card.scope}-${card.relativePath}`}
            aria-label={t('harness.command.cardOpen', {
              slashName: card.slashName,
              defaultValue: `Open ${card.slashName}`,
            })}
            className="flex flex-1 items-center gap-2 min-w-0 text-left text-sm text-gray-900 dark:text-gray-100 hover:text-blue-700 dark:hover:text-blue-300"
          >
            {card.isBmadMirror && (
              <Lock
                className="w-3 h-3 text-amber-600 dark:text-amber-400 flex-shrink-0"
                aria-hidden="true"
              />
            )}
            <span className="font-mono truncate">{card.slashName}</span>
            {card.frontmatter.model && (
              <span className="shrink-0 whitespace-nowrap text-xs px-1 rounded bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200">
                {card.frontmatter.model}
              </span>
            )}
            <CardShareBadge
              projectSlug={projectSlug}
              scope={card.scope}
              relativePath={card.scope === 'project' ? `.claude/commands/${card.relativePath}` : null}
              hasSecret={card.hasSecret}
              className="shrink-0 whitespace-nowrap"
            />
            <CommandLintMarker name={card.slashName} scope={card.scope} pluginKey={card.pluginKey}onActivate={handleActivateLintIssue} />
          </button>
          <div className="flex shrink-0 items-center gap-1">
            {(card.tokens.usesPositionalArgs || card.tokens.usesArgumentsAll) && (
              <span title={t('harness.command.tokens.args', { defaultValue: 'args' })} className="text-xs px-1 rounded bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-200">args</span>
            )}
            {card.tokens.usesFileRefs && (
              <span title={t('harness.command.tokens.fileRefs', { defaultValue: '@path' })} className="text-xs px-1 rounded bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-200">@</span>
            )}
            {card.tokens.usesBashExec && (
              <span title={t('harness.command.tokens.bashExec', { defaultValue: '!cmd' })} className="text-xs px-1 rounded bg-orange-50 text-orange-700 dark:bg-orange-900/30 dark:text-orange-200">!cmd</span>
            )}
            <div ref={openMenu === key ? menuWrapRef : undefined} className="relative">
              <button
                type="button"
                aria-label={t('harness.command.copy.menuLabel', { defaultValue: 'Copy actions' })}
                aria-expanded={openMenu === key}
                onClick={(e) => {
                  e.stopPropagation();
                  setOpenMenu(openMenu === key ? null : key);
                }}
                className="p-1 text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100"
              >
                ⋮
              </button>
              {openMenu === key && (
                <ul
                  className="absolute right-0 top-full mt-1 z-20 min-w-[200px] rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-md"
                >
                  {actions.map((action) => (
                    <li key={action.key}>
                      <button
                        type="button"
                        onClick={() => handleStartCopy(action)}
                        className="block w-full text-left px-3 py-1.5 text-xs text-gray-900 dark:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-800"
                      >
                        {t(`harness.command.copy.${action.key}.label`, {
                          defaultValue:
                            action.key === 'toUser'
                              ? 'Copy to global →'
                              : action.key === 'toProject'
                                ? 'Copy to project ←'
                                : action.key === 'overrideToProject'
                                  ? 'Override-clone (project)'
                                  : 'Override-clone (global)',
                        })}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      <header className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <span
            data-testid="cmd-palette-count"
            className="text-xs text-gray-700 dark:text-gray-200"
          >
            {/* A count only for a list that was read — not "0" while loading or after a
                failed first read (RU-11.1.1 v2 verify33 new-A). The span stays for the layout. */}
            {loaded && t('harness.command.banner.paletteCount', {
              count: paletteVisibleCount,
              defaultValue: `${paletteVisibleCount} commands available in the chat / palette.`,
            })}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setShowCreateModal(true)}
          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-md bg-blue-600 text-white hover:bg-blue-700"
        >
          <Plus className="w-3.5 h-3.5" />
          {t('harness.command.create.title', { defaultValue: 'New slash command' })}
        </button>
      </header>

      {malformed.length > 0 && (
        <div className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-sm text-amber-900 dark:text-amber-100">
          <p className="font-medium">{t('harness.command.malformed.title', { defaultValue: 'Some commands were skipped due to invalid frontmatter:' })}</p>
          <ul className="mt-1 list-disc ml-5">
            {malformed.map((m, idx) => (
              <li key={`${m.absoluteFile}#${idx}`} className="text-xs">
                <code className="font-mono">{m.absoluteFile}</code> — {m.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-xs text-red-900 dark:text-red-100">
          {error.message}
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

      {isLoading && trees.length === 0 && (
        <div className="flex flex-col gap-2">
          {[0, 1, 2].map((n) => (
            <div key={n} className="h-12 animate-pulse rounded-md bg-gray-100 dark:bg-gray-800" />
          ))}
        </div>
      )}

      {/* "None" only for a list that was read and is empty (RU-11.1.1 v2 verify33 new-A). */}
      {loaded && trees.length === 0 && (
        <div className="rounded-md border border-dashed border-gray-300 dark:border-gray-700 p-6 text-sm text-gray-600 dark:text-gray-400">
          <p className="font-medium text-gray-800 dark:text-gray-200">
            {t('harness.command.empty.title', { defaultValue: 'No slash commands configured.' })}
          </p>
          <p className="mt-1">
            {t('harness.command.empty.description', {
              defaultValue:
                'Add a command file under <projectRoot>/.claude/commands/ or your global ~/.claude/commands/ directory, or install a plugin bundle that ships commands.',
            })}
          </p>
        </div>
      )}

      {trees.map((tree) => renderTree(tree))}

      {openCard && (
        <CommandEditor card={openCard} projectSlug={projectSlug} onClose={() => setOpenCard(null)} />
      )}

      {pendingSecret && (
        <CopySecretConfirmDialog
          domain="command"
          lines={pendingSecret.lines}
          errorMessage={pendingSecret.errorMessage}
          onConfirm={handleSecretConfirm}
          onClose={() => setPendingSecret(null)}
        />
      )}

      {pendingConflict && (
        <CommandCopyConflictDialog
          slashName={pendingConflict.targetSlashName}
          targetScope={pendingConflict.action.request.targetScope}
          errorMessage={pendingConflict.errorMessage}
          defaultRenamePath={pendingConflict.action.request.sourceRelativePath}
          onSubmit={handleConflictSubmit}
          onClose={() => setPendingConflict(null)}
        />
      )}

      {pendingDirCopy && (
        <CommandDirectoryCopyDialog
          sourceDir={pendingDirCopy.sourceDirectoryPath}
          sourceScope={pendingDirCopy.sourceScope}
          sourcePluginKey={pendingDirCopy.sourcePluginKey}
          targetScope={pendingDirCopy.targetScope}
          fileCount={pendingDirCopy.cardCount}
          conflicts={pendingDirCopy.conflicts}
          secretNotice={pendingDirCopy.secretNotice}
          errorMessage={pendingDirCopy.errorMessage}
          onSubmit={handleDirectoryCopySubmit}
          onClose={() => setPendingDirCopy(null)}
        />
      )}

      {showCreateModal && (
        <CreateCommandDialog
          onSubmit={handleCreateSubmit}
          onClose={() => setShowCreateModal(false)}
        />
      )}
    </div>
  );
}

/** The new command's path under the commands root, without its `.md`. */
function commandPathOf(directoryPath: string, fileName: string): string {
  const dir = directoryPath.trim().replace(/^\/+|\/+$/g, '');
  const name = stripMdExtension(fileName.trim());
  return dir ? `${dir}/${name}` : name;
}

function countLeaves(node: TreeNode): number {
  if (node.type === 'file') return 1;
  return (node.children ?? []).reduce((acc, c) => acc + countLeaves(c), 0);
}

interface CreateDialogProps {
  onSubmit(input: { scope: 'project' | 'user'; directoryPath: string; fileName: string }): Promise<void>;
  onClose(): void;
}

function CreateCommandDialog({ onSubmit, onClose }: CreateDialogProps) {
  const { t } = useTranslation('settings');
  // Escape closes it like Cancel (RU-11.3 v2 #25).
  useOverlayEscape(true, onClose);
  const [scope, setScope] = useState<'project' | 'user'>('project');
  const [directoryPath, setDirectoryPath] = useState('');
  const [fileName, setFileName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fileNameTouched, setFileNameTouched] = useState(false);

  // Both names are checked as they are typed, before `.md` is added — so `abc.` is a
  // trailing dot — and "Create" waits until they pass (Story 28.5 AC5(a), RU-11.1.1 v2 #22).
  const directoryPart = directoryPath.trim().replace(/^\/+|\/+$/g, '');
  const directoryError = directoryPart ? validateCommandPath(directoryPart) : null;
  const fileNameError = validateCommandPath(stripMdExtension(fileName.trim()));
  const errorText = (code: keyof typeof COMMAND_PATH_ERROR_KEY) =>
    t(`harness.command.create.errors.${COMMAND_PATH_ERROR_KEY[code]}`);

  // The preview is the slash name the server derives from the very path "Create" sends,
  // so it cannot show a name the command will not get (RU-11.1.1 v2 #30).
  const slashPreview = useMemo(() => {
    if (!stripMdExtension(fileName.trim())) return '';
    return `/${commandPathOf(directoryPath, fileName).split('/').join(':')}`;
  }, [directoryPath, fileName]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (directoryError || fileNameError) {
      setFileNameTouched(true);
      return;
    }
    setIsSubmitting(true);
    setError(null);
    try {
      await onSubmit({ scope, directoryPath: directoryPath.trim(), fileName: fileName.trim() });
    } catch (err) {
      if (err instanceof ApiError) setError(err.message);
      else if (err instanceof Error) setError(err.message);
      else setError(t('common:error.unknownError'));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('harness.command.create.title', { defaultValue: 'New slash command' })}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <form
        className="w-full max-w-md rounded-lg bg-white dark:bg-gray-900 p-5 shadow-lg flex flex-col gap-3"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
          {t('harness.command.create.title', { defaultValue: 'New slash command' })}
        </h2>
        <label className="flex flex-col gap-1 text-sm">
          <span>{t('harness.command.create.scopeLabel', { defaultValue: 'Scope' })}</span>
          <select
            value={scope}
            onChange={(e) => setScope(e.target.value as 'project' | 'user')}
            className="rounded border border-gray-300 dark:border-gray-700 px-2 py-1 bg-white dark:bg-gray-800"
          >
            <option value="project">{t('harness.command.create.scopeProject', { defaultValue: 'Project' })}</option>
            <option value="user">{t('harness.command.create.scopeUser', { defaultValue: 'Global' })}</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>{t('harness.command.create.directoryLabel', { defaultValue: 'Directory (optional)' })}</span>
          <input
            type="text"
            value={directoryPath}
            onChange={(e) => setDirectoryPath(e.target.value)}
            placeholder={t('harness.command.create.directoryPlaceholder')}
            data-testid="cmd-create-directory"
            aria-invalid={directoryError ? 'true' : 'false'}
            className="rounded border border-gray-300 dark:border-gray-700 px-2 py-1 bg-white dark:bg-gray-800 font-mono text-xs"
          />
          {directoryError && (
            <span data-testid="cmd-create-directory-error" className="text-xs text-red-600 dark:text-red-400">
              {errorText(directoryError)}
            </span>
          )}
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>{t('harness.command.create.fileNameLabel', { defaultValue: 'File name' })}</span>
          <input
            type="text"
            value={fileName}
            onChange={(e) => {
              setFileName(e.target.value);
              setFileNameTouched(true);
            }}
            placeholder="my-command"
            data-testid="cmd-create-filename"
            aria-invalid={fileNameError && fileNameTouched ? 'true' : 'false'}
            className="rounded border border-gray-300 dark:border-gray-700 px-2 py-1 bg-white dark:bg-gray-800 font-mono text-xs"
            required
          />
          {fileNameError && fileNameTouched && (
            <span data-testid="cmd-create-filename-error" className="text-xs text-red-600 dark:text-red-400">
              {errorText(fileNameError)}
            </span>
          )}
        </label>
        {slashPreview && (
          <p data-testid="cmd-create-preview" className="text-xs text-gray-700 dark:text-gray-200">
            {t('harness.command.create.preview', {
              slashName: slashPreview,
              defaultValue: `Will be invoked as ${slashPreview}`,
            })}
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t('harness.command.create.cancel', { defaultValue: 'Cancel' })}
          </button>
          <button
            type="submit"
            disabled={isSubmitting || directoryError !== null || fileNameError !== null}
            data-testid="cmd-create-submit"
            className="px-3 py-1.5 text-sm rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {t('harness.command.create.submit', { defaultValue: 'Create' })}
          </button>
        </div>
      </form>
    </div>
  );
}
