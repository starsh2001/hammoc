/**
 * When a file's stamp — its modification time with its size (and identity) — may stand for what
 * is in it (Story 66.3: the project list's reused entries, the parsed sessions indexes, the move
 * journals).
 *
 * A file system keeps modification times in ticks: NTFS and ext4 take them from a clock a few
 * milliseconds coarse, HFS+ keeps whole seconds, FAT two. A second write of the same size inside
 * the tick of a look leaves the stamp as it was, and what was read at the look would be kept past
 * that write. So a stamp is trusted only when its file had already rested longer than the
 * coarsest tick at the moment it was looked at: any later write then lands in a later tick and
 * moves the stamp. A file changed more recently than that is read as it is, and nothing is kept
 * by its stamp (git calls such an entry "racy" and checks it the same way).
 */

/** How long a file must have rested, when looked at, for its stamp to be trusted — FAT's 2-second tick. */
export const STAMP_SETTLE_MS = 2000;

/**
 * Whether a stat reporting `mtimeMs` may stand for its file: `lookedAt` is `Date.now()` taken
 * before the stat (a time after it could come late — a stalled event loop — and pass a file that
 * had just changed). A modification time ahead of the clock never passes.
 */
export function stampSettled(mtimeMs: number, lookedAt: number): boolean {
  return lookedAt - mtimeMs > STAMP_SETTLE_MS;
}
