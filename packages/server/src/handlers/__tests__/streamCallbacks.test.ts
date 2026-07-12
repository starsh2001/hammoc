/**
 * streamCallbacks Tests
 * [Source: Story 25.11 - Task 6.10]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildStreamCallbacks, type CallbackBuilderDeps } from '../streamCallbacks';

describe('buildStreamCallbacks', () => {
  let mockEmit: ReturnType<typeof vi.fn>;
  let baseDeps: CallbackBuilderDeps;

  beforeEach(() => {
    mockEmit = vi.fn();
    baseDeps = {
      emit: mockEmit,
      stream: { sessionId: 'original-session', sockets: { size: 1 } },
      isResuming: true,
      rekeyStream: vi.fn(),
      broadcastStreamChange: vi.fn(),
      notificationService: {
        shouldNotify: () => false,
        notifyComplete: vi.fn(),
        notifyError: vi.fn(),
      },
      initialSessionId: 'original-session',
    };
  });

  it('emits session:forked when isFork is true', () => {
    const deps = { ...baseDeps, isFork: true };
    const { callbacks } = buildStreamCallbacks(deps);

    callbacks.onSessionInit!('forked-session-id', { model: 'claude-4' });

    expect(mockEmit).toHaveBeenCalledWith('session:forked', {
      sessionId: 'forked-session-id',
      originalSessionId: 'original-session',
      model: 'claude-4',
    });
    // Should NOT emit session:resumed or session:created
    expect(mockEmit).not.toHaveBeenCalledWith('session:resumed', expect.anything());
    expect(mockEmit).not.toHaveBeenCalledWith('session:created', expect.anything());
  });

  it('emits session:resumed when isFork is false and isResuming is true', () => {
    const deps = { ...baseDeps, isFork: false };
    const { callbacks } = buildStreamCallbacks(deps);

    callbacks.onSessionInit!('session-id', { model: 'claude-4' });

    expect(mockEmit).toHaveBeenCalledWith('session:resumed', expect.objectContaining({
      sessionId: 'session-id',
      model: 'claude-4',
    }));
    expect(mockEmit).not.toHaveBeenCalledWith('session:forked', expect.anything());
  });

  it('emits session:created when isFork is false and isResuming is false', () => {
    const deps = { ...baseDeps, isResuming: false, isFork: false };
    const { callbacks } = buildStreamCallbacks(deps);

    callbacks.onSessionInit!('new-session-id', { model: 'claude-4' });

    expect(mockEmit).toHaveBeenCalledWith('session:created', {
      sessionId: 'new-session-id',
      model: 'claude-4',
    });
    expect(mockEmit).not.toHaveBeenCalledWith('session:forked', expect.anything());
  });

  it('includes originalSessionId from initialSessionId in session:forked payload', () => {
    const deps = { ...baseDeps, isFork: true, initialSessionId: 'my-original-session' };
    const { callbacks } = buildStreamCallbacks(deps);

    callbacks.onSessionInit!('forked-id', {});

    expect(mockEmit).toHaveBeenCalledWith('session:forked', expect.objectContaining({
      originalSessionId: 'my-original-session',
    }));
  });

  // -------------------------------------------------------------------------
  // Story 31.3 — MCP-call recorder seam (read-only collection)
  // -------------------------------------------------------------------------
  describe('mcpRecorder integration', () => {
    function makeRecorder() {
      return { onToolUse: vi.fn(), onToolResult: vi.fn(), onTurnEnd: vi.fn() };
    }

    it('drives onToolUse(id,name,input) and onToolResult(id,result,sessionId)', () => {
      const mcpRecorder = makeRecorder();
      const { callbacks } = buildStreamCallbacks({ ...baseDeps, mcpRecorder });

      // resolve the session id first so the result carries it.
      callbacks.onSessionInit!('resolved-session', { model: 'claude-4' });

      callbacks.onToolUse!({ id: 'tu1', name: 'mcp__pw__nav', input: { url: 'x' }, status: 'pending' });
      expect(mcpRecorder.onToolUse).toHaveBeenCalledWith('tu1', 'mcp__pw__nav', { url: 'x' });

      callbacks.onToolResult!('tu1', { success: true, output: 'ok' });
      expect(mcpRecorder.onToolResult).toHaveBeenCalledWith('tu1', { success: true, output: 'ok' }, 'resolved-session');
    });

    it('flushes orphans at turn end on both onComplete and onResultError', () => {
      const mcpRecorder = makeRecorder();
      const { callbacks } = buildStreamCallbacks({ ...baseDeps, mcpRecorder });
      callbacks.onSessionInit!('s9', {});

      callbacks.onComplete!({ id: 'm1', sessionId: 's9', content: 'done' } as any);
      expect(mcpRecorder.onTurnEnd).toHaveBeenCalledWith('s9');

      mcpRecorder.onTurnEnd.mockClear();
      callbacks.onResultError!({ message: 'boom' } as any);
      expect(mcpRecorder.onTurnEnd).toHaveBeenCalledWith('s9');
    });

    it('is a no-op when no recorder is injected (back-compat)', () => {
      const { callbacks } = buildStreamCallbacks(baseDeps);
      expect(() => {
        callbacks.onToolUse!({ id: 'tu1', name: 'Read', input: {}, status: 'pending' });
        callbacks.onToolResult!('tu1', { success: true });
        callbacks.onComplete!({ id: 'm', sessionId: 's', content: '' } as any);
      }).not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // Story 38.2 — ack-marker tracker feeding is retired from the SDK path.
  // The SDK engine judges the turn on the Stop hook; the CLI engine (no hooks)
  // still feeds the tracker from tool calls/results. task events feed both.
  // -------------------------------------------------------------------------
  describe('background tracker feeding by engine mode (Story 38.2)', () => {
    function makeTracker() {
      return {
        trackToolUse: vi.fn(),
        trackToolResult: vi.fn(),
        trackTaskStarted: vi.fn(),
        trackTaskDone: vi.fn(),
        markMainEnded: vi.fn(),
      };
    }

    it('SDK mode: does NOT feed the tracker from tool_use / tool_result (markers retired)', () => {
      const backgroundTracker = makeTracker();
      const { callbacks } = buildStreamCallbacks({ ...baseDeps, engineMode: 'sdk', backgroundTracker: backgroundTracker as any });

      callbacks.onToolUse!({ id: 'tu1', name: 'Bash', input: { run_in_background: true }, status: 'pending' });
      callbacks.onToolResult!('tu1', { success: true, output: 'Command running in background with ID: b1' });

      expect(backgroundTracker.trackToolUse).not.toHaveBeenCalled();
      expect(backgroundTracker.trackToolResult).not.toHaveBeenCalled();
    });

    it('CLI mode: DOES feed the tracker from tool_use / tool_result (its only signal)', () => {
      const backgroundTracker = makeTracker();
      const { callbacks } = buildStreamCallbacks({ ...baseDeps, engineMode: 'cli', backgroundTracker: backgroundTracker as any });

      callbacks.onToolUse!({ id: 'tu1', name: 'Bash', input: { run_in_background: true }, status: 'pending' });
      callbacks.onToolResult!('tu1', { success: true, output: 'Command running in background with ID: b1' });

      expect(backgroundTracker.trackToolUse).toHaveBeenCalledWith('tu1', { run_in_background: true }, 'Bash');
      expect(backgroundTracker.trackToolResult).toHaveBeenCalledWith('tu1', 'Command running in background with ID: b1');
    });

    it('task events feed the tracker on BOTH engines (poller seed, no markers)', () => {
      for (const engineMode of ['sdk', 'cli'] as const) {
        const backgroundTracker = makeTracker();
        const { callbacks } = buildStreamCallbacks({ ...baseDeps, engineMode, backgroundTracker: backgroundTracker as any });

        callbacks.onTaskStarted!({ taskId: 't1', toolUseId: 'tu1', taskType: 'shell' } as any);
        callbacks.onTaskNotification!({ taskId: 't1', toolUseId: 'tu1', status: 'completed', summary: 'done' } as any);
        callbacks.onComplete!({ id: 'm', sessionId: 's', content: '' } as any);

        expect(backgroundTracker.trackTaskStarted).toHaveBeenCalledWith('tu1');
        expect(backgroundTracker.trackTaskDone).toHaveBeenCalledWith('tu1');
        expect(backgroundTracker.markMainEnded).toHaveBeenCalled();
      }
    });
  });
});
