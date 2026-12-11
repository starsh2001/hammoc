/**
 * RU-10.2.1 v2 verify11 신규-A (verdict #20): the naming-duplicate rule must
 * follow the engine's plugin namespacing. The engine addresses plugin agents /
 * skills as `<plugin>:<name>` and plugin MCP servers as
 * `plugin:<plugin>:<server>`, so the same name from two DIFFERENT plugins never
 * shadows anything and must not be flagged; two declarations inside the SAME
 * plugin still collide and must be.
 */

import { describe, it, expect } from 'vitest';
import { evaluateNamingDuplicates } from '../harnessLintService.js';
import type {
  HarnessAgentCard,
  HarnessHookListResponse,
  HarnessMcpCard,
  HarnessMcpSource,
  HarnessSkillCard,
  HarnessSkillSource,
} from '@hammoc/shared';

const MTIME = '2026-12-01T00:00:00.000Z';

function noHooks(): HarnessHookListResponse {
  return {
    cardsByEvent: {
      PreToolUse: [],
      PostToolUse: [],
      Stop: [],
      SubagentStop: [],
      SessionStart: [],
      SessionEnd: [],
      UserPromptSubmit: [],
      PreCompact: [],
      Notification: [],
    },
    malformed: [],
    promptTypeSupport: 'supported',
    backupMtimeByScope: {},
  };
}

function bundle(parts: {
  skills?: HarnessSkillCard[];
  mcps?: HarnessMcpCard[];
  agents?: HarnessAgentCard[];
}) {
  return {
    skills: { cards: parts.skills ?? [], malformed: [] },
    mcps: {
      cards: parts.mcps ?? [],
      malformed: [],
      userFileKind: null,
      disableStrategy: 'flag' as const,
    },
    hooks: noHooks(),
    commands: { cards: [], malformed: [], paletteVisibleCount: 0 },
    agents: { cards: parts.agents ?? [], malformed: [] },
  };
}

function pluginAgent(name: string, pluginKey: string, file = 'agents'): HarnessAgentCard {
  return {
    scope: 'plugin',
    pluginKey,
    absoluteFile: `/cache/${pluginKey}/${file}/${name}.md`,
    name,
    description: 'agent',
    model: 'inherit',
    color: 'blue',
    toolsState: 'omitted',
    tools: [],
    hasExampleBlock: false,
    mtime: MTIME,
  } as HarnessAgentCard;
}

function pluginSkillSource(name: string, pluginKey: string): HarnessSkillSource {
  return {
    scope: 'plugin',
    pluginKey,
    absoluteRoot: `/cache/${pluginKey}/skills/${name}`,
    skillMdMtime: MTIME,
    frontmatter: { name, description: `Skill ${name}` },
  } as HarnessSkillSource;
}

function pluginMcpSource(
  pluginKey: string,
  kind: 'mcp.json' | 'plugin.json' = 'mcp.json',
): HarnessMcpSource {
  return {
    scope: 'plugin',
    pluginKey,
    absoluteFile:
      kind === 'mcp.json' ? `/cache/${pluginKey}/.mcp.json` : `/cache/${pluginKey}/.claude-plugin/plugin.json`,
    sourceFileKind: kind,
    config: { command: 'npx' },
    mtime: MTIME,
    disabledByBackup: false,
  } as HarnessMcpSource;
}

describe('naming/duplicate-across-sources — plugin namespaces (RU-10.2.1 verify11 #20)', () => {
  it('agents: same name from two different plugins is not flagged', () => {
    const issues = evaluateNamingDuplicates(
      bundle({ agents: [pluginAgent('pagent', 'review-kit@mkt'), pluginAgent('pagent', 'qa-kit@mkt')] }),
    );
    expect(issues).toHaveLength(0);
  });

  it('agents: same name twice inside ONE plugin is flagged on both cards', () => {
    const issues = evaluateNamingDuplicates(
      bundle({
        agents: [pluginAgent('pagent', 'review-kit@mkt'), pluginAgent('pagent', 'review-kit@mkt', 'extra-agents')],
      }),
    );
    expect(issues).toHaveLength(2);
    expect(issues.every((i) => i.cardScope === 'plugin' && i.cardDomain === 'agent')).toBe(true);
  });

  it('skills: one card whose plugin sources come from different plugins is not flagged', () => {
    const card: HarnessSkillCard = {
      name: 'lint',
      description: 'Skill lint',
      sources: [pluginSkillSource('lint', 'review-kit@mkt'), pluginSkillSource('lint', 'qa-kit@mkt')],
      activeScope: 'plugin',
    } as HarnessSkillCard;
    expect(evaluateNamingDuplicates(bundle({ skills: [card] }))).toHaveLength(0);
  });

  it('mcp: same server name from two different plugins is not flagged', () => {
    const card: HarnessMcpCard = {
      name: 'github',
      activeType: 'stdio',
      enabled: true,
      sources: [pluginMcpSource('review-kit@mkt'), pluginMcpSource('qa-kit@mkt')],
      activeScope: 'plugin',
    } as HarnessMcpCard;
    expect(evaluateNamingDuplicates(bundle({ mcps: [card] }))).toHaveLength(0);
  });

  it('mcp: one plugin declaring the server in both .mcp.json and plugin.json is flagged', () => {
    const card: HarnessMcpCard = {
      name: 'github',
      activeType: 'stdio',
      enabled: true,
      sources: [pluginMcpSource('review-kit@mkt', 'mcp.json'), pluginMcpSource('review-kit@mkt', 'plugin.json')],
      activeScope: 'plugin',
    } as HarnessMcpCard;
    const issues = evaluateNamingDuplicates(bundle({ mcps: [card] }));
    expect(issues).toHaveLength(2);
    expect(issues.every((i) => i.cardScope === 'plugin' && i.cardName === 'github')).toBe(true);
  });

  it('same plugin name from two marketplaces shares one engine namespace and is flagged', () => {
    // The engine namespace is the plugin NAME (`<plugin>:<name>`), not the
    // `<plugin>@<marketplace>` catalog key — mirrors command slash names.
    const issues = evaluateNamingDuplicates(
      bundle({ agents: [pluginAgent('pagent', 'kit@mkt-a'), pluginAgent('pagent', 'kit@mkt-b')] }),
    );
    expect(issues).toHaveLength(2);
  });
});
