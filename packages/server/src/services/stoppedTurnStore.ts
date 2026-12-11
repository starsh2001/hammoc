/**
 * The turns a person stopped, per conversation (RU-08 v2 #43 · #44 · #45, owner answer
 * Q65 ⓑ) — one file per session under `<Hammoc home>/.hammoc/stopped-turns/`, kept the
 * way the engine-fallback moves are (sessionHandoffStore).
 *
 * The turn end knows a person stopped the turn (classifyTurnOutcome) and holds the text
 * the screen showed, but the history every screen is rebuilt from is the engine's own
 * record, and three stops leave it short: a Codex record writes an answer only once it is
 * complete (the stopped answer's text is not there), a stop that closes the engine (a
 * steer was still queued — BS-32) writes no stop marker, and a turn stopped before the
 * model took the interjected message leaves only the empty turn's filler. A record here
 * is what the reload merges back (sessionBufferManager.withStoppedTurns): the stop card,
 * and the text the record does not hold. The engine records themselves are never touched.
 * Since a record here means a person stopped the turn, its card says so ("canceled by
 * user") rather than the neutral word a timeout's card keeps (RU-08 v2 #46, owner answer Q69 ⓑ).
 *
 * Like a moved message, a record stays: it is part of what happened in the conversation
 * (a later turn does not clear it). No cap — it grows by one per stop a person made, and
 * its text is no larger than what that screen showed.
 *
 * Every operation on a session runs after the earlier ones, and a read waits for them
 * too, so the turn end's own reload sees the record it wrote just before.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../utils/logger.js';

const log = createLogger('stoppedTurnStore');

/** Top-level entry of `~/.hammoc` (named in backupPlan's GLOBAL_BACKUP_ENTRIES). */
export const STOPPED_TURNS_DIR = 'stopped-turns';

/** One turn a person stopped. */
export interface StoppedTurnRecord {
  /** ISO 8601 — when the turn's stream started; the turn's first record entry is at or after it. */
  startedAt: string;
  /** ISO 8601 — when the turn end began (before the record is re-read). */
  endedAt: string;
  /**
   * The text blocks the turn showed live, in order — absent when the live text is no
   * match for the record's (a screen-scraped CLI stream's provisional body).
   */
  texts?: string[];
}

function storeDir(): string {
  const override = process.env.HAMMOC_HOME_OVERRIDE;
  const home = override && override.length > 0 ? override : os.homedir();
  return path.join(home, '.hammoc', STOPPED_TURNS_DIR);
}

/** The session's file, or null for an id that cannot name one (path constructs) —
 *  the prompt-history id rule: UUIDs and engine thread ids pass. */
function fileFor(sessionId: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId) || sessionId.includes('..')) return null;
  return path.join(storeDir(), `${sessionId}.json`);
}

const pending = new Map<string, Promise<void>>();

/** Run `op` once the session's earlier operations have settled. */
function serialized<T>(sessionId: string, op: () => Promise<T>): Promise<T> {
  const next = (pending.get(sessionId) ?? Promise.resolve()).then(op);
  const settled = next.then(() => undefined, () => undefined);
  pending.set(sessionId, settled);
  void settled.then(() => {
    if (pending.get(sessionId) === settled) pending.delete(sessionId);
  });
  return next;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function validRecords(parsed: unknown): StoppedTurnRecord[] {
  if (!Array.isArray(parsed)) return [];
  const out: StoppedTurnRecord[] = [];
  for (const r of parsed as Array<Partial<StoppedTurnRecord> | null>) {
    if (r && typeof r.startedAt === 'string' && typeof r.endedAt === 'string') {
      const texts = Array.isArray(r.texts) ? r.texts.filter((t): t is string => typeof t === 'string') : undefined;
      out.push({ startedAt: r.startedAt, endedAt: r.endedAt, ...(texts && { texts }) });
    }
  }
  return out;
}

/** The file's records; missing ⇒ none. Throws other read failures. */
async function readFile(file: string): Promise<StoppedTurnRecord[]> {
  try {
    return validRecords(JSON.parse(await fs.readFile(file, 'utf-8')));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** Replace the file with `records`. Run inside `serialized`. */
async function writeRecords(file: string, records: StoppedTurnRecord[]): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Whole-file replace (temp + rename): a reader never sees it half written. One
  // writer per session at a time (serialized), so the temp name needs no more.
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(records), 'utf-8');
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.unlink(tmp).catch(() => { /* never written */ });
    throw err;
  }
}

export const stoppedTurnStore = {
  /** A person stopped a turn of `sessionId`. Resolves once written; never throws (failures are logged). */
  async remember(sessionId: string, record: StoppedTurnRecord): Promise<void> {
    const file = fileFor(sessionId);
    if (!file) return;
    await serialized(sessionId, async () => {
      // A broken file is replaced by the new record — its old records are unreadable anyway.
      const records = await readFile(file).catch(() => []);
      await writeRecords(file, [...records, record]);
    }).catch((err) => log.warn(`failed to record a stopped turn of ${sessionId}: ${messageOf(err)}`));
  },

  /**
   * The conversation's id was confirmed (a stream rekey — a Codex first turn stopped
   * before its thread): its records follow it, where the history reads them. Written to
   * the new id before they leave the old one, so a failed write leaves them where they
   * were. Never throws (failures are logged).
   */
  async move(fromSessionId: string, toSessionId: string): Promise<void> {
    const from = fileFor(fromSessionId);
    const to = fileFor(toSessionId);
    if (!from || !to || from === to) return;
    try {
      const moving = await serialized(fromSessionId, () => readFile(from));
      if (moving.length === 0) return;
      await serialized(toSessionId, async () => {
        const existing = await readFile(to).catch(() => []);
        await writeRecords(to, [...existing, ...moving].sort((a, b) => a.startedAt.localeCompare(b.startedAt)));
      });
      const moved = new Set(moving.map((r) => JSON.stringify(r)));
      await serialized(fromSessionId, async () => {
        const left = (await readFile(from)).filter((r) => !moved.has(JSON.stringify(r)));
        if (left.length > 0) await writeRecords(from, left);
        else await fs.unlink(from).catch((err) => { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; });
      });
    } catch (err) {
      log.warn(`failed to move the stopped turns of ${fromSessionId} to ${toSessionId}: ${messageOf(err)}`);
    }
  },

  /** The session was deleted — its records go with it. Never throws (failures are logged). */
  async forget(sessionId: string): Promise<void> {
    const file = fileFor(sessionId);
    if (!file) return;
    await serialized(sessionId, async () => {
      try {
        await fs.unlink(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }).catch((err) => log.warn(`failed to forget the stopped turns of ${sessionId}: ${messageOf(err)}`));
  },

  /** The session's stopped turns, oldest first. Never throws. */
  async read(sessionId: string): Promise<StoppedTurnRecord[]> {
    const file = fileFor(sessionId);
    if (!file) return [];
    try {
      return await serialized(sessionId, () => readFile(file));
    } catch (err) {
      log.warn(`failed to read the stopped turns of ${sessionId}: ${messageOf(err)}`);
      return [];
    }
  },
};
