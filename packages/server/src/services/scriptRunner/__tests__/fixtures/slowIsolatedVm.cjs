// RU-14.2 v2 #4 fixture: loading takes ~1.5 s (a cold disk, a scanner on the
// native module) — long enough to see whether the server's event loop keeps
// turning while the probe runs. Then behaves as the real module.
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
module.exports = require('isolated-vm');
