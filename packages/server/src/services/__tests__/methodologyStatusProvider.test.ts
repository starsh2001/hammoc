/**
 * Methodology Status Provider registry + dispatch tests
 * [Source: Story 43.2 - Task 6.1]
 *
 * Registry isolation (required): the provider registry is a module-level mutable
 * singleton Map, so registrations accumulate. This file intentionally does NOT
 * import bmadStatusService — importing it would run the real 'bmad' self-
 * registration and pollute the registry. Only fake providers are registered here,
 * so the registry is fully under this file's control. Vitest isolates modules per
 * file, so no cross-file leakage; control scope is this file only. The
 * "unregistered" assertion uses a value no test here ever registers ('grovespec').
 */

import { describe, it, expect } from 'vitest';
import type { Methodology } from '@hammoc/shared';
import {
  registerMethodologyStatusProvider,
  getMethodologyStatusProvider,
  buildMethodologyStatus,
  type MethodologyStatusProvider,
} from '../methodologyStatusProvider.js';

function makeFakeProvider(
  methodology: Methodology,
  status: unknown,
): MethodologyStatusProvider {
  return {
    methodology,
    getStatus: async () => status,
  };
}

describe('methodologyStatusProvider registry', () => {
  it('registers and retrieves a provider by methodology (round-trip)', () => {
    const fake = makeFakeProvider('bmad', { ok: true });
    registerMethodologyStatusProvider(fake);
    expect(getMethodologyStatusProvider('bmad')).toBe(fake);
  });

  it('re-registering a methodology overwrites (idempotent, last wins)', () => {
    const first = makeFakeProvider('bmad', { v: 1 });
    const second = makeFakeProvider('bmad', { v: 2 });
    registerMethodologyStatusProvider(first);
    registerMethodologyStatusProvider(second);
    expect(getMethodologyStatusProvider('bmad')).toBe(second);
  });

  it('returns undefined for a methodology no provider registered', () => {
    expect(getMethodologyStatusProvider('grovespec')).toBeUndefined();
  });
});

describe('buildMethodologyStatus dispatch', () => {
  it('delegates to the registered provider and wraps its payload in the envelope', async () => {
    const payload = { config: {}, epics: [] };
    registerMethodologyStatusProvider(makeFakeProvider('bmad', payload));

    const envelope = await buildMethodologyStatus('/root', 'bmad');

    expect(envelope).toEqual({ methodology: 'bmad', status: payload });
  });

  it('passes projectRoot through to the provider', async () => {
    let seenRoot = '';
    registerMethodologyStatusProvider({
      methodology: 'bmad',
      getStatus: async (root: string) => {
        seenRoot = root;
        return { root };
      },
    });

    await buildMethodologyStatus('/some/path', 'bmad');

    expect(seenRoot).toBe('/some/path');
  });

  it('returns { methodology: "none", status: null } for none', async () => {
    const envelope = await buildMethodologyStatus('/root', 'none');
    expect(envelope).toEqual({ methodology: 'none', status: null });
  });

  it('returns status:null for an unregistered methodology', async () => {
    // 'grovespec' is never registered by any test in this file.
    const envelope = await buildMethodologyStatus('/root', 'grovespec');
    expect(envelope).toEqual({ methodology: 'grovespec', status: null });
  });
});
