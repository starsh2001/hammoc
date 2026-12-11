/**
 * RU-10.1.2 v2 verify20 regressions — a plugin component's copy names the install the list
 * showed it from. The list resolves a plugin key to the install this project loads (local →
 * project → user); the copy request has to carry that project too, or the server copies from
 * the user install — another version (verify19 신규-B), or nothing at all when the plugin is
 * installed for this project only ("plugin not installed", verify20 신규-A).
 * Covers the copy menus of the hook, MCP, skill, command and agent panels and the skill
 * panel's lint "Fix" copy.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type {
  HarnessAgentCard,
  HarnessCommandCard,
  HarnessHookCard,
  HarnessMcpCard,
  HarnessSkillCard,
  LintIssue,
} from '@hammoc/shared';

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) =>
        opts && typeof opts === 'object' && opts.defaultValue ? String(opts.defaultValue) : key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('../../../../services/api/harnessSkillsApi', () => ({
  listSkills: vi.fn(),
  copySkill: vi.fn(),
  readSkill: vi.fn(),
  updateSkill: vi.fn(),
  readBundleFile: vi.fn(),
  writeBundleFile: vi.fn(),
  toggleBundledSkill: vi.fn(),
}));

vi.mock('../../../../utils/harnessFixNavigation', async (orig) => {
  const actual = await orig<typeof import('../../../../utils/harnessFixNavigation')>();
  return { ...actual, navigateToFixSession: vi.fn() };
});

import { listSkills, copySkill } from '../../../../services/api/harnessSkillsApi';
import { buildCopyActions as hookCopyActions } from '../HookPanel';
import { buildCopyActions as mcpCopyActions } from '../McpPanel';
import { buildCopyActions as skillCopyActions, SkillPanel } from '../SkillPanel';
import { buildCopyActions as commandCopyActions } from '../CommandPanel';
import { buildCopyActions as agentCopyActions } from '../AgentPanel';
import { useHarnessSkillStore } from '../../../../stores/harnessSkillStore';
import { useHarnessLintStore } from '../../../../stores/harnessLintStore';

const KEY = 'plug@mkt';
const PANEL = 'panel-slug';
/** The project the list stamped on the card — the install it came from. */
const CARD = 'card-slug';

const pluginSources = (actions: Array<{ key: string; request: Record<string, unknown> }>) =>
  actions
    .filter((a) => a.key === 'overrideToProject' || a.key === 'overrideToUser')
    .map((a) => ({ key: a.key, sourceScope: a.request.sourceScope, sourceProjectSlug: a.request.sourceProjectSlug }));

const both = (slug: string) => [
  { key: 'overrideToProject', sourceScope: 'plugin', sourceProjectSlug: slug },
  { key: 'overrideToUser', sourceScope: 'plugin', sourceProjectSlug: slug },
];

describe('plugin copy menus carry the project of the listed install — RU-10.1.2 v2 verify20', () => {
  it('hook: the card\'s project, else the panel\'s', () => {
    const card = {
      scope: 'plugin', pluginKey: KEY, projectSlug: CARD, absoluteFile: '/p/hooks.json',
      event: 'Stop', groupIndex: 0, hookIndex: 0, disabledByBackup: false,
      config: { type: 'command', command: 'echo v2' }, mtime: 'm', enabled: true,
    } as unknown as HarnessHookCard;
    expect(pluginSources(hookCopyActions(card, PANEL) as never)).toEqual(both(CARD));
    expect(pluginSources(hookCopyActions({ ...card, projectSlug: undefined }, PANEL) as never)).toEqual(both(PANEL));
  });

  it('MCP: the panel\'s project', () => {
    const card = {
      name: 'srv', activeScope: 'plugin',
      sources: [{ scope: 'plugin', pluginKey: KEY, sourceFileKind: 'mcp.json', config: { command: 'srv-v2' } }],
    } as unknown as HarnessMcpCard;
    expect(pluginSources(mcpCopyActions(card, PANEL) as never)).toEqual(both(PANEL));
  });

  it('skill: the panel\'s project', () => {
    const card = {
      name: 'sk', activeScope: 'plugin',
      sources: [{ scope: 'plugin', pluginKey: KEY, absoluteRoot: '/p/skills/sk', frontmatter: { name: 'sk' }, skillMdMtime: 'm' }],
    } as unknown as HarnessSkillCard;
    expect(pluginSources(skillCopyActions(card, PANEL) as never)).toEqual(both(PANEL));
  });

  it('command: the card\'s project, else the panel\'s', () => {
    const card = {
      scope: 'plugin', pluginKey: KEY, projectSlug: CARD, relativePath: 'cmd.md',
    } as unknown as HarnessCommandCard;
    expect(pluginSources(commandCopyActions(card, PANEL) as never)).toEqual(both(CARD));
    expect(pluginSources(commandCopyActions({ ...card, projectSlug: undefined }, PANEL) as never)).toEqual(both(PANEL));
  });

  it('agent: the card\'s project, else the panel\'s', () => {
    const card = {
      scope: 'plugin', pluginKey: KEY, projectSlug: CARD, name: 'plug-agent',
    } as unknown as HarnessAgentCard;
    expect(pluginSources(agentCopyActions(card, PANEL) as never)).toEqual(both(CARD));
    expect(pluginSources(agentCopyActions({ ...card, projectSlug: undefined }, PANEL) as never)).toEqual(both(PANEL));
  });

  describe('skill lint "Fix" on a plugin card', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      useHarnessSkillStore.getState().reset();
      useHarnessLintStore.setState({ issues: [] });
    });
    afterEach(() => {
      useHarnessSkillStore.getState().reset();
      useHarnessLintStore.setState({ issues: [] });
    });

    it('copies from the install of this project', async () => {
      vi.mocked(listSkills).mockResolvedValue({
        cards: [{
          name: 'sk', description: 'skill v2', activeScope: 'plugin',
          sources: [{ scope: 'plugin', pluginKey: KEY, absoluteRoot: '/p/skills/sk', frontmatter: { name: 'sk', description: 'skill v2' }, skillMdMtime: 'm' }],
        } as HarnessSkillCard],
        malformed: [],
      });
      vi.mocked(copySkill).mockResolvedValue({ success: true, skipped: false, targetName: 'sk' } as never);
      useHarnessLintStore.setState({
        issues: [{
          ruleId: 'skill.description.missing' as LintIssue['ruleId'],
          severity: 'warn',
          cardScope: 'plugin',
          cardName: 'sk',
          cardDomain: 'skill',
          location: { kind: 'line', line: 1 },
          messageI18nKey: 'k',
        }],
      });
      await act(async () => {
        render(<MemoryRouter><SkillPanel projectSlug={PANEL} /></MemoryRouter>);
        for (let i = 0; i < 3; i += 1) await Promise.resolve();
      });
      await waitFor(() => expect(useHarnessSkillStore.getState().isLoading).toBe(false));
      fireEvent.click(screen.getByTestId('lint-fix-btn'));
      await waitFor(() => expect(copySkill).toHaveBeenCalled());
      expect(vi.mocked(copySkill).mock.calls[0][0]).toMatchObject({
        sourceScope: 'plugin',
        sourcePluginKey: KEY,
        sourceProjectSlug: PANEL,
        targetScope: 'project',
        targetProjectSlug: PANEL,
      });
    });
  });
});
