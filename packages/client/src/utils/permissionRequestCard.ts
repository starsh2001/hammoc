/**
 * Story 60.4: `permission:request` → interactive card input, shared by the live
 * stream handler, the buffer replay and the decisions panel so a card looks the
 * same wherever it is answered. Pure (type-only store import).
 */

import type { PermissionRequest } from '@hammoc/shared';
import type { InteractiveChoice, InteractiveQuestion, StreamingToolCall } from '../stores/chatStore';

/** What an interactive card needs (chatStore.addInteractiveSegment's input). */
export interface InteractiveCardInput {
  id: string;
  interactionType: 'permission' | 'question';
  toolCall?: StreamingToolCall;
  choices: InteractiveChoice[];
  questions?: InteractiveQuestion[];
  multiSelect?: boolean;
  runLevelChoice?: boolean;
}

type RawQuestion = {
  question: string;
  header: string;
  options: Array<{ label: string; description?: string; preview?: string }>;
  multiSelect?: boolean;
  hasCustomOption?: boolean;
};

/**
 * The card for a request: a question card for AskUserQuestion, an independent
 * approval card when `standalone` (the request's own flag, or forced by a caller
 * that has no tool card to attach to — the decisions panel). Null for an approval
 * that attaches to its tool card instead.
 */
export function toInteractiveCard(
  request: PermissionRequest,
  opts: { standalone?: boolean } = {},
): InteractiveCardInput | null {
  const toolCall = { id: request.toolCall.id, name: request.toolCall.name, input: request.toolCall.input };
  const rawQuestions = request.toolCall.name === 'AskUserQuestion'
    ? request.toolCall.input?.questions as RawQuestion[] | undefined
    : undefined;
  if (rawQuestions && rawQuestions.length > 0) {
    const questions: InteractiveQuestion[] = rawQuestions.map((q) => ({
      question: q.question,
      header: q.header,
      choices: q.options.map((opt) => ({
        label: opt.label,
        description: opt.description,
        preview: opt.preview,
        value: opt.label,
      })),
      multiSelect: q.multiSelect,
      // CLI-scraped flag: false ⇒ the terminal modal has no free-text row, hide Other.
      // SDK questions omit it (undefined) and keep the Other button.
      hasCustomOption: q.hasCustomOption,
    }));
    // First question's choices as top-level for backward compat
    return {
      id: request.id,
      interactionType: 'question',
      toolCall,
      choices: questions[0].choices,
      questions,
      multiSelect: questions[0].multiSelect,
    };
  }
  if (opts.standalone ?? request.standalone) {
    return {
      id: request.id,
      interactionType: 'permission',
      toolCall,
      choices: [],
      ...(request.runLevelChoice ? { runLevelChoice: true } : {}),
    };
  }
  return null;
}
