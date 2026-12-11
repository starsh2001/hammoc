/**
 * The error card each session's latest turn ended on — one file per session
 * under `<Hammoc home>/.hammoc/last-turn-errors/`, kept the way the prompt
 * draft is: it survives leaving the conversation and a server restart, and
 * goes away when the session's next turn starts.
 *
 * The transcript never holds these cards (a usage-limit notice is recorded as
 * an ordinary assistant line, Hammoc's own errors not at all), so without this
 * a viewer who left the conversation — or was never in it when the turn died —
 * came back to no sign that the session stopped on an error.
 *
 * Every operation on a session runs after the earlier ones, and a read waits
 * for them too, so a read never returns a card the next turn already cleared.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ResultErrorCard } from '@hammoc/shared';
import { createLogger } from '../utils/logger.js';

const log = createLogger('lastTurnErrorStore');

/** Top-level entry of `~/.hammoc` (named in backupPlan's GLOBAL_BACKUP_ENTRIES). */
export const LAST_TURN_ERRORS_DIR = 'last-turn-errors';

function storeDir(): string {
  const override = process.env.HAMMOC_HOME_OVERRIDE;
  const home = override && override.length > 0 ? override : os.homedir();
  return path.join(home, '.hammoc', LAST_TURN_ERRORS_DIR);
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

export const lastTurnErrorStore = {
  /** The session's latest turn ended on this card. Fire-and-forget; failures are logged. */
  remember(sessionId: string, card: ResultErrorCard): void {
    const file = fileFor(sessionId);
    if (!file) return;
    serialized(sessionId, async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify(card), 'utf-8');
    }).catch((err) => log.warn(`failed to record the last turn error of ${sessionId}: ${messageOf(err)}`));
  },

  /**
   * A new turn started, or the session was deleted — it no longer stands on that card.
   * Callers may fire and forget; the promise settles once the file is gone and never rejects
   * (failures are logged).
   */
  forget(sessionId: string): Promise<void> {
    const file = fileFor(sessionId);
    if (!file) return Promise.resolve();
    return serialized(sessionId, async () => {
      try {
        await fs.unlink(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }).catch((err) => log.warn(`failed to clear the last turn error of ${sessionId}: ${messageOf(err)}`));
  },

  /** The card the session's latest turn ended on, or null. Never throws. */
  async read(sessionId: string): Promise<ResultErrorCard | null> {
    const file = fileFor(sessionId);
    if (!file) return null;
    try {
      return await serialized(sessionId, async () => {
        const card = JSON.parse(await fs.readFile(file, 'utf-8')) as Partial<ResultErrorCard> | null;
        return typeof card?.subtype === 'string' && typeof card.result === 'string' ? (card as ResultErrorCard) : null;
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`failed to read the last turn error of ${sessionId}: ${messageOf(err)}`);
      }
      return null;
    }
  },
};
