/**
 * Express App Factory
 * [Source: Story 2.4 - Task 2]
 *
 * Changed from sync to async pattern to support
 * loading persisted session secret from config file.
 */

import path from 'path';
import { fileURLToPath } from 'url';
import { existsSync } from 'fs';
import express, { Express, Request, Response } from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import cliRoutes from './routes/cli.js';
import authRoutes from './routes/auth.js';
import projectsRoutes from './routes/projects.js';
import sessionsRoutes from './routes/sessions.js';
import commandsRoutes from './routes/commands.js';
import preferencesRoutes from './routes/preferences.js';
import accountRoutes from './routes/account.js';
import accountsRoutes from './routes/accounts.js';
import debugRoutes, { debugEndpointsGuard } from './routes/debug.js';
import fileSystemRoutes from './routes/fileSystem.js';
import bmadStatusRoutes from './routes/bmadStatus.js';
import methodologyStatusRoutes from './routes/methodologyStatus.js';
import gitRoutes from './routes/git.js';
import dashboardRoutes from './routes/dashboard.js';
import representativeRoutes from './routes/representative.js';
import boardRoutes from './routes/board.js';
import scriptRunnerRoutes from './routes/scriptRunner.js';
import scriptRunnerGlobalRoutes from './routes/scriptRunnerGlobal.js';
import imageRoutes from './routes/images.js';
import serverRoutes from './routes/server.js';
import configRoutes from './routes/config.js';
import harnessRoutes from './routes/harness.js';
import snippetsRoutes from './routes/snippets.js';
import systemBrowseRoutes from './routes/systemBrowse.js';
import diskSpaceRoutes from './routes/diskSpace.js';
import backupRoutes from './routes/backup.js';
import confirmationRoutes from './routes/confirmations.js';
import promptScheduleRoutes from './routes/promptSchedule.js';
import relocationRoutes from './routes/relocations.js';
import projectArchiveRoutes from './routes/projectArchives.js';
import g2Routes from './routes/g2.js';
import htmlPreviewAssetRoutes from './routes/htmlPreviewAssets.js';
import { createSessionMiddleware } from './middleware/session.js';
import { authMiddlewareWithExclusions } from './middleware/auth.js';
import { originGuard } from './middleware/originGuard.js';
import { requestOriginMiddleware } from './utils/requestOrigin.js';
import { warnIfProxyMisconfigured } from './utils/networkUtils.js';
import { relocationProjectRouteGuard } from './middleware/relocationGuard.js';
import { legacyProjectSlugRoute } from './middleware/legacyProjectSlug.js';
import { i18nMiddleware } from './middleware/i18n.js';
import { freeTextJsonParser, globalJsonParser, payloadTooLargeHandler } from './middleware/jsonBody.js';
import { hammocMcpService, HAMMOC_MCP_ROUTE } from './services/hammocMcpService.js';
import { config } from './config/index.js';
import { createLogger } from './utils/logger.js';
import { slowRequestTimer } from './utils/requestTiming.js';

// Initialize server i18n (Epic 22)
import './i18n.js';

const log = createLogger('app');

/**
 * Create and configure Express app
 * @returns Configured Express application
 */
export async function createApp(): Promise<Express> {
  const app = express();

  // Express reads X-Forwarded-Proto through this setting, and the session
  // cookie gets its Secure flag from the protocol it reports. Without
  // TRUST_PROXY only a proxy on this machine (loopback peer) is believed —
  // enough for a same-host HTTPS tunnel to get Secure cookies, and a lie in
  // that header only changes the liar's own cookie. Express's req.ip follows
  // the same setting and must not drive security decisions: client addresses
  // come from extractRequestIP (utils/networkUtils.ts), which never trusts
  // forwarding headers unless TRUST_PROXY is set.
  app.set('trust proxy', config.server.trustProxy ? 1 : 'loopback');

  // Story 66.3: a `slow-request:` line for any request slower than 300 ms to its response head —
  // first, so body parsing, session and auth count too.
  app.use(slowRequestTimer());

  // One-time log hint when a proxy is in front but proxy trust does not fit it.
  app.use((req, _res, next) => {
    warnIfProxyMisconfigured(req);
    next();
  });

  // Security headers (X-Frame-Options, X-Content-Type-Options, CSP, etc.)
  // HSTS and crossOriginOpenerPolicy are only useful behind a TLS-terminating proxy.
  // Sending them over plain HTTP causes browsers to force-upgrade to HTTPS,
  // breaking direct HTTP access (e.g. VPN/LAN at http://192.168.x.x:3000).
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // 'wasm-unsafe-eval' permits WebAssembly.instantiate without allowing
        // JS eval. Required by Shiki's oniguruma-to-es WASM highlighter.
        scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'", 'ws:', 'wss:'],
        fontSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        // Helmet defaults include upgrade-insecure-requests, which forces
        // browsers to upgrade all HTTP sub-resources to HTTPS — breaking
        // direct HTTP access. Only enable behind a TLS proxy.
        ...(config.server.trustProxy ? {} : { upgradeInsecureRequests: null }),
      },
    },
    // Helmet's default `no-referrer` also makes the browser send `Origin: null` on
    // Hammoc's own form POSTs (the HTML preview), which the origin guard refuses.
    // `same-origin` still sends nothing to other sites.
    referrerPolicy: { policy: 'same-origin' },
    hsts: config.server.trustProxy,
    crossOriginOpenerPolicy: config.server.trustProxy,
  }));

  // CORS configuration — uses CORS_ORIGIN env var when set, otherwise reflects request origin
  app.use(
    cors({
      origin: config.cors.origin,
      credentials: config.cors.credentials,
    })
  );

  // Request rate limiting is an infrastructure concern (reverse proxy / WAF /
  // API gateway), not the application's. Operators control traffic shaping at
  // the edge where they own the topology (real client IPs, multi-instance
  // accounting, policy rollout) — the app must not duplicate it.

  // Default 100KB JSON parser — except on the routes that size their own bodies (5MB writes,
  // small-body caps), which it would otherwise pre-empt (see middleware/jsonBody.ts).
  app.use(globalJsonParser);

  // Hammoc MCP endpoint (Story 40.1 — Epic 40 foundation, additive mount only).
  // Placed right after the global JSON body parser and BEFORE the web session/auth
  // middleware on purpose: this endpoint is reached by the LOCAL Claude engine over
  // loopback (SDK/CLI runtime MCP injection), never by the browser, so it carries its
  // OWN guard (loopback-only + opaque per-session token) and must not sit behind the web
  // UI's cookie auth. It consumes the already-parsed `req.body` (the transport's
  // documented body-parser seam), sized by its own free-text parser: a tool call carries a
  // whole snippet / script / prompt, past the global 100KB (RU-09.1.2 v2 verify2 new-C).
  // Single path — POST (JSON-RPC), GET (SSE), DELETE (session end). Existing route/WebSocket
  // registration order is unchanged (Hard Constraint 1).
  app.post(HAMMOC_MCP_ROUTE, freeTextJsonParser, (req: Request, res: Response) => hammocMcpService.handleRequest(req, res));
  app.get(HAMMOC_MCP_ROUTE, (req: Request, res: Response) => hammocMcpService.handleRequest(req, res));
  app.delete(HAMMOC_MCP_ROUTE, (req: Request, res: Response) => hammocMcpService.handleRequest(req, res));

  // Response compression (ISSUE-139). Everything this server returns is text —
  // the client bundle, API JSON, session history — so the win is large and flat:
  // the production entry chunk measures 4.83MB raw against 1.38MB gzipped.
  //
  // Registered AFTER the MCP mount on purpose. That endpoint answers with SSE
  // (`text/event-stream`), and a compressor sitting in front of a stream buffers
  // it into silence. Express runs middleware in registration order and the MCP
  // handlers terminate the response themselves, so placing this line below them keeps
  // the whole MCP path uncompressed. The `filter` is the second, belt-and-braces
  // guard: anything that ever declares itself an event stream is skipped even if
  // it is mounted later.
  app.use(
    compression({
      filter: (req: Request, res: Response) => {
        if (String(res.getHeader('Content-Type') ?? '').includes('text/event-stream')) return false;
        return compression.filter(req, res);
      },
    })
  );

  // Session middleware (Story 2.2, 2.4 - must be before routes)
  // Now async to load persisted session secret
  const sessionMiddleware = await createSessionMiddleware();
  app.use(sessionMiddleware);

  // HTML preview assets (RU-12.2 v2 #22): requested from the preview's opaque-origin
  // sandbox with no cookie — a short-lived per-preview token is the credential.
  app.use('/api/html-preview-assets', htmlPreviewAssetRoutes); // = HTML_PREVIEW_ASSET_ROUTE

  // Authentication middleware (Story 2.5 - must be after session)
  app.use(authMiddlewareWithExclusions);

  // i18n middleware (Epic 22 - must be before routes)
  app.use(i18nMiddleware);

  // Cross-origin browser requests that act (after i18n so the 403 is localized)
  app.use(originGuard);

  // The saving browser of a write, for the file watcher's echo (SR-C v2 #3)
  app.use(requestOriginMiddleware);

  // Health check endpoint (AC: 3)
  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });

  // API health endpoint (for client). Public, so monitors and launchers can
  // probe it — but the package metadata (version above all) is for signed-in
  // users only: a version string tells a scanner which known flaws to try.
  app.get('/api/health', (req: Request, res: Response) => {
    const { pkg } = config;
    const timestamp = new Date().toISOString();
    if (!req.session?.authenticated) {
      res.json({ status: 'healthy', timestamp });
      return;
    }
    res.json({
      status: 'healthy',
      version: pkg.version,
      description: pkg.description,
      license: pkg.license,
      author: pkg.author,
      repository: pkg.repository,
      homepage: pkg.homepage,
      timestamp,
    });
  });

  // CLI status routes (Story 1.7)
  app.use('/api', cliRoutes);

  // Auth routes (Story 2.2)
  app.use('/api/auth', authRoutes);

  // RU-09.1.1 v2 #90: an address under a project's name from before Hammoc named folders like
  // the engine (a 1.9.0 screen, a bookmark) is rewritten to its current name before anything reads it.
  app.use('/api/projects', legacyProjectSlugRoute);

  // Story BS-35 (AC10): while a project is being relocated, refuse its writes (and its
  // git routes, which spawn git in the folder) ahead of every project router below.
  app.use('/api/projects/:projectSlug', relocationProjectRouteGuard);

  // Projects routes (Story 3.1)
  app.use('/api/projects', projectsRoutes);

  // Sessions routes (Story 3.3) - mounted under /api/projects for nested resource
  app.use('/api/projects', sessionsRoutes);

  // Commands routes (Story 5.1)
  app.use('/api/projects', commandsRoutes);

  // Preferences routes (global user settings)
  app.use('/api/preferences', preferencesRoutes);

  // Account info routes (Claude Code subscription/provider)
  app.use('/api/account', accountRoutes);

  // Multi-account management routes (Story BS-8) — credential store + switch/remove.
  // Plural path to keep the URL boundary distinct from the singular active-account info above.
  app.use('/api/accounts', accountsRoutes);

  // File System routes (Story 11.1) - file reading and directory listing
  app.use('/api/projects', fileSystemRoutes);

  // BMad Dashboard Status routes (Story 12.1)
  app.use('/api/projects', bmadStatusRoutes);

  // Unified methodology status routes (Epic 43, Story 43.2) — distinct path
  // segment (/methodology-status) so it coexists with /bmad-status above.
  app.use('/api/projects', methodologyStatusRoutes);

  // Git Integration routes (Story 16.1)
  app.use('/api/projects', gitRoutes);

  // Dashboard status aggregation routes (Story 20.1)
  app.use('/api/dashboard', dashboardRoutes);

  // Representative agent residence (Story 60.1)
  app.use('/api/representative', representativeRoutes);

  // Board routes (Story 21.1)
  app.use('/api/projects', boardRoutes);

  // Script-runner hub routes (Story 54.3)
  app.use('/api/projects', scriptRunnerRoutes);
  // ...and the cross-project read Hami's runs page uses
  app.use('/api/runner', scriptRunnerGlobalRoutes);

  // Image serving routes (Story 27.2)
  app.use('/api/projects', imageRoutes);

  // Harness workbench routes (Story 28.0.5) — independent of /api/projects
  // because the user scope (~/.claude) is not nested under any project.
  app.use('/api/harness', harnessRoutes);

  // Snippet management routes (Story 29.2) — Hammoc-native `%name%` system,
  // intentionally separate from `/api/harness/*` so the URL boundary makes
  // the system-of-record obvious.
  app.use('/api/snippets', snippetsRoutes);

  // System browse routes (Story 34.1) — directory-only host filesystem browse
  // for project-path selection. Mounted under /api/system (not /api/projects)
  // because it runs before a project exists, so there is no project boundary.
  // Auth is automatic via authMiddlewareWithExclusions (not in PUBLIC_ROUTES).
  app.use('/api/system', systemBrowseRoutes);
  app.use('/api/system', diskSpaceRoutes);

  // Session backup routes (Story 49.1) — restic detection, destination + credentials,
  // password gate. Mounted at /api/backup because the scope is the machine, not a project.
  // Every handler answers 200 + reason when restic is absent, so the settings screen stays
  // in a guidance state rather than an error banner.
  app.use('/api/backup', backupRoutes);

  // Human confirmation cards (Story 64.2) — a conversation's cards, read by its screen.
  app.use('/api/confirmations', confirmationRoutes);

  // Prompt schedule routes (Story 50.4) — the reservation ledger's REST surface.
  // Mounted at /api/prompt-schedules because the ledger is machine-scoped
  // (~/.hammoc), not project-scoped. Ledger reads are REST by the 50.1 decision:
  // zero new socket events.
  app.use('/api/prompt-schedules', promptScheduleRoutes);

  // Project relocation journal routes (Story BS-35) — list / undo / delete backup.
  app.use('/api/relocations', relocationRoutes);

  // Project archive routes (ISSUE-195) — list / restore / delete. Machine-scoped (~/.hammoc).
  app.use('/api/project-archives', projectArchiveRoutes);

  // G2 glasses accessory (ISSUE-193) — Settings › Accessories › G2. Machine-scoped.
  app.use('/api/g2', g2Routes);

  // Server management routes (restart)
  app.use('/api/server', serverRoutes);

  // Config routes (BS-9: API key persistence)
  app.use('/api/config', configRoutes);

  // Debug routes (server-side logging + test helpers) — dev mode or explicit opt-in.
  // Integration test launcher runs in production mode but sets ENABLE_TEST_ENDPOINTS=true
  // to enable R-01-01 kill-ws test helper.
  if (config.debug.enabled) {
    // Story BS-6: under the HAMMOC_DEBUG gate the routes are always mounted, but wrapped
    // with a runtime guard so the "Test Endpoints" toggle (debugTestEndpoints preference)
    // can enable/disable /api/debug/* live without a restart. The original env var is the
    // default when the preference is unset.
    app.use('/api/debug', debugEndpointsGuard, debugRoutes);
  } else if (
    process.env.NODE_ENV === 'development' ||
    process.env.ENABLE_TEST_ENDPOINTS === 'true'
  ) {
    // Existing behavior when HAMMOC_DEBUG is not set: static env var check only.
    app.use('/api/debug', debugRoutes);
  }

  // Production: serve built client static files
  if (process.env.NODE_ENV === 'production') {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const clientDistPath = path.resolve(__dirname, '../../client/dist');

    if (existsSync(clientDistPath)) {
      app.use(
        express.static(clientDistPath, {
          // Let the SPA fallback below own index.html for EVERY route, `/` included.
          // Left on, static answers `/` itself and the entry HTML goes out under two
          // different policies depending on which URL asked for it.
          index: false,
          setHeaders: (res: Response, filePath: string) => {
            // Vite writes a content hash into every filename under assets/, so a
            // given URL's bytes can never change — the only way to get different
            // content is a different URL. Those are safe to keep forever, which
            // takes the revalidation round-trip off every navigation (ISSUE-139).
            //
            // Everything else at the dist root (index.html, sw.js, the icons) keeps
            // express.static's default of max-age=0 + ETag. That is deliberate: the
            // service worker and the entry HTML are exactly the files that must be
            // allowed to change under a stable URL, and long-caching either one
            // strands the client on a build it can never leave.
            if (filePath.includes(`${path.sep}assets${path.sep}`)) {
              res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            }
          },
        })
      );
      // SPA fallback: non-API routes → index.html
      app.get('*', (_req: Request, res: Response) => {
        // The shell that names the current asset URLs — must never be held past a
        // deploy, or the client keeps asking for chunks that no longer exist.
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(path.join(clientDistPath, 'index.html'));
      });
      log.info(`Serving client from ${clientDistPath}`);
    } else {
      log.warn(`Client build not found at ${clientDistPath} — run "npm run build" first`);
    }
  }

  // A body over any parser's limit answers JSON naming the limit instead of Express's HTML 413.
  app.use(payloadTooLargeHandler);

  return app;
}
