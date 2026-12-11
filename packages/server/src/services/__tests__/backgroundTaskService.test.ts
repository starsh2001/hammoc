/**
 * ISSUE-134 — the join between "the transcript says this task never finished" and
 * "the OS says (nothing / something) is still there".
 *
 * The tests below concentrate on the two places a wrong answer is expensive:
 *   · the path guard, because the output path is transcript-derived text reaching open();
 *   · the liveness ladder, because `gone` is the only verdict that tells a user their
 *     work is lost, and it must never be reachable on weak evidence.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

const engineSessions = new Map<string, { pid: number; name: string; creationDate: string }>();
let transcriptPath = '';

vi.mock('../../utils/engineProcessReaper.js', async () => {
  const actual = await vi.importActual<typeof import('../../utils/engineProcessReaper.js')>('../../utils/engineProcessReaper.js');
  return {
    creationTimeMs: actual.creationTimeMs,
    listLiveEngineSessions: vi.fn(async () => engineSessions),
    readCommandLines: vi.fn(async () => new Map<number, string>()),
    // Default = no output-file evidence (unreadable), the pre-r10-12 answer.
    readStdoutTargets: vi.fn(async () => new Map<number, string[]>()),
    snapshotEngineTree: vi.fn(async () => ({ root: null, descendants: [] })),
    findEngineRoot: vi.fn(async () => null),
    walkEngineTree: vi.fn(async () => ({ root: null, descendants: [] })),
    treeWalkSurvivesRootExit: vi.fn(() => true),
    currentReaperPlatform: vi.fn((): 'win32' | 'posix' => 'win32'),
    killSnapshotSurvivors: vi.fn(async () => ({ killed: [], skipped: [] })),
    liveSnapshotMembers: vi.fn(async (members: unknown[]) => members),
    // Default = "table unreadable": the finished-launch resolution must stay inert so
    // every verdict test below exercises the ladder, not the resolution.
    listProcessTable: vi.fn(async (): Promise<null> => null),
  };
});

vi.mock('../sessionService.js', () => ({
  sessionService: { getSessionFilePath: () => transcriptPath },
}));

/** Mutable so a test can flip the process-survival policy; reset per test. */
const prefs: { backgroundStaleNoticeMinutes: number; backgroundProcessSurvival?: boolean } = { backgroundStaleNoticeMinutes: 10 };

vi.mock('../preferencesService.js', () => ({
  preferencesService: { getEffectivePreferences: async () => prefs },
}));

const { backgroundTaskService, isTaskOutputPath, isValidToolUseId, listAdoptedOrphanSessions, squeezeCommand } = await import('../backgroundTaskService.js');

const SESSION = '123e4567-e89b-42d3-a456-426614174000';

/** WMIC CreationDate for an epoch ms (UTC offset 0). */
function wmicDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}.000000+000`;
}

let nextPid = 5000;
/** One process-table row: argv, start time, parent (default: a live parent, pid 1). */
function proc(args: string, createdAt: number = Date.now(), parentPid = 1, pid = nextPid++) {
  return { identity: { pid, name: 'bash.exe', creationDate: wmicDate(createdAt) }, parentPid, args };
}
/** A readable table: the given rows plus pid 1, so "parent 1" reads as a LIVE parent. */
const table = (...rows: ReturnType<typeof proc>[]) => [proc('init', 0, 0, 1), ...rows];

// Story 61.5: the task-id shape check the REST routes and the MCP tools share.
describe('isValidToolUseId', () => {
  it('accepts engine token shapes and rejects anything else', () => {
    expect(isValidToolUseId('toolu_01AbC-xyz')).toBe(true);
    expect(isValidToolUseId('abc')).toBe(false);
    expect(isValidToolUseId('../etc/passwd')).toBe(false);
    expect(isValidToolUseId('a'.repeat(129))).toBe(false);
    expect(isValidToolUseId(undefined)).toBe(false);
  });
});

describe('isTaskOutputPath', () => {
  const ok = `C:\\Temp\\claude\\D--repo-hammoc\\${SESSION}\\tasks\\b1qdm1quj.output`;

  it('accepts the exact shape the engine writes', () => {
    expect(isTaskOutputPath(ok, SESSION, 'b1qdm1quj')).toBe(true);
  });

  it('accepts a POSIX spelling of the same shape', () => {
    expect(isTaskOutputPath(`/tmp/claude/proj/${SESSION}/tasks/b1qdm1quj.output`, SESSION, 'b1qdm1quj')).toBe(true);
  });

  it('tolerates the session segment arriving in different case (Windows path casing)', () => {
    expect(isTaskOutputPath(`/tmp/claude/proj/${SESSION.toUpperCase()}/tasks/b1qdm1quj.output`, SESSION, 'b1qdm1quj')).toBe(true);
  });

  it('refuses a path belonging to a DIFFERENT session', () => {
    expect(isTaskOutputPath(`/tmp/claude/proj/99999999-0000-0000-0000-000000000000/tasks/b1.output`, SESSION, 'b1')).toBe(false);
  });

  it('refuses traversal, a foreign extension, and a missing task id', () => {
    expect(isTaskOutputPath(`/tmp/claude/proj/${SESSION}/tasks/../../../etc/passwd`, SESSION, 'b1qdm1quj')).toBe(false);
    expect(isTaskOutputPath(`/tmp/claude/proj/${SESSION}/tasks/b1qdm1quj.txt`, SESSION, 'b1qdm1quj')).toBe(false);
    expect(isTaskOutputPath(ok, SESSION, null)).toBe(false);
  });

  it('refuses a lookalike outside the claude/tasks frame', () => {
    expect(isTaskOutputPath(`/home/me/evil/${SESSION}/tasks/b1qdm1quj.output`, SESSION, 'b1qdm1quj')).toBe(false);
  });

  // RU-01.1.1 v2 #17: a Linux engine writes under `/tmp/claude-<uid>/…` (Docker: uid 0).
  it('accepts the POSIX engine temp folder `claude-<uid>`', () => {
    expect(isTaskOutputPath(`/tmp/claude-0/proj/${SESSION}/tasks/b1qdm1quj.output`, SESSION, 'b1qdm1quj')).toBe(true);
    expect(isTaskOutputPath(`/tmp/claude-1000/proj/${SESSION}/tasks/b1qdm1quj.output`, SESSION, 'b1qdm1quj')).toBe(true);
  });

  it('refuses temp-folder lookalikes and traversal in the `claude-<uid>` shape', () => {
    expect(isTaskOutputPath(`/tmp/claude-x/proj/${SESSION}/tasks/b1qdm1quj.output`, SESSION, 'b1qdm1quj')).toBe(false);
    expect(isTaskOutputPath(`/tmp/claudeX/proj/${SESSION}/tasks/b1qdm1quj.output`, SESSION, 'b1qdm1quj')).toBe(false);
    expect(isTaskOutputPath(`/tmp/claude-/proj/${SESSION}/tasks/b1qdm1quj.output`, SESSION, 'b1qdm1quj')).toBe(false);
    expect(isTaskOutputPath(`/tmp/claude-0/proj/${SESSION}/tasks/../../../../etc/passwd`, SESSION, 'b1qdm1quj')).toBe(false);
  });
});

describe('squeezeCommand', () => {
  // Attribution asks "is the launched command inside this process's argv" AFTER both
  // sides are squeezed. These pin the argv rewrites a literal comparison trips over.
  it('finds a command bash re-quoted on its way into argv', () => {
    // bash rewrites an embedded `'` as `'\''` inside `eval '...'`; squeezing both sides
    // makes the launched command findable in the argv it was actually launched from.
    const command = `echo "it's fine" && exit 0`;
    const argv = `/bin/bash -c "… && eval 'echo "it'\\''s fine" && exit 0' < /dev/null"`;
    expect(squeezeCommand(argv).includes(squeezeCommand(command))).toBe(true);
  });

  it('finds a multi-line command folded into one argv string', () => {
    const argv = `bash -c "eval 'npm run build && npm test'"`;
    expect(squeezeCommand(argv).includes(squeezeCommand('npm run build\n  && npm test'))).toBe(true);
  });

  it('does not find a command that is simply absent', () => {
    const argv = `bash -c "eval 'npm run build'"`;
    expect(squeezeCommand(argv).includes(squeezeCommand('npm run release'))).toBe(false);
  });
});

describe('backgroundTaskService.listTasks', () => {
  let dir: string;
  let seq = 0;

  beforeEach(async () => {
    dir = dir ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'bgsvc-')));
    engineSessions.clear();
    backgroundTaskService.resetEngineScanCache();
    delete prefs.backgroundProcessSurvival;
  });

  afterAll(async () => {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  });

  /**
   * Write a transcript whose single launch points at `outputPath` (when given).
   * `declaredStopped` appends the resume-time notice — the engine that reopened the
   * session found no completion record and declared the launch `stopped`.
   */
  async function writeTranscript(outputPath: string | null, declaredStopped = false): Promise<void> {
    const ack = outputPath
      ? `Command running in background with ID: b1qdm1quj. Output is being written to: ${outputPath}. You will be notified when it completes.`
      : 'Async agent launched successfully';
    transcriptPath = path.join(dir, `t${seq++}.jsonl`);
    const records = [
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: {
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu_bg', name: outputPath ? 'Bash' : 'Agent', input: { command: 'sleep 600', description: 'Long job' } }],
        },
      }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_bg', content: [{ type: 'text', text: ack }] }] } }),
      JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'started' }] } }),
    ];
    if (declaredStopped) records.push(stoppedNotice('b1qdm1quj', 'tu_bg'));
    await fs.writeFile(transcriptPath, records.join('\n') + '\n', 'utf8');
  }

  /** The resume-time notice: the engine that reopened the session found no completion record. */
  const stoppedNotice = (taskId: string, toolUseId: string) =>
    JSON.stringify({
      type: 'user',
      message: {
        content: [{
          type: 'text',
          text:
            `<task-notification><task-id>${taskId}</task-id><tool-use-id>${toolUseId}</tool-use-id><status>stopped</status>` +
            '<summary>No completion record was found for this background shell command from the previous session.</summary></task-notification>',
        }],
      },
    });

  /**
   * The BangShot 72bb57dd shape (2026-09-21): the SAME Monitor loop launched once per
   * retry — abort, resume, re-arm — each launch declared `stopped` by the engine that
   * resumed, and one orphaned loop still running. Monitor has no output file.
   */
  async function writeRepeatedMonitorTranscript(times: number): Promise<string[]> {
    transcriptPath = path.join(dir, `t${seq++}.jsonl`);
    const ids: string[] = [];
    const records: string[] = [];
    for (let i = 0; i < times; i++) {
      const id = `tu_mon_${i}`;
      ids.push(id);
      records.push(
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(Date.UTC(2026, 8, 21, 1, i)).toISOString(),
          message: {
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id, name: 'Monitor', input: { command: 'while true; do check-done; sleep 30; done', description: 'watch the run' } }],
          },
        }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: `Monitor started with ID: bmon${i}` }] }] } }),
        JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'watching' }] } }),
        stoppedNotice(`bmon${i}`, id),
      );
    }
    await fs.writeFile(transcriptPath, records.join('\n') + '\n', 'utf8');
    return ids;
  }

  const markEngineAlive = () =>
    engineSessions.set(SESSION, { pid: 900, name: 'claude.exe', creationDate: 'x' });

  it('calls a task RUNNING on fresh output even when no engine owns the session (expiry hand-off orphan)', async () => {
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, 'fresh output', 'utf8');
    await writeTranscript(outputPath);

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.engineAlive).toBe(false);
    expect(state.tasks).toHaveLength(1);
    // A freshly written output file IS enough: since the watchdog stopped reaping
    // on expiry, an evicted engine's children are expected to outlive it — bytes
    // written just now outrank the engine check.
    expect(state.tasks[0].liveness).toBe('running');
  });

  it('RU-01.1.2 v2 #3: lists a task launched more than 1MB of transcript ago, and serves its output', async () => {
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, 'still building', 'utf8');
    await writeTranscript(outputPath);
    // The conversation goes on while the task runs: ~1.5MB of finished turns after the launch.
    const later: string[] = [];
    for (let i = 0; i < 6; i++) {
      later.push(
        JSON.stringify({ type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `tu_read_${i}`, name: 'Read', input: {} }] } }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `tu_read_${i}`, content: [{ type: 'text', text: 'r'.repeat(256 * 1024) }] }] } }),
        JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: `read ${i}` }] } }),
      );
    }
    await fs.appendFile(transcriptPath, later.join('\n') + '\n', 'utf8');

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.tasks.map((t) => t.toolUseId)).toEqual(['tu_bg']);
    expect(state.tasks[0].description).toBe('Long job');
    const output = await backgroundTaskService.readOutput('proj', SESSION, 'tu_bg');
    expect(output.available).toBe(true);
    expect(output.tail).toBe('still building');
  });

  it('calls a traceless task GONE when the engine is gone — in-engine work cannot outlive it', async () => {
    await writeTranscript(null);

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.engineAlive).toBe(false);
    // The one shape where engine death is definitive: an agent has no process and
    // no output file of its own, so it died with the engine.
    expect(state.tasks[0].liveness).toBe('gone');
  });

  // RU-01.1.1 v2 #19 (G-3 34e): the 10s engine-scan cache held a sweep taken before the
  // session's engine was spawned; the per-session read called the live engine "gone".
  describe('engine absence is confirmed by a sweep begun after the request (RU-01.1.1 v2 #19)', () => {
    it('a cached "no engine" from before the engine spawned does not make a traceless task GONE', async () => {
      await writeTranscript(null);
      // Each sweep is a snapshot of the table at its own moment, as the real one is.
      const reaper = await import('../../utils/engineProcessReaper.js');
      vi.mocked(reaper.listLiveEngineSessions).mockImplementation(async () => new Map(engineSessions));
      // A sweep from before the engine existed sits in the cache (the badge poll, say).
      expect((await backgroundTaskService.listTasks('proj', SESSION)).engineAlive).toBe(false);
      await new Promise((r) => setTimeout(r, 5));
      markEngineAlive(); // the engine is spawned well inside the cache's TTL

      const state = await backgroundTaskService.listTasks('proj', SESSION);
      vi.mocked(reaper.listLiveEngineSessions).mockImplementation(async () => engineSessions);
      expect(state.engineAlive).toBe(true);
      expect(state.tasks[0].liveness).toBe('unknown');
    });

    it('a cached sweep that already sees the engine is used as is — no second sweep', async () => {
      await writeTranscript(null);
      markEngineAlive();
      const reaper = await import('../../utils/engineProcessReaper.js');
      vi.mocked(reaper.listLiveEngineSessions).mockClear();

      await backgroundTaskService.listTasks('proj', SESSION);
      await new Promise((r) => setTimeout(r, 5));
      const state = await backgroundTaskService.listTasks('proj', SESSION);

      expect(state.engineAlive).toBe(true);
      expect(vi.mocked(reaper.listLiveEngineSessions)).toHaveBeenCalledTimes(1);
    });

    it('an unreadable process table is not engine death — no GONE verdict, no "engine gone"', async () => {
      await writeTranscript(null);
      const reaper = await import('../../utils/engineProcessReaper.js');
      vi.mocked(reaper.listLiveEngineSessions).mockResolvedValueOnce(null);

      const state = await backgroundTaskService.listTasks('proj', SESSION);
      expect(state.engineAlive).toBe(true);
      expect(state.tasks[0].liveness).toBe('unknown');
    });
  });

  it('calls a task RUNNING when its output file was written inside the silence window', async () => {
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, 'working', 'utf8');
    await writeTranscript(outputPath);
    markEngineAlive();

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.engineAlive).toBe(true);
    expect(state.tasks[0].liveness).toBe('running');
    expect(state.tasks[0].description).toBe('Long job');
    expect(state.silenceThresholdMs).toBe(10 * 60_000);
  });

  it('calls a task SILENT once its output file has been untouched past the threshold', async () => {
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, 'stalled', 'utf8');
    const old = new Date(Date.now() - 45 * 60_000);
    await fs.utimes(outputPath, old, old);
    await writeTranscript(outputPath);
    markEngineAlive();

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.tasks[0].liveness).toBe('silent');
    expect(state.tasks[0].silentForMs).toBeGreaterThan(40 * 60_000);
  });

  // RU-01.1.1 v2 #17: the same ladder for a Linux engine's `claude-<uid>` output path.
  it('reads the output of a launch under a POSIX `claude-<uid>` temp folder — silent verdict and tail', async () => {
    const outputPath = path.join(dir, 'claude-0', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, 'tick 7', 'utf8');
    const old = new Date(Date.now() - 45 * 60_000);
    await fs.utimes(outputPath, old, old);
    await writeTranscript(outputPath);
    markEngineAlive();

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.tasks[0].liveness).toBe('silent');
    const output = await backgroundTaskService.readOutput('proj', SESSION, 'tu_bg');
    expect(output.available).toBe(true);
    expect(output.tail).toBe('tick 7');
  });

  it('calls a traceless task UNKNOWN rather than guessing it is running', async () => {
    // An agent runs inside the engine: no output file, no process of its own. Claiming
    // "running" here would dress a guess as an observation.
    await writeTranscript(null);
    markEngineAlive();

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.tasks[0].liveness).toBe('unknown');
    expect(state.tasks[0].lastOutputMs).toBeNull();
  });

  it('kills an ORPHANED task through the tree adopted at engine teardown (process survival on)', async () => {
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await writeTranscript(outputPath);
    const reaper = await import('../../utils/engineProcessReaper.js');
    const orphan = { pid: 111, name: 'bash.exe', creationDate: 'T1', parentPid: 900 };
    // Teardown path: the engine was located, its tree walked once around close().
    vi.mocked(reaper.walkEngineTree).mockResolvedValueOnce({
      root: { pid: 900, name: 'claude.exe', creationDate: 'T0' },
      descendants: [orphan],
    });
    // Read twice: the hand-off picks the task's process out of the tree, the kill attributes it.
    const argv = new Map([[111, String.raw`C:\bash.exe -c "eval 'sleep 600'"`]]);
    vi.mocked(reaper.readCommandLines).mockResolvedValueOnce(argv).mockResolvedValueOnce(argv);
    vi.mocked(reaper.killSnapshotSurvivors).mockClear();
    vi.mocked(reaper.killSnapshotSurvivors).mockResolvedValueOnce({ killed: [111], skipped: [] });

    const finish = await backgroundTaskService.beginEngineTreeCapture([SESSION], Promise.resolve({ pid: 900, name: 'claude.exe', creationDate: 'T0' }));
    await backgroundTaskService.releaseEngineTree([SESSION], await finish(), { projectSlug: 'proj', sessionId: SESSION });
    // The hand-off itself kills nothing.
    expect(vi.mocked(reaper.killSnapshotSurvivors)).not.toHaveBeenCalled();
    // The engine is now gone: killTask's own snapshot (default mock) finds no tree,
    // so the adopted identities are the only handle on the orphan.
    const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_bg');

    expect(result.matched).toBe(true);
    expect(result.killedPids).toEqual([111]);
    expect(vi.mocked(reaper.killSnapshotSurvivors)).toHaveBeenCalledWith({ root: null, descendants: [orphan] });
  });

  it('releaseEngineTree KILLS the captured tree when process survival is off (the Claude Desktop shape)', async () => {
    prefs.backgroundProcessSurvival = false;
    const reaper = await import('../../utils/engineProcessReaper.js');
    const root = { pid: 900, name: 'claude.exe', creationDate: 'T0' };
    const child = { pid: 111, name: 'bash.exe', creationDate: 'T1', parentPid: 900 };
    vi.mocked(reaper.walkEngineTree).mockResolvedValueOnce({ root, descendants: [child] });
    vi.mocked(reaper.killSnapshotSurvivors).mockClear();
    vi.mocked(reaper.killSnapshotSurvivors).mockResolvedValueOnce({ killed: [111], skipped: [900] });

    const finish = await backgroundTaskService.beginEngineTreeCapture([SESSION], Promise.resolve(root));
    await backgroundTaskService.releaseEngineTree([SESSION], await finish(), { projectSlug: 'proj', sessionId: SESSION });

    // Root included: the identity re-check skips it when the engine's own close already took it.
    expect(vi.mocked(reaper.killSnapshotSurvivors)).toHaveBeenCalledWith({ root, descendants: [child] });
  });

  it('releaseEngineTree does nothing without a snapshot (capture failed) — never a blind kill', async () => {
    prefs.backgroundProcessSurvival = false;
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.walkEngineTree).mockRejectedValueOnce(new Error('wmic unavailable'));
    vi.mocked(reaper.killSnapshotSurvivors).mockClear();

    const finish = await backgroundTaskService.beginEngineTreeCapture([SESSION], Promise.resolve({ pid: 900, name: 'claude.exe', creationDate: 'T0' }));
    const tree = await finish();
    expect(tree).toBeNull();
    await backgroundTaskService.releaseEngineTree([SESSION], tree, { projectSlug: 'proj', sessionId: SESSION });
    expect(vi.mocked(reaper.killSnapshotSurvivors)).not.toHaveBeenCalled();
  });

  it('keeps LISTING a launch the resume notice declared stopped while its command still runs (survival on)', async () => {
    // The retired engine left the command running; the engine that resumed the session
    // found no completion record and declared it `stopped` without looking at the OS.
    // The process table contradicts the declaration, so the bar keeps the row.
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, 'partial output', 'utf8');
    await writeTranscript(outputPath, true);
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(proc(`C:\\bash.exe -c "eval 'sleep 600' < /dev/null"`)));

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.tasks.map((t) => t.toolUseId)).toEqual(['tu_bg']);
    expect(state.tasks[0].liveness).toBe('running');
  });

  it('takes the resume notice at its word once the command is gone from the table, or the table is unreadable', async () => {
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await writeTranscript(outputPath, true);
    const reaper = await import('../../utils/engineProcessReaper.js');
    // Readable table without the command: the declaration stands.
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(proc(`C:\\bash.exe -c "eval 'npm test'"`)));
    expect((await backgroundTaskService.listTasks('proj', SESSION)).tasks).toEqual([]);
    // Unreadable table (default mock → null): presence cannot be shown, so nothing is revived.
    backgroundTaskService.resetEngineScanCache();
    expect((await backgroundTaskService.listTasks('proj', SESSION)).tasks).toEqual([]);
  });

  it('never revives a declared-stopped launch when process survival is off — the table is not consulted', async () => {
    prefs.backgroundProcessSurvival = false;
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await writeTranscript(outputPath, true);
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listProcessTable).mockClear();
    // No once-value queued on purpose: an unconsumed one would leak into the next test.

    expect((await backgroundTaskService.listTasks('proj', SESSION)).tasks).toEqual([]);
    expect(vi.mocked(reaper.listProcessTable)).not.toHaveBeenCalled();
  });

  it('lists ONE row per distinct command when the same launch was re-armed many times, and calls it RUNNING', async () => {
    // Eight rows for one orphaned Monitor loop, all reading "gone" with stop disabled —
    // argv cannot tell repeated launches of one text apart, so one row (the newest)
    // stands for whatever runs that command, and the table's presence IS liveness.
    const ids = await writeRepeatedMonitorTranscript(8);
    const reaper = await import('../../utils/engineProcessReaper.js');
    // The surviving loop started during the newest launch (01:07) — after every launch.
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(
      table(proc(`C:\\bash.exe -c "eval 'while true; do check-done; sleep 30; done'"`, Date.UTC(2026, 8, 21, 1, 7, 2))),
    );

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.tasks).toHaveLength(1);
    expect(state.tasks[0].toolUseId).toBe(ids[7]);
    expect(state.tasks[0].liveness).toBe('running');
    expect(state.engineAlive).toBe(false);
  });

  it('stops a resurrected orphan by command text when no engine tree is left — dead parent only', async () => {
    const ids = await writeRepeatedMonitorTranscript(3);
    const reaper = await import('../../utils/engineProcessReaper.js');
    const during = wmicDate(Date.UTC(2026, 8, 21, 1, 2, 3)); // inside launch #2's window
    const loop = { pid: 111, name: 'bash.exe', creationDate: during };
    const inner = { pid: 222, name: 'bash.exe', creationDate: during };
    const owned = { pid: 333, name: 'bash.exe', creationDate: during };
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce([
      // The orphan: parent 900 (the retired engine) is not in the table.
      { identity: loop, parentPid: 900, args: `bash.exe -c "eval 'while true; do check-done; sleep 30; done'"` },
      // Its child rides along through the parent link.
      { identity: inner, parentPid: 111, args: `bash.exe -c "eval 'while true; do check-done; sleep 30; done'"` },
      // Same text, but its parent 777 is ALIVE: somebody's process — left alone.
      { identity: { pid: 777, name: 'claude.exe', creationDate: during }, parentPid: 1, args: 'claude.exe --resume other' },
      { identity: owned, parentPid: 777, args: `bash.exe -c "eval 'while true; do check-done; sleep 30; done'"` },
    ] as never);
    vi.mocked(reaper.killSnapshotSurvivors).mockClear();
    vi.mocked(reaper.killSnapshotSurvivors).mockResolvedValueOnce({ killed: [111, 222], skipped: [] });

    // Pressing stop on the row shown (the newest launch) — the tie with the other two
    // launches of the same text goes to the target.
    const result = await backgroundTaskService.killTask('proj', SESSION, ids[2]);

    expect(result.matched).toBe(true);
    expect(result.killedPids).toEqual([111, 222]);
    const call = vi.mocked(reaper.killSnapshotSurvivors).mock.calls[0][0];
    expect(call.descendants.map((d) => d.pid).sort()).toEqual([111, 222]);
  });

  it('answers matched:false — never a blind kill — when the fallback table cannot be read', async () => {
    const ids = await writeRepeatedMonitorTranscript(1);
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.killSnapshotSurvivors).mockClear();
    const result = await backgroundTaskService.killTask('proj', SESSION, ids[0]);
    expect(result.matched).toBe(false);
    expect(vi.mocked(reaper.killSnapshotSurvivors)).not.toHaveBeenCalled();
  });

  it('DROPS a launch whose command is absent from a READABLE process table (lost completion notification)', async () => {
    // The BangShot d2f72845 ghost: the task finished in the same instant the queue
    // rotated sessions, the notification never landed, and the fresh output file made
    // the ladder answer "running" forever. A readable table without the command is
    // the resolution the transcript can never provide.
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, 'final output', 'utf8');
    await writeTranscript(outputPath);
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(proc('node dist/index.js'), proc('wmic process get commandline /format:list')));

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.tasks).toEqual([]);
  });

  it('keeps the launch when some argv still carries its command, through shell re-quoting', async () => {
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, 'fresh output', 'utf8');
    await writeTranscript(outputPath);
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(proc(`C:\\bash.exe -c "eval 'sleep 600' < /dev/null"`)));

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.tasks).toHaveLength(1);
    expect(state.tasks[0].liveness).toBe('running');
  });

  it('resolves nothing on an UNREADABLE process table — absence of the table is not absence of the task', async () => {
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, 'fresh output', 'utf8');
    await writeTranscript(outputPath);
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(null);

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.tasks).toHaveLength(1);
  });

  it('never drops a traceless launch (no command needle) — and skips the table scan entirely for it', async () => {
    // An Agent launch owns no process, so its absence from the table proves nothing.
    transcriptPath = path.join(dir, `t-agent-${seq++}.jsonl`);
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date().toISOString(),
          message: {
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu_bg', name: 'Agent', input: { prompt: 'do the thing', description: 'Agent job' } }],
          },
        }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_bg', content: [{ type: 'text', text: 'Async agent launched successfully' }] }] } }),
        JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'started' }] } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listProcessTable).mockClear();
    markEngineAlive();

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.tasks).toHaveLength(1);
    expect(state.tasks[0].liveness).toBe('unknown');
    expect(reaper.listProcessTable).not.toHaveBeenCalled();
  });

  /**
   * A transcript whose launch and ack carry real times — the window a process of THIS
   * launch must have started in. `declaredStopped` appends the resume-time notice.
   */
  async function writeTimedTranscript(command: string, launchedAt: number, ackedAt: number, declaredStopped = false): Promise<void> {
    transcriptPath = path.join(dir, `timed${seq++}.jsonl`);
    const records = [
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(launchedAt).toISOString(),
        message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_bg', name: 'Bash', input: { command, description: 'job' } }] },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: new Date(ackedAt).toISOString(),
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu_bg', content: [{ type: 'text', text: 'Command running in background with ID: b1qdm1quj. Output is being written to: /nowhere. You will be notified when it completes.' }] }] },
      }),
      JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'started' }] } }),
    ];
    if (declaredStopped) records.push(stoppedNotice('b1qdm1quj', 'tu_bg'));
    await fs.writeFile(transcriptPath, records.join('\n') + '\n', 'utf8');
  }

  it('DROPS a finished launch even while ANOTHER process runs the same command (RU-01.1.1 v2 #10)', async () => {
    // This session's `npm run dev` is over; another project's `npm run dev` (started an
    // hour earlier) is still up. It used to keep this row "running" forever.
    const launchedAt = Date.now() - 60_000;
    await writeTimedTranscript('npm run dev', launchedAt, launchedAt + 800);
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(proc('bash -c "npm run dev"', launchedAt - 3_600_000)));

    expect((await backgroundTaskService.listTasks('proj', SESSION)).tasks).toEqual([]);
  });

  it('keeps a launch whose OWN process (started during the launch) is still in the table', async () => {
    const launchedAt = Date.now() - 60_000;
    await writeTimedTranscript('npm run dev', launchedAt, launchedAt + 800);
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(proc('bash -c "npm run dev"', launchedAt + 300)));

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.tasks.map((t) => t.toolUseId)).toEqual(['tu_bg']);
  });

  it('never matches a command across two processes\' argv (RU-01.1.1 v2 #10)', async () => {
    // One argv ends in "npm", the next begins with "test": run together, the old
    // table spelled "npmtest" though nothing was running `npm test`.
    const launchedAt = Date.now() - 60_000;
    await writeTimedTranscript('npm test', launchedAt, launchedAt + 800);
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(
      table(proc('vim notes-about-npm', launchedAt + 300), proc('test-runner --watch', launchedAt + 300)),
    );

    expect((await backgroundTaskService.listTasks('proj', SESSION)).tasks).toEqual([]);
  });

  it('does not revive a declared-stopped launch on somebody else\'s identical command (RU-01.1.1 v2 #10)', async () => {
    const launchedAt = Date.now() - 60_000;
    await writeTimedTranscript('npm run dev', launchedAt, launchedAt + 800, true);
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(proc('bash -c "npm run dev"', launchedAt + 600_000)));

    expect((await backgroundTaskService.listTasks('proj', SESSION)).tasks).toEqual([]);
  });

  it('never claims a dead-parent process that started outside the launch (RU-01.1.1 v2 #1)', async () => {
    // Windows does not re-parent, so another project's dev server whose engine went
    // away also has a dead parent. Same command, started before this launch: stop on
    // this row must not take it down.
    const launchedAt = Date.now() - 60_000;
    await writeTimedTranscript('npm run dev', launchedAt, launchedAt + 800);
    const reaper = await import('../../utils/engineProcessReaper.js');
    const theirs = proc('bash -c "npm run dev"', launchedAt - 3_600_000, 4242);
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(theirs) as never);
    vi.mocked(reaper.killSnapshotSurvivors).mockClear();

    const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_bg');

    expect(result.matched).toBe(false);
    expect(vi.mocked(reaper.killSnapshotSurvivors)).not.toHaveBeenCalled();
  });

  it('claims the dead-parent process that started during the launch, and only it', async () => {
    const launchedAt = Date.now() - 60_000;
    await writeTimedTranscript('npm run dev', launchedAt, launchedAt + 800);
    const reaper = await import('../../utils/engineProcessReaper.js');
    const theirs = proc('bash -c "npm run dev"', launchedAt - 3_600_000, 4242);
    const ours = proc('bash -c "npm run dev"', launchedAt + 400, 4243);
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(theirs, ours) as never);
    vi.mocked(reaper.killSnapshotSurvivors).mockClear();
    vi.mocked(reaper.killSnapshotSurvivors).mockResolvedValueOnce({ killed: [ours.identity.pid], skipped: [] });

    const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_bg');

    expect(result.matched).toBe(true);
    const call = vi.mocked(reaper.killSnapshotSurvivors).mock.calls[0][0];
    expect(call.descendants.map((d) => d.pid)).toEqual([ours.identity.pid]);
  });

  // RU-01.1.1 v2 #21: the screen re-reads the list the moment a stop returns. A command
  // table swept before the kill still lists the killed process and kept the row
  // "running" until the next poll (the 10-second table cache).
  describe('a stop that killed something drops the pre-kill command table (RU-01.1.1 v2 #21)', () => {
    async function armKill(pid: number): Promise<void> {
      const reaper = await import('../../utils/engineProcessReaper.js');
      const ident = { pid, name: 'bash.exe', creationDate: 'x' };
      vi.mocked(reaper.snapshotEngineTree).mockResolvedValueOnce({ root: null, descendants: [ident] } as never);
      vi.mocked(reaper.readCommandLines).mockResolvedValueOnce(new Map([[pid, 'bash -c "npm run dev"']]));
      vi.mocked(reaper.killSnapshotSurvivors).mockResolvedValueOnce({ killed: [pid], skipped: [] });
    }

    it('the re-read right after the stop no longer lists the killed task', async () => {
      const launchedAt = Date.now() - 60_000;
      await writeTimedTranscript('npm run dev', launchedAt, launchedAt + 800);
      const reaper = await import('../../utils/engineProcessReaper.js');
      const ours = proc('bash -c "npm run dev"', launchedAt + 300);
      let rows: ReturnType<typeof proc>[] = table(ours);
      vi.mocked(reaper.listProcessTable).mockImplementation(async () => rows as never);
      try {
        expect((await backgroundTaskService.listTasks('proj', SESSION)).tasks.map((t) => t.toolUseId)).toEqual(['tu_bg']);
        await armKill(ours.identity.pid);
        expect((await backgroundTaskService.killTask('proj', SESSION, 'tu_bg')).killedPids).toEqual([ours.identity.pid]);
        rows = table(); // the process is gone from the OS

        expect((await backgroundTaskService.listTasks('proj', SESSION)).tasks).toEqual([]);
      } finally {
        vi.mocked(reaper.listProcessTable).mockImplementation(async () => null);
      }
    });

    it('a sweep that began before the stop and lands after it is not reused', async () => {
      const launchedAt = Date.now() - 60_000;
      await writeTimedTranscript('npm run dev', launchedAt, launchedAt + 800);
      const reaper = await import('../../utils/engineProcessReaper.js');
      const ours = proc('bash -c "npm run dev"', launchedAt + 300);
      let releaseEarly!: (rows: unknown) => void;
      const early = new Promise((resolve) => { releaseEarly = resolve; });
      let sweepBegan!: () => void;
      const began = new Promise<void>((resolve) => { sweepBegan = resolve; });
      vi.mocked(reaper.listProcessTable)
        .mockImplementationOnce(() => { sweepBegan(); return early as never; })
        .mockImplementation(async () => table() as never);
      try {
        const polled = backgroundTaskService.listTasks('proj', SESSION);
        await began; // the poll's sweep is in flight
        await armKill(ours.identity.pid);
        await backgroundTaskService.killTask('proj', SESSION, 'tu_bg');
        releaseEarly(table(ours)); // the pre-kill sweep lands after the kill
        await polled;

        expect((await backgroundTaskService.listTasks('proj', SESSION)).tasks).toEqual([]);
      } finally {
        vi.mocked(reaper.listProcessTable).mockImplementation(async () => null);
      }
    });
  });

  // RU-01.1.1 v2 #18: on POSIX a dead engine's orphan is re-parented to PID 1 (init /
  // docker-init), so "parent absent from the table" never happens there.
  describe('POSIX — an orphan re-parented to PID 1 reads as dead-parent (RU-01.1.1 v2 #18)', () => {
    async function withPosix(run: (reaper: typeof import('../../utils/engineProcessReaper.js')) => Promise<void>) {
      const reaper = await import('../../utils/engineProcessReaper.js');
      vi.mocked(reaper.currentReaperPlatform).mockReturnValue('posix');
      vi.mocked(reaper.killSnapshotSurvivors).mockClear();
      try { await run(reaper); } finally { vi.mocked(reaper.currentReaperPlatform).mockReturnValue('win32'); }
    }

    it('claims a PPID-1 process started during the launch, with its subtree', async () => {
      const launchedAt = Date.now() - 60_000;
      await writeTimedTranscript('while true; do echo tick; sleep 1; done', launchedAt, launchedAt + 800);
      await withPosix(async (reaper) => {
        const loop = proc(`bash -c "while true; do echo tick; sleep 1; done"`, launchedAt + 400, 1);
        const sleeper = proc('sleep 1', Date.now(), loop.identity.pid);
        vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(loop, sleeper) as never);
        vi.mocked(reaper.killSnapshotSurvivors).mockResolvedValueOnce({ killed: [loop.identity.pid, sleeper.identity.pid], skipped: [] });

        const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_bg');

        expect(result.matched).toBe(true);
        const call = vi.mocked(reaper.killSnapshotSurvivors).mock.calls[0][0];
        expect(call.descendants.map((d) => d.pid).sort()).toEqual([loop.identity.pid, sleeper.identity.pid].sort());
      });
    });

    it('leaves a process whose live parent is not PID 1 alone', async () => {
      const launchedAt = Date.now() - 60_000;
      await writeTimedTranscript('npm run dev', launchedAt, launchedAt + 800);
      await withPosix(async (reaper) => {
        const owner = proc('zsh', launchedAt - 3_600_000, 1);
        const child = proc('bash -c "npm run dev"', launchedAt + 400, owner.identity.pid);
        vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(owner, child) as never);

        const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_bg');

        expect(result.matched).toBe(false);
        expect(vi.mocked(reaper.killSnapshotSurvivors)).not.toHaveBeenCalled();
      });
    });

    it('leaves a PPID-1 process that started outside the launch alone', async () => {
      const launchedAt = Date.now() - 60_000;
      await writeTimedTranscript('npm run dev', launchedAt, launchedAt + 800);
      await withPosix(async (reaper) => {
        const daemon = proc('bash -c "npm run dev"', launchedAt - 3_600_000, 1);
        vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(daemon) as never);

        const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_bg');

        expect(result.matched).toBe(false);
        expect(vi.mocked(reaper.killSnapshotSurvivors)).not.toHaveBeenCalled();
      });
    });
  });

  it('win32: a PPID-1 process is a live parent\'s child — never claimed (unchanged)', async () => {
    const launchedAt = Date.now() - 60_000;
    await writeTimedTranscript('npm run dev', launchedAt, launchedAt + 800);
    const reaper = await import('../../utils/engineProcessReaper.js');
    const child = proc('bash -c "npm run dev"', launchedAt + 400, 1);
    vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(child) as never);
    vi.mocked(reaper.killSnapshotSurvivors).mockClear();

    const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_bg');

    expect(result.matched).toBe(false);
    expect(vi.mocked(reaper.killSnapshotSurvivors)).not.toHaveBeenCalled();
  });

  it('keeps the first engine\'s adopted survivors when the same session\'s next engine is torn down too (RU-01.1.1 v2 #7)', async () => {
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await writeTranscript(outputPath);
    const reaper = await import('../../utils/engineProcessReaper.js');
    const first = { pid: 111, name: 'bash.exe', creationDate: 'T1', parentPid: 900 };
    const second = { pid: 222, name: 'bash.exe', creationDate: 'T2', parentPid: 901 };
    vi.mocked(reaper.walkEngineTree)
      .mockResolvedValueOnce({ root: { pid: 900, name: 'claude.exe', creationDate: 'T0' }, descendants: [first] })
      .mockResolvedValueOnce({ root: { pid: 901, name: 'claude.exe', creationDate: 'T0b' }, descendants: [second] });
    vi.mocked(reaper.readCommandLines)
      .mockResolvedValueOnce(new Map([[111, String.raw`C:\bash.exe -c "eval 'sleep 600'"`]]))
      .mockResolvedValueOnce(new Map([[222, String.raw`C:\bash.exe -c "eval 'sleep 600'"`]]));
    for (const pid of [900, 901]) {
      const finish = await backgroundTaskService.beginEngineTreeCapture([SESSION], Promise.resolve({ pid, name: 'claude.exe', creationDate: 'T' }));
      await backgroundTaskService.releaseEngineTree([SESSION], await finish(), { projectSlug: 'proj', sessionId: SESSION });
    }
    // Stop on the FIRST engine's task: its process must still be a candidate.
    vi.mocked(reaper.readCommandLines).mockResolvedValueOnce(
      new Map([[111, String.raw`C:\bash.exe -c "eval 'sleep 600'"`], [222, 'C:\\node.exe other.js']]),
    );
    vi.mocked(reaper.killSnapshotSurvivors).mockClear();
    vi.mocked(reaper.killSnapshotSurvivors).mockResolvedValueOnce({ killed: [111], skipped: [] });

    const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_bg');

    expect(result.matched).toBe(true);
    expect(vi.mocked(reaper.killSnapshotSurvivors)).toHaveBeenCalledWith({ root: null, descendants: [first] });
  });

  it('takes a later survivor that reuses an earlier, finished survivor\'s pid (RU-01.1.1 v2 new-B)', async () => {
    // Engine 1 left P (pid 4321), which then ended on its own — nothing removes it
    // from the record. Engine 2's survivor Q got the same pid. Keeping P's identity
    // (dedupe by pid alone) made the kill's identity re-check refuse the live Q.
    const outputPath = path.join(dir, 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
    await writeTranscript(outputPath);
    const reaper = await import('../../utils/engineProcessReaper.js');
    const finished = { pid: 4321, name: 'bash.exe', creationDate: 'T1', parentPid: 900 };
    const reused = { pid: 4321, name: 'bash.exe', creationDate: 'T2', parentPid: 901 };
    vi.mocked(reaper.walkEngineTree)
      .mockResolvedValueOnce({ root: { pid: 900, name: 'claude.exe', creationDate: 'T0' }, descendants: [finished] })
      .mockResolvedValueOnce({ root: { pid: 901, name: 'claude.exe', creationDate: 'T0b' }, descendants: [reused] });
    const argv = new Map([[4321, String.raw`C:\bash.exe -c "eval 'sleep 600'"`]]);
    vi.mocked(reaper.readCommandLines).mockResolvedValueOnce(argv).mockResolvedValueOnce(argv);
    for (const pid of [900, 901]) {
      const finish = await backgroundTaskService.beginEngineTreeCapture([SESSION], Promise.resolve({ pid, name: 'claude.exe', creationDate: 'T' }));
      await backgroundTaskService.releaseEngineTree([SESSION], await finish(), { projectSlug: 'proj', sessionId: SESSION });
    }
    vi.mocked(reaper.readCommandLines).mockResolvedValueOnce(new Map([[4321, String.raw`C:\bash.exe -c "eval 'sleep 600'"`]]));
    vi.mocked(reaper.killSnapshotSurvivors).mockClear();
    vi.mocked(reaper.killSnapshotSurvivors).mockResolvedValueOnce({ killed: [4321], skipped: [] });

    const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_bg');

    expect(result.matched).toBe(true);
    expect(vi.mocked(reaper.killSnapshotSurvivors)).toHaveBeenCalledWith({ root: null, descendants: [reused] });
  });

  // G-3 r10-12 (RU-01.1.1 v2 #29): the engine launched the SAME command twice in one
  // response — two rows, both still running. Stopping one used to kill both: the stop
  // dropped the other same-text launch and took every process carrying the text. The
  // engine opens each background Bash shell's stdout/stderr on its own task's output
  // file; that, not the text, says which task a process is.
  describe('two live background tasks with the same command (G-3 r10-12)', () => {
    const CMD = 'until [ -f /tmp/zbg-x ]; do sleep 2; done';
    const SHELL_ARGV = `/usr/bin/bash -c -l "eval 'until [ -f /tmp/zbg-x ]; do sleep 2; done'"`;
    /** MSYS spells the engine temp folder as `/tmp/…` — compared by its trailing segments. */
    const outOf = (taskId: string) => `/tmp/claude/proj/${SESSION}/tasks/${taskId}.output`;

    async function writeTwinTranscript(at: number): Promise<void> {
      transcriptPath = path.join(dir, `twin${seq++}.jsonl`);
      const ack = (toolUseId: string, taskId: string, ackAt: number) => JSON.stringify({
        type: 'user',
        timestamp: new Date(ackAt).toISOString(),
        message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text: `Command running in background with ID: ${taskId}. Output is being written to: C:\\Temp\\claude\\proj\\${SESSION}\\tasks\\${taskId}.output` }] }] },
      });
      const records = [
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(at).toISOString(),
          message: {
            stop_reason: 'tool_use',
            content: [
              { type: 'tool_use', id: 'tu_a', name: 'Bash', input: { command: CMD, description: 'bgA', run_in_background: true } },
              { type: 'tool_use', id: 'tu_b', name: 'Bash', input: { command: CMD, description: 'bgB', run_in_background: true } },
            ],
          },
        }),
        ack('tu_a', 'bga111', at + 300),
        ack('tu_b', 'bgb222', at + 320),
        JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'started' }] } }),
      ];
      await fs.writeFile(transcriptPath, records.join('\n') + '\n', 'utf8');
    }

    /** The live engine tree: each task's shell with its `sleep` child, all started in the shared window. */
    async function armEngineTree(at: number, links: Map<number, string[]>, expectKill = true) {
      const reaper = await import('../../utils/engineProcessReaper.js');
      const created = wmicDate(at + 200);
      const shellA = { pid: 601, name: 'bash.exe', creationDate: created, parentPid: 900 };
      const sleepA = { pid: 602, name: 'sleep.exe', creationDate: created, parentPid: 601 };
      const shellB = { pid: 603, name: 'bash.exe', creationDate: created, parentPid: 900 };
      const sleepB = { pid: 604, name: 'sleep.exe', creationDate: created, parentPid: 603 };
      vi.mocked(reaper.snapshotEngineTree).mockResolvedValueOnce({
        root: { pid: 900, name: 'claude.exe', creationDate: 'T0' },
        descendants: [shellA, shellB, sleepA, sleepB],
      });
      vi.mocked(reaper.readCommandLines).mockResolvedValueOnce(
        new Map([[601, SHELL_ARGV], [602, 'sleep 2'], [603, SHELL_ARGV], [604, 'sleep 2']]),
      );
      vi.mocked(reaper.readStdoutTargets).mockResolvedValueOnce(links);
      vi.mocked(reaper.killSnapshotSurvivors).mockClear();
      if (expectKill) {
        vi.mocked(reaper.killSnapshotSurvivors).mockImplementationOnce(async (snap) => ({
          killed: snap.descendants.map((d) => d.pid),
          skipped: [],
        }));
      }
      return reaper;
    }

    const bothLinks = () => new Map([
      [601, [outOf('bga111')]], [602, [outOf('bga111')]],
      [603, [outOf('bgb222')]], [604, [outOf('bgb222')]],
    ]);

    it('stopping one row kills only that task\'s shell and its child — the other keeps running', async () => {
      const at = Date.now() - 60_000;
      await writeTwinTranscript(at);
      const reaper = await armEngineTree(at, bothLinks());

      const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_a');

      expect(result.matched).toBe(true);
      expect(result.killedPids.sort()).toEqual([601, 602]);
      const call = vi.mocked(reaper.killSnapshotSurvivors).mock.calls[0][0];
      expect(call.descendants.map((d) => d.pid).sort()).toEqual([601, 602]);
    });

    it('the other row likewise — whichever row is pressed, only its own processes', async () => {
      const at = Date.now() - 60_000;
      await writeTwinTranscript(at);
      await armEngineTree(at, bothLinks());

      const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_b');

      expect(result.killedPids.sort()).toEqual([603, 604]);
    });

    it('output files unreadable and the launch windows overlap: kills nothing — matched:false', async () => {
      const at = Date.now() - 60_000;
      await writeTwinTranscript(at);
      const reaper = await armEngineTree(at, new Map(), false);

      const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_a');

      expect(result.matched).toBe(false);
      expect(vi.mocked(reaper.killSnapshotSurvivors)).not.toHaveBeenCalled();
    });

    it('after one was stopped with no engine left, the stopped row is not kept "running" by the other\'s shell', async () => {
      const at = Date.now() - 60_000;
      await writeTwinTranscript(at);
      const reaper = await import('../../utils/engineProcessReaper.js');
      // Only B's shell remains — started in the window both launches share.
      const shellB = proc(SHELL_ARGV, at + 200, 1, 703);
      vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(shellB) as never);
      vi.mocked(reaper.readStdoutTargets).mockResolvedValueOnce(new Map([[703, [outOf('bgb222')]]]));

      const state = await backgroundTaskService.listTasks('proj', SESSION);

      expect(state.tasks.map((t) => t.toolUseId)).toEqual(['tu_b']);
      expect(vi.mocked(reaper.readStdoutTargets)).toHaveBeenLastCalledWith([703]);
    });

    // verify29 #29: on Windows the engine runs each background Bash through Git Bash's
    // launcher (`Git\bin\bash.exe`, carries the command, NOT an MSYS process — no stdout
    // links) whose child is the real MSYS shell (`Git\usr\bin\bash.exe`, links to the
    // task's output file). The launcher must be placed by its child's file.
    describe('Windows Git Bash launcher layer (verify29 #29)', () => {
      const LAUNCHER_ARGV = String.raw`"C:\Program Files\Git\bin\bash.exe" -c -l "until [ -f /tmp/zbg-x ]; do sleep 2; done"`;
      const ENGINE_GONE = 900; // the engine's pid — absent from every table below

      it('after A was stopped with no engine left, B\'s launcher does not keep A\'s row "running"', async () => {
        const at = Date.now() - 60_000;
        await writeTwinTranscript(at);
        const reaper = await import('../../utils/engineProcessReaper.js');
        const launcherB = proc(LAUNCHER_ARGV, at + 200, ENGINE_GONE, 811);
        const shellB = proc(SHELL_ARGV, at + 210, 811, 812);
        vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(launcherB, shellB) as never);
        // Only the MSYS shell answers — the launcher is not an MSYS process.
        vi.mocked(reaper.readStdoutTargets).mockResolvedValueOnce(new Map([[812, [outOf('bgb222')]]]));

        const state = await backgroundTaskService.listTasks('proj', SESSION);

        expect(state.tasks.map((t) => t.toolUseId)).toEqual(['tu_b']);
        const asked = vi.mocked(reaper.readStdoutTargets).mock.lastCall![0];
        expect([...asked].sort()).toEqual([811, 812]);
      });

      it('no engine tree and no adoption record: stopping A kills A\'s launcher, shell and child only — matched:true', async () => {
        const at = Date.now() - 60_000;
        await writeTwinTranscript(at);
        const reaper = await import('../../utils/engineProcessReaper.js');
        const rows = [
          proc(LAUNCHER_ARGV, at + 200, ENGINE_GONE, 821), // dead parent (the engine)
          proc(SHELL_ARGV, at + 210, 821, 822), // live parent (the launcher)
          proc('sleep 2', at + 220, 822, 823),
          proc(LAUNCHER_ARGV, at + 200, ENGINE_GONE, 831),
          proc(SHELL_ARGV, at + 210, 831, 832),
          proc('sleep 2', at + 220, 832, 833),
        ];
        vi.mocked(reaper.listProcessTable).mockResolvedValueOnce(table(...rows) as never);
        vi.mocked(reaper.readStdoutTargets).mockResolvedValueOnce(new Map([
          [822, [outOf('bga111')]], [823, [outOf('bga111')]],
          [832, [outOf('bgb222')]], [833, [outOf('bgb222')]],
        ]));
        vi.mocked(reaper.killSnapshotSurvivors).mockClear();
        vi.mocked(reaper.killSnapshotSurvivors).mockImplementationOnce(async (snap) => ({
          killed: snap.descendants.map((d) => d.pid),
          skipped: [],
        }));

        const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_a');

        expect(result.matched).toBe(true);
        expect([...result.killedPids].sort()).toEqual([821, 822, 823]);
      });

      it('with the engine live, stopping A takes A\'s launcher along with its shell — never B\'s', async () => {
        const at = Date.now() - 60_000;
        await writeTwinTranscript(at);
        const reaper = await import('../../utils/engineProcessReaper.js');
        const created = wmicDate(at + 200);
        const node = (pid: number, name: string, parentPid: number) => ({ pid, name, creationDate: created, parentPid });
        vi.mocked(reaper.snapshotEngineTree).mockResolvedValueOnce({
          root: { pid: ENGINE_GONE, name: 'claude.exe', creationDate: 'T0' },
          descendants: [
            node(841, 'bash.exe', ENGINE_GONE), node(842, 'bash.exe', 841), node(843, 'sleep.exe', 842),
            node(851, 'bash.exe', ENGINE_GONE), node(852, 'bash.exe', 851), node(853, 'sleep.exe', 852),
          ],
        });
        vi.mocked(reaper.readCommandLines).mockResolvedValueOnce(new Map([
          [841, LAUNCHER_ARGV], [842, SHELL_ARGV], [843, 'sleep 2'],
          [851, LAUNCHER_ARGV], [852, SHELL_ARGV], [853, 'sleep 2'],
        ]));
        vi.mocked(reaper.readStdoutTargets).mockResolvedValueOnce(new Map([
          [842, [outOf('bga111')]], [843, [outOf('bga111')]],
          [852, [outOf('bgb222')]], [853, [outOf('bgb222')]],
        ]));
        vi.mocked(reaper.killSnapshotSurvivors).mockClear();
        vi.mocked(reaper.killSnapshotSurvivors).mockImplementationOnce(async (snap) => ({
          killed: snap.descendants.map((d) => d.pid),
          skipped: [],
        }));

        const result = await backgroundTaskService.killTask('proj', SESSION, 'tu_a');

        expect([...result.killedPids].sort()).toEqual([841, 842, 843]);
      });
    });
  });

  it('reports nothing — and never touches the process table — for a settled session', async () => {
    transcriptPath = path.join(dir, `settled.jsonl`);
    await fs.writeFile(
      transcriptPath,
      JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }) + '\n',
      'utf8',
    );
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listLiveEngineSessions).mockClear();

    const state = await backgroundTaskService.listTasks('proj', SESSION);
    expect(state.tasks).toEqual([]);
    expect(reaper.listLiveEngineSessions).not.toHaveBeenCalled();
  });
});

describe('backgroundTaskService.beginEngineTreeCapture (RU-01.1.1 v2 #3)', () => {
  const root = { pid: 900, name: 'claude.exe', creationDate: 'T0' };

  beforeEach(async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.walkEngineTree).mockClear();
    vi.mocked(reaper.findEngineRoot).mockClear();
  });

  it('win32: defers the per-process walk until the engine has been stopped', async () => {
    // The walk is one WMIC call per process — seconds a stop used to wait through
    // while the engine kept running. Windows keeps a dead parent's pid on its
    // children, so the walk can follow the close.
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.treeWalkSurvivesRootExit).mockReturnValueOnce(true);
    const finish = await backgroundTaskService.beginEngineTreeCapture([SESSION], Promise.resolve(root));
    expect(reaper.walkEngineTree).not.toHaveBeenCalled();
    expect(reaper.findEngineRoot).not.toHaveBeenCalled(); // located earlier, not now
    await finish();
    expect(reaper.walkEngineTree).toHaveBeenCalledWith(root);
  });

  it('posix: reads the tree up front — orphans are re-parented once the engine exits', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.treeWalkSurvivesRootExit).mockReturnValueOnce(false);
    await backgroundTaskService.beginEngineTreeCapture([SESSION], Promise.resolve(root));
    expect(reaper.walkEngineTree).toHaveBeenCalledWith(root);
  });

  it('looks the engine up itself when no early lookup exists, and captures nothing without one', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    const finish = await backgroundTaskService.beginEngineTreeCapture([SESSION], null);
    expect(vi.mocked(reaper.findEngineRoot).mock.calls[0][0]).toEqual([SESSION]);
    await expect(finish()).resolves.toBeNull();
  });

  it('looks its OWN engine up by its spawn time, not the session newest (RU-01.1.1 v2 verify2 new-C)', async () => {
    // A close with no early lookup (the engine never spoke) runs while a successor of
    // the same session may already be up; the bare lookup takes the newest — the
    // successor — and the release then adopts or kills its tree.
    const reaper = await import('../../utils/engineProcessReaper.js');
    await backgroundTaskService.beginEngineTreeCapture([SESSION], null, 1_752_548_400_000);
    expect(vi.mocked(reaper.findEngineRoot).mock.calls[0][3]).toBe(1_752_548_400_000);
  });
});

/**
 * RU-01.1.1 v2 #14: on POSIX the SDK ends a closed engine with SIGTERM 2s after closing
 * its input, and the engine's SIGTERM handling stops every background task it runs — so
 * with process survival on, the hand-off itself ends the engine first (SIGKILL, as the
 * SDK ends it on win32) and adopts only what is still alive afterwards.
 */
describe('backgroundTaskService.releaseEngineTree — POSIX hand-off (RU-01.1.1 v2 #14)', () => {
  const root = { pid: 900, name: 'claude', creationDate: 'T0' };
  const child = { pid: 111, name: 'bash', creationDate: 'T1', parentPid: 900 };
  const SESSION_14 = '9d2c4b1a-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
  const TRANSCRIPT_14 = { projectSlug: 'proj', sessionId: SESSION_14 };
  /** The engine's Bash tool shell running the session's `sleep 600` launch. */
  const TASK_ARGV = `/bin/bash -c -l "source /root/.claude/shell-snapshots/s.sh && eval 'sleep 600' < /dev/null"`;
  /** A stdio MCP server the engine started from the user's settings — not a task. */
  const MCP_ARGV = 'node /root/.npm/_npx/9833/node_modules/.bin/mcp-server-playwright';
  let dir14 = '';

  /** A transcript holding one never-reported-done `sleep 600` launch — or no launch at all. */
  async function writeTranscript14(withLaunch: boolean): Promise<void> {
    dir14 = dir14 || (await fs.mkdtemp(path.join(os.tmpdir(), 'bgsvc14-')));
    transcriptPath = path.join(dir14, `${withLaunch ? 'launch' : 'none'}.jsonl`);
    const records = withLaunch
      ? [
          JSON.stringify({
            type: 'assistant',
            timestamp: new Date().toISOString(),
            message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_bg', name: 'Bash', input: { command: 'sleep 600', description: 'Long job' } }] },
          }),
          JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_bg', content: [{ type: 'text', text: 'Command running in background with ID: b1qdm1quj. Output is being written to: /nowhere. You will be notified when it completes.' }] }] } }),
          JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'started' }] } }),
        ]
      : [JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } })];
    await fs.writeFile(transcriptPath, records.join('\n') + '\n', 'utf8');
  }

  beforeEach(async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    backgroundTaskService.resetEngineScanCache();
    prefs.backgroundProcessSurvival = true;
    vi.mocked(reaper.killSnapshotSurvivors).mockClear();
    vi.mocked(reaper.liveSnapshotMembers).mockClear();
    vi.mocked(reaper.readCommandLines).mockClear();
    vi.mocked(reaper.readCommandLines).mockResolvedValue(new Map([[111, TASK_ARGV]]));
    vi.mocked(reaper.currentReaperPlatform).mockReturnValue('posix');
    await writeTranscript14(true);
  });
  afterAll(async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.currentReaperPlatform).mockReturnValue('win32');
    vi.mocked(reaper.readCommandLines).mockResolvedValue(new Map<number, string>());
    delete prefs.backgroundProcessSurvival;
    if (dir14) await fs.rm(dir14, { recursive: true, force: true });
  });

  it('survival on + children: SIGKILLs the engine alone, then adopts the children still alive', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    const order: string[] = [];
    vi.mocked(reaper.killSnapshotSurvivors).mockImplementationOnce(async () => { order.push('kill'); return { killed: [900], skipped: [] }; });
    vi.mocked(reaper.liveSnapshotMembers).mockImplementationOnce(async () => { order.push('check'); return [child]; });

    await backgroundTaskService.releaseEngineTree([SESSION_14], { root, descendants: [child] }, TRANSCRIPT_14);

    expect(reaper.killSnapshotSurvivors).toHaveBeenCalledWith({ root, descendants: [] });
    expect(order).toEqual(['kill', 'check']);
    expect(reaper.liveSnapshotMembers).toHaveBeenCalledWith([root, child]);
    expect(listAdoptedOrphanSessions()).toContain(SESSION_14);
  });

  it('adopts nothing when the children did not outlive the engine — no false "adopted"', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.liveSnapshotMembers).mockResolvedValueOnce([]);

    await backgroundTaskService.releaseEngineTree([SESSION_14], { root, descendants: [child] }, TRANSCRIPT_14);

    expect(listAdoptedOrphanSessions()).not.toContain(SESSION_14);
  });

  it('no children: leaves the engine to its own shutdown (no kill)', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    await backgroundTaskService.releaseEngineTree([SESSION_14], { root, descendants: [] }, TRANSCRIPT_14);
    expect(reaper.killSnapshotSurvivors).not.toHaveBeenCalled();
  });

  it('survival off: kills the whole tree as before', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    prefs.backgroundProcessSurvival = false;
    await backgroundTaskService.releaseEngineTree([SESSION_14], { root, descendants: [child] }, TRANSCRIPT_14);
    expect(reaper.killSnapshotSurvivors).toHaveBeenCalledTimes(1);
    expect(reaper.killSnapshotSurvivors).toHaveBeenCalledWith({ root, descendants: [child] });
    expect(reaper.liveSnapshotMembers).not.toHaveBeenCalled();
  });

  it('win32: unchanged — the SDK hard-kills the engine itself, the hand-off kills nothing', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.currentReaperPlatform).mockReturnValue('win32');
    await backgroundTaskService.releaseEngineTree([SESSION_14], { root, descendants: [child] }, TRANSCRIPT_14);
    expect(reaper.killSnapshotSurvivors).not.toHaveBeenCalled();
    expect(listAdoptedOrphanSessions()).toContain(SESSION_14);
  });

  // RU-01.1.1 v2 verify12 new-A: an engine's tree also holds the stdio MCP servers it
  // started from the settings. They are not work to hand over — counting them made
  // every POSIX close a SIGKILL that skipped the engine's exit work and SessionEnd hooks.
  it('only the engine\'s MCP servers, no launch in the transcript: no SIGKILL, nothing adopted', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    await writeTranscript14(false);
    const mcp = { pid: 113, name: 'node', creationDate: 'T1', parentPid: 900 };

    await backgroundTaskService.releaseEngineTree([SESSION_14], { root, descendants: [mcp] }, TRANSCRIPT_14);

    expect(reaper.killSnapshotSurvivors).not.toHaveBeenCalled();
    expect(reaper.readCommandLines).not.toHaveBeenCalled(); // no launch ⇒ no argv read
    expect(listAdoptedOrphanSessions()).not.toContain(SESSION_14);
  });

  it('a launch on record but only MCP servers under the engine: no SIGKILL, nothing adopted', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    const mcp = { pid: 113, name: 'node', creationDate: 'T1', parentPid: 900 };
    vi.mocked(reaper.readCommandLines).mockResolvedValue(new Map([[113, MCP_ARGV]]));

    await backgroundTaskService.releaseEngineTree([SESSION_14], { root, descendants: [mcp] }, TRANSCRIPT_14);

    expect(reaper.killSnapshotSurvivors).not.toHaveBeenCalled();
    expect(listAdoptedOrphanSessions()).not.toContain(SESSION_14);
  });

  it('a task beside MCP servers: SIGKILLs the engine and hands over the task\'s subtree only', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    const mcp = { pid: 113, name: 'node', creationDate: 'T1', parentPid: 900 };
    // The program the task's shell started does not carry the command — its parent does.
    const taskChild = { pid: 112, name: 'node', creationDate: 'T2', parentPid: 111 };
    vi.mocked(reaper.readCommandLines).mockResolvedValue(new Map([[111, TASK_ARGV], [113, MCP_ARGV], [112, '/usr/bin/node worker.js']]));
    vi.mocked(reaper.liveSnapshotMembers).mockImplementationOnce(async (members) => members.filter((m) => m.pid !== 900));

    // BFS order, as the walk produces it.
    await backgroundTaskService.releaseEngineTree([SESSION_14], { root, descendants: [child, mcp, taskChild] }, TRANSCRIPT_14);

    expect(reaper.killSnapshotSurvivors).toHaveBeenCalledWith({ root, descendants: [] });
    expect(reaper.liveSnapshotMembers).toHaveBeenCalledWith([root, child, taskChild]);
    expect(listAdoptedOrphanSessions()).toContain(SESSION_14);
  });

  it('win32: the MCP servers under a closing engine are not adopted as background work', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.currentReaperPlatform).mockReturnValue('win32');
    const mcp = { pid: 113, name: 'cmd.exe', creationDate: 'T1', parentPid: 900 };
    vi.mocked(reaper.readCommandLines).mockResolvedValue(new Map([[113, String.raw`C:\Windows\system32\cmd.exe /d /s /c "npx -y @meshy-ai/meshy-mcp-server"`]]));

    await backgroundTaskService.releaseEngineTree([SESSION_14], { root, descendants: [mcp] }, TRANSCRIPT_14);

    expect(listAdoptedOrphanSessions()).not.toContain(SESSION_14);
  });
});

/**
 * The badge hangs off an endpoint the client POLLS, so its contract is the opposite of
 * `listTasks`: answer from whatever the last scan saw and let the refresh happen beside
 * the request. Waiting only on the COLD cache was the bug — once warm, every TTL expiry
 * put a whole process-table sweep back into the session list's critical path.
 */
describe('backgroundTaskService.countsForSessions (session-list badge)', () => {
  beforeEach(() => {
    engineSessions.clear();
    backgroundTaskService.resetEngineScanCache();
    transcriptPath = ''; // no transcript ⇒ no launches ⇒ the count itself is empty
  });

  it('never waits on the process table — cold OR stale', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listLiveEngineSessions).mockClear();
    engineSessions.set(SESSION, { pid: 900, name: 'claude.exe', creationDate: 'x' });

    let clock = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      // Cold: no snapshot to answer from, so no badges — and the scan is scheduled.
      await expect(backgroundTaskService.countsForSessions('proj', [SESSION])).resolves.toEqual(new Map());
      await vi.waitFor(() => expect(reaper.listLiveEngineSessions).toHaveBeenCalledTimes(1));

      // Stale: age the cache out and make the refresh hang, the way a slow WMIC sweep does.
      clock += 60_000;
      let releaseScan = (): void => {};
      vi.mocked(reaper.listLiveEngineSessions).mockImplementationOnce(
        () => new Promise((resolve) => { releaseScan = () => resolve(engineSessions); }),
      );

      // Must still answer. Before the fix this awaited the hung sweep instead.
      await expect(backgroundTaskService.countsForSessions('proj', [SESSION])).resolves.toEqual(new Map());
      expect(reaper.listLiveEngineSessions).toHaveBeenCalledTimes(2);
      releaseScan();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('never waits on the command-table read either — a live engine whose transcript lists a launch', async () => {
    const reaper = await import('../../utils/engineProcessReaper.js');
    vi.mocked(reaper.listProcessTable).mockClear();
    engineSessions.set(SESSION, { pid: 900, name: 'claude.exe', creationDate: 'x' });

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bgsvc-badge-'));
    try {
      transcriptPath = path.join(dir, 't.jsonl');
      const outputPath = path.join(os.tmpdir(), 'claude', 'proj', SESSION, 'tasks', 'b1qdm1quj.output');
      await fs.writeFile(transcriptPath, [
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date().toISOString(),
          message: {
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu_bg', name: 'Bash', input: { command: 'npm run e2e', description: 'e2e' } }],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: {
            content: [{
              type: 'tool_result',
              tool_use_id: 'tu_bg',
              content: [{ type: 'text', text: `Command running in background with ID: b1qdm1quj. Output is being written to: ${outputPath}. You will be notified when it completes.` }],
            }],
          },
        }),
        JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'started' }] } }),
      ].join('\n') + '\n', 'utf8');

      // The read hangs, the way a ~2s process sweep held the session list.
      let releaseDump = (_rows: ReturnType<typeof table> | null): void => {};
      vi.mocked(reaper.listProcessTable).mockImplementationOnce(
        () => new Promise((resolve) => { releaseDump = resolve as typeof releaseDump; }) as never,
      );

      // Once the engine half is warm the badge answers from the transcript at once —
      // the cold table cannot drop the launch yet — and the dump runs beside it.
      await vi.waitFor(async () => {
        await expect(backgroundTaskService.countsForSessions('proj', [SESSION])).resolves.toEqual(new Map([[SESSION, 1]]));
      });
      expect(reaper.listProcessTable).toHaveBeenCalledTimes(1);

      // When the read lands without the command, a later poll drops the finished launch.
      releaseDump(table(proc('C:\\node.exe server.js')));
      await vi.waitFor(async () => {
        await expect(backgroundTaskService.countsForSessions('proj', [SESSION])).resolves.toEqual(new Map());
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
