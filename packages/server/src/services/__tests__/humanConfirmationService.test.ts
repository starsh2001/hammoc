/**
 * Story 64.2: the human confirmation ledger (AC 1, 2, 6, 12, 13) and its runner-resume handler
 * (AC 4, 5, 6). Story 64.3: reasons on a resume card (AC 1–4), the deferred-call cards
 * (tool-call / run-level — AC 6, 7, 10, 12, 13) and the helpers the raising modules use (AC 8).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { shouldNotify, notifyConfirmationRequired, countViewing, owe, forgive, resolveOriginalPath, readPreferences } = vi.hoisted(() => ({
  resolveOriginalPath: vi.fn(),
  readPreferences: vi.fn(),
  shouldNotify: vi.fn(),
  notifyConfirmationRequired: vi.fn(),
  countViewing: vi.fn(),
  owe: vi.fn(),
  forgive: vi.fn(),
}));

vi.mock('../scriptRunnerHubService.js', () => {
  class HubError extends Error {
    constructor(public code: string, message: string) {
      super(message);
    }
  }
  return { HUB_ERRORS: { INSTANCE_NOT_FOUND: 'RUNNER_INSTANCE_NOT_FOUND', STOP_CHANGED: 'RUNNER_STOP_CHANGED' }, HubError, scriptRunnerHub: {} };
});
vi.mock('../notificationService.js', () => ({ notificationService: { shouldNotify, notifyConfirmationRequired } }));
vi.mock('../viewerPresenceService.js', () => ({ viewerPresence: { countViewing, owe, forgive } }));
vi.mock('../projectService.js', () => ({ projectService: { resolveOriginalPath } }));
vi.mock('../preferencesService.js', () => ({ preferencesService: { readPreferences } }));

import type { HumanConfirmationCard } from '@hammoc/shared';
import { HubError } from '../scriptRunnerHubService.js';
import { getRepresentativeResidenceSlug } from '../../utils/representativeResidence.js';
import { CONFIRMATION_FOLD_CHARS, confirmationInputItems, deferredResultOf, resultSummary, stableJson, toolResult } from '../../utils/mcpToolPolicy.js';
import {
  HumanConfirmationLedger,
  SETTLED_CARDS_PER_SESSION,
  acceptsResume,
  createDeferredCallHandler,
  createRunnerResumeHandler,
  notifyConfirmationOpened,
  withdrawConfirmationNotice,
  type ConfirmationActionHandler,
  type ConfirmationApproveResult,
  type DeferredCall,
  type DeferredCallView,
  type RunnerResumeConfirmationDeps,
} from '../humanConfirmationService.js';

const CALLER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function fakeHandler(result: ConfirmationApproveResult = { status: 'approved' }) {
  const approve = vi.fn<ConfirmationActionHandler['approve']>(async () => result);
  const handler: ConfirmationActionHandler = {
    describe: async (target, _caller, body) => ({
      content: { projectSlug: target!.projectSlug, instanceId: target!.instanceId, runName: 'nightly', reasons: [...(body.ceilingReasons ?? [])], edited: body.source !== undefined },
      snapshot: 'snap-1',
    }),
    approve,
  };
  return { handler, approve };
}

function handlersWith(resume: ConfirmationActionHandler) {
  return { 'runner-resume': resume, 'tool-call': createDeferredCallHandler(), 'run-level': createDeferredCallHandler() };
}

function makeLedger(result?: ConfirmationApproveResult) {
  const { handler, approve } = fakeHandler(result);
  const notifyOpened = vi.fn();
  let clock = 1_000;
  const ledger = new HumanConfirmationLedger({ handlers: handlersWith(handler), notifyOpened, now: () => ++clock });
  const changes: string[] = [];
  ledger.setChangeListener((sessionId) => changes.push(sessionId));
  return { ledger, approve, notifyOpened, changes };
}

const req = (instanceId = 'run-1', callerSessionId = CALLER, source?: string) => ({
  action: 'runner-resume' as const,
  target: { projectSlug: 'app', instanceId },
  callerSessionId,
  callerProjectSlug: 'app',
  ...(source !== undefined ? { source } : {}),
});

describe('HumanConfirmationLedger', () => {
  it('#1 the same action and target twice — one card, the second points at it (another conversation too)', async () => {
    const { ledger, notifyOpened } = makeLedger();
    const first = await ledger.request(req());
    const second = await ledger.request(req('run-1', OTHER));
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.card.id).toBe(first.card.id);
    expect(second.card.callerSessionId).toBe(CALLER);
    expect(ledger.listOpen()).toHaveLength(1);
    // AC 13: a duplicate sends no second notice.
    expect(notifyOpened).toHaveBeenCalledTimes(1);
  });

  it('#2 two answers at once — the action runs once, the second is already handled', async () => {
    const { ledger, approve } = makeLedger();
    const { card } = await ledger.request(req());
    const [a, b] = await Promise.all([ledger.settle(card.id, CALLER, true), ledger.settle(card.id, CALLER, true)]);
    expect(approve).toHaveBeenCalledTimes(1);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(ledger.get(card.id)?.status).toBe('approved');
  });

  it('#3 another conversation, an unknown id, an ended card — nothing runs', async () => {
    const { ledger, approve } = makeLedger();
    const { card } = await ledger.request(req());
    expect(await ledger.settle(card.id, OTHER, true)).toEqual({ ok: false });
    expect(await ledger.settle('nope', CALLER, true)).toEqual({ ok: false });
    await ledger.settle(card.id, CALLER, false);
    expect(await ledger.settle(card.id, CALLER, true)).toEqual({ ok: false });
    expect(approve).not.toHaveBeenCalled();
  });

  it('#4 a denial closes the card and runs nothing', async () => {
    const { ledger, approve } = makeLedger();
    const { card } = await ledger.request(req());
    const result = await ledger.settle(card.id, CALLER, false);
    expect(result.ok && result.card.status).toBe('denied');
    expect(approve).not.toHaveBeenCalled();
    expect(ledger.listOpen()).toEqual([]);
  });

  it('#5 after an approval the same target raises a NEW card — nothing is left to ride', async () => {
    const { ledger } = makeLedger();
    const first = await ledger.request(req());
    await ledger.settle(first.card.id, CALLER, true);
    const again = await ledger.request(req());
    expect(again.duplicate).toBe(false);
    expect(again.card.id).not.toBe(first.card.id);
    expect(again.card.status).toBe('open');
  });

  it('#6 each conversation keeps its latest ended cards; only open cards are pending decisions', async () => {
    const { ledger } = makeLedger();
    for (let i = 0; i < SETTLED_CARDS_PER_SESSION + 3; i++) {
      const { card } = await ledger.request(req(`run-${i}`));
      await ledger.settle(card.id, CALLER, false);
    }
    const open = await ledger.request(req('run-open'));
    const { cards } = ledger.listForSession(CALLER);
    expect(cards.filter((c) => c.status === 'denied')).toHaveLength(SETTLED_CARDS_PER_SESSION);
    expect(cards.some((c) => c.content.instanceId === 'run-0')).toBe(false);
    expect(ledger.listOpen().map((c) => c.id)).toEqual([open.card.id]);
    expect(ledger.listForSession(OTHER).cards).toEqual([]);
  });

  it('#7 a new ledger (a restart) is empty and runs nothing', async () => {
    const { ledger: before } = makeLedger();
    const { card } = await before.request(req());
    const { ledger: after, approve } = makeLedger();
    expect(after.listOpen()).toEqual([]);
    expect(await after.settle(card.id, CALLER, true)).toEqual({ ok: false });
    expect(approve).not.toHaveBeenCalled();
  });

  it.each([
    ['none → some', undefined, 'code-b'],
    ['some → none', 'code-a', undefined],
    ['some → other', 'code-a', 'code-b'],
  ])('#8 other edited code (%s) replaces the open card; the old one answers nothing', async (_label, before, after) => {
    const { ledger, approve, notifyOpened } = makeLedger();
    const first = await ledger.request(req('run-1', CALLER, before));
    const second = await ledger.request(req('run-1', CALLER, after));
    expect(second.duplicate).toBe(false);
    expect(ledger.get(first.card.id)?.status).toBe('replaced');
    expect(second.card.status).toBe('open');
    expect(second.card.content.edited).toBe(after !== undefined);
    expect(await ledger.settle(first.card.id, CALLER, true)).toEqual({ ok: false });
    expect(approve).not.toHaveBeenCalled();
    expect(notifyOpened).toHaveBeenCalledTimes(2);
  });

  it('the approval hands the request on unchanged, and the code is dropped once the card ends', async () => {
    const { ledger, approve } = makeLedger();
    const { card } = await ledger.request(req('run-1', CALLER, 'fixed();'));
    expect(ledger.sourceOf(CALLER, card.id)).toBe('fixed();');
    expect(ledger.sourceOf(OTHER, card.id)).toBeNull();
    await ledger.settle(card.id, CALLER, true);
    expect(approve).toHaveBeenCalledWith({ projectSlug: 'app', instanceId: 'run-1' }, 'snap-1', { source: 'fixed();' }, { sessionId: CALLER, projectSlug: 'app' });
    expect(ledger.sourceOf(CALLER, card.id)).toBeNull();
  });

  it('#9 closeForTarget leaves a settling card to its own result; it closes open ones', async () => {
    let release!: (r: ConfirmationApproveResult) => void;
    const { handler } = fakeHandler();
    handler.approve = vi.fn(() => new Promise<ConfirmationApproveResult>((r) => { release = r; }));
    const ledger = new HumanConfirmationLedger({ handlers: handlersWith(handler), notifyOpened: vi.fn(), now: () => Date.now() });
    const { card } = await ledger.request(req());
    const settling = ledger.settle(card.id, CALLER, true);
    expect(ledger.get(card.id)?.status).toBe('settling');
    expect(ledger.listOpen()).toEqual([]);
    ledger.closeForTarget('runner-resume', { projectSlug: 'APP', instanceId: 'run-1' }, 'already-handled');
    expect(ledger.get(card.id)?.status).toBe('settling');
    release({ status: 'approved', outcome: { skippedHeld: ['child'] } });
    await settling;
    expect(ledger.get(card.id)).toMatchObject({ status: 'approved', outcome: { skippedHeld: ['child'] } });

    const other = await ledger.request(req('run-2'));
    ledger.closeForTarget('runner-resume', { projectSlug: 'app', instanceId: 'run-2' }, 'already-handled');
    expect(ledger.get(other.card.id)?.status).toBe('already-handled');
  });

  it('asking again keeps the card open with the redrawn body', async () => {
    const { ledger } = makeLedger({
      status: 'reask',
      view: { content: { projectSlug: 'app', instanceId: 'run-1', runName: 'renamed', reasons: [], edited: false }, snapshot: 'snap-2' },
    });
    const { card } = await ledger.request(req());
    const result = await ledger.settle(card.id, CALLER, true);
    expect(result.ok && result.card).toMatchObject({ status: 'open', reasked: true, content: { runName: 'renamed' } });
    expect(ledger.listOpen()).toHaveLength(1);
  });

  it('a throwing action ends the card as failed with the reason', async () => {
    const { handler } = fakeHandler();
    handler.approve = vi.fn(async () => { throw new Error('boom'); });
    const ledger = new HumanConfirmationLedger({ handlers: handlersWith(handler), notifyOpened: vi.fn(), now: () => Date.now() });
    const { card } = await ledger.request(req());
    await ledger.settle(card.id, CALLER, true);
    expect(ledger.get(card.id)).toMatchObject({ status: 'failed', outcome: { reason: 'boom' } });
  });

  it('every change is pushed for the requesting conversation', async () => {
    const { ledger, changes } = makeLedger();
    const { card } = await ledger.request(req());
    await ledger.settle(card.id, CALLER, true);
    expect(changes.length).toBeGreaterThanOrEqual(3); // opened, settling, ended
    expect(new Set(changes)).toEqual(new Set([CALLER]));
  });
});

describe('notifyConfirmationOpened (AC 13)', () => {
  // A notice goes once its subject is named — a reservation's after its project is looked up.
  const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const card = { action: 'runner-resume', callerSessionId: CALLER, callerProjectSlug: 'app', content: { runName: 'nightly' } } as HumanConfirmationCard;

  beforeEach(() => {
    vi.clearAllMocks();
    notifyConfirmationRequired.mockResolvedValue(undefined);
  });

  it('notifies once when nobody views the requesting conversation', async () => {
    countViewing.mockReturnValue(0);
    shouldNotify.mockReturnValue(true);
    notifyConfirmationOpened(card);
    await settled();
    expect(countViewing).toHaveBeenCalledWith(CALLER);
    expect(notifyConfirmationRequired).toHaveBeenCalledWith({ sessionId: CALLER, projectSlug: 'app', action: 'runner-resume', subject: 'nightly' });
  });

  it('Story 64.3: a tool-call card names its tool, a run-level card its launch', async () => {
    countViewing.mockReturnValue(0);
    shouldNotify.mockReturnValue(true);
    notifyConfirmationOpened({ ...card, action: 'tool-call', content: { toolName: 'hammoc_harness_hook_write' } } as unknown as HumanConfirmationCard);
    await settled();
    notifyConfirmationOpened({
      ...card,
      action: 'run-level',
      content: { toolName: 'hammoc_runner_spawn', launch: { kind: 'script', scriptName: 'nightly' } },
    } as unknown as HumanConfirmationCard);
    await settled();
    expect(notifyConfirmationRequired).toHaveBeenNthCalledWith(1, expect.objectContaining({ action: 'tool-call', subject: 'hammoc_harness_hook_write' }));
    expect(notifyConfirmationRequired).toHaveBeenNthCalledWith(2, expect.objectContaining({ action: 'run-level', subject: 'nightly' }));
  });

  it('Story 64.4: a tool-call card raised for work in progress says so; a 64.3 one does not', async () => {
    countViewing.mockReturnValue(0);
    shouldNotify.mockReturnValue(true);
    notifyConfirmationOpened({ ...card, action: 'tool-call', content: { toolName: 'hammoc_project_delete', reasons: ['in-progress'] } } as unknown as HumanConfirmationCard);
    await settled();
    notifyConfirmationOpened({ ...card, action: 'tool-call', content: { toolName: 'hammoc_session_rewind_files', reasons: ['needs-bypass'] } } as unknown as HumanConfirmationCard);
    await settled();
    expect(notifyConfirmationRequired).toHaveBeenNthCalledWith(1, { sessionId: CALLER, projectSlug: 'app', action: 'tool-call', subject: 'hammoc_project_delete', inProgress: true });
    expect(notifyConfirmationRequired).toHaveBeenNthCalledWith(2, { sessionId: CALLER, projectSlug: 'app', action: 'tool-call', subject: 'hammoc_session_rewind_files' });
  });

  it("Story 64.5: a reservation card on another project's conversation names that project and says what it is", async () => {
    countViewing.mockReturnValue(0);
    shouldNotify.mockReturnValue(true);
    resolveOriginalPath.mockResolvedValue('/root/hammoc-test-17e-b');
    notifyConfirmationOpened({
      ...card,
      action: 'tool-call',
      content: { toolName: 'hammoc_schedule_create', projectSlugs: ['-root-hammoc-test-17e-b'], effect: { kind: 'schedule' }, reasons: ['other-project-session'] },
    } as unknown as HumanConfirmationCard);
    await settled();
    expect(resolveOriginalPath).toHaveBeenCalledWith('-root-hammoc-test-17e-b');
    expect(notifyConfirmationRequired).toHaveBeenCalledWith({ sessionId: CALLER, projectSlug: 'app', action: 'tool-call', subject: 'hammoc-test-17e-b', otherProjectSchedule: true });
  });

  it('RU-05.1 v2 #14: the reservation notice names the project as its card does — folder name, assistant name, or the slug it cannot place', async () => {
    countViewing.mockReturnValue(0);
    shouldNotify.mockReturnValue(true);
    // A Windows project: the folder name, never the flattened slug.
    resolveOriginalPath.mockResolvedValueOnce('D:\\repo\\app\\');
    notifyConfirmationOpened({
      ...card,
      action: 'tool-call',
      content: { toolName: 'hammoc_schedule_create', projectSlugs: ['D--repo-app'], effect: { kind: 'schedule' }, reasons: ['other-project-session'] },
    } as unknown as HumanConfirmationCard);
    await settled();
    expect(notifyConfirmationRequired).toHaveBeenLastCalledWith(expect.objectContaining({ subject: 'app' }));
    // The residence: the assistant's name the screens show.
    readPreferences.mockResolvedValueOnce({ assistantName: '  Juno  ' });
    notifyConfirmationOpened({
      ...card,
      action: 'tool-call',
      content: { toolName: 'hammoc_schedule_create', projectSlugs: [getRepresentativeResidenceSlug()], effect: { kind: 'schedule' }, reasons: ['other-project-session'] },
    } as unknown as HumanConfirmationCard);
    await settled();
    expect(notifyConfirmationRequired).toHaveBeenLastCalledWith(expect.objectContaining({ subject: 'Juno' }));
    // A slug nothing resolves: the slug, as before — the notice still goes.
    resolveOriginalPath.mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 'PROJECT_NOT_FOUND' }));
    notifyConfirmationOpened({
      ...card,
      action: 'tool-call',
      content: { toolName: 'hammoc_schedule_create', projectSlugs: ['gone-project'], effect: { kind: 'schedule' }, reasons: ['other-project-session'] },
    } as unknown as HumanConfirmationCard);
    await settled();
    expect(notifyConfirmationRequired).toHaveBeenLastCalledWith(expect.objectContaining({ subject: 'gone-project', otherProjectSchedule: true }));
    expect(notifyConfirmationRequired).toHaveBeenCalledTimes(3);
  });

  it('ISSUE-170: a card raised only by a Codex narrow sandbox says so; one that also wants Bypass reads as the Bypass card', async () => {
    countViewing.mockReturnValue(0);
    shouldNotify.mockReturnValue(true);
    notifyConfirmationOpened({ ...card, action: 'tool-call', content: { toolName: 'hammoc_snippet_update', reasons: ['narrow-sandbox'] } } as unknown as HumanConfirmationCard);
    await settled();
    notifyConfirmationOpened({ ...card, action: 'tool-call', content: { toolName: 'hammoc_harness_hook_write', reasons: ['narrow-sandbox', 'needs-bypass'] } } as unknown as HumanConfirmationCard);
    await settled();
    expect(notifyConfirmationRequired).toHaveBeenNthCalledWith(1, { sessionId: CALLER, projectSlug: 'app', action: 'tool-call', subject: 'hammoc_snippet_update', narrowSandbox: true });
    expect(notifyConfirmationRequired).toHaveBeenNthCalledWith(2, { sessionId: CALLER, projectSlug: 'app', action: 'tool-call', subject: 'hammoc_harness_hook_write' });
  });

  it('stays quiet when someone views it', async () => {
    countViewing.mockReturnValue(1);
    shouldNotify.mockReturnValue(false);
    notifyConfirmationOpened(card);
    await settled();
    expect(shouldNotify).toHaveBeenCalledWith(1);
    expect(notifyConfirmationRequired).not.toHaveBeenCalled();
  });

  it('RU-01.2.1 v2 #39: held while viewed, the notice is owed for the card and sent once the re-judge pays it', async () => {
    countViewing.mockReturnValue(1);
    shouldNotify.mockReturnValue(false);
    notifyConfirmationOpened({ ...card, id: 'card-39' } as HumanConfirmationCard);
    await settled();
    expect(owe).toHaveBeenCalledTimes(1);
    const [key, sessionId, notice] = owe.mock.calls[0] as [string, string, () => void];
    expect(sessionId).toBe(CALLER);
    expect(notifyConfirmationRequired).not.toHaveBeenCalled();
    notice();
    await settled();
    expect(notifyConfirmationRequired).toHaveBeenCalledWith({ sessionId: CALLER, projectSlug: 'app', action: 'runner-resume', subject: 'nightly' });
    // The card's own key — the one the server ledger withdraws when the card closes.
    withdrawConfirmationNotice('card-39');
    expect(forgive).toHaveBeenCalledWith(key);
  });

  it('RU-01.2.1 v2 #39: a card nobody views notifies at once and owes nothing', async () => {
    countViewing.mockReturnValue(0);
    shouldNotify.mockReturnValue(true);
    notifyConfirmationOpened(card);
    await settled();
    expect(owe).not.toHaveBeenCalled();
  });
});

describe('RU-01.2.1 v2 #39: a closed card is owed no notice', () => {
  function ledgerWithClosed(result?: ConfirmationApproveResult) {
    const { handler } = fakeHandler(result);
    const notifyClosed = vi.fn();
    const ledger = new HumanConfirmationLedger({ handlers: handlersWith(handler), notifyOpened: vi.fn(), notifyClosed, now: () => Date.now() });
    return { ledger, notifyClosed };
  }

  it('an open card is not withdrawn', async () => {
    const { ledger, notifyClosed } = ledgerWithClosed();
    await ledger.request(req());
    expect(notifyClosed).not.toHaveBeenCalled();
  });

  it('a person denying it, approving it, or approving one that fails withdraws it', async () => {
    for (const result of [undefined, { status: 'failed', outcome: { reason: 'x' } }] as Array<ConfirmationApproveResult | undefined>) {
      const { ledger, notifyClosed } = ledgerWithClosed(result);
      const { card } = await ledger.request(req());
      await ledger.settle(card.id, CALLER, true);
      expect(notifyClosed).toHaveBeenCalledWith(card.id);
    }
    const { ledger, notifyClosed } = ledgerWithClosed();
    const { card } = await ledger.request(req());
    await ledger.settle(card.id, CALLER, false);
    expect(notifyClosed).toHaveBeenCalledWith(card.id);
  });

  it('closing it elsewhere (handled on its screen, gone) withdraws it', async () => {
    const { ledger, notifyClosed } = ledgerWithClosed();
    const { card } = await ledger.request(req());
    ledger.closeForTarget('runner-resume', { projectSlug: 'app', instanceId: 'run-1' }, 'already-handled');
    expect(notifyClosed).toHaveBeenCalledWith(card.id);
  });

  it('a newer request replacing it withdraws the old card only', async () => {
    const { ledger, notifyClosed } = ledgerWithClosed();
    const { card: first } = await ledger.request(req());
    const { card: second } = await ledger.request(req('run-1', CALLER, 'other code'));
    expect(notifyClosed).toHaveBeenCalledWith(first.id);
    expect(notifyClosed).not.toHaveBeenCalledWith(second.id);
  });
});

describe('runner-resume handler (AC 4, 5, 6)', () => {
  const target = { projectSlug: 'app', instanceId: 'run-1' };
  const caller = { sessionId: CALLER, projectSlug: 'app' };
  const cause = { sessionId: 'sess-x', by: 'person' as const, via: 'direct' as const, sessionTitle: 'Fix it' };

  function deps(over: Partial<RunnerResumeConfirmationDeps> = {}) {
    const resumeAsPerson = vi.fn(async () => ({ skippedHeld: [] as Array<{ displayName: string }> }));
    const d: RunnerResumeConfirmationDeps = {
      instanceRow: async () => ({ displayName: 'nightly', state: 'paused' }),
      stopStamp: () => ({ held: true, stamp: '[1,"sess-x"]' }),
      describeHeld: async () => ({ interjection: cause }),
      conversationTitle: async () => 'Requester',
      resumeAsPerson,
      ...over,
    };
    return { d, resumeAsPerson: (over.resumeAsPerson as typeof resumeAsPerson | undefined) ?? resumeAsPerson };
  }

  it('describes the run as it stands — name, cause, requester, edited', async () => {
    const { d } = deps();
    const view = await createRunnerResumeHandler(d).describe(target, caller, { source: 'x' });
    expect(view.content).toEqual({
      projectSlug: 'app',
      instanceId: 'run-1',
      runName: 'nightly',
      reasons: [{ kind: 'interjection' }],
      cause,
      callerTitle: 'Requester',
      edited: true,
    });
  });

  it('same stop → the runner screen resume, as a person, with the edited source; skipped members by name', async () => {
    const resumeAsPerson = vi.fn(async () => ({ skippedHeld: [{ displayName: 'child' }] }));
    const { d } = deps({ resumeAsPerson });
    const handler = createRunnerResumeHandler(d);
    const { snapshot } = await handler.describe(target, caller, { source: 'fixed();' });
    const result = await handler.approve(target, snapshot, { source: 'fixed();' }, caller);
    expect(resumeAsPerson).toHaveBeenCalledTimes(1);
    expect(resumeAsPerson).toHaveBeenCalledWith('app', 'run-1', snapshot, 'fixed();');
    expect(result).toEqual({ status: 'approved', outcome: { skippedHeld: ['child'] } });
  });

  it('hold already off → already handled, no resume', async () => {
    const { d, resumeAsPerson } = deps();
    const handler = createRunnerResumeHandler(d);
    const { snapshot } = await handler.describe(target, caller, {});
    d.stopStamp = () => ({ held: false, stamp: '[1,null]' });
    expect(await handler.approve(target, snapshot, {}, caller)).toEqual({ status: 'already-handled' });
    expect(resumeAsPerson).not.toHaveBeenCalled();
  });

  it.each(['completed', 'aborted'])('ended (%s) → gone, before the hold is read', async (state) => {
    const { d, resumeAsPerson } = deps();
    const handler = createRunnerResumeHandler(d);
    const { snapshot } = await handler.describe(target, caller, {});
    d.instanceRow = async () => ({ displayName: 'nightly', state });
    d.stopStamp = () => ({ held: false, stamp: '[1,null]' });
    expect(await handler.approve(target, snapshot, {}, caller)).toEqual({ status: 'gone' });
    expect(resumeAsPerson).not.toHaveBeenCalled();
  });

  it('deleted → gone', async () => {
    const { d } = deps();
    const handler = createRunnerResumeHandler(d);
    const { snapshot } = await handler.describe(target, caller, {});
    d.instanceRow = async () => { throw new HubError('RUNNER_INSTANCE_NOT_FOUND', 'no instance'); };
    expect(await handler.approve(target, snapshot, {}, caller)).toEqual({ status: 'gone' });
  });

  it.each([
    ['another stop (a later launch)', '[2,"sess-x"]', cause],
    ['another conversation', '[1,"sess-y"]', { ...cause, sessionId: 'sess-y' }],
  ])('%s → ask again with the redrawn body, no resume', async (_label, stamp, newCause) => {
    const { d, resumeAsPerson } = deps();
    const handler = createRunnerResumeHandler(d);
    const { snapshot } = await handler.describe(target, caller, {});
    d.stopStamp = () => ({ held: true, stamp });
    d.describeHeld = async () => ({ interjection: newCause });
    const result = await handler.approve(target, snapshot, {}, caller);
    expect(result.status).toBe('reask');
    expect(result.status === 'reask' && result.view.content.cause).toEqual(newCause);
    expect(resumeAsPerson).not.toHaveBeenCalled();
  });

  it('the hub refuses → failed with its reason', async () => {
    const { d } = deps({ resumeAsPerson: vi.fn(async () => { throw new Error('instance is relocating'); }) });
    const handler = createRunnerResumeHandler(d);
    const { snapshot } = await handler.describe(target, caller, {});
    expect(await handler.approve(target, snapshot, {}, caller)).toEqual({ status: 'failed', outcome: { reason: 'instance is relocating' } });
  });

  it('SR-B v2 #22: the hub finds the confirmed stop gone at the resume itself → ask again about the current one', async () => {
    const { d } = deps();
    const handler = createRunnerResumeHandler(d);
    const { snapshot } = await handler.describe(target, caller, {});
    const newCause = { ...cause, sessionId: 'sess-y' };
    d.resumeAsPerson = vi.fn(async () => {
      d.stopStamp = () => ({ held: true, stamp: '[2,"sess-y"]' });
      d.describeHeld = async () => ({ interjection: newCause });
      throw new HubError('RUNNER_STOP_CHANGED', 'stopped again since');
    });
    const result = await handler.approve(target, snapshot, {}, caller);
    expect(d.resumeAsPerson).toHaveBeenCalledWith('app', 'run-1', snapshot, undefined);
    expect(result.status).toBe('reask');
    expect(result.status === 'reask' && result.view.snapshot).toBe('[2,"sess-y"]');
    expect(result.status === 'reask' && result.view.content.cause).toEqual(newCause);
  });
});

// ── Story 64.3 ───────────────────────────────────────────────────────────────────────────

describe('runner-resume reasons (Story 64.3, AC 1, 2, 4)', () => {
  const wide = { kind: 'wide-ceiling' as const, own: 'bypassPermissions' as const };

  it('a ceiling request on a run whose interjection card is open: same card id, both reasons, redrawn', async () => {
    const { ledger, changes } = makeLedger();
    const first = await ledger.request(req());
    changes.length = 0;
    const second = await ledger.request({ ...req('run-1', OTHER), ceilingReasons: [wide] });
    expect(second.duplicate).toBe(true);
    expect(second.card.id).toBe(first.card.id);
    expect(second.card.action === 'runner-resume' && second.card.content.reasons).toEqual([wide]);
    expect(changes).toEqual([CALLER]);
    // The same request again adds nothing and redraws nothing.
    changes.length = 0;
    await ledger.request({ ...req('run-1', OTHER), ceilingReasons: [wide] });
    expect(changes).toEqual([]);
  });

  it('other edited code replaces the card; the new one carries both cards\' reasons', async () => {
    const { ledger } = makeLedger();
    const first = await ledger.request({ ...req(), ceilingReasons: [{ kind: 'no-ceiling' }] });
    const second = await ledger.request({ ...req('run-1', CALLER, 'fixed();'), ceilingReasons: [wide] });
    expect(ledger.get(first.card.id)?.status).toBe('replaced');
    expect(second.card.action === 'runner-resume' && second.card.content.reasons).toEqual([{ kind: 'no-ceiling' }, wide]);
  });

  it('a person resumed on the screen: every resume card of the run is handled', async () => {
    const { ledger } = makeLedger();
    const ceiling = await ledger.request({ ...req(), ceilingReasons: [wide] });
    ledger.interjectionReleased({ projectSlug: 'app', instanceId: 'run-1' }, 'person');
    expect(ledger.get(ceiling.card.id)?.status).toBe('already-handled');
  });

  it("the hold's causes went: an interjection-only card is handled, a ceiling card stays open, redrawn", async () => {
    const { ledger, changes } = makeLedger();
    const onlyHeld = await ledger.request(req('run-1'));
    const withCeiling = await ledger.request({ ...req('run-2'), ceilingReasons: [wide] });
    ledger.interjectionReleased({ projectSlug: 'app', instanceId: 'run-1' }, 'causes-cleared');
    expect(ledger.get(onlyHeld.card.id)?.status).toBe('already-handled');
    changes.length = 0;
    ledger.interjectionReleased({ projectSlug: 'app', instanceId: 'run-2' }, 'causes-cleared');
    await vi.waitFor(() => expect(changes).toEqual([CALLER]));
    expect(ledger.get(withCeiling.card.id)?.status).toBe('open');
  });
});

describe('runner-resume handler — ceiling reasons (Story 64.3, AC 1, 3)', () => {
  const target = { projectSlug: 'app', instanceId: 'run-1' };
  const caller = { sessionId: CALLER, projectSlug: 'app' };
  const body = { ceilingReasons: [{ kind: 'wide-ceiling' as const, own: 'bypassPermissions' as const }] };

  function deps(over: Partial<RunnerResumeConfirmationDeps> = {}) {
    const resumeAsPerson = vi.fn(async () => ({ skippedHeld: [] as Array<{ displayName: string }> }));
    const d: RunnerResumeConfirmationDeps = {
      instanceRow: async () => ({ displayName: 'nightly', state: 'paused' }),
      stopStamp: () => ({ held: false, stamp: '[1,null]' }),
      describeHeld: async () => undefined,
      conversationTitle: async () => undefined,
      resumeAsPerson,
      ...over,
    };
    return { d, resumeAsPerson };
  }

  it('describes the reasons — a message hold first, then the ceiling', async () => {
    const { d } = deps({ stopStamp: () => ({ held: true, stamp: '[1,"s"]' }), describeHeld: async () => ({ interjection: { sessionId: 's', by: 'person', via: 'direct' } }) });
    const view = await createRunnerResumeHandler(d).describe(target, caller, body);
    expect(view.content).toMatchObject({ reasons: [{ kind: 'interjection' }, body.ceilingReasons[0]] });
  });

  it('same stop → the screen resume as a person, once, with no hold to switch off and no ceiling check', async () => {
    const { d, resumeAsPerson } = deps();
    const handler = createRunnerResumeHandler(d);
    const { snapshot } = await handler.describe(target, caller, body);
    expect(await handler.approve(target, snapshot, body, caller)).toEqual({ status: 'approved' });
    expect(resumeAsPerson).toHaveBeenCalledTimes(1);
    expect(resumeAsPerson).toHaveBeenCalledWith('app', 'run-1', snapshot, undefined);
  });

  it.each([
    ['running with no pause pending', { state: 'running' }],
    ['created', { state: 'created' }],
  ])('the run is %s → already handled, no resume', async (_label, row) => {
    const { d, resumeAsPerson } = deps();
    const handler = createRunnerResumeHandler(d);
    const { snapshot } = await handler.describe(target, caller, body);
    d.instanceRow = async () => ({ displayName: 'nightly', ...row });
    expect(await handler.approve(target, snapshot, body, caller)).toEqual({ status: 'already-handled' });
    expect(resumeAsPerson).not.toHaveBeenCalled();
  });

  it('another stop → ask again', async () => {
    const { d, resumeAsPerson } = deps();
    const handler = createRunnerResumeHandler(d);
    const { snapshot } = await handler.describe(target, caller, body);
    d.instanceRow = async () => ({ displayName: 'nightly', state: 'error-paused' });
    d.stopStamp = () => ({ held: false, stamp: '[2,null]' });
    expect((await handler.approve(target, snapshot, body, caller)).status).toBe('reask');
    expect(resumeAsPerson).not.toHaveBeenCalled();
  });

  it('acceptsResume — the states the screen resume takes', () => {
    expect(['paused', 'error-paused', 'awaiting-children'].every((state) => acceptsResume({ state }))).toBe(true);
    expect(acceptsResume({ state: 'running', pausePending: true })).toBe(true);
    expect(acceptsResume({ state: 'running' })).toBe(false);
    expect(acceptsResume({ state: 'completed' })).toBe(false);
  });
});

describe('deferred-call cards (Story 64.3, AC 6, 7, 10, 12, 13)', () => {
  const content = { toolName: 'hammoc_runner_spawn', launch: { kind: 'script', scriptName: 'nightly' }, projectSlug: 'app', callerMode: 'acceptEdits', items: [] } as const;

  function makeCall(over: Partial<DeferredCall> = {}) {
    const execute = vi.fn<DeferredCall['execute']>(async () => ({ ok: true, outcome: { summary: 'Done.' } }));
    const reread = vi.fn<DeferredCall['reread']>(async () => ({ ok: true, content, snapshot: 's1' }));
    const call: DeferredCall = { key: 'tool\0ctx\0{}', content: { ...content, items: [] }, snapshot: 's1', reread, execute, folded: { source: 'x'.repeat(400) }, ...over };
    return { call, execute, reread };
  }
  const deferredReq = (action: 'tool-call' | 'run-level', call: DeferredCall) => ({ action, call, callerSessionId: CALLER, callerProjectSlug: 'app' });

  it('run-level: no level or a wrong one runs nothing and leaves the card open; Auto runs it at Auto, once', async () => {
    const { ledger } = makeLedger();
    const { call, execute } = makeCall();
    const { card } = await ledger.request(deferredReq('run-level', call));
    expect(await ledger.settle(card.id, CALLER, true)).toEqual({ ok: false });
    expect(await ledger.settle(card.id, CALLER, true, 'default')).toEqual({ ok: false });
    expect(execute).not.toHaveBeenCalled();
    expect(ledger.get(card.id)?.status).toBe('open');
    const done = await ledger.settle(card.id, CALLER, true, 'auto');
    expect(done.ok && done.card.status).toBe('approved');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith('auto');
  });

  it('run-level: Bypass is passed on; a denial needs no level', async () => {
    const { ledger } = makeLedger();
    const a = makeCall();
    const first = await ledger.request(deferredReq('run-level', a.call));
    await ledger.settle(first.card.id, CALLER, true, 'bypassPermissions');
    expect(a.execute).toHaveBeenCalledWith('bypassPermissions');
    const b = makeCall({ key: 'other' });
    const second = await ledger.request(deferredReq('run-level', b.call));
    const denied = await ledger.settle(second.card.id, CALLER, false);
    expect(denied.ok && denied.card.status).toBe('denied');
    expect(b.execute).not.toHaveBeenCalled();
  });

  it('tool-call: the same key is one card; another key is another card', async () => {
    const { ledger } = makeLedger();
    const one = await ledger.request(deferredReq('tool-call', makeCall().call));
    const again = await ledger.request(deferredReq('tool-call', makeCall().call));
    const other = await ledger.request(deferredReq('tool-call', makeCall({ key: 'tool\0ctx\0{"a":1}' }).call));
    expect(again).toMatchObject({ duplicate: true, card: { id: one.card.id } });
    expect(other.duplicate).toBe(false);
    expect(ledger.listOpen()).toHaveLength(2);
  });

  it('tool-call: approval runs the call once and ends approved with its outcome; a later identical request is a new card', async () => {
    const { ledger } = makeLedger();
    const { call, execute } = makeCall();
    const { card } = await ledger.request(deferredReq('tool-call', call));
    const done = await ledger.settle(card.id, CALLER, true);
    expect(done.ok && done.card).toMatchObject({ status: 'approved', outcome: { summary: 'Done.' } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(undefined);
    const next = await ledger.request(deferredReq('tool-call', makeCall().call));
    expect(next.duplicate).toBe(false);
  });

  it.each<[string, DeferredCallView, string]>([
    ['gone', { ok: false, status: 'gone', reason: 'No such hook.' }, 'gone'],
    ['unreadable', { ok: false, status: 'failed', reason: 'could not be read' }, 'failed'],
  ])('tool-call: the re-read says %s → the card ends so, nothing runs', async (_label, view, status) => {
    const { ledger } = makeLedger();
    const { call, execute } = makeCall({ reread: async () => view });
    const { card } = await ledger.request(deferredReq('tool-call', call));
    await ledger.settle(card.id, CALLER, true);
    expect(ledger.get(card.id)).toMatchObject({ status, outcome: { reason: (view as { reason: string }).reason } });
    expect(execute).not.toHaveBeenCalled();
  });

  it('tool-call: a changed snapshot asks again, nothing runs; a refusal from the call fails the card', async () => {
    const { ledger } = makeLedger();
    const changed = makeCall({ reread: async () => ({ ok: true, content, snapshot: 's2' }) });
    const first = await ledger.request(deferredReq('tool-call', changed.call));
    const asked = await ledger.settle(first.card.id, CALLER, true);
    expect(asked.ok && asked.card).toMatchObject({ status: 'open', reasked: true });
    expect(changed.execute).not.toHaveBeenCalled();

    const refused = makeCall({ key: 'k2', execute: async () => ({ ok: false, reason: 'Refused: in progress.' }) });
    const second = await ledger.request(deferredReq('tool-call', refused.call));
    await ledger.settle(second.card.id, CALLER, true);
    expect(ledger.get(second.card.id)).toMatchObject({ status: 'failed', outcome: { reason: 'Refused: in progress.' } });
  });

  it("folded values are read by the card's own conversation while it is open, then dropped", async () => {
    const { ledger } = makeLedger();
    const { call } = makeCall();
    const { card } = await ledger.request(deferredReq('tool-call', call));
    expect(ledger.foldedValuesOf(CALLER, card.id)).toEqual({ source: 'x'.repeat(400) });
    expect(ledger.foldedValuesOf(OTHER, card.id)).toBeNull();
    await ledger.settle(card.id, CALLER, false);
    expect(ledger.foldedValuesOf(CALLER, card.id)).toBeNull();
  });
});

describe('helpers (Story 64.3, AC 8)', () => {
  it('stableJson — key order does not matter, undefined fields drop', () => {
    expect(stableJson({ b: 1, a: { d: 2, c: undefined, e: [1, { z: 1, y: 2 }] } })).toBe(stableJson({ a: { e: [1, { y: 2, z: 1 }], d: 2 }, b: 1 }));
  });

  it('confirmationInputItems — long values fold, env / headers and secret-looking strings are masked', () => {
    const long = 'a'.repeat(CONFIRMATION_FOLD_CHARS + 1);
    const { items, folded } = confirmationInputItems({
      name: 'srv',
      config: { command: 'node', env: { TOKEN: 'real-secret', HOME: '${HOME}' }, headers: { Authorization: 'Bearer abc' } },
      source: long,
      skip: undefined,
      count: 3,
    });
    expect(items.map((i) => i.name)).toEqual(['name', 'config', 'source', 'count']);
    expect(items[0]).toEqual({ name: 'name', value: 'srv' });
    const config = JSON.parse(items[1].value!);
    expect(config.env).toEqual({ TOKEN: '••••', HOME: '${HOME}' });
    expect(config.headers.Authorization).toBe('••••');
    expect(items[1].masked).toBe(true);
    expect(items[2]).toEqual({ name: 'source', foldedChars: long.length });
    expect(folded).toEqual({ source: long });
    expect(items[3]).toEqual({ name: 'count', value: '3' });
  });

  it('RU-05.1 v2 #5: a JSON string input (`raw`) masks env / headers like the same object would', () => {
    const raw = JSON.stringify({ command: 'x', env: { DB_PASSWORD: 'hunter22', HOME: '${HOME}' }, headers: { 'X-Key': 'k1' } });
    const { items } = confirmationInputItems({ raw, plain: '{"note":"no secrets here"}', broken: '{"env":' });
    const shown = JSON.parse(items[0].value!);
    expect(shown.env).toEqual({ DB_PASSWORD: '••••', HOME: '${HOME}' });
    expect(shown.headers).toEqual({ 'X-Key': '••••' });
    expect(shown.command).toBe('x');
    expect(items[0].value).not.toContain('hunter22');
    expect(items[0].masked).toBe(true);
    // Nothing to hide: the text is shown exactly as given; text that is not JSON stays a plain string.
    expect(items[1]).toEqual({ name: 'plain', value: '{"note":"no secrets here"}' });
    expect(items[2]).toEqual({ name: 'broken', value: '{"env":' });
  });

  // RU-05.1 v2 #9: the card's line is the tool's whole note — what it did, stopped and left in place
  // ride later sentences, and nothing else of the result reaches the person or the model.
  it('resultSummary — the whole note, every sentence, uncut', () => {
    expect(resultSummary({ content: [{ type: 'text', text: 'Saved hook "x". It runs next time.\n{"a":1}' }] })).toBe('Saved hook "x". It runs next time.');
    const note =
      'Deleted project "app": its conversation records and its script-runner records. First stopped 1 conversation turn(s) still answering' +
      " and closed 1 open terminal(s). Left in place: the project folder (EACCES: permission denied, rmdir '/home/u/projects/app/node_modules/.cache').";
    expect(note.length).toBeGreaterThan(200);
    expect(resultSummary(toolResult(note, { projectSlug: 'app' }))).toBe(note);
    // the note rides `message`, so a note with a line break is still whole
    expect(resultSummary(toolResult('Step one.\nStep two.', {}))).toBe('Step one.\nStep two.');
  });

  it('deferredResultOf — a refusal and `supported: false` fail with their text; a success keeps the run', () => {
    expect(deferredResultOf({ isError: true, content: [{ type: 'text', text: 'Refused: no.' }] })).toEqual({ ok: false, reason: 'Refused: no.' });
    expect(deferredResultOf({ content: [{ type: 'text', text: 'Codex cannot. More.\n{}' }], structuredContent: { supported: false } })).toEqual({ ok: false, reason: 'Codex cannot. More.' });
    expect(deferredResultOf({ content: [{ type: 'text', text: 'Spawned run.\n{}' }], structuredContent: { instanceId: 'i-1', projectSlug: 'app' } }, 'auto')).toEqual({
      ok: true,
      outcome: { summary: 'Spawned run.', runLevel: 'auto', instanceId: 'i-1', projectSlug: 'app' },
    });
  });
});

// RU-05.1 v2 #13: the AI reads how a card ended by the id its tool result carried — the ledger
// answers only conversations that were handed that id.
describe('RU-05.1 v2 #13: readFor — a card as a conversation handed its id reads it', () => {
  const THIRD = '33333333-3333-4333-8333-333333333333';

  it('open, then denied — and a repeat after the denial is a new card', async () => {
    const { ledger } = makeLedger();
    const { card } = await ledger.request(req());
    expect(ledger.readFor(CALLER, card.id)?.status).toBe('open');
    await ledger.settle(card.id, CALLER, false);
    const ended = ledger.readFor(CALLER, card.id);
    expect(ended?.status).toBe('denied');
    expect(ended?.settledAt).toEqual(expect.any(Number));
    const again = await ledger.request(req());
    expect(again.duplicate).toBe(false);
    expect(again.card.id).not.toBe(card.id);
  });

  it('approved with its outcome', async () => {
    const { ledger } = makeLedger({ status: 'approved', outcome: { skippedHeld: ['child'] } });
    const { card } = await ledger.request(req());
    await ledger.settle(card.id, CALLER, true);
    expect(ledger.readFor(CALLER, card.id)).toMatchObject({ status: 'approved', outcome: { skippedHeld: ['child'] } });
  });

  it('a conversation whose identical request pointed at the card reads it; one never handed it does not', async () => {
    const { ledger } = makeLedger();
    const { card } = await ledger.request(req());
    expect(ledger.readFor(OTHER, card.id)).toBeNull();
    const dup = await ledger.request(req('run-1', OTHER));
    expect(dup.duplicate).toBe(true);
    expect(ledger.readFor(OTHER, card.id)?.id).toBe(card.id);
    expect(ledger.readFor(THIRD, card.id)).toBeNull();
    expect(ledger.readFor(CALLER, 'no-such-card')).toBeNull();
  });

  it('a card pushed out of the kept ended ones is no longer known', async () => {
    const { ledger } = makeLedger();
    const first = await ledger.request(req('run-0'));
    await ledger.settle(first.card.id, CALLER, false);
    for (let i = 1; i <= SETTLED_CARDS_PER_SESSION; i++) {
      const { card } = await ledger.request(req(`run-${i}`));
      await ledger.settle(card.id, CALLER, false);
    }
    expect(ledger.readFor(CALLER, first.card.id)).toBeNull();
  });
});

describe("RU-05.1 v2 #15: forgetDeleted — a deleted conversation's cards end with it", () => {
  const THIRD = '33333333-3333-4333-8333-333333333333';
  function ledgerWithClosed() {
    const { handler, approve } = fakeHandler();
    const notifyClosed = vi.fn();
    const ledger = new HumanConfirmationLedger({ handlers: handlersWith(handler), notifyOpened: vi.fn(), notifyClosed, now: () => Date.now() });
    const changes: string[] = [];
    ledger.setChangeListener((sessionId) => changes.push(sessionId));
    return { ledger, approve, notifyClosed, changes };
  }

  it("its open cards leave the open list as gone — the held notice withdrawn, the lists told; other conversations' cards stay", async () => {
    const { ledger, notifyClosed, changes } = ledgerWithClosed();
    const { card } = await ledger.request(req('run-1'));
    const { card: other } = await ledger.request(req('run-2', OTHER));
    changes.length = 0;
    ledger.forgetDeleted({ sessionIds: [CALLER] });
    expect(ledger.listOpen().map((c) => c.id)).toEqual([other.id]);
    expect(notifyClosed).toHaveBeenCalledWith(card.id);
    expect(notifyClosed).not.toHaveBeenCalledWith(other.id);
    expect(changes).toContain(CALLER);
    // Ended and dropped: no screen reads a deleted conversation's cards.
    expect(ledger.get(card.id)).toBeNull();
    expect(ledger.listForSession(CALLER).cards).toEqual([]);
  });

  it('its ended cards are dropped too', async () => {
    const { ledger } = ledgerWithClosed();
    const { card } = await ledger.request(req('run-1'));
    await ledger.settle(card.id, CALLER, false);
    ledger.forgetDeleted({ sessionIds: [CALLER] });
    expect(ledger.get(card.id)).toBeNull();
  });

  it('by project — every name, case-folded — closes the cards its conversations raised', async () => {
    const { ledger } = ledgerWithClosed();
    const a = await ledger.request(req('run-1'));
    const b = await ledger.request({ ...req('run-2', OTHER), callerProjectSlug: 'app-moved' });
    const c = await ledger.request({ ...req('run-3', THIRD), target: { projectSlug: 'keep', instanceId: 'run-3' }, callerProjectSlug: 'keep' });
    ledger.forgetDeleted({ projectSlugs: ['APP', 'app-moved'] });
    expect(ledger.listOpen().map((x) => x.id)).toEqual([c.card.id]);
    expect(ledger.get(a.card.id)).toBeNull();
    expect(ledger.get(b.card.id)).toBeNull();
  });

  it('a card being settled is left to its own result', async () => {
    let release!: (r: ConfirmationApproveResult) => void;
    const { handler } = fakeHandler();
    handler.approve = vi.fn(() => new Promise<ConfirmationApproveResult>((r) => { release = r; }));
    const ledger = new HumanConfirmationLedger({ handlers: handlersWith(handler), notifyOpened: vi.fn(), now: () => Date.now() });
    const { card } = await ledger.request(req());
    const settling = ledger.settle(card.id, CALLER, true);
    ledger.forgetDeleted({ sessionIds: [CALLER] });
    expect(ledger.get(card.id)?.status).toBe('settling');
    release({ status: 'gone' });
    await settling;
    expect(ledger.get(card.id)?.status).toBe('gone');
  });

  it('nothing named — nothing closed', async () => {
    const { ledger, notifyClosed } = ledgerWithClosed();
    await ledger.request(req());
    ledger.forgetDeleted({});
    ledger.forgetDeleted({ sessionIds: [], projectSlugs: [] });
    expect(ledger.listOpen()).toHaveLength(1);
    expect(notifyClosed).not.toHaveBeenCalled();
  });
});

describe('RU-05.1 v2 #17: forgetDeleted — a card whose target was deleted ends, its raiser keeps it', () => {
  const Y_SESSION = '44444444-4444-4444-8444-444444444444';
  function ledgerWithClosed() {
    const { handler } = fakeHandler();
    const notifyClosed = vi.fn();
    const ledger = new HumanConfirmationLedger({ handlers: handlersWith(handler), notifyOpened: vi.fn(), notifyClosed, now: () => Date.now() });
    const changes: string[] = [];
    ledger.setChangeListener((sessionId) => changes.push(sessionId));
    return { ledger, notifyClosed, changes };
  }
  // Raised in the residence / project X, acting on project Y.
  const call = (key: string, content: DeferredCall['content']): DeferredCall => ({
    key,
    content,
    snapshot: 's1',
    reread: vi.fn(async () => ({ ok: true as const, content, snapshot: 's1' })),
    execute: vi.fn(async () => ({ ok: true as const, outcome: {} })),
    folded: {},
  });
  const toolCall = (key: string, projectSlugs: string[], sessions: string[] = []) =>
    call(key, {
      toolName: 'hammoc_project_delete',
      toolTitle: 'Delete project',
      grade: 'R5',
      global: false,
      projectSlugs,
      sessions: sessions.map((sessionId) => ({ sessionId })),
      effect: { kind: 'other' },
      callerCeiling: 'default',
      items: [],
    } as unknown as DeferredCall['content']);
  const runLevel = (key: string, projectSlug: string, launch: object = { kind: 'script', scriptName: 'nightly' }) =>
    call(key, { toolName: 'hammoc_runner_spawn', launch, projectSlug, callerMode: 'acceptEdits', items: [] } as unknown as DeferredCall['content']);
  const fromX = (action: 'tool-call' | 'run-level', c: DeferredCall) => ({ action, call: c, callerSessionId: CALLER, callerProjectSlug: 'x' });

  it('deleting project Y closes the tool-call, run-level and resume cards raised elsewhere about it — withdrawn, told, kept as gone', async () => {
    const { ledger, notifyClosed, changes } = ledgerWithClosed();
    const del = await ledger.request(fromX('tool-call', toolCall('del', ['y'])));
    const run = await ledger.request(fromX('run-level', runLevel('run', 'y')));
    const resume = await ledger.request({ ...req('run-1'), target: { projectSlug: 'y', instanceId: 'run-1' }, callerProjectSlug: 'x' });
    const keep = await ledger.request(fromX('tool-call', toolCall('keep', ['z'])));
    changes.length = 0;
    ledger.forgetDeleted({ projectSlugs: ['Y'] });
    expect(ledger.listOpen().map((c) => c.id)).toEqual([keep.card.id]);
    for (const { card } of [del, run, resume]) {
      expect(notifyClosed).toHaveBeenCalledWith(card.id);
      // The raising conversation lives on: it still sees what became of its card.
      expect(ledger.get(card.id)?.status).toBe('gone');
    }
    expect(notifyClosed).not.toHaveBeenCalledWith(keep.card.id);
    expect(changes).toContain(CALLER);
    expect(ledger.listForSession(CALLER).cards.filter((c) => c.status === 'gone')).toHaveLength(3);
  });

  it("deleting a conversation closes only the cards naming it among their target conversations (a fork's source too)", async () => {
    const { ledger } = ledgerWithClosed();
    const naming = await ledger.request(fromX('tool-call', toolCall('sched', ['y'], [Y_SESSION])));
    const fork = await ledger.request(fromX('run-level', runLevel('fork', 'y', { kind: 'fork', sessionId: Y_SESSION })));
    const other = await ledger.request(fromX('tool-call', toolCall('other', ['y'], [OTHER])));
    ledger.forgetDeleted({ sessionIds: [Y_SESSION] });
    expect(ledger.get(naming.card.id)?.status).toBe('gone');
    expect(ledger.get(fork.card.id)?.status).toBe('gone');
    expect(ledger.listOpen().map((c) => c.id)).toEqual([other.card.id]);
  });

  it('a card about the deleted target that is being settled is left to its own result', async () => {
    const { ledger } = ledgerWithClosed();
    let release!: (v: DeferredCallView) => void;
    const c = toolCall('del', ['y']);
    c.reread = vi.fn(() => new Promise<DeferredCallView>((r) => { release = r; }));
    const { card } = await ledger.request(fromX('tool-call', c));
    const settling = ledger.settle(card.id, CALLER, true);
    ledger.forgetDeleted({ projectSlugs: ['y'] });
    expect(ledger.get(card.id)?.status).toBe('settling');
    release({ ok: false, status: 'gone', reason: 'not a registered project' });
    await settling;
    expect(ledger.get(card.id)?.status).toBe('gone');
  });
});
