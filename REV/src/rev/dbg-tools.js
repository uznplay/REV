'use strict';
/**
 * Debug-layer tools for the REV MCP server: the x64dbg / ScyllaHide / TitanHide half.
 *
 * Deliberate scope: this layer *locates, verifies, builds-and-installs* the upstream
 * plugins and answers questions from the vendored x64dbg docs. It adds no stealth
 * features of its own and it never automates PatchGuard / driver-signing disabling --
 * loading TitanHide.sys stays a documented, manual, run-it-in-a-VM step (that is also
 * what upstream tells you to do).
 *
 * Everything here is filesystem + process detection only, so it is testable on a
 * machine where none of the tools are installed: the harness points rootDir /
 * sourcesDir / env at a fake tree.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const child = require('child_process');
const { jsonText, guard } = require('./mcp-text');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const CONFIG_FILE = path.join(ROOT_DIR, 'user-data', 'rev-dbg.json');
const VSWHERE = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';
const WDK_ROOT = 'C:\\Program Files (x86)\\Windows Kits';
const X64DBG_EXES = { x64: 'x64dbg.exe', x32: 'x32dbg.exe', launcher: 'x96dbg.exe' };
// The console build of x64dbg (src/headless): no window, commands read from stdin.
const HEADLESS_EXE = 'headless.exe';
const DEFAULT_X64DBG_PORT = 20001;
const SESSION_OUTPUT_CAP = 400;
const SCAN_SKIP = new Set(['.git', 'node_modules', '.vs', 'ipch', 'packages', '__pycache__']);

/** Plugin artifacts, names taken from the vendored project files. */
const COMPONENTS = {
  scyllahide: {
    label: 'ScyllaHide',
    repoNames: [/^scyllahide/i],
    markers: ['ScyllaHide.sln', 'release.bat'],
    // release.bat drops the x64dbg payload into Release\x64dbg\{x32,x64}\plugins
    searchDirs: ['build/Release/Win32', 'build/Release/x64', 'Release/x64dbg/x32/plugins', 'Release/x64dbg/x64/plugins', 'Release'],
    targets: {
      x32: [
        { file: 'ScyllaHideX64DBGPlugin.dp32', required: true },
        { file: 'HookLibraryx86.dll', required: true },
        { file: 'scylla_hide.ini', required: false },
      ],
      x64: [
        { file: 'ScyllaHideX64DBGPlugin.dp64', required: true },
        { file: 'HookLibraryx64.dll', required: true },
        { file: 'scylla_hide.ini', required: false },
      ],
    },
    solution: 'ScyllaHide.sln',
  },
  titanhide: {
    label: 'TitanHide',
    repoNames: [/^titanhide/i],
    markers: ['TitanHide.sln', 'release.bat'],
    // release.bat mirrors Release\* -> bin\x32 and x64\Release\* -> bin\x64; the x64dbg
    // plugin itself builds into $(SolutionDir)$(Configuration)\plugins.
    searchDirs: ['bin/x32/plugins', 'bin/x64/plugins', 'Release/plugins', 'x64/Release/plugins', 'Release', 'x64/Release'],
    targets: {
      x32: [{ file: 'TitanHide.dp32', required: true }],
      x64: [{ file: 'TitanHide.dp64', required: true }],
    },
    solution: 'TitanHide.sln',
    // The kernel driver project: it pins both an SDK version and the WDK-only toolset.
    driverProject: path.join('TitanHide', 'TitanHide.vcxproj'),
  },
};

// ---------------------------------------------------------------- helpers

function existsDir(fsp, p) {
  try {
    return !!p && fsp.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function existsFile(fsp, p) {
  try {
    return !!p && fsp.statSync(p).isFile();
  } catch {
    return false;
  }
}

function listDir(fsp, p) {
  try {
    return fsp.readdirSync(p, { withFileTypes: true });
  } catch {
    return [];
  }
}

function fileRow(fsp, p) {
  let st;
  try {
    st = fsp.statSync(p);
  } catch {
    return null;
  }
  const row = { name: path.basename(p), path: p, size: st.size, modified: st.mtime.toISOString() };
  if (st.size <= 64 * 1024 * 1024) {
    try {
      row.sha1 = crypto.createHash('sha1').update(fsp.readFileSync(p)).digest('hex').slice(0, 10);
    } catch {
      /* hash is a nicety */
    }
  }
  return row;
}

function x64dbgRpcCall(port, method, params = {}, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let buf = '';
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => done(new Error(`RevBridge timeout after ${timeoutMs}ms`)), timeoutMs);
    sock.setNoDelay(true);
    sock.on('error', (err) => done(err));
    sock.on('connect', () => {
      sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      const line = buf.slice(0, idx).trim();
      try {
        const msg = JSON.parse(line);
        if (msg.error) done(new Error(msg.error.message || 'RevBridge RPC error'));
        else done(null, msg.result);
      } catch (err) {
        done(err);
      }
    });
    sock.on('close', () => done(new Error('RevBridge socket closed before reply')));
  });
}

function loadConfig(fsp, file) {
  try {
    const raw = fsp.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

/** Everything the layer touches is injectable so a fake tree can drive the tests. */
function makeContext(deps = {}) {
  const fsp = deps.fs || fs;
  const env = deps.env || process.env;
  const rootDir = path.resolve(deps.rootDir || ROOT_DIR);
  const sourcesDirs = (deps.sourcesDirs || [
    path.join(rootDir, 'vendor'),
    path.join(rootDir, '..', 'need adding'),
    path.join(rootDir, '..'),
  ])
    .map((p) => path.resolve(p))
    .filter((p, i, arr) => arr.indexOf(p) === i);
  const config = deps.config || loadConfig(fsp, deps.configFile || CONFIG_FILE);
  const run =
    deps.run ||
    ((cmd, args, opts) => {
      try {
        return child.spawnSync(cmd, args, Object.assign({ encoding: 'utf8', timeout: 8000, windowsHide: true }, opts));
      } catch {
        return null;
      }
    });
  // Long-lived debugger sessions need a real spawn (not spawnSync); injectable for tests.
  const spawn = deps.spawn || ((file, args, opts) => child.spawn(file, args, opts));
  return {
    fs: fsp,
    env,
    rootDir,
    sourcesDirs,
    config,
    run,
    spawn,
    configFile: deps.configFile || CONFIG_FILE,
    // The Windows Kits path is a machine fact; tests aim it at a fake tree instead.
    wdkRoot: path.resolve(deps.wdkRoot || path.join(WDK_ROOT, '10')),
  };
}

/**
 * Walk up to `maxDepth` levels looking for files, skipping obvious junk dirs.
 * Returns absolute paths; bounded so a stray root never turns into a full-disk scan.
 */
function walkFind(fsp, root, matcher, opts = {}) {
  const maxDepth = opts.maxDepth == null ? 3 : opts.maxDepth;
  const cap = opts.cap || 4000;
  const out = [];
  if (!existsDir(fsp, root)) return out;
  const queue = [{ dir: root, depth: 0 }];
  let visits = 0;
  while (queue.length) {
    const { dir, depth } = queue.shift();
    if (visits++ > cap) break;
    for (const ent of listDir(fsp, dir)) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < maxDepth && !SCAN_SKIP.has(ent.name)) queue.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (ent.isFile() && matcher(ent.name, full)) out.push(full);
    }
  }
  return out;
}

// ---------------------------------------------------------------- x64dbg

/** Every directory the detector probes, in priority order (existence not checked). */
function candidatePaths(ctx, extraRoots) {
  const push = (out, p) => {
    if (!p) return;
    const abs = path.resolve(p);
    if (!out.includes(abs)) out.push(abs);
  };
  const raw = [];
  (extraRoots || []).forEach((p) => push(raw, p));
  push(raw, ctx.env.REV_X64DBG_DIR);
  push(raw, ctx.config.x64dbgDir);
  push(raw, path.join(ctx.rootDir, 'x64dbg'));
  push(raw, path.join(ctx.rootDir, 'vendor', 'x64dbg'));
  push(raw, path.join(ctx.rootDir, '..', 'components', 'x64dbg'));
  push(raw, path.join(ctx.rootDir, '..', 'components', 'x64dbg', 'release'));
  push(raw, path.join(process.resourcesPath || '', '..', 'components', 'x64dbg'));
  for (const base of ctx.sourcesDirs || []) {
    for (const ent of listDir(ctx.fs, base)) {
      if (!ent.isDirectory()) continue;
      if (/^(x64dbg|x96dbg|snapshot_)/i.test(ent.name)) {
        const subRel = path.join(base, ent.name, 'release');
        push(raw, existsDir(ctx.fs, subRel) ? subRel : path.join(base, ent.name));
      }
    }
  }
  push(raw, path.join(ctx.rootDir, '..', 'x64dbg'));
  push(raw, path.join(ctx.rootDir, '..', '..', 'x64dbg'));
  push(raw, path.join(ctx.env.USERPROFILE || '', 'Downloads', 'x64dbg'));
  push(raw, path.join(ctx.env.ProgramFiles || 'C:\\Program Files', 'x64dbg'));
  push(raw, path.join(ctx.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'x64dbg'));
  push(raw, path.join(ctx.env.LOCALAPPDATA || '', 'Programs', 'x64dbg'));
  push(raw, 'C:\\x64dbg');
  push(raw, 'D:\\x64dbg');
  return raw.filter((p) => path.isAbsolute(p));
}

/** Candidate directories that actually exist. */
function x64dbgCandidates(ctx, extraRoots) {
  return candidatePaths(ctx, extraRoots).filter((p) => existsDir(ctx.fs, p));
}

/** Map a directory holding an x64dbg exe onto its plugins directory. */
function layoutFromExe(ctx, exePath) {
  const dir = path.dirname(exePath);
  const plugins = path.join(dir, 'plugins');
  return { exe: exePath, dir, plugins, pluginsExists: existsDir(ctx.fs, plugins) };
}

function detectX64dbg(ctx, opts = {}) {
  const candidates = x64dbgCandidates(ctx, opts.roots);
  const maxDepth = opts.maxDepth == null ? 3 : opts.maxDepth;
  const installs = [];
  for (const root of candidates) {
    const found = walkFind(
      ctx.fs,
      root,
      (name) => Object.values(X64DBG_EXES).includes(name.toLowerCase()),
      { maxDepth }
    );
    if (!found.length) continue;
    const entry = { root, exes: {}, pluginDirs: {} };
    for (const exe of found) {
      const name = path.basename(exe).toLowerCase();
      const arch = name === X64DBG_EXES.x64 ? 'x64' : name === X64DBG_EXES.x32 ? 'x32' : 'launcher';
      if (entry.exes[arch]) continue;
      entry.exes[arch] = exe;
    }
    for (const arch of ['x32', 'x64']) {
      if (entry.exes[arch]) entry.pluginDirs[arch] = layoutFromExe(ctx, entry.exes[arch]).plugins;
    }
    // Launcher-only layout: <root>\{x32,x64}\plugins next to x96dbg.exe.
    if (entry.exes.launcher && (!entry.pluginDirs.x64 || !entry.pluginDirs.x32)) {
      const base = path.dirname(entry.exes.launcher);
      if (!entry.pluginDirs.x64) entry.pluginDirs.x64 = path.join(base, 'x64', 'plugins');
      if (!entry.pluginDirs.x32) entry.pluginDirs.x32 = path.join(base, 'x32', 'plugins');
    }
    entry.knownPlugins = listInstalled(ctx, entry);
    installs.push(entry);
  }
  return installs;
}

function pickInstall(ctx, installs, dir) {
  if (!dir) return installs[0] || null;
  const abs = path.resolve(dir);
  const match = installs.find((i) => i.root === abs);
  if (match) {
    match.knownPlugins = listInstalled(ctx, match);
    return match;
  }
  // The caller named a folder we did not auto-detect (a flat release, a portable
  // copy on D:): re-scan that single root so the exe -> plugins mapping stays right.
  const rescan = detectX64dbg(ctx, { roots: [abs] }).find((i) => i.root === abs);
  if (rescan) return rescan;
  const flat = { root: abs, exes: {}, pluginDirs: {}, knownPlugins: [] };
  for (const arch of ['x32', 'x64']) {
    const exe = path.join(abs, `${arch === 'x64' ? 'x64dbg' : 'x32dbg'}.exe`);
    if (existsFile(ctx.fs, exe)) flat.exes[arch] = exe;
    flat.pluginDirs[arch] = layoutFromExe(ctx, exe).plugins;
  }
  flat.knownPlugins = listInstalled(ctx, flat);
  return flat;
}

function pluginTag(name) {
  const n = name.toLowerCase();
  if (n.startsWith('scyllahide') || n.startsWith('hooklibrary') || n.startsWith('scylla_hide')) return 'ScyllaHide';
  if (n.startsWith('titanhide')) return 'TitanHide';
  return null;
}

function listInstalled(ctx, install) {
  const rows = [];
  for (const arch of ['x32', 'x64']) {
    const dir = install.pluginDirs && install.pluginDirs[arch];
    if (!existsDir(ctx.fs, dir)) {
      rows.push({ arch, dir, exists: false, files: [] });
      continue;
    }
    const files = ctx.fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => {
        const row = fileRow(ctx.fs, path.join(dir, e.name));
        if (row) row.plugin = pluginTag(e.name);
        return row;
      })
      .filter(Boolean);
    rows.push({ arch, dir, exists: true, files });
  }
  return rows;
}

// ---------------------------------------------------------------- sources

function findRepo(ctx, comp) {
  const needles = comp.repoNames;
  const hits = [];
  for (const base of ctx.sourcesDirs) {
    for (const ent of listDir(ctx.fs, base)) {
      if (!ent.isDirectory()) continue;
      if (!needles.some((re) => re.test(ent.name))) continue;
      hits.push(path.join(base, ent.name));
    }
  }
  // A downloaded master zip nests once: <sources>\ScyllaHide-master\ScyllaHide-master\<sln>
  for (const hit of hits) {
    if (comp.markers.some((m) => existsFile(ctx.fs, path.join(hit, m)))) return hit;
    for (const ent of listDir(ctx.fs, hit)) {
      if (ent.isDirectory() && comp.markers.some((m) => existsFile(ctx.fs, path.join(hit, ent.name, m)))) {
        return path.join(hit, ent.name);
      }
    }
  }
  return hits[0] || null;
}

function locateArtifact(ctx, repoDir, comp, fileName, searchDirs) {
  const dirs = [];
  if (repoDir) {
    for (const rel of searchDirs || comp.searchDirs) dirs.push(path.join(repoDir, rel));
  }
  const vendorDir = path.join(ctx.rootDir, 'vendor', 'x64dbg-plugins');
  dirs.push(path.join(vendorDir, 'x64'), path.join(vendorDir, 'x32'));
  for (const dir of dirs) {
    if (existsDir(ctx.fs, dir)) {
      const direct = path.join(dir, fileName);
      if (existsFile(ctx.fs, direct)) return direct;
    }
  }
  if (!repoDir) return null;
  const found = walkFind(ctx.fs, repoDir, (name) => name.toLowerCase() === fileName.toLowerCase(), {
    maxDepth: 5,
    cap: 3000,
  });
  if (!found.length) return null;
  let best = found[0];
  let bestTime = 0;
  for (const f of found) {
    let t = 0;
    try {
      t = ctx.fs.statSync(f).mtimeMs;
    } catch {
      continue;
    }
    if (t > bestTime) {
      bestTime = t;
      best = f;
    }
  }
  return best;
}

function sourceStatus(ctx) {
  const out = {};
  for (const [key, comp] of Object.entries(COMPONENTS)) {
    const dir = findRepo(ctx, comp);
    const entry = { label: comp.label, dir: dir || null, found: !!dir, solution: null, built: {}, missing: [] };
    if (dir) {
      const sln = path.join(dir, comp.solution);
      entry.solution = existsFile(ctx.fs, sln) ? sln : null;
      for (const arch of ['x32', 'x64']) {
        const targets = [];
        for (const t of comp.targets[arch]) {
          const p = locateArtifact(ctx, dir, comp, t.file);
          targets.push({ file: t.file, required: t.required, path: p });
          if (!p && t.required) entry.missing.push(`${arch}/${t.file}`);
        }
        entry.built[arch] = targets;
      }
      entry.ready = !entry.missing.length;
    } else {
      entry.ready = false;
      entry.note = `no ${comp.label} source tree under ${ctx.sourcesDirs.join(', ')}`;
    }
    out[key] = entry;
  }
  return out;
}

// ---------------------------------------------------------------- toolchain

/**
 * Platform toolsets actually installed under a Visual Studio root.
 * MSBuild only accepts an id that exists as
 *   <VS>\MSBuild\Microsoft\VC\<vXXX>\Platforms\<Win32|x64>\PlatformToolsets\<id>\Toolset.props
 * which is exactly how upstream repos pin "v142"/"v143" and why a fresh VS build of
 * an old solution dies with "The platform toolset ... could not be found".
 */
function installedToolsets(ctx, vsInstall) {
  const out = [];
  if (!vsInstall) return out;
  const vcRoot = path.join(vsInstall, 'MSBuild', 'Microsoft', 'VC');
  for (const ver of listDir(ctx.fs, vcRoot)) {
    if (!ver.isDirectory() || !/^v?\d+$/.test(ver.name)) continue;
    for (const plat of ['Win32', 'x64']) {
      const root = path.join(vcRoot, ver.name, 'Platforms', plat, 'PlatformToolsets');
      for (const ts of listDir(ctx.fs, root)) {
        if (!ts.isDirectory() || out.includes(ts.name)) continue;
        if (existsFile(ctx.fs, path.join(root, ts.name, 'Toolset.props'))) out.push(ts.name);
      }
    }
  }
  return out.sort((a, b) => Number(/\d+/.exec(b) ? /\d+/.exec(b)[0] : 0) - Number(/\d+/.exec(a) ? /\d+/.exec(a)[0] : 0));
}

/**
 * "Windows Kits is installed" does not mean a kernel driver can be linked: the SDK, the
 * kernel-mode import libs and the WindowsDriver MSBuild targets are three separate WDK
 * features. Report what is really on disk so the build plan never promises a TitanHide.sys
 * that this machine cannot produce.
 */
function detectWdk(ctx) {
  const kits = ctx.wdkRoot || path.join(WDK_ROOT, '10');
  const versions = (sub) =>
    listDir(ctx.fs, path.join(kits, sub))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  const out = {
    kitsRoot: kits,
    present: existsDir(ctx.fs, kits),
    sdkInclude: versions('Include'),
    umLib: versions('Lib'),
    kmLib: [],
    driverTargets: [],
    kernelBuild: false,
    missing: [],
  };
  if (!out.present) {
    out.missing.push('Windows Kits folder');
    return out;
  }
  for (const ver of out.umLib) {
    if (existsDir(ctx.fs, path.join(kits, 'Lib', ver, 'km'))) out.kmLib.push(ver);
  }
  for (const ver of versions('build')) {
    if (existsFile(ctx.fs, path.join(kits, 'build', ver, 'WindowsDriver.common.props'))) out.driverTargets.push(ver);
  }
  out.kernelBuild = out.kmLib.length > 0 && out.driverTargets.length > 0;
  if (!out.kmLib.length) out.missing.push(`kernel-mode import libs (${path.join(kits, 'Lib', '<ver>', 'km')})`);
  if (!out.driverTargets.length) out.missing.push(`driver build targets (${path.join(kits, 'build', '<ver>', 'WindowsDriver.common.props')})`);
  return out;
}

/**
 * Read the SDK version and platform toolset an upstream .vcxproj actually pins, so the build
 * plan quotes real numbers (MSB8036 / MSB8020) instead of guessing them. Nothing is patched:
 * the values only feed /p: switches.
 */
function pinnedProjectSettings(ctx, projFile) {
  const out = { sdk: null, toolset: null };
  let text = '';
  try {
    text = ctx.fs.readFileSync(projFile, 'utf8');
  } catch {
    return out;
  }
  const sdk = /<WindowsTargetPlatformVersion>([^<]+)</.exec(text);
  const toolset = /<PlatformToolset>([^<]+)</.exec(text);
  if (sdk) out.sdk = sdk[1].trim();
  if (toolset) out.toolset = toolset[1].trim();
  return out;
}

function detectToolchain(ctx) {
  const out = {
    vswhere: existsFile(ctx.fs, VSWHERE),
    visualStudio: null,
    msbuild: null,
    git: false,
    wdk: false,
    wdkDriver: null,
    admin: false,
    toolsets: [],
    toolset: null,
    shimDir: path.join(ctx.rootDir, 'vendor', 'shims'),
    afxresShim: false,
  };
  if (out.vswhere) {
    const res = ctx.run(VSWHERE, ['-nologo', '-latest', '-requires', 'Microsoft.Component.MSBuild', '-property', 'installationPath']);
    const install = res && res.status === 0 ? String(res.stdout || '').trim().split(/\r?\n/)[0] : '';
    if (install) {
      out.visualStudio = install;
      const found = ctx.run(VSWHERE, ['-nologo', '-latest', '-requires', 'Microsoft.Component.MSBuild', '-find', 'MSBuild\\**\\Bin\\MSBuild.exe']);
      const line = found && found.status === 0 ? String(found.stdout || '').trim().split(/\r?\n/)[0] : '';
      out.msbuild = line || path.join(install, 'MSBuild', 'Current', 'Bin', 'MSBuild.exe');
      out.toolsets = installedToolsets(ctx, install);
      out.toolset = out.toolsets[0] || null;
    }
  }
  if (!out.msbuild) {
    const where = ctx.run('where', ['MSBuild.exe']);
    if (where && where.status === 0) out.msbuild = String(where.stdout || '').trim().split(/\r?\n/)[0] || null;
  }
  if (!out.msbuild) {
    // Fallback scan for VS installations (e.g. VS 18 / 2022 / 2019) when vswhere returns empty.
    const vsRoots = [
      'C:\\Program Files\\Microsoft Visual Studio',
      'C:\\Program Files (x86)\\Microsoft Visual Studio',
    ];
    for (const vsRoot of vsRoots) {
      for (const ver of listDir(ctx.fs, vsRoot)) {
        if (!ver.isDirectory() || /^(Installer|Shared)$/i.test(ver.name)) continue;
        for (const ed of listDir(ctx.fs, path.join(vsRoot, ver.name))) {
          if (!ed.isDirectory()) continue;
          const install = path.join(vsRoot, ver.name, ed.name);
          const msb = path.join(install, 'MSBuild', 'Current', 'Bin', 'MSBuild.exe');
          if (existsFile(ctx.fs, msb)) {
            out.visualStudio = out.visualStudio || install;
            out.msbuild = msb;
            if (!out.toolsets.length) {
              out.toolsets = installedToolsets(ctx, install);
              out.toolset = out.toolsets[0] || null;
            }
            break;
          }
        }
        if (out.msbuild) break;
      }
      if (out.msbuild) break;
    }
  }
  out.afxresShim = existsFile(ctx.fs, path.join(out.shimDir, 'afxres.h'));
  out.wdkDriver = detectWdk(ctx);
  out.wdk = out.wdkDriver.present;
  const git = ctx.run('where', ['git.exe']);
  out.git = !!(git && git.status === 0);
  out.admin = /S-1-5-32-544/.test(String(ctx.env.__REVDBG_GROUPS || ''));
  return out;
}

function submoduleGaps(ctx, x64dbgSrc) {
  if (!x64dbgSrc) return [];
  const gaps = [];
  for (const rel of ['deps', 'src/dbg/btparser', 'src/third_party/TitanEngine', 'src/third_party/GleeBug']) {
    const dir = path.join(x64dbgSrc, rel);
    if (!existsDir(ctx.fs, dir)) gaps.push({ path: rel, state: 'missing' });
    else if (!listDir(ctx.fs, dir).length) gaps.push({ path: rel, state: 'empty (git submodule not initialised)' });
  }
  return gaps;
}

function x64dbgSourceDir(ctx) {
  for (const base of ctx.sourcesDirs) {
    for (const ent of listDir(ctx.fs, base)) {
      if (!ent.isDirectory() || !/^x64dbg/i.test(ent.name)) continue;
      const top = path.join(base, ent.name);
      if (existsFile(ctx.fs, path.join(top, 'CMakeLists.txt'))) return top;
      for (const inner of listDir(ctx.fs, top)) {
        if (inner.isDirectory() && existsFile(ctx.fs, path.join(top, inner.name, 'CMakeLists.txt'))) {
          return path.join(top, inner.name);
        }
      }
    }
  }
  return null;
}

/** One cmd.exe-ready MSBuild line. The toolset override keeps upstream project files untouched. */
function msbuildLine(tc, sln, targets, platform, extra) {
  const parts = [`"${tc.msbuild}"`, `"${sln}"`, `/t:"${targets}"`, '/p:Configuration=Release', `/p:Platform=${platform}`];
  if (tc.toolset) parts.push(`/p:PlatformToolset=${tc.toolset}`);
  for (const p of extra || []) parts.push(p);
  parts.push('/m', '/nologo', '/v:m');
  return parts.join(' ');
}

function buildPlan(ctx) {
  const sources = sourceStatus(ctx);
  const tc = detectToolchain(ctx);
  const x64dbgSrc = x64dbgSourceDir(ctx);
  const gaps = submoduleGaps(ctx, x64dbgSrc);
  const plans = [];
  const shimArgs = tc.afxresShim ? [`"/p:ExternalIncludePath=${tc.shimDir}"`] : [];

  plans.push({
    component: 'scyllahide',
    repo: sources.scyllahide.dir,
    ready: sources.scyllahide.ready,
    prerequisite: tc.msbuild
      ? `ok: ${tc.msbuild}${tc.toolset ? ' with toolset ' + tc.toolset : ''}${tc.afxresShim ? ', afxres.h shim from ' + tc.shimDir : ''}`
      : 'MISSING: Visual Studio C++ workload (MSBuild)',
    commands: tc.msbuild
      ? [
          `cd /d "${sources.scyllahide.dir || '<ScyllaHide repo>'}"`,
          msbuildLine(tc, path.join(sources.scyllahide.dir || '.', COMPONENTS.scyllahide.solution), 'ScyllaHideX64DBGPlugin;HookLibrary', 'Win32', shimArgs),
          msbuildLine(tc, path.join(sources.scyllahide.dir || '.', COMPONENTS.scyllahide.solution), 'ScyllaHideX64DBGPlugin;HookLibrary', 'x64', shimArgs),
          'rem outputs: build\\Release\\Win32\\ScyllaHideX64DBGPlugin.dp32 + build\\Release\\x64\\ScyllaHideX64DBGPlugin.dp64 (+ HookLibraryx86/x64.dll)',
          `rem the project files pin v142; /p:PlatformToolset=${tc.toolset || '<installed>'} overrides that so nothing upstream is patched`,
          'rem rc.exe needs afxres.h (MFC-only, not shipped with recent toolsets); vendor\\shims supplies it via /p:ExternalIncludePath',
        ]
      : [],
    outputs: {
      x32: ['ScyllaHideX64DBGPlugin.dp32', 'HookLibraryx86.dll', 'scylla_hide.ini'],
      x64: ['ScyllaHideX64DBGPlugin.dp64', 'HookLibraryx64.dll', 'scylla_hide.ini'],
    },
    installedToolsets: tc.toolsets,
  });

  const th = sources.titanhide;
  const drv = tc.wdkDriver || detectWdk(ctx);
  const drvProj = path.join(th.dir || '.', COMPONENTS.titanhide.driverProject);
  const pin = th.dir ? pinnedProjectSettings(ctx, drvProj) : { sdk: null, toolset: null };
  const driverReady = tc.wdk ? drv.kernelBuild : false;
  const driverNote = '; loading it (copy to system32\\drivers, sc create/start, testsigning) stays a manual VM step';
  const driverSdk = drv.sdkInclude[drv.sdkInclude.length - 1] || pin.sdk || '<installed sdk>';

  plans.push({
    component: 'titanhide',
    repo: th.dir,
    ready: th.ready,
    prerequisite: driverReady
      ? `ok: WDK kernel components found (${drv.kmLib.join(', ')}) under ${drv.kitsRoot}`
      : tc.wdk
        ? `Windows Kits is installed but the driver toolchain is incomplete: missing ${drv.missing.join(' + ')}. TitanHide.sys will not link; the x64dbg plugin (TitanHide.dp32/dp64) builds fine. Install the "Windows Driver Kit" feature of the matching SDK to get them.`
        : 'MISSING: Windows Driver Kit (needed to build TitanHide.sys; the x64dbg plugin alone still builds)',
    commands: tc.msbuild
      ? [
          `cd /d "${th.dir || '<TitanHide repo>'}"`,
          msbuildLine(tc, path.join(th.dir || '.', COMPONENTS.titanhide.solution), 'TitanHide_x64dbg', 'Win32'),
          msbuildLine(tc, path.join(th.dir || '.', COMPONENTS.titanhide.solution), 'TitanHide_x64dbg', 'x64'),
          'rem outputs: Release\\plugins\\TitanHide.dp32 and x64\\Release\\plugins\\TitanHide.dp64',
          `rem building only TitanHide_x64dbg skips the driver project (WindowsKernelModeDriver10.0 needs the WDK); toolset override: ${tc.toolset || 'none detected'}`,
          driverReady
            ? `"${tc.msbuild}" "${drvProj}" /p:Configuration=Release /p:Platform=x64 /p:WindowsTargetPlatformVersion=${driverSdk} /m /nologo /v:m`
            : `rem TitanHide.sys cannot link here: the project pins toolset ${pin.toolset || 'WindowsKernelModeDriver10.0'} (MSB8020 without the Windows Driver Kit) and SDK ${pin.sdk || '?'} (MSB8036; this box has ${drv.sdkInclude.join(', ') || 'no SDK'})${driverNote}`,
          driverReady ? 'rem loading TitanHide.sys (copy to system32\\drivers, sc create/start, testsigning) stays manual and VM-only; see dbg_titanhide_status' : '',
          'rem upstream project files are never patched; only /p: switches are used',
          'rem release.bat mirrors the outputs into bin\\x32 and bin\\x64',
        ].filter(Boolean)
      : [],
    outputs: { x32: ['TitanHide.dp32'], x64: ['TitanHide.dp64'], driver: ['TitanHide.sys'] },
    driverBuildable: driverReady,
    driverPin: pin,
    wdk: drv,
    note: 'TitanHide.sys is a kernel driver: build + install by hand, inside a VM, following the repo README. This MCP server will not toggle testsigning or PatchGuard for you.',
    installedToolsets: tc.toolsets,
  });

  plans.push({
    component: 'x64dbg',
    repo: x64dbgSrc,
    ready: !!x64dbgSrc && !gaps.length,
    prerequisite: !x64dbgSrc
      ? 'MISSING: x64dbg source tree'
      : gaps.length
        ? `MISSING: ${gaps.length} git submodule(s) are not initialised; grab a release zip instead of building from source`
        : tc.msbuild
          ? 'ok: CMake + MSBuild'
          : 'MISSING: CMake/MSBuild',
    blockers: gaps,
    commands: !x64dbgSrc
      ? []
      : [
          `cd /d "${x64dbgSrc}"`,
          'git submodule update --init --recursive',
          'cmake -B build -G "Visual Studio 17 2022"',
          'cmake --build build --config Release',
        ],
    note: 'An installed x64dbg release build is enough for the plugins; building x64dbg from source is only needed if you want to hack on the debugger itself.',
  });

  return { toolchain: tc, sources, x64dbgSource: x64dbgSrc, submoduleGaps: gaps, plans };
}

// ---------------------------------------------------------------- install

function installPlan(ctx, opts = {}) {
  const component = opts.component || 'all';
  const arch = opts.arch || 'both';
  const installs = detectX64dbg(ctx, opts);
  const install = opts.x64dbgDir ? pickInstall(ctx, installs, opts.x64dbgDir) : installs[0];
  if (!install) {
    return {
      ok: false,
      error:
        'No x64dbg install found. Point REV_X64DBG_DIR (or dbg_plugin_install.x64dbgDir) at the folder that contains x64dbg.exe / x96dbg.exe.',
      searched: candidatePaths(ctx, opts.roots),
    };
  }
  const sources = sourceStatus(ctx);
  const wanted = component === 'all' ? Object.keys(COMPONENTS) : [component];
  const arches = (arch === 'both' ? ['x32', 'x64'] : [arch]).filter((a) => a === 'x32' || a === 'x64');
  if (!arches.length) return { ok: false, error: `Unknown arch '${arch}'; use x32, x64 or both`, x64dbg: install.root };
  const copies = [];
  const blockers = [];

  for (const key of wanted) {
    const comp = COMPONENTS[key];
    const src = sources[key];
    if (!comp || !src) {
      blockers.push(`Unknown component '${key}'; expected one of ${Object.keys(COMPONENTS).join(', ')} or all`);
      continue;
    }
    if (!src.found) {
      blockers.push(`${comp.label}: source tree not found, cannot locate built artifacts`);
      continue;
    }
    for (const arch of arches) {
      const destDir = install.pluginDirs[arch];
      if (!destDir) {
        blockers.push(`${comp.label} ${arch}: no plugins directory known for ${install.root}`);
        continue;
      }
      for (const t of comp.targets[arch]) {
        const srcFile = locateArtifact(ctx, src.dir, comp, t.file);
        if (!srcFile) {
          const msg = `${comp.label} ${arch}: ${t.file} not built under ${src.dir}${t.required ? '' : ' (optional)'}`;
          if (t.required) blockers.push(msg);
          continue;
        }
        copies.push({
          component: key,
          arch,
          from: srcFile,
          to: path.join(destDir, t.file),
          required: t.required,
          exists: existsFile(ctx.fs, path.join(destDir, t.file)),
        });
      }
    }
  }

  const result = { ok: true, dryRun: !opts.apply, x64dbg: install.root, pluginDirs: install.pluginDirs, copies, blockers };
  if (!opts.apply) return result;

  let copied = 0;
  const done = [];
  for (const c of result.copies) {
    if (c.exists && !opts.overwrite) {
      done.push(Object.assign({}, c, { action: 'skipped (already installed, pass overwrite:true to replace)' }));
      continue;
    }
    ctx.fs.mkdirSync(path.dirname(c.to), { recursive: true });
    ctx.fs.copyFileSync(c.from, c.to);
    copied += 1;
    done.push(Object.assign({}, c, { action: c.exists ? 'overwritten' : 'copied' }));
  }
  result.applied = { copied, files: done };
  result.reloadHint = 'Restart x64dbg (or use the plugload command with the full .dp32/.dp64 path) to load the plugin.';
  return result;
}

// ---------------------------------------------------------------- titanhide driver

function titanhideStatus(ctx, serviceName) {
  const name = serviceName || 'TitanHide';
  const driversDir = path.join(ctx.env.SystemRoot || 'C:\\Windows', 'system32', 'drivers');
  const sysFile = path.join(driversDir, `${name}.sys`);
  const out = {
    service: name,
    driverFile: { path: sysFile, exists: existsFile(ctx.fs, sysFile) },
    serviceState: 'unknown',
    testsigning: 'unknown',
    steps: [
      `copy TitanHide.sys "${driversDir}"`,
      `sc create ${name} binPath= ${driversDir}\\${name}.sys type= kernel`,
      `sc start ${name}`,
      `sc query ${name}`,
    ],
    upstreamWarning:
      'TitanHide README: NEVER RUN THIS DRIVER ON A PRODUCTION SYSTEM, ALWAYS USE A VM. It also requires test signing (and upstream notes PatchGuard/DSE caveats) which this server will not configure for you.',
  };
  // Same source of truth the build plan uses, so status and plan never disagree.
  const drv = detectWdk(ctx);
  out.driverBuildable = drv.kernelBuild;
  out.driverToolchain = {
    kitsRoot: drv.kitsRoot,
    sdkInclude: drv.sdkInclude,
    kmLib: drv.kmLib,
    driverTargets: drv.driverTargets,
    missing: drv.missing,
  };
  const ps = ctx.run(
    'powershell.exe',
    ['-NoProfile', '-Command', `(Get-Service -Name '${name.replace(/'/g, '')}' -ErrorAction SilentlyContinue | ConvertTo-Json -Compress)`],
    { timeout: 15000 }
  );
  if (ps && ps.status === 0 && String(ps.stdout || '').trim()) {
    try {
      const svc = JSON.parse(String(ps.stdout).trim());
      out.serviceState = svc.Status || 'unknown';
      out.serviceStartType = svc.StartType || null;
    } catch {
      out.serviceState = String(ps.stdout).trim().slice(0, 120);
    }
  } else if (ps && ps.status !== 0) {
    out.serviceState = 'not found or not readable';
  }
  const bc = ctx.run('bcdedit.exe', ['-get'], { timeout: 15000 });
  if (bc && bc.status === 0) {
    const m = /Test Signing\s+(On|Off)/i.exec(String(bc.stdout || ''));
    if (m) out.testsigning = m[1].toLowerCase();
  } else {
    out.testsigning = 'unknown (bcdedit needs an elevated shell)';
  }
  return out;
}

// ---------------------------------------------------------------- x64dbg docs

function docsDir(ctx) {
  const src = x64dbgSourceDir(ctx);
  if (!src) return null;
  const dir = path.join(src, 'docs', 'commands');
  return existsDir(ctx.fs, dir) ? dir : null;
}

let docsCache = { dir: null, entries: null };

function loadDocs(ctx) {
  const dir = docsDir(ctx);
  if (!dir) return null;
  if (docsCache.dir === dir && docsCache.entries) return docsCache.entries;
  const entries = [];
  const files = walkFind(ctx.fs, dir, (name) => name.toLowerCase().endsWith('.md'), { maxDepth: 2, cap: 2000 });
  for (const file of files) {
    let text;
    try {
      text = ctx.fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    const header = lines.find((l) => l.startsWith('#'));
    if (!header) continue;
    const names = header.replace(/^#\s*/, '').split('/').map((s) => s.trim()).filter(Boolean);
    const body = lines.slice(lines.indexOf(header) + 1).find((l) => l.trim() && !l.startsWith('#'));
    entries.push({
      name: names[0],
      aliases: names.slice(1),
      description: body ? body.trim() : '',
      category: path.basename(path.dirname(file)),
      doc: file,
    });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  docsCache = { dir, entries };
  return entries;
}

// ---------------------------------------------------------------- launch / session

/**
 * The console build of x64dbg (headless.exe) turns the debugger into a pipe-driven
 * process: commands go in on stdin, logs (GUI_ADD_MSG_TO_LOG) come out on stdout.
 * It is built from src/headless by the same CMake project as x64dbg.exe, so it usually
 * sits next to the GUI binaries. Look there first, then do one shallow walk.
 */
function findHeadless(ctx, install) {
  const cands = [];
  const push = (p) => {
    if (!p) return;
    const abs = path.resolve(p);
    if (!cands.includes(abs)) cands.push(abs);
  };
  for (const key of ['x64', 'x32', 'launcher']) {
    if (install.exes[key]) push(path.join(path.dirname(install.exes[key]), HEADLESS_EXE));
  }
  push(path.join(install.root, HEADLESS_EXE));
  for (const c of cands) if (existsFile(ctx.fs, c)) return c;
  const found = walkFind(ctx.fs, install.root, (name) => name.toLowerCase() === HEADLESS_EXE, { maxDepth: 2, cap: 800 });
  return found[0] || null;
}

/** GUI executable for an arch, used only when headless.exe is not available. */
function guiExeFor(install, arch) {
  if (arch === 'x32') return install.exes.x32 || install.exes.launcher || install.exes.x64 || null;
  return install.exes.x64 || install.exes.launcher || install.exes.x32 || null;
}

/** Every .dp32/.dp64 plugin already sitting in the install's plugins directory. */
function installedPlugins(ctx, install, arch) {
  const out = [];
  const dir = install.pluginDirs && install.pluginDirs[arch];
  if (!dir) return out;
  for (const ent of listDir(ctx.fs, dir)) {
    if (!ent.isFile() || !/\.dp(32|64)$/i.test(ent.name)) continue;
    out.push({ arch, file: ent.name, path: path.join(dir, ent.name) });
  }
  return out;
}

/**
 * Resolve everything dbg_launch needs *without* spawning: which exe, which argv, which
 * plugins, where the log lives. Keeping it side-effect free makes it reusable by
 * dbg_plugin_preload and trivially testable.
 */
function launchPlan(ctx, opts = {}) {
  const arch = opts.arch === 'x32' ? 'x32' : 'x64';
  const installs = detectX64dbg(ctx, opts.roots ? { roots: opts.roots } : {});
  const install = opts.x64dbgDir ? pickInstall(ctx, installs, opts.x64dbgDir) : installs[0];
  if (!install) {
    return {
      ok: false,
      error: 'No x64dbg install found. Install an x64dbg release, or point REV_X64DBG_DIR at the folder holding x64dbg.exe / x96dbg.exe.',
      searched: candidatePaths(ctx, opts.roots),
    };
  }
  const headlessExe = findHeadless(ctx, install);
  // REV_HEADLESS=0 flips the default for the whole server; an explicit option always wins.
  const envGui = String((ctx.env || {}).REV_HEADLESS || '') === '0';
  const wantHeadless = opts.headless == null ? !envGui : opts.headless !== false;
  const useHeadless = wantHeadless && !!headlessExe;
  const mode = useHeadless ? 'headless' : 'gui';
  const exe = useHeadless ? headlessExe : guiExeFor(install, arch);
  if (!exe) {
    return { ok: false, error: `No ${arch} executable found under ${install.root}`, install: install.root, headlessAvailable: !!headlessExe };
  }
  // A REV-owned user dir keeps x64dbg settings/logs out of the real profile and makes
  // each session reproducible. headless.exe accepts -userdir before debugger start.
  const userDir = opts.userDir || path.join(ctx.rootDir, 'user-data', 'x64dbg', arch);
  const log = opts.log || path.join(userDir, 'rev-session.log');
  let plugins = [];
  if (Array.isArray(opts.plugins) && opts.plugins.length) {
    plugins = opts.plugins.map((p) => path.resolve(p));
  } else if (opts.preload !== false) {
    plugins = installedPlugins(ctx, install, arch).map((p) => p.path);
  }
  const args = ['-userdir', userDir];
  // headless.exe's CLI parser rejects duplicate -plugin flags; non-testing mode already
  // auto-loads every .dp32/.dp64 in plugins/, so pass at most one -plugin (prefer RevBridge).
  if (plugins.length) {
    const preferred = plugins.find((p) => /RevBridge\.dp(32|64)$/i.test(p)) || plugins[0];
    args.push('-plugin', preferred);
  }
  // -c RedirectLog mirrors the log window to a file; headless also prints to stdout.
  const initCmds = [];
  if (mode === 'headless' && opts.redirectLog !== false) initCmds.push(`RedirectLog "${log}"`);
  if (opts.command) initCmds.push(opts.command);
  if (initCmds.length) args.push('-c', initCmds.join('; '));
  if (opts.pid != null) args.push('-p', String(opts.pid));
  if (opts.script) args.push('-cf', opts.script);
  if (opts.testing) args.push('-testing');
  if (opts.target) {
    args.push(opts.target);
    for (const a of opts.targetArgs || []) args.push(String(a));
  }
  return {
    ok: true,
    mode,
    exe,
    cwd: path.dirname(exe),
    args,
    userDir,
    log: mode === 'headless' ? log : null,
    plugins,
    install: install.root,
    arch,
    headlessAvailable: !!headlessExe,
  };
}

// ---------------------------------------------------------------- registration

function registerDbgTools(server, deps = {}) {
  const z = deps.z || require('zod');
  const ctx = makeContext(deps);
  const registered = [];
  // One long-lived debugger session per MCP server process.
  const session = { current: null };
  const add = (name, description, shape, handler) => {
    server.tool(name, description, shape, guard(handler));
    registered.push(name);
  };

  add(
    'dbg_status',
    'Integration status of the debug half: x64dbg install + plugin folders, ScyllaHide/TitanHide sources and built artifacts, toolchain (MSBuild/WDK/git), running x64dbg processes',
    {},
    async () => {
      const installs = detectX64dbg(ctx);
      const proc = ctx.run('tasklist.exe', ['/fo', 'csv', '/nh'], { timeout: 15000 });
      const running = [];
      if (proc && proc.status === 0) {
        for (const line of String(proc.stdout || '').split(/\r?\n/)) {
          if (/x32dbg|x64dbg|x96dbg/i.test(line)) running.push(line.split('","')[0].replace(/^"*/, ''));
        }
      }
      return jsonText({
        searchPaths: candidatePaths(ctx),
        existingPaths: x64dbgCandidates(ctx),
        x64dbgInstalls: installs.map((i) => ({
          root: i.root,
          exes: i.exes,
          pluginDirs: i.pluginDirs,
          plugins: i.knownPlugins.map((row) => ({
            arch: row.arch,
            dir: row.dir,
            exists: row.exists,
            files: row.files.map((f) => ({ name: f.name, size: f.size, plugin: f.plugin || 'other' })),
          })),
        })),
        running,
        sources: sourceStatus(ctx),
        toolchain: detectToolchain(ctx),
        config: { file: ctx.configFile, overrides: ctx.config },
        hint: installs.length ? 'Use dbg_plugin_install (dry run by default) to stage plugins.' : 'Install an x64dbg release build first, then set REV_X64DBG_DIR.',
      });
    }
  );

  add(
    'dbg_x64dbg_find',
    'Search the usual locations (plus extra roots) for an x64dbg install and report x32dbg/x64dbg/x96dbg paths and their plugins directories',
    { roots: z.array(z.string()).optional().describe('Extra directories to search'), maxDepth: z.number().int().min(0).max(6).optional() },
    async ({ roots, maxDepth }) => {
      const installs = detectX64dbg(ctx, { roots, maxDepth });
      return jsonText({
        searched: candidatePaths(ctx, roots),
        existing: x64dbgCandidates(ctx, roots),
        found: installs.length,
        installs,
      });
    }
  );

  add(
    'dbg_plugins_installed',
    'List every file inside the x64dbg plugins directories (name, size, mtime, sha1) tagged with which known plugin it belongs to',
    { x64dbgDir: z.string().optional().describe('Specific x64dbg root; defaults to the detected install') },
    async ({ x64dbgDir }) => {
      const installs = detectX64dbg(ctx);
      const install = x64dbgDir ? pickInstall(ctx, installs, x64dbgDir) : installs[0];
      if (!install) throw new Error('No x64dbg install found; pass x64dbgDir or set REV_X64DBG_DIR');
      return jsonText({ root: install.root, pluginDirs: install.pluginDirs, plugins: listInstalled(ctx, install) });
    }
  );

  add(
    'dbg_build_plan',
    'Exact build commands + blockers for x64dbg, ScyllaHide and TitanHide, based on the vendored repos and the toolchain actually present on this machine',
    { component: z.enum(['all', 'x64dbg', 'scyllahide', 'titanhide']).optional() },
    async ({ component }) => {
      const plan = buildPlan(ctx);
      if (!component || component === 'all') return jsonText(plan);
      const one = plan.plans.find((p) => p.component === component);
      if (!one) throw new Error(`Unknown component '${component}'`);
      return jsonText(Object.assign({ toolchain: plan.toolchain }, one));
    }
  );

  add(
    'dbg_plugin_install',
    'Stage the built ScyllaHide / TitanHide x64dbg plugins into the x64dbg plugins directories. Dry run unless apply:true; copies only artifacts that already exist (use dbg_build_plan first)',
    {
      component: z.enum(['all', 'scyllahide', 'titanhide']).optional(),
      arch: z.enum(['both', 'x32', 'x64']).optional(),
      x64dbgDir: z.string().optional(),
      apply: z.boolean().optional().describe('Default false -> reports the plan without writing anything'),
      overwrite: z.boolean().optional().describe('Replace files that are already installed'),
    },
    async ({ component, arch, x64dbgDir, apply, overwrite }) =>
      jsonText(
        installPlan(ctx, {
          component: component || 'all',
          arch: arch || 'both',
          x64dbgDir,
          apply: !!apply,
          overwrite: !!overwrite,
        })
      )
  );

  add(
    'dbg_titanhide_status',
    'Read-only check for the TitanHide kernel driver: driver file in system32\\drivers, service state, test-signing flag, plus the documented manual install steps. Nothing here changes boot configuration',
    { serviceName: z.string().optional().describe('Service/driver name, default TitanHide') },
    async ({ serviceName }) => jsonText(titanhideStatus(ctx, serviceName))
  );

  add(
    'dbg_guide',
    'How-to for the integrated debug stack: run it in a VM, enable ScyllaHide/TitanHide inside x64dbg, where configs live, and the upstream driver caveats',
    { component: z.enum(['all', 'vm', 'scyllahide', 'titanhide', 'x64dbg']).optional() },
    async ({ component }) => {
      const wanted = !component || component === 'all' ? ['vm', 'x64dbg', 'scyllahide', 'titanhide'] : [component];
      const guide = {
        vm: [
          'Use a disposable VM or snapshot; debugged samples are hostile by design.',
          'Block the VM network (or run behind a catch-all sinkhole) so the target cannot phone home.',
          'Keep the host clean: share folders read-only, never run samples on the host.',
        ],
        x64dbg: [
          'Plugins load from <x64dbg>\\x32\\plugins (*.dp32) and <x64dbg>\\x64\\plugins (*.dp64).',
          'Load without restart: plugload ScyllaHide (x64dbg docs: commands/plugins/plugload.md).',
          'The plugin menu appears in x64dbg after a successful load; check View > Logs if a plugin is missing.',
        ],
        scyllahide: [
          'ScyllaHide ships as an x64dbg plugin plus HookLibraryx86/x64.dll; all three belong in the same plugins directory.',
          'Profile file is scylla_hide.ini next to the plugin; per-profile settings live in ConfigCollection in the repo.',
          'Build recipe that works on a current toolset: MSBuild ScyllaHide.sln /t:"ScyllaHideX64DBGPlugin;HookLibrary" /p:Configuration=Release /p:Platform=<Win32|x64> /p:PlatformToolset=<installed> "/p:ExternalIncludePath=<REV>\\vendor\\shims" (dbg_build_plan prints the exact lines).',
        ],
        titanhide: [
          'TitanHide is a kernel driver (SSDT hooks) with a thin x64dbg plugin in front of it. Upstream README: NEVER run this driver on a production system, ALWAYS use a VM.',
          'TitanHide: the x64dbg plugin target builds with MSBuild alone (/t:TitanHide_x64dbg, no WDK); only TitanHide.sys needs VS + the Windows Driver Kit, and loading it needs test signing.',
          'This MCP server reports the status and the documented commands only; it will not disable PatchGuard or driver signing enforcement for you.',
        ],
      };
      const out = {};
      for (const key of wanted) out[key] = guide[key] || [];
      return jsonText({ guide: out, sources: sourceStatus(ctx), x64dbg: detectX64dbg(ctx).map((i) => i.root) });
    }
  );

  add(
    'dbg_command_reference',
    'Search the vendored x64dbg command/script reference (docs/commands) by keyword or category - breakpoint, tracing, memory, plugin commands, etc.',
    {
      query: z.string().optional().describe('Substring matched against command names, aliases and descriptions'),
      category: z.string().optional().describe('e.g. breakpoint-control, tracing, memory-operations, plugins'),
      limit: z.number().int().min(1).max(200).optional(),
    },
    async ({ query, category, limit }) => {
      const entries = loadDocs(ctx);
      if (!entries) {
        throw new Error(
          `x64dbg command docs not found. Expected <sources>/x64dbg*/docs/commands; searched ${ctx.sourcesDirs.join(', ')}`
        );
      }
      const q = (query || '').toLowerCase();
      const cat = (category || '').toLowerCase();
      const hits = entries.filter((e) => {
        if (cat && !(e.category.toLowerCase().includes(cat) || e.name.toLowerCase().includes(cat))) return false;
        if (!q) return true;
        return (
          e.name.toLowerCase().includes(q) ||
          e.aliases.some((a) => a.toLowerCase().includes(q)) ||
          e.description.toLowerCase().includes(q)
        );
      });
      const max = limit || 40;
      return jsonText({
        docsDir: docsCache.dir,
        total: entries.length,
        matched: hits.length,
        commands: hits.slice(0, max).map((e) => ({
          name: e.name,
          aliases: e.aliases,
          category: e.category,
          description: e.description,
          doc: e.doc,
        })),
      });
    }
  );

  add(
    'dbg_launch',
    'Start x64dbg from REV without a GUI: picks headless.exe when present (commands over stdin, logs on stdout) and falls back to the GUI exe, preloading installed .dp32/.dp64 plugins, a REV-owned -userdir and a redirect log. All arguments are optional',
    {
      target: z.string().optional().describe('Executable to debug (passed positionally, runs InitDebug)'),
      targetArgs: z.array(z.string()).optional().describe('Command line arguments for the target'),
      pid: z.number().int().optional().describe('Attach to a running process id (-p)'),
      arch: z.enum(['x64', 'x32']).optional().describe('Which debugger build to start, default x64'),
      x64dbgDir: z.string().optional().describe('x64dbg root; defaults to the detected install'),
      headless: z.boolean().optional().describe('false forces the GUI exe even when headless.exe exists'),
      testing: z.boolean().optional().describe('One-shot -testing mode (runs script, then testfinalize exits)'),
      command: z.string().optional().describe('Initial debugger command passed with -c'),
      script: z.string().optional().describe('Script file run at startup (-cf)'),
      plugins: z.array(z.string()).optional().describe('Explicit -plugin paths; default = installed .dp32/.dp64'),
      log: z.string().optional().describe('Redirect log path (headless mode)'),
      waitMs: z.number().int().min(0).max(8000).optional().describe('Milliseconds to wait for early output'),
    },
    async ({ target, targetArgs, pid, arch, x64dbgDir, headless, testing, command, script, plugins, log, waitMs }) => {
      const plan = launchPlan(ctx, { target, targetArgs, pid, arch, x64dbgDir, headless, testing, command, script, plugins, log });
      if (!plan.ok) return jsonText(plan);
      if (session.current && !session.current.closed) {
        return jsonText({ ok: false, error: 'A debugger session is already running', session: describeSession(session.current), hint: 'Call dbg_stop first (or force:true).' });
      }
      try {
        ctx.fs.mkdirSync(plan.userDir, { recursive: true });
      } catch {
        /* the debugger creates it too; a failure here is not fatal */
      }
      const bridgePort = Number(ctx.env.REV_X64DBG_PORT || DEFAULT_X64DBG_PORT);
      let proc;
      try {
        proc = ctx.spawn(plan.exe, plan.args, {
          cwd: plan.cwd,
          windowsHide: plan.mode === 'headless',
          stdio: ['pipe', 'pipe', 'pipe'],
          env: Object.assign({}, process.env, ctx.env, { REV_X64DBG_PORT: String(bridgePort) }),
        });
      } catch (err) {
        return jsonText({ ok: false, error: 'spawn failed: ' + err.message, plan });
      }
      const output = [];
      const keep = (buf) => {
        for (const line of String(buf).split(/\r?\n/)) {
          if (!line) continue;
          output.push(line);
          while (output.length > SESSION_OUTPUT_CAP) output.shift();
        }
      };
      if (proc.stdout && proc.stdout.on) proc.stdout.on('data', keep);
      if (proc.stderr && proc.stderr.on) proc.stderr.on('data', keep);
      const entry = { proc, mode: plan.mode, exe: plan.exe, args: plan.args, port: bridgePort, output, log: plan.log, startedAt: Date.now(), closed: false, exitCode: null };
      if (proc.on) {
        proc.on('exit', (code) => {
          entry.closed = true;
          entry.exitCode = code == null ? null : code;
        });
        proc.on('error', (err) => keep('SPAWN ERROR: ' + err.message));
      }
      session.current = entry;
      const delay = waitMs == null ? (plan.mode === 'headless' ? 900 : 200) : waitMs;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      return jsonText({
        ok: true,
        mode: plan.mode,
        exe: plan.exe,
        pid: proc.pid || null,
        argv: plan.args,
        cwd: plan.cwd,
        userDir: plan.userDir,
        log: plan.log,
        plugins: plan.plugins,
        arch: plan.arch,
        headlessAvailable: plan.headlessAvailable,
        running: !entry.closed,
        output: output.slice(-20),
        hint:
          plan.mode === 'headless'
            ? 'Send x64dbg commands with dbg_command (state / bp / run / exit).'
            : 'GUI mode has no stdin channel; use dbg_command only after a headless launch, or pass script: to dbg_launch.',
      });
    }
  );

  async function tryBridge(method, params = {}) {
    const s = session.current;
    if (!s || s.closed) return null;
    try {
      return await x64dbgRpcCall(s.port || DEFAULT_X64DBG_PORT, method, params, 3000);
    } catch {
      return null;
    }
  }

  async function sendHeadless(lines, { waitMs, outputLines } = {}) {
    const s = session.current;
    if (!s) {
      return { ok: false, error: 'No debugger session. Call dbg_launch first.', hint: 'dbg_launch {} starts headless x64dbg when headless.exe is available.' };
    }
    if (s.closed) {
      return { ok: false, error: 'The debugger session has exited', exitCode: s.exitCode, output: s.output.slice(-50) };
    }
    if (s.mode !== 'headless') {
      if (!lines.length) {
        return { ok: false, error: 'No command given', examples: ['bp 0x401000', 'run'], session: describeSession(s) };
      }
      const results = [];
      for (const line of lines) {
        const res = await tryBridge('exec', { command: line });
        if (!res) {
          return { ok: false, mode: s.mode, error: 'dbg_command needs a headless session', hint: 'Relaunch with headless:true (needs headless.exe) or ensure RevBridge.dp64/.dp32 is loaded.' };
        }
        results.push(res);
      }
      return { ok: true, mode: s.mode, via: 'RevBridge', sent: lines, alive: !s.closed, results };
    }
    if (!lines.length) {
      return { ok: false, error: 'No command given', examples: ['state', 'bp 0x401000', 'run', 'exit'], session: describeSession(s) };
    }
    const sent = [];
    for (const line of lines) {
      const text = /[\r\n]$/.test(line) ? line : line + '\n';
      try {
        s.proc.stdin.write(text);
        sent.push(line.replace(/[\r\n]+$/, ''));
      } catch (err) {
        return { ok: false, error: 'stdin write failed: ' + err.message, sent };
      }
    }
    const delay = waitMs == null ? 250 : waitMs;
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const n = outputLines == null ? 40 : outputLines;
    return {
      ok: true,
      mode: s.mode,
      sent,
      alive: !s.closed,
      output: n === 0 ? s.output.slice(-SESSION_OUTPUT_CAP) : s.output.slice(-n),
      hint: 'Headless extras: state = dump disasm/cip/dump/stack, exit = clean shutdown, <id>>cmd = run in script id.',
    };
  }

  add(
    'dbg_command',
    'Send debugger commands to the running headless x64dbg session over stdin and return the newest log lines. Understands the console-only extras: state, exit, and <scriptid>>command. Requires a session started by dbg_launch in headless mode',
    {
      command: z.string().optional().describe('A single x64dbg command, e.g. "bp 401000" or "state"'),
      commands: z.array(z.string()).optional().describe('Several commands sent in order'),
      waitMs: z.number().int().min(0).max(8000).optional().describe('Milliseconds to wait before reading output'),
      outputLines: z.number().int().min(0).max(SESSION_OUTPUT_CAP).optional().describe('How many trailing output lines to return'),
    },
    async ({ command, commands, waitMs, outputLines }) => {
      const lines = [];
      if (command != null) lines.push(command);
      for (const c of commands || []) lines.push(c);
      return jsonText(await sendHeadless(lines, { waitMs, outputLines }));
    }
  );

  add(
    'dbg_bp_set',
    'Set a software (bp), hardware (bph), or memory (bpm) breakpoint in the running headless x64dbg session',
    {
      address: z.string().optional().describe('Target address or symbol, e.g. "0x401000", "main", "kernel32.VirtualAlloc"'),
      type: z.enum(['software', 'hardware', 'memory']).optional().describe('Breakpoint kind (default: software)'),
      mode: z.enum(['r', 'w', 'x', 'a']).optional().describe('Access mode for hardware (r/w/x) or memory (r/w/x/a) breakpoints'),
      size: z.enum(['1', '2', '4', '8']).optional().describe('Byte size for hardware breakpoints (default: 1)'),
      name: z.string().optional().describe('Optional breakpoint label (software bp only)'),
      waitMs: z.number().int().min(0).max(8000).optional(),
    },
    async ({ address, type, mode, size, name, waitMs }) => {
      if (!address) return jsonText({ ok: false, error: 'address is required, e.g. "0x401000" or "EntryPoint"' });
      const kind = type || 'software';
      let cmd;
      if (kind === 'hardware') {
        cmd = `bph ${address}${mode ? ', ' + mode : ''}${size ? ', ' + size : ''}`;
      } else if (kind === 'memory') {
        cmd = `bpm ${address}, 1${mode ? ', ' + mode : ''}`;
      } else {
        cmd = `bp ${address}${name ? ', "' + name.replace(/"/g, '') + '"' : ''}`;
      }
      return jsonText(await sendHeadless([cmd], { waitMs }));
    }
  );

  add(
    'dbg_bp_clear',
    'Clear a software (bc), hardware (bphc), or memory (bpmc) breakpoint in the running headless x64dbg session (omit address to clear all)',
    {
      address: z.string().optional().describe('Breakpoint address/name to clear, or "*" / omitted to clear all'),
      type: z.enum(['software', 'hardware', 'memory']).optional().describe('Breakpoint kind (default: software)'),
      waitMs: z.number().int().min(0).max(8000).optional(),
    },
    async ({ address, type, waitMs }) => {
      const target = address || '*';
      const prefix = type === 'hardware' ? 'bphc' : type === 'memory' ? 'bpmc' : 'bc';
      return jsonText(await sendHeadless([`${prefix} ${target}`], { waitMs }));
    }
  );

  add(
    'dbg_bp_list',
    'List all active software, hardware, and memory breakpoints in the running x64dbg session',
    { waitMs: z.number().int().min(0).max(8000).optional() },
    async ({ waitMs }) => {
      const rpc = await tryBridge('bp_list', {});
      if (rpc) return jsonText(Object.assign({ ok: true, via: 'RevBridge' }, rpc));
      return jsonText(await sendHeadless(['bplist'], { waitMs, outputLines: 80 }));
    }
  );

  add(
    'dbg_step',
    'Control execution in the running headless x64dbg session: run, pause, step_into (sti), step_over (sto), or step_out (rtr)',
    {
      action: z.enum(['run', 'pause', 'step_into', 'step_over', 'step_out']).optional().describe('Execution action (default: step_over)'),
      count: z.number().int().min(1).max(100).optional().describe('Repeat count for step_into/step_over (default: 1)'),
      waitMs: z.number().int().min(0).max(8000).optional(),
    },
    async ({ action, count, waitMs }) => {
      const act = action || 'step_over';
      const map = { run: 'run', pause: 'pause', step_into: 'sti', step_over: 'sto', step_out: 'rtr' };
      const cmd = map[act];
      const n = (act === 'step_into' || act === 'step_over') && count ? count : 1;
      const cmds = Array.from({ length: n }, () => cmd);
      cmds.push('state');
      return jsonText(await sendHeadless(cmds, { waitMs, outputLines: 60 }));
    }
  );

  add(
    'dbg_registers',
    'Dump CPU registers, flags, and current instruction state from the running x64dbg session',
    { waitMs: z.number().int().min(0).max(8000).optional() },
    async ({ waitMs }) => {
      const rpc = await tryBridge('regs', {});
      if (rpc) return jsonText({ ok: true, via: 'RevBridge', registers: rpc });
      return jsonText(await sendHeadless(['state'], { waitMs, outputLines: 60 }));
    }
  );

  add(
    'dbg_disasm',
    'Disassemble instructions at an address or expression (defaults to cip) in the running x64dbg session',
    {
      address: z.string().optional().describe('Address or expression (default: cip)'),
      count: z.number().int().min(1).max(200).optional().describe('Number of instructions to disassemble via RevBridge (default: 16)'),
      waitMs: z.number().int().min(0).max(8000).optional(),
      outputLines: z.number().int().min(1).max(SESSION_OUTPUT_CAP).optional(),
    },
    async ({ address, count, waitMs, outputLines }) => {
      const rpc = await tryBridge('disasm', { address: address || 'cip', count: count || 16 });
      if (rpc) return jsonText(Object.assign({ ok: true, via: 'RevBridge' }, rpc));
      return jsonText(await sendHeadless([`disasm ${address || 'cip'}`], { waitMs, outputLines: outputLines || 40 }));
    }
  );

  add(
    'dbg_read_mem',
    'Dump memory at an address or expression in the running x64dbg session',
    {
      address: z.string().optional().describe('Address or expression, e.g. "csp", "0x401000"'),
      size: z.number().int().min(1).max(65536).optional().describe('Byte count to read via RevBridge (default: 64)'),
      waitMs: z.number().int().min(0).max(8000).optional(),
      outputLines: z.number().int().min(1).max(SESSION_OUTPUT_CAP).optional(),
    },
    async ({ address, size, waitMs, outputLines }) => {
      if (!address) return jsonText({ ok: false, error: 'address is required, e.g. "0x401000" or "csp"' });
      const rpc = await tryBridge('read_mem', { address, size: size || 64 });
      if (rpc) return jsonText(Object.assign({ ok: true, via: 'RevBridge' }, rpc));
      return jsonText(await sendHeadless([`dump ${address}`], { waitMs, outputLines: outputLines || 40 }));
    }
  );

  add(
    'dbg_write_mem',
    'Write bytes (memset / hex) or assemble an instruction (asm) at an address in the running x64dbg session',
    {
      address: z.string().optional().describe('Target address, e.g. "0x401000"'),
      instruction: z.string().optional().describe('Assembly instruction to write via asm, e.g. "nop" or "xor eax, eax"'),
      hex: z.string().optional().describe('Hex bytes to write directly via RevBridge, e.g. "90 90 C3"'),
      byteValue: z.string().optional().describe('Byte value (hex, e.g. "90") for memset'),
      size: z.number().int().min(1).max(4096).optional().describe('Byte count for memset (default: 1)'),
      waitMs: z.number().int().min(0).max(8000).optional(),
    },
    async ({ address, instruction, hex, byteValue, size, waitMs }) => {
      if (!address) return jsonText({ ok: false, error: 'address is required' });
      if (hex) {
        const rpc = await tryBridge('write_mem', { address, hex });
        if (rpc) return jsonText(Object.assign({ via: 'RevBridge' }, rpc));
      }
      if (instruction) {
        return jsonText(await sendHeadless([`asm ${address}, "${instruction.replace(/"/g, '')}"`], { waitMs }));
      }
      if (byteValue != null) {
        return jsonText(await sendHeadless([`memset ${address}, ${byteValue}, ${size || 1}`], { waitMs }));
      }
      return jsonText({ ok: false, error: 'Provide instruction (asm), hex (RevBridge write_mem), or byteValue (memset)' });
    }
  );

  add(
    'dbg_stack',
    'Inspect the call stack (k) in the running headless x64dbg session',
    { waitMs: z.number().int().min(0).max(8000).optional() },
    async ({ waitMs }) => jsonText(await sendHeadless(['k'], { waitMs, outputLines: 60 }))
  );

  add(
    'dbg_modules',
    'List loaded modules in the running x64dbg session',
    { waitMs: z.number().int().min(0).max(8000).optional() },
    async ({ waitMs }) => {
      const rpc = await tryBridge('modules', {});
      if (rpc) return jsonText(Object.assign({ ok: true, via: 'RevBridge' }, rpc));
      return jsonText(await sendHeadless(['modlist'], { waitMs, outputLines: 100 }));
    }
  );

  add(
    'dbg_threads',
    'List threads in the running x64dbg session',
    { waitMs: z.number().int().min(0).max(8000).optional() },
    async ({ waitMs }) => {
      const rpc = await tryBridge('threads', {});
      if (rpc) return jsonText(Object.assign({ ok: true, via: 'RevBridge' }, rpc));
      return jsonText(await sendHeadless(['threadlist'], { waitMs, outputLines: 80 }));
    }
  );

  add(
    'dbg_eval',
    'Evaluate an x64dbg expression, register, or symbol (? <expr>) in the running x64dbg session',
    {
      expression: z.string().optional().describe('Expression to evaluate, e.g. "cip", "[csp]", "kernel32.CreateFileW"'),
      waitMs: z.number().int().min(0).max(8000).optional(),
    },
    async ({ expression, waitMs }) => {
      if (!expression) return jsonText({ ok: false, error: 'expression is required, e.g. "cip" or "[csp]"' });
      const rpc = await tryBridge('eval', { expression });
      if (rpc) return jsonText(Object.assign({ via: 'RevBridge' }, rpc));
      return jsonText(await sendHeadless([`? ${expression}`], { waitMs, outputLines: 20 }));
    }
  );

  add(
    'dbg_plugin_preload',
    'List the ScyllaHide/TitanHide plugins already installed in the x64dbg plugins folders and emit the exact -plugin argv dbg_launch uses to preload them (headless mode needs this because -testing skips the automatic plugin loader)',
    {
      arch: z.enum(['x64', 'x32', 'both']).optional().describe('Which plugins to collect, default both'),
      x64dbgDir: z.string().optional().describe('x64dbg root; defaults to the detected install'),
    },
    async ({ arch, x64dbgDir }) => {
      const installs = detectX64dbg(ctx);
      const install = x64dbgDir ? pickInstall(ctx, installs, x64dbgDir) : installs[0];
      if (!install) {
        return jsonText({ ok: false, error: 'No x64dbg install found; pass x64dbgDir or set REV_X64DBG_DIR', searched: candidatePaths(ctx) });
      }
      const arches = !arch || arch === 'both' ? ['x32', 'x64'] : [arch];
      const installed = [];
      for (const a of arches) installed.push(...installedPlugins(ctx, install, a));
      const args = [];
      for (const p of installed) args.push('-plugin', p.path);
      const missing = [];
      for (const a of arches) {
        if (!installed.some((p) => p.arch === a)) {
          missing.push(`No .dp${a === 'x64' ? '64' : '32'} plugin in ${install.pluginDirs[a]}; run dbg_plugin_install({ apply: true }) first`);
        }
      }
      return jsonText({
        ok: installed.length > 0,
        root: install.root,
        pluginDirs: install.pluginDirs,
        installed,
        args,
        missing,
        headless: findHeadless(ctx, install),
        hint: 'Pass plugins: [paths] to dbg_launch to override this list, or let dbg_launch use it by default.',
      });
    }
  );

  add(
    'dbg_stop',
    'Stop the debugger session started by dbg_launch: writes exit to stdin for headless x64dbg (or terminates the GUI process when force:true). Safe to call with no session running',
    {
      force: z.boolean().optional().describe('Terminate the process outright (required for GUI mode)'),
      waitMs: z.number().int().min(0).max(8000).optional().describe('Milliseconds to wait for a clean exit'),
    },
    async ({ force, waitMs }) => {
      const s = session.current;
      if (!s) return jsonText({ ok: true, stopped: false, note: 'No debugger session is running' });
      const info = describeSession(s);
      if (s.closed) {
        session.current = null;
        return jsonText({ ok: true, stopped: false, session: info, note: 'The session had already exited' });
      }
      let via = 'none';
      if (s.mode === 'gui' && !force) {
        return jsonText({
          ok: true,
          stopped: false,
          mode: s.mode,
          pid: s.proc.pid || null,
          note: 'GUI x64dbg has no stdin channel; pass force:true to terminate the process.',
        });
      }
      if (s.mode === 'headless' && s.proc.stdin && s.proc.stdin.write) {
        try {
          s.proc.stdin.write('exit\n');
          via = 'stdin-exit';
        } catch {
          /* fall through to kill below */
        }
      }
      if (force || via === 'none') {
        try {
          s.proc.kill();
          via = via === 'none' ? 'kill' : via + '+kill';
        } catch {
          /* already gone */
        }
      }
      const delay = waitMs == null ? 400 : waitMs;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      const stopped = s.closed;
      if (!stopped && force) {
        try {
          s.proc.kill();
        } catch {
          /* already gone */
        }
      }
      session.current = null;
      return jsonText({ ok: true, stopped: stopped || via !== 'none', via, session: info });
    }
  );

  const api = {
    registered,
    ctx,
    session: session,
    sessionInfo: () => (session.current && !session.current.closed ? describeSession(session.current) : null),
    headlessInfo: () => {
      const installs = detectX64dbg(ctx);
      const install = installs[0];
      return {
        x64dbg: install ? findHeadless(ctx, install) : null,
        x64dbgInstalled: !!install,
        cheatEngine: groupHeadless(),
      };
    },
    launchPlan: (opts) => launchPlan(ctx, opts),
    detectX64dbg: (o) => detectX64dbg(ctx, o),
    sourceStatus: () => sourceStatus(ctx),
    buildPlan: () => buildPlan(ctx),
    installPlan: (o) => installPlan(ctx, o),
  };
  return api;
}

/** Compact view of a live session, reused by dbg_launch/dbg_command/dbg_stop/rev_status. */
function describeSession(s) {
  return {
    mode: s.mode,
    exe: s.exe,
    pid: (s.proc && s.proc.pid) || null,
    running: !s.closed,
    exitCode: s.exitCode,
    log: s.log || null,
    startedAt: s.startedAt ? new Date(s.startedAt).toISOString() : null,
  };
}

/** Headless choice shared by the Cheat Engine tier (ce-install.headless reads this too). */
function groupHeadless() {
  const e = process.env;
  if (String(e.REV_CE_WINDOW || '') === '1' || String(e.REV_HEADLESS || '') === '0') return 'visible';
  return 'hidden';
}

module.exports = {
  registerDbgTools,
  COMPONENTS,
  CONFIG_FILE,
  makeContext,
  detectX64dbg,
  candidatePaths,
  x64dbgCandidates,
  sourceStatus,
  buildPlan,
  installPlan,
  titanhideStatus,
  loadDocs,
  detectToolchain,
  detectWdk,
  pinnedProjectSettings,
  listInstalled,
  pluginTag,
  walkFind,
  findHeadless,
  installedPlugins,
  launchPlan,
};
