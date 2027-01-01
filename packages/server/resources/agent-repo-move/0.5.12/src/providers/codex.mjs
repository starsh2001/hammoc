// Codex lists threads from a SQLite index (~/.codex/state_N.sqlite: threads.cwd,
// project_roots.path), keeps each transcript as a rollout file whose
// session_meta / turn_context lines carry the cwd, and stores trusted projects
// in config.toml under lower-cased path keys — and approved hooks under keys that
// start with the absolute path of the file declaring the hook.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { countLines, exists, isZstd, mapLimit, readLines, sizeOf, walk, zstdAvailable } from '../fsx.mjs';
import { CODES, note } from '../errors.mjs';
import { compose, createKeyedRewriter } from '../rewriter.mjs';
import { eqPath, stripVerbatim } from '../paths.mjs';

const ACTIVE_WINDOW_MS = 2 * 60 * 1000;
const CWD_RE = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/g;

export async function loadSqlite() {
  try {
    return await import('node:sqlite');
  } catch {
    return null;
  }
}

function hasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info("${table}")`).all().some((c) => c.name === column);
  } catch {
    return false;
  }
}

/** Whether any cwd recorded in a rollout (session start or a later turn) is in the project. */
async function rolloutWorksIn(file, pathRw, firstLineOnly) {
  for await (const buf of readLines(file)) {
    const line = buf.toString('utf8');
    for (const m of line.matchAll(CWD_RE)) {
      try {
        if (pathRw.mapValue(JSON.parse(`"${m[1]}"`)) != null) return true;
      } catch {
        // malformed literal: ignore
      }
    }
    if (firstLineOnly) return false;
  }
  return false;
}

/**
 * The config.toml tables keyed by a path in the project: `[projects.'<path>']` (a trusted
 * project) and `[hooks.state."<hook file>:<event>:<i>:<j>"]` (an approved hook — the
 * approval is keyed by the absolute path of the file declaring the hook, so a move that
 * left it behind turned every approved project hook back to unapproved, and Codex skips
 * unapproved hooks). `split` cuts a key into the path and what follows it.
 */
const TOML_TABLES = [
  {
    headerRe: /^(\s*\[projects\.)(?:'([^']*)'|"((?:[^"\\]|\\.)*)")(\][^\n]*\n?)$/,
    split: (key) => [key, ''],
  },
  {
    headerRe: /^(\s*\[hooks\.state\.)(?:'([^']*)'|"((?:[^"\\]|\\.)*)")(\][^\n]*\n?)$/,
    split: (key) => {
      const m = /^(.*)(:[A-Za-z_]+:\d+:\d+)$/.exec(key);
      return m ? [m[1], m[2]] : null;
    },
  },
];

/** config.toml: rewrite the trusted-project and hook-approval table headers, refusing to create duplicates. */
export function transformCodexToml(text, ctx) {
  const lines = text.split(/(?<=\n)/);
  const headerOf = (line) => {
    for (const table of TOML_TABLES) {
      const m = table.headerRe.exec(line);
      if (m) return { table, m, key: m[2] ?? JSON.parse(`"${m[3]}"`) };
    }
    return null;
  };
  const keys = new Map(TOML_TABLES.map((table) => [table, []]));
  for (const line of lines) {
    const h = headerOf(line);
    if (h) keys.get(h.table).push(h.key);
  }
  // Two spellings of the project (a link's and the real path) can come to the same key.
  const made = new Map(TOML_TABLES.map((table) => [table, []]));
  let count = 0;
  const conflicts = [];
  const out = lines.map((line) => {
    const h = headerOf(line);
    if (!h) return line;
    const { table, m, key } = h;
    const parts = table.split(key);
    const mapped = parts && ctx.pathRw.mapValue(parts[0]);
    if (mapped == null) return line;
    const next = mapped + parts[1];
    if (next === key) return line;
    if ([...keys.get(table).filter((k) => k !== key), ...made.get(table)].some((k) => eqPath(k, next, ctx.ci))) {
      conflicts.push({ from: key, to: next });
      return line;
    }
    made.get(table).push(next);
    count++;
    const literal = m[2] !== undefined;
    const quoted = literal && !next.includes("'") ? `'${next}'` : JSON.stringify(next);
    return `${m[1]}${quoted}${m[4]}`;
  });
  return { text: out.join(''), count, conflicts };
}

/**
 * The project paths Codex's records name, in whatever spelling (RU-09.1.1 #46): the thread index
 * (`threads.cwd`, `project_roots.path`) and the paths config.toml keys trusted projects and hook
 * approvals by. Only read; what cannot be read is left to planCodex to report.
 */
export async function codexRecordedPaths(ctx) {
  const out = [];
  if (!(await exists(ctx.codexHome))) return out;
  const sqlite = await (ctx.loadSqlite ?? loadSqlite)();
  const names = await fsp.readdir(ctx.codexHome).catch(() => []);
  for (const file of sqlite ? names.filter((n) => /^state_\d+\.sqlite$/.test(n)).map((n) => path.join(ctx.codexHome, n)) : []) {
    let db;
    try {
      db = new sqlite.DatabaseSync(file, { readOnly: true });
    } catch {
      continue;
    }
    try {
      for (const [table, column] of [['threads', 'cwd'], ['project_roots', 'path']]) {
        if (!hasColumn(db, table, column)) continue;
        for (const row of db.prepare(`SELECT DISTINCT "${column}" AS v FROM "${table}"`).all()) if (typeof row.v === 'string') out.push(row.v);
      }
    } catch {
      // unreadable: planCodex reports it
    } finally {
      db.close();
    }
  }
  const text = await fsp.readFile(path.join(ctx.codexHome, 'config.toml'), 'utf8').catch(() => null);
  for (const line of text ? text.split(/(?<=\n)/) : []) {
    for (const table of TOML_TABLES) {
      const m = table.headerRe.exec(line);
      if (!m) continue;
      try {
        const parts = table.split(m[2] ?? JSON.parse(`"${m[3]}"`));
        if (parts) out.push(parts[0]);
      } catch {
        // a key that does not parse names nothing
      }
    }
  }
  return out;
}

export async function planCodex(ctx) {
  const ops = [];
  const notes = [];
  const codexHome = ctx.codexHome;
  if (!(await exists(codexHome))) return { ops, notes, summary: 'not installed' };

  const sqlite = await (ctx.loadSqlite ?? loadSqlite)();
  const dbFiles = (await fsp.readdir(codexHome)).filter((n) => /^state_\d+\.sqlite$/.test(n)).map((n) => path.join(codexHome, n));
  const rollouts = new Set();
  let threadCount = 0;

  if (dbFiles.length && !sqlite) {
    notes.push(note(CODES.SQLITE_UNAVAILABLE, 'warn', 'codex', 'node:sqlite is unavailable (needs Node 22.13+), so the Codex thread index is not updated; Codex may not list the moved threads.'));
  }
  if (sqlite) {
    for (const file of dbFiles) {
      let db;
      try {
        db = new sqlite.DatabaseSync(file, { readOnly: true });
      } catch (e) {
        notes.push(note(CODES.CODEX_DB_UNREADABLE, 'warn', 'codex', `Cannot open ${path.basename(file)}: ${e.message}`, { path: file }));
        continue;
      }
      try {
        for (const [table, column] of [['threads', 'cwd'], ['project_roots', 'path']]) {
          if (!hasColumn(db, table, column)) continue;
          const withRollout = table === 'threads' && hasColumn(db, 'threads', 'rollout_path');
          const rows = db.prepare(`SELECT rowid AS rowid, "${column}" AS v${withRollout ? ', rollout_path AS rp' : ''} FROM "${table}"`).all();
          const changes = [];
          for (const row of rows) {
            const next = ctx.pathRw.mapValue(row.v);
            if (next == null || next === row.v) continue;
            changes.push({ rowid: Number(row.rowid), old: row.v, new: next });
            if (row.rp) rollouts.add(stripVerbatim(row.rp));
          }
          if (table === 'threads') threadCount += changes.length;
          if (changes.length) {
            ops.push({ phase: 'sqlite', provider: 'codex', kind: 'sqlite', file, table, column, rows: changes, count: changes.length, label: `${path.basename(file)} ${table}.${column}` });
          }
        }
      } finally {
        db.close();
      }
    }
  }

  // Without the index, find the project's rollouts by their starting cwd; with
  // --deep, by any cwd a turn ran in. Sessions that merely mention the path in
  // conversation belong to other projects and are not touched.
  if (ctx.opts.deep || !sqlite || !dbFiles.length) {
    const all = [];
    for await (const f of walk(path.join(codexHome, 'sessions'))) if (f.endsWith('.jsonl') || f.endsWith('.jsonl.zst')) all.push(f);
    // Without zstd a compressed record cannot be searched for the project's cwd either.
    if (!zstdAvailable()) all.splice(0, all.length, ...all.filter((f) => !isZstd(f)));
    const hits = await mapLimit(all, 6, async (f) => ((await rolloutWorksIn(f, ctx.pathRw, !ctx.opts.deep)) ? f : null));
    hits.filter(Boolean).forEach((f) => rollouts.add(f));
  }

  const transform = compose(ctx.opts.minimal ? createKeyedRewriter(['cwd'], ctx.pathRw) : ctx.ownRw);
  // A thread Codex has not used for a while is kept compressed as `<rollout>.zst`, while its
  // index row still names `<rollout>`; resuming the thread unpacks it again.
  const found = new Set();
  for (const f of rollouts) {
    if (await exists(f)) found.add(f);
    else if (!isZstd(f) && (await exists(`${f}.zst`))) found.add(`${f}.zst`);
  }
  let existing = [...found];
  if (!zstdAvailable()) {
    const packed = existing.filter(isZstd);
    if (packed.length) {
      notes.push(note(CODES.ZSTD_UNAVAILABLE, 'warn', 'codex', `${packed.length} compressed Codex thread record(s) cannot be read without zstd (needs Node 22.15+), so their paths are not updated; Codex unpacks a thread when it resumes, and running the fix again then updates it.`));
      existing = existing.filter((f) => !isZstd(f));
    }
  }
  const counted = await mapLimit(existing, 4, async (f) => ({ f, count: await countLines(f, transform), bytes: await sizeOf(f) }));
  let rolloutFiles = 0;
  const now = Date.now();
  for (const { f, count, bytes } of counted) {
    if (!count) continue;
    rolloutFiles++;
    const st = await fsp.stat(f).catch(() => null);
    if (st && now - st.mtimeMs < ACTIVE_WINDOW_MS) {
      notes.push(note(CODES.RECENT_SESSION_WRITE, ctx.opts.force ? 'warn' : 'error', 'codex', `Codex thread ${path.basename(f)} was written ${Math.round((now - st.mtimeMs) / 1000)}s ago — finish that Codex session first${ctx.opts.force ? '' : ' (or pass --force)'}.`, { path: f }));
    }
    ops.push({ phase: 'rewrite', provider: 'codex', kind: 'rewrite', file: f, transform, count, bytes, label: path.join('sessions', '…', path.basename(f)) });
  }

  const cfg = path.join(codexHome, 'config.toml');
  if (await exists(cfg)) {
    const r = transformCodexToml(await fsp.readFile(cfg, 'utf8'), ctx);
    if (r.count) ops.push({ phase: 'rewrite', provider: 'codex', kind: 'rewrite-whole', file: cfg, count: r.count, bytes: await sizeOf(cfg), label: `${path.join('~', '.codex', 'config.toml')} (trusted projects, approved hooks)`, rewriteWhole: async (t) => transformCodexToml(t, ctx) });
    for (const c of r.conflicts) notes.push(note(CODES.CODEX_TRUST_CONFLICT, 'info', 'codex', `config.toml already trusts "${c.to}"; left the old entry "${c.from}" as is.`, { path: cfg }));
  }

  const summary = threadCount || rolloutFiles ? `${threadCount} indexed thread(s), ${rolloutFiles} rollout file(s)` : 'no threads recorded for this path';
  return { ops, notes, summary };
}
