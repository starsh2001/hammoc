/**
 * grovespecStatusService — RU-04.1 v2 verdict regressions (Story 65.4).
 * Real-fs fixtures, like the main suite (contract-default paths, no config).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { grovespecStatusService } from '../grovespecStatusService.js';

let tmp: string;
let root: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'grovespec-ru041-'));
  root = path.join(tmp, 'project');
  await fs.mkdir(root);
});

afterEach(async () => {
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

const messages = (res: Awaited<ReturnType<typeof grovespecStatusService.getStatus>>) =>
  (res.parseErrors ?? []).map((e) => e.message).join('\n');

const RESULT_SEAL = ['spec_digest: s1', `reviewed_commit: ${'a'.repeat(40)}`, 'task_evidence_digest: e1'];

describe('grovespecStatusService — RU-04.1 v2 verdict regressions', () => {
  it('#19 locations whose real path leaves the project (junction) are not read', async () => {
    await fs.mkdir(path.join(tmp, 'outside'));
    await fs.writeFile(path.join(tmp, 'outside', 'tree.md'), '- TASK-1\nAPI_KEY=secret-value\n');
    await fs.symlink(path.join(tmp, 'outside'), path.join(root, 'docs'), 'junction');

    const res = await grovespecStatusService.getStatus(root);

    expect(JSON.stringify(res)).not.toContain('secret-value');
    expect(res.tree).toEqual([]);
    expect(messages(res)).toContain("paths.tree ('docs/tree.md') resolves outside the project");
  });

  it('#28 an unreadable review or tasks directory is reported, not shown as empty', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks': 'a file where the directory belongs',
      '.grovespec/review': 'a file where the directory belongs',
    });

    const res = await grovespecStatusService.getStatus(root);

    expect(messages(res)).toMatch(/review directory could not be listed \(.*ENOTDIR.*\) — review records are unknown, not absent/);
    expect(messages(res)).toMatch(/tasks directory could not be listed \(.*ENOTDIR.*\) — node state is unknown, not absent/);
  });

  it("#29 a single-quoted task status is not done — the runtime keeps the quotes", async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks/TASK-1.md': task('TASK-1', "'done'"),
    });

    const res = await grovespecStatusService.getStatus(root);

    expect(res.derived.progress).toEqual({ done: 0, total: 1 });
    expect(res.tree[0].status).toBe("'done'");
  });

  it('#29 a quoted review verdict / gate binding is not a pending approval', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks/TASK-1.md': task('TASK-1', 'reviewed'),
      '.grovespec/review/TASK-1.review.yaml': ['status: "passed"', 'approved_by: "pending"', ...RESULT_SEAL, ''].join('\n'),
    });

    const res = await grovespecStatusService.getStatus(root);

    expect(res.derived.pendingApprovals).toEqual([]);
    expect(res.derived.confirmGateIds).toEqual([]);
  });

  it('#30 a passed + pending record without its seal evidence is not a gate; with it, it is', async () => {
    await writeFiles({
      'docs/tree.md': '- TASK-1\n',
      'docs/tasks/TASK-1.md': task('TASK-1', 'reviewed'),
      '.grovespec/review/TASK-1.review.yaml': 'status: passed\napproved_by: pending\n',
    });
    const unsealed = await grovespecStatusService.getStatus(root);
    expect(unsealed.derived.confirmGateIds).toEqual([]);
    expect(unsealed.derived.pendingApprovals).toEqual([]);

    await writeFiles({
      '.grovespec/review/TASK-1.review.yaml': ['status: passed', 'approved_by: pending', ...RESULT_SEAL, ''].join('\n'),
    });
    const sealed = await grovespecStatusService.getStatus(root);
    expect(sealed.derived.confirmGateIds).toEqual(['TASK-1']);
    expect(sealed.derived.pendingApprovals).toEqual([{ nodeId: 'TASK-1', kind: 'review' }]);
  });
});
