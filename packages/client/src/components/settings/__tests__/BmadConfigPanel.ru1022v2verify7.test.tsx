// @vitest-environment jsdom
/**
 * RU-10.2.2 v2 verify7 regression #26 — BmadConfigPanel with the real store: a core-config.yaml
 * the server reads back with `parseError` (malformed, or not a key: value mapping) opens in Raw
 * with the reason shown and Form refused until a read finds the file fixed — instead of an empty
 * form over a broken file. A form save refused because the file broke under it lands in Raw too.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ApiError } from '../../../services/api/client';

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

import { readBmadConfig, patchBmadConfig, writeRawBmadConfig } from '../../../services/api/bmadCoreConfigApi';
import { useBmadCoreConfigStore } from '../../../stores/bmadCoreConfigStore';
import { BmadConfigPanel } from '../BmadConfigPanel';

type ReadRes = Awaited<ReturnType<typeof readBmadConfig>>;
const mockRead = vi.mocked(readBmadConfig);
const mockPatch = vi.mocked(patchBmadConfig);
const mockWriteRaw = vi.mocked(writeRawBmadConfig);

const BROKEN = 'slashPrefix: BMad\nbad: [unclosed\n';
const brokenRead = {
  content: BROKEN,
  mtime: 'M1',
  version: 'V1',
  knownKeys: {},
  unknownKeys: {},
  parseError: { message: 'failed to parse core-config.yaml: Flow sequence … at line 3, column 1', line: 3 },
} as unknown as ReadRes;
const fixedRead = {
  content: 'slashPrefix: BMad\n',
  mtime: 'M2',
  version: 'V2',
  knownKeys: { slashPrefix: 'BMad' },
  unknownKeys: {},
} as unknown as ReadRes;

describe('BmadConfigPanel — RU-10.2.2 v2 verify7 #26 (a file that is not a config)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useBmadCoreConfigStore.getState().reset();
  });

  it('opens in Raw with the reason, and Form is refused until a read finds the file fixed', async () => {
    mockRead.mockResolvedValueOnce(brokenRead);
    render(<BmadConfigPanel projectSlug="slug" />);

    expect(await screen.findByTestId('bmad-raw-editor')).toBeTruthy();
    const notice = screen.getByTestId('bmad-config-parse-error');
    expect(notice.textContent).toContain('harness.bmad.raw.diskParseError');
    expect(notice.textContent).toContain('at line 3');
    const formButton = screen.getByTestId('bmad-mode-form') as HTMLButtonElement;
    expect(formButton.disabled).toBe(true);
    expect(screen.queryByTestId('bmad-group-general')).toBeNull();

    // The store refuses it too (any caller, not just the button).
    useBmadCoreConfigStore.getState().setMode('form');
    expect(useBmadCoreConfigStore.getState().mode).toBe('raw');

    // The file is fixed and read again (e.g. the external-change banner's reload).
    mockRead.mockResolvedValueOnce(fixedRead);
    await useBmadCoreConfigStore.getState().load('slug');
    await waitFor(() => expect(screen.queryByTestId('bmad-config-parse-error')).toBeNull());
    expect((screen.getByTestId('bmad-mode-form') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId('bmad-mode-form'));
    expect(await screen.findByTestId('bmad-group-general')).toBeTruthy();
  });

  it('a Raw save of the repaired text re-reads the file and lets Form back in', async () => {
    mockRead.mockResolvedValueOnce(brokenRead);
    render(<BmadConfigPanel projectSlug="slug" />);
    await screen.findByTestId('bmad-config-parse-error');

    mockWriteRaw.mockResolvedValueOnce({ mtime: 'M2', version: 'V2' } as never);
    mockRead.mockResolvedValueOnce(fixedRead);
    await useBmadCoreConfigStore.getState().writeRaw('slashPrefix: BMad\n');
    await waitFor(() => expect(screen.queryByTestId('bmad-config-parse-error')).toBeNull());
    expect(useBmadCoreConfigStore.getState().parseError).toBeUndefined();
    expect((screen.getByTestId('bmad-mode-form') as HTMLButtonElement).disabled).toBe(false);
  });

  it('a form save refused because the file broke under the form lands in Raw with the reason', async () => {
    mockRead.mockResolvedValueOnce(fixedRead);
    render(<BmadConfigPanel projectSlug="slug" />);
    expect(await screen.findByTestId('bmad-group-general')).toBeTruthy();

    mockPatch.mockRejectedValueOnce(new ApiError(422, 'HARNESS_PARSE_ERROR', 'parse error'));
    mockRead.mockResolvedValueOnce(brokenRead);
    useBmadCoreConfigStore.getState().patchKey(['slashPrefix'], 'X');
    expect(await screen.findByTestId('bmad-config-parse-error', {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByTestId('bmad-raw-editor')).toBeTruthy();
    expect((screen.getByTestId('bmad-mode-form') as HTMLButtonElement).disabled).toBe(true);
  });

  it('a readable file opens the form as before, with Form enabled and no notice', async () => {
    mockRead.mockResolvedValueOnce(fixedRead);
    render(<BmadConfigPanel projectSlug="slug" />);
    expect(await screen.findByTestId('bmad-group-general')).toBeTruthy();
    expect(screen.queryByTestId('bmad-config-parse-error')).toBeNull();
    expect((screen.getByTestId('bmad-mode-form') as HTMLButtonElement).disabled).toBe(false);
  });
});
