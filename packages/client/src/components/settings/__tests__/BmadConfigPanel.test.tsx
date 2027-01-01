// @vitest-environment jsdom
/**
 * Story 31.1 (Task D.6): BmadConfigPanel — Raw/Form toggle, unsaved-changes
 * confirm modal, raw parse-error inline warning, read-only unknown-keys
 * section, and the STALE_WRITE reload/overwrite modal.
 */

import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// --- Mock the store (selector reads + getState() actions) -------------------
const actions = {
  load: vi.fn(),
  enterRaw: vi.fn(),
  setMode: vi.fn(),
  patchKey: vi.fn(),
  writeRaw: vi.fn(),
  setDirtyRawDraft: vi.fn(),
  handleExternalChange: vi.fn(),
  resolveStale: vi.fn(),
  reset: vi.fn(),
  holdPending: vi.fn(() => false),
  releasePending: vi.fn(),
};
let storeData: Record<string, unknown> = {};
function fullState() {
  return { ...storeData, ...actions };
}

vi.mock('../../../stores/bmadCoreConfigStore', async (importActual) => {
  const actual = await importActual<typeof import('../../../stores/bmadCoreConfigStore')>();
  const useStore = ((selector: (s: unknown) => unknown) => selector(fullState())) as unknown as {
    (selector: (s: unknown) => unknown): unknown;
    getState: () => unknown;
  };
  useStore.getState = () => fullState();
  return { ...actual, useBmadCoreConfigStore: useStore };
});

// --- Mock heavy children so the panel test stays focused --------------------
vi.mock('../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));
vi.mock('../harness/bmad/BmadToggleWidget', () => ({ BmadToggleWidget: ({ keyDef }: { keyDef: { id: string } }) => <div data-testid={`w-${keyDef.id}`} /> }));
vi.mock('../harness/bmad/BmadStringWidget', () => ({ BmadStringWidget: ({ keyDef }: { keyDef: { id: string } }) => <div data-testid={`w-${keyDef.id}`} /> }));
vi.mock('../harness/bmad/BmadPathWidget', () => ({ BmadPathWidget: ({ keyDef }: { keyDef: { id: string } }) => <div data-testid={`w-${keyDef.id}`} /> }));
vi.mock('../harness/bmad/BmadGlobWidget', () => ({ BmadGlobWidget: ({ keyDef }: { keyDef: { id: string } }) => <div data-testid={`w-${keyDef.id}`} /> }));
vi.mock('../harness/bmad/BmadArrayWidget', () => ({ BmadArrayWidget: ({ keyDef }: { keyDef: { id: string } }) => <div data-testid={`w-${keyDef.id}`} /> }));
vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange, theme }: { value: string; onChange?: (v: string) => void; theme?: string }) => (
    <textarea data-testid="cm" data-theme={theme} value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));
vi.mock('@codemirror/lang-yaml', () => ({ yaml: () => [] }));
vi.mock('yaml', () => ({
  parse: (s: string) => {
    if (s.includes('BAD')) throw new Error('bad yaml');
    return {};
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: unknown) => (typeof opts === 'string' ? opts : key) }),
}));

import { BmadConfigPanel } from '../BmadConfigPanel';
import { useThemeStore, resetThemeStoreForTests } from '../../../stores/themeStore';

function baseState(over: Record<string, unknown> = {}) {
  storeData = {
    projectSlug: 'slug',
    isLoading: false,
    error: undefined,
    mode: 'form',
    rawContent: 'devStoryLocation: docs/stories\n',
    unknownKeys: {},
    isSaving: false,
    dirtyRawDraft: undefined,
    staleConflict: undefined,
    externalChangePending: false,
    knownKeys: {},
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  baseState();
});

describe('BmadConfigPanel', () => {
  it('renders the 5 collapsible groups with their widgets', () => {
    render(<BmadConfigPanel projectSlug="slug" />);
    for (const group of ['general', 'qa', 'prd', 'architecture', 'brownfieldEpic']) {
      expect(screen.getByTestId(`bmad-group-${group}`)).toBeInTheDocument();
    }
    // A representative widget from each widget family renders.
    expect(screen.getByTestId('w-markdownExploder')).toBeInTheDocument();
    expect(screen.getByTestId('w-prd.epicFilePattern')).toBeInTheDocument();
    expect(screen.getByTestId('w-devLoadAlwaysFiles')).toBeInTheDocument();
  });

  it('renders unknown keys read-only with a JS-type hint', () => {
    baseState({ unknownKeys: { customFooBar: 'hello', experimentalFlag: true } });
    render(<BmadConfigPanel projectSlug="slug" />);
    fireEvent.click(screen.getByTestId('bmad-unknown-keys-header'));
    expect(screen.getByTestId('bmad-unknown-key-customFooBar')).toHaveTextContent('string');
    expect(screen.getByTestId('bmad-unknown-key-experimentalFlag')).toHaveTextContent('boolean');
  });

  it('switches to Raw mode when not saving (the store reads the file first)', () => {
    render(<BmadConfigPanel projectSlug="slug" />);
    fireEvent.click(screen.getByTestId('bmad-mode-raw'));
    expect(actions.enterRaw).toHaveBeenCalledWith();
  });

  it('shows the unsaved-changes confirm modal when toggling to Raw with an unsent edit', () => {
    baseState({ isSaving: true });
    actions.holdPending.mockReturnValueOnce(true);
    render(<BmadConfigPanel projectSlug="slug" />);
    fireEvent.click(screen.getByTestId('bmad-mode-raw'));
    expect(screen.getByTestId('bmad-unsaved-confirm')).toBeInTheDocument();
    // Did NOT switch yet — waits for confirmation.
    expect(actions.enterRaw).not.toHaveBeenCalled();
  });

  it('RU-11.2 v2 #17: "discard & switch" drops the waiting form edit', () => {
    baseState({ isSaving: true });
    actions.holdPending.mockReturnValueOnce(true);
    render(<BmadConfigPanel projectSlug="slug" />);
    fireEvent.click(screen.getByTestId('bmad-mode-raw'));
    fireEvent.click(screen.getByText('harness.bmad.raw.discardAndSwitch'));
    expect(actions.enterRaw).toHaveBeenCalledWith({ discardPending: true });
  });

  it('RU-11.2 v2 #29: the modal holds the unsent edit, and "cancel" saves it', () => {
    baseState({ isSaving: true });
    actions.holdPending.mockReturnValueOnce(true);
    render(<BmadConfigPanel projectSlug="slug" />);
    fireEvent.click(screen.getByTestId('bmad-mode-raw'));
    expect(actions.holdPending).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('bmad-unsaved-cancel'));
    expect(actions.releasePending).toHaveBeenCalledTimes(1);
    expect(actions.enterRaw).not.toHaveBeenCalled();
    expect(screen.queryByTestId('bmad-unsaved-confirm')).toBeNull();
  });

  it('RU-11.3 v2 #25: Escape cancels the unsaved-changes confirm like its Cancel; the stale modal ignores it', () => {
    baseState({ isSaving: true });
    actions.holdPending.mockReturnValueOnce(true);
    const { unmount } = render(<BmadConfigPanel projectSlug="slug" />);
    fireEvent.click(screen.getByTestId('bmad-mode-raw'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(actions.releasePending).toHaveBeenCalledTimes(1);
    expect(actions.enterRaw).not.toHaveBeenCalled();
    expect(screen.queryByTestId('bmad-unsaved-confirm')).toBeNull();
    unmount();

    // Reload / overwrite must be chosen — Escape neither picks one nor hides the modal.
    baseState({ staleConflict: { currentMtime: 'M9', pendingOps: [] } });
    render(<BmadConfigPanel projectSlug="slug" />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(actions.resolveStale).not.toHaveBeenCalled();
    expect(screen.getByTestId('bmad-stale-modal')).toBeInTheDocument();
  });

  it('RU-11.2 v2 #29: a save already on the wire is not asked about — Raw opens after it', () => {
    baseState({ isSaving: true }); // the write is in flight, nothing waits
    render(<BmadConfigPanel projectSlug="slug" />);
    fireEvent.click(screen.getByTestId('bmad-mode-raw'));
    expect(screen.queryByTestId('bmad-unsaved-confirm')).toBeNull();
    expect(actions.enterRaw).toHaveBeenCalledWith();
  });

  it('RU-11.2 v2 #16: pressing the selected Raw button keeps the unsaved Raw draft', () => {
    baseState({ mode: 'raw', dirtyRawDraft: 'my unsaved yaml' });
    render(<BmadConfigPanel projectSlug="slug" />);
    fireEvent.click(screen.getByTestId('bmad-mode-raw'));
    expect(actions.enterRaw).not.toHaveBeenCalled();
    expect(actions.setDirtyRawDraft).not.toHaveBeenCalled();
    expect(screen.queryByTestId('bmad-unsaved-confirm')).toBeNull();
  });

  it('RU-11.2 v2 #3: a reload in Raw mode replaces the editor text, and Save sends the reloaded text', async () => {
    baseState({ mode: 'raw', rawContent: 'old: 1', dirtyRawDraft: 'old: 1 + mine: 2' });
    const { rerender } = render(<BmadConfigPanel projectSlug="slug" />);
    expect(((await screen.findByTestId('cm')) as HTMLTextAreaElement).value).toBe('old: 1 + mine: 2');
    // The reload read the outside change and dropped the draft.
    baseState({ mode: 'raw', rawContent: 'outside: 3', dirtyRawDraft: undefined });
    rerender(<BmadConfigPanel projectSlug="slug" />);
    expect((screen.getByTestId('cm') as HTMLTextAreaElement).value).toBe('outside: 3');
    fireEvent.click(screen.getByTestId('bmad-raw-save'));
    expect(actions.writeRaw).toHaveBeenCalledWith('outside: 3');
  });

  it('RU-11.2 v2 #4: a save failure after the first load is shown', () => {
    baseState({ error: { code: 'HARNESS_PARSE_ERROR', message: 'broken yaml on disk' } });
    render(<BmadConfigPanel projectSlug="slug" />);
    expect(screen.getByTestId('bmad-config-error')).toHaveTextContent('broken yaml on disk');
    // The form stays usable.
    expect(screen.getByTestId('bmad-group-general')).toBeInTheDocument();
  });

  it('shows an inline parse-error and keeps Raw mode on invalid YAML', async () => {
    baseState({ mode: 'raw' });
    render(<BmadConfigPanel projectSlug="slug" />);
    const cm = await screen.findByTestId('cm');
    fireEvent.change(cm, { target: { value: 'BAD: : :' } });
    await waitFor(() => expect(screen.getByTestId('bmad-raw-parse-error')).toBeInTheDocument());
    // Save is disabled while the parse is broken.
    expect(screen.getByTestId('bmad-raw-save')).toBeDisabled();
  });

  it('RU-11.2 v2 #38: a Raw draft with a YAML error disables the Form button and says why; a fixed draft enables it', async () => {
    baseState({ mode: 'raw', dirtyRawDraft: 'devStoryLocation: docs/y\n' });
    render(<BmadConfigPanel projectSlug="slug" />);
    const formButton = screen.getByTestId('bmad-mode-form') as HTMLButtonElement;
    expect(formButton.disabled).toBe(false);
    fireEvent.change(await screen.findByTestId('cm'), { target: { value: 'BAD: : :' } });
    await waitFor(() => expect(formButton.disabled).toBe(true));
    expect(formButton.title).toBe('harness.bmad.raw.parseError');
    fireEvent.click(formButton);
    expect(actions.setMode).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('cm'), { target: { value: 'devStoryLocation: docs/x\n' } });
    await waitFor(() => expect(formButton.disabled).toBe(false));
    expect(formButton.title).toBe('');
    fireEvent.click(formButton);
    expect(screen.getByTestId('bmad-unsaved-confirm')).toBeInTheDocument();
  });

  it('RU-11.2 v2 #38: a file that fails to parse on disk keeps the Form button disabled with its reason', () => {
    baseState({ mode: 'raw', parseError: { message: 'bad', line: 1 } });
    render(<BmadConfigPanel projectSlug="slug" />);
    const formButton = screen.getByTestId('bmad-mode-form') as HTMLButtonElement;
    expect(formButton.disabled).toBe(true);
    expect(formButton.title).toBe('harness.bmad.raw.diskParseError');
  });

  it('resolves a STALE_WRITE conflict via reload or overwrite', () => {
    baseState({ staleConflict: { currentMtime: 'M9', pendingOps: [] } });
    render(<BmadConfigPanel projectSlug="slug" />);
    fireEvent.click(screen.getByTestId('bmad-stale-reload'));
    expect(actions.resolveStale).toHaveBeenCalledWith('reload');
    fireEvent.click(screen.getByTestId('bmad-stale-overwrite'));
    expect(actions.resolveStale).toHaveBeenCalledWith('overwrite');
  });

  it('RU-11.2 v2 verify10 New-B: the Raw editor follows the app theme instead of a fixed dark theme', async () => {
    useThemeStore.setState({ initialized: true, theme: 'light' });
    try {
      baseState({ mode: 'raw' });
      render(<BmadConfigPanel projectSlug="slug" />);
      expect((await screen.findByTestId('cm')).getAttribute('data-theme')).toBe('light');
      act(() => useThemeStore.setState({ theme: 'dark' }));
      expect(screen.getByTestId('cm').getAttribute('data-theme')).toBe('dark');
    } finally {
      resetThemeStoreForTests();
    }
  });
});
