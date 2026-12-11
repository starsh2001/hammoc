import { Request, Response } from 'express';
import { cliService } from '../services/cliService.js';
import { codexCliService } from '../services/codexCliService.js';
import { codexInstallService } from '../services/codexInstallService.js';
import { projectService } from '../services/projectService.js';
import { getIO } from '../handlers/websocket.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('cliController');

/**
 * Get CLI status including installation, authentication, and API key status
 * GET /api/cli-status
 */
export async function getCliStatus(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const status = await cliService.getStatus();
    log.info('CLI status check result:', {
      cliInstalled: status.cliInstalled,
      authenticated: status.authenticated,
      apiKeySet: status.apiKeySet,
      error: status.error,
    });

    if (status.error) {
      // Return status with error info (still 200, as this is informational)
      res.json(status);
      return;
    }

    res.json(status);
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'Unknown error occurred';

    res.status(500).json({
      error: {
        code: 'CLI_EXECUTION_ERROR',
        message: req.t!('cli.error.executionFailed'),
        ...(process.env.NODE_ENV === 'development' && { details: message }),
      },
    });
  }
}

/**
 * Get Codex CLI availability status (Epic 41, Story 41.3)
 * GET /api/codex-status
 *
 * Data source for the session-creation pre-block (41.3 server gate) and the
 * 41.4 engine-selection UI. Probe failures return HTTP 200 with
 * `cliInstalled:false` + `error` (informational, same shape as /api/cli-status).
 */
export async function getCodexStatus(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const status = await codexCliService.getStatus();
    log.info('Codex status check result:', {
      cliInstalled: status.cliInstalled,
      authenticated: status.authenticated,
      version: status.version,
      error: status.error,
    });

    res.json(status);
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'Unknown error occurred';

    res.status(500).json({
      error: {
        code: 'CLI_EXECUTION_ERROR',
        message: req.t!('cli.error.executionFailed'),
        ...(process.env.NODE_ENV === 'development' && { details: message }),
      },
    });
  }
}

/**
 * Start (or join) the managed Codex install without waiting for it; when it ends, log the
 * outcome and tell every screen to refetch the Codex status. Shared by the route below and
 * the MCP install tool (Story 61.9).
 */
export function startCodexInstall(): void {
  void codexInstallService.install().then((result) => {
    if (result.ok) log.info('Managed Codex install finished:', result.binaryPath);
    else log.warn('Managed Codex install failed:', { reason: result.reason, errorMessage: result.errorMessage });
    // Every useCodexStatus consumer refetches — the clicking screen polls on its own, but
    // other gates mounted beside it read their status before the install started.
    try {
      getIO().emit('codex:status-changed');
    } catch {
      /* io not ready (tests) — the clicking screen's polling still lands the outcome */
    }
  });
}

/**
 * Start the managed Codex install (Story BS-41)
 * POST /api/codex/install
 *
 * Starts the install — or joins the one already running (a second click, the
 * boot-time install) — and answers with the current status without waiting:
 * the download is large (MANAGED_CODEX_DOWNLOAD_MB), so the client polls GET /api/codex-status for the
 * progress instead of holding this request open. The outcome lands in the
 * status (`install.phase` idle/failed, `cliInstalled`).
 */
export async function installCodex(req: Request, res: Response): Promise<void> {
  try {
    startCodexInstall();
    res.json(await codexCliService.getStatus());
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error occurred';
    res.status(500).json({
      error: {
        code: 'CLI_EXECUTION_ERROR',
        message: req.t!('cli.error.executionFailed'),
        ...(process.env.NODE_ENV === 'development' && { details: message }),
      },
    });
  }
}

/**
 * Get the Codex model catalog (Epic 41, Story 41.4)
 * GET /api/codex-models
 *
 * Live `model/list` via a short-lived app-server, TTL-cached in
 * codexCliService. Failure is graceful: HTTP 200 + `{models: [], error}` —
 * the client falls back to the "Default (Codex config)" option only.
 *
 * Optional `?projectSlug=` (RU-08 v2 verify23 new-A): the config model is read for
 * that project's folder — the `cwd` the engine opens the conversation's thread in,
 * where a trusted project's own Codex config may set another model. An unknown
 * project falls back to the home config, as screens without a project do.
 */
export async function getCodexModels(
  req: Request,
  res: Response
): Promise<void> {
  const projectSlug = typeof req.query.projectSlug === 'string' ? req.query.projectSlug : '';
  let projectDir: string | undefined;
  if (projectSlug) {
    try {
      projectDir = await projectService.resolveOriginalPath(projectSlug);
    } catch (error) {
      log.debug('Codex models: project not resolved, using the home config:', error instanceof Error ? error.message : error);
    }
  }
  const result = await codexCliService.listModels(projectDir);
  if (result.error) {
    log.warn('Codex models fetch returned error:', result.error);
  }
  res.json(result);
}

/**
 * Get live Codex usage/rate limits (Epic 44, Story 44.5)
 * GET /api/codex-usage
 *
 * Always a LIVE `account/rateLimits/read` via a short-lived app-server — no
 * TTL cache (live-only principle). Failure is graceful: HTTP 200 +
 * `unavailableReason` enum ('cli-missing' | 'not-authenticated' |
 * 'probe-failed') — the client localizes the reason (no server.json keys).
 */
export async function getCodexUsage(
  _req: Request,
  res: Response
): Promise<void> {
  const result = await codexCliService.readRateLimits();
  if (result.unavailableReason) {
    log.info('Codex usage read unavailable:', result.unavailableReason);
  }
  res.json(result);
}

/**
 * Get the live Codex rate-limit reset credit stock
 * GET /api/codex-reset-credits
 *
 * Separate channel from /api/codex-usage: the app-server usage payload carries
 * no credit block, so this reads the ChatGPT backend directly. Failure is
 * graceful (HTTP 200 + `unavailableReason` enum), matching the usage route.
 */
export async function getCodexResetCredits(
  _req: Request,
  res: Response
): Promise<void> {
  const result = await codexCliService.readResetCredits();
  if (result.unavailableReason) {
    log.info('Codex reset-credit read unavailable:', result.unavailableReason);
  }
  res.json(result);
}

/**
 * Spend one Codex rate-limit reset credit
 * POST /api/codex-reset-credits/consume
 *
 * The service re-reads the gate before spending and verifies the outcome after,
 * so `applied` reflects a confirmed reset rather than a bare 2xx. Failures stay
 * HTTP 200 + `failureReason` so the client can localize every outcome.
 */
export async function consumeCodexResetCredit(
  _req: Request,
  res: Response
): Promise<void> {
  const result = await codexCliService.consumeResetCredit();
  if (!result.applied) {
    log.info('Codex reset-credit consume not applied:', result.failureReason);
  }
  res.json(result);
}
