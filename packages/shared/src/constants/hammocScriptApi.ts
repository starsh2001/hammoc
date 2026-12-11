/**
 * Story 54.5: HammocScript API definition — the ONE source of the `api.*`
 * surface a script sees (AC1). Data only, no runtime logic: the client
 * editor (lint, completion, API reference panel) and the runner's conformance
 * gate (`scriptRunner/__tests__/apiDefinitionConformance.test.ts`) both
 * import it.
 *
 * The isolate bootstrap is a string runtime that cannot import modules, so it
 * does not GENERATE its `api` object from this file — the conformance gate
 * observes the real isolate and asserts set equality with the three lists
 * below (SM Decision 1). When the runtime changes, the gate fails and this
 * definition follows.
 *
 * Descriptions are NOT stored here: every member's user-facing description
 * lives under the i18n key `common:runnerHub.editor.api.<name>` (handle
 * members: `…api.handle.<name>`), and a guard test checks that every name
 * below has one in every locale (SM Decision 2).
 */

export interface HammocScriptApiMember {
  name: string;
  kind: 'function' | 'property';
  /** Code-form signature shown in completion details and the reference panel. */
  signature: string;
  /** What the call resolves to / the property holds. */
  returns?: string;
  /** Story that introduced the member — or last changed its signature. */
  since?: string;
}

export interface HammocScriptGlobal {
  name: string;
  /** Present = the name exists in the isolate but using it throws this
   * defined error code. */
  unavailable?: string;
}

/** Members of the `api` object handed to every script. */
export const HAMMOC_SCRIPT_API_MEMBERS: readonly HammocScriptApiMember[] = [
  {
    name: 'args',
    kind: 'property',
    signature: 'args: unknown',
    returns: 'invocation arguments (plain JSON) or null',
  },
  {
    name: 'session',
    kind: 'function',
    // engine (Story 55.3): NEW sessions only — combining it with id/name
    // is a defined error, and the choice is fixed in the acquisition record.
    // fork / at (Story 61.12): a new conversation copied from a Claude
    // handle's conversation — up to its assistant message `at`, or its latest
    // point without it — made by the first prompt; a codex origin or a CLI
    // transmission project is FORK_UNSUPPORTED, `at` without fork a defined
    // error.
    // permissionMode (2026-10 unattended-mode change): Claude sessions only
    // (codex carries its own approval/sandbox axes), any acquisition shape,
    // fixed at acquisition; absent = the run's level (auto / bypass,
    // fixed when the run starts). Never wider than the run level
    // (defined error).
    signature: "session(opts?: { id?: string; name?: string; fork?: SessionHandle; at?: string; engine?: 'claude' | 'codex'; permissionMode?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | 'dontAsk' }): Promise<SessionHandle>",
    returns: 'SessionHandle',
    since: '61.12',
  },
  {
    name: 'run',
    kind: 'function',
    signature: 'run(name: string, args?: unknown): Promise<unknown>',
    returns: "the child instance's completion value",
  },
  {
    name: 'readProjectFile',
    kind: 'function',
    signature: 'readProjectFile(relPath: string): Promise<string>',
    returns: 'file content',
  },
  {
    name: 'parallel',
    kind: 'function',
    signature: 'parallel(branches: Array<() => Promise<unknown>>): Promise<unknown[]>',
    returns: 'branch values in order (wait-all)',
  },
  {
    name: 'log',
    kind: 'function',
    signature: 'log(message: unknown): void',
  },
];

/** Members of the handle `api.session()` resolves to. */
export const HAMMOC_SCRIPT_HANDLE_MEMBERS: readonly HammocScriptApiMember[] = [
  {
    name: 'prompt',
    kind: 'function',
    signature: 'prompt(text: string): Promise<string>',
    returns: 'response text',
  },
  {
    name: 'saveAs',
    kind: 'function',
    signature: 'saveAs(name: string): Promise<void>',
  },
  {
    name: 'release',
    kind: 'function',
    signature: 'release(): Promise<void>',
  },
];

const CODE_GENERATION_UNAVAILABLE = 'SCRIPT_RUNNER_CODE_GENERATION_UNAVAILABLE';

/** Every name the isolate global carries (54.4): ECMAScript built-ins +
 * Intl + Annex B escape/unescape + the six timers + the determinism shims. */
export const HAMMOC_SCRIPT_GLOBALS: readonly HammocScriptGlobal[] = [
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
].map((name) =>
  name === 'eval' || name === 'Function' ? { name, unavailable: CODE_GENERATION_UNAVAILABLE } : { name },
);

/**
 * Globals a NEWER V8 (a newer Node within the supported range) adds to the
 * isolate beyond the floor list above (RU-14 13th pass #7). One static list
 * cannot equal every server's isolate: the floor is what the conformance gate
 * verifies on the Node it runs on, and these names are the TOLERATED delta —
 * the gate stays green when they appear, the lint does not warn on them, but
 * completion never suggests them (a floor-version server would throw
 * ReferenceError). A name in neither list still turns the gate red, which is
 * the drift signal the definition follows.
 */
export const HAMMOC_SCRIPT_VERSION_GLOBALS: readonly string[] = [
  // V8 13.x (Node 23/24): Float16Array + explicit resource management.
  'Float16Array',
  'DisposableStack',
  'AsyncDisposableStack',
  'SuppressedError',
];
