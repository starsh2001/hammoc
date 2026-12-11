/**
 * Story 60.4 — permission:request → interactive card conversion shared by the
 * chat stream (live + buffer replay) and the decisions panel.
 */

import { describe, it, expect } from 'vitest';
import type { PermissionRequest } from '@hammoc/shared';
import { toInteractiveCard } from '../permissionRequestCard';

function request(name: string, input: Record<string, unknown>, extra: Partial<PermissionRequest> = {}): PermissionRequest {
  return { id: 'req-1', sessionId: 's', toolCall: { id: 'tc-1', name, input }, requiresApproval: true, ...extra };
}

describe('toInteractiveCard', () => {
  it('maps every question with its choices, keeping the first as the top-level compat fields', () => {
    const card = toInteractiveCard(request('AskUserQuestion', {
      questions: [
        { question: 'Which?', header: 'Pick', options: [{ label: 'A', description: 'first', preview: 'code' }, { label: 'B' }], multiSelect: true },
        { question: 'Then?', header: 'Next', options: [{ label: 'C' }], hasCustomOption: false },
      ],
    }));
    expect(card).toEqual({
      id: 'req-1',
      interactionType: 'question',
      toolCall: { id: 'tc-1', name: 'AskUserQuestion', input: expect.any(Object) },
      choices: [
        { label: 'A', description: 'first', preview: 'code', value: 'A' },
        { label: 'B', description: undefined, preview: undefined, value: 'B' },
      ],
      questions: [
        {
          question: 'Which?',
          header: 'Pick',
          choices: [
            { label: 'A', description: 'first', preview: 'code', value: 'A' },
            { label: 'B', description: undefined, preview: undefined, value: 'B' },
          ],
          multiSelect: true,
          hasCustomOption: undefined,
        },
        { question: 'Then?', header: 'Next', choices: [{ label: 'C', description: undefined, preview: undefined, value: 'C' }], multiSelect: undefined, hasCustomOption: false },
      ],
      multiSelect: true,
    });
  });

  it('keeps a Codex async question flag on the tool input (the panel reads it)', () => {
    const card = toInteractiveCard(request('AskUserQuestion', {
      codexAsync: true,
      questions: [{ question: 'Q', header: 'H', options: [{ label: 'x' }] }],
    }));
    expect(card?.interactionType).toBe('question');
    expect(card?.toolCall?.input?.codexAsync).toBe(true);
  });

  it('an independent approval card when the request is standalone, with the run-level choice', () => {
    expect(toInteractiveCard(request('Bash', { command: 'ls' }, { standalone: true }))).toEqual({
      id: 'req-1',
      interactionType: 'permission',
      toolCall: { id: 'tc-1', name: 'Bash', input: { command: 'ls' } },
      choices: [],
    });
    expect(toInteractiveCard(request('mcp__hammoc__hammoc_runner_spawn', {}, { standalone: true, runLevelChoice: true }))?.runLevelChoice).toBe(true);
  });

  it('null for a tool-attached approval, unless the caller forces the independent card', () => {
    const attached = request('Edit', { file_path: '/x' });
    expect(toInteractiveCard(attached)).toBeNull();
    expect(toInteractiveCard(attached, { standalone: true })).toMatchObject({ interactionType: 'permission', choices: [] });
  });

  it('a question with no questions falls back to the approval rules', () => {
    expect(toInteractiveCard(request('AskUserQuestion', { questions: [] }))).toBeNull();
    expect(toInteractiveCard(request('AskUserQuestion', {}), { standalone: true })?.interactionType).toBe('permission');
  });
});
