/**
 * Story 63.4 — the pure half of the `@` project reference.
 */

import { describe, it, expect } from 'vitest';
import type { ProjectInfo } from '@hammoc/shared';
import {
  addMention,
  appendReferenceLine,
  applyMentionPick,
  buildReferenceLine,
  filterMentionCandidates,
  findMentionToken,
  projectFolderName,
  removeMentionTokens,
  visibleMentions,
} from '../projectMentions';

const project = (slug: string, originalPath: string, extra: Partial<ProjectInfo> = {}): ProjectInfo => ({
  projectSlug: slug,
  originalPath,
  sessionCount: 0,
  lastModified: '2026-10-20T00:00:00.000Z',
  isBmadProject: false,
  ...extra,
} as ProjectInfo);

const PROJECTS = [
  project('slug-web', 'D:/work/web'),
  project('slug-app-a', 'D:/a/app'),
  project('slug-app-b', '/home/me/b/app'),
  project('slug-hidden', 'D:/old/legacy', { hidden: true }),
  project('slug-home', 'C:/Users/me/.hammoc/representative', { isRepresentativeResidence: true }),
];

describe('findMentionToken', () => {
  it.each([
    ['@', 1, ''],
    ['@ap', 3, 'ap'],
    ['look at @ap', 11, 'ap'],
    ['line one\n@we', 12, 'we'],
    ['say @ap and more', 7, 'ap'],
  ])('opens at "%s" (caret %i) with filter "%s"', (text, caret, query) => {
    expect(findMentionToken(text, caret)).toEqual({ start: text.lastIndexOf('@', caret - 1), query });
  });

  it.each([
    ['name@host', 9],
    ['@foo bar', 8],
    ['@foo', 0],
    ['@foobar', 3],
    ['plain text', 10],
    ['', 0],
  ])('stays closed at "%s" (caret %i)', (text, caret) => {
    expect(findMentionToken(text, caret)).toBeNull();
  });
});

describe('filterMentionCandidates', () => {
  it('keeps the server order, never the residence, and matches the folder name or the path, case-insensitively', () => {
    expect(filterMentionCandidates(PROJECTS, '', false).map((p) => p.projectSlug)).toEqual(['slug-web', 'slug-app-a', 'slug-app-b']);
    expect(filterMentionCandidates(PROJECTS, 'APP', false).map((p) => p.projectSlug)).toEqual(['slug-app-a', 'slug-app-b']);
    expect(filterMentionCandidates(PROJECTS, 'home/me', false).map((p) => p.projectSlug)).toEqual(['slug-app-b']);
    expect(filterMentionCandidates(PROJECTS, 'representative', true)).toEqual([]);
  });

  it('lists hidden projects only while the project list shows them', () => {
    expect(filterMentionCandidates(PROJECTS, 'legacy', false)).toEqual([]);
    expect(filterMentionCandidates(PROJECTS, 'legacy', true).map((p) => p.projectSlug)).toEqual(['slug-hidden']);
  });
});

describe('picking', () => {
  it('replaces the token with `@name ` and puts the caret after it', () => {
    const text = 'check @ap please';
    const token = findMentionToken(text, 9)!;
    expect(applyMentionPick(text, token, 9, 'app')).toEqual({ text: 'check @app please', caret: 11 });
    const end = findMentionToken('@w', 2)!;
    expect(applyMentionPick('@w', end, 2, 'web')).toEqual({ text: '@web ', caret: 5 });
  });

  it('keeps one chip per project', () => {
    const once = addMention([], { slug: 'slug-web', name: 'web' });
    expect(addMention(once, { slug: 'slug-web', name: 'web' })).toBe(once);
  });

  it('uses the folder name the project list shows', () => {
    expect(projectFolderName('D:\\work\\web\\')).toBe('web');
    expect(projectFolderName('/home/me/b/app')).toBe('app');
  });
});

describe('chips follow the text', () => {
  const web = { slug: 'slug-web', name: 'web' };
  const appA = { slug: 'slug-app-a', name: 'app' };
  const appB = { slug: 'slug-app-b', name: 'app' };

  it('shows a pick while its token is in the text — punctuation after it still counts', () => {
    expect(visibleMentions([web], 'deploy @web.')).toEqual([web]);
    expect(visibleMentions([web], 'deploy @web, now')).toEqual([web]);
    expect(visibleMentions([web], 'deploy web')).toEqual([]);
    expect(visibleMentions([web], 'mail me@web')).toEqual([]);
    expect(visibleMentions([web], '@website')).toEqual([]);
  });

  it('two projects with one folder name are two chips, both in the line', () => {
    const chips = visibleMentions([appA, appB], '@app and @app ');
    expect(chips).toEqual([appA, appB]);
    expect(buildReferenceLine(chips)).toBe('Projects: @app = slug-app-a, @app = slug-app-b');
  });

  // RU-03.2.2 v2 #26 (owner Q66 ⓐ): a shared name keeps one chip per token left, the latest pick leaving first.
  describe('two picks sharing a name follow how many of its tokens are left', () => {
    const appV2 = { slug: 'slug-app-v2', name: 'app.v2' };

    it('two tokens keep both chips, in pick order', () => {
      expect(visibleMentions([appA, appB, web], '@app @app @web do it')).toEqual([appA, appB, web]);
    });

    it('one token keeps the earlier pick only — the later slug leaves the line', () => {
      const chips = visibleMentions([appA, appB, web], '@app @web do it');
      expect(chips).toEqual([appA, web]);
      expect(appendReferenceLine('@app @web do it', chips)).toBe('@app @web do it\n\nProjects: @app = slug-app-a, @web = slug-web');
      expect(visibleMentions([appB, appA], '@app do it')).toEqual([appB]);
    });

    it('no token drops every chip of that name, the other names stay', () => {
      expect(visibleMentions([appA, appB, web], '@web do it')).toEqual([web]);
    });

    it("the longer-name rule (#5) keeps the counts apart — `@app.v2` is not one of app's tokens", () => {
      expect(visibleMentions([appA, appB, appV2], '@app @app.v2 ship')).toEqual([appA, appV2]);
      expect(visibleMentions([appA, appB, appV2], '@app @app @app.v2.')).toEqual([appA, appB, appV2]);
      expect(visibleMentions([appA, appB, appV2], '@app.v2 ship')).toEqual([appV2]);
    });
  });

  it("the × takes every token with the one space after it", () => {
    expect(removeMentionTokens('@web fix @web now', 'web')).toBe('fix now');
    expect(removeMentionTokens('ask @web.', 'web')).toBe('ask .');
    expect(removeMentionTokens('@website stays', 'web')).toBe('@website stays');
  });

  // RU-03.2.2 v2 #5: `.` ends a sentence, but it also continues a longer picked name.
  describe('a picked name that another pick starts with, then a dot', () => {
    const app = { slug: 'slug-app', name: 'app' };
    const appV2 = { slug: 'slug-app-v2', name: 'app.v2' };

    it("`@app.v2` is app.v2's token, not app's — the hand-erased app chip leaves the line", () => {
      expect(visibleMentions([app, appV2], 'ship @app.v2 ')).toEqual([appV2]);
      expect(appendReferenceLine('ship @app.v2', visibleMentions([app, appV2], 'ship @app.v2'))).toBe('ship @app.v2\n\nProjects: @app.v2 = slug-app-v2');
      expect(visibleMentions([app, appV2], 'ship @app and @app.v2.')).toEqual([app, appV2]);
      // Alone, a full stop after the name still counts.
      expect(visibleMentions([app], 'ship @app.')).toEqual([app]);
    });

    it("app's × leaves `@app.v2` whole", () => {
      expect(removeMentionTokens('@app then @app.v2 now', 'app', ['app.v2'])).toBe('then @app.v2 now');
      expect(removeMentionTokens('ask @app.', 'app', ['app.v2'])).toBe('ask .');
    });
  });
});

describe('the reference line', () => {
  it('lists the chips in pick order after a blank line — the same literal the server guide explains', () => {
    const chips = [{ slug: 'slug-web', name: 'web' }, { slug: 'slug-app-a', name: 'app' }];
    expect(appendReferenceLine('do @web then @app', chips)).toBe('do @web then @app\n\nProjects: @web = slug-web, @app = slug-app-a');
    expect(buildReferenceLine(chips).startsWith('Projects: @')).toBe(true);
  });

  it('adds nothing without chips — a hand-typed `@name` is plain text', () => {
    expect(appendReferenceLine('ask @web', [])).toBe('ask @web');
    expect(buildReferenceLine([])).toBe('');
  });
});
