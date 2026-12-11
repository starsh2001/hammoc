/**
 * `@uiw/react-codemirror` with line wrapping built in (Story BS-28).
 *
 * The text editor overlays are mounted globally at the app root, so anything they import
 * statically lands in the entry chunk. Building the `EditorView.lineWrapping` extension here,
 * inside the module they lazy-load, keeps the CodeMirror core out of the entry chunk — it
 * arrives with the editor, at the same moment the react-codemirror wrapper always did.
 *
 * react-codemirror swaps the whole editor configuration (`StateEffect.reconfigure`)
 * whenever `basicSetup` or `onChange` changes identity, and callers re-render on every
 * keystroke with fresh ones — that wiped config added at runtime, such as the find /
 * replace panel, which closed with its query after each replace or keystroke
 * (RU-12.2 v2 #26). `basicSetup` is pinned by value and `onChange` to one stable
 * function, so only a real change (theme, language, read-only) reconfigures; the search
 * state is part of the base config, so even those keep an open panel.
 */

import { forwardRef, useCallback, useMemo, useRef } from 'react';
import CodeMirror, { type ReactCodeMirrorProps, type ReactCodeMirrorRef } from '@uiw/react-codemirror';
import { EditorView } from '@codemirror/view';
import { search } from '@codemirror/search';

const WrappedCodeMirror = forwardRef<ReactCodeMirrorRef, ReactCodeMirrorProps>(
  function WrappedCodeMirror({ extensions, basicSetup, onChange, ...props }, ref) {
    const wrapped = useMemo(() => [EditorView.lineWrapping, search(), ...(extensions ?? [])], [extensions]);

    const setupKey = JSON.stringify(basicSetup ?? null);
    // Pinned by value (setupKey), not by the object's identity.
    const stableSetup = useMemo(() => basicSetup, [setupKey]);

    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const stableOnChange = useCallback<NonNullable<ReactCodeMirrorProps['onChange']>>(
      (value, viewUpdate) => onChangeRef.current?.(value, viewUpdate),
      [],
    );

    return (
      <CodeMirror
        ref={ref}
        {...props}
        basicSetup={stableSetup}
        onChange={stableOnChange}
        extensions={wrapped}
      />
    );
  },
);

export default WrappedCodeMirror;
