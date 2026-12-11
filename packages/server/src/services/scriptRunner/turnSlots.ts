/**
 * Shared concurrent-turn semaphore (Story 52.4, AC4 — contract §동시성 계약
 * "전역 상한은 신설이다" resolved).
 *
 * Unit = turns in flight, exactly the 52.1 instance-internal semaphore's unit
 * — only engine turns occupy slots; a parent awaiting parallel()/run() holds
 * none (the contract's "parent yields its slot while waiting"), so cap 1
 * cannot deadlock even across a parent/child tree. What changes in 52.4 is
 * the semaphore's OWNERSHIP: instance-private → this shared object, so N
 * instances (trees included — the registry's runnerOptions propagation
 * carries the same object to every child) together never exceed the cap.
 *
 * Sharing follows the sharedSessionOwnershipLedger precedent (52.2): the
 * module-shared singleton below is the production server-global default;
 * tests inject a fresh TurnSlots per scenario via ScriptRunnerOptions.
 */
import { DEFAULT_CONCURRENCY_CAP } from './policy.js';

export class TurnSlots {
  /** Observation counter (tests/diagnostics): high-water mark of slots held
   * concurrently across every consumer of this object. */
  maxInUse = 0;

  private inUse = 0;
  private waiters: Array<() => void> = [];

  constructor(readonly cap: number = DEFAULT_CONCURRENCY_CAP) {}

  get slotsInUse(): number {
    return this.inUse;
  }

  /** Take a slot, waiting in line when all are held. An aborted `signal`
   * takes the waiter out of the line (RU-14.1 v2 #7) and rejects with the
   * signal's reason — a stopped run must not hold its prompt, handle and
   * runner in the queue until some slot frees. `onQueued` is told when the
   * prompt actually lines up (every slot held) — never for a slot taken at
   * once — so the caller can say it waits (RU-14.1 v2 #13). */
  acquire(signal?: AbortSignal, onQueued?: () => void): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.inUse < this.cap) {
      this.take();
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(signal!.reason);
      };
      const waiter = () => {
        signal?.removeEventListener('abort', onAbort);
        this.take();
        resolve();
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      onQueued?.();
    });
  }

  release(): void {
    this.inUse--;
    const next = this.waiters.shift();
    if (next) next();
  }

  private take(): void {
    this.inUse++;
    if (this.inUse > this.maxInUse) this.maxInUse = this.inUse;
  }
}

/** The module-shared default — the SERVER-GLOBAL concurrent-turn cap. Tests
 * inject their own TurnSlots per scenario via ScriptRunnerOptions. */
export const sharedTurnSlots = new TurnSlots();
