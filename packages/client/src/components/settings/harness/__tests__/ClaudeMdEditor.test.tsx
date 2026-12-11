/**
 * RU-11.2 v2 #1 · #23: ClaudeMdEditor — the shared expansion overlay belongs to the column that
 * opened it, and a save still waiting for its timer goes to the file it was typed into.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && typeof opts === 'object' && opts.defaultValue ? String(opts.defaultValue) : key,
  }),
}));

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange, theme }: { value: string; onChange?: (v: string) => void; theme?: string }) => (
    <textarea data-testid="cm-mock" data-theme={theme} value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));
vi.mock('@codemirror/lang-markdown', () => ({ markdown: () => ({ extension: 'md' }) }));

vi.mock('../../../../services/api/claudeMdApi', () => ({
  readClaudeMd: vi.fn(),
  writeClaudeMd: vi.fn(),
  createClaudeMd: vi.fn(),
}));

import { createClaudeMd, writeClaudeMd } from '../../../../services/api/claudeMdApi';
import { ClaudeMdEditor } from '../ClaudeMdEditor';
import { useClaudeMdStore } from '../../../../stores/claudeMdStore';
import { useTextExpansionStore } from '../../../../stores/textExpansionStore';
import { useThemeStore, resetThemeStoreForTests } from '../../../../stores/themeStore';

const mockedWrite = vi.mocked(writeClaudeMd);

function column(content: string, mtime = 'm0') {
  return { content, mtime, exists: true, absolutePath: '', isLoading: false, saveAcked: false, staleBanner: null };
}

async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe('ClaudeMdEditor — RU-11.2 v2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useClaudeMdStore.getState().reset();
    useTextExpansionStore.getState().close();
    mockedWrite.mockResolvedValue({ success: true, size: 0, mtime: 'm1' });
  });
  afterEach(() => {
    vi.useRealTimers();
    useTextExpansionStore.getState().close();
  });

  it('#1 the global column expansion shows and edits the global file, with the project column mounted beside it', async () => {
    useClaudeMdStore.setState({ user: column('GLOBAL'), project: column('PROJECT'), lastProjectSlug: 'slug' });
    await act(async () => {
      render(
        <>
          <ClaudeMdEditor scope="user" headerSlot={null} />
          <ClaudeMdEditor scope="project" projectSlug="slug" headerSlot={null} />
        </>,
      );
      await flush();
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('claude-md-user-expand'));
      await flush();
    });
    expect(useTextExpansionStore.getState().content).toBe('GLOBAL');
    await act(async () => {
      useTextExpansionStore.getState().setContent('GLOBAL!');
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(mockedWrite).toHaveBeenCalledTimes(1);
    expect(mockedWrite.mock.calls[0][0]).toEqual({ scope: 'user', projectSlug: undefined });
    expect(mockedWrite.mock.calls[0][1]).toBe('GLOBAL!');
  });

  it('#23 moving to another project inside the debounce window saves the typed text to the first project', async () => {
    useClaudeMdStore.setState({ project: column('A text'), lastProjectSlug: 'a' });
    let rerender!: ReturnType<typeof render>['rerender'];
    await act(async () => {
      ({ rerender } = render(<ClaudeMdEditor scope="project" projectSlug="a" headerSlot={null} />));
      await flush();
    });
    await act(async () => {
      fireEvent.change(await screen.findByTestId('cm-mock'), { target: { value: 'A text + typed' } });
    });
    // Switched to project B before the 300ms timer fired; B's read (its CLAUDE.md does not
    // exist) lands right after.
    await act(async () => {
      rerender(<ClaudeMdEditor scope="project" projectSlug="b" headerSlot={null} />);
    });
    await act(async () => {
      useClaudeMdStore.setState({
        project: { ...column('', ''), exists: false },
        lastProjectSlug: 'b',
      });
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(mockedWrite).toHaveBeenCalledTimes(1);
    expect(mockedWrite.mock.calls[0][0]).toEqual({ scope: 'project', projectSlug: 'a' });
    expect(mockedWrite.mock.calls[0][1]).toBe('A text + typed');
    expect(mockedWrite.mock.calls[0][2]).toEqual({ mtime: 'm0' });
  });

  it('RU-11.3 v2 #25: Escape closes the create confirm like its Cancel', async () => {
    useClaudeMdStore.setState({ project: { ...column('', ''), exists: false }, lastProjectSlug: 'slug' });
    await act(async () => {
      render(<ClaudeMdEditor scope="project" projectSlug="slug" headerSlot={null} />);
      await flush();
    });
    fireEvent.click(screen.getByTestId('claude-md-create-cta'));
    expect(screen.getByTestId('claude-md-create-confirm')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('claude-md-create-confirm')).toBeNull();
    expect(vi.mocked(createClaudeMd)).not.toHaveBeenCalled();
  });

  it('verify10 New-B: the editor follows the app theme (dark theme under a dark preset, not the default light)', async () => {
    useThemeStore.setState({ initialized: true, theme: 'dark' });
    try {
      useClaudeMdStore.setState({ user: column('GLOBAL') });
      await act(async () => {
        render(<ClaudeMdEditor scope="user" headerSlot={null} />);
        await flush();
      });
      expect((await screen.findByTestId('cm-mock')).getAttribute('data-theme')).toBe('dark');
      act(() => useThemeStore.setState({ theme: 'light' }));
      expect(screen.getByTestId('cm-mock').getAttribute('data-theme')).toBe('light');
    } finally {
      resetThemeStoreForTests();
    }
  });
});
