/**
 * RU-11.2 v2 verify27 new-B (verdict #46): the dashboard's epic discovery and the
 * runner story catalog read prd.epicFilePattern with the one shared rule.
 *
 * A pattern without {n} cannot give an epic number: it used to yield epic `NaN`
 * (a `number: null` dashboard row, `NaN.2` catalog stories); now its files go to
 * the header scan, so the result equals the {n} pattern's. `?` is one character.
 * Runs against a real scaffolded project on disk.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { bmadStatusService } from '../bmadStatusService.js';
import { buildStoryCatalog } from '../storyCatalogService.js';

let projectDir: string;

async function write(rel: string, content: string): Promise<void> {
  const abs = path.join(projectDir, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf-8');
}

const config = (pattern: string) =>
  [
    'prd:',
    '  prdFile: docs/prd.md',
    '  prdSharded: true',
    '  prdShardedLocation: docs/prd',
    `  epicFilePattern: "${pattern}"`,
    'architecture:',
    '  architectureFile: docs/architecture.md',
    '  architectureSharded: false',
    'devStoryLocation: docs/stories',
    '',
  ].join('\n');

/** The verify27 fixture: two epic shards (one with a numeric prefix), an index, and an out-of-folder namesake. */
async function scaffold(pattern: string): Promise<void> {
  await write('.bmad-core/core-config.yaml', config(pattern));
  await write('docs/prd/epic-1-a.md', '# Epic 1: Alpha\n\n## Story 1.1: First\n\n### Story 2: Second\n');
  await write('docs/prd/6-epic-2-b.md', '# Epic 2: Beta\n\n## Story 2.1: Third\n');
  await write('docs/prd/index.md', '# PRD\n\n- [Alpha](epic-1-a.md)\n');
  await write('docs/archive/epic-9-old.md', '# Epic 9: Old\n\n## Story 9.1: Gone\n');
}

async function epicsOf(): Promise<Array<{ number: unknown; name: string; planned?: number }>> {
  const status = await bmadStatusService.getStatus(projectDir);
  return status.epics
    .filter((e) => e.number !== 'BS')
    .map((e) => ({ number: e.number, name: e.name, planned: e.plannedStories }));
}

async function storyNumbers(): Promise<string[]> {
  const result = await buildStoryCatalog(projectDir);
  return result.kind === 'ok' ? result.stories.map((s) => s.storyNum) : [];
}

beforeEach(async () => {
  projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bmad-epic-pattern-'));
});

afterEach(async () => {
  await fs.rm(projectDir, { recursive: true, force: true });
});

const EXPECTED_EPICS = [
  { number: 1, name: 'Alpha', planned: 2 },
  { number: 2, name: 'Beta', planned: 1 },
];

describe('prd.epicFilePattern consumers (RU-11.2 #46)', () => {
  it('the default pattern reads both shards, prefix included, and not the out-of-folder namesake', async () => {
    await scaffold('epic-{n}*.md');
    expect(await epicsOf()).toEqual(EXPECTED_EPICS);
    expect(await storyNumbers()).toEqual(['1.1', '1.2', '2.1']);
  });

  it('a pattern without {n} makes no NaN epic: the dashboard matches the {n} pattern', async () => {
    await scaffold('epic-*.md');
    const epics = await epicsOf();
    expect(epics.some((e) => e.number === null || Number.isNaN(e.number))).toBe(false);
    expect(epics).toEqual(EXPECTED_EPICS);
    // The JSON a client receives has no `number: null` row either.
    const json = JSON.parse(JSON.stringify(await bmadStatusService.getStatus(projectDir)));
    expect(json.epics.some((e: { number: unknown }) => e.number === null)).toBe(false);
  });

  it('a pattern without {n} makes no NaN story in the catalog', async () => {
    await scaffold('epic-*.md');
    const numbers = await storyNumbers();
    expect(numbers.some((n) => n.startsWith('NaN'))).toBe(false);
    expect(numbers).toEqual(['1.1', '1.2', '2.1']);
  });

  it('*.md (no {n}) does not turn index.md into an "Epic NaN" row', async () => {
    await scaffold('*.md');
    expect(await epicsOf()).toEqual(EXPECTED_EPICS);
    expect(await storyNumbers()).toEqual(['1.1', '1.2', '2.1']);
  });

  it('? is one character: a header-less shard is read as its epic by "epic-{n}-?.md"', async () => {
    await write('.bmad-core/core-config.yaml', config('epic-{n}-?.md'));
    // No "# Epic" header: only the pattern can say which epic this file is.
    await write('docs/prd/epic-3-x.md', '## Story 3.1: One\n\n### Story 2: Two\n');
    expect(await storyNumbers()).toEqual(['3.1', '3.2']);
    const epic3 = (await bmadStatusService.getStatus(projectDir)).epics.find((e) => e.number === 3);
    expect(epic3?.plannedStories).toBe(2);
  });
});
