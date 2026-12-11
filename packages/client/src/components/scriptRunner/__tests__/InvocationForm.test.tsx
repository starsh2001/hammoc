/**
 * InvocationForm — RU-15 2회차 검증 #3-R: the declaration grammar admits JS
 * built-in names, and the form's argument build used plain assignment, so a
 * value typed into a `__proto__`-named parameter silently vanished before
 * the request (the prototype setter ate it). The server then judged the
 * argument missing — a rejection or a silent default swap the user could
 * not explain. The args object must carry every declared name as an OWN
 * property that survives JSON serialization.
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import type { RunnerScriptEntry } from '@hammoc/shared';
import { InvocationForm, type InvocationResult } from '../InvocationForm';

function renderForm(paramsJson: string) {
  const script = { name: 'greet', size: 1, mtime: 'm', params: JSON.parse(paramsJson) } as RunnerScriptEntry;
  const onChange = vi.fn<(r: InvocationResult) => void>();
  render(<InvocationForm script={script} onChange={onChange} />);
  const last = () => onChange.mock.calls[onChange.mock.calls.length - 1][0];
  return { last };
}

describe('InvocationForm — built-in-named parameters (검증 #3-R)', () => {
  it('a typed __proto__ value becomes an OWN property and survives JSON serialization', () => {
    const { last } = renderForm('{"__proto__": {"type": "string", "required": true}, "who": {"type": "string"}}');
    fireEvent.change(screen.getByLabelText(/__proto__/), { target: { value: '1.1' } });
    fireEvent.change(screen.getByLabelText(/who/), { target: { value: 'kim' } });

    const result = last();
    expect(result.ok).toBe(true);
    const args = result.ok ? result.args! : {};
    expect(Object.prototype.hasOwnProperty.call(args, '__proto__')).toBe(true);
    // The wire shape is JSON — the key must still be there after a round trip.
    expect((JSON.parse(JSON.stringify(args)) as Record<string, unknown>)['__proto__']).toBe('1.1');
    expect((args as Record<string, unknown>).who).toBe('kim');
    // The build never swapped the object's prototype either.
    expect(Object.getPrototypeOf(args)).toBe(Object.prototype);
  });

  it('an empty required __proto__ still reports the missing-parameter error', () => {
    const { last } = renderForm('{"__proto__": {"type": "string", "required": true}}');
    const result = last();
    expect(result.ok).toBe(false);
  });
});
