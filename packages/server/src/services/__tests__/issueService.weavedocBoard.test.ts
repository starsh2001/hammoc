/**
 * Story BS-57: a WeaveDoc project's open items on the board — read from the same status the
 * dashboard draws, appended after the issues as read-only cards; a read that fails or a closed
 * version gate is reported, never shown as an empty mine.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import type { ProjectSettings, WeavedocStatus } from '@hammoc/shared';
import { issueService } from '../issueService.js';
import { projectService } from '../projectService.js';
import { weavedocStatusService } from '../weavedocStatusService.js';

let root: string;

function mine(over: Record<string, unknown> = {}): WeavedocStatus {
  return {
    mineVersion: { state: 'supported', projectVersion: 4, configVersion: 4 },
    config: { paths: { inbox: 'inbox', materials: 'materials', truths: 'truths', documents: 'documents' } },
    truths: [],
    materials: [],
    machineState: {
      conflictsState: 'ok',
      conflicts: [{ id: 'c-001', targets: ['t001'], candidates: [{ claim: 'Ships in May', source: 'm001' }, { claim: 'Ships in June', source: 'm002' }] }],
    },
    changelog: { exists: true, confirmation: 'retired', lastConfirmed: null, unconfirmedBlocks: [] },
    verify: { exists: true, humanQueue: [{ state: 'open', ownership: 'user-only', text: 'Pick the launch market', untagged: false }] },
    questions: [{ status: 'open', text: 'Who owns billing?', waiting: true, unrecognized: false }],
    gaps: [{ section: 'open', kind: 'declared', conf: 'high', text: 'Pricing tiers are undefined', malformed: false }],
    parseErrors: [],
    ...over,
  } as unknown as WeavedocStatus;
}

function asMethodology(methodology: ProjectSettings['methodologyOverride']) {
  vi.spyOn(projectService, 'readProjectSettings').mockResolvedValue({ methodologyOverride: methodology } as ProjectSettings);
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'weavedoc-board-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe('issueService.getBoard — WeaveDoc open items (Story BS-57)', () => {
  it('appends one read-only card per open item after the issues', async () => {
    asMethodology('weavedoc');
    vi.spyOn(weavedocStatusService, 'readBoardStatus').mockResolvedValue(mine());
    await issueService.createIssue(root, { title: 'Totals are off by one' });

    const board = await issueService.getBoard(root);

    expect(board.weavedocScanError).toBeUndefined();
    expect(board.weavedocConflictsUnknown).toBeUndefined();
    expect(board.items.map((i) => [i.type, i.weavedoc?.kind ?? null])).toEqual([
      ['issue', null],
      ['weavedoc', 'conflict'],
      ['weavedoc', 'humanQueue'],
      ['weavedoc', 'question'],
      ['weavedoc', 'gap'],
    ]);
    expect(board.items[1]).toMatchObject({ id: 'weavedoc-conflict:c-001', status: 'open', weavedoc: { file: '.weavedoc-state/conflicts.json' } });
  });

  it('reads no mine on any other methodology', async () => {
    asMethodology('none');
    const read = vi.spyOn(weavedocStatusService, 'readBoardStatus');

    const board = await issueService.getBoard(root);

    expect(read).not.toHaveBeenCalled();
    expect(board.items.some((i) => i.type === 'weavedoc')).toBe(false);
  });

  it('reports a failed read and keeps the issues', async () => {
    asMethodology('weavedoc');
    vi.spyOn(weavedocStatusService, 'readBoardStatus').mockRejectedValue(new Error('runtime timed out'));
    await issueService.createIssue(root, { title: 'Totals are off by one' });

    const board = await issueService.getBoard(root);

    expect(board.weavedocScanError).toEqual({ message: 'runtime timed out' });
    expect(board.items.map((i) => i.type)).toEqual(['issue']);
  });

  it('reports a closed version gate instead of an empty mine', async () => {
    asMethodology('weavedoc');
    vi.spyOn(weavedocStatusService, 'readBoardStatus').mockResolvedValue(
      mine({ mineVersion: { state: 'migration-required', projectVersion: 3, configVersion: 3, code: 'VER-V3-MIGRATE' } }),
    );

    const board = await issueService.getBoard(root);

    expect(board.items).toEqual([]);
    expect(board.weavedocScanError?.message).toContain('version gate is closed (migration-required, VER-V3-MIGRATE)');
  });

  it('says the conflict count is unknown when conflicts.json could not be read', async () => {
    asMethodology('weavedoc');
    vi.spyOn(weavedocStatusService, 'readBoardStatus').mockResolvedValue(
      mine({ machineState: { conflictsState: 'unknown', conflicts: [] } }),
    );

    const board = await issueService.getBoard(root);

    expect(board.weavedocConflictsUnknown).toBe(true);
    expect(board.items.map((i) => i.weavedoc?.kind)).toEqual(['humanQueue', 'question', 'gap']);
  });
});
