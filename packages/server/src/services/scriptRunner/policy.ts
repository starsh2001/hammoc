/**
 * Retry / timeout levels (Story 52.1, AC5 — the levels the 51.3 spike left
 * open). The decision and its rationale are recorded in the execution
 * contract document (docs/architecture/23-hammocscript-execution-contract.md
 * §재시도·타임아웃 수위) — that entry is the authoritative statement; this
 * file is its executable mirror.
 *
 * The policy in one line: an automatic resend is allowed ONLY when the
 * failure is provably pre-send; everything else is error-pause (no
 * speculative progress).
 *
 *  ⑴ Engine-turn hang warning — DEFAULT_ENGINE_TURN_WARNING_MS per prompt()
 *    turn, overridable per instance. The host NEVER cuts a running turn on
 *    time (owner decision 2026-10-01, retiring the former 30-min abort):
 *    a long turn can be legitimate work, and killing it destroyed real
 *    progress while a duplicate send stayed forbidden anyway. On expiry the
 *    host only emits a hang-risk warning (diagnostics event + server log)
 *    and keeps waiting; stopping a truly wedged turn is the human's call
 *    (abort / pause).
 *  ⑵ Automatic resend — allowed only when the engine itself reported failure
 *    BEFORE acceptance (the 'sent' anchor never fired for the attempt), which
 *    makes "not delivered" a fact rather than a guess. At most
 *    MAX_AUTO_RESEND_RETRIES resend per call, same promptUuid (the failed
 *    attempt provably produced no engine-side record to collide with).
 *    The recovery ladder's ① resend after a restart (judge verdict
 *    'not-delivered') is the same principle applied from the transcript.
 *  ⑶ Everything else — post-acceptance failures, exhausted retries —
 *    rejects into the script as a defined error; uncaught, the instance
 *    stops in error-pause (contract ⓐ-2 default).
 */

/** Per-turn hang-risk warning threshold. Warning only — the host never cuts a turn on time. */
export const DEFAULT_ENGINE_TURN_WARNING_MS = 30 * 60 * 1000;

/** Automatic resends per call when failure is confirmed pre-acceptance. */
export const MAX_AUTO_RESEND_RETRIES = 1;

/**
 * Global concurrent-turn cap (unit = turns in flight, contract §동시성 계약).
 * Story 52.4 promoted this to the SERVER-GLOBAL constant: it sizes the
 * module-shared turn-slot semaphore (turnSlots.ts) every runner instance —
 * parents, children, separate trees — consumes by default, so turns in flight
 * across ALL instances never exceed it. Originally 4 (a handful of parallel
 * branches — the BMad-pipeline shape); raised to 8 by owner decision
 * (2026-09-29, Epic 55 decision ⑶ context) to keep wider fan-outs such as
 * parallel review units fully concurrent, while still capping the engine
 * bill of N instances running at once; a parent awaiting children/parallel
 * holds no slot, so cap 1 still cannot deadlock (52.1 regression AC8).
 */
export const DEFAULT_CONCURRENCY_CAP = 8;

/**
 * readProjectFile size limit (Story 52.4, AC3 — contract ⓐ-3 확정). The whole
 * file content is recorded into the checkpoint log (determinism kind
 * 'project-file'), so this bounds per-read log growth. 1 MiB covers BMad
 * document trees (PRD/architecture shards run tens of KB) with an order of
 * magnitude to spare, while a runaway read of a bundle/artifact cannot bloat
 * checkpoint.jsonl unboundedly. Exceeding it is a DEFINED ERROR — never a
 * silent truncation (the same family as the forbidden silent partial
 * serialization; contract §직렬화 경계).
 */
export const PROJECT_FILE_MAX_BYTES = 1024 * 1024;

/**
 * readProjectFile per-instance budget (RU-14 2nd-pass #15). Each read appends
 * the whole content to checkpoint.jsonl and every launch re-reads that log
 * synchronously — a polling loop (`while (!done) readProjectFile(...)`) would
 * grow it without bound. Two ceilings, both reconstructed from the records on
 * restart: a read COUNT (bounds tiny-file polling, where bytes stay small but
 * the line count explodes) and total recorded BYTES (bounds large-file reads).
 * Generous for document-driven pipelines (tens of reads of KB-scale shards).
 */
export const PROJECT_FILE_MAX_READS = 1000;
export const PROJECT_FILE_TOTAL_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Per-instance total-call budget (Story 52.4, AC5 — contract §동시성 계약's
 * separate axis ⑴). Counts ACTUAL engine send attempts (fresh /
 * recovered-resend / recovered-continue — one per intent record); cache
 * replays and transcript harvests cost nothing, so a resume never
 * double-bills recovery (SM Decision 5). 500 covers a BMad pipeline of tens
 * of calls many times over while a sequential infinite prompt loop is cut in
 * the hundreds, long before an unattended run burns an unbounded bill. The
 * count survives restarts: it is reconstructed from the checkpoint's intent
 * records (a memory-only counter would reset on restart and become a bypass).
 */
export const DEFAULT_TOTAL_CALL_BUDGET = 500;

/**
 * Container heartbeat period (Story 52.4, AC6). The container self-reports
 * process.cpuUsage() on this timer; a blocked event loop (synchronous CPU
 * runaway) is detected as heartbeat SILENCE. 1s is frequent enough for
 * minute-scale gap/budget limits while the idle cost is negligible.
 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 1000;

/**
 * Heartbeat-gap kill threshold (Story 52.4, AC6 — synchronous-runaway axis).
 * Armed only after the FIRST heartbeat arrives (container boot/loader time
 * varies and must not count). 60s of event-loop silence is far beyond any GC
 * pause or CI load hiccup (false positives would kill healthy containers),
 * yet cuts a `for(;;){}` runaway within a minute. Tests inject small values.
 */
export const DEFAULT_HEARTBEAT_GAP_LIMIT_MS = 60_000;

/**
 * Container boot deadline (RU-14.2 v2 #8) — fork to FIRST heartbeat. The
 * container beats only once its isolate is built (module loads, the esbuild
 * transforms, the isolate), and the gap watch arms on that beat, so a boot
 * that never finishes (an esbuild service that never answers) used to leave
 * the instance `running` with no script line run, forever. Boot normally
 * takes well under a second; the margin covers a loaded machine or a scanner
 * holding the binaries. Past it the instance error-pauses (resumable).
 */
export const DEFAULT_CONTAINER_BOOT_LIMIT_MS = 120_000;

/**
 * Cumulative JS CPU budget per container generation (Story 52.4, AC6 — the
 * async-burn axis the gap check cannot see). Measured from the container's
 * SELF-REPORTED process.cpuUsage() delta since script start (loader/boot CPU
 * excluded); time spent awaiting engine turns costs nothing because the
 * container event loop is idle then (51.2 대기·CPU 분리 measured property,
 * re-measured as product behavior in the 52.4 suite). 10 CPU-minutes is far
 * above any legitimate glue-script workload — scripts orchestrate agents,
 * they don't compute — while an async busy-loop is cut well before an
 * unattended run monopolizes a core for hours. Tests inject small budgets.
 */
export const DEFAULT_CPU_BUDGET_MS = 10 * 60 * 1000;

/**
 * Container memory budget in MiB (Story 52.4, AC6). Injected at fork time
 * via NODE_OPTIONS --max-old-space-size (the container's own V8 heap cap —
 * the 51.2-measured mechanism) AND, since Story 54.4, applied as the script
 * isolate's `memoryLimit`: the script heap is the isolate's, which the
 * process-wide flag does not bind (measured), so the container derives the
 * isolate limit from this same value. A V8 HEAP limit, not an OS memory
 * policy — an over-budget isolate is disposed and the container exits
 * non-zero while the host survives the process boundary. 512 MiB is generous
 * for glue scripts (the tsx loader itself needs headroom in dev/test runs)
 * while an accidental accumulation loop dies without touching host memory.
 */
export const DEFAULT_CONTAINER_MAX_OLD_SPACE_MB = 512;

/**
 * Environment variables the container fork MAY inherit (2026-09-25 hardening,
 * RU-14 follow-up). The container used to receive the SERVER's whole
 * environment — every API key/secret the operator started Hammoc with was
 * readable by any script via `process.env` (measured: 124 vars visible).
 * The script surface is `api.*` only; env access was never a promised
 * capability, so the fork now passes an ALLOWLIST of non-secret OS
 * essentials (Windows needs SystemRoot/ComSpec for core APIs, both platforms
 * need temp/home paths for os.tmpdir()/os.homedir() and loader caches).
 * Matched case-insensitively (Windows env keys vary in casing). NODE_OPTIONS
 * is deliberately NOT inherited — the host composes its own (memory cap
 * only), so a server started with --inspect can no longer open a debug port
 * inside every script container. Since Story 54.4 a script cannot read any
 * environment at all (the isolate has no `process`); this allowlist stays as
 * the container Node's own boundary — the second layer of the defense.
 */
/**
 * Node flags for every process that creates a script isolate: isolated-vm's
 * documented requirement on Node 20+ (`--no-node-snapshot`, README §
 * requirements). Shared by the container fork (hostRunner) and the
 * availability probe (isolationAvailability) so the probe judges the exact
 * conditions the container runs under (RU-14 12th pass).
 */
export const ISOLATE_NODE_FLAGS: readonly string[] = ['--no-node-snapshot'];

export const CONTAINER_ENV_ALLOWLIST: readonly string[] = [
  // Windows core — many Win32 APIs fail without these.
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  // Windows spawn layer (libuv) force-injects these "required" vars into any
  // child regardless of the env block we pass — list them so the policy states
  // what the child actually sees. OS identity/paths, not secrets.
  'SYSTEMDRIVE',
  'LOGONSERVER',
  'USERDOMAIN',
  'USERNAME',
  // Executable/module resolution.
  'PATH',
  // Temp + home resolution (os.tmpdir / os.homedir, loader caches).
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
];

/**
 * Sub-instance call-depth cap (Story 52.3, AC6 — the ISSUE-143 runaway-
 * recursion guard). Enforced by the HOST at spawn time (parent depth + 1);
 * exceeding it rejects the run() call with the defined CHILD_DEPTH_EXCEEDED
 * error (caught = continue, uncaught = error-pause).
 *
 * Rationale for 8: legitimate composition is saved scripts calling saved
 * scripts a few levels deep — real pipelines observed so far need ≤3; 8
 * leaves generous headroom while an accidental self-recursion is cut after
 * single-digit spawns, long before it can exhaust process/disk budgets. This
 * cap is STRUCTURE-only; the cost defenses proper are the total-call/CPU/
 * memory budgets above (Story 52.4).
 */
export const MAX_CHILD_INSTANCE_DEPTH = 8;

/**
 * Checkpoint record budget per instance (RU-14 7th-pass #4/#5). Engine sends
 * are bounded by the total-call budget and file content by its bytes budget,
 * but a script can append records WITHOUT either: a `Date.now()` busy-wait
 * (one time record per call), a loop polling a name or a file that fails
 * (one failure record per attempt), a session() loop. Each grows the
 * checkpoint the host writes synchronously and re-parses on every resume.
 * Crossing this count is a budget kill (error-pause) — one bound for every
 * record-producing path instead of a budget per family. 100k records is far
 * above any legitimate run (a 500-call budget writes ~2k records).
 */
export const MAX_CHECKPOINT_RECORDS = 100_000;

/** Random bytes an instance may record (RU-14 9th pass — crypto.getRandomValues /
 * randomUUID): each is recorded and shipped back with every resume. 1 MiB is
 * 65536 UUIDs; a loop drawing more is a budget kill, not an unbounded
 * checkpoint. */
export const MAX_RECORDED_RANDOM_BYTES = 1024 * 1024;

/** Name bindings (saveAs) an instance may make (RU-14 11th pass): each one
 * rewrites the project's shared name table synchronously on the server's
 * main thread, so a loop binding unique names is a budget kill, not a
 * quadratic stall of every user. */
export const MAX_SESSION_BINDS = 1_000;

/**
 * Script containers alive at once, server-wide (RU-14 7th-pass #6). Every
 * saved-script call forks its own Node process; `parallel` over run() would
 * otherwise fork hundreds at once and exhaust host memory. A spawn past the
 * cap is REFUSED with a defined error (caught = continue) — never queued: a
 * parent holds its container while it waits for its children, so a queue
 * would deadlock a deep tree.
 */
export const MAX_LIVE_CONTAINERS = 32;

// ── Session permission-mode policy (2026-10 unattended-mode change) ─────────
//
// The runner family stays decoupled from product modules (hostRunner imports
// scriptRunner-internal files only), so the permission-mode vocabulary and
// the widen judgment live HERE as runner policy. A guard test cross-checks
// them against the product-side sources (`PermissionMode` in @hammoc/shared,
// `clampPermissionMode` in utils/mcpToolPolicy) so the two cannot drift.

/** Claude permission modes `session({ permissionMode })` accepts — the
 * runtime mirror of shared `PermissionMode`. */
export const SESSION_PERMISSION_MODES: readonly string[] = [
  'default',
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'plan',
  'dontAsk',
];

/**
 * Would running at `requested` be WIDER (more unattended autonomy) than the
 * instance's `ceiling`? The one-way valve of utils/mcpToolPolicy
 * (`clampPermissionMode`), restated as runner policy:
 *
 *  · plan ceiling      → only plan fits (plan blocks execution; anything else widens)
 *  · plan requested    → never widens (the most restrictive mode)
 *  · dontAsk ceiling   → only dontAsk / default / plan fit (RU-05 #7: dontAsk
 *                        auto-DENIES while its rank-mates auto-ALLOW — the
 *                        approval-axis rank alone cannot see that widening)
 *  · otherwise         → approval-axis rank comparison
 *                        (Ask[default] 0 < acceptEdits 1 < auto 2 < Bypass[bypassPermissions/dontAsk] 3)
 *
 * `auto` sits strictly above `acceptEdits` (RU-14.1 v2 #11 / RU-05.1 v2 #3,
 * owner decision 2026-10-27): acceptEdits auto-approves edits only and still
 * asks for the rest, while auto's classifier approves Bash too — sharing one
 * rank let an acceptEdits ceiling run auto sessions and made the
 * narrower-of-two pick depend on argument order. auto stays below Bypass, so
 * an auto ceiling never yields bypassPermissions.
 */
export function permissionModeWidens(ceiling: string, requested: string): boolean {
  if (ceiling === requested) return false;
  if (requested === 'plan') return false;
  if (ceiling === 'plan') return true;
  if (ceiling === 'dontAsk') return requested !== 'default';
  const rank = (mode: string): number =>
    mode === 'default' ? 0
    : mode === 'acceptEdits' ? 1
    : mode === 'auto' ? 2
    : 3; // bypassPermissions / dontAsk — the prompt-skipping tier
  return rank(requested) > rank(ceiling);
}

/** `api.log()` line cap — a log is a one-line progress note, not a payload.
 * Applied by the HOST before the line reaches any trace sink, so a live run
 * and a dry run keep the same bound. */
export const SCRIPT_LOG_LINE_MAX_CHARS = 500;

/** The first `max` UTF-16 units as a FLAT copy — a plain slice() keeps the whole original
 * string alive behind the kept part — never ending on half a surrogate pair. The one cut
 * every bounded runner text (log lines, tree previews, MCP rows) goes through. */
export function cutFlat(text: string, max: number): string {
  const last = text.charCodeAt(max - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return Buffer.from(text.slice(0, end), 'utf16le').toString('utf16le');
}
/** Log nodes a trace keeps per instance (the most recent) — a loop that logs
 * every iteration must not grow a tree without bound. */
export const TRACE_MAX_LOG_NODES = 200;
/** Bounds on what a log line's logical path may cost the host: a path
 * longer than this, or a new path once this many distinct ones have logged
 * in the generation, is not traced (nested parallel() can mint paths of any
 * length and number — the kept log nodes carry them, and the host keeps one
 * counter per path). */
export const LOG_PATH_MAX_CHARS = 1024;
export const LOG_PATHS_MAX = 10_000;
/** Bounds on an execution-site snapshot (the isolate keeps within them; a
 * larger one is not the runtime's and is ignored). */
export const EXEC_SITES_MAX = 64;
export const EXEC_SITE_LOOPS_MAX = 16;
