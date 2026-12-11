/**
 * RU-09.1.1 v2 #54 (docs/code-review/RU-09.1.1.verify66.v2.md): a resident engine that lived
 * through a move made outside Hammoc writes its last lines, as it closes, to the old slug — a
 * folder the move took away — and the move's undo then stops on it (BOTH_PATHS_EXIST). After
 * every close the relocation service carries those lines to where the conversation is now and
 * takes the raised folder away again. Real files under a temp home; the tool's journal listing
 * is faked (a journal without its file falls back to the summary's slug pair).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectRelocationService, type RelocationDeps } from '../projectRelocationService.js';
import type { AgentRepoMove, MoveSummary } from '../agentRepoMoveBundle.js';

const SID = '11111111-2222-3333-4444-555555555555';

let tmp: string;
let projects: string;
let moves: MoveSummary[];

function move(id: string, from: string, to: string, status: MoveSummary['status'] = 'done'): MoveSummary {
  return {
    id, from: `/p/${from}`, to: `/p/${to}`, fromEngine: null, toEngine: null, pathPairs: null, status,
    startedAt: null, finishedAt: null, undoneAt: null, slug: { from, to },
    backupBytes: 0, backupForgotten: false, undoable: true, interrupted: false,
  };
}

function service(): ProjectRelocationService {
  return new ProjectRelocationService({
    claudeProjectsDir: () => projects,
    homes: () => ({ home: tmp, codexHome: path.join(tmp, '.codex'), hammocHome: path.join(tmp, '.hammoc') }),
    loadTool: async () => ({ listMoves: async () => moves }) as unknown as AgentRepoMove,
  } as unknown as RelocationDeps);
}

const transcript = (slug: string) => path.join(projects, slug, `${SID}.jsonl`);

function write(slug: string, content: string): void {
  fs.mkdirSync(path.join(projects, slug), { recursive: true });
  fs.writeFileSync(transcript(slug), content);
}

const FAREWELL = '{"type":"last-prompt"}\n{"type":"cost-state"}\n';

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ru0911-54-'));
  projects = path.join(tmp, '.claude', 'projects');
  moves = [];
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('ProjectRelocationService.followClosedEngine (RU-09.1.1 v2 #54)', () => {
  it('a close into a slug a finished move took away joins the conversation where it went, and the raised folder goes', async () => {
    write('new-slug', '{"type":"user"}\n{"type":"assistant"}');
    write('old-slug', FAREWELL);
    moves = [move('j1', 'old-slug', 'new-slug')];
    await service().followClosedEngine('old-slug', SID);
    expect(fs.readFileSync(transcript('new-slug'), 'utf8')).toBe(`{"type":"user"}\n{"type":"assistant"}\n${FAREWELL}`);
    expect(fs.existsSync(path.join(projects, 'old-slug'))).toBe(false);
  });

  it('an undone move: an engine bound to the destination closes into it, and its lines go back to the origin', async () => {
    write('old-slug', '{"type":"user"}\n');
    write('new-slug', FAREWELL);
    moves = [move('j1', 'old-slug', 'new-slug', 'rolled-back')];
    await service().followClosedEngine('new-slug', SID);
    expect(fs.readFileSync(transcript('old-slug'), 'utf8')).toBe(`{"type":"user"}\n${FAREWELL}`);
    expect(fs.existsSync(path.join(projects, 'new-slug'))).toBe(false);
  });

  it('follows later moves to where the conversation is now', async () => {
    write('third-slug', '{"type":"user"}\n');
    write('old-slug', FAREWELL);
    moves = [move('j2', 'new-slug', 'third-slug'), move('j1', 'old-slug', 'new-slug')];
    await service().followClosedEngine('old-slug', SID);
    expect(fs.readFileSync(transcript('third-slug'), 'utf8')).toBe(`{"type":"user"}\n${FAREWELL}`);
    expect(fs.existsSync(path.join(projects, 'old-slug'))).toBe(false);
  });

  it('a folder with something else in it stays; only the engine\'s lines leave it', async () => {
    write('new-slug', '{"type":"user"}\n');
    write('old-slug', FAREWELL);
    fs.writeFileSync(path.join(projects, 'old-slug', 'other.jsonl'), '{}\n');
    moves = [move('j1', 'old-slug', 'new-slug')];
    await service().followClosedEngine('old-slug', SID);
    expect(fs.readFileSync(transcript('new-slug'), 'utf8')).toBe(`{"type":"user"}\n${FAREWELL}`);
    expect(fs.existsSync(transcript('old-slug'))).toBe(false);
    expect(fs.existsSync(path.join(projects, 'old-slug', 'other.jsonl'))).toBe(true);
  });

  it('an ordinary close — no move, a move still going, a move whose place holds no conversation — is left as it is', async () => {
    write('old-slug', `{"type":"user"}\n${FAREWELL}`);
    await service().followClosedEngine('old-slug', SID);
    moves = [move('j1', 'old-slug', 'new-slug', 'in-progress')];
    write('new-slug', '{"type":"user"}\n');
    await service().followClosedEngine('old-slug', SID);
    moves = [move('j1', 'old-slug', 'gone-slug')];
    await service().followClosedEngine('old-slug', SID);
    expect(fs.readFileSync(transcript('old-slug'), 'utf8')).toBe(`{"type":"user"}\n${FAREWELL}`);
    expect(fs.readFileSync(transcript('new-slug'), 'utf8')).toBe('{"type":"user"}\n');
  });

  // RU-02 v2 verify9 #10: the joined lines are the close's housekeeping, not conversation.
  it('joined housekeeping lines keep the conversation\'s last activity; a timestamped record among them does not', async () => {
    const old = new Date('2026-01-05T10:00:00.000Z');
    write('new-slug', '{"type":"user","timestamp":"2026-01-05T10:00:00.000Z"}\n');
    fs.utimesSync(transcript('new-slug'), old, old);
    write('old-slug', FAREWELL);
    moves = [move('j1', 'old-slug', 'new-slug')];
    await service().followClosedEngine('old-slug', SID);
    expect(fs.readFileSync(transcript('new-slug'), 'utf8')).toContain('"cost-state"');
    expect(fs.statSync(transcript('new-slug')).mtime.getTime()).toBe(old.getTime());

    write('old-slug', '{"type":"assistant","timestamp":"2026-12-10T10:00:00.000Z"}\n{"type":"cost-state"}\n');
    await service().followClosedEngine('old-slug', SID);
    expect(fs.statSync(transcript('new-slug')).mtime.getTime()).toBeGreaterThan(old.getTime());
  });

  it('a slug moved back to where it was (a later move home) keeps its own transcript', async () => {
    write('old-slug', `{"type":"user"}\n${FAREWELL}`);
    moves = [move('j2', 'new-slug', 'old-slug'), move('j1', 'old-slug', 'new-slug')];
    await service().followClosedEngine('old-slug', SID);
    expect(fs.readFileSync(transcript('old-slug'), 'utf8')).toBe(`{"type":"user"}\n${FAREWELL}`);
  });
});
