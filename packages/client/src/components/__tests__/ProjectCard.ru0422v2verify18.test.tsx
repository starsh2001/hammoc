/**
 * RU-04.2.2 v2 verify18 신규-A (verdict #29) — the card's path line carries the
 * whole path (no fixed 40-character cut), shows the original path on hover, and
 * folds at the FRONT when the card is too narrow (an RTL line around an LTR
 * isolate), so the tail that tells same-named projects apart stays visible.
 * jsdom does no layout, so the fold direction is asserted through attributes;
 * the measured fold is checked in integration domain B (B-01-01).
 */

import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { ProjectCard } from '../ProjectCard';
import type { ProjectInfo } from '@hammoc/shared';

const longPath = 'D:\\work\\client-a\\projects\\2025\\deeply\\nested\\folder\\app';

const project: ProjectInfo = {
  originalPath: longPath,
  projectSlug: 'long01',
  sessionCount: 3,
  lastModified: '2026-01-31T12:00:00Z',
  methodology: 'none',
  isBmadProject: false,
};

describe('ProjectCard path line (RU-04.2.2 v2 verify18 #29)', () => {
  it('carries the whole long path and the original path as its title', () => {
    render(<ProjectCard project={project} onClick={vi.fn()} />);
    const line = screen.getByTestId('project-card-path');
    expect(line).toHaveTextContent(longPath);
    expect(line.textContent).not.toContain('...');
    expect(line).toHaveAttribute('title', longPath);
  });

  it('folds at the front: an RTL line around an LTR isolate', () => {
    render(<ProjectCard project={project} onClick={vi.fn()} />);
    const line = screen.getByTestId('project-card-path');
    expect(line).toHaveAttribute('dir', 'rtl');
    expect(line).toHaveClass('truncate', 'text-left');
    const inner = line.querySelector('bdi');
    expect(inner).not.toBeNull();
    expect(inner).toHaveAttribute('dir', 'ltr');
    expect(inner).toHaveTextContent(longPath);
  });
});
