import { Router, Request, Response } from 'express';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { getIO } from '../handlers/websocket.js';
import { writeAuthConfigFile } from '../services/authConfigService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('config-routes');
const router = Router();

const HAMMOC_DIR = '.hammoc';
const CONFIG_FILE = 'config.json';

function getConfigPath(): string {
  return path.join(os.homedir(), HAMMOC_DIR, CONFIG_FILE);
}

/**
 * The current config, or `{}` when there is none yet. An existing file that
 * cannot be read or parsed THROWS: treating it as empty made the save below
 * write `{ anthropicApiKey }` alone over it, erasing the password hash and the
 * session key that may still be recoverable from the damaged file.
 */
function readConfig(): Record<string, unknown> {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) return {};
  return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
}

function writeConfig(config: Record<string, unknown>): void {
  // Same file as the login secrets — written owner-only like them.
  writeAuthConfigFile(config);
}

/**
 * POST /api/config/api-key
 * Persist Anthropic API key to ~/.hammoc/config.json and load into process.env
 */
router.post('/api-key', (req: Request, res: Response): void => {
  const { apiKey } = req.body as { apiKey?: string };

  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    res.status(400).json({ error: 'API key is required' });
    return;
  }

  const trimmed = apiKey.trim();

  try {
    const config = readConfig();
    config.anthropicApiKey = trimmed;
    writeConfig(config);

    process.env.ANTHROPIC_API_KEY = trimmed;

    // Availability push (Story 44.4 AC4): saving a key is the 4th
    // unavailable→available transition (login/logout/switch are the others) —
    // every useCliStatus consumer refetches without a page refresh.
    try {
      getIO().emit('claude:status-changed');
    } catch {
      /* io not initialized (e.g. tests) — the REST response alone reports success */
    }

    log.info('API key persisted and loaded into environment');
    res.json({ success: true });
  } catch (err) {
    log.error('Failed to save API key', { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({ error: 'Failed to save API key' });
  }
});

export default router;
