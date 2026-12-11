/**
 * harnessHooksApi — a turned-off hook's delete names its backup file on the wire (RU-11.1.2 v2 #25).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../socket', () => ({ getSocket: () => ({ id: 'socket-1' }) }));

import { deleteHook } from '../harnessHooksApi';

const ok = () => new Response(JSON.stringify({ success: true }), { status: 200 });

describe('harnessHooksApi.deleteHook — RU-11.1.2 v2 #25', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const sentUrl = () => String(fetchMock.mock.calls.at(-1)![0]);

  it('a turned-off hook is deleted with disabledByBackup=true', async () => {
    fetchMock.mockResolvedValue(ok());
    await deleteHook({ scope: 'project', projectSlug: 'slug', event: 'Stop', groupIndex: 0, hookIndex: 1, disabledByBackup: true });
    expect(sentUrl()).toContain('/harness/hooks/Stop/0/1?');
    expect(new URL(sentUrl(), 'http://x').searchParams.get('disabledByBackup')).toBe('true');
  });

  it('a live hook delete sends no backup flag', async () => {
    fetchMock.mockResolvedValue(ok());
    await deleteHook({ scope: 'user', event: 'Stop', groupIndex: 0, hookIndex: 0 });
    expect(new URL(sentUrl(), 'http://x').searchParams.has('disabledByBackup')).toBe(false);
  });
});
