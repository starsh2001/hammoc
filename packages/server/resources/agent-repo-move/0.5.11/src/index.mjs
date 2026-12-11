import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CODES, MoveError, codeForError, note } from './errors.mjs';
import { exists, hashFile, isDir, movePath, reachable, sizeOf, swapIntoPlace, transformLinesToTemp, writeTemp } from './fsx.mjs';
import { backupPathFor, begin, createJournal, finish, folderStep, forgetJournal, isInterrupted, isUndoable, journalRoot, listJournals, loadJournal, rollback, saveJournal } from './journal.mjs';
import { destinationProblem, detectCaseInsensitive, engineForm, enginePath, eqPath, hasSpaceExtendedSibling, isInside, isProjectPath, normalizeAbs, normalizeInput, pathApi, pointsAt, slugNames, slugify, trueCase, trueCaseParent } from './paths.mjs';
import { createEitherRewriter, createPathRewriter, splitAbsPath } from './rewriter.mjs';
import { claudeRecordedPaths, planClaude } from './providers/claude.mjs';
import { codexRecordedPaths, planCodex } from './providers/codex.mjs';
import { planGit } from './providers/git.mjs';
import { SLUG_FIELDS, planHammoc } from './providers/hammoc.mjs';
import { planProject } from './providers/project.mjs';

export { CODES, MoveError };
export const VERSION = '0.5.11';
export const PROVIDERS = ['claude', 'hammoc', 'codex', 'project', 'git'];
const PLANNERS = { claude: planClaude, hammoc: planHammoc, codex: planCodex, project: planProject, git: planGit };
const PHASES = ['move', 'rename', 'rewrite', 'remove', 'cleanup', 'sqlite', 'post'];
// Only these keep records under the project folder name (the slug); the others key theirs by path.
const SLUG_PROVIDERS = ['claude', 'hammoc'];

/**
 * A rewriter for a path that stays where it is: it changes no text (the path is already
 * right, in whatever spelling it is written) and only tells which values are in the project.
 */
function samePathRewriter(rw) {
  return { from: rw.from, to: rw.to, prefilter: rw.prefilter, rewrite: (text) => ({ text, count: 0 }), mapValue: (v) => (rw.mapValue(v) == null ? null : v) };
}

/** A path a rewriter can take: a drive or POSIX path that is not a root (a link can lead to a share, or to a root). */
function rewritable(p) {
  try {
    return splitAbsPath(p).segs.length > 0;
  } catch {
    return false;
  }
}

/** A recorded value as an absolute path of this platform (a `\\?\` prefix dropped), or null. */
function absoluteOn(value, platform) {
  if (typeof value !== 'string') return null;
  try {
    const s = normalizeInput(value, platform);
    if (platform === 'win32' ? !/^[A-Za-z]:[\\/]/.test(s) : !s.startsWith('/')) return null;
    return normalizeAbs(s, platform);
  } catch {
    return null; // a UNC share
  }
}

/**
 * The project paths Claude Code's and Codex's records give, in whatever spelling, as absolute paths
 * of this platform (RU-09.1.1 #46): each Claude project folder's (its index, else a transcript's
 * cwd), the keys of ~/.claude.json's per-project settings, Codex's thread index and the keys of
 * its config.toml.
 */
async function recordedPaths(ctx) {
  return [...(await claudeRecordedPaths(ctx)), ...(await codexRecordedPaths(ctx))].map((v) => absoluteOn(v, ctx.platform)).filter(Boolean);
}

/**
 * The other spellings the records give paths in the moving folder (RU-09.1.1 #46): through a link
 * on the way (`<r>/via/Parent/App`, via -> place) or a link to a folder inside it (`<r>/L`). A
 * project inside moves with the folder whatever spelling it was recorded by, so every path a tool
 * keeps a project's records by is judged by where it really leads ({@link pointsAt}: links
 * followed, a link whose target is gone by where it led). One that leads into the moving folder
 * gives the shortest start of its spelling that does — everything under it moves — taken to the
 * same place under <to>, written as <to> is given: the move breaks such a spelling (it led to
 * where the folder no longer is), so the destination as given is what is left to name it.
 * `self`: the moving folder itself.
 */
async function otherSpellings(ctx, roots, recorded) {
  const api = pathApi(ctx.platform);
  const found = [];
  const seen = new Set();
  // A drive that is not there (a network drive cut off) is asked once, and without holding up the
  // process (a server may run this): nothing on it can lead anywhere.
  const drives = new Map();
  if (ctx.platform === 'win32') {
    const tops = [...new Set(recorded.map((p) => api.parse(p).root))];
    await Promise.all(tops.map(async (top) => drives.set(top, await fsp.stat(top).then(() => true, () => false))));
  }
  const into = (p) => {
    if (drives.get(api.parse(p).root) === false) return null;
    const e = pointsAt(p, ctx.platform);
    return eqPath(e, ctx.fromEngine, ctx.ci) || isInside(e, ctx.fromEngine, ctx.ci) ? e : null;
  };
  for (const p of recorded) {
    const key = ctx.ci ? p.toLowerCase() : p;
    if (seen.has(key)) continue;
    seen.add(key);
    if ([...roots, ...found].some((r) => eqPath(p, r.from, ctx.ci) || isInside(p, r.from, ctx.ci)) || into(p) === null) continue;
    const top = api.parse(p).root;
    const segs = p.slice(top.length).split(api.sep).filter(Boolean);
    for (let i = 1; i <= segs.length; i++) {
      const start = api.join(top, ...segs.slice(0, i));
      const e = into(start);
      if (e === null) continue;
      const rest = e.slice(ctx.fromEngine.length);
      const target = rest ? api.join(ctx.to, rest) : ctx.to;
      // A name that could not be written safely into the records stays as it is (see destinationProblem).
      if (!destinationProblem(target, ctx.platform)) found.push({ from: start, to: target, self: !rest });
      break;
    }
  }
  return found;
}

/**
 * The spelling each project path the records give had, kept for undo (RU-09.1.1 #48) — for a move
 * that takes two spellings of the folder to one destination: `<from>` given through a link and its
 * real path, with no link on the way to `<to>`, are both written as `<to>`, and the text no longer
 * tells which a path was. Every recorded path the move takes (by `<from>` as given, by the real
 * path, or by another spelling — #46), old -> new: the deepest destination first, and of one
 * destination, the spelling the move takes first (`<from>` as given, then the real path). Of one
 * path recorded in two cases (Codex keeps its trusted keys in lower case), the one with capitals:
 * undo writes a lower-case match in lower case anyway. A path that cannot be written back safely
 * is left out (undo takes it to the real path).
 */
function spelledPairs(ctx, roots, recorded) {
  const api = pathApi(ctx.platform);
  // The drive letter is put in upper case whatever the record had (normalizeAbs).
  const lowerOnly = (p) => {
    const body = /^[A-Za-z]:/.test(p) ? p.slice(2) : p;
    return body === body.toLowerCase();
  };
  const byPath = new Map();
  for (const p of recorded) {
    const key = ctx.ci ? p.toLowerCase() : p;
    const had = byPath.get(key);
    if (had && !(lowerOnly(had.from) && !lowerOnly(p))) continue;
    const at = roots.findIndex((r) => eqPath(p, r.from, ctx.ci) || isInside(p, r.from, ctx.ci));
    if (at < 0) continue;
    const rest = p.slice(roots[at].from.length);
    const to = rest ? api.join(roots[at].to, rest) : roots[at].to;
    if (!rewritable(p) || destinationProblem(p, ctx.platform) || destinationProblem(to, ctx.platform)) continue;
    byPath.set(key, { from: p, to, at, depth: splitAbsPath(to).segs.length });
  }
  return [...byPath.values()].sort((a, b) => b.depth - a.depth || a.at - b.at).map(({ from, to }) => ({ from, to }));
}

/**
 * Where each tool keeps its data. Codex follows the same rule as the Codex
 * CLI (CODEX_HOME, else ~/.codex); Hammoc's data folder can be moved by its
 * server, so callers pass it explicitly.
 *
 * Claude Code follows CLAUDE_CONFIG_DIR, else ~/.claude, for its config folder
 * (projects/, history.jsonl). Its global config file `.claude.json` sits inside
 * that folder when one is named (the option or CLAUDE_CONFIG_DIR), else in the
 * home — the same rule as the engine, so a server started with CLAUDE_CONFIG_DIR
 * moves the conversations the engine actually wrote.
 */
export function resolveHomes(o = {}) {
  const home = path.resolve(o.home ?? os.homedir());
  const codexHome = path.resolve(o.codexHome ?? (process.env.CODEX_HOME || path.join(home, '.codex')));
  const hammocHome = path.resolve(o.hammocHome ?? path.join(home, '.hammoc'));
  const namedClaude = o.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR || null);
  const claudeHome = path.resolve(namedClaude ?? path.join(home, '.claude'));
  const claudeJson = path.join(namedClaude ? claudeHome : home, '.claude.json');
  return { home, codexHome, hammocHome, claudeHome, claudeJson };
}

/** Old -> new project-folder names (Claude Code / Hammoc slugs) for this move. */
export function slugPairsFor(ctx) {
  const pairs = (ctx.shared.claudeMatches || []).filter((m) => m.slug !== m.newSlug).map((m) => ({ from: m.slug, to: m.newSlug }));
  for (const from of ctx.fromNames) {
    const canonical = { from, to: slugify(ctx.toEngine) };
    if (canonical.from !== canonical.to && !pairs.some((p) => p.from.toLowerCase() === canonical.from.toLowerCase())) pairs.push(canonical);
  }
  return pairs;
}

/**
 * The project folder name of the repository itself, before and after (the existing
 * folder's spelling wins). A path can have several folders (the engine's, one written in
 * full before the length rule, one named after the spelling a link gives it); the
 * engine's is the project's name.
 */
function projectSlugFor(ctx) {
  const own = (ctx.shared.claudeMatches || []).filter((m) => isProjectPath(ctx, m.projectPath));
  const name = slugify(ctx.fromEngine).toLowerCase();
  const pick = own.find((m) => m.slug.toLowerCase() === name) ?? own[0];
  return pick ? { from: pick.slug, to: pick.newSlug } : { from: slugify(ctx.fromEngine), to: slugify(ctx.toEngine) };
}

/**
 * Works out everything a move would change, without changing anything.
 *
 * @param {object} o
 * @param {string} o.from        current repository path
 * @param {string} o.to          new repository path
 * @param {string} [o.home]      user home (defaults to os.homedir())
 * @param {string} [o.codexHome] Codex data folder (defaults to CODEX_HOME, then <home>/.codex)
 * @param {string} [o.claudeHome] Claude Code config folder (defaults to CLAUDE_CONFIG_DIR, then
 *   <home>/.claude); when one is named, `.claude.json` is read inside it instead of the home
 * @param {string} [o.hammocHome] Hammoc data folder (defaults to <home>/.hammoc)
 * @param {boolean} [o.alreadyMoved]  the folder was moved by hand; only fix records. With
 *   <to> the same as <from> nothing moves: the records a path keeps under another folder
 *   name (written in full, before the length rule; named after the spelling a link gives
 *   the path, the one to pass here) take the name the engine uses (`plan.recordsOnly`; no
 *   ops when there is nothing to rename)
 * @param {boolean} [o.minimal]  only rewrite structural fields, not paths mentioned in conversations
 * @param {boolean} [o.deep]     scan every Codex rollout, not just indexed threads
 * @param {boolean} [o.force]    allow planning while a session in the project looks active
 * @param {string[]} [o.only]    limit to these providers
 */
export async function planMove(o) {
  const platform = o.platform ?? process.platform;
  const { home, codexHome, hammocHome, claudeHome, claudeJson } = resolveHomes(o);
  const alreadyMoved = Boolean(o.alreadyMoved);
  if (!o.from || !o.to) throw new MoveError('Both <from> and <to> are required.', { code: CODES.MISSING_ARGS });
  for (const p of o.only ?? []) if (!PROVIDERS.includes(p)) throw new MoveError(`Unknown provider "${p}".`, { code: CODES.UNKNOWN_PROVIDER });

  let from;
  let to;
  try {
    from = normalizeAbs(o.from, platform);
    to = normalizeAbs(o.to, platform);
  } catch (e) {
    throw new MoveError(e.message, { code: CODES.UNSUPPORTED_PATH, cause: e });
  }
  const problem = destinationProblem(to, platform);
  if (problem) throw new MoveError(`The destination ${problem}; such paths cannot be written safely into session records.`, { code: CODES.DEST_INVALID_CHARS, path: to });

  // The same path with --already-moved: rename the records only (Hammoc adopting the engine's naming).
  const recordsOnly = alreadyMoved && from === to;
  const ci = await detectCaseInsensitive(alreadyMoved ? to : from, platform);
  // The path as the caller spells it: the disk's spelling (8.3 names expanded, the case put right)
  // no longer tells which spelling a project was registered by, and a folder was named after.
  const given = from;
  from = await trueCase(from, platform, ci);
  to = recordsOnly ? from : await trueCaseParent(to, platform, ci);
  const caseOnly = !recordsOnly && ci && from.toLowerCase() === to.toLowerCase();
  if (from === to && !recordsOnly) throw new MoveError('<from> and <to> are the same path.', { code: CODES.SAME_PATH, path: to });
  const nested = (a, b) => isInside(a, b, ci) || isInside(b, a, ci);
  if (!caseOnly && !recordsOnly && nested(to, from)) throw new MoveError('<to> cannot be inside <from> (or the other way round).', { code: CODES.NESTED_PATH, path: to });
  if (recordsOnly) {
    if (!(await isDir(to))) throw new MoveError(`${to} is not a directory.`, { code: CODES.DEST_NOT_DIR, path: to });
  } else if (alreadyMoved) {
    // A link left at the old place leads nowhere once the folder is gone: it is not the folder (RU-09.1.1 #46).
    if (!caseOnly && (await reachable(from))) throw new MoveError(`--already-moved was given but ${from} still exists.`, { code: CODES.SOURCE_STILL_EXISTS, path: from });
    if (!(await isDir(to))) throw new MoveError(`--already-moved was given but ${to} is not a directory.`, { code: CODES.DEST_NOT_DIR, path: to });
  } else {
    if (!(await isDir(from))) throw new MoveError(`${from} is not a directory.`, { code: CODES.SOURCE_NOT_DIR, path: from });
    if (!caseOnly && (await exists(to))) throw new MoveError(`${to} already exists.`, { code: CODES.DEST_EXISTS, path: to });
  }

  // Where the engine works, before and after: its folder names and the paths it records
  // come from these (see enginePath). <from> being a link itself, the move renames the
  // link: the folder stays where it is and the engine's name with it.
  const api = pathApi(platform);
  const linkMoves = !alreadyMoved && (await fsp.lstat(from)).isSymbolicLink();
  const fromEngine = await enginePath(from, platform, ci);
  let toEngine = fromEngine;
  if (alreadyMoved && !recordsOnly) toEngine = await enginePath(to, platform, ci);
  else if (!alreadyMoved && !linkMoves) toEngine = engineForm(api.join(await enginePath(api.dirname(to), platform, ci), api.basename(to)), platform);
  if (!caseOnly && !recordsOnly && !linkMoves && nested(toEngine, fromEngine)) throw new MoveError('<to> cannot be inside <from> (or the other way round).', { code: CODES.NESTED_PATH, path: to });
  // A link on the way: the engine recorded the real path, so it names the project too.
  const realToo = !linkMoves && !eqPath(fromEngine, from, ci) && rewritable(fromEngine);

  const opts = { minimal: Boolean(o.minimal), deep: Boolean(o.deep), force: Boolean(o.force), alreadyMoved, recordsOnly };
  const fromNames = [...new Set([...slugNames(fromEngine), ...slugNames(from)])];
  const ctx = { from, given, to, fromEngine, toEngine, fromNames, home, codexHome, hammocHome, claudeHome, claudeJson, platform, ci, opts, shared: {}, loadSqlite: o.loadSqlite, spellings: [] };

  // Every spelling of the moving folder the records use — as given, its real path, and the others
  // the records give paths in it: a project inside moves with it however it was recorded
  // (RU-09.1.1 #46). A recorded path goes where the spelling that reaches it goes (#48): reached
  // by <from> as given, it is written as <to> is given; reached only by the real path (<from>
  // given through a link), as the real path after the move — a path recorded as the real one
  // stays real, and does not come to depend on a link it never went through (a <to> through a
  // link would put it under the link, and it would lead nowhere once the link is gone); reached
  // by a spelling the move breaks, as <to> is given (see otherSpellings). A real path the records
  // could not take safely (a root, a character escaped differently in every format) is written
  // as <to> is given. A link moved itself moves no folder, and records renamed in place move
  // nothing: no other path is in them.
  const roots = [{ from, to }];
  // Renaming records in place: a project registered by a spelling the disk does not use (an 8.3
  // short name) has that spelling in its records, and those are the records to know it by.
  if (recordsOnly && !eqPath(given, from, ci)) roots.push({ from: given, to: given });
  const realRoot = realToo ? { from: fromEngine, to: rewritable(toEngine) && !destinationProblem(toEngine, platform) ? toEngine : to } : null;
  if (realRoot) roots.push(realRoot);
  const recorded = !linkMoves && !recordsOnly ? await recordedPaths(ctx) : [];
  if (!linkMoves && !recordsOnly) ctx.spellings = await otherSpellings(ctx, roots, recorded);
  roots.push(...ctx.spellings);
  // Both spellings of the folder come to one destination (no link on the way to <to>): written the
  // same, they are told apart for undo by the spelling each recorded path had (RU-09.1.1 #48).
  const pathPairs = realRoot && eqPath(realRoot.to, to, ci) ? spelledPairs(ctx, roots, recorded) : null;

  // Shared files (other projects' records live there too) get strict matching;
  // the project's own files also accept a space after the path, unless a
  // "name copy"-style sibling makes that ambiguous.
  let ambiguousSpace = false;
  for (const r of roots) if (await hasSpaceExtendedSibling(r.from, platform, ci)) ambiguousSpace = true;
  const lenient = !ambiguousSpace;
  const rewriterOf = (more) => {
    const rws = roots.map((r) => createPathRewriter({ from: r.from, to: r.to, caseInsensitive: ci, ...more }));
    return rws.length === 1 ? rws[0] : createEitherRewriter(...rws);
  };
  let pathRw = rewriterOf({});
  let ownRw = rewriterOf({ lenient });
  if (recordsOnly) {
    pathRw = samePathRewriter(pathRw);
    ownRw = samePathRewriter(ownRw);
  }
  ctx.pathRw = pathRw;
  ctx.ownRw = ownRw;

  // Where the moving folder really is, before and after: the links on the way followed (a link
  // moved itself is what moves — its own entry, not where it leads). The journal keeps them, so
  // the move can be followed after a link on the way is gone (RU-09.1.1 #46), and undo takes a
  // path the move wrote as the real one back to the real one (#48).
  const entryEngine = async (p) => engineForm(api.join(await enginePath(api.dirname(p), platform, ci), api.basename(p)), platform);
  const plan = { version: VERSION, from, to, fromEngine: linkMoves ? await entryEngine(from) : fromEngine, toEngine: linkMoves ? await entryEngine(to) : toEngine, home, codexHome, hammocHome, claudeHome, platform, ci, lenient, caseOnly, alreadyMoved, recordsOnly, minimal: opts.minimal, ops: [], notes: [], summaries: {} };
  if (!alreadyMoved) plan.ops.push({ phase: 'move', provider: 'repo', kind: 'move-dir', from, to, label: 'move the repository folder' });
  if (ambiguousSpace) plan.notes.push(note(CODES.AMBIGUOUS_SPACE_SIBLING, 'info', 'repo', 'A sibling folder starts with the same name followed by a space, so paths followed by a space are left unchanged to avoid rewriting the wrong folder.'));

  const only = o.only?.length ? o.only : PROVIDERS;
  for (const name of PROVIDERS) {
    if (!only.includes(name)) continue;
    if (recordsOnly && !SLUG_PROVIDERS.includes(name)) continue;
    let r;
    try {
      r = await PLANNERS[name](ctx);
    } catch (e) {
      if (e instanceof MoveError) throw e;
      throw new MoveError(`Planning the ${name} records failed: ${e.message}`, { code: codeForError(e, { fallback: CODES.PLAN_READ_FAILED }), path: e.path, cause: e });
    }
    plan.ops.push(...r.ops);
    plan.notes.push(...r.notes);
    plan.summaries[name] = r.summary;
  }
  const matches = ctx.shared.claudeMatches || [];
  plan.mapping = {
    ci,
    lenient,
    dirPairs: matches.filter((m) => m.dir !== m.newDir).map((m) => ({ from: m.dir, to: m.newDir })),
    slugPairs: slugPairsFor(ctx),
    slugFields: [...SLUG_FIELDS],
    ...(pathPairs ? { pathPairs } : {}),
  };
  plan.slug = projectSlugFor(ctx);
  plan.backupBytes = plan.ops.reduce((n, op) => n + (op.bytes || 0), 0);
  plan.blocked = plan.notes.some((n) => n.level === 'error');
  return plan;
}

async function runRewrite(op, journal) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!(await exists(op.file))) return;
    const before = await fsp.stat(op.file);
    let tmp = null;
    let count;
    if (op.kind === 'rewrite') {
      ({ tmp, count } = await transformLinesToTemp(op.file, op.transform));
    } else {
      const r = await op.rewriteWhole(await fsp.readFile(op.file, 'utf8'));
      count = r.count;
      if (count) tmp = await writeTemp(op.file, r.text);
    }
    if (!count) {
      if (tmp) await fsp.rm(tmp, { force: true });
      return;
    }
    // Another program wrote the file while we read it: start over rather than drop its write.
    const after = await fsp.stat(op.file);
    if (after.mtimeMs !== before.mtimeMs || after.size !== before.size) {
      await fsp.rm(tmp, { force: true });
      continue;
    }
    await fsp.chmod(tmp, before.mode & 0o7777).catch(() => {});
    const backup = backupPathFor(journal, op.file);
    const times = { atime: before.atime.toISOString(), mtime: before.mtime.toISOString() };
    const entry = await begin(journal, { type: 'replace', target: op.file, backup, times, count });
    await swapIntoPlace(op.file, tmp, backup);
    if (op.preserveTimes) await fsp.utimes(op.file, before.atime, before.mtime);
    await finish(journal, entry, { writtenHash: await hashFile(op.file) });
    return;
  }
  throw new MoveError(`${op.file} kept changing while it was being rewritten; close the program writing to it and try again`, { code: CODES.FILE_KEPT_CHANGING, path: op.file });
}

async function runOp(op, journal) {
  switch (op.kind) {
    case 'move-dir':
    case 'rename': {
      const entry = await begin(journal, { type: op.kind === 'move-dir' ? 'move' : 'rename', from: op.from, to: op.to });
      const method = await movePath(op.from, op.to, { keepSource: op.kind === 'move-dir' });
      await finish(journal, entry, { method, sourceKept: method === 'copy' && op.kind === 'move-dir' });
      return;
    }
    case 'rewrite':
    case 'rewrite-whole':
      await runRewrite(op, journal);
      return;
    case 'remove': {
      if (!(await exists(op.target))) return;
      const backup = backupPathFor(journal, op.target);
      const entry = await begin(journal, { type: 'remove', target: op.target, backup });
      await movePath(op.target, backup);
      await finish(journal, entry);
      return;
    }
    case 'sqlite': {
      const { DatabaseSync } = await import('node:sqlite');
      const entry = await begin(journal, { type: 'sqlite', file: op.file, table: op.table, column: op.column, rows: op.rows });
      const db = new DatabaseSync(op.file);
      const done = [];
      try {
        db.exec('PRAGMA busy_timeout = 3000');
        db.exec('BEGIN IMMEDIATE');
        const read = db.prepare(`SELECT "${op.column}" AS v FROM "${op.table}" WHERE rowid = ?`);
        const write = db.prepare(`UPDATE "${op.table}" SET "${op.column}" = ? WHERE rowid = ?`);
        for (const row of op.rows) {
          const current = read.get(row.rowid);
          if (!current || current.v !== row.old) continue;
          write.run(row.new, row.rowid);
          done.push(row);
        }
        db.exec('COMMIT');
      } catch (e) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // not in a transaction
        }
        const locked = /locked|busy/i.test(e.message);
        throw new MoveError(`${path.basename(op.file)}: ${e.message}${locked ? ' (close the Codex app and try again)' : ''}`, { code: locked ? CODES.CODEX_DB_LOCKED : CODES.CODEX_DB_FAILED, path: op.file, cause: e });
      } finally {
        db.close();
      }
      await finish(journal, entry, { rows: done });
      return;
    }
    case 'exec': {
      // Journaled first: if the command half-succeeds, undo still runs its compensation.
      const entry = await begin(journal, { type: 'exec', cmd: op.cmd, args: op.args, cwd: op.cwd, rerunOnUndo: op.rerunOnUndo });
      const r = spawnSync(op.cmd, op.args, { cwd: op.cwd, encoding: 'utf8' });
      if (r.status !== 0) {
        throw new MoveError(`${op.cmd} ${op.args.join(' ')} failed: ${(r.stderr || r.stdout || r.error?.message || '').trim()}`, { code: op.cmd === 'git' ? CODES.GIT_FAILED : CODES.APPLY_FAILED, path: op.cwd });
      }
      await finish(journal, entry);
      return;
    }
    default:
      throw new MoveError(`Unknown operation ${op.kind}`);
  }
}

function opPath(op) {
  return op.from ?? op.file ?? op.target ?? op.cwd;
}

/**
 * Executes a plan. On any failure every completed step is rolled back and a
 * MoveError is thrown carrying `code`, `journalId` and `rollbackIncomplete`.
 * `log(op, { index, total })` is called before each step.
 */
export async function applyMove(plan, { log = () => {} } = {}) {
  if (plan.blocked) throw new MoveError('The plan has blocking problems; see the notes.', { code: CODES.PLAN_BLOCKED });
  const journal = await createJournal(plan.home, { version: VERSION, from: plan.from, to: plan.to, fromEngine: plan.fromEngine, toEngine: plan.toEngine, slug: plan.slug, mapping: plan.mapping, startedAt: new Date().toISOString() });
  const ordered = PHASES.flatMap((phase) => plan.ops.filter((x) => x.phase === phase));
  let current = null;
  try {
    for (let i = 0; i < ordered.length; i++) {
      current = ordered[i];
      log(current, { index: i, total: ordered.length });
      await runOp(current, journal);
    }
  } catch (e) {
    let failures;
    try {
      ({ failures } = await rollback(journal));
    } catch (re) {
      failures = [{ code: CODES.UNDO_STEP_FAILED, message: re.message }];
    }
    journal.status = failures.length ? 'rollback-incomplete' : 'rolled-back';
    await saveJournal(journal).catch(() => {});
    const detail = failures.length
      ? ` Rollback was incomplete — retry with: agent-repo-move undo ${journal.id}\n  ${failures.map((f) => f.message).join('\n  ')}`
      : ' All completed steps were rolled back.';
    const busy = current?.kind === 'move-dir' ? CODES.SOURCE_BUSY : CODES.FILE_BUSY;
    throw new MoveError(`${e.message}.${detail}`, {
      code: codeForError(e, { busy }),
      path: e.path ?? (current ? opPath(current) : undefined),
      journalId: journal.id,
      rollbackIncomplete: failures.length > 0,
      cause: e,
    });
  }

  // A cross-volume move kept the original until now; remove it last.
  const warnings = [];
  const move = journal.entries.find((x) => x.type === 'move' && x.method === 'copy' && x.sourceKept);
  if (move) {
    try {
      await fsp.rm(move.from, { recursive: true, force: true });
      move.sourceDeleted = true;
    } catch (e) {
      warnings.push({ code: CODES.SOURCE_DELETE_FAILED, path: move.from, message: `The copy at ${move.to} is complete, but the original at ${move.from} could not be fully removed (${e.message}); delete it by hand.` });
      move.sourceDeleted = !(await exists(move.from));
    }
  }
  journal.status = 'done';
  journal.meta.finishedAt = new Date().toISOString();
  journal.meta.backupBytes = await sizeOf(path.join(journal.root, 'backup'));
  await saveJournal(journal);
  return { journalId: journal.id, journalDir: journal.root, steps: journal.entries.length, warnings, slug: plan.slug, backupBytes: journal.meta.backupBytes };
}

/**
 * Reverts a move (the latest undoable one when no id is given), including an
 * apply that was interrupted. Safe to re-run after a partial failure.
 * Returns `{ journalId, from, to, status, failures, notes }`. Refused with
 * MOVED_FOLDER_MISSING, before anything is taken back, when the folder the move
 * moved is at neither end of its destination nor back at its origin (see
 * {@link undoFolderStep}).
 */
export async function undoMove({ home, id, log = () => {} } = {}) {
  const journal = await loadJournal(resolveHomes({ home }).home, id);
  if (journal.status === 'in-progress' && !isInterrupted(journal)) {
    throw new MoveError(`Journal ${journal.id} belongs to a move that is still running (pid ${journal.meta?.pid}).`, { code: CODES.MOVE_RUNNING, journalId: journal.id });
  }
  if (!isUndoable(journal)) {
    throw new MoveError(`Journal ${journal.id} is "${journal.status}"${journal.backupForgotten ? ' and its backup was deleted' : ''}; nothing to undo.`, { code: CODES.NOT_UNDOABLE, journalId: journal.id });
  }
  // The folder the move moved is at neither end of its destination, nor back: refused before
  // anything is taken back, so the records do not go back without it (RU-09.1.1 #53).
  const step = await folderStep(journal);
  if (step?.problem?.code === CODES.MOVED_FOLDER_MISSING) {
    throw new MoveError(`Undo of ${journal.id} refused: ${step.problem.message}`, { code: CODES.MOVED_FOLDER_MISSING, path: step.problem.path, journalId: journal.id, rollbackIncomplete: false });
  }
  let r;
  try {
    r = await rollback(journal, { log });
  } catch (e) {
    throw new MoveError(`Undo of ${journal.id} failed: ${e.message}`, { code: codeForError(e, { fallback: CODES.UNDO_STEP_FAILED }), journalId: journal.id, rollbackIncomplete: true, cause: e });
  }
  return { journalId: journal.id, from: journal.meta.to, to: journal.meta.from, status: journal.status, slug: journal.meta.slug ? { from: journal.meta.slug.to, to: journal.meta.slug.from } : null, failures: r.failures, notes: r.notes };
}

/**
 * Where undoing a move (the latest undoable one when no id is given, as {@link undoMove} picks it)
 * would find the folder it moved and where it would take it, read only (RU-09.1.1 #53) — the same
 * answer undo acts on, so a caller can refuse an undo before it changes anything of its own.
 * Returns `{ from, to, problem }` (see `UndoFolderStep`), or null when the move moved no folder
 * (records only) or that step is undone already.
 */
export async function undoFolderStep({ home, id } = {}) {
  return folderStep(await loadJournal(resolveHomes({ home }).home, id));
}

/** Every journaled move, newest first. */
export async function listMoves({ home } = {}) {
  return (await listJournals(resolveHomes({ home }).home)).reverse();
}

/**
 * Deletes a finished move's backup (the latest one that still has a backup
 * when no id is given). The move can no longer be undone. A move whose undo
 * was cut off still reads "done"; it is refused with NOT_FINISHED (not passed
 * over for an older move) until the undo is finished.
 */
export async function forgetMove({ home, id } = {}) {
  const h = resolveHomes({ home }).home;
  let target = id;
  if (!target) {
    const latest = (await listJournals(h)).reverse().find((m) => !m.backupForgotten && (m.status === 'done' || m.status === 'rolled-back'));
    if (!latest) throw new MoveError(`No finished move with a backup under ${journalRoot(h)}.`, { code: CODES.JOURNAL_NOT_FOUND });
    target = latest.id;
  }
  const journal = await loadJournal(h, target);
  const freedBytes = await forgetJournal(journal);
  return { journalId: journal.id, freedBytes };
}

const PROVIDER_TITLES = { repo: 'Repository', claude: 'Claude Code', hammoc: 'Hammoc', codex: 'Codex', project: 'Project config', git: 'Git' };

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[u]}`;
}

/** Human-readable plan. */
export function formatPlan(plan) {
  const lines = [];
  lines.push(`from: ${plan.from}`);
  const mode = plan.recordsOnly ? '   (same path — renaming records to the folder name the engine uses)' : plan.alreadyMoved ? '   (already moved — fixing records only)' : '';
  lines.push(`to:   ${plan.to}${mode}`);
  lines.push('');
  if (!plan.ops.length) lines.push('Nothing to change.');
  for (const provider of ['repo', ...PROVIDERS]) {
    const ops = plan.ops.filter((x) => x.provider === provider);
    const summary = plan.summaries[provider];
    if (!ops.length && !summary) continue;
    lines.push(`${PROVIDER_TITLES[provider]}${summary ? ` — ${summary}` : ''}`);
    for (const op of ops) {
      const n = op.count ? `  (${op.count})` : '';
      const verb = { 'move-dir': 'move', rename: 'rename', rewrite: 'rewrite', 'rewrite-whole': 'rewrite', remove: 'remove', sqlite: 'update', exec: 'run' }[op.kind];
      lines.push(`  ${verb.padEnd(8)}${op.label}${n}`);
    }
  }
  if (typeof plan.backupBytes === 'number') {
    lines.push('');
    lines.push(`undo backup: about ${formatBytes(plan.backupBytes)}`);
  }
  if (plan.notes.length) {
    lines.push('');
    for (const n of plan.notes) lines.push(`${n.level === 'error' ? 'ERROR' : n.level === 'warn' ? 'warning' : 'note'}: ${n.message}`);
  }
  return lines.join('\n');
}

/** JSON-safe plan (functions dropped). */
export function planToJson(plan) {
  return {
    ...plan,
    ops: plan.ops.map(({ transform, rewriteWhole, ...rest }) => rest),
  };
}
