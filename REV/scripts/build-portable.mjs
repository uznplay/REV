#!/usr/bin/env node
/**
 * Build the REV2 Electron host as a single portable Windows executable.
 *
 *   npm run build
 *
 * Output: dist/REV2-<version>-portable.exe
 *
 * Notes:
 *  - The Electron shell is self-contained, but OmniRoute (2.7 GB), Ghidra
 *    (866 MB), REA (854 MB) and dnSpy (238 MB) are far too large to embed.
 *    Keep the `components/` folder next to the exe (or set the *_DIR env vars /
 *    `config/rev.config.json`) and the exe resolves them automatically.
 *  - electron-builder is a dev dependency of apps/rev. If it is missing this
 *    script tells you the exact command instead of failing mysteriously.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(root, 'apps', 'rev');
const isWin = process.platform === 'win32';
const builderCli = path.join(appDir, 'node_modules', 'electron-builder', 'cli.js');
const builderBin = path.join(
  appDir,
  'node_modules',
  '.bin',
  isWin ? 'electron-builder.cmd' : 'electron-builder'
);

function fail(message) {
  console.error(`\n[build:portable] ${message}\n`);
  process.exit(1);
}

if (!fs.existsSync(path.join(appDir, 'package.json'))) {
  fail(`Electron app not found at ${appDir}`);
}
if (!fs.existsSync(builderCli) && !fs.existsSync(builderBin)) {
  fail(
    'electron-builder is not installed.\n' +
      `  cd "${appDir}" && npm install\n` +
      'then run `npm run build` again.'
  );
}

const configFile = path.join(root, 'config', 'rev.config.json');
if (!fs.existsSync(configFile)) {
  fail(`Workspace config missing: ${configFile}`);
}

function runBuilder(args) {
  // Run the CLI with node directly. Spawning the .cmd shim from Node fails on
  // Windows (ENOENT / cmd quote mangling), and this path is shell-independent.
  const command = fs.existsSync(builderCli) ? process.execPath : builderBin;
  const commandArgs = fs.existsSync(builderCli) ? [builderCli, ...args] : args;
  return spawnSync(command, commandArgs, {
    cwd: appDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    },
  });
}

console.log('[build:portable] workspace:', root);
console.log('[build:portable] app      :', appDir);
console.log('[build:portable] target   : win portable x64');

const result = runBuilder(['--win', 'portable', '--x64', '--publish', 'never']);

if (result.status !== 0) {
  fail(`electron-builder exited with code ${result.status}`);
}

const outDir = path.join(root, 'dist');
const artifacts = fs.existsSync(outDir)
  ? fs
      .readdirSync(outDir)
      .filter((name) => name.toLowerCase().endsWith('.exe'))
      .map((name) => path.join(outDir, name))
  : [];

if (artifacts.length === 0) {
  fail(`Build finished but no .exe was produced in ${outDir}`);
}

console.log('\n[build:portable] artifacts:');
for (const file of artifacts) {
  const size = (fs.statSync(file).size / 1024 / 1024).toFixed(1);
  console.log(`  ${file}  (${size} MB)`);
}

console.log(
  [
    '',
    'Portable layout:',
    '  REV2-<version>-portable.exe',
    '  components/omniroute/   (required for AI routing)',
    '  components/ghidra/      (optional, RE)',
    '  components/rea/         (optional, RE)',
    '  components/dnspy/       (optional, .NET RE)',
    '  config/rev.config.json  (optional override)',
    '',
    'The exe also accepts REV_WORKSPACE_ROOT / component *_DIR env vars.',
    '',
  ].join('\n')
);
