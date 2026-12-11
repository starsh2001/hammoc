/**
 * Story 61.6: where an edited message's new branch starts — the rule the chat screen's
 * message edit has always used, shared so the Hammoc MCP edit tool sends the same thing.
 *
 * The new branch resumes at the message's branch point (`branchInfo.selectionKey`, set when
 * the message already starts one of several branches) or, failing that, at its parent; the
 * expected branch count is the current count plus one (absent when the message has no
 * branch info yet). A message without a parent (the conversation's first) cannot start a
 * branch — the engine resumes only at an assistant message — so the answer is null.
 */
export interface EditBranchTarget {
  resumeSessionAt: string;
  expectedBranchTotal?: number;
}

export function editBranchTarget(message: {
  parentId?: string;
  branchInfo?: { total: number; selectionKey: string };
}): EditBranchTarget | null {
  if (!message.parentId) return null;
  return {
    resumeSessionAt: message.branchInfo?.selectionKey ?? message.parentId,
    ...(message.branchInfo ? { expectedBranchTotal: message.branchInfo.total + 1 } : {}),
  };
}
