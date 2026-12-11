// Every change made by `apply` is journaled *before* it happens (state
// "pending", then "done"), with the original kept as a backup. Rollback reads
// the file system to see how far each step got, so it is safe after a crash,
// can be retried, and never restores a backup over changes made after the move
// (those files get their paths rewritten back instead).
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CODES, MoveError, codeForError } from './errors.mjs';
import { atomicWriteJson, exists, hashFile, movePath, reachable, renameRetry, sizeOf, transformLinesToTemp } from './fsx.mjs';
import { eqPath, isInside, pointsAt } from './paths.mjs';
import { compose, createPathRewriter, createSlugRewriter, createTokenRewriter } from './rewriter.mjs';

export function journalRoot(home) {
  return path.join(home, '.agent-repo-move', 'journal');
}

export async function createJournal(home, meta) {
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const root = path.join(journalRoot(home), id);
  // pid/host let a later run tell a crashed apply ("interrupted") from one still running.
  const journal = { id, root, meta: { ...meta, pid: process.pid, host: os.hostname() }, status: 'in-progress', entries: [] };
  try {
    await fsp.mkdir(path.join(root, 'backup'), { recursive: true });
    await saveJournal(journal);
  } catch (e) {
    throw new MoveError(`Cannot create the journal under ${journalRoot(home)}: ${e.message}`, { code: codeForError(e, { fallback: CODES.JOURNAL_CREATE_FAILED }), path: root, cause: e });
  }
  return journal;
}

export async function saveJournal(journal) {
  const { root, ...rest } = journal;
  await atomicWriteJson(path.join(root, 'journal.json'), rest);
}

export function backupPathFor(journal, original) {
  const n = String(journal.entries.length).padStart(5, '0');
  return path.join(journal.root, 'backup', `${n}-${path.basename(original)}`);
}

export async function begin(journal, entry) {
  entry.state = 'pending';
  journal.entries.push(entry);
  await saveJournal(journal);
  return entry;
}

export async function finish(journal, entry, extra = {}) {
  Object.assign(entry, extra, { state: 'done' });
  await saveJournal(journal);
}

const UNDOABLE = new Set(['done', 'rollback-incomplete', 'undo-incomplete']);

function pidAlive(pid) {
  if (!pid) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** An apply whose process is gone (crash, kill, power loss) before it finished or rolled back. */
export function isInterrupted(journal) {
  if (journal.status !== 'in-progress') return false;
  // A journal written on another machine (shared home) cannot be probed; treat it as running.
  if (journal.meta?.host && journal.meta.host !== os.hostname()) return false;
  return !pidAlive(journal.meta?.pid);
}

export function isUndoable(journal) {
  if (journal.backupForgotten) return false;
  return UNDOABLE.has(journal.status) || isInterrupted(journal);
}

async function readJournalFile(base, id) {
  try {
    return JSON.parse(await fsp.readFile(path.join(base, id, 'journal.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function journalIds(base) {
  return (await fsp.readdir(base).catch(() => [])).sort();
}

export async function loadJournal(home, id) {
  const base = journalRoot(home);
  let target = id;
  if (!target) {
    const names = await journalIds(base);
    for (let i = names.length - 1; i >= 0; i--) {
      const j = await readJournalFile(base, names[i]);
      if (j && isUndoable(j)) {
        target = names[i];
        break;
      }
    }
    if (!target) throw new MoveError('No move found to undo.', { code: CODES.NO_MOVE_TO_UNDO });
  }
  // Ids are directory names; refuse anything that could step outside the journal folder.
  if (!/^[\w.-]+$/.test(target)) throw new MoveError(`No journal "${target}".`, { code: CODES.JOURNAL_NOT_FOUND, journalId: target });
  const data = await readJournalFile(base, target);
  if (!data) throw new MoveError(`No journal "${target}" under ${base}.`, { code: CODES.JOURNAL_NOT_FOUND, journalId: target });
  return { ...data, root: path.join(base, target) };
}

/** Summary of one journal, as listed by listMoves. */
export async function describeJournal(journal) {
  const interrupted = isInterrupted(journal);
  let backupBytes = 0;
  if (!journal.backupForgotten) {
    backupBytes = typeof journal.meta?.backupBytes === 'number' && journal.status === 'done' ? journal.meta.backupBytes : await sizeOf(path.join(journal.root, 'backup'));
  }
  return {
    id: journal.id,
    from: journal.meta?.from,
    to: journal.meta?.to,
    // Journaled since 0.5.5; an older journal has none.
    fromEngine: journal.meta?.fromEngine ?? null,
    toEngine: journal.meta?.toEngine ?? null,
    // Journaled since 0.5.7, for a move whose two spellings of the folder came to one destination only.
    pathPairs: Array.isArray(journal.meta?.mapping?.pathPairs) ? journal.meta.mapping.pathPairs : null,
    status: journal.status,
    startedAt: journal.meta?.startedAt ?? null,
    finishedAt: journal.meta?.finishedAt ?? null,
    undoneAt: journal.undoneAt ?? null,
    slug: journal.meta?.slug ?? null,
    backupBytes,
    backupForgotten: Boolean(journal.backupForgotten),
    undoable: isUndoable(journal),
    interrupted,
  };
}

export async function listJournals(home) {
  const base = journalRoot(home);
  const out = [];
  for (const id of await journalIds(base)) {
    const data = await readJournalFile(base, id);
    if (!data) continue;
    out.push(await describeJournal({ ...data, root: path.join(base, id) }));
  }
  return out;
}

/** A rewriter taking the path `from` (and what is under it) to `to`; null when there is nothing to take (no path, the same one, a root). */
function pathBack(from, to, m) {
  if (typeof from !== 'string' || typeof to !== 'string' || from === to) return null;
  try {
    return createPathRewriter({ from, to, caseInsensitive: m.ci, lenient: m.lenient });
  } catch {
    return null;
  }
}

/**
 * The real path after the move taken back to the real path before it (RU-09.1.1 #48): the move
 * writes a path reached only by the real one as the real one, and an engine working in the moved
 * folder records it so too. Null for a journal from before 0.5.5 (no real paths kept, undone as
 * before), records renamed in place (nothing moved), and a root (no path to rewrite).
 */
function realPathBack(meta, m) {
  return pathBack(meta.toEngine, meta.fromEngine, m);
}

/**
 * Path rewrites that take a moved file back to the old locations.
 *
 * Where the move took the two spellings of the folder to one destination — `<from>` given through
 * a link, its real path, and no link on the way to `<to>` — it wrote both the same, so the text
 * no longer tells them apart: the journal keeps the spelling each project path the records gave
 * had (`mapping.pathPairs`, since 0.5.7 — RU-09.1.1 #48). A path goes back by the first pair whose
 * destination is it or holds it (the deepest come first), and one no pair holds — written after
 * the move by an engine working in the folder, which records the real path — to the real path the
 * folder had. Otherwise <to> goes back to <from>, then the real path after the move to the real
 * path before it; a journal from before 0.5.7 keeps no pairs and is undone so (where both came to
 * one path, as <from> was given), and one from before 0.5.5 keeps no real paths either.
 *
 * A folder name goes back only where the move changed it: the fields the journal names
 * (`mapping.slugFields`, since 0.5.9) and paths to the Claude project folder. A journal from before
 * 0.5.9 changed the name as a word anywhere in a Hammoc record, and is taken back the same way.
 */
export function reverseTransform(meta) {
  const m = meta.mapping;
  if (!m) return null;
  const rws = [];
  const namesBack = (m.slugPairs || []).map((p) => ({ from: p.to, to: p.from }));
  if (!Array.isArray(m.slugFields)) for (const p of namesBack) rws.push(createTokenRewriter({ ...p, caseInsensitive: m.ci }));
  else if (namesBack.length) rws.push(createSlugRewriter({ fields: m.slugFields, pairs: namesBack, caseInsensitive: m.ci }));
  for (const d of m.dirPairs || []) rws.push(createPathRewriter({ from: d.to, to: d.from, caseInsensitive: m.ci }));
  if (Array.isArray(m.pathPairs)) {
    for (const p of m.pathPairs) rws.push(pathBack(p?.to, p?.from, m));
    const real = typeof meta.fromEngine === 'string' ? meta.fromEngine : meta.from;
    rws.push(pathBack(meta.to, real, m));
    if (meta.toEngine !== meta.to) rws.push(pathBack(meta.toEngine, real, m));
    return compose(...rws);
  }
  // Records renamed in place (the same path) have no path to take back.
  if (meta.to !== meta.from) rws.push(createPathRewriter({ from: meta.to, to: meta.from, caseInsensitive: m.ci, lenient: m.lenient }));
  // After the pair above, as the move put <from> as given before the real path: where both came to
  // one path (no link on the way to <to>), it goes back as <from> was given.
  rws.push(realPathBack(meta, m));
  return compose(...rws);
}

async function restoreFile(backup, target) {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  try {
    await renameRetry(backup, target);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fsp.copyFile(backup, target);
    await fsp.rm(backup, { force: true });
  }
}

async function undoSqlite(entry) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(entry.file);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    const read = db.prepare(`SELECT "${entry.column}" AS v FROM "${entry.table}" WHERE rowid = ?`);
    const write = db.prepare(`UPDATE "${entry.table}" SET "${entry.column}" = ? WHERE rowid = ?`);
    for (const row of entry.rows || []) {
      // Only revert values that still hold what we wrote (a reused rowid holds something else).
      const current = read.get(row.rowid);
      if (current && current.v === row.new) write.run(row.old, row.rowid);
    }
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // not in a transaction
    }
    throw new MoveError(e.message, { code: /locked|busy/i.test(e.message) ? CODES.CODEX_DB_LOCKED : CODES.CODEX_DB_FAILED, path: entry.file, cause: e });
  } finally {
    db.close();
  }
}

async function undoReplace(entry, reverse, notes) {
  if (!(await exists(entry.backup))) return; // the swap never happened (or was compensated)
  if (!(await exists(entry.target))) {
    await restoreFile(entry.backup, entry.target);
  } else if (entry.writtenHash && (await hashFile(entry.target)) !== entry.writtenHash) {
    // Changed after the move (a resumed session, new settings): keep those
    // changes and only take the paths back; the pre-move backup stays in the journal.
    if (!reverse) throw new MoveError('changed since the move and no reverse mapping is recorded', { code: CODES.UNDO_STEP_FAILED, path: entry.target });
    const { tmp, count } = await transformLinesToTemp(entry.target, reverse);
    if (count) {
      const st = await fsp.stat(entry.target);
      await fsp.chmod(tmp, st.mode & 0o7777).catch(() => {});
      await renameRetry(tmp, entry.target);
    } else {
      await fsp.rm(tmp, { force: true });
    }
    notes.push({ code: CODES.KEPT_LATER_CHANGES, path: entry.target });
    return;
  } else {
    await restoreFile(entry.backup, entry.target);
  }
  if (entry.times) await fsp.utimes(entry.target, new Date(entry.times.atime), new Date(entry.times.mtime)).catch(() => {});
}

/**
 * The name an entry has on disk when `a` and `b` are two spellings of that one entry — a rename
 * that only changed case, on a file system that ignores case (Windows, macOS by default) — or
 * null. Where case counts, two such paths are two entries, or one of them is missing.
 */
async function caseTwin(a, b) {
  if (a === b || a.toLowerCase() !== b.toLowerCase()) return null;
  const [sa, sb] = await Promise.all([a, b].map((p) => fsp.lstat(p, { bigint: true }).catch(() => null)));
  if (!sa || !sb || sa.dev !== sb.dev || sa.ino !== sb.ino) return null;
  const name = path.basename(b).toLowerCase();
  const hits = (await fsp.readdir(path.dirname(b)).catch(() => [])).filter((n) => n.toLowerCase() === name);
  return hits.length === 1 ? hits[0] : null;
}

/** The real paths a journal kept for the folder it moved, before and after (since 0.5.5); null for an older journal. */
function realEnds(meta) {
  const fromEngine = meta?.fromEngine;
  const toEngine = meta?.toEngine;
  return typeof fromEngine === 'string' && typeof toEngine === 'string' ? { fromEngine, toEngine } : null;
}

/**
 * Whether the path `given` still leads where the folder was (`real`): it is that path, or its
 * parent — the links on the way followed — is the folder's real parent. Once a link on the way is
 * removed (or pointed elsewhere) it leads nowhere, or to another place.
 */
async function stillLeads(given, real, ci) {
  if (eqPath(given, real, ci)) return true;
  const parent = path.dirname(given);
  if (!(await reachable(parent))) return false;
  try {
    return eqPath(pointsAt(parent, process.platform), path.dirname(real), ci);
  } catch {
    return false;
  }
}

/**
 * Where undo finds the folder a move moved, and where it takes it back to (RU-09.1.1 #53). `at`:
 * the destination as given, or — that spelling reaching nothing, a link on the way to it removed
 * — where the move really put the folder (`toEngine`); null when it is at neither. `back`: the
 * origin as given while it still leads where the folder was, otherwise the real path the folder
 * had (`fromEngine`): moved to a spelling that leads nowhere, it would become a new folder where
 * the link was, and the paths recorded as the real one would lead nowhere. A record folder's
 * rename, and a move journaled before 0.5.5 (no real paths kept), have the paths given only.
 */
async function folderEnds(entry, meta) {
  const real = entry.type === 'move' ? realEnds(meta) : null;
  let at = (await exists(entry.to)) ? entry.to : null;
  if (at === null && real && (await exists(real.toEngine))) at = real.toEngine;
  const ci = meta?.mapping?.ci ?? process.platform === 'win32';
  const back = real && !(await stillLeads(entry.from, real.fromEngine, ci)) ? real.fromEngine : entry.from;
  return { at, back };
}

/** A cross-volume move not finalized: the original is still there, beside the copy. */
const keptCopy = (entry) => entry.method === 'copy' && entry.sourceKept && !entry.sourceDeleted;

/** The refusal for a moved folder that is at neither end of its destination, nor back (RU-09.1.1 #53). */
function lostFolder(entry, meta, back) {
  const real = realEnds(meta);
  const also = real && real.toEngine !== entry.to ? ` (nor at ${real.toEngine}, where it really went)` : '';
  return new MoveError(`The folder this move put at ${entry.to} is not there${also}, and nothing is back at ${back}: undoing would take the records back without it. Bring the folder back (or the link on the way to it), then undo again.`, { code: CODES.MOVED_FOLDER_MISSING, path: entry.to });
}

/**
 * Takes a folder move or rename back. Returns the two ends it really took back (`from`: where the
 * entry was, `to`: where it is now — a link on the way that is gone followed to the real path), or
 * null when it took nothing back.
 */
async function undoMoveEntry(entry, meta) {
  const { at, back } = await folderEnds(entry, meta);
  // A case-only rename (RU-09.1.1 #47): both spellings reach the one entry, so "both exist"
  // says nothing. Its name is set back, as the move set it: by a rename in place.
  const here = at ?? entry.to;
  const onDisk = await caseTwin(back, here);
  if (onDisk !== null) {
    if (onDisk === path.basename(back)) return null;
    const was = path.join(path.dirname(here), onDisk);
    await renameRetry(was, back);
    return { from: was, to: back };
  }
  if (keptCopy(entry) && (await exists(back))) {
    // The original is intact: drop the copy.
    if (at !== null) await fsp.rm(at, { recursive: true, force: true });
    return null;
  }
  // A rename happens at once or not at all: one journaled but not finished whose source is still
  // there never happened, and what is at its destination is not its own — another step's, or
  // made from outside between the plan and the apply (RU-09.1.1 #70). A folder move can copy
  // across volumes, and keeps the rule below.
  if (entry.type === 'rename' && entry.state === 'pending' && (await exists(entry.from))) return null;
  if (at === null) {
    // Never moved (an apply cut off before the step, or the step failed), or back already. The
    // folder a move did move is not passed over when it is nowhere: the records would go back
    // without it (#53). A record folder that is gone has nothing left to bring back.
    if (entry.type !== 'move' || (await exists(back))) return null;
    throw lostFolder(entry, meta, back);
  }
  if (await exists(back)) throw new MoveError(`both ${back} and ${at} exist`, { code: CODES.BOTH_PATHS_EXIST, path: back });
  await movePath(at, back);
  return { from: at, to: back };
}

/** `p` once the moves `taken` are made, in order: a path in a folder that moved goes with it. */
function followMoves(p, taken, ci) {
  let out = p;
  for (const m of taken) {
    if (eqPath(out, m.from, ci)) out = m.to;
    else if (isInside(out, m.from, ci)) out = m.to + out.slice(m.from.length);
  }
  return out;
}

const UNDO_NOTE_MESSAGES = {
  [CODES.KEPT_LATER_CHANGES]: (p) => `kept later changes in ${p} (paths rewritten back)`,
  [CODES.KEPT_RECREATED]: (p) => `kept the current ${p} (recreated after the move)`,
};

/**
 * The step of a journaled move that moved the folder, as undo would take it (RU-09.1.1 #53):
 * where the folder is now (`from`: the destination as given, or the real path the move put it at
 * once a link on the way is gone; null when it is at neither), where undo takes it (`to`: the
 * origin as given while it still leads where the folder was, else its real path), and what the
 * step would stop at (`problem`): MOVED_FOLDER_MISSING — undo refuses it before it changes
 * anything — or BOTH_PATHS_EXIST, which stops this step after the others are taken back. `from`
 * null without a problem: the folder is back already (or never moved). Null when the move moved
 * no folder (records only) or the step is undone.
 */
export async function folderStep(journal) {
  const entry = (journal.entries || []).find((e) => e?.type === 'move' && !e.undone);
  if (!entry) return null;
  const { at, back } = await folderEnds(entry, journal.meta);
  let problem = null;
  if (at === null) {
    if (!(await exists(back))) {
      const e = lostFolder(entry, journal.meta, back);
      problem = { code: e.code, type: 'move', path: e.path, message: e.message };
    }
  } else if (!keptCopy(entry) && (await exists(back)) && (await caseTwin(back, at)) === null) {
    problem = { code: CODES.BOTH_PATHS_EXIST, type: 'move', path: back, message: `both ${back} and ${at} exist` };
  }
  return { from: at, to: back, problem };
}

function failure(entry, label, e) {
  const busy = entry.type === 'move' ? CODES.SOURCE_BUSY : CODES.FILE_BUSY;
  return { code: codeForError(e, { busy, fallback: CODES.UNDO_STEP_FAILED }), type: entry.type, path: label, message: `${entry.type} ${label}: ${e.message}` };
}

/**
 * Reverts journal entries newest-first, skipping ones already undone, and
 * re-runs recorded commands (git worktree repair) at the end. Returns
 * { failures, notes } (each `{ code, path, message }`); the journal can be
 * retried while failures remain. `log` receives
 * `{ code: 'UNDONE', type, path, message, index, total }` for each step undone.
 */
export async function rollback(journal, { log = () => {} } = {}) {
  const reverse = reverseTransform(journal.meta);
  const ci = journal.meta?.mapping?.ci ?? process.platform === 'win32';
  const rerun = [];
  const failures = [];
  // A note names a file where it is when its step is undone; the folder renames are undone after
  // the rewrites in them, so each note's path is taken through the folder moves this undo really
  // made after it (RU-09.1.1 #70) — not through one that failed, whose folder stayed.
  const found = [];
  const taken = [];
  const todo = [...journal.entries].reverse().filter((e) => !e.undone);
  const total = todo.length;
  let index = 0;
  for (const entry of todo) {
    index++;
    const label = entry.target || entry.to || entry.file || entry.path || '';
    try {
      switch (entry.type) {
        case 'exec':
          if (entry.rerunOnUndo) rerun.push(entry);
          continue;
        case 'sqlite':
          await undoSqlite(entry);
          break;
        case 'replace': {
          const kept = [];
          await undoReplace(entry, reverse, kept);
          for (const n of kept) found.push({ ...n, after: taken.length });
          break;
        }
        case 'remove':
          if ((await exists(entry.backup)) && !(await exists(entry.target))) await restoreFile(entry.backup, entry.target);
          else if (await exists(entry.target)) found.push({ code: CODES.KEPT_RECREATED, path: entry.target, after: taken.length });
          break;
        case 'rename':
        case 'move': {
          const moved = await undoMoveEntry(entry, journal.meta);
          if (moved) taken.push(moved);
          break;
        }
        default:
          break;
      }
      entry.undone = true;
      log({ code: CODES.UNDONE, type: entry.type, path: label, message: `undone  ${entry.type} ${label}`, index, total });
    } catch (e) {
      failures.push(failure(entry, label, e));
    }
    await saveJournal(journal);
  }
  for (const entry of rerun) {
    const cmd = entry.rerunOnUndo;
    const r = spawnSync(cmd.cmd, cmd.args, { cwd: cmd.cwd, encoding: 'utf8' });
    if (r.status === 0) {
      entry.undone = true;
      log({ code: CODES.UNDONE, type: 'exec', path: cmd.cwd, message: `undone  ${cmd.cmd} ${cmd.args.join(' ')}`, index: total, total });
    } else {
      failures.push({ code: CODES.GIT_FAILED, type: 'exec', path: cmd.cwd, message: `${cmd.cmd} ${cmd.args.join(' ')}: ${(r.stderr || r.stdout || r.error?.message || '').trim()}` });
    }
  }
  journal.status = failures.length ? 'undo-incomplete' : 'rolled-back';
  journal.failures = failures;
  if (!failures.length) journal.undoneAt = new Date().toISOString();
  await saveJournal(journal);
  const notes = found.map(({ code, path: at, after }) => {
    const p = followMoves(at, taken.slice(after), ci);
    return { code, path: p, message: UNDO_NOTE_MESSAGES[code](p) };
  });
  return { failures, notes };
}

/**
 * An undo that took some steps back but did not get to the end. Rollback marks each step it
 * takes back (and saves the journal) as it goes, but sets the status only after the last one,
 * so a "done" journal with a step marked undone is an undo that was cut off (or still runs).
 */
function partlyUndone(journal) {
  return journal.status === 'done' && Array.isArray(journal.entries) && journal.entries.some((e) => e?.undone);
}

/** Deletes a finished move's backups; the move can no longer be undone. */
export async function forgetJournal(journal) {
  if (journal.status !== 'done' && journal.status !== 'rolled-back') {
    throw new MoveError(`Journal ${journal.id} is "${journal.status}"${isInterrupted(journal) ? ' (interrupted)' : ''}; only finished moves can be forgotten — undo it first.`, { code: CODES.NOT_FINISHED, journalId: journal.id });
  }
  // Without the backup the rest of the undo could never run: the move would stay half undone.
  if (partlyUndone(journal)) {
    throw new MoveError(`Journal ${journal.id} is partly undone — an undo of it did not finish; only finished moves can be forgotten. Finish the undo first: agent-repo-move undo ${journal.id}`, { code: CODES.NOT_FINISHED, journalId: journal.id });
  }
  const freed = await sizeOf(path.join(journal.root, 'backup'));
  await fsp.rm(path.join(journal.root, 'backup'), { recursive: true, force: true });
  journal.backupForgotten = true;
  journal.forgottenAt = new Date().toISOString();
  await saveJournal(journal);
  return freed;
}
