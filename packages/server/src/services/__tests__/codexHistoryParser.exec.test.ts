/**
 * Exec-harness unwrap tests (cli ≥0.144.5 rollout dialect).
 *
 * Newer rollouts persist shell runs AND file edits as one custom_tool_call
 * named `exec` whose input is a JS harness program string (contract change
 * log 2026-09-09). Single-purpose programs must unwrap back to the 0.107-era
 * restore vocabulary (`shell_command` / `apply_patch`) so the UI's labels,
 * command line and patch-diff extraction keep working; anything mixed or
 * opaque must stay a generic `exec` card.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { parseCodexRollout, unwrapExecHarnessCall } from '../codexHistoryParser.js';

describe('unwrapExecHarnessCall', () => {
  it('unwraps a single shell_command call with a static JSON argument (observed shape)', () => {
    const program =
      'const r = await tools.shell_command({"command":"Get-Content README.md -TotalCount 240","workdir":"D:\\\\work\\\\my-lib","timeout_ms":20000}); text(r.output)';
    expect(unwrapExecHarnessCall(program)).toEqual({
      name: 'shell_command',
      input: {
        command: 'Get-Content README.md -TotalCount 240',
        workdir: 'D:\\work\\my-lib',
        timeout_ms: 20000,
      },
    });
  });

  it('unwraps a direct-literal apply_patch call, unescaping the envelope', () => {
    const program =
      'text(await tools.apply_patch("*** Begin Patch\\n*** Update File: src/a.ts\\n@@\\n-old\\n+new\\n*** End Patch\\n"))';
    const out = unwrapExecHarnessCall(program);
    expect(out?.name).toBe('apply_patch');
    expect(out?.input.input).toBe(
      '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch\n'
    );
  });

  it('unwraps an apply_patch call fed through a const (observed shape)', () => {
    const program =
      'const patch = "*** Begin Patch\\n*** Add File: b.txt\\n+hi\\n*** End Patch";\nconst r = await tools.apply_patch(patch);\ntext(r);';
    const out = unwrapExecHarnessCall(program);
    expect(out?.name).toBe('apply_patch');
    expect(out?.input.input).toContain('*** Add File: b.txt');
  });

  it('keeps a mixed shell+patch program as a generic exec card', () => {
    const program =
      'await tools.shell_command({"command":"mkdir out"}); await tools.apply_patch("*** Begin Patch\\n*** Add File: out/x.txt\\n+1\\n*** End Patch");';
    expect(unwrapExecHarnessCall(program)).toBeNull();
  });

  it('keeps a program with two shell calls generic', () => {
    const program =
      'await tools.shell_command({"command":"a"}); await tools.shell_command({"command":"b"});';
    expect(unwrapExecHarnessCall(program)).toBeNull();
  });

  it('keeps a non-static shell argument generic', () => {
    expect(unwrapExecHarnessCall('const args = buildArgs(); await tools.shell_command(args);')).toBeNull();
  });

  it('unwraps a multiline object literal with unquoted keys (observed shape)', () => {
    const program =
      'const r = await tools.shell_command({\n  command: "rg -n \'TODO\' packages/server",\n  workdir: "D:\\\\repo\\\\hammoc",\n  timeout_ms: 60000\n});\ntext(r.output)';
    expect(unwrapExecHarnessCall(program)).toEqual({
      name: 'shell_command',
      input: { command: "rg -n 'TODO' packages/server", workdir: 'D:\\repo\\hammoc' },
    });
  });

  it('keeps a template-substituted command generic even with one call site (observed map shape)', () => {
    const program =
      "const paths=['a','b'];\nconst rs=await Promise.all(paths.map(p=>tools.shell_command({command:`Get-Content '${p}'`})));";
    expect(unwrapExecHarnessCall(program)).toBeNull();
  });

  it('keeps other harness tools generic', () => {
    expect(unwrapExecHarnessCall('const t = await tools.read_file({"path":"x"}); text(t);')).toBeNull();
  });

  it('ignores a patch envelope inside a template literal with substitutions (not statically known)', () => {
    const program =
      'const p = `*** Begin Patch\\n${hunks}\\n*** End Patch`; await tools.apply_patch(p);';
    expect(unwrapExecHarnessCall(program)).toBeNull();
  });

  it('is not derailed by an apostrophe in a line comment', () => {
    const program = "// don't touch anything else\nconst r = await tools.shell_command({\"command\":\"echo hi\"}); text(r)";
    expect(unwrapExecHarnessCall(program)).toEqual({
      name: 'shell_command',
      input: { command: 'echo hi' },
    });
  });

  it('requires an actual apply_patch call, not just an envelope-shaped string', () => {
    const program = 'const doc = "*** Begin Patch\\n*** End Patch"; text(doc);';
    expect(unwrapExecHarnessCall(program)).toBeNull();
  });
});

describe('parseCodexRollout with exec-harness records', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'codex-exec-parser-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  function line(payload: Record<string, unknown>, timestamp = '2026-09-09T10:00:00.000Z') {
    return JSON.stringify({ timestamp, type: 'response_item', payload });
  }

  it('restores exec records under the unwrapped vocabulary and keeps opaque ones generic', async () => {
    const patchProgram =
      'text(await tools.apply_patch("*** Begin Patch\\n*** Update File: src/a.ts\\n@@\\n-1\\n+2\\n*** End Patch\\n"))';
    const shellProgram =
      'const r = await tools.shell_command({"command":"echo hi","workdir":"D:\\\\w"}); text(r.output)';
    const opaqueProgram = 'await tools.shell_command({"command":"a"}); await tools.shell_command({"command":"b"});';

    const rollout = path.join(tmp, 'rollout-exec.jsonl');
    writeFileSync(
      rollout,
      [
        line({ type: 'custom_tool_call', name: 'exec', call_id: 'call_patch', input: patchProgram }),
        line(
          {
            type: 'custom_tool_call_output',
            call_id: 'call_patch',
            output: JSON.stringify({ output: 'Success. Updated the following files:\nM src/a.ts', metadata: { exit_code: 0 } }),
          },
          '2026-09-09T10:00:02.000Z'
        ),
        line({ type: 'custom_tool_call', name: 'exec', call_id: 'call_shell', input: shellProgram }),
        line(
          {
            type: 'custom_tool_call_output',
            call_id: 'call_shell',
            output: JSON.stringify({ output: 'hi', metadata: { exit_code: 0 } }),
          },
          '2026-09-09T10:00:03.000Z'
        ),
        line({ type: 'custom_tool_call', name: 'exec', call_id: 'call_opaque', input: opaqueProgram }),
      ].join('\n') + '\n'
    );

    const messages = await parseCodexRollout(rollout, 'thread-exec');
    const tools = messages.filter((m) => m.type === 'tool_use');
    expect(tools).toHaveLength(3);

    expect(tools[0].toolName).toBe('apply_patch');
    expect(tools[0].toolInput?.input).toContain('*** Update File: src/a.ts');
    expect(tools[0].toolResult?.success).toBe(true);
    expect(tools[0].toolResult?.output).toContain('Success. Updated the following files:');

    expect(tools[1].toolName).toBe('shell_command');
    expect(tools[1].toolInput).toEqual({ command: 'echo hi', workdir: 'D:\\w' });
    expect(tools[1].toolResult?.output).toBe('hi');

    expect(tools[2].toolName).toBe('exec');
    expect(tools[2].toolInput).toEqual({ input: opaqueProgram });
  });
});
