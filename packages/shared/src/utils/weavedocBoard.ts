/**
 * Story BS-57: a WeaveDoc mine's open items as board cards.
 *
 * The board shows what the dashboard's open-items card used to list — open conflicts, the open
 * human-queue entries (untagged ones included), waiting questions and open gaps (weak signals
 * included) — read from the same status, partitioned by the same rules and named by the same
 * action ids `hammoc_methodology_action_run` takes. What is settled (answered, accepted, ruled,
 * closed) is not here, and neither is a record the machine could not read: that is a format
 * error, and the dashboard's read notice keeps it.
 */

import type { BoardItem, WeavedocBoardDetail } from '../types/board.js';
import type { WeavedocMineVersion, WeavedocStatus } from '../types/weavedocStatus.js';
import {
  weavedocConflictActionId,
  weavedocGapActionId,
  weavedocHumanQueueActionId,
  weavedocQuestionActionId,
} from './methodologyDashboardActions.js';
import { weavedocHumanQueueFile } from './weavedocActions.js';
import { weavedocArtifactPath } from './weavedocArtifacts.js';
import { partitionGaps, partitionHumanQueue, partitionQuestions } from './weavedocOpenItems.js';

export interface WeavedocBoardRead {
  items: BoardItem[];
  /** conflicts.json could not be read — the conflict count is unknown, not zero. */
  conflictsUnknown: boolean;
  /** The mine's version gate is closed — nothing was read past it. */
  closedGate?: Pick<WeavedocMineVersion, 'state' | 'code'>;
}

const HUMAN_QUEUE_GROUPS = ['userOnly', 'recommended', 'machine', 'untagged'] as const;

/** A card shows the first line; the whole text is in its processing dialog. */
function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim() !== '')?.trim() ?? text;
}

/** A conflict's `created` date as a card time, when it reads as one. */
function createdAt(created: string | undefined): number | undefined {
  if (created === undefined) return undefined;
  const ms = Date.parse(created);
  return Number.isNaN(ms) ? undefined : ms;
}

export function weavedocBoardItems(status: WeavedocStatus): WeavedocBoardRead {
  const { state, code } = status.mineVersion;
  // No mine yet: nothing to rule on. A closed gate: nothing past it was parsed.
  if (state === 'uninitialized') return { items: [], conflictsUnknown: false };
  if (state !== 'supported') return { items: [], conflictsUnknown: false, closedGate: { state, ...(code ? { code } : {}) } };

  const items: BoardItem[] = [];
  // The dashboard's actions keep the first of two items with one id; so does the board.
  const seen = new Set<string>();
  const add = (id: string, title: string, weavedoc: WeavedocBoardDetail, updatedAt?: number) => {
    if (seen.has(id)) return;
    seen.add(id);
    items.push({ id, type: 'weavedoc', title, status: 'open', weavedoc, ...(updatedAt !== undefined ? { updatedAt } : {}) });
  };

  const conflictsUnknown = status.machineState.conflictsState === 'unknown';
  if (!conflictsUnknown) {
    const materials = new Map(status.materials.map((m) => [m.id, m.title]));
    const truths = new Map(status.truths.map((t) => [t.id, t.filePath]));
    for (const conflict of status.machineState.conflicts) {
      const materialTitles: Record<string, string> = {};
      for (const c of conflict.candidates) {
        const title = materials.get(c.source);
        if (title !== undefined) materialTitles[c.source] = title;
      }
      const targetFiles: Record<string, string> = {};
      for (const target of conflict.targets) {
        const file = truths.get(target);
        if (file !== undefined) targetFiles[target] = file;
      }
      const claims = conflict.candidates.map((c) => c.claim).join(' | ');
      add(
        weavedocConflictActionId(conflict),
        claims !== '' ? firstLine(claims) : (conflict.note ?? conflict.id),
        {
          kind: 'conflict',
          file: weavedocArtifactPath(status.config, 'conflicts'),
          conflict,
          materialTitles,
          targetFiles,
        },
        createdAt(conflict.created),
      );
    }
  }

  const queue = partitionHumanQueue(status.verify.humanQueue);
  for (const ownership of HUMAN_QUEUE_GROUPS) {
    for (const entry of queue[ownership]) {
      add(weavedocHumanQueueActionId(entry), firstLine(entry.text), {
        kind: 'humanQueue',
        file: weavedocHumanQueueFile(entry, status.config.paths.truths),
        text: entry.text,
        ownership,
        ...(entry.undeclaredState ? { undeclaredState: true as const } : {}),
      });
    }
  }

  for (const question of partitionQuestions(status.questions).waiting) {
    add(weavedocQuestionActionId(question), firstLine(question.text), {
      kind: 'question',
      file: weavedocArtifactPath(status.config, 'questions'),
      text: question.text,
    });
  }

  const gaps = partitionGaps(status.gaps);
  for (const gap of [...gaps.open, ...gaps.openLowConf]) {
    add(weavedocGapActionId(gap), firstLine(gap.text), {
      kind: 'gap',
      file: weavedocArtifactPath(status.config, 'gaps'),
      text: gap.text,
      ...(gap.kind !== undefined ? { gapKind: gap.kind } : {}),
      ...(gap.conf !== undefined ? { gapConf: gap.conf } : {}),
    });
  }

  return { items, conflictsUnknown };
}
