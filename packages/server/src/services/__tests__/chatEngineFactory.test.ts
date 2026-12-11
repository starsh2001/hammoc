import { describe, it, expect } from 'vitest';
import { createChatEngine } from '../chatEngineFactory.js';
import { ChatService } from '../chatService.js';
import { CodexChatEngine } from '../codexChatEngine.js';

describe('createChatEngine', () => {
  it("returns a ChatService instance for ('claude', 'sdk')", () => {
    const engine = createChatEngine('claude', 'sdk', { workingDirectory: '/tmp', permissionMode: 'default' });
    expect(engine).toBeInstanceOf(ChatService);
  });

  it("exposes the ChatEngine external surface for the 'sdk' engine", () => {
    const engine = createChatEngine('claude', 'sdk', {});
    // The four members the two conversation call sites actually depend on.
    expect(typeof engine.sendMessageWithCallbacks).toBe('function');
    expect(typeof engine.setPermissionMode).toBe('function');
    expect(typeof engine.getPermissionMode).toBe('function');
    expect(engine.rewindWarning).toBeNull();
  });

  it("forwards config to the 'sdk' engine (permission mode reflected)", () => {
    const engine = createChatEngine('claude', 'sdk', { permissionMode: 'bypassPermissions' });
    expect(engine.getPermissionMode()).toBe('bypassPermissions');
  });

  // ISSUE-132: ('claude', 'cli') is refused at the spawn path. The CLI engine class
  // itself is untouched — only this leg of the switch is closed — so these assertions
  // describe the BLOCK, not the engine. Re-opening the mode (flip
  // CLI_ENGINE_MODE_BLOCKED in shared) is what makes the old construction tests
  // meaningful again.
  it("refuses ('claude', 'cli') with the block reason (ISSUE-132)", () => {
    expect(() => createChatEngine('claude', 'cli', { workingDirectory: '/tmp', permissionMode: 'default' }))
      .toThrow(/ISSUE-132/);
  });

  it("never silently substitutes the SDK engine for a 'cli' request", () => {
    // The refusal must be loud: no ChatService, no CliChatEngine, no engine at all.
    let engine: unknown;
    expect(() => { engine = createChatEngine('claude', 'cli', {}); }).toThrow();
    expect(engine).toBeUndefined();
  });

  it("ignores cliBinaryPath for the 'sdk' engine — it stays a ChatService (Story 33.3)", () => {
    const engine = createChatEngine('claude', 'sdk', { workingDirectory: '/tmp', cliBinaryPath: '/opt/claude/bin/claude' });
    expect(engine).toBeInstanceOf(ChatService);
  });

  it("returns a CodexChatEngine for 'codex' regardless of mode (Story 41.3 — mode is Claude-only)", () => {
    // The provider axis routes FIRST; on the codex branch the sdk/cli
    // transmission sub-switch is ignored by documented orthogonality.
    const sdkModeEngine = createChatEngine('codex', 'sdk', { workingDirectory: '/tmp' });
    const cliModeEngine = createChatEngine('codex', 'cli', { workingDirectory: '/tmp' });
    expect(sdkModeEngine).toBeInstanceOf(CodexChatEngine);
    expect(cliModeEngine).toBeInstanceOf(CodexChatEngine);
  });

  it("exposes the ChatEngine external surface for the 'codex' engine", () => {
    const engine = createChatEngine('codex', 'sdk', {});
    expect(typeof engine.sendMessageWithCallbacks).toBe('function');
    expect(typeof engine.setPermissionMode).toBe('function');
    expect(typeof engine.getPermissionMode).toBe('function');
    expect(engine.rewindWarning).toBeNull();
    expect(typeof engine.rewindFiles).toBe('function');
  });

  it("forwards config to the 'codex' engine (permission mode stored, engine-inert)", () => {
    const engine = createChatEngine('codex', 'sdk', { permissionMode: 'bypassPermissions' });
    expect(engine.getPermissionMode()).toBe('bypassPermissions');
  });
});
