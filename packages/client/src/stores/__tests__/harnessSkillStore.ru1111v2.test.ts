/**
 * RU-11.1.1 v2 #13 — the skill / command / agent list stores drop a list answer for an
 * older request: a slow answer for the project the screen left must not replace the
 * current project's list. (One file for the three stores — they share the defect.)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../services/api/harnessSkillsApi', () => ({
  listSkills: vi.fn(),
  copySkill: vi.fn(),
  toggleBundledSkill: vi.fn(),
}));
vi.mock('../../services/api/harnessCommandsApi', () => ({
  listCommands: vi.fn(),
  copyCommand: vi.fn(),
  copyCommandDirectory: vi.fn(),
}));
vi.mock('../../services/api/harnessAgentsApi', () => ({
  listAgents: vi.fn(),
  copyAgent: vi.fn(),
}));
vi.mock('../../hooks/useSlashCommands', () => ({
  invalidateSlashCommandsCache: vi.fn(),
  SLASH_COMMANDS_CHANGED_EVENT: 'hammoc:slashCommandsChanged',
}));

import { listSkills } from '../../services/api/harnessSkillsApi';
import { listCommands } from '../../services/api/harnessCommandsApi';
import { listAgents } from '../../services/api/harnessAgentsApi';
import { useHarnessSkillStore } from '../harnessSkillStore';
import { useHarnessCommandStore } from '../harnessCommandStore';
import { useHarnessAgentStore } from '../harnessAgentStore';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('RU-11.1.1 v2 #13 — list answers of an older request are dropped', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessSkillStore.getState().reset();
    useHarnessCommandStore.getState().reset();
    useHarnessAgentStore.getState().reset();
  });

  it('skill store keeps project B when project A answers last', async () => {
    const a = deferred<Awaited<ReturnType<typeof listSkills>>>();
    vi.mocked(listSkills)
      .mockReturnValueOnce(a.promise)
      .mockResolvedValueOnce({ cards: [{ name: 'from-b' }], malformed: [] } as never);
    const loadA = useHarnessSkillStore.getState().load('A');
    await useHarnessSkillStore.getState().load('B');
    a.resolve({ cards: [{ name: 'from-a' }], malformed: [] } as never);
    await loadA;
    const s = useHarnessSkillStore.getState();
    expect(s.lastProjectSlug).toBe('B');
    expect(s.cards.map((c) => c.name)).toEqual(['from-b']);
  });

  it('command store keeps project B when project A answers last', async () => {
    const a = deferred<Awaited<ReturnType<typeof listCommands>>>();
    vi.mocked(listCommands)
      .mockReturnValueOnce(a.promise)
      .mockResolvedValueOnce({ cards: [{ slashName: '/b' }], malformed: [], paletteVisibleCount: 1 } as never);
    const loadA = useHarnessCommandStore.getState().load('A');
    await useHarnessCommandStore.getState().load('B');
    a.resolve({ cards: [{ slashName: '/a' }], malformed: [], paletteVisibleCount: 1 } as never);
    await loadA;
    expect(useHarnessCommandStore.getState().cards.map((c) => c.slashName)).toEqual(['/b']);
  });

  it('agent store keeps project B when project A answers last', async () => {
    const a = deferred<Awaited<ReturnType<typeof listAgents>>>();
    vi.mocked(listAgents)
      .mockReturnValueOnce(a.promise)
      .mockResolvedValueOnce({ cards: [{ name: 'b' }], malformed: [] } as never);
    const loadA = useHarnessAgentStore.getState().load('A');
    await useHarnessAgentStore.getState().load('B');
    a.resolve({ cards: [{ name: 'a' }], malformed: [] } as never);
    await loadA;
    expect(useHarnessAgentStore.getState().cards.map((c) => c.name)).toEqual(['b']);
  });
});
