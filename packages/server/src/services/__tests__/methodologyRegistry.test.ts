/**
 * Unit tests for the methodology detection registry (Epic 43, Story 43.1)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs/promises';
import {
  detectMethodology,
  detectMethodologies,
  scanMethodologyMarkers,
  resolveMethodology,
  getMethodologyBundleDir,
  getMethodologyOwnedPaths,
  isMethodologyOwnedPath,
  methodologyOwningPath,
  METHODOLOGY_DETECTION_REGISTRY,
} from '../methodologyRegistry.js';

// Mock fs/promises (same pattern as projectService tests)
vi.mock('fs/promises');
const mockFs = vi.mocked(fs);

describe('methodologyRegistry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('detectMethodology', () => {
    it.each([
      ['.bmad-core', 'bmad'],
      ['.grovespec', 'grovespec'],
      ['.weavedoc', 'weavedoc'],
    ])('maps the %s marker directory to methodology %s', async (marker, expected) => {
      mockFs.stat.mockImplementation(async (filePath) => {
        if (filePath.toString().includes(marker)) {
          return { isDirectory: () => true } as import('fs').Stats;
        }
        throw new Error('ENOENT');
      });

      expect(await detectMethodology('/proj')).toBe(expected);
    });

    it('returns none when no marker directory is present', async () => {
      mockFs.stat.mockRejectedValue(new Error('ENOENT'));

      expect(await detectMethodology('/proj')).toBe('none');
    });

    it('returns none when a marker exists as a file, not a directory', async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => false } as import('fs').Stats);

      expect(await detectMethodology('/proj')).toBe('none');
    });

    it('picks the first registry entry when multiple markers coexist', async () => {
      // Every marker present as a directory → registration order (.bmad-core first) wins
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      expect(await detectMethodology('/proj')).toBe('bmad');
    });

    it('respects registry order when the first-listed marker is absent', async () => {
      // .bmad-core absent, .grovespec + .weavedoc present → .grovespec (earlier) wins
      mockFs.stat.mockImplementation(async (filePath) => {
        if (filePath.toString().includes('.bmad-core')) {
          throw new Error('ENOENT');
        }
        return { isDirectory: () => true } as import('fs').Stats;
      });

      expect(await detectMethodology('/proj')).toBe('grovespec');
    });
  });

  describe('scanMethodologyMarkers (RU-04.1 #35)', () => {
    it('separates a marker it could not check from an absent one', async () => {
      mockFs.stat.mockImplementation(async (filePath) => {
        const p = filePath.toString();
        if (p.includes('.bmad-core')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        if (p.includes('.grovespec')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' });
      });

      expect(await scanMethodologyMarkers('/proj')).toEqual({ found: [], unreadable: ['bmad'] });
      // Detection itself stays fail-open: no throw, still 'none'.
      expect(await detectMethodology('/proj')).toBe('none');
    });

    it('reports present markers in registry order alongside unreadable ones', async () => {
      mockFs.stat.mockImplementation(async (filePath) => {
        if (filePath.toString().includes('.grovespec')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        return { isDirectory: () => true } as import('fs').Stats;
      });

      expect(await scanMethodologyMarkers('/proj')).toEqual({ found: ['bmad', 'weavedoc'], unreadable: ['grovespec'] });
    });
  });

  describe('detectMethodologies (Story 48.3)', () => {
    it('lists every present marker in registration order', async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      // Order is the contract: [0] is what detectMethodology would return.
      expect(await detectMethodologies('/proj')).toEqual(['bmad', 'grovespec', 'weavedoc']);
    });

    it('skips an absent marker and preserves the order of the rest', async () => {
      mockFs.stat.mockImplementation(async (filePath) => {
        if (filePath.toString().includes('.bmad-core')) {
          throw new Error('ENOENT');
        }
        return { isDirectory: () => true } as import('fs').Stats;
      });

      expect(await detectMethodologies('/proj')).toEqual(['grovespec', 'weavedoc']);
    });

    it('returns an empty array when no marker is present (never a none element)', async () => {
      mockFs.stat.mockRejectedValue(new Error('ENOENT'));

      expect(await detectMethodologies('/proj')).toEqual([]);
    });

    it('excludes markers that exist as files rather than directories', async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => false } as import('fs').Stats);

      expect(await detectMethodologies('/proj')).toEqual([]);
    });

    it('returns a single-element array for a normal single-marker project', async () => {
      mockFs.stat.mockImplementation(async (filePath) => {
        if (filePath.toString().includes('.grovespec')) {
          return { isDirectory: () => true } as import('fs').Stats;
        }
        throw new Error('ENOENT');
      });

      expect(await detectMethodologies('/proj')).toEqual(['grovespec']);
    });

    it('agrees with detectMethodology on the active value', async () => {
      mockFs.stat.mockImplementation(async (filePath) => {
        if (filePath.toString().includes('.bmad-core')) {
          throw new Error('ENOENT');
        }
        return { isDirectory: () => true } as import('fs').Stats;
      });

      const all = await detectMethodologies('/proj');
      expect(all[0]).toBe(await detectMethodology('/proj'));
    });
  });

  describe('resolveMethodology', () => {
    it('uses disk detection when no override is set', async () => {
      mockFs.stat.mockImplementation(async (filePath) => {
        if (filePath.toString().includes('.bmad-core')) {
          return { isDirectory: () => true } as import('fs').Stats;
        }
        throw new Error('ENOENT');
      });

      expect(await resolveMethodology('/proj', {})).toBe('bmad');
    });

    it('override wins over disk detection', async () => {
      // Disk would detect bmad, but the override takes precedence
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      expect(await resolveMethodology('/proj', { methodologyOverride: 'grovespec' })).toBe(
        'grovespec',
      );
    });

    it("override 'none' forces none even when a marker directory is present", async () => {
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      expect(await resolveMethodology('/proj', { methodologyOverride: 'none' })).toBe('none');
    });

    it('falls back to none when neither override nor marker is present', async () => {
      mockFs.stat.mockRejectedValue(new Error('ENOENT'));

      expect(await resolveMethodology('/proj', {})).toBe('none');
    });

    it('ignores a hand-edited INVALID override and falls back to disk detection', async () => {
      // The API write path validates + deletes-on-null, but settings.json can be
      // hand-edited: null / arbitrary strings must not leak into the wire
      // contract as ProjectInfo.methodology.
      mockFs.stat.mockImplementation(async (filePath) => {
        if (filePath.toString().includes('.bmad-core')) {
          return { isDirectory: () => true } as import('fs').Stats;
        }
        throw new Error('ENOENT');
      });

      expect(
        await resolveMethodology('/proj', {
          methodologyOverride: null as unknown as undefined,
        }),
      ).toBe('bmad');
      expect(
        await resolveMethodology('/proj', {
          methodologyOverride: 'martian-method' as unknown as undefined,
        }),
      ).toBe('bmad');
    });
  });

  describe('METHODOLOGY_DETECTION_REGISTRY', () => {
    it('is ordered and does not register the none fallback', () => {
      expect(METHODOLOGY_DETECTION_REGISTRY.map((r) => r.methodology)).toEqual([
        'bmad',
        'grovespec',
        'weavedoc',
      ]);
      expect(
        METHODOLOGY_DETECTION_REGISTRY.some((r) => (r.methodology as string) === 'none'),
      ).toBe(false);
    });

    it('carries a bundleDir for every entry, with the bmad marker≠bundleDir asymmetry (Story 43.4)', () => {
      // The bmad marker (.bmad-core) differs from its bundle directory (bmad-method)
      // — the very asymmetry that forces an explicit bundleDir field.
      expect(METHODOLOGY_DETECTION_REGISTRY.map((r) => r.bundleDir)).toEqual([
        'bmad-method',
        'grovespec',
        'weavedoc',
      ]);
      const bmad = METHODOLOGY_DETECTION_REGISTRY.find((r) => r.methodology === 'bmad')!;
      expect(bmad.marker).toBe('.bmad-core');
      expect(bmad.bundleDir).toBe('bmad-method');
      expect(bmad.marker).not.toBe(bmad.bundleDir);
    });
  });

  describe('getMethodologyBundleDir', () => {
    it.each([
      ['bmad', 'bmad-method'],
      ['grovespec', 'grovespec'],
      ['weavedoc', 'weavedoc'],
    ] as const)('maps %s to bundle dir %s', (methodology, bundleDir) => {
      expect(getMethodologyBundleDir(methodology)).toBe(bundleDir);
    });

    it('returns undefined for none', () => {
      expect(getMethodologyBundleDir('none')).toBeUndefined();
    });

    it('returns undefined for an unregistered value', () => {
      expect(getMethodologyBundleDir('unknown' as never)).toBeUndefined();
    });
  });

  describe('getMethodologyOwnedPaths (Story 43.5)', () => {
    it('returns [marker, ...ownedPaths] for bmad (marker is the first owned path)', () => {
      // `.agents/skills/bmad-*` is the Codex bridge: one generated SKILL.md
      // wrapper per slash command, installed by the bundle — a transition must
      // archive them with the command tree they mirror.
      expect(getMethodologyOwnedPaths('bmad')).toEqual([
        '.bmad-core',
        '.claude/commands/BMad',
        '.agents/skills/bmad-*',
      ]);
    });

    it('returns marker + BOTH harness skill subtrees for grovespec/weavedoc (dual-harness bundles)', () => {
      // `.agents/skills` is Codex's project discovery root — the dual-harness
      // bundles (grovespec 0.26.0 · weavedoc 0.7.12) install the same skills
      // there byte-identically, so a transition must archive both trees.
      expect(getMethodologyOwnedPaths('grovespec')).toEqual([
        '.grovespec',
        '.claude/skills/grovespec-*',
        '.agents/skills/grovespec-*',
      ]);
      expect(getMethodologyOwnedPaths('weavedoc')).toEqual([
        '.weavedoc',
        '.claude/skills/weavedoc-*',
        '.agents/skills/weavedoc-*',
      ]);
    });

    it('does not duplicate the marker inside the ownedPaths field (single source of truth)', () => {
      // The registry field holds ONLY the additional paths; the marker appears once.
      const bmad = METHODOLOGY_DETECTION_REGISTRY.find((r) => r.methodology === 'bmad')!;
      expect(bmad.ownedPaths).toEqual(['.claude/commands/BMad', '.agents/skills/bmad-*']);
      expect(bmad.ownedPaths).not.toContain(bmad.marker);
      expect(getMethodologyOwnedPaths('bmad')[0]).toBe(bmad.marker);
    });

    it('returns [] for none and unregistered values', () => {
      expect(getMethodologyOwnedPaths('none')).toEqual([]);
      expect(getMethodologyOwnedPaths('unknown' as never)).toEqual([]);
    });
  });

  // RU-10.2.1 v2 verify7: the transition's ownership rule, moved here so the
  // harness bundle tells methodology files from user assets by the same rule.
  describe('isMethodologyOwnedPath', () => {
    it('matches a literal owned path and everything under it, not a sibling with the same prefix', () => {
      expect(isMethodologyOwnedPath('.claude/commands/BMad', ['.claude/commands/BMad'])).toBe(true);
      expect(isMethodologyOwnedPath('.claude/commands/BMad/agents/sm.md', ['.claude/commands/BMad'])).toBe(true);
      expect(isMethodologyOwnedPath('.claude/commands/BMadX/a.md', ['.claude/commands/BMad'])).toBe(false);
    });

    it('matches a glob owned path within one segment only, with either separator', () => {
      expect(isMethodologyOwnedPath('.claude/skills/grovespec-plan', ['.claude/skills/grovespec-*'])).toBe(true);
      expect(isMethodologyOwnedPath('.claude\\skills\\grovespec-plan', ['.claude/skills/grovespec-*'])).toBe(true);
      expect(isMethodologyOwnedPath('.claude/skills/grovespec-plan/SKILL.md', ['.claude/skills/grovespec-*'])).toBe(false);
      expect(isMethodologyOwnedPath('.claude/skills/my-grovespec-x', ['.claude/skills/grovespec-*'])).toBe(false);
    });
  });

  describe('methodologyOwningPath', () => {
    it('names the registered methodology owning a path, whatever is on disk', () => {
      expect(methodologyOwningPath('.claude/commands/BMad/tasks/create-doc.md')).toBe('bmad');
      expect(methodologyOwningPath('.agents/skills/bmad-sm')).toBe('bmad');
      expect(methodologyOwningPath('.claude/skills/grovespec-plan')).toBe('grovespec');
      expect(methodologyOwningPath('.claude/skills/weavedoc-ask')).toBe('weavedoc');
      expect(methodologyOwningPath('.bmad-core/core-config.yaml')).toBe('bmad');
    });

    it('returns undefined for user assets', () => {
      expect(methodologyOwningPath('.claude/commands/review.md')).toBeUndefined();
      expect(methodologyOwningPath('.claude/skills/foo')).toBeUndefined();
      expect(methodologyOwningPath('.claude/agents/dev.md')).toBeUndefined();
    });
  });
});
