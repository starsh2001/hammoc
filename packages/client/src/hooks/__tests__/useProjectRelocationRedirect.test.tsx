/**
 * Story BS-35 (AC15): a screen on the moved project's old address follows it to the
 * same sub-path under the new slug, with a toast; other screens stay where they are.
 */
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() } }));

import { toast } from 'sonner';
import { legacyAddress, relocatedAddress, useProjectRelocationRedirect } from '../useProjectRelocationRedirect';
import { useProjectStore } from '../../stores/projectStore';
import { useFileStore } from '../../stores/fileStore';

function Probe() {
  useProjectRelocationRedirect();
  const loc = useLocation();
  return <div data-testid="where">{`${loc.pathname}${loc.search}`}</div>;
}

function renderAt(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="*" element={<Probe />} />
      </Routes>
    </MemoryRouter>,
  );
}

const event = (id: string) => ({
  relocationId: id, kind: 'apply' as const, fromSlug: 'D--old', toSlug: 'D--new', fromPath: 'D:\\old', toPath: 'D:\\new', journalId: 'j', backupBytes: 0, warnings: [],
});

beforeEach(() => {
  vi.clearAllMocks();
  useProjectStore.setState({ relocatedLog: [], projects: [], hasListed: false } as never);
  useFileStore.setState({ openFile: null, pendingNavigation: null });
});

describe('relocatedAddress', () => {
  it('rewrites the slug segment only, keeping the sub-path', () => {
    expect(relocatedAddress('/project/D--old/session/abc', 'D--old', 'D--new', true)).toBe('/project/D--new/session/abc');
    expect(relocatedAddress('/project/D--old', 'D--old', 'D--new', true)).toBe('/project/D--new');
    expect(relocatedAddress('/project/d--old/files', 'D--old', 'D--new', true)).toBe('/project/D--new/files');
    expect(relocatedAddress('/project/D--older/files', 'D--old', 'D--new', true)).toBeNull();
    expect(relocatedAddress('/settings', 'D--old', 'D--new', true)).toBeNull();
  });

  it('compares slug case exactly unless the server folds it (Windows)', () => {
    expect(relocatedAddress('/project/-home-u-App/files', '-home-u-app', '-home-u-new', false)).toBeNull();
    expect(relocatedAddress('/project/-home-u-app/files', '-home-u-app', '-home-u-new', false)).toBe('/project/-home-u-new/files');
  });
});

describe('useProjectRelocationRedirect', () => {
  it('moves a screen on the old address to the new one and says why', () => {
    renderAt('/project/D--old/session/abc?x=1');
    act(() => useProjectStore.setState({ relocatedLog: [event('r1')] } as never));
    expect(screen.getByTestId('where')).toHaveTextContent('/project/D--new/session/abc?x=1');
    expect(toast.info).toHaveBeenCalledTimes(1);
  });

  it('does not follow a case-different slug on a POSIX server', () => {
    renderAt('/project/-home-u-App/files');
    act(() =>
      useProjectStore.setState({
        relocatedLog: [{ ...event('r3'), fromSlug: '-home-u-app', toSlug: '-home-u-new', fromPath: '/home/u/app', toPath: '/home/u/new' }],
      } as never),
    );
    expect(screen.getByTestId('where')).toHaveTextContent('/project/-home-u-App/files');
    expect(toast.info).not.toHaveBeenCalled();
  });

  // SR-C v2 #7: a project registered inside the moved folder moved along — its screen follows it.
  it('moves a screen on a project that moved along inside the parent', () => {
    renderAt('/project/D--old-child/files');
    act(() =>
      useProjectStore.setState({
        relocatedLog: [{ ...event('r4'), nested: [{ fromSlug: 'D--old-child', toSlug: 'D--new-child', fromPath: 'D:\\old\\child', toPath: 'D:\\new\\child' }] }],
      } as never),
    );
    expect(screen.getByTestId('where')).toHaveTextContent('/project/D--new-child/files');
    expect(toast.info).toHaveBeenCalledTimes(1);
  });

  // SR-C v2 #5: the app-level editor keeps its open file (and unsaved edits) on the new slug.
  it('keeps the open file of a moved project — parent or nested — on its new slug', () => {
    renderAt('/settings');
    useFileStore.setState({ openFile: { projectSlug: 'D--old-child', path: 'src/a.ts' }, content: 'unsaved', isDirty: true });
    act(() =>
      useProjectStore.setState({
        relocatedLog: [{ ...event('r5'), nested: [{ fromSlug: 'D--old-child', toSlug: 'D--new-child', fromPath: 'D:\\old\\child', toPath: 'D:\\new\\child' }] }],
      } as never),
    );
    expect(useFileStore.getState().openFile).toEqual({ projectSlug: 'D--new-child', path: 'src/a.ts' });
    expect(useFileStore.getState()).toMatchObject({ content: 'unsaved', isDirty: true });
  });

  // SR-D v2 #15: a reconnect catch-up delivers several moves at once — a chain ends at its last stop.
  it('follows a chain of moves delivered together to the last address', () => {
    renderAt('/project/D--old/files');
    act(() =>
      useProjectStore.setState({
        relocatedLog: [
          event('r6'),
          { ...event('r7'), fromSlug: 'D--new', toSlug: 'D--newer', fromPath: 'D:\\new', toPath: 'D:\\newer' },
        ],
      } as never),
    );
    expect(screen.getByTestId('where')).toHaveTextContent('/project/D--newer/files');
    expect(toast.info).toHaveBeenCalledTimes(1);
  });

  it('leaves other screens alone', () => {
    renderAt('/project/D--other/files');
    act(() => useProjectStore.setState({ relocatedLog: [event('r2')] } as never));
    expect(screen.getByTestId('where')).toHaveTextContent('/project/D--other/files');
    expect(toast.info).not.toHaveBeenCalled();
  });
});

// RU-09.1.1 v2 #90: a 1.9.0 bookmark (or a tab reloaded after the upgrade) under the name a POSIX
// project's records had then — no leading `-` — goes to the same screen under the current name.
describe('an address under a project\'s old name (#90)', () => {
  const project = (projectSlug: string, originalPath: string, legacySlugs?: string[]) =>
    ({ projectSlug, originalPath, sessionCount: 0, lastModified: '2026-12-09T00:00:00Z', isBmadProject: false, methodology: 'none', ...(legacySlugs ? { legacySlugs } : {}) }) as never;
  const upg = project('-root-projects-upg-main', '/root/projects/upg-main', ['root-projects-upg-main']);

  it('legacyAddress: the one project with that old name, the same sub-path', () => {
    expect(legacyAddress('/project/root-projects-upg-main/session/abc', [upg])).toBe('/project/-root-projects-upg-main/session/abc');
    expect(legacyAddress('/project/root-projects-upg-main', [upg])).toBe('/project/-root-projects-upg-main');
  });

  it('legacyAddress: a current name wins, two owners resolve nothing, other addresses stay', () => {
    const other = project('root-projects-upg-main', '/root/projects/upg/main');
    expect(legacyAddress('/project/root-projects-upg-main/files', [upg, other])).toBeNull();
    const twin = project('-root-projects-upg-x', '/root/projects/upg-x', ['root-projects-upg-main']);
    expect(legacyAddress('/project/root-projects-upg-main/files', [upg, twin])).toBeNull();
    expect(legacyAddress('/project/-root-projects-upg-main/files', [upg])).toBeNull();
    expect(legacyAddress('/settings', [upg])).toBeNull();
  });

  it('moves the screen once the list is read, without a toast', () => {
    useProjectStore.setState({ projects: [], hasListed: false } as never);
    renderAt('/project/root-projects-upg-main/session/abc?x=1');
    expect(screen.getByTestId('where')).toHaveTextContent('/project/root-projects-upg-main/session/abc?x=1');
    act(() => useProjectStore.setState({ projects: [upg], hasListed: true } as never));
    expect(screen.getByTestId('where')).toHaveTextContent('/project/-root-projects-upg-main/session/abc?x=1');
    expect(toast.info).not.toHaveBeenCalled();
  });
});
