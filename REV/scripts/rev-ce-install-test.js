'use strict';
/**
 * Harness for src/rev/ce-install.js -- the in-REV Cheat Engine extension installer.
 *
 * Everything runs against a fake tree under %TEMP%\rev-scratch so a real
 * "C:\Program Files\Cheat Engine" is never touched, and the elevated child is simulated
 * by re-dispatching the batch file the installer generated (mock RunAs).
 *
 *   node scripts/rev-ce-install-test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(os.tmpdir(), 'rev-scratch');
const CI = require(path.join(ROOT, 'src', 'rev', 'ce-install.js'));

let checks = 0;
let failures = 0;
function ok(label, cond, detail) {
  checks++;
  if (cond) {
    console.log(`OK   ${label}`);
  } else {
    failures++;
    console.log(`FAIL ${label}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`);
  }
}
function eq(label, actual, expected) {
  ok(label, actual === expected, { actual, expected });
}
function has(label, text, re) {
  ok(label, re.test(String(text)), { re: String(re), text: String(text).slice(0, 300) });
}

// ---------------------------------------------------------------- fake tree

let seq = 0;
function fresh(name) {
  const dir = path.join(SCRATCH, `${name}-${process.pid}-${seq++}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

function makeTree() {
  const root = fresh('ce-install');
  const vendor = path.join(root, 'vendor', 'aitools');
  write(path.join(vendor, 'aibase.lua'), '-- aibase\n');
  write(path.join(vendor, 'skills.lua'), '-- skills\n');
  write(path.join(vendor, 'mcpserver.lua'), '-- mcp\n');
  write(path.join(vendor, 'tools', 'aitools.lua'), '-- bridge\n');
  write(path.join(vendor, 'autorun', CI.LOADER_NAME), "-- loader\nprint('[REV] autorun loaded')\n");
  write(path.join(vendor, 'install.ps1'), '# legacy shim, must never be installed\n');
  const ce = path.join(root, 'Cheat Engine 7.5');
  write(path.join(ce, 'cheatengine-x86_64.exe'), 'MZ fake\n');
  write(path.join(ce, 'cheatengine-i386.exe'), 'MZ fake\n');
  return { root, vendor, ce, configFile: path.join(root, 'user-data', 'rev-ce.json') };
}

/** Offline context: no PowerShell, no host folder scan, everything inside the fake tree. */
function makeCtx(tree, over = {}) {
  return CI.makeContext(
    Object.assign(
      {
        rootDir: tree.root,
        configFile: tree.configFile,
        tmpDir: tree.root,
        entry: path.join(tree.root, 'rev-mcp.cjs'),
        execPath: process.execPath,
        env: {},
        skipProcess: true,
        scanRoots: [tree.root],
        spawn: () => ({ pid: 4242, unref() {} }),
      },
      over
    )
  );
}

function walk(dir, rel, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const r = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) walk(full, r, out);
    else out.push(r);
  }
  return out;
}

// ---------------------------------------------------------------- plan / dry run

console.log('--- plan and dry run');
const t1 = makeTree();
const c1 = makeCtx(t1);
const p1 = CI.plan(c1);
eq('plan ok', p1.ok, true);
eq('plan detected dir', p1.ceDir, path.resolve(t1.ce));
eq('plan extension dir', p1.extensionDir, path.join(t1.ce, 'Extensions', 'AITools'));
eq('plan autorun dir', p1.autorunDir, path.join(t1.ce, 'autorun'));
eq('plan tracks 4 extension files', p1.files.length, 4);
eq('plan excludes install.ps1', p1.files.some((f) => /install\.ps1/i.test(f.rel)), false);
eq('plan excludes the autorun folder', p1.files.some((f) => /^autorun/i.test(f.rel)), false);
eq('plan loader from vendor/autorun', p1.loader.from, path.join(t1.vendor, 'autorun', CI.LOADER_NAME));
eq('plan loader missing', p1.loader.state, 'missing');
eq('plan all files missing', p1.files.every((f) => f.state === 'missing'), true);
eq('plan not up to date', p1.upToDate, false);
eq('plan port', p1.port, 20000);
eq('plan writes nothing', fs.existsSync(p1.extensionDir), false);
eq('plan is a dry run', p1.dryRun, true);

const d1 = CI.install(c1);
eq('dry run flags dryRun', d1.dryRun, true);
eq('dry run does not create the folder', fs.existsSync(d1.extensionDir), false);
eq('dry run does not write config', fs.existsSync(t1.configFile), false);
eq('dry run applied null', d1.applied, null);
ok('dry run next mentions --apply', d1.next.join(' ').includes('--apply'), d1.next);
ok('dry run next mentions ce_connect', d1.next.join(' ').includes('ce_connect'), d1.next);
eq('dry run needs no hand-written PowerShell', /install\.ps1/i.test(JSON.stringify(d1)), false);

// ---------------------------------------------------------------- apply

console.log('--- apply');
const a1 = CI.install(c1, { apply: true });
eq('apply not dry', a1.dryRun, false);
eq('apply ok', a1.ok, true);
eq('apply wrote 5 files (4 + loader)', a1.applied.written.length, 5);
eq('apply skipped none', a1.applied.skipped.length, 0);
eq('apply removed none', a1.applied.removed.length, 0);
eq('apply missingSource none', a1.applied.missingSource.length, 0);
ok('apply labels the loader under autorun', a1.applied.written.includes('autorun\\' + CI.LOADER_NAME), a1.applied.written);
eq('extension files on disk', walk(p1.extensionDir, '', []).sort().join(','), ['aibase.lua', 'mcpserver.lua', 'skills.lua', path.join('tools', 'aitools.lua')].sort().join(','));
eq('loader on disk', fs.existsSync(path.join(p1.autorunDir, CI.LOADER_NAME)), true);
eq('install.ps1 never copied', fs.existsSync(path.join(p1.extensionDir, 'install.ps1')), false);

const cfg = CI.readConfig(c1, t1.configFile);
eq('config port', cfg.port, 20000);
eq('config cheatEngineDir', cfg.cheatEngineDir, path.resolve(t1.ce));
eq('config extensionInstalled', cfg.extensionInstalled, true);
ok('config timestamp', typeof cfg.extensionInstalledAt === 'string' && /T.*Z/.test(cfg.extensionInstalledAt), cfg.extensionInstalledAt);

const p2 = CI.plan(c1);
eq('re-plan up to date', p2.upToDate, true);
eq('re-plan loader current', p2.loader.state, 'current');
eq('re-plan files current', p2.files.every((f) => f.state === 'current'), true);
const a2 = CI.install(c1, { apply: true });
eq('second apply writes nothing', a2.applied.written.length, 0);
eq('second apply skips 5', a2.applied.skipped.length, 5);
eq('second apply ok', a2.ok, true);
eq('apply next mentions ce_connect', a2.next.join(' ').includes('ce_connect'), true);

// ---------------------------------------------------------------- staleness

console.log('--- staleness');
write(path.join(t1.vendor, 'skills.lua'), '-- skills v2 (longer content)\n');
const p3 = CI.plan(c1);
eq('changed file detected', p3.files.find((f) => f.rel === 'skills.lua').state, 'differs');
eq('re-plan pending after edit', p3.upToDate, false);
const a3 = CI.install(c1, { apply: true });
eq('apply re-copies only the changed file', a3.applied.written.join(','), 'skills.lua');
eq('edited content installed', fs.readFileSync(path.join(p1.extensionDir, 'skills.lua'), 'utf8').trim(), '-- skills v2 (longer content)');
write(path.join(t1.vendor, 'tools', 'aitools.lua'), '-- bridge changed only in size xxxxx\n');
const p4 = CI.plan(c1);
eq('size-only change detected', p4.files.find((f) => f.rel === path.join('tools', 'aitools.lua')).state, 'differs');
const a4 = CI.install(c1, { apply: true, overwrite: true });
eq('overwrite re-copies everything', a4.applied.written.length, 5);
eq('overwrite skips nothing', a4.applied.skipped.length, 0);

// ---------------------------------------------------------------- mirror

console.log('--- mirror');
write(path.join(p1.extensionDir, 'leftover.lua'), '-- dropped from vendor\n');
const p5 = CI.plan(c1);
eq('extraneous detected', p5.extraneous.length, 1);
eq('extraneous path', path.basename(p5.extraneous[0]), 'leftover.lua');
const a5 = CI.install(c1, { apply: true });
eq('mirror removes extraneous', a5.applied.removed.join(','), 'leftover.lua');
eq('extraneous gone', fs.existsSync(path.join(p1.extensionDir, 'leftover.lua')), false);
write(path.join(p1.extensionDir, 'keepme.lua'), '-- stale but kept\n');
const a6 = CI.install(c1, { apply: true, mirror: false });
eq('no-mirror keeps extraneous', a6.applied.removed.length, 0);
eq('kept file still there', fs.existsSync(path.join(p1.extensionDir, 'keepme.lua')), true);
fs.unlinkSync(path.join(p1.extensionDir, 'keepme.lua'));

// ---------------------------------------------------------------- missing source

console.log('--- missing vendor source');
/** A vendor file that readdir still lists but stat cannot see (half-restored tree). */
function hideSourceFs(victim) {
  const proxy = Object.create(fs);
  for (const key of ['readdirSync', 'readFileSync', 'writeFileSync', 'mkdirSync', 'copyFileSync', 'unlinkSync', 'rmSync', 'mkdtempSync', 'existsSync', 'appendFileSync']) {
    proxy[key] = (...args) => fs[key](...args);
  }
  const target = path.resolve(victim).toLowerCase();
  proxy.statSync = (p, ...rest) => {
    if (typeof p === 'string' && path.resolve(p).toLowerCase() === target) {
      const err = new Error("ENOENT: no such file or directory, stat '" + p + "'");
      err.code = 'ENOENT';
      throw err;
    }
    return fs.statSync(p, ...rest);
  };
  return proxy;
}

const t7 = makeTree();
const c7 = makeCtx(t7);
const baseline = CI.plan(c7);
eq('baseline has files', baseline.files.length, 4);
const c7b = makeCtx(t7, { fs: hideSourceFs(path.join(t7.vendor, 'skills.lua')) });
const plan7 = CI.plan(c7b);
eq('unreadable vendor file is source-missing', plan7.files.find((f) => f.rel === 'skills.lua').state, 'source-missing');
const res7 = CI.install(c7b, { apply: true });
ok('missingSource reported', res7.applied.missingSource.includes('skills.lua'), res7.applied.missingSource);
eq('a hole is not silently installed', res7.ok, false);
has('blocker names the vendor tree', res7.blockers.join(' '), /vendor/i);
eq('the healthy files still land', fs.existsSync(path.join(baseline.extensionDir, 'aibase.lua')), true);
fs.rmSync(path.join(t7.vendor), { recursive: true, force: true });
const res8 = CI.install(makeCtx(t7), { apply: true });
eq('empty vendor is a blocker', res8.ok, false);
has('empty vendor message', res8.blockers.join(' '), /vendor/i);

// ---------------------------------------------------------------- elevation

console.log('--- elevation (simulated UAC child)');
function denyCopyFs() {
  const proxy = Object.create(fs);
  for (const key of ['statSync', 'readdirSync', 'readFileSync', 'writeFileSync', 'mkdirSync', 'unlinkSync', 'rmSync', 'mkdtempSync', 'existsSync', 'appendFileSync']) {
    proxy[key] = (...args) => fs[key](...args);
  }
  proxy.copyFileSync = (from, to) => {
    if (String(to).toLowerCase().includes('program files')) {
      const err = new Error(`EPERM: operation not permitted, copyfile '${from}' -> '${to}'`);
      err.code = 'EPERM';
      throw err;
    }
    fs.copyFileSync(from, to);
  };
  return proxy;
}

/** A fake Cheat Engine that lives under a "Program Files" folder (copy-protected). */
function protectedTree() {
  const t = makeTree();
  const ce = path.join(t.root, 'Program Files', 'Cheat Engine');
  fs.mkdirSync(ce, { recursive: true });
  fs.copyFileSync(path.join(t.ce, 'cheatengine-x86_64.exe'), path.join(ce, 'cheatengine-x86_64.exe'));
  routeChild(t);
  return { tree: t, ce };
}

let elevatedArgs = null;
/** Trees whose elevated child must run against a specific fake root. */
const routes = [];
function routeChild(tree) {
  routes.push({ root: path.resolve(tree.root).toLowerCase(), tree });
}
function resolveRoute(batchPath) {
  const clean = path.resolve(batchPath).toLowerCase();
  for (const r of routes) if (clean.startsWith(r.root)) return r;
  return routes[0];
}
function runElevated(cmd, args) {
  if (cmd !== 'powershell.exe') return { status: 0, stdout: '', stderr: '' };
  const batch = String(args[args.length - 1]).match(/-FilePath '([^']+)'/);
  if (!batch) return { status: 1, stdout: '', stderr: 'no batch' };
  const script = fs.readFileSync(batch[1], 'utf8');
  const payload = script.match(/--json "([^"]+)"/);
  const out = script.match(/--out "([^"]+)"/);
  if (!payload || !out) return { status: 1, stdout: '', stderr: 'no payload' };
  elevatedArgs = JSON.parse(Buffer.from(payload[1], 'base64').toString('utf8'));
  const child = makeCtx(resolveRoute(batch[1]).tree);
  const res = elevatedArgs.uninstall ? CI.uninstall(child, elevatedArgs) : CI.install(child, Object.assign({ allowElevation: false }, elevatedArgs));
  fs.writeFileSync(out[1], JSON.stringify(res), 'utf8');
  return { status: 0, stdout: '', stderr: '' };
}
const p9 = protectedTree();
const t9 = p9.tree;
const protectedCe = p9.ce;
const c9 = makeCtx(t9, { fs: denyCopyFs(), run: runElevated });
const e9 = CI.install(c9, { apply: true, ceDir: protectedCe });
eq('elevation attempted', e9.elevation && e9.elevation.attempted, true);
eq('elevated child reported ok', e9.elevation.status, 'ok');
eq('elevated child payload apply', elevatedArgs.apply, true);
eq('elevated child payload ceDir', elevatedArgs.ceDir, path.resolve(protectedCe));
eq('elevated child payload elevated flag', elevatedArgs.elevated, true);
eq('elevated child payload no nested UAC', elevatedArgs.allowElevation === undefined, true);
eq('install adopts the elevated result', e9.ok, true);
eq('install adopts the elevated writes', e9.applied.written.length, 5);
eq('elevated child wrote real files', fs.existsSync(path.join(protectedCe, 'autorun', CI.LOADER_NAME)), true);
has('batch re-enters the same entry point', e9.elevation.batch, /install\.cmd$/);
const p10 = protectedTree();
const c10 = makeCtx(p10.tree, { fs: denyCopyFs(), run: () => ({ status: 0, stdout: '', stderr: '' }) });
const e10 = CI.install(c10, { apply: true, ceDir: p10.ce });
eq('cancelled UAC is not silently ok', e10.ok, false);
has('cancelled UAC says so', e10.blockers.join(' '), /UAC cancelled|needs administrator/i);
eq('cancelled UAC installed no files', fs.existsSync(path.join(p10.ce, 'Extensions', 'AITools', 'aibase.lua')), false);
eq('cancelled UAC installed no loader', fs.existsSync(path.join(p10.ce, 'autorun', CI.LOADER_NAME)), false);
const p11 = protectedTree();
const c11 = makeCtx(p11.tree, { fs: denyCopyFs(), run: runElevated });
const e11 = CI.install(c11, { apply: true, ceDir: p11.ce, allowElevation: false });
eq('allowElevation:false skips UAC', e11.elevation, null);
eq('allowElevation:false still blocks', e11.ok, false);
has('blocker offers an elevated REV run', e11.blockers.join(' '), /elevated/);
eq('no PowerShell script in the blocker', /install\.ps1/i.test(e11.blockers.join(' ')), false);

// uninstall through elevation
const t16 = makeTree();
const denyRm = Object.create(fs);
for (const key of ['statSync', 'readdirSync', 'readFileSync', 'writeFileSync', 'mkdirSync', 'copyFileSync', 'mkdtempSync', 'existsSync', 'appendFileSync']) {
  denyRm[key] = (...args) => fs[key](...args);
}
denyRm.rmSync = (target, o) => {
  if (String(target).toLowerCase().includes('extensions')) {
    const err = new Error('EPERM: operation not permitted, rmSync ' + target);
    err.code = 'EPERM';
    throw err;
  }
  fs.rmSync(target, o);
};
CI.install(makeCtx(t16), { apply: true });
routeChild(t16);
const c16 = makeCtx(t16, { fs: denyRm, run: runElevated });
const u3 = CI.uninstall(c16, {});
eq('uninstall elevation attempted', !!u3.elevation, true);
eq('uninstall elevation ran the child', elevatedArgs.uninstall, true);
eq('uninstall ok after elevation', u3.ok, true);
eq('uninstall reports no errors', u3.errors.length, 0);
eq('extension dir gone', fs.existsSync(path.join(t16.ce, 'Extensions', 'AITools')), false);

// ---------------------------------------------------------------- uninstall

console.log('--- uninstall');
const u1 = CI.uninstall(makeCtx(t1), {});
eq('uninstall ok', u1.ok, true);
eq('uninstall removed 2 roots', u1.removed.length, 2);
eq('loader gone', fs.existsSync(path.join(t1.ce, 'autorun', CI.LOADER_NAME)), false);
eq('extension dir gone', fs.existsSync(path.join(t1.ce, 'Extensions', 'AITools')), false);
eq('uninstall clears the config flag', CI.readConfig(makeCtx(t1), t1.configFile).extensionInstalled, false);
eq('post-uninstall plan is stale again', CI.plan(makeCtx(t1)).upToDate, false);
eq('cheatEngineDir survives the uninstall', CI.readConfig(makeCtx(t1), t1.configFile).cheatEngineDir, path.resolve(t1.ce));
const u2 = CI.uninstall(makeCtx(t1), {});
eq('uninstall is idempotent', u2.ok, true);
eq('second uninstall removes nothing', u2.removed.length, 0);

// ---------------------------------------------------------------- detection

console.log('--- detection');
const t12 = makeTree();
CI.writeConfig(makeCtx(t12), { cheatEngineDir: t12.ce });
eq('detect from config file', CI.findCheatEngine(makeCtx(t12)).dir, path.resolve(t12.ce));
eq('a bad option falls back to config', CI.findCheatEngine(makeCtx(t12), { ceDir: path.join(t12.root, 'nope') }).dir, path.resolve(t12.ce));
eq('detect from REV_CE_DIR', CI.findCheatEngine(makeCtx(t12, { env: { REV_CE_DIR: t12.ce } })).how, 'REV_CE_DIR');
const procCtx = makeCtx(t12, {
  configFile: path.join(t12.root, 'no-config.json'),
  skipProcess: false,
  run: () => ({ status: 0, stdout: path.join(t12.ce, 'cheatengine-x86_64.exe') + '\r\n', stderr: '' }),
});
const byProc = CI.findCheatEngine(procCtx);
eq('detect from running process', byProc && byProc.how, 'running process');
eq('detect running process dir', byProc && byProc.dir, path.resolve(t12.ce));
const scanCtx = makeCtx(t12, { configFile: path.join(t12.root, 'no-config.json'), scanRoots: [t12.root] });
eq('detect from program files scan', CI.findCheatEngine(scanCtx).how, 'program files scan');
eq('scan prefers the 64-bit exe', CI.findCheatEngine(scanCtx).exe, 'cheatengine-x86_64.exe');
const regCtx = makeCtx(t12, {
  configFile: path.join(t12.root, 'no-config.json'),
  scanRoots: [path.join(t12.root, 'nothing-here')],
  skipProcess: false,
  run: (cmd, args) =>
    String(args[args.length - 1] || '').includes('Uninstall') ? { status: 0, stdout: t12.ce + '\r\n', stderr: '' } : { status: 0, stdout: '', stderr: '' },
});
eq('detect from registry uninstall entry', CI.findCheatEngine(regCtx).how, 'registry uninstall entry');
eq('registry dir validated', CI.findCheatEngine(regCtx).dir, path.resolve(t12.ce));
const dead = makeCtx(t12, { skipProcess: false, run: () => null, configFile: path.join(t12.root, 'no-config.json'), scanRoots: [] });
eq('a dead shell returns null', CI.findCheatEngine(dead), null);
eq('offline context ignores the host', CI.findCheatEngine(makeCtx(t12, { configFile: path.join(t12.root, 'no-config.json'), scanRoots: [] })), null);
const noCe = makeCtx(t12, { configFile: path.join(t12.root, 'no-config.json'), scanRoots: [] });
const blocked = CI.plan(noCe);
eq('plan without CE is blocked', blocked.ok, false);
has('plan blocker points at the download page', blocked.blockers[0], /cheatengine\.org/);
eq('install without CE is blocked', CI.install(noCe, { apply: true }).ok, false);
eq('status without CE', CI.status(noCe).cheatEngineDir, null);
const i386 = path.join(t12.root, 'only-32');
write(path.join(i386, 'cheatengine-i386.exe'), 'MZ\n');
eq('32-bit exe accepted', CI.findCheatEngine(makeCtx(t12), { ceDir: i386 }).exe, 'cheatengine-i386.exe');
const noExe = path.join(t12.root, 'no-exe');
write(path.join(noExe, 'readme.txt'), 'not cheat engine\n');
const fakeFolder = CI.plan(makeCtx(t12), { ceDir: noExe });
eq('folder without an exe is rejected', fakeFolder.ok, false);
has('rejected folder blocker names the exe', fakeFolder.blockers.join(' '), /cheatengine-x86_64\.exe/);
eq('install into a non-CE folder is refused', CI.install(makeCtx(t12), { apply: true, ceDir: noExe }).ok, false);
eq('launchCheatEngine without an exe fails softly', CI.launchCheatEngine(makeCtx(t12), { ceDir: noExe, exe: 'cheatengine-x86_64.exe' }).launched, false);
eq('launchCheatEngine reason', /not found/.test(CI.launchCheatEngine(makeCtx(t12), { ceDir: noExe }).error), true);
eq('launchCheatEngine spawns', CI.launchCheatEngine(makeCtx(t12), { ceDir: t12.ce }).launched, true);

// ---------------------------------------------------------------- hot load

console.log('--- hot load');
const lua = CI.hotLoadScript(makeCtx(t12), 20000);
has('hot load uses the vendor dir', lua, /vendor\/aitools/);
has('hot load dofile order', lua, /aibase\.lua.*skills\.lua.*tools\/aitools\.lua.*mcpserver\.lua/s);
has('hot load starts the socket', lua, /MCPServer\.start\(20000, true\)/);
has('hot load is idempotent', lua, /already running/);
eq('hot load needs no PowerShell', /install\.ps1/i.test(lua), false);
eq('hot load writes nothing into CE', /Extensions/i.test(lua), false);
has('custom port honoured', CI.hotLoadScript(makeCtx(t12), 21337), /MCPServer\.start\(21337, true\)/);
eq('bad port falls back to the default', CI.hotLoadScript(makeCtx(t12), 'nope'), CI.hotLoadScript(makeCtx(t12), 20000));
has('hot load guards against a missing MCPServer', lua, /MCPServer == nil/);

// ---------------------------------------------------------------- status

console.log('--- status');
const t13 = makeTree();
const c13 = makeCtx(t13);
CI.install(c13, { apply: true });
const st = CI.status(c13);
eq('status dir', st.cheatEngineDir, path.resolve(t13.ce));
eq('status detectedBy', st.detectedBy, 'user-data\\rev-ce.json');
eq('status vendorFiles', st.vendorFiles, 4);
eq('status extensionInstalled', st.extensionInstalled, true);
eq('status loaderInstalled', st.loaderInstalled, true);
eq('status upToDate', st.upToDate, true);
eq('status staleFiles empty', st.staleFiles.length, 0);
has('status next talks about ce_connect', st.next, /ce_connect/);
write(path.join(t13.vendor, 'aibase.lua'), '-- changed content here\n');
const st2 = CI.status(makeCtx(t13));
eq('status sees the stale file', st2.staleFiles.includes('aibase.lua'), true);
eq('status sees the tree as not current', st2.upToDate, false);
has('status next talks about ce_install_extension', st2.next, /ce_install_extension/);
has('status without CE tells you to install it', CI.status(noCe).next, /install Cheat Engine/);
const t14 = makeTree();
fs.rmSync(path.join(t14.vendor), { recursive: true, force: true });
const st4 = CI.status(makeCtx(t14));
eq('status counts zero vendor files', st4.vendorFiles, 0);
has('status complains about the vendor tree', st4.next, /vendor/i);

// ---------------------------------------------------------------- cli + summary

console.log('--- cli');
const parsed = CI.parseArgs(['--install-ce', '--apply', '--launch', '--overwrite', '--no-mirror', '--ce-dir=' + t1.ce, '--port=20001']);
eq('cli install-ce flag', parsed.installCe, true);
eq('cli apply', parsed.apply, true);
eq('cli launch', parsed.launch, true);
eq('cli overwrite', parsed.overwrite, true);
eq('cli mirror off', parsed.mirror, false);
eq('cli ce-dir', parsed.ceDir, t1.ce);
eq('cli port', parsed.port, 20001);
eq('cli elevated stays off without --elevated', parsed.elevated, false);
eq('cli --elevated', CI.parseArgs(['--elevated']).elevated, true);
eq('cli default is dry', CI.parseArgs([]).apply, false);
eq('cli uninstall flag', CI.parseArgs(['--uninstall']).uninstall, true);
const b64 = CI.parseArgs(['--json', Buffer.from(JSON.stringify({ ceDir: 'X:/y', apply: true })).toString('base64')]);
eq('cli base64 payload merges', b64.ceDir, 'X:/y');
eq('cli bad payload survives', CI.parseArgs(['--json', '!!!']).apply, false);
const summary = CI.summarize({ apply: true }, p1);
has('summary shows the dir', summary, /ce_dir/);
has('summary shows dry run', summary, /dry run/);
has('summary counts pending files', summary, /to update/);
has('summary shows the next step', CI.summarize({}, d1), /next\s+:/);
has('summary shows the port', summary, /port\s+: 20000/);
has('summary for a missing CE', CI.summarize({}, { ceDir: null, port: 20000, blockers: ['nope'], next: [] }), /NOT FOUND/);

(async () => {
  eq('cliMain exits 0 on a dry run', await CI.cliMain(['--ce-dir=' + t1.ce], { ctx: makeCtx(t1) }), 0);
  const outFile = path.join(t1.root, 'child-result.json');
  eq('cliMain with --out exits 0', await CI.cliMain(['--install-ce', '--apply', '--ce-dir=' + t1.ce, '--out', outFile], { ctx: makeCtx(t1) }), 0);
  eq('cliMain wrote the result file', fs.existsSync(outFile), true);
  eq('cliMain result ok', JSON.parse(fs.readFileSync(outFile, 'utf8')).ok, true);
  const missOut = path.join(t1.root, 'empty2', 'r.json');
  eq('cliMain exits 2 when blocked', await CI.cliMain(['--install-ce', '--apply', '--ce-dir=' + path.join(t1.root, 'nowhere'), '--out', missOut], { ctx: noCe }), 2);
  eq('cliMain survives an unwritable out file', fs.existsSync(missOut), false);

  // ------------------------------------------------------------ isolation

  console.log('--- isolation');
  const t15 = makeTree();
  const touched = [];
  const guardFs = Object.create(fs);
  for (const key of ['statSync', 'readdirSync', 'readFileSync', 'writeFileSync', 'mkdirSync', 'copyFileSync', 'unlinkSync', 'rmSync', 'mkdtempSync', 'existsSync', 'appendFileSync']) {
    guardFs[key] = (...args) => {
      const target = args[0];
      if (typeof target === 'string' && path.isAbsolute(target)) {
        const clean = path.resolve(target);
        if (!clean.toLowerCase().startsWith(t15.root.toLowerCase()) && !clean.toLowerCase().startsWith(ROOT.toLowerCase())) touched.push(clean);
      }
      return fs[key](...args);
    };
  }
  const c15 = makeCtx(t15, { fs: guardFs, run: runElevated });
  CI.plan(c15);
  CI.install(c15, { apply: true, launch: true });
  CI.status(c15);
  CI.uninstall(c15, {});
  eq('installer stays inside the fake tree', touched.join(' | '), '');
  eq('CONFIG_FILE constant points into REV', path.basename(CI.CONFIG_FILE), 'rev-ce.json');
  eq('VENDOR_DIR constant', path.relative(ROOT, CI.VENDOR_DIR), path.join('vendor', 'aitools'));
  eq('loader name', CI.LOADER_NAME, 'rev-aitools-mcp.lua');
  eq('default port', CI.DEFAULT_PORT, 20000);

  const src = fs.readFileSync(path.join(ROOT, 'src', 'rev', 'ce-install.js'), 'utf8');
  const ps1Lines = src.split(/\r?\n/).filter((l) => /install\.ps1/i.test(l));
  eq('install.ps1 appears only inside REV', ps1Lines.length, 1);
  has('the single ps1 reference is the exclude list', ps1Lines[0], /EXCLUDE/);
  eq('no message sends the user to a script by hand', /powershell[^\n]*\.ps1/i.test(src), false);
  has('installer uses one UAC prompt', src, /-Verb RunAs/);
  has('installer knows about Program Files', src, /Program Files/);
  has('installer is injectable', src, /makeContext/);
  has('cli entry lives in REV', fs.readFileSync(path.join(ROOT, 'scripts', 'rev-install-ce.js'), 'utf8'), /src\/rev\/ce-install/);

  // Nothing a user or an agent reads may send them to a hand-run PowerShell script.
  for (const rel of ['src/rev/ce-tools.js', 'src/rev/ce-bridge.js', 'src/rev/mcp-server.js', 'scripts/rev-install-ce.js', 'vendor/aitools/autorun/rev-aitools-mcp.lua']) {
    eq(`${rel} never mentions install.ps1`, fs.readFileSync(path.join(ROOT, rel), 'utf8').includes('install.ps1'), false);
  }
  const ceTools = fs.readFileSync(path.join(ROOT, 'src', 'rev', 'ce-tools.js'), 'utf8');
  has('ce-tools offers the in-REV install tool', ceTools, /ce_install_extension/);
  has('ce-tools offers the no-copy hot load path', ceTools, /ce_hot_load/);

  console.log(`\n${checks} checks, ${failures} failures`);
  console.log(failures === 0 ? 'CE INSTALL: ALL PASS' : 'CE INSTALL: FAILURES');
  process.exit(failures === 0 ? 0 : 1);
})();
