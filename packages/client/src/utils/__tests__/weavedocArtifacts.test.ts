/**
 * weavedocArtifacts Tests
 * [Source: Story 45.4 - Task 1.3]
 *
 * The parity block at the bottom is the gate this module exists for: the three
 * partitions mirror the server's `computeDerived`, and a rule that quietly stops
 * mirroring it produces a list SHORTER than the count in its own section header
 * — a divergence no banner explains and no other test would notice.
 */

import { describe, it, expect } from 'vitest';
import type { WeavedocConfig, WeavedocGap, WeavedocHumanQueueEntry, WeavedocQuestion } from '@hammoc/shared';

import {
  WEAVEDOC_OPEN_SECTIONS,
  partitionGaps,
  partitionHumanQueue,
  partitionQuestions,
  weavedocArtifactPath,
} from '../weavedocArtifacts';
import { makeWeavedocStatus } from '../../test-utils/weavedocFixtures';

const DEFAULT_CONFIG: WeavedocConfig = {
  paths: { inbox: 'inbox', materials: 'materials', truths: 'truths', documents: 'documents' },
};

const RELOCATED_CONFIG: WeavedocConfig = {
  paths: { inbox: '수집함', materials: 'src/자료', truths: 'knowledge/cards', documents: 'out' },
};

const HUMAN_QUEUE: WeavedocHumanQueueEntry[] = [
  { state: 'open', ownership: 'user-only', text: '[open] [user-only] 세하 나이 확정', untagged: false },
  { state: 'open', ownership: 'recommended', text: '[open] [recommended] 레퍼런스 대조', untagged: false },
  { state: 'open', ownership: 'machine', text: '[open] [machine] digest 재계산', untagged: false },
  { state: 'open', text: '[open] 태그가 없는 항목', untagged: true },
  // Not ruled and carrying no ownership tag: the server counts it whatever the
  // state word is, so narrowing to `open` here would lose it.
  { state: 'deferred', text: '[deferred] 태그가 없는 항목', untagged: true, undeclaredState: true },
  { state: 'ruled', ownership: 'user-only', text: '[ruled] 판정 완료', untagged: false },
  { state: 'ruled', text: '[ruled] 태그 없이 판정 완료', untagged: false },
  // An undeclared state word waits as untagged even WITH an ownership word —
  // the bundled `weavedoc status` counts it so (RU-04.1 #23, WeaveDoc 0.7.14).
  { state: 'deferred', ownership: 'machine', text: '[deferred] [machine] 보류', untagged: true, undeclaredState: true },
];

const QUESTIONS: WeavedocQuestion[] = [
  { status: 'open', text: '[open] 데뷔 시점은?', waiting: true, unrecognized: false },
  { status: 'proposed', text: '[proposed] 리더는 세하로?', waiting: true, unrecognized: false },
  { status: '???', text: '들여쓰기만 된 고아 줄', waiting: false, unrecognized: true },
  { status: 'answered', text: '[answered] 멤버 수는 5명', waiting: false, unrecognized: false },
];

const GAPS: WeavedocGap[] = [
  { section: 'open', kind: 'declared', conf: 'high', text: '[declared] 연표 미확정', malformed: false },
  { section: 'open', kind: 'reference', conf: 'med', text: '[reference] m012 참조 끊김', malformed: false },
  { section: 'open', kind: 'symmetry', conf: 'low', text: '[symmetry] 멤버별 서술 불균형', malformed: false },
  { section: 'open', text: '- 종류를 못 읽은 줄', malformed: true },
  { section: 'accepted', kind: 'declared', conf: 'high', text: '[declared] 의도적 공백', malformed: false },
];

describe('weavedocArtifactPath', () => {
  it('keeps the root-fixed artifacts at the mine root', () => {
    expect(weavedocArtifactPath(DEFAULT_CONFIG, 'catalog')).toBe('catalog.md');
    expect(weavedocArtifactPath(DEFAULT_CONFIG, 'questions')).toBe('questions.md');
    expect(weavedocArtifactPath(DEFAULT_CONFIG, 'gaps')).toBe('gaps.md');
  });

  it('joins the truths directory for the verify state, its ledger and the changelog', () => {
    expect(weavedocArtifactPath(DEFAULT_CONFIG, 'verify')).toBe('truths/verify.md');
    expect(weavedocArtifactPath(DEFAULT_CONFIG, 'verifyLedger')).toBe('truths/verify-ledger.tsv');
    expect(weavedocArtifactPath(DEFAULT_CONFIG, 'changelog')).toBe('truths/changelog.md');
  });

  it('joins the materials directory for the intake ledger', () => {
    expect(weavedocArtifactPath(DEFAULT_CONFIG, 'intakeLedger')).toBe('materials/intake-ledger.tsv');
  });

  it('follows a relocated config for the four directory-bound artifacts', () => {
    expect(weavedocArtifactPath(RELOCATED_CONFIG, 'verify')).toBe('knowledge/cards/verify.md');
    expect(weavedocArtifactPath(RELOCATED_CONFIG, 'verifyLedger')).toBe(
      'knowledge/cards/verify-ledger.tsv',
    );
    expect(weavedocArtifactPath(RELOCATED_CONFIG, 'changelog')).toBe('knowledge/cards/changelog.md');
    expect(weavedocArtifactPath(RELOCATED_CONFIG, 'intakeLedger')).toBe(
      'src/자료/intake-ledger.tsv',
    );
    // Root-fixed artifacts do not move with the directories.
    expect(weavedocArtifactPath(RELOCATED_CONFIG, 'catalog')).toBe('catalog.md');
  });

  it('keeps the machine state at its literal path under any config', () => {
    expect(weavedocArtifactPath(DEFAULT_CONFIG, 'conflicts')).toBe('.weavedoc-state/conflicts.json');
    expect(weavedocArtifactPath(RELOCATED_CONFIG, 'conflicts')).toBe(
      '.weavedoc-state/conflicts.json',
    );
  });
});

describe('WEAVEDOC_OPEN_SECTIONS', () => {
  it('is the single spelling of the five open-item axes, in order', () => {
    expect([...WEAVEDOC_OPEN_SECTIONS]).toEqual([
      'conflicts',
      'humanQueue',
      'delta',
      'questions',
      'gaps',
    ]);
  });
});

describe('partitionHumanQueue', () => {
  it('groups open entries by ownership and never merges them', () => {
    const groups = partitionHumanQueue(HUMAN_QUEUE);

    expect(groups.userOnly.map((e) => e.ownership)).toEqual(['user-only']);
    expect(groups.recommended.map((e) => e.ownership)).toEqual(['recommended']);
    expect(groups.machine.map((e) => e.ownership)).toEqual(['machine']);
  });

  it('keeps an untagged entry whatever its state word is', () => {
    const groups = partitionHumanQueue(HUMAN_QUEUE);

    // The `deferred` one is the case a `state === 'open'` narrowing would drop.
    expect(groups.untagged.map((e) => e.state)).toEqual(['open', 'deferred', 'deferred']);
  });

  it('drops ruled entries and never files an undeclared state under its ownership word', () => {
    const groups = partitionHumanQueue(HUMAN_QUEUE);
    const shown = [...groups.userOnly, ...groups.recommended, ...groups.machine, ...groups.untagged];

    expect(shown.some((e) => e.state === 'ruled')).toBe(false);
    expect(groups.machine.some((e) => e.text.includes('[deferred] [machine]'))).toBe(false);
    expect(groups.untagged.some((e) => e.text.includes('[deferred] [machine]'))).toBe(true);
    expect(shown).toHaveLength(6);
  });
});

describe('partitionQuestions', () => {
  it('splits waiting, unrecognized and answered without overlap', () => {
    const groups = partitionQuestions(QUESTIONS);

    expect(groups.waiting.map((q) => q.status)).toEqual(['open', 'proposed']);
    expect(groups.unrecognized.map((q) => q.status)).toEqual(['???']);
    expect(groups.answered.map((q) => q.status)).toEqual(['answered']);
    expect(groups.waiting.length + groups.unrecognized.length + groups.answered.length).toBe(
      QUESTIONS.length,
    );
  });
});

describe('partitionGaps', () => {
  it('splits open, weak-signal, malformed and accepted', () => {
    const groups = partitionGaps(GAPS);

    expect(groups.open.map((g) => g.kind)).toEqual(['declared', 'reference']);
    expect(groups.openLowConf.map((g) => g.kind)).toEqual(['symmetry']);
    expect(groups.malformed).toHaveLength(1);
    expect(groups.accepted).toHaveLength(1);
  });

  it('never raises a malformed warning for an accepted bullet', () => {
    const groups = partitionGaps([
      { section: 'accepted', text: '- 읽히지 않지만 이미 수용됨', malformed: true },
    ]);

    expect(groups.malformed).toHaveLength(0);
    expect(groups.accepted).toHaveLength(1);
  });
});

describe('partition parity with derived.openItems', () => {
  it('produces exactly the counts the server rolled up for the same mine', () => {
    // The header prints `derived`, the body prints these lists. If the two ever
    // disagree the reader cannot trust either one.
    //
    // The numbers below are hand-written into the fixture, so this test alone
    // cannot tell whether the server would really roll these entries up this way.
    // Its pair does: `weavedocStatusService.test.ts` ("partition parity with the
    // client mirror") writes THESE SAME entries as real files and asserts these
    // same numbers out of `computeDerived`. Change an entry here, change it there.
    const status = makeWeavedocStatus({
      verify: { humanQueue: HUMAN_QUEUE },
      questions: QUESTIONS,
      gaps: GAPS,
      openItems: {
        questions: 2,
        questionsUnrecognized: 1,
        gaps: 2,
        gapsLowConf: 1,
        gapsMalformed: 1,
      },
      humanQueueOpen: { userOnly: 1, recommended: 1, machine: 1, untagged: 3 },
    });
    const { openItems } = status.derived;

    const hq = partitionHumanQueue(status.verify.humanQueue);
    expect(hq.userOnly).toHaveLength(openItems.humanQueueOpen.userOnly);
    expect(hq.recommended).toHaveLength(openItems.humanQueueOpen.recommended);
    expect(hq.machine).toHaveLength(openItems.humanQueueOpen.machine);
    expect(hq.untagged).toHaveLength(openItems.humanQueueOpen.untagged);

    const questions = partitionQuestions(status.questions);
    expect(questions.waiting).toHaveLength(openItems.questions);
    expect(questions.unrecognized).toHaveLength(openItems.questionsUnrecognized);

    const gaps = partitionGaps(status.gaps);
    expect(gaps.open).toHaveLength(openItems.gaps);
    expect(gaps.openLowConf).toHaveLength(openItems.gapsLowConf);
    expect(gaps.malformed).toHaveLength(openItems.gapsMalformed);
  });
});
