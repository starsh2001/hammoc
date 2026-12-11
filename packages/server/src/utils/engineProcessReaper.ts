/**
 * Engine process-table toolkit: find an engine by the session tokens in its argv,
 * walk its descendant tree, and kill identity-verified processes.
 *
 * Grew out of the expiry reaper (probe 2026-07-15, Windows: `query.close()` does NOT
 * touch the engine's still-running background children — no kill, no stopped-
 * notification; on POSIX the SDK's closing SIGTERM lets the engine stop them, see
 * `backgroundTaskService.releaseEngineTree`),
 * and the reaper's discipline is still the contract every caller inherits: SNAPSHOT
 * identities (pid + name + start time) while the tree is walkable, and at kill time
 * touch only processes whose identity still matches — a reused pid is never killed,
 * and the Hammoc server pid is always excluded.
 *
 * The expiry KILL itself is gone (2026-09-16). An engine teardown hands surviving
 * work to the post-turn background-task view instead
 * (`backgroundTaskService.releaseEngineTree` parks the tree this file
 * snapshots): total silence is the NORMAL shape of a long background task, so
 * "silent past the budget" stopped being a death sentence — the watchdog releases
 * the turn, and killing became a per-task USER action (ISSUE-134's stop button,
 * which routes through `killSnapshotSurvivors` below) — or, with the
 * `backgroundProcessSurvival` preference off, the teardown itself kills the tree
 * through the same function. What lives here now:
 *  · `snapshotEngineTree` / `findEngineRoot` + `walkEngineTree` /
 *    `killSnapshotSurvivors` — per-task stop and the teardown hand-off / kill;
 *  · `listProcessTable` — the per-task stop's fallback for a survivor with no
 *    engine tree left to be found under (dead-parent orphans), and the post-turn
 *    view's per-launch liveness read;
 *  · `listLiveEngineSessions` / `readCommandLines` — the post-turn view's
 *    process-table half;
 *  · `readStdoutTargets` — which task output file a process writes to: the one
 *    per-task marker a background shell carries (G-3 r10-12).
 *
 * Cross-platform: Windows enumerates via WMIC and kills via taskkill; POSIX
 * (macOS/Linux) enumerates via a single `ps -eo` listing and kills via
 * `kill -9`. Same snapshot/identity-recheck semantics on both.
 */

import { exec, execFile } from 'node:child_process';
import { readlink } from 'node:fs/promises';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

/** Tree-walk bounds — an engine's workload is a handful of shells/agents. */
const MAX_TREE_DEPTH = 5;
const MAX_TREE_SIZE = 64;

const WMIC = 'C:\\Windows\\System32\\wbem\\WMIC.exe';
const TASKKILL = 'C:\\Windows\\System32\\taskkill.exe';

/** Platform axis, injectable so BOTH branches are testable on any dev OS. */
export type ReaperPlatform = 'win32' | 'posix';
export const currentReaperPlatform = (): ReaperPlatform =>
  process.platform === 'win32' ? 'win32' : 'posix';

/** Injectable command runner (tests fake this; production shells out). */
export type CommandRunner = (command: string) => Promise<string>;

const defaultRunner: CommandRunner = async (command) => {
  const { stdout } = await execAsync(command, { timeout: 20_000, windowsHide: true });
  return stdout;
};

export interface ProcIdentity {
  pid: number;
  name: string;
  /** Opaque start-time string (WMIC CreationDate / ps lstart) — equality only. */
  creationDate: string;
  /**
   * Parent pid, recorded for descendants so a SUBTREE can be cut out of the flat
   * snapshot (ISSUE-134's per-task kill targets one background command, not the whole
   * engine). Absent on the root and on any record whose parent was not in frame.
   * NOT part of the identity re-check: a process keeps its pid/name/start time, but a
   * reparented orphan legitimately changes parent between snapshot and kill.
   */
  parentPid?: number;
}

export interface EngineTreeSnapshot {
  /** The engine process itself (argv matched a session token), if found. */
  root: ProcIdentity | null;
  /** Live descendants of the root at snapshot time (BFS order). */
  descendants: ProcIdentity[];
}

/** Parse `wmic ... /format:list` output into records (blank-line separated). */
export function parseWmicList(output: string): Array<Record<string, string>> {
  const records: Array<Record<string, string>> = [];
  let current: Record<string, string> = {};
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(/\r/g, '').trim();
    if (!line) {
      if (Object.keys(current).length > 0) {
        records.push(current);
        current = {};
      }
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    current[line.slice(0, eq)] = line.slice(eq + 1);
  }
  if (Object.keys(current).length > 0) records.push(current);
  return records;
}

/**
 * Parse a `wmic process … get …,commandline,… /format:list` listing into records,
 * keeping a MULTI-LINE command line whole.
 *
 * `/format:list` emits properties alphabetically, so `CommandLine` opens every record
 * (it sorts ahead of CreationDate / Name / ParentProcessId / ProcessId). A command line
 * containing newlines — Hammoc's own PowerShell tool writes them, and so does any
 * heredoc — runs over several output lines, and {@link parseWmicList} reads those as
 * stray keys or record breaks: the argv was cut to its first line (a multi-line
 * command never matched) or split from its pid. Here a record starts at
 * `CommandLine=` and every line up to the record's `CreationDate=` belongs to the
 * command line, so record boundaries no longer depend on what the argv contains.
 * Only usable for queries that include `creationdate` (the terminator).
 */
export function parseWmicProcessList(output: string): Array<Record<string, string>> {
  const records: Array<Record<string, string>> = [];
  let current: Record<string, string> | null = null;
  let inCommandLine = false;
  for (const rawLine of output.split('\n')) {
    const line = rawLine.replace(/\r/g, '');
    if (line.startsWith('CommandLine=')) {
      if (current) records.push(current);
      current = { CommandLine: line.slice('CommandLine='.length) };
      inCommandLine = true;
      continue;
    }
    if (!current) continue;
    if (inCommandLine && !line.startsWith('CreationDate=')) {
      current.CommandLine += `\n${line}`;
      continue;
    }
    inCommandLine = false;
    const trimmed = line.trim();
    const eq = trimmed.indexOf('=');
    if (eq > 0) current[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  if (current) records.push(current);
  for (const record of records) record.CommandLine = record.CommandLine.trim();
  return records;
}

/**
 * Epoch ms of an OS start-time string: WMIC CreationDate (`yyyymmddHHMMSS.ffffff+UUU`,
 * local time + UTC offset in minutes) or ps lstart (`Sat Sep 26 15:11:35 2026`, local
 * time). null = unparseable.
 */
export function creationTimeMs(creationDate: string): number | null {
  const wmic = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d+)([+-])(\d+)$/.exec(creationDate.trim());
  if (wmic) {
    const [, y, mo, d, h, mi, s, frac, sign, offset] = wmic;
    const asUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s, Math.floor(Number(`0.${frac}`) * 1000));
    return asUtc - (sign === '+' ? 1 : -1) * Number(offset) * 60_000;
  }
  const parsed = Date.parse(creationDate);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The session an engine process IS, read from its argv — or null when the argv is not
 * an engine's.
 *
 * The SDK spawns the engine with `--resume=<id>` (an existing session) or
 * `--session-id=<id>` (a new one, or the new id of a fork). Reading the FLAG rather than
 * "a session id appears somewhere in the argv" is what keeps two kinds of impostor out:
 *  · a process that merely names the session — `tail -f …/<id>.jsonl` opens the
 *    session's own transcript, whose path contains both `claude` and the id;
 *  · a FORK of the session (`--resume=<A> --fork-session --session-id=<B>`): it reads
 *    A's history but runs as B, and the engine still running A must not be confused
 *    with it in either direction.
 */
const SESSION_FLAG_RE = /--(resume|session-id)["']?(?:=|\s+)["']?([A-Za-z0-9-]{8,})/g;
export function engineSessionIdOf(argv: string): string | null {
  let resume: string | null = null;
  let sessionId: string | null = null;
  for (const match of argv.matchAll(SESSION_FLAG_RE)) {
    if (match[1] === 'resume') resume = match[2];
    else sessionId = match[2];
  }
  if (/--fork-session\b/.test(argv)) return sessionId;
  return sessionId ?? resume;
}

/** Whether an argv is the engine OF one of these session tokens (case-insensitive). */
function isEngineOf(argv: string, tokens: string[]): boolean {
  const id = engineSessionIdOf(argv)?.toLowerCase();
  return id !== undefined && tokens.some((t) => t.toLowerCase() === id);
}

/**
 * The engine to take when SEVERAL run the same session.
 *
 * A session's engines follow one another — a closed engine can stay alive for the
 * seconds its shutdown takes (input closed → grace → kill), and a re-sent prompt
 * starts the next one inside that window, under the same `--resume` flag. Which one
 * is meant depends on who asks:
 *  · a caller that spawned an engine (`spawnedAt` — its query's creation time) means
 *    THAT engine: the one whose start is nearest to then, among those that cannot
 *    have started before it. Not the newest — an engine being closed before it ever
 *    spoke looks itself up at its close, and a successor started in the meantime is
 *    newer; taking it adopted or killed the successor's tree as the closing engine's.
 *    Not the first listed either — a predecessor still shutting down is listed first.
 *    Start times it cannot read are not taken (no match is the conservative failure:
 *    nothing is adopted or killed).
 *  · a caller with no engine of its own (per-task stop) means the running one: the
 *    newest. Ties and unreadable start times fall to the later-listed candidate.
 */
function pickEngine<T>(
  candidates: T[],
  identityOf: (candidate: T) => ProcIdentity,
  platform: ReaperPlatform,
  spawnedAt?: number,
): T | undefined {
  let picked: T | undefined;
  let pickedScore = -Infinity;
  for (const candidate of candidates) {
    const at = creationTimeMs(identityOf(candidate).creationDate);
    let score: number;
    if (spawnedAt === undefined) score = at ?? -Infinity;
    else if (at === null || at < earliestStartOf(spawnedAt, platform)) continue;
    else score = -Math.abs(at - spawnedAt);
    if (picked === undefined || score >= pickedScore) {
      picked = candidate;
      pickedScore = score;
    }
  }
  return picked;
}

/**
 * The earliest start time an engine spawned at `spawnedAt` can show. win32: WMIC's
 * CreationDate is sub-millisecond, but the kernel stamps it from the coarse clock
 * (one ~16ms tick behind the precise one the server reads). POSIX: `ps lstart` is
 * whole seconds, and Linux derives it from a whole-second boot time, so it can read
 * up to a second early.
 */
function earliestStartOf(spawnedAt: number, platform: ReaperPlatform): number {
  return platform === 'win32' ? spawnedAt - 100 : Math.floor(spawnedAt / 1000) * 1000 - 1000;
}

interface PsRow {
  pid: number;
  ppid: number;
  identity: ProcIdentity;
  args: string;
}

/**
 * Parse `ps -eo pid=,ppid=,stat=,lstart=,args=` lines. stat is one token; lstart is
 * the fixed 5-token form ("Tue Jul 15 22:00:00 2026") on both GNU and BSD/macOS ps;
 * args is the rest of the line. The name is the basename of the first args token.
 *
 * A zombie (stat `Z…` — exited, its parent has not reaped it yet) is left out: it keeps
 * its pid and start time in the table, and the signal-0 probe still answers for it, but
 * no code of it runs. Every POSIX "is it still running" question reads this table, so
 * leaving zombies out here is what makes a server killed under a parent that never reaps
 * (a container whose pid 1 is `sleep infinity`) read as dead — its data-folder lock is
 * taken over and its run's engines are cleaned up (RU-13.1 v2 #46). Nothing alive has a
 * zombie as its parent (its children were re-parented when it exited), so tree walks
 * lose nothing.
 */
export function parsePsList(output: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const tokens = line.split(/\s+/);
    if (tokens.length < 9) continue; // pid ppid stat lstart(5) args(≥1)
    const pid = Number(tokens[0]);
    const ppid = Number(tokens[1]);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
    if (tokens[2].startsWith('Z')) continue;
    const creationDate = tokens.slice(3, 8).join(' ');
    const args = tokens.slice(8).join(' ');
    const name = (tokens[8] ?? '').split('/').pop() ?? '';
    rows.push({ pid, ppid, identity: { pid, name, creationDate }, args });
  }
  return rows;
}

const psListAll = async (run: CommandRunner): Promise<PsRow[]> =>
  parsePsList(await run('ps -eo pid=,ppid=,stat=,lstart=,args=').catch(() => ''));

function toIdentity(rec: Record<string, string>): ProcIdentity | null {
  const pid = Number(rec.ProcessId);
  if (!Number.isFinite(pid) || pid <= 4) return null;
  return { pid, name: rec.Name ?? '', creationDate: rec.CreationDate ?? '' };
}

/** WMIC/ps search tokens are uuids/plain ids — anything else is refused
 *  (keeps quoting hazards out of the shell commands entirely). */
function sanitizeToken(token: string): string | null {
  return /^[A-Za-z0-9-]{8,}$/.test(token) ? token : null;
}

async function findRootWin32(tokens: string[], run: CommandRunner, spawnedAt?: number): Promise<ProcIdentity | null> {
  const engines: ProcIdentity[] = [];
  for (const token of tokens) {
    // Name filter keeps the WMIC query process itself (whose commandline also
    // contains the token) out of the result — the BangShot-diagnosis lesson. The
    // `like` only narrows; the argv's session FLAG decides (a fork of this session
    // also carries the token, as its `--resume` source).
    const out = await run(
      `${WMIC} process where "name='claude.exe' and commandline like '%${token}%'" get processid,name,creationdate,commandline /format:list`,
    ).catch(() => '');
    for (const record of parseWmicProcessList(out)) {
      const identity = toIdentity(record);
      if (identity && isEngineOf(decodeWmicEntities(record.CommandLine ?? ''), [token])) engines.push(identity);
    }
  }
  return pickEngine(engines, (identity) => identity, 'win32', spawnedAt) ?? null;
}

async function walkWin32(root: ProcIdentity, run: CommandRunner): Promise<EngineTreeSnapshot> {
  const descendants: ProcIdentity[] = [];
  let frontier = [root.pid];
  for (let depth = 0; depth < MAX_TREE_DEPTH && frontier.length > 0 && descendants.length < MAX_TREE_SIZE; depth++) {
    const next: number[] = [];
    for (const pid of frontier) {
      const out = await run(
        `${WMIC} process where "parentprocessid=${pid}" get processid,name,creationdate /format:list`,
      ).catch(() => '');
      for (const rec of parseWmicList(out)) {
        const child = toIdentity(rec);
        if (!child || child.pid === process.pid) continue;
        if (descendants.some((d) => d.pid === child.pid)) continue;
        descendants.push({ ...child, parentPid: pid });
        next.push(child.pid);
        if (descendants.length >= MAX_TREE_SIZE) break;
      }
    }
    frontier = next;
  }
  return { root, descendants };
}

/** The engine OF one of these tokens in a ps listing (`ps` itself never matches —
 *  its argv carries no session flag). The `claude` check mirrors the win32
 *  name='claude.exe' filter; the session FLAG is what decides (see engineSessionIdOf). */
function findRootPosix(rows: PsRow[], tokens: string[], spawnedAt?: number): PsRow | undefined {
  return pickEngine(
    rows.filter((r) => r.pid !== process.pid && r.args.includes('claude') && isEngineOf(r.args, tokens)),
    (r) => r.identity,
    'posix',
    spawnedAt,
  );
}

function walkPosix(root: ProcIdentity, rows: PsRow[]): EngineTreeSnapshot {
  const byParent = new Map<number, PsRow[]>();
  for (const r of rows) {
    const list = byParent.get(r.ppid) ?? [];
    list.push(r);
    byParent.set(r.ppid, list);
  }
  const descendants: ProcIdentity[] = [];
  let frontier = [root.pid];
  for (let depth = 0; depth < MAX_TREE_DEPTH && frontier.length > 0 && descendants.length < MAX_TREE_SIZE; depth++) {
    const next: number[] = [];
    for (const pid of frontier) {
      for (const child of byParent.get(pid) ?? []) {
        if (child.pid === process.pid) continue;
        if (descendants.some((d) => d.pid === child.pid)) continue;
        descendants.push({ ...child.identity, parentPid: pid });
        next.push(child.pid);
        if (descendants.length >= MAX_TREE_SIZE) break;
      }
    }
    frontier = next;
  }
  return { root, descendants };
}

/**
 * Find the engine process of a session — the one whose argv's session flag names one
 * of the tokens (see {@link engineSessionIdOf}). Needs the engine ALIVE: a dead
 * process cannot be found by its argv. null when no engine matches.
 *
 * `spawnedAt` (when the caller created the engine's query) asks for THAT engine
 * rather than the newest of the session's engines (see {@link pickEngine}).
 */
export async function findEngineRoot(
  searchTokens: string[],
  run: CommandRunner = defaultRunner,
  platform: ReaperPlatform = currentReaperPlatform(),
  spawnedAt?: number,
): Promise<ProcIdentity | null> {
  const tokens = searchTokens.map(sanitizeToken).filter((t): t is string => t !== null);
  if (tokens.length === 0) return null;
  if (platform === 'win32') return findRootWin32(tokens, run, spawnedAt);
  return findRootPosix(await psListAll(run), tokens, spawnedAt)?.identity ?? null;
}

/**
 * Whether a root's descendant tree can still be walked AFTER the root exits.
 *
 * win32: yes — a child keeps its creator's pid as ParentProcessId when the creator
 * dies, so the per-pid walk follows the same links either way. POSIX: no — orphans
 * are re-parented to init / a subreaper the moment the engine exits, so the tree has
 * to be read while the engine is alive (one `ps` listing, cheap).
 */
export function treeWalkSurvivesRootExit(platform: ReaperPlatform = currentReaperPlatform()): boolean {
  return platform === 'win32';
}

/** The live descendant tree under a known engine root (see {@link treeWalkSurvivesRootExit}). */
export async function walkEngineTree(
  root: ProcIdentity,
  run: CommandRunner = defaultRunner,
  platform: ReaperPlatform = currentReaperPlatform(),
): Promise<EngineTreeSnapshot> {
  return platform === 'win32' ? walkWin32(root, run) : walkPosix(root, await psListAll(run));
}

/**
 * Capture the engine process (its argv's session flag names one of the tokens) and
 * its live descendant tree. Call BEFORE closing the engine — a dead root cannot be
 * found (win32 walks per-pid; posix takes one full `ps` listing).
 */
export async function snapshotEngineTree(
  searchTokens: string[],
  run: CommandRunner = defaultRunner,
  platform: ReaperPlatform = currentReaperPlatform(),
): Promise<EngineTreeSnapshot> {
  const tokens = searchTokens.map(sanitizeToken).filter((t): t is string => t !== null);
  if (tokens.length === 0) return { root: null, descendants: [] };
  if (platform === 'win32') {
    const root = await findRootWin32(tokens, run);
    return root ? walkWin32(root, run) : { root: null, descendants: [] };
  }
  const rows = await psListAll(run);
  const root = findRootPosix(rows, tokens);
  return root ? walkPosix(root.identity, rows) : { root: null, descendants: [] };
}

/**
 * ISSUE-134 — the same enumeration read the other way round.
 *
 * The reaper asks "where is THIS session's engine tree" (one session, on the way to
 * killing it). The post-turn task view asks "which sessions still have an engine at
 * all", for every session at once: a session whose engine is gone cannot have any
 * background work left, and that is the one verdict the transcript alone can never
 * reach. Asking the reaper's question N times would cost N process-table scans, so
 * this walks the table once and lets the session ids fall out of the argv.
 *
 * Shares `parseWmicProcessList` / `parsePsList` / the `claude` name filter and
 * {@link engineSessionIdOf} with the reaper above — the facts about how an engine
 * process looks stay in one place.
 */

/** XML entities WMIC escapes into its `/format:list` values. */
function decodeWmicEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Full command line of one process, or '' when it cannot be read.
 *
 * Queried PER PID on Windows rather than in one bulk listing: a command line may
 * contain newlines (Hammoc's own PowerShell tool writes multi-line ones), and in a
 * bulk `/format:list` those newlines split records so the pid and the command line
 * land in different ones. A single-pid query needs no record correlation at all —
 * the pid is the question, so only the value has to survive the parse.
 */
async function readCommandLineWin32(pid: number, run: CommandRunner): Promise<string> {
  const out = await run(
    `${WMIC} process where "processid=${pid}" get commandline /format:list`,
  ).catch(() => '');
  const marker = out.indexOf('CommandLine=');
  if (marker === -1) return '';
  return decodeWmicEntities(out.slice(marker + 'CommandLine='.length)).replace(/\r/g, '').trim();
}

/** One row of the whole process table: identity, parent, and the full argv. */
export interface ProcessTableRow {
  identity: ProcIdentity;
  parentPid: number;
  args: string;
}

/**
 * The ENTIRE process table with parent links and argv — the per-task kill's last
 * resort when a background command has no engine tree left to be found under
 * (the engine was torn down and its adoption record did not survive a server
 * restart, or the engine itself killed the command's shell and left the grandchild).
 * Such a survivor is recognisable by two facts at once: its argv still carries the
 * launched command, and its parent pid is DEAD — nothing alive owns it, so claiming
 * it cannot take a process out from under a running engine. The parent check is the
 * caller's (it has the rows); this only reads.
 *
 * Also the post-turn task view's per-launch liveness read: "is a process that carries
 * this launch's command, and came into being during the launch, still running" — the
 * creation time is what ties a process to ONE launch (backgroundTaskService).
 *
 * win32: one bulk query, like `listLiveEngineSessions`, parsed by
 * {@link parseWmicProcessList} so a multi-line argv stays whole and on its own pid.
 *
 * Returns null when the table cannot be read: callers must treat null as "cannot
 * tell", never as "nothing is running" — which is also why an EMPTY table comes back
 * as null: a live system always has processes, so emptiness is a read failure.
 */
export async function listProcessTable(
  run: CommandRunner = defaultRunner,
  platform: ReaperPlatform = currentReaperPlatform(),
): Promise<ProcessTableRow[] | null> {
  try {
    if (platform === 'posix') {
      const rows = await psListAll(run);
      if (rows.length === 0) return null;
      return rows.map((r) => ({ identity: r.identity, parentPid: r.ppid, args: r.args }));
    }
    const out = await run(
      `${WMIC} process get processid,parentprocessid,name,creationdate,commandline /format:list`,
    );
    const rows: ProcessTableRow[] = [];
    for (const record of parseWmicProcessList(out)) {
      const identity = toIdentity(record);
      if (identity === null) continue;
      const parentPid = Number(record.ParentProcessId);
      if (!Number.isFinite(parentPid)) continue;
      rows.push({ identity, parentPid, args: decodeWmicEntities(record.CommandLine ?? '') });
    }
    return rows.length === 0 ? null : rows;
  } catch {
    return null;
  }
}

/** pid → command line for a set of pids (one `ps` listing on POSIX, one query per pid on win32). */
export async function readCommandLines(
  pids: number[],
  run: CommandRunner = defaultRunner,
  platform: ReaperPlatform = currentReaperPlatform(),
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  if (pids.length === 0) return result;
  if (platform === 'posix') {
    const wanted = new Set(pids);
    for (const row of await psListAll(run)) {
      if (wanted.has(row.pid)) result.set(row.pid, row.args);
    }
    return result;
  }
  for (const pid of pids) {
    result.set(pid, await readCommandLineWin32(pid, run));
  }
  return result;
}

/**
 * Every session id that currently has a live engine process, mapped to that process.
 *
 * The session is read from the engine's argv session flag ({@link engineSessionIdOf}),
 * the same handle `snapshotEngineTree` searches by — not from every id-shaped string
 * in the argv, which also named a fork's SOURCE session (and on POSIX a process that
 * merely opens a session's transcript). One process-table scan answers for all
 * sessions at once.
 *
 * Returns null when the table cannot be read — "cannot tell", which callers must not
 * read as "no engines" (RU-01.1.1 v2 #19: the per-session view took it as engine
 * death). An empty POSIX table is a read failure (a live system always has
 * processes, this server among them); an empty win32 answer to the engine-only query
 * is a real "none".
 */
export async function listLiveEngineSessions(
  run: CommandRunner = defaultRunner,
  platform: ReaperPlatform = currentReaperPlatform(),
): Promise<Map<string, ProcIdentity> | null> {
  const bySession = new Map<string, ProcIdentity>();
  try {
    if (platform === 'posix') {
      const rows = await psListAll(run);
      if (rows.length === 0) return null;
      for (const row of rows) {
        if (row.pid === process.pid || !row.args.includes('claude')) continue;
        const id = engineSessionIdOf(row.args);
        if (id) bySession.set(id.toLowerCase(), row.identity);
      }
      return bySession;
    }
    // ONE query, command line included — not the identity query plus a per-pid
    // `readCommandLines` sweep. WMI serializes concurrent WMIC calls, so the per-pid
    // form costs one full round trip per live engine and parallelising it buys
    // nothing (14 engines measured ~4.6s sequential, ~4.9s parallel, against ~0.3s
    // for this single read). That difference lands in the session-list request path.
    //
    // Bulk correlation is safe HERE, where `readCommandLines` stays per-pid: each pid
    // is read from the SAME record as its command line, and `parseWmicProcessList`
    // bounds a record by its own CommandLine/CreationDate lines, so a multi-line argv
    // can never move one process's argv onto another process's pid.
    const out = await run(
      `${WMIC} process where "name='claude.exe'" get processid,name,creationdate,commandline /format:list`,
    );
    for (const record of parseWmicProcessList(out)) {
      const engine = toIdentity(record);
      if (engine === null || engine.pid === process.pid) continue;
      const id = engineSessionIdOf(decodeWmicEntities(record.CommandLine ?? ''));
      if (id) bySession.set(id.toLowerCase(), engine);
    }
  } catch {
    // Best-effort: the query failed (WMIC exits 0 on "no instances", so a rejection is
    // a real failure) — "cannot tell", never "kill it" and never "dead".
    return null;
  }
  return bySession;
}

async function readIdentityWin32(pid: number, run: CommandRunner): Promise<ProcIdentity | undefined> {
  const out = await run(
    `${WMIC} process where "processid=${pid}" get processid,name,creationdate /format:list`,
  ).catch(() => '');
  return parseWmicList(out).map(toIdentity).find((p): p is ProcIdentity => p !== null);
}

const sameIdentity = (current: ProcIdentity | undefined, target: ProcIdentity): boolean =>
  current !== undefined && current.name === target.name && current.creationDate === target.creationDate;

/**
 * Whether a process with this pid exists right now — a signal-0 probe (POSIX `kill(pid, 0)`;
 * on win32 libuv opens the process and reads its exit code), synchronous and syscall-cheap.
 * EPERM means it exists but is not ours to signal. Says nothing about WHICH process holds
 * the pid — {@link isSameProcessAlive} answers that (RU-01.1.1 v2 #20).
 */
export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Whether `target` is still the same process (pid + name + start time re-verified):
 * false when the pid is gone or now holds another process, null when the table cannot
 * be read — "cannot tell", never "dead" (RU-01.1.1 v2 #20).
 */
export async function isSameProcessAlive(
  target: ProcIdentity,
  run: CommandRunner = defaultRunner,
  platform: ReaperPlatform = currentReaperPlatform(),
): Promise<boolean | null> {
  if (platform === 'posix') {
    const rows = await psListAll(run);
    if (rows.length === 0) return null;
    return sameIdentity(rows.find((r) => r.pid === target.pid)?.identity, target);
  }
  let out: string;
  try {
    out = await run(`${WMIC} process where "processid=${target.pid}" get processid,name,creationdate /format:list`);
  } catch {
    return null;
  }
  return sameIdentity(parseWmicList(out).map(toIdentity).find((p): p is ProcIdentity => p !== null), target);
}

/**
 * The members that are STILL the same processes (pid + name + start time
 * re-verified) — the teardown hand-off's "did it survive the engine's end"
 * check (RU-01.1.1 v2 #14). posix: one listing; win32: one lookup per member.
 */
export async function liveSnapshotMembers(
  members: ProcIdentity[],
  run: CommandRunner = defaultRunner,
  platform: ReaperPlatform = currentReaperPlatform(),
): Promise<ProcIdentity[]> {
  if (members.length === 0) return [];
  if (platform === 'posix') {
    const byPid = new Map((await psListAll(run)).map((r) => [r.pid, r.identity]));
    return members.filter((m) => sameIdentity(byPid.get(m.pid), m));
  }
  const alive: ProcIdentity[] = [];
  for (const m of members) {
    if (sameIdentity(await readIdentityWin32(m.pid, run), m)) alive.push(m);
  }
  return alive;
}

/** Which OS flavour {@link readStdoutTargets} reads: the three ask in different ways. */
export type StdoutPlatform = 'linux' | 'darwin' | 'win32';
export const currentStdoutPlatform = (): StdoutPlatform =>
  process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';

/** Injectable no-shell runner (execFile semantics): resolves stdout, also on a non-zero exit that printed some. */
export type FileRunner = (file: string, args: string[]) => Promise<string>;

const defaultFileRunner: FileRunner = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 20_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      // lsof exits 1 when one of the asked pids is gone — the others are still answered.
      if (err && !stdout) reject(err);
      else resolve(stdout);
    });
  });

/** Injectable symlink read (`/proc/<pid>/fd/<n>` on Linux). */
export type LinkReader = (linkPath: string) => Promise<string>;

/**
 * Where the Git Bash the engine runs its shells in lives on Windows: the engine's own
 * override variable first, then the usual install locations. A different MSYS
 * installation keeps its own `/proc` and does not see the engine's shells — its answer
 * is then simply empty (no evidence), never wrong.
 */
function gitBashCandidates(): string[] {
  return [
    process.env.CLAUDE_CODE_GIT_BASH_PATH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Programs\\Git\\bin\\bash.exe` : undefined,
  ].filter((p): p is string => !!p);
}

/**
 * Prints `W <msys pid> <winpid>` per MSYS process of this installation (a bash builtin
 * read — no fork), then ONE `ls -l` of every fd 1 / fd 2 link (`/proc/<msys pid>/fd/1 ->
 * <target>`). A fork per process instead (`$(cat …)`, `$(readlink …)`) cost ~7s on a
 * host running a few dozen MSYS processes (measured 2026-12-09).
 */
const MSYS_STDOUT_SCRIPT =
  'for d in /proc/[0-9]*; do { read -r w < "$d/winpid"; } 2>/dev/null && echo "W ${d#/proc/} $w"; done; ' +
  'ls -l /proc/[0-9]*/fd/1 /proc/[0-9]*/fd/2 2>/dev/null; true';

/** Parse {@link MSYS_STDOUT_SCRIPT} output into winpid → targets. */
export function parseMsysStdoutListing(out: string): Map<number, string[]> {
  const winpidOf = new Map<string, number>();
  const links: Array<[string, string]> = [];
  for (const raw of out.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const w = /^W (\d+) (\d+)$/.exec(line);
    if (w) {
      winpidOf.set(w[1], Number(w[2]));
      continue;
    }
    const l = /\/proc\/(\d+)\/fd\/[12] -> (.+)$/.exec(line);
    if (l) links.push([l[1], l[2]]);
  }
  const result = new Map<number, string[]>();
  for (const [msysPid, target] of links) {
    const winpid = winpidOf.get(msysPid);
    if (winpid === undefined) continue;
    const list = result.get(winpid) ?? [];
    if (!list.includes(target)) list.push(target);
    result.set(winpid, list);
  }
  return result;
}

/**
 * pid → the files its standard output and standard error point at (G-3 r10-12). A pid
 * missing from the answer could not be read — callers treat that as "no evidence",
 * never as "points nowhere".
 *
 * Why this exists: the engine starts a background Bash shell with its stdout AND stderr
 * opened on that task's own output file (`…/tasks/<task-id>.output`, the path the launch
 * acknowledgement names). The argv carries no task marker — two launches of the same
 * command have identical argv — but the stdout does, and a child the shell starts
 * inherits it. Measured 2026-12-09 on the pinned engine (0.3.322): two identical
 * background Bash commands, each shell's fd 1 / fd 2 on its own task's file. A Monitor
 * runs on a pipe (the engine reads its output) and carries no file here.
 *
 *  · linux: `/proc/<pid>/fd/{1,2}` links — no extra process;
 *  · darwin: one `lsof -a -d 1,2 -p <pids> -Fpn`;
 *  · win32: the engine's shells are Git Bash (MSYS) processes, and MSYS keeps a `/proc`
 *    of its own: one bash pass over `/proc/<n>/winpid` + `fd/{1,2}` pairs the Windows pid
 *    with the targets (MSYS spells them as MSYS paths — `/tmp/…` — so callers compare the
 *    trailing task segments, not whole paths). The `bin\bash.exe` launcher in front of
 *    the real shell is not an MSYS process and is never answered for.
 */
export async function readStdoutTargets(
  pids: number[],
  platform: StdoutPlatform = currentStdoutPlatform(),
  runFile: FileRunner = defaultFileRunner,
  readLink: LinkReader = (p) => readlink(p),
): Promise<Map<number, string[]>> {
  const result = new Map<number, string[]>();
  const wanted = [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 0);
  if (wanted.length === 0) return result;
  const add = (pid: number, target: string): void => {
    if (!target) return;
    const list = result.get(pid) ?? [];
    if (!list.includes(target)) list.push(target);
    result.set(pid, list);
  };
  if (platform === 'linux') {
    for (const pid of wanted) {
      for (const fd of [1, 2]) {
        try {
          add(pid, await readLink(`/proc/${pid}/fd/${fd}`));
        } catch {
          /* gone, or not ours to read — no evidence */
        }
      }
    }
    return result;
  }
  const want = new Set(wanted);
  if (platform === 'darwin') {
    let out: string;
    try {
      out = await runFile('lsof', ['-a', '-d', '1,2', '-p', wanted.join(','), '-Fpn']);
    } catch {
      return result;
    }
    let current: number | null = null;
    for (const line of out.split('\n')) {
      if (line.startsWith('p')) current = Number(line.slice(1));
      else if (line.startsWith('n') && current !== null && want.has(current)) add(current, line.slice(1).trim());
    }
    return result;
  }
  for (const bash of gitBashCandidates()) {
    let out: string;
    try {
      out = await runFile(bash, ['-c', MSYS_STDOUT_SCRIPT]);
    } catch {
      continue; // not installed here — try the next location
    }
    for (const [winpid, targets] of parseMsysStdoutListing(out)) {
      if (want.has(winpid)) for (const target of targets) add(winpid, target);
    }
    return result;
  }
  return result;
}

export interface ReapResult {
  killed: number[];
  skipped: number[];
}

/**
 * Kill snapshot members that are STILL the same processes (pid + name + start
 * time re-verified) — survivors of the engine's voluntary shutdown. A pid that
 * vanished or was recycled by an unrelated process is skipped; the server's
 * own pid is never touched.
 *
 * `killed` means "verified gone", not "a kill was attempted": a refused kill (a
 * process the server may not signal — an elevated `sudo …` child) leaves the
 * process running, and callers act on `killed` (the adopted-tree bookkeeping drops
 * those pids, the stop answer reports them dead). A failed kill is therefore
 * re-checked, and a process still standing there with the same identity is skipped.
 */
export async function killSnapshotSurvivors(
  snapshot: EngineTreeSnapshot,
  run: CommandRunner = defaultRunner,
  platform: ReaperPlatform = currentReaperPlatform(),
): Promise<ReapResult> {
  const result: ReapResult = { killed: [], skipped: [] };
  const targets = [...(snapshot.root ? [snapshot.root] : []), ...snapshot.descendants];
  if (targets.length === 0) return result;

  // posix: one fresh listing answers every identity re-check.
  const posixByPid = platform === 'posix'
    ? new Map((await psListAll(run)).map((r) => [r.pid, r.identity]))
    : null;

  for (const target of targets) {
    if (target.pid === process.pid || target.pid <= 4) {
      result.skipped.push(target.pid);
      continue;
    }
    const current = posixByPid ? posixByPid.get(target.pid) : await readIdentityWin32(target.pid, run);
    // Gone, or the pid was recycled by an unrelated process — do not touch.
    if (!sameIdentity(current, target)) {
      result.skipped.push(target.pid);
      continue;
    }
    const killCmd = platform === 'win32' ? `${TASKKILL} /F /PID ${target.pid}` : `kill -9 ${target.pid}`;
    const refused = await run(killCmd).then(() => false, () => true);
    if (refused) {
      // The process may also have exited between the re-check and the kill — then the
      // kill "failed" on a process that is gone, which is the outcome asked for.
      const after = platform === 'win32'
        ? await readIdentityWin32(target.pid, run)
        : (await psListAll(run)).find((r) => r.pid === target.pid)?.identity;
      if (sameIdentity(after, target)) {
        result.skipped.push(target.pid);
        continue;
      }
    }
    result.killed.push(target.pid);
  }
  return result;
}

