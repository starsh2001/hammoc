/**
 * First-run setup code tests.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }),
}));

import { ensureSetupCode, consumeSetupCode, finishSetup, normalizeSetupCode, resetSetupCodeForTests } from '../setupCodeService.js';

describe('setupCodeService', () => {
  const ORIG = process.env.HAMMOC_SETUP_CODE;

  afterEach(() => {
    resetSetupCodeForTests();
    if (ORIG === undefined) delete process.env.HAMMOC_SETUP_CODE;
    else process.env.HAMMOC_SETUP_CODE = ORIG;
  });

  it('makes an 8-character grouped code without look-alike characters', () => {
    delete process.env.HAMMOC_SETUP_CODE;
    const { code, pinned } = ensureSetupCode({ quiet: true });
    expect(pinned).toBe(false);
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  });

  it('keeps the same code until it is used', () => {
    delete process.env.HAMMOC_SETUP_CODE;
    const first = ensureSetupCode({ quiet: true }).code;
    expect(ensureSetupCode({ quiet: true }).code).toBe(first);
  });

  it('accepts the code typed loosely, once', () => {
    delete process.env.HAMMOC_SETUP_CODE;
    const { code } = ensureSetupCode({ quiet: true });
    const typed = ` ${code.toLowerCase().replace('-', ' ')} `;
    expect(consumeSetupCode(typed)).toBe(true);
    expect(consumeSetupCode(code)).toBe(false);
  });

  it('rejects a wrong, empty or non-string code', () => {
    delete process.env.HAMMOC_SETUP_CODE;
    ensureSetupCode({ quiet: true });
    expect(consumeSetupCode('AAAA-AAAA')).toBe(false);
    expect(consumeSetupCode('')).toBe(false);
    expect(consumeSetupCode(undefined)).toBe(false);
    expect(consumeSetupCode(12345678)).toBe(false);
  });

  it('refuses everything while no code exists', () => {
    expect(consumeSetupCode('ABCD-EFGH')).toBe(false);
  });

  it('uses HAMMOC_SETUP_CODE when set', () => {
    process.env.HAMMOC_SETUP_CODE = 'my-container-code';
    const { code, pinned } = ensureSetupCode({ quiet: true });
    expect(pinned).toBe(true);
    expect(code).toBe('my-container-code');
    expect(consumeSetupCode('MY CONTAINER CODE')).toBe(true);
  });

  it('does not let a status re-arm bring a pinned code back while a setup is running (RU-06.1 v2 #12)', () => {
    process.env.HAMMOC_SETUP_CODE = 'PINNED-CODE';
    ensureSetupCode({ quiet: true });
    expect(consumeSetupCode('PINNED-CODE')).toBe(true);

    // GET /api/auth/status lands while the first setup is still hashing.
    ensureSetupCode({ quiet: true });

    expect(consumeSetupCode('PINNED-CODE')).toBe(false);
  });

  it('spends the code once the setup saved, and releases it when the save failed', () => {
    delete process.env.HAMMOC_SETUP_CODE;
    const { code } = ensureSetupCode({ quiet: true });

    expect(consumeSetupCode(code)).toBe(true);
    finishSetup(false);
    expect(consumeSetupCode(code)).toBe(true); // retry with the same code
    finishSetup(true);
    expect(consumeSetupCode(code)).toBe(false);
  });

  it('normalizes case and separators', () => {
    expect(normalizeSetupCode('ab-cd ef_gh')).toBe('ABCDEFGH');
  });
});
