/**
 * ProjectCard Tests
 * [Source: Story 3.2 - Task 3]
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ProjectCard } from '../ProjectCard';
import type { ProjectInfo } from '@hammoc/shared';

describe('ProjectCard', () => {
  beforeEach(() => {
    // Mock current date for consistent relative time
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-01T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const mockProject: ProjectInfo = {
    originalPath: '/Users/user/my-project',
    projectSlug: 'abc123',
    sessionCount: 5,
    lastModified: '2026-02-01T10:00:00Z',
    methodology: 'bmad',
    isBmadProject: true,
  };

  const nonBmadProject: ProjectInfo = {
    originalPath: '/Users/user/another-project',
    projectSlug: 'def456',
    sessionCount: 2,
    lastModified: '2026-01-31T12:00:00Z',
    methodology: 'none',
    isBmadProject: false,
  };

  it('renders project path', () => {
    render(<ProjectCard project={mockProject} onClick={vi.fn()} />);

    expect(screen.getByText('~/my-project')).toBeInTheDocument();
  });

  it('renders session count', () => {
    render(<ProjectCard project={mockProject} onClick={vi.fn()} />);

    expect(screen.getByText('5')).toBeInTheDocument();
  });

  it('renders relative time for lastModified', () => {
    render(<ProjectCard project={mockProject} onClick={vi.fn()} />);

    expect(screen.getByText('2시간 전')).toBeInTheDocument();
  });

  it('shows BMad badge for BMad projects', () => {
    render(<ProjectCard project={mockProject} onClick={vi.fn()} />);

    expect(screen.getByText('BMad v4')).toBeInTheDocument();
  });

  it('does not show BMad badge for non-BMad projects', () => {
    render(<ProjectCard project={nonBmadProject} onClick={vi.fn()} />);

    expect(screen.queryByText('BMad v4')).not.toBeInTheDocument();
  });

  it('shows GroveSpec badge for grovespec projects (Epic 43 generalization)', () => {
    const grovespecProject: ProjectInfo = {
      ...nonBmadProject,
      projectSlug: 'grove789',
      methodology: 'grovespec',
    };
    render(<ProjectCard project={grovespecProject} onClick={vi.fn()} />);

    expect(screen.getByText('GroveSpec')).toBeInTheDocument();
  });

  it('shows no methodology badge for none projects', () => {
    render(<ProjectCard project={nonBmadProject} onClick={vi.fn()} />);

    expect(screen.queryByText('GroveSpec')).not.toBeInTheDocument();
    expect(screen.queryByText('BMad v4')).not.toBeInTheDocument();
  });

  it('calls onClick with projectSlug when clicked', () => {
    const onClick = vi.fn();
    render(<ProjectCard project={mockProject} onClick={onClick} />);

    fireEvent.click(screen.getByRole('button'));

    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledWith('abc123');
  });

  it('is accessible as a button element', () => {
    render(<ProjectCard project={mockProject} onClick={vi.fn()} />);

    const button = screen.getByRole('button');
    expect(button).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-label');
  });

  it('handles keyboard navigation (Enter key)', () => {
    const onClick = vi.fn();
    render(<ProjectCard project={mockProject} onClick={onClick} />);

    const button = screen.getByRole('button');
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.click(button);

    expect(onClick).toHaveBeenCalled();
  });

  it('leaves Enter/Space on the menu button and its items to them (RU-04.2.2 v2 #8)', () => {
    const onClick = vi.fn();
    render(
      <ProjectCard
        project={mockProject}
        onClick={onClick}
        onTransitionMethodology={vi.fn()}
        methodologyBundles={[{ methodology: 'bmad', versions: ['4.44.3'] }]}
      />,
    );

    // The card's own Enter still opens the project.
    fireEvent.keyDown(screen.getByRole('button', { name: /my-project/ }), { key: 'Enter' });
    expect(onClick).toHaveBeenCalledTimes(1);

    const menuButton = screen.getByRole('button', { name: '프로젝트 메뉴' });
    // fireEvent returns false when a handler called preventDefault().
    expect(fireEvent.keyDown(menuButton, { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(menuButton, { key: ' ' })).toBe(true);
    expect(onClick).toHaveBeenCalledTimes(1);
    fireEvent.click(menuButton);
    const item = screen.getByRole('menuitem', { name: /방법론 전환/ });
    expect(fireEvent.keyDown(item, { key: 'Enter' })).toBe(true);
  });

  // RU-04.2.2 v2 verify2 #14: jsdom does not compute stacking, so the layering
  // rules are asserted structurally. An ancestor with opacity < 1 becomes a
  // stacking context that traps the menu under the cards painted after it, and
  // the open card must be lifted above its neighbours (whose kebab wrappers
  // share the menu's z-10) whether or not it is hidden.
  it.each([
    ['hidden', true],
    ['visible', false],
  ])('keeps the open menu of a %s card above neighbouring cards (RU-04.2.2 v2 verify2 #14)', (_label, isHidden) => {
    render(
      <ProjectCard
        project={mockProject}
        onClick={vi.fn()}
        onDelete={vi.fn()}
        onHide={vi.fn()}
        onUnhide={vi.fn()}
        isHidden={isHidden}
      />,
    );

    const card = screen.getByRole('button', { name: /my-project/ });
    fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
    const menu = screen.getByRole('menu');

    for (let el: HTMLElement | null = menu; el && el !== card.parentElement; el = el.parentElement) {
      expect(el.className).not.toMatch(/(^|\s)opacity-(?!100\b)\d+/);
    }
    expect(card.className).toMatch(/(^|\s)z-20(\s|$)/);
  });

  it('still dims a hidden card outside its menu (RU-04.2.2 v2 verify2 #14)', () => {
    render(<ProjectCard project={mockProject} onClick={vi.fn()} onHide={vi.fn()} onUnhide={vi.fn()} isHidden />);

    expect(screen.getByRole('button', { name: '프로젝트 메뉴' }).className).toMatch(/(^|\s)opacity-50(\s|$)/);
    expect(screen.getByText('my-project').closest('.opacity-50')).not.toBeNull();
  });

  it('displays correct relative time for days ago', () => {
    render(<ProjectCard project={nonBmadProject} onClick={vi.fn()} />);

    expect(screen.getByText('1일 전')).toBeInTheDocument();
  });

  // Story 43.4 - methodology install menu + modal
  describe('methodology install menu', () => {
    const bundles = [{ methodology: 'bmad' as const, versions: ['4.44.3', '4.43.0'] }];

    it('shows the install menu item only when no methodology is active (methodology === none)', () => {
      render(
        <ProjectCard
          project={nonBmadProject}
          onClick={vi.fn()}
          onInstallMethodology={vi.fn()}
          methodologyBundles={bundles}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
      expect(screen.getByRole('menuitem', { name: /방법론 설치/ })).toBeInTheDocument();
    });

    it('hides the install menu item when a methodology is already active', () => {
      render(
        <ProjectCard
          project={mockProject}
          onClick={vi.fn()}
          onInstallMethodology={vi.fn()}
          methodologyBundles={bundles}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
      expect(screen.queryByRole('menuitem', { name: /방법론 설치/ })).not.toBeInTheDocument();
    });

    it('hides the install menu item when nothing is installable (empty bundles → no dead-end modal)', () => {
      // With an empty bundle list the modal would seed methodology 'none' (raw
      // enum in the message) and confirm would be a silent no-op — gate the menu
      // item on installable bundles, symmetric with the switch item.
      render(
        <ProjectCard
          project={nonBmadProject}
          onClick={vi.fn()}
          onInstallMethodology={vi.fn()}
          methodologyBundles={[]}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
      expect(screen.queryByRole('menuitem', { name: /방법론 설치/ })).not.toBeInTheDocument();
    });

    it('offers no install over a methodology folder the server could not read (RU-04.1 #35)', () => {
      render(
        <ProjectCard
          project={{ ...nonBmadProject, unreadableMethodologyMarkers: ['bmad'] }}
          onClick={vi.fn()}
          onInstallMethodology={vi.fn()}
          methodologyBundles={bundles}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
      expect(screen.queryByRole('menuitem', { name: /방법론 설치/ })).not.toBeInTheDocument();
    });

    it('opens the install modal and confirms with the selected methodology + version', () => {
      const onInstall = vi.fn();
      render(
        <ProjectCard
          project={nonBmadProject}
          onClick={vi.fn()}
          onInstallMethodology={onInstall}
          methodologyBundles={bundles}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /방법론 설치/ }));

      // Modal exposes methodology + version selects, defaulted to the first bundle
      const methodologySelect = screen.getByLabelText('방법론') as HTMLSelectElement;
      const versionSelect = screen.getByLabelText('버전') as HTMLSelectElement;
      expect(methodologySelect.value).toBe('bmad');
      expect(versionSelect.value).toBe('4.44.3');

      // Pick an older version, then confirm
      fireEvent.change(versionSelect, { target: { value: '4.43.0' } });
      fireEvent.click(screen.getByRole('button', { name: '설치' }));

      expect(onInstall).toHaveBeenCalledWith('def456', 'bmad', '4.43.0');
    });
  });

  // Story 43.5 - methodology transition menu gating (Epic 43 review: also shown on
  // none projects when something is installable — the round-trip return leg that
  // restores an archived methodology)
  describe('methodology transition menu', () => {
    const bundles = [{ methodology: 'bmad' as const, versions: ['4.44.3'] }];

    it('shows the switch menu item when a methodology is active', () => {
      render(
        <ProjectCard
          project={mockProject}
          onClick={vi.fn()}
          onTransitionMethodology={vi.fn()}
          methodologyBundles={bundles}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
      expect(screen.getByRole('menuitem', { name: /방법론 전환/ })).toBeInTheDocument();
    });

    it('shows the switch menu item on a none project when bundles exist (restore return leg)', () => {
      render(
        <ProjectCard
          project={nonBmadProject}
          onClick={vi.fn()}
          onTransitionMethodology={vi.fn()}
          methodologyBundles={bundles}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
      expect(screen.getByRole('menuitem', { name: /방법론 전환/ })).toBeInTheDocument();
    });

    it('hides the switch menu item on a none project when nothing is installable', () => {
      render(
        <ProjectCard
          project={nonBmadProject}
          onClick={vi.fn()}
          onTransitionMethodology={vi.fn()}
          methodologyBundles={[]}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
      expect(screen.queryByRole('menuitem', { name: /방법론 전환/ })).not.toBeInTheDocument();
    });

    it('install shows only on none projects; switch shows on both (active + none-with-bundles)', () => {
      // Active (bmad) project: switch shown, install hidden.
      const { unmount } = render(
        <ProjectCard
          project={mockProject}
          onClick={vi.fn()}
          onInstallMethodology={vi.fn()}
          onTransitionMethodology={vi.fn()}
          methodologyBundles={bundles}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
      expect(screen.getByRole('menuitem', { name: /방법론 전환/ })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: /방법론 설치/ })).not.toBeInTheDocument();
      unmount();

      // None project: install shown, and switch also shown (restore return leg).
      render(
        <ProjectCard
          project={nonBmadProject}
          onClick={vi.fn()}
          onInstallMethodology={vi.fn()}
          onTransitionMethodology={vi.fn()}
          methodologyBundles={bundles}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
      expect(screen.getByRole('menuitem', { name: /방법론 설치/ })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: /방법론 전환/ })).toBeInTheDocument();
    });
  });

  // Story 48.3 - coexisting methodology markers surfaced on the card
  describe('multiple methodology markers', () => {
    it('warns and names the active methodology when several markers coexist', () => {
      render(
        <ProjectCard
          project={{ ...mockProject, detectedMethodologies: ['bmad', 'grovespec'] }}
          onClick={vi.fn()}
        />,
      );

      // The active name comes from `methodology` (the effective value backing the
      // badge), not from the marker list.
      expect(screen.getByText('복수 방법론 감지 · 활성 BMad v4')).toBeInTheDocument();
    });

    it('shows no warning for a project without the field', () => {
      render(<ProjectCard project={mockProject} onClick={vi.fn()} />);

      expect(screen.queryByText(/복수 방법론 감지/)).not.toBeInTheDocument();
    });

    it("falls back to the picker's word for none instead of leaking the raw enum", () => {
      // Real combination: a manual override of 'none' over two disk markers. The
      // card draws no badge, so the active label has nothing to borrow.
      render(
        <ProjectCard
          project={{ ...nonBmadProject, detectedMethodologies: ['bmad', 'weavedoc'] }}
          onClick={vi.fn()}
        />,
      );

      expect(screen.getByText('복수 방법론 감지 · 활성 없음')).toBeInTheDocument();
    });
  });
  // RU-09.1.1 v2 #27·#30 (owner answer ⓐ): the delete stops what still runs in the project, and
  // its confirmation says so with the live counts.
  describe('delete confirmation — what the delete stops (RU-09.1.1 v2 #27·#30)', () => {
    const openDelete = (status?: Parameters<typeof ProjectCard>[0]['dashboardStatus']) => {
      render(<ProjectCard project={mockProject} onClick={vi.fn()} onDelete={vi.fn()} dashboardStatus={status} />);
      fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
      fireEvent.click(screen.getByText('프로젝트 삭제', { selector: 'button, button *' }));
    };

    it('tells how many conversations still answering are stopped and how many open terminals are closed', () => {
      openDelete({ projectSlug: 'abc123', activeSessionCount: 2, totalSessionCount: 5, terminalCount: 1 });
      expect(screen.getByTestId('delete-stops-turns')).toHaveTextContent('응답을 만드는 중인 대화 2개를 멈춥니다.');
      expect(screen.getByTestId('delete-closes-terminals')).toHaveTextContent('열린 터미널 1개를 닫습니다.');
    });

    it('RU-09.1.1 v2 #80: says the unfinished move closes with it — and, removed from the list only, that the folder stays', () => {
      render(<ProjectCard project={mockProject} onClick={vi.fn()} onDelete={vi.fn()} closesUnfinishedRelocation />);
      fireEvent.click(screen.getByRole('button', { name: '프로젝트 메뉴' }));
      fireEvent.click(screen.getByText('프로젝트 삭제', { selector: 'button, button *' }));
      expect(screen.getByTestId('delete-closes-relocation')).toHaveTextContent('끝나지 않은 위치 이동 기록도 함께 닫습니다. 폴더는 지금 자리에 남습니다.');
      fireEvent.click(screen.getByRole('checkbox'));
      expect(screen.getByTestId('delete-closes-relocation')).toHaveTextContent(/^끝나지 않은 위치 이동 기록도 함께 닫습니다.$/);
    });

    it('says nothing of them when nothing runs there', () => {
      openDelete({ projectSlug: 'abc123', activeSessionCount: 0, totalSessionCount: 5, terminalCount: 0 });
      expect(screen.queryByTestId('delete-stops-turns')).toBeNull();
      expect(screen.queryByTestId('delete-closes-terminals')).toBeNull();
      expect(screen.queryByTestId('delete-closes-relocation')).toBeNull();
    });
  });
});
