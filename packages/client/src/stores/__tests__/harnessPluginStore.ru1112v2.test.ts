/**
 * RU-11.1.2 v2 regression tests — plugin store: list-response races (#14), the toggle
 * rollback (#17) and the current project's settings changes (#18).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { HarnessPluginCard, HarnessPluginListResponse } from '@hammoc/shared';

vi.mock('../../services/api/harnessPluginsApi', () => ({
  listPlugins: vi.fn(),
  togglePlugin: vi.fn(),
}));

import { listPlugins, togglePlugin } from '../../services/api/harnessPluginsApi';
import { useHarnessPluginStore } from '../harnessPluginStore';

const mockedList = vi.mocked(listPlugins);
const mockedToggle = vi.mocked(togglePlugin);

function card(overrides: Partial<HarnessPluginCard> = {}): HarnessPluginCard {
  return {
    key: 'u@market',
    name: 'u',
    marketplace: 'market',
    version: '1',
    scope: 'user',
    enabled: false,
    pluginType: 'standard',
    settingsScope: 'user',
    settingsMtime: 'm1',
    componentCounts: { skills: 0, commands: 1, agents: 0, hooks: 0, mcpServers: 0 },
    ...overrides,
  };
}

function list(cards: HarnessPluginCard[]): HarnessPluginListResponse {
  return { cards, enabledPluginsFormat: 'object', settingsMtime: 'm1' };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

describe('harnessPluginStore — RU-11.1.2 v2', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessPluginStore.getState().reset();
  });
  afterEach(() => {
    useHarnessPluginStore.getState().reset();
  });

  it('#14: a slower answer for the project left behind does not replace the current project\'s cards', async () => {
    const a = deferred<HarnessPluginListResponse>();
    const b = deferred<HarnessPluginListResponse>();
    mockedList.mockImplementation((slug) => (slug === 'A' ? a.promise : b.promise));
    const loadA = useHarnessPluginStore.getState().load('A');
    const loadB = useHarnessPluginStore.getState().load('B');
    b.resolve(list([card({ key: 'b@market', name: 'b' })]));
    await loadB;
    a.resolve(list([card({ key: 'a@market', name: 'a' })]));
    await loadA;
    expect(useHarnessPluginStore.getState().cards.map((c) => c.key)).toEqual(['b@market']);
  });

  it('#17: a failed toggle reverts only its own card, not another toggle that succeeded meanwhile', async () => {
    mockedList.mockResolvedValue(list([card(), card({ key: 'p@market', name: 'p' })]));
    await useHarnessPluginStore.getState().load('S');
    const slow = deferred<never>();
    mockedToggle.mockImplementation((req) =>
      req.key === 'u@market' ? slow.promise : Promise.resolve({ success: true, mtime: 'm2', appliedFormat: 'object' } as never),
    );
    // The reload after P's success answers with what the disk now says.
    mockedList.mockResolvedValue(list([card(), card({ key: 'p@market', name: 'p', enabled: true })]));
    const toggleU = useHarnessPluginStore.getState().toggle('u@market', true, 'S', 'user');
    await useHarnessPluginStore.getState().toggle('p@market', true, 'S', 'user');
    slow.reject(new Error('network down'));
    await toggleU;
    const cards = useHarnessPluginStore.getState().cards;
    expect(cards.find((c) => c.key === 'p@market')?.enabled).toBe(true);
    expect(cards.find((c) => c.key === 'u@market')?.enabled).toBe(false);
  });

  it("#18: a change to the current project's settings.json refetches; another project's does not", async () => {
    mockedList.mockResolvedValue(list([]));
    await useHarnessPluginStore.getState().load('S');
    mockedList.mockClear();
    useHarnessPluginStore.getState().handleExternalChange({ scope: 'project', projectSlug: 'other', path: 'settings.json', type: 'modified' });
    await flush();
    expect(mockedList).not.toHaveBeenCalled();
    useHarnessPluginStore.getState().handleExternalChange({ scope: 'project', projectSlug: 'S', path: 'settings.json', type: 'modified' });
    await flush();
    expect(mockedList).toHaveBeenCalledWith('S');
  });

  it('verify7 #31: a re-read clears a failed read but keeps a toggle notice; another project drops it', async () => {
    mockedList.mockRejectedValueOnce(new Error('read failed'));
    await useHarnessPluginStore.getState().load('S');
    expect(useHarnessPluginStore.getState().error?.message).toBe('read failed');

    mockedList.mockResolvedValue(list([card()]));
    await useHarnessPluginStore.getState().load('S');
    expect(useHarnessPluginStore.getState().error).toBeUndefined();

    mockedToggle.mockRejectedValueOnce(new Error('disk full'));
    await useHarnessPluginStore.getState().toggle('u@market', true, 'S', 'user');
    const pending = useHarnessPluginStore.getState().load('S');
    // The background re-read keeps the cards (no skeleton) and the notice.
    expect(useHarnessPluginStore.getState()).toMatchObject({ isLoading: false, actionError: { message: 'disk full' } });
    expect(useHarnessPluginStore.getState().cards).toHaveLength(1);
    await pending;
    expect(useHarnessPluginStore.getState().actionError?.message).toBe('disk full');

    await useHarnessPluginStore.getState().load('T');
    expect(useHarnessPluginStore.getState().actionError).toBeUndefined();
  });
});
