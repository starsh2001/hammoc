/**
 * Story 61.4 (AC 5): the project-management server functions the REST controller and the MCP
 * project-admin tools share — settings save → re-match → broadcast, the post-install broadcast,
 * delete with its runner records, and the instructions preview.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  updateProjectSettings: vi.fn(),
  getProjectSettingsWithEffective: vi.fn(),
  deleteProject: vi.fn(),
  resolveProjectPath: vi.fn(),
  checkBmadProject: vi.fn(),
  getEffectiveEngineMode: vi.fn(),
  liveRunCount: vi.fn(),
  deleteProjectRecords: vi.fn(),
  refreshToolVisibility: vi.fn(),
  broadcast: vi.fn(),
  readPreferences: vi.fn(),
  resolveProjectSettingsExternalChange: vi.fn(),
  refreshCapabilities: vi.fn(),
  createProject: vi.fn(),
  broadcastListChange: vi.fn(),
  stopConversations: vi.fn(),
  closeTerminals: vi.fn(),
  listSessions: vi.fn(),
  forgetProjectSessions: vi.fn(),
  forgetHome: vi.fn(),
  cancelSchedules: vi.fn(),
  forgetNews: vi.fn(),
  forgetUnread: vi.fn(),
  canonicalSlug: vi.fn(),
  forgetCards: vi.fn(),
}));

vi.mock('../projectService.js', () => ({
  PROJECT_SELF_PROTECTED: 'PROJECT_SELF_PROTECTED',
  projectService: {
    updateProjectSettings: m.updateProjectSettings,
    getProjectSettingsWithEffective: m.getProjectSettingsWithEffective,
    deleteProject: m.deleteProject,
    createProject: m.createProject,
    resolveProjectPath: m.resolveProjectPath,
    checkBmadProject: m.checkBmadProject,
    getEffectiveEngineMode: m.getEffectiveEngineMode,
    resolveProjectSettingsExternalChange: m.resolveProjectSettingsExternalChange,
    forgetDeletedSessionsUnread: m.forgetUnread,
    canonicalProjectSlug: m.canonicalSlug,
  },
}));
vi.mock('../representativeNewsService.js', () => ({ representativeNewsService: { forgetProject: m.forgetNews } }));
vi.mock('../representativeService.js', () => ({ representativeService: { refreshCapabilities: m.refreshCapabilities } }));
vi.mock('../scriptRunnerHubService.js', () => ({
  scriptRunnerHub: { liveRunCount: m.liveRunCount, deleteProjectRecords: m.deleteProjectRecords },
}));
vi.mock('../sessionService.js', () => ({
  sessionService: { listProjectSessions: m.listSessions, forgetDeletedProjectSessions: m.forgetProjectSessions },
}));
vi.mock('../sessionTidyService.js', () => ({ forgetSessionHomeRecords: m.forgetHome }));
vi.mock('../humanConfirmationService.js', () => ({ humanConfirmationLedger: { forgetDeleted: m.forgetCards } }));
vi.mock('../promptScheduleService.js', () => ({ promptScheduleService: { cancelForDeletedTarget: m.cancelSchedules } }));
vi.mock('../hammocMcpService.js', () => ({ hammocMcpService: { refreshToolVisibility: m.refreshToolVisibility } }));
vi.mock('../../handlers/websocket.js', () => ({ broadcastProjectSettingsChange: m.broadcast, broadcastProjectListChange: m.broadcastListChange, stopProjectConversations: m.stopConversations }));
vi.mock('../ptyService.js', () => ({ ptyService: { closeProjectSessions: m.closeTerminals } }));
vi.mock('../preferencesService.js', () => ({ preferencesService: { readPreferences: m.readPreferences } }));
vi.mock('../workspaceContext.js', () => ({
  SECTION_COMMON: 'common',
  SECTION_SDK: 'sdk',
  SECTION_CLI: 'cli',
  SECTION_BMAD: 'bmad',
  TEMPLATE_VARIABLES: [{ name: 'homeDir', description: 'home' }],
  buildSystemPrompt: vi.fn((engine: string, bmad: boolean, custom?: string) => `CLAUDE(${engine},${bmad},${custom ?? ''})`),
  buildCodexInstructions: vi.fn((bmad: boolean, custom?: string) => `CODEX(${bmad},${custom ?? ''})`),
  resolveTemplateVariables: vi.fn(async (tpl: string, cwd: string) => `R[${cwd}]${tpl}`),
}));

import {
  applyProjectSettingsPatch,
  broadcastProjectSettings,
  buildInstructionsPreview,
  createProjectAndAnnounce,
  deleteProjectWithRecords,
  resolveProjectSettingsExternalChange,
} from '../projectAdminService.js';
import { relocationGate } from '../projectRelocationGate.js';

const REMOVED = { sessionDataDir: '/c/p', deleteFilesRequested: true, projectPath: '/abs/p', projectFilesDeleted: true, methodologyArchiveRemoved: true };

beforeEach(() => {
  vi.clearAllMocks();
  m.refreshCapabilities.mockResolvedValue(undefined);
  m.listSessions.mockResolvedValue([]);
  m.forgetProjectSessions.mockResolvedValue(undefined);
  m.forgetHome.mockResolvedValue(undefined);
  m.stopConversations.mockResolvedValue({ stoppedTurns: 0, closedEngines: 0 });
  m.closeTerminals.mockResolvedValue(0);
  m.forgetUnread.mockResolvedValue(undefined);
  m.cancelSchedules.mockResolvedValue(0);
});

describe('applyProjectSettingsPatch', () => {
  it('saves, then broadcasts with the origin excluded; tool bundles re-match open MCP sessions', async () => {
    m.updateProjectSettings.mockResolvedValue({ effectiveModel: 'opus' });
    expect(await applyProjectSettingsPatch('p', { modelOverride: 'opus' }, { originSocketId: 'sock' })).toEqual({ effectiveModel: 'opus' });
    expect(m.updateProjectSettings).toHaveBeenCalledWith('p', { modelOverride: 'opus' });
    expect(m.refreshToolVisibility).not.toHaveBeenCalled();
    expect(m.broadcast).toHaveBeenCalledWith('p', { effectiveModel: 'opus' }, 'sock');

    await applyProjectSettingsPatch('p', { hammocToolsOverride: null });
    expect(m.refreshToolVisibility).toHaveBeenCalledTimes(1);
    expect(m.broadcast).toHaveBeenLastCalledWith('p', { effectiveModel: 'opus' }, undefined);
    expect(m.updateProjectSettings.mock.invocationCallOrder[1]).toBeLessThan(m.refreshToolVisibility.mock.invocationCallOrder[0]);
  });

  it('a save failure throws and broadcasts nothing', async () => {
    m.updateProjectSettings.mockRejectedValue(Object.assign(new Error('x'), { code: 'PROJECT_NOT_FOUND' }));
    await expect(applyProjectSettingsPatch('p', { pinned: true })).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' });
    expect(m.broadcast).not.toHaveBeenCalled();
  });
});

describe('Story 61.11 — the capability guide follows the tool-bundle value', () => {
  it('a saved tool-bundle value asks the residence service to rewrite (it decides whether this is the residence); other fields do not', async () => {
    m.updateProjectSettings.mockResolvedValue({ effectiveModel: 'opus' });
    await applyProjectSettingsPatch('p', { modelOverride: 'opus' });
    expect(m.refreshCapabilities).not.toHaveBeenCalled();
    await applyProjectSettingsPatch('p', { hammocToolsOverride: { preset: 'standard' } });
    expect(m.refreshCapabilities).toHaveBeenCalledWith('p');
  });

  it('a failed rewrite does not change the save result', async () => {
    m.updateProjectSettings.mockResolvedValue({ effectiveModel: 'opus' });
    m.refreshCapabilities.mockRejectedValue(new Error('disk full'));
    await expect(applyProjectSettingsPatch('p', { hammocToolsOverride: null })).resolves.toEqual({ effectiveModel: 'opus' });
    expect(m.broadcast).toHaveBeenCalled();
    await new Promise((r) => setImmediate(r));
  });

  it('an accepted / discarded outside change rewrites only when the tool-bundle field was answered', async () => {
    m.resolveProjectSettingsExternalChange.mockResolvedValue({ effectiveModel: 'opus' });
    await resolveProjectSettingsExternalChange('p', 'accept', ['permissionModeOverride'], {});
    expect(m.refreshCapabilities).not.toHaveBeenCalled();
    expect(m.refreshToolVisibility).not.toHaveBeenCalled();
    await resolveProjectSettingsExternalChange('p', 'discard', ['hammocToolsOverride'], {});
    expect(m.refreshToolVisibility).toHaveBeenCalledTimes(1);
    expect(m.refreshCapabilities).toHaveBeenCalledWith('p');
  });
});

describe('broadcastProjectSettings', () => {
  it('broadcasts the settings view; a read failure is swallowed', async () => {
    m.getProjectSettingsWithEffective.mockResolvedValueOnce({ effectiveMethodology: 'bmad' });
    await broadcastProjectSettings('p', 'sock');
    expect(m.broadcast).toHaveBeenCalledWith('p', { effectiveMethodology: 'bmad' }, 'sock');
    m.getProjectSettingsWithEffective.mockRejectedValueOnce(new Error('gone'));
    await expect(broadcastProjectSettings('p')).resolves.toBeUndefined();
    expect(m.broadcast).toHaveBeenCalledTimes(1);
  });
});

describe('deleteProjectWithRecords', () => {
  it('refuses while a script run is live — nothing deleted', async () => {
    m.liveRunCount.mockReturnValue(1);
    expect(await deleteProjectWithRecords('p', true)).toEqual({ ok: false, reason: 'runner-active' });
    expect(m.deleteProject).not.toHaveBeenCalled();
  });

  it('deletes, then the runner records, and returns what was removed', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValue(REMOVED);
    m.deleteProjectRecords.mockReturnValue(true);
    expect(await deleteProjectWithRecords('p', true)).toEqual({ ok: true, removed: REMOVED, runnerRecords: 'deleted', stoppedTurns: 0, closedTerminals: 0, cancelledSchedules: 0 });
    expect(m.deleteProject).toHaveBeenCalledWith('p', true, { beforeRemove: expect.any(Function) });
    expect(m.deleteProject.mock.invocationCallOrder[0]).toBeLessThan(m.deleteProjectRecords.mock.invocationCallOrder[0]);
    // RU-05.2 v2 #18: Hami news is told once the delete happened; the folder went, so no marks to clear.
    expect(m.forgetNews).toHaveBeenCalledWith('p');
    expect(m.deleteProject.mock.invocationCallOrder[0]).toBeLessThan(m.forgetNews.mock.invocationCallOrder[0]);
    expect(m.forgetUnread).not.toHaveBeenCalled();
  });

  it('RU-05.2 v2 #18: a kept folder loses the deleted conversations\' unread marks; the news is told before any cleanup that may fail', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.listSessions.mockResolvedValue([{ sessionId: 's1' }, { sessionId: 's2' }]);
    m.deleteProject.mockImplementation(async (_s: string, _f: boolean, o: { beforeRemove: () => Promise<void> }) => {
      await o.beforeRemove();
      return { ...REMOVED, deleteFilesRequested: false, projectFilesDeleted: false };
    });
    m.deleteProjectRecords.mockReturnValue(true);
    m.cancelSchedules.mockRejectedValueOnce(new Error('EBUSY'));
    await expect(deleteProjectWithRecords('p', false)).rejects.toThrow('EBUSY');
    expect(m.forgetNews).toHaveBeenCalledWith('p');
    expect(m.forgetUnread).toHaveBeenCalledWith('p', '/abs/p', ['s1', 's2']);
  });

  it('not found → no records touched', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValue(null);
    expect(await deleteProjectWithRecords('p', false)).toEqual({ ok: false, reason: 'not-found' });
    expect(m.deleteProjectRecords).not.toHaveBeenCalled();
    expect(m.forgetNews).not.toHaveBeenCalled();
  });

  it('a runner-record failure never undoes the delete', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValue(REMOVED);
    m.deleteProjectRecords.mockImplementationOnce(() => {
      throw new Error('EBUSY');
    });
    expect(await deleteProjectWithRecords('p', true)).toMatchObject({ ok: true, runnerRecords: 'failed' });
    m.deleteProjectRecords.mockReturnValueOnce(false);
    expect(await deleteProjectWithRecords('p', true)).toMatchObject({ ok: true, runnerRecords: 'kept' });
  });
});

describe('buildInstructionsPreview', () => {
  beforeEach(() => {
    m.readPreferences.mockResolvedValue({ customSystemPrompt: 'mine', codexCustomInstructions: 'cx', displayName: 'Kim' });
    m.checkBmadProject.mockResolvedValue(true);
    m.getEffectiveEngineMode.mockResolvedValue('cli');
  });

  it('no such project → null', async () => {
    m.resolveProjectPath.mockResolvedValue(null);
    expect(await buildInstructionsPreview('p', 'claude')).toBeNull();
  });

  it('Claude: sections by engine mode + BMad, assembled and resolved', async () => {
    m.resolveProjectPath.mockResolvedValue('/abs/p');
    expect(await buildInstructionsPreview('p', 'claude')).toEqual({
      sections: { common: 'common', engineSpecific: 'cli', bmad: 'bmad' },
      engineType: 'cli',
      isBmadProject: true,
      assembled: 'CLAUDE(cli,true,mine)',
      resolved: 'R[/abs/p]CLAUDE(cli,true,mine)',
      variables: [{ name: 'homeDir', description: 'home' }],
    });
  });

  it('Codex: no engine-mode lookup', async () => {
    m.resolveProjectPath.mockResolvedValue('/abs/p');
    expect(await buildInstructionsPreview('p', 'codex')).toEqual({
      isBmadProject: true,
      assembled: 'CODEX(true,cx)',
      resolved: 'R[/abs/p]CODEX(true,cx)',
      variables: [{ name: 'homeDir', description: 'home' }],
    });
    expect(m.getEffectiveEngineMode).not.toHaveBeenCalled();
  });
});

describe('RU-09.1.1 v2', () => {
  it('#17 tells other screens before waiting for the tool re-match', async () => {
    m.updateProjectSettings.mockResolvedValue({ effectiveModel: 'opus' });
    let finishRefresh!: () => void;
    m.refreshToolVisibility.mockReturnValue(new Promise<void>((r) => { finishRefresh = r; }));
    const saving = applyProjectSettingsPatch('p', { hammocToolsOverride: { preset: 'all' } });
    await new Promise((r) => setTimeout(r, 0));
    expect(m.broadcast).toHaveBeenCalledWith('p', { effectiveModel: 'opus' }, undefined);
    finishRefresh();
    await saving;
  });

  it('#17 the same for an accepted tool-bundle change', async () => {
    m.resolveProjectSettingsExternalChange.mockResolvedValue({ effectiveModel: 'x' });
    let finishRefresh!: () => void;
    m.refreshToolVisibility.mockReturnValue(new Promise<void>((r) => { finishRefresh = r; }));
    const answering = resolveProjectSettingsExternalChange('p', 'accept', ['hammocToolsOverride'], {});
    await new Promise((r) => setTimeout(r, 0));
    expect(m.broadcast).toHaveBeenCalledTimes(1);
    finishRefresh();
    await answering;
  });

  it('#6 a full delete of a folder holding Hammoc data comes back refused', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockRejectedValue(Object.assign(new Error('held'), { code: 'PROJECT_SELF_PROTECTED', protectedPath: '/home/me/.claude' }));
    expect(await deleteProjectWithRecords('p', true)).toEqual({ ok: false, reason: 'self-protected', protectedPath: '/home/me/.claude' });
    expect(m.deleteProjectRecords).not.toHaveBeenCalled();
  });
});

describe('RU-09.1.1 v2 #29 — a project created / deleted is told to every screen', () => {
  const created = (isExisting: boolean) => ({ project: { projectSlug: 'new-p', originalPath: '/abs/new-p' }, isExisting });

  it('a new registration is announced once, after the create', async () => {
    m.createProject.mockResolvedValue(created(false));
    expect(await createProjectAndAnnounce({ path: '/abs/new-p' })).toEqual(created(false));
    expect(m.createProject).toHaveBeenCalledWith({ path: '/abs/new-p' });
    expect(m.broadcastListChange).toHaveBeenCalledTimes(1);
    expect(m.broadcastListChange).toHaveBeenCalledWith('new-p', 'created');
    expect(m.createProject.mock.invocationCallOrder[0]).toBeLessThan(m.broadcastListChange.mock.invocationCallOrder[0]);
  });

  it('an existing path answered again, or a failed create, announces nothing', async () => {
    m.createProject.mockResolvedValueOnce(created(true));
    await createProjectAndAnnounce({ path: '/abs/new-p' });
    m.createProject.mockRejectedValueOnce(Object.assign(new Error('bad'), { code: 'INVALID_PATH' }));
    await expect(createProjectAndAnnounce({ path: '/nope' })).rejects.toThrow('bad');
    expect(m.broadcastListChange).not.toHaveBeenCalled();
  });

  it('a delete is announced once, after the project and its runner records are gone', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValue(REMOVED);
    m.deleteProjectRecords.mockReturnValue(true);
    await deleteProjectWithRecords('p', false);
    expect(m.broadcastListChange).toHaveBeenCalledTimes(1);
    expect(m.broadcastListChange).toHaveBeenCalledWith('p', 'deleted');
    expect(m.deleteProjectRecords.mock.invocationCallOrder[0]).toBeLessThan(m.broadcastListChange.mock.invocationCallOrder[0]);
  });

  it('a refused delete (live run, not found, self-protected) announces nothing', async () => {
    m.liveRunCount.mockReturnValueOnce(1);
    await deleteProjectWithRecords('p', false);
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValueOnce(null);
    await deleteProjectWithRecords('p', false);
    m.deleteProject.mockRejectedValueOnce(Object.assign(new Error('held'), { code: 'PROJECT_SELF_PROTECTED', protectedPath: '/x' }));
    await deleteProjectWithRecords('p', true);
    expect(m.broadcastListChange).not.toHaveBeenCalled();
  });
});

describe("RU-09.1.1 v2 #27·#30 — a delete stops the project's conversations and closes its engines and terminals before its records go", () => {
  /** deleteProject as projectService runs it: the hook, then the removal. */
  const deleteRunningHook = (order: string[]) => async (_slug: string, _files: boolean, opts?: { beforeRemove?: () => Promise<void> }) => {
    await opts?.beforeRemove?.();
    order.push('records removed');
    return REMOVED;
  };

  it("stops this project's turns and closes its engines and terminals, and waits for both before the records are removed", async () => {
    const order: string[] = [];
    m.liveRunCount.mockReturnValue(0);
    m.deleteProjectRecords.mockReturnValue(true);
    m.stopConversations.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10));
      order.push('conversations stopped');
      return { stoppedTurns: 2, closedEngines: 3 };
    });
    m.closeTerminals.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push('terminals closed');
      return 1;
    });
    m.deleteProject.mockImplementation(deleteRunningHook(order));
    // Owner answer ⓐ: a turn still answering and an open terminal are stopped, not refused.
    expect(await deleteProjectWithRecords('p', true)).toMatchObject({ ok: true, stoppedTurns: 2, closedTerminals: 1 });
    expect(m.stopConversations).toHaveBeenCalledTimes(1);
    expect(m.stopConversations).toHaveBeenCalledWith('p');
    expect(m.closeTerminals).toHaveBeenCalledWith('p');
    expect(order).toEqual(['conversations stopped', 'terminals closed', 'records removed']);
  });

  it('a project with nothing running reports nothing stopped', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProjectRecords.mockReturnValue(true);
    m.deleteProject.mockImplementation(deleteRunningHook([]));
    expect(await deleteProjectWithRecords('p', false)).toMatchObject({ ok: true, stoppedTurns: 0, closedTerminals: 0 });
  });

  it('a refused delete (live run, not found, self-protected) stops and closes nothing', async () => {
    m.liveRunCount.mockReturnValueOnce(1);
    await deleteProjectWithRecords('p', false);
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValueOnce(null);
    await deleteProjectWithRecords('p', false);
    m.deleteProject.mockRejectedValueOnce(Object.assign(new Error('held'), { code: 'PROJECT_SELF_PROTECTED', protectedPath: '/x' }));
    await deleteProjectWithRecords('p', true);
    expect(m.stopConversations).not.toHaveBeenCalled();
    expect(m.closeTerminals).not.toHaveBeenCalled();
  });
});

describe('RU-09.1.1 v2 #31 — a delete removes what its sessions left outside the record folder', () => {
  const SESSIONS = [{ sessionId: 'c1', codex: false }, { sessionId: 'x1', codex: true, codexRolloutPath: '/r/x1.jsonl' }];

  it('lists the sessions after the engines closed and before the folder goes, forgets them after', async () => {
    const order: string[] = [];
    m.liveRunCount.mockReturnValue(0);
    m.deleteProjectRecords.mockReturnValue(true);
    m.stopConversations.mockImplementation(async () => { order.push('engines closed'); return { stoppedTurns: 0, closedEngines: 0 }; });
    m.listSessions.mockImplementation(async () => { order.push('listed'); return SESSIONS; });
    m.forgetHome.mockImplementation(async () => { order.push('home records'); });
    m.forgetProjectSessions.mockImplementation(async () => { order.push('rollouts'); });
    m.deleteProject.mockImplementation(async (_s: string, _f: boolean, opts?: { beforeRemove?: () => Promise<void> }) => {
      await opts?.beforeRemove?.();
      order.push('records removed');
      return REMOVED;
    });
    expect(await deleteProjectWithRecords('p', false)).toMatchObject({ ok: true });
    expect(order).toEqual(['engines closed', 'listed', 'records removed', 'home records', 'rollouts']);
    expect(m.listSessions).toHaveBeenCalledWith('p');
    expect(m.forgetHome).toHaveBeenCalledWith(['c1', 'x1']);
    expect(m.forgetProjectSessions).toHaveBeenCalledWith('p', SESSIONS, { keepCodexThreads: undefined });
  });

  it('a refused delete (live run, not found, self-protected) forgets nothing', async () => {
    m.liveRunCount.mockReturnValueOnce(1);
    await deleteProjectWithRecords('p', false);
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValueOnce(null);
    await deleteProjectWithRecords('p', false);
    m.deleteProject.mockRejectedValueOnce(Object.assign(new Error('held'), { code: 'PROJECT_SELF_PROTECTED', protectedPath: '/x' }));
    await deleteProjectWithRecords('p', true);
    expect(m.forgetHome).not.toHaveBeenCalled();
    expect(m.forgetProjectSessions).not.toHaveBeenCalled();
  });

  it('a failure there never undoes the delete', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProjectRecords.mockReturnValue(true);
    m.deleteProject.mockResolvedValue(REMOVED);
    m.forgetHome.mockRejectedValueOnce(new Error('EBUSY'));
    expect(await deleteProjectWithRecords('p', false)).toEqual({ ok: true, removed: REMOVED, runnerRecords: 'deleted', stoppedTurns: 0, closedTerminals: 0, cancelledSchedules: 0 });
    expect(m.broadcastListChange).toHaveBeenCalledWith('p', 'deleted');
  });
});

describe("RU-13.3 v2 #31 — a deleted project's reservations end with it", () => {
  it("both delete kinds cancel the project's reservations once the delete succeeded", async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValue(REMOVED);
    m.deleteProjectRecords.mockReturnValue(true);
    m.cancelSchedules.mockClear();
    await deleteProjectWithRecords('p', false);
    await deleteProjectWithRecords('p', true);
    expect(m.cancelSchedules.mock.calls).toEqual([[{ projectSlug: 'p' }], [{ projectSlug: 'p' }]]);
    expect(m.deleteProject.mock.invocationCallOrder[0]).toBeLessThan(m.cancelSchedules.mock.invocationCallOrder[0]);
  });

  it('a refused or missing delete leaves the reservations alone', async () => {
    m.cancelSchedules.mockClear();
    m.liveRunCount.mockReturnValue(1);
    await deleteProjectWithRecords('p', true);
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValueOnce(null);
    await deleteProjectWithRecords('p', true);
    m.deleteProject.mockRejectedValueOnce(Object.assign(new Error('held'), { code: 'PROJECT_SELF_PROTECTED', protectedPath: '/h' }));
    await deleteProjectWithRecords('p', true);
    expect(m.cancelSchedules).not.toHaveBeenCalled();
  });
});

describe('RU-09.1.1 v2 #72 — a project split by an unfinished move ends its reservations under both names', () => {
  beforeEach(() => {
    relocationGate.resetForTests();
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValue(REMOVED);
    m.deleteProjectRecords.mockReturnValue(true);
    // A slug with a record folder of its own is a project on the list.
    m.canonicalSlug.mockImplementation(async (slug: string) => (slug === 'listed' ? slug : null));
  });
  afterEach(() => relocationGate.resetForTests());

  it("deleting one end cancels the other end's reservations too — not the inside project's, nor a listed project's", async () => {
    relocationGate.markUnfinished('j1', 'app', 'app-moved', [{ from: 'inner', to: 'inner-moved' }]);
    relocationGate.markUnfinished('j2', 'listed', 'app-moved');
    await deleteProjectWithRecords('app-moved', false);
    expect(m.cancelSchedules.mock.calls).toEqual([[{ projectSlug: 'app-moved' }], [{ projectSlug: 'app' }]]);
  });

  it('deleting a project the move took along inside cancels its other name too (verify84 #72)', async () => {
    relocationGate.markUnfinished('j1', 'app', 'app-moved', [{ from: 'inner', to: 'inner-moved' }, { from: 'listed', to: 'other-moved' }]);
    await deleteProjectWithRecords('inner-moved', false);
    expect(m.cancelSchedules.mock.calls).toEqual([[{ projectSlug: 'inner-moved' }], [{ projectSlug: 'inner' }]]);
    m.cancelSchedules.mockClear();
    // its other name with a record folder of its own is a listed project
    await deleteProjectWithRecords('other-moved', false);
    expect(m.cancelSchedules.mock.calls).toEqual([[{ projectSlug: 'other-moved' }]]);
  });

  it('either end, and only the moves it is an end of', async () => {
    relocationGate.markUnfinished('j1', 'app', 'app-moved');
    relocationGate.markUnfinished('j3', 'x', 'y');
    await deleteProjectWithRecords('app', true);
    expect(m.cancelSchedules.mock.calls).toEqual([[{ projectSlug: 'app' }], [{ projectSlug: 'app-moved' }]]);
  });
});

describe('RU-09.1.1 v2 #77·#78 — the delete reads the unfinished moves afresh and goes by every name of the project', () => {
  beforeEach(() => {
    relocationGate.resetForTests();
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValue(REMOVED);
    m.deleteProjectRecords.mockReturnValue(true);
    m.canonicalSlug.mockResolvedValue(null);
  });
  afterEach(() => relocationGate.resetForTests());

  it('#77 a move the command line left unfinished since the last tick: the set is refreshed first, so the other end\'s reservations end too', async () => {
    // Not in the set until the refresher (the schedule tick's job) reads the journals.
    const refresher = vi.fn(async () => relocationGate.markUnfinished('cli-1', 'src', 'dst'));
    relocationGate.setUnfinishedRefresher(refresher);
    expect(await deleteProjectWithRecords('dst', false)).toMatchObject({ ok: true });
    expect(refresher).toHaveBeenCalledTimes(1);
    expect(m.cancelSchedules.mock.calls).toEqual([[{ projectSlug: 'dst' }], [{ projectSlug: 'src' }]]);
  });

  it('#80 the unfinished moves of the project are closed under every name, before the list screens are told', async () => {
    relocationGate.markUnfinished('j1', 'src', 'dst');
    const order: string[] = [];
    const closer = vi.fn(async () => {
      order.push('close');
    });
    relocationGate.setUnfinishedCloser(closer);
    m.broadcastListChange.mockImplementationOnce(() => order.push('list-change'));
    expect(await deleteProjectWithRecords('dst', false)).toMatchObject({ ok: true });
    expect(closer).toHaveBeenCalledWith(['dst', 'src']);
    expect(order).toEqual(['close', 'list-change']);
  });

  it('#78 the runner records under the other name go too, each told by the hub', async () => {
    relocationGate.markUnfinished('j1', 'src', 'dst');
    expect(await deleteProjectWithRecords('dst', false)).toMatchObject({ ok: true, runnerRecords: 'deleted' });
    expect(m.deleteProjectRecords.mock.calls).toEqual([['dst'], ['src']]);
  });

  it('#78 a live run under the other name refuses the delete — nothing touched', async () => {
    relocationGate.markUnfinished('j1', 'src', 'dst');
    m.liveRunCount.mockImplementation((slug: string) => (slug === 'src' ? 1 : 0));
    expect(await deleteProjectWithRecords('dst', true)).toEqual({ ok: false, reason: 'runner-active' });
    expect(m.deleteProject).not.toHaveBeenCalled();
    expect(m.deleteProjectRecords).not.toHaveBeenCalled();
    expect(m.cancelSchedules).not.toHaveBeenCalled();
  });

  it('#78 one name kept or failed is reported, the other names are still cleared', async () => {
    relocationGate.markUnfinished('j1', 'src', 'dst');
    m.deleteProjectRecords.mockImplementation((slug: string) => slug !== 'dst');
    expect(await deleteProjectWithRecords('dst', false)).toMatchObject({ ok: true, runnerRecords: 'kept' });
    expect(m.deleteProjectRecords.mock.calls).toEqual([['dst'], ['src']]);
    m.deleteProjectRecords.mockReset();
    m.deleteProjectRecords.mockImplementation((slug: string) => {
      if (slug === 'dst') throw new Error('EBUSY');
      return slug === 'src' ? false : true;
    });
    expect(await deleteProjectWithRecords('dst', false)).toMatchObject({ ok: true, runnerRecords: 'failed' });
    expect(m.deleteProjectRecords.mock.calls).toEqual([['dst'], ['src']]);
  });

  it('#78 an other name with a record folder of its own is a listed project — its runners are its own', async () => {
    relocationGate.markUnfinished('j1', 'src', 'dst');
    m.canonicalSlug.mockImplementation(async (slug: string) => (slug === 'src' ? slug : null));
    m.liveRunCount.mockImplementation((slug: string) => (slug === 'src' ? 1 : 0));
    expect(await deleteProjectWithRecords('dst', false)).toMatchObject({ ok: true });
    expect(m.deleteProjectRecords.mock.calls).toEqual([['dst']]);
  });
});

describe("RU-05.1 v2 #15 — a deleted project's confirmation cards end with it", () => {
  beforeEach(() => {
    relocationGate.resetForTests();
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValue(REMOVED);
    m.deleteProjectRecords.mockReturnValue(true);
    m.canonicalSlug.mockResolvedValue(null);
  });
  afterEach(() => relocationGate.resetForTests());

  it('closes by every name of the project, after the delete — even when its session list could not be read', async () => {
    relocationGate.markUnfinished('j1', 'src', 'dst');
    m.listSessions.mockRejectedValue(new Error('EACCES'));
    expect(await deleteProjectWithRecords('dst', false)).toMatchObject({ ok: true });
    expect(m.forgetCards).toHaveBeenCalledWith({ projectSlugs: ['dst', 'src'] });
    expect(m.deleteProject.mock.invocationCallOrder[0]).toBeLessThan(m.forgetCards.mock.invocationCallOrder[0]);
  });

  it('a refused or missing delete closes nothing', async () => {
    m.liveRunCount.mockReturnValueOnce(1);
    await deleteProjectWithRecords('p', true);
    m.deleteProject.mockResolvedValueOnce(null);
    await deleteProjectWithRecords('p', true);
    m.deleteProject.mockRejectedValueOnce(Object.assign(new Error('held'), { code: 'PROJECT_SELF_PROTECTED', protectedPath: '/h' }));
    await deleteProjectWithRecords('p', true);
    expect(m.forgetCards).not.toHaveBeenCalled();
  });
});
