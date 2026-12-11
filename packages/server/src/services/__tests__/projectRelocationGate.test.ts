/**
 * Story BS-35: the relocation window and the unfinished-move set.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { relocationGate } from '../projectRelocationGate.js';

const FROM = path.resolve('/repo/proj');
const TO = path.resolve('/moved/proj');

afterEach(() => relocationGate.resetForTests());

describe('relocationGate', () => {
  it('blocks nothing while no move is running', () => {
    expect(relocationGate.isActive()).toBe(false);
    expect(relocationGate.blocksSlug('D--repo-proj')).toBe(false);
    expect(relocationGate.blocksPath(FROM)).toBe(false);
  });

  it('blocks both slugs and both folders (and what is inside them), one move at a time', () => {
    expect(relocationGate.enter({ relocationId: 'r1', slugs: ['D--repo-proj', 'D--moved-proj'], paths: [FROM, TO] })).toBe(true);
    expect(relocationGate.enter({ relocationId: 'r2', slugs: ['x'], paths: [] })).toBe(false);
    expect(relocationGate.currentId()).toBe('r1');
    expect(relocationGate.blocksSlug('D--repo-proj')).toBe(true);
    expect(relocationGate.blocksSlug('D--moved-proj')).toBe(true);
    expect(relocationGate.blocksSlug('D--repo-other')).toBe(false);
    expect(relocationGate.blocksPath(path.join(FROM, 'src', 'a.ts'))).toBe(true);
    expect(relocationGate.blocksPath(TO)).toBe(true);
    expect(relocationGate.blocksPath(`${FROM}2`)).toBe(false); // a sibling with a longer name
    expect(relocationGate.blocksPath(path.dirname(FROM))).toBe(false);
    relocationGate.extend('r1', ['D--late-slug']);
    expect(relocationGate.blocksSlug('D--late-slug')).toBe(true);
    relocationGate.exit('r2'); // not the holder — no-op
    expect(relocationGate.isActive()).toBe(true);
    relocationGate.exit('r1');
    expect(relocationGate.isActive()).toBe(false);
  });

  it.runIf(process.platform === 'win32')('compares Windows slugs and paths case-insensitively', () => {
    relocationGate.enter({ relocationId: 'r', slugs: ['D--repo-proj'], paths: ['D:\\repo\\proj'] });
    expect(relocationGate.blocksSlug('d--repo-proj')).toBe(true);
    expect(relocationGate.blocksPath('d:\\Repo\\PROJ\\x')).toBe(true);
  });

  it('keeps unfinished journals per journal, judged as a union of slugs', async () => {
    relocationGate.markUnfinished('j1', 'A', 'B');
    relocationGate.markUnfinished('j2', 'B', 'C');
    expect(relocationGate.isUnfinishedSlug('B')).toBe(true);
    expect(relocationGate.unfinishedFor('B').sort()).toEqual(['j1', 'j2']);
    expect(relocationGate.unfinishedFor('B', 'j1')).toEqual(['j2']);
    relocationGate.clearUnfinished('j1');
    expect(relocationGate.isUnfinishedSlug('A')).toBe(false);
    expect(relocationGate.isUnfinishedSlug('C')).toBe(true);
    // the unfinished set never blocks the window's entry points
    expect(relocationGate.blocksSlug('C')).toBe(false);
    // RU-09.1.1 v2 #55 new-inside: the projects inside the moving one are held too (whole slugs only)
    relocationGate.markUnfinished('j3', 'D', 'E', [{ from: 'D-in', to: 'E-in' }]);
    expect([relocationGate.isUnfinishedSlug('D-in'), relocationGate.isUnfinishedSlug('E-in'), relocationGate.isUnfinishedSlug('D-i')]).toEqual([true, true, false]);
    expect(relocationGate.unfinishedFor('E-in')).toEqual(['j3']);
    expect(relocationGate.unfinishedJournals().find((j) => j.journalId === 'j3')).toEqual({ journalId: 'j3', fromSlug: 'D', toSlug: 'E' });
    // verify84 #72: each pair is one project's two names — the other name of either end, of an inside project too
    expect([relocationGate.otherNamesOf('E-in'), relocationGate.otherNamesOf('D'), relocationGate.otherNamesOf('B').sort()]).toEqual([['D-in'], ['E'], ['C']]);

    const refresher = vi.fn(async () => {});
    relocationGate.setUnfinishedRefresher(refresher);
    await relocationGate.refreshUnfinished();
    expect(refresher).toHaveBeenCalledTimes(1);
    // #55: read with nothing recorded too — a move left unfinished outside Hammoc joins from there
    relocationGate.resetForTests();
    relocationGate.setUnfinishedRefresher(refresher);
    await relocationGate.refreshUnfinished();
    expect(refresher).toHaveBeenCalledTimes(2);
  });

  // RU-09.1.1 v2 #43: the folder that moves is one folder under every spelling.
  describe('a folder reached through a link', () => {
    let base: string;
    let place: string;
    let via: string;

    beforeEach(() => {
      base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-link-')));
      place = path.join(base, 'place');
      via = path.join(base, 'via');
      fs.mkdirSync(path.join(place, 'Parent', 'App'), { recursive: true });
      fs.symlinkSync(place, via, 'junction');
    });
    afterEach(() => {
      fs.rmSync(via, { force: true, recursive: false });
      fs.rmSync(base, { recursive: true, force: true });
    });

    it('a root spelled through a link holds the real path', () => {
      relocationGate.enter({ relocationId: 'r1', slugs: [], paths: [path.join(via, 'Parent')] });
      expect(relocationGate.blocksPath(path.join(place, 'Parent', 'App'))).toBe(true);
      expect(relocationGate.overlapsPath(place)).toBe(true);
      expect(relocationGate.blocksPath(path.join(place, 'Other'))).toBe(false);
    });

    it('a real root holds what is read through a link', () => {
      relocationGate.enter({ relocationId: 'r1', slugs: [], paths: [path.join(place, 'Parent')] });
      expect(relocationGate.blocksPath(path.join(via, 'Parent', 'App'))).toBe(true);
      expect(relocationGate.overlapsPath(via)).toBe(true);
      expect(relocationGate.blocksPath(path.join(via, 'Other'))).toBe(false);
    });

    it('the move of a link itself holds the link, not the folder it leads to', () => {
      relocationGate.enter({ relocationId: 'r1', slugs: [], paths: [via] });
      expect(relocationGate.blocksPath(path.join(via, 'Parent'))).toBe(true);
      expect(relocationGate.blocksPath(path.join(place, 'Parent'))).toBe(false);
    });
  });
});
