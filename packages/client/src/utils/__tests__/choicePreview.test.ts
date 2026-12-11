import { describe, it, expect } from 'vitest';
import { choicePreviewMode, splitGridRuns } from '../choicePreview';

describe('splitGridRuns', () => {
  it('pins Hangul to two cells, box drawing and symbols to one, and leaves ASCII as text', () => {
    expect(splitGridRuns('│ 할 일 ▢ ok')).toEqual([
      { cells: 1, text: '│' },
      { cells: 0, text: ' ' },
      { cells: 2, text: '할' },
      { cells: 0, text: ' ' },
      { cells: 2, text: '일' },
      { cells: 0, text: ' ' },
      { cells: 1, text: '▢' },
      { cells: 0, text: ' ok' },
    ]);
  });

  it('keeps plain ASCII as one run', () => {
    expect(splitGridRuns('+---+\n| A |')).toEqual([{ cells: 0, text: '+---+\n| A |' }]);
  });
});

describe('choicePreviewMode', () => {
  it('draws a preview with a code fence as markdown', () => {
    expect(choicePreviewMode('Option A:\n\n```ts\nconst a = 1;\n```')).toBe('markdown');
  });

  it('keeps column layout verbatim — box drawing, borders, aligned spaces, indented lines', () => {
    expect(choicePreviewMode('┌──────┐\n│ Save │\n└──────┘')).toBe('verbatim');
    expect(choicePreviewMode('+---+---+\n| A | B |\n+---+---+')).toBe('verbatim');
    expect(choicePreviewMode('[ Save ]   [ Cancel ]')).toBe('verbatim');
    expect(choicePreviewMode('root\n  child\n    grandchild')).toBe('verbatim');
  });

  it('draws prose and plain lists as markdown, nested list items included', () => {
    expect(choicePreviewMode('**Approve** these tasks:\n- TASK-1\n- TASK-2')).toBe('markdown');
    expect(choicePreviewMode('- parent\n  - child')).toBe('markdown');
    expect(choicePreviewMode('port: 3000\nhost: localhost')).toBe('markdown');
  });
});
