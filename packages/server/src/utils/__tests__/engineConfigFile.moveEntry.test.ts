/** RU-09.1.1 v2 verify72 new-C: a project's entry in `~/.claude.json` follows it to another spelling of its folder. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { moveEngineProjectEntry } from '../engineConfigFile.js';
import { engineProjectKey } from '../harnessPaths.js';

describe('moveEngineProjectEntry', () => {
  let dir: string;
  let file: string;
  const from = path.resolve('/work/SHORT~1/app');
  const to = path.resolve('/work/long-name/app');
  const write = (projects: Record<string, unknown>) => fs.writeFileSync(file, JSON.stringify({ numStartups: 3, projects }, null, 2));
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-entry-'));
    file = path.join(dir, '.claude.json');
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = file;
  });

  afterEach(() => {
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('takes the whole entry to the new key and leaves every other key', async () => {
    const entry = { mcpServers: { mine: { command: 'echo' } }, allowedTools: ['Read'], hasTrustDialogAccepted: true };
    write({ [engineProjectKey(from)]: entry, other: { allowedTools: ['Bash'] } });

    await moveEngineProjectEntry(from, to);

    expect(read()).toEqual({ numStartups: 3, projects: { [engineProjectKey(to)]: entry, other: { allowedTools: ['Bash'] } } });
  });

  it('joins an entry already at the new key: its values stand, lists and servers take both', async () => {
    write({
      [engineProjectKey(from)]: { mcpServers: { old: { command: 'a' }, both: { command: 'old' } }, allowedTools: ['Read', 'Grep'], hasTrustDialogAccepted: true, lastCost: 1 },
      [engineProjectKey(to)]: { mcpServers: { both: { command: 'new' } }, allowedTools: ['Grep', 'Bash'], lastCost: 2 },
    });

    await moveEngineProjectEntry(from, to);

    expect(read().projects).toEqual({
      [engineProjectKey(to)]: {
        mcpServers: { old: { command: 'a' }, both: { command: 'new' } },
        allowedTools: ['Grep', 'Bash', 'Read'],
        hasTrustDialogAccepted: true,
        lastCost: 2,
      },
    });
  });

  it('changes nothing with no entry to take, no file, or one key for both spellings', async () => {
    await moveEngineProjectEntry(from, to);
    expect(fs.existsSync(file)).toBe(false);

    write({ other: {} });
    const before = fs.readFileSync(file, 'utf8');
    await moveEngineProjectEntry(from, to);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);

    const entry = { allowedTools: ['Read'] };
    write({ [engineProjectKey(from)]: entry });
    await moveEngineProjectEntry(from, `${from}${path.sep}`);
    expect(read().projects).toEqual({ [engineProjectKey(from)]: entry });
  });
});
