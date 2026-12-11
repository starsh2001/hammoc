/**
 * A project's `.hammoc/` folder holds Hammoc's per-machine state for that
 * project (session names, pins, unread marks, permission modes, prompt
 * history, settings). It is not project content: a repository that tracks it
 * carries one person's IDE state, and every tool that wants a clean working
 * tree trips over it.
 */
import fs from 'fs/promises';
import path from 'path';
import { mkdirStepwise } from './mkdirStepwise.js';

/** The ignore file Hammoc drops into the folder: `*` covers every file in it, itself included. */
export const HAMMOC_DIR_GITIGNORE = '# Created by Hammoc: per-machine IDE state, not project content.\n*\n';

/**
 * Create `<projectRoot>/.hammoc/` and keep git out of it. A `.gitignore`
 * holding `*` inside the folder works whatever the repository layout (a
 * worktree, a project nested in a larger repository) and leaves the project's
 * own ignore rules untouched. An existing `.gitignore` there is never
 * overwritten, so a project that wants to share part of the folder edits it
 * once. Writing it is best-effort: the caller's own write must not fail over it.
 * The folder is made by `mkdirStepwise`: a project root that cannot hold a
 * subfolder (procfs) fails here instead of looping (RU-09.1.1 v2 new-A).
 * Returns the folder's absolute path.
 */
export async function ensureProjectHammocDir(projectRoot: string): Promise<string> {
  const dir = path.join(projectRoot, '.hammoc');
  await mkdirStepwise(dir);
  try {
    await fs.writeFile(path.join(dir, '.gitignore'), HAMMOC_DIR_GITIGNORE, { flag: 'wx' });
  } catch {
    // Already there (ours, or the project's own), or not writable: either way
    // the caller's write goes ahead.
  }
  return dir;
}
