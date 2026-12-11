/**
 * Invocation form generated from a saved script's @hammoc-params declaration
 * (Story 54.3, AC2): string / number / boolean inputs, a JSON text area for
 * `json`, required marks and declared defaults. A malformed declaration falls
 * back to a raw JSON-arguments box (the run is still allowed). The server
 * validates again before it creates the instance. A field's error shows under
 * that field, and only once the user has left it — an untouched required
 * field is marked "필수", never reported as a mistake.
 */

import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RunnerScriptEntry, RunnerScriptParamDecl } from '@hammoc/shared';

export type InvocationResult = { ok: true; args: Record<string, unknown> | undefined } | { ok: false; error: string };

interface Props {
  script: RunnerScriptEntry;
  /** Reports how the current inputs resolve to arguments (or why not). */
  onChange: (result: InvocationResult) => void;
}

type Values = Record<string, string | boolean>;

function initialValue(decl: RunnerScriptParamDecl): string | boolean {
  if (decl.type === 'boolean') return decl.default === true;
  if (decl.default === undefined) return '';
  return decl.type === 'json' ? JSON.stringify(decl.default, null, 2) : String(decl.default);
}

export function InvocationForm({ script, onChange }: Props) {
  const { t } = useTranslation('common');
  const params = 'params' in script ? script.params : null;
  // Value identity, not reference identity (RU-15 #13): every list refetch
  // (a save in the same panel, a delete) rebuilds the script objects, and a
  // reference-keyed memo re-fired the reset below, wiping the user's inputs
  // under an unchanged declaration.
  const paramsKey = params === null ? null : JSON.stringify(params);
  const entries = useMemo(() => Object.entries(params ?? {}), [paramsKey]); // keyed on the VALUE, deliberately not on `params`
  const [values, setValues] = useState<Values>(() => Object.fromEntries(entries.map(([n, d]) => [n, initialValue(d)])));
  const [rawArgs, setRawArgs] = useState('');
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());

  // Reset the inputs when another script is selected (or its declaration
  // actually changes — `entries` is keyed on the declaration's value).
  useEffect(() => {
    setValues(Object.fromEntries(entries.map(([n, d]) => [n, initialValue(d)])));
    setRawArgs('');
    setTouched(new Set());
  }, [script.name, entries]);

  const { result, fieldErrors } = useMemo<{ result: InvocationResult; fieldErrors: ReadonlyMap<string, string> }>(() => {
    if (!params) return { result: rawResult(), fieldErrors: new Map() };
    // Entries first, object last (RU-15 2회차 검증 #3-R): the declaration
    // grammar admits `__proto__` as a parameter name, and a plain
    // `args[name] = value` assignment on that name hits the prototype
    // setter instead of creating the property — the typed value silently
    // vanished before the request. Object.fromEntries defines own data
    // properties, so every declared name survives to the payload.
    const argEntries: Array<[string, unknown]> = [];
    // A Map, not an object: `__proto__` is a legal parameter name, and
    // `errors[name] = …` on it would hit the prototype setter and lose the
    // error — letting a run through with a required value missing.
    const errors = new Map<string, string>();
    for (const [name, decl] of entries) {
      const value = values[name];
      if (decl.type === 'boolean') {
        argEntries.push([name, value === true]);
        continue;
      }
      const text = typeof value === 'string' ? value : '';
      if (text.trim() === '') {
        if (decl.required && decl.default === undefined) errors.set(name, t('runnerHub.launch.argRequiredMissing'));
        continue;
      }
      if (decl.type === 'number') {
        const n = Number(text);
        if (!Number.isFinite(n)) errors.set(name, t('runnerHub.launch.numberInvalid'));
        else argEntries.push([name, n]);
      } else if (decl.type === 'json') {
        try {
          argEntries.push([name, JSON.parse(text)]);
        } catch (err) {
          errors.set(name, t('runnerHub.launch.argsJsonInvalid', { error: (err as Error).message }));
        }
      } else {
        argEntries.push([name, text]);
      }
    }
    const first = errors.values().next().value;
    return {
      result: first !== undefined ? { ok: false, error: first } : { ok: true, args: Object.fromEntries(argEntries) },
      fieldErrors: errors,
    };

    function rawResult(): InvocationResult {
      if (rawArgs.trim() === '') return { ok: true, args: undefined };
      try {
        const parsed: unknown = JSON.parse(rawArgs);
        // SM Decision 10 (RU-15 #10): api.args is a JSON object on every
        // path — the malformed-declaration fallback included (the server
        // refuses it too; this is the inline error).
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return { ok: false, error: t('runnerHub.launch.argsNotObject') };
        }
        return { ok: true, args: parsed as Record<string, unknown> };
      } catch (err) {
        return { ok: false, error: t('runnerHub.launch.argsJsonInvalid', { error: (err as Error).message }) };
      }
    }
  }, [params, entries, values, rawArgs, t]);

  useEffect(() => {
    onChange(result);
  }, [result, onChange]);

  const touch = (name: string) => setTouched((prev) => (prev.has(name) ? prev : new Set(prev).add(name)));

  const inputClass =
    'w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-surface-line bg-white dark:bg-surface-page text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500';

  if (!params) {
    return (
      <div className="space-y-1" data-testid="runner-invocation-form" data-fallback="true">
        <p className="text-xs text-red-600 dark:text-red-400">
          {t('runnerHub.launch.paramsError')}: {'paramsError' in script ? script.paramsError : ''}
        </p>
        <p className="text-xs text-gray-500 dark:text-gray-400">{t('runnerHub.launch.paramsErrorHint')}</p>
        <label className="block text-xs font-medium text-gray-700 dark:text-gray-300" htmlFor="runner-raw-args">
          {t('runnerHub.launch.argsJson')}
        </label>
        <textarea id="runner-raw-args" className={`${inputClass} font-mono`} rows={4} value={rawArgs} onChange={(e) => setRawArgs(e.target.value)} />
        {!result.ok && <p className="text-xs text-red-600 dark:text-red-400" role="alert">{result.error}</p>}
      </div>
    );
  }

  if (entries.length === 0) {
    return null;
  }

  return (
    <div className="space-y-3" data-testid="runner-invocation-form">
      {entries.map(([name, decl]) => {
        const id = `runner-param-${name}`;
        const label = (
          <span className="min-w-0 text-xs font-medium text-gray-700 dark:text-gray-300">
            {name}
            <span className="ml-1 font-normal text-gray-400">({decl.type})</span>
            {decl.required && <span className="ml-1 text-red-600 dark:text-red-400">{t('runnerHub.launch.required')}</span>}
          </span>
        );
        const set = (v: string | boolean) => setValues((prev) => ({ ...prev, [name]: v }));
        const shownError = touched.has(name) ? fieldErrors.get(name) : undefined;
        const describedBy =
          [shownError !== undefined ? `${id}-error` : '', decl.description ? `${id}-desc` : ''].filter(Boolean).join(' ') || undefined;
        return (
          <div key={name} className="space-y-1">
            {decl.type === 'boolean' ? (
              <label className="flex items-center gap-2" htmlFor={id}>
                <input id={id} type="checkbox" checked={values[name] === true} onChange={(e) => set(e.target.checked)} />
                {label}
              </label>
            ) : (
              <>
                <label className="block" htmlFor={id}>
                  {label}
                </label>
                {decl.type === 'json' ? (
                  <textarea
                    id={id}
                    className={`${inputClass} font-mono`}
                    rows={3}
                    value={String(values[name] ?? '')}
                    onChange={(e) => set(e.target.value)}
                    onBlur={() => touch(name)}
                    aria-invalid={shownError !== undefined || undefined}
                    aria-describedby={describedBy}
                  />
                ) : (
                  <input
                    id={id}
                    type={decl.type === 'number' ? 'number' : 'text'}
                    className={inputClass}
                    value={String(values[name] ?? '')}
                    onChange={(e) => set(e.target.value)}
                    onBlur={() => touch(name)}
                    aria-invalid={shownError !== undefined || undefined}
                    aria-describedby={describedBy}
                  />
                )}
              </>
            )}
            {shownError !== undefined && (
              <p id={`${id}-error`} className="text-xs text-red-600 dark:text-red-400" role="alert">
                {shownError}
              </p>
            )}
            {decl.description && (
              <p id={`${id}-desc`} className="text-xs text-gray-500 dark:text-gray-400">
                {decl.description}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
