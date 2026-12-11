import { describe, expect, it } from 'vitest';
import {
  HAMMOC_TOOL_BUNDLES,
  HAMMOC_TOOL_BUNDLE_IDS,
  isHammocToolSelection,
  matchHammocToolPreset,
  normalizeHammocToolSelection,
  resolveHammocToolSelection,
} from '../constants/hammocToolBundles.js';

const DAILY = HAMMOC_TOOL_BUNDLES.filter((b) => b.group === 'daily').map((b) => b.id);

describe('Story 61.2 — Hammoc tool bundle definitions', () => {
  it('defines the 15 SM-decision-1 bundles in card order, 10 daily then 5 admin', () => {
    expect(HAMMOC_TOOL_BUNDLE_IDS).toEqual([
      'status-read', 'delegate', 'runner', 'schedule', 'snippet', 'backup', 'project-create-move',
      'board', 'session-tidy', 'methodology-read',
      'conversation-flow', 'project-admin', 'git-read', 'settings', 'harness',
    ]);
    expect(DAILY).toHaveLength(10);
    expect(new Set(HAMMOC_TOOL_BUNDLE_IDS).size).toBe(15);
  });

  it('Story 61.13: the methodology-read bundle is tagged a change too (it carries the dashboard action run)', () => {
    expect(HAMMOC_TOOL_BUNDLES.find((b) => b.id === 'methodology-read')?.tags).toEqual(['read', 'change']);
  });
});

describe('Story 61.2 — selection shape', () => {
  it.each([
    [{ preset: 'all' }, true],
    [{ preset: 'standard' }, true],
    [{ preset: 'off' }, true],
    [{ preset: 'custom', bundles: ['runner'], allowIrreversible: false }, true],
    [{ preset: 'custom', bundles: ['not-defined'], allowIrreversible: true }, true],
    [{ preset: 'custom', bundles: [], allowIrreversible: false }, true],
    [{ preset: 'custom', bundles: ['runner'] }, false],
    [{ preset: 'custom', allowIrreversible: false }, false],
    [{ preset: 'custom', bundles: [1], allowIrreversible: false }, false],
    [{ preset: 'custom', bundles: [''], allowIrreversible: false }, false],
    [{ preset: 'everything' }, false],
    [{}, false],
    [null, false],
    ['all', false],
    [['all'], false],
  ])('%j → %s', (value, ok) => {
    expect(isHammocToolSelection(value)).toBe(ok);
  });

  it('drops extra keys and duplicate ids', () => {
    expect(normalizeHammocToolSelection({ preset: 'all', bundles: ['x'] })).toEqual({ preset: 'all' });
    expect(normalizeHammocToolSelection({ preset: 'custom', bundles: ['runner', 'runner'], allowIrreversible: true, x: 1 }))
      .toEqual({ preset: 'custom', bundles: ['runner'], allowIrreversible: true });
  });
});

describe('Story 61.2 — resolveHammocToolSelection', () => {
  it('expands each preset', () => {
    expect(resolveHammocToolSelection({ preset: 'all' }, undefined)).toEqual({
      preset: 'all', bundles: [...HAMMOC_TOOL_BUNDLE_IDS], allowIrreversible: true, source: 'project',
    });
    expect(resolveHammocToolSelection({ preset: 'standard' }, undefined)).toEqual({
      preset: 'standard', bundles: DAILY, allowIrreversible: false, source: 'project',
    });
    expect(resolveHammocToolSelection({ preset: 'off' }, undefined)).toEqual({
      preset: 'off', bundles: [], allowIrreversible: false, source: 'project',
    });
  });

  it('custom keeps definition order and ignores unknown ids', () => {
    const r = resolveHammocToolSelection({ preset: 'custom', bundles: ['backup', 'gone', 'runner'], allowIrreversible: true }, undefined);
    expect(r).toEqual({ preset: 'custom', bundles: ['runner', 'backup'], allowIrreversible: true, source: 'project' });
  });

  it.each([
    // project, global, expected preset, expected source
    [undefined, undefined, 'standard', 'default'],
    [undefined, { preset: 'off' }, 'off', 'global'],
    [{ preset: 'all' }, { preset: 'off' }, 'all', 'project'],
    [{ preset: 'bogus' }, { preset: 'off' }, 'off', 'global'],
    [{ preset: 'bogus' }, { preset: 'bogus' }, 'standard', 'default'],
    [null, { preset: 'all' }, 'all', 'global'],
    [{ preset: 'custom', bundles: 'runner', allowIrreversible: false }, undefined, 'standard', 'default'],
  ])('project %j × global %j → %s (%s)', (project, global, preset, source) => {
    const r = resolveHammocToolSelection(project, global);
    expect(r.preset).toBe(preset);
    expect(r.source).toBe(source);
  });

  it('a custom list equal to a preset shows as that preset', () => {
    expect(resolveHammocToolSelection({ preset: 'custom', bundles: DAILY, allowIrreversible: false }, undefined).preset).toBe('standard');
    expect(resolveHammocToolSelection({ preset: 'custom', bundles: [...HAMMOC_TOOL_BUNDLE_IDS], allowIrreversible: true }, undefined).preset).toBe('all');
    expect(resolveHammocToolSelection({ preset: 'custom', bundles: [], allowIrreversible: true }, undefined).preset).toBe('off');
  });
});

describe('Story 61.2 — matchHammocToolPreset', () => {
  it('needs the switch to match all / standard', () => {
    expect(matchHammocToolPreset(HAMMOC_TOOL_BUNDLE_IDS, true)).toBe('all');
    expect(matchHammocToolPreset(HAMMOC_TOOL_BUNDLE_IDS, false)).toBe('custom');
    expect(matchHammocToolPreset(DAILY, false)).toBe('standard');
    expect(matchHammocToolPreset(DAILY, true)).toBe('custom');
    expect(matchHammocToolPreset(DAILY.slice(1), false)).toBe('custom');
  });

  it('ignores unknown ids and treats no bundles as off', () => {
    expect(matchHammocToolPreset([...DAILY, 'gone'], false)).toBe('standard');
    expect(matchHammocToolPreset(['gone'], true)).toBe('off');
    expect(matchHammocToolPreset([], false)).toBe('off');
  });
});
