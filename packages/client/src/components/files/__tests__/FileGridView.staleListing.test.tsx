/**
 * RU-12.1.1 v2 verify25 new-A (verdict #33) — the grid held the listing apart from the
 * folder it lists, and only an effect emptied it after the path changed. The click
 * that changes the path commits at once, but the effect's state update runs a task
 * later, so for one render the grid drew the new path over the old listing: a second
 * click in that gap (a fast double click) joined an old entry's name to the new path
 * and opened a folder or file that does not exist.
 *
 * These tests render without act (as the browser does) so that gap stays open: act
 * would flush the effect together with the click and hide it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DirectoryEntry } from '@hammoc/shared';
import { FileGridView } from '../FileGridView.js';

vi.mock('../../../services/api/fileSystem.js', () => ({
  fileSystemApi: { listDirectory: vi.fn() },
}));
vi.mock('../../../stores/fileStore.js', () => ({
  useFileStore: Object.assign(
    (selector: (state: { openFile: null }) => unknown) => selector({ openFile: null }),
    { getState: () => ({ requestFileNavigation: vi.fn() }) },
  ),
}));

import { fileSystemApi } from '../../../services/api/fileSystem.js';

const dir = (name: string): DirectoryEntry => ({ name, type: 'directory', size: 0, modifiedAt: '2026-02-20T10:00:00Z' });
const file = (name: string): DirectoryEntry => ({ name, type: 'file', size: 1, modifiedAt: '2026-02-20T10:00:00Z' });

const listings: Record<string, DirectoryEntry[]> = {
  '.': [dir('untracked'), dir('zfiles')],
  zfiles: [file('a.txt')],
};

const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
let prevActEnv: boolean | undefined;
let container: HTMLDivElement;
let root: Root;
let navigations: string[];
let opened: string[];

function Harness({ initialPath }: { initialPath: string }) {
  const [path, setPath] = useState(initialPath);
  return (
    <FileGridView
      projectSlug="p"
      currentPath={path}
      showHidden={false}
      onNavigate={(next) => { navigations.push(next); setPath(next); }}
      onFileSelect={(next) => { opened.push(next); }}
    />
  );
}

/** Lets the click's commit through (it renders in a microtask), but not the effect's
 *  own update, which React leaves for a later task. */
async function commitOfClick() {
  await Promise.resolve();
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 30));
}

const cells = () => Array.from(container.querySelectorAll<HTMLElement>('[data-grid-item]'));
const cellNames = () => cells().map((cell) => cell.textContent);

beforeEach(() => {
  prevActEnv = actEnv.IS_REACT_ACT_ENVIRONMENT;
  actEnv.IS_REACT_ACT_ENVIRONMENT = false;
  navigations = [];
  opened = [];
  vi.mocked(fileSystemApi.listDirectory).mockImplementation(async (_slug, path) => ({
    path,
    entries: listings[path] ?? [],
  }));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  root.unmount();
  container.remove();
  actEnv.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  await settle();
});

describe('FileGridView never draws a listing under another folder', () => {
  it('a second click right after opening a folder does not open an old entry under the new path', async () => {
    root.render(<Harness initialPath="." />);
    await settle();
    expect(cellNames()).toEqual(['untracked', 'zfiles']);

    cells()[1].click(); // zfiles
    await commitOfClick();

    // The root listing is not drawn under zfiles (it would come with a ".." in front).
    expect(cellNames()).not.toContain('untracked');
    // The same spot again — the old 'untracked' cell when the old listing was drawn.
    cells()[1]?.click();
    await settle();

    expect(navigations).toEqual(['zfiles']);
    expect(cellNames()).toEqual(['..', 'a.txt']);
  });

  it('a click right after going up with ".." does not open the folder\'s entry at the root', async () => {
    root.render(<Harness initialPath="zfiles" />);
    await settle();
    expect(cellNames()).toEqual(['..', 'a.txt']);

    cells()[0].click(); // ..
    await commitOfClick();

    expect(cellNames()).not.toContain('a.txt');
    cells()[0]?.click();
    await settle();

    expect(opened).toEqual([]);
    expect(navigations).toEqual(['.']);
    expect(cellNames()).toEqual(['untracked', 'zfiles']);
  });
});
