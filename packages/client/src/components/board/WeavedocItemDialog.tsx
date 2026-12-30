/**
 * WeavedocItemDialog - where a WeaveDoc card is ruled on (Story BS-57)
 *
 * The dispositions moved here from the dashboard's open-items card (ISSUE-131) with the same
 * sentences: a conflict's five rulings (the two that name a winner inside the candidate they
 * name), an answer to a question, fill or accept on a gap, a ruling on a human-queue entry.
 *
 * The dialog still writes nothing. A button composes a prompt and hands it to the skill that
 * owns that artifact, in a new session; the mine's own single-writer CLI remains the only thing
 * that touches disk (Epic 45 hard constraint 1). So no button here is styled as a confirmation or
 * shows a success state — the work has been REQUESTED, and the session is where it happens.
 */

import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import type { BoardItem, EngineProvider, WeavedocConflict, WeavedocConflictCandidate } from '@hammoc/shared';
import {
  WEAVEDOC_CANDIDATE_RULINGS,
  WEAVEDOC_ENTRY_RULINGS,
  conflictRulingPrompt,
  gapDispositionPrompt,
  humanQueueRulingPrompt,
  questionAnswerPrompt,
} from '@hammoc/shared';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';
import { useFileStore } from '../../stores/fileStore';
import { startSessionWithPrompt } from '../../utils/startSessionWithPrompt';
import { WEAVEDOC_KIND_BADGE } from './constants';

type T = (key: string, options?: Record<string, unknown>) => string;
type RunPrompt = (prompt: string) => void;

interface WeavedocItemDialogProps {
  item: BoardItem | null;
  projectSlug: string | undefined;
  /** The board's run-engine pick — omitted = the server's default chain. */
  engine?: EngineProvider;
  onClose: () => void;
}

/**
 * A disposition the reader can pick. Deliberately understated chrome — these sit beside verbatim
 * mine text and must not out-shout it, and none of them is a recommendation: the machine never
 * picks (weavedoc-map step 5), so no variant of this button is primary.
 */
function ActionButton({
  label,
  onClick,
  testId,
  title,
  disabled = false,
}: {
  label: string;
  onClick: () => void;
  testId: string;
  title?: string;
  disabled?: boolean;
}) {
  return (
    <button
      data-testid={testId}
      onClick={onClick}
      title={title}
      disabled={disabled}
      className="text-[11px] px-2 py-0.5 rounded border border-gray-300 dark:border-surface-line bg-white dark:bg-surface-sunken text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle hover:border-gray-400 dark:hover:border-surface-line-hover cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-white dark:disabled:hover:bg-surface-sunken"
    >
      {label}
    </button>
  );
}

/** Verbatim text: mine bytes, rendered as bytes — no trim, no markdown. */
function Verbatim({ text, testId }: { text: string; testId?: string }) {
  return (
    <span data-testid={testId} className="min-w-0 whitespace-pre-wrap text-xs text-gray-700 dark:text-gray-200">
      {text}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Conflict
// ---------------------------------------------------------------------------

function Candidate({
  candidate,
  materialTitle,
  conflictId,
  index,
  run,
  t,
}: {
  candidate: WeavedocConflictCandidate;
  materialTitle?: string;
  conflictId: string;
  index: number;
  run: RunPrompt;
  t: T;
}) {
  // A dangling source keeps its id: the id alone is still the honest thing.
  const source = materialTitle === undefined ? candidate.source : `${candidate.source} · ${materialTitle}`;
  return (
    <div
      data-testid={`weavedoc-candidate-${conflictId}-${index}`}
      className="rounded-md border border-gray-200 dark:border-surface-line bg-white dark:bg-surface-sunken p-2.5"
    >
      <p className="text-sm text-gray-800 dark:text-gray-100 leading-snug">{candidate.claim}</p>
      <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] text-gray-500 dark:text-gray-400">
        <span className="min-w-0 font-mono">{source}</span>
        {candidate.location !== undefined && <span>{candidate.location}</span>}
        {(candidate.tags ?? []).map((tag, i) => (
          <span
            key={`${tag}-${i}`}
            className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-400"
          >
            {tag}
          </span>
        ))}
      </div>
      {candidate.quote !== undefined && (
        <div className="mt-1.5 rounded bg-gray-50 dark:bg-surface-well border border-gray-200 dark:border-surface-line-subtle p-2">
          <div className="text-[10px] uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-1">
            {t('overview.weavedocOpen.quoteLabel')}
          </div>
          <Verbatim text={candidate.quote} testId={`weavedoc-candidate-quote-${conflictId}-${index}`} />
        </div>
      )}
      {candidate.note !== undefined && <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1">{candidate.note}</p>}
      {/* The two rulings that name a WINNER sit inside the candidate they would name — under the
          entry with the other three they would leave the reader to say which side they meant. */}
      <div className="flex flex-wrap items-center gap-1.5 mt-2">
        {WEAVEDOC_CANDIDATE_RULINGS.map((ruling) => (
          <ActionButton
            key={ruling}
            testId={`weavedoc-conflict-ruling-${ruling}-${conflictId}-${index}`}
            label={t(`overview.weavedocOpen.ruling.${ruling}`)}
            title={t(`overview.weavedocOpen.rulingHint.${ruling}`)}
            onClick={() => run(conflictRulingPrompt({ conflictId, ruling, candidate }))}
          />
        ))}
      </div>
    </div>
  );
}

function ConflictBody({
  conflict,
  materialTitles,
  targetFiles,
  projectSlug,
  run,
  t,
}: {
  conflict: WeavedocConflict;
  materialTitles: Record<string, string>;
  targetFiles: Record<string, string>;
  projectSlug: string;
  run: RunPrompt;
  t: T;
}) {
  // Read at click time — nothing here re-renders on the file store.
  const openFile = (slug: string, file: string) => useFileStore.getState().requestFileNavigation(slug, file);
  return (
    <div data-testid={`weavedoc-conflict-${conflict.id}`} className="space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        {conflict.created !== undefined && (
          <span className="text-[11px] text-gray-500 dark:text-gray-400">
            {t('overview.weavedocOpen.conflictCreated', { date: conflict.created })}
          </span>
        )}
        <span className="text-[11px] text-red-700 dark:text-red-300">{t('overview.weavedocOpen.conflictRuling')}</span>
      </div>

      <div className="flex items-center gap-2 flex-wrap text-[11px] text-gray-600 dark:text-gray-300">
        <span>{t('overview.weavedocOpen.conflictTargets')}</span>
        {conflict.targets.length === 0 ? (
          <span
            data-testid={`weavedoc-conflict-undecided-${conflict.id}`}
            className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300"
          >
            {t('overview.weavedocOpen.conflictTargetsUndecided')}
          </span>
        ) : (
          conflict.targets.map((target) => {
            const file = targetFiles[target];
            return file === undefined ? (
              <span key={target} className="font-mono text-gray-500 dark:text-gray-400">
                {target}
              </span>
            ) : (
              <button
                key={target}
                onClick={() => openFile(projectSlug, file)}
                title={file}
                className="font-mono text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:underline cursor-pointer"
              >
                {target}
              </button>
            );
          })
        )}
      </div>

      {conflict.note !== undefined && <p className="text-[11px] text-gray-600 dark:text-gray-300">{conflict.note}</p>}

      <div className="space-y-1.5">
        {conflict.candidates.map((candidate, index) => (
          <Candidate
            key={`${candidate.source}-${index}`}
            candidate={candidate}
            materialTitle={materialTitles[candidate.source]}
            conflictId={conflict.id}
            index={index}
            run={run}
            t={t}
          />
        ))}
      </div>

      {/* The three rulings that act on the ENTRY. With the two inside each candidate this is the
          whole set of five weavedoc-map accepts — a reader shown four would read the fifth as
          unavailable. */}
      <div data-testid={`weavedoc-conflict-rulings-${conflict.id}`} className="flex flex-wrap items-center gap-1.5 pt-1">
        <span className="text-[11px] text-gray-600 dark:text-gray-300">{t('overview.weavedocOpen.rulingPrompt')}</span>
        {WEAVEDOC_ENTRY_RULINGS.map((ruling) => (
          <ActionButton
            key={ruling}
            testId={`weavedoc-conflict-ruling-${ruling}-${conflict.id}`}
            label={t(`overview.weavedocOpen.ruling.${ruling}`)}
            title={t(`overview.weavedocOpen.rulingHint.${ruling}`)}
            onClick={() => run(conflictRulingPrompt({ conflictId: conflict.id, ruling }))}
          />
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Question · gap · human queue
// ---------------------------------------------------------------------------

/**
 * The answer is composed HERE and carried into the session, because a question read on one
 * screen and answered on another is answered from memory. What is typed goes into a prompt,
 * never onto disk: an answer is evidence, and gather is what turns it into a user-answer material.
 */
function QuestionBody({ text, run, t }: { text: string; run: RunPrompt; t: T }) {
  const [draft, setDraft] = useState('');
  return (
    <div className="space-y-2">
      <Verbatim text={text} testId="weavedoc-item-text" />
      <textarea
        data-testid="weavedoc-question-answer-input"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={4}
        placeholder={t('overview.weavedocOpen.questionAnswerPlaceholder')}
        title={t('overview.weavedocOpen.questionAnswerHint')}
        className="w-full text-xs rounded-md border border-gray-300 dark:border-surface-line bg-white dark:bg-surface-sunken text-gray-800 dark:text-gray-100 px-2 py-1.5 resize-y"
      />
      <ActionButton
        testId="weavedoc-question-answer-send"
        label={t('overview.weavedocOpen.questionAnswerSend')}
        disabled={draft.trim() === ''}
        onClick={() => run(questionAnswerPrompt(text, draft))}
      />
    </div>
  );
}

/**
 * Fill or accept — the pair `weavedoc-gaps` closes every gap with. A weak signal (conf: low) gets
 * the same pair: confidence describes how sure the detector is, not which dispositions are legal.
 */
function GapBody({ item, run, t }: { item: BoardItem; run: RunPrompt; t: T }) {
  const detail = item.weavedoc!;
  const text = detail.text ?? '';
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        {detail.gapKind !== undefined && (
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-400 flex-shrink-0 mt-0.5">
            {detail.gapKind}
          </span>
        )}
        {detail.gapConf !== undefined && (
          <span className="text-[10px] font-mono text-gray-400 dark:text-gray-500 flex-shrink-0 mt-0.5">{detail.gapConf}</span>
        )}
        <Verbatim text={text} testId="weavedoc-item-text" />
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <ActionButton
          testId="weavedoc-gap-fill"
          label={t('overview.weavedocOpen.gapFill')}
          title={t('overview.weavedocOpen.gapFillHint')}
          onClick={() => run(gapDispositionPrompt(text, 'fill'))}
        />
        <ActionButton
          testId="weavedoc-gap-accept"
          label={t('overview.weavedocOpen.gapAccept')}
          title={t('overview.weavedocOpen.gapAcceptHint')}
          onClick={() => run(gapDispositionPrompt(text, 'accept'))}
        />
      </div>
    </div>
  );
}

/** Ownership says who MAY rule — shown, never merged; the ruling is per entry. */
function HumanQueueBody({ item, run, t }: { item: BoardItem; run: RunPrompt; t: T }) {
  const detail = item.weavedoc!;
  const text = detail.text ?? '';
  return (
    <div className="space-y-2">
      {detail.ownership !== undefined && (
        <p data-testid="weavedoc-hq-ownership" className="text-[11px] text-gray-600 dark:text-gray-300">
          {t(`board:weavedoc.ownership.${detail.ownership}`)}
        </p>
      )}
      <Verbatim text={text} testId="weavedoc-item-text" />
      {/* Named in the bundled `weavedoc status` words: the line shows the word, the label says what it is. */}
      {detail.undeclaredState && (
        <p data-testid="weavedoc-hq-undeclared" className="text-[11px] text-amber-700 dark:text-amber-400">
          {t('overview.weavedocOpen.hqUndeclaredState')}
        </p>
      )}
      <ActionButton
        testId="weavedoc-hq-rule"
        label={t('overview.weavedocOpen.hqRule')}
        title={t('overview.weavedocOpen.hqRuleHint')}
        onClick={() => run(humanQueueRulingPrompt(text, detail.file))}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------

export function WeavedocItemDialog({ item, projectSlug, engine, onClose }: WeavedocItemDialogProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const open = item !== null && item.weavedoc !== undefined && projectSlug !== undefined;
  useOverlayEscape(open, onClose);
  if (!open) return null;
  const detail = item.weavedoc!;

  // Dispatch first, navigate after — the send must survive a Back press during the transition.
  const run: RunPrompt = (prompt) => {
    const sessionId = startSessionWithPrompt({ projectSlug, prompt, engine });
    onClose();
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
  };
  const kindBadge = WEAVEDOC_KIND_BADGE[detail.kind];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t(`board:category.${detail.kind}`)}
      data-testid="weavedoc-item-dialog"
    >
      <div className="absolute inset-0 bg-black/50" onClick={onClose} aria-hidden="true" />
      <div className="relative w-full max-w-xl max-h-[85vh] flex flex-col bg-white dark:bg-surface-raised rounded-lg shadow-xl">
        <div className="flex items-center gap-2 px-4 py-3 border-b border-gray-300 dark:border-surface-line">
          <span className={`text-xs font-mono font-semibold px-1.5 py-0.5 rounded flex-shrink-0 ${kindBadge.className}`}>
            {kindBadge.label}
          </span>
          <h2 className="text-base font-semibold text-gray-900 dark:text-white truncate min-w-0">
            {detail.conflict ? (
              <span className="font-mono">{detail.conflict.id}</span>
            ) : (
              t(`board:category.${detail.kind}`)
            )}
          </h2>
          <button
            data-testid="weavedoc-item-open-ledger"
            onClick={() => {
              onClose();
              useFileStore.getState().requestFileNavigation(projectSlug, detail.file);
            }}
            title={detail.file}
            className="ml-auto px-2 py-1 text-xs text-blue-600 dark:text-blue-400 hover:bg-gray-100 dark:hover:bg-surface-subtle rounded transition-colors flex-shrink-0 whitespace-nowrap"
          >
            {t('board:weavedoc.openLedger')}
          </button>
          <button
            onClick={onClose}
            className="p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 rounded transition-colors flex-shrink-0"
            aria-label={t('button.close')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        {/* Keyed by the item: another card's dialog starts with an empty answer box. */}
        <div key={item.id} className="p-4 overflow-y-auto">
          {detail.kind === 'conflict' && detail.conflict && (
            <ConflictBody
              conflict={detail.conflict}
              materialTitles={detail.materialTitles ?? {}}
              targetFiles={detail.targetFiles ?? {}}
              projectSlug={projectSlug}
              run={run}
              t={t}
            />
          )}
          {detail.kind === 'question' && <QuestionBody text={detail.text ?? ''} run={run} t={t} />}
          {detail.kind === 'gap' && <GapBody item={item} run={run} t={t} />}
          {detail.kind === 'humanQueue' && <HumanQueueBody item={item} run={run} t={t} />}
        </div>
      </div>
    </div>
  );
}
