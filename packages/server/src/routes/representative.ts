import { Router } from 'express';
import { representativeController } from '../controllers/representativeController.js';
import { freeTextJsonParser } from '../middleware/jsonBody.js';

const router = Router();

// Open (and on first use create) the representative's residence (Story 60.1)
router.post('/open', representativeController.open);

// The representative row's summary (Story 60.5)
router.get('/summary', representativeController.summary);

// Hami news: the list, one item's preview, reading items (Story 63.2)
router.get('/news', representativeController.news);
router.get('/news/preview', representativeController.newsPreview);
router.post('/news/read', representativeController.newsRead);

// Story 63.5: a person hands Hami a new job from the side tab — a background conversation
router.post('/conversations', freeTextJsonParser, representativeController.startConversation);

export default router;
