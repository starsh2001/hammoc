/**
 * RU-02 v2 verify9 #10 — a transcript keeps its last activity across an engine's close.
 *
 * A Claude engine writes housekeeping lines as it exits (`cost-state`, `last-prompt`,
 * `atis-latch` — measured on 0.3.322: one `cost-state` line ~15 ms after its input closes,
 * Windows and Linux alike). None of them carries a `timestamp`; every conversation record
 * does — the rule the completion watch already reads by (websocket `lastTranscriptActivityMs`,
 * the 2026-08-21 incident). The write still moves the file's mtime, and the mtime is the
 * conversation's last activity to every reader: Hammoc's session list (and its index
 * backfill), Claude Code's `/resume`, the move tool's recent-write check and its journal's
 * "times to put back". A resident engine closes at moments that have nothing to do with the
 * conversation — idle reclaim, the cap, a relocation, a project cleanup, a shutdown — so each
 * close used to date the conversation "now".
 *
 * So whoever makes such a close keeps the file's times: measure the transcript before, and
 * once the engine is gone, put the times back if what it added is housekeeping only. The same
 * principle the relocation applies to its own rewrite (RU-09.1.2 v2 verify28 new-A).
 */
import { promises as fs } from 'fs';

/** The transcript as it stood before the close: identity, extent, times. */
export interface TranscriptTimes {
  size: number;
  dev?: bigint;
  ino?: bigint;
  /** Seconds (fractional) — what `fs.utimes` takes, without a millisecond rounding. */
  atimeSec: number;
  mtimeSec: number;
}

/** Stat with bigint fields (a 64-bit NTFS file index survives); null when the file is not there. */
export async function readTranscriptTimes(file: string): Promise<TranscriptTimes | null> {
  try {
    const s = await fs.stat(file, { bigint: true });
    return {
      size: Number(s.size),
      ...(s.ino !== 0n ? { ino: s.ino, dev: s.dev } : {}),
      atimeSec: Number(s.atimeNs) / 1e9,
      mtimeSec: Number(s.mtimeNs) / 1e9,
    };
  } catch {
    return null;
  }
}

/** Same file (identity availability must match — see websocket `sameTranscriptSnapshot`). */
function sameFile(a: TranscriptTimes, b: TranscriptTimes): boolean {
  if ((a.ino === undefined) !== (b.ino === undefined)) return false;
  return a.ino === undefined || (a.ino === b.ino && a.dev === b.dev);
}

/**
 * Whether these appended bytes are housekeeping only: complete lines (the last one ended),
 * each a JSON object with no `timestamp`. A torn line is a write still going — conversation
 * until proven otherwise.
 */
export function isHousekeepingOnly(bytes: Buffer): boolean {
  const text = bytes.toString('utf8');
  if (!text.endsWith('\n')) return false;
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length === 0) return false;
  return lines.every((line) => {
    try {
      const record: unknown = JSON.parse(line);
      return typeof record === 'object' && record !== null && !Array.isArray(record) && !('timestamp' in record);
    } catch {
      return false;
    }
  });
}

/**
 * Put `before`'s times back on `file` when everything appended since is housekeeping.
 * Left as it is: a file gone, replaced (another identity) or shrunk since — a rewrite, not an
 * append — nothing appended, or any appended line that may be conversation. Only the bytes
 * appended since `before` are read. Returns whether the times were put back.
 *
 * A write landing between the read and the put-back would have its time overwritten; so the
 * file is measured again right after, and if it grew meanwhile its time is set to now — that
 * write may be conversation, and an old time must not stand for it.
 */
export async function keepTimesAcrossHousekeeping(file: string, before: TranscriptTimes): Promise<boolean> {
  const judged = await readTranscriptTimes(file);
  if (!judged || !sameFile(before, judged) || judged.size <= before.size) return false;
  const length = judged.size - before.size;
  const bytes = Buffer.alloc(length);
  const handle = await fs.open(file, 'r');
  try {
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(bytes, read, length - read, before.size + read);
      if (bytesRead === 0) return false;
      read += bytesRead;
    }
  } finally {
    await handle.close();
  }
  if (!isHousekeepingOnly(bytes)) return false;
  await fs.utimes(file, before.atimeSec, before.mtimeSec);
  const after = await readTranscriptTimes(file);
  if (after && (!sameFile(judged, after) || after.size !== judged.size)) {
    await fs.utimes(file, after.atimeSec, new Date());
    return false;
  }
  return true;
}

/**
 * Measures before a resident engine's close; the returned step runs after it (null: nothing
 * to keep — no transcript yet). `engineAlive` probes the engine process the close is ending
 * (null: not located); `waitForExit` false = judge only an engine already gone (a shutdown,
 * whose process ends within seconds anyway).
 */
export type CloseTimeKeeper = (
  projectSlug: string,
  sessionId: string,
  engineAlive: (() => boolean) | null,
  waitForExit: boolean,
) => Promise<(() => Promise<void>) | null>;

/**
 * The keeper the residency registry runs around every close. The housekeeping lines are
 * written while the engine exits, which is usually before the close returns (it waits up to
 * 2 s for the exit) — but an engine slower to exit (an MCP server's teardown, a user's
 * `SessionEnd` hook) is ended by the SDK later (POSIX SIGTERM at 2 s, SIGKILL at 7 s after
 * its input closes) and writes them then. So the judgment waits for the engine process to
 * end, up to `exitWaitMs` from the start of the close; an engine still there after that is
 * left as it is (judging early would put the times back before its write).
 */
export function createCloseTimeKeeper(deps: {
  transcriptPath: (projectSlug: string, sessionId: string) => string;
  exitWaitMs?: number;
  pollMs?: number;
  now?: () => number;
}): CloseTimeKeeper {
  const { transcriptPath, exitWaitMs = 7_500, pollMs = 100, now = Date.now } = deps;
  return async (projectSlug, sessionId, engineAlive, waitForExit) => {
    const file = transcriptPath(projectSlug, sessionId);
    const before = await readTranscriptTimes(file);
    if (!before) return null;
    const startedAt = now();
    return async () => {
      while (engineAlive?.()) {
        if (!waitForExit || now() - startedAt >= exitWaitMs) return;
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
      await keepTimesAcrossHousekeeping(file, before);
    };
  };
}
