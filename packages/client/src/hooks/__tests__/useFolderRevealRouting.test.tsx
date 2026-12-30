/**
 * Story BS-48: a folder link brings the explorer that can show it on screen.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, act } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { ProjectInfo } from '@hammoc/shared';
import { useFolderRevealRouting } from '../useFolderRevealRouting';
import { useFolderRevealStore } from '../../stores/folderRevealStore';
import { usePanelStore } from '../../stores/panelStore';
import { useProjectStore } from '../../stores/projectStore';
import { useFileStore } from '../../stores/fileStore';

let location = '';
function Host() {
  useFolderRevealRouting();
  location = useLocation().pathname;
  return null;
}

function mount(at: string) {
  render(
    <MemoryRouter initialEntries={[at]}>
      <Host />
    </MemoryRouter>,
  );
}

const reveal = (projectSlug: string, path = 'src/utils') =>
  act(() => useFolderRevealStore.getState().requestFolderReveal(projectSlug, path));

const openEditor = (isDirty = false) =>
  useFileStore.setState({ openFile: { projectSlug: 'p', path: 'docs/README.md' }, isDirty, pendingNavigation: null });

beforeEach(() => {
  useFolderRevealStore.setState({ request: null });
  usePanelStore.setState({ activePanel: null, panelWidth: 320 });
  useFileStore.getState().closeEditor();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  useProjectStore.setState({
    projects: [
      { projectSlug: 'p', originalPath: '/p' } as ProjectInfo,
      { projectSlug: 'home', originalPath: '/home', isRepresentativeResidence: true } as ProjectInfo,
    ],
  });
});

describe('useFolderRevealRouting', () => {
  it('opens the quick panel files tab in a conversation of that project', () => {
    mount('/project/p/session/s1');
    reveal('p');
    expect(usePanelStore.getState().activePanel).toBe('files');
    expect(location).toBe('/project/p/session/s1');
  });

  it("goes to the explorer tab from Hami's conversation (no files tab in its panel)", () => {
    mount('/project/home/session/s1');
    reveal('home');
    expect(location).toBe('/project/home/files');
  });

  it('stays on the explorer tab already showing the project', () => {
    mount('/project/p/files');
    reveal('p');
    expect(location).toBe('/project/p/files');
    expect(usePanelStore.getState().activePanel).toBeNull();
  });

  it("goes to the project's explorer tab from another screen or project", () => {
    mount('/project/p/board');
    reveal('p');
    expect(location).toBe('/project/p/files');

    mount('/project/p/session/s1');
    reveal('other');
    expect(location).toBe('/project/other/files');
  });

  describe('the file editor covering the explorer (r210 S-02-04)', () => {
    it('closes over the explorer tab — a folder link in its preview shows the folder', () => {
      mount('/project/p/files');
      openEditor();
      reveal('p', 'docs/guides');
      expect(useFileStore.getState().openFile).toBeNull();
    });

    it('closes before going to another screen\'s explorer tab', () => {
      mount('/project/p/board');
      openEditor();
      reveal('p', 'docs/guides');
      expect(location).toBe('/project/p/files');
      expect(useFileStore.getState().openFile).toBeNull();
    });

    it('stays open beside a docked quick panel, and closes over an overlaid one', () => {
      mount('/project/p/session/s1');
      openEditor();
      reveal('p', 'docs/guides');
      expect(usePanelStore.getState().activePanel).toBe('files');
      expect(useFileStore.getState().openFile).not.toBeNull();

      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 700 });
      reveal('p', 'docs/guides');
      expect(useFileStore.getState().openFile).toBeNull();
    });

    it('asks over unsaved edits, then closes and asks the explorer again', () => {
      mount('/project/p/files');
      openEditor(true);
      reveal('p', 'docs/guides');
      expect(useFileStore.getState().openFile).not.toBeNull();
      expect(useFileStore.getState().pendingNavigation).toEqual({ projectSlug: 'p', path: 'docs/guides', folder: true });
      const first = useFolderRevealStore.getState().request;

      act(() => useFileStore.getState().confirmPendingNavigation());
      expect(useFileStore.getState().openFile).toBeNull();
      const again = useFolderRevealStore.getState().request;
      expect(again).toMatchObject({ projectSlug: 'p', path: 'docs/guides' });
      expect(again?.seq).not.toBe(first?.seq);
    });

    it('keeps the edits when the person cancels', () => {
      mount('/project/p/files');
      openEditor(true);
      reveal('p', 'docs/guides');
      act(() => useFileStore.getState().cancelPendingNavigation());
      expect(useFileStore.getState().openFile).not.toBeNull();
      expect(useFileStore.getState().isDirty).toBe(true);
    });
  });
});
