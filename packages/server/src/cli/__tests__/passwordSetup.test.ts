import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  isPasswordConfigured: vi.fn(),
  verifyPassword: vi.fn(),
  setPassword: vi.fn(),
  resetPassword: vi.fn(),
}));

vi.mock('../../services/authConfigService.js', () => ({
  AuthConfigService: vi.fn(() => auth),
}));

import { resetPassword } from '../passwordSetup.js';

type FakeStdin = PassThrough & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };

describe('resetPassword prompts', () => {
  const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const originalStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  let stdin: FakeStdin;
  let written: string[];
  let answers: string[];

  const useStdin = (tty: boolean) => {
    stdin = new PassThrough() as FakeStdin;
    if (tty) {
      stdin.isTTY = true;
      stdin.setRawMode = vi.fn();
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    }
    Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    written = [];
    answers = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    // Answer each prompt the way a person types: only after it is shown.
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      const text = String(chunk);
      written.push(text);
      if (/password: $/.test(text) && answers.length) {
        const next = answers.shift()!;
        setImmediate(() => stdin.write(stdin.isTTY ? `${next}\r` : `${next}\n`));
      }
      return true;
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, 'stdin', originalStdin);
    if (originalStdoutIsTTY) Object.defineProperty(process.stdout, 'isTTY', originalStdoutIsTTY);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  });

  it('never echoes what is typed at a terminal', async () => {
    useStdin(true);
    auth.isPasswordConfigured.mockReturnValue(true);
    auth.verifyPassword.mockResolvedValue(true);
    answers = ['current-secret-1', 'brand-new-secret-2', 'brand-new-secret-2'];

    await resetPassword();

    expect(auth.verifyPassword).toHaveBeenCalledWith('current-secret-1');
    expect(auth.resetPassword).toHaveBeenCalledWith('brand-new-secret-2');
    const screen = written.join('');
    expect(screen).toContain('Enter current password: ');
    expect(screen).not.toContain('current-secret-1');
    expect(screen).not.toContain('brand-new-secret-2');
  }, 5000);

  it('reads every line of piped input, even when it all arrives at once', async () => {
    useStdin(false);
    auth.isPasswordConfigured.mockReturnValue(false);
    stdin.write('piped-secret-123\npiped-secret-123\n');

    await resetPassword();

    expect(auth.setPassword).toHaveBeenCalledWith('piped-secret-123');
  }, 5000);

  it('stops with an error when the input ends before a password is given', async () => {
    useStdin(false);
    auth.isPasswordConfigured.mockReturnValue(false);
    stdin.end('only-one-line\n');

    await expect(resetPassword()).rejects.toThrow('process.exit(1)');
    expect(auth.setPassword).not.toHaveBeenCalled();
  }, 5000);
});
