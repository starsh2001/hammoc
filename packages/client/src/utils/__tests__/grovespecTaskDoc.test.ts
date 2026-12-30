/**
 * grovespecTaskDoc Tests
 * [Source: Story 42.4 - Task 1.2]
 *
 * The legacy-header case mirrors a real degrade input: the sandbox
 * expense-cli-5 documents carry Korean headers, so they have no Change Log here.
 */

import { describe, it, expect } from 'vitest';
import {
  grovespecChangeLogPath,
  parseGrovespecChangeLogFile,
  parseGrovespecTaskDoc,
  resolveGrovespecChangeLog,
} from '../grovespecTaskDoc';

const FULL_DOC = `---
id: TASK-3
name: report engine
status: draft
---
# TASK-3 report engine

## Overview
Monthly report generation.

## Requirements
- monthly totals

## Contract
takes: parsed expense rows
gives: a report table
guarantees: totals match the ledger [→ child/deferred: currency rounding]

## AC
- [ ] renders an empty month
- [x] sums a single category
not a checkbox line
- [X] uppercase marker is outside the contract

## Subtasks
- [ ] build the aggregator

## Change Log
- 2026-07-01 — sketched from spec
- 2026-07-10 — contract detailed
- reconciled decomposition without a date
prose line outside the list
`;

describe('parseGrovespecTaskDoc — the Change Log section', () => {
  it('reads the Change Log of a full document and nothing else (the card shows only the Change Log)', () => {
    expect(parseGrovespecTaskDoc(FULL_DOC)).toEqual({
      changeLog: [
        { date: '2026-07-01', text: 'sketched from spec' },
        { date: '2026-07-10', text: 'contract detailed' },
        { text: 'reconciled decomposition without a date' },
      ],
      changeLogLinked: false,
    });
  });

  it('has no Change Log under a translated header (legacy document)', () => {
    // expense-cli-5 shape: 개요·약속·변경 이력 in Korean.
    const doc = parseGrovespecTaskDoc(
      ['## 개요', 'x', '## 약속', 'promise prose', '## AC', '- [x] works', '## 변경 이력', '- 2026-01-01 — old'].join('\n'),
    );

    expect(doc).toEqual({ changeLog: null, changeLogLinked: false });
  });

  it('keeps date-less Change Log list lines verbatim and skips non-list lines', () => {
    const doc = parseGrovespecTaskDoc('## Change Log\n- 2026-07-20 — dated\n- freeform note\nnot a list line');

    expect(doc.changeLog).toEqual([{ date: '2026-07-20', text: 'dated' }, { text: 'freeform note' }]);
  });

  it('does not treat a ## Change Log line inside a code fence as a section (shared util contract)', () => {
    const doc = parseGrovespecTaskDoc('## Overview\n```\n## Change Log\n- fenced\n```\n');

    expect(doc.changeLog).toBeNull();
  });

  it('strips frontmatter so a column-0 ## comment inside it is not misread as a section', () => {
    const doc = parseGrovespecTaskDoc('---\nid: TASK-1\n## Change Log\n---\n## Overview\nx');

    expect(doc.changeLog).toBeNull();
  });

  it('parses the raw document unchanged when the frontmatter never closes', () => {
    // No closing --- : the opening block is NOT dropped (no information loss),
    // so the Change Log heading inside it stays visible to the splitter.
    const doc = parseGrovespecTaskDoc('---\nid: TASK-1\n## Change Log\n- 2026-07-01 — kept');

    expect(doc.changeLog).toEqual([{ date: '2026-07-01', text: 'kept' }]);
  });

  it('returns the empty shape for an empty string and for a frontmatter-only document', () => {
    const empty = { changeLog: null, changeLogLinked: false };

    expect(parseGrovespecTaskDoc('')).toEqual(empty);
    expect(parseGrovespecTaskDoc('---\nid: TASK-1\n---\n')).toEqual(empty);
  });

  it('keeps a matched-but-empty section non-null so presence stays distinguishable', () => {
    expect(parseGrovespecTaskDoc('## Change Log\n').changeLog).toEqual([]);
  });
});

// RU-04.2.1 v2 verify9 신규-A: GroveSpec v0.28.0 moved a node's Change Log
// entries into changelog/TASK-N.md; the Task's section keeps one link line.
describe('parseGrovespecTaskDoc — Change Log file link (GroveSpec v0.28.0)', () => {
  const TEMPLATE_SECTION = [
    '## Change Log',
    '<!-- The entries live in their own file, changelog/TASK-7.md beside this one -->',
    '- [changelog/TASK-7.md](changelog/TASK-7.md)',
    '',
  ].join('\n');
  const FILE = [
    '# TASK-7 · Change Log',
    '',
    '<!-- A node\'s running record -->',
    '- 2026-11-01 — sketched from spec',
    '- 2026-11-03 — implemented the panel',
  ].join('\n');

  it('takes the template link line out of the entries and reports the section as linked', () => {
    const doc = parseGrovespecTaskDoc(TEMPLATE_SECTION);

    expect(doc.changeLog).toEqual([]);
    expect(doc.changeLogLinked).toBe(true);
  });

  it('reads the file alone once the section links it — an entry left beside the link is read by nobody', () => {
    const doc = parseGrovespecTaskDoc(`${TEMPLATE_SECTION}- 2026-10-01 — left behind\n`);

    expect(resolveGrovespecChangeLog(doc, parseGrovespecChangeLogFile(FILE))).toEqual([
      { date: '2026-11-01', text: 'sketched from spec' },
      { date: '2026-11-03', text: 'implemented the panel' },
    ]);
    expect(resolveGrovespecChangeLog(doc, null)).toEqual([]); // a new node with no file yet
  });

  it('reads an unmoved section first and a file a step started early after it', () => {
    const doc = parseGrovespecTaskDoc('## Change Log\n- 2026-10-01 — old entry\n');

    expect(doc.changeLogLinked).toBe(false);
    expect(resolveGrovespecChangeLog(doc, parseGrovespecChangeLogFile(FILE))).toEqual([
      { date: '2026-10-01', text: 'old entry' },
      { date: '2026-11-01', text: 'sketched from spec' },
      { date: '2026-11-03', text: 'implemented the panel' },
    ]);
    expect(resolveGrovespecChangeLog(doc, null)).toEqual([{ date: '2026-10-01', text: 'old entry' }]);
  });

  it('keeps the link text as history when it is fenced, commented, followed by more or continued', () => {
    const link = '- [changelog/TASK-7.md](changelog/TASK-7.md)';
    for (const body of [
      `\`\`\`md\n${link}\n\`\`\``,
      `${link} <!-- moved -->`,
      `<!--\n${link}\n-->`,
      `${link}\ncontinued on the next line`,
    ]) {
      const doc = parseGrovespecTaskDoc(`## Change Log\n${body}\n`);
      expect(doc.changeLogLinked, body).toBe(false);
      expect(doc.changeLog?.some((e) => e.text.startsWith('[changelog/TASK-7.md]')), body).toBe(true);
    }
  });

  it('reads the line after the link with its comments hidden, as the runtime does', () => {
    const link = '- [changelog/TASK-7.md](changelog/TASK-7.md)';
    for (const body of [
      `${link}\n<!-- moved in v0.28.0 -->`,
      `${link}\n<!--\nmoved in v0.28.0\n-->`,
      `${link}\n<!-- moved --><!-- twice -->`,
    ]) {
      const doc = parseGrovespecTaskDoc(`## Change Log\n${body}\n`);
      expect(doc.changeLogLinked, body).toBe(true);
      expect(doc.changeLog?.some((e) => e.text.startsWith('[changelog/TASK-7.md]')), body).toBe(false);
    }
    for (const body of [
      `${link}\n<!-- moved --> and continued`,
      `${link}\n<!-- moved -->- 2026-10-01 — an item behind the comment's space`,
      `${link}\n    <!-- indented code stays literal -->`,
    ]) {
      const doc = parseGrovespecTaskDoc(`## Change Log\n${body}\n`);
      expect(doc.changeLogLinked, body).toBe(false);
      expect(doc.changeLog?.some((e) => e.text.startsWith('[changelog/TASK-7.md]')), body).toBe(true);
    }
  });

  it('reads a CRLF section the same way', () => {
    const doc = parseGrovespecTaskDoc('## Change Log\r\n- [changelog/TASK-7.md](changelog/TASK-7.md)\r\n');

    expect(doc.changeLogLinked).toBe(true);
    expect(doc.changeLog).toEqual([]);
  });

  it('places the file beside the Task in changelog/', () => {
    expect(grovespecChangeLogPath('docs/tasks/TASK-7.md')).toBe('docs/tasks/changelog/TASK-7.md');
  });
});
