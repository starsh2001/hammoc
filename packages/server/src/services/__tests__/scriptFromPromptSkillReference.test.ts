/**
 * Story 55.2 (Task 4.4): the script-from-prompt skill's API reference section
 * is checked against the ONE definition source (`hammocScriptApi.ts`) — the
 * document edition of the apiDefinitionConformance idiom. SKILL.md is a static
 * document that cannot import the definition, so this test asserts that every
 * member NAME and SIGNATURE appears verbatim in the doc: adding a member to
 * the definition without documenting it here turns this red.
 *
 * Also guards the 55.4 retirement boundary: the new skill must never point an
 * agent at a retiring orchestration tool.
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
const SKILL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..',
  'bundled-skills', 'script-from-prompt', 'SKILL.md',
);

async function readSkill(): Promise<string> {
  return fs.readFile(SKILL_PATH, 'utf8');
}

describe('script-from-prompt SKILL.md — single-source API reference (contract ⑴)', () => {
  it('documents every api.* member by name AND verbatim signature', async () => {
    const doc = await readSkill();
    for (const member of HAMMOC_SCRIPT_API_MEMBERS) {
      expect(doc, `api.${member.name} missing from the skill reference`).toContain(`\`${member.name}\``);
      expect(doc, `api.${member.name} signature drifted`).toContain(member.signature);
    }
  });

  it('documents every session-handle member by name AND verbatim signature', async () => {
    const doc = await readSkill();
    for (const member of HAMMOC_SCRIPT_HANDLE_MEMBERS) {
      expect(doc, `handle.${member.name} missing from the skill reference`).toContain(`\`${member.name}\``);
      expect(doc, `handle.${member.name} signature drifted`).toContain(member.signature);
    }
  });

  it('names every unavailable global with its defined error code', async () => {
    const doc = await readSkill();
    for (const global of HAMMOC_SCRIPT_GLOBALS) {
      if (global.unavailable === undefined) continue;
      expect(doc, `unavailable global ${global.name} missing`).toContain(`\`${global.name}\``);
      expect(doc, `error code for ${global.name} missing`).toContain(global.unavailable);
    }
  });

  it('states the total call budget and the serialized-argument boundary', async () => {
    const doc = await readSkill();
    expect(doc).toContain('500');
    expect(doc).toContain('TOTAL_CALL_BUDGET_EXCEEDED');
    expect(doc).toMatch(/JSON/);
  });

  it('walks the 55.2 flow tools and never a retiring tool (55.4 boundary)', async () => {
    const doc = await readSkill();
    expect(doc).toContain('hammoc_runner_dry_run');
    expect(doc).toContain('hammoc_runner_spawn');
    expect(doc).toContain('hammoc_runner_wait');
    expect(doc).not.toContain('hammoc_queue_');
    expect(doc).not.toContain('hammoc_session_spawn');
    expect(doc).not.toContain('hammoc_session_wait');
  });
});
