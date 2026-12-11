import { describe, it, expect, vi } from 'vitest';
import { HookEventBridge, type InternalHookEvent, type StopGuardInput } from '../hookBridge.js';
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
    event: 'TaskCreated' | 'TaskCompleted' | 'Stop' | 'SubagentStop' | 'PreCompact',
    input: unknown,
  ) => {
    const hooks = bridge.buildHooks();
    const matcher = hooks[event]![0];
    return matcher.hooks[0](input as HookInput, undefined, { signal: new AbortController().signal });
  };

  it('registers the Epic 38 hook events plus the PreCompact begin signal', () => {
    const hooks = new HookEventBridge().buildHooks();
    expect(Object.keys(hooks).sort()).toEqual(['PreCompact', 'Stop', 'SubagentStop', 'TaskCompleted', 'TaskCreated']);
  });

  it('PreCompact forwards its trigger to the compact notifier (accurate "compacting now" signal)', async () => {
    const triggers: Array<'manual' | 'auto'> = [];
    const bridge = new HookEventBridge(undefined, undefined, (t) => triggers.push(t));

    const out = await invoke(bridge, 'PreCompact', {
      hook_event_name: 'PreCompact',
      trigger: 'auto',
      custom_instructions: null,
    });

    expect(out).toEqual({}); // observe-only pass value
    expect(triggers).toEqual(['auto']);
  });

  it('PreCompact without a notifier is a safe no-op', async () => {
    const bridge = new HookEventBridge();
    const out = await invoke(bridge, 'PreCompact', {
      hook_event_name: 'PreCompact',
      trigger: 'manual',
      custom_instructions: null,
    });
    expect(out).toEqual({});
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

/**
 * Story 46.3 — the Stop-limited decide stage. An injected guard is consulted on
 * MAIN Stop only (after observation); a block return rides the SDK contract
 * `{ decision: 'block', reason }` (runtime honoring probe-verified — §24).
 * SubagentStop/TaskCreated/TaskCompleted never consult it; a blocked Stop is
 * still fully observed so the 38.2 completion cursor stays coherent (design
 * decision 6); a broken or absent guard passes.
 */
describe('HookEventBridge Stop guard decide (Story 46.3)', () => {
  const invoke = async (
    bridge: HookEventBridge,
    event: 'TaskCreated' | 'TaskCompleted' | 'Stop' | 'SubagentStop',
    input: unknown,
  ) => {
    const hooks = bridge.buildHooks();
    return hooks[event]![0].hooks[0](input as HookInput, undefined, { signal: new AbortController().signal });
  };
  const mainStop = (overrides: Partial<StopHookInput> = {}) =>
    ({ hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [], ...overrides } as Partial<StopHookInput>);
  const subStop = () =>
    ({ hook_event_name: 'SubagentStop', stop_hook_active: false, agent_id: 'a', agent_type: 'gp', agent_transcript_path: '/x', background_tasks: [] } as Partial<SubagentStopHookInput>);

  it('returns the SDK block contract when the guard blocks a main Stop', async () => {
    const bridge = new HookEventBridge(undefined, () => ({ block: true, reason: 'register a watch first' }));
    const out = await invoke(bridge, 'Stop', mainStop());
    expect(out).toEqual({ decision: 'block', reason: 'register a watch first' });
  });

  it('passes {} when the guard returns undefined', async () => {
    const bridge = new HookEventBridge(undefined, () => undefined);
    expect(await invoke(bridge, 'Stop', mainStop())).toEqual({});
  });

  it('maps stop_hook_active + background_tasks presence into the guard input', async () => {
    const seen: StopGuardInput[] = [];
    const bridge = new HookEventBridge(undefined, (i) => { seen.push(i); return undefined; });
    await invoke(bridge, 'Stop', mainStop({ background_tasks: [{ id: 'bg', type: 'shell', status: 'running' }] as StopHookInput['background_tasks'] }));
    await invoke(bridge, 'Stop', mainStop({ stop_hook_active: true }));
    await invoke(bridge, 'Stop', { hook_event_name: 'Stop', stop_hook_active: false }); // absent tasks
    expect(seen).toEqual([
      { stopHookActive: false, hadInFlight: true },
      { stopHookActive: true, hadInFlight: false },
      { stopHookActive: false, hadInFlight: false },
    ]);
  });

  it('never consults the guard on SubagentStop (always {})', async () => {
    const guard = vi.fn().mockReturnValue({ block: true, reason: 'x' });
    const bridge = new HookEventBridge(undefined, guard);
    expect(await invoke(bridge, 'SubagentStop', subStop())).toEqual({});
    expect(guard).not.toHaveBeenCalled();
  });

  it('never consults the guard on TaskCreated/TaskCompleted (observe-only remains)', async () => {
    const guard = vi.fn().mockReturnValue({ block: true, reason: 'x' });
    const bridge = new HookEventBridge(undefined, guard);
    expect(await invoke(bridge, 'TaskCreated', { hook_event_name: 'TaskCreated', task_id: 't', task_subject: 's' })).toEqual({});
    expect(await invoke(bridge, 'TaskCompleted', { hook_event_name: 'TaskCompleted', task_id: 't', task_subject: 's' })).toEqual({});
    expect(guard).not.toHaveBeenCalled();
  });

  it('a throwing guard never breaks the turn (passes {} — observation already recorded)', async () => {
    const bridge = new HookEventBridge(undefined, () => { throw new Error('guard boom'); });
    expect(await invoke(bridge, 'Stop', mainStop())).toEqual({});
    expect(bridge.stopSnapshots).toHaveLength(1);
  });

  it('blocked Stop is still recorded + advances the cursor; result-time consumption reads the SECOND (post-resume) Stop', async () => {
    let calls = 0;
    const bridge = new HookEventBridge(undefined, () => {
      calls++;
      return calls === 1 ? { block: true, reason: 'register a watch' } : undefined;
    });

    // First Stop: blocked — but observed exactly like any Stop (snapshot + cursor).
    const out1 = await invoke(bridge, 'Stop', mainStop({ background_tasks: [{ id: 'bg', type: 'shell', status: 'running' }] as StopHookInput['background_tasks'] }));
    expect(out1).toEqual({ decision: 'block', reason: 'register a watch' });
    expect(bridge.hasUnconsumedMainStop()).toBe(true);

    // Resumed generation ends: second Stop (stop_hook_active=true per probe §24) passes
    // and OVERWRITES the latest main snapshot.
    const out2 = await invoke(bridge, 'Stop', mainStop({ stop_hook_active: true }));
    expect(out2).toEqual({});
    expect(bridge.stopSnapshots).toHaveLength(2);

    // The result consumes the LATEST snapshot — the post-resume one (38.2 coherence).
    expect(bridge.consumeMainStopSnapshot()).toMatchObject({ hadInFlight: false, fromSubagent: false });
    expect(bridge.hasUnconsumedMainStop()).toBe(false);
  });

  it('per-turn delegator: an emptied slot (queue path / next turn without a guard) passes', async () => {
    // Mirrors chatService's stable-delegator wiring: the bridge holds ONE
    // delegator for its lifetime; the per-turn slot behind it is re-assigned
    // (or cleared) every send.
    let slot: ((i: StopGuardInput) => { block: true; reason: string } | undefined) | null =
      () => ({ block: true, reason: 'turn-1 guard' });
    const bridge = new HookEventBridge(undefined, (i) => slot?.(i));

    expect(await invoke(bridge, 'Stop', mainStop())).toEqual({ decision: 'block', reason: 'turn-1 guard' });

    slot = null; // next turn passes no guard (e.g. the queue runner's send)
    expect(await invoke(bridge, 'Stop', mainStop())).toEqual({});
  });
});
