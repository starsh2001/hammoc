/**
 * HamiDecisionsList — every approval, question and human confirmation card
 * (Story 64.2) waiting for a person, grouped by project (Story 63.3; the items
 * moved here from Story 60.4's decisions panel). Each card is the chat's own card, answered by name
 * (`decisions:respond`), under the assistant's message right above it in the chat;
 * a person always answers — nothing here lets the model decide (Epic 60 hard constraint 2).
 *
 * Groups follow the order a project first appears in the server's list (oldest
 * wait first), items keep the server order. Every conversation's cards are here —
 * no conversation is on screen. Knows nothing of the page around it (title, back,
 * width); `onNavigate` runs after a link inside it is followed.
 */

import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { PendingDecision, PendingInteractionDecision } from '@hammoc/shared';
import { useDecisions, type DecisionAnswerState } from '../../hooks/useDecisions';
import { useProjectLabel } from '../../hooks/useProjectLabel';
import { toInteractiveCard } from '../../utils/permissionRequestCard';
import { formatRelativeTime } from '../../utils/formatters';
import { InteractiveResponseCard } from '../InteractiveResponseCard';
import { HumanConfirmationCardView, confirmationAnsweredInConversation } from '../HumanConfirmationCard';
import { MarkdownRenderer } from '../MarkdownRenderer';

interface HamiDecisionsListProps {
  onNavigate?: () => void;
}

/**
 * Cards answered only inside their conversation: a plan approval also switches that
 * conversation's permission mode (60.4 SM decision 2). A Codex async question is
 * answered here too — an answer typed in its conversation now closes the card on the
 * server, so this list no longer holds a card that conversation already answered.
 */
function answeredInConversation(item: PendingInteractionDecision): boolean {
  return item.toolName === 'ExitPlanMode';
}

/** Group by project in the order each first appears; items keep their order. */
export function groupDecisionsByProject(items: PendingDecision[]): Array<{ projectSlug: string; items: PendingDecision[] }> {
  const groups = new Map<string, PendingDecision[]>();
  for (const item of items) {
    const group = groups.get(item.projectSlug);
    if (group) group.push(item);
    else groups.set(item.projectSlug, [item]);
  }
  return [...groups].map(([projectSlug, groupItems]) => ({ projectSlug, items: groupItems }));
}

export function HamiDecisionsList({ onNavigate }: HamiDecisionsListProps) {
  const { t } = useTranslation(['common', 'chat']);
  const { items, omitted, answers, respond } = useDecisions();
  const projectLabel = useProjectLabel();
  const groups = useMemo(() => groupDecisionsByProject(items), [items]);

  if (items.length === 0 && omitted === 0) {
    return (
      <p className="py-10 text-center text-sm text-gray-500 dark:text-gray-400" data-testid="hami-decisions-empty">
        {t('common:hami.decisions.empty')}
      </p>
    );
  }

  return (
    <div className="space-y-5" data-testid="hami-decisions-list">
      {groups.map((group) => (
        <section key={group.projectSlug} className="min-w-0" data-testid="hami-decisions-group">
          <h3 className="mb-2 flex min-w-0 items-baseline gap-2 text-sm font-semibold text-gray-800 dark:text-gray-100">
            <span className="min-w-0 truncate">{projectLabel(group.projectSlug)}</span>
            <span className="shrink-0 text-xs font-normal text-gray-500 dark:text-gray-400" data-testid="hami-decisions-group-count">
              {group.items.length}
            </span>
          </h3>
          <div className="space-y-3">
            {group.items.map((item) => (
              <DecisionItem
                key={item.requestId}
                item={item}
                answer={answers[item.requestId]}
                onRespond={(approved, value) => respond(item, approved, value)}
                onNavigate={onNavigate}
              />
            ))}
          </div>
        </section>
      ))}
      {omitted > 0 && (
        <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="decisions-omitted">
          {t('chat:decisions.omitted', { count: omitted })}
        </p>
      )}
    </div>
  );
}

function DecisionItem({ item, answer, onRespond, onNavigate }: {
  item: PendingDecision;
  answer?: DecisionAnswerState;
  onRespond: (approved: boolean, value?: string | string[] | Record<string, string | string[]>) => void;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation('chat');
  const card = item.interactionType === 'confirmation' ? null : toInteractiveCard(item.request, { standalone: true });

  return (
    <div data-testid="decision-item" className="min-w-0">
      <div className="mb-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-gray-600 dark:text-gray-300">
        <span className="min-w-0 max-w-full flex-1 truncate">{item.firstPrompt || t('decisions.untitled')}</span>
        <span className="shrink-0 text-gray-500 dark:text-gray-400">
          {t('decisions.askedAt', { time: formatRelativeTime(new Date(item.requestedAt).toISOString()) })}
        </span>
        {item.runnerOwned && (
          <span className="shrink-0 rounded bg-blue-100 px-1.5 py-0.5 text-blue-800 dark:bg-blue-900/50 dark:text-blue-200" data-testid="decision-runner">
            {t('decisions.runnerOwned')}
          </span>
        )}
        <Link
          to={`/project/${item.projectSlug}/session/${encodeURIComponent(item.sessionId)}`}
          onClick={onNavigate}
          className="shrink-0 font-medium text-blue-600 underline underline-offset-2 hover:text-blue-700 dark:text-blue-400"
          data-testid="decision-open"
        >
          {t('decisions.openConversation')}
        </Link>
      </div>
      {/* The assistant's message right above the card in the chat — usually what it asks about. */}
      {item.interactionType !== 'confirmation' && item.precedingMessage && (
        <div className="mb-2" data-testid="decision-preceding-message">
          <div className="max-h-60 overflow-y-auto rounded-md bg-gray-50 px-3 py-2 text-sm text-gray-800 dark:bg-surface-sunken dark:text-gray-200">
            <MarkdownRenderer content={item.precedingMessage} projectSlug={item.projectSlug} />
          </div>
          {item.precedingMessageTruncated && (
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400" data-testid="decision-preceding-truncated">
              {t('decisions.precedingTruncated')}
            </p>
          )}
        </div>
      )}
      {item.interactionType === 'confirmation' ? (
        // Story 64.2 / 64.3: a card with edited code or a folded value is answered where it can be
        // read; a run-level card's two approvals name the level (`response`).
        <>
          <HumanConfirmationCardView
            card={item.card}
            inConversation={false}
            sending={answer?.status === 'sending' || answer?.status === 'responded'}
            onRespond={confirmationAnsweredInConversation(item.card) ? undefined : (approved, runLevel) => onRespond(approved, runLevel)}
            onNavigate={onNavigate}
          />
          {/* An answer that could not be sent says so, as the other cards do (RU-03.2.2 v2 #10). */}
          {answer?.status === 'error' && answer.errorMessage && (
            <p className="mt-1 text-xs text-red-600 dark:text-red-400" role="alert" data-testid="decision-confirmation-error">
              {answer.errorMessage}
            </p>
          )}
        </>
      ) : answeredInConversation(item) || !card ? (
        <p className="text-sm text-gray-600 dark:text-gray-300" data-testid="decision-answer-in-conversation">
          {t('decisions.answerInConversation')}
        </p>
      ) : (
        <InteractiveResponseCard
          type={card.interactionType}
          toolName={card.toolCall?.name}
          toolInput={card.toolCall?.input}
          choices={card.choices}
          questions={card.questions}
          multiSelect={card.multiSelect}
          runLevelChoice={card.runLevelChoice}
          inConversation={false}
          projectSlug={item.projectSlug}
          status={answer?.status ?? 'waiting'}
          response={answer?.response}
          approved={answer?.approved}
          errorMessage={answer?.errorMessage}
          onRespond={onRespond}
        />
      )}
    </div>
  );
}
