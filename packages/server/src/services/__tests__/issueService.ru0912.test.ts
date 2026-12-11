/**
 * RU-09.1.2 v2 — the issue file's write paths: an update edits only what it names (#1, #6),
 * edits and attachment writes queue on one lock (#5), creates never share a number (#3),
 * sections are found at their own header line (#1, #26), migration follows the attachment
 * links (#22), a stored attachment's extension follows its image type (#2), an empty story
 * status is filled rather than overwriting the next heading (#27), and a refused attachment
 * leaves no unhandled rejection (#28).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';

vi.mock('../bmadStatusService.js', () => ({
  bmadStatusService: { scanProject: vi.fn() },
}));

import { issueService } from '../issueService.js';
import { bmadStatusService } from '../bmadStatusService.js';

let root: string;
let issuesDir: string;

const PNG = { originalname: 'shot.png', buffer: Buffer.from('png'), mimetype: 'image/png', size: 3 };

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ru0912-issue-'));
  issuesDir = path.join(root, 'docs', 'issues');
  await fs.mkdir(issuesDir, { recursive: true });
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const readIssue = (id: string) => fs.readFile(path.join(issuesDir, `${id}.md`), 'utf-8');

describe('updateIssue edits in place (#1, #6)', () => {
  const FILE = `# Login fails

## Status

Open

## Description

Cannot log in.

## Repro

1. open the page
2. press login

## Severity

high

## Type

bug

## Linked Story



## Linked Epic



## Resolution

Fixed by resetting the token cache.
`;

  it('a status change keeps an added section and the description\'s own headings', async () => {
    await fs.writeFile(path.join(issuesDir, 'ISSUE-1.md'), FILE);
    const item = await issueService.updateIssue(root, 'ISSUE-1', { status: 'Done' });

    const after = await readIssue('ISSUE-1');
    expect(after).toContain('## Resolution\n\nFixed by resetting the token cache.');
    expect(after).toContain('## Repro\n\n1. open the page');
    expect(item.status).toBe('Done');
    expect(item.description).toBe('Cannot log in.\n\n## Repro\n\n1. open the page\n2. press login');
    // Only the status changed.
    expect(after).toBe(FILE.replace('## Status\n\nOpen\n', '## Status\n\nDone\n'));
  });

  it('a description read through the board comes back whole and saves back unchanged', async () => {
    await fs.writeFile(path.join(issuesDir, 'ISSUE-1.md'), FILE);
    const read = await issueService.getIssue(root, 'ISSUE-1');
    await issueService.updateIssue(root, 'ISSUE-1', { title: 'Login fails', description: read!.description });
    expect(await readIssue('ISSUE-1')).toBe(FILE);
  });

  it('a `### TypeScript` heading is not the Type section', async () => {
    await fs.writeFile(path.join(issuesDir, 'ISSUE-1.md'), '# T\n\n## Status\n\nOpen\n\n## Description\n\nnotes\n\n### TypeScript\n\nstrict mode\n');
    const item = await issueService.getIssue(root, 'ISSUE-1');
    expect(item!.issueType).toBeUndefined();
    expect(item!.description).toBe('notes\n\n### TypeScript\n\nstrict mode');
  });

  it('a status outside the settable list survives an edit of another field', async () => {
    await fs.writeFile(path.join(issuesDir, 'ISSUE-1.md'), FILE.replace('## Status\n\nOpen\n', '## Status\n\nBlocked\n'));
    const item = await issueService.updateIssue(root, 'ISSUE-1', { title: 'Login still fails' });
    expect(item.status).toBe('Blocked');
    expect(await readIssue('ISSUE-1')).toContain('## Status\n\nBlocked\n');
    expect(item.title).toBe('Login still fails');
  });
});

describe('locks and numbers (#3, #5, #28)', () => {
  it('an edit overlapping an attachment upload keeps both', async () => {
    const created = await issueService.createIssue(root, { title: 'Overlap' });
    await Promise.all([
      issueService.addAttachment(root, created.id, PNG),
      issueService.updateIssue(root, created.id, { title: 'Overlap renamed' }),
    ]);
    const after = await issueService.getIssue(root, created.id);
    expect(after!.title).toBe('Overlap renamed');
    expect(after!.attachments).toHaveLength(1);
  });

  it('two creates at once get two numbers and two files', async () => {
    const [a, b] = await Promise.all([
      issueService.createIssue(root, { title: 'First' }),
      issueService.createIssue(root, { title: 'Second' }),
    ]);
    expect(a.id).not.toBe(b.id);
    const titles = await Promise.all([a.id, b.id].map(async (id) => (await issueService.getIssue(root, id))!.title));
    expect(titles.sort()).toEqual(['First', 'Second']);
  });

  it('a refused attachment leaves no unhandled rejection behind', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(issueService.addAttachment(root, 'ISSUE-404', PNG)).rejects.toMatchObject({ code: 'ISSUE_NOT_FOUND' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('attachments (#2, #22, #26)', () => {
  it('a description that mentions `## Attachments` is not the attachments section', async () => {
    const created = await issueService.createIssue(root, {
      title: 'Screens',
      description: 'Screenshots go under `## Attachments` below.\nKeep this line.',
    });
    await issueService.addAttachment(root, created.id, PNG);
    const after = await issueService.getIssue(root, created.id);
    expect(after!.description).toBe('Screenshots go under `## Attachments` below.\nKeep this line.');
    expect(after!.attachments).toHaveLength(1);
  });

  it('a stored attachment takes its image type\'s extension, not the uploaded name\'s', async () => {
    const created = await issueService.createIssue(root, { title: 'Ext' });
    const attachment = await issueService.addAttachment(root, created.id, { ...PNG, originalname: 'page.html' });
    expect(attachment.filename).toMatch(/\.png$/);
  });

  it('migration rewrites the document\'s links to the renamed attachment folder', async () => {
    await fs.writeFile(
      path.join(issuesDir, 'old-bug.md'),
      '# Old bug\n\n## Status\n\nOpen\n\n## Description\n\n![shot](attachments/old-bug/pic.png)\n\n## Attachments\n\n- [pic.png](attachments/old-bug/pic.png) <!-- size:3 type:image/png -->\n',
    );
    await fs.mkdir(path.join(issuesDir, 'attachments', 'old-bug'), { recursive: true });
    await fs.writeFile(path.join(issuesDir, 'attachments', 'old-bug', 'pic.png'), 'png');

    expect(await issueService.migrateIssues(root)).toBe(1);
    const after = await readIssue('ISSUE-1');
    expect(after).not.toContain('attachments/old-bug/');
    expect(after).toContain('![shot](attachments/ISSUE-1/pic.png)');
    expect(after).toContain('- [pic.png](attachments/ISSUE-1/pic.png)');
  });
});

describe('updateStoryStatus (#27)', () => {
  it('an empty `## Status` is filled — the next heading stays a heading', async () => {
    const storiesDir = path.join(root, 'docs', 'stories');
    await fs.mkdir(storiesDir, { recursive: true });
    await fs.writeFile(path.join(storiesDir, '1.1.story.md'), '# Story 1.1: Init\n\n## Status\n\n## Story\n\nAs a user I want things.\n');
    vi.mocked(bmadStatusService.scanProject).mockResolvedValueOnce({
      config: {} as never,
      documents: {} as never,
      auxiliaryDocuments: [],
      epics: [{ number: 1, name: 'Core', stories: [{ file: '1.1.story.md', status: '', title: 'Init' }] }],
    } as never);

    await issueService.updateStoryStatus(root, 'story-1.1', 'Done');
    const after = await fs.readFile(path.join(storiesDir, '1.1.story.md'), 'utf-8');
    expect(after).toContain('## Status\n\nDone');
    expect(after).toContain('## Story\n\nAs a user I want things.');
  });
});

describe('getBoard keeps the issues when the story scan fails (#32)', () => {
  const ISSUE = '# Broken thing\n\n## Status\n\nOpen\n\n## Description\n\nIt broke.\n';

  beforeEach(async () => {
    await fs.writeFile(path.join(issuesDir, 'ISSUE-1.md'), ISSUE);
  });

  const scanFailsWith = (code: string) => {
    const err = new Error(`scan failed: ${code}`);
    (err as NodeJS.ErrnoException).code = code;
    vi.mocked(bmadStatusService.scanProject).mockRejectedValueOnce(err);
  };

  it.each(['ELOOP', 'EACCES', 'CONFIG_PARSE_ERROR'])('%s → issues returned, story side flagged', async (code) => {
    scanFailsWith(code);
    const board = await issueService.getBoard(root);
    expect(board.items.map((i) => i.id)).toEqual(['ISSUE-1']);
    expect(board.storyScanError).toEqual({ code });
  });

  it('NOT_BMAD_PROJECT → issues only, no flag', async () => {
    scanFailsWith('NOT_BMAD_PROJECT');
    const board = await issueService.getBoard(root);
    expect(board.items.map((i) => i.id)).toEqual(['ISSUE-1']);
    expect(board.storyScanError).toBeUndefined();
  });

  it('a story status update reports the scan failure, not "story not found"', async () => {
    scanFailsWith('CONFIG_PARSE_ERROR');
    await expect(issueService.updateStoryStatus(root, 'story-1.1', 'Done')).rejects.toMatchObject({
      code: 'CONFIG_PARSE_ERROR',
    });
  });
});
