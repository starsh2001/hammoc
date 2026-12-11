/**
 * Story BS-35: relocation journal routes — mounted at `/api/relocations` because a
 * journal outlives the slug it was made under (an undo targets a project whose slug
 * the move itself changed).
 */
import { Router } from 'express';
import { projectRelocationController } from '../controllers/projectRelocationController.js';

const router = Router();

router.get('/', projectRelocationController.list);
// SR-D v2 #15: finished runs a browser missed while its socket was down.
router.get('/events', projectRelocationController.events);
router.post('/:journalId/undo', projectRelocationController.undo);
router.delete('/:journalId/backup', projectRelocationController.forgetBackup);

export default router;
