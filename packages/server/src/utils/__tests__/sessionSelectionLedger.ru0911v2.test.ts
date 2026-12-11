/** RU-09.1.1 v2 #23: a relocated project's parked model / effort picks follow its new slug. */
import { afterEach, describe, expect, it } from 'vitest';
import { noteSessionSelection, peekSessionSelection, relocateSessionSelections, resetSessionSelectionLedger } from '../sessionSelectionLedger.js';

afterEach(() => resetSessionSelectionLedger());

describe('relocateSessionSelections', () => {
  it("moves the old slug's parks (any casing on Windows) to the new slug, leaves others", () => {
    noteSessionSelection('D--old', 's1', { model: 'opus' });
    noteSessionSelection('D--other', 's2', { effort: 'high' });
    relocateSessionSelections(process.platform === 'win32' ? 'd--OLD' : 'D--old', 'D--new');
    expect(peekSessionSelection('D--new', 's1')).toEqual({ model: 'opus' });
    expect(peekSessionSelection('D--old', 's1')).toBeUndefined();
    expect(peekSessionSelection('D--other', 's2')).toEqual({ effort: 'high' });
  });
});
