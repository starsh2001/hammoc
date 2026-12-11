/**
 * App-wide JSON body parser (default 100KB) that stays out of the way of routes sizing their
 * own JSON bodies.
 *
 * body-parser skips a body that is already parsed, so a global parser mounted ahead of the
 * routers decides the limit for every route: the 5MB file / snippet / harness writes were
 * answered 413 at 100KB, and their 4–64KB caps never ran. The paths below declare a parser on
 * every body-carrying route, so the global one leaves them to it.
 *
 * Any route that carries user-written free text (a prompt, an issue description, a script
 * source, an MCP tool call's arguments) belongs here with `freeTextJsonParser` — 100KB is the
 * app default, not a size anyone chose for those, and chat itself takes far larger prompts over
 * the socket (RU-09.1.2 v2 verify2 #29, new-B, new-C).
 *
 * Case-insensitive and trailing-slash tolerant like Express routing — otherwise `/API/Snippets/…`
 * would reach the same router with the global limit back in front.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import i18next from '../i18n.js';
import { SUPPORTED_LANGUAGES } from '@hammoc/shared';

const OWN_JSON_PARSER_PATHS: readonly RegExp[] = [
  /^\/api\/harness(\/|$)/i,
  /^\/api\/snippets(\/|$)/i,
  /^\/api\/projects\/[^/]+\/fs\/(write|create)\/?$/i,
  // Free-text bodies — each body-carrying route on these paths declares `freeTextJsonParser`.
  /^\/api\/projects\/[^/]+\/sessions\/[^/]+\/prompt-history\/?$/i,
  /^\/api\/projects\/[^/]+\/board\/issues(\/[^/]+)?\/?$/i,
  /^\/api\/projects\/[^/]+\/runner\/(scripts(\/[^/]+)?|instances|dry-run)\/?$/i,
  /^\/api\/prompt-schedules\/?$/i,
  /^\/api\/representative\/conversations\/?$/i,
  /^\/mcp\/?$/i, // = HAMMOC_MCP_ROUTE (pinned by jsonBody.test.ts)
];

/**
 * 5MB — the size of the largest text Hammoc already saves over REST (file and snippet writes),
 * so a prompt, description or script that the editor can hold is never refused for size here.
 * It also covers an MCP tool call carrying any of those (the snippet tool's own 100KB cap plus
 * the JSON-RPC envelope included).
 */
export const FREE_TEXT_BODY_LIMIT = '5mb';
export const freeTextJsonParser = express.json({ limit: FREE_TEXT_BODY_LIMIT });

const defaultJsonParser = express.json();

export function globalJsonParser(req: Request, res: Response, next: NextFunction): void {
  if (OWN_JSON_PARSER_PATHS.some((re) => re.test(req.path))) {
    next();
    return;
  }
  defaultJsonParser(req, res, next);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * A body over a parser's limit reaches the error chain as body-parser's `entity.too.large`.
 * Express's default handler answers it with an HTML page, which the client and the MCP engine
 * can only show as a bare "413" — this answers JSON naming the limit so the person (or agent)
 * can tell what was too large. Runs before the i18n middleware for the global parser's refusals,
 * so the language comes from the request when `req.t` is not set yet.
 */
export function payloadTooLargeHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  const e = err as { type?: string; limit?: number; length?: number } | null;
  if (!e || e.type !== 'entity.too.large' || res.headersSent) {
    next(err);
    return;
  }
  const t = req.t ?? i18next.getFixedT((req.acceptsLanguages([...SUPPORTED_LANGUAGES]) as string) || 'en');
  const limit = formatBytes(e.limit ?? 0);
  const message = typeof e.length === 'number'
    ? t('error.payloadTooLarge', { size: formatBytes(e.length), limit })
    : t('error.payloadTooLargeNoSize', { limit });
  res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message, details: { limitBytes: e.limit } } });
}
