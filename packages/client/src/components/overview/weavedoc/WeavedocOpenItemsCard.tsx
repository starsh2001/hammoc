/**
 * WeavedocOpenItemsCard - the five things waiting on a person (Epic 45, Story 45.4)
 *
 * Consistency is guaranteed by the machine; what is collected here is what only
 * a person can rule on (Epic 45 hard constraint 5). Five axes — conflicts, the
 * verify human queue, the unconfirmed changelog delta, questions and gaps — live
 * as five COLLAPSED disclosures inside one card rather than five cards: a real
 * mine carries forty unconfirmed delta blocks, and a section list opened by
 * default buries everything under it (SM Decision 2). A zero-count section still
 * keeps its row, because "checked that axis, it is empty" and "that axis is not
 * on screen" are different statements.
 *
 * The conflicts section is fail-closed and that is the load-bearing rule here.
 * When `.weavedoc-state/conflicts.json` cannot be read the server sends
 * `conflicts: []` with `conflictsState: 'unknown'`, so this section is
 * STRUCTURALLY empty — and drawing that emptiness as an ordinary "nothing to
 * rule on" would undo, on the detail screen, the three-state gate Stories 45.1,
 * 45.2 and 45.3 each built one layer of. The count reads `?` and the body holds
 * one notice: no list, no empty state, no "0". The notice does carry the
 * conflicts.json link (ISSUE-126) — naming a file we could not read while
 * offering no way to open it leaves the reader stranded exactly where they most
 * want that file — but the link sits INSIDE the notice, so what the section
 * still refuses to draw is a second thing beside it.
 *
 * Section counts come from `derived.openItems`, never from counting the arrays
 * (SM Decision 4). Two axes need arithmetic on top — the human queue has no
 * summed value and gaps split three ways — and adding server-provided numbers is
 * not a re-count; what is forbidden is measuring a collection the census already
 * measured. A section header therefore counts NARROWLY (waiting questions, gaps
 * minus weak signals) and the body separates the rest, exactly as the human-turn
 * card does.
 *
 * EVERY OPEN ITEM CARRIES ITS DISPOSITIONS (ISSUE-131). Until then all five
 * sections were read-only, so the card could tell a reader what was waiting and
 * then strand them: the next step was to open a session and invent the right
 * sentence, which is the one thing a dashboard is supposed to remove. Each
 * disposition now launches a session already carrying it (see weavedocActions) —
 * the ruling on a conflict, the ownership call on a queue entry, the blanket or
 * block-by-block confirmation of the delta, an answer to a question, fill or
 * accept on a gap.
 *
 * The dashboard still writes nothing. A button composes a prompt and hands it to
 * the skill that owns that artifact; the mine's own single-writer CLI remains
 * the only thing that touches disk (Epic 45 hard constraint 1). Which is also
 * why no button here is styled as a confirmation or shows a success state — the
 * work has not happened when the click ends, it has been REQUESTED, and the
 * session it opens is where it either happens or does not.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  ChevronRight,
  CircleDashed,
  Gavel,
  HelpCircle,
  History,
  ListChecks,
  Scale,
} from 'lucide-react';
import type {
  EngineProvider,
  WeavedocConflict,
  WeavedocConflictCandidate,
  WeavedocMaterial,
  WeavedocStatus,
} from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import {
  WEAVEDOC_OPEN_SECTIONS,
  partitionGaps,
  partitionHumanQueue,
  partitionQuestions,
  weavedocArtifactPath,
  type WeavedocArtifactKind,
  type WeavedocOpenFocus,
  type WeavedocOpenSection,
} from '../../../utils/weavedocArtifacts.js';
import {
  WEAVEDOC_CANDIDATE_RULINGS,
  WEAVEDOC_ENTRY_RULINGS,
  conflictRulingPrompt,
  deltaConfirmPrompt,
  gapDispositionPrompt,
  humanQueueRulingPrompt,
  questionAnswerPrompt,
  weavedocHumanQueueFile,
} from '../../../utils/weavedocActions.js';
import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';

interface WeavedocOpenItemsCardProps {
  data: WeavedocStatus;
  projectSlug: string;
  /** `null` is "no jump yet" — the page holds this axis, so it is never absent. */
  focus?: WeavedocOpenFocus | null;
  /** Dashboard engine override (MethodologyEngineSelect) — omitted = server chain. */
  engine?: EngineProvider;
}

/**
 * Hands a composed prompt to a fresh session. Every disposition on this card
 * goes through one of these, so the launch idiom (dispatch now, navigate after —
 * a Back press must not cancel the send) lives in exactly one place.
 */
type RunPrompt = (prompt: string) => void;

const SECTION_ICON: Record<
  WeavedocOpenSection,
  React.ComponentType<{ className?: string }>
> = {
  conflicts: Scale,
  humanQueue: ListChecks,
  delta: History,
  questions: HelpCircle,
  gaps: CircleDashed,
};

const HQ_GROUPS = ['userOnly', 'recommended', 'machine', 'untagged'] as const;

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

function LedgerLink({
  label,
  onClick,
  testId,
}: {
  label: string;
  onClick: () => void;
  testId: string;
}) {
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

/**
 * A disposition the reader can pick. Deliberately understated chrome — these sit
 * beside verbatim mine text and must not out-shout it, and none of them is a
 * recommendation: the machine never picks (weavedoc-map step 5), so no variant
 * of this button is primary.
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
    <span
      data-testid={testId}
      className="min-w-0 whitespace-pre-wrap text-xs text-gray-700 dark:text-gray-200"
    >
      {text}
    </span>
  );
}

function EmptyLine({ text, testId }: { text: string; testId: string }) {
  return (
    <p data-testid={testId} className="text-xs text-gray-500 dark:text-gray-400 py-1">
      {text}
    </p>
  );
}

// ---------------------------------------------------------------------------
// Conflicts
// ---------------------------------------------------------------------------

function Candidate({
  candidate,
  material,
  conflictId,
  index,
  run,
  t,
}: {
  candidate: WeavedocConflictCandidate;
  material?: WeavedocMaterial;
  conflictId: string;
  index: number;
  run: RunPrompt;
  t: (key: string, options?: Record<string, unknown>) => string;
}) {
  // A dangling source keeps its id: the id alone is still the honest thing.
  const source =
    material?.title === undefined ? candidate.source : `${candidate.source} · ${material.title}`;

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
      {candidate.note !== undefined && (
        <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1">{candidate.note}</p>
      )}
      {/* The two rulings that name a WINNER sit inside the candidate they would
          name. Putting them under the entry with the other three would leave the
          reader to say which side they meant, which is exactly the sentence this
          card exists to stop them from having to compose. */}
      <div className="flex flex-wrap items-center gap-1.5 mt-2">
        {WEAVEDOC_CANDIDATE_RULINGS.map((ruling) => (
          <ActionButton
            key={ruling}
            testId={`weavedoc-conflict-ruling-${ruling}-${conflictId}-${index}`}
            label={t(`overview.weavedocOpen.ruling.${ruling}`)}
            title={t(`overview.weavedocOpen.rulingHint.${ruling}`)}
            onClick={() =>
              run(
                conflictRulingPrompt({
                  conflictId,
                  ruling,
                  candidate,
                }),
              )
            }
          />
        ))}
      </div>
    </div>
  );
}

function ConflictEntry({
  conflict,
  materialsById,
  truthPaths,
  projectSlug,
  run,
  t,
}: {
  conflict: WeavedocConflict;
  materialsById: ReadonlyMap<string, WeavedocMaterial>;
  truthPaths: ReadonlyMap<string, string>;
  projectSlug: string;
  run: RunPrompt;
  t: (key: string, options?: Record<string, unknown>) => string;
}) {
  const openFile = useFileStore((s) => s.requestFileNavigation);

  return (
    <div
      data-testid={`weavedoc-conflict-${conflict.id}`}
      className="rounded-lg border border-red-200 dark:border-red-800/60 bg-red-50/50 dark:bg-red-900/10 p-3 space-y-2"
    >
      <div className="flex items-center gap-2 flex-wrap">
        <code className="text-[11px] font-mono text-gray-600 dark:text-gray-300">{conflict.id}</code>
        {conflict.created !== undefined && (
          <span className="text-[11px] text-gray-500 dark:text-gray-400">
            {t('overview.weavedocOpen.conflictCreated', { date: conflict.created })}
          </span>
        )}
        <span className="text-[11px] text-red-700 dark:text-red-300">
          {t('overview.weavedocOpen.conflictRuling')}
        </span>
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
            const path = truthPaths.get(target);
            return path === undefined ? (
              <span key={target} className="font-mono text-gray-500 dark:text-gray-400">
                {target}
              </span>
            ) : (
              <button
                key={target}
                onClick={() => openFile(projectSlug, path)}
                title={path}
                className="font-mono text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:underline cursor-pointer"
              >
                {target}
              </button>
            );
          })
        )}
      </div>

      {conflict.note !== undefined && (
        <p className="text-[11px] text-gray-600 dark:text-gray-300">{conflict.note}</p>
      )}

      <div className="space-y-1.5">
        {conflict.candidates.map((candidate, index) => (
          <Candidate
            key={`${candidate.source}-${index}`}
            candidate={candidate}
            material={materialsById.get(candidate.source)}
            conflictId={conflict.id}
            index={index}
            run={run}
            t={t}
          />
        ))}
      </div>

      {/* The three rulings that act on the ENTRY rather than on one side of it.
          Together with the two inside each candidate this is the whole set of
          five weavedoc-map accepts — nothing here narrows it, because a reader
          shown four options would read the missing one as unavailable. */}
      <div
        data-testid={`weavedoc-conflict-rulings-${conflict.id}`}
        className="flex flex-wrap items-center gap-1.5 pt-1"
      >
        <span className="text-[11px] text-gray-600 dark:text-gray-300">
          {t('overview.weavedocOpen.rulingPrompt')}
        </span>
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
// Gaps
// ---------------------------------------------------------------------------

/**
 * Fill or accept — the pair `weavedoc-gaps` closes every gap with. Weak signals
 * (conf: low) get the same pair as headline gaps: confidence describes how sure
 * the detector is, not which dispositions are legal.
 */
function GapDispositions({
  gap,
  testIdPrefix,
  run,
  t,
}: {
  gap: { text: string };
  testIdPrefix: string;
  run: RunPrompt;
  t: (key: string, options?: Record<string, unknown>) => string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 mt-1">
      <ActionButton
        testId={`${testIdPrefix}-fill`}
        label={t('overview.weavedocOpen.gapFill')}
        title={t('overview.weavedocOpen.gapFillHint')}
        onClick={() => run(gapDispositionPrompt(gap.text, 'fill'))}
      />
      <ActionButton
        testId={`${testIdPrefix}-accept`}
        label={t('overview.weavedocOpen.gapAccept')}
        title={t('overview.weavedocOpen.gapAcceptHint')}
        onClick={() => run(gapDispositionPrompt(gap.text, 'accept'))}
      />
    </div>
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
  // Unknown OR non-empty: the one axis on this card that blocks shipping is the
  // one worth opening for the reader.
  const conflictsAttention = openItems.conflicts === null || openItems.conflicts > 0;

  const [expanded, setExpanded] = useState<Record<WeavedocOpenSection, boolean>>(() => ({
    conflicts: conflictsAttention,
    humanQueue: false,
    delta: false,
    questions: false,
    gaps: false,
  }));
  const [answeredOpen, setAnsweredOpen] = useState(false);
  const [acceptedOpen, setAcceptedOpen] = useState(false);
  // Which delta blocks are expanded. Several may be open at once — these are
  // read-only views of the block's counted bullets, not composers.
  const [openDeltaBlocks, setOpenDeltaBlocks] = useState<Record<number, boolean>>({});
  // Which waiting question has its answer box open, and what has been typed into
  // it. One at a time: the box is a composer for a prompt, not a form over the
  // mine, and two open at once would suggest a batch this card cannot send.
  // The question is remembered by its TEXT, not its list position: a refetch
  // after another session closes an earlier question shifts every position, and
  // a position would then hand the draft to a different question.
  const [answeringText, setAnsweringText] = useState<string | null>(null);
  const [answerDraft, setAnswerDraft] = useState('');

  // Dispatch first, navigate after — the same reason the offer card does it in
  // this order: the send must survive a Back press during the page transition.
  // The engine rides only when the dashboard selector pinned one.
  const run: RunPrompt = (prompt) => {
    const sessionId = startSessionWithPrompt({ projectSlug, prompt, engine });
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
  };

  const materialsById = useMemo(
    () => new Map(data.materials.map((material) => [material.id, material])),
    [data.materials],
  );
  const truthPaths = useMemo(
    () => new Map(data.truths.map((truth) => [truth.id, truth.filePath])),
    [data.truths],
  );

  const humanQueue = useMemo(() => partitionHumanQueue(verify.humanQueue), [verify.humanQueue]);
  const questions = useMemo(() => partitionQuestions(data.questions), [data.questions]);
  const answeringAt =
    answeringText === null ? -1 : questions.waiting.findIndex((q) => q.text === answeringText);
  const gaps = useMemo(() => partitionGaps(data.gaps), [data.gaps]);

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

  // A jump only OPENS its section — an earlier one the reader opened by hand has
  // no reason to close (unlike the mine browser, whose filters must be cleared).
  //
  // Seeded with the signal present at MOUNT: jump signals live in page state,
  // so a card remounted by the version gate closing and reopening would
  // otherwise read an old jump as a new one (lens switch + scroll). Every jump
  // source sits under the same gate, so no jump is issued while this is unmounted.
  const lastNonce = useRef<number | null>(focus?.nonce ?? null);
  useEffect(() => {
    if (!focus || focus.nonce === lastNonce.current) return;
    lastNonce.current = focus.nonce;
    setExpanded((prev) => ({ ...prev, [focus.section]: true }));
    cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focus]);

  const open = (kind: WeavedocArtifactKind) =>
    openFile(projectSlug, weavedocArtifactPath(config, kind));

  const sectionBody = (section: WeavedocOpenSection) => {
    switch (section) {
      // -------------------------------------------------------------- conflicts
      case 'conflicts':
        if (conflictsUnknown) {
          // One notice, and nothing else — no list, no empty state, no zero.
          // The link belongs to the notice, not beside it: the reader is told
          // the path and handed it in the same breath, and the section keeps
          // its single-child shape (ISSUE-126). The file may well be missing —
          // that is one of the reasons this state exists — and opening a
          // missing path is a better answer than naming it and stopping.
          return (
            <div
              data-testid="weavedoc-conflicts-unknown"
              className="rounded-lg border border-gray-300 dark:border-surface-line bg-gray-100/60 dark:bg-surface-sunken px-4 py-4 flex items-start gap-2"
            >
              <HelpCircle className="w-4 h-4 mt-0.5 flex-shrink-0 text-gray-500 dark:text-gray-400" />
              <div className="space-y-1.5">
                <p className="text-xs text-gray-600 dark:text-gray-300">
                  {t('overview.weavedocOpen.conflictsUnknown')}
                </p>
                <LedgerLink
                  testId="weavedoc-open-file-conflicts"
                  label={t('overview.weavedocOpen.openConflicts')}
                  onClick={() => open('conflicts')}
                />
              </div>
            </div>
          );
        }
        return (
          <div className="space-y-2">
            <LedgerLink
              testId="weavedoc-open-file-conflicts"
              label={t('overview.weavedocOpen.openConflicts')}
              onClick={() => open('conflicts')}
            />
            {machineState.conflicts.length === 0 ? (
              <EmptyLine
                testId="weavedoc-conflicts-empty"
                text={t('overview.weavedocOpen.conflictsEmpty')}
              />
            ) : (
              machineState.conflicts.map((conflict) => (
                <ConflictEntry
                  key={conflict.id}
                  conflict={conflict}
                  materialsById={materialsById}
                  truthPaths={truthPaths}
                  projectSlug={projectSlug}
                  run={run}
                  t={t}
                />
              ))
            )}
          </div>
        );

      // ------------------------------------------------------------- humanQueue
      case 'humanQueue': {
        // The queue is one section of verify.md, and that file's own header may
        // say `escalated` while the queue is empty. Hiding it would let "0 open"
        // read as "all clear" (SM Decision 9).
        // `not-run` (0.11.0) is the file a ruling created before any verify ran
        // — round 0, nothing attested — so it reads "no verification yet", not
        // a run state with a round.
        const state =
          verify.status === 'not-run'
            ? [t('overview.weavedocOpen.hqNotRun')]
            : [
                verify.status,
                verify.round !== undefined ? t('overview.weavedocOpen.hqRound', { round: verify.round }) : undefined,
                verify.consecutivePasses !== undefined
                  ? t('overview.weavedocOpen.hqPasses', { count: verify.consecutivePasses })
                  : undefined,
              ].filter((part): part is string => part !== undefined);

        return (
          <div className="space-y-2">
            <div className="flex items-center gap-3 flex-wrap">
              {state.length > 0 && (
                <span
                  data-testid="weavedoc-verify-state"
                  className="text-[11px] text-gray-600 dark:text-gray-300"
                >
                  {t('overview.weavedocOpen.hqVerifyState')} · {state.join(' · ')}
                </span>
              )}
              <LedgerLink
                testId="weavedoc-open-file-verify"
                label={t('overview.weavedocOpen.openVerify')}
                onClick={() => open('verify')}
              />
              {/* The digest ledger of the same axis — opened, never parsed. */}
              <LedgerLink
                testId="weavedoc-open-file-verify-ledger"
                label={t('overview.weavedocOpen.openVerifyLedger')}
                onClick={() => open('verifyLedger')}
              />
            </div>
            {hqTotal === 0 ? (
              <EmptyLine testId="weavedoc-hq-empty" text={t('overview.weavedocOpen.hqEmpty')} />
            ) : (
              HQ_GROUPS.filter((group) => humanQueue[group].length > 0).map((group) => (
                <div key={group} data-testid={`weavedoc-hq-${group}`}>
                  <p className="text-[10px] uppercase tracking-wider font-medium text-gray-500 dark:text-gray-400 mb-1">
                    {t(`overview.weavedocOpen.hqGroup.${group}`, {
                      count: humanQueue[group].length,
                    })}
                  </p>
                  <ul className="space-y-1.5">
                    {humanQueue[group].map((entry, index) => (
                      <li key={`${group}-${index}`} className="pl-2 border-l-2 border-gray-200 dark:border-surface-line">
                        <Verbatim text={entry.text} />
                        {/* Named in the bundled `weavedoc status` words: the line
                            already shows the word, the label says what it is. */}
                        {entry.undeclaredState && (
                          <p
                            data-testid={`weavedoc-hq-undeclared-${group}-${index}`}
                            className="mt-0.5 text-[11px] text-amber-700 dark:text-amber-400"
                          >
                            {t('overview.weavedocOpen.hqUndeclaredState')}
                          </p>
                        )}
                        {/* Per entry, not per group: ownership says who MAY rule,
                            and a group-level button would send one ruling for
                            several entries the reader never read as one. */}
                        <div className="mt-1">
                          <ActionButton
                            testId={`weavedoc-hq-rule-${group}-${index}`}
                            label={t('overview.weavedocOpen.hqRule')}
                            title={t('overview.weavedocOpen.hqRuleHint')}
                            onClick={() =>
                              run(
                                humanQueueRulingPrompt(
                                  entry.text,
                                  weavedocHumanQueueFile(entry, config.paths.truths),
                                ),
                              )
                            }
                          />
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ))
            )}
          </div>
        );
      }

      // ------------------------------------------------------------------ delta
      case 'delta':
        return (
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

      // -------------------------------------------------------------- questions
      case 'questions':
        return (
          <div className="space-y-2">
            <LedgerLink
              testId="weavedoc-open-file-questions"
              label={t('overview.weavedocOpen.openQuestions')}
              onClick={() => open('questions')}
            />
            {questions.waiting.length === 0 ? (
              <EmptyLine
                testId="weavedoc-questions-empty"
                text={t('overview.weavedocOpen.questionsEmpty')}
              />
            ) : (
              <ul className="space-y-1.5">
                {questions.waiting.map((question, index) => (
                  <li
                    key={`q-${index}`}
                    className="pl-2 border-l-2 border-gray-200 dark:border-surface-line"
                  >
                    <Verbatim text={question.text} />
                    {/* The answer is composed HERE and carried into the session,
                        because a question read on one screen and answered on
                        another is answered from memory. What is typed goes into
                        a prompt, never onto disk: an answer is evidence, and
                        gather is what turns it into a user-answer material. */}
                    {answeringAt === index ? (
                      <div className="mt-1.5 space-y-1.5">
                        <textarea
                          data-testid={`weavedoc-question-answer-input-${index}`}
                          autoFocus
                          value={answerDraft}
                          onChange={(e) => setAnswerDraft(e.target.value)}
                          rows={3}
                          placeholder={t('overview.weavedocOpen.questionAnswerPlaceholder')}
                          className="w-full text-xs rounded-md border border-gray-300 dark:border-surface-line bg-white dark:bg-surface-sunken text-gray-800 dark:text-gray-100 px-2 py-1.5 resize-y"
                        />
                        <div className="flex flex-wrap items-center gap-1.5">
                          <ActionButton
                            testId={`weavedoc-question-answer-send-${index}`}
                            label={t('overview.weavedocOpen.questionAnswerSend')}
                            disabled={answerDraft.trim() === ''}
                            onClick={() =>
                              run(questionAnswerPrompt(question.text, answerDraft))
                            }
                          />
                          <ActionButton
                            testId={`weavedoc-question-answer-cancel-${index}`}
                            label={t('overview.weavedocOpen.questionAnswerCancel')}
                            onClick={() => {
                              setAnsweringText(null);
                              setAnswerDraft('');
                            }}
                          />
                        </div>
                      </div>
                    ) : (
                      <div className="mt-1">
                        <ActionButton
                          testId={`weavedoc-question-answer-${index}`}
                          label={t('overview.weavedocOpen.questionAnswer')}
                          title={t('overview.weavedocOpen.questionAnswerHint')}
                          onClick={() => {
                            setAnsweringText(question.text);
                            setAnswerDraft('');
                          }}
                        />
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {/* Not a pending ruling — a record the machine could not read. Kept
                out of the waiting count on purpose (Story 45.2 header note). */}
            {questions.unrecognized.length > 0 && (
              <p
                data-testid="weavedoc-questions-unrecognized"
                className="text-[11px] text-amber-700 dark:text-amber-300"
              >
                {t('overview.weavedocOpen.questionsUnrecognized', {
                  count: questions.unrecognized.length,
                })}
              </p>
            )}
            {questions.answered.length > 0 && (
              <div>
                <button
                  data-testid="weavedoc-questions-answered-toggle"
                  onClick={() => setAnsweredOpen((prev) => !prev)}
                  aria-expanded={answeredOpen}
                  className="flex items-center gap-1 text-[11px] text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 cursor-pointer"
                >
                  <ChevronRight
                    className={`w-3 h-3 transition-transform ${answeredOpen ? 'rotate-90' : ''}`}
                  />
                  {t('overview.weavedocOpen.questionsAnswered', {
                    count: questions.answered.length,
                  })}
                </button>
                {answeredOpen && (
                  <ul data-testid="weavedoc-questions-answered" className="space-y-1 mt-1">
                    {questions.answered.map((question, index) => (
                      <li
                        key={`a-${index}`}
                        className="pl-2 border-l-2 border-gray-200 dark:border-surface-line"
                      >
                        <Verbatim text={question.text} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        );

      // ------------------------------------------------------------------- gaps
      case 'gaps':
        return (
          <div className="space-y-2">
            <LedgerLink
              testId="weavedoc-open-file-gaps"
              label={t('overview.weavedocOpen.openGaps')}
              onClick={() => open('gaps')}
            />
            {gaps.open.length === 0 ? (
              <EmptyLine testId="weavedoc-gaps-empty" text={t('overview.weavedocOpen.gapsEmpty')} />
            ) : (
              <ul className="space-y-1.5">
                {gaps.open.map((gap, index) => (
                  <li key={`g-${index}`}>
                    <div className="flex items-start gap-2">
                      {gap.kind !== undefined && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-400 flex-shrink-0 mt-0.5">
                          {gap.kind}
                        </span>
                      )}
                      {gap.conf !== undefined && (
                        <span className="text-[10px] font-mono text-gray-400 dark:text-gray-500 flex-shrink-0 mt-0.5">
                          {gap.conf}
                        </span>
                      )}
                      <Verbatim text={gap.text} />
                    </div>
                    <GapDispositions gap={gap} testIdPrefix={`weavedoc-gap-${index}`} run={run} t={t} />
                  </li>
                ))}
              </ul>
            )}
            {gaps.openLowConf.length > 0 && (
              <div data-testid="weavedoc-gaps-low-conf">
                <p className="text-[10px] uppercase tracking-wider font-medium text-gray-500 dark:text-gray-400 mb-1">
                  {t('overview.weavedocOpen.gapsLowConf', { count: gaps.openLowConf.length })}
                </p>
                <ul className="space-y-1.5">
                  {gaps.openLowConf.map((gap, index) => (
                    <li key={`gl-${index}`} className="pl-2 border-l-2 border-gray-200 dark:border-surface-line">
                      <Verbatim text={gap.text} />
                      <GapDispositions
                        gap={gap}
                        testIdPrefix={`weavedoc-gap-low-${index}`}
                        run={run}
                        t={t}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {gaps.malformed.length > 0 && (
              <p
                data-testid="weavedoc-gaps-malformed"
                className="text-[11px] text-amber-700 dark:text-amber-300"
              >
                {t('overview.weavedocOpen.gapsMalformed', { count: gaps.malformed.length })}
              </p>
            )}
            {gaps.accepted.length > 0 && (
              <div>
                <button
                  data-testid="weavedoc-gaps-accepted-toggle"
                  onClick={() => setAcceptedOpen((prev) => !prev)}
                  aria-expanded={acceptedOpen}
                  className="flex items-center gap-1 text-[11px] text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 cursor-pointer"
                >
                  <ChevronRight
                    className={`w-3 h-3 transition-transform ${acceptedOpen ? 'rotate-90' : ''}`}
                  />
                  {t('overview.weavedocOpen.gapsAccepted', { count: gaps.accepted.length })}
                </button>
                {acceptedOpen && (
                  <ul data-testid="weavedoc-gaps-accepted" className="space-y-1 mt-1">
                    {gaps.accepted.map((gap, index) => (
                      <li
                        key={`ga-${index}`}
                        className="pl-2 border-l-2 border-gray-200 dark:border-surface-line"
                      >
                        <Verbatim text={gap.text} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        );
    }
  };

  return (
    <div
      ref={cardRef}
      data-testid="weavedoc-open-card"
      className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5"
    >
      <div className="flex items-center gap-2 mb-1">
        <Gavel className="w-5 h-5 text-gray-600 dark:text-gray-300 flex-shrink-0" />
        <h2 className="font-semibold text-gray-900 dark:text-white truncate">
          {t('overview.weavedocOpen.title')}
        </h2>
      </div>
      <div className="divide-y divide-gray-200 dark:divide-surface-line">
        {WEAVEDOC_OPEN_SECTIONS.filter(
          // A one-pass (WeaveDoc 0.9.0+) runtime retired the review step, so the
          // delta is not an axis there — an empty section would still claim one.
          (section) => section !== 'delta' || changelog.confirmation !== 'retired',
        ).map((section) => {
          const Icon = SECTION_ICON[section];
          const count = sectionCount[section];
          const isOpen = expanded[section];
          return (
            <div key={section} data-testid={`weavedoc-open-section-${section}`} className="py-2">
              <button
                data-testid={`weavedoc-open-toggle-${section}`}
                onClick={() => setExpanded((prev) => ({ ...prev, [section]: !prev[section] }))}
                aria-expanded={isOpen}
                className="w-full flex items-center gap-2 text-left cursor-pointer"
              >
                <Icon className="w-4 h-4 text-gray-500 dark:text-gray-400 flex-shrink-0" />
                <span className="text-sm text-gray-800 dark:text-gray-100">
                  {t(`overview.weavedocOpen.section.${section}`)}
                </span>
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
                <span className="flex-1" />
                <ChevronRight
                  className={`w-4 h-4 text-gray-400 dark:text-gray-500 transition-transform ${
                    isOpen ? 'rotate-90' : ''
                  }`}
                />
              </button>
              {isOpen && (
                <div data-testid={`weavedoc-open-body-${section}`} className="mt-2 pl-6">
                  {sectionBody(section)}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
