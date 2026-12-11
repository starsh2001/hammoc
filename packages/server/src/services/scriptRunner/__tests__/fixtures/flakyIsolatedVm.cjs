// RU-14 12th-pass #7 fixture: the FIRST load dies without printing the
// probe's JSON line (a transient probe death — the EAGAIN/timeout family);
// every later load re-exports the real module. The marker file makes the
// flakiness one-shot across probe children.
const { existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const marker = join(__dirname, 'flaky-once.marker');
if (!existsSync(marker)) {
  writeFileSync(marker, '1');
  process.exit(86);
}
module.exports = require('isolated-vm');
