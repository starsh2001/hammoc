/**
 * isClaudeAvailable predicate tests (Story 44.4 Task 6.1)
 *
 * THE single-source Claude availability expression every gate derives from
 * (EngineSelector card, chat:send pre-block, provider seed, settings gates,
 * onboarding hub). Existence axis only: authenticated ∨ apiKeySet.
 */
import { describe, it, expect } from 'vitest';
import { isClaudeAvailable, sessionExpiryLevel, SESSION_EXPIRY_SOON_MS, SESSION_EXPIRY_IMMINENT_MS } from '../cli.js';

describe('isClaudeAvailable', () => {
  it('covers the full 2×2 existence matrix', () => {
    expect(isClaudeAvailable({ authenticated: false, apiKeySet: false })).toBe(false);
    expect(isClaudeAvailable({ authenticated: true, apiKeySet: false })).toBe(true);
    expect(isClaudeAvailable({ authenticated: false, apiKeySet: true })).toBe(true);
    expect(isClaudeAvailable({ authenticated: true, apiKeySet: true })).toBe(true);
  });

  it('is install-agnostic — cliInstalled never participates (44.1 pin carried forward)', () => {
    // Engine spawn is served by the bundled SDK binary; the standard CLI is a
    // diagnostics axis. A full CLIStatus with cliInstalled flipped both ways
    // yields the same availability verdict.
    const base = {
      authenticated: false,
      apiKeySet: true,
      setupCommands: { install: 'i', login: 'l', apiKey: 'k' },
    };
    expect(isClaudeAvailable({ ...base, cliInstalled: true })).toBe(true);
    expect(isClaudeAvailable({ ...base, cliInstalled: false })).toBe(true);

    const noCreds = { ...base, apiKeySet: false };
    expect(isClaudeAvailable({ ...noCreds, cliInstalled: true })).toBe(false);
    expect(isClaudeAvailable({ ...noCreds, cliInstalled: false })).toBe(false);
  });
});

describe('sessionExpiryLevel', () => {
  const now = 1_700_000_000_000;
  const hours = (n: number) => n * 60 * 60 * 1000;

  it('says nothing when the deadline is unknown — ignorance is not urgency', () => {
    expect(sessionExpiryLevel(undefined, now)).toBe('none');
    expect(sessionExpiryLevel(null, now)).toBe('none');
    // 0 is the "field absent" sentinel a credential can carry, not the epoch.
    expect(sessionExpiryLevel(0, now)).toBe('none');
  });

  it('escalates across the thresholds and reports a passed deadline as expired', () => {
    expect(sessionExpiryLevel(now + hours(24 * 30), now)).toBe('none');
    expect(sessionExpiryLevel(now + hours(48), now)).toBe('soon');
    expect(sessionExpiryLevel(now + hours(6), now)).toBe('imminent');
    expect(sessionExpiryLevel(now - hours(1), now)).toBe('expired');
  });

  it('treats each threshold as inclusive so a boundary never falls through to a calmer level', () => {
    expect(sessionExpiryLevel(now + SESSION_EXPIRY_SOON_MS, now)).toBe('soon');
    expect(sessionExpiryLevel(now + SESSION_EXPIRY_IMMINENT_MS, now)).toBe('imminent');
    expect(sessionExpiryLevel(now, now)).toBe('expired');
  });
});
