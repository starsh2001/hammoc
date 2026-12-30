/**
 * GrovespecUpgradePanel Tests (Story BS-52) — the offer, the confirmation that
 * says what will happen, and each outcome: the commits made, a refusal with
 * its undo, a migration refusal with the way back to the old runtime, one over
 * uncommitted record edits (no such way: committing them is the answer), a
 * failed undo, and a request that never reached the server.
 *
 * Real i18n resources (ko forced by the test setup).
 */

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { GrovespecUpgradeOffer, GrovespecUpgradeResult } from '@hammoc/shared';
import { GrovespecUpgradePanel } from '../GrovespecUpgradePanel';
import { projectsApi } from '../../../../services/api/projects';
import { ApiError } from '../../../../services/api/client';
import { startSessionWithPrompt } from '../../../../utils/startSessionWithPrompt';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../../../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'mock-session'),
}));

vi.mock('../../../../services/api/projects', () => ({
  projectsApi: { upgradeGrovespec: vi.fn() },
}));

const OFFER: GrovespecUpgradeOffer = { from: '0.30.1', to: '1.0.0', migrates: true };

type Props = Parameters<typeof GrovespecUpgradePanel>[0];

function renderPanel(props: Partial<Props> = {}) {
  const onSettled = vi.fn();
  render(
    <MemoryRouter>
      <GrovespecUpgradePanel projectSlug="test-slug" offer={OFFER} onSettled={onSettled} surface="dashboard" {...props} />
    </MemoryRouter>,
  );
  return { onSettled };
}

/** Open the confirmation and confirm it. */
async function upgrade() {
  fireEvent.click(screen.getByTestId('grovespec-upgrade-button'));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '올리기' }));
}

const answer = (result: GrovespecUpgradeResult) => vi.mocked(projectsApi.upgradeGrovespec).mockResolvedValueOnce(result);

describe('GrovespecUpgradePanel', () => {
  beforeEach(() => {
    vi.mocked(projectsApi.upgradeGrovespec).mockReset();
    vi.mocked(startSessionWithPrompt).mockClear();
    mockNavigate.mockClear();
  });

  it('shows nothing on the dashboard without an offer, and says so in settings', () => {
    const { unmount } = render(
      <MemoryRouter>
        <GrovespecUpgradePanel projectSlug="p" offer={undefined} onSettled={vi.fn()} surface="dashboard" />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('grovespec-upgrade-offer')).toBeNull();
    expect(screen.queryByTestId('grovespec-upgrade-none')).toBeNull();
    unmount();
    render(
      <MemoryRouter>
        <GrovespecUpgradePanel projectSlug="p" offer={undefined} onSettled={vi.fn()} surface="settings" />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('grovespec-upgrade-none')).toHaveTextContent('새 버전은 없습니다');
  });

  it('offers the newer version and, before anything runs, says what will happen', async () => {
    renderPanel();
    expect(screen.getByTestId('grovespec-upgrade-offer')).toHaveTextContent('GroveSpec 1.0.0');
    expect(screen.getByTestId('grovespec-upgrade-offer')).toHaveTextContent('0.30.1');
    fireEvent.click(screen.getByTestId('grovespec-upgrade-button'));
    const items = within(await screen.findByTestId('grovespec-upgrade-confirm-list')).getAllByRole('listitem');
    expect(items).toHaveLength(4);
    expect(items[1]).toHaveTextContent('changelog → issues → packages');
    expect(items[3]).toHaveTextContent('푸시는 하지 않습니다');
    expect(projectsApi.upgradeGrovespec).not.toHaveBeenCalled();
  });

  it('a move within one format confirms the swap only', async () => {
    renderPanel({ offer: { from: '1.0.0', to: '1.0.1', migrates: false } });
    fireEvent.click(screen.getByTestId('grovespec-upgrade-button'));
    expect(within(await screen.findByTestId('grovespec-upgrade-confirm-list')).getAllByRole('listitem')).toHaveLength(2);
  });

  it('runs the confirmed version, lists the commits and reads the status again', async () => {
    let finish!: (r: GrovespecUpgradeResult) => void;
    vi.mocked(projectsApi.upgradeGrovespec).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const { onSettled } = renderPanel({ engine: 'codex' });
    await upgrade();
    expect(await screen.findByTestId('grovespec-upgrade-running')).toBeInTheDocument();
    expect(projectsApi.upgradeGrovespec).toHaveBeenCalledWith('test-slug', '1.0.0');
    finish({
      upgraded: true,
      from: '0.30.1',
      to: '1.0.0',
      commits: [
        { sha: 'aaaaaaa1111', subject: 'chore(grovespec): upgrade GroveSpec 0.30.1 -> 1.0.0 (runtime and skills)' },
        { sha: 'bbbbbbb2222', subject: 'migrate: onto packages, format 2 (GroveSpec 1.0)' },
      ],
    });
    const done = await screen.findByTestId('grovespec-upgrade-done');
    expect(done).toHaveTextContent('커밋 2개');
    expect(within(screen.getByTestId('grovespec-upgrade-commits')).getAllByRole('listitem')[0]).toHaveTextContent('aaaaaaachore(grovespec): upgrade GroveSpec 0.30.1 -> 1.0.0');
    expect(onSettled).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('grovespec-upgrade-init'));
    expect(startSessionWithPrompt).toHaveBeenCalledWith({ projectSlug: 'test-slug', prompt: 'grovespec init', engine: 'codex' });
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/mock-session');
  });

  it('the outcome stays when the offer goes away with the next status read', async () => {
    answer({ upgraded: true, from: '0.30.1', to: '1.0.0', commits: [{ sha: 'a1', subject: 's' }] });
    const onSettled = vi.fn();
    const { rerender } = render(
      <MemoryRouter>
        <GrovespecUpgradePanel projectSlug="test-slug" offer={OFFER} onSettled={onSettled} surface="dashboard" />
      </MemoryRouter>,
    );
    await upgrade();
    await screen.findByTestId('grovespec-upgrade-done');
    rerender(
      <MemoryRouter>
        <GrovespecUpgradePanel projectSlug="test-slug" offer={undefined} onSettled={onSettled} surface="dashboard" />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('grovespec-upgrade-done')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('grovespec-upgrade-dismiss'));
    expect(screen.queryByTestId('grovespec-upgrade-done')).toBeNull();
    expect(screen.queryByTestId('grovespec-upgrade-offer')).toBeNull();
  });

  it("a refused migration says it was undone, shows GroveSpec's words, and offers the old runtime", async () => {
    answer({
      upgraded: false,
      reason: 'migration',
      step: 'packages',
      rollback: 'done',
      start: 'abc1234def',
      from: '0.30.1',
      to: '1.0.0',
      lines: ['grovespec migrate: TASK-2 is implemented — a node mid-cycle has no place in a package'],
    });
    renderPanel();
    await upgrade();
    const box = await screen.findByTestId('grovespec-upgrade-refused-migration');
    expect(box).toHaveTextContent('기록 이전을 거부했습니다');
    expect(screen.getByTestId('grovespec-upgrade-rolled-back')).toHaveTextContent('abc1234');
    expect(screen.getByTestId('grovespec-upgrade-lines')).toHaveTextContent('TASK-2 is implemented');
    fireEvent.click(screen.getByTestId('grovespec-upgrade-finish-old'));
    expect(startSessionWithPrompt).toHaveBeenCalledWith({ projectSlug: 'test-slug', prompt: 'grovespec next', engine: undefined });
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/mock-session');
  });

  it('a migration refused over uncommitted record edits asks to commit them, not to finish work on the old runtime', async () => {
    answer({
      upgraded: false,
      reason: 'dirty-records',
      step: 'specs',
      rollback: 'done',
      start: 'abc1234def',
      from: '0.30.1',
      to: '1.0.0',
      lines: [
        'uncommitted changes to the node files, the tree, the brief, the conventions, the packages, the issues, the gate records or the config — commit or set them aside first, so the move is a commit of its own; nothing was moved:',
        '   M docs/tree.md',
      ],
    });
    renderPanel();
    await upgrade();
    const box = await screen.findByTestId('grovespec-upgrade-refused-dirty-records');
    expect(box).toHaveTextContent('아무것도 바뀌지 않았습니다');
    expect(box).toHaveTextContent('커밋하거나 git stash로 잠시 치워 둔 뒤 다시 올려 주세요');
    expect(box).not.toHaveTextContent('진행 중인 작업');
    expect(screen.getByTestId('grovespec-upgrade-rolled-back')).toHaveTextContent('abc1234');
    expect(screen.getByTestId('grovespec-upgrade-lines')).toHaveTextContent('M docs/tree.md');
    expect(screen.queryByTestId('grovespec-upgrade-finish-old')).toBeNull();
    expect(screen.getByTestId('grovespec-upgrade-retry')).toBeInTheDocument();
  });

  it('a failed undo says to check the branch, and offers neither the old runtime nor a retry', async () => {
    answer({ upgraded: false, reason: 'migration', step: 'packages', rollback: 'failed', start: 'abc1234def', lines: ['HEAD moved to fff0000'] });
    renderPanel();
    await upgrade();
    const box = await screen.findByTestId('grovespec-upgrade-refused-migration');
    expect(box).toHaveTextContent('되돌리지 못했습니다');
    expect(box).toHaveTextContent('abc1234');
    expect(screen.queryByTestId('grovespec-upgrade-finish-old')).toBeNull();
    expect(screen.queryByTestId('grovespec-upgrade-retry')).toBeNull();
  });

  it('a refusal before anything changed names its reason and can be retried', async () => {
    answer({ upgraded: false, reason: 'busy', from: '0.30.1', to: '1.0.0', lines: ['1 turn(s) running'] });
    renderPanel();
    await upgrade();
    const box = await screen.findByTestId('grovespec-upgrade-refused-busy');
    expect(box).toHaveTextContent('아무것도 바뀌지 않았습니다');
    expect(box).toHaveTextContent('실행 중입니다');
    expect(screen.queryByTestId('grovespec-upgrade-rolled-back')).toBeNull();
    answer({ upgraded: true, from: '0.30.1', to: '1.0.0', commits: [{ sha: 'a1', subject: 's' }] });
    fireEvent.click(screen.getByTestId('grovespec-upgrade-retry'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '올리기' }));
    expect(await screen.findByTestId('grovespec-upgrade-done')).toBeInTheDocument();
    expect(projectsApi.upgradeGrovespec).toHaveBeenCalledTimes(2);
  });

  it('a request that failed shows the server sentence; closing it returns to the offer', async () => {
    vi.mocked(projectsApi.upgradeGrovespec).mockRejectedValueOnce(new ApiError(500, 'GROVESPEC_UPGRADE_FAILED', 'GroveSpec 업그레이드에 실패했습니다.'));
    const { onSettled } = renderPanel();
    await upgrade();
    expect(await screen.findByTestId('grovespec-upgrade-error')).toHaveTextContent('GroveSpec 업그레이드에 실패했습니다.');
    await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('grovespec-upgrade-dismiss'));
    expect(screen.getByTestId('grovespec-upgrade-offer')).toBeInTheDocument();
  });
});
