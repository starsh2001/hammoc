/**
 * Story Catalog Service — extract story numbers from a BMad project's PRD shards and story
 * files.
 *
 * Story 61.13: the extraction moved out of storyCatalogController (Story 55.5's home for the
 * former queue-template handler) so the Hammoc methodology tool reads the same catalog the
 * story-catalog route returns. Extraction logic follows bmadStatusService's 3-step PRD reading
 * pattern.
 */

import fs from 'fs/promises';
import path from 'path';
import yaml from 'js-yaml';
import { epicFilePatternToRegExp, extractStoryNumbers } from '@hammoc/shared';
import type { BmadConfig, StoryCatalogInfo } from '@hammoc/shared';

/**
 * `not-bmad` = no `.bmad-core/core-config.yaml`; `config-unreadable` = the file is there
 * but could not be read or parsed into a mapping (`reason` says why); `no-prd` = no PRD
 * content and no BS stories.
 */
export type StoryCatalogResult =
  | { kind: 'not-bmad' }
  | { kind: 'config-unreadable'; reason: string }
  | { kind: 'no-prd' }
  | { kind: 'ok'; stories: StoryCatalogInfo[] };

/** The project's story catalog: numbered stories first (epic, index), then BE-*, then BS. */
export async function buildStoryCatalog(projectRoot: string): Promise<StoryCatalogResult> {
  // Parse bmad config. Only an absent file is "not BMad"; a config that is there but cannot
  // be read or parsed is reported as such (RU-15.1 verify11 new-A), the same split the BMad
  // dashboard makes (bmadStatusService.parseConfig: absent vs CONFIG_PARSE_ERROR).
  const configPath = path.join(projectRoot, '.bmad-core', 'core-config.yaml');
  let configContent: string;
  try {
    configContent = await fs.readFile(configPath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'not-bmad' };
    return { kind: 'config-unreadable', reason: code ?? firstLine(err) };
  }
  let parsed: Record<string, unknown>;
  try {
    const doc = yaml.load(configContent);
    // Empty / comment-only / scalar / sequence YAML parses without throwing — still not a
    // config this catalog can read.
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
      return { kind: 'config-unreadable', reason: 'not a YAML mapping' };
    }
    parsed = doc as Record<string, unknown>;
  } catch (err) {
    return { kind: 'config-unreadable', reason: firstLine(err) };
  }
  const prd = parsed.prd as Record<string, unknown> | undefined;
  // Checked, not asserted (RU-15.1 v2 #6): a hand-written value of the
  // wrong type (a list pattern, a numeric location) reads as absent — as an
  // assertion it threw outside every try below and the request never ended.
  const str = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const config: BmadConfig & { devStoryLocation?: string } = {
    prdFile: str(prd?.prdFile),
    prdSharded: prd?.prdSharded === true,
    prdShardedLocation: str(prd?.prdShardedLocation),
    epicFilePattern: str(prd?.epicFilePattern),
    devStoryLocation: str(parsed.devStoryLocation),
  };

  const allStories: StoryCatalogInfo[] = [];
  let hasPrdContent = false;

  // Regex to detect epic headers within file content (same as bmadStatusService)
  const EPIC_HEADER_RE = /^(?:#{1,3}\s+)?(?:\d+\.\s+)?Epic\s+(\d+)[\s:\u2013-]+(.+)/m;

  // 3-step fallback strategy (mirrors bmadStatusService)
  if (config.prdSharded && config.prdShardedLocation) {
    const shardedDir = path.join(projectRoot, config.prdShardedLocation);
    const scannedFiles = new Set<string>();

    // Step 1: Try epicFilePattern — process each file individually with epic context.
    // The shared epic-file rule (RU-11.2 v2 verify27): a pattern without {n} selects no
    // epic file — its files go to step 2's header scan, as with an empty pattern.
    const pattern = config.epicFilePattern ? epicFilePatternToRegExp(config.epicFilePattern) : null;
    if (pattern) {
      try {
        const files = await fs.readdir(shardedDir);
        for (const file of files) {
          const fileMatch = file.match(pattern);
          if (fileMatch) {
            scannedFiles.add(file);
            const epicNum = parseInt(fileMatch[1], 10);
            // Per-file isolation: one unreadable entry (a directory matching
            // the pattern, a permission error) must not silently drop every
            // file after it from the catalog.
            try {
              const content = await fs.readFile(path.join(shardedDir, file), 'utf-8');
              hasPrdContent = true;
              allStories.push(...extractStoryNumbers(content, epicNum));
            } catch {
              // Unreadable entry — skip, keep scanning
            }
          }
        }
      } catch {
        // Directory not found, fall through
      }
    }

    // Step 2: Scan remaining .md files for additional stories
    try {
      const files = await fs.readdir(shardedDir);
      for (const file of files) {
        if (!file.endsWith('.md') || scannedFiles.has(file)) continue;
        // Per-file isolation — same rule as step 1.
        let content: string;
        try {
          content = await fs.readFile(path.join(shardedDir, file), 'utf-8');
        } catch {
          continue; // Unreadable entry — skip, keep scanning
        }
        hasPrdContent = true;
        // Detect single-epic files to provide context for standalone story headers
        const epicHeaders: number[] = [];
        const epicRegex = new RegExp(EPIC_HEADER_RE.source, 'gm');
        let epicMatch;
        while ((epicMatch = epicRegex.exec(content)) !== null) {
          epicHeaders.push(parseInt(epicMatch[1], 10));
        }
        const epicContext = epicHeaders.length === 1 ? epicHeaders[0] : undefined;
        allStories.push(...extractStoryNumbers(content, epicContext));
      }
    } catch {
      // Directory not found
    }
  } else if (config.prdFile) {
    // Step 3: Monolithic PRD
    try {
      const prdContent = await fs.readFile(path.join(projectRoot, config.prdFile), 'utf-8');
      hasPrdContent = true;
      allStories.push(...extractStoryNumbers(prdContent));
    } catch {
      // File not found
    }
  }

  // Step 4: Scan story files directory for BS- brownfield stories
  const storyLocation = config.devStoryLocation || 'docs/stories';
  try {
    const storiesDir = path.join(projectRoot, storyLocation);
    const storyFiles = await fs.readdir(storiesDir);

    const bfStandaloneRegex = /^BS-(\d+)\..+\.md$/;

    for (const file of storyFiles) {
      let storyInfo: StoryCatalogInfo | null = null;
      const bsMatch = file.match(bfStandaloneRegex);

      if (bsMatch) {
        const storyIndex = parseInt(bsMatch[1], 10);
        const title = await extractTitleFromStoryFile(path.join(storiesDir, file));
        storyInfo = {
          storyNum: `BS-${bsMatch[1]}`,
          epicNum: 'BS',
          storyIndex,
          title,
        };
      }

      if (storyInfo) {
        hasPrdContent = true;
        allStories.push(storyInfo);
      }
    }
  } catch {
    // Story directory not found
  }

  if (!hasPrdContent) return { kind: 'no-prd' };

  // Deduplicate and sort: numbers first, then BE-*, then BS
  const seen = new Set<string>();
  const stories = allStories
    .sort((a, b) => {
      const aIsNum = typeof a.epicNum === 'number';
      const bIsNum = typeof b.epicNum === 'number';
      if (aIsNum && bIsNum) return (a.epicNum as number) - (b.epicNum as number) || a.storyIndex - b.storyIndex;
      if (aIsNum) return -1;
      if (bIsNum) return 1;
      if (a.epicNum === 'BS' && b.epicNum !== 'BS') return 1;
      if (b.epicNum === 'BS' && a.epicNum !== 'BS') return -1;
      const cmp = String(a.epicNum).localeCompare(String(b.epicNum), undefined, { numeric: true });
      return cmp !== 0 ? cmp : a.storyIndex - b.storyIndex;
    })
    .filter((s) => { if (seen.has(s.storyNum)) return false; seen.add(s.storyNum); return true; });
  return { kind: 'ok', stories };
}


/** The first line of an error's message (js-yaml appends a multi-line source snippet). */
function firstLine(err: unknown): string {
  return String((err as Error)?.message ?? err).split('\n')[0].trim();
}

/** Extract story title from the first markdown heading in a story file */
async function extractTitleFromStoryFile(filePath: string): Promise<string | undefined> {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    const match = content.match(/^#\s+(?:Story[:\s]*)?(.+)/m);
    return match ? match[1].trim() : undefined;
  } catch {
    return undefined;
  }
}
