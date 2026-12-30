/**
 * G2 accessory routes (ISSUE-193) — Settings › Accessories › G2.
 *
 * GET    /                — status (on/off, relay state, saved-key presence; never a secret)
 * PUT    /                — { enabled?, relayUrl? } (relayUrl null = the default relay)
 * POST   /soniox          — { apiKey } — tries one temporary-key issue, saves only when it works
 * POST   /soniox/verify   — tries the saved key again
 * DELETE /soniox          — removes the saved key
 * GET    /pairing         — the pairing QR content (holds the E2E key; fetched only on demand)
 * POST   /identity/reset  — new room + E2E key; phones paired before can no longer connect
 *
 * Machine-scoped (the module runs once per server), so mounted at /api/g2. Auth is automatic:
 * it mounts under /api and is not in PUBLIC_ROUTES.
 */

import { Router, type Request, type Response } from 'express';
import { g2Service } from '../services/g2/g2Service.js';
import { isValidRelayUrl } from '../services/g2/g2Store.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('g2Routes');
const router = Router();

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message } });
}

function handle(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response) => {
    fn(req, res).catch((err: unknown) => {
      log.error(`${req.method} ${req.originalUrl}: ${err instanceof Error ? err.message : String(err)}`);
      fail(res, 500, 'G2_ERROR', err instanceof Error ? err.message : String(err));
    });
  };
}

router.get('/', handle(async (_req, res) => {
  res.json(await g2Service.status());
}));

router.put('/', handle(async (req, res) => {
  const body = (req.body ?? {}) as { enabled?: unknown; relayUrl?: unknown };
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    fail(res, 400, 'INVALID_INPUT', 'enabled must be a boolean');
    return;
  }
  if (body.relayUrl !== undefined && body.relayUrl !== null) {
    if (typeof body.relayUrl !== 'string' || !isValidRelayUrl(body.relayUrl.trim())) {
      fail(res, 400, 'INVALID_RELAY_URL', 'relay address must be a wss:// URL');
      return;
    }
  }
  if (body.relayUrl !== undefined) {
    await g2Service.setRelayUrl(typeof body.relayUrl === 'string' ? body.relayUrl.trim() : null);
  }
  if (typeof body.enabled === 'boolean') await g2Service.setEnabled(body.enabled);
  res.json(await g2Service.status());
}));

router.post('/soniox', handle(async (req, res) => {
  const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
  if (!apiKey) {
    fail(res, 400, 'INVALID_INPUT', 'apiKey is required');
    return;
  }
  const check = await g2Service.verifySonioxKey(apiKey);
  if (!check.ok) {
    fail(res, 400, 'SONIOX_KEY_REJECTED', check.error);
    return;
  }
  await g2Service.setSonioxApiKey(apiKey);
  res.json(await g2Service.status());
}));

router.post('/soniox/verify', handle(async (_req, res) => {
  res.json(await g2Service.verifySonioxKey());
}));

router.delete('/soniox', handle(async (_req, res) => {
  await g2Service.setSonioxApiKey(null);
  res.json(await g2Service.status());
}));

router.get('/pairing', handle(async (_req, res) => {
  // The QR content is a credential (the E2E key): never cache it anywhere on the way.
  res.setHeader('Cache-Control', 'no-store');
  res.json({ text: await g2Service.pairingText() });
}));

router.post('/identity/reset', handle(async (_req, res) => {
  await g2Service.resetIdentity();
  res.json(await g2Service.status());
}));

export default router;
