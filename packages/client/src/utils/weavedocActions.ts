// Story 61.13: the WeaveDoc open-item prompts live in @hammoc/shared (the methodology tools send
// the very same sentences); this module keeps the client import path.
export {
  WEAVEDOC_CANDIDATE_RULINGS,
  WEAVEDOC_CONFLICT_RULINGS,
  WEAVEDOC_ENTRY_RULINGS,
  conflictRulingPrompt,
  deltaConfirmPrompt,
  flattenForPrompt,
  gapDispositionPrompt,
  humanQueueRulingPrompt,
  legacyReattestPrompt,
  questionAnswerPrompt,
  weavedocHumanQueueFile,
  type WeavedocConflictRuling,
  type WeavedocDeltaConfirmMode,
  type WeavedocGapDisposition,
} from '@hammoc/shared';
