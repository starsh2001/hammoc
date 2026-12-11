/**
 * RU-10.2.1 v2 verify12 (verdict #20 residual): a plugin-scope lint issue must
 * say WHICH plugin it belongs to. Several plugins can each ship an item of the
 * same name, and the screen pins issues onto cards by domain + name + scope —
 * without the plugin key, one plugin's real duplicate also marked another
 * (innocent) plugin's same-name card.
 */

import { describe, it, expect } from 'vitest';
import {
  evaluateAgentToolsStandard,
  evaluateNamingDuplicates,
  evaluateParseErrors,
} from '../harnessLintService.js';
import type {
  HarnessAgentCard,
  HarnessAgentListResponse,
  HarnessHookListResponse,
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

function agents(
  cards: HarnessAgentCard[],
  malformed: HarnessAgentListResponse['malformed'] = [],
) {
  return {
    skills: { cards: [], malformed: [] },
    mcps: { cards: [], malformed: [], userFileKind: null, disableStrategy: 'flag' as const },
    hooks: noHooks(),
    commands: { cards: [], malformed: [], paletteVisibleCount: 0 },
    agents: { cards, malformed },
  };
}

function agent(
  name: string,
  scope: HarnessAgentCard['scope'],
  pluginKey?: string,
  file = 'agents',
  tools: string[] = [],
): HarnessAgentCard {
  return {
    scope,
    ...(pluginKey !== undefined ? { pluginKey } : {}),
    absoluteFile: `/cache/${pluginKey ?? scope}/${file}/${name}.md`,
    name,
    description: 'agent',
    toolsState: tools.length > 0 ? 'populated' : 'omitted',
    tools,
    hasExampleBlock: false,
    mtime: MTIME,
  } as HarnessAgentCard;
}

describe('RU-10.2.1 v2 #20 residual — plugin issues carry their plugin key', () => {
  it('the duplicate warnings of one plugin name that plugin, not another same-name plugin', () => {
    const issues = evaluateNamingDuplicates(agents([
      agent('reviewer', 'plugin', 'review-kit@mkt', 'agents'),
      agent('reviewer', 'plugin', 'review-kit@mkt', 'extra'),
      agent('reviewer', 'plugin', 'qa-kit@mkt', 'agents'),
    ]));
    expect(issues).toHaveLength(2);
    expect(issues.map((i) => i.pluginKey)).toEqual(['review-kit@mkt', 'review-kit@mkt']);
  });

  it('each issue keeps its own key when one namespace spans two marketplaces', () => {
    const issues = evaluateNamingDuplicates(agents([
      agent('reviewer', 'plugin', 'review-kit@mkt-a'),
      agent('reviewer', 'plugin', 'review-kit@mkt-b'),
    ]));
    expect(issues.map((i) => i.pluginKey).sort()).toEqual(['review-kit@mkt-a', 'review-kit@mkt-b']);
  });

  it('per-card rules and parse errors on plugin items carry the key too', () => {
    const toolIssues = evaluateAgentToolsStandard(
      agents([agent('reviewer', 'plugin', 'qa-kit@mkt', 'agents', ['NotATool'])]).agents,
    );
    expect(toolIssues).toHaveLength(1);
    expect(toolIssues[0].pluginKey).toBe('qa-kit@mkt');

    const parseIssues = evaluateParseErrors(agents([], [{
      scope: 'plugin',
      pluginKey: 'qa-kit@mkt',
      absoluteFile: '/cache/qa-kit/agents/broken.md',
      reason: 'invalid-frontmatter',
    } as HarnessAgentListResponse['malformed'][number]]));
    expect(parseIssues).toHaveLength(1);
    expect(parseIssues[0].pluginKey).toBe('qa-kit@mkt');
  });

  it('non-plugin issues have no plugin key', () => {
    const issues = evaluateNamingDuplicates(agents([
      agent('dev', 'project', undefined, 'a'),
      agent('dev', 'project', undefined, 'b'),
    ]));
    expect(issues).toHaveLength(2);
    for (const i of issues) expect('pluginKey' in i).toBe(false);
  });
});
