/**
 * Story 61.1 (AC 5–8, hard constraint 9): the coverage ledger is checked against the code
 * both ways. The scan reads source (app.ts mounts + direct registrations, each mounted
 * route file's `router.<method>(` definitions, the `ClientToServerEvents` keys) without
 * starting the app, and FAILS on any shape it cannot read — a new shape must not slip
 * past the ledger.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLIENT_ASSEMBLED_ACTIONS,
  EVENT_COVERAGE,
  EXCLUSION_CATEGORIES,
  ROUTE_COVERAGE,
  TOOL_BUNDLES,
  type CoverageEntry,
  type CoverageLinks,
} from '../mcpCoverage.js';
import { HAMMOC_MCP_TOOL_GRADES } from '../mcpToolPolicy.js';
import { isHammocToolBundleId } from '@hammoc/shared';

const SERVER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHARED_WS_TYPES = path.resolve(SERVER_SRC, '..', '..', 'shared', 'src', 'types', 'websocket.ts');

// ── a small source reader: comments out, strings kept, balanced argument lists ──

/** Blank out comments (keeping offsets), leaving string literals intact. */
export function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') {
        out += ' ';
        i++;
      }
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else if (c === "'" || c === '"' || c === '`') {
      const start = i;
      i++;
      while (i < src.length && src[i] !== c) i += src[i] === '\\' ? 2 : 1;
      i++;
      out += src.slice(start, i);
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The top-level arguments of the call whose `(` is at `open`. */
export function callArgs(src: string, open: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "'" || c === '"' || c === '`') {
      const start = i;
      i++;
      while (i < src.length && src[i] !== c) i += src[i] === '\\' ? 2 : 1;
      cur += src.slice(start, i + 1);
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      depth++;
      if (depth === 1) continue;
    } else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) {
        if (cur.trim()) args.push(cur.trim());
        return args;
      }
    } else if (c === ',' && depth === 1) {
      args.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  throw new Error(`unbalanced call at offset ${open}`);
}

const STRING_LITERAL = /^(['"])((?:(?!\1)[^\\]|\\.)*)\1$/;
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch']);

/** Every `router.<method>('<path>'` definition in a route file → `METHOD path`. */
export function scanRouterFile(source: string, file: string): Array<{ method: string; path: string }> {
  const src = stripComments(source);
  const routers = src.match(/\bRouter\(\)/g)?.length ?? 0;
  if (routers !== 1) throw new Error(`${file}: expected exactly one Router(), found ${routers}`);
  // Only `router.<method>(` is read, so a Router() bound to any other name would read as zero routes.
  if (!/\bconst\s+router\s*=\s*Router\(\)/.test(src)) throw new Error(`${file}: the Router() is not bound to \`router\``);
  const out: Array<{ method: string; path: string }> = [];
  for (const m of src.matchAll(/\brouter\.(\w+)\s*\(/g)) {
    const method = m[1];
    if (!ROUTE_METHODS.has(method)) throw new Error(`${file}: unreadable router shape router.${method}(`);
    const first = callArgs(src, m.index! + m[0].length - 1)[0] ?? '';
    const lit = STRING_LITERAL.exec(first);
    if (!lit) throw new Error(`${file}: router.${method}( path is not a string literal: ${first.slice(0, 60)}`);
    out.push({ method: method.toUpperCase(), path: lit[2] });
  }
  return out;
}

/** Non-route `app.use(fn)` heads (pathless middleware) — anything else unknown fails. */
const PATHLESS_MIDDLEWARE = [
  '(req, _res, next) =>',
  'helmet(',
  'cors(',
  'compression(',
  'express.json(',
  'globalJsonParser',
  'express.static(',
  'sessionMiddleware',
  'authMiddlewareWithExclusions',
  'i18nMiddleware',
  'originGuard',
  'requestOriginMiddleware', // reads X-Hammoc-Socket-Id into request scope; registers no route (SR-C v2 #3)
  'payloadTooLargeHandler', // error handler: a body over a parser's limit answers JSON 413 (RU-09.1.2 v2 verify2)
  'slowRequestTimer(', // times each request to its response head and logs the slow ones; registers no route (Story 66.3)
];
/** Prefix-only middleware (guards and URL rewrites) — `app.use('<prefix>', middleware)` that registers no route. */
const PREFIX_GUARDS = new Set([
  'relocationProjectRouteGuard',
  'legacyProjectSlugRoute', // rewrites a legacy project slug in the URL to the current one and calls next(); registers no route (RU-09.1.1 v2 #90)
]);
/** app methods that are not routing. */
const APP_SETTINGS = new Set(['set']);

export interface AppScan {
  mounts: Array<{ prefix: string; file: string }>;
  direct: Array<{ method: string; path: string }>;
}

/** Read app.ts: router mounts and direct registrations. `constants` resolves non-literal direct paths. */
export function scanApp(source: string, constants: Record<string, string>): AppScan {
  const src = stripComments(source);
  const routeImports = new Map<string, string>();
  // A default import, optionally with named ones beside it (`import r, { guard } from` — RU-13.1 v2 verify8's debug guard).
  for (const m of src.matchAll(/import\s+(\w+)\s*(?:,\s*\{[^}]*\})?\s+from\s+'\.\/routes\/(\w+)\.js'/g)) routeImports.set(m[1], m[2]);

  const mounts: AppScan['mounts'] = [];
  const direct: AppScan['direct'] = [];
  const seen = new Set<string>();
  for (const m of src.matchAll(/\bapp\.(\w+)\s*\(/g)) {
    const method = m[1];
    if (APP_SETTINGS.has(method)) continue;
    const args = callArgs(src, m.index! + m[0].length - 1);
    const first = args[0] ?? '';
    const lit = STRING_LITERAL.exec(first);
    if (method === 'use') {
      if (!lit) {
        const head = first.replace(/\s+/g, ' ');
        if (!PATHLESS_MIDDLEWARE.some((p) => head.startsWith(p))) throw new Error(`app.ts: unknown pathless app.use(${head.slice(0, 50)})`);
        continue;
      }
      const routers = args.slice(1).filter((a) => routeImports.has(a));
      if (routers.length > 1) throw new Error(`app.ts: app.use('${lit[2]}') mounts several routers`);
      if (routers.length === 1) {
        const file = routeImports.get(routers[0])!;
        const key = `${lit[2]} ${file}`;
        if (!seen.has(key)) mounts.push({ prefix: lit[2], file }); // conditional double mounts count once
        seen.add(key);
        continue;
      }
      if (args.length === 2 && PREFIX_GUARDS.has(args[1])) continue;
      throw new Error(`app.ts: app.use('${lit[2]}', …) is neither a known router mount nor a known guard`);
    }
    if (!ROUTE_METHODS.has(method)) throw new Error(`app.ts: unreadable app shape app.${method}(`);
    const routePath = lit ? lit[2] : constants[first];
    if (routePath === undefined) throw new Error(`app.ts: app.${method}( path is neither a literal nor a known constant: ${first}`);
    direct.push({ method: method.toUpperCase(), path: routePath });
  }
  return { mounts, direct };
}

function joinPath(prefix: string, sub: string): string {
  if (sub === '/' || sub === '') return prefix;
  return prefix.replace(/\/$/, '') + sub;
}

/** The `ClientToServerEvents` member names. */
export function scanClientEvents(source: string): string[] {
  const src = stripComments(source);
  const head = /export interface ClientToServerEvents\s*\{/.exec(src);
  if (!head) throw new Error('websocket.ts: ClientToServerEvents not found');
  const open = head.index + head[0].length - 1;
  const names: string[] = [];
  let depth = 0;
  let lineStart = true;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') {
      depth--;
      if (depth === 0) return names;
    }
    if (depth === 1 && lineStart) {
      const rest = src.slice(i);
      const member = /^\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\s*\??\s*[:(]/.exec(rest);
      if (member && !/^\s*$/.test(rest.split('\n')[0])) names.push(member[1] ?? member[2] ?? member[3]);
    }
    lineStart = c === '\n';
  }
  throw new Error('websocket.ts: ClientToServerEvents is unbalanced');
}

function read(file: string): string {
  return readFileSync(file, 'utf8');
}

function scanCodeRoutes(): string[] {
  const mcpRoute = /export const HAMMOC_MCP_ROUTE = '([^']+)'/.exec(read(path.join(SERVER_SRC, 'services', 'hammocMcpService.ts')));
  if (!mcpRoute) throw new Error('HAMMOC_MCP_ROUTE constant not found');
  const app = scanApp(read(path.join(SERVER_SRC, 'app.ts')), { HAMMOC_MCP_ROUTE: mcpRoute[1] });
  const keys = app.direct.map((r) => `${r.method} ${r.path}`);
  for (const { prefix, file } of app.mounts) {
    for (const r of scanRouterFile(read(path.join(SERVER_SRC, 'routes', `${file}.ts`)), `${file}.ts`)) {
      keys.push(`${r.method} ${joinPath(prefix, r.path)}`);
    }
  }
  return keys;
}

function linkProblems(label: string, links: CoverageLinks, allowClosedBy: boolean): string[] {
  const problems: string[] = [];
  const has = (links.tools?.length ?? 0) > 0 || links.excluded !== undefined || (allowClosedBy && !!links.closedBy);
  if (!has) problems.push(`${label}: no link (tool / excluded)`);
  // Story 61.11: the ledger has no third state — a leftover `planned` key is a problem too.
  if ('planned' in links) problems.push(`${label}: "planned" is gone (Story 61.11) — link a tool or an exclusion`);
  if (links.closedBy !== undefined && !allowClosedBy) problems.push(`${label}: closedBy is for gaps only`);
  if (links.excluded) {
    if (!(EXCLUSION_CATEGORIES as readonly string[]).includes(links.excluded.category)) problems.push(`${label}: unknown category ${links.excluded.category}`);
    if (!links.excluded.reason.trim()) problems.push(`${label}: empty exclusion reason`);
  }
  for (const t of links.tools ?? []) if (!HAMMOC_MCP_TOOL_GRADES.has(t)) problems.push(`${label}: tool ${t} is not registered`);
  return problems;
}

function entryProblems(label: string, e: CoverageEntry): string[] {
  const problems = linkProblems(label, e, false);
  for (const g of e.gaps ?? []) {
    if (!g.form.trim()) problems.push(`${label}: gap with an empty form`);
    problems.push(...linkProblems(`${label} [gap: ${g.form}]`, g, true));
  }
  return problems;
}

// ── the ledger against the code ──

describe('coverage ledger ↔ code (both ways)', () => {
  it('every route in code is in the ledger, and every ledger route exists in code', () => {
    const code = scanCodeRoutes();
    const dupes = code.filter((k, i) => code.indexOf(k) !== i);
    expect(dupes).toEqual([]);
    const ledger = Object.keys(ROUTE_COVERAGE);
    expect(code.filter((k) => !(k in ROUTE_COVERAGE)), 'routes missing from the ledger').toEqual([]);
    expect(ledger.filter((k) => !code.includes(k)), 'stale ledger lines').toEqual([]);
  });

  it('every client→server event is in the ledger, and every ledger event exists', () => {
    const code = scanClientEvents(read(SHARED_WS_TYPES));
    expect(code.length).toBeGreaterThan(0);
    expect(code.filter((k) => !(k in EVENT_COVERAGE)), 'events missing from the ledger').toEqual([]);
    expect(Object.keys(EVENT_COVERAGE).filter((k) => !code.includes(k)), 'stale ledger events').toEqual([]);
  });
});

describe('ledger form', () => {
  it('every line — route, event, client-assembled action, and each gap — links to a registered tool or a decision-3 category with a reason; nothing is planned (Story 61.11)', () => {
    const problems = [
      ...Object.entries(ROUTE_COVERAGE).flatMap(([k, e]) => entryProblems(k, e)),
      ...Object.entries(EVENT_COVERAGE).flatMap(([k, e]) => entryProblems(k, e)),
      ...CLIENT_ASSEMBLED_ACTIONS.flatMap((a, i) => {
        const label = `client action #${i} (${a.surface} — ${a.action})`;
        const p = linkProblems(label, a, false);
        if (!a.surface.trim() || !a.action.trim()) p.push(`${label}: empty surface or action`);
        return p;
      }),
    ];
    expect(problems).toEqual([]);
    expect(CLIENT_ASSEMBLED_ACTIONS.length).toBeGreaterThan(0);
  });

  it('Story 61.11: the dashboard status links to hammoc_dashboard_status in status-read', () => {
    expect(ROUTE_COVERAGE['GET /api/dashboard/status'].tools).toEqual(['hammoc_dashboard_status']);
    expect(TOOL_BUNDLES.hammoc_dashboard_status).toEqual({ bundle: 'status-read' });
  });

  it('the bundle table names exactly the registered tools', () => {
    expect(Object.keys(TOOL_BUNDLES).sort()).toEqual([...HAMMOC_MCP_TOOL_GRADES.keys()].sort());
  });

  it('every tool names one defined bundle (Story 61.2)', () => {
    const undefinedBundles = Object.entries(TOOL_BUNDLES).filter(([, v]) => !isHammocToolBundleId(v.bundle));
    expect(undefinedBundles).toEqual([]);
  });

  it('the existing tools sit in the SM-decision-1 bundles (Story 61.2)', () => {
    const counts: Record<string, number> = {};
    for (const { bundle } of Object.values(TOOL_BUNDLES)) counts[bundle] = (counts[bundle] ?? 0) + 1;
    expect(counts).toEqual({
      'status-read': 11, // Story 61.11 adds hammoc_dashboard_status · RU-05.1 v2 #13 hammoc_confirmation_status
      delegate: 5, 'project-create-move': 2,
      backup: 17, // 7 · Story 61.9 adds 9 · RU-13.4 v2 #29 adds the disconnect
      settings: 19, // Story 61.9 · ISSUE-196 the three Codex image-cleanup tools
      runner: 18, schedule: 5, snippet: 8, // 6 / 3 / 4 · Story 61.8 adds 12 / 2 / 4
      board: 9, // Story 61.3
      'project-admin': 21, // Story 61.4 · BS-52 adds hammoc_grovespec_upgrade · BS-54 hammoc_weavedoc_upgrade · ISSUE-195 the five project-archive tools
      'session-tidy': 14, // Story 61.5 · ISSUE-192 — hammoc_session_mcp_reload / engine_restart
      'conversation-flow': 9, // Story 61.5 — hammoc_session_permission_mode · Story 61.6 — seven · Story 61.12 — fork
      'git-read': 3, // Story 61.7
      harness: 44, // Story 61.10 · 61.14 · 61.15
      'methodology-read': 5, // Story 61.13
    });
  });

  it('Story 61.5: the session routes and queue / permission events link to the new tools', () => {
    const S = '/api/projects/:projectSlug/sessions';
    const route = (key: string) => ROUTE_COVERAGE[key].tools;
    expect(route(`POST ${S}/delete-batch`)).toEqual(['hammoc_session_delete']);
    expect(route(`DELETE ${S}/:sessionId`)).toEqual(['hammoc_session_delete']);
    expect(route(`POST ${S}/read-all`)).toEqual(['hammoc_session_mark_all_read']);
    expect(route(`POST ${S}/cleanup-phantom`)).toEqual(['hammoc_session_cleanup_phantom']);
    expect(route(`GET ${S}/:sessionId/export`)).toEqual(['hammoc_session_export']);
    expect(route(`PATCH ${S}/:sessionId/name`)).toEqual(['hammoc_session_rename']);
    expect(route(`PATCH ${S}/:sessionId/pin`)).toEqual(['hammoc_session_pin']);
    expect(route(`GET ${S}/:sessionId/background-tasks/:toolUseId/output`)).toEqual(['hammoc_task_output']);
    expect(route(`POST ${S}/:sessionId/background-tasks/:toolUseId/kill`)).toEqual(['hammoc_task_kill']);
    // Unchanged links of the existing tools.
    expect(route(`GET ${S}`)).toEqual(['hammoc_session_list']);
    expect(route(`GET ${S}/:sessionId/background-tasks`)).toEqual(['hammoc_task_list']);
    // The input box's history and draft stay the screen's (SM decision 1).
    for (const m of ['GET', 'PUT']) {
      expect(ROUTE_COVERAGE[`${m} ${S}/:sessionId/prompt-history`].excluded?.category).toBe('browser-only');
    }
    expect(EVENT_COVERAGE['permission:mode-change'].tools).toEqual(['hammoc_session_permission_mode']);
    expect(EVENT_COVERAGE['permission:mode-change'].note).toMatch(/Codex/);
    expect(EVENT_COVERAGE['chain:remove'].tools).toEqual(['hammoc_chain_remove']);
    expect(EVENT_COVERAGE['chain:clear'].tools).toEqual(['hammoc_chain_clear']);
    expect(EVENT_COVERAGE['chain:reorder'].tools).toEqual(['hammoc_chain_reorder', 'hammoc_chain_list']);
  });

  it('Story 61.6: the conversation-flow events link to the new tools (the fork since 61.12)', () => {
    const send = EVENT_COVERAGE['chat:send'];
    expect(send.tools).toEqual(['hammoc_session_start']);
    expect(send.gaps?.map((g) => g.tools ?? g.closedBy)).toEqual([
      ['hammoc_session_send'],
      ['hammoc_session_edit_branch'],
      ['hammoc_session_fork'],
      'Story 55.3 — the runner fork is Claude-only (recorded as a gap by Story 61.12)',
    ]);
    expect(send.note).toMatch(/rewindToMessageUuid/);
    expect(EVENT_COVERAGE['chat:abort']).toMatchObject({ tools: ['hammoc_session_stop'] });
    expect(EVENT_COVERAGE['chat:abort'].note).toMatch(/stopSessionTurn/);
    expect(EVENT_COVERAGE['chat:steer'].tools).toEqual(['hammoc_session_steer']);
    expect(EVENT_COVERAGE['chain:add'].tools).toEqual(['hammoc_chain_push', 'hammoc_session_send']);
    expect(EVENT_COVERAGE['session:rewind-files'].tools).toEqual(['hammoc_session_rewind_preview', 'hammoc_session_rewind_files']);
    expect(EVENT_COVERAGE['session:generate-summary'].tools).toEqual(['hammoc_session_summarize', 'hammoc_session_summarize_from']);
    expect(EVENT_COVERAGE['session:cancel-summary'].tools).toEqual(['hammoc_session_summarize_from']);
    expect(EVENT_COVERAGE['messages:switch-branch'].tools).toEqual(['hammoc_session_branches']);

    const chat = (action: string) => CLIENT_ASSEMBLED_ACTIONS.find((x) => x.surface === 'pages/ChatPage.tsx' && x.action === action);
    expect(chat('Compact the conversation (/compact)')?.tools).toEqual(['hammoc_session_send']);
    expect(chat('Edit a message into a new branch')?.tools).toEqual(['hammoc_session_edit_branch']);
    expect(chat('Fork from a message')?.tools).toEqual(['hammoc_session_fork']);
  });

  it('Story 61.12: the fork sits in conversation-flow', () => {
    expect(TOOL_BUNDLES.hammoc_session_fork).toEqual({ bundle: 'conversation-flow' });
  });

  it('Story 61.7: the Git reads link to the new tools, diff / writes and split-commit hand off', () => {
    const G = 'GET /api/projects/:projectSlug/git';
    expect(ROUTE_COVERAGE[`${G}/status`].tools).toEqual(['hammoc_git_status']);
    expect(ROUTE_COVERAGE[`${G}/log`].tools).toEqual(['hammoc_git_log']);
    expect(ROUTE_COVERAGE[`${G}/branches`].tools).toEqual(['hammoc_git_branches']);
    // Decision 5: diff and every write hand off — the reason names each route.
    const gitAlt = ROUTE_COVERAGE[`${G}/diff`].excluded!;
    expect(gitAlt.category).toBe('alternative');
    for (const route of ["agent's own tools", 'hammoc_project_asset_list', 'hammoc_project_ask', 'hammoc_session_start']) {
      expect(gitAlt.reason).toContain(route);
    }
    for (const w of ['init', 'stage', 'unstage', 'commit', 'push', 'pull', 'checkout', 'branch']) {
      expect(ROUTE_COVERAGE[`POST /api/projects/:projectSlug/git/${w}`].excluded).toEqual(gitAlt);
    }

    for (const surface of ['components/git/GitTab.tsx', 'components/git/QuickGitPanel.tsx']) {
      const split = CLIENT_ASSEMBLED_ACTIONS.find((a) => a.surface === surface);
      expect(split?.action).toMatch(/%split-commit/);
      expect(split?.tools).toEqual(['hammoc_session_start']);
    }
  });

  it('Story 61.9: settings / account / engine / server / backup routes link to the new tools', () => {
    const route = (key: string) => ROUTE_COVERAGE[key].tools;
    expect(route('GET /api/cli-status')).toEqual(['hammoc_engine_status']);
    expect(route('GET /api/codex-status')).toEqual(['hammoc_engine_status']);
    expect(route('POST /api/codex/install')).toEqual(['hammoc_codex_install']);
    expect(route('GET /api/codex-models')).toEqual(['hammoc_codex_models']);
    expect(route('GET /api/codex-usage')).toEqual(['hammoc_codex_usage']);
    expect(route('GET /api/codex-reset-credits')).toEqual(['hammoc_codex_usage']);
    expect(route('POST /api/codex-reset-credits/consume')).toEqual(['hammoc_codex_reset_credit_use']);
    expect(route('GET /api/preferences')).toEqual(['hammoc_settings_read']);
    expect(route('GET /api/preferences/telegram')).toEqual(['hammoc_settings_read']);
    expect(route('GET /api/preferences/webpush')).toEqual(['hammoc_settings_read']);
    expect(route('PATCH /api/preferences/telegram')).toEqual(['hammoc_notification_settings_update']);
    expect(route('PATCH /api/preferences/webpush')).toEqual(['hammoc_notification_settings_update']);
    expect(route('POST /api/preferences/telegram/test')).toEqual(['hammoc_notification_test']);
    expect(route('POST /api/preferences/webpush/test')).toEqual(['hammoc_notification_test']);
    expect(route('GET /api/preferences/system-prompt')).toEqual(['hammoc_settings_instructions_template']);
    expect(route('GET /api/preferences/codex-instructions')).toEqual(['hammoc_settings_instructions_template']);
    expect(route('PATCH /api/preferences')).toEqual(['hammoc_settings_update', 'hammoc_settings_permission_update', 'hammoc_settings_cli_path']);
    expect(route('GET /api/account')).toEqual(['hammoc_account_info']);
    expect(route('POST /api/account/refresh')).toEqual(['hammoc_account_info']);
    expect(route('GET /api/accounts')).toEqual(['hammoc_account_info']);
    expect(route('POST /api/accounts/reconcile')).toEqual(['hammoc_accounts_reconcile']);
    expect(route('GET /api/system/disk-space')).toEqual(['hammoc_server_status']);
    for (const key of ['GET /api/server/info', 'GET /api/server/check-update', 'GET /api/server/build-status']) {
      expect(route(key), key).toEqual(['hammoc_server_status']);
    }
    expect(route('POST /api/backup/binary')).toEqual(['hammoc_backup_binary_path']);
    expect(route('POST /api/backup/binary/rescan')).toEqual(['hammoc_backup_binary_rescan']);
    expect(route('DELETE /api/backup/destination')).toEqual(['hammoc_backup_disconnect']);
    expect(route('POST /api/backup/run/cancel')).toEqual(['hammoc_backup_cancel']);
    expect(route('POST /api/backup/restore/cancel')).toEqual(['hammoc_backup_cancel']);
    expect(route('PUT /api/backup/targets')).toEqual(['hammoc_backup_targets_update']);
    expect(route('GET /api/backup/snapshots')).toEqual(['hammoc_backup_snapshots']);
    expect(route('GET /api/backup/snapshots/diff')).toEqual(['hammoc_backup_snapshot_diff']);
    expect(route('POST /api/backup/loss-alert/ack')).toEqual(['hammoc_backup_loss_alert_ack']);
    // RU-13.4 v2 #12: the "check did not run" notice is the person's to dismiss.
    expect(ROUTE_COVERAGE['POST /api/backup/loss-detection-failure/dismiss'].excluded?.category).toBe('decision');
    expect(route('POST /api/backup/capacity/refresh')).toEqual(['hammoc_backup_capacity_refresh']);
    expect(route('PUT /api/backup/capacity/threshold')).toEqual(['hammoc_backup_capacity_threshold']);
    expect(route('GET /api/backup/maintenance-guidance')).toEqual(['hammoc_backup_maintenance_guidance']);

    // SM decisions 4, 10, 11 — the destination, the reconnect candidates, another conversation's card.
    const gapCategories = (key: string) => ROUTE_COVERAGE[key].gaps?.map((g) => g.excluded?.category ?? (g.tools ? 'tool' : undefined));
    expect(gapCategories('PATCH /api/preferences/telegram')).toEqual(['security', 'security']);
    expect(ROUTE_COVERAGE['PATCH /api/preferences/telegram'].gaps?.[1].form).toMatch(/baseUrl/);
    expect(gapCategories('POST /api/preferences/telegram/test')).toEqual(['security']);
    expect(ROUTE_COVERAGE['POST /api/backup/reconnect/discover'].excluded?.category).toBe('security');
    expect(gapCategories('GET /api/backup/setup-input/:sessionId')).toEqual(['browser-only']);
    // AC 12 — the forms of the merge route no tool takes.
    expect(gapCategories('PATCH /api/preferences')).toEqual(['tool', 'tool', 'tool', 'dev-only', 'browser-only', 'infrastructure', 'tool', 'infrastructure', 'tool']);
    expect(ROUTE_COVERAGE['GET /api/preferences'].gaps?.map((g) => g.tools)).toEqual([['hammoc_harness_tool_bundles_read']]);

    // SM decision 2: the restic manual path (R4) joins the Claude CLI path in `settings`.
    expect(TOOL_BUNDLES.hammoc_backup_binary_path.bundle).toBe('settings');
    expect(TOOL_BUNDLES.hammoc_backup_binary_rescan.bundle).toBe('backup');
    expect(TOOL_BUNDLES.hammoc_backup_disconnect.bundle).toBe('backup');
  });

  it('Story 61.8: runner / snippet / schedule routes link to the new tools, the methodology part went to 61.13', () => {
    const R = '/api/projects/:projectSlug/runner';
    const route = (key: string) => ROUTE_COVERAGE[key].tools;
    expect(route(`GET ${R}/scripts`)).toEqual(['hammoc_runner_script_list']);
    expect(route(`POST ${R}/scripts`)).toEqual(['hammoc_runner_script_create']);
    expect(route(`GET ${R}/scripts/:name`)).toEqual(['hammoc_runner_script_read']);
    expect(route(`PUT ${R}/scripts/:name`)).toEqual(['hammoc_runner_script_update']);
    expect(route(`DELETE ${R}/scripts/:name`)).toEqual(['hammoc_runner_script_delete']);
    expect(route(`GET ${R}/instances/:instanceId/source`)).toEqual(['hammoc_runner_instance_source']);
    expect(route(`POST ${R}/instances/:instanceId/pause`)).toEqual(['hammoc_runner_pause']);
    expect(route(`POST ${R}/instances/:instanceId/resume`)).toEqual(['hammoc_runner_resume']);
    expect(route(`DELETE ${R}/instances/:instanceId`)).toEqual(['hammoc_runner_instance_delete']);
    expect(route(`POST ${R}/instances/:instanceId/release-session`)).toEqual(['hammoc_runner_release_session']);
    expect(route(`POST ${R}/restore-failures/:instanceId/release`)).toEqual(['hammoc_runner_restore_failure_release']);
    expect(route('GET /api/runner/runs')).toEqual(['hammoc_overview', 'hammoc_runner_list']);

    expect(route('POST /api/snippets/copy')).toEqual(['hammoc_snippet_copy']);
    expect(route('POST /api/snippets/resolve')).toEqual(['hammoc_snippet_expand']);
    expect(route('PUT /api/snippets/:scope/:name')).toEqual(['hammoc_snippet_update']);
    expect(route('DELETE /api/snippets/:scope/:name')).toEqual(['hammoc_snippet_delete']);
    // RU-05.1 v2 #12 (replaces SM decision 4): every snippet tool takes `projectSlug`, so another
    // project's project-scope snippets are the same tool — no "open a conversation there" gap left.
    const snippetRoutes = Object.keys(ROUTE_COVERAGE).filter((k) => / \/api\/snippets(\/|$)/.test(k));
    expect(snippetRoutes).toHaveLength(7);
    for (const key of snippetRoutes) {
      expect(ROUTE_COVERAGE[key].gaps?.some((g) => /another project/.test(g.form)) ?? false).toBe(false);
    }
    expect(ROUTE_COVERAGE['PUT /api/snippets/:scope/:name'].gaps?.map((g) => g.tools)).toEqual([['hammoc_snippet_create']]);

    expect(route('GET /api/prompt-schedules/auto-resume-decision')).toEqual(['hammoc_schedule_auto_resume_status']);
    expect(ROUTE_COVERAGE['POST /api/prompt-schedules/:id/cancel'].gaps?.map((g) => g.tools)).toEqual([['hammoc_schedule_cancel_any']]);
    // Story 64.5: another project's existing conversation goes through the same tool after a person's card — no gap left.
    expect(ROUTE_COVERAGE['POST /api/prompt-schedules'].tools).toEqual(['hammoc_schedule_create']);
    expect(ROUTE_COVERAGE['POST /api/prompt-schedules'].gaps).toBeUndefined();
  });

  it("RU-05.1 v2 #13: a confirmation card's outcome is read by card id (no longer only the target's own read tool)", () => {
    expect(ROUTE_COVERAGE['GET /api/confirmations/:sessionId'].tools).toEqual(['hammoc_confirmation_status']);
    expect(ROUTE_COVERAGE['GET /api/confirmations/:sessionId'].excluded).toBeUndefined();
    expect(TOOL_BUNDLES.hammoc_confirmation_status).toEqual({ bundle: 'status-read' });
    // The edited-code view stays the person's.
    expect(ROUTE_COVERAGE['GET /api/confirmations/:sessionId/:cardId/source'].excluded).toBeDefined();
  });

  it('Story 61.13: the methodology reads and the dashboard next steps link to the methodology tools', () => {
    const route = (key: string) => ROUTE_COVERAGE[key].tools;
    // SM decision 1: bmad-status is methodology-status's BMad branch — one tool covers both.
    expect(route('GET /api/projects/:projectSlug/bmad-status')).toEqual(['hammoc_methodology_status']);
    expect(route('GET /api/projects/:projectSlug/story-catalog')).toEqual(['hammoc_methodology_story_catalog']);
    // SM decision 6: the summary stays hammoc_project_asset_list's; the new tool carries the rest.
    expect(route('GET /api/projects/:projectSlug/methodology-status')).toEqual(['hammoc_project_asset_list', 'hammoc_methodology_status']);
    expect(route('GET /api/projects/:projectSlug/grovespec/review-evidence/:nodeId')).toEqual(['hammoc_grovespec_review_evidence']);
    const dashboard = CLIENT_ASSEMBLED_ACTIONS.filter((a) => a.tools?.includes('hammoc_methodology_action_run'));
    expect(dashboard.map((a) => a.surface)).toEqual([
      'components/overview/NextStepRecommender.tsx',
      'components/overview/DocumentStatusCard.tsx',
      'components/overview/grovespec/GrovespecNextStepCard.tsx',
      'components/overview/weavedoc/WeavedocOfferCard.tsx',
      'components/overview/weavedoc/WeavedocOpenItemsCard.tsx',
      'pages/WeavedocOverview.tsx',
    ]);
    for (const name of [
      'hammoc_methodology_status',
      'hammoc_methodology_story_catalog',
      'hammoc_grovespec_review_evidence',
      'hammoc_methodology_next_steps',
      'hammoc_methodology_action_run',
    ]) {
      expect(TOOL_BUNDLES[name]).toEqual({ bundle: 'methodology-read' });
    }
  });

  it('Story 61.4: the project-management routes link to the project-admin tools', () => {
    const linked = (key: string) => ROUTE_COVERAGE[key].tools;
    expect({
      'GET /api/projects/bmad-versions': linked('GET /api/projects/bmad-versions'),
      'GET /api/projects/methodology-bundles': linked('GET /api/projects/methodology-bundles'),
      'POST /api/projects/:projectSlug/setup-bmad': linked('POST /api/projects/:projectSlug/setup-bmad'),
      'POST /api/projects/:projectSlug/setup-methodology': linked('POST /api/projects/:projectSlug/setup-methodology'),
      'GET /api/projects/:projectSlug/methodology-transition/preview': linked('GET /api/projects/:projectSlug/methodology-transition/preview'),
      'POST /api/projects/:projectSlug/transition-methodology': linked('POST /api/projects/:projectSlug/transition-methodology'),
      'DELETE /api/projects/:projectSlug': linked('DELETE /api/projects/:projectSlug'),
      'GET /api/projects/:projectSlug/settings': linked('GET /api/projects/:projectSlug/settings'),
      'PATCH /api/projects/:projectSlug/settings': linked('PATCH /api/projects/:projectSlug/settings'),
      'GET /api/projects/:projectSlug/system-prompt': linked('GET /api/projects/:projectSlug/system-prompt'),
      'GET /api/projects/:projectSlug/codex-instructions': linked('GET /api/projects/:projectSlug/codex-instructions'),
      'POST /api/projects/validate-path': linked('POST /api/projects/validate-path'),
      'GET /api/projects/:projectSlug/commands': linked('GET /api/projects/:projectSlug/commands'),
      'GET /api/system/browse': linked('GET /api/system/browse'),
      'GET /api/relocations': linked('GET /api/relocations'),
      'DELETE /api/relocations/:journalId/backup': linked('DELETE /api/relocations/:journalId/backup'),
    }).toEqual({
      'GET /api/projects/bmad-versions': ['hammoc_project_methodology_options'],
      'GET /api/projects/methodology-bundles': ['hammoc_project_methodology_options'],
      'POST /api/projects/:projectSlug/setup-bmad': ['hammoc_project_methodology_install'],
      'POST /api/projects/:projectSlug/setup-methodology': ['hammoc_project_methodology_install'],
      'GET /api/projects/:projectSlug/methodology-transition/preview': ['hammoc_project_methodology_transition_preview'],
      'POST /api/projects/:projectSlug/transition-methodology': ['hammoc_project_methodology_transition'],
      'DELETE /api/projects/:projectSlug': ['hammoc_project_delete'],
      'GET /api/projects/:projectSlug/settings': ['hammoc_project_settings_read'],
      'PATCH /api/projects/:projectSlug/settings': ['hammoc_project_settings_update', 'hammoc_project_permission_settings_update'],
      'GET /api/projects/:projectSlug/system-prompt': ['hammoc_project_instructions_preview'],
      'GET /api/projects/:projectSlug/codex-instructions': ['hammoc_project_instructions_preview'],
      'POST /api/projects/validate-path': ['hammoc_project_validate_path'],
      'GET /api/projects/:projectSlug/commands': ['hammoc_project_commands_list'],
      'GET /api/system/browse': ['hammoc_project_browse_folders'],
      'GET /api/relocations': ['hammoc_project_relocation_list'],
      'DELETE /api/relocations/:journalId/backup': ['hammoc_project_relocation_backup_delete'],
    });

    // The two PATCH settings forms no tool here changes: tool bundles (the 61.10 tool) and the Codex hook notice (decision).
    const patchGaps = ROUTE_COVERAGE['PATCH /api/projects/:projectSlug/settings'].gaps ?? [];
    expect(patchGaps.map((g) => g.tools?.[0] ?? g.excluded?.category)).toEqual(['hammoc_harness_tool_bundles_update', 'decision']);
    expect(patchGaps[1].form).toMatch(/codexHookNoticeDismissed/);

    // Existing links stay.
    expect(ROUTE_COVERAGE['POST /api/projects'].tools).toEqual(['hammoc_project_register']);
    expect(ROUTE_COVERAGE['POST /api/projects/:projectSlug/relocate'].tools).toEqual(['hammoc_project_relocate']);
    expect(ROUTE_COVERAGE['POST /api/relocations/:journalId/undo'].tools).toEqual(['hammoc_project_relocate']);
  });

  it('Story 61.3: the board routes / card actions link to the board tools', () => {
    const boardRoutes = Object.entries(ROUTE_COVERAGE).filter(([k]) => k.includes('/board'));
    expect(Object.fromEntries(boardRoutes.map(([k, e]) => [k, e.tools ?? e.excluded?.category]))).toEqual({
      'GET /api/projects/:projectSlug/board': ['hammoc_board_list'],
      'GET /api/projects/:projectSlug/board/next-num': ['hammoc_board_list'],
      'GET /api/projects/:projectSlug/board/issues': ['hammoc_board_list'],
      'POST /api/projects/:projectSlug/board/issues': ['hammoc_board_issue_create'],
      'PATCH /api/projects/:projectSlug/board/issues/:issueId': ['hammoc_board_update'],
      'DELETE /api/projects/:projectSlug/board/issues/:issueId': ['hammoc_board_issue_delete'],
      'GET /api/projects/:projectSlug/board/issues-legacy-count': ['hammoc_board_list'],
      'POST /api/projects/:projectSlug/board/issues-migrate': ['hammoc_board_issues_migrate'],
      'PATCH /api/projects/:projectSlug/board/stories/:storyId': ['hammoc_board_story_status'],
      'POST /api/projects/:projectSlug/board/issues/:issueId/attachments': 'browser-only',
      'GET /api/projects/:projectSlug/board/issues/:issueId/attachments': ['hammoc_board_issue_read'],
      'GET /api/projects/:projectSlug/board/issues/:issueId/attachments/:filename': 'browser-only',
      'DELETE /api/projects/:projectSlug/board/issues/:issueId/attachments/:filename': ['hammoc_board_attachment_delete'],
    });

    const cardMenu = CLIENT_ASSEMBLED_ACTIONS.filter((a) => a.surface === 'pages/ProjectBoardPage.tsx');
    expect(cardMenu).toHaveLength(10);
    for (const a of cardMenu) expect(a.tools).toEqual(['hammoc_board_card_action']);

    for (const name of Object.keys(TOOL_BUNDLES).filter((n) => n.startsWith('hammoc_board_'))) {
      expect(TOOL_BUNDLES[name].bundle).toBe('board');
    }
  });

  it('the tool-bundle settings fields link to the 61.10 tools (Story 61.2 → 61.10)', () => {
    const gapTools = (key: string) => ROUTE_COVERAGE[key].gaps?.filter((g) => /hammocTools|HammocTools|hammocToolCatalog/.test(g.form)).map((g) => g.tools);
    expect(gapTools('PATCH /api/projects/:projectSlug/settings')).toEqual([['hammoc_harness_tool_bundles_update']]);
    expect(gapTools('GET /api/projects/:projectSlug/settings')).toEqual([['hammoc_harness_tool_bundles_read']]);
    expect(gapTools('PATCH /api/preferences')).toEqual([['hammoc_harness_tool_bundles_update']]);
    expect(gapTools('GET /api/preferences')).toEqual([['hammoc_harness_tool_bundles_read']]);
  });

  it('Story 61.10: the harness routes link to the harness tools, code-execution surfaces went to 61.14 (now linked) and transcript retention to 61.15', () => {
    const H = '/api/harness';
    const route = (key: string) => ROUTE_COVERAGE[key].tools;
    expect(route(`GET ${H}/claude-md`)).toEqual(['hammoc_harness_claude_md_read']);
    expect(route(`PUT ${H}/claude-md`)).toEqual(['hammoc_harness_claude_md_write']);
    expect(route(`POST ${H}/claude-md`)).toEqual(['hammoc_harness_claude_md_write']);
    for (const kind of ['skills', 'commands', 'agents']) expect(route(`GET ${H}/${kind}`), kind).toEqual(['hammoc_harness_items_list']);
    for (const key of [`GET ${H}/skills/:name`, `GET ${H}/skills/:name/bundle/*`, `GET ${H}/commands/*`, `GET ${H}/agents/:name`]) {
      expect(route(key), key).toEqual(['hammoc_harness_item_read']);
    }
    for (const key of [`PUT ${H}/skills/:name`, `PUT ${H}/commands/*`, `PUT ${H}/agents/:name`]) {
      expect(route(key), key).toEqual(['hammoc_harness_body_update', 'hammoc_harness_item_write']);
    }
    expect(route(`POST ${H}/commands`)).toEqual(['hammoc_harness_item_write']);
    expect(route(`POST ${H}/agents`)).toEqual(['hammoc_harness_item_write']);
    for (const key of [`POST ${H}/skills/copy`, `POST ${H}/commands/copy`, `POST ${H}/commands/copy-directory`, `POST ${H}/agents/copy`]) {
      expect(route(key), key).toEqual(['hammoc_harness_item_copy']);
    }
    expect(route(`PUT ${H}/skills/:name/bundle/*`)).toEqual(['hammoc_harness_skill_file_write']);
    expect(route(`DELETE ${H}/commands/*`)).toEqual(['hammoc_harness_item_delete']);
    expect(route(`DELETE ${H}/agents/:name`)).toEqual(['hammoc_harness_item_delete']);
    // RU-05.1 v2 verify24 carry-over B: the skill-folder delete stays out — the item-delete tool takes commands / agents only.
    expect(ROUTE_COVERAGE[`DELETE ${H}/skills/:name`]?.excluded?.category).toBe('alternative');
    expect(ROUTE_COVERAGE[`DELETE ${H}/skills/:name`]?.excluded?.reason).toMatch(/hammoc_harness_item_delete .*commands and agents only/);
    expect(route(`POST ${H}/commands/replace-secret-with-env-ref`)).toEqual(['hammoc_harness_secret_env_ref']);
    expect(route(`POST ${H}/agents/replace-secret-with-env-ref`)).toEqual(['hammoc_harness_secret_env_ref']);
    expect(route(`POST ${H}/skills/bundled-toggle`)).toEqual(['hammoc_harness_bundled_skill_toggle']);
    expect(route(`GET ${H}/output-styles`)).toEqual(['hammoc_harness_output_styles_list']);
    expect(route(`PUT ${H}/output-styles/active`)).toEqual(['hammoc_harness_output_style_apply']);
    expect(route(`GET ${H}/share-scope`)).toEqual(['hammoc_harness_share_scope']);
    expect(route(`POST ${H}/share-scope/:projectSlug/append-gitignore`)).toEqual(['hammoc_harness_gitignore_local_pattern']);
    expect(ROUTE_COVERAGE[`POST ${H}/share-scope/:projectSlug/append-gitignore`].gaps?.map((g) => g.excluded?.category)).toEqual(['decision']);
    expect(route(`GET ${H}/lint`)).toEqual(['hammoc_harness_lint']);
    expect(route(`GET ${H}/onboarding-status`)).toEqual(['hammoc_harness_onboarding_status']);
    expect(route(`GET ${H}/bmad-config/:projectSlug`)).toEqual(['hammoc_harness_bmad_config_read']);
    expect(route(`PATCH ${H}/bmad-config/:projectSlug`)).toEqual(['hammoc_harness_bmad_config_update']);
    expect(route(`PUT ${H}/bmad-config/:projectSlug/raw`)).toEqual(['hammoc_harness_bmad_config_update']);
    for (const key of [`GET ${H}/observability/tokenizer-pref`, `GET ${H}/observability/:projectSlug/mcp-calls`, `GET ${H}/observability/:projectSlug/token-attribution`]) {
      expect(route(key), key).toEqual(['hammoc_harness_observability']);
    }
    expect(route(`PUT ${H}/observability/tokenizer-pref`)).toEqual(['hammoc_harness_tokenizer_set']);
    expect(route(`POST ${H}/observability/:projectSlug/exact-count`)).toEqual(['hammoc_harness_token_count_exact']);
    expect(route(`GET ${H}/marketplace/:projectSlug/catalog`)).toEqual(['hammoc_harness_marketplace_catalog']);

    // SM decision 1: code-execution / guard surfaces → 61.14, transcript retention → 61.15 (both linked now).
    expect(route(`GET ${H}/transcript-retention`)).toEqual(['hammoc_harness_transcript_retention_read']);
    expect(route(`PUT ${H}/transcript-retention`)).toEqual(['hammoc_harness_transcript_retention_set']);

    // The generic file routes stay excluded; the permission-rules form is named as opened (SM decision 5).
    for (const key of [`GET ${H}/read`, `PUT ${H}/write`, `POST ${H}/patch-structured`]) {
      expect(ROUTE_COVERAGE[key].excluded?.category, key).toBe('alternative');
      expect(ROUTE_COVERAGE[key].note, key).toMatch(/hammoc_harness_permissions_(read|update)/);
    }
    // The split preference fields.
    const prefGaps = ROUTE_COVERAGE['PATCH /api/preferences'].gaps ?? [];
    expect(prefGaps.find((g) => /harnessLintRules/.test(g.form))?.tools).toEqual(['hammoc_harness_lint_rules_update']);
    expect(prefGaps.find((g) => /observabilityTokenizer/.test(g.form))?.tools).toEqual(['hammoc_harness_tokenizer_set']);
    // The onboarding banner opens a conversation with %harness-onboarding — the existing session start.
    expect(CLIENT_ASSEMBLED_ACTIONS.find((a) => a.surface === 'components/overview/HarnessOnboardingBanner.tsx')?.tools).toEqual(['hammoc_session_start']);

    for (const name of Object.keys(TOOL_BUNDLES).filter((n) => n.startsWith('hammoc_harness_'))) expect(TOOL_BUNDLES[name].bundle).toBe('harness');
  });

  it('Story 61.14: the hook / MCP server / plugin / Codex hook / context-builder routes link to the harness code tools', () => {
    const H = '/api/harness';
    const route = (key: string) => ROUTE_COVERAGE[key].tools;
    for (const key of [`GET ${H}/hooks`, `GET ${H}/hooks/:event/:groupIndex/:hookIndex`]) expect(route(key), key).toEqual(['hammoc_harness_hooks_read']);
    for (const key of [`POST ${H}/hooks`, `PUT ${H}/hooks/:event/:groupIndex/:hookIndex`]) expect(route(key), key).toEqual(['hammoc_harness_hook_write']);
    expect(route(`POST ${H}/hooks/copy`)).toEqual(['hammoc_harness_hook_copy']);
    expect(route(`DELETE ${H}/hooks/:event/:groupIndex/:hookIndex`)).toEqual(['hammoc_harness_hook_delete']);
    for (const key of [`GET ${H}/mcps`, `GET ${H}/mcps/:name`]) expect(route(key), key).toEqual(['hammoc_harness_mcp_servers_read']);
    expect(route(`PUT ${H}/mcps/:name`)).toEqual(['hammoc_harness_mcp_server_write']);
    expect(route(`POST ${H}/mcps/copy`)).toEqual(['hammoc_harness_mcp_server_copy']);
    expect(route(`DELETE ${H}/mcps/:name`)).toEqual(['hammoc_harness_mcp_server_delete']);
    expect(route(`GET ${H}/plugins`)).toEqual(['hammoc_harness_plugins_list']);
    expect(route(`POST ${H}/plugins/toggle`)).toEqual(['hammoc_harness_plugin_toggle']);
    // The enabled-plugin dependency list rides on the plugin list (SM decision 2).
    expect(route(`GET ${H}/bundle/plugin-deps`)).toEqual(['hammoc_harness_plugins_list']);
    expect(ROUTE_COVERAGE[`GET ${H}/bundle/plugin-deps`].note).toMatch(/same service function/);
    expect(route(`GET ${H}/codex-hooks`)).toEqual(['hammoc_harness_codex_hooks_read']);
    expect(route(`POST ${H}/codex-hooks/revoke`)).toEqual(['hammoc_harness_codex_hook_revoke']);
    // Approving a Codex hook and trusting a project stay the person's (decision 3).
    for (const key of [`POST ${H}/codex-hooks/approve`, `POST ${H}/codex-hooks/trust-project`]) expect(ROUTE_COVERAGE[key].excluded?.category, key).toBe('decision');
    expect(route(`GET ${H}/context-builder/:projectSlug`)).toEqual(['hammoc_harness_context_builder_read']);
    for (const key of [`PUT ${H}/context-builder/:projectSlug`, `POST ${H}/context-builder/:projectSlug/disable`]) expect(route(key), key).toEqual(['hammoc_harness_context_builder_write']);
  });
  it('only the seven decision-3 categories exist', () => {
    expect([...EXCLUSION_CATEGORIES].sort()).toEqual(
      ['alternative', 'browser-only', 'decision', 'dev-only', 'disconnect', 'infrastructure', 'security'].sort(),
    );
  });
});

// ── the scanner fails closed on shapes it cannot read ──

describe('scanner (fail-closed)', () => {
  it('reads a route path on the next line and skips commented-out routes', () => {
    const src = `const router = Router();\n// router.get('/old', h);\nrouter.post(\n  '/next-line',\n  h,\n);\nrouter.get("/dq", h);`;
    expect(scanRouterFile(src, 'f.ts')).toEqual([
      { method: 'POST', path: '/next-line' },
      { method: 'GET', path: '/dq' },
    ]);
  });

  it('fails on a non-literal route path', () => {
    expect(() => scanRouterFile("const router = Router();\nrouter.get(PATH, h);", 'f.ts')).toThrow(/not a string literal/);
    expect(() => scanRouterFile('const router = Router();\nrouter.get(`/t`, h);', 'f.ts')).toThrow(/not a string literal/);
  });

  it('fails on router.use / router.route / router.all and on a second router', () => {
    expect(() => scanRouterFile("const router = Router();\nrouter.use('/x', sub);", 'f.ts')).toThrow(/router\.use/);
    expect(() => scanRouterFile("const router = Router();\nrouter.route('/x');", 'f.ts')).toThrow(/router\.route/);
    expect(() => scanRouterFile("const router = Router();\nrouter.all('/x', h);", 'f.ts')).toThrow(/router\.all/);
    expect(() => scanRouterFile('const router = Router();\nconst r2 = Router();', 'f.ts')).toThrow(/exactly one Router/);
    expect(() => scanRouterFile("const apiRouter = Router();\napiRouter.get('/x', h);", 'f.ts')).toThrow(/not bound to `router`/);
  });

  const appHead = "import aRoutes from './routes/a.js';\n";
  it('reads mounts, guard+router mounts, double mounts and constant direct paths', () => {
    const src =
      appHead +
      "app.use(express.json());\napp.post(MCP, h);\napp.get('/health', h);\napp.use('/api/a', aRoutes);\n" +
      "app.use('/api/a', async (req, res, next) => { next(); }, aRoutes);\napp.use('/api/p/:s', relocationProjectRouteGuard);\napp.use('/api/p', legacyProjectSlugRoute);\napp.set('x', 1);";
    expect(scanApp(src, { MCP: '/mcp' })).toEqual({
      mounts: [{ prefix: '/api/a', file: 'a' }],
      direct: [
        { method: 'POST', path: '/mcp' },
        { method: 'GET', path: '/health' },
      ],
    });
  });

  it('reads a router imported beside named exports, mounted behind its own guard', () => {
    const src = "import bRoutes, { bGuard } from './routes/b.js';\napp.use('/api/b', bGuard, bRoutes);";
    expect(scanApp(src, {})).toEqual({ mounts: [{ prefix: '/api/b', file: 'b' }], direct: [] });
  });

  it('fails on an unknown pathless middleware, an unknown prefix mount, an unresolved constant, an unknown app method', () => {
    expect(() => scanApp(appHead + 'app.use(mysteryMiddleware);', {})).toThrow(/unknown pathless/);
    expect(() => scanApp(appHead + "app.use('/api/x', otherThing);", {})).toThrow(/neither a known router mount/);
    expect(() => scanApp(appHead + 'app.get(SOME_PATH, h);', {})).toThrow(/neither a literal nor a known constant/);
    expect(() => scanApp(appHead + "app.all('/x', h);", {})).toThrow(/unreadable app shape/);
  });

  it('reads interface members, quoted or not, ignoring nested payload fields', () => {
    const src = "export interface ClientToServerEvents {\n  'a:b': (data: {\n    'nested': string;\n  }) => void;\n  plain: () => void;\n}\n";
    expect(scanClientEvents(src)).toEqual(['a:b', 'plain']);
  });
});
