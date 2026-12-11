/**
 * Run levels a person picked on a runner launch tool's approval card (hammoc_runner_spawn,
 * and since Story 60.3 hammoc_session_start — a new conversation is a one-step run).
 *
 * A conversation whose own permission is not a run level (Ask, Edit automatically, a Codex
 * policy that asks) cannot hand one to a run it launches: the approval card of that launch
 * offers Auto or Bypass instead of a plain allow (mcpToolPolicy.needsRunLevelChoice). The
 * pick is stored here, keyed by the conversation, and the launch tool takes it when the
 * approved call arrives — so a level is never something the model can name for itself.
 * A launch that reaches the tool without a pick (an "always allow" rule skipped the card)
 * is refused.
 *
 * Picks are queued per conversation because one turn may approve several launches in
 * parallel. RU-05.1 v2 #1: a pick is bound to the call it was approved for when that call
 * ARRIVES at the Hammoc MCP endpoint (claimRunLevelGrant — before the MCP SDK validates it),
 * and the launch tool takes only the pick claimed by its own call. A call that the SDK ends
 * before any handler runs (disabled tool, input that fails the schema) has claimed its pick
 * all the same, so that pick dies with it instead of serving the conversation's next launch.
 * A pick nobody claimed or took expires.
 *
 * SR-B v2 #23: a pick is also bound to the call it was approved FOR — the launch tool and its
 * exact input (runLevelGrantCall) — and an arriving call claims only a pick approved for the
 * same call. Before, the conversation's oldest pick went to whichever launch arrived first: a
 * call that never arrived (its request failed, the turn was stopped right after the approval)
 * left its pick for the conversation's next launch — one an "always allow" rule let through
 * with no card — which then ran at a level nobody picked for it.
 */
import type { RunnerRunLevel } from '@hammoc/shared';
import { stableJson } from './mcpToolPolicy.js';

const GRANT_TTL_MS = 10 * 60_000;

/** Approved on a card, the call not yet arrived — per conversation, oldest first. `call`: the
 * runLevelGrantCall it was approved for (absent = any launch call — callers without one). */
const grants = new Map<string, Array<{ level: RunnerRunLevel; at: number; call?: string }>>();
/** Claimed by an arrived call, keyed by runLevelCallKey. */
const claims = new Map<string, { sessionId: string; level: RunnerRunLevel; at: number }>();

/**
 * One launch call's identity as both sides of the approval see it: the full tool name (the
 * approval's `mcp__hammoc__…`) and its input, keys sorted — the approval card's input and the
 * call's arguments at the MCP endpoint are the same object.
 */
export function runLevelGrantCall(toolName: string, input: unknown): string {
  return `${toolName}\0${stableJson(input ?? {})}`;
}

export function grantRunLevel(sessionId: string, level: RunnerRunLevel, now: number = Date.now(), call?: string): void {
  const queue = (grants.get(sessionId) ?? []).filter((g) => now - g.at < GRANT_TTL_MS);
  queue.push({ level, at: now, ...(call !== undefined ? { call } : {}) });
  grants.set(sessionId, queue);
}

/** The oldest live pick — of those approved for `call` when it is given. */
function takeOldest(sessionId: string, now: number, call?: string): RunnerRunLevel | undefined {
  const queue = (grants.get(sessionId) ?? []).filter((g) => now - g.at < GRANT_TTL_MS);
  const index = call === undefined ? (queue.length > 0 ? 0 : -1) : queue.findIndex((g) => g.call === undefined || g.call === call);
  const next = index >= 0 ? queue.splice(index, 1)[0] : undefined;
  if (queue.length > 0) grants.set(sessionId, queue);
  else grants.delete(sessionId);
  return next?.level;
}

/**
 * One MCP tool call's identity: its MCP session plus its JSON-RPC request id — what the
 * endpoint reads off the request body and the tool handler reads off its `extra`.
 */
export function runLevelCallKey(
  mcpSessionId: string | undefined,
  requestId: string | number | undefined,
): string | undefined {
  if (!mcpSessionId || requestId === undefined || requestId === null) return undefined;
  return `${mcpSessionId}\0${typeof requestId}:${String(requestId)}`;
}

/** runLevelCallKey of a tool handler's `extra` (the MCP SDK's sessionId + requestId). */
export function runLevelCallKeyOf(extra: unknown): string | undefined {
  if (!extra || typeof extra !== 'object') return undefined;
  const { sessionId, requestId } = extra as { sessionId?: unknown; requestId?: unknown };
  return runLevelCallKey(
    typeof sessionId === 'string' ? sessionId : undefined,
    typeof requestId === 'string' || typeof requestId === 'number' ? requestId : undefined,
  );
}

/** The arrived launch call `callKey` claims the conversation's oldest live pick (if any) approved
 * for the same call (`call` — runLevelGrantCall of its tool and arguments). */
export function claimRunLevelGrant(sessionId: string, callKey: string, now: number = Date.now(), call?: string): void {
  for (const [key, c] of claims) if (now - c.at >= GRANT_TTL_MS) claims.delete(key);
  const level = takeOldest(sessionId, now, call);
  if (level) claims.set(callKey, { sessionId, level, at: now });
}

/**
 * The pick for this launch, consumed — or undefined. With the call's identity, only the pick
 * that call claimed on arrival; without one (a caller outside an MCP request), the oldest
 * live pick.
 */
export function takeRunLevelGrant(sessionId: string, callKey?: string, now: number = Date.now()): RunnerRunLevel | undefined {
  if (callKey === undefined) return takeOldest(sessionId, now);
  const claim = claims.get(callKey);
  claims.delete(callKey);
  return claim && claim.sessionId === sessionId && now - claim.at < GRANT_TTL_MS ? claim.level : undefined;
}

/** Test helper. */
export function resetRunLevelGrants(): void {
  grants.clear();
  claims.clear();
}
