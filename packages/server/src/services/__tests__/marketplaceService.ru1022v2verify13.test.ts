/**
 * RU-10.2.2 v2 #28 (verify13 신규-A) — a known_marketplaces.json that exists but cannot be
 * read as the registry (bad JSON, not an object) still yields an empty catalog, but flagged
 * with `registryWarning` so the panel does not read it as "no marketplaces registered".
 * An absent or blank file stays a plain empty catalog; a readable one carries no flag.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { marketplaceService } from '../marketplaceService.js';
import { projectService } from '../projectService.js';

describe('RU-10.2.2 v2 #28 — unreadable marketplace registry is signalled', () => {
  let tmpHome: string;
  const registry = () => path.join(tmpHome, 'plugins', 'known_marketplaces.json');
  const writeRegistry = async (text: string) => {
    await fs.mkdir(path.dirname(registry()), { recursive: true });
    await fs.writeFile(registry(), text, 'utf-8');
  };

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'mkt-ru1022v13-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpHome);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('broken JSON → parseError, empty lists', async () => {
    await writeRegistry('{ broken');
    expect(await marketplaceService.listCatalog('slug')).toEqual({
      marketplaces: [], entries: [], errors: [], registryWarning: { reason: 'parseError' },
    });
  });

  it.each(['null', '[]', '"text"', '3'])('valid JSON that is not an object (%s) → unexpectedShape', async (text) => {
    await writeRegistry(text);
    const res = await marketplaceService.listCatalog('slug');
    expect(res.registryWarning).toEqual({ reason: 'unexpectedShape' });
    expect(res.marketplaces).toEqual([]);
  });

  it('absent file → empty catalog, no warning', async () => {
    const res = await marketplaceService.listCatalog('slug');
    expect(res).toEqual({ marketplaces: [], entries: [], errors: [] });
  });

  it('blank file → no markets, no warning', async () => {
    await writeRegistry('  \n');
    const res = await marketplaceService.listCatalog('slug');
    expect(res.registryWarning).toBeUndefined();
    expect(res.marketplaces).toEqual([]);
  });

  it('readable registry → its markets, no warning', async () => {
    await writeRegistry(JSON.stringify({ m: { source: { source: 'github', repo: 'o/m' } } }));
    const manifest = path.join(tmpHome, 'plugins', 'marketplaces', 'm', '.claude-plugin', 'marketplace.json');
    await fs.mkdir(path.dirname(manifest), { recursive: true });
    await fs.writeFile(manifest, JSON.stringify({ plugins: [{ name: 'p', source: './plugins/p' }] }), 'utf-8');
    const res = await marketplaceService.listCatalog('slug');
    expect(res.registryWarning).toBeUndefined();
    expect(res.marketplaces).toEqual(['m']);
    expect(res.entries.map((e) => e.key)).toEqual(['p@m']);
  });
});
