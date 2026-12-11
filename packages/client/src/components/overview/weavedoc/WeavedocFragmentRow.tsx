/**
 * WeavedocFragmentRow - one fragment of a material, as the runtime cut it now
 * (WeaveDoc 0.11.0)
 *
 * Shared by the material drill-down and the search card: the same evidence has
 * to read the same wherever it turns up. The quote is the material's own lines,
 * printed verbatim — never trimmed, summarised or rewritten (Epic 45 hard
 * constraint 4 extends to fragments: they are evidence in the sense a card body
 * is). What the fragment may do now is the runtime's verdict, shown as it
 * arrived: "may answer", or the reasons it does not.
 *
 * A displaced span shorter than the fragment leaves the rest answering, so the
 * row can say "may answer" AND print the span a user ruling put out of force —
 * both are true at once.
 */

import { useTranslation } from 'react-i18next';
import { CircleCheck, CircleSlash, FileSearch } from 'lucide-react';
import type { WeavedocMaterialFragment, WeavedocSearchFragment } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import {
  fragmentReasons,
  isUnknownVerification,
  LABELLED_ORIGINS,
  runtimeVerification,
  type WeavedocFragmentReason,
} from '../../../utils/weavedocFragments.js';

const REASON_TONE: Record<WeavedocFragmentReason, string> = {
  effectsUnknown: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
  retracted: 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300',
  truthOnly: 'bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-300',
  note: 'bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-300',
  corrected: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
  correctionUnclear: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
  displaced: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
  displacedPending: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
};

interface WeavedocFragmentRowProps {
  fragment: WeavedocMaterialFragment | WeavedocSearchFragment;
  projectSlug: string;
  /** The material's `converted.md` — where "open at this line" goes. */
  filePath: string;
  /** Project-relative path of a card, when the dashboard holds it (opens the card file). */
  truthPath?: (id: string) => string | undefined;
  /** Search results name the material above the fragment; the drill-down already sits under it. */
  showMaterial?: boolean;
}

function isSearchFragment(f: WeavedocMaterialFragment | WeavedocSearchFragment): f is WeavedocSearchFragment {
  return 'material' in f;
}

export function WeavedocFragmentRow({ fragment, projectSlug, filePath, truthPath, showMaterial }: WeavedocFragmentRowProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const search = isSearchFragment(fragment) ? fragment : null;
  const evidence = search !== null ? true : (fragment as WeavedocMaterialFragment).evidence;
  const reasons = fragmentReasons(fragment.effect, evidence);
  const [from, to] = fragment.lines;
  const kindKey = `overview.weavedocFragment.kind.${fragment.kind}`;

  return (
    <div
      data-testid={`weavedoc-fragment-${fragment.cite}`}
      className="rounded-lg border border-gray-200 dark:border-surface-line bg-white/70 dark:bg-surface-sunken/60 px-3 py-2"
    >
      {showMaterial && search !== null && (
        <p className="text-[11px] text-gray-500 dark:text-gray-400 mb-1 break-words">
          <span className="font-mono">{search.material.id}</span>
          {search.material.title !== '' && <span className="ml-1 text-gray-700 dark:text-gray-200">{search.material.title}</span>}
          <span className="ml-1">
            · {t(`overview.weavedocMaterials.basis.${search.material.answerBasis}`)}
          </span>
          {/* An answer leaning on a fragment names its material's conversion state when it is not verified. */}
          {runtimeVerification(search.material.conversion) !== 'verified' && (
            <span className="ml-1" title={search.material.conversion}>
              ·{' '}
              {runtimeVerification(search.material.conversion) !== null
                ? t(`overview.weavedocMaterials.conversion.${runtimeVerification(search.material.conversion)}`)
                : isUnknownVerification(search.material.conversion)
                  ? t('overview.weavedocSearch.verificationUnknown')
                  : search.material.conversion}
            </span>
          )}
          {search.material.stage === 'plan' && (
            <span className="ml-1 text-amber-700 dark:text-amber-300">· {t('overview.weavedocFragment.planStage')}</span>
          )}
          {/* Labels travel (FORMATS output contract rule 4): who the line is from, and the material's own date. */}
          {LABELLED_ORIGINS.has(search.material.origin) && (
            <span
              data-testid="weavedoc-fragment-origin"
              className={`ml-1 ${search.material.origin === 'research' ? 'text-amber-700 dark:text-amber-300' : ''}`}
            >
              · {t(`overview.weavedocFragment.origin.${search.material.origin}`)}
            </span>
          )}
          {search.material.dated !== '' && (
            <span data-testid="weavedoc-fragment-dated" className="ml-1">
              · {t('overview.weavedocFragment.dated', { date: search.material.dated })}
            </span>
          )}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {fragment.path.length > 0 && (
          <span className="text-[11px] text-gray-600 dark:text-gray-300 break-words min-w-0">
            § {fragment.path.join(' › ')}
          </span>
        )}
        <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-400">
          {t(kindKey, { defaultValue: fragment.kind })}
        </span>
        <span className="text-[10px] font-mono text-gray-400 dark:text-gray-500">
          {to !== from ? t('overview.weavedocFragment.lineRange', { from, to }) : t('overview.weavedocFragment.line', { from })}
        </span>
        {fragment.effect.mayAnswer ? (
          <span
            data-testid="weavedoc-fragment-answers"
            className="text-[10px] px-1.5 py-0.5 rounded flex items-center gap-1 bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300"
          >
            <CircleCheck className="w-3 h-3" aria-hidden="true" />
            {t('overview.weavedocFragment.answers')}
          </span>
        ) : (
          reasons.map((reason) => (
            <span
              key={reason}
              data-testid={`weavedoc-fragment-reason-${reason}`}
              title={fragment.effect.labels.join(' · ')}
              className={`text-[10px] px-1.5 py-0.5 rounded flex items-center gap-1 ${REASON_TONE[reason]}`}
            >
              <CircleSlash className="w-3 h-3" aria-hidden="true" />
              {t(`overview.weavedocFragment.reason.${reason}`, { by: fragment.effect.correctedBy.join(', ') })}
            </span>
          ))
        )}
        <span className="flex-1" />
        <button
          onClick={() => openFile(projectSlug, filePath, from)}
          aria-label={t('overview.weavedocFragment.openAtLine')}
          title={`${filePath}:${from}`}
          className="flex-shrink-0 text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 cursor-pointer"
        >
          <FileSearch className="w-3.5 h-3.5" />
        </button>
      </div>

      {fragment.tableHeader !== null && (
        <p className="mt-1 text-[10px] text-gray-400 dark:text-gray-500 font-mono whitespace-pre-wrap break-words">
          {t('overview.weavedocFragment.tableHeader')}: {fragment.tableHeader.split('\n')[0]}
        </p>
      )}

      {/* Verbatim: the material's own lines, never reflowed. */}
      <p className="mt-1 text-xs text-gray-800 dark:text-gray-100 whitespace-pre-wrap break-words">{fragment.quote}</p>

      {fragment.effect.displaced.map((span) => (
        <p
          key={span.key}
          data-testid={`weavedoc-fragment-displaced-${span.key}`}
          className="mt-1 text-[11px] text-amber-700 dark:text-amber-300 break-words"
        >
          {t('overview.weavedocFragment.displacedSpan')}: <span className="line-through">{span.text}</span>
          {' — '}
          {t('overview.weavedocFragment.said', { said: span.said })}
          {span.by !== null && <> · {t('overview.weavedocFragment.currentIn', { id: span.by })}</>}
        </p>
      ))}

      {fragment.machineProposed && (
        <p className="mt-1 text-[11px] text-violet-700 dark:text-violet-300">{t('overview.weavedocFragment.machineProposed')}</p>
      )}

      {search !== null && search.notes.length > 0 && (
        <div className="mt-1 space-y-0.5">
          {/* The whole note: a user's "yes" leaning on a machine proposal needs
              the proposal beside it, not its first line. */}
          {search.notes.map((note, i) => (
            <p key={i} className="text-[11px] text-gray-500 dark:text-gray-400 whitespace-pre-wrap break-words">
              {t('overview.weavedocFragment.note')}: {note.text}
            </p>
          ))}
        </div>
      )}

      {(fragment.cards.length > 0 || (search !== null && (search.conflicts.length > 0 || search.sameTextElsewhere.length > 0))) && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-gray-500 dark:text-gray-400">
          {fragment.cards.length > 0 && <span>{t('overview.weavedocFragment.cards')}:</span>}
          {fragment.cards.map((id) => {
            const target = truthPath?.(id);
            return target !== undefined ? (
              <button
                key={id}
                onClick={() => openFile(projectSlug, target)}
                className="font-mono px-1.5 py-0.5 rounded bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
              >
                {id}
              </button>
            ) : (
              <span key={id} className="font-mono">
                {id}
              </span>
            );
          })}
          {search !== null && search.conflicts.length > 0 && (
            <span className="text-red-700 dark:text-red-300">
              {t('overview.weavedocFragment.conflicts', { ids: search.conflicts.join(', ') })}
            </span>
          )}
          {search !== null && search.sameTextElsewhere.length > 0 && (
            <span>{t('overview.weavedocFragment.sameText', { cites: search.sameTextElsewhere.join(', ') })}</span>
          )}
        </div>
      )}

      <p className="mt-1 text-[10px] font-mono text-gray-400 dark:text-gray-500 break-all">{fragment.cite}</p>
    </div>
  );
}
