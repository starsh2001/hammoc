/**
 * Story 64.2: human confirmation cards — the conversation screen's reads.
 *
 * GET /:sessionId — the conversation's cards (`HumanConfirmationState`), read when the
 * conversation opens and on every socket (re)connect; changes arrive as `confirmation:cards`
 * pushes to the session room. No source code in it.
 * GET /:sessionId/:cardId/source — the edited code an OPEN card would resume on, for the card
 * to compare with the run's current source (null when there is none or the card has ended);
 * Story 64.3: also an open tool-call / run-level card's folded input values (`values`, by item
 * name — null likewise), which the card and the decisions list carry only the length of.
 *
 * Reads only: a card is answered over the socket (`decisions:respond`), never here.
 * Mounted at /api/confirmations; auth is automatic (not in PUBLIC_ROUTES).
 */

import { Router } from 'express';
import type { HumanConfirmationState } from '@hammoc/shared';
import { humanConfirmationLedger } from '../services/humanConfirmationService.js';

const router = Router();

router.get('/:sessionId', (req, res) => {
  res.json(humanConfirmationLedger.listForSession(req.params.sessionId) satisfies HumanConfirmationState);
});

router.get('/:sessionId/:cardId/source', (req, res) => {
  res.json({
    source: humanConfirmationLedger.sourceOf(req.params.sessionId, req.params.cardId),
    values: humanConfirmationLedger.foldedValuesOf(req.params.sessionId, req.params.cardId),
  });
});

export default router;
