/**
 * WeavedocUpgradePanel Tests (Story BS-54) — the offer (a newer runtime, or a
 * schema-3 mine on the runtime the project already carries), the confirmation
 * that says what will happen, and each outcome: the commits made with the
 * clean-up and init that follow, a refused migration with its undo, a failed
 * undo, a refusal before anything changed, and a request that never reached
 * the server.
 *
 * Real i18n resources (ko forced by the test setup).
 */

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WeavedocUpgradeOffer, WeavedocUpgradeResult } from '@hammoc/shared';
import { WeavedocUpgradePanel } from '../WeavedocUpgradePanel';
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
  projectsApi: { upgradeWeavedoc: vi.fn() },
}));

const OFFER: WeavedocUpgradeOffer = { from: '0.12.7', to: '1.0.0', migrates: true };

type Props = Parameters<typeof WeavedocUpgradePanel>[0];

function renderPanel(props: Partial<Props> = {}) {
  const onSettled = vi.fn();
  render(
    <MemoryRouter>
      <WeavedocUpgradePanel projectSlug="test-slug" offer={OFFER} onSettled={onSettled} {...props} />
    </MemoryRouter>,
  );
  return { onSettled };
}

/** Open the confirmation and confirm it. */
async function upgrade() {
  fireEvent.click(screen.getByTestId('weavedoc-upgrade-button'));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '올리기' }));
}

const answer = (result: WeavedocUpgradeResult) => vi.mocked(projectsApi.upgradeWeavedoc).mockResolvedValueOnce(result);

describe('WeavedocUpgradePanel', () => {
  beforeEach(() => {
    vi.mocked(projectsApi.upgradeWeavedoc).mockReset();
    vi.mocked(startSessionWithPrompt).mockClear();
    mockNavigate.mockClear();
  });

  it('shows nothing without an offer', () => {
    renderPanel({ offer: undefined });
    expect(screen.queryByTestId('weavedoc-upgrade-offer')).toBeNull();
  });

  it('offers the newer version and, before anything runs, says what will happen', async () => {
    renderPanel();
    expect(screen.getByTestId('weavedoc-upgrade-offer')).toHaveTextContent('WeaveDoc 1.0.0');
    expect(screen.getByTestId('weavedoc-upgrade-offer')).toHaveTextContent('0.12.7');
    fireEvent.click(screen.getByTestId('weavedoc-upgrade-button'));
    const items = within(await screen.findByTestId('weavedoc-upgrade-confirm-list')).getAllByRole('listitem');
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent('config.yaml 은 그대로');
    expect(items[1]).toHaveTextContent('migrate v4');
    expect(items[3]).toHaveTextContent('푸시는 하지 않습니다');
    expect(projectsApi.upgradeWeavedoc).not.toHaveBeenCalled();
  });

  it('a schema-4 mine confirms the swap only', async () => {
    renderPanel({ offer: { from: '0.12.7', to: '1.0.0', migrates: false } });
    fireEvent.click(screen.getByTestId('weavedoc-upgrade-button'));
    expect(within(await screen.findByTestId('weavedoc-upgrade-confirm-list')).getAllByRole('listitem')).toHaveLength(2);
  });

  it('a schema-3 mine already on the bundled runtime is offered the move alone', async () => {
    renderPanel({ offer: { from: '1.0.0', to: '1.0.0', migrates: true } });
    expect(screen.getByTestId('weavedoc-upgrade-offer')).toHaveTextContent('schema 4 로 옮길 수 있습니다');
    fireEvent.click(screen.getByTestId('weavedoc-upgrade-button'));
    const items = within(await screen.findByTestId('weavedoc-upgrade-confirm-list')).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent('migrate v4');
  });

  it('runs the confirmed version, lists the commits, and offers the clean-up and init', async () => {
    let finish!: (r: WeavedocUpgradeResult) => void;
    vi.mocked(projectsApi.upgradeWeavedoc).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const { onSettled } = renderPanel({ engine: 'codex' });
    await upgrade();
    expect(await screen.findByTestId('weavedoc-upgrade-running')).toBeInTheDocument();
    expect(projectsApi.upgradeWeavedoc).toHaveBeenCalledWith('test-slug', '1.0.0');
    finish({
      upgraded: true,
      from: '0.12.7',
      to: '1.0.0',
      migrated: true,
      commits: [
        { sha: 'aaaaaaa1111', subject: 'chore(weavedoc): upgrade WeaveDoc 0.12.7 -> 1.0.0 (runtime and skills)' },
        { sha: 'bbbbbbb2222', subject: 'chore(weavedoc): migrate v4 — the mine moves to schema 4, structure only (WeaveDoc 1.0.0)' },
      ],
    });
    const done = await screen.findByTestId('weavedoc-upgrade-done');
    expect(done).toHaveTextContent('커밋 2개');
    expect(within(screen.getByTestId('weavedoc-upgrade-commits')).getAllByRole('listitem')[0]).toHaveTextContent('aaaaaaachore(weavedoc): upgrade WeaveDoc 0.12.7 -> 1.0.0');
    expect(onSettled).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('weavedoc-upgrade-cleanup'));
    expect(startSessionWithPrompt).toHaveBeenCalledWith({ projectSlug: 'test-slug', prompt: 'weavedoc map cleanup', engine: 'codex' });
    fireEvent.click(screen.getByTestId('weavedoc-upgrade-init'));
    expect(startSessionWithPrompt).toHaveBeenLastCalledWith({ projectSlug: 'test-slug', prompt: 'weavedoc init', engine: 'codex' });
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/mock-session');
  });

  it('the move alone says the mine moved, not "upgraded from 1.0.0 to 1.0.0" (r210)', async () => {
    answer({ upgraded: true, from: '1.0.0', to: '1.0.0', migrated: true, commits: [{ sha: 'a1', subject: 's' }] });
    renderPanel({ offer: { from: '1.0.0', to: '1.0.0', migrates: true } });
    await upgrade();
    const done = await screen.findByTestId('weavedoc-upgrade-done');
    expect(done).toHaveTextContent('원천을 schema 4 로 옮겼습니다');
    expect(done).toHaveTextContent('커밋 1개');
    expect(done).not.toHaveTextContent('올렸습니다');
    expect(done).not.toHaveTextContent('에서 올리며');
  });

  it('a swap without a move offers init but no clean-up', async () => {
    answer({ upgraded: true, from: '0.12.7', to: '1.0.0', migrated: false, commits: [{ sha: 'a1', subject: 's' }] });
    renderPanel({ offer: { from: '0.12.7', to: '1.0.0', migrates: false } });
    await upgrade();
    await screen.findByTestId('weavedoc-upgrade-done');
    expect(screen.queryByTestId('weavedoc-upgrade-cleanup')).toBeNull();
    expect(screen.getByTestId('weavedoc-upgrade-init')).toBeInTheDocument();
  });

  it('the outcome stays when the offer goes away with the next status read', async () => {
    answer({ upgraded: true, from: '0.12.7', to: '1.0.0', migrated: true, commits: [{ sha: 'a1', subject: 's' }] });
    const onSettled = vi.fn();
    const { rerender } = render(
      <MemoryRouter>
        <WeavedocUpgradePanel projectSlug="test-slug" offer={OFFER} onSettled={onSettled} />
      </MemoryRouter>,
    );
    await upgrade();
    await screen.findByTestId('weavedoc-upgrade-done');
    rerender(
      <MemoryRouter>
        <WeavedocUpgradePanel projectSlug="test-slug" offer={undefined} onSettled={onSettled} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('weavedoc-upgrade-done')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('weavedoc-upgrade-dismiss'));
    expect(screen.queryByTestId('weavedoc-upgrade-done')).toBeNull();
    expect(screen.queryByTestId('weavedoc-upgrade-offer')).toBeNull();
  });

  it("a refused migration says it was undone and shows WeaveDoc's words", async () => {
    answer({
      upgraded: false,
      reason: 'migration',
      rollback: 'done',
      start: 'abc1234def',
      from: '0.12.7',
      to: '1.0.0',
      lines: ['blocker: truths/verify.md is in-progress — finish or close the verify round first'],
    });
    renderPanel();
    await upgrade();
    const box = await screen.findByTestId('weavedoc-upgrade-refused-migration');
    expect(box).toHaveTextContent('원천 옮기기를 거부했습니다');
    expect(screen.getByTestId('weavedoc-upgrade-rolled-back')).toHaveTextContent('abc1234');
    expect(screen.getByTestId('weavedoc-upgrade-lines')).toHaveTextContent('verify.md is in-progress');
    expect(screen.getByTestId('weavedoc-upgrade-retry')).toBeInTheDocument();
  });

  it('a failed undo says to check the branch, and offers no retry', async () => {
    answer({ upgraded: false, reason: 'migration', rollback: 'failed', start: 'abc1234def', lines: ['HEAD moved to fff0000'] });
    renderPanel();
    await upgrade();
    const box = await screen.findByTestId('weavedoc-upgrade-refused-migration');
    expect(box).toHaveTextContent('되돌리지 못했습니다');
    expect(box).toHaveTextContent('abc1234');
    expect(screen.queryByTestId('weavedoc-upgrade-retry')).toBeNull();
  });

  it('a refusal before anything changed names its reason and can be retried', async () => {
    answer({ upgraded: false, reason: 'dirty-mine', from: '0.12.7', to: '1.0.0', lines: ['truths/t001.md'] });
    renderPanel();
    await upgrade();
    const box = await screen.findByTestId('weavedoc-upgrade-refused-dirty-mine');
    expect(box).toHaveTextContent('아무것도 바뀌지 않았습니다');
    expect(box).toHaveTextContent('migrate v4 가 다시 쓰는 원천 파일');
    expect(screen.getByTestId('weavedoc-upgrade-lines')).toHaveTextContent('truths/t001.md');
    expect(screen.queryByTestId('weavedoc-upgrade-rolled-back')).toBeNull();
    answer({ upgraded: true, from: '0.12.7', to: '1.0.0', migrated: true, commits: [{ sha: 'a1', subject: 's' }] });
    fireEvent.click(screen.getByTestId('weavedoc-upgrade-retry'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '올리기' }));
    expect(await screen.findByTestId('weavedoc-upgrade-done')).toBeInTheDocument();
    expect(projectsApi.upgradeWeavedoc).toHaveBeenCalledTimes(2);
  });

  it('a request that failed shows the server sentence; closing it returns to the offer', async () => {
    vi.mocked(projectsApi.upgradeWeavedoc).mockRejectedValueOnce(new ApiError(500, 'WEAVEDOC_UPGRADE_FAILED', 'WeaveDoc 업그레이드에 실패했습니다.'));
    const { onSettled } = renderPanel();
    await upgrade();
    expect(await screen.findByTestId('weavedoc-upgrade-error')).toHaveTextContent('WeaveDoc 업그레이드에 실패했습니다.');
    await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('weavedoc-upgrade-dismiss'));
    expect(screen.getByTestId('weavedoc-upgrade-offer')).toBeInTheDocument();
  });
});
