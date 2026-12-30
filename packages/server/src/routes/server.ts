import { Router } from 'express';
import { serverController } from '../controllers/serverController.js';

const router = Router();

router.get('/info', serverController.info);
router.post('/restart', serverController.restart);
router.get('/check-update', serverController.checkUpdate);
router.post('/update', serverController.update);
router.get('/build-status', serverController.buildStatus);
// Story BS-53: safe restart — hold new work, wait, restart, resume.
router.get('/safe-restart', serverController.safeRestartStatus);
router.get('/safe-restart/activity', serverController.safeRestartActivity);
router.post('/safe-restart', serverController.safeRestartStart);
router.post('/safe-restart/cancel', serverController.safeRestartCancel);
router.post('/safe-restart/now', serverController.safeRestartNow);
router.post('/safe-restart/stop-turn', serverController.safeRestartStopTurn);

export default router;
