'use strict';
// Thin CLI wrapper around src/rev/ce-install.js -- everything runs inside REV.
// usage: node scripts\rev-install-ce.js [--apply] [--launch] [--uninstall] [--ce-dir=DIR] [--port=N]
const { cliMain } = require('../src/rev/ce-install');

cliMain(process.argv.slice(2)).then((code) => {
  process.exit(code);
});
