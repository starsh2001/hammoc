/**
 * RU-03.2.1 v2 #36 — the one-shot "this tab just started that conversation"
 * mark, and the Hami start path (card / tab) that sets it before moving there.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { markStartedSend, consumeStartedSend } from '../startedSends';
import { goToStartedConversation } from '../../components/representative/HamiJobInput';

vi.mock('../../stores/projectStore', () => ({
  useProjectStore: {
    getState: () => ({ projects: [{ projectSlug: 'hami-home' }], fetchProjects: vi.fn(async () => {}) }),
  },
}));

afterEach(() => {
  vi.useRealTimers();
});

describe('startedSends', () => {
  it('answers true once per mark', () => {
    markStartedSend('s-1');
    expect(consumeStartedSend('s-1')).toBe(true);
    expect(consumeStartedSend('s-1')).toBe(false);
    expect(consumeStartedSend('never-marked')).toBe(false);
  });

  it('a mark left by a start the person backed away from expires', () => {
    vi.useFakeTimers();
    markStartedSend('s-2');
    vi.advanceTimersByTime(2 * 60_000);
    expect(consumeStartedSend('s-2')).toBe(false);
  });
});

describe('goToStartedConversation (Hami card / tab)', () => {
  it('marks the started conversation before moving to it', async () => {
    const navigate = vi.fn();
    await goToStartedConversation(
      { projectSlug: 'hami-home', sessionId: 'codex-thread-1', created: false } as never,
      navigate,
    );
    expect(navigate).toHaveBeenCalledWith('/project/hami-home/session/codex-thread-1');
    expect(consumeStartedSend('codex-thread-1')).toBe(true);
  });
});
