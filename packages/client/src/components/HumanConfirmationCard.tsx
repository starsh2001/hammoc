/**
 * Story 64.2: human confirmation cards — an AI's request that only a person may grant, raised
 * by the Hammoc tool instead of a refusal. The server holds the cards in memory per requesting
 * conversation. Story 64.3 adds two kinds beside the resume card (64.2, now with its reasons):
 * a change only a Bypass conversation may make (tool-call), and a launch that needs a run level
 * picked (run-level — answered with Auto or Bypass). Story 64.4: a tool-call card also stands
 * for a working-tree change while other work runs in its project, listing that work. Story 64.5:
 * and for a reservation on another project's conversation — when, with which permission, where.
 *
 *  · `HumanConfirmationCards` — pinned above the chat input of the requesting conversation
 *    (the backup card's place): REST once on entry and on every reconnect, the session room's
 *    `confirmation:cards` push in between — so the card outlives the turn, a reload, a reopen.
 *  · `HumanConfirmationCardView` — one card, also drawn in Hami's decisions.
 *
 * An answer goes over the socket as `decisions:respond` (interactionType 'confirmation'; a
 * run-level card's pick rides `response`); the server runs the action then and there and the
 * card shows its result. Nothing here lets the model answer (Epic 64 hard constraint 1).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Check, FileDiff, Hand, Loader2, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { CODEX_APPROVAL_POLICIES, CODEX_SANDBOX_POLICIES } from '@hammoc/shared';
import type {
  ConfirmationCodexPolicy,
  ConfirmationInputItem,
  DecisionRespondAck,
  HumanConfirmationCard,
  HumanConfirmationState,
  RunLevelConfirmationContent,
  RunnerResumeConfirmationContent,
  RunnerRunLevel,
  ToolCallConfirmationBusy,
  ToolCallConfirmationContent,
} from '@hammoc/shared';
import { confirmationsApi } from '../services/api/confirmations';
import { scriptRunnerApi } from '../services/api/scriptRunner';
import { getSocket } from '../services/socket';
import { interjectionCauseText } from './scriptRunner/runnerUi';
import { permissionModeLabel } from './scriptRunner/RunnerRunLevelDialog';
import { LazyDiffViewer } from './LazyDiffViewer';
import { useProjectLabel } from '../hooks/useProjectLabel';

type T = (key: string, opts?: Record<string, unknown>) => string;

/**
 * RU-05.1 v2 #18: a Codex approval × sandbox by the names the input row's two chips show
 * (`codexControls`, the `chat` namespace); a value this client does not know stays as is.
 */
function codexPolicyLabel(p: ConfirmationCodexPolicy, t: T): string {
  const approval = (CODEX_APPROVAL_POLICIES as readonly string[]).includes(p.approvalPolicy) ? t(`codexControls.approval.${p.approvalPolicy}.label`) : p.approvalPolicy;
  const sandbox = (CODEX_SANDBOX_POLICIES as readonly string[]).includes(p.sandboxPolicy) ? t(`codexControls.sandbox.${p.sandboxPolicy}.label`) : p.sandboxPolicy;
  return `${approval} × ${sandbox}`;
}

/**
 * Send a person's answer to a card (a run-level card's approval names the level). False when
 * the socket is down (nothing was sent). `onAck` gets the server's word once it handled the answer.
 */
export function respondToConfirmation(
  card: HumanConfirmationCard,
  approved: boolean,
  runLevel: RunnerRunLevel | undefined,
  onAck: (ack: DecisionRespondAck) => void,
): boolean {
  const socket = getSocket();
  if (!socket.connected) return false;
  socket.emit(
    'decisions:respond',
    {
      sessionId: card.callerSessionId,
      requestId: card.id,
      approved,
      interactionType: 'confirmation',
      ...(runLevel ? { response: runLevel } : {}),
    },
    onAck,
  );
  return true;
}

/**
 * Story 64.3 (AC 8, 14): the card carries something only its conversation's card can show —
 * edited code, or an input value too long to carry — so it is answered there, not in a list.
 */
export function confirmationAnsweredInConversation(card: HumanConfirmationCard): boolean {
  if (card.action === 'runner-resume') return card.content.edited;
  return card.content.items.some((i) => i.foldedChars !== undefined);
}

interface CardViewProps {
  card: HumanConfirmationCard;
  /** Drawn in the requesting conversation itself ("this conversation's AI"). */
  inConversation: boolean;
  /** An answer was sent and the server has not settled it yet. */
  sending?: boolean;
  /** Omit to show no answer buttons (Hami's list for a card answered in its conversation). */
  onRespond?: (approved: boolean, runLevel?: RunnerRunLevel) => void;
  onNavigate?: () => void;
}

const buttonBase =
  'flex items-center gap-1.5 px-4 py-2 text-sm rounded-md border disabled:opacity-50 disabled:cursor-not-allowed transition-colors';
const approveClass = `${buttonBase} bg-green-50 hover:bg-green-100 text-green-700 border-green-200 dark:bg-green-900/20 dark:hover:bg-green-900/40 dark:text-green-400 dark:border-green-800`;
const bypassClass = `${buttonBase} bg-amber-50 hover:bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-900/20 dark:hover:bg-amber-900/40 dark:text-amber-300 dark:border-amber-800`;
const denyClass = `${buttonBase} bg-red-50 hover:bg-red-100 text-red-700 border-red-200 dark:bg-red-900/20 dark:hover:bg-red-900/40 dark:text-red-400 dark:border-red-800`;
const linkClass = 'font-medium text-blue-600 underline underline-offset-2 hover:text-blue-700 dark:text-blue-400';
const smallButtonClass =
  'inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 text-xs text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700';

function cardTitle(card: HumanConfirmationCard, t: T): string {
  if (card.action === 'runner-resume') return t('confirmation.runnerResume.title', { run: card.content.runName });
  if (card.action === 'tool-call') {
    // RU-03.2.2 v2 #13: the tool's name in the viewer's language — its declared (English) title only for a tool this client does not know.
    const title = t(`confirmation.toolTitles.${card.content.toolName}`, { defaultValue: card.content.toolTitle });
    return t('confirmation.toolCall.title', { title });
  }
  return t('confirmation.runLevel.title');
}

/** One line for an ended (or settling) card. */
function outcomeText(card: HumanConfirmationCard, t: T, ts: T): string {
  const resume = card.action === 'runner-resume';
  const o = card.outcome;
  switch (card.status) {
    case 'settling':
      return resume ? t('confirmation.result.settling') : t('confirmation.result.settlingCall');
    case 'approved':
      if (resume) {
        return o?.skippedHeld?.length ? t('confirmation.result.approvedSkipped', { names: o.skippedHeld.join(', ') }) : t('confirmation.result.approved');
      }
      if (card.action === 'run-level' && o?.runLevel) {
        return t('confirmation.result.approvedLaunch', { level: permissionModeLabel(o.runLevel, ts), summary: o.summary ?? '' });
      }
      return t('confirmation.result.approvedCall', { summary: o?.summary ?? '' });
    case 'denied':
      return t('confirmation.result.denied');
    case 'already-handled':
      return t('confirmation.result.alreadyHandled');
    case 'gone':
      return resume ? t('confirmation.result.gone') : t('confirmation.result.goneCall', { reason: o?.reason ?? '' });
    case 'failed':
      return resume ? t('confirmation.result.failed', { reason: o?.reason ?? '' }) : t('confirmation.result.failedCall', { reason: o?.reason ?? '' });
    case 'replaced':
      return t('confirmation.result.replaced');
    default:
      return '';
  }
}

/** Story 64.3 (AC 1): why a resume card was raised and the level the run goes on at. */
function ResumeReasons({ c, t, ts, tCommon }: { c: RunnerResumeConfirmationContent; t: T; ts: T; tCommon: T }) {
  const lines: string[] = [];
  for (const r of c.reasons ?? []) {
    if (r.kind === 'interjection') lines.push(t('confirmation.runnerResume.cause', { cause: interjectionCauseText(c.cause, tCommon) }));
    if (r.kind === 'no-ceiling') lines.push(t('confirmation.runnerResume.reasonNoCeiling'));
    if (r.kind === 'wide-ceiling') {
      lines.push(t('confirmation.runnerResume.reasonWide'));
      const own = r.own ? permissionModeLabel(r.own, ts) : undefined;
      const root = r.root ? permissionModeLabel(r.root, ts) : undefined;
      lines.push(
        own && root && r.own !== r.root
          ? t('confirmation.runnerResume.levelBoth', { own, root })
          : t('confirmation.runnerResume.levelOne', { level: own ?? root ?? '' }),
      );
    }
  }
  // A 64.2 card (no reasons listed) was raised by an interjection.
  if (!c.reasons?.length) lines.push(t('confirmation.runnerResume.cause', { cause: interjectionCauseText(c.cause, tCommon) }));
  return (
    <>
      {lines.map((line, i) => (
        <p key={i} className="break-words" data-testid="confirmation-reason">
          {line}
        </p>
      ))}
    </>
  );
}

/** Story 64.3 (AC 8): the request as sent — long values folded, shown on demand in the conversation's own card. */
function InputItems({
  items,
  inConversation,
  card,
  t,
}: {
  items: ConfirmationInputItem[];
  inConversation: boolean;
  card: HumanConfirmationCard;
  t: T;
}) {
  const [values, setValues] = useState<Record<string, string> | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const show = async (name: string) => {
    if (values) {
      setOpen((p) => ({ ...p, [name]: !p[name] }));
      return;
    }
    setBusy(true);
    setFailed(false);
    try {
      const read = await confirmationsApi.source(card.callerSessionId, card.id);
      if (!read.values) setFailed(true);
      else {
        setValues(read.values);
        setOpen((p) => ({ ...p, [name]: true }));
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  if (items.length === 0) return null;
  const masked = items.some((i) => i.masked);
  return (
    <div className="min-w-0 space-y-1" data-testid="confirmation-items">
      <p className="font-medium">{t('confirmation.toolCall.request')}</p>
      <ul className="min-w-0 space-y-1">
        {items.map((item) => (
          <li key={item.name} className="min-w-0">
            <span className="font-mono">{item.name}</span>
            {': '}
            {item.foldedChars === undefined ? (
              <code className="whitespace-pre-wrap">{item.value}</code>
            ) : (
              <>
                <span className="text-gray-500 dark:text-gray-400">{t('confirmation.toolCall.folded', { count: item.foldedChars })}</span>
                {inConversation && (
                  <button
                    type="button"
                    onClick={() => void show(item.name)}
                    disabled={busy}
                    className={`${smallButtonClass} ml-2 py-0.5`}
                    data-testid="confirmation-show-value"
                  >
                    {open[item.name] ? t('confirmation.toolCall.hideValue') : t('confirmation.toolCall.showValue')}
                  </button>
                )}
                {open[item.name] && values?.[item.name] !== undefined && (
                  <pre
                    className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded bg-white/70 p-2 font-mono text-[11px] dark:bg-black/30"
                    data-testid="confirmation-value"
                  >
                    {values[item.name]}
                  </pre>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      {masked && <p className="text-gray-500 dark:text-gray-400">{t('confirmation.toolCall.masked')}</p>}
      {failed && <p className="text-red-600 dark:text-red-400">{t('confirmation.toolCall.valueFailed')}</p>}
    </div>
  );
}

/** Story 64.4 (AC 4): the work running where the change acts — each conversation and run a link. */
function BusyWork({ busy, t, onNavigate }: { busy: ToolCallConfirmationBusy; t: T; onNavigate?: () => void }) {
  return (
    <>
      {busy.sessions.length > 0 && (
        <p className="break-words" data-testid="confirmation-busy-sessions">
          {t('confirmation.toolCall.busySessions')}{' '}
          {busy.sessions.map((s, i) => (
            <span key={s.sessionId}>
              {i > 0 && ', '}
              <Link to={`/project/${s.projectSlug}/session/${encodeURIComponent(s.sessionId)}`} onClick={onNavigate} className={linkClass}>
                {s.title ?? s.sessionId}
              </Link>
            </span>
          ))}
          {busy.moreSessions > 0 && ` ${t('confirmation.toolCall.more', { count: busy.moreSessions })}`}
        </p>
      )}
      {busy.runs.length > 0 && (
        <p className="break-words" data-testid="confirmation-busy-runs">
          {t('confirmation.toolCall.busyRuns')}{' '}
          {busy.runs.map((r, i) => (
            <span key={r.instanceId}>
              {i > 0 && ', '}
              <Link to={`/project/${r.projectSlug}/runner/${r.instanceId}`} onClick={onNavigate} className={linkClass}>
                {r.name}
              </Link>
            </span>
          ))}
          {busy.moreRuns > 0 && ` ${t('confirmation.toolCall.more', { count: busy.moreRuns })}`}
        </p>
      )}
    </>
  );
}

type ScheduleEffect = Extract<ToolCallConfirmationContent['effect'], { kind: 'schedule' }>;

/** Story 64.5 (AC 4): when a reservation fires, with which permission, and what a firing does to a run holding the conversation. */
function ScheduleEffectLines({ e, t, ts }: { e: ScheduleEffect; t: T; ts: T }) {
  const { i18n } = useTranslation();
  let when: string;
  try {
    when = new Date(e.nextFireAt).toLocaleString(i18n?.language, { timeZone: e.timezone });
  } catch {
    when = new Date(e.nextFireAt).toLocaleString(i18n?.language);
  }
  const two = (n: number) => String(n).padStart(2, '0');
  const r = e.recurrence;
  const rule =
    r.kind === 'once'
      ? ts('schedules.recurrence.once')
      : r.kind === 'daily'
        ? ts('schedules.recurrence.dailyAt', { time: `${two(r.hour)}:${two(r.minute)}` })
        : r.kind === 'weekly'
          ? ts('schedules.recurrence.weeklyAt', { day: ts(`schedules.weekdays.${r.day}`), time: `${two(r.hour)}:${two(r.minute)}` })
          : ts('schedules.recurrence.everyHours', { count: r.hours });
  const mode = permissionModeLabel(e.mode, ts);
  return (
    <>
      <p className="break-words font-medium" data-testid="confirmation-effect">
        {t('confirmation.toolCall.scheduleFires', { when, timezone: e.timezone, rule })}
      </p>
      <p className="break-words" data-testid="confirmation-schedule-mode">
        {t('confirmation.toolCall.scheduleMode', { mode })}
      </p>
      <p className="break-words">{t('confirmation.toolCall.scheduleTargetMode', { target: permissionModeLabel(e.targetMode, ts), mode })}</p>
      {e.runnerHeld && (
        <p className="break-words font-medium text-amber-800 dark:text-amber-300" data-testid="confirmation-schedule-runner">
          {t('confirmation.toolCall.scheduleRunnerHeld')}
        </p>
      )}
    </>
  );
}

/**
 * Story 64.3 (AC 8): what a tool-call card's change is, where, and why a person is asked. Story 64.4: its reasons, listed.
 * ISSUE-170: a Codex conversation's narrow sandbox is one of them.
 */
function ToolCallBody({
  c,
  t,
  ts,
  projectLabel,
  onNavigate,
}: {
  c: ToolCallConfirmationContent;
  t: T;
  ts: T;
  projectLabel: (slug: string) => string;
  onNavigate?: () => void;
}) {
  // A 64.3 card (no reasons listed) was raised for a change only a Bypass conversation may make.
  const reasons = c.reasons ?? ['needs-bypass'];
  // RU-05.1 v2 #18: a Codex caller by its chip names; an older server's card only has the text.
  const codexCeiling = c.callerCodex ? codexPolicyLabel(c.callerCodex, t) : undefined;
  const e = c.effect;
  const effect =
    e.kind === 'schedule'
      ? null
      : e.kind === 'permission-mode'
      ? t('confirmation.toolCall.effectPermissionMode', { current: permissionModeLabel(e.current, ts), next: permissionModeLabel(e.next, ts) })
      : e.kind === 'codex-policy'
        ? t('confirmation.toolCall.effectCodexPolicy', { current: codexPolicyLabel(e.current, t), next: codexPolicyLabel(e.next, t) })
        : e.kind === 'opaque'
          ? t('confirmation.toolCall.effectOpaque')
          : e.kind === 'code-surface'
            ? t('confirmation.toolCall.effectCodeSurface')
            : e.kind === 'rewind'
              ? t('confirmation.toolCall.effectRewind')
              : e.kind === 'worktree'
                ? t('confirmation.toolCall.effectWorktree')
                : e.kind === 'change'
                  ? t('confirmation.toolCall.effectChange')
                  : e.kind === 'delete'
                    ? t('confirmation.toolCall.effectDelete')
                    : t('confirmation.toolCall.effectDeleteSurface');
  return (
    <>
      <p className="break-words font-mono" data-testid="confirmation-tool">
        {c.grade ? t('confirmation.toolCall.what', { tool: c.toolName, grade: c.grade }) : c.toolName}
      </p>
      {c.global && <p className="break-words">{t('confirmation.toolCall.whereGlobal')}</p>}
      {c.projectSlugs.length > 0 && <p className="break-words">{t('confirmation.toolCall.whereProjects', { projects: c.projectSlugs.map(projectLabel).join(', ') })}</p>}
      {c.sessions.length > 0 &&
        (e.kind === 'schedule' && c.projectSlugs[0] ? (
          <p className="break-words" data-testid="confirmation-schedule-target">
            {t('confirmation.toolCall.whereSession')}{' '}
            {c.sessions.map((s, i) => (
              <span key={s.sessionId}>
                {i > 0 && ', '}
                <Link to={`/project/${c.projectSlugs[0]}/session/${encodeURIComponent(s.sessionId)}`} onClick={onNavigate} className={linkClass}>
                  {s.title ?? s.sessionId}
                </Link>
              </span>
            ))}
          </p>
        ) : (
          <p className="break-words">{t('confirmation.toolCall.whereSessions', { sessions: c.sessions.map((s) => s.title ?? s.sessionId).join(', ') })}</p>
        ))}
      {e.kind === 'schedule' ? (
        <ScheduleEffectLines e={e} t={t} ts={ts} />
      ) : (
        <p className="break-words font-medium" data-testid="confirmation-effect">
          {effect}
        </p>
      )}
      {reasons.includes('in-progress') && (
        <>
          <p className="break-words" data-testid="confirmation-why-in-progress">
            {t('confirmation.toolCall.whyInProgress')}
          </p>
          {c.busy && <BusyWork busy={c.busy} t={t} onNavigate={onNavigate} />}
          {c.runsBlock && (
            <p className="break-words font-medium text-amber-800 dark:text-amber-300" data-testid="confirmation-runs-block">
              {t('confirmation.toolCall.runsBlock')}
            </p>
          )}
        </>
      )}
      {reasons.includes('other-project-session') && (
        <p className="break-words" data-testid="confirmation-why-other-project">
          {t('confirmation.toolCall.whyOtherProject')}
        </p>
      )}
      {reasons.includes('narrow-sandbox') && (
        <p className="break-words" data-testid="confirmation-why-narrow-sandbox">
          {t('confirmation.toolCall.whyNarrowSandbox', { ceiling: codexCeiling ?? c.callerCeiling })}
        </p>
      )}
      {/* RU-03.2.2 v2 #24: the mode by its screen name like the card's other mode lines; a Codex caller by its chip names (RU-05.1 v2 #18), an older card's text as is. */}
      {reasons.includes('needs-bypass') && (
        <p className="break-words" data-testid="confirmation-why-needs-bypass">
          {t('confirmation.toolCall.why', { ceiling: codexCeiling ?? permissionModeLabel(c.callerCeiling, ts) })}
        </p>
      )}
      {c.screenHint && (
        <p className="break-words">
          {/* RU-03.2.2 v2 #13: the place by its id; the server's English text for an older server's card or a place this client does not know. */}
          {t('confirmation.toolCall.screen', { place: c.screen ? t(`confirmation.screens.${c.screen}`, { defaultValue: c.screenHint }) : c.screenHint })}
        </p>
      )}
    </>
  );
}

/** Story 64.3 (AC 9): what a run-level card's launch starts, where, and why a level is asked for. */
function RunLevelBody({ c, t, ts, projectLabel }: { c: RunLevelConfirmationContent; t: T; ts: T; projectLabel: (slug: string) => string }) {
  const l = c.launch;
  const launch =
    l.kind === 'script'
      ? t('confirmation.runLevel.launchScript', { name: l.scriptName })
      : l.kind === 'ad-hoc'
        ? l.label
          ? t('confirmation.runLevel.launchAdHoc', { label: l.label })
          : t('confirmation.runLevel.launchAdHocUnnamed')
        : l.kind === 'conversation'
          ? t('confirmation.runLevel.launchConversation', { head: l.messageHead })
          : l.kind === 'board'
            ? t('confirmation.runLevel.launchBoard', { item: l.itemId, action: l.action })
            : l.kind === 'fork'
              ? t('confirmation.runLevel.launchFork', { name: l.title ?? l.sessionId })
              : t('confirmation.runLevel.launchMethodology', { action: l.action });
  return (
    <>
      <p className="break-words font-medium" data-testid="confirmation-launch">
        {launch}
      </p>
      {c.projectSlug && <p className="break-words">{t('confirmation.runLevel.project', { project: projectLabel(c.projectSlug) })}</p>}
      <p className="break-words">{t('confirmation.runLevel.why', { mode: permissionModeLabel(c.callerMode, ts) })}</p>
    </>
  );
}

export function HumanConfirmationCardView({ card, inConversation, sending = false, onRespond, onNavigate }: CardViewProps) {
  const { t } = useTranslation('chat');
  const { t: tCommon } = useTranslation('common');
  const { t: ts } = useTranslation('settings');
  const projectLabel = useProjectLabel();
  const [diff, setDiff] = useState<{ current: string; edited: string } | null>(null);
  const [diffBusy, setDiffBusy] = useState(false);
  const [diffFailed, setDiffFailed] = useState(false);
  const open = card.status === 'open';
  const resume = card.action === 'runner-resume' ? card.content : null;

  const showDiff = useCallback(async () => {
    if (!resume) return;
    setDiffBusy(true);
    setDiffFailed(false);
    try {
      const [edited, current] = await Promise.all([
        confirmationsApi.source(card.callerSessionId, card.id),
        scriptRunnerApi.getInstanceSource(resume.projectSlug, resume.instanceId),
      ]);
      if (edited.source === null) setDiffFailed(true);
      else setDiff({ current: current.currentSource, edited: edited.source });
    } catch {
      setDiffFailed(true);
    } finally {
      setDiffBusy(false);
    }
  }, [card.callerSessionId, card.id, resume]);

  if (!open) {
    const started = card.action === 'run-level' && card.status === 'approved' && card.outcome?.instanceId;
    return (
      <div
        className="flex min-w-0 items-start gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-700 dark:border-gray-700 dark:bg-gray-800/60 dark:text-gray-300"
        data-testid="confirmation-card-ended"
        data-status={card.status}
      >
        {card.status === 'settling' ? (
          <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
        ) : (
          <Hand className="mt-0.5 h-4 w-4 shrink-0 text-gray-400" aria-hidden="true" />
        )}
        <p className="min-w-0 flex-1 break-words">
          <span className="font-medium">{cardTitle(card, t)}</span>
          {' — '}
          {outcomeText(card, t, ts)}
          {started && (
            <>
              {' '}
              <Link
                to={`/project/${card.outcome!.projectSlug ?? card.callerProjectSlug}/runner/${card.outcome!.instanceId}`}
                onClick={onNavigate}
                className={linkClass}
                data-testid="confirmation-open-started"
              >
                {t('confirmation.openRun')}
              </Link>
            </>
          )}
        </p>
      </div>
    );
  }

  const callerTitle = card.content.callerTitle;
  const requester = resume
    ? inConversation
      ? t('confirmation.requester.here')
      : callerTitle
        ? t('confirmation.requester.titled', { title: callerTitle })
        : t('confirmation.requester.untitled')
    : inConversation
      ? t('confirmation.requesterAsk.here')
      : callerTitle
        ? t('confirmation.requesterAsk.titled', { title: callerTitle })
        : t('confirmation.requesterAsk.untitled');

  return (
    <div
      className="min-w-0 space-y-2 rounded-lg border border-amber-300 bg-amber-50/70 p-3 dark:border-amber-500/40 dark:bg-amber-500/[0.08]"
      data-testid="confirmation-card"
      data-action={card.action}
    >
      <div className="flex min-w-0 items-start gap-2">
        <Hand className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        <p className="min-w-0 flex-1 break-words text-sm font-medium text-gray-900 dark:text-white">{cardTitle(card, t)}</p>
      </div>
      {card.reasked && (
        <p className="text-xs font-medium text-amber-800 dark:text-amber-300" data-testid="confirmation-reasked">
          {t('confirmation.reasked')}
        </p>
      )}
      <div className="min-w-0 space-y-1 text-xs text-gray-700 dark:text-gray-300">
        <p className="break-words">{requester}</p>
        {resume && (
          <>
            <ResumeReasons c={resume} t={t} ts={ts} tCommon={tCommon} />
            <p className="break-words">{resume.edited ? t('confirmation.runnerResume.guideEdited') : t('confirmation.runnerResume.guide')}</p>
          </>
        )}
        {card.action === 'tool-call' && (
          <>
            <ToolCallBody c={card.content} t={t} ts={ts} projectLabel={projectLabel} onNavigate={onNavigate} />
            <InputItems items={card.content.items} inConversation={inConversation} card={card} t={t} />
          </>
        )}
        {card.action === 'run-level' && (
          <>
            <RunLevelBody c={card.content} t={t} ts={ts} projectLabel={projectLabel} />
            <InputItems items={card.content.items} inConversation={inConversation} card={card} t={t} />
          </>
        )}
      </div>
      {resume && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <Link to={`/project/${resume.projectSlug}/runner/${resume.instanceId}`} onClick={onNavigate} className={linkClass} data-testid="confirmation-open-run">
            {t('confirmation.openRun')}
          </Link>
          {resume.cause && (
            <Link
              to={`/project/${resume.projectSlug}/session/${encodeURIComponent(resume.cause.sessionId)}`}
              onClick={onNavigate}
              className={linkClass}
              data-testid="confirmation-open-cause"
            >
              {t('confirmation.openCause')}
            </Link>
          )}
        </div>
      )}
      {resume?.edited && inConversation && (
        <div className="space-y-1">
          <button type="button" onClick={() => void showDiff()} disabled={diffBusy} className={smallButtonClass} data-testid="confirmation-compare">
            {diffBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <FileDiff className="h-3.5 w-3.5" aria-hidden="true" />}
            {t('confirmation.compare')}
          </button>
          {diffFailed && <p className="text-xs text-red-600 dark:text-red-400">{t('confirmation.compareFailed')}</p>}
        </div>
      )}
      {diff && resume && (
        <LazyDiffViewer filePath={`${resume.runName}.hm.js`} original={diff.current} modified={diff.edited} fullscreen onClose={() => setDiff(null)} />
      )}
      {onRespond ? (
        <div className="flex flex-wrap gap-2">
          {card.action === 'run-level' ? (
            <>
              <button type="button" onClick={() => onRespond(true, 'auto')} disabled={sending} className={approveClass} data-testid="confirmation-run-auto">
                {sending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <ShieldCheck className="h-4 w-4" aria-hidden="true" />}
                <span>{t('confirmation.runLevel.auto')}</span>
              </button>
              <button type="button" onClick={() => onRespond(true, 'bypassPermissions')} disabled={sending} className={bypassClass} data-testid="confirmation-run-bypass">
                {sending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <ShieldAlert className="h-4 w-4" aria-hidden="true" />}
                <span>{t('confirmation.runLevel.bypass')}</span>
              </button>
            </>
          ) : (
            <button type="button" onClick={() => onRespond(true)} disabled={sending} className={approveClass} data-testid="confirmation-approve">
              {sending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Check className="h-4 w-4" aria-hidden="true" />}
              <span>{resume ? t('confirmation.runnerResume.approve') : t('confirmation.toolCall.approve')}</span>
            </button>
          )}
          <button type="button" onClick={() => onRespond(false)} disabled={sending} className={denyClass} data-testid="confirmation-deny">
            {sending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <X className="h-4 w-4" aria-hidden="true" />}
            <span>{t('confirmation.deny')}</span>
          </button>
        </div>
      ) : (
        <p className="text-xs text-gray-600 dark:text-gray-300" data-testid="confirmation-answer-in-conversation">
          {resume ? t('confirmation.answerInConversation') : t('confirmation.answerInConversationValues')}
        </p>
      )}
    </div>
  );
}

interface CardsProps {
  sessionId: string | undefined;
  /** The conversation's turn is running — a new turn retires the ended cards' result lines. */
  isStreaming?: boolean;
}

const isEnded = (card: HumanConfirmationCard) => card.status !== 'open' && card.status !== 'settling';

/**
 * The requesting conversation's cards, above its input. An ended card's result line is only a
 * passing word here, not a standing notice: one already ended when the conversation opened is
 * not drawn, and one that ends while it is open stays until the next turn starts. The server
 * still keeps the ended cards (SM decision 5) — this only decides what the pinned place shows.
 */
export function HumanConfirmationCards({ sessionId, isStreaming = false }: CardsProps) {
  const { t } = useTranslation('chat');
  const [cards, setCards] = useState<HumanConfirmationCard[]>([]);
  const [sending, setSending] = useState<Record<string, boolean>>({});
  const [offline, setOffline] = useState(false);
  const [retired, setRetired] = useState<ReadonlySet<string>>(() => new Set());
  const cardsRef = useRef(cards);
  cardsRef.current = cards;

  // A new turn starting retires every result line drawn so far.
  const wasStreaming = useRef(isStreaming);
  useEffect(() => {
    if (isStreaming && !wasStreaming.current) {
      const ended = cardsRef.current.filter(isEnded);
      if (ended.length > 0) setRetired((prev) => new Set([...prev, ...ended.map((c) => c.id)]));
    }
    wasStreaming.current = isStreaming;
  }, [isStreaming]);

  // REST once on entry, the socket afterwards; a reconnect re-reads what it may have missed.
  useEffect(() => {
    setCards([]);
    setSending({});
    setRetired(new Set());
    if (!sessionId) return;
    let cancelled = false;
    // The entry read tells which cards had already ended before the conversation opened —
    // even when a newer push keeps that read from being applied.
    let entryRead = true;
    // Every push is the whole, current state; a read asked before the latest push may carry
    // an older one, so it lands only when no push came after it was asked (RU-03.2.2 v2 #3).
    let pushes = 0;
    const apply = (state: HumanConfirmationState) => {
      setCards(state.cards);
      // An answer is no longer in flight once its card left `open`.
      setSending((prev) => {
        const next: Record<string, boolean> = {};
        for (const card of state.cards) if (prev[card.id] && card.status === 'open') next[card.id] = true;
        return next;
      });
    };
    const read = () => {
      const asked = pushes;
      const onEntry = entryRead;
      entryRead = false;
      confirmationsApi
        .list(sessionId)
        .then((state) => {
          if (cancelled) return;
          if (onEntry) {
            const ended = state.cards.filter(isEnded);
            if (ended.length > 0) setRetired((prev) => new Set([...prev, ...ended.map((c) => c.id)]));
          }
          if (asked === pushes) apply(state);
        })
        .catch(() => {});
    };
    read();
    const socket = getSocket();
    const onChange = (state: HumanConfirmationState) => {
      if (state.sessionId !== sessionId) return;
      pushes++;
      apply(state);
    };
    // An answer the dropped connection never acknowledged may not have reached the server:
    // the card is answerable again, and the reconnect's read shows whether it still waits
    // (RU-03.2.2 v2 #2).
    const onDisconnect = () => setSending({});
    const onAlreadyResolved = ({ requestId }: { requestId: string }) => {
      setSending((prev) => {
        if (!prev[requestId]) return prev;
        const next = { ...prev };
        delete next[requestId];
        return next;
      });
    };
    socket.on('confirmation:cards', onChange);
    socket.on('permission:already-resolved', onAlreadyResolved);
    socket.on('connect', read);
    socket.on('disconnect', onDisconnect);
    return () => {
      cancelled = true;
      socket.off('confirmation:cards', onChange);
      socket.off('permission:already-resolved', onAlreadyResolved);
      socket.off('connect', read);
      socket.off('disconnect', onDisconnect);
    };
  }, [sessionId]);

  const shown = cards.filter((card) => !retired.has(card.id));
  if (!sessionId || shown.length === 0) return null;

  const respond = (card: HumanConfirmationCard, approved: boolean, runLevel?: RunnerRunLevel) => {
    // A card that still waits once the server handled the answer is answerable again.
    const onAck = ({ open }: DecisionRespondAck) => {
      if (!open) return;
      setSending((prev) => {
        if (!prev[card.id]) return prev;
        const next = { ...prev };
        delete next[card.id];
        return next;
      });
    };
    if (!respondToConfirmation(card, approved, runLevel, onAck)) {
      setOffline(true);
      return;
    }
    setOffline(false);
    setSending((prev) => ({ ...prev, [card.id]: true }));
  };

  return (
    <div className="px-3 sm:px-4 pb-2" data-testid="confirmation-cards">
      <div className="max-w-4xl mx-auto min-w-0 space-y-2">
        {shown.map((card) => (
          <HumanConfirmationCardView
            key={card.id}
            card={card}
            inConversation
            sending={sending[card.id] === true}
            onRespond={(approved, runLevel) => respond(card, approved, runLevel)}
          />
        ))}
        {offline && <p className="text-xs text-red-600 dark:text-red-400">{t('confirmation.offline')}</p>}
      </div>
    </div>
  );
}
