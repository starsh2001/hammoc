/**
 * Where the engine fallback sent each conversation's failed messages (SR-D v2 #5) —
 * one file per failed session under `<Hammoc home>/.hammoc/session-handoffs/`, kept
 * the way the last turn error card is (lastTurnErrorStore): it survives leaving the
 * conversation and a server restart.
 *
 * The fallback tells only the screens viewing the conversation at that moment (they
 * follow the message to the new conversation). A screen that was asleep, another
 * device, or one opened later saw only the failed turn and sent the same message
 * again — the work the other engine was already doing. The history of the failed
 * conversation shows these records as "moved to" notices at the moment each message
 * moved (sessionBufferManager), so every screen that opens it sees where it went.
 * Unlike the error card, a record stays: it is part of what happened in the
 * conversation.
 *
 * Every operation on a session runs after the earlier ones, and a read waits for
 * them too, so a read never misses a move already recorded.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EngineProvider } from '@hammoc/shared';
import { createLogger } from '../utils/logger.js';

const log = createLogger('sessionHandoffStore');

/** Top-level entry of `~/.hammoc` (named in backupPlan's GLOBAL_BACKUP_ENTRIES). */
export const SESSION_HANDOFFS_DIR = 'session-handoffs';

/** The newest moves kept per conversation — one failing over and over says nothing more. */
export const SESSION_HANDOFFS_MAX = 50;

/** One message the engine fallback moved out of a conversation. */
export interface SessionHandoffRecord {
  /** ISO 8601 — when it moved; places the notice in the failed conversation's history. */
  at: string;
  fromProvider: EngineProvider;
  toProvider: EngineProvider;
  toSessionId: string;
  /** limit = a usage/rate limit; error = another engine failure */
  reason: 'limit' | 'error';
}

function storeDir(): string {
  const override = process.env.HAMMOC_HOME_OVERRIDE;
  const home = override && override.length > 0 ? override : os.homedir();
  return path.join(home, '.hammoc', SESSION_HANDOFFS_DIR);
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

const isProvider = (v: unknown): v is EngineProvider => v === 'claude' || v === 'codex';

function validRecords(parsed: unknown): SessionHandoffRecord[] {
  if (!Array.isArray(parsed)) return [];
  const out: SessionHandoffRecord[] = [];
  for (const r of parsed as Array<Partial<SessionHandoffRecord> | null>) {
    if (r && typeof r.at === 'string' && typeof r.toSessionId === 'string'
      && isProvider(r.fromProvider) && isProvider(r.toProvider)
      && (r.reason === 'limit' || r.reason === 'error')) {
      out.push({ at: r.at, fromProvider: r.fromProvider, toProvider: r.toProvider, toSessionId: r.toSessionId, reason: r.reason });
    }
  }
  return out;
}

/** The file's records; missing ⇒ none. Throws other read failures. */
async function readFile(file: string): Promise<SessionHandoffRecord[]> {
  try {
    return validRecords(JSON.parse(await fs.readFile(file, 'utf-8')));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** Replace the file with `records` (the newest SESSION_HANDOFFS_MAX). Run inside `serialized`. */
async function writeRecords(file: string, records: SessionHandoffRecord[]): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Whole-file replace (temp + rename): a reader never sees it half written. One
  // writer per session at a time (serialized), so the temp name needs no more.
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(records.slice(-SESSION_HANDOFFS_MAX)), 'utf-8');
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.unlink(tmp).catch(() => { /* never written */ });
    throw err;
  }
}

export const sessionHandoffStore = {
  /** A failed message of `sessionId` moved. Resolves once written; never throws (failures are logged). */
  async remember(sessionId: string, record: SessionHandoffRecord): Promise<void> {
    const file = fileFor(sessionId);
    if (!file) return;
    await serialized(sessionId, async () => {
      // A broken file is replaced by the new record — its old records are unreadable anyway.
      const records = await readFile(file).catch(() => []);
      await writeRecords(file, [...records, record]);
    }).catch((err) => log.warn(`failed to record a moved message of ${sessionId}: ${messageOf(err)}`));
  },

  /**
   * The conversation's id was confirmed (a stream rekey — a Codex first send that failed
   * before its thread, RU-01.2.1 v2 #38): its records follow it, where the history reads
   * them. Written to the new id before they leave the old one, so a failed write leaves
   * them where they were. Never throws (failures are logged).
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
        await writeRecords(to, [...existing, ...moving].sort((a, b) => a.at.localeCompare(b.at)));
      });
      const moved = new Set(moving.map((r) => JSON.stringify(r)));
      await serialized(fromSessionId, async () => {
        const left = (await readFile(from)).filter((r) => !moved.has(JSON.stringify(r)));
        if (left.length > 0) await writeRecords(from, left);
        else await fs.unlink(from).catch((err) => { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; });
      });
    } catch (err) {
      log.warn(`failed to move the moved messages of ${fromSessionId} to ${toSessionId}: ${messageOf(err)}`);
    }
  },

  /**
   * The session was deleted — its records go with it (RU-09.1.2 v2 #30). Resolves once the
   * file is gone; never throws (failures are logged).
   */
  async forget(sessionId: string): Promise<void> {
    const file = fileFor(sessionId);
    if (!file) return;
    await serialized(sessionId, async () => {
      try {
        await fs.unlink(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }).catch((err) => log.warn(`failed to forget the moved messages of ${sessionId}: ${messageOf(err)}`));
  },

  /** The session's moved messages, oldest first. Never throws. */
  async read(sessionId: string): Promise<SessionHandoffRecord[]> {
    const file = fileFor(sessionId);
    if (!file) return [];
    try {
      return await serialized(sessionId, () => readFile(file));
    } catch (err) {
      log.warn(`failed to read the moved messages of ${sessionId}: ${messageOf(err)}`);
      return [];
    }
  },
};
