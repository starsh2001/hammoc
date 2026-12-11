/**
 * Story 61.13: the story catalog computation, moved out of storyCatalogController so the
 * methodology tool reads the same catalog — three outcomes on a real temp project: not BMad,
 * no PRD, and a sharded PRD plus BS story files sorted numbered → BS.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildStoryCatalog } from '../storyCatalogService.js';

const roots: string[] = [];

async function project(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'story-catalog-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), content, 'utf-8');
  }
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => fs.rm(r, { recursive: true, force: true })));
});

describe('buildStoryCatalog', () => {
  it('no core-config → not-bmad', async () => {
    expect(await buildStoryCatalog(await project({ 'README.md': '# x' }))).toEqual({ kind: 'not-bmad' });
  });

  it('a config without PRD content or BS stories → no-prd', async () => {
    const root = await project({ '.bmad-core/core-config.yaml': 'prd:\n  prdFile: docs/prd.md\n' });
    expect(await buildStoryCatalog(root)).toEqual({ kind: 'no-prd' });
  });

  it('reads the sharded epics and the BS story files, numbered first then BS', async () => {
    const root = await project({
      '.bmad-core/core-config.yaml':
        'prd:\n  prdSharded: true\n  prdShardedLocation: docs/prd\n  epicFilePattern: epic-{n}*.md\ndevStoryLocation: docs/stories\n',
      'docs/prd/epic-2-search.md': '# Epic 2 Search\n### Story 2.1: Index\n### Story 2.2: Query\n',
      'docs/prd/epic-1-auth.md': '# Epic 1 Auth\n### Story 1.1: Login\n',
      'docs/stories/BS-3.fix-typo.md': '# Story BS-3: Fix typo\n',
    });
    const result = await buildStoryCatalog(root);
    expect(result.kind).toBe('ok');
    const stories = result.kind === 'ok' ? result.stories : [];
    expect(stories.map((s) => s.storyNum)).toEqual(['1.1', '2.1', '2.2', 'BS-3']);
    expect(stories[3]).toMatchObject({ epicNum: 'BS', storyIndex: 3, title: 'BS-3: Fix typo' });
  });

  // RU-15.1 v2 #6 — an asserted config value threw outside every try, and the
  // route (Express 4, async) then never answered.
  it('a config value of the wrong type reads as absent instead of throwing', async () => {
    const root = await project({
      '.bmad-core/core-config.yaml':
        'prd:\n  prdSharded: true\n  prdShardedLocation: docs/prd\n  epicFilePattern: ["epic-{n}*.md"]\ndevStoryLocation: 7\n',
      'docs/prd/epic-1-auth.md': '# Epic 1 Auth\n### Story 1.1: Login\n',
    });
    const result = await buildStoryCatalog(root);
    expect(result.kind).toBe('ok');
    expect(result.kind === 'ok' ? result.stories.map((s) => s.storyNum) : []).toEqual(['1.1']);

    const badLocation = await project({
      '.bmad-core/core-config.yaml': 'prd:\n  prdSharded: true\n  prdShardedLocation: [docs/prd]\n',
    });
    expect(await buildStoryCatalog(badLocation)).toEqual({ kind: 'no-prd' });
  });

  // RU-15.1 verify11 new-A — a config that is there but cannot be parsed was
  // answered as "no config / not BMad", the same value as a missing file.
  it('a config that is there but cannot be read as a mapping → config-unreadable, not not-bmad', async () => {
    const broken = await buildStoryCatalog(await project({ '.bmad-core/core-config.yaml': 'prd:\n  prdSharded: [\n' }));
    expect(broken.kind).toBe('config-unreadable');
    expect(broken.kind === 'config-unreadable' ? broken.reason : '').not.toMatch(/\n/);

    expect(await buildStoryCatalog(await project({ '.bmad-core/core-config.yaml': '' }))).toEqual({
      kind: 'config-unreadable',
      reason: 'not a YAML mapping',
    });
    expect(await buildStoryCatalog(await project({ '.bmad-core/core-config.yaml': '- a\n- b\n' }))).toEqual({
      kind: 'config-unreadable',
      reason: 'not a YAML mapping',
    });

    // A directory where the file should be: present, but not readable as a file.
    const dirRoot = await project({ '.bmad-core/core-config.yaml/x': '' });
    expect((await buildStoryCatalog(dirRoot)).kind).toBe('config-unreadable');

    // Still not BMad: no file at all, or a .bmad-core that is a file.
    expect(await buildStoryCatalog(await project({ '.bmad-core': 'x' }))).toEqual({ kind: 'not-bmad' });
  });
});
