/**
 * Debug Routes - Server-side logging and test helpers (dev only)
 */

import { Router, Request, Response, NextFunction } from 'express';
import { appendFileSync, mkdirSync, existsSync } from 'fs';
import path from 'path';
import { createLogger } from '../utils/logger.js';
import { resolveDebugToggles } from '../utils/debugDefaults.js';
import { getIO, setChainDrainFailureInjection } from '../handlers/websocket.js';
import { sharedSessionOwnershipLedger } from '../services/scriptRunner/sessionOwnership.js';
import { preferencesService } from '../services/preferencesService.js';

const log = createLogger('debugRoute');

/**
 * Runtime gate in front of /api/debug/* under HAMMOC_DEBUG (Story BS-6): the "Test Endpoints"
 * toggle (debugTestEndpoints) opens/closes the routes live. The stored preference wins — an
 * explicit OFF closes what ENABLE_TEST_ENDPOINTS opened; the env var is the default when unset.
 */
export async function debugEndpointsGuard(_req: Request, res: Response, next: NextFunction): Promise<void> {
  const prefs = await preferencesService.readPreferences();
  if (!resolveDebugToggles(prefs).testEndpoints) {
    res.status(403).json({ error: { code: 'DEBUG_ENDPOINTS_DISABLED', message: 'Debug endpoints disabled' } });
    return;
  }
  next();
}

const router = Router();

// Logs directory, created LAZILY on first write. app.ts imports this module
// statically even when debug routes are never mounted, so creating the
// directory at import time (a) littered an empty `logs/` into whatever cwd
// the server was launched from and (b) crashed the whole boot with EACCES
// when the cwd was not writable (systemd WorkingDirectory unset, Task
// Scheduler's System32 default).
const logsDir = path.join(process.cwd(), 'logs');

// Current log file path (rotates daily); ensures the directory exists.
function getCurrentLogFile(): string {
  if (!existsSync(logsDir)) {
    mkdirSync(logsDir, { recursive: true });
  }
  const date = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
  return path.join(logsDir, `debug-${date}.log`);
}

function formatEntry(entry: { ts?: string; category: string; event: string; data?: Record<string, unknown> }): string {
  const ts = entry.ts || new Date().toISOString();
  const dataStr = entry.data ? ' ' + JSON.stringify(entry.data) : '';
  return `[${ts}] [${entry.category}] ${entry.event}${dataStr}\n`;
}

/**
 * POST /api/debug/log
 * Append client-side debug logs to server file (supports single or batch)
 */
router.post('/log', (req: Request, res: Response) => {
  const logFile = getCurrentLogFile();

  try {
    // Batch mode: { batch: LogEntry[] }
    if (req.body.batch && Array.isArray(req.body.batch)) {
      const lines = req.body.batch
        .filter((e: Record<string, unknown>) => e.category && e.event)
        .map(formatEntry)
        .join('');
      if (lines) {
        appendFileSync(logFile, lines, 'utf-8');
      }
      res.status(200).json({ success: true });
      return;
    }

    // Single mode: { category, event, data, timestamp }
    const { category, event } = req.body;
    if (!category || !event) {
      res.status(400).json({ error: 'Missing category or event' });
      return;
    }

    appendFileSync(logFile, formatEntry(req.body), 'utf-8');
    res.status(200).json({ success: true });
  } catch (err) {
    log.error('Failed to write log:', err);
    res.status(500).json({ error: 'Failed to write log' });
  }
});

/**
 * POST /api/debug/kill-ws
 * Forcibly disconnect WebSocket sockets for a session (dev test helper for R-01-01).
 * Body: { sessionId?: string } — if omitted, disconnects all connected sockets.
 */
router.post('/kill-ws', async (req: Request, res: Response) => {
  try {
    const io = getIO();
    const { sessionId } = req.body as { sessionId?: string };

    if (sessionId) {
      const room = io.sockets.adapter.rooms.get(`session:${sessionId}`);
      if (!room || room.size === 0) {
        res.status(404).json({ error: 'No sockets found for sessionId', sessionId });
        return;
      }
      let count = 0;
      for (const socketId of room) {
        const sock = io.sockets.sockets.get(socketId);
        if (sock) {
          sock.disconnect(true);
          count++;
        }
      }
      log.info(`kill-ws: disconnected ${count} socket(s) for session ${sessionId}`);
      res.status(200).json({ success: true, disconnected: count, sessionId });
    } else {
      // Disconnect all connected sockets (no sessionId filter)
      const sockets = await io.fetchSockets();
      for (const sock of sockets) {
        sock.disconnect(true);
      }
      log.info(`kill-ws: disconnected all ${sockets.length} socket(s)`);
      res.status(200).json({ success: true, disconnected: sockets.length });
    }
  } catch (err) {
    log.error('kill-ws failed:', err);
    res.status(500).json({ error: String(err) });
  }
});

/**
 * POST /api/debug/fail-next-chain-item
 * Inject a synthetic failure into the next N chain drain attempts for a session
 * (dev test helper for G-02-02 retry / failure-persistence scenarios).
 * Body: { sessionId: string; count?: number }  (count defaults to 1)
 */
router.post('/fail-next-chain-item', (req: Request, res: Response) => {
  const { sessionId, count } = req.body as { sessionId?: string; count?: number };
  if (!sessionId || typeof sessionId !== 'string') {
    res.status(400).json({ error: 'sessionId is required' });
    return;
  }
  const times = typeof count === 'number' && count > 0 ? Math.floor(count) : 1;
  setChainDrainFailureInjection(sessionId, times);
  log.info(`fail-next-chain-item: session=${sessionId} times=${times}`);
  res.status(200).json({ success: true, sessionId, count: times });
});

/**
 * POST /api/debug/runner-own
 * Take script-runner ownership of a session on the shared ledger (integration-test
 * helper for Y-01 scenarios). Ledger-level only — the runner itself is untouched;
 * owning here fires the whole existing chain (ownership broadcast → chip/banner,
 * the run's-own-input parking / interjection recording — Story 59.4).
 * Body: { sessionId: string; projectSlug: string; displayName?: string; instanceId?: string }
 * 409 when the session is already owned (Story 54.3) — the owner's instanceId is returned.
 */
router.post('/runner-own', (req: Request, res: Response) => {
  const { sessionId, projectSlug, displayName, instanceId: requestedId } = req.body as {
    sessionId?: string;
    projectSlug?: string;
    displayName?: string;
    /** Name an existing instance as the owner (its banner summary and link
     * then show real data); absent = a fresh `debug-…` id. */
    instanceId?: string;
  };
  if (!sessionId || typeof sessionId !== 'string') {
    res.status(400).json({ error: 'sessionId is required' });
    return;
  }
  if (!projectSlug || typeof projectSlug !== 'string') {
    res.status(400).json({ error: 'projectSlug is required' });
    return;
  }
  // Story 54.3 (AC7): the ledger is latest-wins, so a second own would
  // silently take a session away from a REAL runner instance (or another
  // debug owner) — refuse an already-owned session and leave the ledger alone.
  const current = sharedSessionOwnershipLedger.ownerOf(sessionId);
  if (current) {
    res.status(409).json({ error: 'Session is already owned', sessionId, instanceId: current.instanceId });
    return;
  }
  const instanceId =
    typeof requestedId === 'string' && requestedId
      ? requestedId
      : `debug-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  sharedSessionOwnershipLedger.own(sessionId, {
    instanceId,
    projectSlug,
    ...(typeof displayName === 'string' && displayName ? { displayName } : {}),
    hooks: {
      pendingRequestId: () => undefined,
    },
  });
  log.info(`runner-own: session=${sessionId} project=${projectSlug} instance=${instanceId}`);
  res.status(200).json({ success: true, sessionId, instanceId });
});

/**
 * POST /api/debug/runner-release
 * Release a debug-owned session from the shared ledger.
 * Body: { sessionId: string } — 404 when the session is not owned.
 */
router.post('/runner-release', (req: Request, res: Response) => {
  const { sessionId } = req.body as { sessionId?: string };
  if (!sessionId || typeof sessionId !== 'string') {
    res.status(400).json({ error: 'sessionId is required' });
    return;
  }
  const released = sharedSessionOwnershipLedger.release(sessionId);
  if (!released) {
    res.status(404).json({ error: 'Session is not owned', sessionId });
    return;
  }
  log.info(`runner-release: session=${sessionId}`);
  res.status(200).json({ success: true, sessionId });
});

export default router;
