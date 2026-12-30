/**
 * Story 40.1: Hammoc MCP server service (Epic 40 foundation / feasibility gate).
 *
 * Mounts a streamable-HTTP MCP endpoint on the EXISTING Hammoc server process (no new
 * process, no new port — Hard Constraint 1) and exposes a single read-only tool,
 * `hammoc_snippet_list`, as a thin wrapper over `snippetService.list`. The endpoint is
 * the plumbing the Epic-40 side-effect tools (chain / session / runner, 40.2+) reuse —
 * this gate proved the session-binding roundtrip works on real engines.
 *
 * Transport choice (Task 1 spike — recorded because `feedback_sdk_verify` forbids
 * spec assumptions): STATEFUL StreamableHTTPServerTransport (`sessionIdGenerator` set), one
 * transport + one McpServer per MCP session, SSE responses. Stateful is the canonical,
 * full-lifecycle path a spec-complete client (the Claude engine's MCP client) follows —
 * initialize → `mcp-session-id` → subsequent requests → optional GET SSE → DELETE. It
 * maximizes the odds the real SDK/CLI probe connects. `express.json()` is global
 * (app.ts:101) so every request arrives pre-parsed; `handleRequest(req, res, req.body)`
 * accepts that pre-parsed body as its third argument — the documented body-parser seam.
 *
 * Session binding (AC2c / AC3): the guard runs on EVERY request (loopback + opaque token,
 * `authorizeMcpRequest`). On success the resolved Hammoc context is attached to `req.auth`
 * (AuthInfo) so it reaches the tool handler as `extra.authInfo.extra.hammoc` — the
 * SDK-blessed "validated token → request handler" channel. Binding is therefore per-request,
 * which stays correct even across an SDK re-key (the registry mirror moves the mapping).
 */

import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { Request, Response } from 'express';
import type { HarnessPluginManifest } from '@hammoc/shared';
import { getUserHarnessRoot } from '../utils/harnessPaths.js';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { config } from '../config/index.js';
import { extractRequestIP, hasForwardingHeaders } from '../utils/networkUtils.js';
import {
  authorizeMcpRequest,
  contextFromExtra,
  mcpSessionRegistry,
  parseBearerToken,
  type McpSessionContext,
} from '../utils/mcpSessionRegistry.js';
import { resolveHammocToolSelection, type ResolvedHammocTools } from '@hammoc/shared';
import {
  bundleOfTool,
  DEFAULT_HAMMOC_TOOL_TABLES,
  isHammocToolVisible,
  type HammocToolTables,
} from '../utils/hammocToolBundles.js';
import {
  CROSS_PROJECT_NOTICE,
  HAMMOC_MCP_PREFIX,
  RUNNER_LAUNCH_TOOL_NAMES,
  mcpToolError,
  toolResult,
  type McpToolErrorResult,
} from '../utils/mcpToolPolicy.js';
import { claimRunLevelGrant, runLevelCallKey, runLevelCallKeyOf, runLevelGrantCall, takeRunLevelGrant } from '../utils/runLevelGrants.js';
import { projectService } from './projectService.js';
import { preferencesService } from './preferencesService.js';
import { snippetService } from './snippetService.js';
import { registerChainSnippetTools, resolveSnippetProject, SNIPPET_PROJECT_ARG_DESCRIPTION } from './hammocMcpChainSnippetTools.js';
import { registerSessionTools } from './hammocMcpSessionTools.js';
import { registerProjectTools } from './hammocMcpProjectTools.js';
import { registerScheduleTools } from './hammocMcpScheduleTools.js';
import { registerRunnerTools } from './hammocMcpRunnerTools.js';
import { registerProjectAskTools } from './hammocMcpProjectAskTools.js';
import { registerProjectRelocateTools } from './hammocMcpProjectRelocateTools.js';
import { registerBackupTools } from './hammocMcpBackupTools.js';
import { registerDashboardStatusTool, registerOverviewTools } from './hammocMcpOverviewTools.js';
import { registerConfirmationStatusTool } from './hammocMcpGradeGate.js';
import { registerBoardTools } from './hammocMcpBoardTools.js';
import { registerMethodologyTools } from './hammocMcpMethodologyTools.js';
import { registerProjectAdminTools } from './hammocMcpProjectAdminTools.js';
import { registerSessionTidyTools } from './hammocMcpSessionTidyTools.js';
import { registerConversationFlowTools } from './hammocMcpConversationFlowTools.js';
import { registerGitReadTools } from './hammocMcpGitReadTools.js';
import { registerRunnerAssetTools } from './hammocMcpRunnerAssetTools.js';
import { registerSnippetScheduleTools } from './hammocMcpSnippetScheduleTools.js';
import { registerSettingsTools } from './hammocMcpSettingsTools.js';
import { registerAccountEngineTools } from './hammocMcpAccountEngineTools.js';
import { registerBackupAdminTools } from './hammocMcpBackupAdminTools.js';
import { registerHarnessReadTools } from './hammocMcpHarnessTools.js';
import { registerHarnessWriteTools } from './hammocMcpHarnessWriteTools.js';
import { registerHarnessCodeReadTools } from './hammocMcpHarnessCodeTools.js';
import { registerHarnessCodeWriteTools } from './hammocMcpHarnessCodeWriteTools.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('hammocMcp');
const bundleLog = createLogger('hammocMcpBundles');

/** MCP server name (also the plugin id — AC4 manifest). */
export const HAMMOC_MCP_SERVER_NAME = 'hammoc';
/** Sole tool exposed at the 40.1 gate — read-only, zero side effects. */
export const HAMMOC_SNIPPET_LIST_TOOL = 'hammoc_snippet_list';
/** Route the endpoint mounts at (single path — GET/POST/DELETE all land here). */
export const HAMMOC_MCP_ROUTE = '/mcp';

/**
 * Loopback URL an engine's MCP client dials. Scheme mirrors the server's own transport
 * (index.ts `loadTlsCerts`: HTTPS iff `~/.hammoc/{key,cert}.pem` exist, else HTTP) so the
 * client reaches the same listener. NOTE: an HTTPS deployment with a self-signed local cert
 * may require the engine's fetch to trust it — the owner's setup terminates TLS at a proxy
 * and runs HTTP on loopback (config comments), which is the gate's tested path.
 */
let cachedScheme: 'http' | 'https' | undefined;
function serverScheme(): 'http' | 'https' {
  if (cachedScheme) return cachedScheme;
  const home = os.homedir();
  const hasTls =
    existsSync(path.join(home, '.hammoc', 'key.pem')) && existsSync(path.join(home, '.hammoc', 'cert.pem'));
  cachedScheme = hasTls ? 'https' : 'http';
  return cachedScheme;
}

/**
 * This server's own loopback origin (`http(s)://127.0.0.1:<port>`) — the MCP endpoint below and
 * the G2 accessory module's REST/socket client (ISSUE-193) both dial it.
 */
export function serverLoopbackOrigin(): string {
  return `${serverScheme()}://127.0.0.1:${config.server.port}`;
}

/** Absolute loopback endpoint URL for runtime MCP injection (SDK `mcpServers` / CLI `--mcp-config`). */
export function hammocMcpEndpointUrl(): string {
  return `${serverLoopbackOrigin()}${HAMMOC_MCP_ROUTE}`;
}

/**
 * Idle threshold for orphaned MCP transports (Story 40.2 Task 7). Generous by design: a live
 * resident session refreshes on every MCP request, and a graceful engine close sends DELETE
 * (`onclose` cleans up immediately), so this only reaps transports frozen by a CRASH — an engine
 * that died without a DELETE. Longer than any realistic gap between a live session's MCP calls, so
 * a still-alive session is never swept out from under itself.
 */
export const MCP_TRANSPORT_IDLE_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Story 61.2: the refusal a tool call gets when the calling project's tool bundles hide that
 * tool — returned before the handler runs (hard constraint 11). Seen when the engine still
 * holds an older tool list; a call to a tool already disabled in this MCP session gets the
 * SDK's own "Tool … disabled" error instead (SM decision 4).
 */
export function hammocToolRefusal(toolName: string, bundle: string | undefined, irreversibleOnly: boolean): string {
  const where = 'A person turns it on in Harness Workbench › MCP › Hammoc built-in tools (Hami: Hami settings).';
  if (!bundle) return `The Hammoc tool "${toolName}" belongs to no tool bundle, so it is off. ${where}`;
  if (irreversibleOnly) {
    return `The Hammoc tool "${toolName}" is off in this project: it makes changes that are hard to undo, and "Allow changes that are hard to undo" is off (bundle "${bundle}"). ${where}`;
  }
  return `The Hammoc tool "${toolName}" is off in this project: its tool bundle "${bundle}" is not enabled. ${where}`;
}

/** Seams of the tool-bundle boundary (Story 61.2) — defaults read the real settings and tables. */
export interface HammocMcpServiceDeps {
  /** The caller's effective selection: its project's value → the global default → standard. */
  resolveToolSelection: (ctx: McpSessionContext | undefined) => Promise<ResolvedHammocTools>;
  /** Tool → bundle (ledger) and tool → grade (roster). */
  toolTables: HammocToolTables;
  /** Test seam: registrations after the real ones (e.g. a fake R5 tool). Empty in production. */
  extraRegistrars: ReadonlyArray<(server: McpServer) => void>;
}

/**
 * Read per call (no cache): two small JSON reads, and a value changed outside the server
 * (another process, a hand edit) is honored on the very next call instead of being held stale.
 * A session with no project uses the global default (AC 4). Settings reads never throw — a
 * missing or broken file reads as unset — so the boundary falls back along the chain.
 */
async function resolveToolSelectionFromSettings(ctx: McpSessionContext | undefined): Promise<ResolvedHammocTools> {
  const prefs = await preferencesService.getEffectivePreferences();
  let projectValue: unknown;
  if (ctx?.projectSlug) {
    const projectPath = ctx.projectPath ?? (await projectService.resolveProjectPath(ctx.projectSlug));
    if (projectPath) projectValue = (await projectService.readProjectSettings(projectPath)).hammocToolsOverride;
  }
  return resolveHammocToolSelection(projectValue, prefs.hammocToolsDefault);
}

function defaultDeps(): HammocMcpServiceDeps {
  return { resolveToolSelection: resolveToolSelectionFromSettings, toolTables: DEFAULT_HAMMOC_TOOL_TABLES, extraRegistrars: [] };
}

/**
 * RU-05.1 v2 #1: every runner launch call in this request body claims its approval card's run
 * level HERE, before the MCP SDK sees it — the SDK ends a call to a disabled tool or with input
 * that fails the schema without running any handler, and a pick left queued would then serve
 * the conversation's next launch. The launch handler takes only its own call's claim.
 */
function claimLaunchRunLevels(hammocSessionId: string, mcpSessionId: string, body: unknown): void {
  for (const message of Array.isArray(body) ? body : [body]) {
    if (!message || typeof message !== 'object') continue;
    const { method, id, params } = message as { method?: unknown; id?: unknown; params?: { name?: unknown; arguments?: unknown } };
    if (method !== 'tools/call' || typeof params?.name !== 'string') continue;
    const toolName = `${HAMMOC_MCP_PREFIX}${params.name}`;
    if (!RUNNER_LAUNCH_TOOL_NAMES.has(toolName)) continue;
    const callKey = runLevelCallKey(mcpSessionId, typeof id === 'string' || typeof id === 'number' ? id : undefined);
    // Only a pick approved for this very call (SR-B v2 #23).
    if (callKey) claimRunLevelGrant(hammocSessionId, callKey, Date.now(), runLevelGrantCall(toolName, params.arguments));
  }
}

/** One MCP session's registered tools by name, and the latest caller context. */
interface McpSessionEntry {
  tools: Map<string, RegisteredTool>;
  context: McpSessionContext;
}

export class HammocMcpService {
  /** mcp-session-id → transport (stateful routing). One McpServer is connected per transport. */
  private readonly transports = new Map<string, StreamableHTTPServerTransport>();
  /** mcp-session-id → last-activity ms. Drives the idle sweep of crash-orphaned transports. */
  private readonly transportLastSeen = new Map<string, number>();
  /** mcp-session-id → its tools + caller context, for re-matching visibility (Story 61.2). */
  private readonly sessions = new Map<string, McpSessionEntry>();

  constructor(private readonly deps: HammocMcpServiceDeps = defaultDeps()) {}

  /**
   * Story 61.2: route every registration on this server through the bundle boundary. Each
   * handler is wrapped to re-judge visibility with the caller's CURRENT selection before it
   * runs, and each `RegisteredTool` is collected by name for list filtering. The registrars
   * and `registerGradedTool` receive this same server and stay untouched (SM decision 3).
   */
  private guardRegistrations(server: McpServer, tools: Map<string, RegisteredTool>): void {
    const register = server.registerTool.bind(server) as (...args: unknown[]) => RegisteredTool;
    const guarded = (name: string, toolConfig: unknown, handler: (...args: unknown[]) => unknown): RegisteredTool => {
      const wrapped = async (...args: unknown[]) => {
        // The SDK passes `extra` last: (args, extra) with an input schema, (extra) without.
        const extra = args[args.length - 1] as Parameters<typeof contextFromExtra>[0];
        const ctx = contextFromExtra(extra);
        const refusal = await this.refusalFor(name, ctx);
        if (refusal) {
          // A refused launch still uses up the run level picked on its approval card, so the
          // pick never serves the conversation's next launch (the grade gate's rule, QA MCP-612-4).
          if (ctx?.sessionId && RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}${name}`)) {
            takeRunLevelGrant(ctx.sessionId, runLevelCallKeyOf(extra));
          }
          return refusal;
        }
        return handler(...args);
      };
      const tool = register(name, toolConfig, wrapped);
      tools.set(name, tool);
      return tool;
    };
    (server as unknown as { registerTool: unknown }).registerTool = guarded;
  }

  /** The refusal for a call the caller's selection hides, or undefined when the tool may run. */
  private async refusalFor(toolName: string, ctx: McpSessionContext | undefined): Promise<McpToolErrorResult | undefined> {
    const selection = await this.deps.resolveToolSelection(ctx);
    if (isHammocToolVisible(toolName, selection, this.deps.toolTables)) return undefined;
    const bundle = bundleOfTool(toolName, this.deps.toolTables);
    const irreversibleOnly = !!bundle && selection.bundles.includes(bundle);
    bundleLog.debug(`refused ${toolName} (bundle ${bundle ?? 'none'}${irreversibleOnly ? ', irreversible switch off' : ''})`);
    return mcpToolError(hammocToolRefusal(toolName, bundle, irreversibleOnly));
  }

  /** Enable exactly the tools the selection shows (flips only what changed — each flip notifies). */
  private applyVisibility(tools: Map<string, RegisteredTool>, selection: ResolvedHammocTools): void {
    for (const [name, tool] of tools) {
      const visible = isHammocToolVisible(name, selection, this.deps.toolTables);
      if (tool.enabled === visible) continue;
      if (visible) tool.enable();
      else tool.disable();
    }
  }

  /**
   * Story 61.2 (AC 6): re-match every live MCP session's visible tools to the current settings.
   * Called after a project's or the global tool-bundle value is written. Recomputes all sessions
   * (a global change reaches every project; the count is small and the work is in memory). The
   * SDK sends `notifications/tools/list_changed` to each connected client whose list changed.
   * Never throws — a failed session is logged, and its calls stay guarded by the handler check.
   */
  async refreshToolVisibility(): Promise<void> {
    for (const [mcpSid, entry] of [...this.sessions]) {
      try {
        this.applyVisibility(entry.tools, await this.deps.resolveToolSelection(entry.context));
      } catch (err) {
        bundleLog.warn(`tool visibility refresh failed for ${mcpSid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private forgetSession(mcpSid: string): void {
    this.transports.delete(mcpSid);
    this.transportLastSeen.delete(mcpSid);
    this.sessions.delete(mcpSid);
  }

  /**
   * Build a fresh McpServer with the Hammoc tools registered. One instance per MCP session;
   * the tool closures read their per-request Hammoc context from `extra.authInfo`, so a single
   * registration serves every turn without capturing a stale session identity. Every
   * registration goes through the tool-bundle boundary (Story 61.2), collected into `tools`.
   */
  private buildServer(tools: Map<string, RegisteredTool>): McpServer {
    const server = new McpServer({ name: HAMMOC_MCP_SERVER_NAME, version: config.pkg.version });
    this.guardRegistrations(server, tools);

    server.registerTool(
      HAMMOC_SNIPPET_LIST_TOOL,
      {
        title: 'List Hammoc snippets',
        description:
          "List the reusable %-snippets of a Hammoc project — the calling session's project, or the one " +
          '`projectSlug` names — with the user and bundled scopes. `projectSlug` in the result says whose ' +
          'project scope was listed (absent when the session is bound to no project: user and bundled only).',
        inputSchema: {
          projectSlug: z.string().optional().describe(SNIPPET_PROJECT_ARG_DESCRIPTION),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args: { projectSlug?: string }, extra) => {
        const ctx = contextFromExtra(extra);
        // RU-05.1 v2 #12: the project scope is the one `projectSlug` names (resolved like every
        // other tool's), else the calling session's; user + bundled scopes are always listed.
        const where = await resolveSnippetProject(ctx, { resolveProjectBySlug: (slug) => projectService.resolveProjectInfo(slug) }, args.projectSlug);
        if (!where.ok) return where.error;
        const project = where.project;
        const result = await snippetService.list({ projectSlug: project?.projectSlug });
        return toolResult(
          project
            ? `${result.snippets.length} snippet(s): project "${project.projectSlug}", user and bundled scopes.`
            : `${result.snippets.length} snippet(s): user and bundled scopes (this session is bound to no project).`,
          {
            ...(project ? { projectSlug: project.projectSlug } : {}),
            snippets: result.snippets,
            ...(project?.cross ? { notice: CROSS_PROJECT_NOTICE } : {}),
          },
        );
      },
    );

    // (Story 55.5: the 40.3 queue-runner registrar — hammoc_queue_run/status/stop —
    // retired with the queue system; runner tools below are the orchestration surface.)

    // Story 40.4: chain push + snippet read/inject/create — second domain registrar.
    registerChainSnippetTools(server);

    // Story 40.5: session list/summarize/status/history/usage/stop + usage_status +
    // task_list — third domain registrar (session observation; the spawn/wait
    // orchestration pair retired in 55.5).
    registerSessionTools(server);

    // Project/session MCP surface expansion: project list/register — fourth registrar
    // (+ Story 58.1 project_asset_list, the cross-project asset map).
    registerProjectTools(server);

    // Story 50.2: prompt-schedule reservations (create/list/cancel) — fifth domain
    // registrar, a thin entrance to the 50.1 ledger.
    registerScheduleTools(server);

    // Story 55.1: runner-instance orchestration (spawn/list/status/wait/stop/dry_run) —
    // sixth domain registrar, thin adapters over the script-runner hub surface
    // (+ Story 60.3 session_start, a new conversation as a one-step run).
    registerRunnerTools(server);

    // Story 58.2: cross-project query (project_ask) — seventh domain registrar, a
    // runner adapter (ad-hoc plan-session instance, synchronous settle wait).
    registerProjectAskTools(server);

    // Story BS-35: project relocation (project_relocate) — eighth domain registrar, its own
    // file so the project registrar's catalog stays as it was. With the 40.1 snippet_list
    // above, the surface was 27 tools then.
    registerProjectRelocateTools(server);

    // Story BS-39: backup setup assistant (status/install/set_destination/verify/
    // request_input/configure/run) — ninth domain registrar.
    registerBackupTools(server);

    // Story 60.3: cross-project overview (hammoc_overview) — tenth domain registrar,
    // its own file (it gathers sessions, runs and waiting cards). With Story 60.3's
    // hammoc_session_start in the runner registrar, these are the 36 tools that predate
    // Epic 61 (`existing` in the roster). Every registrar below is graded (Story 61.1); the
    // roster (utils/mcpToolPolicy.ts HAMMOC_MCP_TOOL_GRADES) is the full count.
    registerOverviewTools(server);

    // Story 61.11: the dashboard's per-project counts (hammoc_dashboard_status — `status-read`),
    // in the overview's file (the same status-read area).
    registerDashboardStatusTool(server);

    // RU-05.1 v2 #13: how a confirmation card ended, by the card id its raising result carries
    // (hammoc_confirmation_status — `status-read`), beside the gate that raises the cards.
    registerConfirmationStatusTool(server);

    // Story 61.3: the project board (list / issue read / create / update / story status /
    // card action / issue delete / attachment delete / migrate) — the first graded registrar.
    registerBoardTools(server);

    // Story 61.4: project management (path check / folder browse / methodology options /
    // settings read & change / instructions preview / commands / methodology install, preview &
    // switch / delete / relocation history & backup delete) — the `project-admin` bundle.
    registerProjectAdminTools(server);

    // Story 61.5: session tidy (export / task output & stop / queue list, reorder, remove,
    // clear / rename / pin / mark read / delete / phantom cleanup) — the `session-tidy` bundle —
    // and another conversation's permission mode (`conversation-flow`).
    registerSessionTidyTools(server);

    // Story 61.6: conversation flow (send / steer / edit into a branch / summarize from a message /
    // read branches / file rewind preview & apply) — the rest of the `conversation-flow` bundle.
    registerConversationFlowTools(server);

    // Story 61.7: any project's Git status / history / branches, as the Git tab reads them —
    // the `git-read` bundle.
    registerGitReadTools(server);

    // Story 61.8: saved scripts, a run's source, pause / resume / delete / release and error
    // stops (the `runner` bundle); snippet update / delete / copy / expand (`snippet`); the
    // auto-resume judgment and cancelling another session's reservation (`schedule`).
    registerRunnerAssetTools(server);
    registerSnippetScheduleTools(server);

    // Story 61.9: global settings, notifications, account / engine / server state, the Codex
    // reset credit and install, and the restic manual path (the `settings` bundle); snapshots,
    // diff, maintenance guidance, targets, capacity, cancel, loss-alert ack, rescan (`backup`).
    registerSettingsTools(server);
    registerAccountEngineTools(server);
    registerBackupAdminTools(server);

    // Story 61.10: the harness workbench — CLAUDE.md, skills / commands / agents, output styles,
    // permission rules, share scope, lint, onboarding, core-config, observability, the
    // marketplace catalog and the Hammoc tool bundles (the `harness` bundle).
    registerHarnessReadTools(server);
    registerHarnessWriteTools(server);

    // Story 61.14: the harness workbench's code-run / guard surface — hooks, MCP servers,
    // plugins, Codex hook approvals (read, revoke) and the context builder (the `harness` bundle).
    registerHarnessCodeReadTools(server);
    registerHarnessCodeWriteTools(server);

    // Story 61.13: the methodology dashboards — detail status, story catalog, review evidence,
    // the dashboard's next steps and running one (the `methodology-read` bundle).
    registerMethodologyTools(server);

    for (const registrar of this.deps.extraRegistrars) registrar(server);

    return server;
  }

  /**
   * Handle a single MCP HTTP request (GET/POST/DELETE all route here). Guards first, then
   * routes to the per-session transport. A guard rejection is a terminal HTTP error that never
   * touches a transport — the engine session is unaffected (graceful degradation, AC3).
   */
  async handleRequest(req: Request, res: Response): Promise<void> {
    const rawSid = req.headers['mcp-session-id'];
    const requestSid = Array.isArray(rawSid) ? rawSid[0] : rawSid;

    // Story 40.2: opportunistic idle sweep so a transport orphaned by an engine that died without
    // a DELETE (a crash — CLI mints a fresh MCP session per spawn) does not accumulate over a long
    // server uptime. Runs on the accumulation vector itself (each new request), no timer needed.
    // Never reap the session THIS request is for (it is active right now, by definition).
    this.sweepIdleTransports({ keepSid: requestSid });

    // 1. Loopback + Origin + opaque-token guard on EVERY request (AC3; Origin = 40.2 rebinding guard).
    const ip = extractRequestIP(req);
    const bearer = parseBearerToken(req.headers['authorization']);
    const originHeader = req.headers['origin'];
    const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    const forwarded = hasForwardingHeaders(req.headers);
    const auth = authorizeMcpRequest({ ip, bearer, origin, forwarded }, (t) => mcpSessionRegistry.resolve(t));
    if (!auth.ok) {
      // -32001 (implementation-defined server error). Kept terse — a rejected caller
      // learns only that it was rejected, not why beyond the class.
      res.status(auth.status).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: auth.message },
        id: null,
      });
      return;
    }

    // 2. Attach the resolved Hammoc context so the tool handler receives it as
    //    extra.authInfo.extra.hammoc (the transport plumbs req.auth → authInfo).
    (req as Request & { auth?: unknown }).auth = {
      token: bearer,
      clientId: HAMMOC_MCP_SERVER_NAME,
      scopes: [],
      extra: { hammoc: auth.context },
    };

    // 3. Stateful routing.
    const sessionId = requestSid;
    let transport: StreamableHTTPServerTransport | undefined;

    if (sessionId && this.transports.has(sessionId)) {
      transport = this.transports.get(sessionId);
      this.transportLastSeen.set(sessionId, Date.now()); // this request proves the session is alive
      // Keep the latest caller context for visibility re-matching (the token re-binds per turn).
      const entry = this.sessions.get(sessionId);
      if (entry) entry.context = auth.context;
    } else if (!sessionId && req.method === 'POST' && isInitializeRequest(req.body)) {
      const tools = new Map<string, RegisteredTool>();
      const newTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSid) => {
          this.transports.set(newSid, newTransport);
          this.transportLastSeen.set(newSid, Date.now());
          this.sessions.set(newSid, { tools, context: auth.context });
          log.debug(`MCP session initialized: ${newSid} (bound to Hammoc session ${auth.context.sessionId})`);
        },
        onsessionclosed: (closedSid) => this.forgetSession(closedSid),
      });
      newTransport.onclose = () => {
        const s = newTransport.sessionId;
        if (s) this.forgetSession(s);
      };
      const server = this.buildServer(tools);
      // Story 61.2 (AC 4): the list this session starts with follows its project's bundles.
      this.applyVisibility(tools, await this.deps.resolveToolSelection(auth.context));
      await server.connect(newTransport);
      transport = newTransport;
    } else if (sessionId) {
      // Known-shape request on an UNKNOWN (idle-swept / crashed-away) MCP
      // session id → 404 per the MCP spec's session-termination rule, so the
      // engine's expiry detection fires and it RE-INITIALIZES transparently.
      // (RU-05 #3: this used to fall into the 400 below, whose message
      // matches none of the engine's re-init patterns — a resident session
      // that went 30 quiet minutes lost its Hammoc tools until restart.)
      res.status(404).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'MCP session not found or expired; re-initialize' },
        id: null,
      });
      return;
    } else {
      // No session id and not an initialize — reject per the spec.
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'no valid MCP session; initialize first' },
        id: null,
      });
      return;
    }

    if (!transport) {
      // Structurally unreachable today (the has()→get() pair above), kept as
      // the honest guard for a future branch reshuffle.
      res.status(404).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'MCP session not found or expired; re-initialize' },
        id: null,
      });
      return;
    }

    if (sessionId) claimLaunchRunLevels(auth.context.sessionId, sessionId, req.body);
    await transport.handleRequest(req, res, req.body);
  }

  /** Live MCP session count (introspection / tests). */
  get activeSessionCount(): number {
    return this.transports.size;
  }

  /**
   * Close + drop every transport idle beyond `idleMs`, returning the count reaped (Story 40.2
   * Task 7). Mirrors `engineResidencyRegistry.sweepIdle` — directly callable so tests drive it
   * with injected `now`/`idleMs` and no timer/clock coupling leaks in. Called opportunistically
   * from `handleRequest`; `keepSid` shields the session the current request is for.
   */
  sweepIdleTransports(opts?: { now?: number; idleMs?: number; keepSid?: string }): number {
    const now = opts?.now ?? Date.now();
    const idleMs = opts?.idleMs ?? MCP_TRANSPORT_IDLE_MS;
    const stale: string[] = [];
    for (const [mcpSid, lastSeen] of this.transportLastSeen) {
      if (mcpSid === opts?.keepSid) continue;
      if (now - lastSeen >= idleMs) stale.push(mcpSid);
    }
    for (const mcpSid of stale) {
      const transport = this.transports.get(mcpSid);
      this.forgetSession(mcpSid);
      // close() fires onclose (a second delete is a harmless no-op); best-effort — a throwing
      // close must not abort the sweep or the request that triggered it.
      try {
        transport?.close();
      } catch (err) {
        log.warn(`idle transport close failed for ${mcpSid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (stale.length > 0) log.debug(`swept ${stale.length} idle MCP transport(s)`);
    return stale.length;
  }

  /**
   * Idempotently write the plugin manifest (40.1 AC4 / 40.6 AC3) at
   * `~/.claude/plugins/hammoc/.claude-plugin/plugin.json`. It carries metadata only, NO session
   * token: a static file cannot bind a session (that is the runtime-injection path), and writing
   * a token would only widen the leak surface.
   *
   * Story 40.6 registers the bundle in `installed_plugins.json`/`enabledPlugins` (the catalog
   * axis 40.1 deliberately deferred). Since registration, the "no double MCP registration"
   * invariant (empirically confirmed at 40.1: the SDK probe reports a single `hammoc` server)
   * rests SOLELY on the bundle carrying no MCP declaration. PERMANENT GUARD: this manifest must
   * never gain an `mcpServers` field, and `<pluginRoot>/.mcp.json` must never be written —
   * either would make the engine auto-load a second, static (session-token-less) `hammoc` MCP
   * server that collides with the per-session runtime injection and spews auth failures.
   *
   * STRICT-MANIFEST GUARD (measured 2026-07-15, probe-40.6): the engine's manifest validation
   * SILENTLY rejects the whole plugin when plugin.json carries an unknown field — a `skills`
   * array alone flipped a loading bundle (name/description/version) to init.plugins=[] with
   * zero stderr. So this manifest must stay at exactly this known-field shape; the deployed
   * skill list is NOT recorded here (Story 40.6 AC3 deviation — the catalog enumeration and
   * the skills/ directory itself are the list's sources of truth).
   */
  async ensurePluginManifest(): Promise<void> {
    const dir = path.join(getUserHarnessRoot(), 'plugins', HAMMOC_MCP_SERVER_NAME, '.claude-plugin');
    const file = path.join(dir, 'plugin.json');
    const manifest: HarnessPluginManifest = {
      name: HAMMOC_MCP_SERVER_NAME,
      description: 'Hammoc in-process MCP server (chain / session / runner tools). Session binding is injected at engine start; see Hammoc docs.',
      version: config.pkg.version,
    };
    const desired = JSON.stringify(manifest, null, 2) + '\n';
    try {
      const current = await readFile(file, 'utf-8');
      if (current === desired) return; // idempotent — unchanged
    } catch {
      // absent → create below
    }
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(file, desired, 'utf-8');
      log.info(`wrote Hammoc plugin manifest: ${file}`);
    } catch (err) {
      // Best-effort — a missing manifest must never block server startup.
      log.warn(`failed to write plugin manifest: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export const hammocMcpService = new HammocMcpService();
