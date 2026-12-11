/**
 * RU-09.1.1 v2 verify45 new-A — one project's runner records under two slugs join into one
 * folder before the bundled tool renames it, and the join is taken back when the rename does
 * not happen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { joinRunnerRecords, runnerRecordsJoinProblem } from '../projectDirJoin.js';

let root: string;
const write = (rel: string, value: unknown) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
const read = (rel: string) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
/** Every file under the root with its content — the whole state, to compare before and after. */
const snapshot = () =>
  Object.fromEntries(
    (fs.readdirSync(root, { recursive: true }) as string[])
      .filter((rel) => fs.statSync(path.join(root, rel)).isFile())
      .map((rel) => [rel.split(path.sep).join('/'), JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'))]),
  );

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-join-'));
  write('old/inst-a/meta.json', { instanceId: 'inst-a' });
  write('old/session-locks.json', { s1: { instanceId: 'inst-a', memberInstanceId: 'inst-a' } });
  write('old/named-sessions.json', { both: 'older' });
  fs.utimesSync(path.join(root, 'old/named-sessions.json'), new Date(2026, 0, 1), new Date(2026, 0, 1));
  write('eng/inst-b/meta.json', { instanceId: 'inst-b' });
  write('eng/session-locks.json', { s2: { instanceId: 'inst-b', memberInstanceId: 'inst-b' } });
  write('eng/named-sessions.json', { both: 'newer', added: 'x' });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('joinRunnerRecords', () => {
  it('joins instances and tables into one folder, the later table winning a shared key', () => {
    expect(runnerRecordsJoinProblem('eng', 'old', root)).toBeNull();
    expect(joinRunnerRecords('eng', 'old', root)).toBeTypeOf('function');
    expect(fs.existsSync(path.join(root, 'eng'))).toBe(false);
    expect(fs.readdirSync(path.join(root, 'old')).sort()).toEqual(['inst-a', 'inst-b', 'named-sessions.json', 'session-locks.json']);
    expect(Object.keys(read('old/session-locks.json')).sort()).toEqual(['s1', 's2']);
    expect(read('old/named-sessions.json')).toEqual({ both: 'newer', added: 'x' });
  });

  it('its undo leaves both folders as they were', () => {
    const before = snapshot();
    joinRunnerRecords('eng', 'old', root)!();
    expect(snapshot()).toEqual(before);
  });

  it('refuses an instance both hold, or a table that cannot be read', () => {
    write('old/inst-b/meta.json', { instanceId: 'inst-b' });
    expect(runnerRecordsJoinProblem('eng', 'old', root)).toMatch(/inst-b/);
    expect(() => joinRunnerRecords('eng', 'old', root)).toThrow(/inst-b/);
    fs.rmSync(path.join(root, 'old/inst-b'), { recursive: true });
    fs.writeFileSync(path.join(root, 'old/session-locks.json'), '{ torn');
    expect(runnerRecordsJoinProblem('eng', 'old', root)).toMatch(/session-locks/);
  });

  // RU-09.1.1 v2 verify81 new-B: the problem names the entries as this platform writes paths.
  it('names the entries in the way with the platform separator', () => {
    write('old/inst-b/meta.json', { instanceId: 'inst-b' });
    const join = vi.spyOn(path, 'join').mockImplementation(path.posix.join);
    try {
      expect(runnerRecordsJoinProblem('eng', 'old', root)).toBe('script-runner/eng/inst-b and script-runner/old/inst-b both exist');
    } finally {
      join.mockRestore();
    }
  });

  it('has nothing to join when either folder is missing', () => {
    expect(joinRunnerRecords('eng', 'none', root)).toBeNull();
    expect(fs.existsSync(path.join(root, 'eng'))).toBe(true);
  });
});
