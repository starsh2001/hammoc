import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import type { BoardItem } from '@hammoc/shared';

// Mock bmadStatusService
vi.mock('../bmadStatusService.js', () => ({
  bmadStatusService: {
    scanProject: vi.fn(),
  },
}));

import { issueService } from '../issueService.js';
import { bmadStatusService } from '../bmadStatusService.js';

const mockScanProject = vi.mocked(bmadStatusService.scanProject);

const PROJECT_ROOT = path.join(os.tmpdir(), `issue-service-test-${Date.now()}`);
const ISSUES_DIR = path.join(PROJECT_ROOT, 'docs', 'issues');

beforeEach(async () => {
  vi.restoreAllMocks();
  // Clean and recreate test directory
  try {
    await fs.rm(PROJECT_ROOT, { recursive: true });
  } catch {
    // ignore
  }
  await fs.mkdir(ISSUES_DIR, { recursive: true });
  // Create a minimal core-config.yaml (no issuesLocation = default docs/issues)
  const bmadDir = path.join(PROJECT_ROOT, '.bmad-core');
  await fs.mkdir(bmadDir, { recursive: true });
  await fs.writeFile(
    path.join(bmadDir, 'core-config.yaml'),
    'prd:\n  prdFile: docs/prd.md\n'
  );
});

describe('IssueService', () => {
  describe('resolveIssuesDir', () => {
    it('should use default docs/issues when issuesLocation not set', async () => {
      const dir = await issueService.resolveIssuesDir(PROJECT_ROOT);
      expect(dir).toBe(path.join(PROJECT_ROOT, 'docs', 'issues'));
    });

    it('should use custom issuesLocation from config', async () => {
      await fs.writeFile(
        path.join(PROJECT_ROOT, '.bmad-core', 'core-config.yaml'),
        'issuesLocation: custom/issues\n'
      );
      const dir = await issueService.resolveIssuesDir(PROJECT_ROOT);
      expect(dir).toBe(path.join(PROJECT_ROOT, 'custom', 'issues'));
    });

    it('should fallback to default when config is missing', async () => {
      await fs.rm(path.join(PROJECT_ROOT, '.bmad-core'), { recursive: true });
      const dir = await issueService.resolveIssuesDir(PROJECT_ROOT);
      expect(dir).toBe(path.join(PROJECT_ROOT, 'docs', 'issues'));
    });
  });

  describe('createIssue', () => {
    it('should create an issue file and return BoardItem', async () => {
      const item = await issueService.createIssue(PROJECT_ROOT, {
        title: 'Login bug fix',
        description: 'Cannot log in',
        severity: 'high',
        issueType: 'bug',
      });

      expect(item.type).toBe('issue');
      expect(item.title).toBe('Login bug fix');
      expect(item.status).toBe('Open');
      expect(item.description).toBe('Cannot log in');
      expect(item.severity).toBe('high');
      expect(item.issueType).toBe('bug');
      expect(item.id).toBe('ISSUE-1');
    });

    it('should use "issue" slug for non-ASCII titles', async () => {
      const item = await issueService.createIssue(PROJECT_ROOT, {
        title: '로그인 버그',
      });

      expect(item.id).toBe('ISSUE-1');
      expect(item.title).toBe('로그인 버그');
    });

    it('should create issues directory if it does not exist', async () => {
      await fs.rm(ISSUES_DIR, { recursive: true });
      const item = await issueService.createIssue(PROJECT_ROOT, { title: 'New issue' });
      expect(item.title).toBe('New issue');

      const files = await fs.readdir(ISSUES_DIR);
      expect(files).toHaveLength(1);
    });
  });

  describe('listIssues', () => {
    it('should return empty array when no issues exist', async () => {
      const items = await issueService.listIssues(PROJECT_ROOT);
      expect(items).toEqual([]);
    });

    it('should return empty array when issues dir does not exist', async () => {
      await fs.rm(ISSUES_DIR, { recursive: true });
      const items = await issueService.listIssues(PROJECT_ROOT);
      expect(items).toEqual([]);
    });

    it('should scan multiple issues', async () => {
      await issueService.createIssue(PROJECT_ROOT, { title: 'Bug 1', severity: 'low' });
      await issueService.createIssue(PROJECT_ROOT, { title: 'Bug 2', severity: 'high' });

      const items = await issueService.listIssues(PROJECT_ROOT);
      expect(items).toHaveLength(2);
      expect(items.every((i: BoardItem) => i.type === 'issue')).toBe(true);
    });
  });

  describe('getIssue', () => {
    it('should return a single issue by ID', async () => {
      const created = await issueService.createIssue(PROJECT_ROOT, { title: 'Test issue' });
      const item = await issueService.getIssue(PROJECT_ROOT, created.id);
      expect(item).not.toBeNull();
      expect(item!.title).toBe('Test issue');
    });

    it('should return null for non-existent issue', async () => {
      const item = await issueService.getIssue(PROJECT_ROOT, 'non-existent');
      expect(item).toBeNull();
    });

    it('should return null for path traversal attempt', async () => {
      const item = await issueService.getIssue(PROJECT_ROOT, '../etc/passwd');
      expect(item).toBeNull();
    });
  });

  describe('updateIssue', () => {
    it('should update issue status and content', async () => {
      const created = await issueService.createIssue(PROJECT_ROOT, { title: 'Original' });
      const updated = await issueService.updateIssue(PROJECT_ROOT, created.id, {
        title: 'Updated',
        status: 'In Progress',
        severity: 'critical',
      });

      expect(updated.title).toBe('Updated');
      expect(updated.status).toBe('In Progress');
      expect(updated.severity).toBe('critical');
    });

    it('should accept Ready for Review and normalize to Ready for Done', async () => {
      const created = await issueService.createIssue(PROJECT_ROOT, { title: 'RfR test' });
      const updated = await issueService.updateIssue(PROJECT_ROOT, created.id, {
        status: 'Ready for Review',
      });
      // Issues normalize Ready for Review → Ready for Done on read
      expect(updated.status).toBe('Ready for Done');
    });

    it('should accept Ready for Done as a valid issue status', async () => {
      const created = await issueService.createIssue(PROJECT_ROOT, { title: 'RfD test' });
      const updated = await issueService.updateIssue(PROJECT_ROOT, created.id, {
        status: 'Ready for Done',
      });
      expect(updated.status).toBe('Ready for Done');
    });

    it('expectedStatus: writes only while the status is still that one (RU-05.3 v2 #7)', async () => {
      const created = await issueService.createIssue(PROJECT_ROOT, { title: 'Guarded' });
      await issueService.updateIssue(PROJECT_ROOT, created.id, { status: 'Closed' });
      await expect(
        issueService.updateIssue(PROJECT_ROOT, created.id, { status: 'Open' }, { expectedStatus: 'In Progress' }),
      ).rejects.toMatchObject({ code: 'ISSUE_STATUS_CONFLICT' });
      expect((await issueService.listIssues(PROJECT_ROOT)).find((i) => i.id === created.id)?.status).toBe('Closed');
      const undone = await issueService.updateIssue(PROJECT_ROOT, created.id, { status: 'Open' }, { expectedStatus: 'Closed' });
      expect(undone.status).toBe('Open');
    });

    it('should throw ISSUE_NOT_FOUND for non-existent issue', async () => {
      await expect(
        issueService.updateIssue(PROJECT_ROOT, 'non-existent', { title: 'X' })
      ).rejects.toMatchObject({ code: 'ISSUE_NOT_FOUND' });
    });

    it('should throw INVALID_ISSUE_ID for path traversal', async () => {
      await expect(
        issueService.updateIssue(PROJECT_ROOT, '../hack', { title: 'X' })
      ).rejects.toMatchObject({ code: 'INVALID_ISSUE_ID' });
    });

    it('should preserve existing fields when not provided', async () => {
      const created = await issueService.createIssue(PROJECT_ROOT, {
        title: 'Keep me',
        description: 'Original desc',
        severity: 'high',
      });
      const updated = await issueService.updateIssue(PROJECT_ROOT, created.id, {
        status: 'Done',
      });

      expect(updated.title).toBe('Keep me');
      expect(updated.description).toBe('Original desc');
      expect(updated.severity).toBe('high');
      expect(updated.status).toBe('Done');
    });
  });

  describe('deleteIssue', () => {
    it('should delete issue file', async () => {
      const created = await issueService.createIssue(PROJECT_ROOT, { title: 'To delete' });
      await issueService.deleteIssue(PROJECT_ROOT, created.id);

      const item = await issueService.getIssue(PROJECT_ROOT, created.id);
      expect(item).toBeNull();
    });

    it('should throw ISSUE_NOT_FOUND for non-existent issue', async () => {
      await expect(
        issueService.deleteIssue(PROJECT_ROOT, 'non-existent')
      ).rejects.toMatchObject({ code: 'ISSUE_NOT_FOUND' });
    });

    it('should throw INVALID_ISSUE_ID for path traversal', async () => {
      await expect(
        issueService.deleteIssue(PROJECT_ROOT, '..\\hack')
      ).rejects.toMatchObject({ code: 'INVALID_ISSUE_ID' });
    });
  });

  describe('issue markdown parsing', () => {
    it('should correctly parse all fields from markdown', async () => {
      const markdown = `# Test Bug

## Status
In Progress

## Description
Something is broken

## Severity
critical

## Type
bug

## Linked Story
21.1

## Linked Epic
21
`;
      await fs.writeFile(path.join(ISSUES_DIR, 'test-issue.md'), markdown);
      const item = await issueService.getIssue(PROJECT_ROOT, 'test-issue');

      expect(item).not.toBeNull();
      expect(item!.title).toBe('Test Bug');
      expect(item!.status).toBe('In Progress');
      expect(item!.description).toBe('Something is broken');
      expect(item!.severity).toBe('critical');
      expect(item!.issueType).toBe('bug');
      expect(item!.linkedStory).toBe('21.1');
      expect(item!.linkedEpic).toBe('21');
    });

    it('should handle empty optional fields', async () => {
      const markdown = `# Minimal Issue

## Status
Open

## Description


## Severity


## Type


## Linked Story


## Linked Epic

`;
      await fs.writeFile(path.join(ISSUES_DIR, 'minimal.md'), markdown);
      const item = await issueService.getIssue(PROJECT_ROOT, 'minimal');

      expect(item!.title).toBe('Minimal Issue');
      expect(item!.status).toBe('Open');
      expect(item!.description).toBeUndefined();
      expect(item!.severity).toBeUndefined();
      expect(item!.issueType).toBeUndefined();
    });
  });

  // Story BS-42: agent-written GroveSpec link section
  describe('Linked GroveSpec Nodes section', () => {
    const LINK_BLOCK = '## Linked GroveSpec Nodes\n\n- TASK-12\n  TASK-3  \n\nTASK-12\n';
    const linkedIssue = (extra = '') => `# Linked

## Status

Open

## Description

Desc

## Severity

high

## Type

bug

## Linked Story



## Linked Epic



${LINK_BLOCK}${extra}`;
    const readIssue = (id: string) => fs.readFile(path.join(ISSUES_DIR, `${id}.md`), 'utf-8');

    it('parses ids: list marker and whitespace ignored, blanks skipped, deduped in order', async () => {
      await fs.writeFile(path.join(ISSUES_DIR, 'ISSUE-1.md'), linkedIssue());
      const item = await issueService.getIssue(PROJECT_ROOT, 'ISSUE-1');
      expect(item!.linkedGrovespecNodes).toEqual(['TASK-12', 'TASK-3']);
      expect(item!.linkedStory).toBeUndefined();
      expect(item!.linkedEpic).toBeUndefined();
    });

    it('omits the field when the section is absent or empty', async () => {
      const created = await issueService.createIssue(PROJECT_ROOT, { title: 'Plain' });
      expect(created.linkedGrovespecNodes).toBeUndefined();
      await fs.writeFile(
        path.join(ISSUES_DIR, 'ISSUE-2.md'),
        linkedIssue().replace(LINK_BLOCK, '## Linked GroveSpec Nodes\n\n'),
      );
      expect((await issueService.getIssue(PROJECT_ROOT, 'ISSUE-2'))!.linkedGrovespecNodes).toBeUndefined();
    });

    it('never reads a GroveSpec 1.0 issue\'s own Nodes section as a link', async () => {
      // `grovespec issue add` writes the nodes a problem touches as `## Nodes` (FORMATS.md
      // "Issues") — usually built ones, so read as links they would call unworked issues done.
      await fs.writeFile(
        path.join(ISSUES_DIR, 'ISSUE-3.md'),
        linkedIssue().replace(LINK_BLOCK, '## Source\n\nreview — WP-2\n\n## Nodes\n\nTASK-3 · TASK-5\n'),
      );
      expect((await issueService.getIssue(PROJECT_ROOT, 'ISSUE-3'))!.linkedGrovespecNodes).toBeUndefined();
      // The board's own link section stays the link.
      await fs.writeFile(path.join(ISSUES_DIR, 'ISSUE-4.md'), `${linkedIssue()}\n## Nodes\n\nTASK-99\n`);
      expect((await issueService.getIssue(PROJECT_ROOT, 'ISSUE-4'))!.linkedGrovespecNodes).toEqual(['TASK-12', 'TASK-3']);
    });

    it('does not mistake an inline mention in the description for the section', async () => {
      await fs.writeFile(
        path.join(ISSUES_DIR, 'ISSUE-1.md'),
        linkedIssue().replace(LINK_BLOCK, '').replace('Desc', 'Record it under `## Linked GroveSpec Nodes` later'),
      );
      expect((await issueService.getIssue(PROJECT_ROOT, 'ISSUE-1'))!.linkedGrovespecNodes).toBeUndefined();
    });

    it('preserves the section verbatim across status change and edit', async () => {
      await fs.writeFile(path.join(ISSUES_DIR, 'ISSUE-1.md'), linkedIssue());
      const afterStatus = await issueService.updateIssue(PROJECT_ROOT, 'ISSUE-1', { status: 'In Progress' });
      expect(afterStatus.linkedGrovespecNodes).toEqual(['TASK-12', 'TASK-3']);
      expect(await readIssue('ISSUE-1')).toContain(LINK_BLOCK);

      const afterEdit = await issueService.updateIssue(PROJECT_ROOT, 'ISSUE-1', { title: 'Renamed', description: 'New' });
      expect(afterEdit.linkedGrovespecNodes).toEqual(['TASK-12', 'TASK-3']);
      const content = await readIssue('ISSUE-1');
      expect(content).toContain(LINK_BLOCK);
      expect(content.indexOf('## Linked Epic')).toBeLessThan(content.indexOf('## Linked GroveSpec Nodes'));
    });

    it('preserves the section across attachment add/remove and keeps it before Attachments', async () => {
      await fs.writeFile(path.join(ISSUES_DIR, 'ISSUE-1.md'), linkedIssue());
      const att = await issueService.addAttachment(PROJECT_ROOT, 'ISSUE-1', {
        originalname: 'shot.png', buffer: Buffer.from('x'), mimetype: 'image/png', size: 1,
      });
      let content = await readIssue('ISSUE-1');
      expect(content).toContain(LINK_BLOCK);
      expect(content.indexOf('## Linked GroveSpec Nodes')).toBeLessThan(content.indexOf('## Attachments'));

      await issueService.updateIssue(PROJECT_ROOT, 'ISSUE-1', { status: 'In Progress' });
      content = await readIssue('ISSUE-1');
      expect(content).toContain(LINK_BLOCK);
      expect(content.indexOf('## Linked GroveSpec Nodes')).toBeLessThan(content.indexOf('## Attachments'));

      await issueService.removeAttachment(PROJECT_ROOT, 'ISSUE-1', att.filename);
      content = await readIssue('ISSUE-1');
      expect(content).toContain('## Linked GroveSpec Nodes\n\n- TASK-12\n  TASK-3  \n\nTASK-12');
      expect(content).not.toContain('## Attachments');
      expect((await issueService.getIssue(PROJECT_ROOT, 'ISSUE-1'))!.linkedGrovespecNodes).toEqual(['TASK-12', 'TASK-3']);
    });

    it('moves a section written after Attachments back before it on update, content intact', async () => {
      await fs.writeFile(
        path.join(ISSUES_DIR, 'ISSUE-1.md'),
        linkedIssue().replace(LINK_BLOCK, '') +
          '## Attachments\n\n- [a.png](attachments/ISSUE-1/a-1234.png) <!-- size:1 type:image/png -->\n\n' + LINK_BLOCK,
      );
      const updated = await issueService.updateIssue(PROJECT_ROOT, 'ISSUE-1', { status: 'In Progress' });
      expect(updated.linkedGrovespecNodes).toEqual(['TASK-12', 'TASK-3']);
      expect(updated.attachments).toHaveLength(1);
      const content = await readIssue('ISSUE-1');
      expect(content.indexOf('## Linked GroveSpec Nodes')).toBeLessThan(content.indexOf('## Attachments'));
    });

    it('leaves files without the section byte-identical to the pre-BS-42 output', async () => {
      const created = await issueService.createIssue(PROJECT_ROOT, { title: 'Plain', description: 'D', severity: 'low' });
      await issueService.updateIssue(PROJECT_ROOT, created.id, { status: 'In Progress' });
      expect(await readIssue(created.id)).toBe(
        '# Plain\n\n## Status\n\nIn Progress\n\n## Description\n\nD\n\n## Severity\n\nlow\n\n## Type\n\n\n\n## Linked Story\n\n\n\n## Linked Epic\n\n\n',
      );

      await issueService.addAttachment(PROJECT_ROOT, created.id, {
        originalname: 'a.png', buffer: Buffer.from('x'), mimetype: 'image/png', size: 1,
      });
      await issueService.updateIssue(PROJECT_ROOT, created.id, { status: 'Open' });
      const content = await readIssue(created.id);
      expect(content).toMatch(
        /^# Plain\n\n## Status\n\nOpen\n\n## Description\n\nD\n\n## Severity\n\nlow\n\n## Type\n\n\n\n## Linked Story\n\n\n\n## Linked Epic\n\n## Attachments\n\n- \[a\.png\]\(attachments\/ISSUE-1\/a-[0-9a-f]{8}\.png\) <!-- size:1 type:image\/png -->\n$/,
      );
      expect(content).not.toContain('Linked GroveSpec Nodes');
    });
  });

  describe('getBoard', () => {
    it('should combine issues with epics and stories', async () => {
      await issueService.createIssue(PROJECT_ROOT, { title: 'Board issue', severity: 'low' });

      mockScanProject.mockResolvedValueOnce({
        config: {} as never,
        documents: {} as never,
        auxiliaryDocuments: [],
        epics: [
          {
            number: 1,
            name: 'Core Setup',
            stories: [
              { file: '1.1.story.md', status: 'Done', title: 'Init project' },
              { file: '1.2.story.md', status: 'Approved', title: 'Add auth' },
            ],
          },
        ],
      });

      const result = await issueService.getBoard(PROJECT_ROOT);

      const issues = result.items.filter((i: BoardItem) => i.type === 'issue');
      const stories = result.items.filter((i: BoardItem) => i.type === 'story');
      const epics = result.items.filter((i: BoardItem) => i.type === 'epic');

      expect(issues).toHaveLength(1);
      expect(issues[0].title).toBe('Board issue');

      expect(stories).toHaveLength(2);
      expect(stories[0].id).toBe('story-1.1');
      expect(stories[0].status).toBe('Done');
      expect(stories[1].id).toBe('story-1.2');
      expect(stories[1].status).toBe('Approved');

      expect(epics).toHaveLength(1);
      expect(epics[0].id).toBe('epic-1');
      expect(epics[0].status).toBe('In Progress');
      expect(epics[0].storyProgress).toEqual({ total: 2, done: 1 });
    });

    it('should compute epic status as Open when all stories are Draft', async () => {
      mockScanProject.mockResolvedValueOnce({
        config: {} as never,
        documents: {} as never,
        auxiliaryDocuments: [],
        epics: [
          {
            number: 2,
            name: 'New Epic',
            stories: [
              { file: '2.1.story.md', status: 'Draft' },
              { file: '2.2.story.md', status: 'Draft' },
            ],
          },
        ],
      });

      const result = await issueService.getBoard(PROJECT_ROOT);
      const epic = result.items.find((i: BoardItem) => i.id === 'epic-2');
      expect(epic!.status).toBe('Open');
    });

    it('should compute epic status as Done when all stories are Done', async () => {
      mockScanProject.mockResolvedValueOnce({
        config: {} as never,
        documents: {} as never,
        auxiliaryDocuments: [],
        epics: [
          {
            number: 3,
            name: 'Done Epic',
            stories: [
              { file: '3.1.story.md', status: 'Done' },
              { file: '3.2.story.md', status: 'Done' },
            ],
          },
        ],
      });

      const result = await issueService.getBoard(PROJECT_ROOT);
      const epic = result.items.find((i: BoardItem) => i.id === 'epic-3');
      expect(epic!.status).toBe('Done');
      expect(epic!.storyProgress).toEqual({ total: 2, done: 2 });
    });

    it('should compute epic status as Open when no stories', async () => {
      mockScanProject.mockResolvedValueOnce({
        config: {} as never,
        documents: {} as never,
        auxiliaryDocuments: [],
        epics: [
          {
            number: 4,
            name: 'Empty Epic',
            stories: [],
          },
        ],
      });

      const result = await issueService.getBoard(PROJECT_ROOT);
      const epic = result.items.find((i: BoardItem) => i.id === 'epic-4');
      expect(epic!.status).toBe('Open');
      expect(epic!.storyProgress).toEqual({ total: 0, done: 0 });
    });

    it('should preserve Blocked status for stories', async () => {
      mockScanProject.mockResolvedValueOnce({
        config: {} as never,
        documents: {} as never,
        auxiliaryDocuments: [],
        epics: [
          {
            number: 5,
            name: 'Blocked Epic',
            stories: [
              { file: '5.1.story.md', status: 'Blocked' },
              { file: '5.2.story.md', status: 'Draft' },
            ],
          },
        ],
      });

      const result = await issueService.getBoard(PROJECT_ROOT);
      const epic = result.items.find((i: BoardItem) => i.id === 'epic-5');
      expect(epic!.status).toBe('In Progress');

      const blockedStory = result.items.find((i: BoardItem) => i.id === 'story-5.1');
      expect(blockedStory!.status).toBe('Blocked');
    });

    it('should use file name as fallback title for stories', async () => {
      mockScanProject.mockResolvedValueOnce({
        config: {} as never,
        documents: {} as never,
        auxiliaryDocuments: [],
        epics: [
          {
            number: 6,
            name: 'Epic Six',
            stories: [
              { file: '6.1.story.md', status: 'Draft' },
            ],
          },
        ],
      });

      const result = await issueService.getBoard(PROJECT_ROOT);
      const story = result.items.find((i: BoardItem) => i.id === 'story-6.1');
      expect(story!.title).toBe('6.1.story.md');
    });

    it('should map story status correctly', async () => {
      mockScanProject.mockResolvedValueOnce({
        config: {} as never,
        documents: {} as never,
        auxiliaryDocuments: [],
        epics: [
          {
            number: 7,
            name: 'Status Test',
            stories: [
              { file: '7.1.story.md', status: 'Approved', title: 'Approved story' },
              { file: '7.2.story.md', status: 'Review', title: 'Review story' },
              { file: '7.3.story.md', status: 'Unknown Status', title: 'Unknown story' },
              { file: '7.4.story.md', status: 'Ready for Review', title: 'Ready for Review story' },
              { file: '7.5.story.md', status: 'Ready for Done', title: 'Ready for Done story' },
            ],
          },
        ],
      });

      const result = await issueService.getBoard(PROJECT_ROOT);
      const stories = result.items.filter((i: BoardItem) => i.type === 'story');

      expect(stories.find((s: BoardItem) => s.id === 'story-7.1')!.status).toBe('Approved');
      expect(stories.find((s: BoardItem) => s.id === 'story-7.2')!.status).toBe('Ready for Review');
      expect(stories.find((s: BoardItem) => s.id === 'story-7.3')!.status).toBe('Unknown Status');
      // Raw status preserved directly
      expect(stories.find((s: BoardItem) => s.id === 'story-7.4')!.status).toBe('Ready for Review');
      expect(stories.find((s: BoardItem) => s.id === 'story-7.5')!.status).toBe('Ready for Done');
    });

    it('should read gate result from review YAML file', async () => {
      const issue = await issueService.createIssue(PROJECT_ROOT, { title: 'Rejected issue' });
      await issueService.updateIssue(PROJECT_ROOT, issue.id, { status: 'Ready for Review' });

      // Create review file
      const reviewsDir = path.join(ISSUES_DIR, 'reviews');
      await fs.mkdir(reviewsDir, { recursive: true });
      await fs.writeFile(
        path.join(reviewsDir, `${issue.id}-review.yml`),
        `schema: 1\nissue: '${issue.id}'\ngate: FAIL\nstatus_reason: 'Missing error handling'\n`,
      );

      mockScanProject.mockResolvedValueOnce({
        config: {} as never,
        documents: {} as never,
        auxiliaryDocuments: [],
        epics: [],
      });

      const result = await issueService.getBoard(PROJECT_ROOT);
      const item = result.items.find((i: BoardItem) => i.id === issue.id)!;
      // Ready for Review is normalized to Ready for Done for issues on board read
      expect(item.status).toBe('Ready for Done');
      expect(item.gateResult).toBe('FAIL');
    });

    it('should read PASS from review YAML file', async () => {
      const issue = await issueService.createIssue(PROJECT_ROOT, { title: 'Pass issue' });
      await issueService.updateIssue(PROJECT_ROOT, issue.id, { status: 'Ready for Done' });

      const reviewsDir = path.join(ISSUES_DIR, 'reviews');
      await fs.mkdir(reviewsDir, { recursive: true });
      await fs.writeFile(
        path.join(reviewsDir, `${issue.id}-review.yml`),
        `schema: 1\nissue: '${issue.id}'\ngate: PASS\nstatus_reason: 'All issues resolved'\n`,
      );

      mockScanProject.mockResolvedValueOnce({
        config: {} as never,
        documents: {} as never,
        auxiliaryDocuments: [],
        epics: [],
      });

      const result = await issueService.getBoard(PROJECT_ROOT);
      const item = result.items.find((i: BoardItem) => i.id === issue.id)!;
      expect(item.status).toBe('Ready for Done');
      expect(item.gateResult).toBe('PASS');
    });

    it('should handle missing reviews directory gracefully', async () => {
      const issue = await issueService.createIssue(PROJECT_ROOT, { title: 'No review' });

      mockScanProject.mockResolvedValueOnce({
        config: {} as never,
        documents: {} as never,
        auxiliaryDocuments: [],
        epics: [],
      });

      const result = await issueService.getBoard(PROJECT_ROOT);
      const item = result.items.find((i: BoardItem) => i.id === issue.id)!;
      expect(item.gateResult).toBeUndefined();
    });

    it('should clean up review file on deleteIssue', async () => {
      const issue = await issueService.createIssue(PROJECT_ROOT, { title: 'Delete review test' });

      const reviewsDir = path.join(ISSUES_DIR, 'reviews');
      await fs.mkdir(reviewsDir, { recursive: true });
      const reviewFile = path.join(reviewsDir, `${issue.id}-review.yml`);
      await fs.writeFile(reviewFile, `schema: 1\ngate: FAIL\n`);

      await issueService.deleteIssue(PROJECT_ROOT, issue.id);

      // Review file should be cleaned up
      await expect(fs.access(reviewFile)).rejects.toThrow();
    });

    it('should normalize Ready for Review to Ready for Done for issues on board read', async () => {
      // Create issues with Ready for Review and Ready for Done statuses
      const issue1 = await issueService.createIssue(PROJECT_ROOT, { title: 'RfR issue' });
      await issueService.updateIssue(PROJECT_ROOT, issue1.id, { status: 'Ready for Review' });
      const issue2 = await issueService.createIssue(PROJECT_ROOT, { title: 'RfD issue' });
      await issueService.updateIssue(PROJECT_ROOT, issue2.id, { status: 'Ready for Done' });

      mockScanProject.mockResolvedValueOnce({
        config: {} as never,
        documents: {} as never,
        auxiliaryDocuments: [],
        epics: [],
      });

      const result = await issueService.getBoard(PROJECT_ROOT);
      // Ready for Review is normalized to Ready for Done for issues
      const rfrItem = result.items.find((i: BoardItem) => i.id === issue1.id)!;
      expect(rfrItem.status).toBe('Ready for Done');

      const rfdItem = result.items.find((i: BoardItem) => i.id === issue2.id)!;
      expect(rfdItem.status).toBe('Ready for Done');
    });
  });
});
