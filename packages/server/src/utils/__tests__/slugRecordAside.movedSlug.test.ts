/**
 * RU-15.1 v2 #13 (the calling project's move) — a runner interjection record keeps only the
 * calling project's slug; when that project moves, the move journal takes the slug to the
 * project's slug now — among the slugs another path's move may have taken it to, since a slug
 * cannot tell them apart (verify7). The journal is faked here: its moves are what
 * agent-repo-move lists.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'path';

const moves = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../../services/agentRepoMoveBundle.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentRepoMoveBundle.js')>()),
  loadAgentRepoMove: async () => ({ listMoves: async () => [...moves].reverse() }), // newest first
}));

const { whereMovesMayHaveTakenSlug } = await import('../slugRecordAside.js');
const { encodeClaudeProjectSlug } = await import('../claudeProjectSlug.js');

const base = path.resolve('/ru151-moves');
const at = (...parts: string[]) => path.join(base, ...parts);
const slugOf = (p: string) => encodeClaudeProjectSlug(p);
let clock = 0;
const done = (from: string, to: string) => {
  clock += 1000;
  moves.push({ from, to, status: 'done', finishedAt: new Date(clock).toISOString(), undoneAt: null });
};

beforeEach(() => {
  moves.length = 0;
  clock = Date.parse('2026-11-01T00:00:00Z');
});

describe('whereMovesMayHaveTakenSlug', () => {
  it('follows a moved project, then a later move of the folder holding it', async () => {
    done(at('a'), at('b'));
    done(at(), path.resolve('/ru151-elsewhere'));
    expect(await whereMovesMayHaveTakenSlug(slugOf(at('a')))).toEqual([
      slugOf(path.resolve('/ru151-elsewhere', 'b')),
      slugOf(at('b')),
      slugOf(path.resolve('/ru151-elsewhere', 'a')),
    ]);
  });

  it('takes a project inside a moved folder along with it', async () => {
    done(at('parent'), at('moved'));
    expect(await whereMovesMayHaveTakenSlug(slugOf(at('parent', 'app')))).toEqual([slugOf(at('moved', 'app'))]);
  });

  it('an undone move brings the slug back — only the slug it left stays a candidate', async () => {
    clock += 1000;
    moves.push({ from: at('a'), to: at('b'), status: 'rolled-back', finishedAt: new Date(clock).toISOString(), undoneAt: new Date(clock + 500).toISOString() });
    expect(await whereMovesMayHaveTakenSlug(slugOf(at('a')))).toEqual([slugOf(at('b'))]);
  });

  it('a slug no move touched, and a move that never finished, prove nothing', async () => {
    done(at('other'), at('b'));
    moves.push({ from: at('a'), to: at('c'), status: 'in-progress', finishedAt: null, undoneAt: null });
    expect(await whereMovesMayHaveTakenSlug(slugOf(at('a')))).toEqual([]);
  });

  // verify7 ⓐ: `…app`'s slug is a prefix of `…app-v2`'s — the sibling's move is not app-v2's.
  it("a sibling whose name the project's extends moved first — the project's own later move is still reached", async () => {
    done(at('app'), path.resolve('/ru151-elsewhere', 'app'));
    done(at('app-v2'), path.resolve('/ru151-new', 'app-v2'));
    expect(await whereMovesMayHaveTakenSlug(slugOf(at('app-v2')))).toContain(slugOf(path.resolve('/ru151-new', 'app-v2')));
  });

  // verify7 ⓑ: a move made before a new project took the emptied path matches that project's slug.
  it("a path emptied by an earlier move and taken by a new project — the new project's move is still reached", async () => {
    done(at('a'), at('b'));
    done(at('a'), at('c'));
    expect(await whereMovesMayHaveTakenSlug(slugOf(at('a')))).toContain(slugOf(at('c')));
  });
});
