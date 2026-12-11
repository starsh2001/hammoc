/**
 * Story 29.2 (Task 5.8 part): SnippetPanel component tests.
 *
 * Covers:
 *  - mount triggers store.load with the project slug
 *  - the Snippets section renders the SystemBadge variant="hammoc"
 *  - the empty-state CTA fires when there are no cards
 *  - card grid renders one article per snippet with the scope pill
 *  - scope filter narrows the visible card grid
 *
 * Favorites tests moved to FavoritesPanel.test.tsx.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SnippetCard } from '@hammoc/shared';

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

// Lightweight CodeMirror mock so the editor modal can mount without paying the
// runtime cost when a card click opens it. Tests in this file do not exercise
// the editor body — that's covered by SnippetEditor.test.tsx.
vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value }: { value: string }) => <textarea data-testid="cm-mock" value={value} readOnly />,
}));
vi.mock('@codemirror/lang-markdown', () => ({ markdown: () => ({ extension: 'md' }) }));
vi.mock('../snippetTokenHighlight', async () => {
  const actual = await vi.importActual<typeof import('../snippetTokenHighlight')>(
    '../snippetTokenHighlight',
  );
  return { ...actual, snippetTokenHighlightExtension: { extension: 'sth' } };
});

vi.mock('../../../../services/api/snippetsApi', () => ({
  listSnippets: vi.fn(),
  readSnippet: vi.fn(),
  createSnippet: vi.fn(),
  updateSnippet: vi.fn(),
  deleteSnippet: vi.fn(),
  copySnippet: vi.fn(),
}));

// Stub the project store so the panel can resolve the working directory.
vi.mock('../../../../stores/projectStore', () => ({
  useProjectStore: (selector: (state: unknown) => unknown) =>
    selector({ projects: [{ projectSlug: 'slug', originalPath: '/tmp/proj' }] }),
}));

// Show which file the share badge was asked about.
vi.mock('../CardShareBadge', () => ({
  CardShareBadge: ({ relativePath }: { relativePath: string | null }) =>
    relativePath ? <span data-testid="share-badge-path">{relativePath}</span> : null,
}));

import { listSnippets, createSnippet } from '../../../../services/api/snippetsApi';
import { SnippetPanel } from '../SnippetPanel';
import { useSnippetStore } from '../../../../stores/snippetStore';

const mockedList = vi.mocked(listSnippets);

function sampleCard(overrides: Partial<SnippetCard> = {}): SnippetCard {
  return {
    scope: 'project',
    name: 'commit-and-done',
    preview: 'first body line',
    mtime: '2026-05-07T00:00:00.000Z',
    size: 32,
    ...overrides,
  };
}

async function renderPanel() {
  let result: ReturnType<typeof render> | undefined;
  await act(async () => {
    result = render(<SnippetPanel projectSlug="slug" />);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
  return result!;
}

describe('SnippetPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSnippetStore.getState().reset();
  });
  afterEach(() => {
    useSnippetStore.getState().reset();
  });

  it('triggers store.load with the project slug on mount', async () => {
    mockedList.mockResolvedValue({ snippets: [] });
    await renderPanel();
    expect(mockedList).toHaveBeenCalledWith('slug');
  });

  it('renders the Snippets section with the Hammoc system badge', async () => {
    mockedList.mockResolvedValue({ snippets: [] });
    await renderPanel();
    await waitFor(() => {
      expect(screen.getByTestId('system-badge-hammoc')).toBeTruthy();
    });
  });

  it('shows the empty-state CTA when there are no snippets', async () => {
    mockedList.mockResolvedValue({ snippets: [] });
    await renderPanel();
    await waitFor(() => {
      expect(screen.getByTestId('snippets-empty-state')).toBeTruthy();
    });
  });

  it('renders one card per snippet with the scope pill', async () => {
    mockedList.mockResolvedValue({
      snippets: [
        sampleCard({ name: 'a', scope: 'project' }),
        sampleCard({ name: 'b', scope: 'user' }),
        sampleCard({ name: 'c', scope: 'bundled' }),
      ],
    });
    await renderPanel();
    await waitFor(() => {
      expect(screen.getByTestId('snippet-card-project-a')).toBeTruthy();
    });
    expect(screen.getByTestId('snippet-card-user-b')).toBeTruthy();
    expect(screen.getByTestId('snippet-card-bundled-c')).toBeTruthy();
    expect(screen.getByTestId('snippet-scope-pill-project')).toBeTruthy();
  });

  it('narrows the card grid when a scope filter is selected', async () => {
    mockedList.mockResolvedValue({
      snippets: [
        sampleCard({ name: 'a', scope: 'project' }),
        sampleCard({ name: 'g', scope: 'user' }),
      ],
    });
    await renderPanel();
    await waitFor(() => {
      expect(screen.getByTestId('snippet-card-project-a')).toBeTruthy();
    });
    const user = userEvent.setup();
    await user.click(screen.getByTestId('snippet-filter-user'));
    await waitFor(() => {
      expect(screen.queryByTestId('snippet-card-project-a')).toBeNull();
    });
    expect(screen.getByTestId('snippet-card-user-g')).toBeTruthy();
  });

  it('RU-11.2 v2 #18: the share badge judges the file where project snippets live', async () => {
    mockedList.mockResolvedValue({ snippets: [sampleCard({ name: 'a', scope: 'project' })] });
    await renderPanel();
    await waitFor(() => {
      expect(screen.getByTestId('share-badge-path').textContent).toBe('.hammoc/snippets/a.md');
    });
  });

  it('RU-11.2 v2 #41: the ⋯ button reports whether its copy list is open, and the list is not a menu', async () => {
    mockedList.mockResolvedValue({ snippets: [sampleCard({ name: 'a', scope: 'project' })] });
    await renderPanel();
    const button = await screen.findByRole('button', { name: 'Copy actions' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('snippet-copy-action-project-a-user')).toBeTruthy();
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('RU-11.2 v2 #21: a project snippet may take a name a global snippet already has', async () => {
    mockedList.mockResolvedValue({ snippets: [sampleCard({ name: 'review', scope: 'user' })] });
    vi.mocked(createSnippet).mockResolvedValue({ success: true, size: 1, mtime: 'm' } as never);
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('snippet-card-user-review')).toBeTruthy());
    fireEvent.click(screen.getByTestId('snippet-create-cta'));
    fireEvent.change(screen.getByTestId('snippet-create-name'), { target: { value: 'review' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('snippet-create-submit'));
    });
    expect(createSnippet).toHaveBeenCalledWith(
      { scope: 'project', projectSlug: 'slug', name: 'review' },
      expect.anything(),
      expect.anything(),
    );
  });

  it('RU-11.2 v2 #21: the same name in the same scope is still refused', async () => {
    mockedList.mockResolvedValue({ snippets: [sampleCard({ name: 'review', scope: 'project' })] });
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('snippet-card-project-review')).toBeTruthy());
    fireEvent.click(screen.getByTestId('snippet-create-cta'));
    fireEvent.change(screen.getByTestId('snippet-create-name'), { target: { value: 'review' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('snippet-create-submit'));
    });
    expect(createSnippet).not.toHaveBeenCalled();
  });

  // verify12 신규-B (#37): the inline message names the real reason, for every refused name.
  describe('RU-11.2 v2 #37: create-dialog name messages', () => {
    const RESERVED = 'Name cannot be “.” or “..” or contain path separators (/ \\).';
    const PATTERN = 'Use letters, digits, dots, underscores, and hyphens only.';
    const REQUIRED = 'Name is required.';

    async function submitName(value: string) {
      fireEvent.change(screen.getByTestId('snippet-create-name'), { target: { value } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('snippet-create-submit'));
      });
      return screen.queryByRole('alert')?.textContent ?? null;
    }

    async function openDialog() {
      mockedList.mockResolvedValue({ snippets: [] });
      await renderPanel();
      await waitFor(() => expect(screen.getByTestId('snippet-create-cta')).toBeTruthy());
      fireEvent.click(screen.getByTestId('snippet-create-cta'));
    }

    it.each([['..'], ['.'], ['a/b'], ['a\\b']])('%s → the path message', async (value) => {
      await openDialog();
      expect(await submitName(value)).toBe(RESERVED);
      expect(createSnippet).not.toHaveBeenCalled();
    });

    it.each([['a b'], ['a+b']])('%s → the character-rule message', async (value) => {
      await openDialog();
      expect(await submitName(value)).toBe(PATTERN);
      expect(createSnippet).not.toHaveBeenCalled();
    });

    it('an empty name after a refused one gets its own inline message, not the earlier one', async () => {
      await openDialog();
      expect(await submitName('a/b')).toBe(RESERVED);
      expect(await submitName('')).toBe(REQUIRED);
      expect(createSnippet).not.toHaveBeenCalled();
    });

    it('editing the name clears the earlier message', async () => {
      await openDialog();
      expect(await submitName('a+b')).toBe(PATTERN);
      fireEvent.change(screen.getByTestId('snippet-create-name'), { target: { value: 'ab' } });
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });
});
