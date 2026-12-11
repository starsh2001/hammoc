/**
 * RU-10.2.1 v2 verify13 (new-A): the command naming-duplicate rule must carry
 * each plugin card's own key, like every other plugin-scope issue. The screen
 * pins a plugin issue onto a plugin card only when the keys match, so a
 * keyless command warning dropped the marker from both cards of a real
 * collision (the same plugin installed from two marketplaces — both ship
 * `/kit:foo` and one silently wins).
 */

import { describe, it, expect } from 'vitest';
import { evaluateNamingDuplicates } from '../harnessLintService.js';
import type { HarnessCommandCard, HarnessHookListResponse } from '@hammoc/shared';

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

function commands(cards: HarnessCommandCard[]) {
  return {
    skills: { cards: [], malformed: [] },
    mcps: { cards: [], malformed: [], userFileKind: null, disableStrategy: 'flag' as const },
    hooks: noHooks(),
    commands: { cards, malformed: [], paletteVisibleCount: cards.length },
    agents: { cards: [], malformed: [] },
  };
}

function command(
  slashName: string,
  scope: HarnessCommandCard['scope'],
  pluginKey?: string,
): HarnessCommandCard {
  return {
    scope,
    ...(pluginKey !== undefined ? { pluginKey } : {}),
    absoluteFile: `/cache/${pluginKey ?? scope}/commands/foo.md`,
    relativePath: 'foo.md',
    slashName,
    frontmatter: {},
    tokens: {
      usesPositionalArgs: false,
      usesArgumentsAll: false,
      usesFileRefs: false,
      usesBashExec: false,
      usesPluginRoot: false,
    },
    mtime: '2026-12-01T00:00:00.000Z',
    isBmadMirror: false,
  } as HarnessCommandCard;
}

describe('RU-10.2.1 v2 verify13 new-A — command duplicate issues carry their plugin key', () => {
  it('each duplicate of a namespace spanning two marketplaces names its own card', () => {
    const issues = evaluateNamingDuplicates(commands([
      command('/kit:foo', 'plugin', 'kit@m1'),
      command('/kit:foo', 'plugin', 'kit@m2'),
    ]));
    expect(issues).toHaveLength(2);
    expect(issues.map((i) => i.cardDomain)).toEqual(['command', 'command']);
    expect(issues.map((i) => i.pluginKey)).toEqual(['kit@m1', 'kit@m2']);
  });

  it('non-plugin command duplicates still carry no plugin key', () => {
    const issues = evaluateNamingDuplicates(commands([
      command('/foo', 'project'),
      command('/foo', 'project'),
    ]));
    expect(issues).toHaveLength(2);
    expect(issues.every((i) => !('pluginKey' in i))).toBe(true);
  });
});
