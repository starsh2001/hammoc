/**
 * Create a directory and its missing parents with a bounded number of calls.
 *
 * Node's `fs.mkdir(dir, { recursive: true })` reads every ENOENT as "a parent
 * is missing": it creates the parent and retries the child, with no bound. A
 * filesystem that refuses a new child with ENOENT although its parent exists —
 * Linux procfs (`/proc/<new name>`, `/proc/1/<new name>`) — turns that into a
 * loop that never settles and keeps the main thread busy until the server
 * restarts (RU-09.1.1 v2 #26). Here the nearest existing ancestor is found
 * first, each missing level is made with one non-recursive mkdir, and any
 * refusal is the caller's error — the call count is bounded by the path depth.
 */
import fs from 'fs/promises';
import path from 'path';

export async function mkdirStepwise(dir: string): Promise<void> {
  const target = path.resolve(dir);
  // The common case — the parent is there — is one call.
  try {
    await fs.mkdir(target);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      if ((await fs.stat(target)).isDirectory()) return;
      throw err;
    }
    if (code !== 'ENOENT') throw err;
  }
  // ENOENT: a parent is missing — or this filesystem refuses the name (procfs), which the
  // walk below reaches as an existing parent and a second ENOENT.
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      const stat = await fs.stat(current);
      if (!stat.isDirectory()) {
        throw Object.assign(new Error(`ENOTDIR: not a directory, mkdir '${current}'`), {
          code: 'ENOTDIR',
          path: current,
        });
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const parent = path.dirname(current);
      // A root that does not exist (a missing drive): nothing above it to create from.
      if (parent === current) throw err;
      missing.push(current);
      current = parent;
    }
  }
  for (let i = missing.length - 1; i >= 0; i--) {
    try {
      await fs.mkdir(missing[i]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      // Made in the meantime by someone else — fine only if it is a directory.
      if (!(await fs.stat(missing[i])).isDirectory()) throw err;
    }
  }
}
