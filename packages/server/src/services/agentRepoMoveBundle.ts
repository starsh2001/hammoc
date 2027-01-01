/**
 * Story BS-35 (AC2): the bundled agent-repo-move.
 *
 * The tool ships as a pinned copy of its release tag under
 * `resources/agent-repo-move/<version>/` (the WeaveDoc 0.7.8 bundling precedent) and is
 * loaded from there by file-URL dynamic import — never from npm, never from the user's
 * PATH. Its types come from the declaration file it ships (`src/index.d.mts`).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as AgentRepoMoveModule from '../../resources/agent-repo-move/0.5.12/src/index.mjs';
import { stampSettled } from '../utils/fileStamp.js';
import { onceInReadScope, outsideReadScope, withReadScope } from '../utils/readScope.js';

/** The ONE place the bundled version is pinned (the import type path above must match). */
export const AGENT_REPO_MOVE_VERSION = '0.5.12';

export type AgentRepoMove = typeof AgentRepoMoveModule;
export type {
  ApplyResult,
  MoveCode,
  MovePlan,
  MoveSummary,
  PlanNote,
  PlanOp,
  UndoProgress,
  UndoResult,
} from '../../resources/agent-repo-move/0.5.12/src/index.mjs';

const SERVER_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Folder holding the pinned copy (LICENSE, NOTICE, src/, bin/, package.json). */
export function agentRepoMoveBundleDir(): string {
  return path.join(SERVER_PACKAGE_ROOT, 'resources', 'agent-repo-move', AGENT_REPO_MOVE_VERSION);
}

let loading: Promise<AgentRepoMove> | null = null;

/** Load (once) the bundled tool. A failed load is not cached, so the next call retries. */
export function loadAgentRepoMove(): Promise<AgentRepoMove> {
  if (!loading) {
    const entry = pathToFileURL(path.join(agentRepoMoveBundleDir(), 'src', 'index.mjs')).href;
    loading = (import(entry) as Promise<AgentRepoMove>).catch((err: unknown) => {
      loading = null;
      throw err;
    });
  }
  return loading;
}

/** A journal step that moved a folder — the project folder (`move`) or a record folder (`rename`). */
export interface JournalMoveStep {
  type: 'move' | 'rename';
  from: string;
  to: string;
  /** `done` — the folder moved; `pending` — begun, how far it got is unknown. */
  state: 'done' | 'pending';
  /** A rollback or undo took it back. */
  undone: boolean;
  /** A cross-volume project move whose original is still there (its undo drops the copy). */
  sourceKept: boolean;
}

/** A journaled move that is neither done nor rolled back: interrupted, running, or half undone. */
export interface UnfinishedMove {
  id: string;
  from: string;
  to: string;
  /** Old → new slug of the project and of the projects inside it the tool knew. */
  slugPairs: Array<{ from: string; to: string }>;
  /** Its folder-moving steps, in order; `null` when the journal's steps cannot be read. */
  steps: JournalMoveStep[] | null;
  /**
   * Its backup is gone (the tool's `forget`) and no process runs it: it can never be undone, so
   * Hammoc settles its records by the steps and lets it go (`settleForgottenMoves` — verify32).
   */
  backupForgotten: boolean;
  /**
   * Hammoc has gathered a forgotten move's records to this end — the side its project folder is
   * at — and is still bringing the rest of its records there (`settleForgottenMoves` — verify36).
   * While held, that side's records are at its own slug, whatever the steps say.
   */
  gatheredSide?: 'from' | 'to';
}

/** The field Hammoc adds to a forgotten unfinished move's journal once its records are settled. */
const SETTLED_FIELD = 'hammocSettledAt';
/** The field Hammoc adds once it has gathered a forgotten move's records to one end. */
const GATHERED_FIELD = 'hammocGatheredSide';
/**
 * The field Hammoc adds to an unfinished move's journal when the project it splits is deleted
 * (RU-09.1.1 v2 #80): nothing is left for a person to finish, so it holds nothing any more.
 */
const CLOSED_FIELD = 'hammocClosedAt';

const journalCache = new Map<string, { stamp: string; move: UnfinishedMove | null; closed: boolean }>();

/**
 * Run `fn` with one shared look at the move journals (nested calls join the outer one). Work
 * `fn` starts and leaves running inherits the scope, so the look ends with `fn`: what such work
 * reads after that is read afresh.
 *
 * One look shared by everything a single read runs (a project-list scan judges every project's
 * records, ~1,200 hold checks each reading all journals — 40k stats). Scoped to that one read,
 * never across reads: a later read looks afresh, so it never misses a write that finished a move
 * before it began. Inside the scope a move finishing mid-read keeps the state the read began
 * with — as if the read had run a moment earlier. The scope is the read scope of
 * `utils/readScope` (Story 66.3), which the same read's path spellings and record holds share.
 */
export async function withJournalSnapshot<T>(fn: () => Promise<T>): Promise<T> {
  return withReadScope(fn);
}

/** Run `fn` outside any shared look — work that changes the journals reads them afresh. */
export function outsideJournalSnapshot<T>(fn: () => T): T {
  return outsideReadScope(fn);
}

/** `load()` once per key inside a {@link withJournalSnapshot} scope; outside one, every time. */
export function inJournalSnapshot<T>(key: string, load: () => Promise<T>): Promise<T> {
  return onceInReadScope(key, load);
}

function journalMoveSteps(entries: unknown): JournalMoveStep[] | null {
  if (!Array.isArray(entries)) return null;
  const steps: JournalMoveStep[] = [];
  for (const e of entries) {
    const entry = e as { type?: unknown; from?: unknown; to?: unknown; state?: unknown; undone?: unknown; method?: unknown; sourceKept?: unknown; sourceDeleted?: unknown } | null;
    if (entry?.type !== 'move' && entry?.type !== 'rename') continue;
    if (typeof entry.from !== 'string' || typeof entry.to !== 'string' || !path.isAbsolute(entry.from) || !path.isAbsolute(entry.to)) return null;
    steps.push({
      type: entry.type,
      from: entry.from,
      to: entry.to,
      state: entry.state === 'done' ? 'done' : 'pending',
      undone: entry.undone === true,
      sourceKept: entry.method === 'copy' && entry.sourceKept === true && entry.sourceDeleted !== true,
    });
  }
  return steps;
}

/**
 * Whether an undo has taken back some of a journal's steps. The tool's rollback marks each step
 * it takes back and saves the journal as it goes, but sets the status only once every step is
 * past: a `done` journal with a step taken back is an undo cut off half-way (the server stopped
 * during it, the tool's own undo interrupted or still running) — as unfinished as one that
 * ended `undo-incomplete` (RU-09.1.1 v2 verify30 new-A).
 */
function undoBegun(entries: unknown): boolean {
  return Array.isArray(entries) && entries.some((e) => (e as { undone?: unknown } | null)?.undone === true);
}

function unfinishedFrom(id: string, journal: unknown): UnfinishedMove | null {
  const j = journal as { status?: unknown; meta?: { from?: unknown; to?: unknown; slug?: unknown; mapping?: { slugPairs?: unknown } }; entries?: unknown; backupForgotten?: unknown; [SETTLED_FIELD]?: unknown; [GATHERED_FIELD]?: unknown } | null;
  if (j?.status === 'rolled-back' || (j?.status === 'done' && !undoBegun(j.entries))) return null;
  if (isClosedJournal(j)) return null; // its project was deleted: let go (#80)
  const backupForgotten = j?.backupForgotten === true && j.status !== 'in-progress';
  if (backupForgotten && typeof j?.[SETTLED_FIELD] === 'string') return null; // settled by Hammoc: let go
  const from = j?.meta?.from;
  const to = j?.meta?.to;
  if (typeof from !== 'string' || typeof to !== 'string') return null; // names no paths: nothing to hold
  const pairs: Array<{ from: string; to: string }> = [];
  for (const p of [j?.meta?.slug, ...(Array.isArray(j?.meta?.mapping?.slugPairs) ? j.meta.mapping.slugPairs : [])]) {
    const pair = p as { from?: unknown; to?: unknown } | null;
    if (typeof pair?.from === 'string' && typeof pair.to === 'string') pairs.push({ from: pair.from, to: pair.to });
  }
  const gathered = j?.[GATHERED_FIELD];
  return {
    id,
    from: path.resolve(from),
    to: path.resolve(to),
    slugPairs: pairs,
    steps: journalMoveSteps(j?.entries),
    backupForgotten,
    ...(backupForgotten && (gathered === 'from' || gathered === 'to') ? { gatheredSide: gathered } : {}),
  };
}

/**
 * Mark a forgotten unfinished move settled — its records are where its project folder is, owned
 * by that path — so it holds nothing any more ({@link unfinishedMoves} skips it). The tool keeps
 * fields it does not know when it saves a journal again; should one of its saves drop the mark,
 * the settle runs again and finds nothing left to do.
 */
export async function markForgottenMoveSettled(home: string, id: string): Promise<void> {
  await markJournal(home, id, SETTLED_FIELD, new Date().toISOString());
}

function isClosedJournal(journal: unknown): boolean {
  return typeof (journal as Record<string, unknown> | null)?.[CLOSED_FIELD] === 'string';
}

/**
 * Close an unfinished move whose project was deleted (RU-09.1.1 v2 #80): its two ends were one
 * project's split records, and with the project gone no one is left to undo it — a folder deleted
 * with it can never be put back, and an undo of a project removed from the list would bring back
 * records the delete removed. Closed, it holds nothing ({@link unfinishedMoves} and
 * {@link closedMoveIds} skip it), as a settled forgotten move holds nothing. The tool keeps fields
 * it does not know when it saves a journal again.
 */
export async function markMoveClosed(home: string, id: string): Promise<void> {
  await markJournal(home, id, CLOSED_FIELD, new Date().toISOString());
}

/** Mark a forgotten unfinished move's records gathered to `side` ({@link UnfinishedMove.gatheredSide}). */
export async function markForgottenMoveGathered(home: string, id: string, side: 'from' | 'to'): Promise<void> {
  await markJournal(home, id, GATHERED_FIELD, side);
}

async function markJournal(home: string, id: string, field: string, value: string): Promise<void> {
  if (!/^[\w.-]+$/.test(id)) return;
  const file = path.join(home, '.agent-repo-move', 'journal', id, 'journal.json');
  const journal = JSON.parse(await fs.readFile(file, 'utf-8')) as Record<string, unknown>;
  journal[field] = value;
  const tmp = `${file}.${process.pid}.${Date.now()}.hammoc.tmp`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(journal, null, 2)}\n`, 'utf-8');
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.unlink(tmp).catch(() => { /* never written */ });
    throw err;
  }
}

/**
 * Whether a journaled move moved the project folder itself — false for a records-only move (the
 * tool's `alreadyMoved`, whose undo takes only the records back); null when the journal cannot be
 * read.
 */
export async function journalMovedProjectFolder(home: string, id: string): Promise<boolean | null> {
  const journal = await readJournal(home, id);
  const steps = journal && journalMoveSteps(journal.entries);
  return steps ? steps.some((s) => s.type === 'move') : null;
}

/**
 * The slug pairs of a journaled move's plan — whose records it took, which an undo takes back: the
 * undo has no plan of its own. Null when the journal cannot be read or kept none.
 */
export async function journalSlugPairs(home: string, id: string): Promise<Array<{ from: string; to: string }> | null> {
  const pairs = (await readJournal(home, id))?.meta?.mapping?.slugPairs;
  return Array.isArray(pairs) ? pairs.filter((p): p is { from: string; to: string } => typeof p?.from === 'string' && typeof p?.to === 'string') : null;
}

/**
 * The project folders a journaled move really renamed or merged away, as folder names (old →
 * the one it went into) — its undo's own pairs. Unlike {@link journalSlugPairs} it holds no name
 * the tool only added in case such a folder existed. Null when the journal cannot be read or
 * kept none (one written before the tool kept them).
 */
export async function journalFolderPairs(home: string, id: string): Promise<Array<{ from: string; to: string }> | null> {
  const pairs = (await readJournal(home, id))?.meta?.mapping?.dirPairs;
  if (!Array.isArray(pairs)) return null;
  const name = (dir: string) => dir.split(/[\\/]/).filter(Boolean).pop() ?? '';
  return pairs
    .filter((p): p is { from: string; to: string } => typeof p?.from === 'string' && typeof p?.to === 'string')
    .map((p) => ({ from: name(p.from), to: name(p.to) }))
    .filter((p) => p.from !== '' && p.to !== '');
}

/**
 * The files a finished move rewrote — its done `replace` steps — each with the mtime it had just
 * before, as the journal in `journalDir` (the apply result's) recorded it. Empty when unreadable.
 */
export async function journalRewrites(journalDir: string): Promise<Array<{ target: string; mtime: Date }>> {
  let entries: unknown;
  try {
    entries = (JSON.parse(await fs.readFile(path.join(journalDir, 'journal.json'), 'utf-8')) as { entries?: unknown }).entries;
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const rewrites: Array<{ target: string; mtime: Date }> = [];
  for (const e of entries) {
    const entry = e as { type?: unknown; state?: unknown; target?: unknown; times?: { mtime?: unknown } } | null;
    if (entry?.type !== 'replace' || entry.state !== 'done' || typeof entry.target !== 'string' || typeof entry.times?.mtime !== 'string') continue;
    const mtime = new Date(entry.times.mtime);
    if (!Number.isNaN(mtime.getTime())) rewrites.push({ target: entry.target, mtime });
  }
  return rewrites;
}

async function readJournal(home: string, id: string): Promise<{ entries?: unknown; meta?: { mapping?: { slugPairs?: unknown; dirPairs?: unknown } } } | null> {
  if (!/^[\w.-]+$/.test(id)) return null;
  try {
    return JSON.parse(await fs.readFile(path.join(home, '.agent-repo-move', 'journal', id, 'journal.json'), 'utf-8')) as { entries?: unknown };
  } catch {
    return null;
  }
}

/**
 * Every journaled move agent-repo-move has not finished — the state a person still has to undo
 * from the project list (RU-09.1.1 v2 #34 · verify29). Read from the tool's own journal files
 * (`<home>/.agent-repo-move/journal/<id>/journal.json`, the ones its rollback reads and marks):
 * the tool lists no journal's steps, and its listing sizes every unfinished move's backup. A
 * journal file is parsed again only when it changed (each call looks at every file afresh — a
 * look shared with an earlier call could miss the write that just finished a move). One that
 * cannot be read names nothing.
 */
export async function unfinishedMoves(home: string): Promise<UnfinishedMove[]> {
  return (await journalViews(home)).map((v) => v.move).filter((m): m is UnfinishedMove => m !== null);
}

/** The ids of the moves Hammoc closed as their project was deleted ({@link markMoveClosed}). */
export async function closedMoveIds(home: string): Promise<Set<string>> {
  return new Set((await journalViews(home)).filter((v) => v.closed).map((v) => v.id));
}

/**
 * The move journals as this read sees them — each journal's id with its file's stamp — in one
 * value: a later read whose value differs knows a move began, ended or changed (Story 66.3 —
 * what a reused project-list entry is checked against). One look per read, shared with the rest
 * of the read. Null while a journal changed too recently for its stamp to be trusted
 * ({@link stampSettled}): nothing made of the journals then is kept.
 */
export async function journalsStamp(home: string): Promise<string | null> {
  const views = await journalViews(home);
  return views.every((v) => v.settled) ? views.map((v) => `${v.id}@${v.stamp}`).join('|') : null;
}

interface JournalView {
  id: string;
  /** The journal file's `mtimeMs:size` when it was looked at. */
  stamp: string;
  /** Whether the stamp can be trusted ({@link stampSettled}). */
  settled: boolean;
  move: UnfinishedMove | null;
  closed: boolean;
}

async function journalViews(home: string): Promise<JournalView[]> {
  const root = path.join(home, '.agent-repo-move', 'journal');
  return inJournalSnapshot(`views\0${root}`, () => readJournalViews(root));
}

async function readJournalViews(root: string): Promise<JournalView[]> {
  const ids = (await fs.readdir(root).catch(() => [] as string[])).filter((id) => /^[\w.-]+$/.test(id)).sort();
  const views = await Promise.all(ids.map(async (id) => {
    const file = path.join(root, id, 'journal.json');
    let stamp: string;
    let settled: boolean;
    try {
      const lookedAt = Date.now();
      const st = await fs.stat(file);
      stamp = `${st.mtimeMs}:${st.size}`;
      settled = stampSettled(st.mtimeMs, lookedAt);
    } catch {
      return null;
    }
    const key = `${root}\0${id}`;
    let cached = journalCache.get(key);
    // A journal changed too recently for its stamp to be trusted is read at every look and not kept.
    if (!settled || cached?.stamp !== stamp) {
      let move: UnfinishedMove | null = null;
      let closed = false;
      try {
        const journal = JSON.parse(await fs.readFile(file, 'utf-8')) as unknown;
        move = unfinishedFrom(id, journal);
        closed = isClosedJournal(journal);
      } catch { /* broken: names nothing */ }
      cached = { stamp, move, closed };
      if (settled) journalCache.set(key, cached);
      else journalCache.delete(key);
    }
    return { id, stamp, settled, move: cached.move, closed: cached.closed };
  }));
  return views.filter((v): v is JournalView => v !== null);
}
