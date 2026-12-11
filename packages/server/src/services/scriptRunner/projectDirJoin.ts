/**
 * Joining one project's runner records kept under two slugs (RU-09.1.1 v2 verify45 new-A).
 *
 * A long path's records may still sit under the name Hammoc wrote before it shortened long
 * names like the engine, while runs started since are kept under the engine's name. Both are
 * the same project's: before the bundled tool renames the old folder to the engine's name (it
 * refuses a destination that exists — right for another project's records), the engine-name
 * folder's contents join the old one, so the rename carries them all and rewrites the slug in
 * one journaled step.
 *
 * A project folder holds one directory per instance (random ids) and two tables shared by its
 * instances — `named-sessions.json` (name → session) and `session-locks.json` (session → lock).
 * Tables are joined key by key; a key both hold takes the value of the table written last (the
 * stores' own rule: the last write wins).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getProjectDir } from './paths.js';

const TABLES = new Set(['named-sessions.json', 'session-locks.json']);

function readTable(file: string): Record<string, unknown> {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`not a table: ${file}`);
  return raw as Record<string, unknown>;
}

function writeTable(file: string, text: string): void {
  const tmp = `${file}.join.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, file);
}

/** An entry of a runner folder as people read it, with this platform's separator (RU-09.1.1 v2 verify81 new-B). */
function shown(slug: string, name: string): string {
  return path.join('script-runner', slug, name);
}

/**
 * Why `fromSlug`'s runner folder cannot join `intoSlug`'s, or null when it can (or there is
 * nothing to join): an entry both hold that is not a shared table, or a table that cannot be read.
 */
export function runnerRecordsJoinProblem(fromSlug: string, intoSlug: string, root?: string): string | null {
  const from = getProjectDir(fromSlug, root);
  const into = getProjectDir(intoSlug, root);
  if (!existsSync(from) || !existsSync(into)) return null;
  for (const name of readdirSync(from)) {
    if (TABLES.has(name)) {
      try {
        readTable(path.join(from, name));
        if (existsSync(path.join(into, name))) readTable(path.join(into, name));
      } catch {
        return `${shown(fromSlug, name)} or ${shown(intoSlug, name)} cannot be read`;
      }
    } else if (existsSync(path.join(into, name))) {
      return `${shown(fromSlug, name)} and ${shown(intoSlug, name)} both exist`;
    }
  }
  return null;
}

/**
 * Join `fromSlug`'s runner folder into `intoSlug`'s and remove it. Answers how to take the join
 * back (each moved entry returned, each table as it was), or null when there was nothing to join.
 * Throws when `runnerRecordsJoinProblem` would answer a problem.
 */
export function joinRunnerRecords(fromSlug: string, intoSlug: string, root?: string): (() => void) | null {
  const from = getProjectDir(fromSlug, root);
  const into = getProjectDir(intoSlug, root);
  if (!existsSync(from) || !existsSync(into)) return null;
  const problem = runnerRecordsJoinProblem(fromSlug, intoSlug, root);
  if (problem) throw new Error(problem);

  const moved: string[] = [];
  const tables: Array<{ name: string; from: string; into: string | null }> = [];
  const undo = (): void => {
    mkdirSync(from, { recursive: true });
    for (const name of moved) {
      if (existsSync(path.join(into, name))) renameSync(path.join(into, name), path.join(from, name));
    }
    for (const t of tables) {
      writeTable(path.join(from, t.name), t.from);
      if (t.into === null) rmSync(path.join(into, t.name), { force: true });
      else writeTable(path.join(into, t.name), t.into);
    }
  };
  try {
    for (const name of readdirSync(from)) {
      const src = path.join(from, name);
      const dst = path.join(into, name);
      if (TABLES.has(name)) {
        const fromText = readFileSync(src, 'utf8');
        const intoText = existsSync(dst) ? readFileSync(dst, 'utf8') : null;
        let joined = fromText;
        if (intoText !== null) {
          const fromNewer = statSync(src).mtimeMs > statSync(dst).mtimeMs;
          const [older, newer] = fromNewer ? [readTable(dst), readTable(src)] : [readTable(src), readTable(dst)];
          joined = JSON.stringify({ ...older, ...newer }, null, 2);
        }
        tables.push({ name, from: fromText, into: intoText });
        writeTable(dst, joined);
        rmSync(src, { force: true });
      } else {
        renameSync(src, dst);
        moved.push(name);
      }
    }
    rmdirSync(from);
  } catch (err) {
    undo();
    throw err;
  }
  return undo;
}
