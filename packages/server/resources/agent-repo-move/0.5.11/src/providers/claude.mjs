// Claude Code keeps one directory per project under ~/.claude/projects, named
// after the project path ("D:\repo\x" -> "D--repo-x"). Sessions are found by
// that directory name, so the directory must be renamed, and the paths written
// inside the transcripts (cwd, tool inputs, attachments), the session index
// (originalPath / projectPath / fullPath) and ~/.claude.json must follow.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { countLines, exists, hashFile, isDir, mapLimit, readLines, readdirSafe, sizeOf, walk } from '../fsx.mjs';
import { CODES, MoveError, note } from '../errors.mjs';
import { compose, createKeyedRewriter, createPathRewriter } from '../rewriter.mjs';
import { enginePath, eqPath, fullSlug, isInside, isProjectPath, oldHammocSlug, pathApi, pointsAt, slugPrefix, slugify, withDriveCase } from '../paths.mjs';

const TEXT_EXT = new Set(['.jsonl', '.json', '.md', '.txt']);
// history-cache belongs to Hammoc (removed by that provider); images are binary.
const SKIP_TOP_DIRS = new Set(['history-cache', 'images']);
const ACTIVE_WINDOW_MS = 2 * 60 * 1000;

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function firstCwd(file, maxBytes = 256 * 1024) {
  let seen = 0;
  for await (const buf of readLines(file)) {
    seen += buf.length;
    const m = buf.toString('utf8').match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (m) {
      try {
        return JSON.parse(`"${m[1]}"`);
      } catch {
        return null;
      }
    }
    if (seen > maxBytes) break;
  }
  return null;
}

/** The project path a Claude project directory belongs to, or null. */
async function detectProjectPath(dir) {
  const index = await readJson(path.join(dir, 'sessions-index.json'));
  if (index && typeof index.originalPath === 'string') return index.originalPath;
  if (index && Array.isArray(index.entries)) {
    const e = index.entries.find((x) => x && typeof x.projectPath === 'string');
    if (e) return e.projectPath;
  }
  const jsonl = [];
  for (const e of await readdirSafe(dir)) {
    if (e.isFile() && e.name.endsWith('.jsonl')) {
      const st = await fsp.stat(path.join(dir, e.name)).catch(() => null);
      if (st) jsonl.push({ file: path.join(dir, e.name), mtime: st.mtimeMs });
    }
  }
  jsonl.sort((a, b) => b.mtime - a.mtime);
  for (const { file } of jsonl.slice(0, 5)) {
    const cwd = await firstCwd(file);
    if (cwd) return cwd;
  }
  return null;
}

async function sameFile(a, b) {
  const [sa, sb] = await Promise.all([fsp.stat(a), fsp.stat(b)]);
  if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
  return (await hashFile(a)) === (await hashFile(b));
}

/**
 * The path the engine will work in for a project recorded at `projectPath` and going to
 * `next`. Worked out from where the project is now, so a recorded path spelled otherwise
 * (lower-case drive letter, all lower case, a link) still gives the engine's name; a folder
 * a link inside the project leads out of it to does not move.
 */
async function engineDestination(ctx, projectPath, next) {
  if (ctx.opts.alreadyMoved) return enginePath(next, ctx.platform, ctx.ci);
  const now = await enginePath(projectPath, ctx.platform, ctx.ci);
  if (!eqPath(now, ctx.fromEngine, ctx.ci) && !isInside(now, ctx.fromEngine, ctx.ci)) return now;
  return pathApi(ctx.platform).join(ctx.toEngine, now.slice(ctx.fromEngine.length));
}

/** Whether a path a folder's records name is this project's or in it, however it is spelled (links and 8.3 names followed). */
function namesThisProject(ctx, p) {
  if (ctx.pathRw.mapValue(p) != null) return true;
  try {
    const e = pointsAt(p, ctx.platform);
    return eqPath(e, ctx.fromEngine, ctx.ci) || isInside(e, ctx.fromEngine, ctx.ci);
  } catch {
    return false; // a share: no path this plan can call its own
  }
}

/**
 * Where a conversation in this folder started outside this project, or null: the first conversation
 * found whose first `cwd` is not this project's. Where a conversation started is whose it is — the
 * engine files it under the folder it started in (measured: every one of 4,717 real transcripts),
 * and more than half of them later work somewhere else — so a later `cd` tells nothing.
 */
async function conversationElsewhere(ctx, dir) {
  for (const e of await readdirSafe(dir)) {
    if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
    const cwd = await firstCwd(path.join(dir, e.name));
    if (cwd && !namesThisProject(ctx, cwd)) return cwd;
  }
  return null;
}

/**
 * Records only (the path stays): only the project's own folder written under another name
 * of the path (the whole name from before the length rule, the name of the spelling a link
 * gives it, the name Hammoc up to 1.9.0 wrote) takes the engine's name; every other folder
 * keeps its name.
 *
 * The name Hammoc up to 1.9.0 wrote is the only one of these that says nothing of the path —
 * the old name of `/-x/y` is the current name of `/x/y` — so it counts only under the path the
 * folder itself records, as registered ({@link oldHammocSlug}), never for a folder with no
 * path in its records (see ownsUnlabelledDir). The folder never goes into one holding another
 * project's records, and never takes along a conversation that started in another project, whose
 * engine would no longer find it: it is left under its old name, with a warning.
 */
async function recordsOnlySlug(ctx, projectPath, name, projectsDir, notes) {
  const engine = slugify(ctx.fromEngine);
  const same = (a, b) => (ctx.ci ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (same(name, engine) || !isProjectPath(ctx, projectPath)) return name;
  const renamed = withDriveCase(engine, name);
  if (ctx.fromNames.some((n) => same(name, n))) return renamed;
  if (!same(name, oldHammocSlug(projectPath))) return name;
  const target = path.join(projectsDir, renamed);
  const holder = await detectProjectPath(target);
  if (holder !== null && !namesThisProject(ctx, holder)) {
    notes.push(note(CODES.CLAUDE_MERGE_CONFLICT, 'warn', 'claude', `${path.join('projects', name)} keeps its old name: ${path.join('projects', renamed)} holds the records of another project (${holder}).`, { path: target }));
    return name;
  }
  const dir = path.join(projectsDir, name);
  const elsewhere = await conversationElsewhere(ctx, dir);
  if (elsewhere !== null) {
    notes.push(note(CODES.CLAUDE_MERGE_CONFLICT, 'warn', 'claude', `${path.join('projects', name)} keeps its old name: a conversation in it started in another project (${elsewhere}).`, { path: dir }));
    return name;
  }
  return renamed;
}

/** The folder name the engine looks for at the new path (the drive-letter case of the old folder kept). */
async function newSlugFor(ctx, projectPath, next, like) {
  return withDriveCase(slugify(await engineDestination(ctx, projectPath, next)), like);
}

/**
 * Whether a folder whose records name no project path belongs to <from>. Like the
 * engine: its own name (under the current rule, or written in full before it), or —
 * for a shortened name — the same first 200 characters with another hash and a
 * transcript whose cwd is <from>. <from> as given and as the engine knows it both count.
 */
async function ownsUnlabelledDir(ctx, name, dir) {
  const same = (a, b) => (ctx.ci ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (ctx.fromNames.some((n) => same(name, n))) return true;
  const wanted = [ctx.from, ctx.fromEngine].filter((p) => {
    const prefix = slugPrefix(p);
    return prefix && same(name.slice(0, prefix.length), prefix);
  }).map(fullSlug);
  if (!wanted.length) return false;
  for (const e of await readdirSafe(dir)) {
    if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
    const cwd = await firstCwd(path.join(dir, e.name));
    if (cwd && wanted.some((w) => same(fullSlug(cwd), w))) return true;
  }
  return false;
}

function isTextFile(file) {
  const base = path.basename(file);
  return TEXT_EXT.has(path.extname(file).toLowerCase()) || base === '.bmad-current-session' || base.endsWith('.rewind-dirty');
}

/** Merges the old project's session index into the one already at the new location. */
function mergeIndexes(targetText, sourceText, transform) {
  const target = JSON.parse(targetText);
  const source = JSON.parse(sourceText);
  const seen = new Set((target.entries || []).map((e) => e && e.sessionId));
  const extra = (source.entries || []).filter((e) => e && !seen.has(e.sessionId));
  const merged = { ...target, entries: [...(target.entries || []), ...extra] };
  // A change like any other: a merge that counts none is dropped and the old index removed, and
  // with it the project's registered path, when the old index is all that has it.
  const carried = typeof source.originalPath === 'string' && typeof merged.originalPath !== 'string';
  if (carried) merged.originalPath = source.originalPath;
  const text = `${JSON.stringify(merged, null, 2)}\n`;
  const r = transform(text);
  return { text: r.text, count: r.count + extra.length + (carried ? 1 : 0) };
}

function indentOf(text) {
  const m = text.match(/\n( +)"/);
  return m ? m[1].length : 2;
}

function mergeProjectEntry(target, source) {
  const out = { ...source, ...target };
  for (const key of ['allowedTools', 'enabledMcpjsonServers', 'disabledMcpjsonServers', 'mcpContextUris']) {
    if (Array.isArray(source?.[key]) || Array.isArray(target?.[key])) {
      out[key] = [...new Set([...(target?.[key] || []), ...(source?.[key] || [])])];
    }
  }
  if (source?.mcpServers || target?.mcpServers) out.mcpServers = { ...(source?.mcpServers || {}), ...(target?.mcpServers || {}) };
  return out;
}

function deepRewrite(value, rw, counter) {
  if (typeof value === 'string') {
    const r = rw.rewrite(value);
    counter.count += r.count;
    return r.text;
  }
  if (Array.isArray(value)) return value.map((v) => deepRewrite(v, rw, counter));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = deepRewrite(v, rw, counter);
    return out;
  }
  return value;
}

/** ~/.claude.json: per-project settings are keyed by path; githubRepoPaths lists paths. */
export function transformClaudeJson(text, ctx) {
  const data = JSON.parse(text);
  const counter = { count: 0 };
  const collisions = [];
  if (data.projects && typeof data.projects === 'object') {
    const keys = Object.keys(data.projects);
    const out = {};
    for (const key of keys) {
      const next = ctx.pathRw.mapValue(key);
      if (next == null || next === key) {
        if (!(key in out)) out[key] = data.projects[key];
        continue;
      }
      counter.count++;
      const existing = keys.find((k) => k !== key && ctx.pathRw.mapValue(k) == null && eqPath(k, next, ctx.ci));
      // The project can be keyed by two spellings (a link's and the real path); they meet here.
      const met = Object.keys(out).find((k) => eqPath(k, next, ctx.ci));
      if (existing) {
        collisions.push({ from: key, into: existing });
        out[existing] = mergeProjectEntry(out[existing] ?? data.projects[existing], data.projects[key]);
      } else if (met) {
        collisions.push({ from: key, into: met });
        out[met] = mergeProjectEntry(out[met], data.projects[key]);
      } else {
        out[next] = data.projects[key];
      }
    }
    data.projects = out;
  }
  let result = data;
  if (ctx.opts.minimal) {
    if (data.githubRepoPaths) result = { ...data, githubRepoPaths: deepRewrite(data.githubRepoPaths, ctx.pathRw, counter) };
  } else {
    result = deepRewrite(data, ctx.pathRw, counter);
  }
  const trailing = text.endsWith('\n') ? '\n' : '';
  return { text: JSON.stringify(result, null, indentOf(text)) + trailing, count: counter.count, collisions };
}

/**
 * The project paths Claude Code's records name, in whatever spelling (RU-09.1.1 #46): each
 * project folder's, and the keys of the per-project settings in ~/.claude.json. Each folder's
 * path is kept for the plan, which reads them again otherwise.
 */
export async function claudeRecordedPaths(ctx) {
  const projectsDir = path.join(ctx.claudeHome, 'projects');
  const byFolder = new Map();
  for (const entry of await readdirSafe(projectsDir)) {
    if (entry.isDirectory()) byFolder.set(entry.name, await detectProjectPath(path.join(projectsDir, entry.name)));
  }
  ctx.shared.claudeProjectPaths = byFolder;
  const settings = await readJson(ctx.claudeJson);
  const keys = settings?.projects && typeof settings.projects === 'object' ? Object.keys(settings.projects) : [];
  return [...[...byFolder.values()].filter(Boolean), ...keys];
}

export async function planClaude(ctx) {
  const ops = [];
  const notes = [];
  const claudeHome = ctx.claudeHome;
  const projectsDir = path.join(claudeHome, 'projects');
  const matches = [];
  ctx.shared.claudeMatches = matches;
  if (!(await isDir(claudeHome))) return { ops, notes, summary: 'not installed' };

  const sameDir = (a, b) => (ctx.ci ? a.toLowerCase() === b.toLowerCase() : a === b);
  const known = ctx.shared.claudeProjectPaths;
  for (const entry of await readdirSafe(projectsDir)) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(projectsDir, entry.name);
    let projectPath = known?.has(entry.name) ? known.get(entry.name) : await detectProjectPath(dir);
    let next = projectPath ? ctx.pathRw.mapValue(projectPath) : null;
    if (!projectPath && (await ownsUnlabelledDir(ctx, entry.name, dir))) {
      projectPath = ctx.from;
      next = ctx.to;
    }
    if (!next) continue;
    const newSlug = ctx.opts.recordsOnly ? await recordsOnlySlug(ctx, projectPath, entry.name, projectsDir, notes) : await newSlugFor(ctx, projectPath, next, entry.name);
    const newDir = path.join(projectsDir, newSlug);
    let mode = 'rename';
    if (newSlug === entry.name) mode = 'none';
    else if (ctx.ci && newSlug.toLowerCase() === entry.name.toLowerCase()) mode = 'rename';
    // Another folder of the same path (a long path also has the folder written in full
    // by Hammoc or agent-repo-move before the length rule) may be renamed there first.
    else if ((await exists(newDir)) || matches.some((x) => x.mode === 'rename' && sameDir(x.newDir, newDir))) mode = 'merge';
    matches.push({ dir, slug: entry.name, projectPath, newProjectPath: next, newSlug, newDir, mode, finalDir: mode === 'merge' || mode === 'rename' ? newDir : dir });
  }

  // A transcript written in the last minutes means an agent may still be running there, in
  // the folders records leave or are rewritten in and in the ones they merge into, whether
  // or not the target belongs to the path that moves. Renaming records only leaves a folder
  // that keeps its name alone. One note per folder: its first recent transcript.
  const now = Date.now();
  const watched = [];
  for (const m of matches) {
    if (!ctx.opts.recordsOnly || m.mode !== 'none') watched.push({ dir: m.dir, slug: m.slug });
    if (m.mode === 'merge') watched.push({ dir: m.newDir, slug: m.newSlug });
  }
  for (const [i, { dir, slug }] of watched.entries()) {
    if (watched.slice(0, i).some((w) => sameDir(w.dir, dir))) continue;
    for (const e of await readdirSafe(dir)) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      const st = await fsp.stat(path.join(dir, e.name)).catch(() => null);
      if (st && now - st.mtimeMs < ACTIVE_WINDOW_MS) {
        notes.push(note(CODES.RECENT_SESSION_WRITE, ctx.opts.force ? 'warn' : 'error', 'claude', `Session ${e.name} in ${slug} was written ${Math.round((now - st.mtimeMs) / 1000)}s ago — close agent sessions for this project first${ctx.opts.force ? '' : ' (or pass --force)'}.`, { path: path.join(dir, e.name) }));
        break;
      }
    }
  }

  for (const [mi, m] of matches.entries()) {
    const slugDirRw = m.mode === 'none' ? null : createPathRewriter({ from: m.dir, to: m.newDir, caseInsensitive: ctx.ci });
    // The project's own folder: everything that names the project path follows it.
    const transcriptRw = ctx.opts.minimal ? createKeyedRewriter(['cwd'], ctx.pathRw) : ctx.ownRw;
    const indexRw = ctx.opts.minimal ? createKeyedRewriter(['originalPath', 'projectPath', 'fullPath'], ctx.pathRw) : ctx.ownRw;
    const lineTransform = compose(transcriptRw, slugDirRw);
    const indexTransform = compose(indexRw, slugDirRw);

    if (m.mode === 'rename') {
      ops.push({ phase: 'rename', provider: 'claude', kind: 'rename', from: m.dir, to: m.newDir, label: `${path.join('projects', m.slug)} -> ${m.newSlug}` });
    }

    // What the target folder will hold when this merge runs: what is there now, plus
    // the folders of the same path renamed or merged into it before this one.
    const earlier = m.mode === 'merge' ? matches.slice(0, mi).filter((x) => x.mode !== 'none' && sameDir(x.newDir, m.newDir)) : [];
    const targetExists = await exists(m.newDir);
    if (m.mode === 'merge') {
      const message = earlier.length && !targetExists
        ? `${path.join('projects', m.slug)} and ${path.join('projects', earlier[0].slug)} belong to the same path; their sessions are merged into ${path.join('projects', m.newSlug)}.`
        : `${path.join('projects', m.newSlug)} already exists; the sessions of ${path.join('projects', m.slug)} are merged into it.`;
      notes.push(note(CODES.CLAUDE_SLUG_MERGE, 'info', 'claude', message, { path: m.newDir }));
    }

    let mergeIndexSource = null;
    let mergeIndexTarget = null;
    if (m.mode === 'merge') {
      const emptied = [];
      const key = (name) => (ctx.ci ? name.toLowerCase() : name);
      const subDirs = async (views, name) => {
        const out = [];
        for (const v of views) {
          const hit = (await readdirSafe(v)).find((x) => x.isDirectory() && key(x.name) === key(name));
          if (hit) out.push(path.join(v, hit.name));
        }
        return out;
      };
      // `views` are the folders whose entries will be in `dstDir` by the time this runs.
      const mergeDir = async (srcDir, dstDir, views, depth) => {
        const targetNames = new Map();
        for (const v of views) {
          for (const e of await readdirSafe(v)) if (!targetNames.has(key(e.name))) targetNames.set(key(e.name), { e, at: path.join(v, e.name) });
        }
        for (const e of await readdirSafe(srcDir)) {
          if (depth === 0 && e.name === 'history-cache') continue;
          const src = path.join(srcDir, e.name);
          const hit = targetNames.get(key(e.name));
          if (!hit) {
            ops.push({ phase: 'rename', provider: 'claude', kind: 'rename', from: src, to: path.join(dstDir, e.name), label: `merge ${path.relative(m.dir, src)} into ${path.join('projects', m.newSlug)}` });
          } else if (depth === 0 && e.name === 'sessions-index.json') {
            mergeIndexSource = src;
            mergeIndexTarget = hit.at;
          } else if (e.isDirectory() && hit.e.isDirectory()) {
            await mergeDir(src, path.join(dstDir, hit.e.name), await subDirs(views, e.name), depth + 1);
            emptied.push(src);
          } else if (e.isFile() && hit.e.isFile() && (await sameFile(src, hit.at))) {
            ops.push({ phase: 'remove', provider: 'claude', kind: 'remove', target: src, bytes: await sizeOf(src), label: `drop duplicate ${path.relative(m.dir, src)}` });
          } else {
            throw new MoveError(`Cannot merge Claude project folders: "${path.relative(m.dir, src)}" exists in both ${m.dir} and ${m.newDir}.`, { code: CODES.CLAUDE_MERGE_CONFLICT, path: src });
          }
        }
      };
      await mergeDir(m.dir, m.newDir, [...(targetExists ? [m.newDir] : []), ...earlier.map((x) => x.dir)], 0);
      for (const dir of emptied.reverse()) ops.push({ phase: 'cleanup', provider: 'claude', kind: 'remove', target: dir, label: `remove emptied ${path.relative(m.dir, dir)}` });
      ops.push({ phase: 'cleanup', provider: 'claude', kind: 'remove', target: m.dir, label: `remove emptied ${path.join('projects', m.slug)}` });
    }

    // Rewrites run after renames, so they target the final location.
    const files = [];
    for await (const file of walk(m.dir)) {
      const rel = path.relative(m.dir, file);
      const top = rel.split(/[\\/]/)[0];
      if (SKIP_TOP_DIRS.has(top) || !isTextFile(file)) continue;
      if (file === mergeIndexSource) continue;
      files.push({ file, rel });
    }
    const counted = await mapLimit(files, 8, async ({ file, rel }) => {
      const isIndex = path.basename(file) === 'sessions-index.json';
      const transform = isIndex ? indexTransform : lineTransform;
      return { rel, transform, count: await countLines(file, transform), bytes: await sizeOf(file), isIndex };
    });
    for (const c of counted) {
      if (!c.count) continue;
      ops.push({ phase: 'rewrite', provider: 'claude', kind: 'rewrite', file: path.join(m.finalDir, c.rel), transform: c.transform, count: c.count, bytes: c.bytes, label: path.join('projects', m.newSlug, c.rel) });
    }
    if (mergeIndexSource) {
      const target = path.join(m.newDir, 'sessions-index.json');
      const source = mergeIndexSource;
      ops.push({
        phase: 'rewrite',
        provider: 'claude',
        kind: 'rewrite-whole',
        file: target,
        count: 1,
        bytes: await sizeOf(mergeIndexTarget),
        label: `merge sessions-index.json into ${path.join('projects', m.newSlug)}`,
        rewriteWhole: async (text) => mergeIndexes(text, await fsp.readFile(source, 'utf8'), indexTransform),
      });
      ops.push({ phase: 'remove', provider: 'claude', kind: 'remove', target: source, bytes: await sizeOf(source), label: `old ${path.join('projects', m.slug, 'sessions-index.json')} (merged)` });
    }
  }

  const claudeJson = ctx.claudeJson;
  if (await exists(claudeJson)) {
    const text = await fsp.readFile(claudeJson, 'utf8');
    let r = null;
    try {
      r = transformClaudeJson(text, ctx);
    } catch (e) {
      notes.push(note(CODES.CLAUDE_JSON_UNPARSABLE, 'warn', 'claude', `${path.join('~', '.claude.json')} could not be parsed (${e.message}); left unchanged.`, { path: claudeJson }));
    }
    if (r && r.count) {
      ops.push({ phase: 'rewrite', provider: 'claude', kind: 'rewrite-whole', file: claudeJson, count: r.count, bytes: await sizeOf(claudeJson), label: path.join('~', '.claude.json'), rewriteWhole: async (t) => transformClaudeJson(t, ctx) });
      for (const c of r.collisions) notes.push(note(CODES.CLAUDE_JSON_MERGED, 'info', 'claude', `${path.join('~', '.claude.json')} already had settings for the new path ("${c.into}"); merged the old entry "${c.from}" into it.`, { path: claudeJson }));
    }
  }

  const history = path.join(claudeHome, 'history.jsonl');
  if (await exists(history)) {
    const transform = compose(ctx.opts.minimal ? createKeyedRewriter(['project'], ctx.pathRw) : ctx.pathRw);
    const count = await countLines(history, transform);
    if (count) ops.push({ phase: 'rewrite', provider: 'claude', kind: 'rewrite', file: history, transform, count, bytes: await sizeOf(history), label: path.join('~', '.claude', 'history.jsonl') });
  }

  const summary = matches.length
    ? `${matches.length} project folder(s): ${matches.map((m) => `${m.slug}${m.mode === 'none' ? '' : ` -> ${m.newSlug}${m.mode === 'merge' ? ' (merge)' : ''}`}`).join(', ')}`
    : 'no project folder for this path';
  return { ops, notes, summary };
}
