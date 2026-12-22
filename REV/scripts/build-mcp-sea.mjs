#!/usr/bin/env node
/**
 * Build the unified REV2 MCP server as a single Node SEA executable.
 *
 *   npm install
 *   npm run build:mcp
 *
 * Output: dist/mcp/rev2-mcp.exe (+ requires config/ next to it at runtime)
 *
 * The gateway is bundled with esbuild, then injected into a copy of node.exe
 * with Node's Single Executable Application support. Windows requires removing
 * the original Authenticode signature before injection; if `signtool` is not
 * available the script still tries the injection and prints the manual command
 * on failure.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const outDir = path.join(root, 'dist', 'mcp');
const entry = path.join(root, 'apps', 'rev', 'src', 'rev-cli.js');
const bundle = path.join(outDir, 'rev-mcp.bundle.cjs');
const blob = path.join(outDir, 'rev-mcp.blob');
const seaConfig = path.join(outDir, 'sea-config.json');
const nodeExe = process.execPath;
const targetExe = path.join(outDir, 'rev2-mcp.exe');

function fail(message) {
  console.error(`\n[build:mcp] ${message}\n`);
  process.exit(1);
}

let esbuild;
let postject;
try {
  esbuild = require('esbuild');
} catch {
  fail('esbuild is not installed. Run `npm install` in the workspace root.');
}
try {
  postject = require('postject');
} catch {
  fail('postject is not installed. Run `npm install` in the workspace root.');
}

if (!fs.existsSync(entry)) fail(`entry not found: ${entry}`);
fs.mkdirSync(outDir, { recursive: true });

console.log('[build:mcp] bundling', entry);
await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: bundle,
  external: ['electron', 'bufferutil', 'utf-8-validate'],
  logLevel: 'info',
});

if (!fs.existsSync(bundle)) fail('esbuild did not produce a bundle.');

fs.writeFileSync(
  seaConfig,
  JSON.stringify(
    {
      main: bundle,
      output: blob,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
    },
    null,
    2
  ),
  'utf8'
);

console.log('[build:mcp] generating SEA blob');
const sea = spawnSync(process.execPath, ['--experimental-sea-config', seaConfig], {
  stdio: 'inherit',
});
if (sea.status !== 0) fail('failed to generate the SEA blob.');

fs.copyFileSync(nodeExe, targetExe);
console.log('[build:mcp] node.exe copied to', targetExe);

if (process.platform === 'win32') {
  const signtool = spawnSync('where', ['signtool'], { encoding: 'utf8' });
  if (signtool.status === 0) {
    spawnSync('signtool', ['remove', '/s', targetExe], { stdio: 'inherit' });
  } else {
    console.warn(
      '\n[build:mcp] signtool was not found. Injection may fail with "file is signed";' +
        '\n            then run from a Visual Studio Developer Prompt:' +
        `\n            signtool remove /s "${targetExe}"` +
        '\n            then repeat `npm run build:mcp`.\n'
    );
  }
}

console.log('[build:mcp] injecting SEA blob');
try {
  await postject.inject(
    targetExe,
    'NODE_SEA_BLOB',
    fs.readFileSync(blob),
    {
      sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    }
  );
} catch (err) {
  fail(
    `postject failed: ${err?.message || err}\n` +
      `  signtool remove /s "${targetExe}"\n` +
      '  then run `npm run build:mcp` again.'
  );
}

const size = (fs.statSync(targetExe).size / 1024 / 1024).toFixed(1);
console.log('\n[build:mcp] done:', targetExe, `(${size} MB)`);
console.log(
  [
    '',
    'Run it with a workspace next to the exe:',
    '  rev2-mcp.exe mcp',
    '  rev2-mcp.exe doctor',
    '',
    'Expected layout:',
    '  rev2-mcp.exe',
    '  config/rev.config.json',
    '  components/... (OmniRoute, Ghidra, REA, dnSpy)',
    '',
  ].join('\n')
);
