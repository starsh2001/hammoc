import { afterAll, afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeEnginePath, encodeClaudeProjectSlug, legacyClaudeProjectSlugs, longSpelledPath, movedClaudeProjectSlug, movingFolders, pathInsideRoot, projectSlugKey, sameFolder, whereInFolder } from '../claudeProjectSlug.js';

/** The name Hammoc up to 1.9.0 wrote: the path as registered, one leading `-` dropped. */
const name190 = (p: string) => p.replace(/[^a-zA-Z0-9-]/g, '-').replace(/^-/, '');

function shortSpelling(p: string): string {
  return execFileSync('cmd', ['/c', `for %I in ("${p}") do @echo %~sI`], { encoding: 'utf8', windowsVerbatimArguments: true }).trim();
}

// RU-01.2.1 v2 verify22 new-A · new-B.
describe('the name Hammoc up to 1.9.0 wrote', () => {
  const bundle = () => import('../../../resources/agent-repo-move/0.5.11/src/paths.mjs');
  const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'slug190-'));
  const long = path.join(base, 'LongFolderNameOfTheProjects', 'App');
  fs.mkdirSync(long, { recursive: true });
  afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

  it.skipIf(process.platform === 'win32')('POSIX: the path with no leading hyphen, under any link, the same as the bundle', async () => {
    const { oldHammocSlug } = await bundle();
    expect(legacyClaudeProjectSlugs('/work/projects/plain')).toEqual(['work-projects-plain']);
    expect(legacyClaudeProjectSlugs('/work/projects/plain')).toEqual([oldHammocSlug('/work/projects/plain')]);
    const link = path.join(base, 'to-app');
    fs.symlinkSync(long, link);
    expect(legacyClaudeProjectSlugs(link)).toContain(oldHammocSlug(link));
    expect(encodeClaudeProjectSlug('/-x/y')).toBe('--x-y');
    expect(legacyClaudeProjectSlugs('/-x/y')).toEqual([encodeClaudeProjectSlug('/x/y')]);
  });

  it.skipIf(process.platform !== 'win32')('Windows: the 8.3 spelling as registered, not expanded, the same as the bundle', async () => {
    const { oldHammocSlug } = await bundle();
    const short = shortSpelling(long);
    expect(short).toContain('~');
    expect(legacyClaudeProjectSlugs(short)).toContain(oldHammocSlug(short));
    expect(oldHammocSlug(short)).toBe(name190(short));
    expect(projectSlugKey(encodeClaudeProjectSlug(short))).not.toBe(projectSlugKey(name190(short)));
    expect(legacyClaudeProjectSlugs(long)).toEqual([]);
  });

  it.skipIf(process.platform !== 'win32')('a path is registered by its long spelling, whether or not its last folders exist yet', () => {
    const short = shortSpelling(long);
    expect(longSpelledPath(short)).toBe(long);
    expect(longSpelledPath(path.join(short, 'Not', 'Yet'))).toBe(path.join(long, 'Not', 'Yet'));
  });

  it('a path with no short name stays as given', () => {
    const lower = long[0].toLowerCase() + long.slice(1);
    expect(longSpelledPath(lower)).toBe(lower);
    expect(longSpelledPath('relative~1/app')).toBe('relative~1/app');
  });

  // RU-09.1.1 v2 verify72 new-D.
  it.skipIf(process.platform !== 'win32')('a `~` that is part of a folder\'s name changes nothing: a link under it stays a link', () => {
    const named = path.join(base, 'not~short');
    const target = path.join(base, 'tilde-target');
    fs.mkdirSync(named);
    fs.mkdirSync(target);
    const link = path.join(named, 'link');
    fs.symlinkSync(target, link, 'junction');
    try {
      expect(longSpelledPath(link)).toBe(link);
      const lower = named[0].toLowerCase() + named.slice(1);
      expect(longSpelledPath(lower)).toBe(lower);
      expect(longSpelledPath(path.join(named, 'Not', 'Yet'))).toBe(path.join(named, 'Not', 'Yet'));
      expect(claudeEnginePath(link)).toBe(target);
    } finally {
      fs.rmdirSync(link);
    }
  });
});

describe('encodeClaudeProjectSlug', () => {
  it('keeps the leading hyphen for POSIX absolute paths (matches Claude CLI)', () => {
    // Observed on a real Linux install: the CLI created
    // ~/.claude/projects/-home-starsh2001-docker-aj-hbd-gift-2026
    expect(encodeClaudeProjectSlug('/home/starsh2001/docker/aj-hbd-gift-2026')).toBe(
      '-home-starsh2001-docker-aj-hbd-gift-2026',
    );
  });

  it('encodes Windows drive-letter paths (no leading hyphen possible)', () => {
    expect(encodeClaudeProjectSlug('C:\\Users\\me\\proj')).toBe('C--Users-me-proj');
  });

  it('replaces underscores and dots with hyphens', () => {
    expect(encodeClaudeProjectSlug('/Users/me/my_project')).toBe('-Users-me-my-project');
    expect(encodeClaudeProjectSlug('C:\\Users\\me\\.myproject')).toBe('C--Users-me--myproject');
  });

  it('preserves existing hyphens', () => {
    expect(encodeClaudeProjectSlug('/home/me/my-app')).toBe('-home-me-my-app');
  });
});

describe('projectSlugKey', () => {
  const originalPlatform = process.platform;

  it('folds case on win32 — the same directory can be reported with different drive-letter casing', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      // Observed in the wild: a project registered as d--repo-hammoc (lowercase
      // drive letter at CLI-creation time) while live streams encode the client's
      // D:\repo\hammoc — both must resolve to one key.
      expect(projectSlugKey('D--repo-hammoc')).toBe(projectSlugKey('d--repo-hammoc'));
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });

  it('is the identity on POSIX — case-different paths are different directories', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      expect(projectSlugKey('-home-me-App')).toBe('-home-me-App');
      expect(projectSlugKey('-home-me-App')).not.toBe(projectSlugKey('-home-me-app'));
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });
});

// RU-09.1.1 v2 #38: the engine (Claude Agent SDK / CLI 0.3.310) cuts a name over 200 characters to
// its first 200 and adds "-" + a base-36 hash of the path. The bundled agent-repo-move 0.5.3
// follows the same rule (compared with the SDK's own function in verify43, 7/7) — Hammoc's name
// for a path and the bundle's must be the same, or a move puts records where Hammoc never reads.
describe('encodeClaudeProjectSlug — the engine length rule (#38)', () => {
  const bundle = () => import('../../../resources/agent-repo-move/0.5.11/src/paths.mjs');

  it('keeps a 200-character name whole and shortens a 201-character one', async () => {
    const { slugify } = await bundle();
    const at200 = '/x/' + 'c'.repeat(197);
    const at201 = '/x/' + 'c'.repeat(198);
    expect(encodeClaudeProjectSlug(at200)).toBe(at200.replace(/[^a-zA-Z0-9-]/g, '-'));
    expect(encodeClaudeProjectSlug(at201)).toBe(`${'-x-' + 'c'.repeat(197)}-gcrava`);
    expect(encodeClaudeProjectSlug(at201)).toBe(slugify(at201));
  });

  it('matches the bundle on long POSIX and non-ASCII paths', async () => {
    const { slugify } = await bundle();
    const deep = '/home/u/' + 'a'.repeat(100) + '/' + 'b'.repeat(100);
    const korean = '/home/u/' + '한'.repeat(200);
    expect(encodeClaudeProjectSlug(deep)).toBe(slugify(deep));
    expect(encodeClaudeProjectSlug(deep)).toHaveLength(207);
    expect(encodeClaudeProjectSlug(deep).endsWith('-ijefjg')).toBe(true);
    expect(encodeClaudeProjectSlug(korean)).toBe(slugify(korean));
    expect(encodeClaudeProjectSlug(korean).endsWith('-8llxff')).toBe(true);
  });

  it('names the records of a long path under the old full name only for finding them', () => {
    const long = path.resolve(path.join(os.tmpdir(), 'n'.repeat(120), 'm'.repeat(120)));
    const [old] = legacyClaudeProjectSlugs(long);
    expect(old).toBe(claudeEnginePath(long).replace(/[^a-zA-Z0-9-]/g, '-'));
    expect(old.length).toBeGreaterThan(200);
    expect(encodeClaudeProjectSlug(long)).not.toBe(old);
    const short = path.resolve('/short/app');
    expect(legacyClaudeProjectSlugs(short).filter((n) => n !== name190(short))).toEqual([]);
  });

  it.skipIf(process.platform !== 'win32')('hashes a long Windows path in its on-disk spelling, like the bundle', async () => {
    const { slugify, trueCase } = await bundle();
    const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'slug38-'));
    try {
      const real = path.join(base, 'Mixed' + 'A'.repeat(60), 'Bb'.repeat(30), 'CcDd'.repeat(15), 'App');
      fs.mkdirSync(real, { recursive: true });
      const spelled = await trueCase(real.toLowerCase(), 'win32', true);
      expect(spelled).toBe(real);
      // Another spelling of the same folder (a lower-case drive letter, all lower case) is one project.
      expect(encodeClaudeProjectSlug(real.toLowerCase())).toBe(encodeClaudeProjectSlug(real));
      expect(encodeClaudeProjectSlug(real[0].toLowerCase() + real.slice(1))).toBe(encodeClaudeProjectSlug(real));
      expect(encodeClaudeProjectSlug(real.toLowerCase())).toBe(slugify(spelled));
      // A folder not there yet keeps the spelling it is given past the last existing one.
      const ahead = path.join(real, 'Not', 'Yet');
      expect(encodeClaudeProjectSlug(ahead.toLowerCase())).toBe(slugify(await trueCase(ahead.toLowerCase(), 'win32', true)));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

// RU-09.1.1 v2 #41: the engine names a project's folder after the path it really works in — links
// and junctions followed like fs.realpathSync, at any length. Hammoc's name and the bundled
// agent-repo-move 0.5.4's must be that name, or the engine writes where Hammoc never reads.
describe('pathInsideRoot — what moves with a folder (#43)', () => {
  let base: string;
  let place: string;
  const links: string[] = [];

  function link(target: string, at: string): string {
    fs.symlinkSync(target, at, 'junction');
    links.push(at);
    return at;
  }

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'slug43-'));
    place = path.join(base, 'place');
    fs.mkdirSync(path.join(place, 'Parent', 'App'), { recursive: true });
  });
  afterEach(() => {
    for (const at of links.splice(0)) fs.rmSync(at, { force: true, recursive: false });
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('a project inside as spelled', () => {
    expect(pathInsideRoot(path.join(place, 'Parent', 'App'), path.join(place, 'Parent'))).toBe('App');
    expect(pathInsideRoot(path.join(place, 'Parent'), path.join(place, 'Parent'))).toBeNull();
    expect(pathInsideRoot(path.join(place, 'Parent2'), path.join(place, 'Parent'))).toBeNull();
  });

  it('a project inside the folder a link on the way to the root leads to', () => {
    const via = link(place, path.join(base, 'via'));
    expect(pathInsideRoot(path.join(place, 'Parent', 'App'), path.join(via, 'Parent'))).toBe('App');
    expect(pathInsideRoot(path.join(via, 'Parent', 'App'), path.join(place, 'Parent'))).toBe('App');
  });

  it('the same folder under another spelling is not inside it', () => {
    const via = link(place, path.join(base, 'via'));
    expect(pathInsideRoot(path.join(place, 'Parent'), path.join(via, 'Parent'))).toBeNull();
  });

  it('a link that is the root moves no folder', () => {
    const root = link(path.join(place, 'Parent'), path.join(base, 'the_link'));
    expect(pathInsideRoot(path.join(place, 'Parent', 'App'), root)).toBeNull();
    expect(pathInsideRoot(path.join(root, 'App'), root)).toBe('App');
  });

  it('a project through a link inside the root that leads out stays inside as spelled', () => {
    const out = path.join(base, 'elsewhere');
    fs.mkdirSync(out);
    const inside = link(out, path.join(place, 'Parent', 'out'));
    expect(pathInsideRoot(inside, path.join(place, 'Parent'))).toBe('out');
  });

  it('whereInFolder answers for a folder under any spelling, its link at the root too', () => {
    const via = link(place, path.join(base, 'via'));
    const app = path.join(place, 'Parent', 'App');
    expect(whereInFolder(app, app)).toBe('');
    expect(whereInFolder(app, path.join(via, 'Parent', 'App'))).toBe('');
    expect(whereInFolder(app, path.join(via, 'Parent'))).toBe('App');
    expect(whereInFolder(path.join(via, 'Parent', 'App'), via)).toBe(path.join('Parent', 'App'));
    expect(whereInFolder(app, path.join(place, 'Parent2'))).toBeNull();
    expect(sameFolder(app, path.join(via, 'Parent', 'App'))).toBe(true);
    expect(sameFolder(app, path.join(via, 'Parent'))).toBe(false);
  });

  it('whereInFolder keeps answering once the folder has moved away, while the link is there', () => {
    const via = link(place, path.join(base, 'via'));
    const app = path.join(place, 'Parent', 'App');
    fs.renameSync(path.join(place, 'Parent'), path.join(base, 'gone'));
    expect(whereInFolder(app, path.join(via, 'Parent'))).toBe('App');
  });

  it('movingFolders names the folder a path leads to, not the one a moved link leads to', () => {
    const via = link(place, path.join(base, 'via'));
    expect(movingFolders(path.join(via, 'Parent'))).toEqual([path.join(via, 'Parent'), path.join(place, 'Parent')]);
    expect(movingFolders(via)).toEqual([via]);
  });
});

describe('encodeClaudeProjectSlug — a path reached through a link (#41)', () => {
  const bundle = () => import('../../../resources/agent-repo-move/0.5.11/src/paths.mjs');
  const ci = process.platform === 'win32';
  let base: string;
  let real: string;
  let link: string;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'slug41-'));
    real = path.join(base, 'real_place');
    link = path.join(base, 'the_link');
    fs.mkdirSync(path.join(real, 'App'), { recursive: true });
    fs.symlinkSync(real, link, 'junction');
  });
  afterEach(() => {
    fs.rmSync(link, { force: true, recursive: false });
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('names a short path by the folder the engine works in, like the bundle', async () => {
    const { enginePath, slugify } = await bundle();
    const through = path.join(link, 'App');
    expect(encodeClaudeProjectSlug(through)).toBe(encodeClaudeProjectSlug(path.join(real, 'App')));
    expect(encodeClaudeProjectSlug(through)).toBe(slugify(await enginePath(through, process.platform, ci)));
    expect(encodeClaudeProjectSlug(through)).not.toBe(path.join(link, 'App').replace(/[^a-zA-Z0-9-]/g, '-'));
  });

  it('hashes a long path as the engine works in it, like the bundle', async () => {
    const { enginePath, slugify } = await bundle();
    const deep = path.join('n'.repeat(120), 'm'.repeat(120));
    fs.mkdirSync(path.join(real, deep), { recursive: true });
    const through = path.join(link, deep);
    expect(encodeClaudeProjectSlug(through)).toBe(encodeClaudeProjectSlug(path.join(real, deep)));
    expect(encodeClaudeProjectSlug(through)).toBe(slugify(await enginePath(through, process.platform, ci)));
  });

  it.skipIf(process.platform !== 'win32')('a path keeps its name as its last folders come to be, through an 8.3 name too', () => {
    const short = execFileSync('cmd', ['/c', `for %I in ("${real}") do @echo %~sI`], { encoding: 'utf8', windowsVerbatimArguments: true }).trim();
    const ahead = path.join(short, 'Not', 'Yet');
    const before = encodeClaudeProjectSlug(ahead);
    fs.mkdirSync(ahead, { recursive: true });
    expect(encodeClaudeProjectSlug(ahead)).toBe(before);
  });

  it('a folder not there yet follows the links down to what exists', async () => {
    const { enginePath, slugify } = await bundle();
    const ahead = path.join(link, 'Not', 'Yet');
    expect(claudeEnginePath(ahead)).toBe(path.join(real, 'Not', 'Yet'));
    expect(encodeClaudeProjectSlug(ahead)).toBe(slugify(await enginePath(ahead, process.platform, ci)));
  });

  // #46 (agent-repo-move 0.5.5): where a link led is where the engine worked while it led there.
  it('a link whose target is gone is followed to the target it stores, like the bundle', async () => {
    const { enginePath, slugify } = await bundle();
    fs.renameSync(real, path.join(base, 'moved_away'));
    const through = path.join(link, 'App');
    expect(claudeEnginePath(through)).toBe(path.join(real, 'App'));
    expect(encodeClaudeProjectSlug(through)).toBe(slugify(await enginePath(through, process.platform, ci)));
    expect(encodeClaudeProjectSlug(through)).toBe(encodeClaudeProjectSlug(path.join(real, 'App')));
  });

  it('keeps the link\'s own names only for finding older records', () => {
    const through = path.join(link, 'App');
    const flat = through.replace(/[^a-zA-Z0-9-]/g, '-');
    expect(legacyClaudeProjectSlugs(through).map(projectSlugKey)).toEqual([...new Set([flat, name190(through)].map(projectSlugKey))]);
    const inReal = path.join(real, 'App');
    expect(legacyClaudeProjectSlugs(inReal).filter((n) => n !== name190(inReal))).toEqual([]);
  });

  it('a move of a link leaves the name where it is; a move of a folder takes it along', () => {
    const inner = path.join(link, 'App');
    const elsewhere = path.join(base, 'elsewhere');
    expect(movedClaudeProjectSlug(link, link, elsewhere)).toBe(encodeClaudeProjectSlug(real));
    expect(movedClaudeProjectSlug(inner, link, elsewhere)).toBe(encodeClaudeProjectSlug(path.join(real, 'App')));
    expect(movedClaudeProjectSlug(real, real, elsewhere)).toBe(encodeClaudeProjectSlug(elsewhere));
    expect(movedClaudeProjectSlug(path.join(real, 'App'), real, elsewhere)).toBe(encodeClaudeProjectSlug(path.join(elsewhere, 'App')));
  });

  it('a move under a link is named by where the link leads', () => {
    const app = path.join(base, 'app');
    fs.mkdirSync(app);
    expect(movedClaudeProjectSlug(app, app, path.join(link, 'moved'))).toBe(encodeClaudeProjectSlug(path.join(real, 'moved')));
  });

  it('a folder a link inside the project leads out to stays where it is', () => {
    const app = path.join(base, 'app');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(app);
    fs.mkdirSync(outside);
    const inner = path.join(app, 'sub');
    fs.symlinkSync(outside, inner, 'junction');
    try {
      expect(movedClaudeProjectSlug(inner, app, path.join(base, 'deeper', 'moved'))).toBe(encodeClaudeProjectSlug(outside));
    } finally {
      fs.rmSync(inner, { force: true, recursive: false });
    }
  });
});

// The project list took half a minute: every read of every project asks whether it lies in a
// folder an unfinished move names, and for a path that was gone every folder on its way was
// listed — a temp folder of 34,000 entries 1,800 times per list.
describe('a path that is gone is spelled without listing a folder', () => {
  let base: string;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'slugGone-'));
    fs.mkdirSync(path.join(base, 'LongFolderNameKept', 'App'), { recursive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== 'win32')('by the name of each folder that is there, the rest as given', () => {
    const kept = path.join(base, 'LongFolderNameKept');
    const short = shortSpelling(kept);
    expect(short).toContain('~');
    const listed = vi.spyOn(fs, 'readdirSync');
    expect(claudeEnginePath(path.join(kept.toLowerCase(), 'Gone', 'app'))).toBe(path.join(kept, 'Gone', 'app'));
    expect(claudeEnginePath(path.join(short, 'Gone', 'app'))).toBe(path.join(kept, 'Gone', 'app'));
    expect(claudeEnginePath(path.join(short.toLowerCase(), 'APP', 'Gone'))).toBe(path.join(kept, 'App', 'Gone'));
    expect(listed).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'win32')('a link on the way keeps its own name, which only its folder\'s listing tells', () => {
    const link = path.join(base, 'TheLink');
    fs.symlinkSync(path.join(base, 'LongFolderNameKept'), link, 'junction');
    try {
      expect(longSpelledPath(path.join(shortSpelling(base), 'thelink', 'Gone'))).toBe(path.join(base, 'TheLink', 'Gone'));
    } finally {
      fs.rmdirSync(link);
    }
  });

  it('a folder that is there lies in no folder that is gone: neither is spelled out', () => {
    const app = path.join(base, 'LongFolderNameKept', 'App');
    const entries = vi.spyOn(fs, 'lstatSync');
    expect(whereInFolder(app, path.join(base, 'Gone', 'Parent'))).toBeNull();
    expect(whereInFolder(app, path.join(base, 'LongFolderNameKept', 'App', 'Gone'))).toBeNull();
    expect(entries).not.toHaveBeenCalled();
    expect(whereInFolder(app, path.join(base, 'LongFolderNameKept'))).toBe('App');
  });
});
