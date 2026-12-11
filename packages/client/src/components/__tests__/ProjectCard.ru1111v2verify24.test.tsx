/**
 * RU-11.1.1 v2 verify24 신규-A (verdict #41) — the project card's ⋮ menu closes on Escape
 * (the app's shared overlay stack) as well as on a press outside it.
 */

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { ProjectCard } from '../ProjectCard';
import type { ProjectInfo } from '@hammoc/shared';

const project: ProjectInfo = {
  originalPath: '/Users/user/escape-menu',
  projectSlug: 'esc01',
  sessionCount: 3,
  lastModified: '2026-01-31T12:00:00Z',
  methodology: 'none',
  isBmadProject: false,
};

describe('ProjectCard ⋮ menu dismissal (RU-11.1.1 v2 verify24 #41)', () => {
  it('closes on Escape and on a press outside, and the same ⋮ still toggles', () => {
    render(<ProjectCard project={project} onClick={vi.fn()} onDelete={vi.fn()} onHide={vi.fn()} />);
    const button = screen.getByRole('button', { name: '프로젝트 메뉴' });

    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(button);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(button);
    fireEvent.mouseDown(button);
    fireEvent.click(button);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
