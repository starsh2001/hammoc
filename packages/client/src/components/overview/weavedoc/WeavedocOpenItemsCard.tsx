/**
 * WeavedocOpenItemsCard - how much is waiting on a person, axis by axis (Epic 45, Story 45.4;
 * a summary since Story BS-57)
 *
 * Consistency is guaranteed by the machine; what is counted here is what only a person can rule
 * on (Epic 45 hard constraint 5). Since Story BS-57 the items themselves — open conflicts, the
 * human queue, waiting questions, open gaps — are cards on the board, ruled on there; this card
 * keeps one line per axis: its count, its ledger file and the way to the board. A zero-count axis
 * still keeps its line, because "checked that axis, it is empty" and "that axis is not on screen"
 * are different statements.
 *
 * The conflicts line is fail-closed and that is the load-bearing rule here. When
 * `.weavedoc-state/conflicts.json` cannot be read the server sends `conflicts: []` with
 * `conflictsState: 'unknown'`, and drawing that as "0" would undo the three-state gate Stories
 * 45.1–45.3 built. The count reads `?` and the line holds one notice, with the conflicts.json link
 * inside it (ISSUE-126).
 *
 * Counts come from `derived.openItems`, never from counting the arrays (SM Decision 4). The human
 * queue has no summed value and gaps split three ways — adding server-provided numbers is not a
 * re-count. Settled records (answered questions, accepted gaps) are not listed: they stay in their
 * ledger files, one click away (Story BS-57, owner ruling 4).
 *
 * The changelog delta stays here, folded: it is confirmed as a whole, not item by item, and only a
 * mine older than WeaveDoc 0.9.0 still has it. Its two confirmations launch a session already
 * carrying them (weavedocActions); the card itself writes nothing.
 */

import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ChevronRight, CircleDashed, Gavel, HelpCircle, History, ListChecks, Scale } from 'lucide-react';
import type { EngineProvider, WeavedocStatus } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import {
  WEAVEDOC_OPEN_SECTIONS,
  partitionQuestions,
  partitionGaps,
  weavedocArtifactPath,
  type WeavedocArtifactKind,
  type WeavedocOpenFocus,
  type WeavedocOpenSection,
} from '../../../utils/weavedocArtifacts.js';
import { deltaConfirmPrompt } from '../../../utils/weavedocActions.js';
import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';

interface WeavedocOpenItemsCardProps {
  data: WeavedocStatus;
  projectSlug: string;
  /** `null` is "no jump yet" — the page holds this axis, so it is never absent. */
  focus?: WeavedocOpenFocus | null;
  /** Dashboard engine override (MethodologyEngineSelect) — omitted = server chain. */
  engine?: EngineProvider;
}

type RunPrompt = (prompt: string) => void;

const SECTION_ICON: Record<WeavedocOpenSection, React.ComponentType<{ className?: string }>> = {
  conflicts: Scale,
  humanQueue: ListChecks,
  delta: History,
  questions: HelpCircle,
  gaps: CircleDashed,
};

/** The ledger file of each axis the board carries. */
const SECTION_LEDGER: Partial<Record<WeavedocOpenSection, { kind: WeavedocArtifactKind; label: string }>> = {
  conflicts: { kind: 'conflicts', label: 'overview.weavedocOpen.openConflicts' },
  humanQueue: { kind: 'verify', label: 'overview.weavedocOpen.openVerify' },
  questions: { kind: 'questions', label: 'overview.weavedocOpen.openQuestions' },
  gaps: { kind: 'gaps', label: 'overview.weavedocOpen.openGaps' },
};

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

function LedgerLink({ label, onClick, testId }: { label: string; onClick: () => void; testId: string }) {
  return (
    <button
      data-testid={testId}
      onClick={onClick}
      className="text-[11px] font-mono text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:underline cursor-pointer"
    >
      {label}
    </button>
  );
}

/** A confirmation the reader can pick — neither is primary (a blanket confirmation is a real claim). */
function ActionButton({ label, onClick, testId, title }: { label: string; onClick: () => void; testId: string; title?: string }) {
  return (
    <button
      data-testid={testId}
      onClick={onClick}
      title={title}
      className="text-[11px] px-2 py-0.5 rounded border border-gray-300 dark:border-surface-line bg-white dark:bg-surface-sunken text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle hover:border-gray-400 dark:hover:border-surface-line-hover cursor-pointer"
    >
      {label}
    </button>
  );
}

/** Verbatim text: mine bytes, rendered as bytes — no trim, no markdown. */
function Verbatim({ text }: { text: string }) {
  return <span className="min-w-0 whitespace-pre-wrap text-xs text-gray-700 dark:text-gray-200">{text}</span>;
}

function EmptyLine({ text, testId }: { text: string; testId: string }) {
  return (
    <p data-testid={testId} className="text-xs text-gray-500 dark:text-gray-400 py-1">
      {text}
    </p>
  );
}

function CountChip({ section, count }: { section: WeavedocOpenSection; count: number | null }) {
  return (
    <span
      data-testid={`weavedoc-open-count-${section}`}
      className={`text-[11px] px-1.5 py-0.5 rounded-full font-mono ${
        count === null
          ? 'bg-gray-200 dark:bg-surface-emphasis text-gray-600 dark:text-gray-300'
          : count > 0
            ? 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300'
            : 'bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-400'
      }`}
    >
      {count === null ? '?' : count}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Card
// ---------------------------------------------------------------------------

export function WeavedocOpenItemsCard({ data, projectSlug, focus, engine }: WeavedocOpenItemsCardProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const navigate = useNavigate();
  const cardRef = useRef<HTMLDivElement>(null);

  const { derived, machineState, changelog, verify, config } = data;
  const { openItems } = derived;
  const conflictsUnknown = machineState.conflictsState === 'unknown';

  const [deltaOpen, setDeltaOpen] = useState(false);
  // Which delta blocks are expanded — read-only views of the block's counted bullets.
  const [openDeltaBlocks, setOpenDeltaBlocks] = useState<Record<number, boolean>>({});

  // Dispatch first, navigate after: the send must survive a Back press during the transition.
  const run: RunPrompt = (prompt) => {
    const sessionId = startSessionWithPrompt({ projectSlug, prompt, engine });
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
  };
  const toBoard = () => navigate(`/project/${projectSlug}/board`);

  const questions = partitionQuestions(data.questions);
  const gaps = partitionGaps(data.gaps);

  const hqTotal =
    openItems.humanQueueOpen.userOnly +
    openItems.humanQueueOpen.recommended +
    openItems.humanQueueOpen.machine +
    openItems.humanQueueOpen.untagged;

  const sectionCount: Record<WeavedocOpenSection, number | null> = {
    conflicts: openItems.conflicts,
    humanQueue: hqTotal,
    delta: openItems.unconfirmedDeltaBlocks,
    questions: openItems.questions,
    gaps: openItems.gaps,
  };

  // The human-turn card jumps here only for the delta now (the other axes go to the board).
  // Seeded with the signal present at MOUNT: a card remounted by the version gate must not read
  // an old jump as a new one.
  const lastNonce = useRef<number | null>(focus?.nonce ?? null);
  useEffect(() => {
    if (!focus || focus.nonce === lastNonce.current) return;
    lastNonce.current = focus.nonce;
    if (focus.section === 'delta') setDeltaOpen(true);
    cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focus]);

  const open = (kind: WeavedocArtifactKind) => openFile(projectSlug, weavedocArtifactPath(config, kind));

  // The delta's body, unchanged since Story 45.4: the boundary, the two confirmations, the blocks.
  const deltaBody = (
    <div className="space-y-2">
      <div className="flex items-center gap-3 flex-wrap">
        <span
          data-testid="weavedoc-delta-boundary"
          className="text-[11px] text-gray-600 dark:text-gray-300"
        >
          {changelog.lastConfirmed === null
            ? t('overview.weavedocOpen.deltaNever')
            : t('overview.weavedocOpen.deltaSince', { date: changelog.lastConfirmed })}
        </span>
        <LedgerLink
          testId="weavedoc-open-file-changelog"
          label={t('overview.weavedocOpen.openChangelog')}
          onClick={() => open('changelog')}
        />
      </div>
      {/* Both confirmations, neither of them the default. A blanket
          confirmation is a real claim about work the reader may not have
          read, so it never sits alone and never reads as the quick path. */}
      {changelog.unconfirmedBlocks.length > 0 && (
        <div
          data-testid="weavedoc-delta-actions"
          className="flex flex-wrap items-center gap-1.5"
        >
          <ActionButton
            testId="weavedoc-delta-confirm-itemized"
            label={t('overview.weavedocOpen.deltaConfirmItemized')}
            title={t('overview.weavedocOpen.deltaConfirmItemizedHint')}
            onClick={() => run(deltaConfirmPrompt('itemized'))}
          />
          <ActionButton
            testId="weavedoc-delta-confirm-blanket"
            label={t('overview.weavedocOpen.deltaConfirmBlanket')}
            title={t('overview.weavedocOpen.deltaConfirmBlanketHint')}
            onClick={() => run(deltaConfirmPrompt('blanket'))}
          />
        </div>
      )}
      {changelog.unconfirmedBlocks.length === 0 ? (
        <EmptyLine
          testId="weavedoc-delta-empty"
          text={t('overview.weavedocOpen.deltaEmpty')}
        />
      ) : (
        // No cap and no pagination: forty blocks is a real mine's number.
        // A row EXPANDS into the block's counted bullets, verbatim — the
        // reading half of the review can happen right here (read-only;
        // recording the confirmation still belongs to the session). The
        // list can never disagree with the row's counts, because the
        // server ships exactly the bullets it counted.
        <ul className="space-y-1 max-h-72 overflow-y-auto pr-1">
          {changelog.unconfirmedBlocks.map((block, index) => {
            const summary = (
              <>
                {block.date !== '' && (
                  <span className="font-mono text-gray-500 dark:text-gray-400 flex-shrink-0">
                    {block.date}
                  </span>
                )}
                <span className="truncate">{block.heading}</span>
                <span className="flex-1" />
                <span className="text-[11px] text-gray-500 dark:text-gray-400 min-w-0">
                  {t('overview.weavedocOpen.deltaCounts', {
                    added: block.added,
                    edited: block.edited,
                    removed: block.removed,
                  })}
                  {/* Migrated-log line kind, file vocabulary (never
                      translated) — appended only when present so the row
                      count still covers every listed bullet. */}
                  {(block.superseded ?? 0) > 0 && <span>{` · superseded ${block.superseded}`}</span>}
                </span>
              </>
            );
            const rowClass = 'flex items-center gap-2 text-xs text-gray-700 dark:text-gray-200';
            // A heading-only block has nothing to unfold — it stays a
            // plain row rather than a button that opens onto nothing.
            if (block.entries.length === 0) {
              return (
                <li key={`${block.date}-${index}`}>
                  <div data-testid={`weavedoc-delta-block-${index}`} className={rowClass}>
                    {summary}
                  </div>
                </li>
              );
            }
            const isOpen = openDeltaBlocks[index] === true;
            return (
              <li key={`${block.date}-${index}`}>
                <button
                  data-testid={`weavedoc-delta-block-${index}`}
                  onClick={() =>
                    setOpenDeltaBlocks((prev) => ({ ...prev, [index]: !prev[index] }))
                  }
                  aria-expanded={isOpen}
                  className={`w-full text-left cursor-pointer ${rowClass}`}
                >
                  <ChevronRight
                    className={`w-3 h-3 flex-shrink-0 text-gray-400 dark:text-gray-500 transition-transform ${
                      isOpen ? 'rotate-90' : ''
                    }`}
                  />
                  {summary}
                </button>
                {isOpen && (
                  <ul
                    data-testid={`weavedoc-delta-block-body-${index}`}
                    className="mt-1 mb-1.5 ml-5 space-y-1"
                  >
                    {block.entries.map((entry, entryIndex) => (
                      <li key={entryIndex} className="flex items-start gap-2">
                        {/* File vocabulary, never translated — same rule
                            as the intake declarations. */}
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded font-mono flex-shrink-0 mt-0.5 ${
                            entry.kind === 'added'
                              ? 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300'
                              : entry.kind === 'removed'
                                ? 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300'
                                : 'bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-400'
                          }`}
                        >
                          {entry.kind}
                        </span>
                        <Verbatim text={entry.text} />
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );

  const axisLine = (section: WeavedocOpenSection, extra?: React.ReactNode) => {
    const Icon = SECTION_ICON[section];
    const count = sectionCount[section];
    const ledger = SECTION_LEDGER[section]!;
    return (
      <div key={section} data-testid={`weavedoc-open-section-${section}`} className="py-2">
        <div className="flex items-center gap-2 flex-wrap">
          <Icon className="w-4 h-4 text-gray-500 dark:text-gray-400 flex-shrink-0" />
          <span className="text-sm text-gray-800 dark:text-gray-100">{t(`overview.weavedocOpen.section.${section}`)}</span>
          <CountChip section={section} count={count} />
          <span className="flex-1" />
          <LedgerLink testId={`weavedoc-open-file-${ledger.kind}`} label={t(ledger.label)} onClick={() => open(ledger.kind)} />
          {/* The items are ruled on the board (Story BS-57) — offered while there is one to rule on. */}
          {count !== null && count > 0 && (
            <button
              data-testid={`weavedoc-open-board-${section}`}
              onClick={toBoard}
              className="text-[11px] px-2 py-0.5 rounded border border-gray-300 dark:border-surface-line bg-white dark:bg-surface-sunken text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle cursor-pointer"
            >
              {t('overview.weavedocOpen.openOnBoard')}
            </button>
          )}
        </div>
        {extra && <div className="mt-1.5 pl-6 space-y-1">{extra}</div>}
      </div>
    );
  };

  // The queue is one section of verify.md, and that file's header may say `escalated` while the
  // queue is empty — hiding it would let "0 open" read as "all clear" (SM Decision 9). `not-run`
  // (0.11.0) is a file a ruling created before any verify ran: "no verification yet".
  const verifyState =
    verify.status === 'not-run'
      ? [t('overview.weavedocOpen.hqNotRun')]
      : [
          verify.status,
          verify.round !== undefined ? t('overview.weavedocOpen.hqRound', { round: verify.round }) : undefined,
          verify.consecutivePasses !== undefined
            ? t('overview.weavedocOpen.hqPasses', { count: verify.consecutivePasses })
            : undefined,
        ].filter((part): part is string => part !== undefined);

  const lines: React.ReactNode[] = [];
  for (const section of WEAVEDOC_OPEN_SECTIONS) {
    switch (section) {
      case 'conflicts':
        lines.push(
          axisLine(
            'conflicts',
            conflictsUnknown && (
              <div
                data-testid="weavedoc-conflicts-unknown"
                className="rounded-lg border border-gray-300 dark:border-surface-line bg-gray-100/60 dark:bg-surface-sunken px-3 py-2 flex items-start gap-2"
              >
                <HelpCircle className="w-4 h-4 mt-0.5 flex-shrink-0 text-gray-500 dark:text-gray-400" />
                <p className="text-xs text-gray-600 dark:text-gray-300">{t('overview.weavedocOpen.conflictsUnknown')}</p>
              </div>
            ),
          ),
        );
        break;
      case 'humanQueue':
        lines.push(
          axisLine(
            'humanQueue',
            <div className="flex items-center gap-3 flex-wrap">
              {verifyState.length > 0 && (
                <span data-testid="weavedoc-verify-state" className="text-[11px] text-gray-600 dark:text-gray-300">
                  {t('overview.weavedocOpen.hqVerifyState')} · {verifyState.join(' · ')}
                </span>
              )}
              {/* The digest ledger of the same axis — opened, never parsed. */}
              <LedgerLink
                testId="weavedoc-open-file-verify-ledger"
                label={t('overview.weavedocOpen.openVerifyLedger')}
                onClick={() => open('verifyLedger')}
              />
            </div>,
          ),
        );
        break;
      case 'delta':
        // A one-pass (WeaveDoc 0.9.0+) runtime retired the review step — no axis there.
        if (changelog.confirmation === 'retired') break;
        lines.push(
          <div key="delta" data-testid="weavedoc-open-section-delta" className="py-2">
            <button
              data-testid="weavedoc-open-toggle-delta"
              onClick={() => setDeltaOpen((prev) => !prev)}
              aria-expanded={deltaOpen}
              className="w-full flex items-center gap-2 text-left cursor-pointer"
            >
              <History className="w-4 h-4 text-gray-500 dark:text-gray-400 flex-shrink-0" />
              <span className="text-sm text-gray-800 dark:text-gray-100">{t('overview.weavedocOpen.section.delta')}</span>
              <CountChip section="delta" count={sectionCount.delta} />
              <span className="flex-1" />
              <ChevronRight
                className={`w-4 h-4 text-gray-400 dark:text-gray-500 transition-transform ${deltaOpen ? 'rotate-90' : ''}`}
              />
            </button>
            {deltaOpen && (
              <div data-testid="weavedoc-open-body-delta" className="mt-2 pl-6">
                {deltaBody}
              </div>
            )}
          </div>,
        );
        break;
      case 'questions':
        // Not a pending ruling — a record the machine could not read, kept out of the count.
        lines.push(
          axisLine(
            'questions',
            questions.unrecognized.length > 0 && (
              <p data-testid="weavedoc-questions-unrecognized" className="text-[11px] text-amber-700 dark:text-amber-300">
                {t('overview.weavedocOpen.questionsUnrecognized', { count: questions.unrecognized.length })}
              </p>
            ),
          ),
        );
        break;
      case 'gaps':
        lines.push(
          axisLine(
            'gaps',
            (gaps.openLowConf.length > 0 || gaps.malformed.length > 0) && (
              <>
                {gaps.openLowConf.length > 0 && (
                  <p data-testid="weavedoc-gaps-low-conf" className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t('overview.weavedocOpen.gapsLowConf', { count: gaps.openLowConf.length })}
                  </p>
                )}
                {gaps.malformed.length > 0 && (
                  <p data-testid="weavedoc-gaps-malformed" className="text-[11px] text-amber-700 dark:text-amber-300">
                    {t('overview.weavedocOpen.gapsMalformed', { count: gaps.malformed.length })}
                  </p>
                )}
              </>
            ),
          ),
        );
        break;
    }
  }

  return (
    <div
      ref={cardRef}
      data-testid="weavedoc-open-card"
      className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5"
    >
      <div className="flex items-center gap-2 mb-1">
        <Gavel className="w-5 h-5 text-gray-600 dark:text-gray-300 flex-shrink-0" />
        <h2 className="font-semibold text-gray-900 dark:text-white truncate">{t('overview.weavedocOpen.title')}</h2>
      </div>
      <div className="divide-y divide-gray-200 dark:divide-surface-line">{lines}</div>
    </div>
  );
}
