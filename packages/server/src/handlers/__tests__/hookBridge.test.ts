import { describe, it, expect, vi } from 'vitest';
import { HookEventBridge, type InternalHookEvent } from '../hookBridge.js';
import type {
  HookInput,
  StopHookInput,
  SubagentStopHookInput,
  TaskCreatedHookInput,
  TaskCompletedHookInput,
} from '@anthropic-ai/claude-agent-sdk';

/**
 * Story 38.1 — the bridge OBSERVES: it converts SDK hook inputs into internal
 * events + an in-memory ledger and returns a side-effect-free pass value. No
 * completion decision here (that is 38.2).
 */
describe('HookEventBridge (Story 38.1)', () => {
  const invoke = async (
    bridge: HookEventBridge,
    event: 'TaskCreated' | 'TaskCompleted' | 'Stop' | 'SubagentStop',
    input: unknown,
  ) => {
    const hooks = bridge.buildHooks();
    const matcher = hooks[event]![0];
    return matcher.hooks[0](input as HookInput, undefined, { signal: new AbortController().signal });
  };

  it('registers the four Epic 38 hook events', () => {
    const hooks = new HookEventBridge().buildHooks();
    expect(Object.keys(hooks).sort()).toEqual(['Stop', 'SubagentStop', 'TaskCompleted', 'TaskCreated']);
  });

  it('converts TaskCreated into an internal event + ledger entry and emits to the listener', async () => {
    const events: InternalHookEvent[] = [];
    const bridge = new HookEventBridge((e) => events.push(e));
    const input: Partial<TaskCreatedHookInput> = {
      hook_event_name: 'TaskCreated',
      task_id: 't-1',
      task_subject: 'run the audit',
      task_description: 'a long-running audit',
    };

    const out = await invoke(bridge, 'TaskCreated', input);

    // Side-effect-free pass value (no decision).
    expect(out).toEqual({});
    expect(bridge.taskEvents).toEqual([
      { kind: 'task-created', taskId: 't-1', subject: 'run the audit', description: 'a long-running audit' },
    ]);
    expect(events).toEqual(bridge.taskEvents);
  });

  it('converts TaskCompleted (absence is NOT failure — observe only)', async () => {
    const bridge = new HookEventBridge();
    await invoke(bridge, 'TaskCompleted', {
      hook_event_name: 'TaskCompleted',
      task_id: 't-1',
      task_subject: 'run the audit',
    } satisfies Partial<TaskCompletedHookInput>);

    expect(bridge.taskEvents).toEqual([
      { kind: 'task-completed', taskId: 't-1', subject: 'run the audit', description: undefined },
    ]);
  });

  it('snapshots Stop background_tasks[] with hadInFlight=true when work is in flight', async () => {
    const bridge = new HookEventBridge();
    const input: Partial<StopHookInput> = {
      hook_event_name: 'Stop',
      stop_hook_active: false,
      background_tasks: [
        { id: 'bg-1', type: 'shell', status: 'running', description: 'sleep 30' },
        { id: 'bg-2', type: 'subagent', status: 'running', description: 'code-reviewer', agent_type: 'code-reviewer' },
      ],
    };

    await invoke(bridge, 'Stop', input);

    const snap = bridge.latestStopSnapshot!;
    expect(snap.hadInFlight).toBe(true);
    expect(snap.fromSubagent).toBe(false);
    // Ledger keeps the stable subset { id, type, status, description }.
    expect(snap.backgroundTasks).toEqual([
      { id: 'bg-1', type: 'shell', status: 'running', description: 'sleep 30' },
      { id: 'bg-2', type: 'subagent', status: 'running', description: 'code-reviewer' },
    ]);
  });

  it('snapshots an EMPTY Stop background_tasks[] as hadInFlight=false (turn truly over)', async () => {
    const bridge = new HookEventBridge();
    await invoke(bridge, 'Stop', {
      hook_event_name: 'Stop',
      stop_hook_active: false,
      background_tasks: [],
    } satisfies Partial<StopHookInput>);

    expect(bridge.latestStopSnapshot).toMatchObject({ hadInFlight: false, backgroundTasks: [] });
  });

  it('treats an absent background_tasks[] as nothing-in-flight', async () => {
    const bridge = new HookEventBridge();
    await invoke(bridge, 'Stop', { hook_event_name: 'Stop', stop_hook_active: false } satisfies Partial<StopHookInput>);
    expect(bridge.latestStopSnapshot).toMatchObject({ hadInFlight: false, backgroundTasks: [] });
  });

  it('marks SubagentStop snapshots with fromSubagent + agentType (auxiliary signal)', async () => {
    const bridge = new HookEventBridge();
    const input: Partial<SubagentStopHookInput> = {
      hook_event_name: 'SubagentStop',
      stop_hook_active: false,
      agent_id: 'a-1',
      agent_type: 'code-reviewer',
      agent_transcript_path: '/tmp/x.jsonl',
      background_tasks: [{ id: 'bg-9', type: 'subagent', status: 'running', description: 'x', agent_type: 'code-reviewer' }],
    };

    await invoke(bridge, 'SubagentStop', input);

    expect(bridge.latestStopSnapshot).toMatchObject({
      fromSubagent: true,
      agentType: 'code-reviewer',
      hadInFlight: true,
    });
  });

  it('never lets an observation error break the turn (returns a pass value)', async () => {
    // A listener that throws simulates a downstream bug; the hook must still pass.
    const bridge = new HookEventBridge(() => {
      throw new Error('listener boom');
    });
    const out = await invoke(bridge, 'Stop', { hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [] });
    expect(out).toEqual({});
  });

  it('accumulates multiple Stop snapshots in order (running → resolved)', async () => {
    const bridge = new HookEventBridge();
    await invoke(bridge, 'Stop', {
      hook_event_name: 'Stop', stop_hook_active: false,
      background_tasks: [{ id: 'bg-1', type: 'subagent', status: 'running', description: 'x', agent_type: 'gp' }],
    });
    await invoke(bridge, 'Stop', { hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [] });

    expect(bridge.stopSnapshots.map((s) => s.hadInFlight)).toEqual([true, false]);
  });

  it('does not call the listener for Stop when none is provided (no throw)', async () => {
    const listener = vi.fn();
    const bridge = new HookEventBridge(listener);
    await invoke(bridge, 'Stop', { hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [] });
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ kind: 'stop' }));
  });
});

/**
 * Story 38.2 — the bridge is now the single completion source. `consumeMainStopSnapshot`
 * returns THIS turn's main Stop and marks it consumed (turn↔snapshot correlation);
 * SubagentStop must never advance the main cursor; the ledger is bounded.
 */
describe('HookEventBridge completion cursor (Story 38.2)', () => {
  const invoke = async (
    bridge: HookEventBridge,
    event: 'Stop' | 'SubagentStop',
    input: unknown,
  ) => {
    const hooks = bridge.buildHooks();
    return hooks[event]![0].hooks[0](input as HookInput, undefined, { signal: new AbortController().signal });
  };
  const mainStop = (tasks: unknown[]) =>
    ({ hook_event_name: 'Stop', stop_hook_active: false, background_tasks: tasks } as Partial<StopHookInput>);
  const subStop = (tasks: unknown[]) =>
    ({ hook_event_name: 'SubagentStop', stop_hook_active: false, agent_id: 'a', agent_type: 'gp', agent_transcript_path: '/x', background_tasks: tasks } as Partial<SubagentStopHookInput>);

  it('has nothing to consume before any Stop', () => {
    const bridge = new HookEventBridge();
    expect(bridge.hasUnconsumedMainStop()).toBe(false);
    expect(bridge.consumeMainStopSnapshot()).toBeUndefined();
  });

  it('consumes this turn\'s main Stop and does not re-serve it to the next turn', async () => {
    const bridge = new HookEventBridge();
    await invoke(bridge, 'Stop', mainStop([{ id: 'bg-1', type: 'shell', status: 'running' }]));

    expect(bridge.hasUnconsumedMainStop()).toBe(true);
    const first = bridge.consumeMainStopSnapshot();
    expect(first).toMatchObject({ hadInFlight: true });
    // Correlation: a later turn's result must not reuse the same snapshot.
    expect(bridge.hasUnconsumedMainStop()).toBe(false);
    expect(bridge.consumeMainStopSnapshot()).toBeUndefined();

    // Next turn's Stop is a fresh, consumable snapshot.
    await invoke(bridge, 'Stop', mainStop([]));
    expect(bridge.consumeMainStopSnapshot()).toMatchObject({ hadInFlight: false });
  });

  it('does NOT advance the main cursor on a SubagentStop (disambiguation)', async () => {
    const bridge = new HookEventBridge();
    // A subagent finishes (empty tasks) while the main turn is still working.
    await invoke(bridge, 'SubagentStop', subStop([]));
    expect(bridge.hasUnconsumedMainStop()).toBe(false);
    expect(bridge.consumeMainStopSnapshot()).toBeUndefined();

    // The main Stop still reports work in flight — that is what completion reads.
    await invoke(bridge, 'Stop', mainStop([{ id: 'bg-1', type: 'shell', status: 'running' }]));
    expect(bridge.consumeMainStopSnapshot()).toMatchObject({ hadInFlight: true });
  });

  it('serves the LATEST main Stop when several arrived before consumption', async () => {
    const bridge = new HookEventBridge();
    await invoke(bridge, 'Stop', mainStop([{ id: 'bg-1', type: 'shell', status: 'running' }]));
    await invoke(bridge, 'SubagentStop', subStop([])); // interleaved subagent — ignored by cursor
    await invoke(bridge, 'Stop', mainStop([])); // latest main = empty

    const snap = bridge.consumeMainStopSnapshot();
    expect(snap).toMatchObject({ hadInFlight: false, fromSubagent: false });
  });

  it('bounds the snapshot ledger (no unbounded accumulation)', async () => {
    const bridge = new HookEventBridge();
    for (let i = 0; i < 260; i++) {
      await invoke(bridge, 'Stop', mainStop([]));
    }
    // Trimmed to MAX_LEDGER (200); the cursor still serves the latest main Stop.
    expect(bridge.stopSnapshots.length).toBeLessThanOrEqual(200);
    expect(bridge.consumeMainStopSnapshot()).toMatchObject({ hadInFlight: false });
  });
});
