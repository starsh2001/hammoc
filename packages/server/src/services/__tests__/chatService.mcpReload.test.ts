import { describe, it, expect, vi } from 'vitest';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { ChatService } from '../chatService.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
vi.mock('../backgroundTaskService.js', () => ({
  backgroundTaskService: {
    engineProcessExists: vi.fn(() => true),
    engineStillRunning: vi.fn(async () => true),
  },
}));

// ISSUE-192: "reload MCP" on a live query. Measured against the real engine (0.3.322): a
// setMcpServers payload replaces the host's whole dynamic set — an omitted host server is removed.
const HAMMOC: McpServerConfig = { type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer t' } };
const CF: McpServerConfig = { type: 'http', url: 'https://mcp.cloudflare.com/mcp' };
const RUNWAY: McpServerConfig = { type: 'http', url: 'https://mcp.runwayml.com/mcp' };

type Status = { name: string; status: string; tools?: { name: string }[]; error?: string };

function engineWith(statuses: Status[][], host: Record<string, McpServerConfig> = { hammoc: HAMMOC }) {
  let call = 0;
  const query = {
    mcpServerStatus: vi.fn(async () => statuses[Math.min(call++, statuses.length - 1)]),
    // Like the real engine (measured on 0.3.357 in the 2.0.2 integration run): the first payload
    // counts the host's own servers as added too, since they came from the start options.
    setMcpServers: vi.fn(async (servers: Record<string, McpServerConfig>) => ({
      added: Object.keys(servers),
      removed: [] as string[],
      errors: {} as Record<string, string>,
    })),
    reconnectMcpServer: vi.fn(async () => undefined),
  };
  const svc = new ChatService({ workingDirectory: '/proj' });
  const internals = svc as unknown as { currentQuery: unknown; hostMcpServers: Record<string, McpServerConfig> };
  internals.currentQuery = query;
  internals.hostMcpServers = host;
  return { svc, query };
}

describe('ChatService.reloadMcpServers (ISSUE-192)', () => {
  it('resolves null when no query is live', async () => {
    expect(await new ChatService().reloadMcpServers({ cloudflare: CF })).toBeNull();
  });

  it('attaches a server the engine did not load, always re-sending the host server, and leaves engine-loaded ones out', async () => {
    const before: Status[] = [
      { name: 'hammoc', status: 'connected' },
      { name: 'runway', status: 'connected', tools: [{ name: 'a' }] },
    ];
    const after: Status[] = [...before, { name: 'cloudflare', status: 'connected', tools: [{ name: 'x' }, { name: 'y' }] }];
    const { svc, query } = engineWith([before, after]);
    const r = await svc.reloadMcpServers({ runway: RUNWAY, cloudflare: CF });
    // runway was loaded by the engine itself — naming it would make it the host's.
    expect(query.setMcpServers).toHaveBeenCalledWith({ cloudflare: CF, hammoc: HAMMOC });
    expect(r).toMatchObject({ outcome: 'reloaded', added: ['cloudflare'], reconnected: [] });
    // The host's own server is not reported.
    expect(r!.servers).toEqual([
      { name: 'runway', status: 'connected', tools: 1 },
      { name: 'cloudflare', status: 'connected', tools: 2 },
    ]);
  });

  it('re-sends what an earlier reload attached, and drops it once the settings no longer list it', async () => {
    const withCf: Status[] = [{ name: 'hammoc', status: 'connected' }, { name: 'cloudflare', status: 'connected' }];
    const { svc, query } = engineWith([[{ name: 'hammoc', status: 'connected' }], withCf, withCf, withCf]);
    await svc.reloadMcpServers({ cloudflare: CF });
    await svc.reloadMcpServers({ cloudflare: CF });
    // Still the host's: re-sent, not mistaken for one the engine loaded itself.
    expect(query.setMcpServers).toHaveBeenLastCalledWith({ cloudflare: CF, hammoc: HAMMOC });
    await svc.reloadMcpServers({});
    expect(query.setMcpServers).toHaveBeenLastCalledWith({ hammoc: HAMMOC });
  });

  it('reconnects engine-loaded servers that failed or needed a login, and reports the ones that came up', async () => {
    const before: Status[] = [
      { name: 'hammoc', status: 'connected' },
      { name: 'suno', status: 'needs-auth' },
      { name: 'broken', status: 'failed', error: 'spawn ENOENT' },
      { name: 'ok', status: 'connected' },
    ];
    const after: Status[] = [
      { name: 'hammoc', status: 'connected' },
      { name: 'suno', status: 'connected' },
      { name: 'broken', status: 'failed', error: 'spawn ENOENT' },
      { name: 'ok', status: 'connected' },
    ];
    const { svc, query } = engineWith([before, after]);
    query.reconnectMcpServer.mockImplementation(async (name: string) => {
      if (name === 'broken') throw new Error('spawn ENOENT');
    });
    const r = await svc.reloadMcpServers({});
    expect(query.reconnectMcpServer.mock.calls.map(([n]) => n).sort()).toEqual(['broken', 'suno']);
    expect(r!.reconnected).toEqual(['suno']);
    expect(r!.servers.find((s) => s.name === 'broken')).toEqual({ name: 'broken', status: 'failed', error: 'spawn ENOENT' });
  });
});
