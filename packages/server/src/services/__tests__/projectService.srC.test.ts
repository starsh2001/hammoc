/**
 * projectService — SR-C v2 verdict regressions (Story 65.5).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { projectService } from '../projectService.js';
import { withFileLock } from '../../utils/fileWriteQueue.js';

let tmp: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'project-src-'));
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('projectService — SR-C v2 verdict regressions', () => {
  // #16: the CLAUDE.md panel (and the MCP CLAUDE.md tools) save under the per-file queue;
  // a methodology switch rewriting the managed section in between must not write the
  // save away with the text it read before it.
  it('#16 the managed-section update waits for a CLAUDE.md save in progress instead of overwriting it', async () => {
    const claudeMd = path.resolve(tmp, 'CLAUDE.md');
    await fs.writeFile(claudeMd, '# Title\n\nold notes\n', 'utf-8');

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // A panel save: checked and written as one unit under the lock.
    const save = withFileLock(claudeMd, async () => {
      await held;
      await fs.writeFile(claudeMd, '# Title\n\nnotes the user just saved\n', 'utf-8');
    });

    const transition = projectService.updateMethodologyClaudeMdSection(tmp, 'bmad');
    await new Promise((r) => setTimeout(r, 50));
    release();
    await Promise.all([save, transition]);

    const after = await fs.readFile(claudeMd, 'utf-8');
    expect(after).toContain('notes the user just saved');
    expect(after).toContain('## Methodology');
  });
});
