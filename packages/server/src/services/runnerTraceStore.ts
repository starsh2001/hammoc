/**
 * Script-runner execution-tree collector (Story 54.3, SM Decision 3) — the
 * hub's consumer of the runner's trace instrumentation, kept OUTSIDE
 * services/scriptRunner/: the registry's trace sink provider hands every
 * runner the sink of ITS OWN instance id, and this store assembles the
 * entries into per-instance node lists in the dry-run node shape.
 *
 *  · each instance orders its own nodes; a node a generation adds is placed
 *    right after the node that run emitted before it (the new timeline's
 *    position), not after everything — a replay re-adding a line the log
 *    window had evicted lands where it belongs (at the front, and is evicted
 *    again), and a run interrupted mid-replay never shows its new nodes
 *    behind the old timeline's later ones;
 *  · latest-wins per (kind, path, seq) — (kind, name, session) for a name
 *    save, which carries no path: a resume re-emits the replayed calls
 *    (outcome 'cache'), which REPLACE their earlier nodes IN PLACE (same
 *    position) — the tree is rebuilt, never duplicated;
 *  · generations (2026-10): a container that runs the script MARKS every
 *    node as not-yet-reached instead of dropping it, and only a script that
 *    ENDS on its own (returned or threw) sweeps the nodes it never reached.
 *    A run interrupted mid-replay (pause, abort, a dying container) loses
 *    nothing — the tree then shows the previous timeline beyond the point
 *    the new one got to; a run that ends leaves no node it did not reach
 *    (a log line of a catch block that did not recur, a call an edit
 *    removed, anything past a divergence);
 *  · `api.log()` lines are nodes too, keyed (path, per-run ordinal); only
 *    the most recent ones are kept;
 *  · prompts and responses are kept as bounded previews — the full text
 *    lives in the session transcript, which the session node links to;
 *  · the tree is also kept on disk (2026-10): a snapshot of the assembled
 *    nodes in the instance's checkpoint directory, written shortly after each
 *    change and read back on first access — so an instance that ENDED before
 *    a restart still shows its tree. What is stored is this store's own
 *    result, never a re-derivation from the checkpoint log (the "two
 *    judgments" hazard SM Decision 3 ruled out). Deleting an ended
 *    tree removes the directory, and the snapshot with it.
 */
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunnerTraceNode } from '@hammoc/shared';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';
import { createLogger } from '../utils/logger.js';
import { cutFlat, SCRIPT_LOG_LINE_MAX_CHARS, TRACE_MAX_LOG_NODES } from './scriptRunner/policy.js';
import type { TraceSink } from './scriptRunner/types.js';

/** Response preview cap — enough to recognize an answer in the tree; the
 * full response is one click away in the session transcript. */
export const TRACE_RESPONSE_PREVIEW_CHARS = 2_000;
/** Prompt preview cap (RU-15 #9) — same reasoning as the response cap: the
 * detail screen renders a 160-char summary and the full prompt lives in the
 * session transcript, yet an uncapped prompt made a file-heavy script's tree
 * grow to megabytes that the 3 s live poll re-serialized every tick. */
export const TRACE_PROMPT_PREVIEW_CHARS = 2_000;
/** Child invocation-argument preview cap — same reasoning. */
export const TRACE_ARGS_PREVIEW_CHARS = 2_000;

const log = createLogger('runnerTraceStore');

const TRACE_FILE = 'trace.json';
const TRACE_FILE_VERSION = 1;
/** A failed background write is retried this many times, each after
 * RETRY_DELAY_MS × attempt — an ENDED instance gets no further change to
 * trigger the next write, and its snapshot is the whole point. */
const PERSIST_MAX_RETRIES = 3;
const RETRY_DELAY_MS = 5_000;
/** A temp file older than this cannot be a write in flight. */
const STALE_TEMP_MS = 60_000;
/** Snapshot write delay — a replay re-emits a whole tree in one burst, which
 * becomes one write, and a logging loop rewrites the tree at most this often. */
export const PERSIST_DEBOUNCE_MS = 1_000;
/** The snapshot is serialized on the event loop: the delay before the next
 * write is at least this many times the last serialization's duration, so a
 * large tree spends at most ~1/SERIALIZE_DUTY_FACTOR of the loop on it. */
const SERIALIZE_DUTY_FACTOR = 20;
/** …and at least the time the last snapshot's size takes at this rate, so
 * a large tree under a stream of small changes (a logging wait loop) does
 * not rewrite megabytes every second: bytes written per instance stay
 * bounded on average. */
const WRITE_BYTES_PER_SECOND = 64 * 1024;
const MAX_PERSIST_DELAY_MS = 60_000;
/** A generation spaces the existing nodes' orders this far apart: the nodes
 * it ADDS take the free orders right after the node it emitted last, one by
 * one, and the whole tree is renumbered only when such a run of free orders
 * is used up — not once per added node. */
const ORDER_SPACING = 1024;

interface TraceFile {
  version: number;
  nodes: [string, RunnerTraceNode][];
  /** Always written EMPTY: the in-flight resend counters are never restored (see load),
   * and the field stays only so a snapshot still reads under a build that requires it. */
  resends: [string, number][];
  /** Fingerprint of the source the tree was built with (absent in files
   * written before this field existed). */
  sourceFingerprint?: string;
  /** The progress line (absent in older files — then the highest-order
   * line). */
  lastLog?: string;
  /** Furthest log seq per path the current source's runs reached. */
  reach?: [string, number][];
}

/** The fields the tree renderer dereferences, per node kind — a snapshot
 * node missing one would crash the detail screen, not just show less. */
function isTraceNode(node: unknown): node is RunnerTraceNode {
  if (typeof node !== 'object' || node === null) return false;
  const n = node as Record<string, unknown>;
  if (!Number.isSafeInteger(n.order)) return false;
  const str = (k: string) => typeof n[k] === 'string';
  const int = (k: string) => Number.isSafeInteger(n[k]);
  const optStr = (k: string) => n[k] === undefined || typeof n[k] === 'string';
  const optBool = (k: string) => n[k] === undefined || typeof n[k] === 'boolean';
  switch (n.kind) {
    case 'session':
      return str('path') && int('seq') && str('action') && str('sessionId') && optStr('parentSessionId');
    case 'session-saved':
      return str('name') && str('sessionId');
    case 'call':
      return (
        str('path') && int('seq') && str('prompt') && str('status') && int('resends') &&
        optStr('outcome') && optStr('response') && optStr('errorCode') &&
        optBool('promptTruncated') && optBool('responseTruncated')
      );
    case 'log':
      // Our own writer never exceeds the line cap — a longer line is not ours.
      return str('path') && int('seq') && str('message') && (n.message as string).length <= SCRIPT_LOG_LINE_MAX_CHARS && optBool('messageTruncated');
    case 'child':
      // A live child node links its instance — only a dry run nests a subtree.
      return str('path') && int('seq') && str('scriptName') && str('childInstanceId') && n.nodes === undefined;
    default:
      return false;
  }
}

/** A string for any value — never throws (an object's own toString may). */
function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return String(value);
  } catch {
    return `[${typeof value}]`;
  }
}

/** The key with the largest rank. */
function latest(keys: Iterable<string>, rank: (key: string) => number): string {
  return earliest(keys, (k) => -rank(k));
}

/** The key with the smallest rank (an iterable of at most a window's size). */
function earliest(keys: Iterable<string>, rank: (key: string) => number): string {
  let best = '';
  let bestRank = Infinity;
  for (const key of keys) {
    const r = rank(key);
    if (r < bestRank || best === '') {
      best = key;
      bestRank = r;
    }
  }
  return best;
}

/** Bounded representation of a child's invocation arguments. */
function previewArgs(args: unknown): unknown {
  let json: string;
  try {
    json = JSON.stringify(args) ?? 'undefined';
  } catch {
    return '[unserializable]';
  }
  if (json.length <= TRACE_ARGS_PREVIEW_CHARS) return args;
  return `${cutFlat(json, TRACE_ARGS_PREVIEW_CHARS)}… [truncated ${json.length} chars]`;
}

interface InstanceTrace {
  nodes: Map<string, RunnerTraceNode>;
  resends: Map<string, number>;
  /** Keys of the log nodes. */
  logKeys: Set<string>;
  /** `logKeys` iterates in ORDER order (true unless a run placed a line in
   * the middle since it was last rebuilt) — the oldest line is then the
   * first key, no scan. */
  logsSorted: boolean;
  /** Nodes the running generation has not reached (re-emitted) yet — swept
   * when the script ends on its own, kept when the run is interrupted. */
  unreached: Set<string>;
  /** Highest order in use (-1 = none). */
  maxOrder: number;
  /** The orders in use — exact inside a generation (rebuilt by every
   * respace), where a new node's slot after the cursor is checked against
   * it: a slot is not free just because it lies between spaced orders (an
   * appended node or an evicted line breaks any such pattern). */
  orders: Set<number>;
  /** Inside a generation: order of the node this run emitted last (-1 =
   * none yet — a new node goes to the front). Undefined outside one: new
   * nodes append. */
  cursor?: number;
  /** Inside a generation: the position at which this run first emitted each
   * node — the order the tree takes when the script ends (an in-place
   * replacement only holds the old timeline's slot while the run is live). */
  emitted?: Map<string, number>;
  /** Monotonic emission counter of the running generation. */
  emitSeq: number;
  /** Inside a generation: the most recent TRACE_MAX_LOG_NODES lines THIS
   * run emitted — kept even when the visible window (shared with the old
   * timeline's lines while the run is live) evicted them, so the window the
   * run ends with is its own (a short edited run must not end with none). */
  runLogs?: Map<string, RunnerTraceNode>;
  /** Duration of the last snapshot serialization (drives the write cadence). */
  serializeMs: number;
  /** Size of the last snapshot written (drives the write cadence). */
  snapshotBytes: number;
  /** Source the tree was built with; undefined until a container ran. */
  sourceFingerprint?: string;
  /** The progress line: the latest line that took the script FURTHER than
   * runs of the same source had got (`reach`), or any line of a path that
   * left its replay (`runFresh`). A resume's replay re-emits the lines it
   * already passed — possibly for hours, as its timers run in real time, and
   * in another arrival order where one path awaits work in parallel — and
   * must not walk the progress line back through them; an edited source
   * starts a new reach, so its lines are progress at once. Not tied to the tree's
   * order (shared with an earlier timeline while a run is live). Persisted
   * with the snapshot, like `reach`. */
  lastLog?: string;
  /** Furthest log seq per path that runs of the CURRENT source reached —
   * reset when the source changes; set to the run's own when a run ends. */
  reach: Map<string, number>;
  /** Inside a generation: the furthest log seq per path THIS run emitted. */
  runReach?: Map<string, number>;
  /** Inside a generation: the PATHS that went past their replay — a call
   * the record did not answer, a session acquired afresh. From then on every
   * line that path emits is progress (a diverged timeline's lines at old
   * positions included); a parallel branch still replaying is not. */
  runFresh?: Set<string>;
  /** Instance directory — absent = memory only. */
  dir?: string;
  persistTimer?: ReturnType<typeof setTimeout>;
  /** The pending retry of a failed background write, if any. */
  retryTimer?: ReturnType<typeof setTimeout>;
  /** Changed since the last SUCCESSFUL snapshot write. */
  dirty?: boolean;
  /** A background write is in flight. */
  writing?: boolean;
  /** Failed background writes since the last success (bounded retry). */
  retries: number;
  /** Bumped by every change — a write that started in an earlier episode
   * does not spend the current episode's retry budget when it fails. */
  episode: number;
  /** Consecutive failed writes across episodes — reset only by a success.
   * Drives the backoff of the debounce and the warning rate while the disk
   * keeps failing under a stream of changes. */
  failStreak: number;
  /** Bumped by every write — a background write that is no longer the latest
   * when its data lands never replaces a newer snapshot. */
  writeSeq: number;
}

export interface RunnerTraceStoreOptions {
  /** The instance's checkpoint directory. Absent = the tree lives in process
   * memory only (tests). */
  instanceDir?: (projectSlug: string, instanceId: string) => string;
}

export class RunnerTraceStore {
  private byInstance = new Map<string, InstanceTrace>();
  private sessionListeners = new Set<(projectSlug: string, instanceId: string) => void>();

  constructor(private options: RunnerTraceStoreOptions = {}) {}

  /** Same project normalization as the registry (RU-05 #10): a slug the MCP
   * binding spells in another case is the same project here too. */
  private key(projectSlug: string, instanceId: string): string {
    return `${projectSlugKey(projectSlug)}\0${instanceId}`;
  }

  private traceOf(projectSlug: string, instanceId: string): InstanceTrace {
    const key = this.key(projectSlug, instanceId);
    let trace = this.byInstance.get(key);
    if (!trace) {
      trace = {
        nodes: new Map(),
        resends: new Map(),
        logKeys: new Set(),
        unreached: new Set(),
        snapshotBytes: 0,
        logsSorted: true,
        reach: new Map(),
        maxOrder: -1,
        orders: new Set(),
        emitSeq: 0,
        serializeMs: 0,
        writeSeq: 0,
        retries: 0,
        episode: 0,
        failStreak: 0,
      };
      this.byInstance.set(key, trace);
      this.load(trace, projectSlug, instanceId);
    }
    return trace;
  }

  /** First access of an instance in this process: read its snapshot back. */
  private load(trace: InstanceTrace, projectSlug: string, instanceId: string): void {
    if (!this.options.instanceDir) return;
    try {
      trace.dir = this.options.instanceDir(projectSlug, instanceId);
      const file = join(trace.dir, TRACE_FILE);
      // Leftovers of a write a previous process never finished — only STALE
      // ones: a fresh temp file may belong to a write in flight right now.
      for (const tmp of [`${file}.tmp`, `${file}.flush.tmp`]) {
        try {
          if (Date.now() - statSync(tmp).mtimeMs > STALE_TEMP_MS) rmSync(tmp, { force: true });
        } catch {
          // absent — nothing to clean
        }
      }
      // One read, judged by its error: only "no such file" means no snapshot.
      // Anything else (a lock, a transient I/O or permission error — an
      // existence probe could misreport those as "absent") is a file this
      // process must never overwrite: memory only.
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        log.warn(`trace snapshot of ${instanceId} not readable right now — memory only: ${err instanceof Error ? err.message : String(err)}`);
        trace.dir = undefined;
        return;
      }
      const data = JSON.parse(text) as TraceFile;
      if (!Number.isInteger(data.version)) throw new Error('unexpected shape');
      if (data.version !== TRACE_FILE_VERSION) {
        // Another server version's file — never overwritten (a downgrade
        // must not destroy what the newer version wrote): memory only.
        log.warn(`trace snapshot of ${instanceId} is version ${String(data.version)} — kept, not used`);
        trace.dir = undefined;
        return;
      }
      // Shape check before anything is taken: one node without a numeric
      // order would turn the instance's order counter into NaN.
      const wellFormed =
        Array.isArray(data.nodes) &&
        // Not read (see below) — absent or anything else is not a corrupt tree.
        data.nodes.every((e) => Array.isArray(e) && typeof e[0] === 'string' && isTraceNode(e[1])) &&
        (data.sourceFingerprint === undefined || typeof data.sourceFingerprint === 'string') &&
        (data.lastLog === undefined || (typeof data.lastLog === 'string' && data.lastLog.length <= SCRIPT_LOG_LINE_MAX_CHARS)) &&
        (data.reach === undefined ||
          (Array.isArray(data.reach) &&
            data.reach.every((e) => Array.isArray(e) && typeof e[0] === 'string' && Number.isSafeInteger(e[1]))));
      if (!wellFormed) throw new Error('unexpected shape');
      // The stored order only carries the nodes' RELATIVE position: they are
      // renumbered 0..n-1, so a snapshot value (however large) can never push
      // the counter out of range.
      const loaded = [...data.nodes].sort((a, b) => a[1].order - b[1].order);
      for (const [key, stored] of loaded) {
        const node = { ...stored, order: ++trace.maxOrder };
        trace.nodes.set(key, node);
        if (node.kind === 'log') {
          trace.logKeys.add(key);
          // An older file has no lastLog: its highest-order line stands in.
          trace.lastLog = String(node.message);
        }
      }
      if (data.lastLog !== undefined) trace.lastLog = data.lastLog;
      if (data.reach !== undefined) {
        for (const [path, seq] of data.reach) trace.reach.set(path, seq);
      } else {
        // An older file has no reach: its kept lines say how far the source got.
        for (const node of trace.nodes.values()) {
          if (node.kind === 'log' && node.seq > (trace.reach.get(node.path) ?? -1)) trace.reach.set(node.path, node.seq);
        }
      }
      // `resends` is the per-generation counter of calls still in flight —
      // never restored: the next run is a new generation, and a settled
      // call's count lives in its node (restoring it would count it twice).
      trace.sourceFingerprint = data.sourceFingerprint;
      // Our own writer keeps at most TRACE_MAX_LOG_NODES lines — more is not ours.
      if (trace.logKeys.size > TRACE_MAX_LOG_NODES) throw new Error('unexpected shape');
    } catch (err) {
      // A corrupt snapshot (unparsable / wrong shape) is "no tree" — the next
      // write replaces it and the next resume rebuilds it.
      log.warn(`trace snapshot of ${instanceId} unreadable: ${err instanceof Error ? err.message : String(err)}`);
      trace.nodes.clear();
      trace.resends.clear();
      trace.logKeys.clear();
      trace.lastLog = undefined;
      trace.reach.clear();
      trace.maxOrder = -1;
      trace.sourceFingerprint = undefined;
    }
  }

  /** A change to the tree: write it after the debounce. */
  private schedulePersist(trace: InstanceTrace): void {
    if (!trace.dir) return;
    trace.dirty = true;
    // A new change is a new failure episode — the bounded retry starts over,
    // and the previous episode's pending retry is cancelled (or it would add
    // attempts beyond the bound).
    this.endRetry(trace);
    this.armPersist(trace);
  }

  /** A successful write or a new change closes the current failure episode. */
  private endRetry(trace: InstanceTrace): void {
    trace.retries = 0;
    trace.episode++;
    if (trace.retryTimer) clearTimeout(trace.retryTimer);
    trace.retryTimer = undefined;
  }

  private armPersist(trace: InstanceTrace): void {
    if (trace.persistTimer) return;
    // A disk that keeps failing under a stream of changes must not be hit
    // (and logged) every second: the debounce doubles per consecutive
    // failure, up to a minute.
    // A large tree waits in proportion to what serializing it costs.
    const delay = Math.min(
      Math.max(
        PERSIST_DEBOUNCE_MS * 2 ** Math.min(trace.failStreak, 6),
        trace.serializeMs * SERIALIZE_DUTY_FACTOR,
        (trace.snapshotBytes / WRITE_BYTES_PER_SECOND) * 1000,
      ),
      MAX_PERSIST_DELAY_MS,
    );
    trace.persistTimer = setTimeout(() => {
      trace.persistTimer = undefined;
      // One background write at a time — its completion reschedules.
      if (!trace.writing) this.persist(trace, false);
    }, delay);
    trace.persistTimer.unref?.();
  }

  /**
   * Write the snapshot. The debounced path writes the file content in the
   * BACKGROUND (a large tree must not hold the event loop for its disk
   * write); `sync` is the exit flush. Either way the data goes to a temp
   * file first and is renamed over the snapshot synchronously, so a reader
   * never sees a partial file and an older background write can never land
   * over a newer snapshot.
   */
  private persist(trace: InstanceTrace, sync: boolean): void {
    // Never recreate the directory: a missing one means the instance was
    // deleted (an ended tree the user removed) — or never checkpointed.
    const dir = trace.dir;
    if (!dir) {
      trace.dirty = false;
      return;
    }
    const episode = trace.episode;
    const failed = (err: unknown) => {
      // Dirty again: a bounded retry, then the next change or the exit flush.
      trace.dirty = true;
      // The instance directory is GONE (the tree was deleted): nothing
      // to write, ever — only that error code means it; any other probe
      // failure is transient and keeps the tree dirty.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && !existsSync(dir)) {
        trace.dirty = false;
        return;
      }
      trace.failStreak++;
      // The first failures are worth a line each; a disk that stays broken
      // is reported once in a while, not once per attempt.
      if (trace.failStreak <= 3 || trace.failStreak % 20 === 0) {
        log.warn(`trace snapshot write failed in ${dir} (${trace.failStreak} in a row): ${err instanceof Error ? err.message : String(err)}`);
      }
      if (sync || trace.retries >= PERSIST_MAX_RETRIES) return;
      // A change arrived while this write ran: its own write is already
      // armed and owns the new episode's budget — this failure is not counted.
      if (episode !== trace.episode) return;
      trace.retries++;
      // One pending retry at a time: a second failure inside the episode
      // (the write a change rescheduled) replaces it, never stacks on it.
      if (trace.retryTimer) clearTimeout(trace.retryTimer);
      trace.retryTimer = setTimeout(() => {
        trace.retryTimer = undefined;
        if (trace.dirty && !trace.writing) this.armPersist(trace);
      }, RETRY_DELAY_MS * trace.retries);
      trace.retryTimer.unref?.();
    };
    const file = join(dir, TRACE_FILE);
    const seq = ++trace.writeSeq;
    trace.dirty = false;
    let json: string;
    try {
      const data: TraceFile = {
        version: TRACE_FILE_VERSION,
        nodes: [...trace.nodes],
        resends: [],
        ...(trace.sourceFingerprint !== undefined ? { sourceFingerprint: trace.sourceFingerprint } : {}),
        ...(trace.lastLog !== undefined ? { lastLog: trace.lastLog } : {}),
        // Always written, empty included: an ABSENT field means "older file"
        // and makes the loader derive a reach from the kept lines.
        reach: [...trace.reach],
      };
      const started = performance.now();
      json = JSON.stringify(data);
      trace.serializeMs = performance.now() - started;
      trace.snapshotBytes = Buffer.byteLength(json, 'utf8');
    } catch (err) {
      failed(err);
      return;
    }
    if (sync) {
      try {
        writeFileSync(`${file}.flush.tmp`, json);
        renameSync(`${file}.flush.tmp`, file);
        trace.failStreak = 0;
        this.endRetry(trace);
      } catch (err) {
        try {
          rmSync(`${file}.flush.tmp`, { force: true });
        } catch {
          // the leftover is cleaned on a later access (stale-temp rule)
        }
        failed(err);
      }
      return;
    }
    const tmp = `${file}.tmp`;
    trace.writing = true;
    let ok = false;
    writeFile(tmp, json)
      .then(() => {
        if (seq === trace.writeSeq) renameSync(tmp, file);
        else rmSync(tmp, { force: true });
        ok = true;
        trace.failStreak = 0;
        this.endRetry(trace);
      })
      .catch((err: unknown) => {
        // A temp file a failed rename left behind would be the next write's
        // target anyway; a stale one is cleaned on a later access.
        try {
          rmSync(tmp, { force: true });
        } catch {
          // best-effort
        }
        failed(err);
      })
      .finally(() => {
        trace.writing = false;
        // Changes that arrived during this write (their debounce fired while
        // it ran and was skipped) get their write now: after a success, or
        // after a failure that belonged to an EARLIER episode (the new
        // episode's budget is untouched). A same-episode failure is handled
        // by failed()'s bounded retry alone — re-arming here too would spin
        // past the budget.
        if (trace.dirty && !trace.persistTimer && (ok || episode !== trace.episode)) this.armPersist(trace);
      });
  }

  /** Write every pending snapshot now (process exit — synchronous). A tree
   * whose background write is still in flight is written too: that write's
   * sequence is superseded here, so it can never land over this one. */
  flush(): void {
    for (const trace of this.byInstance.values()) {
      if (!trace.dirty && !trace.writing) continue;
      if (trace.persistTimer) clearTimeout(trace.persistTimer);
      trace.persistTimer = undefined;
      try {
        this.persist(trace, true);
      } catch (err) {
        // One tree's failure never costs the others their snapshot.
        log.warn(`exit flush failed for ${trace.dir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** The sink the registry hands the runner of this instance. */
  sinkFor(projectSlug: string, instanceId: string): TraceSink {
    const trace = this.traceOf(projectSlug, instanceId);
    const put = (key: string, node: RunnerTraceNode) => {
      // The writer never keeps a node its own loader would reject: one such
      // node would cost the WHOLE tree at the next restart.
      if (!isTraceNode(node)) {
        log.warn(`trace node ${key} of ${instanceId} dropped: unexpected shape`);
        return;
      }
      // A replaced node keeps its POSITION: a replay re-emits the timeline in
      // the same order, and a run interrupted mid-replay must not show the
      // replayed prefix after the nodes it has not reached yet.
      const existing = trace.nodes.get(key);
      // A node this run already emitted, emitted again (a name saved twice):
      // updated in place, and the cursor stays where the run is.
      const again = trace.emitted?.has(key) === true;
      node.order = existing ? existing.order : this.placeNew(trace);
      trace.orders.add(node.order);
      trace.nodes.set(key, node);
      trace.unreached.delete(key);
      if (trace.cursor !== undefined && !again) trace.cursor = node.order;
      if (trace.emitted && !trace.emitted.has(key)) trace.emitted.set(key, trace.emitSeq++);
      this.schedulePersist(trace);
    };
    return {
      session: (entry) => {
        if (entry.action !== 'replayed') trace.runFresh?.add(entry.path);
        put(`session:${entry.path}:${entry.seq}`, { kind: 'session', order: -1, ...entry });
        this.notifySessionsChange(projectSlug, instanceId);
      },
      generation: (sourceFingerprint) => {
        // Every node is "not reached yet" until this run re-emits it; nothing
        // is dropped here — see scriptEnded().
        trace.unreached = new Set(trace.nodes.keys());
        trace.cursor = undefined;
        this.respace(trace);
        trace.cursor = 0; // before the first node: the free run 1…ORDER_SPACING-1
        trace.emitted = new Map();
        trace.emitSeq = 0;
        trace.runLogs = new Map();
        trace.runReach = new Map();
        trace.runFresh = new Set();
        // This generation's resend counter starts over; a replayed call keeps
        // its recorded count through the node it replaces (call()).
        trace.resends.clear();
        if (trace.sourceFingerprint !== sourceFingerprint) {
          // Another source: what the old one reached says nothing about it.
          trace.reach.clear();
          trace.sourceFingerprint = sourceFingerprint;
          // A first fingerprint is a change worth a snapshot too: a run that
          // never emits a node still has a (recorded, empty) tree.
          this.schedulePersist(trace);
        }
      },
      scriptEnded: () => {
        let sessionSwept = false;
        for (const key of trace.unreached) {
          if (trace.nodes.get(key)?.kind === 'session') sessionSwept = true;
          trace.nodes.delete(key);
          trace.logKeys.delete(key);
        }
        if (sessionSwept) this.notifySessionsChange(projectSlug, instanceId);
        trace.unreached.clear();
        // The log window becomes this run's own most recent lines: a reached
        // line older than them leaves, one the shared window had evicted
        // comes back.
        const runLogs = trace.runLogs;
        if (runLogs) {
          for (const key of [...trace.logKeys]) {
            if (!runLogs.has(key)) {
              trace.logKeys.delete(key);
              trace.nodes.delete(key);
            }
          }
          for (const [key, node] of runLogs) {
            if (!trace.nodes.has(key)) {
              trace.nodes.set(key, node);
              trace.logKeys.add(key);
            }
          }
        }
        // Every node left was emitted by this run: the tree takes the order
        // the run emitted them in (an in-place replacement held the OLD
        // timeline's slot — wrong once the run changed its mix of calls and
        // lines, e.g. an edit that removed a call).
        const emitted = trace.emitted;
        if (emitted) {
          const rank = (key: string, node: RunnerTraceNode) => emitted.get(key) ?? Number.MAX_SAFE_INTEGER - node.order;
          const ranked = [...trace.nodes].sort((a, b) => rank(a[0], a[1]) - rank(b[0], b[1]) || a[1].order - b[1].order);
          ranked.forEach(([, node], i) => {
            node.order = i;
          });
          trace.maxOrder = ranked.length - 1;
          trace.orders = new Set(ranked.map((_, i) => i));
          trace.logKeys = new Set(ranked.filter(([, node]) => node.kind === 'log').map(([key]) => key));
          trace.logsSorted = true;
        }
        // The run ended: its progress line is the last line IT emitted (none:
        // no progress line), and what it reached is the source's reach.
        if (trace.runLogs) {
          const runLogs = trace.runLogs;
          const last = runLogs.size > 0 ? latest(runLogs.keys(), (k) => emitted?.get(k) ?? -1) : undefined;
          const lastNode = last !== undefined ? runLogs.get(last) : undefined;
          trace.lastLog = lastNode?.kind === 'log' ? lastNode.message : undefined;
        }
        if (trace.runReach) trace.reach = trace.runReach;
        trace.cursor = undefined;
        trace.emitted = undefined;
        trace.runLogs = undefined;
        trace.runReach = undefined;
        trace.runFresh = undefined;
        this.schedulePersist(trace);
      },
      sessionSaved: (entry) => {
        const name = asText(entry.name);
        put(`saved:${name}\0${entry.sessionId}`, { kind: 'session-saved', order: -1, name, sessionId: asText(entry.sessionId) });
      },
      callResend: (entry) => {
        const key = `${entry.path}:${entry.seq}`;
        // Memory only — the count reaches the snapshot inside the call's node when the
        // call settles, so nothing here is worth a write.
        trace.resends.set(key, (trace.resends.get(key) ?? 0) + 1);
      },
      call: (entry) => {
        // Anything but a replay from the record (a fresh call, a recovered
        // in-flight one, a fresh failure) means the run left its replay.
        if (entry.outcome !== 'cache') trace.runFresh?.add(entry.path);
        const key = `call:${entry.path}:${entry.seq}`;
        const existing = trace.nodes.get(key);
        // A call obtained from the record (cache) or recovered from an
        // earlier attempt is the SAME call as the node it replaces: its
        // automatic resends carry over. A fresh call is a new one.
        const carried =
          entry.outcome !== undefined && entry.outcome !== 'fresh' && existing?.kind === 'call' ? existing.resends : 0;
        // Coerced: the store never writes a node its own loader rejects (one
        // such node would cost the whole tree at the next restart).
        const promptText = asText(entry.prompt);
        const responseText = entry.response === undefined ? undefined : asText(entry.response);
        const truncated = responseText !== undefined && responseText.length > TRACE_RESPONSE_PREVIEW_CHARS;
        const promptTruncated = promptText.length > TRACE_PROMPT_PREVIEW_CHARS;
        put(key, {
          kind: 'call',
          order: -1,
          path: entry.path,
          seq: entry.seq,
          prompt: promptTruncated ? cutFlat(promptText, TRACE_PROMPT_PREVIEW_CHARS) : promptText,
          ...(promptTruncated ? { promptTruncated: true } : {}),
          status: entry.status,
          ...(entry.outcome !== undefined ? { outcome: entry.outcome } : {}),
          ...(responseText !== undefined
            ? { response: truncated ? cutFlat(responseText, TRACE_RESPONSE_PREVIEW_CHARS) : responseText }
            : {}),
          ...(truncated ? { responseTruncated: true } : {}),
          ...(entry.errorCode !== undefined ? { errorCode: asText(entry.errorCode) } : {}),
          resends: carried + (trace.resends.get(`${entry.path}:${entry.seq}`) ?? 0),
        });
      },
      childSpawn: (entry) => {
        // The invocation arguments are a preview too (the child's detail
        // carries them in full) — a file-sized argument must not ride every
        // snapshot write.
        put(`child:${entry.path}:${entry.seq}`, { kind: 'child', order: -1, ...entry, args: previewArgs(entry.args) });
      },
      log: (entry) => {
        const key = `log:${entry.path}:${entry.seq}`;
        const prior = trace.nodes.get(key);
        const node: RunnerTraceNode = {
          kind: 'log',
          order: -1,
          path: entry.path,
          seq: entry.seq,
          message: entry.message,
          ...(entry.truncated ? { messageTruncated: true } : {}),
        };
        // A line the full visible window would evict at once — a replay
        // re-emitting a line that left the window long ago, placed before
        // every kept line — is not inserted at all: inserting shifts every
        // later node, and a long replay doing that per line goes quadratic.
        const evictedAtOnce =
          !prior &&
          trace.cursor !== undefined &&
          trace.cursor < trace.maxOrder &&
          trace.logKeys.size >= TRACE_MAX_LOG_NODES &&
          trace.cursor + 1 <= (trace.nodes.get(this.oldestLogKey(trace))?.order ?? Infinity);
        if (evictedAtOnce) {
          if (trace.emitted && !trace.emitted.has(key)) trace.emitted.set(key, trace.emitSeq++);
        } else {
          // A NEW line placed before existing nodes breaks the order of the
          // key set (it joins the set at the end).
          if (!prior && trace.cursor !== undefined && trace.cursor < trace.maxOrder) trace.logsSorted = false;
          put(key, node);
          trace.logKeys.add(key);
        }
        // Inside a generation: this run's own most recent lines, kept even
        // when the visible window (shared with the old timeline's lines while
        // the run is live) does not hold them — the window the run ends with.
        const runLogs = trace.runLogs;
        if (runLogs) {
          runLogs.set(key, node);
          if (runLogs.size > TRACE_MAX_LOG_NODES) {
            // Keys join once per run, in emission order: the first is the earliest.
            const first = runLogs.keys().next().value as string;
            runLogs.delete(first);
            if (!trace.nodes.has(first)) trace.emitted?.delete(first);
          }
        }
        if (trace.logKeys.size > TRACE_MAX_LOG_NODES) {
          // The visible window keeps the most recent lines ALONG THE TIMELINE:
          // the oldest is the lowest order.
          const oldest = this.oldestLogKey(trace);
          trace.logKeys.delete(oldest);
          trace.orders.delete(trace.nodes.get(oldest)?.order ?? -1);
          trace.nodes.delete(oldest);
          trace.unreached.delete(oldest);
          if (!runLogs?.has(oldest)) trace.emitted?.delete(oldest);
        }
        // Progress = a path past its replay, or further than this source had
        // got; a replayed line is neither (its content may differ from the
        // line at the same ordinal — concurrent work on one path arrives in
        // another order on replay — and is still no progress).
        const furthest = trace.reach.get(entry.path) ?? -1;
        if (trace.runFresh?.has(entry.path) || entry.seq > furthest) trace.lastLog = entry.message;
        if (entry.seq > furthest) trace.reach.set(entry.path, entry.seq);
        if (trace.runReach && entry.seq > (trace.runReach.get(entry.path) ?? -1)) trace.runReach.set(entry.path, entry.seq);
        // The progress line and the reach are part of the snapshot — a line
        // the visible tree did not take still changed them.
        this.schedulePersist(trace);
      },
    };
  }

  /**
   * Latest log line of every instance of the project this process has
   * touched — memory only, no disk read: the hub list's poll while something
   * runs (a full list() pays one meta read per runner-attached instance).
   */
  lastLogs(projectSlug: string): Record<string, string> {
    const prefix = `${projectSlugKey(projectSlug)}\0`;
    const out: Record<string, string> = {};
    for (const [key, trace] of this.byInstance) {
      if (trace.lastLog !== undefined && key.startsWith(prefix)) out[key.slice(prefix.length)] = trace.lastLog;
    }
    return out;
  }

  /**
   * The instance's latest `api.log()` line — from memory only, like
   * lastLogs(): a list row must not pull a whole snapshot off the disk for
   * one line. An instance this process has not touched yet answers
   * undefined until its tree is read (nodes() / has() — the detail).
   */
  lastLog(projectSlug: string, instanceId: string): string | undefined {
    return this.byInstance.get(this.key(projectSlug, instanceId))?.lastLog;
  }

  /** Whether a tree is recorded for the instance (in this process or in its
   * snapshot) — a container that ran counts even before its first node, so
   * a legitimately EMPTY tree is not reported as "nothing recorded". */
  has(projectSlug: string, instanceId: string): boolean {
    const trace = this.traceOf(projectSlug, instanceId);
    return trace.nodes.size > 0 || trace.sourceFingerprint !== undefined;
  }

  /**
   * Sessions the instance's tree records (BS-34 — the session list's runner
   * groups). An instance this process has not touched is read straight from
   * its snapshot WITHOUT keeping the tree: one list request must not pull
   * every ended instance's whole tree into memory for good.
   */
  sessionIds(projectSlug: string, instanceId: string): string[] {
    const ids = (nodes: Iterable<RunnerTraceNode>) => {
      const out = new Set<string>();
      for (const node of nodes) if (node.kind === 'session') out.add(node.sessionId);
      return [...out];
    };
    const loaded = this.byInstance.get(this.key(projectSlug, instanceId));
    return ids(loaded ? loaded.nodes.values() : this.snapshotNodes(projectSlug, instanceId));
  }

  /**
   * The instance's nodes in global order, like nodes() — but a tree this
   * process has not touched is read from its snapshot WITHOUT being kept
   * (RU-15.1 v2 #9, the sessionIds rule): the detail reads every task of
   * the tree it shows, and a long loop's tasks must not stay in memory.
   */
  peekNodes(projectSlug: string, instanceId: string): RunnerTraceNode[] {
    return this.byInstance.has(this.key(projectSlug, instanceId))
      ? this.nodes(projectSlug, instanceId)
      : this.snapshotNodes(projectSlug, instanceId);
  }

  /** A snapshot's nodes in order, read and dropped. */
  private snapshotNodes(projectSlug: string, instanceId: string): RunnerTraceNode[] {
    if (!this.options.instanceDir) return [];
    try {
      const data = JSON.parse(readFileSync(join(this.options.instanceDir(projectSlug, instanceId), TRACE_FILE), 'utf8')) as TraceFile;
      if (data.version !== TRACE_FILE_VERSION || !Array.isArray(data.nodes)) return [];
      return data.nodes.map((entry) => entry?.[1]).filter(isTraceNode).sort((a, b) => a.order - b.order);
    } catch {
      // No snapshot (never ran, or written by nothing yet) / unreadable:
      // nothing recorded — the detail screen reports the tree itself.
      return [];
    }
  }

  /** Subscribe to "the sessions this instance's tree records may have
   * changed" — a session node added, or swept when the script ended. */
  onSessionsChange(listener: (projectSlug: string, instanceId: string) => void): () => void {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  }

  private notifySessionsChange(projectSlug: string, instanceId: string): void {
    for (const listener of this.sessionListeners) {
      try {
        listener(projectSlug, instanceId);
      } catch (err) {
        log.warn(`trace session listener failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** The instance's nodes in global order. */
  nodes(projectSlug: string, instanceId: string): RunnerTraceNode[] {
    return [...this.traceOf(projectSlug, instanceId).nodes.values()].sort((a, b) => a.order - b.order);
  }

  /** The visible log line lowest along the timeline (the window's oldest). */
  private oldestLogKey(trace: InstanceTrace): string {
    if (trace.logsSorted) return trace.logKeys.values().next().value as string;
    return earliest(trace.logKeys, (k) => trace.nodes.get(k)?.order ?? -Infinity);
  }

  /**
   * Order for a node the tree does not have yet: right after the node the
   * running generation emitted last (its timeline position); appended outside
   * a generation or past the last node. Inside a generation the free orders
   * after the cursor are used one by one (see ORDER_SPACING) — an order is
   * only ever taken right after the node that took the one before it, so the
   * next one is free unless it reaches the next spaced slot.
   */
  private placeNew(trace: InstanceTrace): number {
    if (trace.cursor === undefined || trace.cursor >= trace.maxOrder) return ++trace.maxOrder;
    let order = trace.cursor + 1;
    if (trace.orders.has(order)) {
      this.respace(trace);
      order = trace.cursor + 1;
    }
    return order;
  }

  /** Renumber every node to (i+1)·ORDER_SPACING, keeping their relative order
   * and the cursor's position among them. */
  private respace(trace: InstanceTrace): void {
    const sorted = [...trace.nodes.values()].sort((x, y) => x.order - y.order);
    let cursor = 0;
    sorted.forEach((node, i) => {
      const spaced = (i + 1) * ORDER_SPACING;
      if (trace.cursor !== undefined && node.order <= trace.cursor) cursor = spaced;
      node.order = spaced;
    });
    trace.maxOrder = sorted.length * ORDER_SPACING;
    trace.orders = new Set(sorted.map((_, i) => (i + 1) * ORDER_SPACING));
    if (trace.cursor !== undefined) trace.cursor = cursor;
  }

  forget(projectSlug: string, instanceIds: Iterable<string>): void {
    for (const id of instanceIds) {
      const key = this.key(projectSlug, id);
      const trace = this.byInstance.get(key);
      if (trace?.persistTimer) clearTimeout(trace.persistTimer);
      if (trace?.retryTimer) clearTimeout(trace.retryTimer);
      this.byInstance.delete(key);
    }
  }
}
