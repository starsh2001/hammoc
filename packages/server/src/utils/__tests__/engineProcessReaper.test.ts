import { describe, it, expect } from 'vitest';

import {
  parseWmicList,
  parsePsList,
  snapshotEngineTree,
  killSnapshotSurvivors,
  listLiveEngineSessions,
  readCommandLines,
  listProcessTable,
  parseWmicProcessList,
  engineSessionIdOf,
  findEngineRoot,
  walkEngineTree,
  treeWalkSurvivesRootExit,
  liveSnapshotMembers,
  pidExists,
  isSameProcessAlive,
  readStdoutTargets,
  type CommandRunner,
} from '../engineProcessReaper.js';
import { fakePsOutput } from './fakePsTable.js';

const wmicBlock = (rows: Array<{ pid: number; name: string; created?: string }>): string =>
  rows.map((r) => `\r\nCreationDate=${r.created ?? '20260715120000.000000+540'}\r\nName=${r.name}\r\nProcessId=${r.pid}\r\n`).join('\r\n') + '\r\n';

/** Fake runner: routes by substring match, records every command. */
function fakeRunner(routes: Array<[match: (cmd: string) => boolean, out: string]>) {
  const calls: string[] = [];
  const run: CommandRunner = async (cmd) => {
    calls.push(cmd);
    const hit = routes.find(([m]) => m(cmd));
    return hit ? hit[1] : '';
  };
  return { run, calls };
}

describe('parseWmicList', () => {
  it('parses CRLF key=value blocks into records and ignores junk', () => {
    const out = 'garbage line\r\n\r\nCreationDate=A\r\nName=claude.exe\r\nProcessId=100\r\n\r\n\r\nName=bash.exe\r\nProcessId=200\r\n\r\n';
    const recs = parseWmicList(out);
    expect(recs).toHaveLength(2);
    expect(recs[0]).toMatchObject({ Name: 'claude.exe', ProcessId: '100' });
    expect(recs[1]).toMatchObject({ Name: 'bash.exe', ProcessId: '200' });
  });

  it('returns empty for empty/no-record output', () => {
    expect(parseWmicList('')).toHaveLength(0);
    expect(parseWmicList('No Instance(s) Available.\r\n')).toHaveLength(0);
  });
});

describe('parsePsList', () => {
  it('parses pid/ppid/lstart(5 tokens)/args rows', () => {
    const out = [
      '  500     1 S    Tue Jul 15 22:00:00 2026 /repo/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude --resume sess-1234-abcd',
      '  600   500 S    Tue Jul 15 22:00:05 2026 /bin/bash -c sleep 4747',
      'not a process line',
      '',
    ].join('\n');
    const rows = parsePsList(out);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ pid: 500, ppid: 1 });
    expect(rows[0].identity).toMatchObject({ name: 'claude', creationDate: 'Tue Jul 15 22:00:00 2026' });
    expect(rows[0].args).toContain('--resume sess-1234-abcd');
    expect(rows[1].identity.name).toBe('bash');
  });

  // RU-13.1 v2 #46: an exited process its parent has not reaped yet (a zombie) is listed
  // with its pid and start time intact — it must read as gone, not as running.
  it('drops zombie rows (Linux `[node] <defunct>`, macOS `<defunct>`; Z, Z+, Zs) and keeps running ones', () => {
    const out = [
      '   10     8 Z    Mon Nov 23 18:54:17 2026 [node] <defunct>',
      '   11     8 Z+   Mon Nov 23 18:54:18 2026 <defunct>',
      '   12     8 Zs   Mon Nov 23 18:54:19 2026 [node] <defunct>',
      '   13     1 Ssl  Mon Nov 23 18:54:20 2026 /usr/bin/node dist/index.js',
      '   14    13 R+   Mon Nov 23 18:54:21 2026 /bin/bash -c sleep 4747',
    ].join('\n');
    const rows = parsePsList(out);
    expect(rows.map((r) => r.pid)).toEqual([13, 14]);
    expect(rows[0]).toMatchObject({ ppid: 1, args: '/usr/bin/node dist/index.js' });
    expect(rows[0].identity).toEqual({ pid: 13, name: 'node', creationDate: 'Mon Nov 23 18:54:20 2026' });
  });
});

/** A WMIC root-query record: argv first (alphabetical property order), then identity. */
const engineRecord = (pid: number, argv: string, created = '20260715120000.000000+540'): string =>
  `\r\nCommandLine=${argv}\r\nCreationDate=${created}\r\nName=claude.exe\r\nProcessId=${pid}\r\n\r\n`;

describe('parseWmicProcessList', () => {
  it('keeps a multi-line command line whole and on its own pid', () => {
    // A blank line inside 222's argv used to split its record (pid and argv in
    // different records), and any line of it containing "=" became a stray key.
    const out =
      '\r\n\r\nCommandLine=node server.js\r\nCreationDate=T1\r\nName=node.exe\r\nParentProcessId=1\r\nProcessId=111\r\n'
      + '\r\n\r\nCommandLine=pwsh -c "first line\r\n\r\nX=1; npm test"\r\nCreationDate=T2\r\nName=pwsh.exe\r\nParentProcessId=111\r\nProcessId=222\r\n\r\n';
    const records = parseWmicProcessList(out);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({ ProcessId: '222', ParentProcessId: '111', CreationDate: 'T2' });
    expect(records[1].CommandLine).toBe('pwsh -c "first line\n\nX=1; npm test"');
    expect(records[1]).not.toHaveProperty('X');
  });
});

describe('engineSessionIdOf', () => {
  it('reads the session an engine RUNS AS from its session flag', () => {
    expect(engineSessionIdOf('claude.exe --output-format stream-json --resume=sess-aaaa-1111 --model=x')).toBe('sess-aaaa-1111');
    expect(engineSessionIdOf('claude --session-id sess-bbbb-2222')).toBe('sess-bbbb-2222');
  });

  it('names a fork by its own id, never by the session it was forked from', () => {
    expect(engineSessionIdOf('claude.exe --resume=sess-src-0000 --fork-session --session-id=sess-new-1111')).toBe('sess-new-1111');
    // A fork with no id of its own cannot be identified — it is not the source's engine.
    expect(engineSessionIdOf('claude.exe --resume=sess-src-0000 --fork-session')).toBeNull();
  });

  it('is null for a process that merely names a session (RU-01.1.1 v2 #9)', () => {
    expect(engineSessionIdOf('tail -f /home/me/.claude/projects/p/sess-aaaa-1111.jsonl')).toBeNull();
  });
});

describe('snapshotEngineTree (win32)', () => {
  it('finds the engine by session token and walks its descendant tree', async () => {
    const { run, calls } = fakeRunner([
      [(c) => c.includes("commandline like '%sess-1234-abcd%'"), engineRecord(500, 'claude.exe --resume=sess-1234-abcd')],
      [(c) => c.includes('parentprocessid=500'), wmicBlock([{ pid: 600, name: 'bash.exe' }])],
      [(c) => c.includes('parentprocessid=600'), wmicBlock([{ pid: 700, name: 'sleep.exe' }])],
    ]);

    const snap = await snapshotEngineTree(['sess-1234-abcd'], run, 'win32');

    expect(snap.root?.pid).toBe(500);
    expect(snap.descendants.map((d) => d.pid)).toEqual([600, 700]);
    // Only claude.exe-named processes are searched for the token (the WMIC
    // query's own commandline also contains the token — must not match).
    expect(calls[0]).toContain("name='claude.exe'");
  });

  it('takes the engine RUNNING the session, not a fork that carries it as its source (RU-01.1.1 v2 #2)', async () => {
    // Both argv contain the token; WMIC lists the fork first. Before, the first match
    // won — the fork's tree was adopted (or killed) as this session's.
    const { run } = fakeRunner([
      [
        (c) => c.includes("commandline like '%sess-1234-abcd%'"),
        engineRecord(510, 'claude.exe --resume=sess-1234-abcd --fork-session --session-id=sess-9999-fork')
        + engineRecord(500, 'claude.exe --resume=sess-1234-abcd'),
      ],
      [(c) => c.includes('parentprocessid=500'), wmicBlock([{ pid: 600, name: 'bash.exe' }])],
    ]);
    const snap = await snapshotEngineTree(['sess-1234-abcd'], run, 'win32');
    expect(snap.root?.pid).toBe(500);
    expect(snap.descendants.map((d) => d.pid)).toEqual([600]);
  });

  it('takes the newest engine when a closed one of the same session is still shutting down (RU-01.1.1 v2 new-A)', async () => {
    // E1 (closed, still alive for its shutdown grace) and E2 (just started) both run
    // `--resume=<same id>`; WMIC lists E1 first. Before, the first match won and E2's
    // early lookup kept the dying E1 as its root for its whole life.
    const { run } = fakeRunner([
      [
        (c) => c.includes("commandline like '%sess-1234-abcd%'"),
        engineRecord(500, 'claude.exe --resume=sess-1234-abcd', '20260715120000.000000+540')
        + engineRecord(520, 'claude.exe --resume=sess-1234-abcd', '20260715120004.500000+540'),
      ],
      [(c) => c.includes('parentprocessid=520'), wmicBlock([{ pid: 620, name: 'bash.exe' }])],
    ]);
    expect((await findEngineRoot(['sess-1234-abcd'], run, 'win32'))?.pid).toBe(520);
    const snap = await snapshotEngineTree(['sess-1234-abcd'], run, 'win32');
    expect(snap.root?.pid).toBe(520);
    expect(snap.descendants.map((d) => d.pid)).toEqual([620]);
  });

  it('returns an empty snapshot when no engine matches any token', async () => {
    const { run } = fakeRunner([]);
    const snap = await snapshotEngineTree(['sess-zzzz-none'], run, 'win32');
    expect(snap.root).toBeNull();
    expect(snap.descendants).toHaveLength(0);
  });

  it('rejects tokens that are not plain ids (no injection into the query)', async () => {
    const { run, calls } = fakeRunner([]);
    await snapshotEngineTree(["bad token' or 1=1", 'x'], run, 'win32');
    expect(calls).toHaveLength(0); // neither malformed token was queried
  });
});

// RU-01.1.1 v2 #14: the teardown hand-off adopts only what outlived the engine's end.
describe('liveSnapshotMembers', () => {
  it('posix: keeps the members whose pid, name and start time still match, in one listing', async () => {
    const ps = [
      '  600     1 S    Tue Jul 15 22:00:05 2026 /bin/bash -c sleep 4747', // re-parented, still the same process
      '  700     1 S    Tue Jul 15 23:59:59 2026 sleep 1', // pid reused by another process
    ].join('\n');
    const { run, calls } = fakeRunner([[(c) => c.startsWith('ps -eo'), ps]]);
    const bash = { pid: 600, name: 'bash', creationDate: 'Tue Jul 15 22:00:05 2026', parentPid: 500 };
    const sleep = { pid: 700, name: 'sleep', creationDate: 'Tue Jul 15 22:00:05 2026', parentPid: 600 };
    const gone = { pid: 800, name: 'tail', creationDate: 'Tue Jul 15 22:00:06 2026', parentPid: 600 };

    expect(await liveSnapshotMembers([bash, sleep, gone], run, 'posix')).toEqual([bash]);
    expect(calls).toHaveLength(1);
  });

  it('asks nothing for no members', async () => {
    const { run, calls } = fakeRunner([]);
    expect(await liveSnapshotMembers([], run, 'posix')).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe('snapshotEngineTree (posix)', () => {
  const psFixture = [
    '  500     1 S    Tue Jul 15 22:00:00 2026 /repo/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude --resume sess-1234-abcd --output-format stream-json',
    '  600   500 S    Tue Jul 15 22:00:05 2026 /bin/bash -c sleep 4747',
    '  700   600 S    Tue Jul 15 22:00:05 2026 sleep 4747',
    // Quotes the token but is NOT the engine (no "claude" in args) — must not match.
    '  800     1 S    Tue Jul 15 21:00:00 2026 tail -f /tmp/sess-1234-abcd.log',
    '  900     1 S    Tue Jul 15 20:00:00 2026 /usr/bin/node dist/index.js',
  ].join('\n');

  it('finds the engine via one ps listing and walks the ppid tree', async () => {
    const { run, calls } = fakeRunner([[(c) => c.startsWith('ps -eo'), psFixture]]);

    const snap = await snapshotEngineTree(['sess-1234-abcd'], run, 'posix');

    expect(snap.root?.pid).toBe(500);
    expect(snap.root?.name).toBe('claude');
    expect(snap.descendants.map((d) => d.pid)).toEqual([600, 700]);
    expect(calls).toHaveLength(1); // single listing, in-memory walk
  });

  it('does not take a process that opens the session transcript for the engine (RU-01.1.1 v2 #9)', async () => {
    // The transcript path contains both ".claude" and the session id, so "argv has
    // claude + the token" took this tail — listed first by pid — for the engine.
    const withTail = [
      '  450     1 S    Tue Jul 15 21:59:00 2026 tail -f /home/me/.claude/projects/p/sess-1234-abcd.jsonl',
      psFixture,
    ].join('\n');
    const { run } = fakeRunner([[(c) => c.startsWith('ps -eo'), withTail]]);
    const snap = await snapshotEngineTree(['sess-1234-abcd'], run, 'posix');
    expect(snap.root?.pid).toBe(500);
    expect(snap.descendants.map((d) => d.pid)).toEqual([600, 700]);
  });

  it('takes the newest engine when a closed one of the same session is still shutting down (RU-01.1.1 v2 new-A)', async () => {
    const withSuccessor = [
      psFixture,
      '  950     1 S    Tue Jul 15 22:01:03 2026 /repo/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude --resume sess-1234-abcd --output-format stream-json',
      '  960   950 S    Tue Jul 15 22:01:10 2026 /bin/bash -c npm run dev',
    ].join('\n');
    const { run } = fakeRunner([[(c) => c.startsWith('ps -eo'), withSuccessor]]);
    expect((await findEngineRoot(['sess-1234-abcd'], run, 'posix'))?.pid).toBe(950);
    const snap = await snapshotEngineTree(['sess-1234-abcd'], run, 'posix');
    expect(snap.root?.pid).toBe(950);
    expect(snap.descendants.map((d) => d.pid)).toEqual([960]);
  });

  it('does not mistake a token-quoting non-engine process for the root', async () => {
    const noEngine = psFixture.split('\n').filter((l) => !l.includes('claude-agent-sdk')).join('\n');
    const { run } = fakeRunner([[(c) => c.startsWith('ps -eo'), noEngine]]);
    const snap = await snapshotEngineTree(['sess-1234-abcd'], run, 'posix');
    expect(snap.root).toBeNull(); // tail -f quotes the token but lacks "claude"
  });
});

describe('findEngineRoot by the caller\'s spawn time (RU-01.1.1 v2 verify2 new-C)', () => {
  // WMIC CreationDate is local time + UTC offset minutes; 12:00:00.000 at +540.
  const winAt = (sec: number) => Date.UTC(2026, 6, 15, 12, 0, 0) - 540 * 60_000 + sec * 1000;
  const twoEnginesWin32 = () => fakeRunner([[
    (c) => c.includes("commandline like '%sess-1234-abcd%'"),
    engineRecord(500, 'claude.exe --resume=sess-1234-abcd', '20260715120000.050000+540')
    + engineRecord(520, 'claude.exe --resume=sess-1234-abcd', '20260715120001.500000+540'),
  ]]).run;

  it('win32: an engine closed before it spoke finds ITSELF, not the successor started meanwhile', async () => {
    // E1 (spawned 12:00:00.000) is hard-stopped before its first message, so its
    // close looks it up; the re-sent prompt's E2 is already running. Before, the
    // newest won — E1's close adopted or (survival off) killed E2's tree.
    expect((await findEngineRoot(['sess-1234-abcd'], twoEnginesWin32(), 'win32', winAt(0)))?.pid).toBe(500);
  });

  it('win32: the successor still finds itself, not the predecessor shutting down (new-A kept)', async () => {
    expect((await findEngineRoot(['sess-1234-abcd'], twoEnginesWin32(), 'win32', winAt(1.45)))?.pid).toBe(520);
  });

  const twoEnginesPosix = () => fakeRunner([[(c) => c.startsWith('ps -eo'), [
    '  500     1 S    Tue Jul 15 22:00:00 2026 /repo/claude-agent-sdk-linux-x64/claude --resume sess-1234-abcd',
    '  950     1 S    Tue Jul 15 22:00:02 2026 /repo/claude-agent-sdk-linux-x64/claude --resume sess-1234-abcd',
  ].join('\n')]]).run;
  const posixAt = (clock: string, ms: number) => Date.parse(`Tue Jul 15 ${clock} 2026`) + ms;

  it('posix: an engine closed before it spoke finds ITSELF, not the successor started meanwhile', async () => {
    expect((await findEngineRoot(['sess-1234-abcd'], twoEnginesPosix(), 'posix', posixAt('22:00:00', 300)))?.pid).toBe(500);
  });

  it('posix: the successor still finds itself, not the predecessor shutting down (new-A kept)', async () => {
    expect((await findEngineRoot(['sess-1234-abcd'], twoEnginesPosix(), 'posix', posixAt('22:00:02', 200)))?.pid).toBe(950);
  });
});

describe('findEngineRoot + walkEngineTree (teardown capture, RU-01.1.1 v2 #3)', () => {
  it('walks a win32 tree from a known root without looking the engine up again', async () => {
    const { run, calls } = fakeRunner([
      [(c) => c.includes('parentprocessid=500'), wmicBlock([{ pid: 600, name: 'bash.exe' }])],
    ]);
    const snap = await walkEngineTree({ pid: 500, name: 'claude.exe', creationDate: 'T0' }, run, 'win32');
    expect(snap.descendants.map((d) => d.pid)).toEqual([600]);
    expect(calls.some((c) => c.includes('commandline like'))).toBe(false);
  });

  it('finds the root alone (one query) and says only win32 can walk after the root exits', async () => {
    const { run, calls } = fakeRunner([
      [(c) => c.includes("commandline like '%sess-1234-abcd%'"), engineRecord(500, 'claude.exe --session-id=sess-1234-abcd')],
    ]);
    expect((await findEngineRoot(['sess-1234-abcd'], run, 'win32'))?.pid).toBe(500);
    expect(calls).toHaveLength(1);
    // win32 keeps a dead parent's pid on its children; POSIX re-parents them.
    expect(treeWalkSurvivesRootExit('win32')).toBe(true);
    expect(treeWalkSurvivesRootExit('posix')).toBe(false);
  });
});

describe('killSnapshotSurvivors (win32)', () => {
  const snap = {
    root: { pid: 500, name: 'claude.exe', creationDate: 'T1' },
    descendants: [
      { pid: 600, name: 'bash.exe', creationDate: 'T2' },
      { pid: 700, name: 'sleep.exe', creationDate: 'T3' },
    ],
  };

  it('kills only identity-verified survivors; skips gone and recycled pids', async () => {
    const { run, calls } = fakeRunner([
      // root already exited (voluntary shutdown) — no record
      [(c) => c.includes('processid=500'), ''],
      // 600 survived with the SAME identity → kill
      [(c) => c.includes('processid=600'), wmicBlock([{ pid: 600, name: 'bash.exe', created: 'T2' }])],
      // 700's pid was recycled by an unrelated process → must NOT kill
      [(c) => c.includes('processid=700'), wmicBlock([{ pid: 700, name: 'node.exe', created: 'T9' }])],
    ]);

    const result = await killSnapshotSurvivors(snap, run, 'win32');

    expect(result.killed).toEqual([600]);
    expect(result.skipped).toEqual(expect.arrayContaining([500, 700]));
    const kills = calls.filter((c) => c.includes('taskkill'));
    expect(kills).toHaveLength(1);
    expect(kills[0]).toContain('/PID 600');
  });

  it('does not report a process the OS refused to kill as killed (RU-01.1.1 v2 #8)', async () => {
    // An elevated child: the identity re-check passes, taskkill is refused, and the
    // process is still there afterwards. Reporting it killed made the caller drop it
    // from the adopted tree — losing the only stop handle on a live process.
    const run: CommandRunner = async (cmd) => {
      if (cmd.includes('taskkill')) throw new Error('Access is denied.');
      if (cmd.includes('processid=600')) return wmicBlock([{ pid: 600, name: 'bash.exe', created: 'T2' }]);
      return '';
    };
    const result = await killSnapshotSurvivors(
      { root: null, descendants: [{ pid: 600, name: 'bash.exe', creationDate: 'T2' }] },
      run,
      'win32',
    );
    expect(result.killed).toEqual([]);
    expect(result.skipped).toEqual([600]);
  });

  it('counts a failed kill as killed when the process is gone anyway (it exited first)', async () => {
    let killed = false;
    const run: CommandRunner = async (cmd) => {
      if (cmd.includes('taskkill')) { killed = true; throw new Error('not found'); }
      if (cmd.includes('processid=600') && !killed) return wmicBlock([{ pid: 600, name: 'bash.exe', created: 'T2' }]);
      return '';
    };
    const result = await killSnapshotSurvivors(
      { root: null, descendants: [{ pid: 600, name: 'bash.exe', creationDate: 'T2' }] },
      run,
      'win32',
    );
    expect(result.killed).toEqual([600]);
  });

  it('never touches the server process itself', async () => {
    const { run, calls } = fakeRunner([
      [(c) => c.includes(`processid=${process.pid}`), wmicBlock([{ pid: process.pid, name: 'node.exe', created: 'TS' }])],
    ]);
    const result = await killSnapshotSurvivors(
      { root: { pid: process.pid, name: 'node.exe', creationDate: 'TS' }, descendants: [] },
      run,
      'win32',
    );
    expect(result.killed).toHaveLength(0);
    expect(result.skipped).toEqual([process.pid]);
    expect(calls.filter((c) => c.includes('taskkill'))).toHaveLength(0);
  });
});

describe('killSnapshotSurvivors (posix)', () => {
  it('re-verifies identity from one fresh listing and kills via kill -9', async () => {
    const snap = {
      root: { pid: 500, name: 'claude', creationDate: 'Tue Jul 15 22:00:00 2026' },
      descendants: [
        { pid: 600, name: 'bash', creationDate: 'Tue Jul 15 22:00:05 2026' },
        { pid: 700, name: 'sleep', creationDate: 'Tue Jul 15 22:00:05 2026' },
      ],
    };
    // Fresh listing: root gone; 600 same identity; 700 recycled (new lstart).
    const fresh = [
      '  600   500 S    Tue Jul 15 22:00:05 2026 /bin/bash -c sleep 4747',
      '  700     1 S    Tue Jul 15 23:59:59 2026 sleep 4747',
    ].join('\n');
    const { run, calls } = fakeRunner([[(c) => c.startsWith('ps -eo'), fresh]]);

    const result = await killSnapshotSurvivors(snap, run, 'posix');

    expect(result.killed).toEqual([600]);
    expect(result.skipped).toEqual(expect.arrayContaining([500, 700]));
    const kills = calls.filter((c) => c.startsWith('kill '));
    expect(kills).toEqual(['kill -9 600']);
  });
});

// ISSUE-134: the process table read the other way round — "which sessions still have an
// engine" and "what is this pid actually running". Both feed the post-turn task view;
// neither may ever answer "kill it" on a guess, so the tests pin the failure directions.
describe('listLiveEngineSessions (ISSUE-134)', () => {
  it('maps every session id in an engine argv to that engine (posix)', async () => {
    const { run } = fakeRunner([
      [
        (c) => c.startsWith('ps '),
        [
          '  500     1 S    Tue Jul 15 22:00:00 2026 /sdk/claude --resume 123e4567-e89b-42d3-a456-426614174000',
          '  600   500 S    Tue Jul 15 22:00:05 2026 /bin/bash -c sleep 4747',
          '  700     1 S    Tue Jul 15 22:00:06 2026 /usr/bin/tail -f 99999999-e89b-42d3-a456-426614174999.jsonl',
        ].join('\n'),
      ],
    ]);
    const sessions = await listLiveEngineSessions(run, 'posix');
    expect(sessions.get('123e4567-e89b-42d3-a456-426614174000')?.pid).toBe(500);
    // A `tail` over a session file quotes a session id but is not an engine — the same
    // `claude`-in-argv filter the reaper's root search uses keeps it out.
    expect(sessions.has('99999999-e89b-42d3-a456-426614174999')).toBe(false);
  });

  it('maps a fork to its own id only — the source session is not alive because of it', async () => {
    const { run } = fakeRunner([
      [
        (c) => c.includes("name='claude.exe'"),
        engineRecord(910, 'claude.exe --resume=123e4567-e89b-42d3-a456-426614174000 --fork-session --session-id=99999999-e89b-42d3-a456-426614174999'),
      ],
    ]);
    const sessions = await listLiveEngineSessions(run, 'win32');
    expect(sessions.get('99999999-e89b-42d3-a456-426614174999')?.pid).toBe(910);
    expect(sessions.has('123e4567-e89b-42d3-a456-426614174000')).toBe(false);
  });

  it('does not count a process reading a session transcript as its engine (posix, RU-01.1.1 v2 #9)', async () => {
    const { run } = fakeRunner([
      [
        (c) => c.startsWith('ps '),
        '  700     1 S    Tue Jul 15 22:00:06 2026 tail -f /home/me/.claude/projects/p/99999999-e89b-42d3-a456-426614174999.jsonl',
      ],
    ]);
    expect((await listLiveEngineSessions(run, 'posix')).size).toBe(0);
  });

  it('reads every engine argv in ONE query (win32)', async () => {
    const { run, calls } = fakeRunner([
      [
        (c) => c.includes("name='claude.exe'"),
        '\r\n\r\nCommandLine=claude.exe --resume 123e4567-e89b-42d3-a456-426614174000\r\n'
        + 'CreationDate=20260715120000.000000+540\r\nName=claude.exe\r\nProcessId=900\r\n\r\n',
      ],
    ]);
    const sessions = await listLiveEngineSessions(run, 'win32');
    expect(sessions.get('123e4567-e89b-42d3-a456-426614174000')?.pid).toBe(900);
    // WMI serialises WMIC calls, so a per-pid sweep costs a full round trip per live
    // engine — inside the session list's request path. One query answers for the table.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('commandline');
  });

  it('never misattributes an argv that contains a blank line (win32)', async () => {
    // `/format:list` emits properties alphabetically, so CommandLine opens every
    // record; a blank line inside pid 901's command line stays inside that record.
    // 901 is not an engine of 22222222 either way: the id is only quoted text, not
    // the argv's session flag.
    const { run } = fakeRunner([
      [
        (c) => c.includes("name='claude.exe'"),
        '\r\n\r\nCommandLine=claude.exe --resume 11111111-e89b-42d3-a456-426614174000\r\n'
        + 'CreationDate=20260715120000.000000+540\r\nName=claude.exe\r\nProcessId=900\r\n'
        + '\r\n\r\nCommandLine=powershell -c "line one\r\n'
        + '\r\nline two 22222222-e89b-42d3-a456-426614174000"\r\n'
        + 'CreationDate=20260715120001.000000+540\r\nName=claude.exe\r\nProcessId=901\r\n\r\n',
      ],
    ]);
    const sessions = await listLiveEngineSessions(run, 'win32');
    expect(sessions.get('11111111-e89b-42d3-a456-426614174000')?.pid).toBe(900);
    expect(sessions.has('22222222-e89b-42d3-a456-426614174000')).toBe(false);
  });

  // RU-01.1.1 v2 #19: "cannot tell" must stay distinct from "no engines" — the
  // per-session view reads an absent engine as the death of its in-engine work.
  it('answers null ("cannot tell") rather than throwing or "no engines" when the process table is unreadable', async () => {
    const run: CommandRunner = async () => {
      throw new Error('wmic missing');
    };
    await expect(listLiveEngineSessions(run, 'win32')).resolves.toBeNull();
    await expect(listLiveEngineSessions(run, 'posix')).resolves.toBeNull();
  });

  it('a readable answer with no engine is a real "none" — an empty map, not null', async () => {
    const { run: win } = fakeRunner([[(c) => c.includes("name='claude.exe'"), '\r\r\n\r\r\n']]);
    await expect(listLiveEngineSessions(win, 'win32')).resolves.toEqual(new Map());
    const { run: posix } = fakeRunner([[(c) => c.startsWith('ps '), '    1     0 S    Tue Jul 15 22:00:00 2026 /sbin/docker-init -- node server.js']]);
    await expect(listLiveEngineSessions(posix, 'posix')).resolves.toEqual(new Map());
  });
});

describe('readCommandLines (ISSUE-134)', () => {
  it('takes one ps listing for all pids on posix', async () => {
    const { run, calls } = fakeRunner([
      [
        (c) => c.startsWith('ps '),
        [
          '  600   500 S    Tue Jul 15 22:00:05 2026 /bin/bash -c sleep 4747',
          '  601   500 S    Tue Jul 15 22:00:06 2026 /bin/bash -c npm test',
        ].join('\n'),
      ],
    ]);
    const lines = await readCommandLines([600, 601], run, 'posix');
    expect(lines.get(600)).toContain('sleep 4747');
    expect(lines.get(601)).toContain('npm test');
    expect(calls).toHaveLength(1);
  });

  it('decodes the XML entities WMIC escapes into its values', async () => {
    // WMIC writes `&&` as `&amp;&amp;` and `>` as `&gt;`. Left encoded, a command like
    // `a && b` could never be recognised in the argv it was launched from.
    const { run } = fakeRunner([
      [
        (c) => c.includes('processid=42'),
        '\r\n\r\nCommandLine=bash -c "npm run build &amp;&amp; echo ok &gt; log.txt"\r\n\r\n',
      ],
    ]);
    const lines = await readCommandLines([42], run, 'win32');
    expect(lines.get(42)).toBe('bash -c "npm run build && echo ok > log.txt"');
  });
});

describe('listProcessTable', () => {
  it('returns identity, parent link and argv for every row in ONE query (win32)', async () => {
    const { run, calls } = fakeRunner([
      [
        (c) => c.includes('parentprocessid'),
        '\r\nCommandLine=bash.exe -c "eval \'sleep 600\'"\r\nCreationDate=T1\r\nName=bash.exe\r\nParentProcessId=900\r\nProcessId=111\r\n'
        + '\r\nCommandLine=node -e "x &amp;&amp; y"\r\nCreationDate=T2\r\nName=node.exe\r\nParentProcessId=111\r\nProcessId=222\r\n',
      ],
    ]);
    const rows = await listProcessTable(run, 'win32');
    expect(calls).toHaveLength(1);
    expect(rows).toEqual([
      { identity: { pid: 111, name: 'bash.exe', creationDate: 'T1' }, parentPid: 900, args: 'bash.exe -c "eval \'sleep 600\'"' },
      { identity: { pid: 222, name: 'node.exe', creationDate: 'T2' }, parentPid: 111, args: 'node -e "x && y"' },
    ]);
  });

  it('keeps a multi-line argv whole and on its own pid (win32)', async () => {
    const { run } = fakeRunner([
      [
        (c) => c.includes('parentprocessid'),
        '\r\nCommandLine=pwsh -c "npm run build\r\n\r\nnpm test"\r\nCreationDate=T1\r\nName=pwsh.exe\r\nParentProcessId=900\r\nProcessId=111\r\n',
      ],
    ]);
    const rows = await listProcessTable(run, 'win32');
    expect(rows).toEqual([
      { identity: { pid: 111, name: 'pwsh.exe', creationDate: 'T1' }, parentPid: 900, args: 'pwsh -c "npm run build\n\nnpm test"' },
    ]);
  });

  it('reads the same shape from one ps listing (posix)', async () => {
    const { run } = fakeRunner([
      [(c) => c.startsWith('ps '), '  600   500 S    Tue Jul 15 22:00:05 2026 /bin/bash -c sleep 4747'],
    ]);
    const rows = await listProcessTable(run, 'posix');
    expect(rows).toEqual([
      { identity: { pid: 600, name: 'bash', creationDate: 'Tue Jul 15 22:00:05 2026' }, parentPid: 500, args: '/bin/bash -c sleep 4747' },
    ]);
  });

  it('leaves zombies out of the posix table (RU-13.1 v2 #46)', async () => {
    const procs = [
      { pid: 1, ppid: 0, stat: 'Ss', lstart: 'Mon Nov 23 18:54:00 2026', args: 'sleep infinity' },
      { pid: 10, ppid: 8, stat: 'Z', lstart: 'Mon Nov 23 18:54:17 2026', args: '[node] <defunct>' },
    ];
    const run: CommandRunner = async (cmd) => fakePsOutput(cmd, procs) ?? '';
    const rows = await listProcessTable(run, 'posix');
    expect(rows?.map((r) => r.identity.pid)).toEqual([1]);
  });

  it('returns null — never an empty table — when the table cannot be read', async () => {
    const throwing: CommandRunner = async () => {
      throw new Error('wmic missing');
    };
    await expect(listProcessTable(throwing, 'win32')).resolves.toBeNull();
    const empty: CommandRunner = async () => '';
    await expect(listProcessTable(empty, 'posix')).resolves.toBeNull();
  });
});

// RU-01.1.1 v2 #20: the resident engine's liveness — the pid probe and the identity re-check.
describe('pidExists / isSameProcessAlive (RU-01.1.1 v2 #20)', () => {
  it('pidExists: true for a running process, false for a pid nothing holds', () => {
    expect(pidExists(process.pid)).toBe(true);
    expect(pidExists(2 ** 22 + 12345)).toBe(false);
  });

  const engine = { pid: 500, name: 'claude', creationDate: 'Tue Jul 15 22:00:00 2026' };
  const psRow = (lstart: string) => `  500     1 S    ${lstart} /sdk/claude --resume 123e4567-e89b-42d3-a456-426614174000`;

  it('posix: same pid + start time → true; same pid, another start time (reuse) → false; pid absent → false', async () => {
    const same = fakeRunner([[(c) => c.startsWith('ps '), psRow('Tue Jul 15 22:00:00 2026')]]);
    expect(await isSameProcessAlive(engine, same.run, 'posix')).toBe(true);
    const reused = fakeRunner([[(c) => c.startsWith('ps '), psRow('Wed Jul 16 09:00:00 2026')]]);
    expect(await isSameProcessAlive(engine, reused.run, 'posix')).toBe(false);
    const absent = fakeRunner([[(c) => c.startsWith('ps '), '    1     0 S    Tue Jul 15 21:00:00 2026 /sbin/docker-init']]);
    expect(await isSameProcessAlive(engine, absent.run, 'posix')).toBe(false);
  });

  it('an unreadable table answers null — cannot tell, never dead', async () => {
    const failing: CommandRunner = async () => { throw new Error('ps missing'); };
    expect(await isSameProcessAlive(engine, failing, 'posix')).toBeNull();
    expect(await isSameProcessAlive({ ...engine, name: 'claude.exe' }, failing, 'win32')).toBeNull();
  });

  it('win32: re-reads the one pid and compares name + creation date', async () => {
    const target = { pid: 900, name: 'claude.exe', creationDate: '20260715120000.000000+540' };
    const same = fakeRunner([[(c) => c.includes('processid=900'), wmicBlock([{ pid: 900, name: 'claude.exe' }])]]);
    expect(await isSameProcessAlive(target, same.run, 'win32')).toBe(true);
    const reused = fakeRunner([[(c) => c.includes('processid=900'), wmicBlock([{ pid: 900, name: 'notepad.exe' }])]]);
    expect(await isSameProcessAlive(target, reused.run, 'win32')).toBe(false);
    const gone = fakeRunner([[(c) => c.includes('processid=900'), '\r\r\n']]);
    expect(await isSameProcessAlive(target, gone.run, 'win32')).toBe(false);
  });
});

// G-3 r10-12 (RU-01.1.1 v2 #29): a background Bash shell's stdout/stderr are its task's
// output file — the one per-task marker a same-command pair of shells carries.
describe('readStdoutTargets', () => {
  const outA = '/tmp/claude-0/proj/sess/tasks/bga111.output';

  it('linux: reads /proc/<pid>/fd/1 and fd/2, skipping what cannot be read', async () => {
    const links: Record<string, string> = {
      '/proc/601/fd/1': outA,
      '/proc/601/fd/2': outA,
      '/proc/602/fd/1': 'pipe:[1234]',
    };
    const asked: string[] = [];
    const readLink = async (p: string) => {
      asked.push(p);
      if (p in links) return links[p];
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    const noRun = async () => { throw new Error('no process should be spawned on linux'); };

    const result = await readStdoutTargets([601, 602, 603], 'linux', noRun, readLink);

    expect(result.get(601)).toEqual([outA]);
    expect(result.get(602)).toEqual(['pipe:[1234]']);
    expect(result.has(603)).toBe(false); // unreadable = no evidence, not "points nowhere"
    expect(asked).toContain('/proc/603/fd/2');
  });

  it('darwin: one lsof call for every pid, parsed per pid', async () => {
    const calls: Array<[string, string[]]> = [];
    const run = async (file: string, args: string[]) => {
      calls.push([file, args]);
      return `p601\nf1\nn/private${outA}\nf2\nn/private${outA}\np602\nf1\nn/dev/ttys001\n`;
    };

    const result = await readStdoutTargets([601, 602], 'darwin', run);

    expect(calls).toEqual([['lsof', ['-a', '-d', '1,2', '-p', '601,602', '-Fpn']]]);
    expect(result.get(601)).toEqual([`/private${outA}`]);
    expect(result.get(602)).toEqual(['/dev/ttys001']);
  });

  it('win32: one Git Bash pass over MSYS /proc, answered by Windows pid and filtered to the asked pids', async () => {
    const calls: string[] = [];
    const run = async (file: string, args: string[]) => {
      calls.push(file);
      expect(args[0]).toBe('-c');
      // MSYS pid → winpid lines, then one `ls -l` of the fd links (named by MSYS pid).
      return [
        'W 3412 1142688',
        'W 3413 777',
        'lrwxrwxrwx 1 me None 0 Dec  9 12:00 /proc/3412/fd/1 -> /tmp/claude/proj/sess/tasks/bga111.output',
        'lrwxrwxrwx 1 me None 0 Dec  9 12:00 /proc/3412/fd/2 -> /tmp/claude/proj/sess/tasks/bga111.output',
        'lrwxrwxrwx 1 me None 0 Dec  9 12:00 /proc/3413/fd/1 -> /dev/cons0',
        'lrwxrwxrwx 1 me None 0 Dec  9 12:00 /proc/3999/fd/1 -> /dev/null', // no winpid line — skipped
      ].join('\r\n');
    };

    const result = await readStdoutTargets([1142688, 1142236], 'win32', run);

    expect(calls).toHaveLength(1);
    expect(result.get(1142688)).toEqual(['/tmp/claude/proj/sess/tasks/bga111.output']);
    expect(result.has(777)).toBe(false); // not asked
    expect(result.has(1142236)).toBe(false); // the bin\bash.exe launcher is no MSYS process
  });

  it('win32: no Git Bash anywhere → empty answer (no evidence), never a throw', async () => {
    const run = async () => { throw new Error('ENOENT'); };
    expect((await readStdoutTargets([1], 'win32', run)).size).toBe(0);
  });

  it('asks nothing for an empty pid list', async () => {
    const run = async () => { throw new Error('should not run'); };
    expect((await readStdoutTargets([], 'darwin', run)).size).toBe(0);
  });
});
