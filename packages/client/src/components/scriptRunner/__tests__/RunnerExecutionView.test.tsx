/**
 * 2026-10 — the execution position: the current statement's lines are
 * highlighted, each enclosing loop shows its iteration on its header line,
 * and parallel branches on the same loop show their distinct iterations.
 */

import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import type { RunnerExecSite } from '@hammoc/shared';
import { RunnerExecutionView } from '../RunnerExecutionView';

const SOURCE = [
  'const s = await api.session();',
  'for (let i = 1; i <= 3; i++) {',
  '  for (const p of prompts) {',
  '    await s.prompt(',
  '      p);',
  '  }',
  '}',
].join('\n');

const row = (container: HTMLElement, line: number) =>
  container.querySelector<HTMLElement>(`[data-line="${line}"]`)!;

describe('RunnerExecutionView', () => {
  it('highlights the statement range and puts each loop iteration on its header line', () => {
    const sites: RunnerExecSite[] = [
      {
        path: 'main',
        line: 4,
        endLine: 5,
        loops: [
          { line: 2, count: 2, total: 3 },
          { line: 3, count: 1 },
        ],
      },
    ];
    const { container } = render(
      <RunnerExecutionView source={SOURCE} sites={sites} state="running" />
    );
    expect(container.querySelectorAll('[data-line]')).toHaveLength(7);
    expect(row(container, 4).dataset.active).toBe('true');
    expect(row(container, 5).dataset.active).toBe('true');
    expect(row(container, 3).dataset.active).toBeUndefined();
    expect(row(container, 2).textContent).toContain('2/3');
    expect(row(container, 3).textContent).toContain('#1');
    expect(screen.getAllByTestId('runner-exec-loop')).toHaveLength(2);
    expect(screen.getByLabelText('현재 진행 위치')).toBeInTheDocument();
    expect(screen.queryByLabelText('멈춘 위치')).not.toBeInTheDocument();
  });

  it('a turn its conversation stopped is highlighted as a hold; an error stop stays red (RU-15.2 v2)', () => {
    const sites: RunnerExecSite[] = [{ path: 'main', line: 4, endLine: 4, loops: [] }];
    const held = render(
      <RunnerExecutionView source={SOURCE} sites={sites} state="error-paused" reason="SCRIPT_RUNNER_TURN_STOPPED: the turn on session s1 was stopped from its conversation before it answered" />
    );
    expect(row(held.container, 4).className).toMatch(/bg-amber-100/);
    expect(row(held.container, 4).className).not.toMatch(/red/);
    held.unmount();
    const broken = render(
      <RunnerExecutionView source={SOURCE} sites={sites} state="error-paused" reason="SCRIPT_ERROR: boom" />
    );
    expect(row(broken.container, 4).className).toMatch(/bg-red-100/);
  });

  it('shows one badge per distinct iteration when branches share a loop', () => {
    const loop = (count: number) => [{ line: 3, count }];
    const sites: RunnerExecSite[] = [
      { path: 'main.p0b0', line: 4, endLine: 4, loops: loop(1) },
      { path: 'main.p0b1', line: 4, endLine: 4, loops: loop(2) },
      { path: 'main.p0b2', line: 4, endLine: 4, loops: loop(2) },
    ];
    const { container } = render(
      <RunnerExecutionView source={SOURCE} sites={sites} state="paused" />
    );
    const badges = row(container, 3).querySelectorAll('[data-testid="runner-exec-loop"]');
    expect([...badges].map((b) => b.textContent)).toEqual(['#1', '#2']);
    expect(screen.getByLabelText('멈춘 위치')).toBeInTheDocument();
    expect(screen.queryByLabelText('현재 진행 위치')).not.toBeInTheDocument();
  });
});
