/**
 * Prompt Schedule Routes (Story 50.4, Epic 50) — the ledger's REST surface.
 *
 * GET  /                      — active reservations + cap + serverTimezone (one round-trip)
 * POST /                      — create a reservation (human entrance; origin fixed to 'user')
 * POST /:id/cancel            — active → cancelled; not-found → 404, not-active → 409
 * GET  /auto-resume-decision  — last limit-auto-resume judgment (session key → queue fallback)
 *
 * Ledger reads are REST on purpose — the 50.1 decision this story inherits: zero new
 * socket events, fetch-on-mount + refetch-after-action is the whole sync model.
 * The static /auto-resume-decision path is registered BEFORE the /:id/cancel param
 * route by construction (different methods anyway, but the order keeps intent obvious).
 *
 * A reservation carries a prompt as long as chat accepts, so POST / sizes its own body
 * (freeTextJsonParser — middleware/jsonBody.ts); the cancel body is tiny and stays on the
 * global parser. Auth is automatic: this mounts under /api and is not in PUBLIC_ROUTES.
 */

import { Router } from 'express';
import { promptScheduleController } from '../controllers/promptScheduleController.js';
import { freeTextJsonParser } from '../middleware/jsonBody.js';

const router = Router();

router.get('/', promptScheduleController.list);
router.post('/', freeTextJsonParser, promptScheduleController.create);
router.get('/auto-resume-decision', promptScheduleController.autoResumeDecision);
router.post('/:id/cancel', promptScheduleController.cancel);

export default router;
