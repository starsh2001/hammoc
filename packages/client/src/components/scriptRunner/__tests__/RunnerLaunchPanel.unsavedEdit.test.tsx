/**
 * RU-13.6 v2 #5 — an edit to a saved runner script lives only in the panel until saved, so it
 * must count as an unsaved edit: a new service worker then defers its reload instead of
 * dropping the edit (utils/serviceWorkerUpdate).
 */

import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { RunnerScriptEntry } from '@hammoc/shared';

vi.mock('../HammocScriptEditor', () => ({
  HammocScriptEditor: ({ value, onChange, readOnly }: { value: string; onChange?: (v: string) => void; readOnly?: boolean }) => (
    <textarea data-testid={readOnly ? 'source-view' : 'source-edit'} value={value} readOnly={readOnly} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));
vi.mock('../../../hooks/useRunnerLaunch', () => ({
  useRunnerLaunch: () => ({ launch: vi.fn(), dialog: null }),
}));
vi.mock('../../../services/api/scriptRunner', () => ({
  scriptRunnerApi: {
    readScript: vi.fn(async () => ({ source: 'hm.log("a")', mtime: 'm1', version: 'v1' })),
  },
}));

import { RunnerLaunchPanel } from '../RunnerLaunchPanel';
import { hasUnsavedEdits } from '../../../utils/unsavedEdits';

const script = { name: 'a.hm.js', size: 11, mtime: 'm1', version: 'v1', params: {} } as RunnerScriptEntry;

describe('RunnerLaunchPanel saved-script edit (RU-13.6 v2 #5)', () => {
  it('reports an unsaved edit while the draft differs from the saved source', async () => {
    const { unmount } = render(
      <MemoryRouter>
        <RunnerLaunchPanel
          projectSlug="p"
          storyCatalogEnabled={false}
          scripts={[script]}
          scriptsError={null}
          instances={[]}
          executionBlocked={false}
          onDryRun={vi.fn()}
          onScriptsChanged={vi.fn()}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId('runner-script-item'));
    fireEvent.click(await screen.findByRole('button', { expanded: false }));
    fireEvent.click(await screen.findByTestId('runner-script-edit'));
    const editor = await screen.findByTestId('source-edit');
    expect(hasUnsavedEdits()).toBe(false);

    fireEvent.change(editor, { target: { value: 'hm.log("b")' } });
    await waitFor(() => expect(hasUnsavedEdits()).toBe(true));

    unmount();
    expect(hasUnsavedEdits()).toBe(false);
  });
});
