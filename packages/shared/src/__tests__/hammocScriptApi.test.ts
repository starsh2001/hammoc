import { describe, expect, it } from 'vitest';
import {
  HAMMOC_SCRIPT_API_MEMBERS,
  HAMMOC_SCRIPT_GLOBALS,
  HAMMOC_SCRIPT_HANDLE_MEMBERS,
} from '../constants/hammocScriptApi.js';

const names = (list: readonly { name: string }[]) => list.map((entry) => entry.name);

describe('HammocScript API definition (Story 54.5)', () => {
  it('has no duplicate names within each list', () => {
    for (const list of [HAMMOC_SCRIPT_API_MEMBERS, HAMMOC_SCRIPT_HANDLE_MEMBERS, HAMMOC_SCRIPT_GLOBALS]) {
      expect(new Set(names(list)).size).toBe(list.length);
    }
  });

  it('api members and handle members do not collide with isolate globals', () => {
    const globals = new Set(names(HAMMOC_SCRIPT_GLOBALS));
    expect(globals.has('api')).toBe(false);
    expect(names(HAMMOC_SCRIPT_API_MEMBERS).filter((name) => globals.has(name))).toEqual([]);
    expect(names(HAMMOC_SCRIPT_HANDLE_MEMBERS).filter((name) => globals.has(name))).toEqual([]);
  });

  it('every function member carries a signature naming it', () => {
    for (const member of [...HAMMOC_SCRIPT_API_MEMBERS, ...HAMMOC_SCRIPT_HANDLE_MEMBERS]) {
      expect(member.signature.startsWith(member.name)).toBe(true);
      if (member.kind === 'function') expect(member.signature).toMatch(/\(.*\)/);
    }
  });

  it('marks exactly the code-generation entry points unavailable', () => {
    expect(HAMMOC_SCRIPT_GLOBALS.filter((g) => g.unavailable !== undefined).map((g) => g.name).sort()).toEqual([
      'Function',
      'eval',
    ]);
  });
});
