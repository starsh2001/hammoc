/**
 * Story BS-35 (AC2): the pinned agent-repo-move copy — its folder, its package.json and
 * the server constant agree; it ships LICENSE/NOTICE and its declarations; and it loads.
 * Plus the design-memo slug parity: Hammoc's slug encoder and the tool's produce the
 * same folder name for every path shape.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AGENT_REPO_MOVE_VERSION, agentRepoMoveBundleDir, journalFolderPairs, loadAgentRepoMove } from '../agentRepoMoveBundle.js';
import { encodeClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';

describe('bundled agent-repo-move', () => {
  it('pins one version everywhere', () => {
    const dir = agentRepoMoveBundleDir();
    expect(path.basename(dir)).toBe(AGENT_REPO_MOVE_VERSION);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name: string; version: string };
    expect(pkg).toMatchObject({ name: 'agent-repo-move', version: AGENT_REPO_MOVE_VERSION });
    for (const file of ['LICENSE', 'NOTICE', 'README.md', 'src/index.mjs', 'src/index.d.mts', 'bin/agent-repo-move.mjs']) {
      expect(fs.existsSync(path.join(dir, file)), file).toBe(true);
    }
    expect(fs.existsSync(path.join(dir, 'test'))).toBe(false);
  });

  it('loads and reports the same version', async () => {
    const tool = await loadAgentRepoMove();
    expect(tool.VERSION).toBe(AGENT_REPO_MOVE_VERSION);
    expect(typeof tool.planMove).toBe('function');
    expect(tool.CODES.SOURCE_BUSY).toBe('SOURCE_BUSY');
  });

  it('encodes project folder names exactly like Hammoc does', async () => {
    const { slugify } = (await import(pathToFileURL(path.join(agentRepoMoveBundleDir(), 'src', 'paths.mjs')).href)) as { slugify: (p: string) => string };
    for (const p of [
      'D:\\repo\\hammoc',
      'C:\\Users\\me\\.myproject',
      'D:\\work\\My App (v2)\\x.y',
      'D:\\작업\\프로젝트',
      '/home/me/my_project',
      '/srv/a b/c.d',
      '/Users/me/日本語',
    ]) {
      expect(slugify(p), p).toBe(encodeClaudeProjectSlug(p));
    }
  });

  // RU-09.1.1 v2 verify106 #91: the folders a move took away, not the names it only added in case.
  it('reads the folder pairs a journal kept, as folder names', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-pairs-'));
    try {
      const write = (id: string, mapping: unknown) => {
        const dir = path.join(home, '.agent-repo-move', 'journal', id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'journal.json'), JSON.stringify({ meta: { mapping }, entries: [] }));
      };
      const projects = path.join(home, '.claude', 'projects');
      write('merged', {
        dirPairs: [{ from: path.join(projects, 'srv-app'), to: path.join(projects, '-srv-app') }],
        slugPairs: [{ from: 'srv-app', to: '-srv-app' }, { from: '-srv-link-app', to: '-srv-app' }],
      });
      write('older', { slugPairs: [{ from: 'srv-app', to: '-srv-app' }] });
      expect(await journalFolderPairs(home, 'merged')).toEqual([{ from: 'srv-app', to: '-srv-app' }]);
      expect(await journalFolderPairs(home, 'older')).toBeNull();
      expect(await journalFolderPairs(home, 'missing')).toBeNull();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
