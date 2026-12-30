/**
 * ISSUE-195: project archive routes — mounted at `/api/project-archives`: an archive is no
 * longer a project on the list, so it is addressed by its own id.
 */
import { Router } from 'express';
import { projectArchiveController } from '../controllers/projectArchiveController.js';

const router = Router();

router.get('/', projectArchiveController.list);
router.post('/:archiveId/restore', projectArchiveController.restore);
router.delete('/:archiveId', projectArchiveController.remove);

export default router;
