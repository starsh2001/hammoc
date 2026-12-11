/**
 * RU-05.1 v2 #1: a run level picked on a launch's approval card is bound to THAT call when it
 * arrives at the Hammoc MCP endpoint — before the MCP SDK validates it. Driven by the real MCP
 * SDK client over loopback HTTP: a call the SDK ends before any handler runs (input that fails
 * the schema, a tool disabled by its bundle) used to leave its pick queued for the
 * conversation's next launch.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { resolveHammocToolSelection, type HammocToolSelection } from '@hammoc/shared';
import { HammocMcpService, HAMMOC_MCP_ROUTE } from '../hammocMcpService.js';
import { DEFAULT_HAMMOC_TOOL_TABLES } from '../../utils/hammocToolBundles.js';
import { mcpSessionRegistry } from '../../utils/mcpSessionRegistry.js';
import { grantRunLevel, resetRunLevelGrants, runLevelGrantCall, takeRunLevelGrant } from '../../utils/runLevelGrants.js';

const selections = new Map<string, HammocToolSelection>();
const service = new HammocMcpService({
  resolveToolSelection: async (ctx) => resolveHammocToolSelection(ctx?.projectSlug ? selections.get(ctx.projectSlug) : undefined, undefined),
  toolTables: DEFAULT_HAMMOC_TOOL_TABLES,
  extraRegistrars: [],
});
let server: Server;
let url: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  for (const m of ['post', 'get', 'delete'] as const) app[m](HAMMOC_MCP_ROUTE, (req, res) => service.handleRequest(req, res));
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${HAMMOC_MCP_ROUTE}`;
      resolve();
    });
  });
});
afterAll(() => { server?.close(); });
afterEach(() => resetRunLevelGrants());

async function connect(sessionId: string, projectSlug: string) {
  const token = mcpSessionRegistry.issueForSession(sessionId, { projectSlug });
  const client = new Client({ name: 'ru051v2-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return { client, close: async () => { await client.close(); mcpSessionRegistry.revokeBySession(sessionId); } };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? '');

describe('RU-05.1 v2 #1 — a run-level pick is bound to its call on arrival', () => {
  it('a launch whose input fails the schema uses up its pick; the next approval is the only one left', async () => {
    selections.set('p-schema', { preset: 'all' });
    const c = await connect('rl-schema', 'p-schema');
    try {
      grantRunLevel('rl-schema', 'bypassPermissions');
      // `args` must be an object — the SDK refuses before the handler (and before any wrapper).
      const res = await c.client.callTool({ name: 'hammoc_runner_spawn', arguments: { source: 'return 1;', args: 'not-an-object' } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/Input validation error/);
      // The person now picks Auto for the corrected call: that is the only pick there is.
      grantRunLevel('rl-schema', 'auto');
      expect(takeRunLevelGrant('rl-schema')).toBe('auto');
      expect(takeRunLevelGrant('rl-schema')).toBeUndefined();
    } finally { await c.close(); }
  });

  it('a launch to a tool its bundle disabled uses up its pick', async () => {
    selections.set('p-disabled', { preset: 'all' });
    const c = await connect('rl-disabled', 'p-disabled');
    try {
      selections.set('p-disabled', { preset: 'custom', bundles: ['status-read'], allowIrreversible: false });
      await service.refreshToolVisibility();
      grantRunLevel('rl-disabled', 'bypassPermissions');
      const res = await c.client.callTool({ name: 'hammoc_runner_spawn', arguments: { source: 'return 1;' } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/disabled/);
      expect(takeRunLevelGrant('rl-disabled')).toBeUndefined();
    } finally { await c.close(); }
  });

  it('a call that launches nothing claims no pick', async () => {
    selections.set('p-other', { preset: 'all' });
    const c = await connect('rl-other', 'p-other');
    try {
      grantRunLevel('rl-other', 'auto');
      await c.client.callTool({ name: 'hammoc_snippet_list', arguments: {} });
      expect(takeRunLevelGrant('rl-other')).toBe('auto');
    } finally { await c.close(); }
  });

  it("SR-B v2 #23: a pick approved for one launch is not claimed by a different launch of the conversation", async () => {
    // The approved call never arrived (its request failed, the turn was stopped); a later launch
    // an "always allow" rule let through with no card used to take its Bypass.
    selections.set('p-bound', { preset: 'all' });
    const c = await connect('rl-bound', 'p-bound');
    try {
      grantRunLevel('rl-bound', 'bypassPermissions', Date.now(), runLevelGrantCall('mcp__hammoc__hammoc_runner_spawn', { scriptName: 'approved-one' }));
      await c.client.callTool({ name: 'hammoc_runner_spawn', arguments: { scriptName: 'other-one' } });
      // The pick is still waiting for its own call — the other launch did not take it.
      expect(takeRunLevelGrant('rl-bound')).toBe('bypassPermissions');
    } finally { await c.close(); }
  });
});
