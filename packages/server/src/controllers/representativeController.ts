/**
 * Representative Controller (Story 60.1)
 * Opens the representative agent's residence, creating it on first use.
 * Story 60.5: the representative row's summary.
 * BS-47: opening is refused while the assistant is turned off.
 * Story 63.2: Hami news — the list, one item's preview, and reading items.
 * Like the summary, these answer with the assistant off (no screen asks then).
 * Story 63.5: a person hands Hami a new job from the side tab — the server opens the
 * conversation in the residence (no screen joins it; the answer comes back as news).
 */

import { Request, Response } from 'express';
import { resolveAssistantEnabled } from '@hammoc/shared';
import { representativeService } from '../services/representativeService.js';
import { z } from 'zod';
import { getRepresentativeSummary } from '../services/representativeSummaryService.js';
import { representativeNewsService } from '../services/representativeNewsService.js';
import { preferencesService } from '../services/preferencesService.js';
import { projectService } from '../services/projectService.js';
import { spawnSessionTurn } from '../handlers/websocket.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('representativeController');

const epochMs = z.number().finite().nonnegative();

/** Story 63.2: the items as the screen saw them, or everything up to a list's asOf. */
const newsReadSchema = z.union([
  z.object({ items: z.array(z.object({ id: z.string().min(1), at: epochMs }).strict()).min(1).max(500) }).strict(),
  z.object({ all: z.literal(true), upTo: epochMs }).strict(),
]);

const newsPreviewSchema = z.object({ id: z.string().min(1) });

/** Story 63.5: what the person wrote — blank (whitespace only) is refused. */
const startConversationSchema = z.object({
  content: z.string().refine((v) => v.trim().length > 0, 'content is empty'),
}).strict();

function disabled(req: Request, res: Response): void {
  res.status(403).json({
    error: { code: 'REPRESENTATIVE_DISABLED', message: req.t!('representative.error.disabled') },
  });
}

/**
 * Story 63.5: the run settings a new conversation in the residence gets — the server's
 * resolvers over the residence's settings (project > global), the same values Hami's
 * conversation screen sends for them (BS-47 pinnedRunSettings; ensureResidence has
 * filled the permission keys first, so neither falls to a different floor).
 */
async function residenceRunSettings(projectPath: string) {
  const provider = await projectService.getEffectiveProvider(projectPath);
  if (provider === 'codex') {
    return {
      provider,
      // Claude vocabulary — ignored on a codex spawn.
      permissionMode: 'default' as const,
      codexDefaults: await projectService.getEffectiveCodexDefaults(projectPath),
    };
  }
  return {
    provider,
    permissionMode: await projectService.getEffectivePermissionMode(projectPath),
    ...(await projectService.getEffectiveClaudeDefaults(projectPath)),
  };
}

function invalid(res: Response, message: string | undefined): void {
  res.status(400).json({ error: { code: 'INVALID_REQUEST', message: message ?? 'invalid request' } });
}

export const representativeController = {
  async open(req: Request, res: Response): Promise<void> {
    try {
      // BS-47: with the assistant off, no residence is opened — or created.
      if (!resolveAssistantEnabled(await preferencesService.readPreferences())) return disabled(req, res);
      res.json(await representativeService.open());
    } catch (error) {
      log.error('Failed to open the representative residence:', error);
      res.status(500).json({
        error: { code: 'REPRESENTATIVE_OPEN_FAILED', message: req.t!('representative.error.openFailed') },
      });
    }
  },

  /**
   * Story 63.5: start a Hami conversation in the background with the person's message.
   * The residence is ensured (created on this first send if missing — a person sent it,
   * Epic 60 hard constraint 6); the turn is the person's, so Hami's "hand a stuck message
   * to the other engine" applies as on Hami's own screen (BS-46).
   */
  async startConversation(req: Request, res: Response): Promise<void> {
    try {
      if (!resolveAssistantEnabled(await preferencesService.readPreferences())) return disabled(req, res);
      const parsed = startConversationSchema.safeParse(req.body ?? {});
      if (!parsed.success) return invalid(res, parsed.error.issues[0]?.message);
      const residence = await representativeService.ensureResidence();
      const result = await spawnSessionTurn({
        prompt: parsed.data.content,
        workingDirectory: residence.projectPath,
        projectSlug: residence.projectSlug,
        ...(await residenceRunSettings(residence.projectPath)),
        lang: req.language || 'en',
        personTurn: true,
        // A Codex start past the usual id wait is still starting — its turn runs on, so a
        // failure answer sent the person to send the message again (SR-B v2 #12). Wait for
        // the thread id or the turn's end instead.
        forkIdTimeoutMs: Number.POSITIVE_INFINITY,
      });
      if (result.ok) {
        res.json({ projectSlug: residence.projectSlug, sessionId: result.sessionId, created: residence.created });
        return;
      }
      // The turn failed before its id and the engine fallback moved the message: that
      // conversation answers it (SR-B v2 #12).
      if (result.kind === 'engine-error' && result.movedTo) {
        res.json({ projectSlug: residence.projectSlug, sessionId: result.movedTo, created: residence.created });
        return;
      }
      if (result.kind === 'relocating') {
        res.status(409).json({ error: { code: 'PROJECT_RELOCATING', message: req.t!('project.error.relocating') } });
        return;
      }
      log.warn(`Hami conversation did not start: ${result.kind === 'engine-error' ? result.message : result.kind}`);
      res.status(502).json({
        error: { code: 'REPRESENTATIVE_START_FAILED', message: req.t!('representative.error.startFailed') },
      });
    } catch (error) {
      log.error('Failed to start a Hami conversation:', error);
      res.status(500).json({
        error: { code: 'REPRESENTATIVE_START_FAILED', message: req.t!('representative.error.startFailed') },
      });
    }
  },

  /** Story 60.5: the row's summary — never creates the residence. */
  async summary(req: Request, res: Response): Promise<void> {
    try {
      res.json(await getRepresentativeSummary());
    } catch (error) {
      log.error('Failed to build the representative summary:', error);
      res.status(500).json({
        error: { code: 'REPRESENTATIVE_SUMMARY_FAILED', message: req.t!('representative.error.summaryFailed') },
      });
    }
  },

  /** Story 63.2: the news list (capped, with what the cap left out and the server time it was computed at). */
  async news(req: Request, res: Response): Promise<void> {
    try {
      res.json(await representativeNewsService.list());
    } catch (error) {
      log.error('Failed to build the representative news:', error);
      res.status(500).json({
        error: { code: 'REPRESENTATIVE_NEWS_FAILED', message: req.t!('representative.error.newsFailed') },
      });
    }
  },

  /** Story 63.2: one item's preview — reads nothing as read. */
  async newsPreview(req: Request, res: Response): Promise<void> {
    const parsed = newsPreviewSchema.safeParse(req.query);
    if (!parsed.success) return invalid(res, parsed.error.issues[0]?.message);
    try {
      const preview = await representativeNewsService.preview(parsed.data.id);
      if (!preview) {
        res.status(404).json({
          error: { code: 'REPRESENTATIVE_NEWS_NOT_FOUND', message: req.t!('representative.error.newsNotFound') },
        });
        return;
      }
      res.json(preview);
    } catch (error) {
      log.error('Failed to build a representative news preview:', error);
      res.status(500).json({
        error: { code: 'REPRESENTATIVE_NEWS_FAILED', message: req.t!('representative.error.newsFailed') },
      });
    }
  },

  /** Story 63.2: mark items (or everything up to `upTo`) read — the read and the refused ids. */
  async newsRead(req: Request, res: Response): Promise<void> {
    const parsed = newsReadSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(res, parsed.error.issues[0]?.message);
    try {
      res.json(await representativeNewsService.markRead(parsed.data));
    } catch (error) {
      log.error('Failed to mark representative news read:', error);
      res.status(500).json({
        error: { code: 'REPRESENTATIVE_NEWS_READ_FAILED', message: req.t!('representative.error.newsReadFailed') },
      });
    }
  },
};
