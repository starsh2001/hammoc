/**
 * Story 65.7 — RU-10.1.1 v2 verify22 regression tests (new-A / verdict #27).
 *
 * A Form save sends back every field the way the read showed it. The read
 * kept only string values (and trimmed skill name/description), and the save
 * compared what came back with the file's YAML values — so a key the user did
 * not touch was deleted or rewritten. Each case runs the real path: service
 * read → the editor's Form shape with one field changed → service save.
 *
 * User scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE, so nothing
 * touches the real home directory.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessSkillService } from '../harnessSkillService.js';
import { harnessCommandService, resolveCommandSourceLocation } from '../harnessCommandService.js';
import { harnessAgentService, resolveAgentSourceLocation } from '../harnessAgentService.js';

async function write(abs: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

describe('RU-10.1.1 v2 verify22 new-A — a Form save leaves untouched frontmatter keys as written', () => {
  let base: string;
  let userRoot: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1011v22-'));
    userRoot = path.join(base, 'home', '.claude');
    await fs.mkdir(userRoot, { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    process.env.HAMMOC_HOME_OVERRIDE = path.join(base, 'home');
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(base, { recursive: true, force: true });
  });

  // ---- skills ---------------------------------------------------------------

  const skillFile = () => path.join(userRoot, 'skills', 'sk', 'SKILL.md');

  async function skillSource(): Promise<Parameters<typeof harnessSkillService.updateSkill>[0]> {
    const res = await harnessSkillService.listCards();
    return res.cards.find((c) => c.name === 'sk')!.sources.find((s) => s.scope === 'user')!;
  }

  /** The SkillEditor's Form save: name, description and version always, plus the body. */
  async function skillFormSave(change: { description?: string; version?: string; body?: string }): Promise<void> {
    const read = await harnessSkillService.readSkill(await skillSource());
    await harnessSkillService.updateSkill(await skillSource(), {
      frontmatter: {
        name: read.frontmatter.name,
        description: change.description ?? read.frontmatter.description,
        version: change.version ?? read.frontmatter.version ?? '',
      },
      body: change.body ?? read.body,
    });
  }

  for (const [line, shown] of [['version: 1.0', '1.0'], ['version: 2', '2'], ['version: true', 'true']] as const) {
    it(`skill \`${line}\` shows as "${shown}" and survives a description-only save byte for byte`, async () => {
      const text = `---\nname: sk\ndescription: Does things\n${line}\n# keep\n---\nBody\n`;
      await write(skillFile(), text);
      expect((await harnessSkillService.readSkill(await skillSource())).frontmatter.version).toBe(shown);
      const card = (await harnessSkillService.listCards()).cards.find((c) => c.name === 'sk')!;
      expect(card.version).toBe(shown);

      await skillFormSave({ description: 'Does things!' });
      expect(await fs.readFile(skillFile(), 'utf-8')).toBe(text.replace('Does things', 'Does things!'));
    });
  }

  it('skill: clearing the version field still deletes the line; a new version reads back as written', async () => {
    const text = '---\nname: sk\ndescription: Does things\nversion: 1.0\n---\nBody\n';
    await write(skillFile(), text);
    await skillFormSave({ version: '1.1' });
    expect((await harnessSkillService.readSkill(await skillSource())).frontmatter.version).toBe('1.1');
    await skillFormSave({ version: '' });
    expect(await fs.readFile(skillFile(), 'utf-8')).toBe('---\nname: sk\ndescription: Does things\n---\nBody\n');
  });

  it('skill: an empty `version:` line survives a description-only save', async () => {
    const text = '---\nname: sk\ndescription: Does things\nversion:\n---\nBody\n';
    await write(skillFile(), text);
    await skillFormSave({ description: 'Other' });
    expect(await fs.readFile(skillFile(), 'utf-8')).toBe(text.replace('Does things', 'Other'));
  });

  it('skill `description: |` keeps its frontmatter byte for byte on a body-only Form save', async () => {
    const text = '---\nname: sk\ndescription: |\n  First line\n  second line\n# keep\n---\nBody\n';
    await write(skillFile(), text);
    await skillFormSave({ body: 'New body\n' });
    expect(await fs.readFile(skillFile(), 'utf-8')).toBe(text.replace('Body\n', 'New body\n'));
  });

  // ---- commands -------------------------------------------------------------

  const commandFile = (rel: string) => path.join(userRoot, 'commands', rel);

  /** The CommandEditor's Form save: every non-empty field, plus the body. */
  async function commandFormSave(rel: string, description: string): Promise<void> {
    const loc = await resolveCommandSourceLocation({ scope: 'user', relativePath: rel });
    const read = await harnessCommandService.readCommand(loc);
    await harnessCommandService.updateCommand(loc, {
      frontmatter: { ...read.frontmatter, description },
      body: read.body,
    });
  }

  it('command `argument-hint: [message]` shows as written and survives a description-only save', async () => {
    const text = '---\ndescription: Old\nargument-hint: [message]\n# keep\n---\nbody\n';
    await write(commandFile('c.md'), text);
    const loc = await resolveCommandSourceLocation({ scope: 'user', relativePath: 'c.md' });
    expect((await harnessCommandService.readCommand(loc)).frontmatter['argument-hint']).toBe('[message]');

    await commandFormSave('c.md', 'New');
    expect(await fs.readFile(commandFile('c.md'), 'utf-8')).toBe(text.replace('Old', 'New'));
  });

  it('command `description: 42` shows as "42"', async () => {
    await write(commandFile('n.md'), '---\ndescription: 42\nmodel: 4\n---\nbody\n');
    const loc = await resolveCommandSourceLocation({ scope: 'user', relativePath: 'n.md' });
    const read = await harnessCommandService.readCommand(loc);
    expect(read.frontmatter.description).toBe('42');
    expect(read.frontmatter.model).toBe('4');
  });

  it('command: an empty `model:` line survives a description-only save', async () => {
    const text = '---\ndescription: Old\nmodel:\n# keep\n---\nbody\n';
    await write(commandFile('m.md'), text);
    await commandFormSave('m.md', 'New');
    expect(await fs.readFile(commandFile('m.md'), 'utf-8')).toBe(text.replace('Old', 'New'));
  });

  it('command: clearing every shown field (a spelled list included) still strips the frontmatter block', async () => {
    await write(commandFile('s.md'), '---\ndescription: Old\nargument-hint: [message]\n---\nbody\n');
    const loc = await resolveCommandSourceLocation({ scope: 'user', relativePath: 's.md' });
    await harnessCommandService.updateCommand(loc, { frontmatter: {} });
    expect(await fs.readFile(commandFile('s.md'), 'utf-8')).toBe('body\n');
  });

  // ---- agents ---------------------------------------------------------------

  it('agent `model:` and `color: ~` survive a description-only Form save', async () => {
    const text = '---\nname: rev\ndescription: Old\nmodel:\ncolor: ~\n# keep\n---\nbody\n';
    const file = path.join(userRoot, 'agents', 'rev.md');
    await write(file, text);
    const loc = await resolveAgentSourceLocation({ scope: 'user', name: 'rev' });
    const read = await harnessAgentService.readAgent(loc);
    await harnessAgentService.updateAgent(loc, {
      frontmatter: { ...read.frontmatter, description: 'New' },
      toolsState: read.toolsState,
    });
    expect(await fs.readFile(file, 'utf-8')).toBe(text.replace('Old', 'New'));
  });

  it('agent: setting a model on an empty `model:` line writes it', async () => {
    const file = path.join(userRoot, 'agents', 'rev.md');
    await write(file, '---\nname: rev\ndescription: d\nmodel:\n---\nbody\n');
    const loc = await resolveAgentSourceLocation({ scope: 'user', name: 'rev' });
    const read = await harnessAgentService.readAgent(loc);
    await harnessAgentService.updateAgent(loc, {
      frontmatter: { ...read.frontmatter, model: 'opus' },
      toolsState: read.toolsState,
    });
    expect((await harnessAgentService.readAgent(loc)).frontmatter.model).toBe('opus');
  });
});
