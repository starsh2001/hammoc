import type { EngineProvider } from '@hammoc/shared';

/**
 * Fork send options per engine (Epic 41, Story 41.5).
 *
 * Claude forks branch from a specific assistant message — the branch point
 * rides `resumeSessionAt`. Codex forks are HEAD-only (`thread/fork` copies the
 * whole thread; a past-point fork is not first-class), so NO branch point is
 * sent — the server rejects `resumeSessionAt` on codex sessions.
 */
export function buildForkSendOptions(
  provider: EngineProvider,
  sessionId: string,
  assistantUuid: string
): { sessionId: string; resume: true; forkSession: true; resumeSessionAt?: string } {
  return {
    sessionId,
    resume: true,
    forkSession: true,
    ...(provider === 'codex' ? {} : { resumeSessionAt: assistantUuid }),
  };
}
