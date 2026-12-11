// @vitest-environment jsdom
/**
 * RU-11.2 v2 verify8 new-A regression test — BmadConfigPanel with the real store and the real
 * `@uiw/react-codemirror`: on a CRLF file, typing an edit back to the file and typing on must
 * not have the editor replace its document with the file once typing pauses.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react';
import { EditorView } from '@codemirror/view';

vi.mock('../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));
vi.mock('../../../services/api/bmadCoreConfigApi', () => ({
  readBmadConfig: vi.fn(),
  patchBmadConfig: vi.fn(),
  writeRawBmadConfig: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { readBmadConfig, writeRawBmadConfig } from '../../../services/api/bmadCoreConfigApi';
import { useBmadCoreConfigStore } from '../../../stores/bmadCoreConfigStore';
import { BmadConfigPanel } from '../BmadConfigPanel';

const mockRead = vi.mocked(readBmadConfig);
const mockWriteRaw = vi.mocked(writeRawBmadConfig);

async function openRawEditor(content: string): Promise<EditorView> {
  mockRead.mockResolvedValue({
    content,
    mtime: 'M1',
    version: 'V1',
    knownKeys: { slashPrefix: 'BMad' },
    unknownKeys: {},
  } as unknown as Awaited<ReturnType<typeof readBmadConfig>>);
  render(<BmadConfigPanel projectSlug="slug" />);
  fireEvent.click(await screen.findByTestId('bmad-mode-raw'));
  await waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull());
  const view = EditorView.findFromDOM(document.querySelector('.cm-editor') as HTMLElement);
  if (!view) throw new Error('no editor view');
  return view;
}

// A keystroke: a user transaction, like typing, that the editor reports through onChange.
function type(view: EditorView, from: number, insert: string, to = from) {
  act(() => {
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      userEvent: insert ? 'input.type' : 'delete.backward',
    });
  });
}

// Lets the editor's typing latch (200 ticks of a 1ms interval) run out.
function pauseTyping() {
  act(() => {
    vi.advanceTimersByTime(400);
  });
}

describe('BmadConfigPanel — RU-11.2 v2 verify8 new-A (CRLF file in the Raw editor)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useBmadCoreConfigStore.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  for (const [label, eol] of [['CRLF', '\r\n'], ['LF', '\n']] as const) {
    it(`${label}: an edit typed back to the file and then typed on stays in the editor and the draft`, async () => {
      const file = `slashPrefix: BMad${eol}devStoryLocation: docs/stories${eol}`;
      const view = await openRawEditor(file);
      vi.useFakeTimers();
      const end = 'slashPrefix: BMad'.length;

      type(view, end, 'x');
      type(view, end, '', end + 1); // Backspace — the text is the file again
      expect(useBmadCoreConfigStore.getState().dirtyRawDraft).toBeUndefined();
      type(view, end, 'y');
      pauseTyping();

      const expected = 'slashPrefix: BMady\ndevStoryLocation: docs/stories\n';
      expect(view.state.doc.toString()).toBe(expected);
      expect(useBmadCoreConfigStore.getState().dirtyRawDraft).toBe(expected);
      expect(view.state.selection.main.head).toBe(end + 1);
    });

    it(`${label}: an edit only typed back to the file leaves the cursor where it was`, async () => {
      const file = `slashPrefix: BMad${eol}devStoryLocation: docs/stories${eol}`;
      const view = await openRawEditor(file);
      vi.useFakeTimers();
      const end = 'slashPrefix: BMad'.length;

      type(view, end, 'x');
      type(view, end, '', end + 1);
      pauseTyping();

      expect(view.state.doc.toString()).toBe('slashPrefix: BMad\ndevStoryLocation: docs/stories\n');
      expect(view.state.selection.main.head).toBe(end);
      expect(useBmadCoreConfigStore.getState().dirtyRawDraft).toBeUndefined();
    });
  }

  it('CRLF: Save with nothing edited sends the file as read, line breaks unchanged', async () => {
    const file = 'slashPrefix: BMad\r\ndevStoryLocation: docs/stories\r\n';
    await openRawEditor(file);
    mockWriteRaw.mockResolvedValue({ mtime: 'M2', version: 'V2' } as Awaited<ReturnType<typeof writeRawBmadConfig>>);
    fireEvent.click(screen.getByTestId('bmad-raw-save'));
    await waitFor(() => expect(mockWriteRaw).toHaveBeenCalledTimes(1));
    expect(mockWriteRaw.mock.calls[0][1]).toBe(file);
  });
});
