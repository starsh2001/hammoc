/**
 * SnippetPalette — expanding a second entry before the first one's content
 * arrives keeps the second one loading (RU-03.3 v2 #20).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { SnippetItem } from '@hammoc/shared';

const h = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../services/api/client', () => ({ api: { get: h.get } }));

import { SnippetPalette } from '../SnippetPalette';

const snippets: SnippetItem[] = [
  { name: 'alpha', source: 'project' },
  { name: 'beta', source: 'project' },
];

describe('SnippetPalette', () => {
  beforeEach(() => { h.get.mockReset(); });

  it('a first answer does not clear the loading mark of a second expand still waiting', async () => {
    const pending = new Map<string, (value: { content: string }) => void>();
    h.get.mockImplementation((path: string) => new Promise((resolve) => { pending.set(path, resolve); }));
    render(<SnippetPalette snippets={snippets} filter="" selectedIndex={0} onSelect={vi.fn()} projectSlug="p" />);

    const [expandAlpha, expandBeta] = screen.getAllByRole('button', { name: '스니펫 내용 보기' });
    fireEvent.click(expandAlpha);
    fireEvent.click(expandBeta);

    // alpha answers first; beta (the open one) has not answered yet.
    await act(async () => { pending.get('/snippets/project/alpha?projectSlug=p')!({ content: 'alpha body' }); });
    expect(screen.getByText('불러오는 중...')).toBeInTheDocument();

    await act(async () => { pending.get('/snippets/project/beta?projectSlug=p')!({ content: 'beta body' }); });
    expect(screen.getByText('beta body')).toBeInTheDocument();
  });
});
