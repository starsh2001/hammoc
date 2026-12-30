/**
 * Story BS-55: a GroveSpec 1.0 project's work packages on the board — read from the bundled 1.0
 * runtime in a real repository (the run the dashboard poll keeps), as read-only cards of their
 * own kinds. The badge they resolve to decides the column; no story path ever finds them.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { DEFAULT_BOARD_CONFIG, boardCardActionsFor, resolveBoardBadgeId, type BoardItem } from '@hammoc/shared';
import { issueService } from '../issueService.js';
import { runtimeStatusCacheV2 } from '../grovespecStatusV2.js';
import { planPackage, v2Project, type V2Project } from './grovespecV2Fixture.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'grovespec-board-'));
});

afterEach(async () => {
  runtimeStatusCacheV2.forget(root);
  await fs.rm(root, { recursive: true, force: true });
});

/** Two planned packages — WP-1 (opus, SPEC-2) and WP-2 (sonnet, SPEC-3) — and an issue. */
async function planned(): Promise<V2Project> {
  const p = await v2Project(root);
  await p.gs('package', 'add', 'opus', 'SPEC-2');
  await p.gs('package', 'add', 'sonnet', 'SPEC-3');
  await planPackage(p, 'WP-1', 'the totals row');
  await planPackage(p, 'WP-2', 'the export button', 'WP-1');
  await p.commitAll('plan #2: two packages');
  await issueService.createIssue(root, { title: 'Totals are off by one' });
  return p;
}

/** Set a package file's frontmatter status (and the stamps a closed one carries). */
async function setStatus(id: string, status: string): Promise<void> {
  const file = path.join(root, 'docs', 'packages', `${id}.md`);
  let text = await fs.readFile(file, 'utf-8');
  text = text.replace(/^status: .*$/m, `status: ${status}`);
  if (status !== 'planned') text = text.replace(/^opened:.*$/m, 'opened: 2026-11-08T01:00:00Z');
  if (status === 'closed') text = text.replace(/^closed:.*$/m, 'closed: 2026-11-08T03:00:00Z');
  await fs.writeFile(file, text, 'utf-8');
}

const column = (item: BoardItem) => DEFAULT_BOARD_CONFIG.badgeToColumn[resolveBoardBadgeId(item)];
const byId = (items: BoardItem[]) => new Map(items.map((i) => [i.id, i]));

// Each board read here runs the real runtime; the status walk runs it six times.
describe('issueService.getBoard — GroveSpec 1.0 work packages (Story BS-55)', { timeout: 60_000 }, () => {
  it('puts every package and a live package\'s works on the board, beside the issues', async () => {
    await planned();
    const { items, packageScanError } = await issueService.getBoard(root);
    expect(packageScanError).toBeUndefined();
    expect(items.map((i) => [i.type, i.id])).toEqual([
      ['issue', 'ISSUE-1'],
      ['package', 'WP-1'],
      ['work', 'WP-1/W1'],
      ['package', 'WP-2'],
      ['work', 'WP-2/W1'],
    ]);
    const wp1 = byId(items).get('WP-1')!;
    expect(wp1).toMatchObject({
      title: 'the totals row',
      status: 'planned',
      storyProgress: { total: 1, done: 0 },
      works: [{ id: 'W1', title: '<work title>', status: 'Todo' }],
      filePath: 'docs/packages/WP-1.md',
    });
    expect(wp1.updatedAt).toEqual(expect.any(Number));
    expect(byId(items).get('WP-1/W1')).toMatchObject({ title: '<work title>', status: 'Todo', filePath: 'docs/packages/WP-1.md' });
    // planned → To Do, a work not started → To Do.
    expect(column(wp1)).toBe('ToDo');
    expect(column(byId(items).get('WP-1/W1')!)).toBe('ToDo');
  });

  it('places each package status and work status in its column, and leaves a dropped package off', async () => {
    await planned();
    await setStatus('WP-1', 'fix');
    await setStatus('WP-2', 'dropped');
    let items = (await issueService.getBoard(root)).items;
    expect(items.some((i) => i.id === 'WP-2' || i.id === 'WP-2/W1')).toBe(false);
    expect(resolveBoardBadgeId(byId(items).get('WP-1')!)).toBe('fixing');
    expect(column(byId(items).get('WP-1')!)).toBe('Doing');

    for (const [status, col] of [['open', 'Doing'], ['review', 'Review']] as const) {
      await setStatus('WP-1', status);
      items = (await issueService.getBoard(root)).items;
      expect(column(byId(items).get('WP-1')!), status).toBe(col);
    }

    const file = path.join(root, 'docs', 'packages', 'WP-1.md');
    for (const [status, col] of [['In Progress', 'Doing'], ['Review', 'Review'], ['Done', 'Close']] as const) {
      await fs.writeFile(file, (await fs.readFile(file, 'utf-8')).replace(/^- Status: .*$/m, `- Status: ${status}`), 'utf-8');
      items = (await issueService.getBoard(root)).items;
      expect(column(byId(items).get('WP-1/W1')!), status).toBe(col);
    }
    expect(byId(items).get('WP-1')!.storyProgress).toEqual({ total: 1, done: 1 });
  });

  it('keeps a closed package in Close with its works in the card, not as cards of their own', async () => {
    await planned();
    await setStatus('WP-1', 'closed');
    const items = (await issueService.getBoard(root)).items;
    const wp1 = byId(items).get('WP-1')!;
    expect(column(wp1)).toBe('Close');
    expect(wp1.works).toEqual([{ id: 'W1', title: '<work title>', status: 'Todo' }]);
    expect(items.some((i) => i.id === 'WP-1/W1')).toBe(false);
    expect(items.some((i) => i.id === 'WP-2/W1')).toBe(true);
  });

  it('offers no action on them, and no story path finds them: the package file is never written', async () => {
    await planned();
    const file = path.join(root, 'docs', 'packages', 'WP-1.md');
    const before = await fs.readFile(file, 'utf-8');
    const items = (await issueService.getBoard(root)).items;
    for (const item of items.filter((i) => i.type === 'package' || i.type === 'work')) {
      expect(boardCardActionsFor(item, { methodology: 'grovespec' }), item.id).toEqual([]);
    }
    await expect(issueService.updateStoryStatus(root, 'WP-1/W1', 'Done')).rejects.toMatchObject({ code: 'STORY_NOT_FOUND' });
    await expect(issueService.updateStoryStatus(root, 'WP-1', 'Done')).rejects.toMatchObject({ code: 'STORY_NOT_FOUND' });
    await expect(issueService.updateIssue(root, 'WP-1/W1', { status: 'Done' })).rejects.toMatchObject({ code: 'INVALID_ISSUE_ID' });
    await expect(issueService.updateIssue(root, 'WP-1', { status: 'Done' })).rejects.toMatchObject({ code: 'ISSUE_NOT_FOUND' });
    expect(await fs.readFile(file, 'utf-8')).toBe(before);
  });

  it('shows the issues and says why when the runtime does not answer', async () => {
    const p = await planned();
    await p.write({ '.grovespec/config.yaml': 'version: 2\npaths:\n  issues: ../outside/\n' });
    const { items, packageScanError } = await issueService.getBoard(root);
    expect(items.map((i) => i.id)).toEqual(['ISSUE-1']);
    expect(packageScanError?.message).toMatch(/^status --json failed \(.*paths\.issues.*must be a relative path inside the project/);
  });

  it('reads no packages on a format-1 project or one without GroveSpec', async () => {
    const p = await planned();
    await p.write({ '.grovespec/config.yaml': 'version: 1\n' });
    expect((await issueService.getBoard(root)).items.map((i) => i.type)).toEqual(['issue']);
    await fs.rm(path.join(root, '.grovespec'), { recursive: true, force: true });
    const board = await issueService.getBoard(root);
    expect(board.items.map((i) => i.type)).toEqual(['issue']);
    expect(board.packageScanError).toBeUndefined();
  });
});
