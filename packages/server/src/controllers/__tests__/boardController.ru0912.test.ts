/**
 * RU-09.1.2 v2 #2 — an issue attachment is served the way /fs/raw serves repo files: nosniff
 * and a sandbox CSP, so a repo-controlled .html/.js opened top-level never runs as a
 * Hammoc-origin document. #32 — a board load that ends in 500 leaves its cause in the log.
 */
import { describe, it, expect, vi } from 'vitest';
import type { Request, Response } from 'express';

vi.mock('../../services/projectService.js', () => ({
  projectService: { resolveOriginalPath: vi.fn(async () => '/abs/project') },
}));
vi.mock('../../services/issueService.js', () => ({
  issueService: {
    resolveAttachmentPath: vi.fn(async () => '/abs/project/docs/issues/attachments/ISSUE-1/x.html'),
    getBoard: vi.fn(),
  },
}));
vi.mock('../../services/boardService.js', () => ({
  boardService: { readBoardLayout: vi.fn(async () => ({ config: {} })) },
}));
const warn = vi.hoisted(() => vi.fn());
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }),
}));

import { boardController } from '../boardController.js';
import { issueService } from '../../services/issueService.js';

describe('boardController.serveAttachment', () => {
  it('sends the file with nosniff and a sandbox CSP', async () => {
    const headers: Record<string, string> = {};
    const order: string[] = [];
    const res = {
      setHeader: vi.fn((name: string, value: string) => { headers[name] = value; order.push(`header:${name}`); }),
      sendFile: vi.fn(() => { order.push('sendFile'); }),
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const req = { params: { projectSlug: 'p', issueId: 'ISSUE-1', filename: 'x.html' }, t: (k: string) => k } as unknown as Request;

    await boardController.serveAttachment(req, res);

    expect(res.sendFile).toHaveBeenCalledWith('/abs/project/docs/issues/attachments/ISSUE-1/x.html');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['Content-Security-Policy']).toBe('sandbox');
    expect(order[order.length - 1]).toBe('sendFile');
  });
});

describe('boardController.getBoard (#32)', () => {
  it('logs the cause of a 500', async () => {
    const err = new Error('boom');
    (err as NodeJS.ErrnoException).code = 'EIO';
    vi.mocked(issueService.getBoard).mockRejectedValueOnce(err);
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response;
    const req = { params: { projectSlug: 'p' }, t: (k: string) => k } as unknown as Request;

    await boardController.getBoard(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EIO'), 'boom');
  });

  it('passes the story scan flag through with the issues', async () => {
    vi.mocked(issueService.getBoard).mockResolvedValueOnce({ items: [], storyScanError: { code: 'ELOOP' } });
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response;
    const req = { params: { projectSlug: 'p' }, t: (k: string) => k } as unknown as Request;

    await boardController.getBoard(req, res);

    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ items: [], storyScanError: { code: 'ELOOP' } }));
  });
});
