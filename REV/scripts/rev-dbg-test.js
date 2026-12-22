'use strict';
/**
 * Harness for src/rev/dbg-tools.js.
 *
 * Two sections:
 *   1. A fake tree under %TEMP% that pretends to be "x64dbg installed + both plugins
 *      built", driven through a stubbed run() so toolchain / services / bcdedit are
 *      deterministic and nothing touches the real system.
 *   2. The same code pointed at the real project so the honest "no x64dbg here" path
 *      is exercised and the vendored x64dbg docs are parsed for real.
 *
 *   node scripts/rev-dbg-test.js
 */
const path = require('path');
const os = require('os');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const { z } = require(path.join(ROOT, 'node_modules', 'zod'));
const dbg = require(path.join(ROOT, 'src', 'rev', 'dbg-tools.js'));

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

function mkdirp(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}
function touch(p, body) {
  mkdirp(path.dirname(p));
  fs.writeFileSync(p, body == null ? 'MZ\u0090\u0000 stub' : body);
  return p;
}
function snapshotTree(root) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      out.push(`${path.relative(root, full)}|${fs.statSync(full).size}`);
    }
  };
  if (fs.existsSync(root)) walk(root, 0);
  return out.sort().join('\n');
}

// ------------------------------------------------------------------ fake tree
const SCRATCH = path.join(os.tmpdir(), 'rev-dbg-scratch');
fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.rmSync(SCRATCH + '2', { recursive: true, force: true });

const WS = mkdirp(path.join(SCRATCH, 'workspace')); // rootDir
mkdirp(path.join(WS, 'user-data'));
mkdirp(path.join(WS, 'vendor'));
const SRC = mkdirp(path.join(SCRATCH, 'need adding')); // sourcesDirs entry

// ScyllaHide, nested once like a downloaded master zip
const SH = path.join(SRC, 'ScyllaHide-master', 'ScyllaHide-master');
touch(path.join(SH, 'ScyllaHide.sln'), '// solution');
touch(path.join(SH, 'release.bat'), '@echo off');
touch(path.join(SH, 'build', 'Release', 'Win32', 'ScyllaHideX64DBGPlugin.dp32'));
touch(path.join(SH, 'build', 'Release', 'Win32', 'HookLibraryx86.dll'));
touch(path.join(SH, 'build', 'Release', 'Win32', 'scylla_hide.ini'), '[Version]\n');
touch(path.join(SH, 'build', 'Release', 'x64', 'ScyllaHideX64DBGPlugin.dp64'));
touch(path.join(SH, 'build', 'Release', 'x64', 'HookLibraryx64.dll'));

// TitanHide, outputs mirrored the way release.bat leaves them
const TH = path.join(SRC, 'TitanHide-master', 'TitanHide-master');
touch(path.join(TH, 'TitanHide.sln'), '// solution');
touch(path.join(TH, 'release.bat'), '@echo off');
touch(path.join(TH, 'Release', 'plugins', 'TitanHide.dp32'));
touch(path.join(TH, 'x64', 'Release', 'plugins', 'TitanHide.dp64'));
touch(path.join(TH, 'Release', 'TitanHide.sys'), 'MZ driver stub');
touch(path.join(TH, 'README.md'), 'NEVER RUN THIS DRIVER ON A PRODUCTION SYSTEM, ALWAYS USE A VM!');
// the real kernel project pins an SDK version and the WDK-only toolset; the plan quotes these
touch(
  path.join(TH, 'TitanHide', 'TitanHide.vcxproj'),
  '<Project><PropertyGroup><WindowsTargetPlatformVersion>10.0.19041.0</WindowsTargetPlatformVersion>' +
    '<PlatformToolset>WindowsKernelModeDriver10.0</PlatformToolset>' +
    '<ConfigurationType>Driver</ConfigurationType></PropertyGroup></Project>\n'
);

// Fake Windows Kits trees so the driver-toolchain probe is decided by the fixture
// instead of whatever SDK/WDK features happen to be installed on the host.
const KITS = mkdirp(path.join(SCRATCH, 'WindowsKits', '10')); // complete: user SDK + kernel bits
mkdirp(path.join(KITS, 'Include', '10.0.19041.0'));
mkdirp(path.join(KITS, 'Include', '10.0.26100.0'));
mkdirp(path.join(KITS, 'Lib', '10.0.26100.0', 'ucrt'));
mkdirp(path.join(KITS, 'Lib', '10.0.26100.0', 'um'));
mkdirp(path.join(KITS, 'Lib', '10.0.26100.0', 'km'));
touch(path.join(KITS, 'build', '10.0.26100.0', 'WindowsDriver.common.props'), '<Project/>\n');
touch(path.join(KITS, 'build', '10.0.26100.0', 'SomeUserOnly.props'), '<Project/>\n');

const KITS_USER = mkdirp(path.join(SCRATCH, 'WindowsKitsUserOnly', '10')); // the common case: no WDK
mkdirp(path.join(KITS_USER, 'Include', '10.0.26100.0'));
mkdirp(path.join(KITS_USER, 'Lib', '10.0.26100.0', 'ucrt'));
mkdirp(path.join(KITS_USER, 'Lib', '10.0.26100.0', 'um'));
mkdirp(path.join(KITS_USER, 'build', '10.0.26100.0')); // folder without the driver props

// x64dbg source with the four uninitialised submodules and a couple of command docs
const XD = path.join(SRC, 'x64dbg-development', 'x64dbg-development');
touch(path.join(XD, 'CMakeLists.txt'), 'cmake_minimum_required');
mkdirp(path.join(XD, 'deps'));
mkdirp(path.join(XD, 'src', 'dbg', 'btparser'));
mkdirp(path.join(XD, 'src', 'third_party', 'TitanEngine'));
mkdirp(path.join(XD, 'src', 'third_party', 'GleeBug'));
touch(
  path.join(XD, 'docs', 'commands', 'plugins', 'plugload.md'),
  '# plugload / pluginload / loadplugin\n\nLoads a plugin from the given name or path.\n\n## Examples\nplugload ScyllaHide\n'
);
touch(
  path.join(XD, 'docs', 'commands', 'breakpoint-control', 'bc.md'),
  '# bc\n\nSet a breakpoint on a conditional expression.\n'
);

// Fake x64dbg release layout (launcher + both arches, empty plugins dirs)
const X64 = mkdirp(path.join(SCRATCH, 'x64dbg'));
touch(path.join(X64, 'x96dbg.exe'), 'MZ launcher');
touch(path.join(X64, 'x32', 'x32dbg.exe'), 'MZ x32');
mkdirp(path.join(X64, 'x32', 'plugins'));
touch(path.join(X64, 'x64', 'x64dbg.exe'), 'MZ x64');
mkdirp(path.join(X64, 'x64', 'plugins'));
// The console build (src/headless) ships next to the GUI exe.
touch(path.join(X64, 'x64', 'headless.exe'), 'MZ headless');

// Fake windows dir so titanhideStatus finds a driver file
const SYSROOT = mkdirp(path.join(SCRATCH, 'Windows'));
touch(path.join(SYSROOT, 'system32', 'drivers', 'TitanHide.sys'), 'MZ driver');

const VSWHERE_MARK = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';

function fakeRun(cmd, args) {
  const a = (args || []).join(' ');
  if (/vswhere/i.test(cmd)) {
    if (/-find/.test(a)) return { status: 0, stdout: 'C:\\FakeVS\\MSBuild\\Current\\Bin\\MSBuild.exe\r\n' };
    return { status: 0, stdout: 'C:\\FakeVS\r\n' };
  }
  if (/^where$/i.test(cmd)) {
    if (/MSBuild/i.test(a)) return { status: 0, stdout: 'C:\\FakeVS\\MSBuild\\Current\\Bin\\MSBuild.exe\r\n' };
    return { status: 0, stdout: 'C:\\Program Files\\Git\\cmd\\git.exe\r\n' };
  }
  if (/tasklist/i.test(cmd)) {
    return {
      status: 0,
      stdout: '"cheatengine-x86_64.exe","1000","Console","1","300,000 K"\r\n"x96dbg.exe","1234","Console","1","12,345 K"\r\n"x64dbg.exe","1240","Console","1","40,000 K"\r\n',
    };
  }
  if (/powershell/i.test(cmd)) {
    return { status: 0, stdout: '{"Name":"TitanHide","Status":"Running","StartType":"Manual"}' };
  }
  if (/bcdedit/i.test(cmd)) {
    return { status: 0, stdout: 'Windows Boot Loader\r\n------------------------------\r\ntestsigning    Yes\r\nTest Signing                   On\r\n' };
  }
  return { status: 1, stdout: '', stderr: 'unexpected command' };
}

function fakeEnv(extra) {
  return Object.assign(
    {
      USERPROFILE: SCRATCH,
      ProgramFiles: 'C:\\NoSuchProgramFiles',
      LOCALAPPDATA: path.join(SCRATCH, 'LocalAppData'),
      SystemRoot: SYSROOT,
      __REVDBG_GROUPS: 'S-1-5-21-1,S-1-5-32-544',
    },
    extra || {}
  );
}

/** Stand-in for child_process.spawn: records the call, never starts a process. */
function fakeSpawn() {
  const proc = {
    pid: 4242,
    stdinWrites: [],
    stdin: { write: (s) => { proc.stdinWrites.push(s); return true; } },
    stdout: { on: () => {} },
    stderr: { on: () => {} },
    on: () => {},
    kill: () => {},
    unref: () => {},
  };
  fakeSpawn.calls = (fakeSpawn.calls || []).concat([{ args: Array.prototype.slice.call(arguments) }]);
  fakeSpawn.last = proc;
  return proc;
}

function fakeContext(extra = {}) {
  return dbg.makeContext({
    rootDir: WS,
    sourcesDirs: [path.join(WS, 'vendor'), SRC],
    env: fakeEnv(extra.env),
    run: extra.run || fakeRun,
    spawn: extra.spawn || fakeSpawn,
    config: extra.config || {},
    configFile: path.join(WS, 'user-data', 'rev-dbg.json'),
    wdkRoot: extra.wdkRoot || KITS,
    fs: extra.fs,
  });
}

// A context where nothing exists at all: separate scratch tree so the
// ".." / "..\..\x64dbg" sibling heuristics cannot reach the fake install.
const BARE = mkdirp(path.join(SCRATCH + '2', 'workspace'));
const bareEnv = {
  USERPROFILE: path.join(SCRATCH + '2', 'profile'),
  ProgramFiles: path.join(SCRATCH + '2', 'pf'),
  LOCALAPPDATA: path.join(SCRATCH + '2', 'la'),
};
function bareContext(extra = {}) {
  return dbg.makeContext({
    rootDir: BARE,
    sourcesDirs: [mkdirp(path.join(SCRATCH + '2', 'src'))],
    env: bareEnv,
    run: extra.run || fakeRun,
    config: {},
    configFile: path.join(BARE, 'user-data', 'rev-dbg.json'),
    wdkRoot: path.join(SCRATCH + '2', 'WindowsKits', '10'),
  });
}

// ------------------------------------------------------------------ fakes for server
const tools = new Map();
const required = new Map();
function makeServer() {
  return {
    tool(name, description, shape, handler) {
      if (typeof name !== 'string' || !name) throw new Error(`bad tool name: ${name}`);
      if (tools.has(name)) throw new Error(`duplicate tool name: ${name}`);
      if (typeof description !== 'string' || description.length < 20) throw new Error(`${name}: description too short`);
      for (const [key, node] of Object.entries(shape)) {
        if (!node || typeof node._def !== 'object') throw new Error(`${name}.${key}: not a zod schema`);
        if (!node.isOptional()) required.set(`${name}.${key}`, true);
      }
      tools.set(name, { description, shape, handler });
    },
  };
}

async function call(name, args) {
  const t = tools.get(name);
  if (!t) throw new Error(`tool not registered: ${name}`);
  const parsed = z.object(t.shape).safeParse(args || {});
  if (!parsed.success) throw new Error(`${name} args rejected: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
  const res = await t.handler(parsed.data, {});
  if (!res || !Array.isArray(res.content) || typeof res.content[0] !== 'object') throw new Error(`${name}: malformed CallToolResult`);
  if (typeof res.content[0].text !== 'string') throw new Error(`${name}: content[0].text is not a string`);
  return JSON.parse(res.content[0].text);
}

const DBG_TOOLS = [
  'dbg_status',
  'dbg_x64dbg_find',
  'dbg_plugins_installed',
  'dbg_build_plan',
  'dbg_plugin_install',
  'dbg_titanhide_status',
  'dbg_guide',
  'dbg_command_reference',
  'dbg_launch',
  'dbg_command',
  'dbg_bp_set',
  'dbg_bp_clear',
  'dbg_bp_list',
  'dbg_step',
  'dbg_registers',
  'dbg_disasm',
  'dbg_read_mem',
  'dbg_write_mem',
  'dbg_stack',
  'dbg_modules',
  'dbg_threads',
  'dbg_eval',
  'dbg_plugin_preload',
  'dbg_stop',
];

async function main() {
  // --- module surface -----------------------------------------------------------
  ok('exports registerDbgTools', typeof dbg.registerDbgTools === 'function');
  ok('exports helpers', ['makeContext', 'detectX64dbg', 'sourceStatus', 'buildPlan', 'installPlan', 'titanhideStatus', 'loadDocs'].every((k) => typeof dbg[k] === 'function'));
  ok('CONFIG_FILE lives in user-data', dbg.CONFIG_FILE.endsWith(path.join('user-data', 'rev-dbg.json')), dbg.CONFIG_FILE);
  ok('components describe both plugins', Object.keys(dbg.COMPONENTS).join(',') === 'scyllahide,titanhide');

  // --- registration -------------------------------------------------------------
  const ctx = fakeContext({ env: { REV_X64DBG_DIR: X64 } });
  const api = dbg.registerDbgTools(makeServer(), {
    rootDir: WS,
    sourcesDirs: [path.join(WS, 'vendor'), SRC],
    env: fakeEnv({ REV_X64DBG_DIR: X64 }),
    run: fakeRun,
    spawn: fakeSpawn,
    z,
  });
  eq('registered tool count', api.registered.length, DBG_TOOLS.length);
  for (const name of DBG_TOOLS) ok(`tool ${name} registered`, tools.has(name));
  ok('no tool needs a required arg', required.size === 0, [...required.keys()]);
  ok('every description mentions what it does', DBG_TOOLS.every((n) => tools.get(n).description.length > 40));

  // --- detection ----------------------------------------------------------------
  const installs = dbg.detectX64dbg(ctx);
  eq('one install found', installs.length, 1);
  eq('install root', installs[0].root, path.resolve(X64));
  ok('x64 exe detected', installs[0].exes.x64 && installs[0].exes.x64.toLowerCase().endsWith('x64dbg.exe'), installs[0].exes);
  ok('x32 exe detected', installs[0].exes.x32 && installs[0].exes.x32.toLowerCase().endsWith('x32dbg.exe'), installs[0].exes);
  ok('launcher detected', !!installs[0].exes.launcher, installs[0].exes);
  eq('x64 plugin dir', installs[0].pluginDirs.x64, path.join(X64, 'x64', 'plugins'));
  eq('x32 plugin dir', installs[0].pluginDirs.x32, path.join(X64, 'x32', 'plugins'));
  ok('empty plugins dirs report exists with no files', installs[0].knownPlugins.every((r) => r.exists && r.files.length === 0), installs[0].knownPlugins);

  const viaRoots = dbg.detectX64dbg(fakeContext(), { roots: [X64] });
  eq('explicit roots also finds it', viaRoots.length, 1);
  // <workspace>\..\x64dbg is one of the built-in candidates, so the sibling layout
  // finds the portable copy without any env var.
  eq('sibling ..\\x64dbg heuristic finds it too', dbg.detectX64dbg(fakeContext()).length, 1);
  eq('nothing found in a bare tree', dbg.detectX64dbg(bareContext()).length, 0);
  ok('missing dir is skipped, not an error', dbg.detectX64dbg(ctx, { roots: [path.join(SCRATCH, 'nope')], maxDepth: 0 }).length === 1);
  // A release extracted flat (exe directly in the named folder) must still map plugins.
  const flat = dbg.detectX64dbg(ctx, { roots: [path.join(X64, 'x64')] });
  const flatEntry = flat.find((i) => i.root === path.resolve(X64, 'x64'));
  ok('flat x64 folder maps to its own plugins dir', flatEntry && flatEntry.pluginDirs.x64 === path.join(X64, 'x64', 'plugins'), flatEntry && flatEntry.pluginDirs);
  ok('launcher-only folder falls back to x32/x64 layout', (() => {
    const only = mkdirp(path.join(SCRATCH, 'launcher-only'));
    touch(path.join(only, 'x96dbg.exe'), 'MZ launcher');
    const e = dbg.detectX64dbg(ctx, { roots: [only] }).find((i) => i.root === path.resolve(only));
    return !!e && e.pluginDirs.x64 === path.join(only, 'x64', 'plugins') && e.pluginDirs.x32 === path.join(only, 'x32', 'plugins') && !e.pluginDirs.launcher;
  })(), 'launcher fallback layout');

  // config override path
  const viaConfig = dbg.detectX64dbg(fakeContext({ config: { x64dbgDir: X64 } }));
  eq('config.x64dbgDir honoured', viaConfig.length, 1);

  // --- sources ------------------------------------------------------------------
  const sources = dbg.sourceStatus(ctx);
  ok('ScyllaHide repo found', sources.scyllahide.found && sources.scyllahide.dir === SH, sources.scyllahide.dir);
  ok('nesting stripped (master/master)', sources.scyllahide.dir.includes(path.join('ScyllaHide-master', 'ScyllaHide-master')), sources.scyllahide.dir);
  ok('solution located', sources.scyllahide.solution === path.join(SH, 'ScyllaHide.sln'), sources.scyllahide.solution);
  ok('ScyllaHide ready (no missing artifacts)', sources.scyllahide.ready && sources.scyllahide.missing.length === 0, sources.scyllahide.missing);
  const shX64 = sources.scyllahide.built.x64.find((t) => t.file === 'ScyllaHideX64DBGPlugin.dp64');
  eq('x64 dp64 located', shX64 && shX64.path, path.join(SH, 'build', 'Release', 'x64', 'ScyllaHideX64DBGPlugin.dp64'));
  ok('TitanHide ready', sources.titanhide.ready, sources.titanhide.missing);
  const thX64 = sources.titanhide.built.x64.find((t) => t.file === 'TitanHide.dp64');
  eq('TitanHide dp64 from x64\\Release\\plugins', thX64 && thX64.path, path.join(TH, 'x64', 'Release', 'plugins', 'TitanHide.dp64'));
  eq('pluginTag scylla plugin', dbg.pluginTag('ScyllaHideX64DBGPlugin.dp32'), 'ScyllaHide');
  eq('pluginTag hook library belongs to scylla', dbg.pluginTag('HookLibraryx64.dll'), 'ScyllaHide');
  eq('pluginTag scylla ini', dbg.pluginTag('scylla_hide.ini'), 'ScyllaHide');
  eq('pluginTag titanhide', dbg.pluginTag('TitanHide.dp64'), 'TitanHide');
  eq('pluginTag unrelated plugin stays untagged', dbg.pluginTag('x64dbginfo.dp64'), null);

  // a tree with no sources must be reported as not ready, not an exception
  const partial = dbg.sourceStatus(bareContext());
  ok('no source tree -> not ready + note', partial.scyllahide.found === false && /no ScyllaHide source tree/.test(partial.scyllahide.note), partial.scyllahide);
  ok('both components report the same way', partial.titanhide.found === false && partial.titanhide.ready === false, partial.titanhide);

  // --- toolchain ----------------------------------------------------------------
  const plan = dbg.buildPlan(ctx);
  eq('msbuild resolved via vswhere -find', plan.toolchain.msbuild, 'C:\\FakeVS\\MSBuild\\Current\\Bin\\MSBuild.exe');
  ok('visualStudio resolved', plan.toolchain.visualStudio === 'C:\\FakeVS', plan.toolchain.visualStudio);
  ok('git detected', plan.toolchain.git === true);
  ok('admin detected from groups', plan.toolchain.admin === true);
  eq('x64dbg source dir', plan.x64dbgSource, XD);
  eq('submodule gaps', plan.submoduleGaps.length, 4);
  ok('all gaps are empty submodules', plan.submoduleGaps.every((g) => g.state.startsWith('empty')), plan.submoduleGaps);
  eq('three plans', plan.plans.length, 3);
  ok('scyllahide plan ready', plan.plans[0].ready === true && plan.plans[0].commands.length >= 3, plan.plans[0]);
  ok('scyllahide commands invoke msbuild', plan.plans[0].commands.every((c, i) => i === 0 || c.includes('MSBuild.exe') || c.startsWith('set ') || c.startsWith('rem ')), plan.plans[0].commands);
  ok('titanhide prerequisite talks about the driver kit', /Driver Kit|Windows Kits|kernel components/.test(plan.plans[1].prerequisite), plan.plans[1].prerequisite);
  // --- driver toolchain is a machine fact, so the fixture owns it ---------------
  ok('complete kits make the driver buildable', plan.plans[1].driverBuildable === true, plan.plans[1].prerequisite);
  ok('driver prerequisite names the kernel libs it found', /Lib.*km|kernel components/.test(plan.plans[1].prerequisite), plan.plans[1].prerequisite);
  const drvLine = plan.plans[1].commands.find((c) => /TitanHide\\TitanHide\.vcxproj/.test(c));
  ok('buildable driver gets a runnable driver command', !!drvLine && drvLine.startsWith('"C:\\FakeVS'), drvLine);
  ok('runnable driver command pins an installed sdk', /\/p:WindowsTargetPlatformVersion=10\.0\.26100\.0/.test(String(drvLine)), drvLine);
  ok('driver build is still flagged manual', plan.plans[1].commands.some((c) => /stays manual and VM-only/.test(c)), plan.plans[1].commands);
  ok('plan never emits an empty command line', plan.plans[1].commands.every((c) => c.trim().length > 0), plan.plans[1].commands);

  eq('kits root comes from the context', plan.plans[1].wdk.kitsRoot, KITS);
  ok('kernel lib versions listed', plan.plans[1].wdk.kmLib.includes('10.0.26100.0'), plan.plans[1].wdk.kmLib);
  ok('driver target props must actually exist', plan.plans[1].wdk.driverTargets.join(',') === '10.0.26100.0', plan.plans[1].wdk.driverTargets);
  ok('pin read from the project file', plan.plans[1].driverPin.sdk === '10.0.19041.0' && plan.plans[1].driverPin.toolset === 'WindowsKernelModeDriver10.0', plan.plans[1].driverPin);
  const userOnly = dbg.buildPlan(fakeContext({ wdkRoot: KITS_USER }));
  ok('user-only kits are not a driver toolchain', userOnly.plans[1].driverBuildable === false && userOnly.toolchain.wdk === true, userOnly.plans[1].wdk);
  ok('user-only kits say what is missing', /incomplete/.test(userOnly.plans[1].prerequisite) && /Windows Driver Kit/.test(userOnly.plans[1].prerequisite), userOnly.plans[1].prerequisite);
  ok('user-only kits list both gaps', userOnly.plans[1].wdk.missing.length === 2, userOnly.plans[1].wdk.missing);
  ok('gap text follows the configured kits root', userOnly.plans[1].wdk.missing.every((m) => m.includes(KITS_USER)), userOnly.plans[1].wdk.missing);
  ok('unbuildable driver quotes the real MSBuild errors', /MSB8036/.test(userOnly.plans[1].commands.join('\n')) && /MSB8020/.test(userOnly.plans[1].commands.join('\n')), userOnly.plans[1].commands);
  ok('plugin build still allowed without the WDK', userOnly.plans[1].ready === true && userOnly.plans[1].commands.length >= 3, userOnly.plans[1].ready);
  ok('no runnable driver command without the WDK', !userOnly.plans[1].commands.some((c) => /TitanHide\\TitanHide\.vcxproj/.test(c) && !c.startsWith('rem')), userOnly.plans[1].commands);

  const noKits = dbg.buildPlan(fakeContext({ wdkRoot: path.join(SCRATCH, 'NoSuchKits') }));
  ok('missing WDK is flagged for the driver', /MISSING: Windows Driver Kit/.test(noKits.plans[1].prerequisite), noKits.plans[1].prerequisite);
  ok('missing WDK does not block the plugin build', noKits.plans[1].ready === true && noKits.plans[1].driverBuildable === false);
  ok('titanhide plan carries the VM disclaimer', /VM/.test(plan.plans[1].note) && /will not toggle testsigning/i.test(plan.plans[1].note), plan.plans[1].note);
  ok('x64dbg plan blocked by submodules', plan.plans[2].ready === false && /submodule/.test(plan.plans[2].prerequisite), plan.plans[2].prerequisite);
  ok('x64dbg plan suggests release zip', /release zip/.test(plan.plans[2].prerequisite), plan.plans[2].prerequisite);

  // --- install: dry run by default ---------------------------------------------
  const before = snapshotTree(X64);
  const dry = dbg.installPlan(ctx, { component: 'all', arch: 'both' });
  ok('dry run ok', dry.ok === true && dry.dryRun === true, dry);
  eq('no blockers on the fake tree', dry.blockers.length, 0);
  eq('copies planned', dry.copies.length, 8); // scylla 3+3 (plugin, hook dll, ini) + titan 1+1
  ok('nothing written during a dry run', snapshotTree(X64) === before, snapshotTree(X64) === before ? '' : 'tree changed');
  ok('destinations land in plugins dirs', dry.copies.every((c) => /\\plugins\\/.test(c.to)), dry.copies.map((c) => c.to));
  ok('required flag survives', dry.copies.every((c) => typeof c.required === 'boolean'));
  const ini = dry.copies.filter((c) => c.component === 'scyllahide');
  ok('scylla_hide.ini treated as optional', ini.some((c) => c.required === false), ini);
  eq('x64 dp64 source used', dry.copies.find((c) => c.arch === 'x64' && c.component === 'scyllahide' && c.required).from, path.join(SH, 'build', 'Release', 'x64', 'ScyllaHideX64DBGPlugin.dp64'));
  ok('no arch key leaks into blockers', dry.blockers.every((b) => !/undefined/.test(b)), dry.blockers);
  // calling installPlan with no options at all must behave like component/arch=all/both
  const defaulted = dbg.installPlan(ctx, {});
  eq('defaults resolve to all components both arches', defaulted.copies.length, 8);
  ok('defaults produce no blockers', defaulted.blockers.length === 0, defaulted.blockers);
  eq('bad arch is rejected', dbg.installPlan(ctx, { arch: 'x86' }).ok, false);
  ok('unknown component is a blocker, not a crash', /Unknown component/.test(dbg.installPlan(ctx, { component: 'ida' }).blockers.join(' ')), dbg.installPlan(ctx, { component: 'ida' }));

  // no x64dbg at all -> actionable error, not a crash
  const missing = dbg.installPlan(bareContext(), { component: 'all' });
  ok('no install -> ok:false + hint', missing.ok === false && /REV_X64DBG_DIR/.test(missing.error), missing);
  ok('no install -> searched list present', Array.isArray(missing.searched) && missing.searched.length > 0, missing.searched);

  // --- install: apply -----------------------------------------------------------
  const applied = dbg.installPlan(ctx, { component: 'all', arch: 'both', apply: true });
  eq('files copied', applied.applied.copied, 8);
  ok('files really on disk', fs.existsSync(path.join(X64, 'x64', 'plugins', 'ScyllaHideX64DBGPlugin.dp64')));
  ok('x32 titanhide on disk', fs.existsSync(path.join(X64, 'x32', 'plugins', 'TitanHide.dp32')));
  ok('reload hint present', /plugload/.test(applied.reloadHint), applied.reloadHint);
  const bytes = fs.readFileSync(path.join(X64, 'x64', 'plugins', 'HookLibraryx64.dll'));
  eq('copy is byte-identical', bytes.toString(), 'MZ\u0090\u0000 stub');

  const rerun = dbg.installPlan(ctx, { component: 'all', arch: 'both', apply: true });
  eq('second run copies nothing', rerun.applied.copied, 0);
  ok('second run skips installed files', rerun.applied.files.every((f) => /skipped/.test(f.action)), rerun.applied.files.map((f) => f.action));
  const forced = dbg.installPlan(ctx, { component: 'titanhide', arch: 'x32', apply: true, overwrite: true });
  eq('overwrite replaces', forced.applied.copied, 1);
  ok('overwrite action reported', forced.applied.files[0].action === 'overwritten', forced.applied.files[0]);

  // plugins are now visible to the installed listing
  const listed = dbg.detectX64dbg(ctx);
  const flat2 = listed[0].knownPlugins.flatMap((r) => r.files);
  eq('every installed file tagged', flat2.filter((f) => f.plugin).length, 8);
  eq('all eight files listed', flat2.length, 8);
  ok('sha1 recorded for small files', flat2.every((f) => /^[0-9a-f]{10}$/.test(f.sha1 || '')), flat2.map((f) => f.sha1));
  // explicit x64dbgDir pointing at the arch folder must still resolve
  const direct = dbg.installPlan(ctx, { component: 'titanhide', arch: 'x32', x64dbgDir: path.join(X64, 'x32') });
  ok('x64dbgDir resolves a flat folder', direct.ok === true && direct.pluginDirs.x32 === path.join(X64, 'x32', 'plugins'), direct.pluginDirs);
  ok('x64dbgDir finds the already-installed file', direct.copies.every((c) => c.exists === true), direct.copies);

  // --- titanhide status: read only ---------------------------------------------
  const thBefore = snapshotTree(SCRATCH);
  const th = dbg.titanhideStatus(ctx);
  eq('service name default', th.service, 'TitanHide');
  ok('driver file found', th.driverFile.exists === true, th.driverFile);
  eq('service state parsed', th.serviceState, 'Running');
  eq('start type parsed', th.serviceStartType, 'Manual');
  eq('test signing parsed', th.testsigning, 'on');
  eq('four manual steps', th.steps.length, 4);
  ok('steps are the documented sc commands', /sc create TitanHide/.test(th.steps[1]) && /sc start TitanHide/.test(th.steps[2]), th.steps);
  ok('upstream VM warning included', /ALWAYS USE A VM/.test(th.upstreamWarning), th.upstreamWarning);
  ok('status shares the build-plan driver truth', th.driverBuildable === plan.plans[1].driverBuildable, th.driverBuildable);
  eq('status reports the kits root it probed', th.driverToolchain.kitsRoot, KITS);
  ok('status lists what a driver build would need', Array.isArray(th.driverToolchain.missing), th.driverToolchain.missing);

  ok('no boot-config mutation', thBefore === snapshotTree(SCRATCH), 'scratch tree changed');
  const unknown = dbg.titanhideStatus(bareContext({ run: () => ({ status: 1, stdout: '' }) }), 'NotAService');
  eq('unreachable service -> not found', unknown.serviceState, 'not found or not readable');
  eq('no bcdedit -> unknown testsigning', unknown.testsigning, 'unknown (bcdedit needs an elevated shell)');
  ok('no SystemRoot falls back to C:\\Windows', unknown.driverFile.path === path.join('C:\\Windows', 'system32', 'drivers', 'NotAService.sys'), unknown.driverFile.path);
  ok('driver file absent is reported, not fatal', unknown.driverFile.exists === false);
  const badPs = dbg.titanhideStatus(fakeContext({ env: { REV_X64DBG_DIR: X64 }, run: () => ({ status: 0, stdout: 'not json at all' }) }));
  ok('non-JSON service output degrades to text', badPs.serviceState === 'not json at all', badPs.serviceState);
  ok('malformed bcdedit output stays unknown', badPs.testsigning === 'unknown', badPs.testsigning);

  // --- docs ---------------------------------------------------------------------
  const entries = dbg.loadDocs(ctx);
  ok('docs parsed', Array.isArray(entries) && entries.length === 2, entries && entries.length);
  const plug = entries.find((e) => e.name === 'plugload');
  ok('plugload aliases', plug.aliases.join(',') === 'pluginload,loadplugin', plug);
  ok('plugload description', /Loads a plugin/.test(plug.description), plug);
  eq('plugload category', plug.category, 'plugins');
  const bc = entries.find((e) => e.name === 'bc');
  ok('bc parsed from another category', bc && bc.category === 'breakpoint-control', bc);
  ok('no command docs without a source tree', dbg.loadDocs(bareContext()) === null);

  // --- tool handlers ------------------------------------------------------------
  const status = await call('dbg_status', {});
  eq('dbg_status finds the install', status.x64dbgInstalls.length, 1);
  ok('dbg_status lists running debuggers', status.running.includes('x96dbg.exe') && status.running.includes('x64dbg.exe'), status.running);
  ok('dbg_status ignores cheat engine process', !status.running.includes('cheatengine-x86_64.exe'), status.running);
  ok('dbg_status reports sources', status.sources.scyllahide.ready === true);
  ok('dbg_status reports toolchain', /MSBuild.exe$/.test(status.toolchain.msbuild), status.toolchain.msbuild);
  ok('dbg_status hints next step', /dbg_plugin_install/.test(status.hint), status.hint);
  ok('dbg_status exposes config file', status.config.file.endsWith('rev-dbg.json'), status.config);
  ok('dbg_status lists where it searched', Array.isArray(status.searchPaths) && status.searchPaths.length >= 10, status.searchPaths && status.searchPaths.length);
  ok('dbg_status existingPaths only real', status.existingPaths.every((p) => fs.existsSync(p)), status.existingPaths);

  const found = await call('dbg_x64dbg_find', { roots: [X64], maxDepth: 2 });
  eq('dbg_x64dbg_find count', found.found, 1);
  ok('searched list includes extra root', found.searched.includes(path.resolve(X64)), found.searched);
  eq('extra root is probed first', found.searched[0], path.resolve(X64));
  ok('existing list only holds real dirs', found.existing.every((p) => fs.existsSync(p)), found.existing);
  ok('every probed path is absolute', found.searched.every((p) => path.isAbsolute(p)), found.searched.filter((p) => !path.isAbsolute(p)));
  const bareFind = dbg.detectX64dbg(bareContext());
  eq('bare tree finds nothing', bareFind.length, 0);
  ok('but still reports where it looked', dbg.candidatePaths(bareContext()).length >= 10, dbg.candidatePaths(bareContext()).length);

  const installed = await call('dbg_plugins_installed', {});
  eq('plugins_installed root', installed.root, path.resolve(X64));
  ok('plugins_installed returns both arches', installed.plugins.length === 2 && installed.plugins.map((p) => p.arch).join(',') === 'x32,x64', installed.plugins.map((p) => p.arch));
  ok('installed files listed', installed.plugins.flatMap((p) => p.files).length >= 6);

  const bp = await call('dbg_build_plan', { component: 'titanhide' });
  eq('single component plan', bp.component, 'titanhide');
  ok('toolchain still attached', !!bp.toolchain, Object.keys(bp));
  const bpAll = await call('dbg_build_plan', {});
  eq('all -> three plans', bpAll.plans.length, 3);
  const plainRef = await call('dbg_command_reference', {}); // sanity: docs work without filters
  ok('unfiltered reference returns docs', plainRef.total === 2, plainRef);

  const ip = await call('dbg_plugin_install', { component: 'scyllahide', arch: 'x64' });
  eq('tool dry run is dry', ip.dryRun, true);
  eq('scyllahide x64 copy count', ip.copies.length, 3);
  const ipBad = await call('dbg_plugin_install', { apply: true });
  ok('tool honours registered ctx (has x64dbg)', ipBad.ok === true, ipBad.error);

  const tstat = await call('dbg_titanhide_status', {});
  eq('tool titanhide state', tstat.serviceState, 'Running');
  const tcustom = await call('dbg_titanhide_status', { serviceName: "Ti'tan" });
  ok('quoted service name survives', tcustom.service === "Ti'tan" && typeof tcustom.steps[1] === 'string', tcustom.service);

  const guide = await call('dbg_guide', {});
  ok('guide covers all four topics', Object.keys(guide.guide).join(',') === 'vm,x64dbg,scyllahide,titanhide', Object.keys(guide.guide));
  ok('guide x64dbg mentions plugins dirs', /\\x32\\plugins/.test(guide.guide.x64dbg.join(' ')), guide.guide.x64dbg);
  ok('guide titanhide refuses automation', /will not disable PatchGuard/.test(guide.guide.titanhide.join(' ')), guide.guide.titanhide);
  const oneGuide = await call('dbg_guide', { component: 'vm' });
  eq('single topic guide', Object.keys(oneGuide.guide).join(','), 'vm');
  ok('guide lists detected roots', guide.x64dbg.length === 1, guide.x64dbg);

  const ref = await call('dbg_command_reference', { query: 'pluginload' });
  eq('alias search finds plugload', ref.matched, 1);
  eq('search result name', ref.commands[0].name, 'plugload');
  const catRef = await call('dbg_command_reference', { category: 'breakpoint' });
  eq('category search finds bc', catRef.commands[0].name, 'bc');
  ok('limit respected', (await call('dbg_command_reference', { limit: 1 })).commands.length === 1);

  // --- headless launch + session ------------------------------------------------
  const preload = await call('dbg_plugin_preload', {});
  ok('preload finds installed plugins', preload.ok === true && preload.installed.length >= 4, preload.installed);
  ok('preload emits one -plugin per file', preload.args.filter((a) => a === '-plugin').length === preload.installed.length, preload.args);
  ok('preload reports the headless build', /headless\.exe$/i.test(preload.headless || ''), preload.headless);
  const preloadX64 = await call('dbg_plugin_preload', { arch: 'x64' });
  ok('preload x64 only', preloadX64.installed.every((p) => p.arch === 'x64'), preloadX64.installed);

  const launch = await call('dbg_launch', { target: 'C:\\samples\\target.exe', waitMs: 0 });
  ok('launch picks the headless build', launch.ok === true && launch.mode === 'headless', launch);
  ok('launch uses headless.exe', /headless\.exe$/i.test(launch.exe || ''), launch.exe);
  ok('launch passes -userdir', launch.argv.includes('-userdir'), launch.argv);
  ok('launch preloads plugins', launch.argv.includes('-plugin') && launch.plugins.length >= 2, launch.plugins);
  ok('launch redirects the log', launch.argv.some((a) => a.includes('RedirectLog')), launch.argv);
  ok('launch puts the target positionally', launch.argv[launch.argv.length - 1] === 'C:\\samples\\target.exe', launch.argv);
  eq('launch reports the fake pid', launch.pid, 4242);
  const second = await call('dbg_launch', { waitMs: 0 });
  ok('second launch refuses while a session runs', second.ok === false && /already running/.test(second.error), second);

  const cmd = await call('dbg_command', { command: 'state', waitMs: 0 });
  ok('command goes to stdin', cmd.ok === true && cmd.sent[0] === 'state' && fakeSpawn.last.stdinWrites.includes('state\n'), fakeSpawn.last.stdinWrites);
  const noCmd = await call('dbg_command', { waitMs: 0 });
  ok('empty command is rejected with examples', noCmd.ok === false && Array.isArray(noCmd.examples), noCmd);

  const stop = await call('dbg_stop', { waitMs: 0 });
  ok('stop writes exit to stdin', stop.ok === true && /stdin-exit/.test(stop.via), stop);
  const stopAgain = await call('dbg_stop', {});
  ok('stop is safe with no session', stopAgain.ok === true && stopAgain.stopped === false, stopAgain);

  // GUI fallback when headless is forced off
  const gui = await call('dbg_launch', { headless: false, waitMs: 0 });
  ok('headless:false falls back to the GUI exe', gui.ok === true && gui.mode === 'gui' && /x64dbg\.exe$/i.test(gui.exe || ''), gui);
  const guiCmd = await call('dbg_command', { command: 'state', waitMs: 0 });
  ok('dbg_command refuses GUI sessions', guiCmd.ok === false && /headless session/.test(guiCmd.error), guiCmd);
  const guiStop = await call('dbg_stop', { force: true, waitMs: 0 });
  ok('forced stop terminates a GUI session', guiStop.ok === true && /kill/.test(guiStop.via || ''), guiStop);

  // REV_HEADLESS=0 flips the default for the whole server; an explicit option still wins.
  const guiDefault = dbg.launchPlan(fakeContext({ env: { REV_HEADLESS: '0' } }), {});
  ok('REV_HEADLESS=0 defaults to the GUI exe', guiDefault.ok === true && guiDefault.mode === 'gui' && /x64dbg\.exe$/i.test(guiDefault.exe || ''), guiDefault);
  const forcedHeadless = dbg.launchPlan(fakeContext({ env: { REV_HEADLESS: '0' } }), { headless: true });
  ok('an explicit headless:true beats REV_HEADLESS=0', forcedHeadless.mode === 'headless' && /headless\.exe$/i.test(forcedHeadless.exe || ''), forcedHeadless);

  // enum args are validated at the boundary
  let rejected = null;
  try {
    await call('dbg_build_plan', { component: 'ida' });
  } catch (err) {
    rejected = err.message;
  }
  ok('bad component enum rejected', /rejected/.test(rejected || ''), rejected);
  let badDepth = null;
  try {
    await call('dbg_x64dbg_find', { maxDepth: 99 });
  } catch (err) {
    badDepth = err.message;
  }
  ok('maxDepth bounded', /rejected/.test(badDepth || ''), badDepth);

  // --- guard: a failing handler stays an MCP-valid result ------------------------
  const failCtx = fakeContext({ run: () => { throw new Error('spawn blew up'); } });
  const failTools = new Map();
  dbg.registerDbgTools({ tool: (n, d, s, h) => failTools.set(n, { shape: s, handler: h }) }, {
    rootDir: WS,
    sourcesDirs: [SRC],
    env: fakeEnv({ REV_X64DBG_DIR: X64 }),
    run: () => {
      throw new Error('spawn blew up');
    },
    z,
  });
  const failRes = await failTools.get('dbg_status').handler({}, {});
  const failPayload = JSON.parse(failRes.content[0].text);
  ok('thrown run() error becomes readable error', typeof failPayload.error === 'string' && /spawn blew up/.test(failPayload.error), failPayload);
  ok('error result is still a text block', typeof failRes.content[0].text === 'string');

  // ---------------------------------------------------------------- real machine
  console.log('\n--- real project (no fake context) ---');
  const realCtx = dbg.makeContext();
  const realInstalls = dbg.detectX64dbg(realCtx);
  console.log(`x64dbg installs detected: ${realInstalls.length}`);
  const realSources = dbg.sourceStatus(realCtx);
  ok('real ScyllaHide source found', realSources.scyllahide.found === true, realSources.scyllahide.dir);
  ok('real TitanHide source found', realSources.titanhide.found === true, realSources.titanhide.dir);
  console.log(`ScyllaHide ready=${realSources.scyllahide.ready} missing=${realSources.scyllahide.missing.join(',') || 'none'}`);
  console.log(`TitanHide ready=${realSources.titanhide.ready} missing=${realSources.titanhide.missing.join(',') || 'none'}`);
  const realPlan = dbg.buildPlan(realCtx);
  console.log(`msbuild=${realPlan.toolchain.msbuild} git=${realPlan.toolchain.git} kits=${realPlan.toolchain.wdk} driverToolchain=${realPlan.toolchain.wdkDriver && realPlan.toolchain.wdkDriver.kernelBuild}`);
  const thPlan = realPlan.plans[1];
  console.log(
    `TitanHide.sys buildable=${thPlan.driverBuildable} km=${thPlan.wdk.kmLib.join(',') || 'none'} targets=${thPlan.wdk.driverTargets.join(',') || 'none'} pin=${JSON.stringify(thPlan.driverPin)}`
  );
  ok('real driver claim matches the real kits tree', thPlan.driverBuildable === thPlan.wdk.kernelBuild, {
    driverBuildable: thPlan.driverBuildable,
    kernelBuild: thPlan.wdk.kernelBuild,
  });
  ok('real driver pin comes from the vendored project', /^\d+\.\d+\./.test(String(thPlan.driverPin.sdk)), thPlan.driverPin);
  ok('real toolchain never claims a driver toolchain it lacks', thPlan.wdk.present !== thPlan.wdk.kernelBuild || thPlan.driverBuildable === true, thPlan.wdk);
  console.log(`toolsets=${realPlan.toolchain.toolsets.join(',') || 'none'} picked=${realPlan.toolchain.toolset} afxres.shim=${realPlan.toolchain.afxresShim}`);
  for (const p of realPlan.plans.slice(0, 2)) {
    console.log(`${p.component}: ready=${p.ready}`);
    p.commands.filter((c) => !c.startsWith('rem ') && !c.startsWith('cd ')).forEach((c) => console.log('  ' + c));
  }
  console.log(`x64dbg submodule gaps: ${realPlan.submoduleGaps.map((g) => g.path).join(', ')}`);
  const driverHint =
    thPlan.commands.find((c) => /TitanHide\\TitanHide\.vcxproj/.test(c)) || thPlan.commands.find((c) => /TitanHide\.sys cannot link/.test(c));
  ok('real plan states the driver situation', !!driverHint, thPlan.commands);
  if (driverHint) console.log('  ' + driverHint);

  ok('real plan has three components', realPlan.plans.length === 3);
  if (realPlan.x64dbgSource) {
    eq('real x64dbg gaps are the known uninitialised submodules', realPlan.submoduleGaps.length, 4);
    const realDocs = dbg.loadDocs(realCtx);
    ok('real x64dbg docs parse', realDocs && realDocs.length > 100, realDocs && realDocs.length);
    ok('real docs include plugload', realDocs.some((e) => e.name === 'plugload'));
    ok('real docs include bplist', realDocs.some((e) => e.name === 'bplist'), realDocs.length);
    ok('real docs cover many categories', new Set(realDocs.map((e) => e.category)).size >= 5, [...new Set(realDocs.map((e) => e.category))].length);
    ok('real docs are sorted', realDocs.every((e, i) => i === 0 || realDocs[i - 1].name.localeCompare(e.name) <= 0));
  } else {
    console.log('NOTE real x64dbg source tree not present, docs section skipped');
  }
  const realInstall = dbg.installPlan(realCtx, {});
  if (realInstall.ok === false) {
    ok('real machine without x64dbg -> clean blocker', /REV_X64DBG_DIR/.test(realInstall.error), realInstall.error);
  } else {
    ok('real install plan is a dry run', realInstall.dryRun === true);
    console.log(`x64dbg at ${realInstall.x64dbg}, ${realInstall.copies.length} copies planned, ${realInstall.blockers.length} blockers`);
  }
  const realTh = dbg.titanhideStatus(realCtx);
  ok('real titanhide status is read-only shape', realTh.steps.length === 4 && typeof realTh.testsigning === 'string', realTh.testsigning);
  ok('real status and real plan agree about the driver', realTh.driverBuildable === thPlan.driverBuildable, { status: realTh.driverBuildable, plan: thPlan.driverBuildable });
  console.log(`real TitanHide: driver=${realTh.driverFile.exists} state=${realTh.serviceState} testsigning=${realTh.testsigning} buildable=${realTh.driverBuildable}`);
}

main()
  .then(() => {
    console.log(`\n${checks} checks, ${failures} failures`);
    console.log(failures === 0 ? 'DBG TOOLS: ALL PASS' : 'DBG TOOLS: FAILURES PRESENT');
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error('HARNESS CRASH:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
