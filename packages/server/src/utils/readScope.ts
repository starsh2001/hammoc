/**
 * One read's shared look at what it reads more than once (Story 66.3 · ISSUE-179).
 *
 * A project-list read judges every project's records, and one guarded settings read judges the
 * same path again and again (the settle, `ensure`, `read`, the write after it): each of those
 * reads the move journals, spells the same paths on disk and asks whether a move holds the same
 * record folder. Inside one read those answers are shared:
 *
 * - **loads** (`onceInReadScope`) — read once for the whole read: the move journals. A move
 *   finishing mid-read keeps the state the read began with, as if the read had run a moment
 *   earlier; work that changes the journals runs outside the scope (`outsideReadScope`).
 * - **judgments** (`judgedInReadScope`) — worked out once until the slug records change: a
 *   path's spelling on disk, whether a move holds a record folder. Every change of a slug record
 *   drops them (`forgetReadScopeJudgments`, from `forgetSettledSlugRecords`) — in every read open
 *   at that moment — so a judgment after a write is made afresh. They never change what is
 *   judged, only how often.
 *
 * The scope is that one read's, never shared across reads: a later read looks afresh and never
 * misses a write that finished before it began. A read nested in another joins it. Work a read
 * starts and leaves running inherits the scope, but the scope closes when the read ends: what
 * such work reads after that is read afresh. Outside a scope everything is read every time.
 *
 * Kept in utils, apart from the services that use it, so the path spelling here and the journal
 * look of the services share one scope without importing each other.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

interface ReadScope {
  /** Closed once the read that opened it ends: work it left running reads afresh from then on. */
  open: boolean;
  loads: Map<string, Promise<unknown>>;
  judgments: Map<string, { generation: number; value: unknown }>;
}

const scope = new AsyncLocalStorage<ReadScope>();

/** Bumped by every change of a slug record: a judgment made before it is made again. */
let judgmentGeneration = 0;

/**
 * Run `fn` as one read (nested calls join the outer one). Work `fn` starts and leaves running
 * inherits the scope, which closes when `fn` ends.
 */
export async function withReadScope<T>(fn: () => Promise<T>): Promise<T> {
  const outer = scope.getStore();
  if (outer?.open) return fn();
  const store: ReadScope = { open: true, loads: new Map(), judgments: new Map() };
  return scope.run(store, async () => {
    try {
      return await fn();
    } finally {
      store.open = false;
    }
  });
}

/** Run `fn` outside any read — work that changes what reads share reads it afresh. */
export function outsideReadScope<T>(fn: () => T): T {
  return scope.exit(fn);
}

/** Whether this runs inside an open read. */
export function inReadScope(): boolean {
  return scope.getStore()?.open === true;
}

/** `load()` once per key inside a read; outside one, every time. */
export function onceInReadScope<T>(key: string, load: () => Promise<T>): Promise<T> {
  const store = scope.getStore();
  if (!store?.open) return load();
  let seen = store.loads.get(key) as Promise<T> | undefined;
  if (!seen) {
    seen = load();
    store.loads.set(key, seen);
  }
  return seen;
}

/**
 * `judge()` once per key inside a read until the slug records change; outside one, every time.
 * A judgment that throws (or whose promise rejects) is not kept: the next ask judges again.
 */
export function judgedInReadScope<T>(key: string, judge: () => T): T {
  const store = scope.getStore();
  if (!store?.open) return judge();
  const kept = store.judgments.get(key);
  if (kept && kept.generation === judgmentGeneration) return kept.value as T;
  const value = judge();
  const entry = { generation: judgmentGeneration, value: value as unknown };
  store.judgments.set(key, entry);
  if (value instanceof Promise) {
    value.catch(() => {
      if (store.judgments.get(key) === entry) store.judgments.delete(key);
    });
  }
  return value;
}

/** A slug record changed: every judgment made before is made again, in every read open now. */
export function forgetReadScopeJudgments(): void {
  judgmentGeneration++;
}

// ── builds that may be reused ──

interface BuildWatch {
  reusable: boolean;
}

const buildWatch = new AsyncLocalStorage<BuildWatch>();

/**
 * Run `fn` — the making of a result a later read may reuse — and tell whether anything it read
 * met an error or a state its reuse check cannot see (`markNotReusable`). A watch nested in
 * another passes such a mark on to it: what the outer result was made of was not sound either.
 */
export async function watchReusable<T>(fn: () => Promise<T>): Promise<{ value: T; reusable: boolean }> {
  const outer = buildWatch.getStore();
  const watch: BuildWatch = { reusable: true };
  try {
    const value = await buildWatch.run(watch, fn);
    return { value, reusable: watch.reusable };
  } finally {
    if (!watch.reusable && outer) outer.reusable = false;
  }
}

/**
 * What is being made met an error, something unreadable, or a state a reuse check cannot see
 * (a move holding the record): it is made again at the next read, as before — not reused.
 * Nothing outside {@link watchReusable}.
 */
export function markNotReusable(): void {
  const watch = buildWatch.getStore();
  if (watch) watch.reusable = false;
}
