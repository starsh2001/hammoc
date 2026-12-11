// Hammoc (https://github.com/starsh2001/hammoc) registers projects through the
// Claude project folders (handled by the claude provider) and keeps its own
// per-project state under ~/.hammoc, keyed by the same slug: script-runner
// instances, observability logs, methodology archives, the guarded baseline
// (the values a person accepted for the project's protected files) and
// scheduled prompts. It also keeps the project's turned-off local hooks and MCP
// servers under ~/.claude/local-disabled/<slug>.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { countLines, exists, isDir, readdirSafe, sizeOf, walk } from '../fsx.mjs';
import { CODES, note } from '../errors.mjs';
import { compose, createSlugRewriter } from '../rewriter.mjs';
import { slugify } from '../paths.mjs';

/**
 * The JSON fields of Hammoc's runner records and schedule whose whole value is a project folder
 * name: `meta.json`'s and each reservation's `target.projectSlug`. Everything else in those files
 * is someone's text — a prompt, a runner script, a name given to a session — so a move changes the
 * folder name nowhere else, except in a path to the Claude project folder (createSlugRewriter).
 * The plan journals this list and undo takes back the same fields.
 */
export const SLUG_FIELDS = Object.freeze(['projectSlug']);

function serverRunning(runs) {
  const last = Array.isArray(runs) ? runs[runs.length - 1] : null;
  if (!last || !last.pid) return false;
  try {
    process.kill(last.pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * A record's place as people read it: its root and its name, joined by this platform's separator
 * (the one the plan's paths use).
 */
const shown = (...parts) => path.join(...parts);

/**
 * The destinations this plan already takes (RU-09.1.1 #70). A path with two names (a long path's
 * whole name from before Hammoc adopted the length rule, and the engine's name) can have a record
 * under each, both going to one new name: the first to come takes it, and a later one finds it
 * taken as if it were on disk — the conflict each kind of record has for a destination that
 * exists. Without this the plan held two renames to one place: a folder's second rename failed
 * half way through the apply, and a file's overwrote the first without an error.
 */
function destinations(ci) {
  const key = (p) => (ci ? p.toLowerCase() : p);
  const taken = new Map();
  return { by: (dst) => taken.get(key(dst)) ?? null, take: (dst, src) => taken.set(key(dst), src) };
}

/**
 * What keeps a record from its new name: the record of this plan that takes the place (its
 * path), or the place itself when it exists — unless that is the record under another case of
 * its name, on a file system that ignores case. Null when nothing does.
 */
async function blockerOf(taken, ctx, dst, name, to) {
  const by = taken.by(dst);
  if (by !== null) return by;
  if (ctx.ci && name.toLowerCase() === to.toLowerCase()) return null;
  return (await exists(dst)) ? dst : null;
}

/** How a conflict note says what holds the destination: there already, or taken by another record in this move. */
function heldBy(root, dst, by) {
  const place = shown(root, path.basename(dst));
  return by === dst ? `${place} already exists` : `${place} is where ${shown(root, path.basename(by))} goes in this move`;
}

async function findEntry(dir, name, ci) {
  for (const e of await readdirSafe(dir)) {
    if (ci ? e.name.toLowerCase() === name.toLowerCase() : e.name === name) return e;
  }
  return null;
}

export async function planHammoc(ctx) {
  const ops = [];
  const notes = [];
  const hammocHome = ctx.hammocHome;
  const matches = ctx.shared.claudeMatches || [];

  // The Codex history cache stores image URLs with the old slug; Hammoc rebuilds it.
  for (const m of matches) {
    // Renaming records only: a folder that keeps its name keeps a valid cache.
    if (ctx.opts.recordsOnly && m.mode === 'none') continue;
    if (!(await isDir(path.join(m.dir, 'history-cache')))) continue;
    const where = m.mode === 'rename' ? m.newDir : m.dir;
    ops.push({ phase: 'remove', provider: 'hammoc', kind: 'remove', target: path.join(where, 'history-cache'), bytes: await sizeOf(path.join(m.dir, 'history-cache')), label: `${shown('projects', m.newSlug, 'history-cache')} (rebuilt by Hammoc)` });
  }

  const same = (a, b) => (ctx.ci ? a.toLowerCase() === b.toLowerCase() : a === b);
  const engineName = slugify(ctx.fromEngine);
  const found = matches.filter((m) => m.slug !== m.newSlug).map((m) => ({ from: m.slug, to: m.newSlug, engine: same(m.slug, engineName) || (typeof m.projectPath === 'string' && same(m.slug, slugify(m.projectPath))) }));
  // Records may still sit under another name of the path (a long path's whole name, from
  // before Hammoc adopted the length rule; the name of the spelling a link gives it, from
  // before it followed links); they move to the name the engine uses.
  for (const from of ctx.fromNames) {
    const canonical = { from, to: slugify(ctx.toEngine), engine: same(from, engineName) };
    if (!found.some((p) => p.from.toLowerCase() === canonical.from.toLowerCase())) found.push(canonical);
  }
  // The engine's name is the project's name (projectSlugFor picks it too): where two names of a
  // path come to one new name, the records under it take the place, and the others stay.
  const pairs = [...found.filter((p) => p.engine), ...found.filter((p) => !p.engine)].map(({ from, to }) => ({ from, to }));
  const taken = destinations(ctx.ci);

  // Hammoc keeps a project's turned-off local hooks and MCP servers on this PC only, in
  // ~/.claude/local-disabled/<slug>/ (never in the repository — they can carry secrets).
  // Like the project's own .claude/settings.local.json they may embed its path.
  const localRoot = path.join(ctx.home, '.claude', 'local-disabled');
  const localShown = shown('.claude', 'local-disabled');
  for (const pair of pairs) {
    const entry = await findEntry(localRoot, pair.from, ctx.ci);
    if (!entry || !entry.isDirectory()) continue;
    const src = path.join(localRoot, entry.name);
    const dst = path.join(localRoot, pair.to);
    const renamed = entry.name !== pair.to;
    const by = renamed ? await blockerOf(taken, ctx, dst, entry.name, pair.to) : null;
    if (by !== null) {
      notes.push(note(CODES.HAMMOC_LOCAL_DISABLED_CONFLICT, 'warn', 'hammoc', `${heldBy(localShown, dst, by)}; left ${shown(localShown, entry.name)} in place.`, { path: dst, from: src }));
      continue;
    }
    if (renamed) {
      taken.take(dst, src);
      ops.push({ phase: 'rename', provider: 'hammoc', kind: 'rename', from: src, to: dst, label: `${shown(localShown, entry.name)} -> ${pair.to}` });
    }
    const transform = (text) => ctx.ownRw.rewrite(text);
    for await (const file of walk(src)) {
      const count = await countLines(file, transform);
      if (!count) continue;
      ops.push({ phase: 'rewrite', provider: 'hammoc', kind: 'rewrite', file: path.join(dst, path.relative(src, file)), transform, count, bytes: await sizeOf(file), label: shown(localShown, pair.to, path.relative(src, file)) });
    }
  }

  if (!(await isDir(hammocHome))) {
    return { ops, notes, summary: ops.length ? 'history cache and local backups only' : 'not installed' };
  }

  // A name that stays the same has nothing to rewrite (its records may still need the path changed).
  const renamed = pairs.filter((p) => p.from !== p.to);
  const stateTransform = compose(renamed.length ? createSlugRewriter({ fields: SLUG_FIELDS, pairs: renamed, caseInsensitive: ctx.ci }) : null, ctx.pathRw);

  let runnerInstances = 0;
  const runnerRoot = path.join(hammocHome, 'script-runner');
  for (const pair of pairs) {
    const entry = await findEntry(runnerRoot, pair.from, ctx.ci);
    if (!entry || !entry.isDirectory()) continue;
    const src = path.join(runnerRoot, entry.name);
    const dst = path.join(runnerRoot, pair.to);
    const renamed = entry.name !== pair.to;
    const by = renamed ? await blockerOf(taken, ctx, dst, entry.name, pair.to) : null;
    if (by !== null) {
      notes.push(note(CODES.HAMMOC_RUNNER_DIR_CONFLICT, 'warn', 'hammoc', `${heldBy('script-runner', dst, by)}; runner records under ${shown('script-runner', entry.name)} were left in place.`, { path: dst, from: src }));
      continue;
    }
    if (renamed) {
      taken.take(dst, src);
      ops.push({ phase: 'rename', provider: 'hammoc', kind: 'rename', from: src, to: dst, label: `${shown('script-runner', entry.name)} -> ${pair.to}` });
    }
    for await (const file of walk(src)) {
      const base = path.basename(file);
      if (!['meta.json', 'session-locks.json', 'named-sessions.json'].includes(base)) continue;
      if (base === 'meta.json') runnerInstances++;
      const count = await countLines(file, stateTransform);
      if (!count) continue;
      // meta.json's mtime identifies a paused runner episode; keep it so pending auto-resumes still match.
      ops.push({ phase: 'rewrite', provider: 'hammoc', kind: 'rewrite', file: path.join(dst, path.relative(src, file)), transform: stateTransform, count, bytes: await sizeOf(file), preserveTimes: true, label: shown('script-runner', pair.to, path.relative(src, file)) });
    }
  }

  const schedule = path.join(hammocHome, 'prompt-schedule.json');
  if (await exists(schedule)) {
    const count = await countLines(schedule, stateTransform);
    if (count) ops.push({ phase: 'rewrite', provider: 'hammoc', kind: 'rewrite', file: schedule, transform: stateTransform, count, bytes: await sizeOf(schedule), label: shown('~', '.hammoc', 'prompt-schedule.json') });
  }

  for (const pair of pairs) {
    const obsDir = path.join(hammocHome, 'observability');
    const obs = await findEntry(obsDir, `${pair.from}.jsonl`, ctx.ci);
    if (obs && obs.name !== `${pair.to}.jsonl`) {
      const src = path.join(obsDir, obs.name);
      const dst = path.join(obsDir, `${pair.to}.jsonl`);
      const by = await blockerOf(taken, ctx, dst, obs.name, `${pair.to}.jsonl`);
      if (by !== null) {
        notes.push(note(CODES.HAMMOC_OBSERVABILITY_CONFLICT, 'info', 'hammoc', `${heldBy('observability', dst, by)}; kept ${shown('observability', obs.name)} under its old name.`, { path: dst, from: src }));
      } else {
        taken.take(dst, src);
        ops.push({ phase: 'rename', provider: 'hammoc', kind: 'rename', from: src, to: dst, label: `${shown('observability', obs.name)} -> ${pair.to}.jsonl` });
      }
    }
    const archDir = path.join(hammocHome, 'methodology-archive');
    const arch = await findEntry(archDir, pair.from, ctx.ci);
    if (arch && arch.isDirectory() && arch.name !== pair.to) {
      const src = path.join(archDir, arch.name);
      const dst = path.join(archDir, pair.to);
      const by = await blockerOf(taken, ctx, dst, arch.name, pair.to);
      if (by !== null) {
        notes.push(note(CODES.HAMMOC_ARCHIVE_DIR_CONFLICT, 'warn', 'hammoc', `${heldBy('methodology-archive', dst, by)}; left ${shown('methodology-archive', arch.name)} in place.`, { path: dst, from: src }));
      } else {
        taken.take(dst, src);
        ops.push({ phase: 'rename', provider: 'hammoc', kind: 'rename', from: src, to: dst, label: `${shown('methodology-archive', arch.name)} -> ${pair.to}` });
      }
    }
    // The guarded baseline holds no absolute paths (accepted values, relative manifest
    // paths), so the folder moves as is: what matched the project's files before the move
    // still matches, and what did not still waits for a person (a move never accepts one).
    const guardedDir = path.join(hammocHome, 'guarded');
    const guarded = await findEntry(guardedDir, pair.from, ctx.ci);
    if (guarded && guarded.isDirectory() && guarded.name !== pair.to) {
      const src = path.join(guardedDir, guarded.name);
      const dst = path.join(guardedDir, pair.to);
      const by = await blockerOf(taken, ctx, dst, guarded.name, pair.to);
      if (by !== null) {
        notes.push(note(CODES.HAMMOC_GUARDED_DIR_CONFLICT, 'warn', 'hammoc', `${heldBy('guarded', dst, by)}; left ${shown('guarded', guarded.name)} in place.`, { path: dst, from: src }));
      } else {
        taken.take(dst, src);
        ops.push({ phase: 'rename', provider: 'hammoc', kind: 'rename', from: src, to: dst, label: `${shown('guarded', guarded.name)} -> ${pair.to}` });
      }
    }
  }

  let runs = null;
  try {
    runs = JSON.parse(await fsp.readFile(path.join(hammocHome, 'server-runs.json'), 'utf8'));
  } catch {
    runs = null;
  }
  if (serverRunning(runs)) {
    notes.push(note(CODES.HAMMOC_SERVER_RUNNING, 'warn', 'hammoc', 'A Hammoc server is running. Make sure this project has no open session, terminal or runner in Hammoc before applying.'));
    if (runnerInstances) notes.push(note(CODES.HAMMOC_RESTART_NEEDED, 'warn', 'hammoc', `This project has ${runnerInstances} script-runner record(s); restart Hammoc after the move so they are reloaded from the new location.`));
  }

  const touched = ops.filter((o) => o.provider === 'hammoc').length;
  return { ops, notes, summary: touched ? `${touched} change(s) in Hammoc state` : 'no Hammoc state for this project' };
}
