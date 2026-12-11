/**
 * DirectoryBrowserDialog Tests (Epic 34, Story 34.2 - Task 6)
 * Home-expanded 2-call open, breadcrumb + "My PC" → drive-roots switch, select
 * confirmation, Esc/backdrop close, and responsive tokens (AC2/AC3/AC7/AC8).
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useState } from 'react';
import type { BrowseResponse } from '@hammoc/shared';
import { DirectoryBrowserDialog } from '../DirectoryBrowserDialog.js';

vi.mock('../../../services/api/systemBrowse.js', () => ({
  systemBrowseApi: {
    browse: vi.fn(),
    mkdir: vi.fn(),
    rename: vi.fn(),
  },
}));

import { systemBrowseApi } from '../../../services/api/systemBrowse.js';

const HOME = '/home/me';

const driveRoots: BrowseResponse = {
  path: null,
  parent: null,
  home: HOME,
  isDriveRoots: true,
  entries: [{ name: 'Macintosh HD', path: '/', hasChildren: true }],
};

const homeResponse: BrowseResponse = {
  path: HOME,
  parent: '/home',
  home: HOME,
  isDriveRoots: false,
  entries: [
    { name: 'projects', path: '/home/me/projects', hasChildren: true },
    { name: 'docs', path: '/home/me/docs', hasChildren: false },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(systemBrowseApi.browse).mockImplementation((p?: string) => {
    if (!p) return Promise.resolve(driveRoots);
    if (p === HOME) return Promise.resolve(homeResponse);
    return Promise.resolve(homeResponse);
  });
});

describe('DirectoryBrowserDialog', () => {
  // AC2: open sequence is browse() then browse(home); home's children render.
  it('starts expanded at home via the 2-call open flow', async () => {
    render(<DirectoryBrowserDialog isOpen onClose={vi.fn()} onSelect={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('projects')).toBeInTheDocument());
    expect(screen.getByText('docs')).toBeInTheDocument();
    expect(systemBrowseApi.browse).toHaveBeenCalledWith(); // dialog: learn home
    expect(systemBrowseApi.browse).toHaveBeenCalledWith(HOME); // tree: home children
  });

  // AC2: breadcrumb shows "My PC" + the home path segments.
  it('renders a breadcrumb with My PC and home segments', async () => {
    render(<DirectoryBrowserDialog isOpen onClose={vi.fn()} onSelect={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('projects')).toBeInTheDocument());
    expect(screen.getByText('내 PC')).toBeInTheDocument();
    expect(screen.getByText('home')).toBeInTheDocument();
    expect(screen.getByText('me')).toBeInTheDocument();
  });

  // AC3: clicking "My PC" switches to the drive-roots view.
  it('switches to the drive-roots view when My PC is clicked', async () => {
    render(<DirectoryBrowserDialog isOpen onClose={vi.fn()} onSelect={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('projects')).toBeInTheDocument());
    fireEvent.click(screen.getByText('내 PC'));

    await waitFor(() => expect(screen.getByText('Macintosh HD')).toBeInTheDocument());
  });

  // AC7: selecting a folder then "Select this path" fires onSelect + onClose.
  it('confirms the selected path and closes', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(<DirectoryBrowserDialog isOpen onClose={onClose} onSelect={onSelect} />);

    await waitFor(() => expect(screen.getByText('docs')).toBeInTheDocument());
    fireEvent.click(screen.getByText('docs')); // select (no children → no expand)

    const selectBtn = screen.getByRole('button', { name: '이 경로 선택' });
    await waitFor(() => expect(selectBtn).toBeEnabled());
    fireEvent.click(selectBtn);

    expect(onSelect).toHaveBeenCalledWith('/home/me/docs');
    expect(onClose).toHaveBeenCalled();
  });

  it('closes on Escape', async () => {
    const onClose = vi.fn();
    render(<DirectoryBrowserDialog isOpen onClose={onClose} onSelect={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('projects')).toBeInTheDocument());
    fireEvent.keyDown(screen.getByText('디렉토리 선택'), { key: 'Escape' });

    expect(onClose).toHaveBeenCalled();
  });

  // RU-09.2.1 v2 #28: keys start at the focused element. Left on the parent's
  // "Browse" button, focus sent Esc to the parent dialog instead of this one.
  describe('focus (RU-09.2.1 v2 #28)', () => {
    function Harness({ onClose, onParentKey }: { onClose: () => void; onParentKey: (key: string) => void }) {
      const [open, setOpen] = useState(false);
      return (
        <>
          <div onKeyDown={(e) => onParentKey(e.key)}>
            <button type="button" onClick={() => setOpen(true)}>browse</button>
          </div>
          <DirectoryBrowserDialog isOpen={open} onClose={() => { onClose(); setOpen(false); }} onSelect={vi.fn()} />
        </>
      );
    }

    function openFromButton(onClose = vi.fn(), onParentKey = vi.fn()) {
      render(<Harness onClose={onClose} onParentKey={onParentKey} />);
      const opener = screen.getByRole('button', { name: 'browse' });
      opener.focus(); // a mouse click focuses the button in Chrome; fireEvent.click does not
      fireEvent.click(opener);
      return opener;
    }

    it('takes focus into the dialog on open, even while it is still loading', () => {
      openFromButton();
      expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    });

    it('Esc pressed where focus is closes only this dialog, not the parent', () => {
      const onClose = vi.fn();
      const onParentKey = vi.fn();
      openFromButton(onClose, onParentKey);
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onParentKey).not.toHaveBeenCalled();
    });

    it('hands focus back to the opener on close', async () => {
      const opener = openFromButton();
      await waitFor(() => expect(screen.getByText('projects')).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: '취소' }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(document.activeElement).toBe(opener);
    });
  });

  // RU-09.2.1 v2 #32: an inline name input unmounts with focus on it — focus fell
  // to the body, where this dialog's own key handler never heard Esc; and an Esc
  // that cancelled the input also closed the whole dialog.
  describe('Esc after an inline name input (RU-09.2.1 v2 #32)', () => {
    async function openReady(onClose = vi.fn()) {
      render(<DirectoryBrowserDialog isOpen onClose={onClose} onSelect={vi.fn()} />);
      await waitFor(() => expect(screen.getByText('projects')).toBeInTheDocument());
      return onClose;
    }

    it('keeps focus in the dialog after a new folder is confirmed', async () => {
      vi.mocked(systemBrowseApi.mkdir).mockResolvedValue(undefined as never);
      await openReady();
      fireEvent.click(screen.getByRole('button', { name: '새 폴더' }));
      const input = screen.getByRole('textbox');
      fireEvent.change(input, { target: { value: 'fresh' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(systemBrowseApi.mkdir).toHaveBeenCalledWith(HOME, 'fresh'));
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    });

    it('closes on an Esc pressed while focus is on the body', async () => {
      const onClose = await openReady();
      (document.activeElement as HTMLElement | null)?.blur();
      expect(document.activeElement).toBe(document.body);
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('Esc inside the rename input cancels only the input; the next Esc closes', async () => {
      const onClose = await openReady();
      fireEvent.click(screen.getByText('docs')); // select → rename enabled
      fireEvent.click(screen.getByRole('button', { name: '이름 바꾸기' }));
      const input = screen.getByRole('textbox');
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('closes on backdrop click', async () => {
    const onClose = vi.fn();
    render(<DirectoryBrowserDialog isOpen onClose={onClose} onSelect={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('projects')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('dialog')); // backdrop (target === currentTarget)

    expect(onClose).toHaveBeenCalled();
  });

  // AC8: responsive bottom-sheet tokens + nested-modal z-index.
  it('uses responsive bottom-sheet tokens above the parent dialog', async () => {
    render(<DirectoryBrowserDialog isOpen onClose={vi.fn()} onSelect={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('projects')).toBeInTheDocument());

    const backdrop = screen.getByRole('dialog');
    expect(backdrop.className).toContain('items-end');
    expect(backdrop.className).toContain('sm:items-center');
    expect(backdrop.className).toContain('z-[60]'); // above parent NewProjectDialog (z-50)

    const container = backdrop.firstElementChild as HTMLElement;
    expect(container.className).toContain('rounded-t-2xl');
    expect(container.className).toContain('sm:max-w-lg');
    expect(container.className).toContain('animate-slide-up');
  });
});
