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

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useParams: () => ({ projectSlug: 'test-slug' }) };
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
  HarnessWorkbenchSection: () => <div data-testid="harness-section" />,
  // The page derives its harness sub-nav from this const — a missing export crashes render.
  HARNESS_SUB_SECTIONS: ['plugins', 'skills', 'mcps', 'hooks', 'commands', 'agents', 'claudeMd', 'snippets'],
}));
vi.mock('../../components/settings/BmadConfigPanel', () => ({
  BmadConfigPanel: () => <div data-testid="bmad-config-panel-mock" />,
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

const mockUseProjectStore = useProjectStore as unknown as Mock;

function seedProjects(isBmadProject: boolean) {
  mockUseProjectStore.mockImplementation((selector: (s: unknown) => unknown) =>
    selector({ projects: [{ projectSlug: 'test-slug', isBmadProject }] }),
  );
}

describe('ProjectSettingsPage — BMad nav gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
});
