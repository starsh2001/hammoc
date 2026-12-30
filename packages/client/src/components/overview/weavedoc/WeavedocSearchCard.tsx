/**
 * WeavedocSearchCard - one search over the mine's current facts (WeaveDoc 0.12.0, search protocol 2)
 *
 * The truth browser below filters cards in the browser. This card asks the
 * bundled runtime's `weavedoc search` instead, and shows its packet as the
 * runtime splits it:
 *
 *  - facts — the eligible current facts, ranked: these are the answers, each with
 *    its claim, its citation and the runtime's judgment. A fact that stands in a
 *    judged `record` / `bind` pair carries the other side with it (`related`),
 *    printed under it — an eligible other side as a fact, an ineligible one as a
 *    reference.
 *  - pending / blocked — cards that matched but may NOT answer (contested,
 *    awaiting re-judgment, blocked, unknown …). They are references only: an id,
 *    the category and the blockers — no claim, never an answer.
 *  - unknown-scope conflicts — open conflicts with no target card that the query
 *    matched: which fact they touch is unknown.
 *
 * The runtime decides all of it; a rank is a position, never a confidence, and
 * none is shown. Search runs only when asked (Enter or the button), never on a
 * keystroke. It is lexical — the dashboard never runs the embedding command a
 * project's `.weavedoc-retrieval.json` names.
 *
 * "Nothing found" is said as what it is: this search found no current fact,
 * which is not proof the mine lacks it. A refusal (an unreadable ledger, a mine
 * that changed mid-read …) is shown with its reason, never as zero results.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Search } from 'lucide-react';
import type {
  WeavedocConflictRef,
  WeavedocFact,
  WeavedocFactRef,
  WeavedocSearchAnswer,
  WeavedocStatus,
} from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import { methodologyStatusApi } from '../../../services/api/methodologyStatus.js';
import { WeavedocBlockers, WeavedocCategoryBadge } from './WeavedocJudgment.js';
import { WeavedocTruthEvidence } from './WeavedocTruthEvidence.js';

interface WeavedocSearchCardProps {
  data: WeavedocStatus;
  projectSlug: string;
}

type SearchState =
  | { phase: 'idle' }
  | { phase: 'loading'; query: string }
  | { phase: 'done'; answer: WeavedocSearchAnswer }
  | { phase: 'error'; message: string };

/** A `related` entry is a compact fact when the runtime sent its claim, a reference otherwise. */
const isFact = (entry: WeavedocFact | WeavedocFactRef): entry is WeavedocFact => 'claim' in entry;

const SECTION_TITLE = 'text-xs font-semibold text-gray-700 dark:text-gray-200 mb-1';
const ITEM = 'rounded-lg border border-gray-200 dark:border-surface-line bg-white/70 dark:bg-surface-sunken/60 px-3 py-2';

export function WeavedocSearchCard({ data, projectSlug }: WeavedocSearchCardProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const [query, setQuery] = useState('');
  const [state, setState] = useState<SearchState>({ phase: 'idle' });

  const truthPaths = new Map(data.truths.map((truth) => [truth.id, truth.filePath]));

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

  /** A card id that opens its file when the status payload knows it. */
  const truthId = (id: string) => {
    const path = truthPaths.get(id);
    return path !== undefined ? (
      <button
        onClick={() => openFile(projectSlug, path)}
        className="text-[11px] font-mono text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
      >
        {id}
      </button>
    ) : (
      <span className="text-[11px] font-mono text-gray-500">{id}</span>
    );
  };

  /** A reference — id, category, blockers. Never a claim: it is not an answer. */
  const renderRef = (ref: WeavedocFactRef, testId: string) => (
    <div key={ref.id} data-testid={testId} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
      {truthId(ref.id)}
      <WeavedocCategoryBadge judgment={ref} />
      <WeavedocBlockers blockers={ref.blockers} />
      {(ref.conflicts?.length ?? 0) > 0 && (
        <span className="text-[10px] text-red-700 dark:text-red-300">
          {t('overview.weavedocJudgment.conflicts', { ids: ref.conflicts!.join(', ') })}
        </span>
      )}
    </div>
  );

  const renderConflict = (conflict: WeavedocConflictRef, testId: string) => (
    <li key={conflict.id} data-testid={testId} className="text-[11px] text-gray-700 dark:text-gray-200 break-words">
      <span className="font-mono">{conflict.id}</span>{' '}
      {t('overview.weavedocSearch.conflictLine', {
        candidates: conflict.candidates,
        targets: conflict.targets.length > 0 ? conflict.targets.join(', ') : '—',
      })}
      {conflict.tags.length > 0 && <span className="text-gray-500 dark:text-gray-400"> · {conflict.tags.join(', ')}</span>}
      {conflict.note !== null && conflict.note !== '' && (
        <span className="block text-gray-500 dark:text-gray-400">{conflict.note}</span>
      )}
    </li>
  );

  const renderFact = (fact: WeavedocFact, related: Array<WeavedocFact | WeavedocFactRef>) => {
    const cite = fact.cite;
    return (
      <li key={fact.id} data-testid={`weavedoc-search-fact-${fact.id}`} className={ITEM}>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          {truthId(fact.id)}
          <span className="text-sm text-gray-800 dark:text-gray-100 break-words min-w-0">{fact.claim}</span>
          <WeavedocCategoryBadge judgment={fact} />
        </div>
        {cite && (
          <p className="mt-0.5 text-[10px] font-mono text-gray-500 dark:text-gray-400 break-words">
            {[cite.material, cite.title, cite.location].filter((part) => part !== null && part !== '').join(' · ')}
          </p>
        )}
        {(fact.labels !== '' || fact.tags.length > 0) && (
          <p className="mt-0.5 text-[10px] text-gray-500 dark:text-gray-400 break-words">
            {[fact.tags.join(', '), fact.labels].filter((part) => part !== '').join(' · ')}
          </p>
        )}
        {fact.verification?.limit && (
          <p className="mt-0.5 text-[10px] text-gray-500 dark:text-gray-400 break-words">{fact.verification.limit}</p>
        )}
        {fact.fullText !== null && (
          <pre
            data-testid={`weavedoc-search-fulltext-${fact.id}`}
            className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs text-gray-700 dark:text-gray-200 bg-gray-50 dark:bg-surface-well rounded px-2 py-1"
          >
            {fact.fullText}
          </pre>
        )}
        {/* The judged pairs it stands in — the other side goes with the fact. */}
        {fact.relations.map((relation, i) => (
          <p key={`rel-${i}`} className="mt-0.5 text-[10px] font-mono text-gray-500 dark:text-gray-400 break-words">
            [{relation.verdict}] {relation.with.join(', ')}
            {relation.tighter !== null && ` (tighter: ${relation.tighter})`}
            {relation.issue !== null && relation.issue !== '' && ` — ${relation.issue}`}
          </p>
        ))}
        {related.length > 0 && (
          <div
            data-testid={`weavedoc-search-related-${fact.id}`}
            className="mt-1 pl-2 border-l-2 border-violet-200 dark:border-violet-800/60 space-y-0.5"
          >
            {related.map((entry) => (
              <div key={entry.id} data-testid={`weavedoc-search-related-${fact.id}-${entry.id}`} className="text-[11px]">
                <span className="text-gray-500 dark:text-gray-400">
                  {t('overview.weavedocSearch.relatedVia', { verdict: entry.via?.verdict ?? '' })}{' '}
                </span>
                {isFact(entry) ? (
                  <span className="inline-flex flex-wrap items-center gap-x-2">
                    {truthId(entry.id)}
                    <span className="text-gray-800 dark:text-gray-100 break-words">{entry.claim}</span>
                    <WeavedocCategoryBadge judgment={entry} />
                  </span>
                ) : (
                  renderRef(entry, `weavedoc-search-related-ref-${entry.id}`)
                )}
              </div>
            ))}
          </div>
        )}
        <WeavedocTruthEvidence truthId={fact.id} projectSlug={projectSlug} materials={data.materials} />
      </li>
    );
  };

  // A related entry belongs under the fact that pulled it in (`via.with`).
  const relatedOf = (factId: string) => (result?.related ?? []).filter((entry) => entry.via?.with === factId);
  const factIds = new Set((result?.facts ?? []).map((fact) => fact.id));
  const strayRelated = (result?.related ?? []).filter((entry) => entry.via === undefined || !factIds.has(entry.via.with));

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
          <p data-testid="weavedoc-search-summary" className="text-[11px] text-gray-500 dark:text-gray-400">
            {t('overview.weavedocSearch.summary', {
              facts: result.facts.length,
              matched: result.counts.matched,
              cards: result.counts.cards,
            })}
            {' · '}
            {t('overview.weavedocCurrent.authority', { authority: result.authority })}
            {' · '}
            {t('overview.weavedocSearch.lexicalOnly')}
          </p>

          {result.noneFound && (
            <p data-testid="weavedoc-search-none" className="text-sm text-gray-600 dark:text-gray-300">
              {t('overview.weavedocSearch.noneFound')}
            </p>
          )}

          {result.facts.length > 0 && (
            <section>
              <h3 className={SECTION_TITLE}>{t('overview.weavedocSearch.factsTitle')}</h3>
              <ul className="space-y-1">{result.facts.map((fact) => renderFact(fact, relatedOf(fact.id)))}</ul>
            </section>
          )}

          {strayRelated.length > 0 && (
            <section data-testid="weavedoc-search-related">
              <h3 className={SECTION_TITLE}>{t('overview.weavedocSearch.relatedTitle')}</h3>
              <div className="space-y-1">
                {strayRelated.map((entry) =>
                  isFact(entry) ? (
                    <div key={entry.id} className="flex flex-wrap items-center gap-x-2 text-[11px]">
                      {truthId(entry.id)}
                      <span className="text-gray-800 dark:text-gray-100 break-words">{entry.claim}</span>
                      <WeavedocCategoryBadge judgment={entry} />
                    </div>
                  ) : (
                    renderRef(entry, `weavedoc-search-related-ref-${entry.id}`)
                  ),
                )}
              </div>
            </section>
          )}

          {(['pending', 'blocked'] as const).map((group) =>
            result[group].length > 0 ? (
              <section key={group} data-testid={`weavedoc-search-${group}`}>
                <h3 className={SECTION_TITLE}>{t(`overview.weavedocSearch.${group}Title`)}</h3>
                <div className="space-y-1">
                  {result[group].map((ref) => renderRef(ref, `weavedoc-search-${group}-${ref.id}`))}
                </div>
                {result.truncated[group] && (
                  <p className="mt-1 text-[10px] text-gray-500 dark:text-gray-400">
                    {t('overview.weavedocSearch.truncated', {
                      shown: result[group].length,
                      matched: group === 'pending' ? result.counts.pendingMatched : result.counts.blockedMatched,
                    })}
                  </p>
                )}
              </section>
            ) : null,
          )}

          {result.unknownScope.length > 0 && (
            <section data-testid="weavedoc-search-unknown-scope">
              <h3 className="text-xs font-semibold text-amber-700 dark:text-amber-300 mb-1">
                {t('overview.weavedocSearch.unknownScopeTitle')}
              </h3>
              <ul className="space-y-0.5">
                {result.unknownScope.map((c) => renderConflict(c, `weavedoc-search-unknown-scope-${c.id}`))}
              </ul>
              {result.truncated.unknownScope && (
                <p className="mt-1 text-[10px] text-gray-500 dark:text-gray-400">
                  {t('overview.weavedocSearch.truncated', {
                    shown: result.unknownScope.length,
                    matched: result.counts.unknownScopeMatched,
                  })}
                </p>
              )}
            </section>
          )}

          {result.conflicts.length > 0 && (
            <section data-testid="weavedoc-search-conflicts">
              <h3 className="text-xs font-semibold text-red-700 dark:text-red-300 mb-1">
                {t('overview.weavedocSearch.conflictsTitle')}
              </h3>
              <ul className="space-y-0.5">
                {result.conflicts.map((c) => renderConflict(c, `weavedoc-search-conflict-${c.id}`))}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
