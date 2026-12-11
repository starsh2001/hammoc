import { describe, expect, it } from 'vitest';
import { editBranchTarget } from '../editBranch.js';

describe('editBranchTarget (Story 61.6)', () => {
  it('starts at the parent when the message has no branch info', () => {
    expect(editBranchTarget({ parentId: 'p1' })).toEqual({ resumeSessionAt: 'p1' });
  });

  it('starts at the branch point and expects one more branch when the message already starts a branch', () => {
    expect(editBranchTarget({ parentId: 'p1', branchInfo: { total: 2, selectionKey: 'bp' } })).toEqual({
      resumeSessionAt: 'bp',
      expectedBranchTotal: 3,
    });
  });

  it('refuses the first message (no parent)', () => {
    expect(editBranchTarget({})).toBeNull();
    expect(editBranchTarget({ branchInfo: { total: 2, selectionKey: 'bp' } })).toBeNull();
  });
});
