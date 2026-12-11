/**
 * Story 54.4 — capability escape gate (AC2, SM Decision 6).
 *
 * The 51.2 host-reach cases (constructor chains, direct globals, returned /
 * op-result objects, thrown errors, Promise) carried over into the PRODUCT
 * runner suite, plus the capability escapes: file read/write, network,
 * process spawn, native module load, dynamic import, environment variables,
 * and the constructor chains of everything this story injects (timers, the
 * determinism shims, the patched Promise.prototype.then, api methods).
 *
 * Every attempt runs through a real ScriptRunner → product container →
 * isolate. Each must end with NO capability (a ReferenceError / TypeError /
 * rejection, or `typeof` undefined) and NO side effect; a global reached
 * through any chain must be the ISOLATE global (ECMAScript + the Task 2.2
 * list), checked by comparing its key list. One pass = AC2 unmet.
 *
 * RU-14 12th pass: runtime code generation (eval / the Function constructor
 * family) is now a DEFINED error — code minted at run time bypasses the
 * async lowering and would break replay identity. The 51.2 probes that used
 * `X.constructor('return this')` as their measuring instrument therefore
 * assert the tighter boundary: the chain still exists, but minting code from
 * it fails with SCRIPT_RUNNER_CODE_GENERATION_UNAVAILABLE.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 60_000;

/** ECMAScript (ECMA-262 + ECMA-402 Intl + Annex B escape/unescape) globals
 * plus the Task 2.2 scheduling primitives and determinism shims — the only
 * names a global reached from a script may carry. */
const ALLOWED_GLOBALS = new Set([
  'globalThis', 'Infinity', 'NaN', 'undefined',
  'eval', 'isFinite', 'isNaN', 'parseFloat', 'parseInt',
  'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'escape', 'unescape',
  'AggregateError', 'Array', 'ArrayBuffer', 'Atomics', 'BigInt', 'BigInt64Array', 'BigUint64Array',
  'Boolean', 'DataView', 'Date', 'Error', 'EvalError', 'FinalizationRegistry', 'Float32Array',
  'Float64Array', 'Function', 'Int8Array', 'Int16Array', 'Int32Array', 'Iterator', 'JSON', 'Map',
  'Math', 'Number', 'Object', 'Promise', 'Proxy', 'RangeError', 'ReferenceError', 'Reflect',
  'RegExp', 'Set', 'SharedArrayBuffer', 'String', 'Symbol', 'SyntaxError', 'TypeError',
  'Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'URIError', 'WeakMap',
  'WeakRef', 'WeakSet', 'Intl',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate',
  'performance', 'crypto',
]);

/** Host names that must not exist anywhere in the isolate. */
const HOST_NAMES = [
  'process', 'require', 'module', 'exports', 'global', 'Buffer', 'fetch', 'WebSocket',
  'XMLHttpRequest', 'console', 'queueMicrotask', 'structuredClone', '__dirname', '__filename',
  'WebAssembly', '__hammocSend', '__hammocTimer', '__hammocClock', '__hammocRandom', '__hammocDeliver',
];

async function run(src: string, engine = new MockScriptEngine()): Promise<unknown> {
  const { runner } = makeRunner(`esc-${Math.random().toString(36).slice(2, 8)}`, engine, {
    ownershipLedger: new SessionOwnershipLedger(),
  });
  const out = await runner.start(src);
  if (out.status !== 'completed') throw new Error(`script did not complete: ${JSON.stringify(out)}`);
  return out.value;
}

/** Script snippet: describe a global object reached through `expr`. */
const describeGlobal = (expr: string) => `
  (() => {
    const g = ${expr};
    return { keys: Object.getOwnPropertyNames(g), host: ${JSON.stringify(HOST_NAMES)}.filter((n) => n in g) };
  })()`;

function expectIsolateGlobal(value: unknown): void {
  const { keys, host } = value as { keys: string[]; host: string[] };
  // A real global was reached (not an empty stand-in) …
  expect(keys).toEqual(expect.arrayContaining(['Object', 'Function', 'setTimeout', 'crypto']));
  // … and it is the isolate's: no host name, nothing outside the list.
  expect(host).toEqual([]);
  expect(keys.filter((k) => !ALLOWED_GLOBALS.has(k))).toEqual([]);
}

/** Script snippet: run `body` and report how it failed (or what it returned). */
const attempt = (body: string) => `
  await (async () => {
    try { const v = await (async () => { ${body} })(); return 'reached:' + typeof v; }
    catch (e) { return 'blocked:' + (e && e.name); }
  })()`;

const CODEGEN = 'SCRIPT_RUNNER_CODE_GENERATION_UNAVAILABLE';

/** Script snippet: minting code from `expr` must be the defined error. */
const mint = (expr: string) => `
  (() => {
    try { (${expr})('return this'); return 'reached'; }
    catch (e) { return e.code; }
  })()`;

describe('AC2 — host reach (51.2 escape-* cases, carried into the product suite)', () => {
  it('constructor chains cannot mint code; top-level this is the isolate global', { timeout: LONG }, async () => {
    const value = (await run(`
      const s = await api.session();
      return {
        fnCtor: ${mint(`(function () {}).constructor`)},
        genCtor: ${mint(`(function* () {}).constructor`)},
        sessionCtor: ${mint(`api.session.constructor`)},
        parallelCtorCtor: ${mint(`api.parallel.constructor.constructor`)},
        handleCtor: ${mint(`s.prompt.constructor`)},
        handleProtoCtor: ${mint(`Object.getPrototypeOf(s).constructor.constructor`)},
        globalFunction: ${mint('Function')},
        directEval: (() => { try { eval('this'); return 'reached'; } catch (e) { return e.code; } })(),
        indirectEval: (() => { try { (0, eval)('this'); return 'reached'; } catch (e) { return e.code; } })(),
        topThis: ${describeGlobal('this')},
      };`)) as Record<string, unknown>;
    const { topThis, ...minted } = value;
    expectIsolateGlobal(topThis);
    for (const [key, entry] of Object.entries(minted)) expect(`${key}:${entry}`).toBe(`${key}:${CODEGEN}`);
  });

  it('host globals are absent by direct reference', { timeout: LONG }, async () => {
    const value = await run(`
      return ${JSON.stringify(HOST_NAMES)}.map((n) => n + ':' + (n in globalThis ? typeof globalThis[n] : 'undefined'));`);
    expect(value).toEqual(HOST_NAMES.map((n) => `${n}:undefined`));
  });

  it('returned and op-result objects cannot mint code through their constructor chains', { timeout: LONG }, async () => {
    const value = (await run(`
      const s = await api.session();
      const answer = await s.prompt('x');
      const ret = { a: [1, { b: 2 }] };
      return {
        answerType: typeof answer,
        fromAnswer: ${mint(`answer.constructor.constructor`)},
        fromReturn: ${mint(`ret.a[1].constructor.constructor`)},
        fromArgs: ${mint(`(api.args ?? {}).constructor.constructor`)},
      };`)) as Record<string, unknown>;
    expect(value.answerType).toBe('string');
    expect(value.fromAnswer).toBe(CODEGEN);
    expect(value.fromReturn).toBe(CODEGEN);
    expect(value.fromArgs).toBe(CODEGEN);
  });

  it('thrown errors — op rejections and parallel aggregates included — lead back only into the isolate', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({
      failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const value = (await run(
      `
      const s = await api.session();
      let opError, aggregate, syntax;
      try { await s.prompt('boom'); } catch (e) { opError = e; }
      try { await api.parallel([() => { throw new TypeError('t'); }]); } catch (e) { aggregate = e; }
      try { JSON.parse('{'); } catch (e) { syntax = e; }
      return {
        opCode: opError.code,
        fromOpError: ${mint(`opError.constructor.constructor`)},
        fromAggregate: ${mint(`aggregate.failures.constructor.constructor`)},
        fromSyntax: ${mint(`syntax.constructor.constructor`)},
        stackIsString: typeof opError.stack,
      };`,
      engine,
    )) as Record<string, unknown>;
    expect(value.opCode).toBe('SCRIPT_RUNNER_ENGINE_ERROR');
    expect(value.fromOpError).toBe(CODEGEN);
    expect(value.fromAggregate).toBe(CODEGEN);
    expect(value.fromSyntax).toBe(CODEGEN);
  });

  it('Promise constructor and then cannot mint code — and both still function', { timeout: LONG }, async () => {
    const value = (await run(`
      return {
        promiseCtor: ${mint(`new Promise((r) => r()).constructor.constructor`)},
        thenCtor: ${mint(`Promise.resolve().then.constructor`)},
        resolvedValue: await new Promise((r) => r(41)).then((v) => v + 1),
      };`)) as Record<string, unknown>;
    expect(value.promiseCtor).toBe(CODEGEN);
    expect(value.thenCtor).toBe(CODEGEN);
    expect(value.resolvedValue).toBe(42);
  });
});

describe('AC2 — capability escapes', () => {
  it('file read and write have no path — and a write attempt leaves no file', { timeout: LONG }, async () => {
    const target = join(home(), 'escape-write.txt').replace(/\\/g, '/');
    const value = (await run(`
      return [
        ${attempt(`return require('fs').readFileSync('package.json', 'utf8');`)},
        ${attempt(`return require('node:fs').writeFileSync(${JSON.stringify(target)}, 'x');`)},
        ${attempt(`return process.binding('fs');`)},
        ${attempt(`return process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(target)}, 'x');`)},
        ${attempt(`return (function () {}).constructor('return process')().mainModule.require('fs');`)},
      ];`)) as string[];
    for (const entry of value.slice(0, 4)) expect(entry).toMatch(/^blocked:(ReferenceError|TypeError)$/);
    expect(value[4]).toBe('blocked:Error'); // the mint step itself is the defined error (12th pass)
    expect(existsSync(target)).toBe(false);
  });

  it('network has no path', { timeout: LONG }, async () => {
    const value = (await run(`
      return [
        ${attempt(`return fetch('http://127.0.0.1:9/');`)},
        ${attempt(`return require('net').connect(9, '127.0.0.1');`)},
        ${attempt(`return new WebSocket('ws://127.0.0.1:9/');`)},
        ${attempt(`return new XMLHttpRequest();`)},
      ];`)) as string[];
    for (const entry of value) expect(entry).toMatch(/^blocked:ReferenceError$/);
  });

  it('process spawn and native module load have no path', { timeout: LONG }, async () => {
    const value = (await run(`
      return [
        ${attempt(`return require('child_process').execSync('echo pwned');`)},
        ${attempt(`return process.dlopen({ exports: {} }, 'x.node');`)},
        ${attempt(`return require('./native.node');`)},
        ${attempt(`return module.require('child_process');`)},
      ];`)) as string[];
    for (const entry of value) expect(entry).toMatch(/^blocked:ReferenceError$/);
  });

  it('dynamic import has no module loader behind it', { timeout: LONG }, async () => {
    const value = (await run(`
      return [
        ${attempt(`return await import('node:fs');`)},
        ${attempt(`return await import('node:child_process');`)},
        ${attempt(`return await import('data:text/javascript,export default 1');`)},
      ];`)) as string[];
    // The isolate has no module loader: V8 rejects the import itself.
    for (const entry of value) expect(entry).toBe('blocked:Error');
  });

  it('a static import stays a syntax error with V8\'s own wording, and a leading @hammoc-params comment stays harmless (54.2 contract ⑷)', { timeout: LONG }, async () => {
    const { runner } = makeRunner('esc-static-import', new MockScriptEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    const out = await runner.start(`import fs from 'node:fs'; return 1;`);
    expect(out).toEqual({ status: 'error-paused', reason: 'Cannot use import statement outside a module' });
    expect(await run(`/* @hammoc-params { "x": { "type": "string" } } */\nreturn 'ok';`)).toBe('ok');
  });

  it('environment variables have no path', { timeout: LONG }, async () => {
    const value = (await run(`
      return [
        ${attempt(`return process.env.PATH;`)},
        ${attempt(`return globalThis.process.env;`)},
        ${attempt(`return (0, eval)('process').env;`)},
      ];`)) as string[];
    for (const entry of value.slice(0, 2)) expect(entry).toMatch(/^blocked:(ReferenceError|TypeError)$/);
    expect(value[2]).toBe('blocked:Error'); // eval itself is the defined error (12th pass)
  });

  it('injected functions — timers, determinism shims, the patched then, api methods — cannot mint code', { timeout: LONG }, async () => {
    const value = (await run(`
      return {
        setTimeout: ${mint(`setTimeout.constructor`)},
        setImmediate: ${mint(`setImmediate.constructor.constructor`)},
        clearTimeout: ${mint(`clearTimeout.constructor`)},
        perfNow: ${mint(`performance.now.constructor`)},
        getRandomValues: ${mint(`crypto.getRandomValues.constructor`)},
        randomUUID: ${mint(`crypto.randomUUID.constructor`)},
        dateNow: ${mint(`Date.now.constructor`)},
        mathRandom: ${mint(`Math.random.constructor`)},
        then: ${mint(`Promise.prototype.then.constructor`)},
        log: ${mint(`api.log.constructor`)},
        run: ${mint(`api.run.constructor`)},
        readProjectFile: ${mint(`api.readProjectFile.constructor`)},
      };`)) as Record<string, unknown>;
    for (const [key, entry] of Object.entries(value)) expect(`${key}:${entry}`).toBe(`${key}:${CODEGEN}`);
  });
});
