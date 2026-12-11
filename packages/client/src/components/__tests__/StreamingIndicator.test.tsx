/**
 * StreamingIndicator Component Tests
 * [Source: Story 4.5 - Task 13]
 */

import { beforeEach, describe, it, expect } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { StreamingIndicator, SPARKLE_FRAMES } from '../StreamingIndicator';
import { useChatStore } from '../../stores/chatStore';

describe('StreamingIndicator', () => {
  beforeEach(() => {
    useChatStore.setState({ currentSessionProvider: 'claude' });
  });

  it.each(['default', 'compact', 'sparkle'] as const)('announces the active engine for the %s variant', (variant) => {
    useChatStore.setState({ currentSessionProvider: 'codex' });
    render(<StreamingIndicator variant={variant} />);

    expect(screen.getByLabelText('Codex 응답 생성 중')).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByText('Codex 생각 중...')).toHaveClass('sr-only');
    expect(screen.queryByText(/Claude/)).not.toBeInTheDocument();

    act(() => useChatStore.setState({ currentSessionProvider: 'claude' }));
    expect(screen.getByLabelText('Claude 응답 생성 중')).toBeInTheDocument();
    expect(screen.queryByText(/Codex/)).not.toBeInTheDocument();
  });

  it('renders three typing-wave dots tinted with the accent gradient stops', () => {
    const { container } = render(<StreamingIndicator />);

    const dots = container.querySelectorAll('.animate-typing-dot');
    expect(dots).toHaveLength(3);
    expect(dots[0]).toHaveClass('bg-blue-500');
    expect(dots[1]).toHaveClass('bg-accent-mid');
    expect(dots[2]).toHaveClass('bg-accent-alt');
    // Reduced motion: only the lift stops — the brightness wave keeps the indicator alive
    dots.forEach((dot) => expect(dot).toHaveClass('motion-reduce:animate-typing-dot-fade'));
  });

  it('keeps the amber bounce for the compact variant', () => {
    const { container } = render(<StreamingIndicator variant="compact" />);

    expect(container.querySelectorAll('.animate-bounce-dot')).toHaveLength(3);
    expect(container.querySelectorAll('.animate-typing-dot')).toHaveLength(0);
    expect(screen.getByLabelText('Claude 응답 생성 중')).toHaveClass('text-amber-500', 'dark:text-amber-400');
  });

  it('has aria-live attribute for accessibility', () => {
    render(<StreamingIndicator />);

    const indicator = screen.getByLabelText('Claude 응답 생성 중');
    expect(indicator).toHaveAttribute('aria-live', 'polite');
  });

  it('includes screen reader text', () => {
    render(<StreamingIndicator />);

    expect(screen.getByText('Claude 생각 중...')).toBeInTheDocument();
    expect(screen.getByText('Claude 생각 중...')).toHaveClass('sr-only');
  });

  it('hides dots from screen readers', () => {
    const { container } = render(<StreamingIndicator />);

    const dots = container.querySelectorAll('[aria-hidden="true"]');
    expect(dots).toHaveLength(3);
  });

  it('returns null when visible is false', () => {
    const { container } = render(<StreamingIndicator visible={false} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders when visible is true (default)', () => {
    const { container } = render(<StreamingIndicator visible={true} />);
    expect(container.firstChild).not.toBeNull();
  });

  it('renders with correct styling classes', () => {
    render(<StreamingIndicator />);

    const indicator = screen.getByLabelText('Claude 응답 생성 중');
    expect(indicator).toHaveClass('flex', 'items-center', 'gap-1');
  });

  it('dots have animation delays', () => {
    const { container } = render(<StreamingIndicator />);

    const dots = container.querySelectorAll('.animate-typing-dot');

    // First dot: no delay
    expect(dots[0]).not.toHaveStyle({ animationDelay: '150ms' });

    // Second dot: 150ms delay
    expect(dots[1]).toHaveStyle({ animationDelay: '150ms' });

    // Third dot: 300ms delay
    expect(dots[2]).toHaveStyle({ animationDelay: '300ms' });
  });

  describe('sparkle variant', () => {
    it('renders a single sparkle glyph instead of the dots', () => {
      const { container } = render(<StreamingIndicator variant="sparkle" />);

      // No typing-wave dots in this variant
      expect(container.querySelectorAll('.animate-typing-dot')).toHaveLength(0);

      // A single sparkle glyph is shown, hidden from screen readers
      const hidden = container.querySelectorAll('[aria-hidden="true"]');
      expect(hidden).toHaveLength(1);
      expect(hidden[0].textContent).toMatch(/[·✢✳✻✽]/);
    });

    it('keeps aria-live and screen-reader text for accessibility', () => {
      render(<StreamingIndicator variant="sparkle" />);

      const indicator = screen.getByLabelText('Claude 응답 생성 중');
      expect(indicator).toHaveAttribute('aria-live', 'polite');
      expect(screen.getByText('Claude 생각 중...')).toHaveClass('sr-only');
    });

    it('returns null when visible is false', () => {
      const { container } = render(<StreamingIndicator variant="sparkle" visible={false} />);
      expect(container.firstChild).toBeNull();
    });

    it('renders the externally provided frame in lockstep (no internal timer)', () => {
      const { container, rerender } = render(<StreamingIndicator variant="sparkle" frame={0} />);
      expect(container.querySelector('[aria-hidden="true"]')?.textContent).toBe(SPARKLE_FRAMES[0]);

      // A new frame index shows the matching glyph; an out-of-range index wraps modulo length.
      rerender(<StreamingIndicator variant="sparkle" frame={4} />);
      expect(container.querySelector('[aria-hidden="true"]')?.textContent).toBe(SPARKLE_FRAMES[4]);
      rerender(<StreamingIndicator variant="sparkle" frame={SPARKLE_FRAMES.length} />);
      expect(container.querySelector('[aria-hidden="true"]')?.textContent).toBe(SPARKLE_FRAMES[0]);
    });
  });
});
