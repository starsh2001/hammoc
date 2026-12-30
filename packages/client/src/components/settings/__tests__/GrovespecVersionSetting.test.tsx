/**
 * GrovespecVersionSetting Tests (Story BS-52) — Project Settings offers the
 * dashboard's upgrade, and says so when nothing newer is bundled.
 *
 * Real i18n resources (ko forced by the test setup).
 */

import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GrovespecVersionSetting } from '../GrovespecVersionSetting';
import { useMethodologyStatus } from '../../../hooks/useMethodologyStatus';
import { grovespecStatusV2 } from '../../../test-utils/grovespecV2Fixtures';

vi.mock('../../../hooks/useMethodologyStatus');

const retry = vi.fn();

function status(over: Partial<ReturnType<typeof useMethodologyStatus>>) {
  vi.mocked(useMethodologyStatus).mockReturnValue({
    data: null,
    methodology: 'grovespec',
    status: null,
    isLoading: false,
    isRefreshing: false,
    error: null,
    retry,
    ...over,
  });
}

const renderSetting = () =>
  render(
    <MemoryRouter>
      <GrovespecVersionSetting projectSlug="test-slug" />
    </MemoryRouter>,
  );

describe('GrovespecVersionSetting', () => {
  beforeEach(() => vi.clearAllMocks());

  it('offers the newer bundled GroveSpec, reading the status without polling', () => {
    status({ status: { ...grovespecStatusV2(), upgrade: { from: '1.0.0', to: '1.0.1', migrates: false } } });
    renderSetting();
    expect(useMethodologyStatus).toHaveBeenCalledWith('test-slug');
    expect(screen.getByTestId('grovespec-upgrade-offer')).toHaveTextContent('GroveSpec 1.0.1');
  });

  it('says nothing newer is bundled when there is no offer', () => {
    status({ status: grovespecStatusV2() });
    renderSetting();
    expect(screen.getByTestId('grovespec-upgrade-none')).toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-upgrade-offer')).toBeNull();
  });

  it('shows the loading state before the first read, and the error when it failed', () => {
    status({ isLoading: true, methodology: null });
    const { unmount } = renderSetting();
    expect(screen.getByText('로딩 중')).toBeInTheDocument();
    unmount();
    status({ error: '상태를 읽지 못했습니다', methodology: null });
    renderSetting();
    expect(screen.getByText('상태를 읽지 못했습니다')).toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-upgrade-none')).toBeNull();
  });
});
