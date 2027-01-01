/**
 * Start a brand-new session by dispatching its first prompt to the server
 * IMMEDIATELY, then return the new session id for the caller to navigate to.
 *
 * Why this exists (Board / Overview "run" actions):
 * The previous idiom navigated to the new-session URL with the prompt carried as
 * a `?task=` / `?agent=` query param, and ChatPage — once mounted and past its
 * provider-seed settle — read the param and sent it. That coupled the send to the
 * DESTINATION component's lifetime: during the page-transition animation the user
 * could press Back, which unmounts ChatPage and cancels the still-pending send, so
 * the action silently did nothing.
 *
 * Instead we emit `chat:send` for the new session at the moment the action fires.
 * The server lazily creates the session, applies the project's default model /
 * provider, resolves any `%snippet`, and runs the first turn — all independent of
 * whether the user stays on the destination page. Navigation becomes a pure
 * "go watch the progress" step; Back no longer cancels anything.
 *
 * Provider / model / permissionMode are intentionally omitted so the server fills
 * them from project + global settings (the same effective chains ChatPage's seed
 * mirrors; the server resolves permission mode override>global>default via
 * projectService.getEffectivePermissionMode). Omitting the mode is REQUIRED — this
 * launcher has no chat input to read a live button from, and forwarding a stale
 * chat-store value would misroute a Bypass user. An engine is passed ONLY when the
 * action explicitly chose one (e.g. the board / dashboard run-engine selector), matching the prior
 * `?engine=` behavior.
 */

import { toast } from 'sonner';
import i18n from '../i18n';
import { getSocket } from '../services/socket';
import { sessionsApi } from '../services/api/sessions';
import { useProjectStore } from '../stores/projectStore';
import { generateUUID } from './uuid';
import { markStartedSend } from './startedSends';
import type { EngineProvider } from '@hammoc/shared';

export interface StartSessionWithPromptOptions {
  /** Project slug used to resolve the working directory and build the session URL. */
  projectSlug: string;
  /**
   * The first-turn prompt. May be a raw `%snippet args` string — the server
   * resolves it (and splits multi-prompt snippets into follow-up chain turns).
   */
  prompt: string;
  /**
   * Explicit engine override — pass ONLY when the action deliberately chose one
   * (e.g. the board / dashboard run-engine selector). Omit to let the server apply the project's
   * effective provider default.
   */
  engine?: EngineProvider;
  /**
   * Extra prompts queued as chain turns AFTER the first (e.g. an agent
   * activation command followed by its task command). Empty/falsy entries are
   * skipped. Rarely used — most callers send a single `%snippet` that already
   * bundles everything.
   */
  followUps?: string[];
  /**
   * The dashboard action this button starts (a `methodologyDashboardActions`
   * id) — recorded with the conversation so the dashboard can tell the person
   * the work is already going before they start it twice.
   */
  origin?: string;
  /** The round of the origin's target, for a step that repeats under one id (dashboardLaunches). */
  originRound?: string;
}

const workingDirectoryOf = (projectSlug: string): string | undefined =>
  useProjectStore.getState().projects.find((p) => p.projectSlug === projectSlug)?.originalPath;

/**
 * Dispatch the new session's first turn to the server and return its session id.
 * The caller is responsible for navigating to `/project/<slug>/session/<id>`
 * (WITHOUT any task/agent query param — the send has already happened here).
 *
 * The send needs the project's working folder from the project list. A page opened
 * by its address can fire before the list arrives, so a project not listed yet is
 * read first and the send follows; one still unknown sends nothing and says so —
 * an empty folder would only be refused by the server (RU-03.2.2 v2 #11).
 */
export function startSessionWithPrompt(opts: StartSessionWithPromptOptions): string {
  // Not createNewSessionId (Story 66.4, SM decision 6): the first turn goes out before
  // the screen opens, so this is no empty conversation — the screen waits for the
  // server's answer with the running turn under the loading skeleton.
  const sessionId = generateUUID();
  // Every caller goes on to show this conversation; its screen may mount after an
  // engine handoff was announced and must still follow it (RU-03.2.1 v2 #36).
  markStartedSend(sessionId);
  const listed = workingDirectoryOf(opts.projectSlug);
  if (listed) {
    dispatchFirstTurn(opts, sessionId, listed);
  } else {
    void useProjectStore.getState().fetchProjects().then(() => {
      const workingDirectory = workingDirectoryOf(opts.projectSlug);
      if (workingDirectory) dispatchFirstTurn(opts, sessionId, workingDirectory);
      else toast.error(i18n.t('notification:session.startNoProject'));
    });
  }
  return sessionId;
}

function dispatchFirstTurn(opts: StartSessionWithPromptOptions, sessionId: string, workingDirectory: string): void {
  const { projectSlug, prompt, engine, followUps, origin, originRound } = opts;
  const socket = getSocket();

  socket.emit('chat:send', {
    content: prompt,
    workingDirectory,
    sessionId,
    resume: false,
    // Omit provider unless explicitly chosen — the server defaults it from
    // project settings. Passing it always would rob the server of the ability
    // to tell "user picked X" from "fell back to the default" (Story 44.2).
    ...(engine ? { provider: engine } : {}),
  });

  // Follow-up prompts run as chain turns after the first. permissionMode/model
  // are omitted so the server applies the session's effective defaults — the
  // same deferral as the first turn above.
  for (const follow of followUps ?? []) {
    if (!follow) continue;
    socket.emit('chain:add', { sessionId, content: follow, workingDirectory });
  }

  // Advisory only — a lost record hides the dashboard's "already started" note,
  // never the conversation, so the send above does not wait for it.
  // The round goes along only when the step has one, so a round-less origin
  // keeps the three-argument record it always had.
  if (origin) {
    const recorded = originRound === undefined
      ? sessionsApi.recordOrigin(projectSlug, sessionId, origin)
      : sessionsApi.recordOrigin(projectSlug, sessionId, origin, originRound);
    recorded.catch((err: unknown) => {
      console.warn('Failed to record the dashboard action of the new session:', err);
    });
  }
}
