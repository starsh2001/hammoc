/**
 * RU-13 fix: prompt-history path-traversal guard.
 *
 * The sessionId arrives as a URL path parameter (already decoded by Express),
 * so `writePromptHistoryBySlug(slug, '../../../x', body)` must NOT escape the
 * project's `.hammoc/prompt-history/` directory. Uses the REAL filesystem in a
 * temp dir (no fs mock) so the path math is exercised end-to-end.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectService } from '../projectService.js';

describe('projectService prompt-history path traversal (RU-13)', () => {
  let root: string;
  let projectRoot: string;
  let registryRoot: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-ph-'));
    projectRoot = path.join(root, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    registryRoot = path.join(root, 'registered-projects');
    vi.spyOn(projectService, 'getClaudeProjectsDir').mockReturnValue(registryRoot);
    await fs.mkdir(path.join(registryRoot, 'project'), { recursive: true });
    await fs.writeFile(path.join(registryRoot, 'project', 'sessions-index.json'), JSON.stringify({
      originalPath: projectRoot, entries: [],
    }), 'utf-8');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('writes a well-formed sessionId inside the project', async () => {
    const sid = '11111111-2222-3333-4444-555555555555';
    await projectService.writePromptHistory(projectRoot, sid, { history: ['hi'] });
    const file = path.join(projectRoot, '.hammoc', 'prompt-history', `${sid}.json`);
    expect(existsSync(file)).toBe(true);
    const read = await projectService.readPromptHistory(projectRoot, sid);
    expect(read.history).toEqual(['hi']);
    // The project's .hammoc/ folder keeps git out of itself (per-machine state).
    expect(await fs.readFile(path.join(projectRoot, '.hammoc', '.gitignore'), 'utf-8')).toMatch(/^\*$/m);
  });

  it('rejects a traversal sessionId on write — nothing is created outside the project', async () => {
    const victim = path.join(root, 'secret.json');
    const traversal = path.join('..', '..', 'secret');
    await expect(
      projectService.writePromptHistory(projectRoot, traversal, { history: ['pwned'] }),
    ).rejects.toThrow();
    expect(existsSync(victim)).toBe(false);
  });

  it('rejects separators and dot segments', async () => {
    for (const bad of ['../x', 'a/b', 'a\\b', '..', '.', 'foo/../bar']) {
      await expect(
        projectService.writePromptHistory(projectRoot, bad, { history: [] }),
      ).rejects.toThrow();
    }
  });

  it('rejects traversal reads instead of disguising them as empty histories', async () => {
    const victim = path.join(root, 'secret.json');
    await fs.writeFile(victim, JSON.stringify({ history: ['leak'] }), 'utf-8');
    await expect(projectService.readPromptHistory(projectRoot, path.join('..', '..', 'secret')))
      .rejects.toMatchObject({ code: 'INVALID_SESSION_ID' });
  });

  it('round-trips the reserved draft before any engine session exists', async () => {
    expect(await projectService.readPromptHistoryBySlug('project', '_new')).toEqual({ history: [] });
    await projectService.writePromptHistoryBySlug('project', '_new', { history: [], draft: 'not sent yet' });
    expect(await projectService.readPromptHistoryBySlug('project', '_new')).toEqual({ history: [], draft: 'not sent yet' });

    const sid = '11111111-2222-3333-4444-555555555555';
    await projectService.writePromptHistoryBySlug('project', sid, { history: ['first prompt'] });
    await projectService.writePromptHistoryBySlug('project', '_new', { history: [] });
    expect(await projectService.readPromptHistoryBySlug('project', '_new')).toEqual({ history: [] });
    expect(await projectService.readPromptHistoryBySlug('project', sid)).toEqual({ history: ['first prompt'] });
    expect(await fs.readdir(path.join(registryRoot, 'project'))).toEqual(['sessions-index.json']);
  });

  it('returns an empty history only when the sidecar does not exist', async () => {
    expect(await projectService.readPromptHistoryBySlug('project', 'not-created')).toEqual({ history: [] });
  });

  it.each(['_other', '_new/escape', '_new\\escape', '_new..'])('rejects unreserved or unsafe ID %s', async (sid) => {
    await expect(projectService.readPromptHistoryBySlug('project', sid)).rejects.toMatchObject({ code: 'INVALID_SESSION_ID' });
    await expect(projectService.writePromptHistoryBySlug('project', sid, { history: [] })).rejects.toMatchObject({ code: 'INVALID_SESSION_ID' });
  });

  it('preserves corrupt sidecar errors', async () => {
    await projectService.writePromptHistoryBySlug('project', '_new', { history: [] });
    await fs.writeFile(path.join(projectRoot, '.hammoc', 'prompt-history', '_new.json'), '{broken', 'utf-8');
    await expect(projectService.readPromptHistoryBySlug('project', '_new')).rejects.toBeInstanceOf(SyntaxError);
  });

  it('preserves filesystem read errors', async () => {
    vi.spyOn(fs, 'readFile').mockRejectedValueOnce(Object.assign(new Error('access denied'), { code: 'EACCES' }));
    await expect(projectService.readPromptHistory(projectRoot, '_new')).rejects.toMatchObject({ code: 'EACCES' });
  });

  // RU-01.2.1 v2 verify41 #52: the writer-lock card resent a refused message — the copy the
  // refusal saved as the conversation's draft leaves it, the way an open box takes it back.
  describe('takeResentFromDraftBySlug (RU-01.2.1 v2 verify41 #52)', () => {
    const sid = '11111111-2222-3333-4444-555555555555';
    const draftAfter = async (draft: string | undefined, resent: string) => {
      await projectService.writePromptHistoryBySlug('project', sid, { history: ['older prompt'], ...(draft !== undefined ? { draft } : {}) });
      await projectService.takeResentFromDraftBySlug('project', sid, resent);
      return projectService.readPromptHistoryBySlug('project', sid);
    };

    it('empties a draft that is the resent text, keeping the history', async () => {
      expect(await draftAfter('look at this', 'look at this')).toEqual({ history: ['older prompt'] });
    });

    it('takes the text off from below what was typed before, after a blank line', async () => {
      expect(await draftAfter('my notes\n\nlook at this', 'look at this')).toEqual({ history: ['older prompt'], draft: 'my notes' });
    });

    it('leaves a changed copy, other text and an empty draft alone', async () => {
      expect(await draftAfter('look at this, the left half', 'look at this')).toEqual({ history: ['older prompt'], draft: 'look at this, the left half' });
      expect(await draftAfter('something else', 'look at this')).toEqual({ history: ['older prompt'], draft: 'something else' });
      expect(await draftAfter(undefined, 'look at this')).toEqual({ history: ['older prompt'] });
      expect(await draftAfter('look at this', '')).toEqual({ history: ['older prompt'], draft: 'look at this' });
    });

    it('matches the draft as a box saves it (trimmed)', async () => {
      expect(await draftAfter('look at this', '  look at this\n')).toEqual({ history: ['older prompt'] });
    });

    it('a conversation without a saved draft gets no file', async () => {
      await projectService.takeResentFromDraftBySlug('project', sid, 'look at this');
      expect(existsSync(path.join(projectRoot, '.hammoc', 'prompt-history', `${sid}.json`))).toBe(false);
    });

    it('reports what it took out, and a refusal of the resend puts it back', async () => {
      await projectService.writePromptHistoryBySlug('project', sid, { history: ['older prompt'], draft: 'my notes\n\nlook at this' });
      const change = await projectService.takeResentFromDraftBySlug('project', sid, 'look at this');
      expect(change).toEqual({ before: 'my notes\n\nlook at this', after: 'my notes' });
      await projectService.putBackResentDraftBySlug('project', sid, change!);
      expect(await projectService.readPromptHistoryBySlug('project', sid)).toEqual({ history: ['older prompt'], draft: 'my notes\n\nlook at this' });
      expect(await projectService.takeResentFromDraftBySlug('project', sid, 'something else')).toBeNull();
    });

    it('puts back a draft that was emptied, but not over one a box saved since', async () => {
      await projectService.writePromptHistoryBySlug('project', sid, { history: [], draft: 'look at this' });
      const change = await projectService.takeResentFromDraftBySlug('project', sid, 'look at this');
      expect(change).toEqual({ before: 'look at this', after: '' });
      await projectService.putBackResentDraftBySlug('project', sid, change!);
      expect(await projectService.readPromptHistoryBySlug('project', sid)).toEqual({ history: [], draft: 'look at this' });

      await projectService.takeResentFromDraftBySlug('project', sid, 'look at this');
      await projectService.writePromptHistoryBySlug('project', sid, { history: [], draft: 'typed since' });
      await projectService.putBackResentDraftBySlug('project', sid, change!);
      expect(await projectService.readPromptHistoryBySlug('project', sid)).toEqual({ history: [], draft: 'typed since' });
    });

    it('a box save that lands while the draft is tidied is not lost to it', async () => {
      await projectService.writePromptHistoryBySlug('project', sid, { history: ['older prompt'], draft: 'look at this' });
      const tidy = projectService.takeResentFromDraftBySlug('project', sid, 'look at this');
      const save = projectService.writePromptHistoryBySlug('project', sid, { history: ['older prompt', 'newer prompt'], draft: 'typed meanwhile' });
      await Promise.all([tidy, save]);
      expect(await projectService.readPromptHistoryBySlug('project', sid)).toEqual({ history: ['older prompt', 'newer prompt'], draft: 'typed meanwhile' });
    });
  });

  it('distinguishes an unknown project from a corrupt project registration', async () => {
    await expect(projectService.readPromptHistoryBySlug('missing', '_new')).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' });
    await expect(projectService.writePromptHistoryBySlug('missing', '_new', { history: [] })).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' });
    await fs.writeFile(path.join(registryRoot, 'project', 'sessions-index.json'), '{broken', 'utf-8');
    await expect(projectService.readPromptHistoryBySlug('project', '_new')).rejects.toBeInstanceOf(SyntaxError);
    await expect(projectService.writePromptHistoryBySlug('project', '_new', { history: [] })).rejects.toBeInstanceOf(SyntaxError);
  });
});
