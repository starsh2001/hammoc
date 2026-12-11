/**
 * Story 55.7 (AC2): the manual's Script API Reference (§17.9) is checked
 * against the ONE definition source (`hammocScriptApi.ts`) — the manual
 * edition of the apiDefinitionConformance / scriptFromPromptSkillReference
 * idiom. The target is the SHIPPED shard (resources/manual/17-*.md), not
 * docs/MANUAL.md: the shard is the tracked, published artifact, so this test
 * holds in any checkout AND catches the drift where the manual source was
 * edited but `npm run build:manual-shards` was not re-run. Adding a member to
 * the definition without documenting it in the manual turns this red.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HAMMOC_SCRIPT_API_MEMBERS,
  HAMMOC_SCRIPT_HANDLE_MEMBERS,
  HAMMOC_SCRIPT_GLOBALS,
} from '@hammoc/shared';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHARD_PATH = path.resolve(
  __dirname,
  '..', '..', '..',
  'resources', 'manual', '17-script-runner-hammocscript.md',
);

async function readShard(): Promise<string> {
  return fs.readFile(SHARD_PATH, 'utf8');
}

describe('manual §17 shard — single-source Script API Reference (contract ⑴, Story 55.7)', () => {
  it('documents every api.* member by name AND verbatim signature', async () => {
    const doc = await readShard();
    for (const member of HAMMOC_SCRIPT_API_MEMBERS) {
      expect(doc, `api.${member.name} missing from the manual reference`).toContain(`\`${member.name}\``);
      expect(doc, `api.${member.name} signature drifted`).toContain(member.signature);
    }
  });

  it('documents every session-handle member by name AND verbatim signature', async () => {
    const doc = await readShard();
    for (const member of HAMMOC_SCRIPT_HANDLE_MEMBERS) {
      expect(doc, `handle.${member.name} missing from the manual reference`).toContain(`\`${member.name}\``);
      expect(doc, `handle.${member.name} signature drifted`).toContain(member.signature);
    }
  });

  it('names every unavailable global with its defined error code', async () => {
    const doc = await readShard();
    for (const global of HAMMOC_SCRIPT_GLOBALS) {
      if (global.unavailable === undefined) continue;
      expect(doc, `unavailable global ${global.name} missing`).toContain(`\`${global.name}\``);
      expect(doc, `error code for ${global.name} missing`).toContain(global.unavailable);
    }
  });
});
