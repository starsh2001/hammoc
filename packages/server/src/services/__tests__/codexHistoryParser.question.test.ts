/**
 * Codex's blocking question (`request_user_input`) restores as the card a Claude
 * question restores as — AskUserQuestion with the picks keyed by question text.
 * Record shapes from a live 0.159.3 rollout (2026-10-24).
 */

import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { parseCodexRollout } from '../codexHistoryParser.js';

const QUESTIONS = {
  questions: [
    {
      header: 'Codename',
      id: 'release_codename',
      question: 'Which release codename do you want?',
      options: [
        { label: 'alpha', description: 'Choose alpha as the release codename.' },
        { label: 'beta', description: 'Choose beta as the release codename.' },
      ],
    },
  ],
};

describe('parseCodexRollout with a blocking question', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'codex-question-parser-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  function line(payload: Record<string, unknown>, timestamp = '2026-10-24T01:25:29.000Z') {
    return JSON.stringify({ timestamp, type: 'response_item', payload });
  }

  async function restore(name: string, output: string) {
    const rollout = path.join(tmp, `${name}.jsonl`);
    writeFileSync(
      rollout,
      [
        line({ type: 'function_call', name: 'request_user_input', arguments: JSON.stringify(QUESTIONS), call_id: `call_${name}` }),
        line({ type: 'function_call_output', call_id: `call_${name}`, output }, '2026-10-24T01:25:31.000Z'),
      ].join('\n') + '\n'
    );
    const tools = (await parseCodexRollout(rollout, `thread-${name}`)).filter((m) => m.type === 'tool_use');
    expect(tools).toHaveLength(1);
    return tools[0];
  }

  it('an answered question becomes an answered AskUserQuestion card', async () => {
    const card = await restore('answered', JSON.stringify({ answers: { release_codename: { answers: ['alpha'] } } }));
    expect(card.toolName).toBe('AskUserQuestion');
    expect(card.toolInput).toEqual(QUESTIONS);
    expect(card.toolResult?.success).toBe(true);
    expect(card.toolResult?.answers).toEqual({ 'Which release codename do you want?': 'alpha' });
  });

  it('a question nobody answered is an unanswered card, not an answer', async () => {
    const card = await restore('empty', JSON.stringify({ answers: { release_codename: { answers: [] } } }));
    expect(card.toolName).toBe('AskUserQuestion');
    expect(card.toolResult?.success).toBe(false);
    expect(card.toolResult?.answers).toBeUndefined();
  });

  it('a question the turn stopped on (0.164.0 string output) is an unanswered card, questions intact (RU-08 v2 #27)', async () => {
    const card = await restore('stopped', 'aborted by user after 8.5s');
    expect(card.toolName).toBe('AskUserQuestion');
    expect(card.toolInput).toEqual(QUESTIONS);
    expect(card.toolResult).toEqual({ success: false, error: 'aborted by user after 8.5s' });
  });

  it('a refused call stays a plain tool card', async () => {
    const card = await restore('refused', 'request_user_input is unavailable in Default mode');
    expect(card.toolName).toBe('request_user_input');
    expect(card.toolResult?.output).toBe('request_user_input is unavailable in Default mode');
  });
});
