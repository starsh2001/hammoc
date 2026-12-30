// @vitest-environment jsdom
/**
 * Story 31.1 (Task C.5 / F.1): ProjectSettingsPage BMad nav gate.
 *
 * Verifies the "BMad 설정" nav item appears only for BMad projects
 * (isBmadProject=true) and routes to the BmadConfigPanel, and that the existing
 * General / Harness nav items are unaffected.
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import { ProjectSettingsPage } from '../ProjectSettingsPage';
import { useProjectStore } from '../../stores/projectStore';

const route = vi.hoisted(() => ({ search: '', key: 'default', slug: 'test-slug' }));
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useParams: () => ({ projectSlug: route.slug }),
    useSearchParams: () => [new URLSearchParams(route.search)],
    useLocation: () => ({ pathname: '/project/test-slug/settings', search: route.search ? `?${route.search}` : '', hash: '', state: null, key: route.key }),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, def?: unknown) => (typeof def === 'string' ? def : key),
  }),
}));

vi.mock('../../stores/projectStore', () => ({ useProjectStore: vi.fn() }));

vi.mock('../../components/settings/ProjectSettingsSection', () => ({
  ProjectSettingsSection: () => <div data-testid="general-section" />,
}));
vi.mock('../../components/settings/HarnessWorkbenchSection', () => ({
  HarnessWorkbenchSection: ({ activeSubSection, initialHookEngine }: { activeSubSection: string; initialHookEngine?: string }) => (
    <div data-testid="harness-section" data-sub={activeSubSection} data-engine={initialHookEngine} />
  ),
  // The page derives its harness sub-nav from this const — a missing export crashes render.
  HARNESS_SUB_SECTIONS: ['plugins', 'skills', 'mcps', 'hooks', 'commands', 'agents', 'claudeMd', 'snippets'],
  LINT_DOMAIN_BY_SECTION: {},
}));
vi.mock('../../components/settings/BmadConfigPanel', () => ({
  BmadConfigPanel: () => <div data-testid="bmad-config-panel-mock" />,
}));
vi.mock('../../components/settings/MethodologyLoopMaxSetting', () => ({
  MethodologyLoopMaxSetting: ({ settingKey }: { settingKey: string }) => (
    <div data-testid={`loop-max-setting-mock-${settingKey}`} />
  ),
}));
vi.mock('../../components/settings/GrovespecVersionSetting', () => ({
  GrovespecVersionSetting: ({ projectSlug }: { projectSlug: string }) => (
    <div data-testid="grovespec-version-setting-mock" data-slug={projectSlug} />
  ),
}));
vi.mock('../../components/settings/ContextBuilderPanel', () => ({
  ContextBuilderPanel: () => <div data-testid="context-builder-panel-mock" />,
}));
vi.mock('../../components/settings/ObservabilityPanel', () => ({
  ObservabilityPanel: () => <div data-testid="observability-panel-mock" />,
}));
vi.mock('../../components/settings/MarketplacePanel', () => ({
  MarketplacePanel: () => <div data-testid="marketplace-panel-mock" />,
}));
// The panel keeps per-project state (list, selection) — the mock records which
// project its state was created for.
vi.mock('../../components/settings/AttachmentStoragePanel', async () => {
  const { useState } = await import('react');
  return {
    AttachmentStoragePanel: ({ projectSlug }: { projectSlug: string }) => {
      const [stateFor] = useState(projectSlug);
      return <div data-testid="attachment-storage-panel-mock" data-state-for={stateFor} />;
    },
  };
});

const mockUseProjectStore = useProjectStore as unknown as Mock;

function seedProjects(isBmadProject: boolean, methodology = isBmadProject ? 'bmad' : 'none') {
  mockUseProjectStore.mockImplementation((selector: (s: unknown) => unknown) =>
    selector({ projects: [{ projectSlug: 'test-slug', isBmadProject, methodology }] }),
  );
}

describe('ProjectSettingsPage — BMad nav gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    route.slug = 'test-slug';
  });

  it('renders the BMad nav item for a BMad project', () => {
    seedProjects(true);
    render(<ProjectSettingsPage />);
    expect(screen.getByTestId('project-settings-nav-bmad')).toBeInTheDocument();
    // Existing nav items unaffected (regression guard).
    expect(screen.getByTestId('project-settings-nav-general')).toBeInTheDocument();
    expect(screen.getByTestId('project-settings-nav-harness')).toBeInTheDocument();
  });

  it('hides the BMad nav item for a non-BMad project', () => {
    seedProjects(false);
    render(<ProjectSettingsPage />);
    expect(screen.queryByTestId('project-settings-nav-bmad')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-settings-nav-general')).toBeInTheDocument();
  });

  it('routes to BmadConfigPanel when the BMad nav item is clicked', () => {
    seedProjects(true);
    render(<ProjectSettingsPage />);
    fireEvent.click(screen.getByTestId('project-settings-nav-bmad'));
    expect(screen.getByTestId('bmad-config-panel-mock')).toBeInTheDocument();
    // The BMad loop cap sits above the core-config editor.
    expect(screen.getByTestId('loop-max-setting-mock-bmadLoopMax')).toBeInTheDocument();
  });

  // Story 31.2 (AC1.a): the context-builder nav is NOT gated — it appears for
  // every project, including non-BMad ones, and routes to its panel.
  it('renders the context-builder nav item for a non-BMad project and routes to it', () => {
    seedProjects(false);
    render(<ProjectSettingsPage />);
    expect(screen.getByTestId('project-settings-nav-contextBuilder')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('project-settings-nav-contextBuilder'));
    expect(screen.getByTestId('context-builder-panel-mock')).toBeInTheDocument();
  });

  // Story 31.3 (AC-A1.a): the observability nav is NOT gated either — it appears
  // for every project and routes to the ObservabilityPanel.
  it('renders the observability nav item for a non-BMad project and routes to it', () => {
    seedProjects(false);
    render(<ProjectSettingsPage />);
    expect(screen.getByTestId('project-settings-nav-observability')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('project-settings-nav-observability'));
    expect(screen.getByTestId('observability-panel-mock')).toBeInTheDocument();
  });

  // Story 31.4 (AC1.a): the marketplace nav is NOT gated — it appears for every
  // project and routes to the MarketplacePanel.
  it('renders the marketplace nav item for a non-BMad project and routes to it', () => {
    seedProjects(false);
    render(<ProjectSettingsPage />);
    expect(screen.getByTestId('project-settings-nav-marketplace')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('project-settings-nav-marketplace'));
    expect(screen.getByTestId('marketplace-panel-mock')).toBeInTheDocument();
  });

  // Story BS-22 (AC5): the attachment-storage nav is NOT gated — it appears for
  // every project (no methodology/engine gate) and routes to its panel.
  it('renders the attachment-storage nav item for a non-BMad project and routes to it', () => {
    seedProjects(false);
    render(<ProjectSettingsPage />);
    expect(screen.getByTestId('project-settings-nav-attachmentStorage')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('project-settings-nav-attachmentStorage'));
    expect(screen.getByTestId('attachment-storage-panel-mock')).toBeInTheDocument();
  });

  // RU-13.2 v2 #14: the same route serves every project, so a history jump from
  // A's attachment screen to B's keeps the page mounted. The panel's list and
  // selection belong to A — B must get a fresh panel, never A's selection.
  it('gives each project its own attachment panel when the project changes in place', () => {
    mockUseProjectStore.mockImplementation((selector: (s: unknown) => unknown) =>
      selector({ projects: [
        { projectSlug: 'test-slug', isBmadProject: false, methodology: 'none' },
        { projectSlug: 'other-slug', isBmadProject: false, methodology: 'none' },
      ] }),
    );
    const { rerender } = render(<ProjectSettingsPage />);
    fireEvent.click(screen.getByTestId('project-settings-nav-attachmentStorage'));
    expect(screen.getByTestId('attachment-storage-panel-mock').dataset.stateFor).toBe('test-slug');

    route.slug = 'other-slug';
    try {
      rerender(<ProjectSettingsPage />);
      expect(screen.getByTestId('attachment-storage-panel-mock').dataset.stateFor).toBe('other-slug');
    } finally {
      route.slug = 'test-slug';
    }
  });
});

describe('ProjectSettingsPage — GroveSpec nav gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the GroveSpec nav item for a GroveSpec project and routes to its panel', () => {
    seedProjects(false, 'grovespec');
    render(<ProjectSettingsPage />);
    expect(screen.queryByTestId('project-settings-nav-bmad')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('project-settings-nav-grovespec'));
    expect(screen.getByTestId('loop-max-setting-mock-grovespecLoopMax')).toBeInTheDocument();
    // BS-52: the upgrade sits here too, beside the loop cap.
    expect(screen.getByTestId('grovespec-version-setting-mock')).toHaveAttribute('data-slug', 'test-slug');
  });

  it.each(['bmad', 'weavedoc', 'none'])('hides the GroveSpec nav item for a %s project', (methodology) => {
    seedProjects(methodology === 'bmad', methodology);
    render(<ProjectSettingsPage />);
    expect(screen.queryByTestId('project-settings-nav-grovespec')).not.toBeInTheDocument();
  });
});

// Story BS-40: the overview's Codex hook notice deep-links into a section.
describe('ProjectSettingsPage — ?section= deep link', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    route.search = '';
    route.key = 'default';
    seedProjects(false);
  });

  it('section=hooks&engine=codex opens the hooks sub-section on its Codex side', () => {
    route.search = 'section=hooks&engine=codex';
    render(<ProjectSettingsPage />);
    const harness = screen.getByTestId('harness-section');
    expect(harness).toHaveAttribute('data-sub', 'hooks');
    expect(harness).toHaveAttribute('data-engine', 'codex');
  });

  it('a top-level section opens directly; engine defaults to Claude', () => {
    route.search = 'section=observability';
    render(<ProjectSettingsPage />);
    expect(screen.getByTestId('observability-panel-mock')).toBeInTheDocument();
  });

  it.each(['', 'section=nope', 'section=__proto__'])('unknown or missing section (%s) opens General', (search) => {
    route.search = search;
    render(<ProjectSettingsPage />);
    expect(screen.getByTestId('general-section')).toBeInTheDocument();
  });

  it('Story 61.2: a section link followed while the page is open switches to it', () => {
    route.search = 'section=plugins';
    const { rerender } = render(<ProjectSettingsPage />);
    expect(screen.getByTestId('harness-section')).toHaveAttribute('data-sub', 'plugins');
    route.search = 'section=mcps';
    rerender(<ProjectSettingsPage />);
    expect(screen.getByTestId('harness-section')).toHaveAttribute('data-sub', 'mcps');
  });

  it('Story 61.2 (QA MCP-612-3): the same section link followed again after a sub-section click switches back', () => {
    route.search = 'section=mcps';
    route.key = 'first';
    const { rerender } = render(<ProjectSettingsPage />);
    fireEvent.click(screen.getAllByTestId('project-settings-nav-harness-plugins')[0]);
    expect(screen.getByTestId('harness-section')).toHaveAttribute('data-sub', 'plugins');
    // Same URL, new navigation (new location key) — the plugin panel's link followed a second time.
    route.key = 'second';
    rerender(<ProjectSettingsPage />);
    expect(screen.getByTestId('harness-section')).toHaveAttribute('data-sub', 'mcps');
  });

  it('without engine=codex the hooks sub-section opens on Claude', () => {
    route.search = 'section=hooks';
    render(<ProjectSettingsPage />);
    expect(screen.getByTestId('harness-section')).toHaveAttribute('data-engine', 'claude');
  });
});
