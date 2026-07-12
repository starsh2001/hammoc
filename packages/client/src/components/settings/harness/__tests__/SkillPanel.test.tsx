/**
 * Story 28.2: SkillPanel component tests.
 *
 * Covers empty state, card rendering with bundle badges, copy menu reveal,
 * and conflict modal opening on a copy action.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessSkillCard } from '@hammoc/shared';

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return {
    ...actual,
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    emit: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  }),
}));

// Force the i18n `t()` helper to echo the key back so assertions can match
// translation keys regardless of which locale i18next has bundled at import
// time. The component still renders the same DOM tree; we only swap label
// text for stable string identifiers.
vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        if (opts && typeof opts === 'object' && opts.defaultValue) {
          return String(opts.defaultValue);
        }
        return key;
      },
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('../../../../services/api/harnessSkillsApi', () => ({
  listSkills: vi.fn(),
  copySkill: vi.fn(),
  readSkill: vi.fn(),
  updateSkill: vi.fn(),
  readBundleFile: vi.fn(),
  writeBundleFile: vi.fn(),
}));

vi.mock('../../../../utils/harnessFixNavigation', async (orig) => {
  const actual = await orig<typeof import('../../../../utils/harnessFixNavigation')>();
  return {
    ...actual,
    navigateToFixSession: vi.fn(),
  };
});

vi.mock('../../../../stores/fileStore', async (orig) => {
  const actual = await orig<typeof import('../../../../stores/fileStore')>();
  const openFileInEditor = vi.fn().mockResolvedValue(undefined);
  const store = actual.useFileStore;
  const origGetState = store.getState.bind(store);
  store.getState = () => ({ ...origGetState(), openFileInEditor });
  return { ...actual, useFileStore: store };
});

import { listSkills, copySkill, readSkill } from '../../../../services/api/harnessSkillsApi';
import { navigateToFixSession } from '../../../../utils/harnessFixNavigation';
import { useFileStore } from '../../../../stores/fileStore';
import { SkillPanel } from '../SkillPanel';
import { useHarnessSkillStore } from '../../../../stores/harnessSkillStore';

const mockedList = vi.mocked(listSkills);
const mockedCopy = vi.mocked(copySkill);
const mockedRead = vi.mocked(readSkill);

function sampleCard(overrides: Partial<HarnessSkillCard> = {}): HarnessSkillCard {
  return {
    name: 'foo',
    description: 'a foo skill',
    sources: [
      {
        scope: 'user',
        absoluteRoot: '/tmp/foo',
        frontmatter: { name: 'foo', description: 'a foo skill' },
        skillMdMtime: '2026-04-24T00:00:00Z',
      },
    ],
    activeScope: 'user',
    ...overrides,
  };
}

async function renderPanel() {
  let result: ReturnType<typeof render> | undefined;
  await act(async () => {
    result = render(<MemoryRouter><SkillPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i++) await Promise.resolve();
  });
  await waitFor(() => {
    expect(useHarnessSkillStore.getState().isLoading).toBe(false);
  });
  return result!;
}

describe('SkillPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessSkillStore.getState().reset();
  });

  afterEach(() => {
    useHarnessSkillStore.getState().reset();
  });

  it('renders the empty-state message when there are no cards', async () => {
    mockedList.mockResolvedValueOnce({ cards: [], malformed: [] });
    await renderPanel();
    expect(screen.getByText('harness.skill.empty.title')).toBeInTheDocument();
    expect(screen.getByText('harness.skill.empty.description')).toBeInTheDocument();
  });

  it('renders a card without bundle count badges (counts moved to read path)', async () => {
    mockedList.mockResolvedValueOnce({ cards: [sampleCard()], malformed: [] });
    await renderPanel();
    expect(screen.getByText('foo')).toBeInTheDocument();
    expect(
      screen.queryByText(/harness\.skill\.bundle\.references\.count/),
    ).not.toBeInTheDocument();
  });

  it('opens the copy menu and triggers the conflict dialog', async () => {
    const user = userEvent.setup();
    mockedList.mockResolvedValueOnce({ cards: [sampleCard()], malformed: [] });
    await renderPanel();

    const menuButton = screen.getByLabelText(/copy actions/i);
    await user.click(menuButton);
    const menuItem = await screen.findByText(/harness\.skill\.copy\.toProject\.label/i);
    await user.click(menuItem);

    // Conflict dialog should now be on screen.
    expect(screen.getByRole('dialog', { name: /harness\.skill\.copy\.conflict\.title/i })).toBeInTheDocument();
  });

  it('does not call copySkill until the conflict dialog is submitted', async () => {
    const user = userEvent.setup();
    mockedList.mockResolvedValueOnce({ cards: [sampleCard()], malformed: [] });
    await renderPanel();

    await user.click(screen.getByLabelText(/copy actions/i));
    await user.click(await screen.findByText(/harness\.skill\.copy\.toProject\.label/i));
    expect(mockedCopy).not.toHaveBeenCalled();
  });

  it('opens the SkillEditor when a card is clicked', async () => {
    const user = userEvent.setup();
    mockedList.mockResolvedValueOnce({ cards: [sampleCard()], malformed: [] });
    mockedRead.mockResolvedValueOnce({
      source: {
        scope: 'user',
        absoluteRoot: '/tmp/foo',
      },
      frontmatter: { name: 'foo', description: 'a foo skill' },
      body: '# body',
      raw: '---\nname: foo\ndescription: a foo skill\n---\n# body',
      bundleCounts: { references: 0, examples: 0, scripts: 0, assets: 0 },
      skillMdMtime: '2026-04-24T00:00:00Z',
      bundleEntries: [],
      truncatedAtDepth: false,
    });

    await renderPanel();
    const card = screen.getByRole('button', { name: /open foo/i });
    await user.click(card);

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  describe('malformed entries', () => {
    it('renders Fix and Go to file buttons for each malformed entry', async () => {
      mockedList.mockResolvedValueOnce({
        cards: [],
        malformed: [
          { scope: 'user' as const, absoluteRoot: '/tmp/broken', reason: 'missing frontmatter' },
        ],
      });
      await renderPanel();
      expect(screen.getByTestId('malformed-fix-btn')).toBeInTheDocument();
      expect(screen.getByTestId('malformed-goto-btn')).toBeInTheDocument();
    });

    it('clicking Fix calls navigateToFixSession with fix-malformed-skill snippet', async () => {
      const user = userEvent.setup();
      mockedList.mockResolvedValueOnce({
        cards: [],
        malformed: [
          { scope: 'user' as const, absoluteRoot: '/tmp/broken', reason: 'invalid fields' },
        ],
      });
      await renderPanel();
      await user.click(screen.getByTestId('malformed-fix-btn'));
      expect(navigateToFixSession).toHaveBeenCalledWith(
        expect.any(Function),
        'slug',
        'fix-malformed-skill',
        ['/tmp/broken/SKILL.md', 'invalid fields'],
      );
    });

    it('clicking Go to file calls fileStore.openFileInEditor', async () => {
      const user = userEvent.setup();
      mockedList.mockResolvedValueOnce({
        cards: [],
        malformed: [
          { scope: 'user' as const, absoluteRoot: '/tmp/broken', reason: 'read error' },
        ],
      });
      await renderPanel();
      await user.click(screen.getByTestId('malformed-goto-btn'));
      expect(useFileStore.getState().openFileInEditor).toHaveBeenCalledWith(
        'slug',
        '/tmp/broken/SKILL.md',
      );
    });
  });
});
