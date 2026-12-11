/**
 * Story 54.5 Task 2.2 — the whitelist lint as a pure function: allowed
 * globals, `api` and document-declared names pass; host names are flagged;
 * eval / Function carry their defined error; api typos are caught; the
 * @hammoc-params header and syntax errors are harmless.
 */

import { describe, it, expect } from 'vitest';
import { lintHammocScript } from '../lint';

const kinds = (source: string) => lintHammocScript(source).map((issue) => `${issue.kind}:${issue.name}`);

describe('lintHammocScript', () => {
  it('passes allowed globals, api, and names declared anywhere in the document', () => {
    expect(
      kinds(`/* @hammoc-params {"topic":{"type":"string"}} */
const s = await api.session();
const { topic, extra: renamed = 1, ...rest } = api.args ?? {};
const [first, , third] = [1, 2, 3];
function helper(a, { b }, c = 2, ...more) { return a + b + c + more.length + arguments.length; }
class Box { get() { return this; } }
try { JSON.parse('x'); } catch (err) { api.log(String(err)); }
const out = await api.parallel([() => s.prompt(topic), async () => Math.max(first, third)]);
setTimeout(() => {}, 0); crypto.randomUUID(); performance.now();
const o = { process: 1, key: renamed, rest, Box };
o.process;
return \`\${out} \${helper(1, { b: 2 })}\`;`),
    ).toEqual([]);
  });

  it('flags host names outside the isolate', () => {
    expect(kinds(`process.env.X; require('fs'); await fetch('x'); console.log(1);`)).toEqual([
      'unknownGlobal:process',
      'unknownGlobal:require',
      'unknownGlobal:fetch',
      'unknownGlobal:console',
    ]);
  });

  it('checks references inside template interpolations', () => {
    expect(kinds('return `${fetch}`;')).toEqual(['unknownGlobal:fetch']);
  });

  it('marks eval and Function with their defined error', () => {
    const issues = lintHammocScript(`eval('1'); new Function('return 1');`);
    expect(issues.map((i) => [i.kind, i.name, i.reason])).toEqual([
      ['unavailable', 'eval', 'SCRIPT_RUNNER_CODE_GENERATION_UNAVAILABLE'],
      ['unavailable', 'Function', 'SCRIPT_RUNNER_CODE_GENERATION_UNAVAILABLE'],
    ]);
  });

  it('catches an api member the definition does not list, with its range', () => {
    const source = `const s = await api.promt('x'); api?.sesion();`;
    const issues = lintHammocScript(source);
    expect(issues.map((i) => `${i.kind}:${i.name}`)).toEqual(['unknownApiMember:promt', 'unknownApiMember:sesion']);
    expect(source.slice(issues[0].from, issues[0].to)).toBe('promt');
  });

  it('does not crash on a document with syntax errors', () => {
    expect(() => lintHammocScript('const = ; api.( }}} process')).not.toThrow();
    expect(kinds('const = ; process')).toContain('unknownGlobal:process');
  });

  it('accepts a top-level return and await (the script body is an async function)', () => {
    expect(kinds('const s = await api.session();\nreturn await s.prompt("x");')).toEqual([]);
  });
});

describe('RU-15 #11 — destructuring with a default value', () => {
  it('collects `{ a = 1 }` as a declaration — no unknownGlobal on later uses', () => {
    expect(kinds(`const { count = 3, tag = 'x' } = api.args ?? {};\nfor (let i = 0; i < count; i++) api.log(tag);\nreturn count;`)).toEqual([]);
  });

  it('`{ a: b = 1 }` binds the rename, not the property name', () => {
    expect(kinds(`const { a: b = 1 } = api.args ?? {};\nreturn b;`)).toEqual([]);
    // the property name `a` is NOT a binding — a bare `a` reference stays unknown
    expect(kinds(`const { a: b = 1 } = api.args ?? {};\nreturn a;`)).toEqual(['unknownGlobal:a']);
  });
});
