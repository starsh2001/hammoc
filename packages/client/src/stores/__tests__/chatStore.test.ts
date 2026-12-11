/**
 * Chat Store Tests
 * [Source: Story 4.2 - Task 8.2, Story 4.5 - Task 10, Story 4.6, Story 4.8 - Task 4]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useChatStore, appendEngineNotice } from '../chatStore';
import { useMessageStore } from '../messageStore';
import { usePreferencesStore } from '../preferencesStore';

// Mock socket
const mockEmit = vi.fn();
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    emit: mockEmit,
  }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));

// Mock sessions API for messageStore
vi.mock('../../services/api/sessions', () => ({
  sessionsApi: {
    getMessages: vi.fn(),
  },
}));

describe('useChatStore', () => {
  beforeEach(() => {
    // Reset store state
    useChatStore.setState({
      isStreaming: false,
      streamingSessionId: null,
      streamingMessageId: null,
      streamingSegments: [],
      streamingStartedAt: null,
      generationProgress: null,
    });
    useMessageStore.setState({
      messages: [],
      currentProjectSlug: null,
      currentSessionId: null,
      isLoading: false,
      isLoadingMore: false,
      error: null,
      pagination: null,
    });
    vi.clearAllMocks();
  });

  describe('initial state', () => {
    it('has isStreaming set to false', () => {
      const { isStreaming } = useChatStore.getState();
      expect(isStreaming).toBe(false);
    });

    it('has streamingSegments set to empty array', () => {
      const { streamingSegments } = useChatStore.getState();
      expect(streamingSegments).toEqual([]);
    });

    it('has streamingSessionId set to null', () => {
      const { streamingSessionId } = useChatStore.getState();
      expect(streamingSessionId).toBeNull();
    });

    it('has streamingMessageId set to null', () => {
      const { streamingMessageId } = useChatStore.getState();
      expect(streamingMessageId).toBeNull();
    });
  });

  describe('setStreaming', () => {
    it('sets streaming to true', () => {
      const { setStreaming } = useChatStore.getState();

      setStreaming(true);

      expect(useChatStore.getState().isStreaming).toBe(true);
    });

    it('sets streaming to false', () => {
      useChatStore.setState({ isStreaming: true });
      const { setStreaming } = useChatStore.getState();

      setStreaming(false);

      expect(useChatStore.getState().isStreaming).toBe(false);
    });
  });

  describe('sendMessage — codex payload branching (Story 41.4)', () => {
    beforeEach(() => {
      mockEmit.mockClear();
      useChatStore.getState().resetCodexSessionState();
    });

    afterEach(() => {
      // Claude-side state set inside this suite must not leak into the
      // Claude payload pins below (zustand store is file-global).
      useChatStore.setState({ selectedModel: '', selectedEffort: undefined });
      useChatStore.getState().resetCodexSessionState();
    });

    it('unborn codex send carries provider + codex policies and NO Claude vocabulary', () => {
      useChatStore.setState({
        currentSessionProvider: 'codex',
        codexSandboxPolicy: 'read-only',
        codexApprovalPolicy: 'never',
        // Claude-side state that must NOT leak into a codex payload:
        selectedModel: 'opus',
        selectedEffort: 'high',
      });

      useChatStore.getState().sendMessage('hello codex', {
        workingDirectory: '/path/to/project',
        sessionId: 'codex-session-1',
        attachments: [
          { id: 'a1', type: 'image' as const, name: 'x.png', size: 10, mimeType: 'image/png', data: 'AAA=' },
        ],
      });

      expect(mockEmit).toHaveBeenCalledWith('chat:send', {
        content: 'hello codex',
        workingDirectory: '/path/to/project',
        sessionId: 'codex-session-1',
        resume: undefined,
        provider: 'codex',
        // BS-14: images are SHARED vocabulary now — same stripped wire shape
        // as the Claude payload (File objects and client-only fields dropped).
        images: [{ mimeType: 'image/png', data: 'AAA=', name: 'x.png' }],
        codexSandboxPolicy: 'read-only',
        codexApprovalPolicy: 'never',
      });
      const payload = mockEmit.mock.calls[0][1];
      expect(payload.permissionMode).toBeUndefined();
      expect(payload.effort).toBeUndefined();
      // NEVER the Claude model fallback chain — 'opus' to codex is a live rejection
      expect(payload.model).toBeUndefined();
    });

    it('codex payload strips client-only attachment fields; no attachments ⇒ images undefined (BS-14)', () => {
      useChatStore.setState({ currentSessionProvider: 'codex' });

      useChatStore.getState().sendMessage('with image', {
        workingDirectory: '/p',
        sessionId: 's',
        attachments: [
          { id: 'a1', type: 'image' as const, name: 'shot.png', size: 12, mimeType: 'image/png', data: 'QUJD', preview: 'data:image/png;base64,QUJD' },
        ],
      });
      expect(mockEmit.mock.calls[0][1].images).toEqual([
        { mimeType: 'image/png', data: 'QUJD', name: 'shot.png' },
      ]);

      mockEmit.mockClear();
      useChatStore.getState().sendMessage('plain', { workingDirectory: '/p', sessionId: 's' });
      expect(mockEmit.mock.calls[0][1].images).toBeUndefined();
    });

    // RU-08 v2 verify48 신규-A: a Codex send with no model is also what a turn the server opens
    // itself sends — and that one runs on the conversation's recorded pick. Default after a pick
    // must say so, or the server runs the pick the person just cleared.
    it('an axis set back to Default sends its Default marker; an untouched or picked axis sends none', () => {
      useChatStore.setState({ currentSessionProvider: 'codex' });
      useChatStore.getState().setSelectedCodexModel('gpt-6.1-sol');
      useChatStore.getState().setSelectedCodexModel('');
      useChatStore.getState().sendMessage('again', { workingDirectory: '/p', sessionId: 's', resume: true });
      let payload = mockEmit.mock.calls[0][1];
      expect(payload.modelDefault).toBe(true);
      expect(payload.model).toBeUndefined();
      expect(payload.effortDefault).toBeUndefined(); // effort never touched here

      mockEmit.mockClear();
      useChatStore.getState().setSelectedCodexEffort('high');
      useChatStore.getState().setSelectedCodexEffort('');
      useChatStore.getState().setSelectedCodexModel('gpt-6.1-sol');
      useChatStore.getState().sendMessage('again', { workingDirectory: '/p', sessionId: 's', resume: true });
      payload = mockEmit.mock.calls[0][1];
      expect(payload).toMatchObject({ model: 'gpt-6.1-sol', effortDefault: true });
      expect(payload.modelDefault).toBeUndefined();
      expect(payload.codexEffort).toBeUndefined();

      mockEmit.mockClear();
      useChatStore.getState().resetCodexSessionState();
      useChatStore.setState({ currentSessionProvider: 'codex' });
      useChatStore.getState().sendMessage('again', { workingDirectory: '/p', sessionId: 's', resume: true });
      payload = mockEmit.mock.calls[0][1];
      expect(payload.modelDefault).toBeUndefined();
      expect(payload.effortDefault).toBeUndefined();
    });

    it('codex resume send omits provider (the server record is the single source)', () => {
      useChatStore.setState({ currentSessionProvider: 'codex' });

      useChatStore.getState().sendMessage('again', {
        workingDirectory: '/path/to/project',
        sessionId: 'codex-session-1',
        resume: true,
      });

      const payload = mockEmit.mock.calls[0][1];
      expect(payload.resume).toBe(true);
      expect(payload.provider).toBeUndefined();
      expect(payload.codexSandboxPolicy).toBe('workspace-write'); // pinned default
      expect(payload.codexApprovalPolicy).toBe('auto'); // pinned default (BS-44)
    });

    it('/compact on an existing codex session shows compacting at once; on a new one it is plain text', () => {
      useChatStore.setState({ currentSessionProvider: 'codex', isStreaming: false, compactionPhase: null });
      useChatStore.getState().sendMessage('/compact', { workingDirectory: '/p', sessionId: 's', resume: true });
      expect(useChatStore.getState().compactionPhase).toBe('running');
      expect(mockEmit.mock.calls[0][1].content).toBe('/compact');

      useChatStore.setState({ isStreaming: false, compactionPhase: null });
      useChatStore.getState().sendMessage('/compact', { workingDirectory: '/p', sessionId: 'new' });
      expect(useChatStore.getState().compactionPhase).toBeNull();
      useChatStore.setState({ isStreaming: false });
    });

    it('sends selectedCodexModel as model ("" ⇒ omit for the Codex config default)', () => {
      useChatStore.setState({ currentSessionProvider: 'codex', selectedCodexModel: 'gpt-5.4' });
      useChatStore.getState().sendMessage('x', { workingDirectory: '/p', sessionId: 's' });
      expect(mockEmit.mock.calls[0][1].model).toBe('gpt-5.4');

      mockEmit.mockClear();
      useChatStore.setState({ selectedCodexModel: '' });
      useChatStore.getState().sendMessage('y', { workingDirectory: '/p', sessionId: 's' });
      expect(mockEmit.mock.calls[0][1].model).toBeUndefined();
    });

    it('sends selectedCodexEffort as codexEffort ("" ⇒ omit for the config default, BS-13)', () => {
      useChatStore.setState({ currentSessionProvider: 'codex', selectedCodexEffort: 'xhigh' });
      useChatStore.getState().sendMessage('x', { workingDirectory: '/p', sessionId: 's' });
      expect(mockEmit.mock.calls[0][1].codexEffort).toBe('xhigh');

      mockEmit.mockClear();
      useChatStore.setState({ selectedCodexEffort: '' });
      useChatStore.getState().sendMessage('y', { workingDirectory: '/p', sessionId: 's' });
      // No selection ⇒ the key is ABSENT (byte-identical payload to pre-BS-13)
      expect('codexEffort' in mockEmit.mock.calls[0][1]).toBe(false);
    });

    it('codex fork send carries forkSession WITHOUT resumeSessionAt (Story 41.5 HEAD fork)', () => {
      // Live-caught 2026-07-16: the 41.4 codex payload branch dropped
      // forkSession, so a codex fork silently became a plain resume on the
      // SOURCE thread — this pin keeps the field on the wire.
      useChatStore.setState({ currentSessionProvider: 'codex', selectedCodexModel: 'gpt-5.4' });

      useChatStore.getState().sendMessage('fork prompt', {
        workingDirectory: '/path/to/project',
        sessionId: 'codex-session-1',
        resume: true,
        forkSession: true,
      });

      const payload = mockEmit.mock.calls[0][1];
      expect(payload.forkSession).toBe(true);
      expect(payload.resume).toBe(true);
      expect(payload.model).toBe('gpt-5.4'); // fork turn re-asserts the model
      expect('resumeSessionAt' in payload).toBe(false);
    });

    it('codex non-fork sends carry no forkSession key (byte-stable payload)', () => {
      useChatStore.setState({ currentSessionProvider: 'codex' });
      useChatStore.getState().sendMessage('plain', { workingDirectory: '/p', sessionId: 's', resume: true });
      expect('forkSession' in mockEmit.mock.calls[0][1]).toBe(false);
    });

    it('claude sessions never leak codex fields (regression pin)', () => {
      // codex control state populated but the session is claude
      useChatStore.setState({
        currentSessionProvider: 'claude',
        selectedCodexModel: 'gpt-5.4',
        selectedCodexEffort: 'low',
        codexSandboxPolicy: 'danger-full-access',
        codexApprovalPolicy: 'never',
      });

      useChatStore.getState().sendMessage('hello claude', {
        workingDirectory: '/path/to/project',
      });

      const payload = mockEmit.mock.calls[0][1];
      // Story 44.2: the unborn claude send now declares its provider EXPLICITLY
      // (symmetric with codex) — this is the claude identity, not a codex leak.
      expect(payload.provider).toBe('claude');
      expect(payload.codexSandboxPolicy).toBeUndefined();
      expect(payload.codexApprovalPolicy).toBeUndefined();
      expect(payload.codexEffort).toBeUndefined();
      expect(payload.permissionMode).toBe('auto'); // Claude payload unchanged
    });

    it('resetCodexSessionState restores provider + control defaults', () => {
      useChatStore.setState({
        currentSessionProvider: 'codex',
        selectedCodexModel: 'gpt-5.4',
        selectedCodexEffort: 'ultra',
        codexSandboxPolicy: 'read-only',
        codexApprovalPolicy: 'never',
      });

      useChatStore.getState().resetCodexSessionState();

      const s = useChatStore.getState();
      expect(s.currentSessionProvider).toBe('claude');
      expect(s.selectedCodexModel).toBe('');
      expect(s.selectedCodexEffort).toBe('');
      expect(s.codexSandboxPolicy).toBe('workspace-write');
      expect(s.codexApprovalPolicy).toBe('auto');
    });
  });

  // The provider value alone cannot say whether anything decided it: the reset
  // default IS 'claude'. Surfaces that would otherwise state a guess as fact
  // read `providerResolved` instead.
  describe('providerResolved — evidence vs. the reset default', () => {
    beforeEach(() => {
      useChatStore.getState().resetCodexSessionState();
    });

    it('starts unresolved after a session switch', () => {
      expect(useChatStore.getState().providerResolved).toBe(false);
      expect(useChatStore.getState().currentSessionProvider).toBe('claude');
    });

    it('resolves on a payload naming claude — the case the default hides', () => {
      useChatStore.getState().resolveSessionProvider('claude');

      const s = useChatStore.getState();
      expect(s.currentSessionProvider).toBe('claude');
      expect(s.providerResolved).toBe(true);
      // Evidence, not a decision: the 44.2 seed still owns an unborn session.
      expect(s.providerSelectionTouched).toBe(false);
    });

    it('resolves on a payload naming codex', () => {
      useChatStore.getState().resolveSessionProvider('codex');

      expect(useChatStore.getState().currentSessionProvider).toBe('codex');
      expect(useChatStore.getState().providerResolved).toBe(true);
    });

    it('resolves through the user and seed paths too', () => {
      useChatStore.getState().setCurrentSessionProvider('codex');
      expect(useChatStore.getState().providerResolved).toBe(true);

      useChatStore.getState().resetCodexSessionState();
      expect(useChatStore.getState().providerResolved).toBe(false);

      useChatStore.getState().seedSessionProvider('codex');
      expect(useChatStore.getState().providerResolved).toBe(true);
    });
  });

  // ── Story 44.2: provider seed semantics + explicit unborn provider ──────────
  describe('provider seed + touched semantics (Story 44.2)', () => {
    beforeEach(() => {
      mockEmit.mockClear();
      useChatStore.getState().resetCodexSessionState();
    });

    afterEach(() => {
      useChatStore.getState().resetCodexSessionState();
    });

    it('unborn claude send carries explicit provider; resume send stays bare', () => {
      useChatStore.getState().sendMessage('first', { workingDirectory: '/p', sessionId: 's1' });
      expect(mockEmit.mock.calls[0][1].provider).toBe('claude');

      mockEmit.mockClear();
      useChatStore.getState().sendMessage('again', { workingDirectory: '/p', sessionId: 's1', resume: true });
      expect('provider' in mockEmit.mock.calls[0][1]).toBe(false);
    });

    it('seedSessionProvider applies the provider WITHOUT marking touched', () => {
      useChatStore.getState().seedSessionProvider('codex', {
        configured: 'codex',
        reason: 'codex-not-authenticated',
      });

      const s = useChatStore.getState();
      expect(s.currentSessionProvider).toBe('codex');
      expect(s.providerSelectionTouched).toBe(false);
      expect(s.providerSeedNotice).toEqual({ configured: 'codex', reason: 'codex-not-authenticated' });
    });

    it('seedSessionProvider without a notice clears any prior notice', () => {
      useChatStore.getState().seedSessionProvider('claude', {
        configured: 'codex',
        reason: 'codex-not-installed',
      });
      useChatStore.getState().seedSessionProvider('codex');

      const s = useChatStore.getState();
      expect(s.currentSessionProvider).toBe('codex');
      expect(s.providerSeedNotice).toBeNull();
    });

    it('setCurrentSessionProvider (user path) marks touched and clears the seed notice', () => {
      useChatStore.getState().seedSessionProvider('claude', {
        configured: 'codex',
        reason: 'codex-not-authenticated',
      });

      useChatStore.getState().setCurrentSessionProvider('codex');

      const s = useChatStore.getState();
      expect(s.currentSessionProvider).toBe('codex');
      expect(s.providerSelectionTouched).toBe(true);
      expect(s.providerSeedNotice).toBeNull();
    });

    it('resetCodexSessionState clears the two seed states (session switch)', () => {
      useChatStore.getState().setCurrentSessionProvider('codex');
      useChatStore.getState().seedSessionProvider('claude', {
        configured: 'codex',
        reason: 'codex-not-installed',
      });

      useChatStore.getState().resetCodexSessionState();

      const s = useChatStore.getState();
      expect(s.providerSelectionTouched).toBe(false);
      expect(s.providerSeedNotice).toBeNull();
    });
  });

  // ── Story 44.3: codex defaults seed + control-touch semantics ───────────────
  describe('codex defaults seed + touched semantics (Story 44.3)', () => {
    beforeEach(() => {
      useChatStore.getState().resetCodexSessionState();
    });

    afterEach(() => {
      useChatStore.getState().resetCodexSessionState();
    });

    it('seedCodexDefaults applies all five axes WITHOUT marking touched', () => {
      useChatStore.getState().seedCodexDefaults({
        model: 'gpt-5.6-codex',
        effort: 'high',
        serviceTier: 'priority',
        approvalPolicy: 'on-request',
        sandboxPolicy: 'read-only',
      });

      const s = useChatStore.getState();
      expect(s.selectedCodexModel).toBe('gpt-5.6-codex');
      expect(s.selectedCodexEffort).toBe('high');
      expect(s.selectedCodexServiceTier).toBe('priority');
      expect(s.codexApprovalPolicy).toBe('on-request');
      expect(s.codexSandboxPolicy).toBe('read-only');
      expect(s.codexControlTouches).toEqual({});
    });

    it.each([
      ['setSelectedCodexModel', () => useChatStore.getState().setSelectedCodexModel('gpt-5.4')],
      ['setSelectedCodexEffort', () => useChatStore.getState().setSelectedCodexEffort('max')],
      ['setSelectedCodexServiceTier', () => useChatStore.getState().setSelectedCodexServiceTier('priority')],
      ['setCodexSandboxPolicy', () => useChatStore.getState().setCodexSandboxPolicy('read-only')],
      ['setCodexApprovalPolicy', () => useChatStore.getState().setCodexApprovalPolicy('never')],
    ])('%s (user path) marks its axis in codexControlTouches', (_name, invoke) => {
      expect(useChatStore.getState().codexControlTouches).toEqual({});
      invoke();
      expect(Object.keys(useChatStore.getState().codexControlTouches)).toHaveLength(1);
    });

    // RU-03.2.1 v2 #37: the seed used to be skipped whole once ANY axis was
    // touched, leaving the untouched axes on the Codex config default.
    it('seedCodexDefaults keeps a touched axis and fills the untouched ones', () => {
      useChatStore.getState().setCodexApprovalPolicy('never');
      useChatStore.getState().seedCodexDefaults({
        model: 'gpt-5.6-codex', effort: 'high', serviceTier: 'priority',
        approvalPolicy: 'on-request', sandboxPolicy: 'read-only',
      });
      expect(useChatStore.getState()).toMatchObject({
        codexApprovalPolicy: 'never',
        selectedCodexModel: 'gpt-5.6-codex', selectedCodexEffort: 'high',
        selectedCodexServiceTier: 'priority', codexSandboxPolicy: 'read-only',
      });
    });

    it('seedCodexDefaults changes nothing once every axis is touched (including clears)', () => {
      const store = useChatStore.getState();
      store.setSelectedCodexModel('');
      store.setSelectedCodexEffort('low');
      store.setSelectedCodexServiceTier('');
      store.setCodexApprovalPolicy('never');
      store.setCodexSandboxPolicy('danger-full-access');
      useChatStore.getState().seedCodexDefaults({
        model: 'gpt-5.6-codex', effort: 'high', serviceTier: 'priority',
        approvalPolicy: 'on-request', sandboxPolicy: 'read-only',
      });
      expect(useChatStore.getState()).toMatchObject({
        selectedCodexModel: '', selectedCodexEffort: 'low', selectedCodexServiceTier: '',
        codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access',
      });
    });

    // Without this the policy axes have no memory across sessions: the chain is
    // recomputed on every entry, so a value cycled in chat is discarded the
    // moment the user leaves. Written on every pick (not only while 'latest' is
    // selected) so turning 'latest' on later restores the true most-recent one.
    it.each([
      ['setCodexSandboxPolicy', () => useChatStore.getState().setCodexSandboxPolicy('danger-full-access'),
        'lastCodexSandboxPolicy', 'danger-full-access'],
      ['setCodexApprovalPolicy', () => useChatStore.getState().setCodexApprovalPolicy('never'),
        'lastCodexApprovalPolicy', 'never'],
    ])('%s remembers the pick as the latest-restore source', (_name, invoke, key, expected) => {
      usePreferencesStore.setState({
        preferences: { ...usePreferencesStore.getState().preferences, [key as string]: undefined },
      });

      invoke();

      expect(usePreferencesStore.getState().preferences[key as 'lastCodexApprovalPolicy']).toBe(expected);
    });

    it('resetCodexSessionState clears codexControlTouches (session switch)', () => {
      useChatStore.getState().setSelectedCodexModel('gpt-5.4');
      useChatStore.getState().setSelectedCodexServiceTier('priority');
      expect(useChatStore.getState().codexControlTouches).toEqual({ model: true, serviceTier: true });

      useChatStore.getState().resetCodexSessionState();

      expect(useChatStore.getState().codexControlTouches).toEqual({});
      expect(useChatStore.getState().selectedCodexServiceTier).toBe('');
    });

    it('restores untouched axes while preserving user clears and policy selections', () => {
      const store = useChatStore.getState();
      store.setSelectedCodexModel('');
      store.setSelectedCodexServiceTier('');
      store.setCodexApprovalPolicy('untrusted');
      store.restoreCodexSessionSettings({
        model: 'gpt-runtime', effort: 'high', serviceTier: 'priority',
        approvalPolicy: 'never', sandboxPolicy: 'danger-full-access',
      });

      expect(useChatStore.getState()).toMatchObject({
        selectedCodexModel: '', selectedCodexEffort: 'high', selectedCodexServiceTier: '',
        codexApprovalPolicy: 'untrusted', codexSandboxPolicy: 'danger-full-access',
        codexSettingsRestored: true, activeModel: 'gpt-runtime',
      });
    });

    it('resets snapshot ownership and active model when switching sessions', () => {
      useChatStore.getState().restoreCodexSessionSettings({ model: 'gpt-old', serviceTier: 'priority' });
      useChatStore.getState().setSelectedCodexEffort('high');
      useChatStore.getState().resetCodexSessionState();
      expect(useChatStore.getState()).toMatchObject({ codexSettingsRestored: false, codexControlTouches: {}, activeModel: null });
    });

    it('seeded values ride the codex send payload (model/effort present, policies always)', () => {
      mockEmit.mockClear();
      useChatStore.setState({ currentSessionProvider: 'codex' });
      useChatStore.getState().seedCodexDefaults({
        model: 'gpt-5.6-codex',
        effort: 'high',
        serviceTier: 'priority',
        approvalPolicy: 'on-request',
        sandboxPolicy: 'read-only',
      });

      useChatStore.getState().sendMessage('go', { workingDirectory: '/p', sessionId: 's1' });

      const payload = mockEmit.mock.calls[0][1];
      expect(payload.model).toBe('gpt-5.6-codex');
      expect(payload.codexEffort).toBe('high');
      expect(payload.codexServiceTier).toBe('priority');
      expect(payload.codexApprovalPolicy).toBe('on-request');
      expect(payload.codexSandboxPolicy).toBe('read-only');
    });

    it("seeding '' model/effort keeps the config-default omission semantics", () => {
      mockEmit.mockClear();
      useChatStore.setState({ currentSessionProvider: 'codex' });
      useChatStore.getState().seedCodexDefaults({
        model: '',
        effort: '',
        serviceTier: '',
        approvalPolicy: 'untrusted',
        sandboxPolicy: 'workspace-write',
      });

      useChatStore.getState().sendMessage('go', { workingDirectory: '/p', sessionId: 's1' });

      const payload = mockEmit.mock.calls[0][1];
      expect('model' in payload).toBe(false);
      expect('codexEffort' in payload).toBe(false);
      expect('codexServiceTier' in payload).toBe(false);
      expect(payload.codexApprovalPolicy).toBe('untrusted');
      expect(payload.codexSandboxPolicy).toBe('workspace-write');
    });
  });

  // Story 47.5 (AC3): when a turn is replaced the server skips the confirmed broadcast, so the
  // previous turn's only on-screen copy is its live segments — and the send moment used to wipe
  // them. Salvage happens in the display layer; the server-side skip stays as is.
  describe('sendMessage — replaced-turn salvage (Story 47.5)', () => {
    beforeEach(() => {
      mockEmit.mockClear();
      useChatStore.getState().resetCodexSessionState();
    });

    it('salvages leftover live segments into history before clearing them', () => {
      useChatStore.setState({
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-prev',
        streamingSegments: [{ type: 'text', content: 'PREVIOUS-ANSWER' }],
      });

      useChatStore.getState().sendMessage('next question', {
        workingDirectory: '/p',
        sessionId: 'session-1',
        resume: true,
      });

      const messages = useMessageStore.getState().messages;
      expect(messages.map((m) => m.content).join('\n')).toContain('PREVIOUS-ANSWER');
      expect(messages.map((m) => m.id)).toContain('msg-prev-text-0');
      expect(useChatStore.getState().streamingSegments).toEqual([]);
    });

    it('does not touch the message store on the normal path (completeStreaming already emptied the segments)', () => {
      const addMessages = vi.spyOn(useMessageStore.getState(), 'addMessages');
      useChatStore.setState({ streamingSegments: [] });

      useChatStore.getState().sendMessage('next question', {
        workingDirectory: '/p',
        sessionId: 'session-1',
        resume: true,
      });

      expect(addMessages).not.toHaveBeenCalled();
      addMessages.mockRestore();
    });

    // RU-03.1 v2 #9 (ISSUE-122, exposure 2): segments no stream of this conversation
    // owns — a late frame flush after leaving another one — are not its previous turn.
    it.each([
      ['another conversation\'s stream', 'session-0'],
      ['no stream at all', null],
    ])('drops leftover segments owned by %s instead of recording them here', (_label, owner) => {
      useChatStore.setState({
        streamingSessionId: owner,
        streamingMessageId: 'msg-prev',
        streamingSegments: [{ type: 'text', content: 'OTHER-CONVERSATION' }],
      });

      useChatStore.getState().sendMessage('next question', {
        workingDirectory: '/p',
        sessionId: 'session-1',
        resume: true,
      });

      expect(useMessageStore.getState().messages).toEqual([]);
      expect(useChatStore.getState().streamingSegments).toEqual([]);
    });

    it('leaves no duplicate once the authoritative copy replaces the messages', () => {
      useChatStore.setState({
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-prev',
        streamingSegments: [{ type: 'text', content: 'PREVIOUS-ANSWER' }],
      });
      useChatStore.getState().sendMessage('next question', {
        workingDirectory: '/p',
        sessionId: 'session-1',
        resume: true,
      });
      expect(useMessageStore.getState().messages).toHaveLength(1);

      // stream:complete-messages / stream:history replace wholesale, never append.
      useMessageStore.getState().setMessages([
        { id: 'authoritative-1', type: 'assistant', content: 'PREVIOUS-ANSWER', timestamp: new Date().toISOString() },
      ]);

      const messages = useMessageStore.getState().messages;
      expect(messages).toHaveLength(1);
      expect(messages[0].id).toBe('authoritative-1');
    });
  });

  describe('sendMessage', () => {
    beforeEach(() => {
      mockEmit.mockClear();
      // Story 41.4 regression guard: the Claude payload pins below assume the
      // default provider — reset in case a prior test flipped it.
      useChatStore.getState().resetCodexSessionState();
    });

    it('emits chat:send event via WebSocket', () => {
      const { sendMessage } = useChatStore.getState();

      sendMessage('Hello Claude', {
        workingDirectory: '/path/to/project',
      });

      expect(mockEmit).toHaveBeenCalledWith('chat:send', {
        content: 'Hello Claude',
        workingDirectory: '/path/to/project',
        sessionId: undefined,
        resume: undefined,
        provider: 'claude', // Story 44.2: unborn first send is always explicit
        permissionMode: 'auto',
      });
    });

    it('clears a stale lastResultError at the send moment (active sender skips startStreaming)', () => {
      const staleError = { subtype: 'error', result: 'previous turn failed' };
      useChatStore.setState({ lastResultError: staleError });
      useChatStore.getState().sendMessage('next turn', {
        workingDirectory: '/p',
        sessionId: 'sid',
        resume: true,
      });
      expect(useChatStore.getState().lastResultError).toBeNull();

      // Codex branch shares the same pre-branch clear
      useChatStore.setState({ lastResultError: staleError, currentSessionProvider: 'codex' });
      useChatStore.getState().sendMessage('next codex turn', {
        workingDirectory: '/p',
        sessionId: 'sid',
        resume: true,
      });
      expect(useChatStore.getState().lastResultError).toBeNull();
      useChatStore.getState().resetCodexSessionState();
    });

    it('includes sessionId and resume when provided', () => {
      const { sendMessage } = useChatStore.getState();

      sendMessage('Hello', {
        workingDirectory: '/path/to/project',
        sessionId: 'session-123',
        resume: true,
      });

      expect(mockEmit).toHaveBeenCalledWith('chat:send', {
        content: 'Hello',
        workingDirectory: '/path/to/project',
        sessionId: 'session-123',
        resume: true,
        permissionMode: 'auto',
      });
    });

    it('includes images field when attachments are provided', () => {
      const { sendMessage } = useChatStore.getState();

      const attachments = [
        {
          id: 'att-1',
          type: 'image' as const,
          name: 'screenshot.png',
          size: 1024,
          mimeType: 'image/png',
          data: 'iVBORw0KGgo=',
        },
        {
          id: 'att-2',
          type: 'image' as const,
          name: 'photo.jpg',
          size: 2048,
          mimeType: 'image/jpeg',
          data: '/9j/4AAQSkZJRg==',
        },
      ];

      sendMessage('Check these images', {
        workingDirectory: '/path/to/project',
        attachments,
      });

      expect(mockEmit).toHaveBeenCalledWith('chat:send', {
        content: 'Check these images',
        workingDirectory: '/path/to/project',
        sessionId: undefined,
        resume: undefined,
        provider: 'claude', // Story 44.2: unborn first send is always explicit
        permissionMode: 'auto',
        images: [
          { mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'screenshot.png' },
          { mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRg==', name: 'photo.jpg' },
        ],
      });
    });

    it('omits images field when no attachments are provided', () => {
      const { sendMessage } = useChatStore.getState();

      sendMessage('Hello', {
        workingDirectory: '/path/to/project',
      });

      const emittedPayload = mockEmit.mock.calls[0][1];
      expect(emittedPayload.images).toBeUndefined();
    });

    it('includes resumeSessionAt and rewindToMessageUuid when provided', () => {
      const { sendMessage } = useChatStore.getState();

      sendMessage('Edited message', {
        workingDirectory: '/path/to/project',
        sessionId: 'session-123',
        resume: true,
        resumeSessionAt: 'assistant-uuid-abc',
        rewindToMessageUuid: 'user-uuid-def',
      });

      expect(mockEmit).toHaveBeenCalledWith('chat:send', expect.objectContaining({
        content: 'Edited message',
        resumeSessionAt: 'assistant-uuid-abc',
        rewindToMessageUuid: 'user-uuid-def',
        resume: true,
      }));
    });

    it('omits resumeSessionAt and rewindToMessageUuid when not provided', () => {
      const { sendMessage } = useChatStore.getState();

      sendMessage('Normal message', {
        workingDirectory: '/path/to/project',
      });

      const emittedPayload = mockEmit.mock.calls[0][1];
      expect(emittedPayload.resumeSessionAt).toBeUndefined();
      expect(emittedPayload.rewindToMessageUuid).toBeUndefined();
    });
  });

  describe('startStreaming', () => {
    it('initializes streaming state with sessionId and messageId', () => {
      const { startStreaming } = useChatStore.getState();

      startStreaming('session-123', 'msg-456');

      const state = useChatStore.getState();
      expect(state.isStreaming).toBe(true);
      expect(state.streamingSessionId).toBe('session-123');
      expect(state.streamingMessageId).toBe('msg-456');
      expect(state.streamingSegments).toEqual([]);
      expect(state.streamingStartedAt).toBeInstanceOf(Date);
    });

    it('replaces existing streaming state when called again', () => {
      const { startStreaming } = useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      startStreaming('session-2', 'msg-2');

      const state = useChatStore.getState();
      expect(state.streamingSessionId).toBe('session-2');
      expect(state.streamingMessageId).toBe('msg-2');
    });
  });

  describe('appendStreamingContent', () => {
    it('creates a new text segment when no segments exist', () => {
      const { startStreaming, appendStreamingContent } = useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      appendStreamingContent('Hello ');

      const segments = useChatStore.getState().streamingSegments;
      expect(segments).toHaveLength(1);
      expect(segments[0]).toEqual({ type: 'text', content: 'Hello ', createdAt: expect.any(String) });
    });

    it('appends to existing text segment', () => {
      const { startStreaming, appendStreamingContent } = useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      appendStreamingContent('Hello ');
      appendStreamingContent('World!');

      const segments = useChatStore.getState().streamingSegments;
      expect(segments).toHaveLength(1);
      expect(segments[0]).toEqual({ type: 'text', content: 'Hello World!', createdAt: expect.any(String) });
    });

    it('creates new text segment after tool segment', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall } =
        useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      appendStreamingContent('Before tool');
      addStreamingToolCall({ id: 'tool-1', name: 'Read' });
      appendStreamingContent('After tool');

      const segments = useChatStore.getState().streamingSegments;
      expect(segments).toHaveLength(3);
      expect(segments[0]).toEqual({ type: 'text', content: 'Before tool', createdAt: expect.any(String) });
      expect(segments[1]).toMatchObject({
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Read' },
        status: 'pending',
      });
      expect(segments[2]).toEqual({ type: 'text', content: 'After tool', createdAt: expect.any(String) });
    });

    it('drops a late tool:call after the stream completed (no orphan card under the last answer)', () => {
      const { startStreaming, addStreamingToolCall, completeStreaming } = useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      addStreamingToolCall({ id: 'tool-1', name: 'Read' });
      expect(useChatStore.getState().streamingSegments).toHaveLength(1);

      completeStreaming();
      expect(useChatStore.getState().streamingSegments).toHaveLength(0);
      expect(useChatStore.getState().isStreaming).toBe(false);

      // CLI mode polls the JSONL, so a turn's final tool block can be re-emitted a beat after
      // the completion signal. Such a late tool:call must be ignored — otherwise it lands in the
      // now-empty live-segment area, which renders BELOW the reloaded messages as an orphan card.
      addStreamingToolCall({ id: 'tool-2', name: 'Bash' });
      expect(useChatStore.getState().streamingSegments).toHaveLength(0);
    });

    it('ignores empty string content', () => {
      const { startStreaming, appendStreamingContent } = useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      appendStreamingContent('');

      expect(useChatStore.getState().streamingSegments).toHaveLength(0);
    });

    it('ignores empty string after existing text segment', () => {
      const { startStreaming, appendStreamingContent } = useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      appendStreamingContent('Hello');
      appendStreamingContent('');

      const segments = useChatStore.getState().streamingSegments;
      expect(segments).toHaveLength(1);
      expect(segments[0]).toEqual({ type: 'text', content: 'Hello', createdAt: expect.any(String) });
    });
  });

  // Story 37.11 (AC4): the provisional flag (CLI grid screen-scrape) propagates onto text/thinking/
  // tool segments; authoritative emits leave it unset so the renderer dims only the live estimates.
  describe('provisional flag propagation (Story 37.11 AC4)', () => {
    it('marks a text segment provisional, then FINALIZES it in place when the canonical arrives (provisional=false)', () => {
      const { startStreaming, appendStreamingContent } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      appendStreamingContent('live estimate', true);
      expect(useChatStore.getState().streamingSegments[0]).toEqual({ type: 'text', content: 'live estimate', provisional: true, createdAt: expect.any(String) });

      // Story 37.11 (progressive finalize): provisional === false REPLACES the oldest still-provisional text
      // segment in place with the canonical content and DROPS the badge (a replace, not an append).
      appendStreamingContent('canonical markdown', false);
      expect(useChatStore.getState().streamingSegments).toEqual([{ type: 'text', content: 'canonical markdown', createdAt: expect.any(String) }]);
    });

    it('appends an authoritative (undefined-provisional) chunk as a NEW unmarked segment (grid-behind backstop)', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      appendStreamingContent('live estimate', true);
      addStreamingToolCall({ id: 'tx', name: 'Read' });
      // `undefined` (NOT false) = a fresh authoritative block the grid never scraped → append as a new
      // segment, leaving the existing provisional untouched (only `false` finalizes).
      appendStreamingContent('authoritative');
      const segs = useChatStore.getState().streamingSegments;
      expect(segs[segs.length - 1]).toEqual({ type: 'text', content: 'authoritative', createdAt: expect.any(String) });
    });

    it('marks a thinking segment provisional', () => {
      const { startStreaming, addStreamingThinking } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      addStreamingThinking('Thought for 5s', true);
      expect(useChatStore.getState().streamingSegments[0]).toEqual({ type: 'thinking', content: 'Thought for 5s', provisional: true });
    });

    it('marks a tool segment provisional from the tool call, and keeps it live after a provisional result flip', () => {
      const { startStreaming, addStreamingToolCall, updateStreamingToolCall } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      addStreamingToolCall({ id: 'cli-prov-tool-0', name: 'Write', provisional: true });
      const seg = useChatStore.getState().streamingSegments[0];
      expect(seg).toMatchObject({ type: 'tool', status: 'pending', provisional: true });

      // A provisional grid result flip completes the tool but keeps it live-badged (not finalized).
      updateStreamingToolCall('cli-prov-tool-0', 'done', false, true);
      const flipped = useChatStore.getState().streamingSegments[0];
      expect(flipped).toMatchObject({ type: 'tool', status: 'completed', provisional: true });
    });

    it('leaves an SDK (non-provisional) tool segment unmarked', () => {
      const { startStreaming, addStreamingToolCall } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      addStreamingToolCall({ id: 'toolu_1', name: 'Read' });
      expect(useChatStore.getState().streamingSegments[0]).not.toHaveProperty('provisional');
    });

    it('FINALIZES the oldest provisional thinking segment in place when the canonical arrives (provisional=false)', () => {
      const { startStreaming, addStreamingThinking } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      addStreamingThinking('Thought for 5s', true);
      addStreamingThinking('raw reasoning', false); // canonical → replace the live scrape, drop the badge
      expect(useChatStore.getState().streamingSegments).toEqual([{ type: 'thinking', content: 'raw reasoning' }]);
    });

    // Story 37.11 (split repair): regression for the provisional-card-orphaned-below-its-finalized-copy bug.
    // The screen scraper delivers ONE logical text block in several chunks (same server messageId). If a tool
    // card lands between two chunks, the block must NOT split into two provisional segments — a split makes the
    // provisional-text count exceed the canonical count, so the FIFO finalize lands each canonical one slot
    // early and the trailing live card is left orphaned under its own finalized copy.
    it('does NOT split one provisional text block (same messageId) into two segments when a tool card interleaves', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      appendStreamingContent('Checking the console', true, 'cli-prov-text-14');
      addStreamingToolCall({ id: 'cli-prov-tool-30', name: 'Search', input: {}, provisional: true });
      // Same messageId arrives AGAIN after the tool — must append to the existing block, not start a new one.
      appendStreamingContent(' and the network', true, 'cli-prov-text-14');

      const segs = useChatStore.getState().streamingSegments;
      expect(segs).toHaveLength(2); // [text(block-14), tool] — NOT [text, tool, text]
      expect(segs[0]).toEqual({ type: 'text', content: 'Checking the console and the network', provisional: true, messageId: 'cli-prov-text-14', createdAt: expect.any(String) });
      expect(segs[1].type).toBe('tool');
    });

    // SDK streaming (no provisional flag): the server tags every delta of one text block with the same
    // block-stable messageId. When a tool card interleaves mid-block — routine while a background
    // subagent streams its tool activity during main-chain generation — the next delta must re-attach
    // to its block's segment instead of starting a new card.
    it('does NOT split one SDK text block (same messageId, no provisional flag) when a tool card interleaves', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      appendStreamingContent('63개 진실 파일', undefined, 'msg-5');
      addStreamingToolCall({ id: 'toolu_bg_read', name: 'Read', input: { file_path: 't038.md' } });
      appendStreamingContent(' + tree.md가 glob에 매칭', undefined, 'msg-5');

      const segs = useChatStore.getState().streamingSegments;
      expect(segs).toHaveLength(2); // [text(block msg-5), tool] — NOT [text, tool, text]
      expect(segs[0]).toEqual({ type: 'text', content: '63개 진실 파일 + tree.md가 glob에 매칭', messageId: 'msg-5', createdAt: expect.any(String) });
      expect(segs[1].type).toBe('tool');
    });

    it('starts a NEW segment for an SDK chunk whose messageId differs (a genuinely new text block)', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      appendStreamingContent('first block', undefined, 'msg-5');
      addStreamingToolCall({ id: 'toolu_x', name: 'Read', input: {} });
      appendStreamingContent('second block', undefined, 'msg-6');

      const segs = useChatStore.getState().streamingSegments;
      expect(segs).toHaveLength(3); // [text(msg-5), tool, text(msg-6)]
      expect(segs[2]).toEqual({ type: 'text', content: 'second block', messageId: 'msg-6', createdAt: expect.any(String) });
    });

    // Thinking blocks share the same block-stable-id contract: a tool card interleaved
    // mid-block (background subagent activity) must not split the thinking card either.
    it('does NOT split one SDK thinking block (same messageId) when a tool card interleaves', () => {
      const { startStreaming, addStreamingThinking, addStreamingToolCall } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      addStreamingThinking('pondering the plan', undefined, 'msg-7');
      addStreamingToolCall({ id: 'toolu_bg', name: 'Read', input: { file_path: 't038.md' } });
      addStreamingThinking(' and its edge cases', undefined, 'msg-7');

      const segs = useChatStore.getState().streamingSegments;
      expect(segs).toHaveLength(2); // [thinking(msg-7), tool] — NOT [thinking, tool, thinking]
      expect(segs[0]).toEqual({ type: 'thinking', content: 'pondering the plan and its edge cases', messageId: 'msg-7' });
      expect(segs[1].type).toBe('tool');
    });

    it('starts a NEW thinking segment for a chunk whose messageId differs', () => {
      const { startStreaming, addStreamingThinking } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      addStreamingThinking('first thought', undefined, 'msg-7');
      addStreamingThinking('second thought', undefined, 'msg-8');

      const segs = useChatStore.getState().streamingSegments;
      expect(segs).toHaveLength(2);
      expect(segs[1]).toEqual({ type: 'thinking', content: 'second thought', messageId: 'msg-8' });
    });

    it('finalizes a tool-interleaved provisional text block with NO orphaned live card left below', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      appendStreamingContent('Checking the console', true, 'cli-prov-text-14');
      addStreamingToolCall({ id: 'cli-prov-tool-30', name: 'Search', input: {}, provisional: true });
      appendStreamingContent(' and the network', true, 'cli-prov-text-14');
      // Canonical for block-14 (different fin-namespace id, provisional=false) replaces the whole block.
      appendStreamingContent('Checking the console and the network status.', false);

      const segs = useChatStore.getState().streamingSegments;
      // Exactly one text segment (finalized, badge dropped) + the tool. No second provisional text card.
      expect(segs.filter((s) => s.type === 'text')).toHaveLength(1);
      expect(segs.some((s) => s.type === 'text' && (s as { provisional?: boolean }).provisional === true)).toBe(false);
      expect(segs[0]).toEqual({ type: 'text', content: 'Checking the console and the network status.', createdAt: expect.any(String) });
    });

    // Defense-in-depth (Fix ①): even if a split slips through, one canonical must absorb ALL same-messageId
    // provisional siblings so none is orphaned. Drive the split directly to exercise the finalize-side guard.
    it('absorbs leftover same-messageId provisional text siblings on finalize (no orphan)', () => {
      const { startStreaming } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      // Force a split state directly (two provisional text segments, same messageId, a tool between them).
      useChatStore.setState({
        streamingSegments: [
          { type: 'text', content: 'part one', provisional: true, messageId: 'cli-prov-text-14' },
          { type: 'tool', toolCall: { id: 'cli-prov-tool-30', name: 'Search', input: {} }, status: 'pending', provisional: true },
          { type: 'text', content: ' part two', provisional: true, messageId: 'cli-prov-text-14' },
        ] as never,
      });
      useChatStore.getState().appendStreamingContent('canonical full text', false);

      const segs = useChatStore.getState().streamingSegments;
      expect(segs.filter((s) => s.type === 'text')).toHaveLength(1); // sibling absorbed, not orphaned
      expect(segs.some((s) => s.type === 'text' && (s as { provisional?: boolean }).provisional === true)).toBe(false);
      expect(segs.find((s) => s.type === 'text')).toEqual({ type: 'text', content: 'canonical full text' });
    });

    it('FINALIZES the oldest provisional tool card in place on a non-provisional call (id-independent — real name+input, badge dropped)', () => {
      const { startStreaming, addStreamingToolCall } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      // The friendly, name-only provisional card (the screen showed `Update` with no input).
      addStreamingToolCall({ id: 'cli-prov-tool-0', name: 'Update', input: {}, provisional: true });
      // The file-parsed canonical arrives under a DIFFERENT (real `toolu_…`) id + provisional=false — the
      // client binds it to the OLDEST provisional tool (by order, NOT by id), keeping that card's id.
      addStreamingToolCall({ id: 'toolu_real', name: 'Edit', input: { file_path: 'x.ts' }, provisional: false });
      const segs = useChatStore.getState().streamingSegments;
      expect(segs).toHaveLength(1); // finalized in place — NOT a second card
      const seg = segs[0];
      expect(seg.type).toBe('tool');
      if (seg.type === 'tool') {
        expect(seg.toolCall.name).toBe('Edit'); // canonical name replaced the friendly `Update`
        expect(seg.toolCall.input).toEqual({ file_path: 'x.ts' }); // real input filled in (was empty)
      }
      expect(seg).not.toHaveProperty('provisional'); // badge dropped
    });

    it('REPRO snapshot order: provisional → result-flip(complete) → canonical finalize stays completed (not stuck pending)', () => {
      const { startStreaming, addStreamingToolCall, updateStreamingToolCall } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      // 1. friendly provisional card (screen: "playwright - Page snapshot")
      addStreamingToolCall({ id: 'cli-prov-tool-54', name: 'playwright - Page snapshot', input: {}, provisional: true });
      // 2. screen flips green FIRST (snapshot completes on screen before the file canonical) — completes, keeps badge
      updateStreamingToolCall('cli-prov-tool-54', 'snapshot text', false, true);
      // 3. canonical finalize LAST (same synthId, real name)
      addStreamingToolCall({ id: 'cli-prov-tool-54', name: 'mcp__playwright__browser_snapshot', input: {}, provisional: false });
      const segs = useChatStore.getState().streamingSegments;
      expect(segs).toHaveLength(1);
      const seg = segs[0];
      expect(seg.type).toBe('tool');
      expect(seg).toMatchObject({ status: 'completed' });
      if (seg.type === 'tool') expect(seg.toolCall.name).toBe('mcp__playwright__browser_snapshot');
    });

    it('does NOT re-badge a finalized tool when the provisional screen-flip result lands AFTER the canonical (Story 37.20 order race)', () => {
      const { startStreaming, addStreamingToolCall, updateStreamingToolCall } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      // Provisional screen card for a Bash tool.
      addStreamingToolCall({ id: 'cli-prov-tool-0', name: 'Bash', input: {}, provisional: true });
      // The canonical finalize lands FIRST — the common server order is file-drain USE before the screen
      // green-flip RESULT (confirmed by the real-claude harness: USE toolu_… precedes RESULT cli-prov-…).
      // Badge dropped, synthId kept.
      addStreamingToolCall({ id: 'toolu_real', name: 'Bash', input: { command: 'ls -la' }, provisional: false });
      expect(useChatStore.getState().streamingSegments[0]).not.toHaveProperty('provisional');
      // THEN the screen green-flip result (provisional=true) lands on the kept synthId. It completes the
      // tool but must NOT resurrect the live badge — re-badging a finalized card was the "잠정 잔존" bug.
      updateStreamingToolCall('cli-prov-tool-0', 'done', false, true);
      const seg = useChatStore.getState().streamingSegments[0];
      expect(seg).toMatchObject({ type: 'tool', status: 'completed' });
      expect(seg).not.toHaveProperty('provisional');
    });

    it('chatStore ALONE finalizes the real Glob-turn order correctly (flip-53 before canonical batch, flip-54/55 after) — isolating the bug to the useStreaming queue bypass (L504), NOT chatStore', () => {
      const { startStreaming, addStreamingToolCall, updateStreamingToolCall } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');
      // 3 provisional Search cards (screen scrape)
      addStreamingToolCall({ id: 'cli-prov-tool-53', name: 'Search', input: {}, provisional: true });
      addStreamingToolCall({ id: 'cli-prov-tool-54', name: 'Search', input: {}, provisional: true });
      addStreamingToolCall({ id: 'cli-prov-tool-55', name: 'Search', input: {}, provisional: true });
      // slot 53 flips green (completes) FIRST — before any canonical
      updateStreamingToolCall('cli-prov-tool-53', 'ok', false, true);
      // canonical Glob finalize batch (toolu_ ids, provisional=false) — binds OLDEST provisional by order
      addStreamingToolCall({ id: 'toolu_a', name: 'Glob', input: { pattern: 'a' }, provisional: false });
      addStreamingToolCall({ id: 'toolu_b', name: 'Glob', input: { pattern: 'b' }, provisional: false });
      addStreamingToolCall({ id: 'toolu_c', name: 'Glob', input: { pattern: 'c' }, provisional: false });
      // slot 54/55 flip green AFTER the canonical
      updateStreamingToolCall('cli-prov-tool-54', 'ok', false, true);
      updateStreamingToolCall('cli-prov-tool-55', 'ok', false, true);
      // EXPECT: 3 cards, all completed, none stuck on the live badge, names finalized to Glob
      const tools = useChatStore.getState().streamingSegments.filter((s) => s.type === 'tool');
      expect(tools).toHaveLength(3);
      tools.forEach((t) => {
        expect(t.status).toBe('completed');
        expect(t).not.toHaveProperty('provisional');
        if (t.type === 'tool') expect(t.toolCall.name).toBe('Glob');
      });
    });
  });

  describe('addStreamingToolCall', () => {
    it('adds tool segment with pending status and startedAt', () => {
      const { startStreaming, addStreamingToolCall } = useChatStore.getState();

      const before = Date.now();
      startStreaming('session-1', 'msg-1');
      addStreamingToolCall({ id: 'tool-1', name: 'Edit' });
      const after = Date.now();

      const segments = useChatStore.getState().streamingSegments;
      expect(segments).toHaveLength(1);
      expect(segments[0].type).toBe('tool');
      if (segments[0].type === 'tool') {
        expect(segments[0].toolCall.id).toBe('tool-1');
        expect(segments[0].toolCall.name).toBe('Edit');
        expect(segments[0].toolCall.startedAt).toBeGreaterThanOrEqual(before);
        expect(segments[0].toolCall.startedAt).toBeLessThanOrEqual(after);
        expect(segments[0].status).toBe('pending');
      }
    });

    it('avoids duplicate tool segments', () => {
      const { startStreaming, addStreamingToolCall } = useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      addStreamingToolCall({ id: 'tool-1', name: 'Edit' });
      addStreamingToolCall({ id: 'tool-1', name: 'Edit' });

      expect(useChatStore.getState().streamingSegments).toHaveLength(1);
    });
  });

  describe('updateStreamingToolCall', () => {
    it('updates tool segment with result, completed status, and duration', () => {
      const { startStreaming, addStreamingToolCall, updateStreamingToolCall } =
        useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      addStreamingToolCall({ id: 'tool-1', name: 'Read' });
      updateStreamingToolCall('tool-1', 'file content here');

      const seg = useChatStore.getState().streamingSegments[0];
      expect(seg.type).toBe('tool');
      if (seg.type === 'tool') {
        expect(seg.status).toBe('completed');
        expect(seg.toolCall.output).toBe('file content here');
        // duration should be calculated (startedAt was set by addStreamingToolCall)
        expect(seg.toolCall.duration).toBeDefined();
        expect(seg.toolCall.duration).toBeGreaterThanOrEqual(0);
      }
    });

    it('updates tool segment with error status and duration', () => {
      const { startStreaming, addStreamingToolCall, updateStreamingToolCall } =
        useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      addStreamingToolCall({ id: 'tool-1', name: 'Bash' });
      updateStreamingToolCall('tool-1', 'command failed', true);

      const seg = useChatStore.getState().streamingSegments[0];
      expect(seg.type).toBe('tool');
      if (seg.type === 'tool') {
        expect(seg.status).toBe('error');
        expect(seg.toolCall.output).toBe('command failed');
        expect(seg.toolCall.duration).toBeDefined();
      }
    });

    it('ignores non-existent toolCallId', () => {
      const { startStreaming, addStreamingToolCall, updateStreamingToolCall } =
        useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      addStreamingToolCall({ id: 'tool-1', name: 'Read' });
      updateStreamingToolCall('nonexistent', 'result');

      const seg = useChatStore.getState().streamingSegments[0];
      if (seg.type === 'tool') {
        expect(seg.status).toBe('pending');
        expect(seg.toolCall.output).toBeUndefined();
        expect(seg.toolCall.duration).toBeUndefined();
      }
    });

    it('does not set duration when startedAt is missing', () => {
      const { startStreaming } = useChatStore.getState();
      startStreaming('session-1', 'msg-1');

      // Manually add a tool segment without startedAt
      useChatStore.setState({
        streamingSegments: [
          { type: 'tool', toolCall: { id: 'tool-no-start', name: 'Read' }, status: 'pending' },
        ],
      });

      useChatStore.getState().updateStreamingToolCall('tool-no-start', 'result');

      const seg = useChatStore.getState().streamingSegments[0];
      if (seg.type === 'tool') {
        expect(seg.status).toBe('completed');
        expect(seg.toolCall.duration).toBeUndefined();
      }
    });
  });

  describe('completeStreaming', () => {
    it('clears segments immediately on completion (Story 27.1)', () => {
      const { startStreaming, appendStreamingContent, completeStreaming } =
        useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      appendStreamingContent('Hello');
      completeStreaming();

      const state = useChatStore.getState();
      expect(state.isStreaming).toBe(false);
      expect(state.streamingSegments).toHaveLength(0);
      expect(state.streamingSessionId).toBeNull();
      expect(state.streamingMessageId).toBeNull();
    });

    it('does not convert segments to messages (server delivers history via socket)', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall, updateStreamingToolCall, completeStreaming } =
        useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      appendStreamingContent('Hello text');
      addStreamingToolCall({ id: 'tool-1', name: 'Read', input: { file_path: '/test.ts' } });
      updateStreamingToolCall('tool-1', 'file content');
      appendStreamingContent('After tool');
      completeStreaming();

      const messages = useMessageStore.getState().messages;
      expect(messages).toHaveLength(0);
    });

    it('does nothing when not streaming', () => {
      const { completeStreaming } = useChatStore.getState();

      completeStreaming();

      const state = useChatStore.getState();
      expect(state.isStreaming).toBe(false);
      expect(state.streamingSegments).toEqual([]);
    });
  });

  describe('abortStreaming', () => {
    it('clears streaming state on abort', () => {
      const { startStreaming, appendStreamingContent, abortStreaming } =
        useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      appendStreamingContent('partial content');
      abortStreaming();

      const state = useChatStore.getState();
      expect(state.isStreaming).toBe(false);
      expect(state.streamingSegments).toEqual([]);
      expect(state.streamingSessionId).toBeNull();
    });

    it('works even when not streaming', () => {
      const { abortStreaming } = useChatStore.getState();

      abortStreaming();

      const state = useChatStore.getState();
      expect(state.isStreaming).toBe(false);
      expect(state.streamingSegments).toEqual([]);
    });
  });

  describe('permissionMode', () => {
    it('has initial permissionMode set to the built-in auto default', () => {
      const { permissionMode } = useChatStore.getState();
      expect(permissionMode).toBe('auto');
    });

    it('updates permissionMode via setPermissionMode', () => {
      const { setPermissionMode } = useChatStore.getState();

      setPermissionMode('plan');
      expect(useChatStore.getState().permissionMode).toBe('plan');

      setPermissionMode('acceptEdits');
      expect(useChatStore.getState().permissionMode).toBe('acceptEdits');

      setPermissionMode('default');
      expect(useChatStore.getState().permissionMode).toBe('default');
    });

    // RU-01.2.1 v2 #56: the chip / Shift+Tab steps are marked so the server can keep a
    // passing mode off a running engine; plan approval and settings are not cycle steps.
    it('marks chip and Shift+Tab changes as cycle steps, and nothing else', () => {
      const { setPermissionMode } = useChatStore.getState();
      const sent = (origin?: string) => {
        mockEmit.mockClear();
        setPermissionMode('auto', origin);
        return mockEmit.mock.calls.find((c) => c[0] === 'permission:mode-change')?.[1];
      };
      for (const origin of ['button-click', 'button-arrow-forward', 'button-arrow-back', 'shift-tab']) {
        expect(sent(origin)).toMatchObject({ mode: 'auto', origin, cycleStep: true });
      }
      for (const origin of ['plan-exit', 'global-settings', undefined]) {
        expect(sent(origin)?.cycleStep).toBeUndefined();
      }
      useChatStore.setState({ permissionMode: 'default' }); // the file-global store — leave it as found
    });

    it('includes permissionMode in sendMessage emit', () => {
      const { sendMessage } = useChatStore.getState();

      sendMessage('Hello', { workingDirectory: '/path' });

      expect(mockEmit).toHaveBeenCalledWith('chat:send', expect.objectContaining({
        permissionMode: 'default',
      }));
    });

    it('includes changed permissionMode in sendMessage emit', () => {
      const { setPermissionMode, sendMessage } = useChatStore.getState();

      setPermissionMode('plan');
      sendMessage('Hello', { workingDirectory: '/path' });

      expect(mockEmit).toHaveBeenCalledWith('chat:send', expect.objectContaining({
        permissionMode: 'plan',
      }));
    });
  });

  describe('abortResponse', () => {
    it('emits chat:abort via socket', () => {
      const { startStreaming, appendStreamingContent, abortResponse } =
        useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      appendStreamingContent('Hello');
      abortResponse();

      expect(mockEmit).toHaveBeenCalledWith('chat:abort');
    });

    it('emits chat:abort and clears chain items but does not reset streaming flags', () => {
      const { startStreaming, appendStreamingContent, abortResponse } =
        useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      appendStreamingContent('Partial response text');
      abortResponse();

      // abortResponse only notifies the server and clears chain items;
      // streaming flags are cleared later when the server sends stream:complete-messages.
      expect(mockEmit).toHaveBeenCalledWith('chat:abort');
      const state = useChatStore.getState();
      expect(state.isStreaming).toBe(true);
    });

    it('is no-op when not streaming', () => {
      const { abortResponse } = useChatStore.getState();

      abortResponse();

      expect(mockEmit).not.toHaveBeenCalled();
      expect(useMessageStore.getState().messages).toEqual([]);
    });

    it('emits chat:abort on abort', () => {
      const { startStreaming, addStreamingToolCall, abortResponse } =
        useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      addStreamingToolCall({ id: 'tool-1', name: 'Read' });
      abortResponse();

      expect(mockEmit).toHaveBeenCalledWith('chat:abort');
      // Streaming flags remain true until server confirms via stream:complete-messages
      expect(useChatStore.getState().isStreaming).toBe(true);
    });

    it('clears chain items on abort', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall, abortResponse } =
        useChatStore.getState();

      startStreaming('session-1', 'msg-1');
      appendStreamingContent('First part');
      addStreamingToolCall({ id: 'tool-1', name: 'Read' });
      appendStreamingContent('Second part');
      abortResponse();

      // Streaming flags remain true; chain items are cleared
      expect(useChatStore.getState().isStreaming).toBe(true);
      expect(mockEmit).toHaveBeenCalledWith('chat:abort');
    });
  });

  describe('contextUsage', () => {
    it('has initial contextUsage set to null', () => {
      const { contextUsage } = useChatStore.getState();
      expect(contextUsage).toBeNull();
    });

    it('updates contextUsage via setContextUsage', () => {
      const { setContextUsage } = useChatStore.getState();
      const mockUsage = {
        inputTokens: 150000,
        outputTokens: 500,
        cacheReadInputTokens: 80000,
        cacheCreationInputTokens: 5000,
        totalCostUSD: 0.05,
        contextWindow: 200000,
      };

      setContextUsage(mockUsage);

      expect(useChatStore.getState().contextUsage).toEqual(mockUsage);
    });

    it('resets contextUsage to null via resetContextUsage', () => {
      const { setContextUsage, resetContextUsage } = useChatStore.getState();
      setContextUsage({
        inputTokens: 100,
        outputTokens: 50,
        cacheReadInputTokens: 30,
        cacheCreationInputTokens: 20,
        totalCostUSD: 0.001,
        contextWindow: 200000,
      });

      resetContextUsage();

      expect(useChatStore.getState().contextUsage).toBeNull();
    });
  });

  describe('sendMessage context-overflow pre-check (Story 37.14)', () => {
    // currentTokens (250K) exceeds the effective limit of a 200K window — the overflow condition.
    const overflowUsage = {
      inputTokens: 250000, outputTokens: 0, cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0, totalCostUSD: 0, contextWindow: 200000,
    };

    it('BLOCKS an overflowing resume turn when auto-compact is OFF (user must /compact manually)', () => {
      usePreferencesStore.setState((s) => ({ preferences: { ...s.preferences, autoCompactEnabled: false } }));
      useChatStore.getState().setContextUsage(overflowUsage);
      useChatStore.getState().sendMessage('next', { workingDirectory: '/p', sessionId: 'sid', resume: true });
      // Pre-check fires → nothing is sent to the server.
      expect(mockEmit).not.toHaveBeenCalledWith('chat:send', expect.anything());
    });

    it('does NOT block when auto-compact is ON — lets the message through so compaction can run', () => {
      usePreferencesStore.setState((s) => ({ preferences: { ...s.preferences, autoCompactEnabled: true } }));
      useChatStore.getState().setContextUsage(overflowUsage);
      useChatStore.getState().sendMessage('next', { workingDirectory: '/p', sessionId: 'sid', resume: true });
      // No pre-check block → the message reaches the server, where auto-compact (claude/SDK) handles it.
      expect(mockEmit).toHaveBeenCalledWith('chat:send', expect.objectContaining({ content: 'next', resume: true }));
    });

    // RU-03.1 v2 #6: the check points the user to /compact — the compaction request
    // itself (header button or typed, with or without instructions) must get through.
    it.each(['/compact', '/compact keep the API notes'])('lets %s through when auto-compact is OFF', (content) => {
      usePreferencesStore.setState((s) => ({ preferences: { ...s.preferences, autoCompactEnabled: false } }));
      try {
        useChatStore.getState().setContextUsage(overflowUsage);
        useChatStore.getState().sendMessage(content, { workingDirectory: '/p', sessionId: 'sid', resume: true });
        expect(mockEmit).toHaveBeenCalledWith('chat:send', expect.objectContaining({ content, resume: true }));
      } finally {
        usePreferencesStore.setState((s) => ({ preferences: { ...s.preferences, autoCompactEnabled: true } }));
      }
    });
  });

  describe('N:M tool finalize — anchor-section reconcile (Story 37.21)', () => {
    it('FIX(late-canonical): a provisional tool whose canonical arrives AFTER the next anchor must NOT be pruned — else its canonical mis-binds to the next tool and its completion is lost (Read spinner)', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall, updateStreamingToolCall } = useChatStore.getState();
      startStreaming('s', 'm');
      // SCREEN: msg1 · Read(62) · msg2 · Update(63). The Read's canonical arrives AFTER msg2's anchor.
      appendStreamingContent('msg1', true);
      addStreamingToolCall({ id: 'cli-prov-tool-62', name: 'Read', input: {}, provisional: true });
      appendStreamingContent('msg2', true);
      addStreamingToolCall({ id: 'cli-prov-tool-63', name: 'Update', input: {}, provisional: true });
      // CANONICAL order: msg1 · msg2(anchor) · Read(62) · Update(63). If the anchor prunes the still-
      // provisional Read 62, the Read canonical falls back onto Update 63 (names it 'Read') and the
      // completion addressed to 62 is lost → spinner.
      appendStreamingContent('msg1', false);
      appendStreamingContent('msg2', false);
      addStreamingToolCall({ id: 'cli-prov-tool-62', name: 'Read', input: { file_path: 'x' }, provisional: false });
      addStreamingToolCall({ id: 'cli-prov-tool-63', name: 'Update', input: { file_path: 'y' }, provisional: false });
      updateStreamingToolCall('cli-prov-tool-62', 'ok', false);
      updateStreamingToolCall('cli-prov-tool-63', 'ok', false);
      const tools = useChatStore.getState().streamingSegments.filter((s) => s.type === 'tool');
      const read = tools.find((t) => (t as { toolCall: { name: string } }).toolCall.name === 'Read');
      // FIX: Read survives the anchor, binds its OWN canonical (id 62), and completes — no spinner.
      expect(read).toBeDefined();
      expect((read as { status?: string })?.status).toBe('completed');
    });

    it('FIX: a thinking boundary with 2 provisional tools but 1 canonical before it keeps Glob in the post-thinking section', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall, addStreamingThinking } = useChatStore.getState();
      startStreaming('s', 'm');
      // SCREEN (provisional): msg1 · Search · Search · [thinking] · msg2 · Search · msg3
      //   the screen rendered TWO Search cards before the thinking for what the FILE records as ONE Grep
      //   (friendly-name many-to-one + a redraw split, etc.).
      appendStreamingContent('msg1', true);
      addStreamingToolCall({ id: 'cli-prov-tool-0', name: 'Search', input: {}, provisional: true });
      addStreamingToolCall({ id: 'cli-prov-tool-1', name: 'Search', input: {}, provisional: true });
      addStreamingThinking('reasoning', true);
      appendStreamingContent('msg2', true);
      addStreamingToolCall({ id: 'cli-prov-tool-2', name: 'Search', input: {}, provisional: true });
      appendStreamingContent('msg3', true);
      // FILE (canonical), in file order: msg1 · Grep · [thinking] · msg2 · Glob · msg3.
      //   The server (Story 37.21 Step 2) finalizes each canonical tool with the provisional card's OWN synthId
      //   (FIFO slot order): Grep→slot0=cli-prov-tool-0, Glob→slot1=cli-prov-tool-1.
      appendStreamingContent('msg1', false);
      addStreamingToolCall({ id: 'cli-prov-tool-0', name: 'Grep', input: { pattern: 'x' }, provisional: false });
      addStreamingThinking('reasoning', false);
      appendStreamingContent('msg2', false);
      addStreamingToolCall({ id: 'cli-prov-tool-1', name: 'Glob', input: { pattern: 'y' }, provisional: false });
      appendStreamingContent('msg3', false);

      const segs = useChatStore.getState().streamingSegments;
      const thinkingIdx = segs.findIndex((s) => s.type === 'thinking');
      const tools = segs.filter((s) => s.type === 'tool');

      // FIX 1: the orphan provisional tool (screen had 2 before thinking, file had 1) was PRUNED at the
      // thinking-anchor finalize → exactly 2 tool cards remain, none stuck on the live badge.
      expect(tools).toHaveLength(2);
      expect(tools.some((t) => (t as { provisional?: boolean }).provisional === true)).toBe(false);

      // FIX 2: each tool lands in its correct section — Grep BEFORE thinking, Glob AFTER thinking.
      const grepIdx = segs.indexOf(segs.find((s) => s.type === 'tool' && (s as { toolCall: { name: string } }).toolCall.name === 'Grep')!);
      const globIdx = segs.indexOf(segs.find((s) => s.type === 'tool' && (s as { toolCall: { name: string } }).toolCall.name === 'Glob')!);
      expect(grepIdx).toBeLessThan(thinkingIdx);
      expect(globIdx).toBeGreaterThan(thinkingIdx);
    });
  });

  describe('selectedEffort (Story 26.2)', () => {
    it('has initial selectedEffort set to undefined', () => {
      const { selectedEffort } = useChatStore.getState();
      expect(selectedEffort).toBeUndefined();
    });

    it('updates selectedEffort via setSelectedEffort', () => {
      const { setSelectedEffort } = useChatStore.getState();

      setSelectedEffort('high');
      expect(useChatStore.getState().selectedEffort).toBe('high');

      setSelectedEffort('low');
      expect(useChatStore.getState().selectedEffort).toBe('low');

      setSelectedEffort(undefined);
      expect(useChatStore.getState().selectedEffort).toBeUndefined();
    });

    it('resetSelectedEffort reads from preferences.defaultEffort', () => {
      // Set a default effort in preferences
      usePreferencesStore.setState({
        preferences: { ...usePreferencesStore.getState().preferences, defaultEffort: 'medium' },
      });

      useChatStore.getState().setSelectedEffort('high');
      useChatStore.getState().resetSelectedEffort();

      expect(useChatStore.getState().selectedEffort).toBe('medium');
    });

    it('resetSelectedEffort sets undefined when no defaultEffort in preferences', () => {
      usePreferencesStore.setState({
        preferences: { ...usePreferencesStore.getState().preferences, defaultEffort: undefined },
      });

      useChatStore.getState().setSelectedEffort('high');
      useChatStore.getState().resetSelectedEffort();

      expect(useChatStore.getState().selectedEffort).toBeUndefined();
    });

    it('includes effort in sendMessage emit when selectedEffort is set', () => {
      useChatStore.getState().setSelectedEffort('high');
      useChatStore.getState().sendMessage('Hello', { workingDirectory: '/path' });

      expect(mockEmit).toHaveBeenCalledWith('chat:send', expect.objectContaining({
        effort: 'high',
      }));
    });

    it('omits effort from sendMessage emit when selectedEffort is undefined', () => {
      useChatStore.getState().setSelectedEffort(undefined);
      useChatStore.getState().sendMessage('Hello', { workingDirectory: '/path' });

      const payload = mockEmit.mock.calls[0][1];
      expect(payload.effort).toBeUndefined();
    });
  });

  describe('claude session-pin (modelTouched/effortTouched → explicit send flags)', () => {
    beforeEach(() => {
      mockEmit.mockClear();
      useChatStore.setState({
        selectedModel: '', modelTouched: false,
        selectedEffort: undefined, effortTouched: false,
        projectSettings: null,
      });
      usePreferencesStore.setState({
        preferences: { ...usePreferencesStore.getState().preferences, defaultModel: '', defaultEffort: undefined },
      });
    });

    afterEach(() => {
      useChatStore.setState({ selectedModel: '', modelTouched: false, selectedEffort: undefined, effortTouched: false, projectSettings: null });
    });

    it('setSelectedModel pins the session; resetSelectedModel unpins and re-seeds the chain', () => {
      useChatStore.getState().setSelectedModel('claude-opus-4-8');
      expect(useChatStore.getState().modelTouched).toBe(true);

      usePreferencesStore.setState({
        preferences: { ...usePreferencesStore.getState().preferences, defaultModel: 'sonnet' },
      });
      useChatStore.getState().resetSelectedModel();
      expect(useChatStore.getState().selectedModel).toBe('sonnet');
      expect(useChatStore.getState().modelTouched).toBe(false);
    });

    it('an explicit pick sends model + modelExplicit', () => {
      useChatStore.getState().setSelectedModel('claude-opus-4-8');
      useChatStore.getState().sendMessage('Hello', { workingDirectory: '/path' });

      expect(mockEmit).toHaveBeenCalledWith('chat:send', expect.objectContaining({
        model: 'claude-opus-4-8',
        modelExplicit: true,
      }));
    });

    it('a default-chain resolution sends model WITHOUT modelExplicit (never recorded)', () => {
      // Session-switch reset seeds the chain value into selectedModel — same
      // wire model as an explicit pick, but unflagged.
      usePreferencesStore.setState({
        preferences: { ...usePreferencesStore.getState().preferences, defaultModel: 'sonnet' },
      });
      useChatStore.getState().resetSelectedModel();
      useChatStore.getState().sendMessage('Hello', { workingDirectory: '/path' });

      const payload = mockEmit.mock.calls[0][1];
      expect(payload.model).toBe('sonnet');
      expect(payload.modelExplicit).toBeUndefined();
    });

    it('picking Default ("") explicitly still falls through the chain unflagged', () => {
      usePreferencesStore.setState({
        preferences: { ...usePreferencesStore.getState().preferences, defaultModel: 'sonnet' },
      });
      useChatStore.getState().setSelectedModel(''); // explicit Default pick
      useChatStore.getState().sendMessage('Hello', { workingDirectory: '/path' });

      const payload = mockEmit.mock.calls[0][1];
      expect(payload.model).toBe('sonnet');
      expect(payload.modelExplicit).toBeUndefined();
    });

    // RU-01.2.1 v2 #58: Default after a pick must reach the server as Default — "no model" is
    // also what a turn the server opens itself sends, and that one follows the recorded pick.
    it('an axis set back to Default sends its Default marker; an untouched axis sends none', () => {
      useChatStore.getState().setSelectedModel('claude-opus-4-8');
      useChatStore.getState().setSelectedModel('');
      useChatStore.getState().sendMessage('Hello', { workingDirectory: '/path' });
      let payload = mockEmit.mock.calls[0][1];
      expect(payload.modelDefault).toBe(true);
      expect(payload.modelExplicit).toBeUndefined();
      expect(payload.effortDefault).toBeUndefined(); // effort never touched — the join may still restore it

      mockEmit.mockClear();
      useChatStore.getState().setSelectedEffort('high');
      useChatStore.getState().setSelectedEffort(undefined); // the bar clicked again — or a Max the model dropped
      useChatStore.getState().sendMessage('Hello', { workingDirectory: '/path' });
      payload = mockEmit.mock.calls[0][1];
      expect(payload.effortDefault).toBe(true);
      expect(payload.effort).toBeUndefined();

      mockEmit.mockClear();
      useChatStore.setState({ selectedModel: '', modelTouched: false, selectedEffort: undefined, effortTouched: false });
      useChatStore.getState().sendMessage('Hello', { workingDirectory: '/path' });
      payload = mockEmit.mock.calls[0][1];
      expect(payload.modelDefault).toBeUndefined();
      expect(payload.effortDefault).toBeUndefined();
    });

    it('going back to Default forgets the model the picked turn reported (it no longer names Default)', () => {
      useChatStore.setState({ activeModel: 'claude-opus-4-8' });
      useChatStore.getState().setSelectedModel('claude-opus-4-8');
      expect(useChatStore.getState().activeModel).toBe('claude-opus-4-8');
      useChatStore.getState().setSelectedModel('');
      expect(useChatStore.getState().activeModel).toBeNull();
      // Default → Default keeps a report that came from a Default turn.
      useChatStore.setState({ activeModel: 'claude-sonnet-5-5' });
      useChatStore.getState().setSelectedModel('');
      expect(useChatStore.getState().activeModel).toBe('claude-sonnet-5-5');
    });

    it('an explicit effort pick sends effort + effortExplicit; the seeded default stays unflagged', () => {
      // Seeded default (resetSelectedEffort) — rides the wire unflagged.
      usePreferencesStore.setState({
        preferences: { ...usePreferencesStore.getState().preferences, defaultEffort: 'high' },
      });
      useChatStore.getState().resetSelectedEffort();
      useChatStore.getState().sendMessage('Hello', { workingDirectory: '/path' });
      expect(mockEmit.mock.calls[0][1].effort).toBe('high');
      expect(mockEmit.mock.calls[0][1].effortExplicit).toBeUndefined();

      // Explicit pick — flagged.
      mockEmit.mockClear();
      useChatStore.getState().setSelectedEffort('max');
      useChatStore.getState().sendMessage('Hello', { workingDirectory: '/path' });
      expect(mockEmit.mock.calls[0][1]).toMatchObject({ effort: 'max', effortExplicit: true });
    });
  });

  describe('segment combinations', () => {
    it('handles simple text streaming', () => {
      const { startStreaming, appendStreamingContent } = useChatStore.getState();

      startStreaming('s1', 'm1');
      appendStreamingContent('Hello ');
      appendStreamingContent('World');

      const segments = useChatStore.getState().streamingSegments;
      expect(segments).toEqual([{ type: 'text', content: 'Hello World', createdAt: expect.any(String) }]);
    });

    it('handles text → tool → text pattern', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall, updateStreamingToolCall } =
        useChatStore.getState();

      startStreaming('s1', 'm1');
      appendStreamingContent('Before');
      addStreamingToolCall({ id: 't1', name: 'Edit' });
      updateStreamingToolCall('t1', 'done');
      appendStreamingContent('After');

      const segments = useChatStore.getState().streamingSegments;
      expect(segments).toHaveLength(3);
      expect(segments[0]).toEqual({ type: 'text', content: 'Before', createdAt: expect.any(String) });
      expect(segments[1].type).toBe('tool');
      expect(segments[2]).toEqual({ type: 'text', content: 'After', createdAt: expect.any(String) });
    });

    it('handles consecutive tool calls', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall } =
        useChatStore.getState();

      startStreaming('s1', 'm1');
      appendStreamingContent('Text');
      addStreamingToolCall({ id: 't1', name: 'Read' });
      addStreamingToolCall({ id: 't2', name: 'Write' });
      appendStreamingContent('End');

      const segments = useChatStore.getState().streamingSegments;
      expect(segments).toHaveLength(4);
      expect(segments[0].type).toBe('text');
      expect(segments[1].type).toBe('tool');
      expect(segments[2].type).toBe('tool');
      expect(segments[3].type).toBe('text');
    });

    it('handles tool-only response (no text before first tool)', () => {
      const { startStreaming, addStreamingToolCall } = useChatStore.getState();

      startStreaming('s1', 'm1');
      addStreamingToolCall({ id: 't1', name: 'Bash' });

      const segments = useChatStore.getState().streamingSegments;
      expect(segments).toHaveLength(1);
      expect(segments[0].type).toBe('tool');
    });

    it('handles abort during segmented streaming', () => {
      const { startStreaming, appendStreamingContent, addStreamingToolCall, abortStreaming } =
        useChatStore.getState();

      startStreaming('s1', 'm1');
      appendStreamingContent('Text');
      addStreamingToolCall({ id: 't1', name: 'Read' });
      abortStreaming();

      const state = useChatStore.getState();
      expect(state.isStreaming).toBe(false);
      expect(state.streamingSegments).toEqual([]);
    });
  });

  // Story 25.8: rewindFiles tests
  describe('rewindFiles', () => {
    beforeEach(() => {
      mockEmit.mockClear();
      useChatStore.setState({ isRewinding: false, lastDryRunResult: null });
    });

    it('emits session:rewind-files event via WebSocket', () => {
      const { rewindFiles } = useChatStore.getState();
      rewindFiles('session-1', '/path', 'msg-uuid-1', true);

      expect(mockEmit).toHaveBeenCalledWith('session:rewind-files', {
        sessionId: 'session-1',
        workingDirectory: '/path',
        messageUuid: 'msg-uuid-1',
        dryRun: true,
      });
    });

    it('sets isRewinding to true when called', () => {
      const { rewindFiles } = useChatStore.getState();
      rewindFiles('session-1', '/path', 'msg-uuid-1');

      expect(useChatStore.getState().isRewinding).toBe(true);
    });

    it('prevents duplicate dryRun calls when isRewinding is true', () => {
      useChatStore.setState({ isRewinding: true });
      const { rewindFiles } = useChatStore.getState();
      // Guard only blocks new dryRun requests; actual rewind (dryRun=false/undefined) is allowed
      rewindFiles('session-1', '/path', 'msg-uuid-1', true);

      expect(mockEmit).not.toHaveBeenCalled();
    });

    it('setIsRewinding resets isRewinding state', () => {
      useChatStore.setState({ isRewinding: true });
      useChatStore.getState().setIsRewinding(false);

      expect(useChatStore.getState().isRewinding).toBe(false);
    });

    it('clearLastDryRunResult clears the dryRun result', () => {
      useChatStore.setState({
        lastDryRunResult: { filesChanged: ['a.ts'], insertions: 1, deletions: 0 },
      });
      useChatStore.getState().clearLastDryRunResult();

      expect(useChatStore.getState().lastDryRunResult).toBeNull();
    });
  });

  // Story 25.11: Fork session tests
  describe('forkSession', () => {
    it('includes forkSession in chat:send payload when option is true', () => {
      const { sendMessage } = useChatStore.getState();

      sendMessage('Continue from here', {
        workingDirectory: '/path/to/project',
        sessionId: 'session-123',
        resume: true,
        resumeSessionAt: 'assistant-uuid',
        forkSession: true,
      });

      expect(mockEmit).toHaveBeenCalledWith('chat:send', expect.objectContaining({
        content: 'Continue from here',
        forkSession: true,
        resumeSessionAt: 'assistant-uuid',
        resume: true,
        sessionId: 'session-123',
      }));
    });

    it('does not include forkSession when option is falsy', () => {
      const { sendMessage } = useChatStore.getState();

      sendMessage('Hello', {
        workingDirectory: '/path/to/project',
        sessionId: 'session-123',
        resume: true,
      });

      const payload = mockEmit.mock.calls[0][1];
      expect(payload.forkSession).toBeUndefined();
    });

    it('setForkedSessionId sets the forkedSessionId state', () => {
      useChatStore.getState().setForkedSessionId('new-session-id');
      expect(useChatStore.getState().forkedSessionId).toBe('new-session-id');
    });

    it('clearForkedSessionId resets forkedSessionId to null', () => {
      useChatStore.setState({ forkedSessionId: 'some-id' });
      useChatStore.getState().clearForkedSessionId();
      expect(useChatStore.getState().forkedSessionId).toBeNull();
    });
  });

  describe('generationProgress (Story 32.7 — transient CLI progress)', () => {
    it('initial state is null', () => {
      expect(useChatStore.getState().generationProgress).toBeNull();
    });

    it('setGenerationProgress stores the value and clears with null', () => {
      useChatStore.getState().setGenerationProgress({ tokens: 246, elapsedSeconds: 6 });
      expect(useChatStore.getState().generationProgress).toEqual({ tokens: 246, elapsedSeconds: 6 });
      useChatStore.getState().setGenerationProgress(null);
      expect(useChatStore.getState().generationProgress).toBeNull();
    });

    it('preserves the thinking-phase flag (Story 37.11 — drives the "Thinking…" progress label)', () => {
      // verbose-mode claude paints no live thinking content — the spinner phase flag is the only live
      // "thinking" signal; the store must carry it so MessageArea can label the live indicator streaming.thinking.
      useChatStore.getState().setGenerationProgress({ tokens: 143, elapsedSeconds: 18, thinking: true });
      expect(useChatStore.getState().generationProgress).toEqual({ tokens: 143, elapsedSeconds: 18, thinking: true });
    });

    it('startStreaming clears any stale progress', () => {
      useChatStore.getState().setGenerationProgress({ tokens: 100, elapsedSeconds: 3 });
      useChatStore.getState().startStreaming('session-1', 'msg-1');
      expect(useChatStore.getState().generationProgress).toBeNull();
    });

    it('completeStreaming clears progress (no leak)', () => {
      useChatStore.getState().startStreaming('session-1', 'msg-1');
      useChatStore.getState().setGenerationProgress({ tokens: 500, elapsedSeconds: 12 });
      useChatStore.getState().completeStreaming();
      expect(useChatStore.getState().generationProgress).toBeNull();
    });

    it('abortStreaming clears progress', () => {
      useChatStore.getState().startStreaming('session-1', 'msg-1');
      useChatStore.getState().setGenerationProgress({ tokens: 500, elapsedSeconds: 12 });
      useChatStore.getState().abortStreaming();
      expect(useChatStore.getState().generationProgress).toBeNull();
    });
  });

  // A declared usage-API Retry-After window never lifts early — it expires by clock or extends.
  // Rapid account switching leaves several usage fetches racing, and a late response carrying no
  // throttle info must not erase a still-active window (that degraded the honest throttle notice
  // to an indefinite "checking…" — the regression behind this suite).
  describe('setUsageThrottledUntil (monotonic while a window is active)', () => {
    beforeEach(() => {
      useChatStore.setState({ usageThrottledUntil: null, usageThrottleNotedAt: null, subscriptionRateLimit: null });
    });

    it('stores a declared window and lets a LATER window extend it', () => {
      const until = Date.now() + 300_000;
      useChatStore.getState().setUsageThrottledUntil(until);
      expect(useChatStore.getState().usageThrottledUntil).toBe(until);

      useChatStore.getState().setUsageThrottledUntil(until + 60_000);
      expect(useChatStore.getState().usageThrottledUntil).toBe(until + 60_000);
    });

    it('ignores a racing null/earlier write while the window is still active', () => {
      const until = Date.now() + 300_000;
      useChatStore.getState().setUsageThrottledUntil(until);

      useChatStore.getState().setUsageThrottledUntil(null); // late "no throttle info" response
      expect(useChatStore.getState().usageThrottledUntil).toBe(until);

      useChatStore.getState().setUsageThrottledUntil(until - 120_000); // stale shorter window
      expect(useChatStore.getState().usageThrottledUntil).toBe(until);
    });

    it('clears normally once the window has passed', () => {
      const past = Date.now() - 1_000;
      useChatStore.setState({ usageThrottledUntil: past });
      useChatStore.getState().setUsageThrottledUntil(null);
      expect(useChatStore.getState().usageThrottledUntil).toBeNull();
    });

    // "Fresh" = read after the window was learned. A value read before it (the server's held-over
    // value, which REST fills write right after the window) keeps it — chatStore.usageFreshness.
    it('fresh usage data clears the window (probing evidently works again)', () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      useChatStore.getState().setUsageThrottledUntil(now + 300_000);
      clock.mockReturnValue(now + 1_000);
      useChatStore.getState().setSubscriptionRateLimit({
        fiveHour: { utilization: 0.1, reset: 'r', status: 'normal' },
        checkedAgoMs: 0,
      });
      clock.mockRestore();
      expect(useChatStore.getState().usageThrottledUntil).toBeNull();
    });
  });

  describe('codexRateLimit (Story 44.5 — live-only codex usage slice)', () => {
    beforeEach(() => {
      useChatStore.setState({ codexRateLimit: null, codexRateLimitGeneration: 0 });
    });

    const SNAPSHOT = { primary: { usedPercent: 12, windowMinutes: 300, resetsAt: 1785284347 }, planType: 'plus' };

    it('setCodexRateLimit without a generation (WS turn push) always writes', () => {
      useChatStore.getState().setCodexRateLimit(SNAPSHOT);
      expect(useChatStore.getState().codexRateLimit).toEqual(SNAPSHOT);

      // A later push overwrites — last live observation wins.
      const next = { primary: { usedPercent: 13, windowMinutes: 300 } };
      useChatStore.getState().setCodexRateLimit(next);
      expect(useChatStore.getState().codexRateLimit).toEqual(next);
    });

    it('clearCodexRateLimit nulls the value and bumps the generation', () => {
      useChatStore.getState().setCodexRateLimit(SNAPSHOT);
      const before = useChatStore.getState().codexRateLimitGeneration;

      useChatStore.getState().clearCodexRateLimit();

      expect(useChatStore.getState().codexRateLimit).toBeNull();
      expect(useChatStore.getState().codexRateLimitGeneration).toBe(before + 1);
    });

    it('a REST fill carrying a pre-clear generation is dropped (stale-refill guard)', () => {
      const generation = useChatStore.getState().codexRateLimitGeneration;
      useChatStore.getState().clearCodexRateLimit(); // status transition raced the fetch

      useChatStore.getState().setCodexRateLimit(SNAPSHOT, generation);

      expect(useChatStore.getState().codexRateLimit).toBeNull();
    });

    it('a REST fill with the current generation writes normally', () => {
      const generation = useChatStore.getState().codexRateLimitGeneration;
      useChatStore.getState().setCodexRateLimit(SNAPSHOT, generation);
      expect(useChatStore.getState().codexRateLimit).toEqual(SNAPSHOT);
    });
  });

  // Story 57.4: the edit form's state lives in the store so a virtualized bubble can
  // unmount and come back with it, and a summary can open a form on an unmounted bubble.
  describe('edit draft state (Story 57.4)', () => {
    beforeEach(() => {
      useChatStore.getState().setEditingMessageUuid(null);
    });

    it('opening an edit starts a fresh draft that takes focus once', () => {
      useChatStore.getState().setEditingDraft('stale');
      useChatStore.getState().setEditingMessageUuid('m-1');
      const s = useChatStore.getState();
      expect(s.editingMessageUuid).toBe('m-1');
      expect(s.editingDraft).toBeNull();
      expect(s.editingIsSummary).toBe(false);
      expect(s.editingNeedsFocus).toBe(true);
      s.consumeEditingFocus();
      expect(useChatStore.getState().editingNeedsFocus).toBe(false);
    });

    it('keeps the draft while the edit is open and drops it on close', () => {
      useChatStore.getState().setEditingMessageUuid('m-1');
      useChatStore.getState().setEditingDraft('half-typed');
      expect(useChatStore.getState().editingDraft).toBe('half-typed');
      useChatStore.getState().setEditingMessageUuid(null);
      expect(useChatStore.getState().editingDraft).toBeNull();
      expect(useChatStore.getState().editingNeedsFocus).toBe(false);
    });

    it('a summary opens the target\'s edit seeded with the summary', () => {
      useChatStore.getState().openSummaryEdit('m-2', 'condensed text');
      const s = useChatStore.getState();
      expect(s.editingMessageUuid).toBe('m-2');
      expect(s.editingDraft).toBe('condensed text');
      expect(s.editingIsSummary).toBe(true);
      expect(s.editingNeedsFocus).toBe(true);
    });
  });
});

describe('appendEngineNotice', () => {
  const retry = (attempt: number, error: string) => ({ kind: 'api_retry' as const, attempt, maxRetries: 10, errors: [error] });

  it('updates a retry line in place while the retries run back to back', () => {
    const segs = appendEngineNotice(appendEngineNotice([], retry(1, 'overloaded (529)')), retry(2, 'unknown'));
    expect(segs).toEqual([{ type: 'notice', notice: { kind: 'api_retry', attempt: 2, maxRetries: 10, errors: ['overloaded (529)', 'unknown'] } }]);
  });

  it('starts a new line once something else came between', () => {
    const segs = appendEngineNotice([{ type: 'notice', notice: retry(1, 'a') }, { type: 'text', content: 'hi' }], retry(1, 'b'));
    expect(segs).toHaveLength(3);
  });
});
