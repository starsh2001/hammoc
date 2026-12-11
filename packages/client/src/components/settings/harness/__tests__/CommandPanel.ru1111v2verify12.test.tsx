/**
 * RU-11.1.1 v2 verify12 regression tests — CommandPanel: the copy conflict dialog names the
 * command by its slash name while the rename field keeps the file path (#28), and in a
 * narrow tree row only the folder / command name gives way — the directory copy button,
 * the row icons and the badges keep their width and do not wrap (#29; jsdom does not lay
 * out, so the classes that carry that rule are asserted).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessCommandCard } from '@hammoc/shared';

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

// Keys come back with their interpolation values, so a test sees which value was passed.
vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        const { defaultValue: _d, ...vars } = opts ?? {};
        return Object.keys(vars).length > 0 ? `${key}|${JSON.stringify(vars)}` : key;
      },
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

vi.mock('../../../../services/api/harnessCommandsApi', () => ({
  listCommands: vi.fn(),
  copyCommand: vi.fn(),
  copyCommandDirectory: vi.fn(),
  readCommand: vi.fn(),
  createCommand: vi.fn(),
  updateCommand: vi.fn(),
  deleteCommand: vi.fn(),
}));

vi.mock('../../../../hooks/useSlashCommands', () => ({
  invalidateSlashCommandsCache: vi.fn(),
  SLASH_COMMANDS_CHANGED_EVENT: 'hammoc:slashCommandsChanged',
}));

// Every project card is "local", so the share badge is drawn in the command row.
vi.mock('../../../../hooks/useShareBadge', () => ({
  useShareBadge: () => 'local',
}));

import { listCommands, copyCommand } from '../../../../services/api/harnessCommandsApi';
import { CommandPanel } from '../CommandPanel';
import { useHarnessCommandStore } from '../../../../stores/harnessCommandStore';

const mockedList = vi.mocked(listCommands);
const mockedCopy = vi.mocked(copyCommand);

function cardOf(relativePath: string, frontmatter: HarnessCommandCard['frontmatter'] = {}): HarnessCommandCard {
  return {
    scope: 'project',
    absoluteFile: `/p/.claude/commands/${relativePath}`,
    projectSlug: 'slug',
    relativePath,
    slashName: `/${relativePath.replace(/\.md$/, '').replace(/\//g, ':')}`,
    frontmatter,
    tokens: {
      usesPositionalArgs: true,
      usesArgumentsAll: false,
      usesFileRefs: false,
      usesBashExec: false,
      usesPluginRoot: false,
    },
    mtime: 'm0',
    isBmadMirror: false,
  };
}

async function renderPanel(cards: HarnessCommandCard[]) {
  mockedList.mockResolvedValue({ cards, malformed: [], paletteVisibleCount: cards.length });
  await act(async () => {
    render(<MemoryRouter><CommandPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessCommandStore.getState().isLoading).toBe(false));
}

function expectClasses(el: Element, ...names: string[]) {
  for (const name of names) expect(el.classList.contains(name), `${name} on <${el.tagName.toLowerCase()} class="${el.className}">`).toBe(true);
}

describe('CommandPanel — RU-11.1.1 v2 verify12', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessCommandStore.getState().reset();
  });
  afterEach(() => {
    useHarnessCommandStore.getState().reset();
  });

  it('#28 the conflict dialog names the command by its slash name; the rename field keeps the path', async () => {
    await renderPanel([cardOf('mytools/sub/foo.md')]);
    mockedCopy.mockResolvedValueOnce({
      success: true,
      target: { scope: 'user', absoluteFile: '/u/mytools/sub/foo.md', relativePath: 'mytools/sub/foo.md', slashName: '/mytools:sub:foo' },
      skipped: true,
    });
    fireEvent.click(screen.getByRole('button', { name: 'harness.command.copy.menuLabel' }));
    fireEvent.click(await screen.findByRole('button', { name: 'harness.command.copy.toUser.label' }));
    const dialog = await screen.findByRole('dialog', { name: 'harness.command.copy.conflict.title' });
    expect(dialog).toHaveTextContent(
      'harness.command.copy.conflict.intro|{"slashName":"/mytools:sub:foo","scope":"harness.command.scopeBadge.user"}',
    );
    expect(dialog).not.toHaveTextContent('mytools/sub/foo.md');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.command.copy.conflict.rename' }));
    expect(within(dialog).getByTestId('cmd-rename-input')).toHaveValue('mytools/sub/foo.md');
  });

  it('#29 a folder row shrinks only the folder name; the copy button and icons keep their width', async () => {
    const longName = 'Z'.repeat(80);
    await renderPanel([cardOf(`deep/${longName}/foo.md`)]);
    const copyBtn = screen.getAllByRole('button', { name: 'harness.command.copy.directory.title' })[1];
    expectClasses(copyBtn, 'shrink-0', 'whitespace-nowrap');
    const toggle = screen.getByText(longName).closest('button')!;
    expectClasses(toggle, 'flex-1', 'min-w-0');
    expectClasses(screen.getByText(longName), 'truncate');
    for (const svg of Array.from(toggle.querySelectorAll('svg'))) expectClasses(svg, 'shrink-0');
    expectClasses(screen.getAllByText('1').find((el) => toggle.contains(el))!, 'shrink-0');
  });

  it('#29 a command row shrinks only the slash name; its badges and the menu group keep their width', async () => {
    await renderPanel([cardOf('foo.md', { model: 'claude-opus-5-5' })]);
    const open = screen.getByTestId('cmd-card-project-foo.md');
    expectClasses(open, 'flex-1', 'min-w-0');
    expectClasses(within(open).getByText('claude-opus-5-5'), 'shrink-0', 'whitespace-nowrap');
    expectClasses(within(open).getByTestId('share-badge-local'), 'shrink-0', 'whitespace-nowrap');
    const menuGroup = screen.getByRole('button', { name: 'harness.command.copy.menuLabel' }).closest('div.relative')!
      .parentElement!;
    expectClasses(menuGroup, 'shrink-0');
  });
});
