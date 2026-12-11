/**
 * buildForkSendOptions — Epic 41 (Story 41.5) fork payload branching.
 */
import { describe, it, expect } from 'vitest';
import { buildForkSendOptions } from '../forkSendOptions';

describe('buildForkSendOptions', () => {
  it('claude forks send resumeSessionAt (branch from the clicked message)', () => {
    expect(buildForkSendOptions('claude', 'sess-1', 'uuid-a')).toEqual({
      sessionId: 'sess-1',
      resume: true,
      forkSession: true,
      resumeSessionAt: 'uuid-a',
    });
  });

  it('codex forks OMIT resumeSessionAt (HEAD fork — the server rejects it)', () => {
    const options = buildForkSendOptions('codex', 'thread-1', 'uuid-a');
    expect(options).toEqual({
      sessionId: 'thread-1',
      resume: true,
      forkSession: true,
    });
    expect('resumeSessionAt' in options).toBe(false);
  });
});
