// @vitest-environment jsdom
/**
 * RU-11.2 v2 #44 (verify23 new-A) regression test — BmadConfigPanel with the real store and the
 * real `@uiw/react-codemirror`: a Raw edit of a file that mixes line breaks must keep the line
 * breaks the edit did not touch. The editor hands its text back joined with "\n", and before the
 * fix only an all-CRLF file got its line breaks back — a mixed file went to disk all LF.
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
import { useBmadCoreConfigStore, withFileLineBreaks } from '../../../stores/bmadCoreConfigStore';
import { BmadConfigPanel } from '../BmadConfigPanel';

const mockRead = vi.mocked(readBmadConfig);
const mockWriteRaw = vi.mocked(writeRawBmadConfig);
type WriteRes = Awaited<ReturnType<typeof writeRawBmadConfig>>;

const pad = (n: number) => String(n).padStart(2, '0');
const line = (n: number) => `key${pad(n)}: v${pad(n)}`;
const crlfLines = (from: number, to: number) => {
  let s = '';
  for (let n = from; n <= to; n++) s += `${line(n)}\r\n`;
  return s;
};
// The batch repro's file: 24 CRLF lines with an LF line appended by a shell `echo >>`.
const MIXED = `${crlfLines(1, 24)}extra: lf\n`;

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

function edit(view: EditorView, from: number, to: number, insert: string) {
  act(() => {
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent: 'input' });
  });
}

async function saveAndGetSent(callIndex = 0): Promise<string> {
  fireEvent.click(screen.getByTestId('bmad-raw-save'));
  await waitFor(() => expect(mockWriteRaw).toHaveBeenCalledTimes(callIndex + 1));
  return mockWriteRaw.mock.calls[callIndex][1] as string;
}

describe('BmadConfigPanel — RU-11.2 v2 #44 (Raw save keeps a mixed file’s line breaks)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useBmadCoreConfigStore.getState().reset();
    mockWriteRaw.mockResolvedValue({ mtime: 'M2', version: 'V2' } as WriteRes);
  });

  it('deleting the LF line leaves the other 24 lines in CRLF (the batch repro)', async () => {
    const view = await openRawEditor(MIXED);
    const last = view.state.doc.line(25);
    edit(view, last.from, view.state.doc.length, '');
    expect(await saveAndGetSent()).toBe(crlfLines(1, 24));
  });

  it('editing one CRLF line changes only that line', async () => {
    const view = await openRawEditor(MIXED);
    edit(view, view.state.doc.line(5).to, view.state.doc.line(5).to, 'x');
    expect(await saveAndGetSent()).toBe(`${crlfLines(1, 4)}${line(5)}x\r\n${crlfLines(6, 24)}extra: lf\n`);
  });

  it('lines added in the middle take CRLF; untouched lines keep their own', async () => {
    const view = await openRawEditor(MIXED);
    const at = view.state.doc.line(13).from;
    edit(view, at, at, 'new1: a\nnew2: b\n');
    expect(await saveAndGetSent()).toBe(`${crlfLines(1, 12)}new1: a\r\nnew2: b\r\n${crlfLines(13, 24)}extra: lf\n`);
  });

  it('lines deleted in the middle leave the rest as they were', async () => {
    const view = await openRawEditor(MIXED);
    edit(view, view.state.doc.line(10).from, view.state.doc.line(13).from, '');
    expect(await saveAndGetSent()).toBe(`${crlfLines(1, 9)}${crlfLines(13, 24)}extra: lf\n`);
  });

  it('a line appended to a file without a final line break keeps the earlier breaks', async () => {
    const view = await openRawEditor('a: 1\r\nb: 2\nc: 3');
    edit(view, view.state.doc.length, view.state.doc.length, '\nd: 4');
    expect(await saveAndGetSent()).toBe('a: 1\r\nb: 2\nc: 3\nd: 4');
  });

  it('"overwrite" after a conflict resends the same text', async () => {
    const view = await openRawEditor(MIXED);
    mockWriteRaw
      .mockReset()
      .mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'M9', currentVersion: 'V9' }))
      .mockResolvedValueOnce({ mtime: 'M10', version: 'V10' } as WriteRes);
    const last = view.state.doc.line(25);
    edit(view, last.from, view.state.doc.length, '');
    const expected = crlfLines(1, 24);
    expect(await saveAndGetSent()).toBe(expected);
    await waitFor(() => expect(useBmadCoreConfigStore.getState().staleConflict).toBeDefined());
    await act(async () => {
      await useBmadCoreConfigStore.getState().resolveStale('overwrite');
    });
    expect(mockWriteRaw).toHaveBeenCalledTimes(2);
    expect(mockWriteRaw.mock.calls[1][1]).toBe(expected);
  });
});

describe('withFileLineBreaks — RU-11.2 v2 #44', () => {
  const asEditor = (s: string) => s.replace(/\r\n?/g, '\n');

  it('an unedited text comes back byte for byte, whatever the line breaks', () => {
    for (const original of [MIXED, 'a\r\n\rb\nc\r\r\nd', 'a\rb\rc\r', 'a\r\nb\r\n', 'a\nb\n']) {
      expect(withFileLineBreaks(asEditor(original), original)).toBe(original);
    }
  });

  it('an all-CR file keeps CR', () => {
    expect(withFileLineBreaks('a\nb2\nc\n', 'a\rb\rc\r')).toBe('a\rb2\rc\r');
  });

  it('all-CRLF and all-LF files behave as before (#43)', () => {
    expect(withFileLineBreaks('a2\nb\nnew\n', 'a\r\nb\r\n')).toBe('a2\r\nb\r\nnew\r\n');
    expect(withFileLineBreaks('a2\nb\n', 'a\nb\n')).toBe('a2\nb\n');
  });

  it('a dropped final line break stays dropped; the rest keep theirs', () => {
    expect(withFileLineBreaks('a\nb', 'a\r\nb\n')).toBe('a\r\nb');
  });

  it('nothing read yet: the text goes as given', () => {
    expect(withFileLineBreaks('a\nb\n', undefined)).toBe('a\nb\n');
  });
});
