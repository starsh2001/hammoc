/**
 * WeavedocHumanTurnCard - "what is waiting on the human" (Epic 45, Stories 45.2 · 45.4)
 *
 * A collapsed notice groups these items, placed BEFORE the offers —
 * what is blocking you outranks what you could try next. Every number here is
 * the server's `derived` rollup verbatim; the client never re-counts a
 * collection (SM Decision 8), because census parity holds in exactly one place.
 *
 * Every row is a JUMP, and each one waited for its destination to exist. They
 * were held back as plain text ("a handler now would have nowhere to go", 45.2
 * SM Decision 4) until Story 45.4 built the open-item sections and the documents
 * card; they now point there, and since ISSUE-131 the open-item sections carry
 * the dispositions themselves — so a row is the index entry and the section it
 * lands on is the workbench. Since Story BS-57 that workbench is the board: the
 * conflict, human-queue, question and gap rows go to the board, where each item
 * is a card with its processing dialog; the delta row still goes to its section. Repeating a count the section also prints is what
 * an index is FOR; it stops being that the moment a row names something the
 * reader cannot then act on.
 *
 * Schema 4 (WeaveDoc 0.12.0) adds the runtime's review work: cards awaiting a
 * re-judgment (`review`) and cards whose grounding needs a look (`uncurated`) —
 * neither may answer until someone does it. Both numbers are the runtime's
 * `list` summary verbatim, and each jumps to the truth browser opened on that
 * category. When the runtime could not judge the mine the row says so with its
 * reason: unknown is not zero, as with conflicts. (The 0.11.0 rows for moved
 * rulings and unclear corrections are gone — displacement has no schema-4 role.)
 *
 * Which is why the full-text row is gone (ISSUE-131). It counted cards whose
 * body is itself the fact — lyrics, a prompt in full — and nothing is pending on
 * any of them: no ledger records "I eyeballed this", so the number never drained
 * and never asked for anything. Under a title that says these are yours to rule
 * on, a permanent stat reads as permanent backlog; a real mine showed it as
 * `44 full-text artifacts` beside `41 unconfirmed blocks`, and only the second
 * one was work. The count itself is not lost — it is a statistic, and it lives
 * in the summary card's stat row where statistics go. Do NOT reintroduce it here
 * by crossing it with the verify ledger into "unverified full-text": that
 * derivation does not exist in Story 45.1, and the full-text flag is a display
 * heuristic to begin with.
 *
 * The full-text LENS was not dropped with the row — it moved to the summary
 * card's full-text stat cell, which is the same number in the place statistics
 * belong. `onJump` stays OPTIONAL, which is what makes this card unchanged
 * wherever a page hands down nothing: plain text, exactly as it was.
 *
 * A zero-count row is omitted ("only what was actually counted"), EXCEPT an
 * unknown conflict count, which always renders as "unknown". Zero and unknown
 * are different claims and collapsing them hides a fail-closed state.
 *
 * `questionsUnrecognized` / `gapsMalformed` are deliberately absent: those are
 * things the MACHINE could not read, not things a human must rule on. They
 * belong to Story 45.4's question and gap views.
 *
 * The card states WHAT is waiting and nothing else. Its methodology subtitle was
 * removed: the title already says these are the human's to rule on, so the rest
 * was doctrine competing with the counts for the one screen a phone has.
 */

import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import { OverviewNotice } from '../OverviewNotice';
import type { WeavedocStatus } from '@hammoc/shared';

import type { WeavedocJumpTarget } from '../../../utils/weavedocArtifacts.js';

interface WeavedocHumanTurnCardProps {
  data: WeavedocStatus;
  /** Optional: without it every row stays plain text, as all rows once were. */
  onJump?: (target: WeavedocJumpTarget) => void;
}

function Row({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <li data-testid={`weavedoc-human-${id}`} className="leading-relaxed">
      {children}
    </li>
  );
}

/** The shared jump chrome — the same underline the full-text row has always had. */
/** The rows whose items are ruled on the board (Story BS-57) — their hint says so. */
const BOARD_TARGETS: ReadonlySet<WeavedocJumpTarget> = new Set(['conflicts', 'humanQueue', 'questions', 'gaps']);

const JUMP_CLASS =
  'underline underline-offset-2 hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer';

export function WeavedocHumanTurnCard({ data, onJump }: WeavedocHumanTurnCardProps) {
  const { t } = useTranslation('common');
  const { openItems } = data.derived;
  const {
    conflicts,
    humanQueueOpen,
    unconfirmedDeltaBlocks,
    questions,
    gaps,
    gapsLowConf,
    staleDocuments,
  } = openItems;
  // Absent (an older server) is unknown too: the runtime's account was never read.
  const current = data.currentTruths;
  const summary = current?.state === 'ok' ? current.summary : undefined;

  // Ownership says WHO is allowed to rule, so `user-only 2` and `machine 2`
  // mean entirely different things to the reader — they are never summed into
  // one line (Epic 45 AC3). `untagged` is kept visible too: Story 45.1 passes
  // it through on purpose to match the CLI's `status --open` output.
  const hqBuckets: Array<{ key: string; count: number }> = [
    { key: 'hqUserOnly', count: humanQueueOpen.userOnly },
    { key: 'hqRecommended', count: humanQueueOpen.recommended },
    { key: 'hqMachine', count: humanQueueOpen.machine },
    { key: 'hqUntagged', count: humanQueueOpen.untagged },
  ].filter((b) => b.count > 0);

  /**
   * A label becomes a button only when the page handed down a destination. The
   * label alone is what jumps — the human-queue row's four ownership numbers
   * describe one group with one destination, not four.
   */
  const jump = (
    target: WeavedocJumpTarget,
    label: React.ReactNode,
    titleKey = BOARD_TARGETS.has(target)
      ? 'overview.weavedocHumanTurn.jumpToBoard'
      : 'overview.weavedocHumanTurn.jumpToDetail',
  ): React.ReactNode =>
    onJump ? (
      <button onClick={() => onJump(target)} title={t(titleKey)} className={JUMP_CLASS}>
        {label}
      </button>
    ) : (
      label
    );

  const rows: React.ReactNode[] = [];

  // ① open conflicts — the only row that renders at zero-equivalent, because
  // "unknown" is not zero.
  if (conflicts === null) {
    rows.push(
      <Row id="conflicts" key="conflicts">
        {jump('conflicts', <b>{t('overview.weavedocHumanTurn.conflictsUnknown')}</b>)}
      </Row>,
    );
  } else if (conflicts > 0) {
    rows.push(
      <Row id="conflicts" key="conflicts">
        {jump('conflicts', <b>{t('overview.weavedocHumanTurn.conflicts', { count: conflicts })}</b>)}
      </Row>,
    );
  }

  // ② human queue — four ownership buckets, never merged
  if (hqBuckets.length > 0) {
    rows.push(
      <Row id="hq" key="hq">
        {jump('humanQueue', <b>{t('overview.weavedocHumanTurn.humanQueue')}</b>)}
        {' — '}
        {hqBuckets.map((bucket, i) => (
          <Fragment key={bucket.key}>
            {i > 0 && <span>{' · '}</span>}
            <span data-testid={`weavedoc-${bucket.key}`}>
              {t(`overview.weavedocHumanTurn.${bucket.key}`, { count: bucket.count })}
            </span>
          </Fragment>
        ))}
      </Row>,
    );
  }

  // ③ unconfirmed changelog delta
  if (unconfirmedDeltaBlocks > 0) {
    rows.push(
      <Row id="delta" key="delta">
        {jump(
          'delta',
          <b>{t('overview.weavedocHumanTurn.delta', { count: unconfirmedDeltaBlocks })}</b>,
        )}{' '}
        <span className="text-gray-500 dark:text-gray-400">
          {data.changelog.lastConfirmed
            ? t('overview.weavedocHumanTurn.deltaLastConfirmed', {
                date: data.changelog.lastConfirmed,
              })
            : t('overview.weavedocHumanTurn.deltaNeverConfirmed')}
        </span>
      </Row>,
    );
  }

  // ④ open questions (open / proposed)
  if (questions > 0) {
    rows.push(
      <Row id="questions" key="questions">
        {jump('questions', <b>{t('overview.weavedocHumanTurn.questions', { count: questions })}</b>)}
      </Row>,
    );
  }

  // ⑤ open gaps, with the weak-signal (conf: low) share kept separate
  if (gaps > 0) {
    rows.push(
      <Row id="gaps" key="gaps">
        {jump('gaps', <b>{t('overview.weavedocHumanTurn.gaps', { count: gaps })}</b>)}
        {gapsLowConf > 0 && (
          <span className="text-gray-500 dark:text-gray-400">
            {' '}
            {t('overview.weavedocHumanTurn.gapsLowConf', { count: gapsLowConf })}
          </span>
        )}
      </Row>,
    );
  }

  // ⑥ the runtime's review work (schema 4): re-judgments and grounding to look
  // at. Unknown is a row of its own, with the runtime's reason — never a zero.
  if (summary === undefined) {
    rows.push(
      <Row id="current" key="current">
        <b>
          {t('overview.weavedocHumanTurn.currentUnknown', {
            reason: current?.reason ?? t('overview.weavedocCurrent.noReason'),
          })}
        </b>
        {current?.message !== undefined && (
          <span className="text-gray-500 dark:text-gray-400"> ({current.message})</span>
        )}
      </Row>,
    );
  } else {
    const work = [
      { key: 'review', target: 'truthsReview', count: summary.counts.review ?? 0 },
      { key: 'uncurated', target: 'truthsUncurated', count: summary.counts.uncurated ?? 0 },
    ].filter((w) => w.count > 0) as Array<{ key: string; target: WeavedocJumpTarget; count: number }>;
    if (work.length > 0) {
      rows.push(
        <Row id="truthWork" key="truthWork">
          <b>{t('overview.weavedocHumanTurn.truthWork')}</b>
          {' — '}
          {work.map((w, i) => (
            <Fragment key={w.key}>
              {i > 0 && <span>{' · '}</span>}
              <span data-testid={`weavedoc-human-${w.key}`}>
                {jump(
                  w.target,
                  t(`overview.weavedocHumanTurn.${w.key}`, { count: w.count }),
                  'overview.weavedocHumanTurn.jumpToTruths',
                )}
              </span>
            </Fragment>
          ))}
        </Row>,
      );
    }
  }

  // ⑦ stale documents
  if (staleDocuments > 0) {
    rows.push(
      <Row id="stale" key="stale">
        {jump(
          'documents',
          <b>{t('overview.weavedocHumanTurn.staleDocuments', { count: staleDocuments })}</b>,
          'overview.weavedocHumanTurn.jumpToDocuments',
        )}
      </Row>,
    );
  }

  if (rows.length === 0) return null;

  return (
    <OverviewNotice title={t('overview.weavedocHumanTurn.title')} testId="weavedoc-human-notice">
      <ul className="space-y-2 text-xs text-gray-700 dark:text-gray-200">{rows}</ul>
    </OverviewNotice>
  );
}
