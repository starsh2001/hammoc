/**
 * A number box that saves on blur / Enter only — never per keystroke. Saving
 * every key stored the half-typed values in between (clearing the box and
 * typing "0" for 0.5 saved 0, which several settings read as "off").
 * Empty commits `undefined` (back to the default); a non-number reverts, and
 * so does a value `onCommit` refuses by returning false (out of range).
 */

import { useEffect, useRef, useState, type InputHTMLAttributes } from 'react';

type NativeProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange' | 'onBlur' | 'onFocus' | 'onKeyDown'>;

interface CommittedNumberInputProps extends NativeProps {
  value: number | undefined;
  onCommit: (value: number | undefined) => boolean | void;
}

export function CommittedNumberInput({ value, onCommit, ...inputProps }: CommittedNumberInputProps) {
  const [draft, setDraft] = useState(value === undefined ? '' : String(value));
  const focusedRef = useRef(false);

  // Follow the stored value (another device, a reset) unless the user is typing.
  useEffect(() => {
    if (!focusedRef.current) setDraft(value === undefined ? '' : String(value));
  }, [value]);

  const commit = () => {
    focusedRef.current = false;
    const trimmed = draft.trim();
    const next = trimmed === '' ? undefined : Number(trimmed);
    const revert = () => setDraft(value === undefined ? '' : String(value));
    if (next !== undefined && !Number.isFinite(next)) {
      revert();
      return;
    }
    if (next !== value && onCommit(next) === false) revert();
  };

  return (
    <input
      {...inputProps}
      type="number"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onFocus={() => { focusedRef.current = true; }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
      }}
    />
  );
}
