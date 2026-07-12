/**
 * PromptHistoryPalette Component Tests
 *
 * List overlay opened by the swipe-up gesture on the chat input (touch).
 * Items arrive oldest → newest and must render in that order so the most
 * recent prompt sits closest to the input.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { PromptHistoryPalette } from '../PromptHistoryPalette';

describe('PromptHistoryPalette', () => {
  const onSelect = vi.fn();
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders entries oldest → newest (most recent at the bottom)', () => {
    render(
      <PromptHistoryPalette items={['오래된 것', '중간 것', '최신 것']} onSelect={onSelect} onClose={onClose} />
    );

    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(3);
    expect(options[0]).toHaveTextContent('오래된 것');
    expect(options[2]).toHaveTextContent('최신 것');
  });

  it('shows the palette title header', () => {
    render(<PromptHistoryPalette items={['하나']} onSelect={onSelect} onClose={onClose} />);

    expect(screen.getByText('최근 프롬프트')).toBeInTheDocument();
  });

  it('calls onSelect with the entry text on tap', () => {
    render(<PromptHistoryPalette items={['하나', '둘']} onSelect={onSelect} onClose={onClose} />);

    fireEvent.click(screen.getByText('둘'));

    expect(onSelect).toHaveBeenCalledWith('둘');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('calls onClose when the ✕ button is tapped', () => {
    render(<PromptHistoryPalette items={['하나']} onSelect={onSelect} onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: '히스토리 닫기' }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('renders the empty state with the header and ✕ still available', () => {
    render(<PromptHistoryPalette items={[]} onSelect={onSelect} onClose={onClose} />);

    expect(screen.getByText('이전에 보낸 프롬프트가 없습니다')).toBeInTheDocument();
    expect(screen.queryByRole('option')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '히스토리 닫기' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders duplicate texts as distinct entries (key stability)', () => {
    render(<PromptHistoryPalette items={['같은 내용', '같은 내용']} onSelect={onSelect} onClose={onClose} />);

    expect(screen.getAllByRole('option')).toHaveLength(2);
  });
});
