/**
 * SR-B v2 verify #18 — a story's expected-status write is one step per story file: two
 * overlapping writers that both acted on the same old status cannot both pass. The board
 * scan is mocked to keep reporting the status it read before either write (the scan is a
 * slow, unlocked read of the whole board); the story file itself is real.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';

vi.mock('../bmadStatusService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../bmadStatusService.js')>();
  const real = actual.bmadStatusService;
  return {
    bmadStatusService: {
      scanProject: vi.fn(),
      extractStoryMeta: (content: string) => real.extractStoryMeta(content),
    },
  };
});

import { issueService } from '../issueService.js';
import { bmadStatusService } from '../bmadStatusService.js';

let root: string;
let storyFile: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'srbv2-story-'));
  const storiesDir = path.join(root, 'docs', 'stories');
  await fs.mkdir(storiesDir, { recursive: true });
  storyFile = path.join(storiesDir, '1.1.story.md');
  await fs.writeFile(storyFile, '# Story 1.1: Init\n\n## Status\n\nApproved\n\n## Story\n\nAs a user I want things.\n');
  // Every scan reports the status from before the writes.
  vi.mocked(bmadStatusService.scanProject).mockResolvedValue({
    config: {} as never,
    documents: {} as never,
    auxiliaryDocuments: [],
    epics: [{ number: 1, name: 'Core', stories: [{ file: '1.1.story.md', status: 'Approved', title: 'Init' }] }],
  } as never);
});
afterEach(async () => {
  vi.mocked(bmadStatusService.scanProject).mockReset();
  await fs.rm(root, { recursive: true, force: true });
});

const fileStatus = async () => (await fs.readFile(storyFile, 'utf-8')).match(/## Status\s+(\S[^\r\n]*)/)![1];

describe('updateStoryStatus — expected status is compared with the file, under its lock (SR-B v2 verify #18)', () => {
  it('two starts from the same Approved story: one wins, the other is a conflict', async () => {
    const results = await Promise.allSettled([
      issueService.updateStoryStatus(root, 'story-1.1', 'In Progress', 'Approved'),
      issueService.updateStoryStatus(root, 'story-1.1', 'In Progress', 'Approved'),
    ]);
    // Before: both passed against the scan's old status — two dev conversations.
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((refused.reason as NodeJS.ErrnoException).code).toBe('STORY_STATUS_CONFLICT');
    expect(await fileStatus()).toBe('In Progress');
  });

  it('an undo expecting the status it set does not overwrite a status set since', async () => {
    await issueService.updateStoryStatus(root, 'story-1.1', 'In Progress', 'Approved');
    // Another screen finished the story meanwhile; the scan still says Approved.
    await fs.writeFile(storyFile, (await fs.readFile(storyFile, 'utf-8')).replace('In Progress', 'Done'));
    await expect(issueService.updateStoryStatus(root, 'story-1.1', 'Approved', 'In Progress'))
      .rejects.toMatchObject({ code: 'STORY_STATUS_CONFLICT' });
    expect(await fileStatus()).toBe('Done');
  });

  it('a raw `Review` in the file matches an expected `Ready for Review`', async () => {
    await fs.writeFile(storyFile, '# Story 1.1: Init\n\n## Status\n\nReview\n');
    await issueService.updateStoryStatus(root, 'story-1.1', 'Done', 'Ready for Review');
    expect(await fileStatus()).toBe('Done');
  });
});
