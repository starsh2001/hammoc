/**
 * Story catalog extraction tests — migrated from the retired
 * queueTemplateUtils suite in Story 55.5 (the generateQueueFromTemplate half
 * retired with the queue system; extraction is a methodology asset the runner
 * story launcher consumes).
 */

import { describe, it, expect } from 'vitest';
import { extractStoryNumbers } from '../storyCatalog';

describe('extractStoryNumbers', () => {
  // TC-QT-1
  it('extracts ### Story N.N: Title patterns correctly', () => {
    const content = `
### Story 1.1: User Authentication
Some description here.
### Story 1.2: Login Flow
More description.
`;
    const result = extractStoryNumbers(content);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      storyNum: '1.1',
      epicNum: 1,
      storyIndex: 1,
      title: 'User Authentication',
    });
    expect(result[1]).toEqual({
      storyNum: '1.2',
      epicNum: 1,
      storyIndex: 2,
      title: 'Login Flow',
    });
  });

  // TC-QT-2
  it('extracts ## Story N.N patterns (no title)', () => {
    const content = `
## Story 2.1
Some content.
## Story 2.2
More content.
`;
    const result = extractStoryNumbers(content);
    expect(result).toHaveLength(2);
    expect(result[0].storyNum).toBe('2.1');
    expect(result[0].title).toBeUndefined();
    expect(result[1].storyNum).toBe('2.2');
  });

  // TC-QT-3
  it('returns sorted results by epicNum then storyIndex', () => {
    const content = `
### Story 3.2: Second
### Story 1.1: First
### Story 2.1: Middle
### Story 1.2: Also First
`;
    const result = extractStoryNumbers(content);
    expect(result.map((s) => s.storyNum)).toEqual(['1.1', '1.2', '2.1', '3.2']);
  });

  // TC-QT-4
  it('returns empty array for content with no stories', () => {
    const content = 'Just some regular markdown content without story headers.';
    const result = extractStoryNumbers(content);
    expect(result).toEqual([]);
  });

  it('handles dash separator in title', () => {
    const content = '### Story 5.1 - Dashboard Setup\n';
    const result = extractStoryNumbers(content);
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe('Dashboard Setup');
  });

  it('handles en-dash separator in title', () => {
    const content = '### Story 5.1–Dashboard Setup\n';
    const result = extractStoryNumbers(content);
    expect(result).toHaveLength(1);
    // The regex captures everything after the separator
    expect(result[0].title).toBe('Dashboard Setup');
  });

  it('extracts standalone "## Story N" headers when epicContext is provided', () => {
    const content = '## Story 1: Inside An Epic File\n## Story 2\n';
    const result = extractStoryNumbers(content, 7);
    expect(result.map((s) => s.storyNum)).toEqual(['7.1', '7.2']);
    expect(result[0].title).toBe('Inside An Epic File');
  });

  it('skips standalone "## Story N" headers without epicContext', () => {
    const content = '## Story 1: Orphan\n';
    expect(extractStoryNumbers(content)).toEqual([]);
  });
});
