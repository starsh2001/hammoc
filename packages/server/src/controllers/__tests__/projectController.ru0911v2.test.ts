/**
 * RU-09.1.1 v2 #13: Windows "open in Explorer" never puts the folder on cmd's command line
 * (cmd splits `&`, `|`, `^` into commands) — it rides an environment variable expanded
 * inside quotes. #6: a refused full delete answers 409 with nothing removed. #28: a file
 * delete that failed is carried on the success response. #29: a REST create of a new project
 * and a REST delete tell every screen (the shared admin functions), a re-registration or a
 * refused delete does not.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request, Response } from 'express';

const m = vi.hoisted(() => ({
  spawn: vi.fn(),
  resolveProjectPath: vi.fn(),
  deleteProject: vi.fn(),
  liveRunCount: vi.fn(),
  createProject: vi.fn(),
  listChange: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => ({ ...(await importOriginal<typeof import('child_process')>()), spawn: m.spawn }));
vi.mock('../../services/projectService', () => ({
  PROJECT_SELF_PROTECTED: 'PROJECT_SELF_PROTECTED',
  projectService: {
    resolveProjectPath: m.resolveProjectPath,
    deleteProject: m.deleteProject,
    createProject: m.createProject,
    forgetDeletedSessionsUnread: vi.fn(async () => {}),
  },
}));
vi.mock('../../handlers/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../handlers/websocket')>()),
  broadcastProjectListChange: m.listChange,
}));
vi.mock('../../services/scriptRunnerHubService', () => ({ scriptRunnerHub: { liveRunCount: m.liveRunCount, deleteProjectRecords: vi.fn() } }));
vi.mock('../../utils/networkUtils', () => ({ extractRequestIP: () => '127.0.0.1', isLoopbackIP: () => true }));

// #29: load the admin service first so it binds the mocked websocket broadcast (the websocket
// module's own import graph reaches it, and a cycle would hand it the original).
import '../../services/projectAdminService';
import { EXPLORER_TARGET_ENV, projectController } from '../projectController';

const platform = process.platform;
const res = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() }) as unknown as Response & { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
const req = (over: Partial<Request> = {}) => ({ params: { projectSlug: 'D--p' }, query: {}, t: (k: string) => k, ...over }) as unknown as Request;

beforeEach(() => {
  m.spawn.mockReturnValue({ on: vi.fn(), unref: vi.fn() });
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.clearAllMocks();
});

describe('#13 open in Explorer on Windows', () => {
  it('passes the folder only through the environment, never as command-line text', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const folder = 'D:\\work\\R&D x&calc';
    m.resolveProjectPath.mockResolvedValue(folder);
    await projectController.openExplorer(req(), res());
    expect(m.spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, options] = m.spawn.mock.calls[0] as [string, string[], { env: NodeJS.ProcessEnv; windowsVerbatimArguments: boolean }];
    expect(cmd).toBe('cmd');
    expect(args.join(' ')).not.toContain('R&D');
    expect(args.at(-1)).toBe(`start "" "%${EXPLORER_TARGET_ENV}%"`);
    expect(options.env[EXPLORER_TARGET_ENV]).toBe(folder);
    expect(options.windowsVerbatimArguments).toBe(true);
  });
});

describe('#6 full delete refused', () => {
  it('answers 409 PROJECT_SELF_PROTECTED', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockRejectedValue(Object.assign(new Error('held'), { code: 'PROJECT_SELF_PROTECTED', protectedPath: 'C:\\Users\\me\\.claude' }));
    const r = res();
    await projectController.delete(req({ query: { deleteFiles: 'true' } } as Partial<Request>), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json).toHaveBeenCalledWith({ error: { code: 'PROJECT_SELF_PROTECTED', message: 'project.error.selfProtectedDelete' } });
  });
});

describe('#28 a file delete that failed rides the success response', () => {
  const outcome = (over: Record<string, unknown>) => ({
    sessionDataDir: '/c/D--p',
    deleteFilesRequested: true,
    projectFilesDeleted: false,
    methodologyArchiveRemoved: false,
    ...over,
  });

  it('carries the left folder and the reason when rm failed part-way', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValue(outcome({ projectPath: '/work/p', projectFilesError: 'EBUSY: resource busy or locked' }));
    const r = res();
    await projectController.delete(req({ query: { deleteFiles: 'true' } } as Partial<Request>), r);
    expect(r.json).toHaveBeenCalledWith({
      success: true,
      projectFilesLeft: { path: '/work/p', error: 'EBUSY: resource busy or locked' },
    });
  });

  it('carries the reason without a path when the folder could not be resolved', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValue(outcome({ projectFilesError: 'the project folder could not be resolved' }));
    const r = res();
    await projectController.delete(req({ query: { deleteFiles: 'true' } } as Partial<Request>), r);
    expect(r.json).toHaveBeenCalledWith({
      success: true,
      projectFilesLeft: { error: 'the project folder could not be resolved' },
    });
  });

  it('answers plain success when the files went, or were not asked to go', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValueOnce(outcome({ projectPath: '/work/p', projectFilesDeleted: true, methodologyArchiveRemoved: true }));
    const r1 = res();
    await projectController.delete(req({ query: { deleteFiles: 'true' } } as Partial<Request>), r1);
    expect(r1.json).toHaveBeenCalledWith({ success: true });
    m.deleteProject.mockResolvedValueOnce(outcome({ deleteFilesRequested: false }));
    const r2 = res();
    await projectController.delete(req(), r2);
    expect(r2.json).toHaveBeenCalledWith({ success: true });
  });
});

describe('#29 REST create / delete tell every screen', () => {
  const created = (isExisting: boolean) => ({ project: { projectSlug: 'D--new', originalPath: 'D:\new' }, isExisting });

  it('a new project: 201 and one created notice; the same path again: 200 and none', async () => {
    m.createProject.mockResolvedValueOnce(created(false));
    const r1 = res();
    await projectController.create(req({ body: { path: 'D:\new', methodology: 'none' } } as Partial<Request>), r1);
    expect(r1.status).toHaveBeenCalledWith(201);
    expect(m.listChange).toHaveBeenCalledTimes(1);
    expect(m.listChange).toHaveBeenCalledWith('D--new', 'created');
    m.createProject.mockResolvedValueOnce(created(true));
    const r2 = res();
    await projectController.create(req({ body: { path: 'D:\new', methodology: 'none' } } as Partial<Request>), r2);
    expect(r2.status).toHaveBeenCalledWith(200);
    expect(m.listChange).toHaveBeenCalledTimes(1);
  });

  it('a delete: one deleted notice; a refused (409) or missing (404) one: none', async () => {
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValueOnce({ sessionDataDir: '/c/D--p', deleteFilesRequested: false, projectFilesDeleted: false, methodologyArchiveRemoved: false });
    await projectController.delete(req(), res());
    expect(m.listChange).toHaveBeenCalledTimes(1);
    expect(m.listChange).toHaveBeenCalledWith('D--p', 'deleted');
    m.liveRunCount.mockReturnValue(1);
    const r409 = res();
    await projectController.delete(req(), r409);
    expect(r409.status).toHaveBeenCalledWith(409);
    m.liveRunCount.mockReturnValue(0);
    m.deleteProject.mockResolvedValueOnce(null);
    const r404 = res();
    await projectController.delete(req(), r404);
    expect(r404.status).toHaveBeenCalledWith(404);
    expect(m.listChange).toHaveBeenCalledTimes(1);
  });
});
