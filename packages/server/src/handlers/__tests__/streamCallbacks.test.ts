/**
 * streamCallbacks Tests
 * [Source: Story 25.11 - Task 6.10]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildStreamCallbacks, type CallbackBuilderDeps } from '../streamCallbacks';
import type { BackgroundTaskTracker } from '../../utils/backgroundTaskTracker';
import type { ChatResponse, StreamCallbacks } from '@hammoc/shared';
import { createMcpCallRecorder, observabilityService } from '../../services/observabilityService';

type ResultErrorData = Parameters<NonNullable<StreamCallbacks['onResultError']>>[0];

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

  // Story 38.3 / RU-14.3 v2 #11: a stopped turn's error result is the intended
  // stop — the builder swallows it for every leg; an unstopped one still emits.
  it('swallows the error result of a stopped turn and emits an unstopped one', () => {
    let stopped = true;
    const { callbacks } = buildStreamCallbacks({ ...baseDeps, turnStopped: () => stopped });

    callbacks.onResultError!({ subtype: 'error_during_execution' } as ResultErrorData);
    expect(mockEmit).not.toHaveBeenCalledWith('result:error', expect.anything());

    stopped = false;
    callbacks.onResultError!({ subtype: 'error_api_rate_limit' } as ResultErrorData);
    expect(mockEmit).toHaveBeenCalledWith('result:error', expect.objectContaining({ subtype: 'error_api_rate_limit' }));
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

  // RU-03.1 v2 #21: a page that joined the stream on its provisional key (another
  // surface sent the first message) learns from the birth that it is its own.
  it('the birth names the provisional key the stream moved off', () => {
    const deps = { ...baseDeps, isResuming: false, provider: 'codex' as const, rekeyStream: vi.fn(() => 'preallocated-uuid') };
    const { callbacks } = buildStreamCallbacks(deps);

    callbacks.onSessionInit!('codex-thread', {});

    expect(mockEmit).toHaveBeenCalledWith('session:created', expect.objectContaining({
      sessionId: 'codex-thread',
      provisionalSessionId: 'preallocated-uuid',
      provider: 'codex',
    }));
  });

  it('a birth that moved nothing carries no provisional key', () => {
    const deps = { ...baseDeps, isResuming: false, rekeyStream: vi.fn(() => undefined) };
    const { callbacks } = buildStreamCallbacks(deps);

    callbacks.onSessionInit!('original-session', {});

    const created = mockEmit.mock.calls.find(([event]) => event === 'session:created')?.[1];
    expect(created).toMatchObject({ sessionId: 'original-session' });
    expect(created).not.toHaveProperty('provisionalSessionId');
  });

  it('surfaces a Codex question card answer as an in-turn user message (user:steered)', () => {
    const { callbacks } = buildStreamCallbacks(baseDeps);

    callbacks.onUserInput!('Which color? → Blue');

    expect(mockEmit).toHaveBeenCalledWith('user:steered', {
      sessionId: 'original-session',
      content: 'Which color? → Blue',
      timestamp: expect.any(String),
    });
  });

  // RU-08 v2 #9: answers the turn ended without delivering go back to the user.
  it('hands Codex question answers the turn did not deliver back to the viewers (answer:undelivered)', () => {
    const { callbacks } = buildStreamCallbacks(baseDeps);

    callbacks.onAnswersUndelivered!([{ id: 'call_Q', content: 'Which color? → Red' }]);

    expect(mockEmit).toHaveBeenCalledWith('answer:undelivered', {
      sessionId: 'original-session',
      answers: [{ id: 'call_Q', content: 'Which color? → Red' }],
    });
  });

  // RU-01.2.2 v2 #1: the card names its conversation so another screen can drop it.
  it('result:error names the conversation it ends', () => {
    const { callbacks } = buildStreamCallbacks(baseDeps);
    callbacks.onSessionInit!('resolved-session', {});

    callbacks.onResultError!({ subtype: 'error_during_execution', result: 'boom' });

    expect(mockEmit).toHaveBeenCalledWith('result:error', {
      subtype: 'error_during_execution',
      result: 'boom',
      sessionId: 'resolved-session',
    });
  });

  // RU-03.1 v2 #18: a thinking chunk names its conversation too — the screen that
  // just left it drops the chunk instead of starting a turn view.
  it('thinking:chunk names the conversation it belongs to', () => {
    const { callbacks } = buildStreamCallbacks(baseDeps);
    callbacks.onSessionInit!('resolved-session', {});

    callbacks.onThinking!('pondering', undefined, 'block-1');

    expect(mockEmit).toHaveBeenCalledWith('thinking:chunk', {
      sessionId: 'resolved-session',
      content: 'pondering',
      messageId: 'block-1',
    });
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

  it('includes provider in birth/resume/fork emits when set (Story 41.4) and omits it when absent', () => {
    // codex provider rides session:created
    const created = { ...baseDeps, isResuming: false, isFork: false, provider: 'codex' as const };
    buildStreamCallbacks(created).callbacks.onSessionInit!('codex-thread', { model: 'gpt-5.4' });
    expect(mockEmit).toHaveBeenCalledWith('session:created', expect.objectContaining({
      sessionId: 'codex-thread',
      provider: 'codex',
    }));

    // and session:resumed
    mockEmit.mockClear();
    const resumed = { ...baseDeps, isFork: false, provider: 'codex' as const };
    buildStreamCallbacks(resumed).callbacks.onSessionInit!('codex-thread', { model: 'gpt-5.4' });
    expect(mockEmit).toHaveBeenCalledWith('session:resumed', expect.objectContaining({ provider: 'codex' }));

    // absent provider (legacy/queue paths) ⇒ key not present
    mockEmit.mockClear();
    const legacy = { ...baseDeps, isResuming: false, isFork: false };
    buildStreamCallbacks(legacy).callbacks.onSessionInit!('claude-session', { model: 'claude-4' });
    const payload = mockEmit.mock.calls.find((c) => c[0] === 'session:created')?.[1] as Record<string, unknown>;
    expect('provider' in payload).toBe(false);
  });

  it.each(['session:created', 'session:resumed', 'session:forked'])('preserves executed Codex settings in %s and the active stream', (event) => {
    const codexSettings = { model: 'gpt-5.4', effort: 'high', serviceTier: '', approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const };
    const deps = { ...baseDeps, provider: 'codex' as const, isResuming: event === 'session:resumed', isFork: event === 'session:forked' };
    buildStreamCallbacks(deps).callbacks.onSessionInit!('codex-thread', { model: 'gpt-5.4', codexSettings });
    expect(mockEmit).toHaveBeenCalledWith(event, expect.objectContaining({ provider: 'codex', codexSettings }));
    expect(deps.stream).toHaveProperty('codexSettings', codexSettings);
  });

  it('includes provider:"codex" in session:forked when set (Story 41.5 type-declaration pin)', () => {
    // The wire has carried provider since 41.4 (absent-field-means-claude);
    // 41.5 declares it on the shared session:forked type — pin the payload.
    const deps = { ...baseDeps, isFork: true, provider: 'codex' as const };
    buildStreamCallbacks(deps).callbacks.onSessionInit!('forked-codex-thread', { model: 'gpt-5.4' });
    expect(mockEmit).toHaveBeenCalledWith('session:forked', expect.objectContaining({
      sessionId: 'forked-codex-thread',
      originalSessionId: 'original-session',
      provider: 'codex',
    }));

    // claude fork payloads stay byte-identical (no provider key)
    mockEmit.mockClear();
    buildStreamCallbacks({ ...baseDeps, isFork: true }).callbacks.onSessionInit!('forked-claude', {});
    const payload = mockEmit.mock.calls.find((c) => c[0] === 'session:forked')?.[1] as Record<string, unknown>;
    expect('provider' in payload).toBe(false);
  });

  it('quotes the turn\'s last message in the completion notice, not the whole turn', () => {
    const notifyComplete = vi.fn();
    const { callbacks } = buildStreamCallbacks({
      ...baseDeps,
      notificationService: { shouldNotify: () => true, notifyComplete, notifyError: vi.fn() },
    });

    callbacks.onComplete!({
      id: 'm1',
      sessionId: 'original-session',
      content: 'Let me check the tests.All 12 tests pass.',
      lastMessage: 'All 12 tests pass.',
      done: true,
      isError: false,
    });

    expect(notifyComplete).toHaveBeenCalledWith('original-session', 'All 12 tests pass.');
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
      return { onToolUse: vi.fn(), onToolInputUpdate: vi.fn(), onToolResult: vi.fn(), onTurnEnd: vi.fn() };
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

      callbacks.onComplete!({ id: 'm1', sessionId: 's9', content: 'done' } as ChatResponse);
      expect(mcpRecorder.onTurnEnd).toHaveBeenCalledWith('s9');

      mcpRecorder.onTurnEnd.mockClear();
      callbacks.onResultError!({ subtype: 'error_during_execution', result: 'boom' });
      expect(mcpRecorder.onTurnEnd).toHaveBeenCalledWith('s9');
    });

    it('is a no-op when no recorder is injected (back-compat)', () => {
      const { callbacks } = buildStreamCallbacks(baseDeps);
      expect(() => {
        callbacks.onToolUse!({ id: 'tu1', name: 'Read', input: {}, status: 'pending' });
        callbacks.onToolResult!('tu1', { success: true });
        callbacks.onComplete!({ id: 'm', sessionId: 's', content: '' } as ChatResponse);
      }).not.toThrow();
    });
  });

  // RU-01.1.1 v2 #12: a call the tool never answered is an orphan — durationMs,
  // resultBytes and success null (Story 31.3) — however the turn ends. The flush
  // was tied to the two result callbacks: a turn that ended by throwing (engine
  // death) lost the call outright, and a stop recorded the engine's interrupt
  // filler as a failed call with a real duration.
  describe('turn-end orphans with the real recorder (RU-01.1.1 v2 #12)', () => {
    let recorded: Array<Record<string, unknown>>;
    beforeEach(() => {
      recorded = [];
      vi.spyOn(observabilityService, 'recordCall').mockImplementation(async (r) => { recorded.push(r as never); });
    });
    const recorder = () => createMcpCallRecorder(() => 'proj');
    const orphan = expect.objectContaining({ id: 'tu1', durationMs: null, resultBytes: null, success: null });
    const settleAppends = () => new Promise((r) => setTimeout(r, 0));

    it('finishTurn records a call left open by a turn that ended without a result (a throw)', async () => {
      const { callbacks, finishTurn } = buildStreamCallbacks({ ...baseDeps, mcpRecorder: recorder() });
      callbacks.onSessionInit!('s1', {});
      callbacks.onToolUse!({ id: 'tu1', name: 'mcp__pw__nav', input: {}, status: 'pending' });

      finishTurn(); // the chat:send finally, after the engine died mid-tool
      await settleAppends();

      expect(recorded).toEqual([orphan]);
    });

    it('records a result that arrives after a stop as an orphan, not as a failure', async () => {
      let stopped = false;
      const { callbacks, finishTurn } = buildStreamCallbacks({ ...baseDeps, mcpRecorder: recorder(), turnStopped: () => stopped });
      callbacks.onSessionInit!('s1', {});
      callbacks.onToolUse!({ id: 'tu1', name: 'Bash', input: { command: 'npm test' }, status: 'pending' });

      stopped = true; // Stop pressed while the tool ran
      callbacks.onToolResult!('tu1', { success: false, error: 'The user doesn\'t want to proceed with this tool use.' });
      callbacks.onComplete!({ id: 'm1', sessionId: 's1', content: '' } as ChatResponse);
      finishTurn();
      await settleAppends();

      expect(recorded).toEqual([orphan]);
    });

    it('keeps a normal result a complete record, and a second close changes nothing', async () => {
      const { callbacks, finishTurn } = buildStreamCallbacks({ ...baseDeps, mcpRecorder: recorder(), turnStopped: () => false });
      callbacks.onSessionInit!('s1', {});
      callbacks.onToolUse!({ id: 'tu1', name: 'Read', input: {}, status: 'pending' });
      callbacks.onToolResult!('tu1', { success: true, output: 'ok' });
      callbacks.onComplete!({ id: 'm1', sessionId: 's1', content: 'done' } as ChatResponse);
      finishTurn();
      finishTurn();
      await settleAppends();

      expect(recorded).toEqual([expect.objectContaining({ id: 'tu1', success: true, durationMs: expect.any(Number) })]);
    });

    // RU-01.1.1 v2 #15: the SDK stream registers a tool at content_block_start
    // with `{}` and delivers the input afterwards — argBytes was always 2.
    it('records argBytes of the input delivered after an empty-input start', async () => {
      const input = { command: 'echo rcturnA', description: 'A' };
      const { callbacks, finishTurn } = buildStreamCallbacks({ ...baseDeps, mcpRecorder: recorder() });
      callbacks.onSessionInit!('s1', {});
      callbacks.onToolUse!({ id: 'tu1', name: 'Bash', input: {}, status: 'pending' });
      callbacks.onToolInputUpdate!('tu1', input);
      callbacks.onToolResult!('tu1', { success: true, output: 'rcturnA' });
      finishTurn();
      await settleAppends();

      expect(recorded).toEqual([expect.objectContaining({ id: 'tu1', argBytes: Buffer.byteLength(JSON.stringify(input)) })]);
    });

    it('records argBytes through the real stream handler (block start → input deltas → full message)', async () => {
      const { StreamHandler } = await import('../../services/streamHandler');
      const json = '{"command":"echo rcturnA","description":"A"}';
      const event = (e: Record<string, unknown>) => ({ type: 'stream_event', event: e });
      const messages = [
        { type: 'system', subtype: 'init', session_id: 's1', model: 'claude', cwd: '/p' },
        event({ type: 'message_start' }),
        event({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'Bash', input: {} } }),
        event({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json.slice(0, 20) } }),
        event({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json.slice(20) } }),
        event({ type: 'content_block_stop', index: 0 }),
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: JSON.parse(json) }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'rcturnA', is_error: false }] } },
        { type: 'result', subtype: 'success', result: 'ok', session_id: 's1', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } },
      ];
      async function* gen() { for (const m of messages) yield m as never; }
      const { callbacks, finishTurn } = buildStreamCallbacks({ ...baseDeps, mcpRecorder: recorder() });
      await new StreamHandler().processStream(gen(), callbacks);
      finishTurn();
      await settleAppends();

      expect(recorded).toEqual([expect.objectContaining({ id: 'tu1', toolName: 'Bash', argBytes: Buffer.byteLength(json), success: true })]);
    });

    it('records an orphan once even when the result-error end and finishTurn both close the turn', async () => {
      const { callbacks, finishTurn } = buildStreamCallbacks({ ...baseDeps, mcpRecorder: recorder() });
      callbacks.onSessionInit!('s1', {});
      callbacks.onToolUse!({ id: 'tu1', name: 'Bash', input: {}, status: 'pending' });
      callbacks.onResultError!({ subtype: 'error_during_execution' } as ResultErrorData);
      finishTurn();
      await settleAppends();

      expect(recorded).toEqual([orphan]);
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
      const { callbacks } = buildStreamCallbacks({ ...baseDeps, engineMode: 'sdk', backgroundTracker: backgroundTracker as unknown as BackgroundTaskTracker });

      callbacks.onToolUse!({ id: 'tu1', name: 'Bash', input: { run_in_background: true }, status: 'pending' });
      callbacks.onToolResult!('tu1', { success: true, output: 'Command running in background with ID: b1' });

      expect(backgroundTracker.trackToolUse).not.toHaveBeenCalled();
      expect(backgroundTracker.trackToolResult).not.toHaveBeenCalled();
    });

    it('CLI mode: DOES feed the tracker from tool_use / tool_result (its only signal)', () => {
      const backgroundTracker = makeTracker();
      const { callbacks } = buildStreamCallbacks({ ...baseDeps, engineMode: 'cli', backgroundTracker: backgroundTracker as unknown as BackgroundTaskTracker });

      callbacks.onToolUse!({ id: 'tu1', name: 'Bash', input: { run_in_background: true }, status: 'pending' });
      callbacks.onToolResult!('tu1', { success: true, output: 'Command running in background with ID: b1' });

      expect(backgroundTracker.trackToolUse).toHaveBeenCalledWith('tu1', { run_in_background: true }, 'Bash');
      expect(backgroundTracker.trackToolResult).toHaveBeenCalledWith('tu1', 'Command running in background with ID: b1');
    });

    it('task_started registers on BOTH engines (poller seed, no markers)', () => {
      for (const engineMode of ['sdk', 'cli'] as const) {
        const backgroundTracker = makeTracker();
        const { callbacks } = buildStreamCallbacks({ ...baseDeps, engineMode, backgroundTracker: backgroundTracker as unknown as BackgroundTaskTracker });

        callbacks.onTaskStarted!({ taskId: 't1', toolUseId: 'tu1', taskType: 'shell' });
        callbacks.onComplete!({ id: 'm', sessionId: 's', content: '' } as ChatResponse);

        // The task id rides along: a resumed subagent's completion notice names
        // only the task, and the tracker maps it back to this tool_use_id.
        expect(backgroundTracker.trackTaskStarted).toHaveBeenCalledWith('tu1', 't1');
        expect(backgroundTracker.markMainEnded).toHaveBeenCalled();
      }
    });

    it('a task notification resolves the tracker on CLI only (SDK resolves from the injected form in streamHandler)', () => {
      // SDK: this callback also fires for the stream-EVENT notification form, which
      // arrives at task COMPLETION — possibly mid-generation, BEFORE the queued
      // injection. Resolving here emptied gate 2 inside that window and let the next
      // result end the turn early (2026-08-27 ghost generation / plan-approval kill).
      // The UI emit is unaffected on both engines.
      for (const engineMode of ['sdk', 'cli'] as const) {
        const backgroundTracker = makeTracker();
        // A stream per engine: the card is drawn once per task per stream (#30).
        const stream = { sessionId: `s-${engineMode}`, sockets: { size: 1 } };
        const { callbacks } = buildStreamCallbacks({ ...baseDeps, stream, engineMode, backgroundTracker: backgroundTracker as unknown as BackgroundTaskTracker });

        callbacks.onTaskNotification!({ taskId: 't1', toolUseId: 'tu1', status: 'completed', summary: 'done' });

        if (engineMode === 'cli') {
          expect(backgroundTracker.trackTaskDone).toHaveBeenCalledWith('tu1');
        } else {
          expect(backgroundTracker.trackTaskDone).not.toHaveBeenCalled();
        }
        expect(mockEmit).toHaveBeenCalledWith('system:task-notification', expect.objectContaining({ toolUseId: 'tu1' }));
      }
    });

    // Story 47.4 (AC4). This is the seam the deleted fallback lived behind: the
    // CLI drain is the one path that emits an id-less notification, and it
    // reaches the tracker through here. The two effects are now split — the card
    // still shows (the notification is real and belongs in the transcript) while
    // NOTHING is resolved, because no pending entry was identified.
    it('an id-less notification still displays but resolves nothing (no arbitrary victim)', async () => {
      const { BackgroundTaskTracker } = await import('../../utils/backgroundTaskTracker.js');
      const backgroundTracker = new BackgroundTaskTracker();
      backgroundTracker.trackToolUse('tu_live', { run_in_background: true }, 'Bash');
      const { callbacks } = buildStreamCallbacks({ ...baseDeps, engineMode: 'cli', backgroundTracker } as unknown as CallbackBuilderDeps);

      callbacks.onTaskNotification!({ taskId: 'task_p1', status: 'stopped', summary: 'boot orphan' });

      expect(backgroundTracker.pending).toBe(1);
      expect(backgroundTracker.hasPending('tu_live')).toBe(true);
      expect(mockEmit).toHaveBeenCalledWith('system:task-notification', expect.objectContaining({ taskId: 'task_p1' }));
    });
  });
});

// RU-01.1.1 v2 #30: every notification source (stream handler, transcript poller,
// CLI drain) draws the completion card through onTaskNotification, and the poller
// sees one completion in several record forms. The card is drawn once per task
// per stream — the stream OBJECT holds the memory, not the builder closure.
describe('buildStreamCallbacks — completion card once per task per stream (RU-01.1.1 v2 #30)', () => {
  const notice = { taskId: 'task_1', toolUseId: 'toolu_1', status: 'completed', summary: 'done' };
  const depsFor = (stream: { sessionId: string; sockets: { size: number } }, emit: ReturnType<typeof vi.fn>, extra: Partial<CallbackBuilderDeps> = {}): CallbackBuilderDeps => ({
    emit,
    stream,
    isResuming: true,
    rekeyStream: vi.fn(),
    broadcastStreamChange: vi.fn(),
    notificationService: { shouldNotify: () => false, notifyComplete: vi.fn(), notifyError: vi.fn() },
    initialSessionId: stream.sessionId,
    ...extra,
  });
  const frames = (emit: ReturnType<typeof vi.fn>) => emit.mock.calls.filter((c) => c[0] === 'system:task-notification').length;

  it('the same task twice on one stream draws one card; the CLI tracker still resolves both times (idempotent)', () => {
    const emit = vi.fn();
    const trackTaskDone = vi.fn();
    const stream = { sessionId: 's1', sockets: { size: 1 } };
    const { callbacks } = buildStreamCallbacks(depsFor(stream, emit, { engineMode: 'cli', backgroundTracker: { trackTaskDone } as unknown as BackgroundTaskTracker }));

    callbacks.onTaskNotification!(notice);
    callbacks.onTaskNotification!({ ...notice });

    expect(frames(emit)).toBe(1);
    expect(trackTaskDone).toHaveBeenCalledTimes(2);
  });

  it('a task-id-only key is filtered the same way', () => {
    const emit = vi.fn();
    const { callbacks } = buildStreamCallbacks(depsFor({ sessionId: 's1', sockets: { size: 1 } }, emit));
    callbacks.onTaskNotification!({ taskId: 'task_r', status: 'completed' });
    callbacks.onTaskNotification!({ taskId: 'task_r', status: 'completed' });
    expect(frames(emit)).toBe(1);
  });

  it('two callback sets on ONE stream (a follow-up watch landing on a live card stream) draw one card together', () => {
    const emit = vi.fn();
    const stream = { sessionId: 's1', sockets: { size: 1 } };
    const own = buildStreamCallbacks(depsFor(stream, emit)).callbacks;
    const watch = buildStreamCallbacks(depsFor(stream, emit)).callbacks;

    own.onTaskNotification!(notice);
    watch.onTaskNotification!({ ...notice });

    expect(frames(emit)).toBe(1);
  });

  it('another stream (the next follow-up, the next turn) draws its own card — the memory does not cross streams', () => {
    // Task B's queued line was read on follow-up A's stream; its injected line is
    // read on follow-up B's stream. A's canonical reload does not hold B's card
    // (queued lines are not in the conversation tree), so B's stream must draw it.
    const emitA = vi.fn();
    const emitB = vi.fn();
    const a = buildStreamCallbacks(depsFor({ sessionId: 's1', sockets: { size: 1 } }, emitA)).callbacks;
    const b = buildStreamCallbacks(depsFor({ sessionId: 's1', sockets: { size: 1 } }, emitB)).callbacks;

    a.onTaskNotification!(notice);
    b.onTaskNotification!({ ...notice });

    expect(frames(emitA)).toBe(1);
    expect(frames(emitB)).toBe(1);
  });

  it('different tasks on one stream each draw a card', () => {
    const emit = vi.fn();
    const { callbacks } = buildStreamCallbacks(depsFor({ sessionId: 's1', sockets: { size: 1 } }, emit));
    callbacks.onTaskNotification!(notice);
    callbacks.onTaskNotification!({ ...notice, taskId: 'task_2', toolUseId: 'toolu_2' });
    expect(frames(emit)).toBe(2);
  });
});
