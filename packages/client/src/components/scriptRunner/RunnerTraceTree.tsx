/**
 * Execution tree (Story 54.3, Task 8.6) — renders a live instance's trace or
 * a dry run's, both in the dry-run node shape. Nodes are grouped by logical
 * path: a parallel branch (`main.p0b1`) renders as an indented group at the
 * position of its first node; within a group nodes follow the global order.
 * A live `child` node links to the child's detail and shows its state (the
 * detail's children list — the tree is where a child is shown); a dry-run
 * child (never an instance) nests its own subtree.
 */

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  ListOrdered,
  ChevronDown,
  ChevronRight,
  GitBranch,
  MessageSquare,
  ScrollText,
  Tag,
} from 'lucide-react';
import type { RunnerInstanceState, RunnerTraceNode } from '@hammoc/shared';
import { RunnerStateBadge, TURN_STOPPED_CODE } from './runnerUi';

interface Props {
  nodes: RunnerTraceNode[];
  mode: 'live' | 'dry-run';
  projectSlug?: string;
  /** Live child instance id → state and stop reason, for the child rows'
   * badges. */
  childStates?: ReadonlyMap<string, { state: RunnerInstanceState; stateReason?: string }>;
  /** Live child instance id → display name ("child-step #2"), so children of
   * one script tell apart. */
  childNames?: ReadonlyMap<string, string>;
  /** Human-readable conversation titles from the live session summaries. */
  sessionNames?: ReadonlyMap<string, string>;
}

const PROMPT_SUMMARY_CHARS = 160;

function parentPath(path: string): string | null {
  const dot = path.lastIndexOf('.');
  return dot === -1 ? null : path.slice(0, dot);
}

function nodePath(node: RunnerTraceNode): string {
  return node.kind === 'session-saved' ? 'main' : node.path;
}

/** A node's identity — its order is a POSITION, which shifts as a resumed
 * run inserts nodes and is renumbered when the run ends, so a row keyed by
 * it would hand its state (an expanded response) to another node. */
function nodeKey(node: RunnerTraceNode): string {
  return node.kind === 'session-saved'
    ? `saved:${node.name}:${node.sessionId}`
    : `${node.kind}:${node.path}:${node.seq}`;
}

type Item =
  | { type: 'node'; order: number; node: RunnerTraceNode }
  | { type: 'branch'; order: number; path: string };

/** The items of one path group: its own nodes + its direct child branches,
 * each child branch placed at its earliest node. */
function groupItems(nodes: RunnerTraceNode[], path: string): Item[] {
  const items: Item[] = [];
  const branchFirst = new Map<string, number>();
  for (const node of nodes) {
    const p = nodePath(node);
    if (p === path) {
      items.push({ type: 'node', order: node.order, node });
      continue;
    }
    // Direct child branch of `path` that this node lives in (at any depth).
    let cursor: string | null = p;
    while (cursor !== null && parentPath(cursor) !== path) cursor = parentPath(cursor);
    if (cursor !== null)
      branchFirst.set(cursor, Math.min(branchFirst.get(cursor) ?? Infinity, node.order));
  }
  for (const [branch, order] of branchFirst) items.push({ type: 'branch', order, path: branch });
  return items.sort((a, b) => a.order - b.order);
}

function rootPaths(nodes: RunnerTraceNode[]): string[] {
  const roots = new Set<string>();
  for (const node of nodes) {
    let p = nodePath(node);
    while (parentPath(p) !== null) p = parentPath(p)!;
    roots.add(p);
  }
  return [...roots];
}

export function RunnerTraceTree({
  nodes,
  mode,
  projectSlug,
  childStates,
  childNames,
  sessionNames,
}: Props) {
  const { t } = useTranslation('common');
  if (nodes.length === 0) {
    return <p className="text-sm text-gray-500 dark:text-gray-400">{t('runnerHub.trace.empty')}</p>;
  }
  const sorted = [...nodes].sort((a, b) => a.order - b.order);
  return (
    <ul className="space-y-1" data-testid="runner-trace-tree">
      {rootPaths(sorted).map((path) => (
        <Group
          key={path}
          nodes={sorted}
          path={path}
          mode={mode}
          projectSlug={projectSlug}
          childStates={childStates}
          childNames={childNames}
          sessionNames={sessionNames}
        />
      ))}
    </ul>
  );
}

function Group({
  nodes,
  path,
  mode,
  projectSlug,
  childStates,
  childNames,
  sessionNames,
}: Props & { path: string }) {
  // A dry run lists every event (a name saved twice is two nodes with one
  // identity) — a repeat gets its occurrence number, stable across renders.
  const seen = new Map<string, number>();
  const keyOf = (node: RunnerTraceNode) => {
    const base = nodeKey(node);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}#${n}`;
  };
  return (
    <>
      {groupItems(nodes, path).map((item) =>
        item.type === 'node' ? (
          <NodeRow
            key={keyOf(item.node)}
            node={item.node}
            mode={mode}
            projectSlug={projectSlug}
            childStates={childStates}
            childNames={childNames}
            sessionNames={sessionNames}
          />
        ) : (
          <BranchGroup
            key={`b${item.path}`}
            nodes={nodes}
            path={item.path}
            mode={mode}
            projectSlug={projectSlug}
            childStates={childStates}
            childNames={childNames}
            sessionNames={sessionNames}
          />
        )
      )}
    </>
  );
}

function BranchGroup({
  nodes,
  path,
  mode,
  projectSlug,
  childStates,
  childNames,
  sessionNames,
}: Props & { path: string }) {
  const { t } = useTranslation('common');
  const segment = path.slice(path.lastIndexOf('.') + 1);
  const branch = /^p\d+b(\d+)$/.exec(segment);
  const name = branch ? Number(branch[1]) + 1 : segment;
  return (
    <li data-testid="runner-trace-branch" data-path={path}>
      <div className="flex items-center gap-1 text-xs text-gray-500 dark:text-gray-400 py-0.5">
        <GitBranch className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
        <span>{t('runnerHub.trace.branch', { name })}</span>
      </div>
      <ul className="space-y-1 pl-3 sm:pl-5 border-l border-gray-200 dark:border-surface-line ml-1.5">
        <Group
          nodes={nodes}
          path={path}
          mode={mode}
          projectSlug={projectSlug}
          childStates={childStates}
          childNames={childNames}
          sessionNames={sessionNames}
        />
      </ul>
    </li>
  );
}

function NodeRow({
  node,
  mode,
  projectSlug,
  childStates,
  childNames,
  sessionNames,
}: {
  node: RunnerTraceNode;
  mode: Props['mode'];
  projectSlug?: string;
  childStates?: Props['childStates'];
  childNames?: Props['childNames'];
  sessionNames?: Props['sessionNames'];
}) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const sessionLink = (sessionId: string) =>
    mode === 'live' && projectSlug ? (
      <Link
        to={`/project/${projectSlug}/session/${sessionId}`}
        className="min-w-0 text-blue-600 dark:text-blue-400 hover:underline break-words"
        aria-label={
          sessionNames?.get(sessionId)
            ? t('runnerHub.trace.openSession', { id: sessionNames.get(sessionId) })
            : t('runnerHub.work.openSession')
        }
      >
        {sessionNames?.get(sessionId) || t('runnerHub.trace.conversation')}
      </Link>
    ) : (
      <span className="text-gray-500 dark:text-gray-400 break-words">
        {t('runnerHub.trace.conversation')} {t('runnerHub.trace.mockSession')}
      </span>
    );

  if (node.kind === 'session') {
    return (
      <li
        className="flex items-center gap-1.5 text-sm text-gray-700 dark:text-gray-200 flex-wrap"
        data-testid="runner-trace-node"
        data-kind="session"
      >
        <MessageSquare className="w-3.5 h-3.5 flex-shrink-0 text-gray-400" aria-hidden="true" />
        <span>{t(`runnerHub.trace.session.${node.action}`)}</span>
        {sessionLink(node.sessionId)}
      </li>
    );
  }
  if (node.kind === 'session-saved') {
    return (
      <li
        className="flex items-center gap-1.5 text-sm text-gray-700 dark:text-gray-200 flex-wrap"
        data-testid="runner-trace-node"
        data-kind="session-saved"
      >
        <Tag className="w-3.5 h-3.5 flex-shrink-0 text-gray-400" aria-hidden="true" />
        <span className="min-w-0">{t('runnerHub.trace.saved', { name: node.name })}</span>
        {sessionLink(node.sessionId)}
      </li>
    );
  }
  if (node.kind === 'log') {
    return (
      <li
        className="flex items-start gap-1.5 text-sm text-gray-600 dark:text-gray-300"
        data-testid="runner-trace-node"
        data-kind="log"
      >
        <ScrollText className="w-3.5 h-3.5 mt-0.5 flex-shrink-0 text-gray-400" aria-hidden="true" />
        <span className="break-words min-w-0">
          {node.message}
          {node.messageTruncated && <span>…</span>}
        </span>
      </li>
    );
  }
  if (node.kind === 'child') {
    const childName = (mode === 'live' && childNames?.get(node.childInstanceId)) || node.scriptName;
    const childStatus = childStates?.get(node.childInstanceId);
    return (
      <li data-testid="runner-trace-node" data-kind="child">
        <div className="flex items-center gap-1.5 text-sm text-gray-700 dark:text-gray-200 flex-wrap">
          <ListOrdered className="w-3.5 h-3.5 flex-shrink-0 text-gray-400" aria-hidden="true" />
          <span className="[overflow-wrap:anywhere]">{t('runnerHub.trace.child', { name: childName })}</span>
          {mode === 'live' && childStatus && (
            <RunnerStateBadge state={childStatus.state} reason={childStatus.stateReason} />
          )}
          {mode === 'live' && projectSlug && (
            <Link
              to={`/project/${projectSlug}/runner/${node.childInstanceId}`}
              className="py-1 px-1.5 text-xs text-blue-600 dark:text-blue-400 hover:underline"
              aria-label={t('runnerHub.list.openDetail', { name: childName })}
              data-testid="runner-trace-child-link"
            >
              {t('runnerHub.trace.openChild')}
            </Link>
          )}
        </div>
        {node.nodes && node.nodes.length > 0 && (
          <div className="pl-3 sm:pl-5 border-l border-dashed border-gray-300 dark:border-surface-line ml-1.5 mt-1">
            <RunnerTraceTree
              nodes={node.nodes}
              mode={mode}
              projectSlug={projectSlug}
              sessionNames={sessionNames}
            />
          </div>
        )}
      </li>
    );
  }
  const summary =
    node.prompt.length > PROMPT_SUMMARY_CHARS
      ? `${node.prompt.slice(0, PROMPT_SUMMARY_CHARS)}…`
      : node.prompt;
  const failed = node.status === 'failed';
  // A call its conversation stopped is a hold someone meant, not a failure
  // (RU-15.2 v2 verify9) — the server records it as failed with this code.
  const stopped = failed && node.errorCode === TURN_STOPPED_CODE;
  return (
    <li className="text-sm" data-testid="runner-trace-node" data-kind="call">
      <div className="flex items-start gap-1.5 flex-wrap">
        <span
          className={`px-1.5 py-px rounded text-[11px] font-medium whitespace-nowrap ${
            stopped
              ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300'
              : failed
                ? 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'
                : 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'
          }`}
          data-testid="runner-trace-call-status"
          data-tone={stopped ? 'stopped' : node.status}
        >
          {t(`runnerHub.trace.status.${stopped ? 'stopped' : node.status}`)}
        </span>
        <span className="text-gray-800 dark:text-gray-100 break-words min-w-0 flex-1">
          {summary}
        </span>
      </div>
      <div className="flex items-center gap-2 flex-wrap text-xs text-gray-500 dark:text-gray-400 mt-0.5">
        {node.response !== undefined && (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="inline-flex items-center gap-0.5 text-blue-600 dark:text-blue-400 hover:underline"
          >
            {open ? (
              <ChevronDown className="w-3 h-3" aria-hidden="true" />
            ) : (
              <ChevronRight className="w-3 h-3" aria-hidden="true" />
            )}
            <span>{open ? t('runnerHub.trace.hideResponse') : t('runnerHub.trace.showResponse')}</span>
          </button>
        )}
      </div>
      {(node.errorCode || node.resends > 0 || (node.outcome && node.outcome !== 'fresh')) && (
        <details
          className="mt-1 text-xs text-gray-500 dark:text-gray-400"
          data-testid="runner-trace-diagnostics"
        >
          <summary className="cursor-pointer py-1">{t('runnerHub.trace.diagnostics')}</summary>
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-gray-50 p-2 dark:bg-surface-page">
            {node.errorCode && (
              <span
                className={`font-mono break-all ${stopped ? 'text-amber-700 dark:text-amber-300' : 'text-red-600 dark:text-red-400'}`}
              >
                {node.errorCode}
              </span>
            )}
            {node.resends > 0 && (
              <span>{t('runnerHub.trace.resends', { count: node.resends })}</span>
            )}
            {node.outcome && node.outcome !== 'fresh' && (
              <span>{t(`runnerHub.trace.outcome.${node.outcome}`)}</span>
            )}
          </div>
        </details>
      )}
      {open && node.response !== undefined && (
        <pre className="mt-1 p-2 rounded bg-gray-100 dark:bg-surface-page text-xs whitespace-pre-wrap break-words text-gray-800 dark:text-gray-200 max-h-64 overflow-auto">
          {node.response}
          {node.responseTruncated && <span>{`\n${t('runnerHub.trace.truncated')}`}</span>}
        </pre>
      )}
    </li>
  );
}
