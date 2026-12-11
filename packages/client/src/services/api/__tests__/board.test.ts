/**
 * board API — RU-09.2.2 v2 #9: ids and attachment names stay one path segment.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../client.js', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), upload: vi.fn() },
}));

import { api } from '../client.js';
import { boardApi } from '../board';

describe('boardApi path segments', () => {
  beforeEach(() => vi.clearAllMocks());

  it("encodes '#', '?', '%' in issue ids so the request targets that issue", () => {
    boardApi.deleteIssue('proj', 'ISSUE-12#again');
    boardApi.updateIssue('proj', 'odd?id', { title: 't' });
    boardApi.uploadAttachment('proj', '50%done', new File(['x'], 'x.png'));

    expect(api.delete).toHaveBeenCalledWith('/projects/proj/board/issues/ISSUE-12%23again');
    expect(api.patch).toHaveBeenCalledWith('/projects/proj/board/issues/odd%3Fid', { title: 't' });
    expect(vi.mocked(api.upload).mock.calls[0][0]).toBe('/projects/proj/board/issues/50%25done/attachments');
  });

  it('encodes story ids and attachment file names', () => {
    boardApi.updateStoryStatus('proj', 'story#1', 'Done');
    boardApi.deleteAttachment('proj', 'ISSUE-1', 'a#b.png');

    expect(api.patch).toHaveBeenCalledWith('/projects/proj/board/stories/story%231', { status: 'Done' });
    expect(api.delete).toHaveBeenCalledWith('/projects/proj/board/issues/ISSUE-1/attachments/a%23b.png');
    expect(boardApi.getAttachmentUrl('proj', 'ISSUE-1', '100%.png')).toBe(
      '/api/projects/proj/board/issues/ISSUE-1/attachments/100%25.png',
    );
  });
});
