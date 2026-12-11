// RU-14.2 v2 #3 fixture: the module LOADS, but on the first probe creating an
// isolate fails the way an allocation under memory pressure does — the probe
// child lives and prints its verdict. Every later load re-exports the real
// module. The marker file makes the failure one-shot across probe children.
const { existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const real = require('isolated-vm');
const marker = join(__dirname, 'isolate-fails-once.marker');
if (!existsSync(marker)) {
  writeFileSync(marker, '1');
  module.exports = {
    Isolate: function Isolate() {
      throw new RangeError('Array buffer allocation failed');
    },
  };
} else {
  module.exports = real;
}
