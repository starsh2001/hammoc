/**
 * RU-11.1.1 v2 verify24 신규-A (verdict #41) — SnippetPanel: a snippet card's ⋯ copy list
 * closes on Escape and on a press outside it, like the app's other menus.
 */

import { describe, it, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import type { SnippetCard } from '@hammoc/shared';
import { expectCopyMenuDismissal } from './copyMenuDismissal';

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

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

vi.mock('../../../../stores/projectStore', () => ({
  useProjectStore: (selector: (state: unknown) => unknown) =>
    selector({ projects: [{ projectSlug: 'slug', originalPath: '/tmp/proj' }] }),
}));

vi.mock('../CardShareBadge', () => ({ CardShareBadge: () => null }));

import { listSnippets, copySnippet } from '../../../../services/api/snippetsApi';
import { ApiError } from '../../../../services/api/client';
import { SnippetPanel } from '../SnippetPanel';
import { useSnippetStore } from '../../../../stores/snippetStore';

function card(name: string): SnippetCard {
  return {
    scope: 'project',
    name,
    preview: 'first body line',
    mtime: '2026-05-07T00:00:00.000Z',
    size: 32,
  };
}

describe('SnippetPanel — RU-11.1.1 v2 verify24', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSnippetStore.getState().reset();
  });
  afterEach(() => {
    useSnippetStore.getState().reset();
  });

  it('new-A: the ⋯ copy list closes on Escape and on a press outside it', async () => {
    vi.mocked(listSnippets).mockResolvedValue({ snippets: [card('a'), card('b')] });
    vi.mocked(copySnippet).mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await act(async () => {
      render(<SnippetPanel projectSlug="slug" />);
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    await screen.findAllByRole('button', { name: 'harness.snippets.copy.menuLabel' });
    expectCopyMenuDismissal(() => screen.getAllByRole('button', { name: 'harness.snippets.copy.menuLabel' }));
  });
});
