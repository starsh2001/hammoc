/**
 * Story 41.2 (Task 1.4) — provider-axis vocabulary lock.
 *
 * Pins the two-axis vocabulary: `provider` ('claude'|'codex') = birth-fixed
 * session identity, `engineMode` ('sdk'|'cli') = Claude-only transmission mode.
 * The default provider must stay 'claude' until Story 41.3 wires selection,
 * and both new types must be reachable through the @hammoc/shared barrel.
 */

import { describe, it, expect } from 'vitest';
import { DEFAULT_ENGINE_PROVIDER, DEFAULT_ENGINE_MODE } from '../../index.js';
import type { EngineProvider, EngineCapabilities, EngineMode } from '../../index.js';

describe('EngineProvider vocabulary (Story 41.2)', () => {
  it("defaults to 'claude'", () => {
    expect(DEFAULT_ENGINE_PROVIDER).toBe('claude');
  });

  it('is reachable through the shared barrel (type-level + value-level)', () => {
    // Type-level: assignment compiles for both members and rejects others.
    const claude: EngineProvider = 'claude';
    const codex: EngineProvider = 'codex';
    // @ts-expect-error — the transmission axis ('sdk'|'cli') is NOT a provider
    const wrongAxis: EngineProvider = 'sdk';
    expect(claude).toBe('claude');
    expect(codex).toBe('codex');
    expect(wrongAxis).toBe('sdk');
  });

  it('stays orthogonal to the transmission axis (EngineMode unchanged)', () => {
    // The existing axis is untouched by the provider introduction.
    const mode: EngineMode = DEFAULT_ENGINE_MODE;
    expect(mode).toBe('sdk');
    // @ts-expect-error — the provider axis ('claude'|'codex') is NOT a transmission mode
    const wrongAxis: EngineMode = 'claude';
    expect(wrongAxis).toBe('claude');
  });

  it('EngineCapabilities shape is expressible for both providers (type-level)', () => {
    const claudeSdk: EngineCapabilities = {
      backgroundTasks: true,
      forkFidelity: 'full',
      rewindTail: true,
      interactiveApproval: true,
      turnInterrupt: true,
      runtimeModelSwitch: true,
      residency: true,
    };
    const codexShape: EngineCapabilities = {
      backgroundTasks: false,
      forkFidelity: 'partial',
      rewindTail: false,
      interactiveApproval: true,
      turnInterrupt: true,
      runtimeModelSwitch: false,
      residency: false,
    };
    expect(claudeSdk.forkFidelity).toBe('full');
    expect(codexShape.backgroundTasks).toBe(false);
  });
});
