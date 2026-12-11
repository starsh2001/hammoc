/**
 * Story 41.2 (Task 3.4) — per-engine capability declaration (Epic 41 AC2).
 *
 * Pins both Claude engines' truthful capability vectors. The CLI engine's three
 * `false` values mirror its absent optional members (`interrupt?`/`setModel?`/
 * `setResident?`+`isLive?`); the cross-checks below assert that declaration and
 * feature-detection surface cannot silently drift apart.
 */

import { describe, it, expect } from 'vitest';
import type { EngineCapabilities } from '@hammoc/shared';
import { createChatEngine } from '../chatEngineFactory.js';
// ISSUE-132: the CLI engine is constructed DIRECTLY here — the factory refuses the
// 'cli' leg while the mode is blocked (that refusal is pinned in
// chatEngineFactory.test.ts). The engine class itself is untouched, so its capability
// vector stays covered and the declaration/feature-detection cross-check below keeps
// guarding the code that a revival would restart from.
import { CliChatEngine } from '../cliChatEngine.js';

describe('EngineCapabilities declarations (Story 41.2)', () => {
  it('SDK engine (ChatService) declares full Claude-SDK support', () => {
    const engine = createChatEngine('claude', 'sdk', {});
    expect(engine.capabilities).toEqual<EngineCapabilities>({
      backgroundTasks: true,
      forkFidelity: 'full',
      rewindTail: true,
      interactiveApproval: true,
      turnInterrupt: true,
      runtimeModelSwitch: true,
      residency: true,
    });
  });

  it('CLI engine (CliChatEngine) declares the per-turn-PTY capability vector', () => {
    const engine = new CliChatEngine({});
    expect(engine.capabilities).toEqual<EngineCapabilities>({
      backgroundTasks: true,
      forkFidelity: 'full',
      rewindTail: true,
      interactiveApproval: true,
      turnInterrupt: false,
      runtimeModelSwitch: false,
      residency: false,
    });
  });

  it('Codex engine (CodexChatEngine) declares the measured 41.1 contract vector (Story 41.3)', () => {
    const engine = createChatEngine('codex', 'sdk', {});
    expect(engine.capabilities).toEqual<EngineCapabilities>({
      backgroundTasks: false, // measured ABSENT — turns strictly bounded (turn/completed + exit 0)
      forkFidelity: 'partial', // thread/fork exists but re-reads config-default model; whole-thread only
      rewindTail: false, // thread/rollback trims turns, does NOT revert disk files — no file checkpoint
      interactiveApproval: true, // app-server ServerRequest approval channel — live-observed round-trip
      turnInterrupt: false, // per-turn lifecycle: no persistent session survives an interrupt
      runtimeModelSwitch: false, // model rides the next turn's options (turn/start.model)
      residency: false, // per-turn process; never registered in the residency registry
    });
  });

  it('declarations agree with the optional-member feature-detection surface', () => {
    const sdk = createChatEngine('claude', 'sdk', {});
    const cli = new CliChatEngine({});
    const codex = createChatEngine('codex', 'sdk', {});
    // SDK: declared true ⇔ optional member present.
    expect(typeof sdk.interrupt).toBe('function');
    expect(typeof sdk.setModel).toBe('function');
    expect(typeof sdk.setResident).toBe('function');
    expect(typeof sdk.isLive).toBe('function');
    // CLI: declared false ⇔ optional member absent (callers keep feature-detecting).
    expect(cli.interrupt).toBeUndefined();
    expect(cli.setModel).toBeUndefined();
    expect(cli.setResident).toBeUndefined();
    expect(cli.isLive).toBeUndefined();
    // Codex: declared false ⇔ optional member absent (turnInterrupt/runtimeModelSwitch/residency).
    expect(codex.interrupt).toBeUndefined();
    expect(codex.setModel).toBeUndefined();
    expect(codex.setResident).toBeUndefined();
    expect(codex.isLive).toBeUndefined();
    expect(codex.lastTurnTrackerHoldExpired).toBeUndefined();
    // All engines implement the universal rewind surface (Codex: canRewind:false result).
    expect(typeof sdk.rewindFiles).toBe('function');
    expect(typeof cli.rewindFiles).toBe('function');
    expect(typeof codex.rewindFiles).toBe('function');
  });

  it('Codex rewindFiles reports canRewind:false with a clear reason (no file-checkpoint mechanism)', async () => {
    const codex = createChatEngine('codex', 'sdk', {});
    const result = await codex.rewindFiles({ sessionId: 't-1', messageUuid: 'u-1' });
    expect(result.canRewind).toBe(false);
    expect(result.error).toMatch(/file/i);
  });

  it('Story 41.5: the websocket guard matrix is tied to the declared fork/rewind vector', () => {
    // 능력 선언이 게이트를 이끈다 (Epic 41.2 AC2): the websocket codex branch
    // guard (HEAD fork ALLOWED; forkSession+resumeSessionAt past-point fork,
    // bare resumeSessionAt edit-as-branch, and rewindToMessageUuid rewind all
    // REJECTED — see websocket.test.ts "Story 41.5" matrix) and the ChatPage
    // last-message-only fork affordance implement EXACTLY this envelope:
    // - forkFidelity 'partial' = HEAD-only fork (thread/fork continues the whole
    //   thread; past-point fork is rollout file surgery, not first-class)
    // - rewindTail false = Hammoc rewind (FILE restore) unsupported
    // If a future story flips either value, this test fails on purpose: revisit
    // the guard split and the fork affordance gating before changing it here.
    const codex = createChatEngine('codex', 'sdk', {});
    expect(codex.capabilities.forkFidelity).toBe('partial');
    expect(codex.capabilities.rewindTail).toBe(false);
  });
});
