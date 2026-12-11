/**
 * RU-09.2.1 v2 #33 (verify26 신규-A): the relocation dialog's Escape must not depend on
 * where focus is. Pressing preview / move / undo or deleting the backup drops focus to
 * the body, where the dialog box's own key handler never heard the key. The dialog now
 * sits on the shared Escape stack: a body Escape closes it, while a directory browser
 * opened over it or the delete-backup confirmation still takes the Escape first.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectInfo, RelocationPlanView, RelocationRecord } from '@hammoc/shared';
import { ProjectRelocationDialog } from '../ProjectRelocationDialog';
import { useProjectStore } from '../../stores/projectStore';

// The real browser registers on the Escape stack when it opens — the stand-in does too,
// so the stacking order between the two dialogs is the real one.
vi.mock('../files/DirectoryBrowserDialog', async () => {
  const { useOverlayEscape } = await import('../../hooks/useOverlayEscape');
  return {
    DirectoryBrowserDialog: ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) => {
      useOverlayEscape(isOpen, onClose);
      return isOpen ? <div data-testid="browser-stub">browser</div> : null;
    },
  };
});

const project: ProjectInfo = {
  originalPath: '/work/my-app',
  projectSlug: '-work-my-app',
  sessionCount: 1,
  lastModified: '2026-10-10T00:00:00Z',
  methodology: 'none',
  isBmadProject: false,
};

const plan: RelocationPlanView = {
  fromPath: '/work/my-app',
  toPath: '/work/renamed',
  fromSlug: '-work-my-app',
  toSlug: '-work-renamed',
  merge: false,
  caseOnly: false,
  providers: [{ provider: 'claude', files: 3, replacements: 12 }],
  notes: [],
  blockers: [],
  backupBytes: 2048,
  canApply: true,
  needsConfirmation: false,
  residentEngines: 0,
  residentEnginesEndBackgroundWork: false,
};

const recent: RelocationRecord = {
  journalId: 'j-old',
  fromPath: '/old/my-app',
  toPath: '/work/my-app',
  status: 'done',
  interrupted: false,
  undoable: true,
  startedAt: '2026-10-09T00:00:00Z',
  finishedAt: '2026-10-09T00:00:01Z',
  backupBytes: 4096,
  backupForgotten: false,
};

let fakes: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  fakes = {
    planRelocation: vi.fn(async () => ({ plan })),
    applyRelocation: vi.fn(async () => ({ started: true, relocationId: 'r1' })),
    undoRelocation: vi.fn(async () => ({ started: true, relocationId: 'r2' })),
    forgetRelocationBackup: vi.fn(async () => ({ ok: true, freedBytes: 4096 })),
    fetchLastRelocation: vi.fn(async () => null),
    setWatchedRelocation: vi.fn(),
  };
  useProjectStore.setState({ ...fakes, relocationRuns: {} } as never);
});

afterEach(() => {
  useProjectStore.setState({ relocationRuns: {} } as never);
});

/** What the browser does when the focused button turns disabled or leaves the document. */
function dropFocusToBody() {
  (document.activeElement as HTMLElement | null)?.blur();
  expect(document.activeElement).toBe(document.body);
}

function pressEscapeOnBody() {
  fireEvent.keyDown(document.body, { key: 'Escape' });
}

async function preview() {
  fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'renamed' } });
  fireEvent.click(screen.getByTestId('relocation-preview'));
  await waitFor(() => expect(screen.getByTestId('relocation-apply')).toBeEnabled());
}

describe('RU-09.2.1 v2 #33: the relocation dialog closes on Escape wherever focus is', () => {
  it('after a preview left focus on the body, Escape closes the dialog', async () => {
    const onClose = vi.fn();
    render(<ProjectRelocationDialog project={project} onClose={onClose} />);
    await preview();
    dropFocusToBody();

    pressEscapeOnBody();

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('on the progress screen of a running move, Escape closes and releases the watched run', async () => {
    const onClose = vi.fn();
    render(<ProjectRelocationDialog project={project} onClose={onClose} />);
    await preview();
    fireEvent.click(screen.getByTestId('relocation-apply'));
    await waitFor(() => expect(fakes.setWatchedRelocation).toHaveBeenCalledWith('r1'));
    act(() => {
      useProjectStore.setState({
        relocationRuns: { r1: { relocationId: 'r1', kind: 'apply', projectSlug: project.projectSlug, initiatedHere: true, status: 'running' } },
      } as never);
    });
    expect(screen.getByTestId('relocation-progress')).toBeInTheDocument();
    dropFocusToBody();

    pressEscapeOnBody();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(fakes.setWatchedRelocation).toHaveBeenLastCalledWith(null);
  });

  it('with the directory browser open over it, Escape closes only the browser', async () => {
    const onClose = vi.fn();
    render(<ProjectRelocationDialog project={project} onClose={onClose} />);
    fireEvent.click(screen.getByLabelText('폴더 찾아보기'));
    expect(screen.getByTestId('browser-stub')).toBeInTheDocument();
    dropFocusToBody();

    pressEscapeOnBody();

    expect(screen.queryByTestId('browser-stub')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // The browser gone, the next Escape is the dialog's.
    pressEscapeOnBody();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('with the delete-backup confirmation open, Escape closes only the confirmation', async () => {
    fakes.fetchLastRelocation.mockResolvedValueOnce(recent);
    const onClose = vi.fn();
    render(<ProjectRelocationDialog project={project} onClose={onClose} />);
    await waitFor(() => expect(screen.getByTestId('relocation-recent')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /백업 지우기 \(4\.0 KB\)/ }));
    expect(screen.getAllByRole('button', { name: '백업 지우기' }).length).toBeGreaterThan(0);

    pressEscapeOnBody();

    expect(screen.queryAllByRole('button', { name: '백업 지우기' })).toHaveLength(0);
    expect(fakes.forgetRelocationBackup).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
