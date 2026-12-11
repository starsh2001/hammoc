/**
 * Story BS-35 (AC10/AC11/AC15/AC16): relocation pause / resume of the file and harness
 * watchers. Entries and reference counts survive a pause (they mirror socket room
 * membership); only the chokidar instances close. Subscriptions during the window are
 * recorded without resolving any path; resume re-resolves roots and opens what is
 * still referenced.
 */
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface FakeWatcher {
  target: unknown;
  closed: boolean;
  on: (event: string, handler: unknown) => FakeWatcher;
  close: () => Promise<void>;
}
const instances: FakeWatcher[] = [];

vi.mock('chokidar', () => ({
  default: {
    watch: (target: unknown) => {
      const inst: FakeWatcher = {
        target,
        closed: false,
        on: () => inst,
        close: async () => {
          inst.closed = true;
        },
      };
      instances.push(inst);
      return inst;
    },
  },
}));

vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

const projectRoots: Record<string, string> = {};
vi.mock('../../utils/harnessPaths.js', () => ({
  getUserHarnessRoot: () => path.resolve('/home/u/.claude'),
  getEngineConfigPath: () => path.resolve('/home/u/.claude.json'),
  getLocalBackupRoot: () => path.resolve('/home/u/.claude/local-disabled'),
  getProjectHarnessRoot: async (slug: string) => {
    if (!projectRoots[slug]) throw new Error('unknown project');
    return path.join(projectRoots[slug], '.claude');
  },
}));

const { fileWatcherService, fileWatchRoom } = await import('../fileWatcherService.js');

const OLD = 'D--old-proj';
const NEW = 'D--new-proj';
const OLD_ROOT = path.resolve('/old/proj');
const NEW_ROOT = path.resolve('/new/proj');
const REL = 'src/a.ts';

afterEach(async () => {
  await fileWatcherService.shutdown();
  instances.length = 0;
  for (const k of Object.keys(projectRoots)) delete projectRoots[k];
});

describe('relocation pause / resume', () => {
  it('pause closes the watchers of the paused projects and the user harness, keeping entries and refs', async () => {
    projectRoots[OLD] = OLD_ROOT;
    const room = fileWatchRoom(OLD, REL);
    fileWatcherService.ensureFileWatcher(OLD, REL, path.join(OLD_ROOT, REL), OLD_ROOT);
    fileWatcherService.ensureFileWatcher(OLD, REL, path.join(OLD_ROOT, REL), OLD_ROOT);
    await fileWatcherService.ensureHarnessWatcher({ scope: 'project', projectSlug: OLD });
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    const other = fileWatchRoom('D--other', REL);
    fileWatcherService.ensureFileWatcher('D--other', REL, path.resolve('/other', REL), path.resolve('/other'));

    fileWatcherService.pauseProjects([OLD], { userHarness: true });

    expect(fileWatcherService.isWatching(room)).toBe(false);
    expect(fileWatcherService.refCountOf(room)).toBe(2);
    expect(fileWatcherService.isWatching(`harness:project:${OLD}`)).toBe(false);
    expect(fileWatcherService.isWatching('harness:user')).toBe(false);
    expect(fileWatcherService.isWatching(other)).toBe(true); // another project is untouched
  });

  it('records subscriptions during the window without resolving anything', async () => {
    fileWatcherService.pauseProjects([OLD, NEW], { userHarness: true });
    const before = instances.length;
    fileWatcherService.recordFileWatch(NEW, REL);
    await fileWatcherService.ensureHarnessWatcher({ scope: 'project', projectSlug: NEW }); // root unknown → would throw if resolved
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    // a watch that resolved its path just before the pause must not open either
    fileWatcherService.ensureFileWatcher(OLD, REL, path.join(OLD_ROOT, REL), OLD_ROOT);
    expect(instances.length).toBe(before);
    expect(fileWatcherService.refCountOf(fileWatchRoom(NEW, REL))).toBe(1);
    expect(fileWatcherService.refCountOf(`harness:project:${NEW}`)).toBe(1);
    expect(fileWatcherService.refCountOf('harness:user')).toBe(1);
  });

  it('after a move: the new slug and the user harness re-open at the new root; the old slug stays dormant until released', async () => {
    fileWatcherService.pauseProjects([OLD, NEW], { userHarness: true });
    fileWatcherService.ensureFileWatcher(OLD, REL, path.join(OLD_ROOT, REL), OLD_ROOT); // open before, now dormant
    fileWatcherService.recordFileWatch(NEW, REL); // recorded during the window
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });

    projectRoots[NEW] = NEW_ROOT;
    fileWatcherService.forgetPausedProjects([OLD]);
    await fileWatcherService.resumeProjects([NEW], {
      userHarness: true,
      resolveRoot: async (slug) => projectRoots[slug] ?? null,
    });

    expect(fileWatcherService.isWatching(fileWatchRoom(NEW, REL))).toBe(true);
    expect(instances.some((w) => w.target === NEW_ROOT)).toBe(true);
    expect(fileWatcherService.isWatching('harness:user')).toBe(true);
    expect(fileWatcherService.isWatching(fileWatchRoom(OLD, REL))).toBe(false);
    fileWatcherService.releaseFileWatcher(fileWatchRoom(OLD, REL));
    expect(fileWatcherService.refCountOf(fileWatchRoom(OLD, REL))).toBe(0);
  });

  it('after a failure: every still-referenced entry of both slugs re-opens (no client re-subscribe needed)', async () => {
    projectRoots[OLD] = OLD_ROOT;
    fileWatcherService.ensureFileWatcher(OLD, REL, path.join(OLD_ROOT, REL), OLD_ROOT);
    await fileWatcherService.ensureHarnessWatcher({ scope: 'project', projectSlug: OLD });
    fileWatcherService.pauseProjects([OLD, NEW], { userHarness: true });
    fileWatcherService.recordFileWatch(OLD, 'src/b.ts');

    await fileWatcherService.resumeProjects([OLD, NEW], {
      userHarness: true,
      resolveRoot: async (slug) => projectRoots[slug] ?? null,
    });

    expect(fileWatcherService.isWatching(fileWatchRoom(OLD, REL))).toBe(true);
    expect(fileWatcherService.isWatching(fileWatchRoom(OLD, 'src/b.ts'))).toBe(true);
    expect(fileWatcherService.isWatching(`harness:project:${OLD}`)).toBe(true);
  });

  it('a watch recorded while resume awaits a root is opened too (window still held)', async () => {
    projectRoots[OLD] = OLD_ROOT;
    fileWatcherService.pauseProjects([OLD], { userHarness: false });
    fileWatcherService.recordFileWatch(OLD, REL);
    await fileWatcherService.resumeProjects([OLD], {
      userHarness: false,
      resolveRoot: async (slug) => {
        // A socket's file:watch lands during the first root lookup.
        fileWatcherService.recordFileWatch(OLD, 'src/late.ts');
        return projectRoots[slug] ?? null;
      },
    });
    expect(fileWatcherService.isWatching(fileWatchRoom(OLD, REL))).toBe(true);
    expect(fileWatcherService.isWatching(fileWatchRoom(OLD, 'src/late.ts'))).toBe(true);
  });

  it('an entry whose project no longer resolves stays dormant', async () => {
    fileWatcherService.pauseProjects([OLD], { userHarness: false });
    fileWatcherService.recordFileWatch(OLD, REL);
    await fileWatcherService.resumeProjects([OLD], { userHarness: false, resolveRoot: async () => null });
    expect(fileWatcherService.isWatching(fileWatchRoom(OLD, REL))).toBe(false);
    expect(fileWatcherService.refCountOf(fileWatchRoom(OLD, REL))).toBe(1);
  });
});

// RU-12.1.1 v2 #9: the screen closes (or the socket drops) while the harness root
// of a first subscribe is still being looked up.
describe('harness watcher released while its root resolves', () => {
  it('leaves no watcher and no reference behind', async () => {
    projectRoots[OLD] = OLD_ROOT;
    const key = `harness:project:${OLD}`;

    const subscribing = fileWatcherService.ensureHarnessWatcher({ scope: 'project', projectSlug: OLD });
    fileWatcherService.releaseHarnessWatcher({ scope: 'project', projectSlug: OLD });
    await subscribing;

    expect(fileWatcherService.refCountOf(key)).toBe(0);
    expect(fileWatcherService.isWatching(key)).toBe(false);
    expect(instances).toHaveLength(0);
  });

  it('a second subscriber arriving meanwhile shares the one watcher', async () => {
    projectRoots[OLD] = OLD_ROOT;
    const key = `harness:project:${OLD}`;

    const first = fileWatcherService.ensureHarnessWatcher({ scope: 'project', projectSlug: OLD });
    const second = fileWatcherService.ensureHarnessWatcher({ scope: 'project', projectSlug: OLD });
    await Promise.all([first, second]);

    expect(fileWatcherService.refCountOf(key)).toBe(2);
    expect(instances).toHaveLength(1);
  });
});
