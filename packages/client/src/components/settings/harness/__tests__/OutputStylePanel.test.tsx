/**
 * Story BS-27: OutputStylePanel component tests.
 *
 * Covers card state badges (active / shadowed / plugin disabled / forced /
 * parse failure), the three warnings (forced / unknown / higher-priority
 * override), the engine-unavailable fallback marker, the save-target default
 * and the Apply-button disabled conditions.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HarnessOutputStyleCard, HarnessOutputStyleListResponse } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('../../../../services/api/harnessOutputStylesApi', () => ({
  listOutputStyles: vi.fn(),
  applyOutputStyle: vi.fn(),
}));

import { listOutputStyles, applyOutputStyle } from '../../../../services/api/harnessOutputStylesApi';
import { OutputStylePanel } from '../OutputStylePanel';
import { useHarnessOutputStyleStore } from '../../../../stores/harnessOutputStyleStore';

const mockedList = vi.mocked(listOutputStyles);
const mockedApply = vi.mocked(applyOutputStyle);

function card(overrides: Partial<HarnessOutputStyleCard> & { name: string }): HarnessOutputStyleCard {
  return { source: 'builtin', forceForPlugin: false, parseFailed: false, shadowed: false, ...overrides };
}

function response(overrides: Partial<HarnessOutputStyleListResponse> = {}): HarnessOutputStyleListResponse {
  return {
    cards: [card({ name: 'default' }), card({ name: 'Concise' })],
    settings: [
      { target: 'local', mtime: '' },
      { target: 'project', mtime: 'mp' },
      { target: 'user', mtime: 'mu' },
    ],
    engine: { ok: true, outputStyle: 'default', availableOutputStyles: ['default', 'Concise'] },
    configured: { value: 'default', target: null },
    effective: 'default',
    unknownConfigured: false,
    ...overrides,
  };
}

async function renderPanel() {
  await act(async () => {
    render(<OutputStylePanel projectSlug="slug" />);
    // Flush microtasks so the load() setState completes inside this act.
    for (let i = 0; i < 3; i++) await Promise.resolve();
  });
}

describe('OutputStylePanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessOutputStyleStore.getState().reset();
  });

  it('renders cards with source and state badges', async () => {
    mockedList.mockResolvedValueOnce(response({
      cards: [
        card({ name: 'default' }),
        card({ name: 'Terse', source: 'user', keepCodingInstructions: true, shadowed: true }),
        card({ name: 'Terse', source: 'project', keepCodingInstructions: false, absoluteFile: '/p/terse.md' }),
        card({ name: 'quiet:Hush', source: 'plugin', pluginName: 'quiet', pluginKey: 'quiet@m', pluginEnabled: false, keepCodingInstructions: false }),
        card({ name: 'broken', source: 'user', parseFailed: true, keepCodingInstructions: false, absoluteFile: '/u/broken.md' }),
      ],
      effective: 'Terse',
      configured: { value: 'Terse', target: 'local' },
    }));
    await renderPanel();

    const projectCard = screen.getByTestId('output-style-card-project-Terse');
    expect(within(projectCard).getByText('적용 중')).toBeInTheDocument();
    expect(within(projectCard).getByText('적용 대상')).toBeInTheDocument();
    expect(within(projectCard).getByText('코딩 지침 제외')).toBeInTheDocument();

    const userCard = screen.getByTestId('output-style-card-user-Terse');
    expect(within(userCard).getByText('가려짐')).toBeInTheDocument();
    expect(within(userCard).queryByText('적용 중')).not.toBeInTheDocument();
    expect(within(userCard).getByText('코딩 지침 유지')).toBeInTheDocument();

    const pluginCard = screen.getByTestId('output-style-card-plugin-quiet:Hush');
    expect(within(pluginCard).getByText('플러그인 비활성')).toBeInTheDocument();
    expect(within(pluginCard).getByTestId('output-style-apply')).toBeDisabled();

    expect(within(screen.getByTestId('output-style-card-user-broken')).getByText('frontmatter 읽기 실패')).toBeInTheDocument();
  });

  it('defaults the save target to project-local and disables Apply for the value already in it', async () => {
    mockedList.mockResolvedValueOnce(response({
      settings: [
        { target: 'local', value: 'Concise', mtime: 'ml' },
        { target: 'project', mtime: 'mp' },
        { target: 'user', mtime: 'mu' },
      ],
    }));
    await renderPanel();

    expect(screen.getByTestId('output-style-target')).toHaveValue('local');
    expect(within(screen.getByTestId('output-style-card-builtin-Concise')).getByTestId('output-style-apply')).toBeDisabled();
    expect(within(screen.getByTestId('output-style-card-builtin-default')).getByTestId('output-style-apply')).toBeEnabled();
  });

  it('applies a card to the selected target', async () => {
    mockedList.mockResolvedValue(response());
    mockedApply.mockResolvedValueOnce({ success: true, target: 'user', mtime: 'm2' });
    await renderPanel();

    await userEvent.selectOptions(screen.getByTestId('output-style-target'), 'user');
    await userEvent.click(within(screen.getByTestId('output-style-card-builtin-Concise')).getByTestId('output-style-apply'));

    expect(mockedApply).toHaveBeenCalledWith({ target: 'user', style: 'Concise', expectedMtime: 'mu' }, 'slug');
    expect(await screen.findByTestId('output-style-applied-banner')).toBeInTheDocument();
  });

  it('warns when a higher-priority file overrides the target and offers to clear it', async () => {
    mockedList.mockResolvedValue(response({
      settings: [
        { target: 'local', value: 'Concise', mtime: 'ml' },
        { target: 'project', mtime: 'mp' },
        { target: 'user', mtime: 'mu' },
      ],
    }));
    mockedApply.mockResolvedValueOnce({ success: true, target: 'local', mtime: '' });
    await renderPanel();

    expect(screen.queryByTestId('output-style-override-warning')).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByTestId('output-style-target'), 'project');
    const warning = screen.getByTestId('output-style-override-warning');
    await userEvent.click(within(warning).getByRole('button'));

    expect(mockedApply).toHaveBeenCalledWith({ target: 'local', style: null, expectedMtime: 'ml' }, 'slug');
  });

  it('shows the forced-plugin banner and the forced badge', async () => {
    mockedList.mockResolvedValueOnce(response({
      cards: [
        card({ name: 'default' }),
        card({ name: 'brand:Voice', source: 'plugin', pluginName: 'brand', pluginKey: 'brand@m', pluginEnabled: true, forceForPlugin: true, keepCodingInstructions: false }),
      ],
      forced: { name: 'brand:Voice', pluginName: 'brand', pluginKey: 'brand@m' },
      effective: 'brand:Voice',
    }));
    await renderPanel();

    expect(screen.getByTestId('output-style-forced-banner')).toHaveTextContent('brand');
    expect(within(screen.getByTestId('output-style-card-plugin-brand:Voice')).getByText('강제 적용')).toBeInTheDocument();
  });

  it('shows the unknown-style warning with a clear button for the deciding file', async () => {
    mockedList.mockResolvedValue(response({
      configured: { value: 'explanatory', target: 'user' },
      unknownConfigured: true,
      settings: [
        { target: 'local', mtime: '' },
        { target: 'project', mtime: 'mp' },
        { target: 'user', value: 'explanatory', mtime: 'mu' },
      ],
    }));
    mockedApply.mockResolvedValueOnce({ success: true, target: 'user', mtime: 'm2' });
    await renderPanel();

    const warning = screen.getByTestId('output-style-unknown-warning');
    expect(warning).toHaveTextContent('explanatory');
    await userEvent.click(within(warning).getByRole('button'));
    expect(mockedApply).toHaveBeenCalledWith({ target: 'user', style: null, expectedMtime: 'mu' }, 'slug');
  });

  it('marks the engine-unavailable fallback and shows the empty-location hint', async () => {
    mockedList.mockResolvedValueOnce(response({
      engine: { ok: false },
      cards: [card({ name: 'default' })],
    }));
    await renderPanel();

    expect(screen.getByTestId('output-style-engine-unavailable')).toBeInTheDocument();
    expect(screen.getByTestId('output-style-empty-hint')).toBeInTheDocument();
    expect(screen.getByTestId('output-style-effective')).toHaveTextContent('기본');
  });
});
