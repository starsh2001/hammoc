/**
 * How a refused relocation request reads — its header, its blockers with their remedies and a
 * tool reason in the user's language (Story BS-35). Shared by the move dialog and the unfinished-
 * move banner, so an undo refused in either place names the same reason (RU-09.2.1 v2 #24).
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle } from 'lucide-react';
import type { RelocationBlocker, RelocationKind, RelocationRejectionDetails } from '@hammoc/shared';

/** Which request a refusal answers — a move (preview / apply) or an undo. */
export type RefusalContext = 'move' | 'undo';

export interface RelocationRefusal {
  rejected: string;
  details?: RelocationRejectionDetails;
}

/** What a move's steps (the tool's op kinds) and an undo's (its step types) are worded by (RU-09.1.1 v2 #68). */
const STEP_KINDS: Record<RelocationKind, ReadonlySet<string>> = {
  apply: new Set(['move-dir', 'rename', 'rewrite', 'remove', 'sqlite', 'exec']),
  undo: new Set(['move', 'rename', 'replace', 'sqlite', 'remove', 'exec']),
};

/** Blocker reasons whose move remedy says "preview again"; an undo has no preview step. */
const UNDO_REMEDY_REASONS: ReadonlySet<RelocationBlocker['reason']> = new Set(['tool-blocked', 'active-turns']);

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[u]}`;
}

export function useRelocationText() {
  const { t } = useTranslation('common');

  /**
   * A tool code in the user's language. A generic failure's text keeps the tool's own message as
   * its detail — the OS error and file name are the only clue left (RU-09.2.1 v2 #23). `n`: how
   * many files one note stands for (an undo's "kept" notes, told once — RU-09.1.1 v2 #66).
   */
  const noteText = (code: string, message: string, path?: string, n?: number) =>
    t(`relocation.code.${code}`, { defaultValue: message, path: path ?? '', detail: message, n: n ?? 1 });

  // An undo refusal shares the move's rejection kinds and blocker reasons, but its header
  // and the remedies that say "preview again" must speak of undoing (RU-09.2.1 v2 #22).
  const describeRejection = (r: RelocationRefusal, context: RefusalContext = 'move'): string => {
    const d = r.details;
    switch (r.rejected) {
      case 'invalid-path':
        return t(`relocation.pathError.${d?.code ?? 'unknown'}`, { defaultValue: d?.message ?? t('relocation.pathError.unknown') });
      case 'self-protected':
        return t('relocation.rejected.selfProtected', { path: d?.path ?? '' });
      case 'confirmation-required':
        return t('relocation.rejected.confirmationRequired');
      case 'not-found':
        return t('relocation.rejected.notFound');
      case 'not-undoable':
        // A records-only move's undo would split the records from the folder again (RU-09.1.1 v2 #35).
        return t(d?.code === 'RECORDS_ONLY' ? 'relocation.rejected.recordsOnly' : d?.code === 'ENGINE_NAME_RENAME' ? 'relocation.rejected.engineNameRename' : 'relocation.rejected.notUndoable');
      case 'blocked':
        return t(context === 'undo' ? 'relocation.rejected.undoBlocked' : 'relocation.rejected.blocked');
      default:
        return d?.code ? noteText(d.code, d.message ?? d.code) : t('relocation.rejected.planFailed');
    }
  };

  const remedyText = (reason: RelocationBlocker['reason'], context: RefusalContext) =>
    t(context === 'undo' && UNDO_REMEDY_REASONS.has(reason) ? `relocation.undoRemedy.${reason}` : `relocation.remedy.${reason}`);

  /**
   * A running step in the user's language, by what the tool says it does — never the tool's own
   * label, an English log line with its separators fixed to `\` (RU-09.1.1 v2 #68).
   */
  const stepText = (kind: RelocationKind, step: { provider?: string; stepKind?: string }) => {
    const known = step.stepKind === 'rewrite-whole' ? 'rewrite' : step.stepKind;
    const action = known && STEP_KINDS[kind].has(known) ? t(`relocation.progress.action.${kind}.${known}`) : t('relocation.progress.working');
    if (!step.provider || step.provider === 'repo') return action;
    return t('relocation.progress.stepOf', { provider: t(`relocation.provider.${step.provider}`, { defaultValue: step.provider }), action });
  };

  return { noteText, describeRejection, remedyText, stepText };
}

interface RelocationBlockerListProps {
  blockers: RelocationBlocker[];
  context?: RefusalContext;
  /** Extra control under one blocker (the dialog's undo of an unfinished move). */
  renderAction?: (blocker: RelocationBlocker) => ReactNode;
}

export function RelocationBlockerList({ blockers, context = 'move', renderAction }: RelocationBlockerListProps) {
  const { t } = useTranslation('common');
  const { noteText, remedyText } = useRelocationText();
  return (
    <ul className="flex flex-col gap-2" data-testid="relocation-blockers">
      {blockers.map((b, i) => (
        <li key={`${b.reason}-${i}`} className="rounded-md border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-900/20 p-2 text-sm">
          <div className="flex items-start gap-1.5 text-red-700 dark:text-red-300">
            <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
            <span className="min-w-0">
              {b.reason === 'tool-blocked'
                ? noteText(b.code ?? '', b.message ?? '')
                : t(`relocation.blocker.${b.reason}`, {
                    n: b.count ?? 0,
                    required: formatBytes(b.requiredBytes ?? 0),
                    available: formatBytes(b.availableBytes ?? 0),
                  })}
            </span>
          </div>
          <p className="mt-1 pl-5 text-xs text-gray-600 dark:text-gray-300">{remedyText(b.reason, context)}</p>
          {renderAction?.(b)}
        </li>
      ))}
    </ul>
  );
}
