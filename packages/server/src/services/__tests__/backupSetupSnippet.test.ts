/**
 * Story BS-39 (AC4–7): the bundled `%backup-setup` snippet — every tool it names exists, every
 * step the status tool can answer is covered, and the prohibitions stay in the text.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKUP_SETUP_STEPS } from '@hammoc/shared';
import * as backupTools from '../hammocMcpBackupTools.js';

const snippet = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'snippets', 'backup-setup'),
  'utf-8',
);

const toolNames = Object.entries(backupTools)
  .filter(([key]) => key.endsWith('_TOOL'))
  .map(([, value]) => value as string);

describe('%backup-setup snippet', () => {
  it('names only real tools, and every one of the seven', () => {
    const named = new Set(snippet.match(/hammoc_backup_[a-z_]+/g) ?? []);
    for (const name of named) expect(toolNames).toContain(name);
    expect([...named].sort()).toEqual([...toolNames].sort());
  });

  it('starts from the status tool and covers every next step it can answer', () => {
    expect(snippet).toMatch(/Start by calling `hammoc_backup_status`/);
    for (const step of BACKUP_SETUP_STEPS) expect(snippet).toContain(`\`${step}\``);
  });

  it('keeps the prohibitions', () => {
    expect(snippet).toMatch(/Never ask me for a password or a key in the chat/);
    expect(snippet).toMatch(/suggest changing it/);
    expect(snippet).toMatch(/Never edit files under `~\/\.hammoc`/);
    expect(snippet).toMatch(/never run restic or rclone yourself/);
    expect(snippet).toMatch(/Never delete anything at the destination/);
    expect(snippet).toMatch(/Before replacing a destination that is already set/);
    expect(snippet).toMatch(/never scan the network/);
    expect(snippet).toMatch(/SFTP 22, FTP 21, WebDAV 5005 \/ 5006 \/ 443/);
    expect(snippet).toMatch(/Settings › Backup/);
  });
});

// RU-10.2.2 v2 verify16 #31: a snippet a screen chip sends as the person's first message is the
// only "person's words" the engine gets, so it cannot go by "the language I use with you" — it
// has to take the screen language Hammoc appends to such a send (websocket.ru1022v2.test).
describe('bundled question-and-answer snippets take the screen language Hammoc tells them', () => {
  const snippetsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'snippets');
  for (const name of ['backup-setup', 'harness-onboarding']) {
    it(name, () => {
      const text = fs.readFileSync(path.join(snippetsDir, name), 'utf-8');
      expect(text).toContain('Until I write to you myself, talk to me in the screen language Hammoc tells you I use; once I write, use the language I write in.');
      expect(text).not.toMatch(/Talk to me in the language I use with you/);
    });
  }
});
