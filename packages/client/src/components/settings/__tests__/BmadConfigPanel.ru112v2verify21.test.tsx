// @vitest-environment jsdom
/**
 * RU-11.2 v2 #43 (verify21 new-A) regression test — BmadConfigPanel with the real store and the
 * real `@uiw/react-codemirror`: a line edited in the Raw editor and saved must keep the file's
 * line breaks. The editor hands its text back joined with "\n", so before the fix a CRLF file
 * saved after any edit went to disk with every line break turned into LF.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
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

import { ApiError } from '../../../services/api/client';
import { readBmadConfig, writeRawBmadConfig } from '../../../services/api/bmadCoreConfigApi';
import { useBmadCoreConfigStore } from '../../../stores/bmadCoreConfigStore';
import { BmadConfigPanel } from '../BmadConfigPanel';

const mockRead = vi.mocked(readBmadConfig);
const mockWriteRaw = vi.mocked(writeRawBmadConfig);
type WriteRes = Awaited<ReturnType<typeof writeRawBmadConfig>>;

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

// `slashPrefix: BMad` → `slashPrefix: BMad2`, typed as the user would.
function editFirstLine(view: EditorView) {
  const end = 'slashPrefix: BMad'.length;
  act(() => {
    view.dispatch({ changes: { from: end, insert: '2' }, selection: { anchor: end + 1 }, userEvent: 'input.type' });
  });
}

async function saveAndGetSent(callIndex = 0): Promise<string> {
  fireEvent.click(screen.getByTestId('bmad-raw-save'));
  await waitFor(() => expect(mockWriteRaw).toHaveBeenCalledTimes(callIndex + 1));
  return mockWriteRaw.mock.calls[callIndex][1] as string;
}

describe('BmadConfigPanel — RU-11.2 v2 #43 (Raw save keeps the file line breaks)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useBmadCoreConfigStore.getState().reset();
  });

  it('CRLF: an edited line saves with every line, the edited one too, still ending in CRLF', async () => {
    const view = await openRawEditor('slashPrefix: BMad\r\ndevStoryLocation: docs/stories\r\nqa:\r\n  qaLocation: docs/qa\r\n');
    mockWriteRaw.mockResolvedValue({ mtime: 'M2', version: 'V2' } as WriteRes);
    editFirstLine(view);
    expect(await saveAndGetSent()).toBe('slashPrefix: BMad2\r\ndevStoryLocation: docs/stories\r\nqa:\r\n  qaLocation: docs/qa\r\n');
  });

  it('LF: an edited line saves in LF as before', async () => {
    const view = await openRawEditor('slashPrefix: BMad\ndevStoryLocation: docs/stories\n');
    mockWriteRaw.mockResolvedValue({ mtime: 'M2', version: 'V2' } as WriteRes);
    editFirstLine(view);
    expect(await saveAndGetSent()).toBe('slashPrefix: BMad2\ndevStoryLocation: docs/stories\n');
  });

  it('mixed line breaks: each line keeps its own line break (RU-11.2 v2 #44)', async () => {
    const view = await openRawEditor('slashPrefix: BMad\r\ndevStoryLocation: docs/stories\n');
    mockWriteRaw.mockResolvedValue({ mtime: 'M2', version: 'V2' } as WriteRes);
    editFirstLine(view);
    expect(await saveAndGetSent()).toBe('slashPrefix: BMad2\r\ndevStoryLocation: docs/stories\n');
  });

  it('CRLF: "overwrite" after a conflict resends the edit in CRLF too', async () => {
    const view = await openRawEditor('slashPrefix: BMad\r\ndevStoryLocation: docs/stories\r\n');
    mockWriteRaw
      .mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'M9', currentVersion: 'V9' }))
      .mockResolvedValueOnce({ mtime: 'M10', version: 'V10' } as WriteRes);
    editFirstLine(view);
    const expected = 'slashPrefix: BMad2\r\ndevStoryLocation: docs/stories\r\n';
    expect(await saveAndGetSent()).toBe(expected);
    await waitFor(() => expect(useBmadCoreConfigStore.getState().staleConflict).toBeDefined());
    await act(async () => {
      await useBmadCoreConfigStore.getState().resolveStale('overwrite');
    });
    expect(mockWriteRaw).toHaveBeenCalledTimes(2);
    expect(mockWriteRaw.mock.calls[1][1]).toBe(expected);
    expect(mockWriteRaw.mock.calls[1][2]).toEqual({ mtime: 'M9', version: 'V9' });
  });
});
