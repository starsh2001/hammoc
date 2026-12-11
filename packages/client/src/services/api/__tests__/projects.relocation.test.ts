/**
 * Story BS-35: relocation endpoints of the projects API client.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { projectsApi } from '../projects';
import { api } from '../client';

vi.mock('../client', async () => {
  const actual = await vi.importActual('../client');
  return { ...actual, api: { get: vi.fn(async () => ({})), post: vi.fn(async () => ({})), delete: vi.fn(async () => ({})) } };
});

beforeEach(() => vi.clearAllMocks());

describe('projectsApi — relocation', () => {
  it('plans, applies and confirms with the right bodies', async () => {
    await projectsApi.relocatePlan('-a', '/b');
    expect(api.post).toHaveBeenCalledWith('/projects/-a/relocate/plan', { to: '/b' });
    await projectsApi.relocate('-a', '/b');
    expect(api.post).toHaveBeenLastCalledWith('/projects/-a/relocate', { to: '/b' });
    await projectsApi.relocate('-a', '/b', true);
    expect(api.post).toHaveBeenLastCalledWith('/projects/-a/relocate', { to: '/b', confirmRecentWrites: true });
  });

  it('lists, undoes and forgets journals', async () => {
    await projectsApi.relocations({ state: 'unfinished' });
    expect(api.get).toHaveBeenCalledWith('/relocations?state=unfinished');
    await projectsApi.relocations({ projectSlug: 'D--x y' });
    expect(api.get).toHaveBeenLastCalledWith('/relocations?projectSlug=D--x%20y');
    await projectsApi.undoRelocation('2026-10-10T00-00-00-000Z-abc');
    expect(api.post).toHaveBeenCalledWith('/relocations/2026-10-10T00-00-00-000Z-abc/undo');
    await projectsApi.forgetRelocationBackup('j1');
    expect(api.delete).toHaveBeenCalledWith('/relocations/j1/backup');
  });
});
