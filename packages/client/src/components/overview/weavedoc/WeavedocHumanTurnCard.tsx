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
 * lands on is the workbench. Repeating a count the section also prints is what
 * an index is FOR; it stops being that the moment a row names something the
 * reader cannot then act on. The two WeaveDoc 0.11.0 effect rows (a ruling
 * whose span moved, a correction of unclear scope) land on the materials card,
 * which opens the rows they name — the detail there says why each one waits.
 * When either is unknown no material carries the flag, so the row lands on the
 * parse-error alert instead: the server leaves one diagnostic there on every
 * path that makes them unknown, and its sentence says why.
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
import { weavedocCanonId, type WeavedocStatus } from '@hammoc/shared';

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
    // Absent from an older (pre-0.11.0) server: it reads no effects, so there
    // is nothing to show — never "unknown", which is null.
    pendingDisplacements = 0,
    correctionsToCheck = 0,
  } = openItems;
  const displaced = data.effects?.displaced ?? [];
  const corrections = data.effects?.corrections ?? [];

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
    titleKey = 'overview.weavedocHumanTurn.jumpToDetail',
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

  // ⑥ rulings whose span moved (0.11.0): a [displaced] line whose fragment
  // changed keeps its whole section from answering until the user rebinds or
  // releases it with their own words — a decision only they can make. Unknown
  // is not zero, as with conflicts. The count jumps to the materials card,
  // which opens the rows it names: their detail says why each ruling waits.
  // Unknown jumps to the parse-error alert, whose diagnostic says why.
  const pendingMaterials = [
    ...new Set(displaced.filter((d) => d.state === 'pending').map((d) => d.material)),
  ];
  if (pendingDisplacements === null) {
    rows.push(
      <Row id="displaced" key="displaced">
        {jump(
          'parseErrors',
          <b>{t('overview.weavedocHumanTurn.displacedUnknown')}</b>,
          'overview.weavedocHumanTurn.jumpToParseErrors',
        )}
      </Row>,
    );
  } else if (pendingDisplacements > 0) {
    rows.push(
      <Row id="displaced" key="displaced">
        {jump(
          'materialsPending',
          <b>{t('overview.weavedocHumanTurn.displaced', { count: pendingDisplacements })}</b>,
          'overview.weavedocHumanTurn.jumpToMaterials',
        )}{' '}
        <span className="text-gray-500 dark:text-gray-400">({pendingMaterials.join(', ')})</span>
      </Row>,
    );
  }
  // ⑦ corrections that resolve to no single section on a material that answers
  // from its own lines — the material answers nothing until someone looks. The
  // count jumps to those materials, as ⑥ does.
  // Unknown with the rulings known: a correction targets a material this
  // dashboard could not list (a linked folder), so whether it answers is not known.
  if (correctionsToCheck === null && pendingDisplacements !== null) {
    rows.push(
      <Row id="corrections" key="corrections">
        {jump(
          'parseErrors',
          <b>{t('overview.weavedocHumanTurn.correctionsUnknown')}</b>,
          'overview.weavedocHumanTurn.jumpToParseErrors',
        )}
      </Row>,
    );
  } else if (correctionsToCheck !== null && correctionsToCheck > 0) {
    // The same set the server counted: needs-check corrections on live
    // fragments-basis targets (a truths-basis target answers through its cards).
    const answering = new Set(
      data.materials
        .filter((m) => m.status !== 'retracted' && m.answerBasis === 'fragments')
        .map((m) => weavedocCanonId(m.id) ?? m.id),
    );
    const unclear = corrections
      .filter((c) => c.scope === 'needs-check' && answering.has(c.target))
      .map((c) => `${c.by} → ${c.target}`);
    rows.push(
      <Row id="corrections" key="corrections">
        {jump(
          'materialsUnclear',
          <b>{t('overview.weavedocHumanTurn.corrections', { count: correctionsToCheck })}</b>,
          'overview.weavedocHumanTurn.jumpToMaterials',
        )}{' '}
        <span className="text-gray-500 dark:text-gray-400">({unclear.join(', ')})</span>
      </Row>,
    );
  }

  // ⑧ stale documents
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
