/**
 * RU-09.2.1 v2 #24: an undo the unfinished-move banner starts and the server refuses shows the
 * refusal's own reason and what to do, on that move's line — not a pointer to the move dialog,
 * which never sees this answer.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@hammoc/shared';
import type { RelocationRecord, RelocationStartResponse } from '@hammoc/shared';
import { UnfinishedRelocationBanner } from '../UnfinishedRelocationBanner';
import i18n from '../../i18n';

const move = (journalId: string, over: Partial<RelocationRecord> = {}): RelocationRecord => ({
  journalId,
  fromPath: `/work/${journalId}`,
  toPath: `/work/${journalId}-moved`,
  toSlug: `-work-${journalId}-moved`,
  status: 'undo-incomplete',
  interrupted: false,
  undoable: true,
  startedAt: '2026-11-08T00:00:00Z',
  backupBytes: 4096,
  backupForgotten: false,
  ...over,
});

const bothPaths = { reason: 'tool-blocked' as const, code: 'BOTH_PATHS_EXIST', message: 'both /work/a and /work/a-moved exist' };
const turns = { reason: 'active-turns' as const, count: 2 };

function renderBanner(unfinished: RelocationRecord[], answer: RelocationStartResponse | Error) {
  const onUndo = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  render(<UnfinishedRelocationBanner unfinished={unfinished} runs={{}} onUndo={onUndo} />);
  return onUndo;
}

/** The banner line of one move. */
const lineOf = (journalId: string) => screen.getByText(`/work/${journalId}`, { exact: false }).closest('[role="alert"]') as HTMLElement;

describe('RU-09.2.1 v2 #24: the banner shows why its undo was refused', () => {
  afterAll(() => i18n.changeLanguage('ko'));

  it.each([...SUPPORTED_LANGUAGES])('%s: a tool refusal (both paths exist) shows the reason and the undo remedy', async (lng) => {
    await i18n.changeLanguage(lng);
    renderBanner([move('a')], { started: false, rejected: 'blocked', details: { blockers: [bothPaths] } });
    fireEvent.click(within(lineOf('a')).getByRole('button', { name: i18n.t('relocation.undo') }));
    const refusal = await screen.findByTestId('unfinished-relocation-undo-refusal');

    expect(refusal).toHaveTextContent(i18n.t('relocation.rejected.undoBlocked'));
    expect(refusal).toHaveTextContent(i18n.t('relocation.code.BOTH_PATHS_EXIST'));
    expect(refusal).toHaveTextContent(i18n.t('relocation.undoRemedy.tool-blocked'));
    expect(refusal).not.toHaveTextContent(i18n.t('relocation.remedy.tool-blocked'));
    // the tool's English text is not shown where the table has the code
    expect(refusal).not.toHaveTextContent(bothPaths.message);
  });

  it.each([...SUPPORTED_LANGUAGES])('%s: a state blocker (running turns) shows its count and the undo remedy', async (lng) => {
    await i18n.changeLanguage(lng);
    renderBanner([move('a')], { started: false, rejected: 'blocked', details: { blockers: [turns] } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('relocation.undo') }));
    const refusal = await screen.findByTestId('unfinished-relocation-undo-refusal');

    expect(refusal).toHaveTextContent(i18n.t('relocation.blocker.active-turns', { n: 2 }));
    expect(refusal).toHaveTextContent(i18n.t('relocation.undoRemedy.active-turns'));
  });

  it('a self-protected refusal names the protected path', async () => {
    await i18n.changeLanguage('en');
    renderBanner([move('a')], { started: false, rejected: 'self-protected', details: { path: '/home/u/.hammoc' } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('relocation.undo') }));
    const refusal = await screen.findByTestId('unfinished-relocation-undo-refusal');

    expect(refusal).toHaveTextContent(i18n.t('relocation.rejected.selfProtected', { path: '/home/u/.hammoc' }));
    expect(refusal).toHaveTextContent('/home/u/.hammoc');
  });

  it('the refusal sits on the refused move only, and a later started undo clears it', async () => {
    await i18n.changeLanguage('ko');
    const onUndo = renderBanner([move('a'), move('b')], { started: false, rejected: 'blocked', details: { blockers: [turns] } });
    fireEvent.click(within(lineOf('b')).getByRole('button', { name: i18n.t('relocation.undo') }));

    expect(await within(lineOf('b')).findByTestId('unfinished-relocation-undo-refusal')).toBeInTheDocument();
    expect(within(lineOf('a')).queryByTestId('unfinished-relocation-undo-refusal')).not.toBeInTheDocument();
    expect(onUndo).toHaveBeenCalledWith('b', '-work-b-moved');

    onUndo.mockResolvedValueOnce({ started: true, relocationId: 'r-b' });
    fireEvent.click(within(lineOf('b')).getByRole('button', { name: i18n.t('relocation.undo') }));
    await vi.waitFor(() => expect(screen.queryByTestId('unfinished-relocation-undo-refusal')).not.toBeInTheDocument());
  });

  it('a failed request shows its error on that move', async () => {
    await i18n.changeLanguage('ko');
    renderBanner([move('a')], new Error('Network down'));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('relocation.undo') }));

    expect(await screen.findByTestId('unfinished-relocation-undo-refusal')).toHaveTextContent('Network down');
  });
});

// RU-09.1.1 v2 #73: a settle whose records-only move failed and was not all rolled back says so,
// and points to that move's own line — not "rolled back, restart Hammoc".
describe('RU-09.1.1 v2 #73: the two ways a settle’s records-only move fails read apart', () => {
  afterAll(() => i18n.changeLanguage('ko'));

  it.each([...SUPPORTED_LANGUAGES])('%s: apply-incomplete has its own text, apply-failed keeps the restart one', async (lng) => {
    await i18n.changeLanguage(lng);
    const settle = (reason: 'apply-failed' | 'apply-incomplete') => ({ reason, code: 'CODEX_DB_LOCKED', message: 'database is locked', ...(reason === 'apply-incomplete' ? { journalId: 'n' } : {}) });
    renderBanner(
      [
        move('f', { backupForgotten: true, undoable: false, settleProblem: settle('apply-failed') }),
        move('i', { backupForgotten: true, undoable: false, settleProblem: settle('apply-incomplete') }),
      ],
      { started: true },
    );
    const textOf = (id: string) => within(lineOf(id)).getByTestId('unfinished-relocation-settle').textContent ?? '';
    const detail = i18n.t('relocation.code.CODEX_DB_LOCKED', { defaultValue: 'database is locked', path: '', detail: 'database is locked' });
    expect(textOf('f')).toBe(i18n.t('relocation.settle.applyFailed', { path: '', to: '/work/f-moved', detail }));
    expect(textOf('i')).toBe(i18n.t('relocation.settle.applyIncomplete', { path: '', to: '/work/i-moved', detail }));
    expect(textOf('i')).not.toBe(textOf('f').replace('/work/f-moved', '/work/i-moved'));
  });
});
