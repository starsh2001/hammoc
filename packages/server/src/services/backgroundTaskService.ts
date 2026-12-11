/**
 * ISSUE-134 — the post-turn view of background work.
 *
 * Two ledgers already knew half of this each and neither survived the turn:
 *   · `BackgroundTaskTracker` counts what a RUNNING turn is waiting on, and is
 *     discarded when the turn finalizes;
 *   · `readSessionTailState` re-derives that same ledger from the transcript, but
 *     collapses it to one boolean (`settled`) for the residency registry.
 * Neither says whether the OS still has anything running. This service joins the
 * transcript's "launched, never reported done" list to the process table's "an
 * engine still owns this session", and that join is the whole fix: the gap the
 * issue describes is precisely the state where the transcript says "pending" and
 * nothing anywhere says whether that is progress or a zombie.
 *
 * Every verdict here is CONSERVATIVE in one direction: it never claims a task is
 * dead on weak evidence. An unreadable process table, a missing output file and an
 * agent that leaves no trace all resolve to "cannot tell", never to "gone" — because
 * the only action attached to `gone` is telling the user their work is lost.
 *
 * One resolution (2026-09-18) sits BEFORE the verdicts and holds itself to strong
 * evidence only: a launch with no process of its own left in a READABLE process
 * table — nothing carries its shell command, or only processes that started outside
 * the launch do — is over (finished or killed) and leaves the list entirely (see
 * {@link outstandingLaunches}). Without it, a task
 * whose completion notification lost its turn (it finished in the same instant the
 * turn closed and the engine went away — routine under the queue runner, which
 * rotates sessions every iteration) polls as running→silent for eternity.
 */

import { statSync, openSync, readSync, closeSync } from 'node:fs';
import path from 'node:path';

import type {
  BackgroundTaskLiveness,
  BackgroundTaskOutputResponse,
  KillBackgroundTaskResponse,
  SessionBackgroundTasksResponse,
  SurvivingBackgroundTask,
} from '@hammoc/shared';
import { resolveBackgroundStaleNoticeMinutes } from '@hammoc/shared';

import {
  creationTimeMs,
  currentReaperPlatform,
  findEngineRoot,
  isSameProcessAlive,
  killSnapshotSurvivors,
  listLiveEngineSessions,
  listProcessTable,
  liveSnapshotMembers,
  pidExists,
  readCommandLines,
  readStdoutTargets,
  snapshotEngineTree,
  treeWalkSurvivesRootExit,
  walkEngineTree,
  type EngineTreeSnapshot,
  type ProcIdentity,
} from '../utils/engineProcessReaper.js';
import { readSessionTailState, type SurvivingLaunch } from '../utils/sessionTailState.js';
import { createLogger } from '../utils/logger.js';
import { sessionService } from './sessionService.js';
import { preferencesService } from './preferencesService.js';

const log = createLogger('backgroundTaskService');

/** How long a process-table scan answers for the session list before being re-taken. */
const ENGINE_SCAN_TTL_MS = 10_000;

/** A squeezed command shorter than this cannot identify a process — shared by kill
 *  attribution and the finished-launch resolution, which must agree on it. */
const MIN_COMMAND_NEEDLE_CHARS = 4;

/**
 * Slack around a launch's transcript times when asking "did this process come into
 * being during the launch". `ps lstart` has whole-second resolution, and the two
 * records are written around — not exactly at — the spawn they bracket.
 */
const LAUNCH_WINDOW_SLACK_MS = 5_000;

/** Bytes of output tail returned by default — enough to see what a task is doing now. */
export const OUTPUT_TAIL_BYTES = 16 * 1024;

/** Tool-use ids are opaque engine tokens — accept only the shape they actually have. */
const TOOL_USE_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;

/** The task-id shape the background-task routes and tools accept (Story 61.5 — one check). */
export function isValidToolUseId(toolUseId: string | undefined): boolean {
  return TOOL_USE_ID_RE.test(toolUseId ?? '');
}

/**
 * A task's output path is taken from the engine's own launch acknowledgement, so it is
 * transcript-derived text reaching `open()`. This is the shape it must have:
 *
 *   …<sep>claude[-<uid>]<sep><project-slug><sep><session-id><sep>tasks<sep><task-id>.output
 *
 * The engine's temp folder is `claude` on Windows and `claude-<numeric uid>` on POSIX
 * (`/tmp/claude-0/…` in Docker — RU-01.1.1 v2 #17). Both spellings are accepted on any
 * server platform: both must pass the same pinned segments.
 *
 * Checking the shape rather than a prefix is what makes traversal impossible: the last
 * three segments are pinned to values the caller already validated (the session id in
 * the URL, the task id from the same ack), and `tasks` / `claude` are literals. A path
 * with `..` in it cannot satisfy the pinned segments after normalization.
 */
export function isTaskOutputPath(candidate: string, sessionId: string, taskId: string | null): boolean {
  if (!taskId) return false;
  const normalized = path.normalize(candidate);
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  if (segments.length < 5) return false;
  const [file, tasksDir, session, , claudeDir] = [...segments].reverse();
  return (
    file === `${taskId}.output` &&
    tasksDir === 'tasks' &&
    session.toLowerCase() === sessionId.toLowerCase() &&
    ENGINE_TEMP_DIR_RE.test(claudeDir)
  );
}

/** The engine temp folder: `claude` (Windows) or `claude-<uid>` (POSIX). */
const ENGINE_TEMP_DIR_RE = /^claude(?:-\d+)?$/;

/**
 * Normalized form used to recognise a launched command inside a descendant process's
 * command line.
 *
 * The shell rewrites the command on its way into argv — bash wraps it in
 * `eval '…'` and escapes embedded quotes as `'\''`, WMIC re-escapes `&`/`<`/`>` as XML
 * entities, and a multi-line heredoc arrives folded. Every one of those transforms
 * touches only punctuation and whitespace, so dropping both from BOTH sides makes the
 * comparison survive all of them at once — far more robust than modelling each quoting
 * rule. Command text alone never decides ownership: it is compared against ONE
 * process's argv at a time, and a process outside this session's engine tree must also
 * have come into being during the launch (see {@link launchWindow}).
 */
export function squeezeCommand(text: string): string {
  return text.replace(/[^a-zA-Z0-9]/g, '');
}

/** Epoch ms of the last write to a file, or null when it cannot be read. */
function mtimeOf(filePath: string): number | null {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Judge one surviving launch.
 *
 * Order matters and encodes the confidence ranking:
 *  1. output file written recently → `running` (definitive: it produced bytes just
 *     now). This outranks the engine check — since the watchdog stopped reaping on
 *     expiry (2026-09-16), an evicted engine's background children are EXPECTED to
 *     outlive it (see {@link backgroundTaskService.releaseEngineTree}), so
 *     "no engine" no longer implies "nothing left alive";
 *  2. output file gone stale       → `silent` (it may be blocked, or merely quiet
 *     — engine or not, the meaning is the same);
 *  3. no output file at all:
 *     · command seen in the process table → `running` (a Monitor loop has no output
 *       file — the engine keeps its events in-process — but its shell is in the table,
 *       and that is direct evidence, stronger than any engine check; before this the
 *       resurrected orphan read `gone`, with its stop button disabled, while the
 *       very process that resurrected it kept running);
 *     · engine alive (or the table unreadable — not evidence of death) → `unknown` (agents run inside the engine and leave no
 *       filesystem trace — saying "running" here would be a guess dressed as a fact);
 *     · engine gone  → `gone` (the one shape where engine death IS definitive:
 *       traceless work runs inside the engine process and cannot have outlived it).
 */
function judge(
  launch: SurvivingLaunch,
  sessionId: string,
  engineAlive: boolean,
  processSeen: boolean,
  silenceThresholdMs: number,
  now: number,
): SurvivingBackgroundTask {
  const base = {
    toolUseId: launch.toolUseId,
    toolName: launch.toolName,
    description: launch.description,
    taskId: launch.taskId,
    outputPath: launch.outputPath,
    launchedAt: launch.launchedAt,
  };
  const usablePath =
    launch.outputPath && isTaskOutputPath(launch.outputPath, sessionId, launch.taskId)
      ? launch.outputPath
      : null;
  const lastOutputMs = usablePath ? mtimeOf(usablePath) : null;
  if (lastOutputMs === null) {
    const liveness: BackgroundTaskLiveness = processSeen ? 'running' : engineAlive ? 'unknown' : 'gone';
    return { ...base, liveness, lastOutputMs: null, silentForMs: null };
  }
  const silentForMs = Math.max(0, now - lastOutputMs);
  return {
    ...base,
    liveness: silentForMs >= silenceThresholdMs ? 'silent' : 'running',
    lastOutputMs,
    silentForMs,
  };
}

/**
 * Process trees adopted from an engine teardown: session token (lowercased) → the
 * engine's descendant identities, captured at `close()`.
 *
 * The ledger-hold watchdog used to REAP these processes on expiry; since 2026-09-16
 * a teardown only hands the turn over (while `backgroundProcessSurvival` is on, the
 * default) — the work survives, this view shows it (the output-file axis in
 * {@link judge} needs no process data), and killing is the user's per-task decision.
 * What DOES need process data is that kill: attribution walks the engine's
 * descendant tree, and a dead engine's tree can no longer be walked. So EVERY
 * teardown path (idle retirement, LRU eviction, watchdog expiry, explicit close)
 * captures the tree from the engine's own links and parks the identities here
 * for {@link backgroundTaskService.killTask} to merge. Until 2026-09-20 only the
 * expiry path did, so a task that outlived an idle retirement could be listed but
 * not stopped.
 *
 * In-memory on purpose: a server restart forfeits only this parked attribution,
 * degrading exactly one action — per-task stop then answers `matched: false` and
 * the user falls back to the OS. The identity re-check in `killSnapshotSurvivors`
 * makes stale entries safe (a reused pid is skipped, never killed).
 */
const adoptedOrphanTrees = new Map<string, ProcIdentity[]>();

/**
 * Story BS-35: session ids whose torn-down engine left a surviving process tree
 * parked here — candidates for "still has background work" after the engine is gone.
 * Lower-cased (the ledger's key form).
 */
export function listAdoptedOrphanSessions(): string[] {
  return [...adoptedOrphanTrees.keys()];
}

/** The user's teardown policy: leave background processes running (default) or kill the tree. */
export async function survivalEnabled(): Promise<boolean> {
  try {
    const prefs = await preferencesService.getEffectivePreferences();
    return prefs.backgroundProcessSurvival ?? true;
  } catch {
    return true;
  }
}

/**
 * Cached process-table scan — shared by the per-session read and the session-list badge.
 * `sessions` is null when the table could not be read ("cannot tell", not "no engines").
 * `startedAt` is when the sweep began: an engine spawned after it cannot be in it.
 */
let engineScan: { at: number; startedAt: number; sessions: Map<string, ProcIdentity> | null } | null = null;
let engineScanInFlight: { startedAt: number; promise: Promise<Map<string, ProcIdentity> | null> } | null = null;

/**
 * The engine scan, from the cache while it is younger than the TTL. `notBefore` asks for
 * one whose sweep began no earlier than that instant (RU-01.1.1 v2 #19): a cached
 * "no engine for this session" taken before a just-spawned engine existed is not
 * evidence that it is gone.
 */
async function scanEngines(notBefore?: number): Promise<Map<string, ProcIdentity> | null> {
  const fresh = (startedAt: number) => notBefore === undefined || startedAt >= notBefore;
  if (engineScan && Date.now() - engineScan.at < ENGINE_SCAN_TTL_MS && fresh(engineScan.startedAt)) {
    return engineScan.sessions;
  }
  if (engineScanInFlight && fresh(engineScanInFlight.startedAt)) return engineScanInFlight.promise;
  const startedAt = Date.now();
  const promise = listLiveEngineSessions()
    .then((sessions) => {
      // A slower, older sweep must not overwrite a newer one's answer.
      if (!engineScan || engineScan.startedAt <= startedAt) engineScan = { at: Date.now(), startedAt, sessions };
      return sessions;
    })
    .finally(() => {
      if (engineScanInFlight?.promise === promise) engineScanInFlight = null;
    });
  engineScanInFlight = { startedAt, promise };
  return promise;
}

/**
 * The POLLED caller's view of the engine scan: whatever the last one saw, never a
 * wait. An expired cache schedules its refresh and still answers from the old
 * snapshot, so the sweep happens beside the request instead of inside it.
 *
 * Separate from {@link scanEngines} because the two callers want opposite things —
 * the per-session read the user opened deliberately waits for a fresh answer, while
 * the session-list badge must never put a process sweep in the critical path of an
 * endpoint that is polled every few seconds.
 */
function cachedEngines(): Map<string, ProcIdentity> | null {
  if (!engineScan || Date.now() - engineScan.at >= ENGINE_SCAN_TTL_MS) {
    void scanEngines().catch(() => undefined);
  }
  return engineScan?.sessions ?? null;
}

/**
 * The per-session read's engine answer: false only on evidence that the session has no
 * engine — the absence of the "gone" verdict and the "engine gone" banner rest on it
 * (RU-01.1.1 v2 #19). A cached absence measured before this request may predate an
 * engine spawned since, so absence is confirmed by a sweep begun after the request; an
 * unreadable table proves nothing either way and is not read as absence.
 */
async function engineNotGone(sessionId: string): Promise<boolean> {
  const key = sessionId.toLowerCase();
  const requestedAt = Date.now();
  let engines = await scanEngines();
  if (engines !== null && !engines.has(key)) engines = await scanEngines(requestedAt);
  return engines === null || engines.has(key);
}

/** One process of the command table: its squeezed argv and when it came into being. */
interface CommandEntry {
  pid: number;
  /** The parent pid — lets a process with no output-file link of its own be placed by its children's. */
  parentPid: number;
  squeezed: string;
  /** Epoch ms of the process start, or null when the OS value did not parse. */
  createdAt: number | null;
}

/** Cached per-process command table — the per-task half of the liveness answer,
 *  taken only when a transcript still lists a matchable launch. `generation` is the
 *  {@link commandTableGeneration} the sweep began under. */
let commandTableScan: { at: number; generation: number; entries: CommandEntry[] | null } | null = null;
let commandTableScanInFlight: { generation: number; promise: Promise<CommandEntry[] | null> } | null = null;

/**
 * Bumped whenever this server kills processes (RU-01.1.1 v2 #21): a table swept before
 * the kill still lists the killed processes, so it must not answer afterwards — the
 * screen re-reads the list the moment the stop returns, and a pre-kill table would keep
 * the row "running" until the next poll. A sweep already in flight at the kill began
 * before it too, so its answer is neither served nor cached.
 */
let commandTableGeneration = 0;

function invalidateCommandTable(): void {
  commandTableGeneration += 1;
  commandTableScan = null;
}

async function scanCommandTable(): Promise<CommandEntry[] | null> {
  const generation = commandTableGeneration;
  if (commandTableScan && commandTableScan.generation === generation && Date.now() - commandTableScan.at < ENGINE_SCAN_TTL_MS) {
    return commandTableScan.entries;
  }
  if (commandTableScanInFlight && commandTableScanInFlight.generation === generation) return commandTableScanInFlight.promise;
  const promise = listProcessTable()
    .then((rows) => {
      const entries = rows === null
        ? null
        : rows.map((r) => ({
            pid: r.identity.pid,
            parentPid: r.parentPid,
            squeezed: squeezeCommand(r.args),
            createdAt: creationTimeMs(r.identity.creationDate),
          }));
      if (generation === commandTableGeneration) commandTableScan = { at: Date.now(), generation, entries };
      return entries;
    })
    .finally(() => {
      if (commandTableScanInFlight?.promise === promise) commandTableScanInFlight = null;
    });
  commandTableScanInFlight = { generation, promise };
  return promise;
}

/**
 * The POLLED caller's view of the command table — {@link cachedEngines}' contract
 * for the other half of the answer: the last dump (stale or not), never a wait; a
 * stale or missing one schedules the refresh. The dump is a full process sweep
 * (~2s on a busy Windows host), so awaiting it put that sweep inside the session
 * list on every TTL expiry for a project with a live engine that launched commands.
 */
function cachedCommandTable(): CommandEntry[] | null {
  if (!commandTableScan || Date.now() - commandTableScan.at >= ENGINE_SCAN_TTL_MS) {
    void scanCommandTable().catch(() => undefined);
  }
  return commandTableScan?.entries ?? null;
}

/** The process-table needle for a launch: its squeezed shell text, or null when the
 *  launch has no command (an agent) or the text is too short to identify anything. */
function needleOf(launch: SurvivingLaunch): string | null {
  const needle = squeezeCommand(launch.command ?? '');
  return needle.length >= MIN_COMMAND_NEEDLE_CHARS ? needle : null;
}

/**
 * When a launch's own process can have come into being: from its `tool_use` record to
 * its launch acknowledgement (open-ended when the ack carried no time), with slack.
 * null when the transcript gave no launch time — the launch cannot be placed.
 *
 * This is what ties a process to ONE launch. The command text cannot: the same
 * `npm run dev` runs in other projects, other sessions and the user's own terminals,
 * and the argv carries no session or task marker (measured 2026-10-26 — the engine's
 * shell wraps the command with a random cwd-file name, nothing else). A process started
 * before the launch, or after it was acknowledged, is somebody else's.
 *
 * The argv carries none, but a background Bash shell does carry one elsewhere: its
 * stdout / stderr are that task's output file (G-3 r10-12 — see
 * {@link launchWritingTo}). The window cannot tell apart two launches made in the same
 * response — their windows overlap — the output file can.
 */
function launchWindow(launch: SurvivingLaunch): { from: number; to: number } | null {
  if (launch.launchedAt === null) return null;
  return {
    from: launch.launchedAt - LAUNCH_WINDOW_SLACK_MS,
    to: launch.ackedAt === null ? Number.POSITIVE_INFINITY : launch.ackedAt + LAUNCH_WINDOW_SLACK_MS,
  };
}

/** Whether a process start time falls inside a launch's window. */
const startedDuring = (createdAt: number, window: { from: number; to: number }): boolean =>
  createdAt >= window.from && createdAt <= window.to;

/** pid → the files its stdout / stderr point at; a pid absent could not be read. */
type StdoutLinks = Map<number, string[]>;

/**
 * The launch whose output file a process writes to, or undefined when its links are
 * unknown or name no launch of this session (G-3 r10-12).
 *
 * The engine opens a background Bash shell's stdout and stderr on that task's own
 * output file — the path its launch acknowledgement names — and the shell's children
 * inherit it. Two launches of the same command have identical argv but different
 * output files, so this is the one fact that ties a process to ONE of them. Compared by
 * the pinned trailing segments ({@link isTaskOutputPath}): the OS spells the same file
 * differently (MSYS `/tmp/…`, macOS `/private/var/…`).
 */
function launchWritingTo(links: string[] | undefined, launches: SurvivingLaunch[], sessionId: string): SurvivingLaunch | undefined {
  if (!links || links.length === 0) return undefined;
  return launches.find((l) => l.taskId !== null && links.some((target) => isTaskOutputPath(target, sessionId, l.taskId)));
}

/** A process as far as the parent links go: its pid, its parent, and its start time. */
interface TreeNode {
  pid: number;
  parentPid?: number | null;
  createdAt: number | null;
}

/**
 * pid → its children. A child that started before its recorded parent is not linked: the
 * parent pid was reused by a later process, which is not the child's parent.
 */
function childrenIndex(nodes: TreeNode[]): Map<number, number[]> {
  const startOf = new Map(nodes.map((n) => [n.pid, n.createdAt]));
  const out = new Map<number, number[]>();
  for (const n of nodes) {
    if (n.parentPid === undefined || n.parentPid === null || n.parentPid === n.pid) continue;
    const parentStart = startOf.get(n.parentPid);
    if (parentStart !== undefined && parentStart !== null && n.createdAt !== null && n.createdAt < parentStart) continue;
    out.set(n.parentPid, [...(out.get(n.parentPid) ?? []), n.pid]);
  }
  return out;
}

/** The given pids with all their descendants. */
function withDescendants(pids: number[], childrenOf: Map<number, number[]>): number[] {
  const seen = new Set<number>();
  const frontier = [...pids];
  while (frontier.length > 0) {
    const pid = frontier.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    frontier.push(...(childrenOf.get(pid) ?? []));
  }
  return [...seen];
}

/**
 * {@link launchWritingTo} for a process that names no launch itself, answered by the
 * processes under it (RU-01.1.1 v2 verify29 #29).
 *
 * On Windows the engine runs a background Bash through Git Bash's launcher
 * (`Git\bin\bash.exe`), which starts the real MSYS shell (`Git\usr\bin\bash.exe`) and
 * waits for it. Both carry the command text, but only the MSYS shell has readable
 * stdout links — the launcher is not an MSYS process. The launcher is still that one
 * task's: its only job is the shell under it. So a process whose own links name no
 * launch belongs to the launch its descendants write to, when they all write to the
 * same one; descendants writing to two different launches settle nothing.
 */
function launchWritingFromTree(
  pid: number,
  links: StdoutLinks,
  childrenOf: Map<number, number[]>,
  launches: SurvivingLaunch[],
  sessionId: string,
): SurvivingLaunch | undefined {
  const own = launchWritingTo(links.get(pid), launches, sessionId);
  if (own) return own;
  let found: SurvivingLaunch | undefined;
  const seen = new Set<number>([pid]);
  const frontier = [...(childrenOf.get(pid) ?? [])];
  while (frontier.length > 0) {
    const child = frontier.pop()!;
    if (seen.has(child)) continue;
    seen.add(child);
    const writer = launchWritingTo(links.get(child), launches, sessionId);
    if (writer) {
      if (found && found.toolUseId !== writer.toolUseId) return undefined;
      found = writer;
      continue; // what runs under it inherits the same file
    }
    frontier.push(...(childrenOf.get(child) ?? []));
  }
  return found;
}

/**
 * Does the command table hold THIS launch's process?
 *  · `mine`    — a process carrying the command writes to this launch's output file,
 *                or started during the launch;
 *  · `unclear` — one carries the command but cannot be placed (no launch time, or an
 *                unparseable start time) — the pre-window answer, "present";
 *  · `absent`  — none carries it, or every one that does started outside the launch
 *                (another session's or the user's identical command) or writes to
 *                ANOTHER launch's output file (the same command launched twice — G-3
 *                r10-12: once one of the two was stopped, the other's shell, started in
 *                the same window, kept the stopped row "running").
 */
function attribute(
  launch: SurvivingLaunch,
  needle: string,
  table: CommandEntry[],
  writerOf?: (entry: CommandEntry) => SurvivingLaunch | undefined,
): 'mine' | 'unclear' | 'absent' {
  const window = launchWindow(launch);
  let unclear = false;
  for (const entry of table) {
    if (!entry.squeezed.includes(needle)) continue;
    const writer = writerOf?.(entry);
    if (writer) {
      if (writer.toolUseId === launch.toolUseId) return 'mine';
      continue;
    }
    if (window === null || entry.createdAt === null) unclear = true;
    else if (startedDuring(entry.createdAt, window)) return 'mine';
  }
  return unclear ? 'unclear' : 'absent';
}

/**
 * The silence threshold of the "may be stuck" verdict: the user's
 * `backgroundStaleNoticeMinutes` — the SAME number the in-turn waiting card already
 * escalates on, read through the SAME shared resolver (one range, one default). Reusing
 * it rather than inventing a second threshold keeps one promise on screen: "no sign of
 * life for N minutes means this may be stuck", worded identically whether the turn is
 * still open or long over. Unreadable preferences fall back to the resolver's default.
 */
async function silenceThresholdMs(): Promise<number> {
  let minutes: unknown;
  try {
    minutes = (await preferencesService.getEffectivePreferences()).backgroundStaleNoticeMinutes;
  } catch {
    /* the resolver's default */
  }
  return resolveBackgroundStaleNoticeMinutes(minutes) * 60_000;
}

/**
 * The transcript half of the answer — no process table, no filesystem beyond the
 * single transcript read this performs.
 *
 * Both halves come back together because they come from the SAME read. Asking for
 * them one at a time meant the session-list path read the same transcript twice for
 * every session carrying a live engine — then a synchronous read that blocked every
 * connected client while another session was mid-stream (ISSUE-139). The read is now
 * asynchronous over the incremental transcript cache, and covers the WHOLE transcript:
 * a task launched hours ago is in the ledger however much the conversation wrote
 * since (RU-01.1.2 v2 #3). One snapshot also removes the chance of the two halves
 * disagreeing because the file grew between them.
 *
 * `declaredDone` are the launches the transcript declared over WITHOUT a `completed`
 * (stopped / killed / failed). Their word is not final under process survival: an
 * engine that resumes a session declares every launch it has no completion record
 * for `stopped` without consulting the OS — that is exactly the launch whose previous
 * engine was retired around it, and whose process this policy deliberately left
 * running.
 */
async function tailLaunches(
  projectSlug: string,
  sessionId: string
): Promise<{ pending: SurvivingLaunch[]; declaredDone: SurvivingLaunch[] }> {
  const state = await readSessionTailState(sessionService.getSessionFilePath(projectSlug, sessionId));
  return {
    pending: state?.backgroundTasks ?? [],
    declaredDone: state?.declaredDoneLaunches ?? [],
  };
}

/** A launch the bar should list, with whether the process table vouched for it. */
interface OutstandingLaunch {
  launch: SurvivingLaunch;
  /** True when the launched command was found in a READABLE process table. */
  processSeen: boolean;
}

/**
 * Everything the bar should list — the transcript's ledger, corrected by the process
 * table in BOTH directions with one scan:
 *
 *  · A launch never reported done is DROPPED when no process of its own is in a
 *    readable table — nothing carries its command, or only processes that started
 *    outside the launch do (another session's identical `npm test` says nothing
 *    about this one). A completion notification needs a turn to land in; a task that
 *    finishes in the same instant its turn closes and its engine goes away leaves the
 *    ledger saying "launched, never reported done" forever. Absence from a READABLE
 *    table is the one strong "it is over" evidence this file accepts. An unreadable
 *    table, or a launch with no needle (agents launch no process), resolves nothing.
 *
 *  · Under process survival, a launch the transcript declared over WITHOUT a
 *    `completed` is REVIVED when a process carrying its command started during that
 *    launch. That declaration is the resumed engine's guess, made without looking at
 *    the OS; presence of the launch's own process is the strong evidence here, so an
 *    unreadable table — or a process that cannot be placed — revives nothing.
 *
 * Each process is matched against its OWN argv. The table used to be one string of
 * every argv run together, which let the end of one process's command line and the
 * start of the next spell a command neither was running.
 *
 * Revival is ONE ROW PER DISTINCT COMMAND — the newest launch of that text whose own
 * process is found. A Monitor re-armed after every abort produces launch after launch
 * of the same command: one surviving loop would otherwise resurrect every one of them,
 * and the bar grew a row per retry (BangShot 72bb57dd, 2026-09-21: eight rows for one
 * process). The per-task kill treats a same-text launch that is not listed as its own
 * row the same way: the one row IS the handle on whatever runs that command.
 *
 * Where one command text belongs to more than one launch and one of them has an output
 * file, the processes carrying it are also asked which output file they write to
 * (G-3 r10-12, {@link launchWritingTo}) — read only then, and only by a caller that may
 * wait (`readStdout` null = no evidence, the pre-r10-12 answer).
 */
async function outstandingLaunches(
  projectSlug: string,
  sessionId: string,
  readCommandTable: () => Promise<CommandEntry[] | null> | CommandEntry[] | null = scanCommandTable,
  readStdout: ((pids: number[]) => Promise<StdoutLinks>) | null = readStdoutTargets,
): Promise<OutstandingLaunch[]> {
  const { pending, declaredDone } = await tailLaunches(projectSlug, sessionId);
  const revivable = declaredDone.length > 0 && (await survivalEnabled()) ? declaredDone : [];
  const needsTable = pending.some((l) => needleOf(l) !== null) || revivable.some((l) => needleOf(l) !== null);
  const table = needsTable ? await readCommandTable() : null;

  let writerOf: ((entry: CommandEntry) => SurvivingLaunch | undefined) | undefined;
  if (table !== null && readStdout !== null) {
    const byNeedle = new Map<string, SurvivingLaunch[]>();
    for (const launch of [...pending, ...revivable]) {
      const needle = needleOf(launch);
      if (needle !== null) byNeedle.set(needle, [...(byNeedle.get(needle) ?? []), launch]);
    }
    const shared = [...byNeedle].filter(([, ls]) => ls.length > 1 && ls.some((l) => l.outputPath !== null)).map(([n]) => n);
    const carriers = shared.length === 0 ? [] : table.filter((e) => shared.some((n) => e.squeezed.includes(n))).map((e) => e.pid);
    if (carriers.length > 0) {
      // A carrier with no link of its own (the Windows Git Bash launcher) is placed by
      // the processes under it — read theirs too (verify29 #29).
      const childrenOf = childrenIndex(table);
      const links = await readStdout(withDescendants(carriers, childrenOf));
      const known = [...pending, ...declaredDone];
      writerOf = (entry) => launchWritingFromTree(entry.pid, links, childrenOf, known, sessionId);
    }
  }

  const out: OutstandingLaunch[] = [];
  const listedNeedles = new Set<string>();
  for (const launch of pending) {
    const needle = needleOf(launch);
    if (needle === null || table === null) {
      out.push({ launch, processSeen: false });
      continue;
    }
    if (attribute(launch, needle, table, writerOf) === 'absent') continue; // over — nothing of its own runs it
    listedNeedles.add(needle);
    out.push({ launch, processSeen: true });
  }
  if (table === null) return out;

  const newestByNeedle = new Map<string, SurvivingLaunch>();
  for (const launch of revivable) {
    const needle = needleOf(launch);
    if (needle === null || listedNeedles.has(needle)) continue;
    if (attribute(launch, needle, table, writerOf) !== 'mine') continue;
    const prev = newestByNeedle.get(needle);
    if (!prev || (launch.launchedAt ?? 0) >= (prev.launchedAt ?? 0)) newestByNeedle.set(needle, launch);
  }
  for (const launch of newestByNeedle.values()) out.push({ launch, processSeen: true });
  return out;
}

/** Every launch a client could be holding an id for — the lookup set behind output/kill. */
async function knownLaunches(projectSlug: string, sessionId: string): Promise<SurvivingLaunch[]> {
  const { pending, declaredDone } = await tailLaunches(projectSlug, sessionId);
  return [...pending, ...declaredDone];
}

/** Which transcript a closing engine wrote its launches to. */
export interface EngineTranscript {
  projectSlug: string;
  sessionId: string;
}

/**
 * The part of a captured engine tree that IS background work to hand over
 * (RU-01.1.1 v2 verify12 new-A): the processes running one of the session's launched
 * commands, with everything under them. An engine's tree holds more than its tasks —
 * the stdio MCP servers it starts from the user's and the project's settings live
 * under it for the engine's whole life — and those are the engine's to shut down,
 * not work to adopt. Counting them made every POSIX close of such an engine a
 * SIGKILL, skipping its exit work and SessionEnd hooks with no task anywhere.
 *
 * Recognised the way the rest of this file recognises a launch's process: its argv
 * carries the launched command, and it did not start outside the launch (see
 * {@link attribute}; the engine's own tree already ties it to this session). An agent
 * launch runs inside the engine and owns no process. A transcript with no matchable
 * launch reads no command line at all; an unreadable transcript keeps the whole tree
 * — losing a running task is the worse failure.
 */
async function taskProcessesOf(snapshot: EngineTreeSnapshot, transcript: EngineTranscript | null, tokens: string): Promise<ProcIdentity[]> {
  if (snapshot.descendants.length === 0 || !transcript) return [];
  let launches: Array<{ launch: SurvivingLaunch; needle: string }>;
  try {
    launches = (await knownLaunches(transcript.projectSlug, transcript.sessionId))
      .map((launch) => ({ launch, needle: needleOf(launch) }))
      .filter((l): l is { launch: SurvivingLaunch; needle: string } => l.needle !== null);
  } catch (err) {
    log.warn(`teardown hand-off: launch ledger unreadable for [${tokens}] — handing over the whole tree: ${err instanceof Error ? err.message : String(err)}`);
    return snapshot.descendants;
  }
  if (launches.length === 0) return [];
  const cmdLines = await readCommandLines(snapshot.descendants.map((d) => d.pid));
  const owned = new Set<number>();
  for (const proc of snapshot.descendants) {
    const line = squeezeCommand(cmdLines.get(proc.pid) ?? '');
    const createdAt = creationTimeMs(proc.creationDate);
    const isLaunch = line !== '' && launches.some(({ launch, needle }) => {
      if (!line.includes(needle)) return false;
      const window = launchWindow(launch);
      return window === null || createdAt === null || startedDuring(createdAt, window);
    });
    // The tree is in BFS order, so a parent is decided before its children.
    if (isLaunch || (proc.parentPid !== undefined && owned.has(proc.parentPid))) owned.add(proc.pid);
  }
  return snapshot.descendants.filter((d) => owned.has(d.pid));
}

/**
 * POSIX teardown hand-off (RU-01.1.1 v2 #14): SIGKILL the engine (identity
 * re-verified) before the SDK's SIGTERM lets it stop its background tasks, then
 * report which of the task processes are still alive. Best-effort: an unreadable
 * table keeps the given list (the kill re-checks identity later anyway).
 */
async function endEngineForHandOff(snapshot: EngineTreeSnapshot, tokens: string): Promise<ProcIdentity[]> {
  if (snapshot.root) {
    try {
      await killSnapshotSurvivors({ root: snapshot.root, descendants: [] });
    } catch (err) {
      log.warn(`teardown hand-off: ending the engine failed for [${tokens}]: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    const alive = await liveSnapshotMembers(snapshot.root ? [snapshot.root, ...snapshot.descendants] : snapshot.descendants);
    if (snapshot.root && alive.some((p) => p.pid === snapshot.root!.pid)) {
      log.warn(`teardown hand-off: the engine for [${tokens}] could not be ended before its own shutdown — its background process(es) may stop with it`);
    }
    return snapshot.descendants.filter((d) => alive.some((p) => p.pid === d.pid));
  } catch (err) {
    log.warn(`teardown hand-off: survivor check failed for [${tokens}]: ${err instanceof Error ? err.message : String(err)}`);
    return snapshot.descendants;
  }
}

export const backgroundTaskService = {
  /**
   * Find a live engine's process by its session tokens. `chatService` asks this
   * ONCE, early in the engine's life, so the teardown does not have to look the
   * engine up while it is being stopped (see {@link beginEngineTreeCapture}).
   * `spawnedAt` is when the caller created the engine's query: the session can run
   * more than one engine at once (a closing one and its successor), and the caller
   * means its own (see findEngineRoot).
   * Best-effort: null when the engine cannot be found or the table cannot be read.
   */
  /**
   * RU-01.1.1 v2 #20: the two halves of "is the located engine process still running".
   * `engineProcessExists` is the synchronous pid probe (any process at that pid);
   * `engineStillRunning` re-verifies the identity (pid reuse), null = cannot tell.
   */
  engineProcessExists(engine: ProcIdentity): boolean {
    return pidExists(engine.pid);
  },

  async engineStillRunning(engine: ProcIdentity): Promise<boolean | null> {
    try {
      return await isSameProcessAlive(engine);
    } catch {
      return null;
    }
  },

  async locateEngine(searchTokens: string[], spawnedAt?: number): Promise<ProcIdentity | null> {
    try {
      return await findEngineRoot(searchTokens, undefined, undefined, spawnedAt);
    } catch (err) {
      log.warn(`engine lookup failed for [${searchTokens.map((t) => t.slice(0, 8)).join(',')}]: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  },

  /**
   * Engine teardown, step 1 — start capturing the engine's process tree, and hand
   * back the function that finishes the capture. Kills nothing.
   *
   * Called by `chatService.close()` BEFORE the engine is stopped; the finisher runs
   * AFTER, and its result goes to {@link releaseEngineTree}. The split exists because
   * the two halves of the capture have opposite timing needs. The tree must be read
   * from the engine's own links — a dead engine cannot be found by its argv, and on
   * POSIX its orphans are re-parented the moment it exits, so there the whole read
   * (one `ps` listing) happens up front. But a stop that is waiting on this capture is
   * a stop that has not reached the engine: on Windows the walk is one WMIC call per
   * process, seconds in all, while the engine keeps generating and can take a queued
   * steer the user just cancelled. Windows keeps a dead parent's pid on its children,
   * so there the walk is deferred to the finisher and the engine is stopped first.
   *
   * `knownRoot` is the early {@link locateEngine} answer, so the engine lookup itself
   * is normally already done; without one the lookup happens here, while the engine
   * is still alive — by the engine's `spawnedAt`, since a successor of the same
   * session may already be running beside it.
   *
   * Best-effort: a failed capture finishes as null, and the release then has nothing
   * to act on — under survival that degrades per-task stop to `matched: false`; under
   * kill it leaves the children running, the conservative failure for a kill.
   */
  async beginEngineTreeCapture(
    searchTokens: string[],
    knownRoot?: Promise<ProcIdentity | null> | null,
    spawnedAt?: number,
  ): Promise<() => Promise<EngineTreeSnapshot | null>> {
    const root = (await knownRoot) ?? (await this.locateEngine(searchTokens, spawnedAt));
    if (!root) return async () => null;
    const walk = async (): Promise<EngineTreeSnapshot | null> => {
      try {
        return await walkEngineTree(root);
      } catch (err) {
        log.warn(`teardown snapshot failed for [${searchTokens.map((t) => t.slice(0, 8)).join(',')}]: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    };
    if (treeWalkSurvivesRootExit()) return walk;
    const snapshot = await walk();
    return async () => snapshot;
  },

  /**
   * Engine teardown, step 2 — decide the fate of what step 1 captured, by the
   * `backgroundProcessSurvival` preference read NOW (a settings change applies to the
   * next teardown without re-wiring anything):
   *   · survival (default): park the background-task processes among the descendants
   *     (see taskProcessesOf — not the engine's MCP servers) for per-task stop and
   *     leave them running — the background-task bar owns them from here;
   *   · kill: terminate every survivor (identity re-verified, server pid excluded),
   *     root included in case the engine's own close left it — the Claude Desktop
   *     shape, where the idle teardown takes the whole process tree with it.
   *
   * Called right after the engine's input is closed. What the SDK does next differs
   * by platform (RU-01.1.1 v2 #14, sdk-upstream-issues §42): 2s later win32 waits 5s
   * more and then hard-kills the engine — its children live on — while POSIX sends
   * SIGTERM, and the engine's SIGTERM handling stops every background task it runs.
   * So on POSIX, survival with a background task to hand over ends the engine itself first,
   * with SIGKILL, as win32 ends — skipping the engine's exit work (its last records,
   * SessionEnd hooks) exactly as win32 does — and adopts only what is then alive.
   */
  async releaseEngineTree(
    searchTokens: string[],
    snapshot: EngineTreeSnapshot | null,
    transcript: EngineTranscript | null,
  ): Promise<void> {
    if (!snapshot) return;
    const tokens = searchTokens.map((t) => t.slice(0, 8)).join(',');
    if (await survivalEnabled()) {
      // Only the background tasks are handed over; anything else under the engine
      // (its MCP servers) is left to the engine's own shutdown.
      const tasks = await taskProcessesOf(snapshot, transcript, tokens);
      if (tasks.length === 0) {
        log.info(`teardown hand-off: no background-task process under the engine for [${tokens}] (${snapshot.descendants.length} other process(es) left to its own shutdown) — nothing to adopt`);
        return;
      }
      snapshot = { root: snapshot.root, descendants: tasks };
      if (currentReaperPlatform() === 'posix') {
        // The POSIX snapshot was read before the close; adopt what outlived the engine.
        const survivors = await endEngineForHandOff(snapshot, tokens);
        if (survivors.length === 0) {
          log.info(`teardown hand-off: the engine's ${snapshot.descendants.length} background process(es) for [${tokens}] ended with it — nothing to adopt`);
          return;
        }
        snapshot = { root: snapshot.root, descendants: survivors };
      }
      // MERGE into what earlier teardowns of the same session parked: a session runs
      // through many engines, and the previous engine's survivors are still alive and
      // still this session's (on POSIX they were re-parented away, so this record is
      // the only handle left on them). Stale entries are harmless — the kill re-checks
      // identity and drops what it finds dead. But a pid names one live process at a
      // time: an earlier entry under a pid this snapshot just saw alive is either this
      // very process or a dead one whose pid was reused, so the fresh identity
      // replaces it — keeping the stale one would make the kill's identity re-check
      // refuse the live survivor.
      const fresh = new Set(snapshot.descendants.map((d) => d.pid));
      for (const token of searchTokens) {
        const key = token.toLowerCase();
        const earlier = (adoptedOrphanTrees.get(key) ?? []).filter((p) => !fresh.has(p.pid));
        adoptedOrphanTrees.set(key, [...earlier, ...snapshot.descendants]);
      }
      log.info(
        `teardown hand-off: adopted ${snapshot.descendants.length} surviving process(es) [${snapshot.descendants.map((d) => `${d.pid}:${d.name}`).join(',')}] — visible in the background-task view; stopping them is a per-task user action`,
      );
      return;
    }
    if (snapshot.descendants.length === 0 && !snapshot.root) return;
    try {
      const result = await killSnapshotSurvivors(snapshot);
      log.info(`teardown kill (process survival off) for [${tokens}]: killed=[${result.killed.join(',')}] skipped=[${result.skipped.join(',')}]`);
    } catch (err) {
      log.warn(`teardown kill failed for [${tokens}]: ${err instanceof Error ? err.message : String(err)}`);
    }
  },

  /** Full per-session answer: what is outstanding, and whether it is alive. */
  async listTasks(projectSlug: string, sessionId: string): Promise<SessionBackgroundTasksResponse> {
    const launches = await outstandingLaunches(projectSlug, sessionId);
    const threshold = await silenceThresholdMs();
    // Only pay for a process scan when the transcript says there is something to judge.
    const engineAlive = launches.length > 0 ? await engineNotGone(sessionId) : false;
    const now = Date.now();
    return {
      sessionId,
      engineAlive,
      silenceThresholdMs: threshold,
      tasks: launches.map(({ launch, processSeen }) => judge(launch, sessionId, engineAlive, processSeen, threshold, now)),
    };
  },

  /**
   * Outstanding-task counts for the session-list badge.
   *
   * Driven from the PROCESS TABLE, not from the session list: reading every listed
   * session's transcript tail would cost a megabyte per row, while the set of sessions
   * that can still have live background work is exactly the set with a live engine —
   * a handful, bounded by the residency cap.
   *
   * Never blocks on the process table: the list endpoint is polled, and a WMIC/ps sweep
   * in its critical path would tax every poll for a badge. A cold OR STALE cache returns
   * the snapshot it has and schedules the scan, so a changed count appears on the next
   * poll — the right trade for decoration, and the reason the per-session read (which
   * the user opened deliberately) is the one allowed to wait. Waiting only on the cold
   * case was not enough: once warm, every TTL expiry put the whole sweep back in the
   * request path, which is the shape this contract exists to forbid.
   */
  async countsForSessions(projectSlug: string, sessionIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (sessionIds.length === 0) return counts;
    const engines = cachedEngines();
    if (engines === null || engines.size === 0) return counts;
    for (const sessionId of sessionIds) {
      if (!engines.has(sessionId.toLowerCase())) continue;
      // Same resolution as the per-session read (shared 10s-TTL command-table cache,
      // taken only when a live-engine session actually still lists a launch) — the
      // badge must not count a task the opened session would no longer show — but
      // read without waiting, like the engine half above (so no output-file read either:
      // the decoration answers as it did before G-3 r10-12 for same-text launches).
      const pending = (await outstandingLaunches(projectSlug, sessionId, cachedCommandTable, null)).length;
      if (pending > 0) counts.set(sessionId, pending);
    }
    return counts;
  },

  /** Tail of one task's output file — the "what is it actually doing" read. */
  async readOutput(
    projectSlug: string,
    sessionId: string,
    toolUseId: string,
    maxBytes = OUTPUT_TAIL_BYTES,
  ): Promise<BackgroundTaskOutputResponse> {
    const empty: BackgroundTaskOutputResponse = { toolUseId, tail: '', totalBytes: 0, available: false };
    const launch = (await knownLaunches(projectSlug, sessionId)).find((l) => l.toolUseId === toolUseId);
    if (!launch?.outputPath || !isTaskOutputPath(launch.outputPath, sessionId, launch.taskId)) return empty;
    try {
      const size = statSync(launch.outputPath).size;
      const start = Math.max(0, size - maxBytes);
      const length = size - start;
      if (length <= 0) return { toolUseId, tail: '', totalBytes: size, available: true };
      const fd = openSync(launch.outputPath, 'r');
      try {
        const buf = Buffer.alloc(length);
        readSync(fd, buf, 0, length, start);
        return { toolUseId, tail: buf.toString('utf8'), totalBytes: size, available: true };
      } finally {
        closeSync(fd);
      }
    } catch {
      return empty;
    }
  },

  /**
   * Kill the OS processes belonging to ONE surviving task.
   *
   * Attribution starts from command text: the engine's descendants carry the launched
   * command in their argv (the launch ack's task id appears nowhere in the argv — only
   * in the output file a background Bash shell writes to, which settles ties between
   * same-text launches, below). Each descendant is assigned to the task whose
   * command matches it MOST specifically, which is what keeps `npm test` from claiming
   * the process that is really running `npm test --watch`. The matched processes plus
   * their transitive children are then handed to the reaper's existing survivor kill,
   * so the pid-reuse guard and the never-kill-the-server rule apply unchanged.
   *
   * Where the processes are looked for, in order:
   *  1. the live engine tree ∪ the tree adopted at teardown — the attributed handle;
   *  2. failing that, DEAD-PARENT ORPHANS anywhere in the process table whose argv
   *     carries the command AND that started during the launch (see
   *     {@link launchWindow}). This is the survivor the listing resurrected: its engine
   *     is gone and its adoption record did not survive a server restart (or the
   *     engine killed the command's shell on abort and left the grandchild). Nothing
   *     alive owns such a process, so claiming it can never take one out from under a
   *     running engine — which is the whole reason the parent must be dead, not
   *     merely "not an engine". A process with a live parent is somebody's and is left
   *     alone even when its argv matches; so is a dead-parent process that started
   *     outside the launch — the same command run by another session or the user.
   *
   * Identical commands launched more than once have identical needles, and the
   * longest-match rule cannot separate them. What does, in order (G-3 r10-12 — the
   * target used to win every such tie, so stopping one of two LIVE same-command tasks
   * killed both):
   *  a. the output file the process writes to ({@link launchWritingTo}) — a background
   *     Bash shell and its children carry their own task's file, whatever the text; a
   *     process with no link of its own (the Windows Git Bash launcher) goes by the
   *     file its descendants write to ({@link launchWritingFromTree});
   *  b. failing that, a same-text launch that is NOT a row of its own — a Monitor
   *     re-armed after each abort, whose earlier launches the list folds into the newest
   *     (one row per distinct command, see {@link outstandingLaunches}) — loses the tie
   *     to the target, so the row the user pressed stop on owns what runs that command;
   *  c. a same-text launch that IS its own row (still pending) is told apart by the
   *     launch windows — the process started during the target's and not during the
   *     other's. Still ambiguous (both made in one response) → left running: stopping
   *     somebody else's work is the failure this method exists to avoid, and the stop
   *     then answers `matched: false` like any task it cannot attribute.
   *
   * `matched: false` is a real answer, not a failure: an Agent task runs inside the
   * engine and owns no process, so there is nothing to kill without killing the engine.
   */
  async killTask(
    projectSlug: string,
    sessionId: string,
    toolUseId: string,
  ): Promise<KillBackgroundTaskResponse> {
    const nothing: KillBackgroundTaskResponse = { toolUseId, matched: false, killedPids: [], skippedPids: [] };
    const { pending, declaredDone } = await tailLaunches(projectSlug, sessionId);
    const launches = [...pending, ...declaredDone];
    const target = launches.find((l) => l.toolUseId === toolUseId);
    if (!target) return nothing;
    const targetNeedle = needleOf(target);
    const targetWindow = launchWindow(target);

    // The SHELL text, not the description: only what actually reached the shell can be
    // found in a process's argv. A task with no command (an Agent) contributes no
    // needle, which is why it can never accidentally claim someone else's process.
    const needles = launches.map(needleOf).filter((n): n is string => n !== null);
    // The text gate — the longest matching command wins, so `npm test` never claims the
    // process running `npm test --watch`. Same-text launches tie here; see below.
    const textIsTargets = (argv: string): boolean => {
      const line = squeezeCommand(argv);
      if (!line || targetNeedle === null) return false;
      let best: string | null = null;
      for (const needle of needles) {
        if (line.includes(needle) && (best === null || needle.length > best.length)) best = needle;
      }
      return best === targetNeedle;
    };
    const sameText = launches.filter((l) => l.toolUseId !== toolUseId && needleOf(l) === targetNeedle);
    const rivals = sameText.filter((l) => pending.includes(l)); // each still a row of its own
    // Output files are read only when a same-text launch exists — otherwise the text
    // decides alone. Read for the candidates AND what runs under them: a candidate with
    // no link of its own (the Windows Git Bash launcher) is placed by its children's
    // (verify29 #29, {@link launchWritingFromTree}).
    const readLinks = async (pids: number[], childrenOf: Map<number, number[]>): Promise<StdoutLinks> =>
      sameText.length > 0 && pids.length > 0 ? readStdoutTargets(withDescendants(pids, childrenOf)) : new Map();
    let undecided = 0;
    // Breaking the tie among same-text launches (the method's header, a–c).
    const isTargets = (pid: number, createdAt: number | null, links: StdoutLinks, childrenOf: Map<number, number[]>): boolean => {
      const writer = launchWritingFromTree(pid, links, childrenOf, launches, sessionId);
      if (writer) return writer.toolUseId === toolUseId;
      if (rivals.length === 0) return true;
      const placed =
        targetWindow !== null &&
        createdAt !== null &&
        startedDuring(createdAt, targetWindow) &&
        rivals.every((r) => {
          const w = launchWindow(r);
          return w !== null && !startedDuring(createdAt, w);
        });
      if (!placed) undecided += 1;
      return placed;
    };

    // 1. Live engine tree ∪ tree adopted at engine teardown: after a teardown the
    // engine is gone (nothing to walk) but its orphans live on — the adopted
    // identities are the only remaining handle on them.
    const snapshot = await snapshotEngineTree([sessionId]);
    let pool: ProcIdentity[] = [...snapshot.descendants];
    for (const adopted of adoptedOrphanTrees.get(sessionId.toLowerCase()) ?? []) {
      if (!pool.some((d) => d.pid === adopted.pid)) pool.push(adopted);
    }
    const owned = new Set<number>();
    if (pool.length > 0) {
      const cmdLines = await readCommandLines(pool.map((d) => d.pid));
      const candidates = pool.filter((proc) => textIsTargets(cmdLines.get(proc.pid) ?? ''));
      const childrenOf = childrenIndex(pool.map((p) => ({ pid: p.pid, parentPid: p.parentPid, createdAt: creationTimeMs(p.creationDate) })));
      const links = await readLinks(candidates.map((proc) => proc.pid), childrenOf);
      for (const proc of candidates) {
        if (isTargets(proc.pid, creationTimeMs(proc.creationDate), links, childrenOf)) owned.add(proc.pid);
      }
    }

    // 2. Dead-parent orphans carrying the command that STARTED DURING THE LAUNCH.
    // What "its parent is dead" looks like differs by platform. On Windows nothing is
    // re-parented: the parent pid is simply absent from the table. On POSIX an orphan is
    // re-parented the moment its parent dies, so it is never parentless — it shows up as
    // a child of PID 1 (init; `docker-init` / `tini` in a container) instead, and that is
    // what is read as a dead original parent there (RU-01.1.1 v2 #18). Limit: an orphan
    // re-parented to a subreaper (`systemd --user` on a desktop) has a live, non-1 parent
    // the process table cannot tell apart from an owner — it is left alone, and the stop
    // answers `matched: false`.
    // A dead parent proves only that no live engine owns the process, not that this
    // session does: every background process whose engine is gone — another project's
    // dev server, one the user started from a terminal that has since closed (on POSIX
    // also a daemon init started) — has one too. The argv carries no session marker, so
    // the start time is the evidence: a process that came into being outside this
    // launch's window is somebody else's, whatever it runs.
    if (owned.size === 0 && targetNeedle !== null && targetWindow !== null) {
      const table = await listProcessTable();
      if (table === null) return nothing;
      const alive = new Set(table.map((r) => r.identity.pid));
      const reparentedToInit = currentReaperPlatform() === 'posix';
      pool = table.map((r) => ({ ...r.identity, parentPid: r.parentPid }));
      const candidates = table.filter((row) => {
        const parentDead = !alive.has(row.parentPid) || (reparentedToInit && row.parentPid === 1);
        if (!parentDead || row.identity.pid === process.pid) return false;
        const createdAt = creationTimeMs(row.identity.creationDate);
        return createdAt !== null && startedDuring(createdAt, targetWindow) && textIsTargets(row.args);
      });
      // On Windows the dead-parent orphan is the Git Bash launcher; the evidence is in
      // the live-parent shell under it, found through the whole table's parent links.
      const childrenOf = childrenIndex(
        table.map((r) => ({ pid: r.identity.pid, parentPid: r.parentPid, createdAt: creationTimeMs(r.identity.creationDate) })),
      );
      const links = await readLinks(candidates.map((row) => row.identity.pid), childrenOf);
      for (const row of candidates) {
        if (isTargets(row.identity.pid, creationTimeMs(row.identity.creationDate), links, childrenOf)) owned.add(row.identity.pid);
      }
      if (owned.size > 0) {
        log.info(`kill background task ${toolUseId.slice(-8)}: no engine tree — claiming dead-parent orphan(s) [${[...owned].join(',')}] by command text`);
      }
    }
    if (owned.size === 0) {
      if (undecided > 0) {
        log.info(`kill background task ${toolUseId.slice(-8)}: ${undecided} process(es) run the same command as another listed task and could not be told apart — left running`);
      }
      return nothing;
    }

    // Transitive closure: killing the shell that owns the command must take the program
    // it spawned with it — on Windows a parent's death does not cascade.
    const byParent = new Map<number, ProcIdentity[]>();
    for (const proc of pool) {
      if (proc.parentPid === undefined) continue;
      const list = byParent.get(proc.parentPid) ?? [];
      list.push(proc);
      byParent.set(proc.parentPid, list);
    }
    const frontier = [...owned];
    while (frontier.length > 0) {
      const pid = frontier.pop()!;
      for (const child of byParent.get(pid) ?? []) {
        if (owned.has(child.pid) || child.pid === process.pid) continue;
        owned.add(child.pid);
        frontier.push(child.pid);
      }
    }

    const targets = pool.filter((d) => owned.has(d.pid));
    const result = await killSnapshotSurvivors({ root: null, descendants: targets });
    // A killed pid is dead for every adopted tree that referenced it — and for every
    // command table swept before the kill (RU-01.1.1 v2 #21).
    if (result.killed.length > 0) {
      invalidateCommandTable();
      for (const [key, list] of adoptedOrphanTrees) {
        const remaining = list.filter((p) => !result.killed.includes(p.pid));
        if (remaining.length === 0) adoptedOrphanTrees.delete(key);
        else if (remaining.length !== list.length) adoptedOrphanTrees.set(key, remaining);
      }
    }
    log.info(
      `kill background task ${toolUseId.slice(-8)} (session ${sessionId.slice(0, 8)}): killed=[${result.killed.join(',')}] skipped=[${result.skipped.join(',')}]`,
    );
    return { toolUseId, matched: true, killedPids: result.killed, skippedPids: result.skipped };
  },

  /** Test seam — drop the cached process-table scans and any adopted orphan trees. */
  resetEngineScanCache(): void {
    engineScan = null;
    invalidateCommandTable();
    adoptedOrphanTrees.clear();
  },
};
