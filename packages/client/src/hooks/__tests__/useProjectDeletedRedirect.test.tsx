/**
 * RU-09.1.1 v2 #29: a screen under a project deleted elsewhere goes back to the project list
 * with a toast; other screens, and a project created elsewhere, leave the address alone.
 */
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { info: vi.fn() } }));
const listeners = vi.hoisted(() => new Map<string, Set<(data: unknown) => void>>());
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, cb: (data: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
    },
    off: (event: string, cb: (data: unknown) => void) => listeners.get(event)?.delete(cb),
  }),
}));

import { toast } from 'sonner';
import i18n from '../../i18n';
import { projectSlugOfAddress, useProjectDeletedRedirect } from '../useProjectDeletedRedirect';

function Probe() {
  useProjectDeletedRedirect();
  const loc = useLocation();
  return <div data-testid="where">{loc.pathname}</div>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="*" element={<Probe />} />
      </Routes>
    </MemoryRouter>,
  );
}

const announce = (projectSlug: string, change: 'created' | 'deleted') =>
  act(() => listeners.get('project:list-change')?.forEach((cb) => cb({ projectSlug, change })));

beforeEach(() => {
  vi.clearAllMocks();
  listeners.clear();
});

describe('projectSlugOfAddress', () => {
  it('reads the slug segment of a project address only', () => {
    expect(projectSlugOfAddress('/project/D--p/session/abc')).toBe('D--p');
    expect(projectSlugOfAddress('/project/D--p')).toBe('D--p');
    expect(projectSlugOfAddress('/project/-home-me-a%20b/files')).toBe('-home-me-a b');
    expect(projectSlugOfAddress('/settings')).toBeNull();
    expect(projectSlugOfAddress('/project/')).toBeNull();
  });
});

describe('useProjectDeletedRedirect', () => {
  it('a screen under the deleted project goes to the list with a toast', () => {
    renderAt('/project/D--gone/session/s1');
    announce('D--gone', 'deleted');
    expect(screen.getByTestId('where').textContent).toBe('/');
    // The real catalog answers (the test locale is Korean) — the key exists.
    expect(toast.info).toHaveBeenCalledWith(i18n.t('common:project.deletedElsewhere'));
    expect(toast.info).not.toHaveBeenCalledWith('project.deletedElsewhere');
  });

  it('another project, a created project, or a screen outside projects stays put', () => {
    renderAt('/project/D--kept/files');
    announce('D--gone', 'deleted');
    announce('D--kept', 'created');
    expect(screen.getByTestId('where').textContent).toBe('/project/D--kept/files');
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('unmounting removes the listener', () => {
    const { unmount } = renderAt('/project/D--gone');
    unmount();
    expect(listeners.get('project:list-change')?.size ?? 0).toBe(0);
  });
});
