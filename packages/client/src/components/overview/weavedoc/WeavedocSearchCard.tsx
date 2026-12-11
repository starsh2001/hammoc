/**
 * WeavedocSearchCard - one search over the mine's cards and its materials' own
 * lines (WeaveDoc 0.11.0)
 *
 * The truth browser below searches cards only, in the browser. A mine whose
 * materials answer from their own lines needs the other half: this card asks
 * the bundled runtime's `weavedoc search` (protocol 1) and shows its packet —
 * cards first, as the canonical current, then fragments, each labelled with
 * what it may do now. The runtime decides that ("may answer", or why not); a
 * rank is a position, never a confidence, and none is shown.
 *
 * Search runs only when asked (Enter or the button), never on a keystroke: a
 * search re-reads every material. It is lexical — the dashboard never runs the
 * embedding command a project's `.weavedoc-retrieval.json` names.
 *
 * "Nothing found" is said as what it is: this search found no evidence, which
 * is not proof the mine lacks it.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Search } from 'lucide-react';
import type { WeavedocSearchAnswer, WeavedocStatus } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import { methodologyStatusApi } from '../../../services/api/methodologyStatus.js';
import { isUnknownVerification, runtimeVerification } from '../../../utils/weavedocFragments.js';
import { WeavedocFragmentRow } from './WeavedocFragmentRow.js';

interface WeavedocSearchCardProps {
  data: WeavedocStatus;
  projectSlug: string;
}

type SearchState =
  | { phase: 'idle' }
  | { phase: 'loading'; query: string }
  | { phase: 'done'; answer: WeavedocSearchAnswer }
  | { phase: 'error'; message: string };

export function WeavedocSearchCard({ data, projectSlug }: WeavedocSearchCardProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const [query, setQuery] = useState('');
  const [state, setState] = useState<SearchState>({ phase: 'idle' });

  const truthPaths = new Map(data.truths.map((truth) => [truth.id, truth.filePath]));
  const materialPaths = new Map(data.materials.map((material) => [material.id, material.filePath]));

  const run = () => {
    const q = query.trim();
    if (q === '' || state.phase === 'loading') return;
    setState({ phase: 'loading', query: q });
    methodologyStatusApi
      .searchWeavedoc(projectSlug, q)
      .then((answer) => setState({ phase: 'done', answer }))
      .catch((err: unknown) => setState({ phase: 'error', message: err instanceof Error ? err.message : String(err) }));
  };

  const answer = state.phase === 'done' ? state.answer : null;
  const result = answer !== null && answer.ok ? answer : null;

  return (
    <div
      data-testid="weavedoc-search-card"
      className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5"
    >
      <div className="flex items-center gap-2 mb-1 min-w-0">
        <Search className="w-5 h-5 text-gray-600 dark:text-gray-300 flex-shrink-0" />
        <h2 className="font-semibold text-gray-900 dark:text-white truncate">{t('overview.weavedocSearch.title')}</h2>
      </div>
      <p className="text-[11px] text-gray-500 dark:text-gray-400 mb-3">{t('overview.weavedocSearch.subtitle')}</p>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          run();
        }}
        className="flex gap-2 mb-3"
      >
        <input
          data-testid="weavedoc-search-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('overview.weavedocSearch.placeholder')}
          aria-label={t('overview.weavedocSearch.placeholder')}
          className="flex-1 min-w-0 bg-white dark:bg-surface-sunken border border-gray-300 dark:border-surface-line rounded-lg px-3 py-2 text-sm text-gray-900 dark:text-white placeholder:text-gray-400 focus:outline-none focus:border-violet-400"
        />
        <button
          type="submit"
          data-testid="weavedoc-search-submit"
          disabled={query.trim() === '' || state.phase === 'loading'}
          className="flex-shrink-0 px-3 py-2 rounded-lg text-sm bg-violet-600 dark:bg-violet-500 text-white disabled:opacity-50 disabled:cursor-not-allowed hover:bg-violet-700 dark:hover:bg-violet-600 cursor-pointer"
        >
          {state.phase === 'loading' ? <Loader2 className="w-4 h-4 animate-spin" /> : t('overview.weavedocSearch.submit')}
        </button>
      </form>

      {state.phase === 'error' && (
        <p className="text-xs text-red-700 dark:text-red-300">{t('overview.weavedocSearch.failed', { message: state.message })}</p>
      )}
      {answer !== null && !answer.ok && (
        <p data-testid="weavedoc-search-refused" className="text-xs text-gray-600 dark:text-gray-300">
          {t(`overview.weavedocRuntime.refused.${answer.reason}`)}
          {answer.message !== undefined && ` (${answer.message})`}
        </p>
      )}

      {result !== null && (
        <div data-testid="weavedoc-search-results" className="space-y-3">
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            {t('overview.weavedocSearch.summary', {
              truths: result.truths.length,
              fragments: result.fragments.length,
              materials: result.corpus.materials,
            })}
            {result.corpus.withheldRetractedFragments > 0 &&
              ` · ${t('overview.weavedocSearch.withheld', { count: result.corpus.withheldRetractedFragments })}`}
            {' · '}
            {t('overview.weavedocSearch.lexicalOnly')}
          </p>

          {/* The rulings could not be read whole: every fragment answers nothing until they can.
              Said only when a found line comes from a fragment-answering material — a
              truth-only material's lines never answer, so the rulings change nothing there. */}
          {!result.effects.known && result.fragments.some((f) => f.material.answerBasis === 'fragments') && (
            <p
              data-testid="weavedoc-search-effects-unknown"
              className="text-[11px] rounded bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 px-2 py-1 break-words"
            >
              {t('overview.weavedocSearch.effectsUnknown')}
            </p>
          )}

          {result.noneFound && (
            <p data-testid="weavedoc-search-none" className="text-sm text-gray-600 dark:text-gray-300">
              {t('overview.weavedocSearch.noneFound')}
            </p>
          )}

          {result.truths.length > 0 && (
            <section>
              <h3 className="text-xs font-semibold text-gray-700 dark:text-gray-200 mb-1">
                {t('overview.weavedocSearch.truthsTitle')}
              </h3>
              <ul className="space-y-1">
                {result.truths.map((truth) => {
                  const path = truthPaths.get(truth.id);
                  return (
                    <li
                      key={truth.id}
                      data-testid={`weavedoc-search-truth-${truth.id}`}
                      className="rounded-lg border border-gray-200 dark:border-surface-line bg-white/70 dark:bg-surface-sunken/60 px-3 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        {path !== undefined ? (
                          <button
                            onClick={() => openFile(projectSlug, path)}
                            className="text-[11px] font-mono text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
                          >
                            {truth.id}
                          </button>
                        ) : (
                          <span className="text-[11px] font-mono text-gray-500">{truth.id}</span>
                        )}
                        <span className="text-sm text-gray-800 dark:text-gray-100 break-words min-w-0">{truth.claim}</span>
                        <span className="text-[10px] font-mono text-gray-400 dark:text-gray-500">{truth.source}</span>
                        <span className="text-[10px] text-gray-500 dark:text-gray-400" title={truth.verification}>
                          {runtimeVerification(truth.verification) !== null
                            ? t(`overview.weavedocDistribution.${runtimeVerification(truth.verification)}`)
                            : isUnknownVerification(truth.verification)
                              ? t('overview.weavedocSearch.verificationUnknown')
                              : truth.verification}
                        </span>
                        {truth.linked && (
                          <span data-testid={`weavedoc-search-truth-linked-${truth.id}`} className="text-[10px] text-gray-500 dark:text-gray-400">
                            {truth.recordWith !== null
                              ? t('overview.weavedocSearch.recordWith', { id: truth.recordWith })
                              : t('overview.weavedocSearch.linked')}
                          </span>
                        )}
                        {truth.conflicts.length > 0 && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300">
                            {t('overview.weavedocFragment.conflicts', { ids: truth.conflicts.join(', ') })}
                          </span>
                        )}
                      </div>
                      {truth.labels !== '' && (
                        <p className="mt-0.5 text-[10px] text-gray-500 dark:text-gray-400 break-words">{truth.labels}</p>
                      )}
                      <p className="mt-1 text-xs text-gray-700 dark:text-gray-200 whitespace-pre-wrap break-words">{truth.body}</p>
                      {truth.adjudications.map((line, i) => (
                        <p key={i} className="mt-0.5 text-[10px] font-mono text-gray-500 dark:text-gray-400 break-words">
                          {line}
                        </p>
                      ))}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {result.fragments.length > 0 && (
            <section>
              <h3 className="text-xs font-semibold text-gray-700 dark:text-gray-200 mb-1">
                {t('overview.weavedocSearch.fragmentsTitle')}
              </h3>
              <div className="space-y-1.5">
                {result.fragments.map((fragment) => (
                  <WeavedocFragmentRow
                    key={fragment.cite}
                    fragment={fragment}
                    projectSlug={projectSlug}
                    filePath={materialPaths.get(fragment.material.id) ?? `${data.config.paths.materials}/${fragment.material.id}/converted.md`}
                    truthPath={(id) => truthPaths.get(id)}
                    showMaterial
                  />
                ))}
              </div>
            </section>
          )}

          {result.conflicts.length > 0 && (
            <section>
              <h3 className="text-xs font-semibold text-red-700 dark:text-red-300 mb-1">
                {t('overview.weavedocSearch.conflictsTitle')}
              </h3>
              {result.conflicts.map((conflict) => (
                <div key={conflict.id} className="text-[11px] text-gray-700 dark:text-gray-200 mb-1">
                  <span className="font-mono">{conflict.id}</span>
                  <ul className="ml-3 list-disc">
                    {/* Both sides, each with its source and verbatim quote (FORMATS output contract, rule 2). */}
                    {conflict.candidates.map((c, i) => (
                      <li key={i} data-testid={`weavedoc-search-conflict-${conflict.id}-${i}`} className="break-words">
                        {c.claim}{' '}
                        <span className="font-mono text-gray-500">
                          ({c.source}
                          {c.location !== null && ` ${c.location}`})
                        </span>
                        {c.quote !== null && (
                          <span className="block mt-0.5 pl-2 border-l-2 border-red-200 dark:border-red-900/60 text-gray-600 dark:text-gray-300 whitespace-pre-wrap">
                            {c.quote}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          )}

          {result.pendingDisplacements.length > 0 && (
            <p className="text-[11px] text-amber-700 dark:text-amber-300">
              {t('overview.weavedocSearch.pending', {
                materials: [...new Set(result.pendingDisplacements.map((d) => d.material))].join(', '),
              })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
