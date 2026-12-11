/**
 * Story BS-35 (AC21): the project card's "Move location…" menu item.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectInfo } from '@hammoc/shared';
import { ProjectCard } from '../ProjectCard';

const project: ProjectInfo = {
  originalPath: '/work/my-app',
  projectSlug: '-work-my-app',
  sessionCount: 1,
  lastModified: '2026-10-10T00:00:00Z',
  methodology: 'none',
  isBmadProject: false,
};

describe('ProjectCard — move location', () => {
  it('offers "Move location…" and hands the slug over without opening the project', () => {
    const onRelocate = vi.fn();
    const onClick = vi.fn();
    render(<ProjectCard project={project} onClick={onClick} onRelocate={onRelocate} />);
    fireEvent.click(screen.getByLabelText('프로젝트 메뉴'));
    fireEvent.click(screen.getByRole('menuitem', { name: '위치 이동…' }));
    expect(onRelocate).toHaveBeenCalledWith('-work-my-app');
    expect(onClick).not.toHaveBeenCalled();
  });

  it('has no such item without the handler', () => {
    render(<ProjectCard project={project} onClick={vi.fn()} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByLabelText('프로젝트 메뉴'));
    expect(screen.queryByTestId('project-menu-relocate')).not.toBeInTheDocument();
  });
});
