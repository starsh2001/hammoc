/**
 * RU-11.3 v2 verify11 #33 — a single-path re-evaluation asks about the
 * project-relative path the watcher event stands for. The watcher reports
 * `.claude/` entries relative to `.claude/` and project-root siblings with a
 * `../` mark; sent as-is, `../CLAUDE.md` asked about a path outside the
 * project (500 from the server, a console error) and `agents/x.md` about the
 * wrong file.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../services/api/harnessShareScopeApi', () => ({ fetchShareScope: vi.fn() }));

import { fetchShareScope } from '../../services/api/harnessShareScopeApi';
import { useHarnessShareScopeStore } from '../harnessShareScopeStore';

const mockedFetch = vi.mocked(fetchShareScope);

beforeEach(async () => {
  useHarnessShareScopeStore.getState().reset();
  mockedFetch.mockReset();
  mockedFetch.mockResolvedValue({ mode: 'A', cards: {} });
  await useHarnessShareScopeStore.getState().load('slug');
  mockedFetch.mockClear();
});

async function pathsAskedFor(eventPath: string): Promise<string[]> {
  useHarnessShareScopeStore.getState().handleExternalChange(
    { scope: 'project', projectSlug: 'slug', path: eventPath, type: 'modified' },
    'slug',
  );
  await vi.waitFor(() => expect(mockedFetch).toHaveBeenCalledTimes(1));
  return mockedFetch.mock.calls[0][1];
}

describe('#33 — watcher event path → project-relative paths', () => {
  it.each([
    ['../CLAUDE.md', ['CLAUDE.md']],
    ['../.hammoc/settings.json', ['.hammoc/settings.json']],
    ['../.bmad-core/core-config.yaml', ['.bmad-core/core-config.yaml']],
    ['agents/x.md', ['.claude/agents/x.md']],
    ['settings.local.json', ['.claude/settings.local.json']],
    ['.mcp.json', ['.mcp.json', '.claude/.mcp.json']],
  ])('%s asks about %j', async (eventPath, expected) => {
    expect(await pathsAskedFor(eventPath)).toEqual(expected);
  });

  it('no asked path leaves the project', async () => {
    for (const p of ['../CLAUDE.md', '../.hammoc/context-builder.json', 'skills/a/SKILL.md']) {
      mockedFetch.mockClear();
      for (const asked of await pathsAskedFor(p)) expect(asked.startsWith('../')).toBe(false);
    }
  });

  it('the verdict lands under the key the badges read', async () => {
    mockedFetch.mockResolvedValueOnce({ mode: 'A', cards: { '.claude/agents/x.md': 'local' } });
    await pathsAskedFor('agents/x.md');
    await vi.waitFor(() =>
      expect(useHarnessShareScopeStore.getState().cards['.claude/agents/x.md']).toBe('local'),
    );
  });
});
