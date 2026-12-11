/**
 * RU-10.2.1 v2 regressions for the harness lint: #15 PATH lookups must not
 * block the event loop (async, one per distinct command), #16 current engine
 * built-ins are standard agent tools.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as serverPathResolver from '../../utils/serverPathResolver.js';
import { evaluateAgentToolsStandard, evaluateMcpCommandOnPath } from '../harnessLintService.js';
import type { HarnessAgentListResponse, HarnessMcpListResponse } from '@hammoc/shared';

function mcps(commands: string[]): HarnessMcpListResponse {
  return {
    cards: commands.map((command, i) => ({
      name: `s${i}`,
      activeScope: 'project',
      sources: [{ scope: 'project', config: { type: 'stdio', command } }],
    })),
    malformed: [],
    userFileKind: null,
    disableStrategy: 'flag',
  } as unknown as HarnessMcpListResponse;
}

describe('harnessLintService — RU-10.2.1 v2', () => {
  afterEach(() => vi.restoreAllMocks());

  it('#15 resolves PATH asynchronously, once per distinct command', async () => {
    const sync = vi.spyOn(serverPathResolver, 'resolveCommandOnServerPath');
    const lookup = vi
      .spyOn(serverPathResolver, 'resolveCommandOnServerPathAsync')
      .mockResolvedValue({ resolved: null });
    const issues = await evaluateMcpCommandOnPath(mcps(['npx', 'npx', 'npx', 'uvx']));
    expect(sync).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(issues).toHaveLength(4);
  });

  it('#16 current engine built-ins (Skill, ToolSearch, Monitor, AskUserQuestion) are standard', () => {
    const agents = {
      cards: [
        {
          name: 'a',
          scope: 'project',
          toolsState: 'populated',
          tools: ['Read', 'Skill', 'ToolSearch', 'Monitor', 'AskUserQuestion', 'MultiEdit'],
        },
      ],
      malformed: [],
    } as unknown as HarnessAgentListResponse;
    expect(evaluateAgentToolsStandard(agents)).toEqual([]);
  });
});
