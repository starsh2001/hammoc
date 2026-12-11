import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import cliRoutes from '../cli.js';
import { cliService } from '../../services/cliService.js';
import { codexCliService } from '../../services/codexCliService.js';
import { codexInstallService } from '../../services/codexInstallService.js';
import { getIO } from '../../handlers/websocket.js';
import { DEFAULT_SETUP_COMMANDS } from '@hammoc/shared';

// Mock cliService
vi.mock('../../services/cliService.js', () => ({
  cliService: {
    getStatus: vi.fn(),
  },
}));

// Mock codexCliService (Story 44.5: /api/codex-usage; reset credits: /api/codex-reset-credits)
vi.mock('../../services/codexCliService.js', () => ({
  codexCliService: {
    getStatus: vi.fn(),
    listModels: vi.fn(),
    readRateLimits: vi.fn(),
    readResetCredits: vi.fn(),
    consumeResetCredit: vi.fn(),
  },
}));

// Story BS-41: managed Codex install
vi.mock('../../services/codexInstallService.js', () => ({
  codexInstallService: {
    install: vi.fn(),
  },
}));

const ioEmit = vi.fn();
vi.mock('../../handlers/websocket.js', () => ({
  getIO: vi.fn(() => ({ emit: ioEmit })),
}));

describe('CLI Routes', () => {
  let app: express.Application;

  beforeEach(() => {
    vi.clearAllMocks();
    app = express();
    app.use(express.json());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => { req.t = (key: string) => key; req.language = 'en'; next(); });
    app.use('/api', cliRoutes);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('GET /api/cli-status', () => {
    it('should return CLI status when all checks pass', async () => {
      vi.mocked(cliService.getStatus).mockResolvedValue({
        cliInstalled: true,
        authenticated: true,
        apiKeySet: true,
        setupCommands: { ...DEFAULT_SETUP_COMMANDS },
      });

      const response = await request(app).get('/api/cli-status');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        cliInstalled: true,
        authenticated: true,
        apiKeySet: true,
        setupCommands: DEFAULT_SETUP_COMMANDS,
      });
    });

    it('should return status with CLI not installed', async () => {
      vi.mocked(cliService.getStatus).mockResolvedValue({
        cliInstalled: false,
        authenticated: false,
        apiKeySet: false,
        setupCommands: { ...DEFAULT_SETUP_COMMANDS },
      });

      const response = await request(app).get('/api/cli-status');

      expect(response.status).toBe(200);
      expect(response.body.cliInstalled).toBe(false);
      expect(response.body.authenticated).toBe(false);
      expect(response.body.apiKeySet).toBe(false);
      expect(response.body.setupCommands).toEqual(DEFAULT_SETUP_COMMANDS);
    });

    it('should return status with error field when CLI check fails', async () => {
      vi.mocked(cliService.getStatus).mockResolvedValue({
        cliInstalled: false,
        authenticated: false,
        apiKeySet: false,
        setupCommands: { ...DEFAULT_SETUP_COMMANDS },
        error: 'CLI 상태 확인 시간 초과. 잠시 후 다시 시도해주세요.',
      });

      const response = await request(app).get('/api/cli-status');

      expect(response.status).toBe(200);
      expect(response.body.error).toBe(
        'CLI 상태 확인 시간 초과. 잠시 후 다시 시도해주세요.'
      );
    });

    it('should return partial status (CLI installed, not authenticated)', async () => {
      vi.mocked(cliService.getStatus).mockResolvedValue({
        cliInstalled: true,
        authenticated: false,
        apiKeySet: true,
        setupCommands: { ...DEFAULT_SETUP_COMMANDS },
      });

      const response = await request(app).get('/api/cli-status');

      expect(response.status).toBe(200);
      expect(response.body.cliInstalled).toBe(true);
      expect(response.body.authenticated).toBe(false);
      expect(response.body.apiKeySet).toBe(true);
    });

    it('should return 500 when service throws unexpected error', async () => {
      vi.mocked(cliService.getStatus).mockRejectedValue(
        new Error('Unexpected error')
      );

      const response = await request(app).get('/api/cli-status');

      expect(response.status).toBe(500);
      expect(response.body.error.code).toBe('CLI_EXECUTION_ERROR');
      expect(response.body.error.message).toBe(
        'cli.error.executionFailed'
      );
    });

    it('should include error details in development mode', async () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';

      vi.mocked(cliService.getStatus).mockRejectedValue(
        new Error('Detailed error message')
      );

      const response = await request(app).get('/api/cli-status');

      expect(response.status).toBe(500);
      expect(response.body.error.details).toBe('Detailed error message');

      process.env.NODE_ENV = originalEnv;
    });

    it('should not include error details in production mode', async () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';

      vi.mocked(cliService.getStatus).mockRejectedValue(
        new Error('Detailed error message')
      );

      const response = await request(app).get('/api/cli-status');

      expect(response.status).toBe(500);
      expect(response.body.error.details).toBeUndefined();

      process.env.NODE_ENV = originalEnv;
    });

    it('should include setupCommands in all responses', async () => {
      vi.mocked(cliService.getStatus).mockResolvedValue({
        cliInstalled: false,
        authenticated: false,
        apiKeySet: false,
        setupCommands: { ...DEFAULT_SETUP_COMMANDS },
      });

      const response = await request(app).get('/api/cli-status');

      expect(response.body.setupCommands).toBeDefined();
      expect(response.body.setupCommands.install).toBeDefined();
      expect(response.body.setupCommands.login).toBeDefined();
      expect(response.body.setupCommands.apiKey).toBeDefined();
    });
  });

  describe('GET /api/codex-usage (Story 44.5)', () => {
    it('returns HTTP 200 with live rate limits on success', async () => {
      vi.mocked(codexCliService.readRateLimits).mockResolvedValue({
        rateLimits: {
          primary: { usedPercent: 12, windowMinutes: 300, resetsAt: 1785284347 },
          secondary: { usedPercent: 3, windowMinutes: 10080, resetsAt: 1785284900 },
          planType: 'plus',
        },
      });

      const response = await request(app).get('/api/codex-usage');

      expect(response.status).toBe(200);
      expect(response.body.rateLimits.primary.windowMinutes).toBe(300);
      expect(response.body.rateLimits.planType).toBe('plus');
      expect(response.body.unavailableReason).toBeUndefined();
    });

    it.each(['cli-missing', 'not-authenticated', 'probe-failed'] as const)(
      'returns HTTP 200 graceful with unavailableReason=%s (client localizes the enum)',
      async (reason) => {
        vi.mocked(codexCliService.readRateLimits).mockResolvedValue({
          unavailableReason: reason,
          ...(reason === 'probe-failed' ? { errorMessage: 'spawn failed' } : {}),
        });

        const response = await request(app).get('/api/codex-usage');

        expect(response.status).toBe(200);
        expect(response.body.unavailableReason).toBe(reason);
        expect(response.body.rateLimits).toBeUndefined();
      },
    );
  });

  describe('reset credits', () => {
    it('GET returns HTTP 200 with the live stock', async () => {
      vi.mocked(codexCliService.readResetCredits).mockResolvedValue({
        credits: { availableCount: 3, applicableCount: 1, limitReached: true, planType: 'prolite' },
      });

      const response = await request(app).get('/api/codex-reset-credits');

      expect(response.status).toBe(200);
      expect(response.body.credits.availableCount).toBe(3);
      expect(response.body.credits.applicableCount).toBe(1);
    });

    it.each(['not-authenticated', 'apikey-mode', 'probe-failed'] as const)(
      'GET stays HTTP 200 graceful with unavailableReason=%s',
      async (reason) => {
        vi.mocked(codexCliService.readResetCredits).mockResolvedValue({ unavailableReason: reason });

        const response = await request(app).get('/api/codex-reset-credits');

        expect(response.status).toBe(200);
        expect(response.body.unavailableReason).toBe(reason);
        expect(response.body.credits).toBeUndefined();
      },
    );

    it('POST consume returns the verified outcome plus the post-spend stock', async () => {
      vi.mocked(codexCliService.consumeResetCredit).mockResolvedValue({
        applied: true,
        credits: { availableCount: 2, applicableCount: 0, limitReached: false },
      });

      const response = await request(app).post('/api/codex-reset-credits/consume');

      expect(response.status).toBe(200);
      expect(response.body.applied).toBe(true);
      expect(response.body.credits.availableCount).toBe(2);
    });

    it('POST consume reports a failure as HTTP 200 + reason (never a bare error)', async () => {
      vi.mocked(codexCliService.consumeResetCredit).mockResolvedValue({
        applied: false,
        failureReason: 'not-applicable',
        credits: { availableCount: 3, applicableCount: 0, limitReached: false },
      });

      const response = await request(app).post('/api/codex-reset-credits/consume');

      expect(response.status).toBe(200);
      expect(response.body.applied).toBe(false);
      expect(response.body.failureReason).toBe('not-applicable');
    });

    it('the spend is POST-only — GET on the consume path does not reach the service', async () => {
      const response = await request(app).get('/api/codex-reset-credits/consume');

      expect(response.status).toBe(404);
      expect(codexCliService.consumeResetCredit).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/codex/install (Story BS-41)', () => {
    const installing = {
      cliInstalled: false,
      authenticated: false,
      pinnedVersion: '0.159.3',
      platformSupported: true,
      install: { phase: 'downloading' as const, receivedBytes: 0 },
    };

    it('starts the install and answers the status at once, without waiting for the download', async () => {
      let finish!: (r: { ok: true; binaryPath: string }) => void;
      vi.mocked(codexInstallService.install).mockReturnValue(new Promise((r) => { finish = r; }));
      vi.mocked(codexCliService.getStatus).mockResolvedValue(installing);

      const response = await request(app).post('/api/codex/install');

      expect(response.status).toBe(200);
      expect(response.body.install.phase).toBe('downloading');
      expect(codexInstallService.install).toHaveBeenCalledTimes(1);
      expect(ioEmit).not.toHaveBeenCalled();

      // Completion tells every status consumer to refetch.
      finish({ ok: true, binaryPath: '/x/codex' });
      await vi.waitFor(() => expect(ioEmit).toHaveBeenCalledWith('codex:status-changed'));
      expect(getIO).toHaveBeenCalled();
    });

    it('is POST-only — GET does not start a download', async () => {
      const response = await request(app).get('/api/codex/install');

      expect(response.status).toBe(404);
      expect(codexInstallService.install).not.toHaveBeenCalled();
    });
  });
});
