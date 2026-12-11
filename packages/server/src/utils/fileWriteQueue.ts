/**
 * RU-10.1.1 #9: per-file write queue. The `expectedMtime` comparison and the
 * write it guards must run as one unit — otherwise two saves holding the same
 * mtime both pass the check and the later one silently overwrites the earlier.
 * Keys fold case on the case-insensitive platforms so `Foo.md` and `foo.md`
 * share one queue. Shared by every writer of a file another one also writes —
 * the harness files, the project `.mcp.json`, and the CLAUDE.md / AGENTS.md
 * managed section a methodology transition rewrites (SR-C v2 #16). A module of
 * its own so a writer far from the harness (projectService) takes the same queue
 * without importing the harness and socket layers.
 */
const writeQueues = new Map<string, Promise<void>>();

export async function withFileLock<T>(absolutePath: string, fn: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' || process.platform === 'darwin'
    ? absolutePath.toLowerCase()
    : absolutePath;
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const run = prev.then(fn);
  const tail = run.then(() => undefined, () => undefined);
  writeQueues.set(key, tail);
  try {
    return await run;
  } finally {
    if (writeQueues.get(key) === tail) writeQueues.delete(key);
  }
}
