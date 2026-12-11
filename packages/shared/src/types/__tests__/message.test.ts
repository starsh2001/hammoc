/**
 * Text-attachment saved-path note (Story BS-16 v2, UX-001).
 *
 * The note is the one string in this feature that two different layers have to
 * agree on: the websocket handler writes it onto the engine copy of a prompt,
 * and history replay has to recognize it in the SDK transcript to undo it. These
 * tests pin the round trip, so rewording the note in one place without the other
 * fails here instead of silently reintroducing "the reloaded message looks
 * nothing like the one that was sent".
 */
import { describe, it, expect } from 'vitest';
import { buildTextAttachmentNote, parseTextAttachmentNote } from '../message.js';

describe('text attachment saved-path note', () => {
  it('round-trips a single path, leaving the user prompt untouched', () => {
    const paths = ['/home/me/proj/.hammoc/uploads/notes.md'];
    const engineCopy = `read this please${buildTextAttachmentNote(paths)}`;

    expect(parseTextAttachmentNote(engineCopy)).toEqual({
      text: 'read this please',
      paths,
    });
  });

  it('round-trips multiple paths through the plural wording', () => {
    const paths = ['/p/.hammoc/uploads/a.txt', '/p/.hammoc/uploads/b.py'];
    const note = buildTextAttachmentNote(paths);

    // Guard the branch itself — the parser has to accept both wordings, so a
    // singular-only regex would pass the single-path test above and fail here.
    expect(note).toContain('text files saved');
    expect(note).toContain('read them with');
    expect(parseTextAttachmentNote(`hi${note}`)).toEqual({ text: 'hi', paths });
  });

  it('yields empty text when the user attached a file without typing anything', () => {
    // The send path builds `${content}${note}` with an empty content, and the
    // transcript is trimmed — so the note arrives with no leading blank line.
    const paths = ['/p/.hammoc/uploads/only.txt'];
    const engineCopy = buildTextAttachmentNote(paths).trim();

    expect(parseTextAttachmentNote(engineCopy)).toEqual({ text: '', paths });
  });

  it('keeps Windows paths intact, backslashes and drive letter included', () => {
    const paths = ['D:\\repo\\hammoc\\.hammoc\\uploads\\snippet-1.py'];

    expect(parseTextAttachmentNote(`x${buildTextAttachmentNote(paths)}`).paths).toEqual(paths);
  });

  it('returns content unchanged when there is no note', () => {
    const plain = 'just a normal message\nwith a second line';

    expect(parseTextAttachmentNote(plain)).toEqual({ text: plain, paths: [] });
  });

  it('does not mistake unrelated bracketed text for a note', () => {
    const decoy = 'see [Attached text file saved into the project] for details';

    expect(parseTextAttachmentNote(decoy)).toEqual({ text: decoy, paths: [] });
  });

  it('only strips a note that sits at the very end of the message', () => {
    // A note followed by more user text is not a note Hammoc appended — leaving
    // it in place is the honest outcome, since stripping it would eat real text.
    const middled = `${buildTextAttachmentNote(['/p/.hammoc/uploads/a.txt'])}\n\nand then I kept typing`;

    expect(parseTextAttachmentNote(middled).paths).toEqual([]);
  });

  it('rejects a quoted note with dash-rich paths without backtracking (PERF-001)', () => {
    // The six tests above all walk the SUCCESS path, which is linear and so can
    // never expose a backtracking blowup. This one walks the FAILURE path — a
    // note the user quoted with text after it, which the tail anchor is supposed
    // to decline — and that is where an ambiguous pattern has to try every parse
    // before giving up. " - " is ordinary in file names from other devices, and
    // BS-16 exists precisely to let users attach those.
    const dashRich = (i: number) =>
      `/p/.hammoc/uploads/Invoice - Acme - 2026 - Q${i} - final.md`;
    const quoted = `${buildTextAttachmentNote([1, 2, 3, 4, 5, 6].map(dashRich))}\n\ndoes this happen for images too?`;

    const started = Date.now();
    const result = parseTextAttachmentNote(quoted);
    const elapsed = Date.now() - started;

    expect(result).toEqual({ text: quoted, paths: [] });
    // The result assertion alone cannot fail on a regression — an ambiguous
    // pattern returns the same answer, just far too late. Elapsed time is the
    // real signal. Verified by restoring the optional newline and re-running:
    // 2,002ms against a 250ms budget, versus sub-millisecond as written. The
    // budget deliberately sits three orders of magnitude above the healthy cost,
    // because a false failure under load would be worse than a slow true one.
    expect(elapsed).toBeLessThan(250);
  });
});
