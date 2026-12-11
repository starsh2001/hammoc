/**
 * Story 54.5 Task 2.3 — the completion source as a pure function over an
 * EditorState: `api.` members with signatures, session-handle members after
 * an `= await api.session(` identifier, nothing for an unrelated object.
 */

import { describe, it, expect } from 'vitest';
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorState } from '@codemirror/state';
import { javascript } from '@codemirror/lang-javascript';
import { HAMMOC_SCRIPT_API_MEMBERS, HAMMOC_SCRIPT_HANDLE_MEMBERS } from '@hammoc/shared';
import { completeHammocScript, sessionHandleNames } from '../completion';

function complete(doc: string, explicit = false) {
  const state = EditorState.create({ doc, extensions: [javascript()] });
  return completeHammocScript(new CompletionContext(state, doc.length, explicit), (name, handle) => `${handle ? 'h' : 'a'}:${name}`);
}

describe('completeHammocScript', () => {
  it('after `api.` proposes every api member with its signature and description', () => {
    const result = complete('const x = api.');
    expect(result?.options.map((o) => o.label)).toEqual(HAMMOC_SCRIPT_API_MEMBERS.map((m) => m.name));
    const session = result!.options.find((o) => o.label === 'session')!;
    expect(session.detail).toBe(HAMMOC_SCRIPT_API_MEMBERS.find((m) => m.name === 'session')!.signature);
    expect(session.info).toBe('a:session');
    expect(result!.from).toBe('const x = api.'.length);
  });

  it('keeps the member prefix in range while typing', () => {
    const doc = 'api.ses';
    const result = complete(doc);
    expect(result?.from).toBe(4);
    expect(result?.options.some((o) => o.label === 'session')).toBe(true);
  });

  it('proposes handle members after an identifier initialized with await api.session(', () => {
    const result = complete('const s = await api.session();\nawait s.');
    expect(result?.options.map((o) => o.label)).toEqual(HAMMOC_SCRIPT_HANDLE_MEMBERS.map((m) => m.name));
    expect(result?.options[0].info).toBe('h:prompt');
  });

  it('proposes nothing after an unrelated identifier or a nested .api.', () => {
    expect(complete('const s = await api.session();\nconst t = {};\nt.')).toBeNull();
    expect(complete('foo.api.')).toBeNull();
  });

  it('proposes nothing inside strings and comments', () => {
    expect(complete("const x = 'api.")).toBeNull();
    expect(complete('// api.')).toBeNull();
  });

  it('offers `api` and the usable isolate globals while typing an identifier', () => {
    const labels = complete('const x = Ma')?.options.map((o) => o.label) ?? [];
    expect(labels[0]).toBe('api');
    expect(labels).toEqual(expect.arrayContaining(['Math', 'JSON', 'setTimeout', 'crypto']));
    expect(labels).not.toContain('eval');
    expect(labels).not.toContain('Function');
    expect(labels).not.toContain('process');
  });

  it('finds session handles by their initializer', () => {
    expect([...sessionHandleNames('const a = await api.session();\nlet b; b = await api.session({ name: "x" });\nconst c = api.session();')]).toEqual(['a', 'b']);
  });
});

describe('completeHammocScript — RU-15.2 v2 #7', () => {
  it('a `${…}` interpolation is code again: api and handle members complete inside it', () => {
    expect(complete('const prompt = `Story ${api.')?.options.map((o) => o.label)).toEqual(
      HAMMOC_SCRIPT_API_MEMBERS.map((m) => m.name),
    );
    expect(complete('const s = await api.session();\nconst p = `x ${s.')?.options.map((o) => o.label)).toEqual(
      HAMMOC_SCRIPT_HANDLE_MEMBERS.map((m) => m.name),
    );
  });

  it('the template text itself, and a string inside an interpolation, still propose nothing', () => {
    expect(complete('const p = `api.')).toBeNull();
    expect(complete('const p = `${x} api.')).toBeNull();
    expect(complete("const p = `${'api.")).toBeNull();
  });
});
