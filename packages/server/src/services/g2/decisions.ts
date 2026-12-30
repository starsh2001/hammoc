/**
 * Turns Hammoc pending decisions (decisions:subscribe) into glasses cards.
 *
 * The pending-decision list gathers, across all projects, the cards waiting on a human response
 * (permission approvals, questions, confirmations) into one list, and resends it whenever it changes.
 * Responses go through decisions:respond (no need to join the conversation).
 * Response values match the web UI (client InteractiveResponseCard, HumanConfirmationCard).
 */
import type { DecisionCard } from './protocol.js';
import { formatReply, truncate } from './format.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Convert one decisions:list entry (shared PendingDecision) into a glasses card. */
export function toDecisionCard(d: any, projectName?: string): DecisionCard {
  const base = {
    key: `${d.sessionId}/${d.requestId}`,
    sessionId: String(d.sessionId),
    requestId: String(d.requestId),
    projectSlug: String(d.projectSlug),
    title: truncate(`${projectName ?? d.projectSlug} · ${oneLine(d.firstPrompt ?? '') || '(제목 없음)'}`, 40),
  };

  if (d.interactionType === 'confirmation') {
    const card = d.card ?? {};
    return {
      ...base,
      interactionType: 'confirmation',
      kind: card.action === 'run-level' ? 'run-level' : 'confirmation',
      summary: CONFIRMATION_LABELS[card.action] ?? `확인: ${card.action ?? ''}`,
    };
  }

  const request = d.request ?? {};
  const toolCall = request.toolCall ?? {};
  const input = toolCall.input ?? {};
  const detail = d.precedingMessage ? formatReply(String(d.precedingMessage)) : undefined;

  if (d.interactionType === 'question') {
    const questions = ((input.questions ?? []) as any[]).map((q) => ({
      question: String(q.question ?? ''),
      header: String(q.header ?? ''),
      multiSelect: q.multiSelect === true,
      options: ((q.options ?? []) as any[]).map((o) => ({
        label: String(o.label ?? ''),
        ...(o.description ? { description: String(o.description) } : {}),
      })),
    }));
    return {
      ...base,
      interactionType: 'question',
      kind: 'question',
      summary: questions[0]?.question ?? '질문',
      questions,
      ...(detail ? { detail } : {}),
    };
  }

  const name = String(toolCall.name ?? d.toolName ?? '');
  if (name === 'ExitPlanMode' && !request.runLevelChoice) {
    return {
      ...base,
      interactionType: 'permission',
      kind: 'plan',
      summary: '계획을 승인할까요?',
      detail: formatReply(String(input.plan ?? detail ?? '(계획 내용 없음)'), Infinity),
    };
  }
  return {
    ...base,
    interactionType: 'permission',
    kind: request.runLevelChoice ? 'run-level' : 'permission',
    summary: toolSummary(name, input),
    ...(detail ? { detail } : {}),
  };
}

/** Confirmation card kinds (shared HumanConfirmationCard action) */
const CONFIRMATION_LABELS: Record<string, string> = {
  'runner-resume': '러너를 다시 이어서 실행할까요?',
  'tool-call': '도구 호출을 확인해 주세요',
  'run-level': '실행 수준을 골라 시작할까요?',
};

/** What the tool is about to do, in one line. */
function toolSummary(name: string, input: any): string {
  const tool = name.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '');
  const pick = (...keys: string[]) => keys.map((k) => input?.[k]).find((v) => typeof v === 'string' && v.trim());
  const what =
    pick('command') ??
    pick('file_path', 'path', 'notebook_path') ??
    pick('url') ??
    pick('description', 'prompt', 'query', 'pattern') ??
    (input && Object.keys(input).length ? JSON.stringify(input) : '');
  return `${tool}${what ? `: ${oneLine(String(what))}` : ''}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
