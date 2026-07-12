/**
 * Trigger a browser download of an in-memory Blob by synthesising an anchor
 * click. The object URL is revoked on the next tick, once the browser has
 * handed the file to the user.
 */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  // Some browsers require the anchor to be in the DOM for `.click()` to fire.
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
