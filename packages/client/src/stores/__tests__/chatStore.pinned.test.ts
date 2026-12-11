/**
 * BS-47 — pinned run settings: a project that pins them (the representative's
 * residence) sends its own permission, model and effort on every send, never the
 * conversation's picks or restored values; each engine in its own vocabulary.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ProjectSettings } from '@hammoc/shared';

const mockEmit = vi.fn();
vi.mock('../../services/socket', () => ({
  getSocket: () => ({ emit: mockEmit }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));
vi.mock('../../services/api/sessions', () => ({ sessionsApi: { getMessages: vi.fn() } }));

import { useChatStore, pinnedRunSettings } from '../chatStore';
import { usePreferencesStore } from '../preferencesStore';

const residence: ProjectSettings = {
  modelOverride: 'haiku',
  effortOverride: 'low',
  permissionModeOverride: 'bypassPermissions',
  codexModelOverride: 'gpt-6-luna',
  codexEffortOverride: 'medium',
  codexApprovalPolicyOverride: 'never',
  codexSandboxPolicyOverride: 'danger-full-access',
};

describe('pinnedRunSettings', () => {
  it('Claude: the project values, Auto when no permission is stored, then the global defaults', () => {
    expect(pinnedRunSettings('claude', residence, {})).toEqual({ permissionMode: 'bypassPermissions', model: 'haiku', effort: 'low' });
    expect(pinnedRunSettings('claude', {}, { defaultModel: 'sonnet', defaultEffort: 'high' })).toEqual({
      permissionMode: 'auto', model: 'sonnet', effort: 'high',
    });
    expect(pinnedRunSettings('claude', null, {})).toEqual({ permissionMode: 'auto' });
  });

  it('Codex: approval × sandbox, never the Claude permission mode', () => {
    expect(pinnedRunSettings('codex', residence, {})).toEqual({
      model: 'gpt-6-luna', codexEffort: 'medium', codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access',
    });
    expect(pinnedRunSettings('codex', {}, { codexDefaultModel: 'gpt-6' })).toEqual({
      model: 'gpt-6', codexApprovalPolicy: 'auto', codexSandboxPolicy: 'workspace-write',
    });
  });
});

describe('a pinned send', () => {
  beforeEach(() => {
    mockEmit.mockClear();
    usePreferencesStore.setState({ preferences: {} });
    useChatStore.getState().resetCodexSessionState();
    useChatStore.setState({
      runSettingsPinned: true,
      projectSettings: residence,
      // The conversation's own picks and restored values — none of them may ride the send.
      permissionMode: 'plan',
      selectedModel: 'opus',
      modelTouched: true,
      selectedEffort: 'max',
      effortTouched: true,
      contextUsage: null,
    });
  });
  afterEach(() => {
    useChatStore.setState({ runSettingsPinned: false, projectSettings: null, isStreaming: false });
  });

  it('Claude: carries the project settings with no explicit-pick markers', () => {
    useChatStore.getState().sendMessage('hi', { workingDirectory: '/res', sessionId: 's1', resume: true });
    const payload = mockEmit.mock.calls.find(([e]) => e === 'chat:send')![1];
    expect(payload).toMatchObject({ permissionMode: 'bypassPermissions', model: 'haiku', effort: 'low' });
    expect(payload).not.toHaveProperty('modelExplicit');
    expect(payload).not.toHaveProperty('effortExplicit');
  });

  it("Codex: carries the project's Codex values over the conversation's controls", () => {
    useChatStore.setState({
      currentSessionProvider: 'codex',
      selectedCodexModel: 'gpt-x',
      codexApprovalPolicy: 'untrusted',
      codexSandboxPolicy: 'read-only',
    });
    useChatStore.getState().sendMessage('hi', { workingDirectory: '/res', sessionId: 's1', resume: true });
    const payload = mockEmit.mock.calls.find(([e]) => e === 'chat:send')![1];
    expect(payload).toMatchObject({
      model: 'gpt-6-luna', codexEffort: 'medium', codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access',
    });
    expect(payload).not.toHaveProperty('permissionMode');
    expect(payload).not.toHaveProperty('modelDefault');
    expect(payload).not.toHaveProperty('effortDefault');
  });

  // RU-08 v2 verify48 신규-A: a pinned axis the project leaves at Default says so — the server
  // runs a Codex turn that says nothing on the conversation's recorded pick.
  it('Codex: an axis the project leaves at Default rides as a Default marker', () => {
    useChatStore.setState({
      currentSessionProvider: 'codex',
      projectSettings: { ...residence, codexModelOverride: '', codexEffortOverride: '' },
    });
    useChatStore.getState().sendMessage('hi', { workingDirectory: '/res', sessionId: 's1', resume: true });
    const payload = mockEmit.mock.calls.find(([e]) => e === 'chat:send')![1];
    expect(payload).toMatchObject({ modelDefault: true, effortDefault: true });
    expect(payload).not.toHaveProperty('model');
    expect(payload).not.toHaveProperty('codexEffort');
  });

  it('an unpinned send is unchanged — the conversation picks ride as before', () => {
    useChatStore.setState({ runSettingsPinned: false });
    useChatStore.getState().sendMessage('hi', { workingDirectory: '/p', sessionId: 's1', resume: true });
    const payload = mockEmit.mock.calls.find(([e]) => e === 'chat:send')![1];
    expect(payload).toMatchObject({ permissionMode: 'plan', model: 'opus', modelExplicit: true, effort: 'max', effortExplicit: true });
  });
});

/**
 * Story 63.5: the same table as the server's projectService.settings.test.ts — a Hami
 * conversation started from the side tab (server resolvers) runs on what Hami's own
 * screen sends here. Inputs are the residence after its permission keys were filled.
 */
describe('Story 63.5: what Hami’s screen sends equals the server-started conversation', () => {
  const table: Array<[string, 'claude' | 'codex', ProjectSettings, Record<string, string>, Record<string, unknown>]> = [
    ['Claude Auto, model and effort picked', 'claude',
      { permissionModeOverride: 'auto', codexApprovalPolicyOverride: 'auto', codexSandboxPolicyOverride: 'workspace-write', modelOverride: 'opus', effortOverride: 'high' },
      { defaultModel: 'sonnet' },
      { permissionMode: 'auto', model: 'opus', effort: 'high' }],
    ['Claude Bypass, "engine default" model with a global default model', 'claude',
      { permissionModeOverride: 'bypassPermissions', codexApprovalPolicyOverride: 'never', codexSandboxPolicyOverride: 'danger-full-access', modelOverride: '' },
      { defaultModel: 'sonnet', defaultEffort: 'low' },
      { permissionMode: 'bypassPermissions', model: 'sonnet', effort: 'low' }],
    ['Claude Auto, "engine default" model and no global default model', 'claude',
      { permissionModeOverride: 'auto', codexApprovalPolicyOverride: 'auto', codexSandboxPolicyOverride: 'workspace-write', modelOverride: '' },
      {},
      { permissionMode: 'auto' }],
    ['Codex Auto, model and effort picked', 'codex',
      { permissionModeOverride: 'auto', codexApprovalPolicyOverride: 'auto', codexSandboxPolicyOverride: 'workspace-write', codexModelOverride: 'gpt-5.5', codexEffortOverride: 'high' },
      { codexDefaultModel: 'gpt-5' },
      { model: 'gpt-5.5', codexEffort: 'high', codexApprovalPolicy: 'auto', codexSandboxPolicy: 'workspace-write' }],
    ['Codex Bypass, model left empty → global default, no effort', 'codex',
      { permissionModeOverride: 'bypassPermissions', codexApprovalPolicyOverride: 'never', codexSandboxPolicyOverride: 'danger-full-access', codexModelOverride: '' },
      { codexDefaultModel: 'gpt-5', codexDefaultServiceTier: 'fast' },
      { model: 'gpt-5', codexServiceTier: 'fast', codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access' }],
  ];

  it.each(table)('%s', (_name, provider, settings, prefs, expected) => {
    expect(pinnedRunSettings(provider, settings, prefs)).toEqual(expected);
  });
});
