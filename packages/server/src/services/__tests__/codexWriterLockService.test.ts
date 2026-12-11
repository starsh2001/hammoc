/**
 * RU-08 v2 #19 — Codex writer lock holder lookup and quit-and-resend.
 * Pure parts (per-OS output parsing, holder classification) and the retry
 * flow with a fake lookup/kill; on Windows also the real Restart Manager
 * lookup against a helper process that holds an OS lock on a temp file.
 */

import { describe, it, expect, vi } from 'vitest';
import { spawn } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import {
  CodexWriterLockService,
  classifyLockHolder,
  codexWriterLockPath,
  parseLsofPids,
  parseProcLocks,
  parseProcStatPpid,
  parsePsLine,
  parseWindowsProbeOutput,
  platformLockHolderProbe,
  type LockProcessInfo,
} from '../codexWriterLockService.js';

const proc = (pid: number, ppid: number | null, p: string, commandLine = ''): LockProcessInfo => ({ pid, ppid, path: p, commandLine });
const SELF = 1000;

describe('codexWriterLockPath', () => {
  it('names the lock file under the Codex home', () => {
    expect(codexWriterLockPath('019a-abc', '/home/u/.codex')).toBe(path.join('/home/u/.codex', 'thread-writer-locks', '019a-abc.lock'));
  });
  it('refuses ids that are not a file name', () => {
    expect(codexWriterLockPath('../x', '/h')).toBeNull();
    expect(codexWriterLockPath('a/b', '/h')).toBeNull();
    expect(codexWriterLockPath('', '/h')).toBeNull();
  });
});

describe('classifyLockHolder', () => {
  it('the Codex desktop app (Windows Store package, its ChatGPT.exe parent)', () => {
    expect(classifyLockHolder([
      proc(40848, 40000, 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.10.1_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe', 'codex.exe app-server'),
      proc(40000, 1, 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.10.1_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe'),
    ], SELF)).toBe('codex-app');
  });
  it('the Codex desktop app on macOS', () => {
    expect(classifyLockHolder([proc(5, 4, '', '/Applications/Codex.app/Contents/Resources/codex app-server')], SELF)).toBe('codex-app');
  });
  it('the VS Code extension, by its folder or by its Code parent', () => {
    expect(classifyLockHolder([proc(7, 6, 'C:\\Users\\u\\.vscode\\extensions\\openai.chatgpt-0.4.1-win32-x64\\bin\\windows-x86_64\\codex.exe')], SELF)).toBe('vscode');
    expect(classifyLockHolder([
      proc(7, 6, '/opt/codex/bin/codex', '/opt/codex/bin/codex app-server'),
      proc(6, 1, '/usr/share/code/code', '/usr/share/code/code --type=utility'),
    ], SELF)).toBe('vscode');
  });
  it('any other codex binary is a terminal Codex', () => {
    expect(classifyLockHolder([proc(9, 8, 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\vendor\\x\\codex\\codex.exe', 'codex.exe resume'), proc(8, 1, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')], SELF)).toBe('terminal');
    expect(classifyLockHolder([proc(9, 8, '', '/usr/local/bin/codex')], SELF)).toBe('terminal');
  });
  it("a codex run in VS Code's or the app's built-in terminal is a terminal Codex, not the extension or the app (N-1)", () => {
    expect(classifyLockHolder([
      proc(9, 8, 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\vendor\\x\\codex\\codex.exe', 'codex.exe resume'),
      proc(8, 6, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
      proc(6, 1, 'C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe', '"C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe" --type=utility'),
    ], SELF)).toBe('terminal');
    expect(classifyLockHolder([
      proc(9, 8, '/usr/local/bin/codex', 'codex resume'),
      proc(8, 6, '/usr/bin/bash', 'bash'),
      proc(6, 1, '/usr/share/code/code', '/usr/share/code/code --type=ptyHost'),
    ], SELF)).toBe('terminal');
    expect(classifyLockHolder([
      proc(9, 8, '/opt/homebrew/bin/codex', 'codex resume'),
      proc(8, 5, '/bin/zsh', '-zsh'),
      proc(5, 1, '/Applications/Codex.app/Contents/MacOS/Codex', '/Applications/Codex.app/Contents/MacOS/Codex'),
    ], SELF)).toBe('terminal');
  });
  it("Hammoc's own process — a child of this server, or any Hammoc's managed Codex copy", () => {
    expect(classifyLockHolder([proc(11, SELF, 'C:\\x\\codex.exe'), proc(SELF, 1, 'node.exe')], SELF)).toBe('hammoc');
    expect(classifyLockHolder([proc(12, 77, 'C:\\Users\\u\\.hammoc\\bin\\codex\\0.164.0\\vendor\\t\\bin\\codex.exe')], SELF)).toBe('hammoc');
    // Windows: the server's shell spawn puts its cmd.exe /c between it and Codex.
    expect(classifyLockHolder([
      proc(11, 10, 'C:\\Users\\u\\.hammoc\\bin\\codex\\0.164.0\\vendor\\t\\bin\\codex.exe', 'codex.exe app-server'),
      proc(10, SELF, 'C:\\WINDOWS\\system32\\cmd.exe', 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c ""C:\\Users\\u\\.hammoc\\bin\\codex\\0.164.0\\vendor\\t\\bin\\codex.exe" app-server"'),
      proc(SELF, 1, 'C:\\Program Files\\nodejs\\node.exe'),
    ], SELF)).toBe('hammoc');
  });
  it("a codex run in Hammoc's own terminal panel is a terminal Codex, managed copy or not (N-2)", () => {
    expect(classifyLockHolder([
      proc(11, 10, 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\vendor\\x\\codex\\codex.exe', 'codex.exe resume 019a'),
      proc(10, SELF, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
      proc(SELF, 1, 'C:\\Program Files\\nodejs\\node.exe'),
    ], SELF)).toBe('terminal');
    expect(classifyLockHolder([
      proc(11, 10, '/usr/local/bin/codex', 'codex resume 019a'),
      proc(10, SELF, '/bin/bash', '/bin/bash'),
      proc(SELF, 1, '/usr/bin/node'),
    ], SELF)).toBe('terminal');
    expect(classifyLockHolder([
      proc(11, 10, 'C:\\Users\\u\\.hammoc\\bin\\codex\\0.164.0\\vendor\\t\\bin\\codex.exe', 'codex.exe resume 019a'),
      proc(10, 9, 'C:\\WINDOWS\\system32\\cmd.exe', 'cmd.exe /c codex.exe resume 019a'),
      proc(9, SELF, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
      proc(SELF, 1, 'C:\\Program Files\\nodejs\\node.exe'),
    ], SELF)).toBe('terminal');
  });
  it('something else is "another Codex program"', () => {
    expect(classifyLockHolder([proc(13, 1, '/usr/bin/python3', 'python3 tool.py')], SELF)).toBe('other');
  });
});

describe('per-OS lookup output', () => {
  it('Windows probe rows group into holder chains in order', () => {
    const out = [
      '{"holder":40848,"pid":40848,"ppid":40000,"path":"C:\\\\a\\\\codex.exe","commandLine":"codex.exe app-server"}',
      '{"holder":40848,"pid":40000,"ppid":4,"path":"C:\\\\a\\\\ChatGPT.exe","commandLine":""}',
      'WARNING: noise',
      '{"holder":51,"pid":51,"ppid":0,"path":"","commandLine":null}',
    ].join('\r\n');
    expect(parseWindowsProbeOutput(out)).toEqual([
      [proc(40848, 40000, 'C:\\a\\codex.exe', 'codex.exe app-server'), proc(40000, 4, 'C:\\a\\ChatGPT.exe', '')],
      [proc(51, 0, '', '')],
    ]);
  });
  it('lsof -Fp pids', () => {
    expect(parseLsofPids('p123\nf4\np456\np123\n')).toEqual([123, 456]);
    expect(parseLsofPids('')).toEqual([]);
  });
  it('ps ppid + command line', () => {
    expect(parsePsLine('  4242 /Applications/Codex.app/Contents/MacOS/Codex --flag\n')).toEqual({ ppid: 4242, commandLine: '/Applications/Codex.app/Contents/MacOS/Codex --flag' });
    expect(parsePsLine('')).toBeNull();
  });
  it('/proc/locks — the granted lock on the inode, never a waiter', () => {
    const text = [
      '1: FLOCK  ADVISORY  WRITE 2001 08:01:5555 0 EOF',
      '1: -> FLOCK  ADVISORY  WRITE 2002 08:01:5555 0 EOF',
      '2: POSIX  ADVISORY  WRITE 2003 fd:00:9999 0 EOF',
    ].join('\n');
    expect(parseProcLocks(text, 5555)).toEqual([2001]);
    expect(parseProcLocks(text, 1234)).toEqual([]);
  });
  it('/proc/<pid>/stat ppid survives a command name with spaces and parens', () => {
    expect(parseProcStatPpid('2001 (codex (x) y) S 1999 2001 2001 0 -1')).toBe(1999);
  });
});

/** A service whose lookup answers from a queue (the last answer repeats). */
function fakeService(answers: Array<LockProcessInfo[][] | null>, opts: { kill?: (pid: number) => void; now?: () => number } = {}) {
  const queue = [...answers];
  const kill = vi.fn(opts.kill ?? (() => {}));
  let clock = 0;
  const service = new CodexWriterLockService<{ content: string }>({
    probe: async () => (queue.length > 1 ? queue.shift()! : queue[0] ?? []),
    kill,
    sleep: async (ms) => { clock += ms; },
    now: opts.now ?? (() => clock),
    selfPid: SELF,
    codexHome: () => '/h/.codex',
    releaseWaitMs: 1000,
    pollMs: 100,
    settleMs: 500,
  });
  return { service, kill };
}

const APP = [proc(40848, 40000, 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1_x64__z\\app\\resources\\codex.exe'), proc(40000, 1, 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1_x64__z\\app\\ChatGPT.exe')];
const OTHER_APP = [proc(50000, 40000, APP[0].path)];

describe('CodexWriterLockService.retry', () => {
  it('ends the confirmed holder, waits for the lock to go and settle, then hands back the kept send', async () => {
    const { service, kill } = fakeService([[APP], [APP], [], []]);
    service.rememberBlockedSend('s1', 't1', { content: 'hi' });
    expect(await service.retry('s1', 40848)).toEqual({ ok: true, payload: { content: 'hi' } });
    expect(kill).toHaveBeenCalledWith(40848);
    expect(service.wasJustResent('s1')).toBe(true);
    expect(await service.retry('s1', 40848)).toEqual({ ok: false, reason: 'expired' });
  });

  it('a lock already free resends without ending anything', async () => {
    const { service, kill } = fakeService([[]]);
    service.rememberBlockedSend('s1', 't1', { content: 'hi' });
    expect(await service.retry('s1', 40848)).toMatchObject({ ok: true });
    expect(kill).not.toHaveBeenCalled();
  });

  it('another holder now → nothing is ended', async () => {
    const { service, kill } = fakeService([[OTHER_APP]]);
    service.rememberBlockedSend('s1', 't1', { content: 'hi' });
    expect(await service.retry('s1', 40848)).toEqual({ ok: false, reason: 'changed', holder: { kind: 'codex-app', pid: 50000 } });
    expect(kill).not.toHaveBeenCalled();
  });

  it("Hammoc's own holder is never ended", async () => {
    const own = [proc(77, SELF, 'C:\\x\\codex.exe'), proc(SELF, 1, 'node.exe')];
    const { service, kill } = fakeService([[own]]);
    service.rememberBlockedSend('s1', 't1', { content: 'hi' });
    expect(await service.retry('s1', 77)).toEqual({ ok: false, reason: 'not-allowed', holder: { kind: 'hammoc', pid: 77 } });
    expect(kill).not.toHaveBeenCalled();
  });

  it('a failed kill is reported and the send stays kept', async () => {
    const { service } = fakeService([[APP], []], { kill: () => { throw new Error('EPERM'); } });
    service.rememberBlockedSend('s1', 't1', { content: 'hi' });
    expect(await service.retry('s1', 40848)).toMatchObject({ ok: false, reason: 'kill-failed' });
    // Quit by hand → the next press finds the lock free and sends.
    expect(await service.retry('s1', 40848)).toMatchObject({ ok: true });
  });

  it('the same process still holding it after the wait → still-held, no repeat', async () => {
    const { service, kill } = fakeService([[APP]]);
    service.rememberBlockedSend('s1', 't1', { content: 'hi' });
    expect(await service.retry('s1', 40848)).toEqual({ ok: false, reason: 'still-held', holder: { kind: 'codex-app', pid: 40848 } });
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('a new process of the program taking it back (during the wait or at the settle check) → reacquired', async () => {
    const during = fakeService([[APP], [OTHER_APP]]);
    during.service.rememberBlockedSend('s1', 't1', { content: 'hi' });
    expect(await during.service.retry('s1', 40848)).toMatchObject({ ok: false, reason: 'reacquired', holder: { pid: 50000 } });
    expect(during.kill).toHaveBeenCalledTimes(1);

    const settle = fakeService([[APP], [], [OTHER_APP]]);
    settle.service.rememberBlockedSend('s1', 't1', { content: 'hi' });
    expect(await settle.service.retry('s1', 40848)).toMatchObject({ ok: false, reason: 'reacquired' });
    expect(settle.kill).toHaveBeenCalledTimes(1);
  });

  it('nothing kept (never refused, replaced by a newer send, or too old) → expired', async () => {
    const { service } = fakeService([[APP]]);
    expect(await service.retry('none', 40848)).toEqual({ ok: false, reason: 'expired' });
    service.rememberBlockedSend('s1', 't1', { content: 'hi' });
    service.forgetBlockedSend('s1');
    expect(await service.retry('s1', 40848)).toEqual({ ok: false, reason: 'expired' });

    let now = 0;
    const aged = fakeService([[]], { now: () => now });
    aged.service.rememberBlockedSend('s2', 't2', { content: 'hi' });
    now = 31 * 60_000;
    expect(await aged.service.retry('s2', 40848)).toEqual({ ok: false, reason: 'expired' });
  });

  it('a second press while one runs → busy', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const service = new CodexWriterLockService({
      probe: async () => { await gate; return []; },
      kill: vi.fn(), sleep: async () => {}, selfPid: SELF, codexHome: () => '/h', settleMs: 0,
    });
    service.rememberBlockedSend('s1', 't1', { content: 'hi' });
    const first = service.retry('s1', 1);
    expect(await service.retry('s1', 1)).toEqual({ ok: false, reason: 'busy' });
    release();
    expect(await first).toMatchObject({ ok: true });
  });

  it('wasJustResent fades after a minute', async () => {
    let now = 0;
    const { service } = fakeService([[]], { now: () => now });
    service.rememberBlockedSend('s1', 't1', { content: 'hi' });
    await service.retry('s1', 1);
    expect(service.wasJustResent('s1')).toBe(true);
    now = 61_000;
    expect(service.wasJustResent('s1')).toBe(false);
  });

  // RU-01.2.1 v2 verify40 #52 / 신규-A: what a resend sent stays with the conversation as long
  // as a refused send stays resendable, and its refusal marks it back.
  it('verify40 the latest resend is kept for 30 minutes and a refusal of it marks it back', () => {
    let now = 0;
    const { service } = fakeService([[]], { now: () => now });
    expect(service.lastResend('s1')).toBeNull();
    const first = service.noteResent('s1', 'look at this');
    expect(service.lastResend('s1')).toEqual({ sessionId: 's1', id: first.id, content: 'look at this' });

    const second = service.noteResent('s1', 'look at this');
    expect(second.id).not.toBe(first.id);
    // A refusal of the replaced resend changes nothing.
    expect(service.noteResendBack('s1', first.id)).toBeNull();
    expect(service.noteResendBack('s1', second.id)).toEqual({ sessionId: 's1', id: second.id, content: 'look at this', back: true });
    expect(service.lastResend('s1')).toEqual({ sessionId: 's1', id: second.id, content: 'look at this', back: true });
    expect(service.lastResend('s2')).toBeNull();

    now = 30 * 60_000 + 1;
    expect(service.lastResend('s1')).toBeNull();
  });

  it('findHolder: no holder, or a lookup that cannot run → null', async () => {
    expect(await fakeService([[]]).service.findHolder('t1')).toBeNull();
    expect(await fakeService([null]).service.findHolder('t1')).toBeNull();
    expect(await fakeService([[APP]]).service.findHolder('../evil')).toBeNull();
  });
});

describe.skipIf(process.platform !== 'win32')('Windows Restart Manager lookup (real)', () => {
  it('names the process holding an OS lock on the lock file, with its ancestry', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'hammoc-writer-lock-'));
    const lockFile = path.join(dir, 'thread.lock');
    writeFileSync(lockFile, '');
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    // Same lock shape as Codex: an open handle with a byte-range lock (LockFileEx).
    const helper = spawn(`${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, [
      '-NoProfile', '-NonInteractive', '-Command',
      "$fs=[IO.File]::Open($env:LOCK_FILE,'OpenOrCreate','ReadWrite','ReadWrite'); $fs.Lock(0,1); Write-Output READY; Start-Sleep -Seconds 60",
    ], { env: { ...process.env, LOCK_FILE: lockFile }, windowsHide: true });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('helper did not start')), 20_000);
        helper.stdout.on('data', (d: Buffer) => { if (d.toString().includes('READY')) { clearTimeout(timer); resolve(); } });
        helper.on('exit', () => reject(new Error('helper exited')));
      });
      const chains = await platformLockHolderProbe('win32')(lockFile);
      expect(chains).not.toBeNull();
      const chain = chains!.find((c) => c[0]?.pid === helper.pid);
      expect(chain).toBeDefined();
      // The helper's ancestry reaches this test process — exactly how a holder
      // spawned by the Hammoc server is told apart (default ⑵).
      expect(chain!.some((p) => p.pid === process.pid)).toBe(true);
      expect(classifyLockHolder(chain!, process.pid)).toBe('hammoc');

      const exited = new Promise((r) => helper.once('exit', r));
      helper.kill();
      await exited;
      const after = await platformLockHolderProbe('win32')(lockFile);
      expect(after?.some((c) => c[0]?.pid === helper.pid)).toBe(false);
    } finally {
      if (helper.exitCode === null && helper.signalCode === null) {
        const exited = new Promise((r) => helper.once('exit', r));
        helper.kill();
        await exited;
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }, 60_000);
});
