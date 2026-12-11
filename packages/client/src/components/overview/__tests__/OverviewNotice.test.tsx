import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { OverviewNotice } from '../OverviewNotice';

describe('OverviewNotice', () => {
  it('keeps the warning title and count visible while details start collapsed', () => {
    render(<OverviewNotice title="Attention needed" count={2} role="alert"><p>Diagnostic detail</p></OverviewNotice>);
    const title = screen.getByText('Attention needed');
    expect(title).toBeVisible();
    expect(screen.getByText('2')).toBeVisible();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('Diagnostic detail')).not.toBeVisible();

    fireEvent.click(title.closest('summary')!);
    expect(screen.getByText('Diagnostic detail')).toBeVisible();
    fireEvent.click(title.closest('summary')!);
    expect(screen.getByText('Diagnostic detail')).not.toBeVisible();
  });

  it('preserves actions inside the expanded notice without launching on expansion', () => {
    const action = vi.fn();
    render(<OverviewNotice title="Review pending"><button onClick={action}>Open item</button></OverviewNotice>);
    expect(screen.getByRole('button', { name: 'Open item' })).not.toBeVisible();
    fireEvent.click(screen.getByText('Review pending').closest('summary')!);
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open item' }));
    expect(action).toHaveBeenCalledTimes(1);
  });
});
