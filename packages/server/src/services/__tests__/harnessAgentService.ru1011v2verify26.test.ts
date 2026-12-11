/**
 * Story 65.7 — RU-10.1.1 v2 verify26 regression tests (new-A, verdict #29).
 * Every group fails on the pre-fix code.
 *
 * The harness took only "3–50 lowercase letters / digits / hyphens" as an agent
 * name, so an agent the engine runs (`name: MyAgent`, a leading digit, a Korean
 * name) was listed as a malformed file and could not be opened, copied or
 * deleted. The engine refuses only a leading `-`, more than 256 characters and
 * a `:` (after NFKC). Widening the rule brings names that differ only by letter
 * case: a new agent may not take one, and an operation on `MyAgent` never lands
 * on `myagent.md` — whatever the file system's case sensitivity.
 *
 * User scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE and the project
 * root via a `projectService.resolveOriginalPath` spy.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { harnessAgentService, resolveAgentSourceLocation } from '../harnessAgentService.js';
import { projectService } from '../projectService.js';
import { agentNameSchema } from '../../utils/harnessRequestSchemas.js';

const agentText = (name: string) => `---\nname: ${JSON.stringify(name)}\ndescription: D\n---\nBody\n`;

describe('RU-10.1.1 v2 verify26 — the engine\'s agent-name rule', () => {
  let base: string;
  let projectRoot: string;
  let agentsDir: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1011v26-'));
    projectRoot = path.join(base, 'proj');
    agentsDir = path.join(projectRoot, '.claude', 'agents');
    await fs.mkdir(agentsDir, { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = path.join(base, 'home', '.claude');
    process.env.HAMMOC_HOME_OVERRIDE = path.join(base, 'home');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(base, { recursive: true, force: true });
  });

  const file = (name: string) => path.join(agentsDir, `${name}.md`);
  const loc = (name: string) => resolveAgentSourceLocation({ scope: 'project', projectSlug: 'a', name });
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'resolved';
    } catch (err) {
      return (err as NodeJS.ErrnoException).code;
    }
  };

  it('① names the engine takes are cards, and open / edit / copy / delete / create all work', async () => {
    for (const name of ['MyAgent', '1agent', '코드리뷰어']) {
      await fs.writeFile(file(name), agentText(name));
    }
    const list = await harnessAgentService.listCards('a');
    expect(list.malformed).toEqual([]);
    expect(list.cards.map((c) => c.name).sort()).toEqual(['1agent', 'MyAgent', '코드리뷰어'].sort());

    const read = await harnessAgentService.readAgent(await loc('MyAgent'));
    expect(read.frontmatter.name).toBe('MyAgent');
    await harnessAgentService.updateAgent(await loc('MyAgent'), {
      frontmatter: { ...read.frontmatter, description: 'D2' },
      expectedVersion: read.version,
    });
    expect(await fs.readFile(file('MyAgent'), 'utf-8')).toContain('description: D2');

    const copied = await harnessAgentService.copyAgent({
      sourceScope: 'project', sourceProjectSlug: 'a', sourceName: 'MyAgent',
      targetScope: 'user', targetName: 'OtherAgent', onConflict: 'skip',
    });
    expect(copied.skipped).toBe(false);

    await harnessAgentService.createAgent({
      scope: 'project', projectSlug: 'a', name: 'NewAgent',
      frontmatter: { name: 'NewAgent', description: 'D' },
    });
    expect(await fs.readFile(file('NewAgent'), 'utf-8')).toContain('name: NewAgent');

    await harnessAgentService.deleteAgent({ scope: 'project', projectSlug: 'a', name: 'MyAgent' });
    await expect(fs.stat(file('MyAgent'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('② names the engine refuses stay malformed or refused', async () => {
    const tooLong = 'a'.repeat(257);
    await fs.writeFile(path.join(agentsDir, 'dash.md'), agentText('-x'));
    await fs.writeFile(path.join(agentsDir, 'colon.md'), agentText('a:b'));
    await fs.writeFile(path.join(agentsDir, 'long.md'), agentText(tooLong));
    const list = await harnessAgentService.listCards('a');
    expect(list.cards).toEqual([]);
    expect(list.malformed.map((m) => m.reason)).toEqual([
      'invalid-name-pattern', 'invalid-name-pattern', 'invalid-name-pattern',
    ]);

    for (const name of ['-x', 'a:b', 'a：b', tooLong, 'a/b', 'a\\b', 'a.', '..']) {
      expect(agentNameSchema.safeParse(name).success).toBe(false);
    }
    for (const name of ['MyAgent', '1agent', '코드리뷰어', 'ab', 'a'.repeat(256)]) {
      expect(agentNameSchema.safeParse(name).success).toBe(true);
    }
  });

  it('③ a new file name past 255 UTF-8 bytes is a name error, not a write failure', async () => {
    const create = (name: string) =>
      harnessAgentService.createAgent({
        scope: 'project', projectSlug: 'a', name, frontmatter: { name, description: 'D' },
      });
    await expect(create('가'.repeat(100))).rejects.toMatchObject({
      code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
      detail: 'invalid-name-pattern',
    });
    await create('가'.repeat(80));
    expect((await fs.readdir(agentsDir))).toEqual([`${'가'.repeat(80)}.md`]);
  });

  describe('④ names that differ only by letter case', () => {
    const original = agentText('myagent');

    beforeEach(async () => {
      await fs.writeFile(file('myagent'), original);
      await fs.writeFile(file('source'), agentText('source'));
    });

    const assertUntouched = async () => {
      expect(await fs.readdir(agentsDir)).toEqual(expect.arrayContaining(['myagent.md']));
      expect(await fs.readFile(file('myagent'), 'utf-8')).toBe(original);
    };

    it('create of `MyAgent` is a conflict naming the agent that is there', async () => {
      await expect(
        harnessAgentService.createAgent({
          scope: 'project', projectSlug: 'a', name: 'MyAgent',
          frontmatter: { name: 'MyAgent', description: 'D' },
        }),
      ).rejects.toMatchObject({
        code: HARNESS_ERRORS.HARNESS_AGENT_NAME_CONFLICT.code,
        details: { existingName: 'myagent' },
      });
      await assertUntouched();
      expect((await fs.readdir(agentsDir)).sort()).toEqual(['myagent.md', 'source.md']);
    });

    it.each(['overwrite', 'skip', 'rename'] as const)('copy onto `MyAgent` (%s) is a conflict', async (onConflict) => {
      await expect(
        harnessAgentService.copyAgent({
          sourceScope: 'project', sourceProjectSlug: 'a', sourceName: 'source',
          targetScope: 'project', targetProjectSlug: 'a', targetName: 'MyAgent', onConflict,
        }),
      ).rejects.toMatchObject({
        code: HARNESS_ERRORS.HARNESS_AGENT_NAME_CONFLICT.code,
        details: { existingName: 'myagent' },
      });
      await assertUntouched();
      expect((await fs.readdir(agentsDir)).sort()).toEqual(['myagent.md', 'source.md']);
    });

    it('delete / open / edit / env-ref replace of `MyAgent` find no agent and leave `myagent.md`', async () => {
      const notFound = HARNESS_ERRORS.HARNESS_AGENT_NOT_FOUND.code;
      expect(await codeOf(harnessAgentService.deleteAgent({ scope: 'project', projectSlug: 'a', name: 'MyAgent' })))
        .toBe(notFound);
      expect(await codeOf(loc('MyAgent'))).toBe(notFound);
      expect(await codeOf(harnessAgentService.updateAgent(
        { scope: 'project', projectSlug: 'a', name: 'MyAgent', absoluteFile: file('MyAgent') },
        { frontmatter: { name: 'MyAgent', description: 'D2' } },
      ))).toBe(notFound);
      expect(await codeOf(harnessAgentService.replaceSecretWithEnvRef({ scope: 'project', projectSlug: 'a', name: 'MyAgent' })))
        .toBe(notFound);
      await assertUntouched();
    });
  });
});
