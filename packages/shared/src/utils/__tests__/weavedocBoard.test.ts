/**
 * Story BS-57: a WeaveDoc mine's open items as board cards — the same items the dashboard's
 * actions name, under the same ids, and nothing settled or unreadable.
 */

import { describe, expect, it } from 'vitest';
import type { MethodologyStatusEnvelope } from '../../types/methodologyStatus.js';
import { boardCardActionsFor, resolveBoardBadgeId } from '../boardCardActions.js';
import { methodologyDashboardActions } from '../methodologyDashboardActions.js';
import { weavedocBoardItems } from '../weavedocBoard.js';
import { weavedocStatus } from './methodologyFixtures.js';

const env = (status: ReturnType<typeof weavedocStatus>): MethodologyStatusEnvelope =>
  ({ methodology: 'weavedoc', status }) as MethodologyStatusEnvelope;

describe('weavedocBoardItems', () => {
  it('carries exactly the open items the dashboard actions name, under the same ids', () => {
    const status = weavedocStatus();
    const { items, conflictsUnknown } = weavedocBoardItems(status);
    const actionIds = methodologyDashboardActions(env(status))
      .actions.map((a) => a.id)
      .filter((id) => /^weavedoc-(conflict|human-queue|question|gap):/.test(id));

    expect(conflictsUnknown).toBe(false);
    expect(items.map((i) => i.id)).toEqual(actionIds);
    expect(items.map((i) => i.weavedoc?.kind)).toEqual(['conflict', 'humanQueue', 'question', 'gap', 'gap']);
  });

  it('leaves out what is settled and what the machine could not read', () => {
    const titles = weavedocBoardItems(weavedocStatus()).items.map((i) => i.title);
    for (const gone of ['Already closed', 'Old question', 'unreadable', 'Out of scope']) {
      expect(titles.join('\n')).not.toContain(gone);
    }
  });

  it('places every card in Open and offers no card action', () => {
    for (const item of weavedocBoardItems(weavedocStatus()).items) {
      expect(item.type).toBe('weavedoc');
      expect(resolveBoardBadgeId(item)).toBe('open');
      expect(boardCardActionsFor(item, { methodology: 'weavedoc' })).toEqual([]);
    }
  });

  it('names each ledger file and what the dialog needs', () => {
    const status = weavedocStatus({
      materials: [{ id: 'm001', title: 'Interview' }] as never,
      truths: [{ id: 't001', filePath: 'truths/t001.md' }] as never,
    });
    const [conflict, queue, question, gap, weak] = weavedocBoardItems(status).items;

    expect(conflict.title).toBe('Ships in May | Ships in June');
    expect(conflict.weavedoc).toMatchObject({
      file: '.weavedoc-state/conflicts.json',
      materialTitles: { m001: 'Interview' },
      targetFiles: { t001: 'truths/t001.md' },
    });
    // A document review's entry lives in that review.md.
    expect(queue.weavedoc).toMatchObject({ file: 'documents/d001/review.md', ownership: 'userOnly', text: 'Pick the launch market' });
    expect(question.weavedoc).toMatchObject({ file: 'questions.md', text: 'Who owns billing?' });
    expect(gap.weavedoc).toMatchObject({ file: 'gaps.md', gapKind: 'declared', gapConf: 'high' });
    expect(weak.weavedoc).toMatchObject({ gapConf: 'low' });
  });

  it("points a verify.md entry at the mine's configured truths directory", () => {
    const status = weavedocStatus();
    status.config.paths.truths = 'facts';
    status.verify.humanQueue = [{ state: 'open', ownership: 'machine', text: 'Recount', untagged: false }];
    const queue = weavedocBoardItems(status).items.find((i) => i.weavedoc?.kind === 'humanQueue');
    expect(queue?.weavedoc?.file).toBe('facts/verify.md');
  });

  it('shows a card the first line of a long text', () => {
    const status = weavedocStatus();
    status.questions = [{ status: 'open', text: '\nWho owns billing?\nSecond line', waiting: true, unrecognized: false }];
    const question = weavedocBoardItems(status).items.find((i) => i.weavedoc?.kind === 'question');
    expect(question?.title).toBe('Who owns billing?');
    expect(question?.weavedoc?.text).toBe('\nWho owns billing?\nSecond line');
  });

  it('says the conflicts are unknown — never zero — when conflicts.json was not read', () => {
    const status = weavedocStatus();
    status.machineState = { conflictsState: 'unknown', conflicts: [], idSequencesPresent: true };
    const read = weavedocBoardItems(status);
    expect(read.conflictsUnknown).toBe(true);
    expect(read.items.some((i) => i.weavedoc?.kind === 'conflict')).toBe(false);
    expect(read.items.length).toBeGreaterThan(0);
  });

  it('reads nothing past a closed version gate and says so; an uninitialized mine has nothing', () => {
    const closed = weavedocBoardItems(weavedocStatus({ mineVersion: { state: 'migration-required', projectVersion: 3, configVersion: 3, code: 'VER-V3-MIGRATE' } }));
    expect(closed).toEqual({ items: [], conflictsUnknown: false, closedGate: { state: 'migration-required', code: 'VER-V3-MIGRATE' } });
    const fresh = weavedocBoardItems(weavedocStatus({ mineVersion: { state: 'uninitialized', projectVersion: null, configVersion: null } }));
    expect(fresh).toEqual({ items: [], conflictsUnknown: false });
  });

  it('keeps the first of two items with one id, as the dashboard actions do', () => {
    const status = weavedocStatus();
    status.questions = [
      { status: 'open', text: 'Same?', waiting: true, unrecognized: false },
      { status: 'proposed', text: 'Same?', waiting: true, unrecognized: false },
    ];
    const questions = weavedocBoardItems(status).items.filter((i) => i.weavedoc?.kind === 'question');
    expect(questions).toHaveLength(1);
  });
});
