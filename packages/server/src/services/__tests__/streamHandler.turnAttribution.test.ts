import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MAX_STALE_RESULTS_BEFORE_ANCHOR, StreamHandler, type StopSnapshotSource } from '../streamHandler.js';
import type { StreamCallbacks } from '@hammoc/shared';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

/**
 * Story 47.1 — turn attribution on a REUSED stream.
 *
 * Epic 38 turned a turn from "one process's lifetime" into "a stretch of a
 * shared stream". Story 38.2 aligned the Stop-hook cursor at every turn start so
 * a previous turn's Stop is not read as this one's; these tests cover the other
 * half — the stream/result side. The failure they lock out is the one observed
 * in the field: a send produces nothing visible, the turn closes ~0.26s later on
 * a LEFTOVER result, and the answer shows up one turn late.
 *
 * The anchor under test is a single value comparison. chatService plants a fresh
 * uuid on the turn's user message and the engine hands it back on the main
 * stream as `command_lifecycle{state:'started', command_uuid}` before any
 * generation (real-SDK probe: tests/integration/sdk-upstream-issues.md §29).
 */

// ===== stream fixtures (shapes copied from the §29 probe capture) =====

const SESSION = 'session-123';

const lifecycle = (state: 'queued' | 'started' | 'completed', commandUuid: string) =>
  ({
    type: 'command_lifecycle',
    command_uuid: commandUuid,
    state,
    uuid: `evt-${state}-${commandUuid}`,
    session_id: SESSION,
  }) as unknown as SDKMessage;

const systemInit = () =>
  ({
    type: 'system',
    subtype: 'init',
    session_id: SESSION,
    model: 'claude-opus-4-5-20251101',
    tools: ['Read', 'Bash'],
  }) as unknown as SDKMessage;

const assistantText = (text: string) =>
  ({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) as unknown as SDKMessage;

const usage = {
  input_tokens: 100,
  output_tokens: 50,
  cache_read_input_tokens: 30,
  cache_creation_input_tokens: 20,
};

/** A turn-ending result. `userMessageUuid` absent = the boot/fake shape (§29(d)). */
const successResult = (uuid: string, userMessageUuid?: string) =>
  ({
    type: 'result',
    subtype: 'success',
    result: 'done',
    session_id: SESSION,
    uuid,
    is_error: false,
    num_turns: userMessageUuid ? 1 : 0,
    stop_reason: userMessageUuid ? 'end_turn' : null,
    ...(userMessageUuid ? { user_message_uuid: userMessageUuid } : {}),
    usage,
    total_cost_usd: 0.001,
  }) as unknown as SDKMessage;

const errorResult = (uuid: string) =>
  ({
    type: 'result',
    subtype: 'error_during_execution',
    result: 'boom',
    session_id: SESSION,
    uuid,
    is_error: true,
    num_turns: 1,
    stop_reason: null,
    usage,
    total_cost_usd: 0.001,
  }) as unknown as SDKMessage;

/** The stream form of a background-task completion (§29(d) boot orphan). */
const systemNotification = (toolUseId: string) =>
  ({
    type: 'system',
    subtype: 'task_notification',
    task_id: `task-${toolUseId}`,
    tool_use_id: toolUseId,
    status: 'stopped',
    summary: 'No completion record was found for this background shell command',
  }) as unknown as SDKMessage;

/** The injected form of the same signal (a user message the engine queues in). */
const injectedNotification = (toolUseId: string, status = 'completed') =>
  ({
    type: 'user',
    message: {
      content: [
        {
          type: 'text',
          text: `<task-notification>\n<task-id>task-${toolUseId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>${status}</status>\n<summary>recon done</summary>\n</task-notification>`,
        },
      ],
    },
  }) as unknown as SDKMessage;

// ===== harness =====

/**
 * The persistent session stream: ONE cursor, handed to each turn through a fresh
 * per-turn view. That mirrors production exactly — chatService wraps the shared
 * session iterator in a new generator per turn, so processStream's teardown
 * closes the wrapper and leaves the session cursor (and anything still queued
 * behind it) intact for the next turn.
 */
function sharedStream(messages: SDKMessage[]) {
  let cursor = 0;
  return {
    turn(): AsyncGenerator<SDKMessage, void, unknown> {
      return (async function* () {
        while (cursor < messages.length) yield messages[cursor++];
      })();
    },
    get consumed() {
      return cursor;
    },
  };
}

/**
 * Exactly one Stop snapshot per turn, and it COUNTS the reads. That count is the
 * assertion for design decision 2: `consumeMainStopSnapshot` is a consuming read,
 * so a stale result that reached `resolveInFlight` would burn this turn's
 * snapshot and push the real result into the crash fallback (the `+0.26s`
 * signature). One read per turn ⇒ no stale result got that far ⇒ the crash
 * fallback — the only place that warning is emitted — never ran.
 */
function countingStopSource(turns: number) {
  let reads = 0;
  const source: StopSnapshotSource = {
    consumeMainStopSnapshot() {
      reads++;
      return reads <= turns ? { hadInFlight: false, backgroundTasks: [] } : undefined;
    },
  };
  return {
    source,
    get reads() {
      return reads;
    },
  };
}

function recordingCallbacks() {
  const texts: string[] = [];
  const completes: string[] = [];
  const notifications: string[] = [];
  const sessionInits: string[] = [];
  const activity: string[] = [];
  const callbacks: StreamCallbacks = {
    onTextChunk: (chunk) => texts.push(chunk.content),
    onComplete: (response) => completes.push(response.id),
    onTaskNotification: (data) => notifications.push(data.toolUseId ?? data.taskId),
    onSessionInit: (sessionId) => sessionInits.push(sessionId),
    // Liveness only — the websocket inactivity watchdog. Recorded because a
    // dropped item must still count as "the engine is alive".
    onActivity: (messageType) => activity.push(messageType),
    onError: () => {},
  };
  return { callbacks, texts, completes, notifications, sessionInits, activity };
}

const U0 = '00000000-0000-4000-8000-000000000000';
const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const U3 = '33333333-3333-4333-8333-333333333333';

describe('StreamHandler — turn attribution (Story 47.1)', () => {
  let handler: StreamHandler;

  beforeEach(() => {
    handler = new StreamHandler();
    vi.clearAllMocks();
  });

  it('breaks the loop: three consecutive turns each stream their OWN generation with a stale result in front', async () => {
    // The leftovers of an abandoned turn sit at the head of the shared stream:
    // its answer AND its unconsumed result. `promptCarrierProven: true` is how
    // production reaches this state — a backlog can only exist on an engine that
    // has already run a turn, and that turn is what proves the carrier.
    const stream = sharedStream([
      assistantText('STALE ANSWER FROM THE PREVIOUS TURN'),
      successResult('stale-result', U0),

      lifecycle('queued', U1), lifecycle('started', U1),
      assistantText('ANSWER 1'), successResult('result-1', U1),

      lifecycle('completed', U1), lifecycle('queued', U2), lifecycle('started', U2),
      assistantText('ANSWER 2'), successResult('result-2', U2),

      lifecycle('completed', U2), lifecycle('queued', U3), lifecycle('started', U3),
      assistantText('ANSWER 3'), successResult('result-3', U3),
    ]);
    const stop = countingStopSource(3);

    const seen: Array<{ texts: string[]; completes: string[] }> = [];
    // One handler instance across all three turns — stricter than production
    // (which builds one per turn) and therefore also a guard on reset() leaking
    // a previous turn's anchor into the next one.
    for (const uuid of [U1, U2, U3]) {
      const rec = recordingCallbacks();
      await handler.processStream(stream.turn(), rec.callbacks, {
        stopSource: stop.source,
        turnPromptUuid: uuid,
        promptCarrierProven: true,
      });
      seen.push({ texts: rec.texts, completes: rec.completes });
    }

    // (i) each turn shows its own answer, and the previous turn's text never
    //     leaks onto a later turn's screen
    expect(seen[0].texts.join('')).toBe('ANSWER 1');
    expect(seen[1].texts.join('')).toBe('ANSWER 2');
    expect(seen[2].texts.join('')).toBe('ANSWER 3');
    expect(seen.flatMap((s) => s.texts).join('')).not.toContain('STALE');

    // (ii) the stale result never completed a turn — each turn ends on its own
    expect(seen.map((s) => s.completes)).toEqual([['result-1'], ['result-2'], ['result-3']]);

    // (iii)+(iv) exactly one Stop-snapshot read per turn (see countingStopSource):
    //     the stale result did not consume one, so no turn fell into the crash
    //     fallback that produces the "+0.26s turn ended" signature.
    expect(stop.reads).toBe(3);
    expect(stream.consumed).toBe(16);
  });

  it('does not anchor on a previous turn whose wording was IDENTICAL', async () => {
    // The sharpest version of the regression: the leftovers include the previous
    // turn's OWN `started` event and the very same answer text. Only the value
    // differs. A content-matching (or "first started event wins") anchor passes
    // the stale result straight through and reproduces the symptom.
    const stream = sharedStream([
      lifecycle('started', U0),
      assistantText('SAME QUESTION, PREVIOUS ANSWER'),
      successResult('stale-result', U0),
      lifecycle('queued', U1), lifecycle('started', U1),
      assistantText('SAME QUESTION, PREVIOUS ANSWER'),
      successResult('result-1', U1),
    ]);
    const stop = countingStopSource(1);
    const rec = recordingCallbacks();

    await handler.processStream(stream.turn(), rec.callbacks, {
      stopSource: stop.source,
      turnPromptUuid: U1,
      promptCarrierProven: true,
    });

    // The stale `started` carries someone else's value → no anchor, so the stale
    // answer and its result are both dropped; only this turn's copy is shown.
    expect(rec.completes).toEqual(['result-1']);
    expect(rec.texts.join('')).toBe('SAME QUESTION, PREVIOUS ANSWER');
    expect(rec.texts).toHaveLength(1);
    expect(stop.reads).toBe(1);
  });

  it('boot orphan: the notification resolves the tracker, its fake result does not end the turn', async () => {
    // Exactly the order measured 3/3 in §29(d), including the detail that decides
    // the design: the fake result lands BETWEEN `queued` and `started`.
    const stream = sharedStream([
      systemNotification('toolu_orphan'),
      lifecycle('queued', U1),
      systemInit(),
      successResult('fake-boot-result'), // no user_message_uuid, num_turns 0
      lifecycle('started', U1),
      assistantText('REAL ANSWER'),
      successResult('result-1', U1),
    ]);
    const stop = countingStopSource(1);
    const rec = recordingCallbacks();

    await handler.processStream(stream.turn(), rec.callbacks, {
      stopSource: stop.source,
      turnPromptUuid: U1,
      // Fresh engine: NOT proven yet. Arming happens on this turn's own `queued`,
      // which the probe showed always precedes the fake result.
      promptCarrierProven: false,
    });

    expect(rec.notifications).toEqual(['toolu_orphan']); // tracker signal survived
    expect(rec.sessionInits).toEqual([SESSION]); // session fact survived
    expect(rec.completes).toEqual(['result-1']); // the fake result did not end it
    expect(rec.texts.join('')).toBe('REAL ANSWER');
    expect(stop.reads).toBe(1);
  });

  it('lets an INJECTED task notification through even before the anchor', async () => {
    const stream = sharedStream([
      lifecycle('queued', U1),
      injectedNotification('toolu_queued'),
      lifecycle('started', U1),
      successResult('result-1', U1),
    ]);
    const rec = recordingCallbacks();

    await handler.processStream(stream.turn(), rec.callbacks, {
      stopSource: countingStopSource(1).source,
      turnPromptUuid: U1,
      promptCarrierProven: true,
    });

    expect(rec.notifications).toEqual(['toolu_queued']);
    expect(rec.completes).toEqual(['result-1']);
  });

  it('…including one with an UNKNOWN status — the exemption 47.1 meant to grant (Story 47.4)', async () => {
    // 47.1 declared notifications exempt from pre-anchor discard because
    // swallowing one manufactures the very ghost it was removing. The exemption
    // never actually covered `killed`: the predicate shares the notification
    // parser, and the parser rejected unknown statuses — so in the boot-injection
    // window (exactly where these arrive) a killed notification vanished whole.
    const stream = sharedStream([
      lifecycle('queued', U1),
      injectedNotification('toolu_killed', 'killed'),
      lifecycle('started', U1),
      successResult('result-1', U1),
    ]);
    const rec = recordingCallbacks();

    await handler.processStream(stream.turn(), rec.callbacks, {
      stopSource: countingStopSource(1).source,
      turnPromptUuid: U1,
      promptCarrierProven: true,
    });

    expect(rec.notifications).toEqual(['toolu_killed']);
    expect(rec.completes).toEqual(['result-1']);
  });

  it('demotes instead of hanging when the anchor never arrives', async () => {
    // The safety net (design decision 5): past the cap, attribution is abandoned
    // for this turn and the next result ends it — worst case equals the old
    // behavior, never a turn that waits forever.
    const stale = Array.from({ length: MAX_STALE_RESULTS_BEFORE_ANCHOR + 1 }, (_, i) =>
      successResult(`stale-${i}`, U0),
    );
    const stream = sharedStream([lifecycle('queued', U1), ...stale]);
    const rec = recordingCallbacks();

    await handler.processStream(stream.turn(), rec.callbacks, {
      stopSource: countingStopSource(1).source,
      turnPromptUuid: U1,
      promptCarrierProven: true,
    });

    expect(rec.completes).toEqual([`stale-${MAX_STALE_RESULTS_BEFORE_ANCHOR}`]);
  });

  it('passes a pre-anchor ERROR result through — the fail-safe direction is "end the turn"', async () => {
    const stream = sharedStream([lifecycle('queued', U1), errorResult('err-1')]);
    const rec = recordingCallbacks();

    const response = await handler.processStream(stream.turn(), rec.callbacks, {
      stopSource: countingStopSource(1).source,
      turnPromptUuid: U1,
      promptCarrierProven: true,
    });

    expect(response.isError).toBe(true);
    expect(rec.completes).toEqual(['err-1']);
  });

  it('AC6 — a plain single-shot turn is unchanged, session facts included', async () => {
    // No leftovers, so nothing is droppable; the session init that structurally
    // precedes the anchor must still reach the client, or the first turn of every
    // session loses its session id.
    const stream = sharedStream([
      systemInit(),
      lifecycle('queued', U1),
      lifecycle('started', U1),
      assistantText('HELLO'),
      successResult('result-1', U1),
    ]);
    const rec = recordingCallbacks();

    await handler.processStream(stream.turn(), rec.callbacks, {
      stopSource: countingStopSource(1).source,
      turnPromptUuid: U1,
    });

    expect(rec.sessionInits).toEqual([SESSION]);
    expect(rec.texts.join('')).toBe('HELLO');
    expect(rec.completes).toEqual(['result-1']);
    expect(handler.promptCarrierSeen).toBe(true);
  });

  it('armed engine, carrier-less TURN: its own result still ends the turn', async () => {
    // The gap the fail-open case below does NOT cover. There the gate is off for
    // an unrelated reason (never armed); here the engine IS armed — an earlier
    // turn proved the carrier, so the gate is live from the first item — and yet
    // THIS turn emits no `command_lifecycle`. Arming is engine-scoped and sticky
    // while carrier emission is a per-turn fact, so an anchor that can never
    // arrive would strand the turn on its own answer AND its own result. The cap
    // cannot demote it either: it counts results and such a turn produces exactly
    // one. The planted id riding the result (§29 (a-3)(viii)) is what rescues it.
    const stream = sharedStream([
      systemInit(),
      assistantText('MY ANSWER'),
      successResult('result-1', U1),
    ]);
    const stop = countingStopSource(1);
    const rec = recordingCallbacks();

    const response = await handler.processStream(stream.turn(), rec.callbacks, {
      stopSource: stop.source,
      turnPromptUuid: U1,
      promptCarrierProven: true,
    });

    // The turn ends on ITS OWN result, through the normal verdict path.
    expect(rec.completes).toEqual(['result-1']);
    expect(response.done).toBe(true);
    expect(stop.reads).toBe(1);
    // Deltas that preceded that proof were still gated — nothing could tell them
    // from a previous turn's leftovers until the result landed. That is a
    // DISPLAY-layer loss only (design decision 6): they are in the session JSONL
    // and the end-of-turn reload broadcast restores them. What must never happen
    // is a turn that ends on someone else's result — or does not end at all.
    expect(handler.promptCarrierSeen).toBe(false); // result ≠ carrier proof
    // A dropped item is still liveness evidence, or the inactivity watchdog would
    // abort a turn the engine is actively streaming.
    expect(rec.activity).toContain('assistant');
  });

  it('fails open on an engine that never emits the carrier — nothing is withheld', async () => {
    // An engine that does not speak this protocol must behave exactly as before:
    // no anchor can ever arrive, so gating would strand the turn.
    const stream = sharedStream([
      systemInit(),
      assistantText('HELLO'),
      successResult('result-1'),
    ]);
    const rec = recordingCallbacks();

    await handler.processStream(stream.turn(), rec.callbacks, {
      stopSource: countingStopSource(1).source,
      turnPromptUuid: U1,
    });

    expect(rec.texts.join('')).toBe('HELLO');
    expect(rec.completes).toEqual(['result-1']);
    expect(handler.promptCarrierSeen).toBe(false);
  });

  it('is off entirely when no id was planted', async () => {
    const stream = sharedStream([
      assistantText('STALE'),
      successResult('stale-result', U0),
    ]);
    const rec = recordingCallbacks();

    await handler.processStream(stream.turn(), rec.callbacks, {
      stopSource: countingStopSource(1).source,
      promptCarrierProven: true,
    });

    expect(rec.texts.join('')).toBe('STALE');
    expect(rec.completes).toEqual(['stale-result']);
  });
});
