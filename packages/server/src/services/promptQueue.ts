import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

/**
 * PromptQueue — a manually-driven `AsyncIterable<SDKUserMessage>` that backs the
 * persistent SDK stream (Epic 38, Story 38.1).
 *
 * The single-shot `query(string)` closed its input/control channel at the first
 * `result`, so post-result hooks and two-way interaction were impossible. The fix
 * is to hand `query()` a prompt that STAYS OPEN for the whole session: this queue.
 *
 * It generalizes the never-yielding bootstrap prompt in `accountInfoService`
 * (`pendingPrompt`) into a queue with backpressure:
 *  - `push(msg)` enqueues a user message; if the consumer is parked awaiting the
 *    next input, it resolves immediately.
 *  - Between turns `next()` returns a still-pending promise (NOT `{ done: true }`).
 *    That "not done, just waiting" state is exactly what keeps the control channel
 *    — and the underlying engine process — alive across turns.
 *  - `close()` ends the stream (session end / abort). Only then does `next()`
 *    resolve `{ done: true }`.
 *
 * The SDK holds a single iterator and calls `next()` sequentially (one pending
 * call at a time), so a single-slot waiter is sufficient.
 */
export class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private readonly queued: SDKUserMessage[] = [];
  private waiter: ((result: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;

  /** Enqueue the next turn's user message (or wake a parked consumer with it). */
  push(message: SDKUserMessage): void {
    if (this.closed) return;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve({ value: message, done: false });
    } else {
      this.queued.push(message);
    }
  }

  /** End the stream — the parked consumer (if any) unblocks with `done: true`. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve(doneResult());
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: (): Promise<IteratorResult<SDKUserMessage>> => {
        if (this.queued.length > 0) {
          return Promise.resolve({ value: this.queued.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve(doneResult());
        }
        // Park until the next push() / close(). Never yields `done` here — this is
        // the idle-between-turns state that holds the persistent stream open.
        return new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
          this.waiter = resolve;
        });
      },
      // The SDK may unwind the prompt iterator on teardown; treat it as a close.
      return: (): Promise<IteratorResult<SDKUserMessage>> => {
        this.close();
        return Promise.resolve(doneResult());
      },
    };
  }
}

/** `{ done: true }` result — value is never read by the SDK on a done step. */
function doneResult(): IteratorResult<SDKUserMessage> {
  return { value: undefined as unknown as SDKUserMessage, done: true };
}
