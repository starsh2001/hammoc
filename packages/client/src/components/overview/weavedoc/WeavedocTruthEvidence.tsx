/**
 * WeavedocTruthEvidence - what grounds one card, read when asked (WeaveDoc 0.12.0, schema 4)
 *
 * Schema-4 cards carry no body: the quotes a card rests on live in
 * `truths/evidence/tNNN.json`, which only the bundled runtime reads
 * (`truth evidence --json`). This disclosure asks for it the first time it is
 * opened — never on mount, never on a poll — and shows each entry with its
 * state now.
 *
 * It is an AUDIT view (handoff §1, §7): a quote is the source line a fact was
 * taken from, not a current fact and not an answer. The block says so in its
 * own heading, so nobody reads a quoted line as what the mine holds now.
 * A refusal is shown with its reason, never as "no evidence".
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, FileText, Loader2, RefreshCw } from 'lucide-react';
import type { WeavedocMaterial, WeavedocTruthEvidenceAnswer } from '@hammoc/shared';
import { weavedocCanonId } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import { methodologyStatusApi } from '../../../services/api/methodologyStatus.js';

type EvidenceState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'done'; answer: WeavedocTruthEvidenceAnswer }
  | { phase: 'error'; message: string };

/** Entry-state tones — the runtime's words (ok · check · broken · retracted); anything else is neutral. */
const STATE_TONE: Record<string, string> = {
  ok: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300',
  check: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
  broken: 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300',
  retracted: 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300',
};
const NEUTRAL = 'bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-300';

interface WeavedocTruthEvidenceProps {
  truthId: string;
  projectSlug: string;
  /** The status payload's materials — joined for a title and a file to open. */
  materials: readonly WeavedocMaterial[];
}

export function WeavedocTruthEvidence({ truthId, projectSlug, materials }: WeavedocTruthEvidenceProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<EvidenceState>({ phase: 'idle' });
  /** 0 = never asked. The first open asks; each reload asks again. */
  const [request, setRequest] = useState(0);

  useEffect(() => {
    if (request === 0) return;
    let cancelled = false;
    setState({ phase: 'loading' });
    methodologyStatusApi
      .getWeavedocTruthEvidence(projectSlug, truthId)
      .then((answer) => {
        if (!cancelled) setState({ phase: 'done', answer });
      })
      .catch((err: unknown) => {
        if (!cancelled) setState({ phase: 'error', message: err instanceof Error ? err.message : String(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [request, projectSlug, truthId]);

  const toggle = () => {
    if (!open && request === 0) setRequest(1);
    setOpen((prev) => !prev);
  };

  const materialOf = (id: string) => {
    const canon = weavedocCanonId(id) ?? id;
    return materials.find((m) => (weavedocCanonId(m.id) ?? m.id) === canon);
  };

  return (
    <div data-testid={`weavedoc-evidence-${truthId}`} className="mt-2" onClick={(e) => e.stopPropagation()}>
      <button
        data-testid={`weavedoc-evidence-toggle-${truthId}`}
        onClick={toggle}
        aria-expanded={open}
        className="inline-flex items-center gap-1 text-[11px] text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
      >
        <ChevronRight className={`w-3 h-3 transition-transform ${open ? 'rotate-90' : ''}`} />
        {t('overview.weavedocEvidence.toggle')}
      </button>

      {open && (
        <div
          data-testid={`weavedoc-evidence-body-${truthId}`}
          className="mt-1 rounded-md border border-dashed border-gray-300 dark:border-surface-line p-2 space-y-1.5"
        >
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-[10px] uppercase tracking-wider text-gray-500 dark:text-gray-400">
              {t('overview.weavedocEvidence.title')}
            </p>
            {state.phase !== 'loading' && state.phase !== 'idle' && (
              <button
                data-testid={`weavedoc-evidence-reload-${truthId}`}
                onClick={() => setRequest((n) => n + 1)}
                className="inline-flex items-center gap-1 text-[10px] text-gray-500 dark:text-gray-400 hover:text-violet-600 dark:hover:text-violet-400 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                {t('overview.weavedocEvidence.reload')}
              </button>
            )}
          </div>
          <p className="text-[11px] text-gray-500 dark:text-gray-400">{t('overview.weavedocEvidence.note')}</p>

          {(state.phase === 'loading' || state.phase === 'idle') && (
            <p className="flex items-center gap-1.5 text-[11px] text-violet-600 dark:text-violet-400">
              <Loader2 className="w-3 h-3 animate-spin" />
              {t('overview.weavedocEvidence.loading')}
            </p>
          )}
          {state.phase === 'error' && (
            <p className="text-[11px] text-red-700 dark:text-red-300">
              {t('overview.weavedocEvidence.failed', { message: state.message })}
            </p>
          )}
          {state.phase === 'done' && !state.answer.ok && (
            <p data-testid={`weavedoc-evidence-refused-${truthId}`} className="text-[11px] text-gray-600 dark:text-gray-300">
              {t(`overview.weavedocRuntime.refused.${state.answer.reason}`)}
              {state.answer.message !== undefined && ` (${state.answer.message})`}
            </p>
          )}
          {state.phase === 'done' && state.answer.ok && (
            <>
              <p data-testid={`weavedoc-evidence-grounding-${truthId}`} className="text-[11px] text-gray-600 dark:text-gray-300 break-words">
                {t('overview.weavedocEvidence.grounding', { state: state.answer.grounding.state })}
                {state.answer.grounding.reasons.length > 0 && ` — ${state.answer.grounding.reasons.join(' · ')}`}
              </p>
              {!state.answer.readable && (
                <p className="text-[11px] text-amber-700 dark:text-amber-300">{t('overview.weavedocEvidence.unreadable')}</p>
              )}
              {state.answer.entries.length === 0 ? (
                <p className="text-[11px] text-gray-500 dark:text-gray-400">{t('overview.weavedocEvidence.empty')}</p>
              ) : (
                <ul className="space-y-1.5 max-h-96 overflow-y-auto pr-1">
                  {state.answer.entries.map((entry) => {
                    const material = materialOf(entry.material);
                    const place = [entry.location, entry.anchor !== null && entry.anchor.length > 0 ? entry.anchor.join(' › ') : null]
                      .filter((part): part is string => part !== null && part !== '')
                      .join(' · ');
                    return (
                      <li key={entry.id} data-testid={`weavedoc-evidence-entry-${entry.id}`} className="text-[11px]">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="font-mono text-gray-500 dark:text-gray-400">{entry.role}</span>
                          {material !== undefined ? (
                            <button
                              onClick={() => openFile(projectSlug, material.filePath)}
                              title={material.filePath}
                              className="inline-flex items-center gap-1 font-mono text-gray-600 dark:text-gray-300 hover:text-violet-600 dark:hover:text-violet-400 hover:underline cursor-pointer"
                            >
                              <FileText className="w-3 h-3" />
                              {entry.material}
                            </button>
                          ) : (
                            <span className="font-mono text-gray-600 dark:text-gray-300">{entry.material}</span>
                          )}
                          {material?.title !== undefined && (
                            <span className="text-gray-500 dark:text-gray-400 truncate max-w-full">{material.title}</span>
                          )}
                          {place !== '' && <span className="font-mono text-gray-400 dark:text-gray-500 break-all">{place}</span>}
                          <span
                            data-testid={`weavedoc-evidence-state-${entry.id}`}
                            className={`text-[10px] px-1.5 py-0.5 rounded ${STATE_TONE[entry.state] ?? NEUTRAL}`}
                          >
                            {entry.state}
                          </span>
                          {entry.reasons.length > 0 && (
                            <span className="text-gray-500 dark:text-gray-400 break-words">{entry.reasons.join(' · ')}</span>
                          )}
                        </div>
                        {/* The source line verbatim — whitespace kept, nothing rewritten. */}
                        <pre className="mt-0.5 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-gray-700 dark:text-gray-200 bg-gray-50 dark:bg-surface-well rounded px-2 py-1">
                          {entry.quote}
                        </pre>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
