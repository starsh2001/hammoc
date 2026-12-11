/**
 * snippetsApi — the stale-write guard on the wire (RU-15.1 v2 #3).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../socket', () => ({ getSocket: () => ({ id: 'socket-1' }) }));

import { deleteSnippet, updateSnippet } from '../snippetsApi';

const ok = () => new Response(JSON.stringify({ success: true, size: 1, mtime: 'm1', version: '1:x' }), { status: 200 });

describe('snippetsApi — RU-15.1 v2 #3 content version guard', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const sentBody = () => JSON.parse(fetchMock.mock.calls.at(-1)![1].body as string);

  it('RU-15.1 v2 #3 update and delete send the read mtime and version', async () => {
    fetchMock.mockResolvedValue(ok());
    await updateSnippet({ scope: 'user', name: 'a' }, 'body', { mtime: 'm0', version: '2:v0' });
    expect(sentBody()).toEqual({ content: 'body', expectedMtime: 'm0', expectedVersion: '2:v0' });

    fetchMock.mockResolvedValue(ok());
    await deleteSnippet({ scope: 'user', name: 'a' }, { mtime: 'm0', version: '2:v0' });
    expect(sentBody()).toEqual({ expectedMtime: 'm0', expectedVersion: '2:v0' });
  });

  it('RU-15.1 v2 #3 a read without a version (older server) keeps the mtime guard alone', async () => {
    fetchMock.mockResolvedValue(ok());
    await updateSnippet({ scope: 'user', name: 'a' }, 'body', { mtime: 'm0' });
    expect(sentBody()).toEqual({ content: 'body', expectedMtime: 'm0' });
  });

  it('RU-15.1 v2 #3 a conflict on a deleted snippet (empty mtime) sends no guard, so overwrite re-creates it', async () => {
    fetchMock.mockResolvedValue(ok());
    await updateSnippet({ scope: 'user', name: 'a' }, 'body', { mtime: '' });
    expect(sentBody()).toEqual({ content: 'body' });
  });
});
