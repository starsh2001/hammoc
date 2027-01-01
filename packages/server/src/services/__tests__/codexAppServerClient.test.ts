import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import {
  CodexAppServerClient,
  CodexRpcError,
  type CodexChildLike,
  type CodexRpcNotification,
} from '../codexAppServerClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Redacted wire lines from the 41.1/41.3 live captures (see fixtures/codex/README.md)
const WIRE_LINES = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'codex', 'appserver-wire-lines.jsonl'), 'utf8')
  .trim()
  .split(/\r?\n/);

/** Fake child process: exposes the writable stdin the client writes to and
 *  lets tests feed stdout bytes in arbitrary chunkings. */
class FakeChild extends EventEmitter implements CodexChildLike {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 4242;
  killed = false;
  written: string[] = [];
  private stdinBuf = '';

  constructor() {
    super();
    this.stdin.on('data', (d: Buffer) => {
      this.stdinBuf += d.toString();
      let nl: number;
      while ((nl = this.stdinBuf.indexOf('\n')) >= 0) {
        this.written.push(this.stdinBuf.slice(0, nl));
        this.stdinBuf = this.stdinBuf.slice(nl + 1);
      }
    });
  }

  kill(): boolean {
    this.killed = true;
    this.emit('exit', null, 'SIGKILL');
    return true;
  }

  /** Feed raw bytes to the client's stdout reader. */
  feed(text: string): void {
    this.stdout.write(text);
  }

  /** Last JSON message the client wrote to stdin. */
  lastWritten(): Record<string, unknown> {
    return JSON.parse(this.written[this.written.length - 1]) as Record<string, unknown>;
  }

  writtenJson(): Array<Record<string, unknown>> {
    return this.written.map((w) => JSON.parse(w) as Record<string, unknown>);
  }
}

/** Start a client against a fake child, answering the initialize handshake. */
async function startClient(): Promise<{ client: CodexAppServerClient; child: FakeChild }> {
  const child = new FakeChild();
  const client = new CodexAppServerClient({
    binaryPath: 'codex.cmd',
    cwd: 'D:\\work',
    spawnFn: () => child,
  });
  const started = client.start();
  // Answer the initialize request (id from the written line)
  await vi.waitFor(() => {
    expect(child.written.length).toBeGreaterThan(0);
  });
  const init = child.writtenJson()[0];
  expect(init.method).toBe('initialize');
  child.feed(JSON.stringify({ id: init.id, result: { userAgent: 'test' } }) + '\n');
  await started;
  return { client, child };
}

describe('CodexAppServerClient', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('runs the initialize → initialized handshake', async () => {
    const { child } = await startClient();
    const msgs = child.writtenJson();
    expect(msgs[0].method).toBe('initialize');
    expect(msgs[1]).toEqual({ method: 'initialized' });
  });

  it.each(['ENOENT', 'EACCES'])('settles failed spawn %s without an uncaught process error', async (code) => {
    const child = new FakeChild();
    Object.assign(child, { pid: undefined });
    const client = new CodexAppServerClient({ binaryPath: 'codex.cmd', cwd: 'D:\\work', spawnFn: () => child });
    const outcome = client.start().then(() => undefined, (err: Error) => err);
    const exited = client.waitForExit();
    const failure = Object.assign(new Error(`spawn codex ${code}`), { code });

    try {
      expect(() => child.emit('error', failure)).not.toThrow();
      expect(await outcome).toBe(failure);
      await expect(exited).resolves.toBe(true);
      expect(client.hasExited()).toBe(true);
      expect(client.getExitInfo()).toEqual({ code: null, signal: null });
      await expect(client.request('turn/start', {})).rejects.toThrow(/not running/);
      await client.shutdown();
      expect(child.killed).toBe(false);
    } finally {
      child.emit('exit', 0, null);
      await outcome;
    }
    expect(client.getExitInfo()).toEqual({ code: null, signal: null });
  });

  it('keeps a spawned process live until actual exit after a process error', async () => {
    const { client, child } = await startClient();
    const request = client.request('thread/resume', { threadId: 'main' });
    const failure = new Error('kill EPERM');
    let exitObserved = false;
    const exited = client.waitForExit().then(() => { exitObserved = true; });

    expect(() => child.emit('error', failure)).not.toThrow();
    await expect(request).rejects.toBe(failure);
    expect(client.hasExited()).toBe(false);
    expect(exitObserved).toBe(false);
    child.emit('exit', 1, null);
    await exited;
    expect(client.getExitInfo()).toEqual({ code: 1, signal: null });
  });

  it('places config overrides after app-server as -c pairs', async () => {
    const child = new FakeChild();
    const spawnFn = vi.fn(() => child);
    const client = new CodexAppServerClient({
      binaryPath: 'codex.cmd',
      cwd: 'D:\\work',
      spawnFn,
      configOverrides: ['agents.max_concurrent_threads_per_session=5'],
    });
    void client.start().catch(() => {});
    expect(spawnFn).toHaveBeenCalledWith('codex.cmd', 'D:\\work', [
      'app-server', '-c', 'agents.max_concurrent_threads_per_session=5',
    ]);
    child.emit('exit', 0, null);
  });

  describe('NDJSON framing', () => {
    it('parses partial lines split across chunks', async () => {
      const { client, child } = await startClient();
      const seen: CodexRpcNotification[] = [];
      client.onNotification((n) => seen.push(n));

      const line = JSON.stringify({ method: 'turn/started', params: { threadId: 't1' } }) + '\n';
      child.feed(line.slice(0, 10));
      expect(seen).toHaveLength(0); // incomplete line — nothing dispatched yet
      child.feed(line.slice(10));
      expect(seen).toHaveLength(1);
      expect(seen[0].method).toBe('turn/started');
    });

    it('parses multiple lines arriving in one chunk', async () => {
      const { client, child } = await startClient();
      const seen: CodexRpcNotification[] = [];
      client.onNotification((n) => seen.push(n));

      child.feed(
        JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: 'a' } }) +
          '\n' +
          JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: 'b' } }) +
          '\n'
      );
      expect(seen.map((n) => (n.params as { delta: string }).delta)).toEqual(['a', 'b']);
    });

    it('survives non-JSON lines', async () => {
      const { client, child } = await startClient();
      const seen: CodexRpcNotification[] = [];
      client.onNotification((n) => seen.push(n));

      child.feed('this is not json\n' + JSON.stringify({ method: 'turn/completed', params: {} }) + '\n');
      expect(seen).toHaveLength(1);
    });

    it('parses every captured wire line without throwing (live fixture sweep)', async () => {
      const { client, child } = await startClient();
      const seen: CodexRpcNotification[] = [];
      client.onNotification((n) => seen.push(n));
      client.setServerRequestHandler(() => true); // swallow approval requests

      for (const line of WIRE_LINES) child.feed(line + '\n');
      // Fixture contains v2 notifications; the legacy codex/event/* line is filtered
      expect(seen.length).toBeGreaterThan(5);
      expect(seen.every((n) => !n.method.startsWith('codex/event/'))).toBe(true);
    });
  });

  describe('request correlation', () => {
    it('correlates responses by id', async () => {
      const { client, child } = await startClient();

      const p1 = client.request('thread/start', { cwd: 'D:\\a' });
      const p2 = client.request('thread/resume', { threadId: 't9' });
      const [m1, m2] = child.writtenJson().slice(-2);

      // Answer out of order — correlation must still hold
      child.feed(JSON.stringify({ id: m2.id, result: { thread: { id: 't9' } } }) + '\n');
      child.feed(JSON.stringify({ id: m1.id, result: { thread: { id: 't1' } } }) + '\n');

      await expect(p2).resolves.toEqual({ thread: { id: 't9' } });
      await expect(p1).resolves.toEqual({ thread: { id: 't1' } });
    });

    it('rejects with CodexRpcError carrying the raw error object', async () => {
      const { client, child } = await startClient();

      const p = client.request('turn/start', { threadId: 't1' });
      const m = child.lastWritten();
      child.feed(
        JSON.stringify({
          id: m.id,
          error: { code: -32000, message: '{"detail":"The model is not supported"}' },
        }) + '\n'
      );

      await expect(p).rejects.toBeInstanceOf(CodexRpcError);
      await expect(p).rejects.toMatchObject({
        rpcError: { code: -32000, message: '{"detail":"The model is not supported"}' },
      });
    });

    it('times out an unanswered request', async () => {
      const { client } = await startClient();
      await expect(client.request('thread/start', {}, 50)).rejects.toThrow(/timed out/);
    });

    it('rejects pending requests when the process exits', async () => {
      const { client, child } = await startClient();
      const p = client.request('thread/start', {});
      child.emit('exit', 1, null);
      await expect(p).rejects.toThrow(/exited before answering/);
      expect(client.hasExited()).toBe(true);
      expect(client.getExitInfo()).toEqual({ code: 1, signal: null });
    });

    it('rejects new requests after exit', async () => {
      const { client, child } = await startClient();
      child.emit('exit', 0, null);
      await expect(client.request('turn/start', {})).rejects.toThrow(/not running/);
    });
  });

  describe('ServerRequest dispatch', () => {
    it('dispatches to the handler and forwards its answer', async () => {
      const { client, child } = await startClient();
      client.setServerRequestHandler((req) => {
        expect(req.method).toBe('item/commandExecution/requestApproval');
        client.respond(req.id, { decision: 'accept' });
        return true;
      });

      child.feed(
        JSON.stringify({
          id: 0,
          method: 'item/commandExecution/requestApproval',
          params: { itemId: 'call_1', command: 'echo hi', cwd: 'D:\\w' },
        }) + '\n'
      );

      const answer = child.lastWritten();
      expect(answer).toEqual({ id: 0, result: { decision: 'accept' } });
    });

    it('auto-answers an unhandled ServerRequest with a JSON-RPC error (never pending)', async () => {
      const { child } = await startClient();
      // No handler installed at all
      child.feed(JSON.stringify({ id: 7, method: 'item/tool/call', params: {} }) + '\n');

      const answer = child.lastWritten();
      expect(answer.id).toBe(7);
      expect(answer.error).toMatchObject({ code: -32601 });
    });

    it('auto-answers when the handler declines (returns false)', async () => {
      const { client, child } = await startClient();
      client.setServerRequestHandler(() => false);
      child.feed(JSON.stringify({ id: 8, method: 'account/chatgptAuthTokens/refresh', params: {} }) + '\n');

      const answer = child.lastWritten();
      expect(answer.id).toBe(8);
      expect(answer.error).toBeDefined();
    });

    it('auto-answers when the handler throws', async () => {
      const { client, child } = await startClient();
      client.setServerRequestHandler(() => {
        throw new Error('boom');
      });
      child.feed(JSON.stringify({ id: 9, method: 'item/tool/requestUserInput', params: {} }) + '\n');

      const answer = child.lastWritten();
      expect(answer.id).toBe(9);
      expect(answer.error).toBeDefined();
    });
  });

  describe('notification channel filtering', () => {
    it('drops the legacy codex/event/* mirror (v2-only consumption)', async () => {
      const { client, child } = await startClient();
      const seen: string[] = [];
      client.onNotification((n) => seen.push(n.method));

      child.feed(JSON.stringify({ method: 'codex/event/agent_message_delta', params: {} }) + '\n');
      child.feed(JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: 'x' } }) + '\n');
      child.feed(JSON.stringify({ method: 'codex/event/task_complete', params: {} }) + '\n');

      expect(seen).toEqual(['item/agentMessage/delta']);
    });

    it('keeps dispatching to other handlers when one throws', async () => {
      const { client, child } = await startClient();
      const seen: string[] = [];
      client.onNotification(() => {
        throw new Error('handler bug');
      });
      client.onNotification((n) => seen.push(n.method));

      child.feed(JSON.stringify({ method: 'turn/completed', params: {} }) + '\n');
      expect(seen).toEqual(['turn/completed']);
    });
  });

  describe('shutdown', () => {
    it('closes stdin and resolves when the process exits within grace', async () => {
      const { client, child } = await startClient();
      child.stdin.on('finish', () => child.emit('exit', 0, null));

      await client.shutdown();
      expect(client.hasExited()).toBe(true);
      expect(client.getExitInfo()?.code).toBe(0);
      expect(child.killed).toBe(false); // graceful — no kill needed
    });

    it('is a no-op when already exited', async () => {
      const { client, child } = await startClient();
      child.emit('exit', 0, null);
      await client.shutdown(); // must not throw or hang
      expect(client.hasExited()).toBe(true);
    });

    it('drops an approval answer written during the shutdown grace (no write after end — RU-08 v2 #5)', async () => {
      const { client, child } = await startClient();
      const write = vi.spyOn(child.stdin, 'write');
      const done = client.shutdown(); // stdin ended, process still alive (grace)
      expect(client.hasExited()).toBe(false);
      client.respond(7, { decision: 'accept' });
      client.respondError(8, -32000, 'denied');
      expect(write).not.toHaveBeenCalled();
      child.emit('exit', 0, null);
      await done;
    });

    it('handles async stdin errors instead of letting them escape (RU-08 v2 #5)', async () => {
      const { child } = await startClient();
      expect(child.stdin.listenerCount('error')).toBeGreaterThan(0);
      expect(() => child.stdin.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }))).not.toThrow();
    });
  });
});

describe('CodexAppServerClient — oversized lines (2026-09-13 outage, part 2)', () => {
  /** Issue a request and capture its wire id. */
  async function issueRequest(
    client: CodexAppServerClient,
    child: FakeChild,
    method: string
  ): Promise<{ promise: Promise<unknown>; id: unknown }> {
    const promise = client.request(method, { threadId: 'big' });
    await vi.waitFor(() => {
      expect(child.writtenJson().some((m) => m.method === method)).toBe(true);
    });
    const id = child.writtenJson().find((m) => m.method === method)!.id;
    return { promise, id };
  }

  /** A >8MB response line: the resume echo shape with a monster turns array. */
  function giantResumeLine(id: unknown): string {
    const turns = new Array(1200).fill('x'.repeat(10_000));
    return (
      JSON.stringify({ id, result: { thread: { id: 'big', turns }, model: 'gpt-5.3-codex' } }) + '\n'
    );
  }

  it('parses a giant resume echo off the loop, prunes turns, keeps the scalar fields', async () => {
    const { client, child } = await startClient();
    const { promise, id } = await issueRequest(client, child, 'thread/resume');

    const line = giantResumeLine(id);
    expect(line.length).toBeGreaterThan(8 * 1024 * 1024);
    // Feed in 1MB chunks — also exercises the O(n) framing on a many-chunk line.
    for (let i = 0; i < line.length; i += 1 << 20) child.feed(line.slice(i, i + (1 << 20)));

    const rs = (await promise) as { thread: { id: string; turns: unknown[] }; model: string };
    expect(rs.thread.id).toBe('big');
    expect(rs.model).toBe('gpt-5.3-codex');
    expect(rs.thread.turns).toEqual([]); // pruned in the worker — never held on the main thread
  }, 20_000);

  it('delivers a giant NOTIFICATION intact — only responses are pruned (RU-08 v2 #7)', async () => {
    const { client, child } = await startClient();
    const seen: CodexRpcNotification[] = [];
    client.onNotification((n) => seen.push(n));
    const result = 'A'.repeat(9 * 1024 * 1024); // a huge generated image's base64
    const items = new Array(150).fill('i');
    child.feed(
      JSON.stringify({
        method: 'item/completed',
        params: { threadId: 't', item: { type: 'imageGeneration', id: 'ig', result, items } },
      }) + '\n'
    );
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 15_000 });
    const item = (seen[0].params as { item: { result: string; items: unknown[] } }).item;
    expect(item.result.length).toBe(result.length);
    expect(item.items).toHaveLength(150);
  }, 20_000);

  it('preserves wire order: a notification behind the giant line dispatches after the response', async () => {
    const { client, child } = await startClient();
    const order: string[] = [];
    client.onNotification((n) => order.push(`notif:${n.method}`));
    const { promise, id } = await issueRequest(client, child, 'thread/resume');
    const resolved = promise.then(() => order.push('response'));

    child.feed(giantResumeLine(id) + JSON.stringify({ method: 'turn/started', params: {} }) + '\n');

    await resolved;
    await vi.waitFor(() => expect(order).toHaveLength(2));
    expect(order).toEqual(['response', 'notif:turn/started']);
  }, 20_000);

  it('small lines after the giant queue drains go back to synchronous dispatch', async () => {
    const { client, child } = await startClient();
    const seen: CodexRpcNotification[] = [];
    client.onNotification((n) => seen.push(n));
    const { promise, id } = await issueRequest(client, child, 'thread/resume');
    child.feed(giantResumeLine(id));
    await promise;
    await new Promise((r) => setImmediate(r)); // let the queue's finally drain

    child.feed(JSON.stringify({ method: 'turn/started', params: {} }) + '\n');
    expect(seen).toHaveLength(1); // no await — inline dispatch restored
  }, 20_000);
});

describe('CodexAppServerClient — first launches in a fresh CODEX_HOME (RU-08 v2 #35)', () => {
  const STATE_FAILURE =
    'Error: failed to initialize sqlite state runtime under /home/u/.codex: failed to initialize state runtime at /home/u/.codex\n';
  let homeSeq = 0;
  /** A home no earlier test has primed (the gate is per server process). */
  const freshHome = () => path.join('D:\\homes', `h${process.pid}-${++homeSeq}-${Date.now()}`);

  /** Fake that answers initialize itself; exits 0 on stdin EOF unless told otherwise. */
  function autoChild(opts: { answer?: boolean; exitOnEof?: boolean } = {}): FakeChild {
    const child = new FakeChild();
    const { answer = true, exitOnEof = true } = opts;
    child.stdin.on('data', () => {
      const init = child.writtenJson().find((m) => m.method === 'initialize');
      if (answer && init && !child.writtenJson().some((m) => m.method === 'initialized')) {
        if (!(child as unknown as { answered?: boolean }).answered) {
          (child as unknown as { answered?: boolean }).answered = true;
          child.feed(JSON.stringify({ id: init.id, result: { userAgent: 'test' } }) + '\n');
        }
      }
    });
    if (exitOnEof) child.stdin.on('finish', () => setImmediate(() => child.emit('exit', 0, null)));
    return child;
  }

  /** Fake that dies before answering initialize with the given stderr. */
  function dyingChild(stderr: string, code = 1): FakeChild {
    const child = new FakeChild();
    child.stdin.once('data', () => {
      setImmediate(() => {
        child.stderr.write(stderr);
        child.stderr.end();
        child.emit('exit', code, null);
      });
    });
    return child;
  }

  it('(1) runs one dedicated lifetime to its exit before concurrent launches in the same home spawn', async () => {
    const home = freshHome();
    const primer = autoChild({ exitOnEof: false });
    const spawned: FakeChild[] = [];
    const queue = [primer, autoChild(), autoChild()];
    const spawnFn = vi.fn(() => {
      const c = queue.shift()!;
      spawned.push(c);
      return c;
    });
    const a = new CodexAppServerClient({ binaryPath: 'codex', cwd: 'D:\\work', spawnFn, codexHome: home });
    const b = new CodexAppServerClient({ binaryPath: 'codex', cwd: 'D:\\work', spawnFn, codexHome: home });
    const started = Promise.all([a.start(), b.start()]);

    // The primer answered and got stdin EOF — but has not exited yet: nobody else spawned.
    await vi.waitFor(() => expect(primer.stdin.writableEnded).toBe(true));
    await new Promise((r) => setImmediate(r));
    expect(spawnFn).toHaveBeenCalledTimes(1);

    primer.emit('exit', 0, null);
    await started;
    expect(spawnFn).toHaveBeenCalledTimes(3);
    expect(spawned[1].writtenJson()[0].method).toBe('initialize');
    expect(spawned[2].writtenJson()[0].method).toBe('initialize');
  });

  it('(2) a later launch in an already-primed home spawns without another dedicated lifetime', async () => {
    const home = freshHome();
    const spawnFn = vi.fn(() => autoChild());
    await new CodexAppServerClient({ binaryPath: 'codex', cwd: 'D:\\work', spawnFn, codexHome: home }).start();
    expect(spawnFn).toHaveBeenCalledTimes(2); // primer + real

    await new CodexAppServerClient({ binaryPath: 'codex', cwd: 'D:\\work', spawnFn, codexHome: home }).start();
    expect(spawnFn).toHaveBeenCalledTimes(3); // real only
  });

  it('(3) different homes do not wait for each other', async () => {
    const stuckPrimer = autoChild({ answer: false });
    const queue = [stuckPrimer, autoChild(), autoChild()];
    const spawnFn = vi.fn(() => queue.shift()!);
    const first = new CodexAppServerClient({ binaryPath: 'codex', cwd: 'D:\\work', spawnFn, codexHome: freshHome() });
    void first.start().catch(() => {});
    await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledTimes(1));

    // Home 1's primer never answers — home 2 still primes and starts.
    await new CodexAppServerClient({ binaryPath: 'codex', cwd: 'D:\\work', spawnFn, codexHome: freshHome() }).start();
    expect(spawnFn).toHaveBeenCalledTimes(3);
    await first.shutdown();
    stuckPrimer.emit('exit', 0, null);
  });

  it('(4) a failed dedicated lifetime does not block the real launch', async () => {
    const home = freshHome();
    const queue = [dyingChild('Error: something unrelated\n'), autoChild()];
    const spawnFn = vi.fn(() => queue.shift()!);
    await new CodexAppServerClient({ binaryPath: 'codex', cwd: 'D:\\work', spawnFn, codexHome: home }).start();
    expect(spawnFn).toHaveBeenCalledTimes(2);
  });

  it('(5) re-spawns once when the process died initializing its state runtime', async () => {
    const queue = [dyingChild(STATE_FAILURE), autoChild()];
    const spawnFn = vi.fn(() => queue.shift()!);
    const client = new CodexAppServerClient({ binaryPath: 'codex', cwd: 'D:\\work', spawnFn });
    await client.start();
    expect(spawnFn).toHaveBeenCalledTimes(2);
    expect(client.hasExited()).toBe(false);
    await client.shutdown();
  });

  it('(6) any other death before initialize is not retried', async () => {
    const queue = [dyingChild('Error: invalid config.toml\n'), autoChild()];
    const spawnFn = vi.fn(() => queue.shift()!);
    const client = new CodexAppServerClient({ binaryPath: 'codex', cwd: 'D:\\work', spawnFn });
    await expect(client.start()).rejects.toThrow(/^codex app-server exited before answering initialize$/);
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });

  it('(7) a second state-runtime death fails with the cause line in the error', async () => {
    const queue = [dyingChild(STATE_FAILURE), dyingChild(STATE_FAILURE)];
    const spawnFn = vi.fn(() => queue.shift()!);
    const client = new CodexAppServerClient({ binaryPath: 'codex', cwd: 'D:\\work', spawnFn });
    await expect(client.start()).rejects.toThrow(
      /exited before answering initialize: failed to initialize sqlite state runtime under \/home\/u\/\.codex/
    );
    expect(spawnFn).toHaveBeenCalledTimes(2);
  });

  it('a shutdown while waiting on the gate never spawns the process', async () => {
    const home = freshHome();
    const primer = autoChild({ exitOnEof: false });
    const queue = [primer, autoChild()];
    const spawnFn = vi.fn(() => queue.shift()!);
    const client = new CodexAppServerClient({ binaryPath: 'codex', cwd: 'D:\\work', spawnFn, codexHome: home });
    const started = client.start();
    await vi.waitFor(() => expect(primer.stdin.writableEnded).toBe(true));

    await client.shutdown();
    await expect(client.waitForExit()).resolves.toBe(true);
    primer.emit('exit', 0, null);
    await expect(started).rejects.toThrow(/shut down before it started/);
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });
});
