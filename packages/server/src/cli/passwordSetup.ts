import * as readline from 'node:readline';
import { Writable } from 'node:stream';
import { AuthConfigService } from '../services/authConfigService.js';
import { AuthConfigError, MIN_PASSWORD_LENGTH } from '@hammoc/shared';

/** 패스워드 확인 재시도 최대 횟수 */
const MAX_PASSWORD_RETRY = 3;

type PromptPassword = (message: string) => Promise<string>;

/**
 * 터미널에서 패스워드 입력 받기
 *
 * One readline interface serves the whole dialogue. A fresh interface per
 * prompt read ahead from stdin and its close() threw the buffered lines away,
 * so piped input lost every answer after the first. Lines are taken from the
 * interface's async iterator, which buffers lines that arrive before they are
 * asked for.
 *
 * Readline echoes typed characters to its output, so it writes to a sink and
 * the prompts go to stdout directly — the password never reaches the screen
 * (scrollback, screen recordings).
 */
function createPasswordPrompt(): { prompt: PromptPassword; close: () => void } {
  const sink = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = readline.createInterface({
    input: process.stdin,
    output: sink,
    terminal: Boolean(process.stdin.isTTY),
  });
  // Raw mode turns Ctrl+C into a readline event; without a listener the
  // interface would only pause and leave the process waiting.
  rl.on('SIGINT', () => {
    process.stdout.write('\n');
    process.exit(130);
  });
  const lines = rl[Symbol.asyncIterator]();

  const prompt: PromptPassword = async (message) => {
    process.stdout.write(message);
    const next = await lines.next();
    process.stdout.write('\n');
    if (next.done) {
      console.error('\nInput ended before a password was entered.\n');
      process.exit(1);
    }
    return next.value;
  };
  return { prompt, close: () => rl.close() };
}

/**
 * 패스워드 입력 및 확인 (최대 3회 재시도)
 */
async function promptPasswordWithConfirmation(promptPassword: PromptPassword): Promise<string> {
  for (let attempt = 1; attempt <= MAX_PASSWORD_RETRY; attempt++) {
    const password = await promptPassword('Enter password: ');
    const confirm = await promptPassword('Confirm password: ');

    if (password === confirm) {
      return password;
    }

    const remaining = MAX_PASSWORD_RETRY - attempt;
    if (remaining > 0) {
      console.log(`Passwords do not match. ${remaining} attempt(s) remaining.`);
    }
  }

  console.error('Maximum retry attempts exceeded.');
  process.exit(1);
}

/**
 * 패스워드 재설정 (--reset-password 옵션)
 */
export async function resetPassword(): Promise<void> {
  const { prompt, close } = createPasswordPrompt();
  try {
    await runPasswordDialogue(prompt);
  } finally {
    close();
  }
}

async function runPasswordDialogue(promptPassword: PromptPassword): Promise<void> {
  const authConfig = new AuthConfigService();

  if (!authConfig.isPasswordConfigured()) {
    console.log('\nNo password is currently configured.');
    console.log(`Please set your password (minimum ${MIN_PASSWORD_LENGTH} characters):\n`);

    const password = await promptPasswordWithConfirmation(promptPassword);
    try {
      await authConfig.setPassword(password);
    } catch (error) {
      if (error instanceof AuthConfigError) {
        console.error(`\nError: ${error.message}\n`);
        process.exit(1);
      }
      throw error;
    }
    console.log('\nPassword configured successfully!\n');
    return;
  }

  console.log('\nReset password for Hammoc.\n');

  // Verify current password
  const currentPassword = await promptPassword('Enter current password: ');
  const isValid = await authConfig.verifyPassword(currentPassword);

  if (!isValid) {
    console.error('\nIncorrect password.\n');
    process.exit(1);
  }

  console.log(`\nPlease set your new password (minimum ${MIN_PASSWORD_LENGTH} characters):\n`);

  const newPassword = await promptPasswordWithConfirmation(promptPassword);

  try {
    await authConfig.resetPassword(newPassword);
    console.log('\nPassword reset successfully!');
    // A running server notices the changed secret on its next request and
    // signs every existing browser session out (WebSocket connections too).
    console.log('Every existing sign-in is signed out (a running server applies this on its next request).\n');
  } catch (error) {
    if (error instanceof AuthConfigError) {
      console.error(`\nError: ${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}
