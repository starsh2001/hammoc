/**
 * Story 55.2: safe string embedding for GENERATED HammocScript (hm.js)
 * source — the loop-card generators and the story launcher all splice
 * user-controlled text (snippet expansions, script names, story numbers)
 * into script source, so the embedding rule lives in ONE place (ISSUE-143:
 * "the generator stringifies safely").
 *
 * Template-literal form on purpose: multi-line prompts (snippet expansions
 * are whole markdown documents) stay readable in the generated source the
 * user reviews in the hub editor before running.
 */

/** Escape text for splicing INSIDE a backtick template literal. */
export function escapeScriptTemplateText(text: string): string {
  // Backslash first (it is the escape character itself), then the two
  // sequences that terminate/interpolate a template literal.
  return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
}

/** Wrap text as a complete backtick template literal. */
export function scriptTemplateLiteral(text: string): string {
  return `\`${escapeScriptTemplateText(text)}\``;
}

/**
 * The one loop shape both methodology cards generate (Story 55.2 AC1/AC2):
 * every iteration opens a BLANK new session (the cold-context premise the
 * old `@new` per iteration carried), sends the prompts in order, and exits
 * early when a response carries `NOTHING_TO_WORK` (the queue's substring
 * `until` semantics — `prompt()` resolves to the response text, so the
 * check is equivalent). A multi-prompt snippet expansion becomes sequential
 * `prompt()` calls inside the iteration (the runner translation of the
 * queue splicing expanded items in).
 *
 * `engine` pins the session engine of every iteration — `'claude'` included,
 * so the saved source records the engine it ran on. Absent = `api.session()`,
 * which the runner contract defines as Claude (unchanged). The dashboard loop
 * cards always pass one (BS-38): the selector's pick, or on Default the
 * project's effective default engine resolved at generation time — never the
 * bare call, whose meaning a later settings change must not alter on replay.
 */
export function buildPromptLoopSource(
  max: number,
  prompts: readonly string[],
  engine?: 'claude' | 'codex',
): string {
  const promptLines = prompts.map((p) => `  ${scriptTemplateLiteral(p)},`).join('\n');
  const sessionCall = engine === undefined ? 'api.session()' : `api.session({ engine: '${engine}' })`;
  return [
    `// Iteration cap ${max} comes from the project settings. The runner's total`,
    '// call budget (500 calls/instance) still applies independently — a cap that',
    '// exceeds it error-pauses the instance with TOTAL_CALL_BUDGET_EXCEEDED.',
    'const prompts = [',
    promptLines,
    '];',
    `for (let i = 1; i <= ${max}; i++) {`,
    // Logged at the START of the iteration: the hub shows the latest log line
    // as the instance's progress.
    `  api.log('iteration ' + i + '/' + ${max});`,
    `  const s = await ${sessionCall};`,
    '  let done = false;',
    '  for (const p of prompts) {',
    '    const res = String(await s.prompt(p));',
    "    if (res.includes('NOTHING_TO_WORK')) {",
    '      done = true;',
    '      break;',
    '    }',
    '  }',
    '  if (done) {',
    `    api.log('iteration ' + i + '/' + ${max} + ' — NOTHING_TO_WORK, stopping early');`,
    '    break;',
    '  }',
    '}',
  ].join('\n');
}
