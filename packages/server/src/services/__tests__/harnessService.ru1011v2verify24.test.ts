/**
 * Story 65.7 — RU-10.1.1 v2 verify24 regression tests (new-A, verdict #28).
 * Every case fails on the pre-fix code.
 *
 * The share-scope guard blocks a git-tracked command / agent whose whole file
 * — frontmatter included — holds a plaintext secret, but the "replace with env
 * reference" action rewrote the body only, so a secret in the frontmatter came
 * back as the same 409 and the file stayed as it was.
 *
 * User scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE and the project
 * root via a `projectService.resolveOriginalPath` spy, so nothing touches the
 * real home directory. A project without `.gitignore` classifies every
 * `.claude/` path as `shared` (git-tracked).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { parseDocument } from 'yaml';
import { harnessAgentService, resolveAgentSourceLocation } from '../harnessAgentService.js';
import { harnessCommandService } from '../harnessCommandService.js';
import { projectService } from '../projectService.js';
import { detectSecretsInText } from '../../utils/secretHeuristic.js';

// Assembled at run time so the source never spells out a token shape (the release export rejects it).
const TOKEN = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3';
const TOKEN_2 = 'sk-' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7';
const REF = '${AGENT_BOT_TOKEN}';

function frontmatterOf(text: string): string {
  return /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)![1];
}

describe('RU-10.1.1 v2 verify24 — env-ref replacement covers the frontmatter', () => {
  let base: string;
  let projectRoot: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1011v24-'));
    projectRoot = path.join(base, 'proj');
    await fs.mkdir(path.join(projectRoot, '.claude', 'agents'), { recursive: true });
    await fs.mkdir(path.join(projectRoot, '.claude', 'commands'), { recursive: true });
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

  const agentFile = () => path.join(projectRoot, '.claude', 'agents', 'bot.md');

  async function writeAgent(text: string): Promise<void> {
    await fs.writeFile(agentFile(), text);
  }

  const replaceAgent = (edit?: Parameters<typeof harnessAgentService.replaceSecretWithEnvRef>[0]['edit']) =>
    harnessAgentService.replaceSecretWithEnvRef({ scope: 'project', projectSlug: 'a', name: 'bot', edit });

  it('① a bare `description:` token is replaced; other lines and the body keep their bytes; the parser reads the same keys', async () => {
    const source = `---\nname: bot\ndescription: Calls API with ${TOKEN}\nmodel: sonnet   # pinned\ncolor: blue\n---\nYou review code.\n`;
    await writeAgent(source);
    const res = await replaceAgent();
    expect(res.replacedCount).toBe(1);
    const after = await fs.readFile(agentFile(), 'utf-8');
    expect(after).toBe(source.replace(TOKEN, REF));
    expect(detectSecretsInText(after).matched).toBe(false);
    const read = await harnessAgentService.readAgent(
      await resolveAgentSourceLocation({ scope: 'project', projectSlug: 'a', name: 'bot' }),
    );
    expect(read.frontmatter).toMatchObject({ name: 'bot', description: `Calls API with ${REF}`, model: 'sonnet', color: 'blue' });
  });

  it('② an unquoted value inside a flow list / flow map is quoted so the YAML still reads', async () => {
    const source = `---\nname: bot\ndescription: D\ntools: [Read, ${TOKEN}]\nmcpServers: {gh: {env: {TOKEN: ${TOKEN_2}}}}\n---\nBody\n`;
    await writeAgent(source);
    const res = await replaceAgent();
    expect(res.replacedCount).toBe(2);
    const after = await fs.readFile(agentFile(), 'utf-8');
    expect(detectSecretsInText(after).matched).toBe(false);
    const doc = parseDocument(frontmatterOf(after));
    expect(doc.errors).toEqual([]);
    const js = doc.toJS() as { tools: string[]; mcpServers: { gh: { env: { TOKEN: string } } } };
    expect(js.tools).toEqual(['Read', REF]);
    expect(js.mcpServers.gh.env.TOKEN).toBe('${AGENT_BOT_TOKEN_2}');
    // The lines without a secret keep their bytes.
    expect(after.startsWith('---\nname: bot\ndescription: D\n')).toBe(true);
    expect(after.endsWith('---\nBody\n')).toBe(true);
  });

  it('② a quoted flow value, a block list item and block text are replaced in place', async () => {
    const source =
      `---\nname: bot\ndescription: |\n  Use header Bearer ${TOKEN.slice(3)}\n` +
      `tools:\n  - Read\n  - ${TOKEN_2}\nhooks: ["x", "${TOKEN}"]\n---\nBody\n`;
    await writeAgent(source);
    await replaceAgent();
    const after = await fs.readFile(agentFile(), 'utf-8');
    expect(detectSecretsInText(after).matched).toBe(false);
    const doc = parseDocument(frontmatterOf(after));
    expect(doc.errors).toEqual([]);
    expect(after).toContain('  - ${AGENT_BOT_TOKEN');
    expect(after).toContain('hooks: ["x", "${AGENT_BOT_TOKEN');
  });

  it('③ a frontmatter comment line is replaced', async () => {
    const source = `---\nname: bot\n# api key ${TOKEN}\ndescription: D\n---\nBody\n`;
    await writeAgent(source);
    const res = await replaceAgent();
    expect(res.replacedCount).toBe(1);
    expect(await fs.readFile(agentFile(), 'utf-8')).toBe(source.replace(TOKEN, REF));
  });

  it('④ a secret in both the frontmatter and the body: both are replaced, one value = one reference', async () => {
    const source = `---\nname: bot\ndescription: Uses ${TOKEN}\n---\nCall with ${TOKEN} and ${TOKEN_2}.\n`;
    await writeAgent(source);
    const res = await replaceAgent();
    expect(res.replacedCount).toBe(3);
    const after = await fs.readFile(agentFile(), 'utf-8');
    expect(after).toBe(
      `---\nname: bot\ndescription: Uses ${REF}\n---\nCall with ${REF} and \${AGENT_BOT_TOKEN_2}.\n`,
    );
  });

  it('a reference an earlier replacement wrote is not handed to a new secret', async () => {
    const source = `---\nname: bot\ndescription: Uses ${TOKEN}\n---\nCall with ${REF}.\n`;
    await writeAgent(source);
    await replaceAgent();
    expect(await fs.readFile(agentFile(), 'utf-8')).toBe(
      `---\nname: bot\ndescription: Uses \${AGENT_BOT_TOKEN_2}\n---\nCall with ${REF}.\n`,
    );
  });

  it('⑤ command: a `description:` token is replaced', async () => {
    const file = path.join(projectRoot, '.claude', 'commands', 'deploy.md');
    const source = `---\ndescription: Calls API with ${TOKEN}\nallowed-tools: Bash\n---\nRun it.\n`;
    await fs.writeFile(file, source);
    const res = await harnessCommandService.replaceSecretWithEnvRef({ scope: 'project', projectSlug: 'a', relativePath: 'deploy.md' });
    expect(res.replacedCount).toBe(1);
    const after = await fs.readFile(file, 'utf-8');
    expect(after).toBe(source.replace(TOKEN, '${COMMAND_DEPLOY_TOKEN}'));
  });

  it('⑥ a blocked Form edit whose `description` carries the token is saved with the reference', async () => {
    const source = `---\nname: bot\ndescription: D\nmodel: sonnet\ncolor: blue\n---\nBody\n`;
    await writeAgent(source);
    const res = await replaceAgent({
      frontmatter: { name: 'bot', description: `token ${TOKEN}`, model: 'sonnet', color: 'blue' },
    });
    expect(res.replacedCount).toBe(1);
    const after = await fs.readFile(agentFile(), 'utf-8');
    expect(detectSecretsInText(after).matched).toBe(false);
    expect(after).toBe(source.replace('description: D', `description: token ${REF}`));
  });

  it('a frontmatter that does not read as YAML is left as is — the guard still blocks with that line', async () => {
    const source = `---\nname: bot\ndescription: [${TOKEN}\n---\nBody\n`;
    await writeAgent(source);
    await expect(replaceAgent()).rejects.toMatchObject({ code: 'HARNESS_SECRET_ON_SHARED', lines: [3] });
    expect(await fs.readFile(agentFile(), 'utf-8')).toBe(source);
  });
});
