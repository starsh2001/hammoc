/**
 * RU-13.2 v2 #32 — the "available system variables" descriptions follow the screen language in
 * both editors (Claude system prompt, Codex instructions); a name the locales do not know shows the
 * server's sentence. i18n is forced to Korean in the test environment.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { AdvancedSettingsSection } from '../AdvancedSettingsSection';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useSessionStore } from '../../../stores/sessionStore';

const SERVER_VARIABLES = vi.hoisted(() => [
  { name: 'gitBranch', description: 'Current git branch name' },
  { name: 'gitMainBranch', description: 'Main branch name (main or master)' },
  { name: 'gitStatus', description: 'git status --short output (truncated to 30 lines)' },
  { name: 'homeDir', description: 'Absolute path to the user home directory' },
  { name: 'futureVar', description: 'A variable added on the server later' },
]);

vi.mock('../../../services/api/client', () => ({
  api: { get: vi.fn().mockResolvedValue({ isDevMode: false, isDebugMode: false, version: '1.0.0' }), post: vi.fn() },
}));
vi.mock('../../../services/api/preferences', () => ({
  preferencesApi: {
    getSystemPromptTemplate: vi.fn().mockResolvedValue({ sections: { common: 'C' }, variables: SERVER_VARIABLES }),
    getCodexInstructions: vi.fn().mockResolvedValue({ sections: { identity: 'I' }, variables: SERVER_VARIABLES }),
    update: vi.fn().mockResolvedValue({}),
    get: vi.fn().mockResolvedValue({}),
  },
}));
vi.mock('../../../services/api/projects', () => ({ projectsApi: {} }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

describe('AdvancedSettingsSection — RU-13.2 v2 #32 system variable descriptions', () => {
  beforeEach(() => {
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    useSessionStore.setState({ currentProjectSlug: null });
  });

  it('shows the translated description in both editors and the server sentence for an unknown name', async () => {
    render(<AdvancedSettingsSection />);
    await waitFor(() => expect(screen.getAllByText('현재 git 브랜치 이름')).toHaveLength(2));
    expect(screen.getAllByText('기본 브랜치 이름 (main 또는 master)')).toHaveLength(2);
    expect(screen.getAllByText('git status --short 출력 (30줄까지)')).toHaveLength(2);
    expect(screen.getAllByText('사용자 홈 디렉터리의 절대 경로')).toHaveLength(2);
    expect(screen.queryByText('Current git branch name')).not.toBeInTheDocument();
    expect(screen.getAllByText('A variable added on the server later')).toHaveLength(2);
  });
});
