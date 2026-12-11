/**
 * Debug toggle resolution (Story BS-6, RU-13.1 v2 #43): preference first, env default when unset.
 */
import { describe, it, expect } from 'vitest';
import { resolveDebugToggles, type DebugDefaults } from '../debugDefaults.js';

const OFF: DebugDefaults = { cliTrace: false, ptyDump: false, toolTrace: false, testEndpoints: false, serverLogLevel: 'INFO' };
const ON: DebugDefaults = { cliTrace: true, ptyDump: true, toolTrace: true, testEndpoints: true, serverLogLevel: 'DEBUG' };

describe('resolveDebugToggles', () => {
  it('unset preferences take the env defaults', () => {
    expect(resolveDebugToggles({}, ON)).toEqual({ cliTrace: true, ptyDump: true, toolTrace: true, testEndpoints: true });
    expect(resolveDebugToggles({}, OFF)).toEqual({ cliTrace: false, ptyDump: false, toolTrace: false, testEndpoints: false });
  });

  it('a stored OFF overrides an env ON', () => {
    expect(resolveDebugToggles(
      { debugCliTrace: false, debugPtyDump: false, debugToolTrace: false, debugTestEndpoints: false }, ON,
    )).toEqual({ cliTrace: false, ptyDump: false, toolTrace: false, testEndpoints: false });
  });

  it('tool trace rides along with the resolved PTY dump only while its own preference is unset', () => {
    expect(resolveDebugToggles({ debugPtyDump: true }, OFF).toolTrace).toBe(true);
    expect(resolveDebugToggles({ debugPtyDump: true, debugToolTrace: false }, OFF).toolTrace).toBe(false);
    expect(resolveDebugToggles({ debugPtyDump: false }, { ...OFF, ptyDump: true }).toolTrace).toBe(false);
  });
});
