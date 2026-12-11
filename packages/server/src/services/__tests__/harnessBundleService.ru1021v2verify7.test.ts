/**
 * RU-10.2.1 v2 verify7 new-A (owner answer Q16 ⓐ): the harness bundle leaves
 * out the paths a methodology installs and manages — BMad's command mirror
 * (`.claude/commands/BMad/**`), GroveSpec / WeaveDoc skills
 * (`.claude/skills/grovespec-*`, `weavedoc-*`). The export does not collect
 * them, and the import — for bundles made before this fix or by hand — keeps
 * them out of the preview rows (reported apart) and never writes them, whatever
 * action the request carries. The ownership rule is the methodology registry's,
 * the same one the methodology transition archives by.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import JSZip from 'jszip';
import { harnessBundleService } from '../harnessBundleService.js';
import { projectService } from '../projectService.js';
import { harnessPluginService } from '../harnessPluginService.js';
import type { BundleItem, BundleManifest, ImportItemAction } from '@hammoc/shared';

describe('harnessBundleService — RU-10.2.1 v2 verify7 methodology-owned paths', () => {
  let tmpHome: string;
  let tmpProject: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1021v7-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1021v7-proj-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
    vi.spyOn(harnessPluginService, 'listCards').mockResolvedValue({
      cards: [],
      enabledPluginsFormat: 'object',
      settingsMtime: '',
    });
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  async function write(rel: string, content: string): Promise<void> {
    const abs = path.join(tmpProject, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }

  const exists = (rel: string) =>
    fs.stat(path.join(tmpProject, rel)).then(
      () => true,
      () => false,
    );

  it('export leaves out BMad command mirror files, user files inside that folder included', async () => {
    await write('.bmad-core/core-config.yaml', 'slashPrefix: BMad\n');
    await write('.claude/commands/BMad/agents/sm.md', '# /sm Command\n');
    await write('.claude/commands/BMad/tasks/create-doc.md', '# /create-doc Task\n');
    await write('.claude/commands/BMad/my-task.md', 'user file inside the mirror folder\n');
    await write('.claude/commands/review.md', 'review the diff\n');

    const exp = await harnessBundleService.export({
      projectSlug: 'p',
      includes: ['commands'],
      secretsPolicy: 'excluded',
    });

    expect(exp.manifest.items.map((i) => i.identity)).toEqual(['/review']);
    const zip = await JSZip.loadAsync(exp.zipBuffer);
    expect(Object.keys(zip.files).filter((n) => n.startsWith('commands/BMad'))).toEqual([]);
  });

  it('export leaves out GroveSpec / WeaveDoc skills but keeps user skills and the chosen bmad section', async () => {
    await write('.bmad-core/core-config.yaml', 'slashPrefix: BMad\n');
    await write('.claude/skills/grovespec-plan/SKILL.md', '---\nname: grovespec-plan\ndescription: g\n---\n');
    await write('.claude/skills/grovespec-plan/references/r.md', 'ref\n');
    await write('.claude/skills/weavedoc-ask/SKILL.md', '---\nname: weavedoc-ask\ndescription: w\n---\n');
    await write('.claude/skills/foo/SKILL.md', '---\nname: foo\ndescription: f\n---\n');

    const exp = await harnessBundleService.export({
      projectSlug: 'p',
      includes: ['skills', 'bmad'],
      secretsPolicy: 'excluded',
    });

    expect(exp.manifest.items.map((i) => `${i.domain}:${i.identity}`)).toEqual([
      'skill:foo',
      'bmad:core-config.yaml',
    ]);
    const zip = await JSZip.loadAsync(exp.zipBuffer);
    const names = Object.keys(zip.files);
    expect(names.filter((n) => n.startsWith('skills/grovespec-') || n.startsWith('skills/weavedoc-'))).toEqual([]);
  });

  /** A bundle as HEAD's Hammoc made it: the methodology files ride along. */
  async function oldShapeBundle(): Promise<Buffer> {
    const items: Array<Omit<BundleItem, 'sourceShareScope'>> = [
      { domain: 'command', identity: '/BMad:agents:sm', relativePath: 'commands/BMad/agents/sm.md' },
      { domain: 'command', identity: '/review', relativePath: 'commands/review.md' },
      { domain: 'skill', identity: 'grovespec-plan', relativePath: 'skills/grovespec-plan/SKILL.md' },
      { domain: 'skill', identity: 'foo', relativePath: 'skills/foo/SKILL.md' },
    ];
    const manifest: BundleManifest = {
      bundleVersion: 1,
      hammocVersion: '0.0.0',
      claudeCodeSpecVersion: null,
      createdAt: new Date().toISOString(),
      sourceProjectSlug: 'src',
      includes: ['commands', 'skills'],
      secretsPolicy: 'excluded',
      pluginDependencies: [],
      items: items.map((i) => ({ ...i, sourceShareScope: 'shared' })),
    };
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify(manifest));
    zip.file('commands/BMad/agents/sm.md', '# /sm from the source project\n');
    zip.file('commands/review.md', 'review the diff\n');
    zip.file('skills/grovespec-plan/SKILL.md', '---\nname: grovespec-plan\ndescription: old\n---\n');
    zip.file('skills/foo/SKILL.md', '---\nname: foo\ndescription: f\n---\n');
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  }

  const OVERWRITE_ALL: Record<string, ImportItemAction> = {
    'command:/BMad:agents:sm': 'overwrite',
    'command:/review': 'overwrite',
    'skill:grovespec-plan': 'overwrite',
    'skill:foo': 'overwrite',
  };

  it('import preview reports owned items apart instead of as conflict rows', async () => {
    const res = await harnessBundleService.import({ projectSlug: 'p', zipBuffer: await oldShapeBundle(), dryRun: true });

    expect(res.preview.items.map((i) => `${i.domain}:${i.identity}`)).toEqual(['command:/review', 'skill:foo']);
    expect(res.preview.methodologyOwned).toEqual([
      { domain: 'command', identity: '/BMad:agents:sm', methodology: 'bmad' },
      { domain: 'skill', identity: 'grovespec-plan', methodology: 'grovespec' },
    ]);
  });

  it('import apply never writes owned items into a BMad / GroveSpec project, even when asked to overwrite', async () => {
    await write('.bmad-core/core-config.yaml', 'slashPrefix: BMad\n');
    await write('.claude/commands/BMad/agents/sm.md', '# /sm installed here\n');
    await write('.grovespec/VERSION', '0.28.0\n');
    await write('.claude/skills/grovespec-plan/SKILL.md', '---\nname: grovespec-plan\ndescription: installed\n---\n');

    const res = await harnessBundleService.import({
      projectSlug: 'p',
      zipBuffer: await oldShapeBundle(),
      dryRun: false,
      itemActions: OVERWRITE_ALL,
    });

    expect(await fs.readFile(path.join(tmpProject, '.claude/commands/BMad/agents/sm.md'), 'utf-8')).toBe(
      '# /sm installed here\n',
    );
    expect(await fs.readFile(path.join(tmpProject, '.claude/skills/grovespec-plan/SKILL.md'), 'utf-8')).toBe(
      '---\nname: grovespec-plan\ndescription: installed\n---\n',
    );
    expect(res.appliedSummary?.applied).toBe(2);
    expect(await exists('.claude/commands/review.md')).toBe(true);
    expect(await exists('.claude/skills/foo/SKILL.md')).toBe(true);
  });

  it('import apply does not create owned items in a project without the methodology', async () => {
    const res = await harnessBundleService.import({
      projectSlug: 'p',
      zipBuffer: await oldShapeBundle(),
      dryRun: false,
      itemActions: OVERWRITE_ALL,
    });

    expect(await exists('.claude/commands/BMad')).toBe(false);
    expect(await exists('.claude/skills/grovespec-plan')).toBe(false);
    expect(res.appliedSummary?.applied).toBe(2);
  });
});
