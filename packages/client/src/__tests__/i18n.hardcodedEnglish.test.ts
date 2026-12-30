/**
 * RU-13.6 v2 #29 — no hand-written English on screen.
 *
 * The key-parity tests compare the translation files with each other, so a string typed
 * straight into the code never shows up in them: it reads fine in English and stays English in
 * the other five languages. This test parses every app source file and collects the English
 * text that reaches the screen without a translation key:
 *   - JSX text,
 *   - string `aria-label` / `title` / `placeholder` / `alt` attributes (template literals too),
 *   - string arguments of `addSystemSegment`, `setError` and `toast` calls.
 * The result must equal the exception list below, where every entry says why it stays.
 */

import { describe, it, expect } from 'vitest';
import ts from 'typescript';

const SOURCES = import.meta.glob('../**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const isAppSource = (file: string) =>
  !file.includes('__tests__') && !file.includes('test-utils') && !/\.test\.tsx?$/.test(file) && !file.includes('/locales/');

/** An English word: two or more Latin letters. */
const ENGLISH_WORD = /[A-Za-z]{2,}/;
const SCREEN_ATTRIBUTES = new Set(['aria-label', 'title', 'placeholder', 'alt']);
const SCREEN_CALLS = new Set(['addSystemSegment', 'setError']);
/** `toast.dismiss(id)` takes an id, not a message. */
const TOAST_MESSAGE_CALLS = new Set(['success', 'error', 'warning', 'info', 'message', 'loading']);

const PRODUCT = 'product name';
const COMMAND_TOKEN = 'command syntax token';

/**
 * `file :: text` → why it is not translated. `file` is relative to `src/`; template literal
 * values are shown as `${}`. Strings kept in data (such as the board's fallback badge label,
 * which the badge always replaces with the document status) are outside this scan.
 */
const EXCEPTIONS = new Map<string, string>([
  ['components/BrandLogo.tsx :: Hammoc', PRODUCT],
  ['components/SplashLogo.tsx :: Hammoc', PRODUCT],
  ['components/settings/AboutSection.tsx :: Hammoc', PRODUCT],
  ['pages/ProjectListPage.tsx :: Hammoc', PRODUCT],
  ['components/EngineSelector.tsx :: Claude', PRODUCT],
  ['components/EngineSelector.tsx :: Codex', PRODUCT],
  ['components/representative/HamiSettingsDialog.tsx :: Claude', PRODUCT],
  ['components/representative/HamiSettingsDialog.tsx :: Codex', PRODUCT],
  ['pages/SettingsPage.tsx :: Telegram', PRODUCT],
  ['components/settings/TelegramSettingsSection.tsx :: @BotFather', 'Telegram bot handle'],
  ['components/settings/TelegramSettingsSection.tsx :: @userinfobot', 'Telegram bot handle'],
  ['components/settings/TelegramSettingsSection.tsx :: Bot Token', 'Telegram field name — every language keeps it in English (telegram.botToken)'],
  ['components/settings/TelegramSettingsSection.tsx :: Chat ID', 'Telegram field name — every language keeps it in English (telegram.chatId)'],
  ['components/MessageBubble.tsx :: task-notification', 'SDK message tag name'],
  ['components/board/BoardCard.tsx :: Epic #', 'document id prefix (Epic #N)'],
  ['components/overview/NextStepRecommender.tsx :: Story', 'document id prefix (Story N)'],
  ['components/overview/grovespec/GrovespecSpecDocsCard.tsx :: ref/', 'folder name'],
  ['components/overview/grovespec/GrovespecSummaryCard.tsx :: brownfield', 'methodology term, kept untranslated on purpose (see the component)'],
  ['components/overview/grovespec/GrovespecSummaryCard.tsx :: greenfield', 'methodology term, kept untranslated on purpose (see the component)'],
  ['components/overview/weavedoc/WeavedocMaterialDetail.tsx :: coverage.md', 'file name (the WeaveDoc artifact the button opens)'],
  ['components/overview/weavedoc/WeavedocMaterialDetail.tsx :: status:', 'front-matter field name, shown verbatim with its on-disk value'],
  ['components/git/GitTab.tsx :: HTTPS:', 'protocol name'],
  ['components/git/GitTab.tsx :: SSH:', 'protocol name'],
  ['components/git/GitTab.tsx :: git config --global credential.helper store', 'shell command'],
  ['components/git/GitTab.tsx :: ssh-keygen -t ed25519', 'shell command'],
  ['components/settings/harness/ClaudeMdPanel.tsx :: <projectRoot>/CLAUDE.md', 'file path'],
  ['components/settings/harness/ClaudeMdPanel.tsx :: ~/.claude/CLAUDE.md', 'file path'],
  ['components/settings/harness/CommandEditor.tsx :: !`command`', COMMAND_TOKEN],
  ['components/settings/harness/CommandEditor.tsx :: $ARGUMENTS', COMMAND_TOKEN],
  ['components/settings/harness/CommandEditor.tsx :: @path/to/file', COMMAND_TOKEN],
  ['components/settings/harness/CommandEditor.tsx :: .bmad-core', 'folder name'],
  ['components/settings/harness/CommandEditor.tsx :: Read, Edit, Bash(git:*)', 'example value (tool names)'],
  ['components/settings/harness/CommandEditor.tsx :: [arg1] [arg2]', 'example value'],
  ['components/settings/harness/CommandEditor.tsx :: haiku', 'model alias value'],
  ['components/settings/harness/CommandEditor.tsx :: inherit', 'model alias value'],
  ['components/settings/harness/CommandEditor.tsx :: opus', 'model alias value'],
  ['components/settings/harness/CommandEditor.tsx :: sonnet', 'model alias value'],
  ['components/settings/harness/CommandPanel.tsx :: !cmd', COMMAND_TOKEN],
  ['components/settings/harness/CommandPanel.tsx :: args', COMMAND_TOKEN],
  ['components/settings/harness/CommandPanel.tsx :: my-command', 'example name'],
  ['components/settings/harness/SnippetPanel.tsx :: commit-and-done', 'example name'],
  ['components/scriptRunner/RunnerLaunchPanel.tsx :: my-script', 'example name'],
  ['components/onboarding/steps/ApiKeyStep.tsx :: sk-ant-...', 'API key prefix'],
  ['components/settings/harness/McpEditor.tsx :: http', 'transport name'],
  ['components/settings/harness/McpEditor.tsx :: sse', 'transport name'],
  ['components/settings/harness/McpEditor.tsx :: stdio', 'transport name'],
  ['components/settings/harness/McpEditor.tsx :: ws', 'transport name'],
  ['components/representative/HamiFloatingButton.tsx :: Alt+H', 'key name'],
  ['components/terminal/TerminalEmulator.tsx :: Shift', 'key name'],
  ['components/settings/AdvancedSettingsSection.tsx :: DEBUG', 'log level name'],
  ['components/settings/GlobalSettingsSection.tsx :: GB', 'unit'],
  ['components/settings/GlobalSettingsSection.tsx :: MB', 'unit'],
  ['hooks/useSpeechRecognition.ts :: not-supported', 'error code — ChatInput turns it into a translated toast'],
  ['hooks/useSpeechRecognition.ts :: start-failed', 'error code — ChatInput turns it into a translated toast'],
]);

function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((span) => '${}' + span.literal.text).join('');
  }
  return null;
}

function calleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    if (ts.isIdentifier(expr.expression) && expr.expression.text === 'toast') {
      return TOAST_MESSAGE_CALLS.has(expr.name.text) ? 'toast' : null;
    }
    return expr.name.text;
  }
  return null;
}

function collect(): string[] {
  const found: string[] = [];
  for (const [path, text] of Object.entries(SOURCES)) {
    if (!isAppSource(path)) continue;
    const file = path.replace(/^\.\.\//, '');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const add = (value: string) => {
      // JSX text keeps HTML entities as written (`&rarr;`, `&lt;`).
      const trimmed = value
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&[a-z]+;/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (ENGLISH_WORD.test(trimmed)) found.push(`${file} :: ${trimmed}`);
    };
    const visit = (node: ts.Node) => {
      if (ts.isJsxText(node)) {
        add(node.text);
      } else if (ts.isJsxAttribute(node) && SCREEN_ATTRIBUTES.has(node.name.getText(source)) && node.initializer) {
        const init = node.initializer;
        const value = ts.isStringLiteral(init) ? init.text : ts.isJsxExpression(init) && init.expression ? literalText(init.expression) : null;
        if (value !== null) add(value);
      } else if (ts.isCallExpression(node)) {
        const name = calleeName(node.expression);
        const first = node.arguments[0];
        if (name && (SCREEN_CALLS.has(name) || name === 'toast') && first) {
          const value = literalText(first);
          if (value !== null) add(value);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...new Set(found)].sort();
}

describe('RU-13.6 v2 #29 — hand-written English on screen', () => {
  const found = collect();

  it('reads the app sources', () => {
    expect(found.length).toBeGreaterThan(0);
  });

  it('every English screen string is translated or a listed exception', () => {
    expect(found.filter((entry) => !EXCEPTIONS.has(entry))).toEqual([]);
  });

  it('every exception still exists', () => {
    expect([...EXCEPTIONS.keys()].filter((entry) => !found.includes(entry))).toEqual([]);
  });
});
