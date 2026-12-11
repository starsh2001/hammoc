/**
 * In-isolate script runtime (Story 54.4, AC1/AC3 — SM Decisions 1, 3, 4).
 *
 * Everything that touches a script VALUE runs INSIDE the isolated-vm isolate:
 * the `api` surface, per-path counters and the logical-path carrier, the
 * plain-JSON boundary (toPlainData), op-error tagging and collectOpIds, and
 * the determinism wrapping. The container (Node) keeps only the IPC relay,
 * the heartbeat and the timer executor; what crosses the isolate boundary is
 * copied primitives — outbound messages as JSON text, inbound deliveries as
 * primitive arguments. No live host object or function reference is ever
 * visible to the script.
 *
 * Logical-path carrier (Task 1.2 measurement, 2026-09-27): an isolate has no
 * AsyncLocalStorage, and a native `await` resumes inside the engine where no
 * JavaScript can observe it. The script (and this bootstrap) is therefore
 * compiled with the async family LOWERED to generators (esbuild —
 * LOWERING_SUPPORTED below), which turns every await into a `.then`
 * registration; `Promise.prototype.then` captures the path current at
 * registration and restores it around the callback, and timers do the same.
 * Measured byte-identical to the AsyncLocalStorage paths on twelve patterns
 * (multi-await, timers, pure microtasks, sync calls, `.then(() => helper())`,
 * `async () => helper()`, a main-created promise awaited in a branch, nested
 * parallel, Promise.all inside a branch, async generators / for-await, timer
 * callbacks, async methods) — all in __tests__/isolationRuntime.test.ts.
 *
 * The source below is plain JavaScript kept as a string: a function's
 * toString() is not portable here (tsx rewrites bodies with module-level
 * `__name` helpers the isolate does not have). It must avoid backticks and
 * `${` — it lives inside a template literal.
 */

import { SITE_TRACKER_PARAM } from './siteInstrumentation.js';

/** esbuild `supported` map: lower ONLY the async family; every other syntax
 * stays native so script semantics are untouched. */
export const LOWERING_SUPPORTED = {
  'async-await': false,
  'async-generator': false,
  'for-await': false,
} as const;

/** Program text esbuild lowers for a script. The exact pre-54.4 evaluation
 * shape (an async function body, `api` in scope — 54.2 contract ⑷) wrapped
 * in a named function expression; the lowered program becomes the body of
 * `new Function('api', '__hammocSite', …)` via SCRIPT_BODY_SUFFIX. The second
 * parameter is the execution-site tracker the instrumented source
 * (siteInstrumentation.ts) reports to. */
export function scriptLoweringInput(source: string): string {
  return `var __hammocScript = function (api, ${SITE_TRACKER_PARAM}) { return (async () => { ${source}\n })(); };`;
}

/** Appended to the lowered program to make it a function body. */
export const SCRIPT_BODY_SUFFIX = `\nreturn __hammocScript(api, ${SITE_TRACKER_PARAM});`;

/** Exit code the container uses when the isolate was disposed (memory limit
 * exceeded) — the host reads any non-zero exit as "container exited
 * unexpectedly", the pre-54.4 OOM self-abort outcome (134 = 128 + SIGABRT,
 * the shell-visible status of that V8 abort). */
export const ISOLATE_DISPOSED_EXIT_CODE = 134;

/**
 * Bootstrap program. Expects four host callbacks as globals — __hammocSend
 * (JSON text out), __hammocTimer (op, id, ms, repeat), __hammocClock ()
 * → monotonic ms, __hammocRandom (n) → base64 bytes — captures them into its
 * closure, deletes the globals, installs the determinism wrapping and the
 * scheduling primitives, and evaluates to the single ingress function
 * `deliver(kind, a, b, c, d)` the container calls.
 */
export const ISOLATE_BOOTSTRAP_SOURCE = String.raw`
var __hammocDeliver = (function () {
  'use strict';
  var G = globalThis;
  var hostSend = G.__hammocSend;
  var hostTimer = G.__hammocTimer;
  var hostClock = G.__hammocClock;
  var hostRandom = G.__hammocRandom;
  delete G.__hammocSend;
  delete G.__hammocTimer;
  delete G.__hammocClock;
  delete G.__hammocRandom;
  // Non-ECMAScript globals V8 installs by default: the global surface is
  // ECMAScript + api + timers + the determinism shims only (SM Decision 4).
  delete G.console;
  delete G.WebAssembly;

  // Intrinsics captured BEFORE any script runs — a script replacing them
  // cannot steer the runtime's own bookkeeping or its outbound messages.
  var ObjectCtor = Object;
  var objKeys = ObjectCtor.keys;
  var objEntries = ObjectCtor.entries;
  var objDefine = ObjectCtor.defineProperty;
  var objGetProto = ObjectCtor.getPrototypeOf;
  var objSymbols = ObjectCtor.getOwnPropertySymbols;
  var objCreate = ObjectCtor.create;
  var ObjectProto = ObjectCtor.prototype;
  var apply = Reflect.apply;
  var construct = Reflect.construct;
  var hasOwnFn = ObjectProto.hasOwnProperty;
  var isArray = Array.isArray;
  var jsonParse = JSON.parse;
  var jsonQuote = JSON.stringify;
  var numIsFinite = Number.isFinite;
  var ErrorCtor = Error;
  var TypeErrorCtor = TypeError;
  var StringCtor = String;
  var PromiseCtor = Promise;
  var realThen = PromiseCtor.prototype.then;
  var promiseAllSettled = PromiseCtor.allSettled;
  var promiseResolve = PromiseCtor.resolve;
  var promiseReject = PromiseCtor.reject;
  var WeakMapCtor = WeakMap;
  var weakGet = WeakMapCtor.prototype.get;
  var weakSet = WeakMapCtor.prototype.set;
  var SetCtor = Set;
  var setAdd = SetCtor.prototype.add;
  var setHas = SetCtor.prototype.has;
  var setDelete = SetCtor.prototype.delete;
  var isView = ArrayBuffer.isView;
  var U8 = Uint8Array;
  var DataViewCtor = DataView;
  var F32 = Float32Array;
  var F64 = Float64Array;
  var mathFloor = Math.floor;
  var arraySlice = Array.prototype.slice;
  var arrayJoin = Array.prototype.join;
  var strSlice = String.prototype.slice;
  var strIndexOf = String.prototype.indexOf;
  var strLastIndexOf = String.prototype.lastIndexOf;
  var numIsInteger = Number.isInteger;
  var objGetOwnDesc = ObjectCtor.getOwnPropertyDescriptor;
  var RealFunction = G.Function;
  // %TypedArray%.prototype's intrinsic geometry getters — the runtime reads
  // an array's length/offset/buffer through these, never through ordinary
  // property lookup an own property could shadow (12th pass).
  var TAProto = objGetProto(U8.prototype);
  var taByteLength = objGetOwnDesc(TAProto, 'byteLength').get;
  var taByteOffset = objGetOwnDesc(TAProto, 'byteOffset').get;
  var taBuffer = objGetOwnDesc(TAProto, 'buffer').get;

  function hasOwn(obj, key) { return apply(hasOwnFn, obj, [key]); }

  // Define-semantics write for the runtime's OWN records (op objects, error
  // fields, internal arrays): an ordinary assignment walks the prototype
  // chain, so a script-installed accessor on Object/Error/Array.prototype
  // would run inside the runtime's bookkeeping (12th pass).
  function defineValue(target, key, value) {
    objDefine(target, key, { value: value, writable: true, enumerable: true, configurable: true });
    return value;
  }

  // ---------------------------------------------------------------- outbound
  // Own encoder for plain data: never consults toJSON (a script-installed
  // Object.prototype.toJSON must not rewrite the runtime's messages).
  function enc(v) {
    if (v === null || v === undefined) return 'null';
    var t = typeof v;
    if (t === 'string') return jsonQuote(v);
    if (t === 'number') return numIsFinite(v) ? '' + v : 'null';
    if (t === 'boolean') return v ? 'true' : 'false';
    if (isArray(v)) {
      var s = '[';
      for (var i = 0; i < v.length; i++) s += (i ? ',' : '') + enc(v[i]);
      return s + ']';
    }
    var ks = objKeys(v);
    var out = '{';
    var first = true;
    for (var j = 0; j < ks.length; j++) {
      var val = v[ks[j]];
      if (val === undefined || typeof val === 'function') continue;
      out += (first ? '' : ',') + jsonQuote(ks[j]) + ':' + enc(val);
      first = false;
    }
    return out + '}';
  }

  function post(msg) {
    hostSend(enc(msg));
  }

  // ------------------------------------------------------ logical-path carrier
  var currentPath = 'main';
  // Carried with the path (RU-14.2 v2 verify10 신규-A, verify11 신규-A): the
  // timer FLOW the code running now belongs to — '' for the script body, else
  // the id of the timeout/interval the body set (timerFlowId) whose callback
  // this descends from: the callback itself and everything it registered
  // (its awaits, its promise reactions, the timers it set). What it consumes
  // is recorded under that flow, and the replay frontier is judged per flow
  // (replaying): how often a callback ran while the BODY waited on a call is a
  // matter of the first run's clock, which a replay does not reproduce, so the
  // body's frontier never waits for it — while a flow the callback drives (a
  // polling interval) still replays its own record on the virtual clock. A
  // body continuation after "await wait(ms)", registered by the body, stays
  // the body's.
  var currentTimer = '';

  function runWithPath(path, fn, timer) {
    var prev = currentPath;
    var prevTimer = currentTimer;
    currentPath = path;
    currentTimer = timer === undefined ? prevTimer : timer;
    try {
      return fn();
    } finally {
      currentPath = prev;
      currentTimer = prevTimer;
    }
  }

  function bindPath(path, timer, f) {
    if (typeof f !== 'function') return f;
    return function (value) {
      var prev = currentPath;
      var prevTimer = currentTimer;
      currentPath = path;
      currentTimer = timer;
      try {
        // The reaction's RESULT feeds promise resolution: a foreign thenable
        // returned here would be assimilated by an engine job outside every
        // wrapper — carry it now, while the path is still current (12th #1).
        return carryThenable(apply(f, this, arguments));
      } finally {
        currentPath = prev;
        currentTimer = prevTimer;
      }
    };
  }

  // Every reaction — including each lowered await — runs on the path current
  // when it was registered (the AsyncLocalStorage propagation rule).
  function patchedThen(onFulfilled, onRejected) {
    var path = currentPath;
    var timer = currentTimer;
    return apply(realThen, this, [bindPath(path, timer, onFulfilled), bindPath(path, timer, onRejected)]);
  }
  objDefine(PromiseCtor.prototype, 'then', {
    value: patchedThen,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  // ---- Foreign-thenable assimilation (12th #1). The engine assimilates a
  // thenable in a later job that calls the object's own then() directly —
  // outside the patched then, so on the microtask default path 'main'.
  // AsyncLocalStorage carried the resolver's context into that job; this
  // carrier reproduces it: at every point where a value enters promise
  // resolution while a path is current (a reaction's return above, the
  // static Promise.resolve, a script-visible executor's resolve below),
  // a foreign thenable is assimilated through a runtime-scheduled job that
  // restores the path around the object's then() — same one-job timing,
  // same once-only settle, chained thenables carried recursively.
  var resolvedNative = apply(promiseResolve, PromiseCtor, [undefined]);

  // The one assimilation job for a foreign thenable: same one-job timing as
  // the engine's own job, the path restored around the object's then(), the
  // once-only rule of resolving functions preserved (a second call after the
  // first settles nothing and runs no user code — 12th verify #1), and a
  // chained thenable resolving through here again costs exactly one more job
  // (native parity — 12th verify #4).
  function assimilate(v, thenFn, resolve, reject) {
    var path = currentPath;
    var timer = currentTimer;
    apply(realThen, resolvedNative, [function () {
      var prev = currentPath;
      var prevTimer = currentTimer;
      currentPath = path;
      currentTimer = timer;
      var settled = false;
      try {
        apply(thenFn, v, [
          function (x) {
            if (settled) return;
            settled = true;
            settleResolution(x, resolve, reject);
          },
          function (r) {
            if (settled) return;
            settled = true;
            reject(r);
          },
        ]);
      } catch (err) {
        // The engine ignores a throw after the thenable already settled.
        if (!settled) {
          settled = true;
          reject(err);
        }
      } finally {
        currentPath = prev;
        currentTimer = prevTimer;
      }
    }]);
  }

  // The [[Resolve]] step of a wrapped capability: reads .then once (the
  // engine's resolver does too — an abrupt read rejects), assimilates a
  // foreign thenable under the current path, passes everything else to the
  // native capability untouched.
  function settleResolution(x, resolve, reject) {
    var thenFn = null;
    try {
      if (x !== null && x !== undefined) {
        var t = typeof x;
        if (t === 'object' || t === 'function') {
          var f = x.then;
          if (typeof f === 'function' && f !== patchedThen) thenFn = f;
        }
      }
    } catch (err) {
      reject(err);
      return;
    }
    if (thenFn) {
      assimilate(x, thenFn, resolve, reject);
      return;
    }
    resolve(x);
  }

  // Value-position carrier (a reaction's return, the static Promise.resolve,
  // a parallel branch's return): a foreign thenable becomes a PATH-CARRYING
  // thenable — an object the native machinery treats exactly like the
  // original (one resolve-time then read it already paid at this call, one
  // assimilation job), whose then() restores the captured path around the
  // original's then(). No wrapper promise: job counts and settle timing stay
  // native (12th verify 2nd pass #2), and the original's then is read ONCE
  // here — a shape-shifting accessor cannot re-enter native assimilation
  // outside the carrier (2nd pass #3).
  function carryThenable(v) {
    if (v === null || v === undefined) return v;
    var t = typeof v;
    if (t !== 'object' && t !== 'function') return v;
    var thenFn;
    try {
      thenFn = v.then;
    } catch (err) {
      // The engine reads .then in the resolver too — a throwing accessor
      // rejects there; reproduce that as a rejected native promise.
      return apply(promiseReject, PromiseCtor, [err]);
    }
    if (typeof thenFn !== 'function') return v;
    if (thenFn === patchedThen) return v; // a promise of this runtime — assimilates without user code
    var path = currentPath;
    var timer = currentTimer;
    return {
      then: function (res, rej) {
        // Runs inside the assimilation job (native, or assimilate above).
        // Own once-guard: after the first settle nothing more is read or run
        // — the engine's already-resolved rule.
        var prev = currentPath;
        var prevTimer = currentTimer;
        currentPath = path;
        currentTimer = timer;
        var settled = false;
        try {
          apply(thenFn, v, [
            function (x) {
              if (settled) return;
              settled = true;
              settleResolution(x, res, rej);
            },
            function (r) {
              if (settled) return;
              settled = true;
              rej(r);
            },
          ]);
        } catch (err) {
          if (!settled) {
            settled = true;
            rej(err);
          }
        } finally {
          currentPath = prev;
          currentTimer = prevTimer;
        }
      },
    };
  }

  var realStaticResolve = PromiseCtor.resolve;
  objDefine(PromiseCtor, 'resolve', {
    value: function resolve(v) {
      if (this === PromiseCtor || this === PromiseFront || this === undefined) {
        // PromiseFront as the constructor keeps the native pass-through for
        // promises of this runtime (their .constructor is PromiseFront) —
        // no extra job on the plain-await path.
        return apply(realStaticResolve, PromiseFront, [carryThenable(v)]);
      }
      return apply(realStaticResolve, this, arguments);
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });

  // The script-visible Promise: same intrinsic behind a Proxy (instanceof,
  // prototype, species fast paths untouched), but an executor's resolving
  // functions reproduce the engine's once-only rule AND assimilate foreign
  // thenables under the resolver's path. Promise.prototype.constructor is
  // redefined to this front, so constructions derived from an instance
  // (species, x.constructor chains) route through the wrap too — the raw
  // intrinsic is no longer reachable as a constructor (12th verify #2/#3).
  var PromiseFront = new Proxy(PromiseCtor, {
    construct: function (target, args, newTarget) {
      var executor = args[0];
      if (typeof executor !== 'function') return construct(target, args, newTarget);
      return construct(target, [function (resolve, reject) {
        var settled = false;
        // The executor call is guarded HERE: our resolving functions may
        // defer the native resolve by a job (thenable assimilation), so a
        // synchronous throw after resolve() must not fall through to the
        // native constructor — natively alreadyResolved makes that throw a
        // no-op (12th verify 2nd pass #1).
        try {
          apply(executor, undefined, [
            function (x) {
              if (settled) return;
              settled = true;
              settleResolution(x, resolve, reject);
            },
            function (r) {
              if (settled) return;
              settled = true;
              reject(r);
            },
          ]);
        } catch (err) {
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      }], newTarget);
    },
  });
  G.Promise = PromiseFront;
  objDefine(PromiseCtor.prototype, 'constructor', {
    value: PromiseFront, writable: true, enumerable: false, configurable: true,
  });

  // ---- Runtime code generation (12th #2). Code minted from strings at run
  // time is never seen by the async lowering: its awaits would resume inside
  // the engine with no wrapper to restore the path, splitting call identity
  // across replays. Closed as a defined error at every mint point — the
  // globals and the constructor slots of the callable prototypes (the async
  // family is fully lowered, so its intrinsics do not exist here).
  function blockedCodeGeneration() {
    throw codedError(
      E.CODE_GENERATION_UNAVAILABLE,
      'dynamic code generation (eval / the Function constructor family) is not available to scripts — write the logic in the script source so its async flow replays identically',
    );
  }
  G.eval = blockedCodeGeneration;
  G.Function = blockedCodeGeneration;
  objDefine(RealFunction.prototype, 'constructor', {
    value: blockedCodeGeneration, writable: true, enumerable: false, configurable: true,
  });
  objDefine(objGetProto(function* generatorProbe() {}), 'constructor', {
    value: blockedCodeGeneration, writable: true, enumerable: false, configurable: true,
  });

  // ---------------------------------------------------------------- timers
  // Scheduling primitives (AC1 "timers" — delay, not capability). The
  // container runs the real timer and calls back deliver('timer', id); the
  // callback runs on the path current at registration.
  //
  // The replay's virtual clock (RU-14.2 v2 #11). A resume re-runs the script
  // from its first line and recorded calls answer at once — so a timeout or
  // interval set on a path that is still replaying (its call counters below
  // what the record holds for it, replayCounts) is a wait the first run
  // already sat out. It is not handed to the container's real clock: it sits
  // on a virtual one and fires, earliest deadline first, whenever no call of
  // a replaying path is in flight (virtual time never runs ahead of a
  // recorded answer still on its way). The moment its path stops replaying —
  // the record is used up, or the host answers a call there live (pathLive:
  // a fresh call, a reattached attempt) — what is left of each such timer
  // moves to a real timer; a wait set after the last recorded call (the one
  // in progress at the pause) therefore runs again in full, like the prompt
  // that was in flight. setImmediate stays real (it waits for nothing).
  //
  // "Used up" is judged per FLOW (verify10 신규-A, verify11 신규-A): the body
  // of a path, and each timer flow on it (currentTimer) — what each consumed
  // (flowCounters) against what the host counted for it in the record. The
  // virtual clock stands still while a recorded call is out, but the first
  // run's clock did not, so the values and calls a timer callback took during
  // a call are not taken again at that point: counted against the body, they
  // read as record still ahead long after the body passed its last recorded
  // call. Left out altogether, a flow the callback drives (an interval that
  // sends the prompts) had nothing to replay and waited every period again.
  // Counted per flow, each one replays exactly its own record. A wait the
  // body set rests on the body's frontier; a timeout/interval also on its own
  // flow's (it fires virtually while its callbacks still have record ahead).
  //
  // How far a flow may run on its own record is bounded by the first run's
  // clock (verify12·verify13 신규-A): every record a timer flow makes carries
  // the script clock at that moment (elapsed — ms since the script started),
  // and the host hands each flow the sorted list (replayElapsed). The replay
  // fires the flow virtually only up to its next record's time; past that
  // the flow no longer reaches its record (it hinged on state the replay
  // does not rebuild) and leaves for real time instead of spinning the
  // virtual clock. A bound in time, not in fires: the first run's real
  // timers only ever fire late and an interval's lateness piles up fire on
  // fire, so the first run may count fewer fires before a record than the
  // replay's exact periods need (and a flow's fires during a slow call come
  // before records the replay reaches at once) — while the first run's time
  // to a record is never shorter than the replay's: the virtual clock is the
  // same events with every call answered at once and every timer on time.
  // The script clock keeps that true by construction: virtual time plus the
  // real time since the start, raised so that no real timer fires before
  // its delay has passed on it (one may fire up to a millisecond early on
  // the container's clock).
  var timers = objCreate(null);
  var nextTimerId = 1;
  var replayCounts = objCreate(null); // flow key → { kind → what that flow recorded } (start message)
  var livePaths = objCreate(null); // host answered live here or below; inherited by branches opened here
  var spentFlows = objCreate(null); // record used up — monotonic (counters only grow)
  var replayElapsed = objCreate(null); // flow key → sorted script-clock times of its records (start message)
  var flowFloor = objCreate(null); // flow key → recorded time of the latest record it replayed
  var clockStart = 0; // hostClock() when the script started
  var clockSkew = 0; // what the script clock was raised by (never-early real timers)
  var timerFlowOrdinals = objCreate(null); // path + line → timeouts/intervals the body set there
  var virtualNow = 0;
  var pumpId = 0; // the container immediate that fires the next virtual timer (0 = none armed)

  // A path's body is keyed by the path; a timer flow on it by path|flow id
  // (a path never contains '|' — host replayCounts uses the same keys).
  function flowKey(path, flow) {
    return flow === '' ? path : path + '|' + flow;
  }

  // How many of its records the flow has consumed (what it consumed beyond
  // the record is not one of them).
  function recordsConsumed(key) {
    var used = flowCounters[key];
    var recorded = replayCounts[key];
    if (!used || !recorded) return 0;
    var kinds = objKeys(recorded);
    var total = 0;
    for (var i = 0; i < kinds.length; i++) {
      var u = used[kinds[i]] || 0;
      total += u < recorded[kinds[i]] ? u : recorded[kinds[i]];
    }
    return total;
  }

  // May the flow fire at this virtual deadline on its own record? Not after
  // the time the first run made the flow's next record.
  function fireWithinRecord(key, deadline) {
    var times = replayElapsed[key];
    var k = recordsConsumed(key);
    if (!times || k >= times.length) return false;
    return deadline <= times[k];
  }

  // The script clock: virtual time + real time since the start + the raise
  // that keeps real timers from firing early on it.
  function scriptClock() {
    return virtualNow + (hostClock() - clockStart) + clockSkew;
  }

  // A real timeout/interval fires: the clock reads at least its due time.
  function noteRealFire(t) {
    if (!t.clock) return;
    var now = scriptClock();
    if (typeof t.dueAt === 'number' && now < t.dueAt) {
      clockSkew += t.dueAt - now;
      now = t.dueAt;
    }
    if (t.repeat) t.dueAt = now + t.delay;
  }

  // The time a record of this timer flow carries: the script clock, never
  // below the recorded time of a record the flow already replayed — so the
  // records a resumed run makes continue one ascending series.
  function flowElapsed(key) {
    var now = scriptClock();
    var floor = flowFloor[key];
    return typeof floor === 'number' && floor > now ? floor : now;
  }

  function replaying(path, flow) {
    var key = flowKey(path, flow);
    if (livePaths[path] || spentFlows[key]) return false;
    var recorded = replayCounts[key];
    if (recorded) {
      var used = flowCounters[key];
      var kinds = objKeys(recorded);
      for (var i = 0; i < kinds.length; i++) {
        if ((used ? used[kinds[i]] || 0 : 0) < recorded[kinds[i]]) return true;
      }
    }
    spentFlows[key] = true;
    return false;
  }

  // A timeout/interval the body set waits on the body's replay (a wait the
  // first run sat out) or on its own flow's (callbacks the first run ran);
  // one timer code set, on the flow it belongs to.
  function bodyHolds(t) {
    return t.reg === '' && replaying(t.path, '');
  }

  function virtualFor(t) {
    return bodyHolds(t) || replaying(t.path, t.timer);
  }

  // The id of a timeout/interval the BODY sets — the flow its callbacks run
  // as. Stable across a resume: the body's flow replays in the same order,
  // and the statement line (an edit that moves it finds no record — real
  // time, never a skip) plus the ordinal of body timers set at that line on
  // that path name it.
  function timerFlowId(path) {
    var line = siteStarts[path];
    var at = path + '#' + (line === undefined ? '' : line);
    var n = timerFlowOrdinals[at] || 0;
    timerFlowOrdinals[at] = n + 1;
    return at + '.' + n;
  }

  // Closed while a call of a non-live path awaits its answer: that answer
  // is a recorded one on its way (or the host is about to say pathLive).
  function virtualGateOpen() {
    var ids = objKeys(pendingOps);
    for (var i = 0; i < ids.length; i++) {
      if (!livePaths[pendingOps[ids[i]].path]) return false;
    }
    return true;
  }

  function armVirtualPump() {
    if (pumpId !== 0 || !virtualGateOpen()) return;
    var ids = objKeys(timers);
    for (var i = 0; i < ids.length; i++) {
      if (timers[ids[i]].virtual) {
        pumpId = nextTimerId++;
        hostTimer('immediate', pumpId, 0, false);
        return;
      }
    }
  }

  // What is left of a virtual timer goes to the real clock; an interval
  // re-arms with its own period after that first, shortened wait.
  function toRealTimer(id, t) {
    t.virtual = false;
    var left = t.deadline - virtualNow;
    if (!(left >= 1)) left = 1;
    if (t.repeat) t.rearm = true;
    t.dueAt = scriptClock() + left;
    hostTimer('set', id, left, false);
  }

  function pumpVirtual() {
    pumpId = 0;
    if (!virtualGateOpen()) return;
    var next = null;
    var nextId = 0;
    var ids = objKeys(timers); // integer keys: ascending id = registration order on ties
    for (var i = 0; i < ids.length; i++) {
      var id = +ids[i];
      var t = timers[id];
      if (!t.virtual) continue;
      if (!virtualFor(t)) {
        toRealTimer(id, t);
        continue;
      }
      if (next === null || t.deadline < next.deadline) {
        next = t;
        nextId = id;
      }
    }
    if (next !== null && !bodyHolds(next) && !fireWithinRecord(flowKey(next.path, next.timer), next.deadline)) {
      // Virtual only for its own flow's record, and not past the time the
      // first run made that record: the flow is not replaying what it
      // recorded — it goes to real time instead of spinning the virtual
      // clock (verify11·verify12·verify13 신규-A).
      spentFlows[flowKey(next.path, next.timer)] = true;
      armVirtualPump();
      return;
    }
    if (next !== null) {
      if (next.deadline > virtualNow) virtualNow = next.deadline;
      if (next.repeat) next.deadline = virtualNow + next.delay;
      else delete timers[nextId];
      var due = next;
      runWithPath(due.path, function () {
        apply(due.fn, undefined, due.args);
      }, due.timer);
    }
    armVirtualPump();
  }

  // pathLive: the path and every path above it run on real time from here.
  function goLive(path) {
    for (var p = path; p !== null; p = parentPath(p)) livePaths[p] = true;
    var ids = objKeys(timers);
    for (var i = 0; i < ids.length; i++) {
      var t = timers[ids[i]];
      if (t.virtual && livePaths[t.path]) toRealTimer(+ids[i], t);
    }
    armVirtualPump();
  }

  function addTimer(kind, fn, ms, args) {
    if (typeof fn !== 'function') {
      throw new TypeErrorCtor('The "callback" argument must be of type function. Received ' + (fn === null ? 'null' : typeof fn));
    }
    var id = nextTimerId++;
    var delay = +ms;
    if (!(delay >= 1 && delay <= 2147483647)) delay = 1;
    // A timeout or interval callback runs as a timer flow — its own when the
    // body set it, the setter's when timer code did; an immediate is the
    // next turn of whoever set it (it waits for no clock).
    var t = {
      fn: fn,
      args: args,
      path: currentPath,
      reg: currentTimer,
      timer: kind === 'immediate' || currentTimer !== '' ? currentTimer : timerFlowId(currentPath),
      repeat: kind === 'interval',
      clock: kind !== 'immediate',
      delay: delay,
      virtual: false,
    };
    timers[id] = t;
    if (kind !== 'immediate' && virtualFor(t)) {
      t.virtual = true;
      t.deadline = virtualNow + delay;
      armVirtualPump();
    } else {
      if (t.clock) t.dueAt = scriptClock() + delay;
      hostTimer(kind === 'immediate' ? 'immediate' : 'set', id, delay, kind === 'interval');
    }
    return id;
  }

  function clearTimer(id) {
    if (typeof id === 'number' && timers[id]) {
      var wasVirtual = timers[id].virtual;
      delete timers[id];
      if (!wasVirtual) hostTimer('clear', id, 0, false);
    }
  }

  function fireTimer(id) {
    if (id === pumpId) {
      pumpVirtual();
      return;
    }
    var t = timers[id];
    if (!t) return;
    if (!t.repeat) delete timers[id];
    else if (t.rearm) {
      t.rearm = false;
      hostTimer('set', id, t.delay, true);
    }
    noteRealFire(t);
    runWithPath(t.path, function () {
      apply(t.fn, undefined, t.args);
    }, t.timer);
  }

  G.setTimeout = function setTimeout(fn, ms) {
    return addTimer('timeout', fn, ms, apply(arraySlice, arguments, [2]));
  };
  G.setInterval = function setInterval(fn, ms) {
    return addTimer('interval', fn, ms, apply(arraySlice, arguments, [2]));
  };
  G.setImmediate = function setImmediate(fn) {
    return addTimer('immediate', fn, 0, apply(arraySlice, arguments, [1]));
  };
  G.clearTimeout = clearTimer;
  G.clearInterval = clearTimer;
  G.clearImmediate = clearTimer;

  // ------------------------------------------------------------- counters
  var counters = objCreate(null);

  // What each flow consumed, by flow key (the body of a path, or a timer flow
  // on it — currentTimer): the replay frontier's side of the comparison
  // (verify10 신규-A, verify11 신규-A).
  var flowCounters = objCreate(null);

  function countersIn(table, path) {
    var entry = table[path];
    if (!entry) {
      entry = { prompt: 0, session: 0, parallel: 0, child: 0, release: 0, bind: 0, time: 0, perf: 0, random: 0, bytes: 0, projectFile: 0 };
      table[path] = entry;
    }
    return entry;
  }

  // The next ordinal of one call/value family on a path — call identity. One
  // counter for body and timer code alike; each flow's share is counted apart.
  function nextSeq(path, kind) {
    var seq = countersIn(counters, path)[kind]++;
    var key = flowKey(path, currentTimer);
    countersIn(flowCounters, key)[kind]++;
    if (currentTimer !== '') {
      // A replayed record holds the flow's record time at least where the
      // first run had it then — the replay's clock runs behind (it stood
      // still during recorded calls), and records made after it must not
      // read earlier than the ones they follow, so a later resume reads one
      // ascending series (verify12·verify13 신규-A).
      var times = replayElapsed[key];
      var k = times ? recordsConsumed(key) : 0;
      if (k > 0 && !(flowFloor[key] >= times[k - 1])) flowFloor[key] = times[k - 1];
    }
    return seq;
  }

  // An outgoing record message made by timer code names its flow and the
  // script clock then — the host keeps both with the record, so a later
  // resume can count each flow's share and bound its replay.
  function markTimer(msg) {
    if (currentTimer !== '') {
      defineValue(msg, 'timer', currentTimer);
      defineValue(msg, 'elapsed', flowElapsed(flowKey(msg.path, currentTimer)));
    }
    return msg;
  }

  // ------------------------------------------------------- execution site
  // Where the script is, for the hub (2026-10): the instrumented source
  // (siteInstrumentation.ts) reports each statement it reaches and each loop
  // it enters, iterates and leaves, per logical path. Nothing here posts on
  // its own — every op carries the snapshot just before it goes out, so the
  // position the hub shows is the statement whose api call went out last.
  // Never part of call identity or the checkpoint.
  // Two plain numbers per path — at() runs for EVERY statement, inside the
  // CPU budget, so it allocates nothing. Those live cells are only the
  // material: each path's shown position is copied out of them when THAT
  // path sends a request (or opens a parallel()), so a branch resting on a
  // timer while another branch sends keeps its own last request line and
  // loop counts (RU-14.2 v2 #10).
  var siteStarts = objCreate(null); // path -> statement start line
  var siteEnds = objCreate(null); // path -> statement end line
  var siteFrames = objCreate(null); // path -> loop frames, outer first
  var siteShown = objCreate(null); // path -> { line, endLine, loops } at its last request
  var siteLive = objCreate(null); // logical paths currently running
  siteLive.main = true;
  var SITES_MAX = 64;
  var SITE_LOOPS_MAX = 16;

  function parentPath(path) {
    var cut = apply(strLastIndexOf, path, ['.']);
    return cut < 0 ? null : apply(strSlice, path, [0, cut]);
  }

  var siteTracker = {
    at: function (line, endLine) {
      siteStarts[currentPath] = line;
      siteEnds[currentPath] = endLine;
    },
    enter: function (line, kind) {
      var frames = siteFrames[currentPath];
      if (!frames) {
        frames = [];
        siteFrames[currentPath] = frames;
      }
      var frame = { line: line, kind: kind, count: 0, total: -1, cur: 0, bound: 0 };
      defineValue(frames, frames.length, frame);
      return frame;
    },
    exit: function (frame) {
      var frames = siteFrames[currentPath];
      if (!frames) return;
      for (var i = frames.length - 1; i >= 0; i--) {
        if (frames[i] !== frame) continue;
        for (var j = i; j < frames.length - 1; j++) frames[j] = frames[j + 1];
        frames.length = frames.length - 1;
        return;
      }
    },
    tick: function (frame) {
      frame.count++;
      // Counted for: the iterations left from this one on, by the bound the
      // test just compared against (a step of 1, integers only).
      if (frame.kind && numIsInteger(frame.cur) && numIsInteger(frame.bound)) {
        var left = frame.bound - frame.cur + (frame.kind === 2 ? 1 : 0);
        frame.total = frame.count - 1 + (left > 0 ? left : 0);
      }
    },
    of: function (frame, iterable) {
      if (isArray(iterable)) frame.total = iterable.length;
      return iterable;
    },
    // The counted test's right operand passes through here: hand it back
    // unchanged, so the script's comparison reads it once (RU-14.2 v2 #5).
    bound: function (frame, cur, bound) {
      frame.cur = cur;
      frame.bound = bound;
      return bound;
    },
  };

  // The live position of the path about to send: its current statement and
  // the loop iterations around it, copied at this moment.
  function liveSiteOf(path) {
    // A branch that has not reached a statement of its own (an expression-
    // bodied lambda) is where its parallel() call is.
    var at = null;
    for (var p = path; p !== null && at === null; p = parentPath(p)) if (siteStarts[p] !== undefined) at = p;
    if (at === null) return null;
    var chain = [];
    for (var q = path; q !== null; q = parentPath(q)) defineValue(chain, chain.length, q);
    var loops = [];
    for (var i = chain.length - 1; i >= 0; i--) {
      var frames = siteFrames[chain[i]];
      if (!frames) continue;
      for (var j = 0; j < frames.length; j++) {
        var f = frames[j];
        // A loop still evaluating its head has no iteration yet.
        if (f.count > 0) defineValue(loops, loops.length, { line: f.line, count: f.count, total: f.total >= 0 ? f.total : undefined });
      }
    }
    if (loops.length > SITE_LOOPS_MAX) loops = apply(arraySlice, loops, [loops.length - SITE_LOOPS_MAX]);
    return { line: siteStarts[at], endLine: siteEnds[at], loops: loops };
  }

  // The path sends a request (or opens a parallel()) now: this is where it is
  // shown until its next one.
  function markSite(path) {
    var live = liveSiteOf(path);
    if (live) siteShown[path] = live;
  }

  // A branch with no request of its own yet shows its parent's last one —
  // the parallel() line, marked when the parallel opened.
  function shownSiteOf(path) {
    for (var p = path; p !== null; p = parentPath(p)) {
      var shown = siteShown[p];
      if (shown) return { path: path, line: shown.line, endLine: shown.endLine, loops: shown.loops };
    }
    return null;
  }

  function postSites() {
    var sites = [];
    var paths = objKeys(siteLive);
    for (var i = 0; i < paths.length && sites.length < SITES_MAX; i++) {
      var site = shownSiteOf(paths[i]);
      if (site) defineValue(sites, sites.length, site);
    }
    if (sites.length > 0) post({ type: 'site', sites: sites });
  }

  // The branches of a settled parallel() stop being places the script is.
  function dropBranchSites(prefix) {
    var maps = [siteLive, siteStarts, siteEnds, siteFrames, siteShown];
    for (var m = 0; m < maps.length; m++) {
      var keys = objKeys(maps[m]);
      for (var k = 0; k < keys.length; k++) if (apply(strIndexOf, keys[k], [prefix]) === 0) delete maps[m][keys[k]];
    }
  }

  // ---------------------------------------------------- determinism boundary
  // Recorded time/random values for replay, keyed kind:path:seq (loaded from
  // the start message). Fire-and-forget records: the host appends them
  // synchronously on receipt, so IPC order = disk order.
  var preload = objCreate(null);

  function deterministicNumber(kind, compute) {
    var path = currentPath;
    var seq = nextSeq(path, kind);
    var pre = preload[kind + ':' + path + ':' + seq];
    if (typeof pre === 'number') return pre;
    var value = compute();
    post(markTimer({ type: 'determinism', kind: kind, path: path, seq: seq, value: value }));
    return value;
  }

  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function b64encode(bytes) {
    var out = '';
    var i = 0;
    for (; i + 2 < bytes.length; i += 3) {
      var n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
    }
    var rest = bytes.length - i;
    if (rest === 1) {
      var a = bytes[i] << 16;
      out += B64[(a >> 18) & 63] + B64[(a >> 12) & 63] + '==';
    } else if (rest === 2) {
      var b = (bytes[i] << 16) | (bytes[i + 1] << 8);
      out += B64[(b >> 18) & 63] + B64[(b >> 12) & 63] + B64[(b >> 6) & 63] + '=';
    }
    return out;
  }

  function b64decode(str) {
    var len = str.length;
    while (len > 0 && str[len - 1] === '=') len--;
    if (len % 4 === 1) return null;
    var out = new U8(mathFloor((len * 3) / 4));
    var o = 0;
    var acc = 0;
    var bits = 0;
    for (var i = 0; i < len; i++) {
      var v = apply(strIndexOf, B64, [str[i]]);
      if (v < 0) return null;
      acc = (acc << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out[o++] = (acc >> bits) & 255;
      }
    }
    return out;
  }

  function randomBytes(n) {
    return b64decode(hostRandom(n));
  }

  // Random BYTES (RU-14 9th pass): getRandomValues / randomUUID record the
  // bytes they hand out, base64, under their own kind.
  function deterministicBytes(length) {
    var path = currentPath;
    var seq = nextSeq(path, 'bytes');
    var pre = preload['bytes:' + path + ':' + seq];
    if (typeof pre === 'string') {
      var replayed = b64decode(pre);
      if (replayed && replayed.length === length) return replayed;
    }
    var value = randomBytes(length);
    post(markTimer({ type: 'determinism', kind: 'bytes', path: path, seq: seq, value: b64encode(value) }));
    return value;
  }

  var RealDate = Date;
  var realDateNow = RealDate.now;
  var realRandom = Math.random;
  RealDate.now = function now() {
    return deterministicNumber('time', realDateNow);
  };
  Math.random = function random() {
    return deterministicNumber('random', realRandom);
  };
  // performance.now() continues from the last value handed out — replayed or
  // fresh — keeping the clock monotonic across the replay/fresh boundary
  // (RU-14 2nd-pass #21). The clock source is the container's own.
  var perfOffset = 0;
  G.performance = {
    now: function now() {
      var value = deterministicNumber('perf', function () {
        return hostClock() + perfOffset;
      });
      perfOffset = value - hostClock();
      return value;
    },
  };
  G.crypto = {
    getRandomValues: function getRandomValues(array) {
      // Only integer typed arrays up to 65536 bytes are the platform's valid
      // input; anything else fails the way Web Crypto fails.
      if (!isView(array) || array instanceof DataViewCtor || array instanceof F32 || array instanceof F64) {
        throw new TypeErrorCtor('The data argument must be an integer-type TypedArray');
      }
      // Geometry read ONCE, through the captured intrinsic getters: the
      // judged length is the used length — an own byteLength property on
      // the instance is never consulted (12th #5).
      var byteLength = apply(taByteLength, array, []);
      var byteOffset = apply(taByteOffset, array, []);
      var buffer = apply(taBuffer, array, []);
      if (byteLength > 65536) {
        var quota = new ErrorCtor("The ArrayBufferView's byte length (" + byteLength + ') exceeds the number of bytes of entropy available via this API (65536)');
        objDefine(quota, 'name', { value: 'QuotaExceededError', writable: true, enumerable: false, configurable: true });
        throw quota;
      }
      var bytes = deterministicBytes(byteLength);
      new U8(buffer, byteOffset, byteLength).set(bytes);
      return array;
    },
    randomUUID: function randomUUID() {
      var b = deterministicBytes(16);
      b[6] = (b[6] & 0x0f) | 0x40; // version 4
      b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
      var hex = '';
      for (var i = 0; i < 16; i++) hex += (b[i] < 16 ? '0' : '') + b[i].toString(16);
      return apply(strSlice, hex, [0, 8]) + '-' + apply(strSlice, hex, [8, 12]) + '-' + apply(strSlice, hex, [12, 16]) + '-' +
        apply(strSlice, hex, [16, 20]) + '-' + apply(strSlice, hex, [20]);
    },
  };
  // Zero-arg new Date() records/replays its epoch-ms; function-call Date()
  // (Story 52.6) records the epoch-ms and rebuilds the string from it.
  G.Date = new Proxy(RealDate, {
    construct: function (target, args, newTarget) {
      if (args.length === 0) return construct(target, [deterministicNumber('time', realDateNow)], newTarget);
      return construct(target, args, newTarget);
    },
    apply: function (target) {
      return construct(target, [deterministicNumber('time', realDateNow)]).toString();
    },
  });
  // RU-14.2 v2 #2: the clock's two other doors. Date.prototype's constructor
  // slot still named the raw Date — new (new Date().constructor)() and its
  // function-call form read the real clock past the Proxy above. And
  // Intl.DateTimeFormat's format / formatToParts with no date read the
  // engine's own clock, never Date.now: both now take the recorded time.
  objDefine(RealDate.prototype, 'constructor', {
    value: G.Date, writable: true, enumerable: false, configurable: true,
  });
  function dateOrRecordedNow(date) {
    return date === undefined ? deterministicNumber('time', realDateNow) : date;
  }
  var DTFProto = G.Intl.DateTimeFormat.prototype;
  var realFormatGet = objGetOwnDesc(DTFProto, 'format').get;
  var realFormatToParts = DTFProto.formatToParts;
  // format is a getter handing out one bound function per formatter.
  var boundFormats = new WeakMapCtor();
  objDefine(DTFProto, 'format', {
    get: function () {
      var real = apply(realFormatGet, this, []); // the receiver check (TypeError) stays the platform's
      var bound = apply(weakGet, boundFormats, [this]);
      if (!bound) {
        bound = function (date) { return real(dateOrRecordedNow(date)); };
        apply(weakSet, boundFormats, [this, bound]);
      }
      return bound;
    },
    enumerable: false,
    configurable: true,
  });
  objDefine(DTFProto, 'formatToParts', {
    value: function formatToParts(date) {
      return apply(realFormatToParts, this, [dateOrRecordedNow(date)]);
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });

  // ---------------------------------------------------------------- errors
  function codedError(code, message) {
    var err = new ErrorCtor(message);
    defineValue(err, 'code', code);
    return err;
  }

  var E = {
    INVALID_STATE: 'SCRIPT_RUNNER_INVALID_STATE',
    NONSERIALIZABLE_ARGUMENT: 'SCRIPT_RUNNER_NONSERIALIZABLE_ARGUMENT',
    PARALLEL_BRANCH_FAILURE: 'SCRIPT_RUNNER_PARALLEL_BRANCH_FAILURE',
    CODE_GENERATION_UNAVAILABLE: 'SCRIPT_RUNNER_CODE_GENERATION_UNAVAILABLE',
  };

  // Deep call-time validation to plain JSON data, returning a fresh COPY
  // (Story 52.3 / RU-14 3rd #19, 4th #18, 5th #8 — contract §직렬화 경계).
  function toPlainData(value, at, seen) {
    if (value === null) return null;
    var kind = typeof value;
    if (kind === 'string' || kind === 'boolean') return value;
    if (kind === 'number') {
      if (numIsFinite(value)) return value;
      throw codedError(E.NONSERIALIZABLE_ARGUMENT, 'non-finite number at ' + at + ' — saved-script arguments must be plain JSON data');
    }
    if (kind === 'object') {
      if (apply(setHas, seen, [value])) {
        throw codedError(E.NONSERIALIZABLE_ARGUMENT, 'circular reference at ' + at + ' — saved-script arguments must be plain JSON data');
      }
      apply(setAdd, seen, [value]);
      if (objSymbols(value).length > 0) {
        throw codedError(E.NONSERIALIZABLE_ARGUMENT, 'symbol-keyed property at ' + at + ' — saved-script arguments must be plain JSON data');
      }
      if (isArray(value)) {
        for (var i = 0; i < value.length; i++) {
          if (!hasOwn(value, i)) {
            throw codedError(E.NONSERIALIZABLE_ARGUMENT, 'sparse array hole at ' + at + '[' + i + '] — saved-script arguments must be plain JSON data');
          }
        }
        if (objKeys(value).length !== value.length) {
          throw codedError(E.NONSERIALIZABLE_ARGUMENT, 'non-index property on the array at ' + at + ' — saved-script arguments must be plain JSON data');
        }
        var arr = [];
        for (var j = 0; j < value.length; j++) defineValue(arr, j, toPlainData(value[j], at + '[' + j + ']', seen));
        apply(setDelete, seen, [value]);
        return arr;
      }
      var proto = objGetProto(value);
      if (proto === ObjectProto || proto === null) {
        var out = {};
        var entries = objEntries(value);
        for (var k = 0; k < entries.length; k++) {
          // defineProperty, not assignment: a "__proto__" key stays data.
          objDefine(out, entries[k][0], {
            value: toPlainData(entries[k][1], at + '.' + entries[k][0], seen),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        apply(setDelete, seen, [value]);
        return out;
      }
      throw codedError(E.NONSERIALIZABLE_ARGUMENT, 'non-plain object at ' + at + ' — saved-script arguments must be plain JSON data');
    }
    throw codedError(E.NONSERIALIZABLE_ARGUMENT, kind + ' at ' + at + ' — saved-script arguments must be plain JSON data (no functions, handles, symbols, bigints)');
  }

  // Op ids carried by an escaping error (RU-14 3rd-pass #3): the rejection
  // itself, its cause chain, a parallel aggregate's per-branch failures, and
  // an AggregateError's errors — bounded walk.
  function collectOpIds(value) {
    var out = [];
    var seen = new SetCtor();
    function add(id) {
      for (var i = 0; i < out.length; i++) if (out[i] === id) return;
      defineValue(out, out.length, id);
    }
    function walk(v, depth) {
      if (!v || typeof v !== 'object' || apply(setHas, seen, [v]) || depth > 6) return;
      apply(setAdd, seen, [v]);
      // A throwing accessor on the walked error must not break the walk —
      // the ids gathered so far still describe the escape (12th #3).
      var opId, cause, failures, errors;
      try {
        opId = v.__hammocOpId;
        cause = v.cause;
        failures = v.failures;
        errors = v.errors;
      } catch (ignored) {
        return;
      }
      if (typeof opId === 'number') add(opId);
      walk(cause, depth + 1);
      if (isArray(failures)) {
        for (var i = 0; i < failures.length; i++) {
          var ids;
          try { ids = failures[i] && failures[i].opIds; } catch (ignored2) { continue; }
          if (isArray(ids)) for (var j = 0; j < ids.length; j++) if (typeof ids[j] === 'number') add(ids[j]);
        }
      }
      if (isArray(errors)) for (var k = 0; k < errors.length; k++) walk(errors[k], depth + 1);
    }
    walk(value, 0);
    return out;
  }

  // ------------------------------------------------------------------- ops
  var pendingOps = objCreate(null);
  var nextOpId = 1;

  function callHost(op) {
    var id = nextOpId++;
    defineValue(op, 'id', id); // never an ordinary [[Set]] — 12th #4
    return new PromiseCtor(function (resolve, reject) {
      pendingOps[id] = { resolve: resolve, reject: reject, path: op.path };
      markTimer(op);
      // A progress readout must never be the reason a call fails.
      try {
        markSite(currentPath);
        postSites();
      } catch (ignored) { /* no position this time */ }
      post(op);
    });
  }

  // Handle → host ref, so session({ fork: handle }) names its origin without
  // exposing the raw session id to the script.
  var handleRefs = new WeakMapCtor();

  var api = {
    args: null,

    session: async function session(opts) {
      var path = currentPath;
      var seq = nextSeq(path, 'session');
      var forkFromRef;
      if (opts !== undefined && opts !== null && opts.fork !== undefined) {
        forkFromRef = apply(weakGet, handleRefs, [opts.fork]);
        if (forkFromRef === undefined) {
          throw codedError(E.INVALID_STATE, 'session({ fork }) expects a session handle from api.session()');
        }
      }
      var opened = await callHost({
        type: 'op',
        op: 'sessionOpen',
        path: path,
        seq: seq,
        requestedId: opts == null ? undefined : opts.id,
        requestedName: opts == null ? undefined : opts.name,
        forkFromRef: forkFromRef,
        // Story 55.3: carried verbatim — validation is the host's
        // (serialization-boundary discipline: the isolate only transports).
        engine: opts == null ? undefined : opts.engine,
        // 2026-10 unattended-mode change: same discipline — transport only.
        permissionMode: opts == null ? undefined : opts.permissionMode,
        // Story 61.12: the fork point — same discipline, transport only.
        at: opts == null ? undefined : opts.at,
      });
      var ref = opened.ref;
      var handle = {
        // Identity uses the CALL SITE's path/seq, not the session's.
        prompt: async function prompt(text) {
          var callPath = currentPath;
          var callSeq = nextSeq(callPath, 'prompt');
          return await callHost({ type: 'op', op: 'prompt', path: callPath, seq: callSeq, ref: ref, text: text });
        },
        saveAs: async function saveAs(name) {
          var callPath = currentPath;
          var callSeq = nextSeq(callPath, 'bind');
          await callHost({ type: 'op', op: 'sessionSaveAs', ref: ref, path: callPath, seq: callSeq, name: name });
        },
        release: async function release() {
          var callPath = currentPath;
          var callSeq = nextSeq(callPath, 'release');
          await callHost({ type: 'op', op: 'sessionRelease', ref: ref, path: callPath, seq: callSeq });
        },
      };
      apply(weakSet, handleRefs, [handle, ref]);
      return handle;
    },

    run: async function run(name, args) {
      var path = currentPath;
      var seq = nextSeq(path, 'child');
      var plain = toPlainData(args === undefined ? null : args, 'args', new SetCtor());
      return await callHost({ type: 'op', op: 'runScript', path: path, seq: seq, name: name, args: plain });
    },

    readProjectFile: async function readProjectFile(relPath) {
      var path = currentPath;
      var seq = nextSeq(path, 'projectFile');
      return await callHost({ type: 'op', op: 'readProjectFile', path: path, seq: seq, relPath: StringCtor(relPath) });
    },

    // wait-all (contract ⓐ-2): every branch settles before the verdict.
    parallel: async function parallel(branches) {
      var path = currentPath;
      var parallelIdx = nextSeq(path, 'parallel');
      post(markTimer({ type: 'parallelOpen', path: path, index: parallelIdx, count: branches.length }));
      // parallel() sends no request, yet the parent rests on this line from
      // here on — and a branch with no request of its own shows it (#10).
      try {
        markSite(path);
      } catch (ignoredSite) { /* no position this time */ }
      // RU-14 #14: a branch lambda that throws synchronously becomes that
      // branch's rejection, never an escape from the map.
      // PromiseFront as the receiver: elements are promises of this runtime,
      // so the species fast path stays native (no extra jobs).
      var settled = await apply(promiseAllSettled, PromiseFront, [
        branches.map(function (fn, i) {
          try {
            siteLive[path + '.p' + parallelIdx + 'b' + i] = true;
            // A branch opened on a live path has no record to replay (#11).
            if (livePaths[path]) livePaths[path + '.p' + parallelIdx + 'b' + i] = true;
            return runWithPath(path + '.p' + parallelIdx + 'b' + i, function () {
              // carryThenable: a branch lambda returning a foreign thenable
              // directly must assimilate on ITS path too (12th #1).
              return apply(promiseResolve, PromiseFront, [carryThenable(fn())]);
            });
          } catch (err) {
            return apply(promiseReject, PromiseCtor, [err]);
          }
        }),
      ]);
      var fulfilled = [];
      for (var i = 0; i < settled.length; i++) if (settled[i].status === 'fulfilled') defineValue(fulfilled, fulfilled.length, i);
      post({ type: 'parallelSettled', path: path, index: parallelIdx, count: branches.length, fulfilled: fulfilled });
      dropBranchSites(path + '.p' + parallelIdx + 'b');
      var failures = [];
      for (var j = 0; j < settled.length; j++) {
        var entry = settled[j];
        if (entry.status === 'rejected') {
          var reason = entry.reason;
          var opIds = collectOpIds(reason);
          // Defensive reads, like errorFields: a throwing accessor on the
          // branch's own error must not replace the aggregate verdict
          // (12th verify #5).
          var reasonCode;
          try {
            var rawCode = reason == null ? undefined : reason.code;
            if (typeof rawCode === 'string' || (typeof rawCode === 'number' && numIsFinite(rawCode))) reasonCode = rawCode;
          } catch (ignoredCode) { /* no code */ }
          var reasonMessage;
          try {
            reasonMessage = reason instanceof ErrorCtor ? StringCtor(reason.message) : StringCtor(reason);
          } catch (ignoredMessage) {
            reasonMessage = 'branch failure could not be described';
          }
          var failure = { index: j, code: reasonCode, message: reasonMessage };
          if (opIds.length > 0) defineValue(failure, 'opIds', opIds);
          defineValue(failures, failures.length, failure);
        }
      }
      if (failures.length > 0) {
        var parts = [];
        for (var k = 0; k < failures.length; k++) defineValue(parts, k, 'branch ' + failures[k].index + ': ' + failures[k].message);
        var err = codedError(E.PARALLEL_BRANCH_FAILURE, 'parallel branch failure — ' + apply(arrayJoin, parts, ['; ']));
        defineValue(err, 'failures', failures);
        throw err;
      }
      var values = [];
      for (var v = 0; v < settled.length; v++) defineValue(values, v, settled[v].value);
      return values;
    },

    log: function log(message) {
      post({ type: 'log', path: currentPath, message: StringCtor(message) });
    },
  };

  // ------------------------------------------------------------------ script
  // Sanitized description of a thrown value: each field is read defensively
  // and reduced to a primitive the outbound encoder can always serialize —
  // the description must never be the reason a run stays open (12th #3).
  function errorFields(err) {
    var code;
    try {
      var raw = err === null || err === undefined ? undefined : err.code;
      if (typeof raw === 'string') code = raw;
      else if (typeof raw === 'number' && numIsFinite(raw)) code = raw;
    } catch (ignored) { /* a throwing accessor yields no code */ }
    var message;
    try {
      message = err instanceof ErrorCtor ? StringCtor(err.message) : StringCtor(err);
    } catch (ignored2) {
      message = 'script error could not be described';
    }
    var opIds;
    try {
      opIds = collectOpIds(err);
    } catch (ignored3) {
      opIds = [];
    }
    return { code: code, error: message, escapedOpIds: opIds };
  }

  async function runScript(source, loweredBody, loweringError) {
    // false until the script body is invoked: a failure before that (syntax,
    // transform) ran nothing; one after it ended a script that DID run.
    var ran = false;
    try {
      // The pre-54.4 evaluation shape, compiled first on the ORIGINAL text:
      // syntax errors keep V8's own wording (54.2 contract ⑷ — a static
      // import is "Cannot use import statement outside a module"). The
      // runtime's own compiles use the CAPTURED Function — the global slot
      // is the defined code-generation error (12th #2).
      new RealFunction('api', 'return (async () => { ' + source + '\n })();');
      if (loweredBody === null) throw new ErrorCtor('script transform failed: ' + loweringError);
      var fn = new RealFunction('api', '__hammocSite', loweredBody);
      ran = true;
      var value = await fn(api, siteTracker);
      // RU-14 #16: the RETURN boundary enforces the plain-JSON rule too.
      post({ type: 'done', value: toPlainData(value === undefined ? null : value, 'return value', new SetCtor()) });
    } catch (err) {
      var f = errorFields(err);
      try {
        post({ type: 'scriptError', code: f.code, error: f.error, escapedOpIds: f.escapedOpIds, phase: ran ? 'run' : 'compile' });
      } catch (reportErr) {
        // Last resort — constant primitives. The fields above are already
        // sanitized; this line exists so the terminal report can never be
        // lost to its own encoding (12th #3).
        post({ type: 'scriptError', error: 'script error could not be reported', escapedOpIds: [], phase: ran ? 'run' : 'compile' });
      }
    }
  }

  // What each flow recorded (RU-14.2 v2 #11, verify10·verify11 신규-A): the
  // host counts every call, parallel and time/random family per flow key —
  // a path's body under the path, a timer flow under path|flow id.
  function loadReplayCounts(counts) {
    var paths = objKeys(counts);
    for (var i = 0; i < paths.length; i++) {
      var src = counts[paths[i]];
      if (!src || typeof src !== 'object') continue;
      var dst = objCreate(null);
      var kinds = objKeys(src);
      for (var k = 0; k < kinds.length; k++) if (typeof src[kinds[k]] === 'number') dst[kinds[k]] = src[kinds[k]];
      replayCounts[paths[i]] = dst;
    }
  }

  // The script-clock times of each timer flow's records, ascending
  // (verify12·verify13 신규-A).
  function loadReplayElapsed(times) {
    var keys = objKeys(times);
    for (var i = 0; i < keys.length; i++) {
      var src = times[keys[i]];
      if (!src || typeof src.length !== 'number') continue;
      var dst = [];
      for (var k = 0; k < src.length; k++) {
        if (typeof src[k] !== 'number' || !numIsFinite(src[k])) break;
        defineValue(dst, dst.length, src[k]);
      }
      replayElapsed[keys[i]] = dst;
    }
  }

  // ----------------------------------------------------------------- ingress
  return function deliver(kind, a, b, c, d) {
    if (kind === 'start') {
      // a: original source · b: lowered body | null · c: lowering error ·
      // d: JSON { args, preload, replayCounts, replayElapsed }
      var init = jsonParse(d);
      api.args = init.args === undefined ? null : init.args;
      var keys = objKeys(init.preload || {});
      for (var i = 0; i < keys.length; i++) preload[keys[i]] = init.preload[keys[i]];
      loadReplayCounts(init.replayCounts || {});
      loadReplayElapsed(init.replayElapsed || {});
      clockStart = hostClock();
      runScript(a, b, c);
    } else if (kind === 'opResult') {
      // a: op id · b: value JSON | undefined · c: error code | undefined ·
      // d: error message | undefined (present = rejection)
      var pending = pendingOps[a];
      if (!pending) return;
      delete pendingOps[a];
      // Once the pending entry is claimed, the call MUST settle: a failure
      // while building the delivery (a sabotaged prototype, a parse error)
      // becomes the call's rejection, never a silently lost await (12th #4).
      try {
        if (d !== undefined) {
          var err = new ErrorCtor(d);
          defineValue(err, 'code', c);
          // Tagged with its op (non-enumerable) so an escaping error can name
          // the call (RU-14 3rd-pass #3).
          objDefine(err, '__hammocOpId', { value: a, enumerable: false });
          pending.reject(err);
        } else {
          pending.resolve(b === undefined ? undefined : jsonParse(b));
        }
      } catch (deliverErr) {
        pending.reject(codedError(
          E.INVALID_STATE,
          'op result delivery failed: ' + (deliverErr instanceof ErrorCtor ? deliverErr.message : StringCtor(deliverErr)),
        ));
      }
      // One call fewer in flight: the virtual clock may move again (#11).
      armVirtualPump();
    } else if (kind === 'pathLive') {
      // a: the logical path the host now answers live (RU-14.2 v2 #11).
      if (typeof a === 'string') goLive(a);
    } else if (kind === 'timer') {
      // A synchronous throw out of a timer callback was an uncaught exception
      // that crashed the pre-54.4 container; it is reported as such (the
      // container exits) instead of escaping this call, whose exceptions the
      // container reads as floating rejections.
      try {
        fireTimer(a);
      } catch (err) {
        return 'crash:' + errorFields(err).error;
      }
    }
    return undefined;
  };
})();
`;

/** Wraps the LOWERED bootstrap program so esbuild's hoisted helpers (and the
 * `Promise` they name) are closure-local — a script cannot reach or replace
 * the runtime's own async machinery through globals. */
export function bootstrapScript(loweredBootstrap: string): string {
  return `(function () {
var Promise = globalThis.Promise;
${loweredBootstrap}
return __hammocDeliver;
})()`;
}
