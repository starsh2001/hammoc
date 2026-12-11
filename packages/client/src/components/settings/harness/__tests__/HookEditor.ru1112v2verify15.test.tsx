/**
 * RU-11.1.2 v2 #37 (verify15 신규-A) — HookEditor: a matcher group may hold hooks the panel
 * lists no card for (`http`, `agent`). The apply-to-group option counts them from the
 * server's group size — the matcher save reaches them too — and offers "only this hook"
 * even when they are this hook's only neighbours. With no group size (an older server)
 * the editor falls back to counting the cards.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HarnessHookCard, HarnessHookListResponse, HarnessHookReadResponse } from '@hammoc/shared';
import { HARNESS_HOOK_EVENTS } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

// Every t() call, so a test can read the values a label was rendered with.
const { tCalls } = vi.hoisted(() => ({ tCalls: [] as Array<[string, Record<string, unknown> | undefined]> }));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        tCalls.push([key, opts]);
        return opts && typeof opts === 'object' && opts.defaultValue ? String(opts.defaultValue) : key;
      },
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('../../../../services/api/harnessHooksApi', () => ({
  listHooks: vi.fn(),
  copyHook: vi.fn(),
  readHook: vi.fn(),
  createHook: vi.fn(),
  updateHook: vi.fn(),
  deleteHook: vi.fn(),
}));

vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: () => 'harness.tools.secretOnShared.action.routeToLocalHook',
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  describeSiblingNotIgnorable: () => ({ key: 'k', params: {} }),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import { readHook, updateHook } from '../../../../services/api/harnessHooksApi';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';
import { HookEditor } from '../HookEditor';

const mockedRead = vi.mocked(readHook);
const mockedUpdate = vi.mocked(updateHook);

const ONLY_THIS = 'Only this hook (extract into its own group)';

function listOf(cards: HarnessHookCard[]): HarnessHookListResponse['cardsByEvent'] {
  const cardsByEvent = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]])) as HarnessHookListResponse['cardsByEvent'];
  cardsByEvent.PreToolUse = cards;
  return cardsByEvent;
}

function sampleCard(overrides: Partial<HarnessHookCard> = {}): HarnessHookCard {
  return {
    scope: 'project',
    absoluteFile: '/tmp/.claude/settings.json',
    projectSlug: 'slug',
    event: 'PreToolUse',
    groupIndex: 0,
    hookIndex: 0,
    disabledByBackup: false,
    matcher: 'Write',
    config: { type: 'command', command: 'echo A' },
    mtime: 'm1',
    version: 'v1',
    enabled: true,
    ...overrides,
  };
}

function readOf(card: HarnessHookCard): HarnessHookReadResponse {
  return {
    source: card,
    matcher: 'Write',
    config: card.config,
    raw: JSON.stringify({ matcher: 'Write', hooks: [card.config] }),
    mtime: 'm1',
    version: 'v1',
    disabledByBackup: false,
  };
}

async function openEditor(card: HarnessHookCard) {
  mockedRead.mockResolvedValue(readOf(card));
  await act(async () => {
    render(<HookEditor card={card} projectSlug="slug" onClose={vi.fn()} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByDisplayValue('echo A');
}

const groupCountShown = () =>
  tCalls.filter(([key]) => key === 'harness.hook.editor.matcher.applyOption.sharedWithSiblings').at(-1)?.[1]?.count;

describe('HookEditor — RU-11.1.2 v2 #37 (verify15): the group counts hooks with no card', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    tCalls.length = 0;
    useHarnessHookStore.getState().reset();
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('two command cards in a group of three (one `http` hook) — the option says all 3', async () => {
    // Hook 2 is the `http` entry: it keeps its index but has no card.
    const card = sampleCard({ groupHookCount: 3 });
    useHarnessHookStore.setState({
      cardsByEvent: listOf([
        card,
        sampleCard({ hookIndex: 1, groupHookCount: 3, config: { type: 'command', command: 'echo B' } }),
      ]),
    });
    await openEditor(card);
    expect(screen.getByLabelText(ONLY_THIS)).toBeInTheDocument();
    expect(groupCountShown()).toBe(3);
  });

  it('one command card beside an `http` hook — "only this hook" is offered and sends a split', async () => {
    const card = sampleCard({ groupHookCount: 2 });
    useHarnessHookStore.setState({ cardsByEvent: listOf([card]) });
    await openEditor(card);
    const onlyThis = screen.getByLabelText(ONLY_THIS);
    expect(groupCountShown()).toBe(2);

    const user = userEvent.setup();
    await user.click(onlyThis);
    fireEvent.change(screen.getByDisplayValue('Write'), { target: { value: 'Read' } });
    mockedUpdate.mockResolvedValueOnce({ success: true, mtime: 'm2', version: 'v2', newGroupIndex: 1, newHookIndex: 0 });
    await user.click(screen.getByRole('button', { name: 'Save matcher' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
    expect(mockedUpdate.mock.calls[0][1]).toMatchObject({ matcher: 'Read', splitFromGroup: true });
  });

  it('a one-hook group still offers no choice', async () => {
    const card = sampleCard({ groupHookCount: 1 });
    useHarnessHookStore.setState({ cardsByEvent: listOf([card]) });
    await openEditor(card);
    expect(screen.queryByLabelText(ONLY_THIS)).toBeNull();
  });

  it('an older server with no group size — the cards are counted', async () => {
    const card = sampleCard();
    useHarnessHookStore.setState({
      cardsByEvent: listOf([card, sampleCard({ hookIndex: 1, config: { type: 'command', command: 'echo B' } })]),
    });
    await openEditor(card);
    expect(screen.getByLabelText(ONLY_THIS)).toBeInTheDocument();
    expect(groupCountShown()).toBe(2);
  });
});
