/**
 * SR-C v2 #4: Codex records a hook approval in `~/.codex/config.toml` under
 * `[hooks.state."<hook file>:<event>:<i>:<j>"]` — keyed by the absolute path of the file
 * declaring the hook. A project move must carry those keys with the project (bundled
 * agent-repo-move 0.5.0), or every approved hook of the moved project reads as unapproved
 * and Codex skips it until a person approves each one again.
 * Real tool on a sandbox home.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { loadAgentRepoMove } from '../agentRepoMoveBundle.js';

let base: string;
let from: string;
let to: string;
let other: string;

const hookKey = (root: string) => JSON.stringify(`${path.join(root, '.codex', 'hooks.json')}:post_tool_use:0:0`);

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-hook-move-')));
  from = path.join(base, 'repos', 'app');
  to = path.join(base, 'moved', 'app');
  other = path.join(base, 'repos', 'other');
  await fs.mkdir(path.join(from, '.codex'), { recursive: true });
  await fs.writeFile(path.join(from, '.codex', 'hooks.json'), '{"hooks":{}}');
  await fs.mkdir(path.join(base, 'moved'), { recursive: true });
  await fs.mkdir(path.join(base, '.codex'), { recursive: true });
  await fs.writeFile(
    path.join(base, '.codex', 'config.toml'),
    `model = "x"\n\n[hooks.state.${hookKey(from)}]\ntrusted_hash = "sha256:aaa"\n\n[hooks.state.${hookKey(other)}]\ntrusted_hash = "sha256:bbb"\n`,
  );
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('bundled agent-repo-move × Codex hook approvals', () => {
  it("carries the moved project's hook approvals to its new path and leaves other projects' alone", async () => {
    const tool = await loadAgentRepoMove();
    const plan = await tool.planMove({ from, to, home: base, hammocHome: path.join(base, '.hammoc') });
    await tool.applyMove(plan);

    const toml = await fs.readFile(path.join(base, '.codex', 'config.toml'), 'utf-8');
    expect(toml).toContain(`[hooks.state.${hookKey(to)}]\ntrusted_hash = "sha256:aaa"`);
    expect(toml).toContain(`[hooks.state.${hookKey(other)}]\ntrusted_hash = "sha256:bbb"`);
    expect(toml).not.toContain(hookKey(from));
  });
});
