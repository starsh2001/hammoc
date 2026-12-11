/**
 * RU-04.2.1 v2 verdict regressions (Story 65.4) — the server halves of
 * dashboard findings: what the status payloads must carry so the dashboard's
 * next-step judgment can match the bundled runtimes, and the story-status
 * write that a stale screen must not win.
 * Real-fs fixtures (the main suites mock fs).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { grovespecStatusService } from '../grovespecStatusService.js';
import { bmadStatusService } from '../bmadStatusService.js';
import { issueService } from '../issueService.js';

let tmp: string;
let root: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ru0421-'));
  root = path.join(tmp, 'project');
  await fs.mkdir(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function writeFiles(files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf-8');
  }
}

const task = (id: string, status: string) =>
  `---\nid: ${id}\nname: ${id}\nrole: feature\nstatus: ${status}\nblocked_by: []\n---\n\n## Overview\nx\n`;

/** A `status --json` answer — only the parts the provider reads. */
const runtimeAnswer = (nodes: Array<{ id: string; status: string; next: string | null }>) => ({
  protocol: 'grovespec-status/v1',
  waits: { problems: [] },
  recheck: { broken: null, open: [] },
  retro: { owed: false, broken: null },
  nodes,
});

describe('RU-04.2.1 v2 — GroveSpec status payload', () => {
  it('#14 a tree file that exists but cannot be read is marked unreadable, not absent', async () => {
    // A directory where the tree file belongs: readFile fails with EISDIR, not ENOENT.
    await fs.mkdir(path.join(root, 'docs', 'tree.md'), { recursive: true });

    const res = await grovespecStatusService.getStatus(root);

    expect(res.specDocs.tree.exists).toBe(false);
    expect(res.specDocs.tree.unreadable).toBe(true);
    expect((res.parseErrors ?? []).some((e) => e.source === 'tree')).toBe(true);
  });

  it('#14 a missing tree file stays plain absent', async () => {
    const res = await grovespecStatusService.getStatus(root);

    expect(res.specDocs.tree.exists).toBe(false);
    expect(res.specDocs.tree.unreadable).toBeUndefined();
  });

  it('#15 a reopened draft the runtime routes to grow is listed in growNeededIds', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n- TASK-2\n',
      'docs/tasks/TASK-1.md': task('TASK-1', 'draft'),
      'docs/tasks/TASK-2.md': task('TASK-2', 'draft'),
      '.grovespec/review/TASK-1.verify.yaml':
        'target: TASK-1\ntarget_type: spec\nstatus: in-progress\nreopened_spec_digest: abc123\n',
    });
    const runtime = vi
      .spyOn(grovespecStatusService as unknown as { runtimeStatus: () => Promise<unknown> }, 'runtimeStatus')
      .mockResolvedValue(
        runtimeAnswer([
          { id: 'TASK-1', status: 'draft', next: 'grow (rewrite the reopened spec → verify)' },
          { id: 'TASK-2', status: 'draft', next: 'verify' },
        ]),
      );

    const res = await grovespecStatusService.getStatus(root);

    expect(runtime).toHaveBeenCalled();
    expect(res.derived.growNeededIds).toEqual(['TASK-1']);
    expect(res.reviews.find((r) => r.nodeId === 'TASK-1')?.reopenedSpec).toBe(true);
  });

  it('#15 when the runtime cannot answer, the reopened draft is neither grow nor verify', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks/TASK-1.md': task('TASK-1', 'draft'),
      '.grovespec/review/TASK-1.verify.yaml':
        'target: TASK-1\ntarget_type: spec\nstatus: in-progress\nreopened_spec_digest: abc123\n',
    });
    vi.spyOn(grovespecStatusService as unknown as { runtimeStatus: () => Promise<unknown> }, 'runtimeStatus')
      .mockRejectedValue(new Error('boom'));

    const res = await grovespecStatusService.getStatus(root);

    expect(res.derived.growNeededIds).toBeUndefined();
    expect(res.derived.stepUnknownIds).toEqual(['TASK-1']);
    expect((res.parseErrors ?? []).map((e) => e.message).join('\n')).toContain('TASK-1');
  });
});

describe('RU-04.2.1 v2 — BMad status payload', () => {
  it('#18 each epic carries its planned story ids, not only their count', async () => {
    await writeFiles({
      '.bmad-core/core-config.yaml': [
        'prd:',
        '  prdFile: docs/prd.md',
        '  prdSharded: false',
        'architecture:',
        '  architectureFile: docs/architecture.md',
        '  architectureSharded: false',
        'devStoryLocation: docs/stories',
        '',
      ].join('\n'),
      'docs/prd.md': '# PRD\n\n## Epic 1: One\n\n### Story 1.1: A\n\n### Story 1.2: B\n\n### Story 1.10: C\n',
      'docs/stories/1.1.a.md': '# Story 1.1: A\n\n## Status\n\nDone\n',
    });

    const res = await bmadStatusService.getStatus(root);
    const epic = res.epics.find((e) => e.number === 1);

    expect(epic?.plannedStories).toBe(3);
    expect(epic?.plannedStoryIds).toEqual(['1.1', '1.2', '1.10']);
  });
});

describe('RU-04.2.1 v2 — story status write (#3)', () => {
  const setup = async (status: string) => {
    await writeFiles({
      '.bmad-core/core-config.yaml': 'devStoryLocation: docs/stories\n',
      'docs/stories/5.8.story.md': `# Story 5.8: T\n\n## Status\n\n${status}\n`,
    });
  };
  const statusLine = async () =>
    (await fs.readFile(path.join(root, 'docs/stories/5.8.story.md'), 'utf-8')).split('\n')[4];

  it('writes when the story still has the status the caller acted on', async () => {
    await setup('Approved');

    await issueService.updateStoryStatus(root, 'story-5.8', 'In Progress', 'Approved');

    expect(await statusLine()).toBe('In Progress');
  });

  it('refuses and writes nothing when the story moved since (another device, the CLI)', async () => {
    await setup('Ready for Review');

    await expect(issueService.updateStoryStatus(root, 'story-5.8', 'In Progress', 'Approved')).rejects.toMatchObject({
      code: 'STORY_STATUS_CONFLICT',
    });
    expect(await statusLine()).toBe('Ready for Review');
  });
});

describe('RU-04.2.1 v2 #10 — the story revision a repeating step is told apart by', () => {
  const setup = (story: string) =>
    writeFiles({
      '.bmad-core/core-config.yaml': 'devStoryLocation: docs/stories\n',
      'docs/stories/5.8.story.md': story,
    });
  const revision = async () => (await bmadStatusService.getStatus(root)).epics.flatMap((e) => e.stories)[0]?.revision;
  const story = '# Story 5.8: T\n\n## Status\n\nReview\n\n## QA Results\n\nround 1\n';

  it('is the same while the story is unchanged and moves when anything writes it', async () => {
    await setup(story);
    const first = await revision();
    expect(first).toMatch(/^[0-9a-f]{12}$/);
    expect(await revision()).toBe(first);

    // A re-review appends its QA Results; the status line stays Review.
    await setup(`${story}\nround 2\n`);

    expect(await revision()).not.toBe(first);
  });
});
