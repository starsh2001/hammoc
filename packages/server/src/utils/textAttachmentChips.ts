/**
 * Rebuild text-attachment chips from the paths a saved-path note announced
 * (Story BS-16 v2 / UX-001).
 *
 * On send, Hammoc keeps the note out of the user's own copy of the message and
 * shows the attachment as a chip instead. The engine copy carries the note, and
 * every engine persists the prompt it was given — so on reload the transcript
 * has the opposite of what was on screen: note visible, chip gone. Re-deriving
 * the chips (and stripping the note, see the call sites) makes a reloaded
 * message look like it did when it was sent.
 *
 * One home for both history parsers (Claude and Codex), so the two engines'
 * replays cannot drift apart on what a reloaded attachment looks like.
 *
 * URL-less by design, exactly like the live refs: the file lives in the project
 * tree, not in the session's image store, so there is nothing to link to yet.
 */

import { TEXT_ATTACHMENT_MIME, type ImageRef } from '@hammoc/shared';

export function textAttachmentChips(savedPaths: string[]): ImageRef[] {
  return savedPaths.map((p) => ({
    url: '',
    mimeType: TEXT_ATTACHMENT_MIME,
    // Name what actually landed on disk — sanitizing or a -N collision suffix can
    // make it differ from the name the user picked.
    name: p.split(/[\\/]/).filter(Boolean).pop() || p,
  }));
}
