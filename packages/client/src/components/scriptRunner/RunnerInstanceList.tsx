/**
 * Hub instance list (Story 54.3, AC1) — root instances newest first, split
 * into the trees still in progress and the ended ones (completed / aborted
 * root); each child tree folded under its root ("하위 N개" toggle; children
 * follow their parent by depth). Row = display name · state badge · one-line
 * state reason · creation time; a click opens the instance detail. Ended
 * trees are kept until the user deletes them — one by one, or all at once.
 */

import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ChevronDown, ChevronRight, ScrollText, Trash2 } from 'lucide-react';
import type { RunnerInstanceRow } from '@hammoc/shared';
import { ConfirmModal } from '../ConfirmModal';
import { ApiError } from '../../services/api/client';
import { scriptRunnerApi } from '../../services/api/scriptRunner';
import {
  RunnerAutoResumeNote,
  RunnerInterjectionNote,
  RunnerStateBadge,
  RunnerTime,
  RunnerWaitingForDiskNote,
  RunnerWaitingForTurnSlotNote,
  isEndedState,
  runnerStopReasonText,
  toastRunnerError,
} from './runnerUi';

interface Props {
  projectSlug: string;
  instances: RunnerInstanceRow[];
  /** A deletion landed (the broadcast refetches too; this is the caller's own). */
  onDeleted?: () => void;
}

/** What the confirmation is about: one tree, or every ended tree. */
type DeleteTarget = { kind: 'one'; row: RunnerInstanceRow } | { kind: 'ended' };

function descendantsOf(rootId: string, byParent: Map<string, RunnerInstanceRow[]>): RunnerInstanceRow[] {
  const out: RunnerInstanceRow[] = [];
  const walk = (id: string) => {
    for (const child of byParent.get(id) ?? []) {
      out.push(child);
      walk(child.instanceId);
    }
  };
  walk(rootId);
  return out;
}

/** An ended true root (a child shown as a root because its parent is gone
 * is not one). */
const isEndedRoot = (row: RunnerInstanceRow) => isEndedState(row.state) && row.rootInstanceId === undefined;

/** Only an ended true root is deletable (with its tree), and only when the
 * server has not marked it as one it keeps — a member still running, or a
 * conversation or a lock the tree holds (RU-15.2 v2 #19). The mark is the
 * server's own delete judgement; a change after the list was read still
 * comes back as a refusal. */
const isDeletable = (row: RunnerInstanceRow) => isEndedRoot(row) && row.deleteBlocked !== true;

/** The server refused the delete because the tree is not deletable. Told
 * by the error code, not the status: a move of the project in progress is a
 * 409 too (PROJECT_RELOCATING), for a different reason (RU-15.2 v2 #19). */
const TREE_REFUSAL_CODE = 'SCRIPT_RUNNER_INVALID_STATE';
const isDeleteRefusal = (err: unknown) => err instanceof ApiError && err.code === TREE_REFUSAL_CODE;

/** The server gave a reason of its own: an error body with its code. A reply
 * without one (a proxy's 502 page while the server is down) is marked
 * UNKNOWN_ERROR by the API client and is a failed request, like no reply at
 * all (RU-15.2 v2 verify16 C). */
const isServerRefusal = (err: unknown): err is ApiError => err instanceof ApiError && err.code !== 'UNKNOWN_ERROR';

export function RunnerInstanceList({ projectSlug, instances, onDeleted }: Props) {
  const { t } = useTranslation('common');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleting, setDeleting] = useState(false);

  const { active, ended, byParent } = useMemo(() => {
    const byParent = new Map<string, RunnerInstanceRow[]>();
    const roots: RunnerInstanceRow[] = [];
    const ids = new Set(instances.map((r) => r.instanceId));
    for (const row of instances) {
      // A child whose parent is gone from the list still shows — as a root.
      if (row.parentInstanceId && ids.has(row.parentInstanceId)) {
        const list = byParent.get(row.parentInstanceId) ?? [];
        list.push(row);
        byParent.set(row.parentInstanceId, list);
      } else {
        roots.push(row);
      }
    }
    roots.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return {
      active: roots.filter((r) => !isEndedState(r.state)),
      ended: roots.filter((r) => isEndedState(r.state)),
      byParent,
    };
  }, [instances]);

  if (instances.length === 0) {
    return (
      <p className="text-sm text-gray-500 dark:text-gray-400 py-6 text-center" data-testid="runner-instances-empty">
        {t('runnerHub.list.empty')}
      </p>
    );
  }

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const deletableEnded = ended.filter(isDeletable);
  const keptEnded = ended.filter((r) => isEndedRoot(r) && r.deleteBlocked === true).length;

  const confirmDelete = async () => {
    const target = deleteTarget;
    setDeleteTarget(null);
    if (!target) return;
    setDeleting(true);
    try {
      if (target.kind === 'one') {
        try {
          await scriptRunnerApi.deleteInstance(projectSlug, target.row.instanceId);
          toast.success(t('runnerHub.list.deleted'));
        } catch (err) {
          toastRunnerError(err, t);
        }
        return;
      }
      // Left over: a tree that changed between the list and its delete (the
      // server refuses it as not deletable), a delete the server refused for
      // another reason (its own message says why — e.g. the project is being
      // moved), or a request the server did not answer — told apart by the
      // reply. Other refusals are told once per reason (its code): a message
      // may name the run, so it differs row by row.
      let refused = 0;
      let failed = 0;
      const otherRefusals = new Map<string, ApiError>();
      for (const row of deletableEnded) {
        try {
          await scriptRunnerApi.deleteInstance(projectSlug, row.instanceId);
        } catch (err) {
          if (isDeleteRefusal(err)) refused++;
          else if (isServerRefusal(err)) {
            if (!otherRefusals.has(err.code)) otherRefusals.set(err.code, err);
          } else failed++;
        }
      }
      if (refused > 0) toast.error(t('runnerHub.list.deleteEndedPartial', { count: refused }));
      for (const err of otherRefusals.values()) toastRunnerError(err, t);
      if (failed > 0) toast.error(t('runnerHub.list.deleteEndedFailed', { count: failed }));
      if (refused === 0 && failed === 0 && otherRefusals.size === 0) toast.success(t('runnerHub.list.deletedEnded'));
    } finally {
      setDeleting(false);
      onDeleted?.();
    }
  };

  const renderTree = (root: RunnerInstanceRow) => {
    const children = descendantsOf(root.instanceId, byParent);
    const isOpen = expanded.has(root.instanceId);
    return (
      <li key={root.instanceId}>
        <InstanceRow
          projectSlug={projectSlug}
          row={root}
          indent={0}
          onDelete={isDeletable(root) ? () => setDeleteTarget({ kind: 'one', row: root }) : undefined}
          deleteDisabled={deleting}
        />
        {children.length > 0 && (
          <button
            type="button"
            onClick={() => toggle(root.instanceId)}
            aria-expanded={isOpen}
            className="mt-0.5 ml-1 inline-flex items-center gap-1 px-1 py-1.5 text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
          >
            {isOpen ? <ChevronDown className="w-3 h-3" aria-hidden="true" /> : <ChevronRight className="w-3 h-3" aria-hidden="true" />}
            <span>{isOpen ? t('runnerHub.list.hideChildren') : t('runnerHub.list.showChildren', { count: children.length })}</span>
          </button>
        )}
        {isOpen && (
          <ul className="mt-1 space-y-1">
            {children.map((child) => (
              <li key={child.instanceId}>
                <InstanceRow projectSlug={projectSlug} row={child} indent={child.depth ?? 1} />
              </li>
            ))}
          </ul>
        )}
      </li>
    );
  };

  const groupTitle = 'text-xs font-semibold text-gray-500 dark:text-gray-400';

  return (
    <div className="space-y-5" data-testid="runner-instance-list">
      <section className="space-y-2" data-testid="runner-group-active">
        <h3 className={groupTitle}>{t('runnerHub.list.active', { count: active.length })}</h3>
        {active.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('runnerHub.list.noActive')}</p>
        ) : (
          <ul className="space-y-2">{active.map(renderTree)}</ul>
        )}
      </section>
      <section className="space-y-2" data-testid="runner-group-ended">
        <div className="flex items-center gap-2">
          <h3 className={groupTitle}>{t('runnerHub.list.ended', { count: ended.length })}</h3>
          {deletableEnded.length > 0 && (
            <button
              type="button"
              onClick={() => setDeleteTarget({ kind: 'ended' })}
              disabled={deleting}
              className="ml-auto inline-flex items-center gap-1 px-2 py-1 rounded text-xs border border-gray-300 dark:border-surface-line text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle disabled:opacity-50"
              data-testid="runner-delete-ended"
            >
              <Trash2 className="w-3 h-3" aria-hidden="true" />
              {t('runnerHub.list.deleteEnded')}
            </button>
          )}
        </div>
        {ended.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('runnerHub.list.noEnded')}</p>
        ) : (
          <ul className="space-y-2">{ended.map(renderTree)}</ul>
        )}
      </section>
      <ConfirmModal
        isOpen={deleteTarget !== null}
        title={t(deleteTarget?.kind === 'ended' ? 'runnerHub.list.deleteEndedConfirmTitle' : 'runnerHub.list.deleteConfirmTitle')}
        message={
          deleteTarget?.kind === 'one'
            ? t('runnerHub.list.deleteConfirmMessage', { name: deleteTarget.row.displayName })
            : keptEnded > 0
              ? `${t('runnerHub.list.deleteEndedConfirmMessage', { count: deletableEnded.length })} ${t('runnerHub.list.deleteEndedSkipped', { count: keptEnded })}`
              : t('runnerHub.list.deleteEndedConfirmMessage', { count: deletableEnded.length })
        }
        confirmText={t('runnerHub.list.delete')}
        variant="danger"
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}

function InstanceRow({
  projectSlug,
  row,
  indent,
  onDelete,
  deleteDisabled,
}: {
  projectSlug: string;
  row: RunnerInstanceRow;
  indent: number;
  onDelete?: () => void;
  deleteDisabled?: boolean;
}) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  return (
    <div className="flex items-stretch gap-1" style={indent > 0 ? { paddingLeft: `${Math.min(indent, 4) * 0.75}rem` } : undefined}>
      <button
        type="button"
        onClick={() => navigate(`/project/${projectSlug}/runner/${row.instanceId}`)}
        className="flex-1 min-w-0 text-left p-3 rounded-lg border border-gray-300 dark:border-surface-line bg-gray-50 dark:bg-surface-raised hover:border-blue-500 dark:hover:border-blue-400 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
        aria-label={t('runnerHub.list.openDetail', { name: row.displayName })}
        data-testid="runner-instance-row"
        data-instance-id={row.instanceId}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-medium text-sm text-gray-900 dark:text-gray-100 truncate min-w-0">{row.displayName}</span>
          <RunnerStateBadge state={row.state} reason={row.stateReason} />
          <span className="ml-auto text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap hidden sm:inline!">
            <RunnerTime iso={row.createdAt} />
          </span>
        </div>
        {row.stateReason && (
          <p className="mt-1 text-xs text-gray-600 dark:text-gray-300 truncate" title={runnerStopReasonText(row.stateReason, t)}>
            {runnerStopReasonText(row.stateReason, t)}
          </p>
        )}
        {row.interjectionHeld && (
          <p className="mt-1">
            <RunnerInterjectionNote row={row} />
          </p>
        )}
        {row.autoResume && (
          <p className="mt-1">
            <RunnerAutoResumeNote autoResume={row.autoResume} />
          </p>
        )}
        {row.waitingForDisk && row.waitingForDisk.length > 0 && (
          <p className="mt-1">
            <RunnerWaitingForDiskNote volumes={row.waitingForDisk} />
          </p>
        )}
        {row.waitingForTurnSlot && (
          <p className="mt-1">
            <RunnerWaitingForTurnSlotNote cap={row.waitingForTurnSlot.cap} />
          </p>
        )}
        {row.deleteBlocked && isEndedRoot(row) && (
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400" data-testid="runner-instance-delete-blocked">
            {t('runnerHub.list.deleteBlocked')}
          </p>
        )}
        {row.lastLog && (
          <p className="mt-1 flex items-center gap-1 text-xs text-gray-600 dark:text-gray-300 min-w-0" title={row.lastLog} data-testid="runner-instance-last-log">
            <ScrollText className="w-3 h-3 flex-shrink-0 text-gray-400" aria-hidden="true" />
            <span className="truncate min-w-0">{row.lastLog}</span>
          </p>
        )}
        <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400 sm:hidden">
          <RunnerTime iso={row.createdAt} />
        </p>
      </button>
      {onDelete && (
        <button
          type="button"
          onClick={onDelete}
          disabled={deleteDisabled}
          className="flex-shrink-0 px-2 rounded-lg text-gray-400 dark:text-gray-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
          aria-label={t('runnerHub.list.deleteLabel', { name: row.displayName })}
          data-testid="runner-instance-delete"
        >
          <Trash2 className="w-4 h-4" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
