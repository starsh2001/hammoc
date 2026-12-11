// RU-14 12th-pass #6 fixture: records the probe child's execArgv (so a test
// can assert the isolate node flags actually ride the probe), then behaves
// as the real module.
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

writeFileSync(join(__dirname, 'probe-argv.json'), JSON.stringify(process.execArgv));
module.exports = require('isolated-vm');
