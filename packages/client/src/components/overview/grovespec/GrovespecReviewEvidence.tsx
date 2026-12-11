/**
 * GrovespecReviewEvidence - "what did the code review actually look at"
 * block under a node's code-review cycle (Story BS-43)
 *
 * Two layers with separate data sources:
 *
 *  - The summary (reviewed commit, verdict owner, record file) comes from the
 *    polled status response — plain file values, no git.
 *  - "Show evidence" fetches the server's git reading ON DEMAND: never on
 *    focus change, never cached, a cancelled flag drops a late answer from a
 *    node the user already left (the parent keys this block by node id, so a
 *    node change also resets it to collapsed).
 *
 * Wording discipline (story Risk ①): the block states recorded facts and their
 * relation to the current tree — it never calls a review valid or void, never
 * reads a test log to decide success, and never names which task changed a
 * file. Read-only: the only actions are copy and open-file; approve/fix stay on
 * the next-step card.
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy } from 'lucide-react';
import type { GrovespecEvidenceFile, GrovespecReviewCycle, GrovespecReviewEvidence as Evidence } from '@hammoc/shared';

import { methodologyStatusApi } from '../../../services/api/methodologyStatus.js';
import { useFileStore } from '../../../stores/fileStore.js';

interface GrovespecReviewEvidenceProps {
  cycle: GrovespecReviewCycle;
  projectSlug: string;
  /** The node's project-relative task file — left out of the "changed" comparison. */
  taskFilePath?: string;
}

type FetchState = { phase: 'loading' } | { phase: 'error' } | { phase: 'loaded'; data: Evidence };

const short = (sha: string) => sha.slice(0, 7);

const MUTED = 'text-gray-500 dark:text-gray-400';
const BODY = 'text-gray-700 dark:text-gray-200';
const MONO = 'font-mono break-all';

function CopySha({ sha }: { sha: string }) {
  const { t } = useTranslation('common');
  const [copied, setCopied] = useState(false);
  // CodeBlock's clipboard idiom (no shared util): navigator.clipboard with the
  // textarea fallback for non-secure contexts, then a short "copied" state.
  const copy = async () => {
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(sha);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = sha;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <button
      type="button"
      onClick={copy}
      aria-label={t('overview.grovespecNode.evidence.copySha')}
      title={t('overview.grovespecNode.evidence.copySha')}
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-gray-100 dark:hover:bg-surface-subtle ${MUTED}`}
    >
      {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
      {copied && <span>{t('overview.grovespecNode.evidence.copied')}</span>}
    </button>
  );
}

export function GrovespecReviewEvidence({ cycle, projectSlug, taskFilePath }: GrovespecReviewEvidenceProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const [expanded, setExpanded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [fetchState, setFetchState] = useState<FetchState>({ phase: 'loading' });
  const nodeId = cycle.nodeId;
  const reviewedCommit = cycle.reviewedCommit;
  const k = (key: string) => `overview.grovespecNode.evidence.${key}`;

  // Re-read when the review it describes changes (a new seal names another
  // commit) — the open evidence must never be the previous review's answer.
  useEffect(() => {
    if (!expanded) return;
    let cancelled = false;
    setFetchState({ phase: 'loading' });
    methodologyStatusApi
      .getGrovespecReviewEvidence(projectSlug, nodeId)
      .then((data) => {
        if (!cancelled) setFetchState({ phase: 'loaded', data });
      })
      .catch(() => {
        if (!cancelled) setFetchState({ phase: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, attempt, projectSlug, nodeId, reviewedCommit]);

  const rc = cycle.reviewedCommit;
  const previousCycleSeal = rc !== undefined && (cycle.status === 'in-progress' || cycle.status === 'escalated');
  const approvedBy =
    cycle.approvedBy === undefined
      ? t(k('approvedBy.none'))
      : ['human', 'machine', 'pending'].includes(cycle.approvedBy)
        ? t(k(`approvedBy.${cycle.approvedBy}`))
        : cycle.approvedBy;
  const statusLabel =
    cycle.status === 'passed'
      ? t('overview.grovespecNode.statusPassed')
      : cycle.status === 'in-progress'
        ? t('overview.grovespecNode.statusInProgress')
        : cycle.status === 'escalated'
          ? t('overview.grovespecNode.statusEscalated')
          : cycle.status;

  const fileButton = (path: string, label: string) => (
    <button
      type="button"
      onClick={() => openFile(projectSlug, path)}
      className="text-left text-blue-600 dark:text-blue-400 hover:underline"
    >
      {label}
    </button>
  );

  const fileList = (files: GrovespecEvidenceFile[]) => (
    <ul className="space-y-0.5 ml-2">
      {files.map((f) => (
        <li key={f.repoPath} className={MONO}>
          {f.path !== null ? (
            fileButton(f.path, f.path)
          ) : (
            // Outside the project (a nested project's parent repo) — no file
            // editor route reaches it, so it stays text.
            <span className={MUTED}>{f.repoPath}</span>
          )}
        </li>
      ))}
    </ul>
  );

  const changesLabel = (commitsSince: number, dirty: boolean) =>
    commitsSince > 0 && dirty
      ? t(k('changesBoth'), { count: commitsSince })
      : commitsSince > 0
        ? t(k('changesCommits'), { count: commitsSince })
        : t(k('changesDirty'));

  const renderCurrent = (data: Evidence) => {
    const { scope, current, head } = data;
    if (scope === undefined || current === undefined) return null;
    const anyChange = current.commitsSince > 0 || current.dirty;
    const taskFileInScope = taskFilePath !== undefined && scope.files.some((f) => f.path === taskFilePath);
    let line: string;
    if (scope.files.length === (taskFileInScope ? 1 : 0)) {
      // No compared task files (the task file itself is left out) → nothing to
      // compare against; an empty set never reads as "unchanged".
      line = anyChange
        ? t(k('currentNoScopeWith'), { changes: changesLabel(current.commitsSince, current.dirty) })
        : t(k('currentNoScopeWithout'));
    } else if (current.changedFiles.length > 0) {
      line = t(k('currentChanged'), { count: current.changedFiles.length });
    } else if (anyChange) {
      line = t(k('currentOthers'), { changes: changesLabel(current.commitsSince, current.dirty) });
    } else {
      line = t(k('currentNone'));
    }
    return (
      <div>
        <p className={`text-[10px] uppercase tracking-wider ${MUTED}`}>{t(k('currentTitle'))}</p>
        {head !== null && <p className={`${MUTED} font-mono`}>{t(k('currentHead'), { sha: short(head) })}</p>}
        <p className={BODY}>{line}</p>
        {current.changedFiles.length > 0 && fileList(current.changedFiles)}
        {taskFileInScope && <p className={MUTED}>{t(k('taskFileNote'))}</p>}
      </div>
    );
  };

  const renderTest = (data: Evidence) => {
    const test = data.test;
    if (test === null) return null;
    const lt = test.lastTest;
    const exitLine =
      lt?.exit !== undefined
        ? lt.exit === 0
          ? t(k('exitPassed'))
          : t(k('exitFailed'), { code: lt.exit })
        : test.logPath !== undefined
          ? t(k('exitLogOnly'))
          : t(k('exitNone'));
    const vsTarget =
      test.versusTarget === 'same' ? t(k('vsTargetSame'))
        : test.versusTarget === 'different' ? t(k('vsTargetDifferent'), { sha: short(lt?.commit ?? '') })
          : test.versusTarget === 'no-run-commit' ? t(k('vsTargetNoRunCommit'))
            : test.versusTarget === 'no-target' ? t(k('vsTargetNoTarget'))
              : test.versusTarget === 'unsealed' ? t(k('vsTargetUnsealed'))
                : test.versusTarget === 'target-unresolved' ? t(k('vsTargetTargetUnresolved'))
                  : test.versusTarget === 'run-unresolved' ? t(k('vsTargetRunUnresolved'))
                    : null;
    return (
      <div>
        <p className={`text-[10px] uppercase tracking-wider ${MUTED}`}>{t(k('testTitle'))}</p>
        {lt?.command !== undefined && (
          <p className={BODY}>
            <span className={MUTED}>{t(k('testCommand'))} </span>
            <span className="font-mono">{lt.command}</span>
          </p>
        )}
        {lt?.when !== undefined && (
          <p className={BODY}>
            <span className={MUTED}>{t(k('testWhen'))} </span>
            <span className={MONO}>{lt.when}</span>
          </p>
        )}
        {lt?.commit !== undefined && (
          <p className={BODY}>
            <span className={MUTED}>{t(k('testCommit'))} </span>
            <span className={MONO}>{short(lt.commit)}</span>
          </p>
        )}
        <p className={BODY}>
          <span className={MUTED}>{t(k('testResult'))} </span>
          {exitLine}
        </p>
        {vsTarget !== null && <p className={BODY}>{vsTarget}</p>}
        {test.versusHead === 'different' && <p className={BODY}>{t(k('vsHeadDifferent'))}</p>}
        {test.versusHead === 'run-unresolved' && <p className={BODY}>{t(k('vsHeadRunUnresolved'))}</p>}
        {test.logPath !== undefined && <p>{fileButton(test.logPath, t(k('openLog')))}</p>}
      </div>
    );
  };

  const renderEvidence = () => {
    if (fetchState.phase === 'loading') {
      return <p className={MUTED}>{t(k('loading'))}</p>;
    }
    if (fetchState.phase === 'error') {
      return (
        <p className={MUTED}>
          {t(k('loadError'))}
          {' · '}
          <button type="button" onClick={() => setAttempt((n) => n + 1)} className="hover:underline">
            {t(k('retry'))}
          </button>
        </p>
      );
    }
    const data = fetchState.data;
    const reason = data.reason !== null ? t(k(`reason.${data.reason}`)) : null;
    return (
      <div className="space-y-2">
        {reason !== null ? (
          <>
            <p className={BODY}>{t(k('unresolved'), { reason })}</p>
            {data.reason !== 'no-record' && data.reason !== 'invalid-node' && data.reason !== 'not-grovespec' && (
              <p className={MUTED}>{t(k('notComparable'), { reason })}</p>
            )}
            <p className={MUTED}>
              <button type="button" onClick={() => setAttempt((n) => n + 1)} className="hover:underline">
                {t(k('retry'))}
              </button>
            </p>
          </>
        ) : (
          <>
            {data.target !== undefined && (
              <p className={BODY}>
                <span className="break-words">{data.target.subject}</span>{' '}
                <span className={`${MUTED} ${MONO}`}>{data.target.authoredAt}</span>
              </p>
            )}
            {data.scope !== undefined && data.target !== undefined && (
              <div>
                <p className={`text-[10px] uppercase tracking-wider ${MUTED}`}>{t(k('scopeTitle'))}</p>
                <p className={`${BODY} font-mono`}>{t(k('scopeHeader'), { sha: short(data.target.commit) })}</p>
                {data.scope.commits.length === 0 ? (
                  <p className={BODY}>{t(k('scopeEmpty'))}</p>
                ) : (
                  <>
                    <p className={MUTED}>{t(k('scopeNote'))}</p>
                    <ul className="space-y-0.5 ml-2">
                      {data.scope.commits.map((c) => (
                        <li key={c.commit} className="flex gap-1.5 min-w-0">
                          <span className={`font-mono flex-shrink-0 ${MUTED}`}>{short(c.commit)}</span>
                          <span className={`min-w-0 break-words ${BODY}`}>{c.subject}</span>
                        </li>
                      ))}
                    </ul>
                    {data.scope.files.length > 0 && fileList(data.scope.files)}
                  </>
                )}
                {data.scope.files.length > 0 && <p className={MUTED}>{t(k('currentContentNote'))}</p>}
              </div>
            )}
            {renderCurrent(data)}
          </>
        )}
        {renderTest(data)}
      </div>
    );
  };

  const panelId = `grovespec-evidence-${nodeId}`;
  return (
    <div className="text-xs space-y-1 border-l-2 border-gray-200 dark:border-surface-line-subtle pl-2">
      <p className={`text-[10px] uppercase tracking-wider ${MUTED}`}>{t(k('title'))}</p>
      <p className={BODY}>
        <span className="font-mono">{nodeId}</span>
        {statusLabel !== undefined && <span className={MUTED}> · {statusLabel}</span>}
      </p>
      <p className={BODY}>
        <span className={MUTED}>{t(k('approvedByLabel'))} </span>
        {approvedBy}
      </p>
      <div className={`flex flex-wrap items-center gap-x-1 ${BODY}`}>
        <span className={MUTED}>{t(k('targetLabel'))}</span>
        {rc !== undefined ? (
          <>
            <span className={MONO} title={rc}>
              {short(rc)}
            </span>
            <CopySha sha={rc} />
          </>
        ) : (
          <span>{t(k('targetUnknown'))}</span>
        )}
      </div>
      {previousCycleSeal && <p className="text-amber-600 dark:text-amber-400">{t(k('previousSeal'))}</p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {cycle.recordPath !== undefined && fileButton(cycle.recordPath, t(k('openRecord')))}
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-controls={panelId}
          className="text-blue-600 dark:text-blue-400 hover:underline"
        >
          {expanded ? t(k('hide')) : t(k('show'))}
        </button>
      </div>
      {expanded && (
        <div id={panelId} className="pt-1">
          {renderEvidence()}
        </div>
      )}
    </div>
  );
}
