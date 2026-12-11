/**
 * Story catalog — extract story numbers from BMad PRD/story content.
 *
 * Methodology asset, NOT a queue asset: originally shipped with the Epic-15
 * queue templates (Story 15.5), migrated out of the retiring queue namespace
 * in Story 55.5 because the runner story launcher (Story 55.2) is its current
 * consumer.
 */

/** A story number extracted from PRD or story files (e.g. "1.1", "BS-1") */
export interface StoryCatalogInfo {
  /** Full story number string, e.g. "1.1", "BS-1" */
  storyNum: string;
  /** Epic number/key, e.g. 1, "BS" */
  epicNum: number | string;
  /** Story number within epic, e.g. 1 */
  storyIndex: number;
  /** Optional story title if extracted */
  title?: string;
}

/** Compare epic numbers for sorting: numbers first, then strings (BE-* before BS) */
function compareEpicNum(a: number | string, b: number | string): number {
  if (a === b) return 0;
  const aIsNum = typeof a === 'number';
  const bIsNum = typeof b === 'number';
  if (aIsNum && bIsNum) return (a as number) - (b as number);
  if (aIsNum) return -1;
  if (bIsNum) return 1;
  if (a === 'BS') return 1;
  if (b === 'BS') return -1;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

/**
 * Extract story numbers from PRD content by matching "## Story N.N" / "### Story N.N" headers.
 * Also matches standalone "## Story N" / "### Story N" when epicContext is provided.
 * Returns sorted array by epicNum then storyIndex.
 */
export function extractStoryNumbers(prdContent: string, epicContext?: number): StoryCatalogInfo[] {
  const regex = /^#{2,3}\s+Story\s+(\d+)(?:\.(\d+))?(?:[: \t–-]+(.+))?/gm;
  const stories: StoryCatalogInfo[] = [];
  let match;

  while ((match = regex.exec(prdContent)) !== null) {
    let epicNum: number;
    let storyIndex: number;
    let title: string | undefined;

    if (match[2] != null) {
      // Dotted format: "Story 3.1" → epic 3, story index 1
      epicNum = parseInt(match[1], 10);
      storyIndex = parseInt(match[2], 10);
      title = match[3]?.trim() || undefined;
    } else if (epicContext != null) {
      // Standalone format: "Story 1" in an epic-specific file
      epicNum = epicContext;
      storyIndex = parseInt(match[1], 10);
      title = match[3]?.trim() || undefined;
    } else {
      // Standalone without context — can't determine epic, skip
      continue;
    }

    stories.push({
      storyNum: `${epicNum}.${storyIndex}`,
      epicNum,
      storyIndex,
      title,
    });
  }

  stories.sort((a, b) => compareEpicNum(a.epicNum, b.epicNum) || a.storyIndex - b.storyIndex);

  return stories;
}
