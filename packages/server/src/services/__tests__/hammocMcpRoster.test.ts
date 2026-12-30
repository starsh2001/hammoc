/**
 * Story 61.1 (AC 1, AC 9): the grade roster and the "no answering tools" rule, checked
 * against the tool list the REAL MCP client receives (the hammocMcpEndpoint.test.ts
 * harness), plus a static read of the Hammoc MCP tool modules.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { resolveHammocToolSelection } from '@hammoc/shared';
import { HammocMcpService, HAMMOC_MCP_ROUTE } from '../hammocMcpService.js';
import { DEFAULT_HAMMOC_TOOL_TABLES } from '../../utils/hammocToolBundles.js';
import { mcpSessionRegistry } from '../../utils/mcpSessionRegistry.js';
import { HAMMOC_MCP_TOOL_GRADES, classifyHammocMcpTool } from '../../utils/mcpToolPolicy.js';
import { EVENT_COVERAGE } from '../../utils/mcpCoverage.js';

type ListedTool = { name: string; inputSchema: { required?: string[] }; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } };

const SERVICES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Names that would answer a person's card — none may ever be a Hammoc tool (hard constraint 2). */
const ANSWERING_NAME = /(^|_)(respond|response|answer|approve|approval|reply|decide|decision|resolve|grant|deny)(_|$)/;

const RETIRED = ['hammoc_queue_run', 'hammoc_queue_status', 'hammoc_queue_stop', 'hammoc_session_spawn', 'hammoc_session_wait'];

let server: Server;
let tools: ListedTool[] = [];

/**
 * The all-features selection (Story 61.3, AC 11): the standard one hides the R5 tools, which
 * would leave the roster checks below with ghosts — or with no R5 tool to check.
 */
const hammocMcpService = new HammocMcpService({
  resolveToolSelection: async () => resolveHammocToolSelection({ preset: 'all' }, undefined),
  toolTables: DEFAULT_HAMMOC_TOOL_TABLES,
  extraRegistrars: [],
});

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.post(HAMMOC_MCP_ROUTE, (req, res) => hammocMcpService.handleRequest(req, res));
  app.get(HAMMOC_MCP_ROUTE, (req, res) => hammocMcpService.handleRequest(req, res));
  app.delete(HAMMOC_MCP_ROUTE, (req, res) => hammocMcpService.handleRequest(req, res));
  const url = await new Promise<string>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}${HAMMOC_MCP_ROUTE}`);
    });
  });
  const token = mcpSessionRegistry.issueForSession('sess-roster-61-1', { projectSlug: 'p', projectPath: '/p' });
  const client = new Client({ name: 'roster-test', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  try {
    await client.connect(transport);
    tools = (await client.listTools()).tools as ListedTool[];
  } finally {
    await client.close();
    mcpSessionRegistry.revokeBySession('sess-roster-61-1');
  }
});

afterAll(() => {
  server?.close();
});

describe('grade roster over the wire (Story 61.1 AC 1)', () => {
  it('every listed tool has a grade (none ungraded)', () => {
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.map((t) => t.name).filter((n) => !HAMMOC_MCP_TOOL_GRADES.has(n))).toEqual([]);
  });

  it('every roster name is registered (no ghosts)', () => {
    const listed = new Set(tools.map((t) => t.name));
    expect([...HAMMOC_MCP_TOOL_GRADES.keys()].filter((n) => !listed.has(n))).toEqual([]);
  });

  it('readOnlyHint === true ⇔ READ_TOOLS — exactly the 78 read tools today (RU-05.1 v2 #13 confirmation status 1 + 61.3 board 2 + 61.4 project-admin 8 + ISSUE-195 project archive 2 + ISSUE-196 Codex image-cleanup preview 1 + 61.5 session-tidy 3 + 61.6 conversation flow 3 + 61.7 Git reads 3 + 61.8 runner / snippet / schedule 6 + 61.9 settings / backup 10 + 61.10 harness 12 — the output style list is R2, RU-05.4 #10 — + 61.13 methodology 4 + 61.14 harness 5 + 61.15 harness 1 + 61.11 dashboard 1)', () => {
    const hinted = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort();
    const reads = tools.filter((t) => classifyHammocMcpTool(t.name) === 'read').map((t) => t.name).sort();
    expect(hinted).toEqual(reads);
    expect(hinted).toHaveLength(78);
  });

  it('every R5 tool is destructive and requires confirm', () => {
    expect(tools.filter((x) => HAMMOC_MCP_TOOL_GRADES.get(x.name) === 'R5').length).toBeGreaterThan(0);
    for (const t of tools.filter((x) => HAMMOC_MCP_TOOL_GRADES.get(x.name) === 'R5')) {
      expect(t.annotations?.destructiveHint, t.name).toBe(true);
      expect(t.inputSchema.required ?? [], t.name).toContain('confirm');
    }
  });

  it('retired names are neither listed nor in the roster', () => {
    const listed = new Set(tools.map((t) => t.name));
    for (const name of RETIRED) {
      expect(listed.has(name), name).toBe(false);
      expect(HAMMOC_MCP_TOOL_GRADES.has(name), name).toBe(false);
    }
  });
});

describe('no tool answers a person (Story 61.1 AC 9, hard constraint 2)', () => {
  it('no listed tool carries an answering name', () => {
    expect(tools.map((t) => t.name).filter((n) => ANSWERING_NAME.test(n))).toEqual([]);
  });

  it('the answer events are a `decision` exclusion with no tool', () => {
    for (const event of ['permission:respond', 'decisions:respond']) {
      const entry = EVENT_COVERAGE[event];
      expect(entry?.excluded?.category, event).toBe('decision');
      expect(entry?.tools ?? [], event).toEqual([]);
      expect(entry?.gaps ?? [], event).toEqual([]);
    }
  });

  /**
   * What settles a parked card: websocket.ts's private resolvePendingInteraction (and the
   * name it would carry if exported), the pending-card map it reads and its callbacks'
   * settle helpers, the run-level grant an approval writes, the backup secret-input
   * card's resolve (POST /api/backup/setup-input/:sessionId/resolve → ledger.resolve), and
   * the human confirmation ledger's settle / closeForTarget (Story 64.2 — raise and read only) and
   * its interjection-release redraw (Story 64.3) and its deleted-caller close (RU-05.1 v2 #15). A tool-call / run-level card carries the call to
   * run, but only the ledger's answer runs it — no MCP module reaches that answer.
   */
  const FORBIDDEN: Array<[string, RegExp]> = [
    ['resolvePendingInteraction', /\bresolvePendingInteraction\b/],
    ['pendingPermissions', /\bpendingPermissions\b/],
    ['settleStreamPermissions', /\bsettleStreamPermissions\b/],
    ['settleRunLevelChoice', /\bsettleRunLevelChoice\b/],
    ['grantRunLevel', /\bgrantRunLevel\b/],
    ['backupSetupInputLedger.resolve', /backupSetupInputLedger\s*\.\s*resolve\b/],
    ['ledger.resolve', /\bledger\s*\.\s*resolve\s*\(/],
    ["Pick<…ledger, 'resolve'>", /Pick<typeof backupSetupInputLedger,[^>]*'resolve'/],
    ['humanConfirmationLedger.settle', /humanConfirmationLedger\s*\.\s*settle\b/],
    ['.settle(', /\.\s*settle\s*\(/],
    ['closeForTarget', /\bcloseForTarget\b/],
    ['interjectionReleased', /\binterjectionReleased\b/],
    ['forgetDeleted', /\bforgetDeleted\b/],
    ["Pick<…HumanConfirmationLedger, 'settle'>", /Pick<[^>]*HumanConfirmationLedger,[^>]*'settle'/],
  ];

  const toolModules = readdirSync(SERVICES_DIR).filter((f) => /^hammocMcp.*\.ts$/.test(f));

  it('reads the Hammoc MCP modules (registrars + grade gate)', () => {
    expect(toolModules).toContain('hammocMcpService.ts');
    expect(toolModules).toContain('hammocMcpGradeGate.ts');
  });

  it('no Hammoc MCP module imports or calls a card-settling function', () => {
    const hits = toolModules.flatMap((file) => {
      const src = readFileSync(path.join(SERVICES_DIR, file), 'utf8');
      return FORBIDDEN.filter(([, re]) => re.test(src)).map(([name]) => `${file}: ${name}`);
    });
    expect(hits).toEqual([]);
  });
});
