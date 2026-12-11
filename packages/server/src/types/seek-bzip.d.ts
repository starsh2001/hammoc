/**
 * Minimal declaration for `seek-bzip` (no @types package exists).
 *
 * Only `decode(input)` — whole-stream bzip2 decompression — is used, by
 * `resticInstallService` to unpack the darwin/linux restic release assets.
 */
declare module 'seek-bzip' {
  interface SeekBzip {
    /** Decompress a complete bzip2 stream. Throws on malformed input. */
    decode(input: Buffer | Uint8Array): Buffer;
  }
  const bunzip: SeekBzip;
  export default bunzip;
}
