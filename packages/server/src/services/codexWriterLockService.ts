/**
 * Codex thread writer lock — who holds it, and ending that one holder (RU-08 v2 #19).
 *
 * Codex (pinned 0.164.0, `codex-rs/rollout/src/writer_lock.rs`) keeps one writer
 * per thread across every process sharing the Codex home: thread start and
 * `thread/resume` take an OS file lock on
 * `<CODEX_HOME>/thread-writer-locks/<threadId>.lock` and hold it until that
 * process lets the thread go or exits. A second program (the Codex desktop app,
 * the VS Code extension, a terminal `codex`) that once opened a Hammoc
 * conversation keeps it — closing its window does not end the process — and
 * every Hammoc resume then fails with `already has an active writer`. Upstream
 * has no way to ask the holder to let go, so the only fix is ending it.
 *
 * Owner decision (2026-10-28, verdict #19): the error card names the holder and
 * offers to end THAT ONE process (never the whole app or VS Code) after the
 * person confirms, then sends the refused message again once the lock is free.
 * Defaults ⑴–⑸: no automatic repeat when the lock stays or comes back; no
 * offer when the holder is Hammoc's own process or cannot be found; holder
 * lookup on Windows (Restart Manager), macOS (`lsof`) and Linux (`/proc`),
 * run only on this error path.
 *
 * The refused send is kept here (memory only, per conversation) so the retry
 * replays exactly what the person sent, attachments included — the failed
 * message is not in the Codex record and leaves the screen at the turn-end reload.
 */

import { execFile } from 'child_process';
import { promises as fsp } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type { CodexWriterLockHolder, CodexWriterLockHolderKind, CodexWriterLockResend, CodexWriterLockRetryResult } from '@hammoc/shared';
import { codexHomeDir } from './codexCliService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('codexWriterLockService');

/** One process of a holder's ancestry (the holder first, then its parents). */
export interface LockProcessInfo {
  pid: number;
  ppid: number | null;
  /** Executable path when known, else '' */
  path: string;
  commandLine: string;
}

/** Holder chains (holder first, ancestors after); null = the lookup could not run. */
export type LockHolderProbe = (lockPath: string) => Promise<LockProcessInfo[][] | null>;

/** Thread ids name a file — anything else is refused before a path is built. */
const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function codexWriterLockPath(threadId: string, home: string = codexHomeDir()): string | null {
  if (!THREAD_ID_RE.test(threadId) || threadId.includes('..')) return null;
  return path.join(home, 'thread-writer-locks', `${threadId}.lock`);
}

/**
 * Which program a holder is, from the holder and its ancestors. A Codex this
 * server started (or any Hammoc server — its managed Codex copy) is `hammoc`;
 * the VS Code extension is told by its extension folder or its Code parent;
 * the desktop app by its install (Store package `OpenAI.Codex`, `Codex.app`,
 * `ChatGPT.exe`); any other `codex` binary is a terminal Codex.
 *
 * Only the holder and its direct parent name the program: the extension and
 * the app start their Codex themselves, while a `codex` run in VS Code's (or
 * the app's) built-in terminal has a shell in between — that one is a
 * terminal Codex even though VS Code is further up the chain (RU-08 v2 N-1).
 * The same holds for this server: it starts its Codex as its own child (on
 * Windows through the `cmd.exe /c` of a shell spawn), while a `codex` run in
 * Hammoc's terminal panel has the panel's shell in between — that one is
 * classified like any other program, managed copy or not (RU-08 v2 N-2).
 */
export function classifyLockHolder(chain: LockProcessInfo[], selfPid: number): CodexWriterLockHolderKind {
  const text = (p: LockProcessInfo) => `${p.path} ${p.commandLine}`.replace(/\\/g, '/').toLowerCase();
  const holder = chain[0] ? text(chain[0]) : '';
  const self = chain.findIndex((p) => p.pid === selfPid);
  if (self >= 0) {
    if (self <= 1 || (self === 2 && /(^|\/)cmd\.exe\s.*\/c\s/.test(text(chain[1])))) return 'hammoc';
  } else if (holder.includes('/.hammoc/bin/codex/')) {
    return 'hammoc';
  }
  const near = chain.slice(0, 2).map(text).join('\n');
  if (
    near.includes('/.vscode/extensions/') ||
    near.includes('/.vscode-server/') ||
    near.includes('openai.chatgpt-') ||
    /(^|\/)code(\.exe)?(\s|$)/m.test(near) ||
    near.includes('/code helper') ||
    near.includes('visual studio code')
  ) {
    return 'vscode';
  }
  if (
    near.includes('/windowsapps/openai.codex') ||
    near.includes('/codex.app/') ||
    near.includes('/chatgpt.app/') ||
    /(^|\/)chatgpt\.exe/m.test(near)
  ) {
    return 'codex-app';
  }
  if (/(^|[/\s])codex(\.exe|\.js|\.cmd)?(\s|$)/m.test(holder) || holder.includes('/@openai/codex/')) return 'terminal';
  return 'other';
}

// ── Windows: Restart Manager names the processes with the file open ──────────

const WINDOWS_PROBE = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class HammocRm {
  [StructLayout(LayoutKind.Sequential)]
  public struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType; public uint AppStatus; public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int flags, string key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint nFiles, string[] files, uint nApps, RM_UNIQUE_PROCESS[] apps, uint nSvc, string[] svcs);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons);
  public static int[] Holders(string path) {
    uint h; int rc = RmStartSession(out h, 0, Guid.NewGuid().ToString());
    if (rc != 0) throw new Exception("RmStartSession " + rc);
    try {
      rc = RmRegisterResources(h, 1, new string[] { path }, 0, null, 0, null);
      if (rc != 0) throw new Exception("RmRegisterResources " + rc);
      uint needed = 0, count = 0, reasons = 0;
      rc = RmGetList(h, out needed, ref count, null, ref reasons);
      if (rc == 0) return new int[0];
      if (rc != 234) throw new Exception("RmGetList " + rc);
      RM_PROCESS_INFO[] info = new RM_PROCESS_INFO[needed]; count = needed;
      rc = RmGetList(h, out needed, ref count, info, ref reasons);
      if (rc != 0) throw new Exception("RmGetList " + rc);
      int[] pids = new int[count];
      for (int i = 0; i < count; i++) pids[i] = info[i].Process.dwProcessId;
      return pids;
    } finally { RmEndSession(h); }
  }
}
"@
$holders = [HammocRm]::Holders($env:HAMMOC_LOCK_PATH)
if ($holders.Count -eq 0) { exit 0 }
# One read of the process table — a WMI query per ancestor takes seconds each.
$procs = @{}
foreach ($p in Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, ExecutablePath, CommandLine) { $procs[[int]$p.ProcessId] = $p }
foreach ($holder in $holders) {
  $cur = $holder; $seen = @{}
  for ($i = 0; $i -lt 8 -and $cur -gt 0 -and -not $seen.ContainsKey($cur); $i++) {
    $seen[$cur] = $true
    $p = $procs[[int]$cur]
    if (-not $p) { break }
    [pscustomobject]@{ holder = $holder; pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; path = [string]$p.ExecutablePath; commandLine = [string]$p.CommandLine } | ConvertTo-Json -Compress
    $cur = [int]$p.ParentProcessId
  }
}
`;

/** One JSON line per process (`holder` groups the chain) → holder chains, in order. */
export function parseWindowsProbeOutput(stdout: string): LockProcessInfo[][] {
  const chains = new Map<number, LockProcessInfo[]>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const row = JSON.parse(trimmed) as Record<string, unknown>;
      const holder = Number(row.holder);
      const pid = Number(row.pid);
      if (!Number.isInteger(holder) || !Number.isInteger(pid) || pid <= 0) continue;
      const chain = chains.get(holder) ?? [];
      chain.push({
        pid,
        ppid: Number.isInteger(Number(row.ppid)) ? Number(row.ppid) : null,
        path: typeof row.path === 'string' ? row.path : '',
        commandLine: typeof row.commandLine === 'string' ? row.commandLine : '',
      });
      chains.set(holder, chain);
    } catch {
      /* not a probe row */
    }
  }
  return [...chains.values()];
}

function run(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env: env ?? process.env, timeout: 20_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return reject(err);
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      if (err && (err as { killed?: boolean }).killed) return reject(err);
      resolve({ code, stdout: String(stdout ?? '') });
    });
  });
}

const windowsProbe: LockHolderProbe = async (lockPath) => {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const ps = `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const encoded = Buffer.from(WINDOWS_PROBE, 'utf16le').toString('base64');
  const { code, stdout } = await run(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    ...process.env,
    HAMMOC_LOCK_PATH: lockPath,
  });
  if (code !== 0) return null;
  return parseWindowsProbeOutput(stdout);
};

// ── macOS: lsof names the processes with the file open ───────────────────────

/** `lsof -Fp` output → pids (`p<pid>` lines). */
export function parseLsofPids(stdout: string): number[] {
  const pids: number[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^p(\d+)$/.exec(line.trim());
    if (m) pids.push(Number(m[1]));
  }
  return [...new Set(pids)];
}

/** `ps -o ppid=,args= -p <pid>` → ppid + command line. */
export function parsePsLine(stdout: string): { ppid: number | null; commandLine: string } | null {
  const m = /^\s*(\d+)\s+(.*)$/.exec(stdout.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '');
  return m ? { ppid: Number(m[1]), commandLine: m[2].trim() } : null;
}

async function ancestry(pid: number, describe: (pid: number) => Promise<LockProcessInfo | null>): Promise<LockProcessInfo[]> {
  const chain: LockProcessInfo[] = [];
  const seen = new Set<number>();
  for (let cur: number | null = pid; cur && cur > 0 && chain.length < 8 && !seen.has(cur);) {
    seen.add(cur);
    const info = await describe(cur);
    if (!info) break;
    chain.push(info);
    cur = info.ppid;
  }
  return chain;
}

const macProbe: LockHolderProbe = async (lockPath) => {
  // lsof exits 1 when no process has the file open — an empty answer, not a failure.
  const { code, stdout } = await run('lsof', ['-nP', '-Fp', '--', lockPath]);
  if (code !== 0 && stdout.trim().length > 0) return null;
  const describe = async (pid: number): Promise<LockProcessInfo | null> => {
    const out = await run('ps', ['-o', 'ppid=,args=', '-p', String(pid)]).catch(() => null);
    const parsed = out && out.code === 0 ? parsePsLine(out.stdout) : null;
    return parsed ? { pid, ppid: parsed.ppid, path: '', commandLine: parsed.commandLine } : null;
  };
  return Promise.all(parseLsofPids(stdout).map((pid) => ancestry(pid, describe)));
};

// ── Linux: /proc/locks names the lock owner, /proc/<pid>/fd the openers ──────

/**
 * `/proc/locks` → pids owning a granted lock on the inode. Waiter lines (`->`)
 * are skipped — only the holder keeps the lock.
 * Line shape: `1: FLOCK  ADVISORY  WRITE 1234 08:01:5678 0 EOF`.
 */
export function parseProcLocks(text: string, inode: number): number[] {
  const pids: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\d+:\s+->/.test(line)) continue;
    const m = /^\s*\d+:\s+\S+\s+\S+\s+\S+\s+(\d+)\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s/i.exec(line);
    if (m && Number(m[2]) === inode) pids.push(Number(m[1]));
  }
  return [...new Set(pids)];
}

/** `/proc/<pid>/stat` → ppid (the field after the state, past the `(comm)` that may hold spaces). */
export function parseProcStatPpid(stat: string): number | null {
  const rest = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
  const ppid = Number(rest[1]);
  return Number.isInteger(ppid) ? ppid : null;
}

const linuxDescribe = async (pid: number): Promise<LockProcessInfo | null> => {
  try {
    const stat = await fsp.readFile(`/proc/${pid}/stat`, 'utf8');
    const cmdline = await fsp.readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
    const exe = await fsp.readlink(`/proc/${pid}/exe`).catch(() => '');
    return { pid, ppid: parseProcStatPpid(stat), path: exe, commandLine: cmdline.split('\0').filter(Boolean).join(' ') };
  } catch {
    return null;
  }
};

const linuxProbe: LockHolderProbe = async (lockPath) => {
  let inode: number;
  try {
    inode = (await fsp.stat(lockPath)).ino;
  } catch {
    return [];
  }
  let pids: number[] = [];
  try {
    pids = parseProcLocks(await fsp.readFile('/proc/locks', 'utf8'), inode);
  } catch {
    return null;
  }
  if (pids.length === 0) {
    // A lock taken through a forked descriptor can name a pid that is gone — fall
    // back to the processes that have the file open.
    for (const entry of await fsp.readdir('/proc').catch(() => [] as string[])) {
      if (!/^\d+$/.test(entry)) continue;
      const fds = await fsp.readdir(`/proc/${entry}/fd`).catch(() => [] as string[]);
      for (const fd of fds) {
        if ((await fsp.readlink(`/proc/${entry}/fd/${fd}`).catch(() => '')) === lockPath) {
          pids.push(Number(entry));
          break;
        }
      }
    }
  }
  return Promise.all(pids.map((pid) => ancestry(pid, linuxDescribe)));
};

export function platformLockHolderProbe(platform: NodeJS.Platform = process.platform): LockHolderProbe {
  const probe = platform === 'win32' ? windowsProbe : platform === 'darwin' ? macProbe : linuxProbe;
  // A missing tool or a failed lookup is "holder unknown" (default ⑶), never an error.
  return async (lockPath) => {
    try {
      return await probe(lockPath);
    } catch (err) {
      log.warn(`writer-lock holder lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };
}

// ── The service ──────────────────────────────────────────────────────────────

/** How long a refused send stays resendable. */
const BLOCKED_SEND_TTL_MS = 30 * 60_000;
/** A writer-lock refusal this soon after a quit-and-resend means the program took the lock back. */
const REACQUIRE_WINDOW_MS = 60_000;

export interface CodexWriterLockDeps {
  probe: LockHolderProbe;
  kill: (pid: number) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  selfPid: number;
  codexHome: () => string;
  /** Polls for the lock to go after the holder was ended, and the settle pause before the re-check. */
  releaseWaitMs: number;
  pollMs: number;
  settleMs: number;
}

interface BlockedSend<T> {
  threadId: string;
  payload: T;
  at: number;
}

export class CodexWriterLockService<T = unknown> {
  private readonly deps: CodexWriterLockDeps;
  private readonly blocked = new Map<string, BlockedSend<T>>();
  private readonly retrying = new Set<string>();
  private readonly resentAt = new Map<string, number>();
  private readonly resends = new Map<string, CodexWriterLockResend & { at: number }>();

  constructor(deps: Partial<CodexWriterLockDeps> = {}) {
    this.deps = {
      probe: deps.probe ?? platformLockHolderProbe(),
      kill: deps.kill ?? ((pid) => { process.kill(pid); }),
      sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      now: deps.now ?? Date.now,
      selfPid: deps.selfPid ?? process.pid,
      codexHome: deps.codexHome ?? (() => codexHomeDir()),
      releaseWaitMs: deps.releaseWaitMs ?? 5_000,
      pollMs: deps.pollMs ?? 250,
      settleMs: deps.settleMs ?? 1_500,
    };
  }

  /** The current holder of the thread's lock — null when none is found or the lookup cannot run. */
  async findHolder(threadId: string): Promise<CodexWriterLockHolder | null> {
    const lockPath = codexWriterLockPath(threadId, this.deps.codexHome());
    if (!lockPath) return null;
    const chains = await this.deps.probe(lockPath);
    const chain = chains?.find((c) => c.length > 0);
    if (!chain) return null;
    return { kind: classifyLockHolder(chain, this.deps.selfPid), pid: chain[0].pid };
  }

  /** Whether a quit-and-resend of this conversation just ran (its lock came back — default ⑴). */
  wasJustResent(sessionId: string): boolean {
    const at = this.resentAt.get(sessionId);
    return at !== undefined && this.deps.now() - at < REACQUIRE_WINDOW_MS;
  }

  /** Keep a refused send for `retry` (one per conversation — the latest wins). */
  rememberBlockedSend(sessionId: string, threadId: string, payload: T): void {
    this.blocked.set(sessionId, { threadId, payload, at: this.deps.now() });
  }

  /**
   * The refused send kept for the conversation now — an identity (a newer send replaces it,
   * a new turn drops it), or null. RU-08 v2 verify38 #41: the saved card is rewritten only
   * while the send it stands on is still the kept one.
   */
  blockedSendOf(sessionId: string): object | null {
    return this.blocked.get(sessionId) ?? null;
  }

  /** Any newer send of the conversation replaces what was refused. */
  forgetBlockedSend(sessionId: string): void {
    this.blocked.delete(sessionId);
  }

  /**
   * RU-01.2.1 v2 verify40 #52: the quit-and-resend sent `content` again. Kept (the latest
   * per conversation) for as long as a refused send stays resendable, so a tab that
   * opens the conversation later still learns that the copy its input box holds went.
   */
  noteResent(sessionId: string, content: string): CodexWriterLockResend {
    const resend = { sessionId, id: randomUUID(), content };
    this.resends.set(sessionId, { ...resend, at: this.deps.now() });
    return resend;
  }

  /** verify40 신규-A: resend `id` was refused before it reached the conversation — null when a newer resend replaced it. */
  noteResendBack(sessionId: string, id: string): CodexWriterLockResend | null {
    const kept = this.resends.get(sessionId);
    if (!kept || kept.id !== id) return null;
    kept.back = true;
    return { sessionId, id, content: kept.content, back: true };
  }

  /** The conversation's latest resend, while it is kept. */
  lastResend(sessionId: string): CodexWriterLockResend | null {
    const kept = this.resends.get(sessionId);
    if (!kept) return null;
    if (this.deps.now() - kept.at > BLOCKED_SEND_TTL_MS) {
      this.resends.delete(sessionId);
      return null;
    }
    return { sessionId, id: kept.id, content: kept.content, ...(kept.back ? { back: true as const } : {}) };
  }

  /**
   * End the confirmed holder `pid` and hand back the refused send once the lock
   * is free. Nothing is ended when another process holds the lock now, or when
   * the holder is Hammoc's own (or unknown). The kept send stays until it goes
   * out, so the person can try again after quitting the program themselves.
   */
  async retry(sessionId: string, pid: number): Promise<{ ok: true; payload: T } | Exclude<CodexWriterLockRetryResult, { ok: true }>> {
    const kept = this.blocked.get(sessionId);
    if (!kept || this.deps.now() - kept.at > BLOCKED_SEND_TTL_MS) {
      this.blocked.delete(sessionId);
      return { ok: false, reason: 'expired' };
    }
    if (this.retrying.has(sessionId)) return { ok: false, reason: 'busy' };
    this.retrying.add(sessionId);
    try {
      const holder = await this.findHolder(kept.threadId);
      if (holder) {
        if (holder.pid !== pid) return { ok: false, reason: 'changed', holder };
        if (holder.kind === 'hammoc') return { ok: false, reason: 'not-allowed', holder };
        try {
          this.deps.kill(pid);
          log.info(`ended pid ${pid} (${holder.kind}) holding the Codex writer lock of ${kept.threadId}`);
        } catch (err) {
          log.warn(`could not end pid ${pid}: ${err instanceof Error ? err.message : String(err)}`);
          return { ok: false, reason: 'kill-failed', holder };
        }
        // Wall-clock deadline: a lookup itself takes about a second on Windows.
        let current: CodexWriterLockHolder | null = holder;
        const deadline = this.deps.now() + this.deps.releaseWaitMs;
        while (current && this.deps.now() < deadline) {
          await this.deps.sleep(this.deps.pollMs);
          current = await this.findHolder(kept.threadId);
        }
        if (current) return { ok: false, reason: current.pid === pid ? 'still-held' : 'reacquired', holder: current };
        // The program may start its engine again and reopen the conversation (the
        // desktop app does) — look once more before sending into it.
        await this.deps.sleep(this.deps.settleMs);
        const again = await this.findHolder(kept.threadId);
        if (again) return { ok: false, reason: 'reacquired', holder: again };
      }
      this.blocked.delete(sessionId);
      this.resentAt.set(sessionId, this.deps.now());
      return { ok: true, payload: kept.payload };
    } finally {
      this.retrying.delete(sessionId);
    }
  }
}

export const codexWriterLockService = new CodexWriterLockService();
