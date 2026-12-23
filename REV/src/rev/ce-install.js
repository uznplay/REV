'use strict';
/**
 * Cheat Engine extension installer -- part of REV, no external script.
 *
 * Mirrors vendor\aitools into <CheatEngine>\Extensions\AITools and drops the autorun
 * loader into <CheatEngine>\autorun\, which is the only zero-interaction way to get the
 * MCP socket up: Cheat Engine loads autorun scripts at start (there is no CLI flag that
 * executes a Lua file, this was verified against the Cheat Engine sources).
 *
 * Writing into "C:\Program Files\..." needs administrator rights, so the installer tries
 * the copy first and, on EPERM/EACCES, re-runs *itself* elevated through one UAC prompt
 * (Start-Process -Verb RunAs). PowerShell is used only as the elevation vehicle inside
 * REV -- the user never runs a script by hand. A portable Cheat Engine install needs no
 * elevation at all.
 *
 * Everything is injectable (fs / env / run / rootDir) so the harness can point it at a
 * temp directory instead of a real Program Files.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const child = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
// Same override knob the harness/smoke test uses, so a test run never touches the real user-data.
const CONFIG_FILE = process.env.REV_CE_CONFIG || path.join(ROOT_DIR, 'user-data', 'rev-ce.json');
const VENDOR_DIR = path.join(ROOT_DIR, 'vendor', 'aitools');
const EXE_CANDIDATES = ['cheatengine-x86_64.exe', 'cheatengine-i386.exe'];
const LOADER_NAME = 'rev-aitools-mcp.lua';
const DEFAULT_PORT = 20000;
/** Never mirrored into Extensions\AITools: the loader lives in autorun, the ps1 is a shim. */
const EXCLUDE = new Set(['autorun', 'install.ps1']);
const UNINSTALL_ROOTS = [
  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
];
const ELEVATION_ERRORS = /EPERM|EACCES|EBUSY|permission|denied/i;

// ---------------------------------------------------------------- helpers

function stat(ctx, p) {
  try {
    return ctx.fs.statSync(p);
  } catch {
    return null;
  }
}

function existsFile(ctx, p) {
  const st = stat(ctx, p);
  return !!(p && st && st.isFile());
}

function existsDir(ctx, p) {
  const st = stat(ctx, p);
  return !!(p && st && st.isDirectory());
}

function listDir(ctx, p) {
  try {
    return ctx.fs.readdirSync(p, { withFileTypes: true });
  } catch {
    return [];
  }
}

function readJson(ctx, file) {
  try {
    const raw = ctx.fs.readFileSync(file, 'utf8');
    return JSON.parse(raw.charAt(0) === String.fromCharCode(65279) ? raw.slice(1) : raw);
  } catch {
    return {};
  }
}

function sha1(ctx, file) {
  try {
    const buf = ctx.fs.readFileSync(file);
    if (buf.length > 8 * 1024 * 1024) return 'size:' + buf.length;
    return crypto.createHash('sha1').update(buf).digest('hex');
  } catch {
    return null;
  }
}

function forwardSlashes(p) {
  return String(p || '').replace(/\\/g, '/');
}

function makeContext(deps = {}) {
  const rootDir = path.resolve(deps.rootDir || ROOT_DIR);
  return {
    fs: deps.fs || fs,
    env: deps.env || process.env,
    rootDir,
    vendorDir: path.resolve(deps.vendorDir || deps.vendorDirOverride || path.join(rootDir, 'vendor', 'aitools')),
    // A harness that redirects rootDir keeps its config under that root; otherwise the env knob wins.
    configFile: deps.configFile || (deps.rootDir ? path.join(rootDir, 'user-data', 'rev-ce.json') : CONFIG_FILE),
    entry: deps.entry || process.argv[1] || path.join(rootDir, 'src', 'rev', 'mcp-server.js'),
    execPath: deps.execPath || process.execPath,
    tmpDir: deps.tmpDir || require('os').tmpdir(),
    /** Harness / status paths that must not shell out to PowerShell. */
    skipProcess: !!deps.skipProcess,
    /** Restrict the folder scan to these roots (harness); empty array = no scanning. */
    scanRoots: deps.scanRoots,
    spawn: deps.spawn || ((file, args, opts) => child.spawn(file, args, opts)),
    run:
      deps.run ||
      ((cmd, args, opts) => {
        try {
          return child.spawnSync(cmd, args, Object.assign({ encoding: 'utf8', timeout: 120000, windowsHide: true }, opts));
        } catch {
          return null;
        }
      }),
  };
}

// ---------------------------------------------------------------- detection

/** First Cheat Engine exe inside a directory, or null. */
function exeIn(ctx, dir) {
  if (!dir) return null;
  for (const name of EXE_CANDIDATES) {
    if (existsFile(ctx, path.join(dir, name))) return name;
  }
  return null;
}

/** Ask the running processes where Cheat Engine lives (works when it is already open). */
function fromRunningProcess(ctx) {
  const ps =
    'Get-CimInstance Win32_Process -Filter "Name LIKE \'cheatengine%\'" | ' +
    'Select-Object -ExpandProperty ExecutablePath';
  const res = ctx.run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
  if (!res || res.status !== 0) return null;
  for (const line of String(res.stdout || '').split(/\r?\n/)) {
    const dir = path.dirname(line.trim());
    if (exeIn(ctx, dir)) return dir;
  }
  return null;
}

/** HKLM/HKCU uninstall entries with an InstallLocation that holds the exe. */
function fromRegistry(ctx) {
  const test = EXE_CANDIDATES.map((e) => `Test-Path (Join-Path $_ '${e}')`).join(' -or ');
  const ps =
    "$roots = @(" +
    UNINSTALL_ROOTS.map((r) => `'${r}'`).join(',') +
    "); foreach ($r in $roots) { if (-not (Test-Path $r)) { continue };" +
    " foreach ($k in Get-ChildItem $r -ErrorAction SilentlyContinue) {" +
    " $p = (Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue).InstallLocation;" +
    ` if ($p) { $_ = $p.TrimEnd('\\'); if (${test}) { Write-Output $_; exit 0 } } } }`;
  const res = ctx.run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
  if (!res || res.status !== 0) return null;
  const line = String(res.stdout || '').trim().split(/\r?\n/)[0];
  return line && exeIn(ctx, line) ? line : null;
}

/**
 * Locate the Cheat Engine directory. Priority: explicit option, env, config, running
 * process, "Cheat Engine*" folders under the usual roots, portable locations, registry.
 * Returns { dir, exe, how } or null.
 */
function findCheatEngine(ctx, opts = {}) {
  const cfg = opts.config || readJson(ctx, ctx.configFile);
  const checked = [];
  const tryDir = (dir, how) => {
    const clean = dir ? path.resolve(dir) : '';
    if (!clean || checked.includes(clean)) return null;
    checked.push(clean);
    const exe = exeIn(ctx, clean);
    return exe ? { dir: clean, exe, how } : null;
  };
  const byConfig = [
    tryDir(opts.ceDir || ctx.env.REV_CE_DIR, opts.ceDir ? 'option' : 'REV_CE_DIR'),
    tryDir(cfg.cheatEngineDir, 'user-data\\rev-ce.json'),
  ];
  for (const hit of byConfig) if (hit) return hit;
  const silent = opts.skipProcess || ctx.skipProcess;
  const running = silent ? null : fromRunningProcess(ctx);
  if (running) {
    const exe = exeIn(ctx, running);
    if (exe) return { dir: running, exe, how: 'running process' };
  }

  const roots = (opts.scanRoots || ctx.scanRoots || [
    ctx.env.ProgramFiles || 'C:\\Program Files',
    ctx.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    ctx.env.LOCALAPPDATA ? path.join(ctx.env.LOCALAPPDATA, 'Programs') : null,
  ]).filter(Boolean);
  let best = null;
  for (const root of roots) {
    for (const ent of listDir(ctx, root)) {
      if (!ent.isDirectory() || !/^Cheat Engine/i.test(ent.name)) continue;
      const hit = tryDir(path.join(root, ent.name), 'program files scan');
      if (hit && (!best || /x86_64/.test(hit.exe) || /i386/.test(best.exe))) best = hit;
    }
  }
  if (best) return best;
  if (silent) return null;

  const profile = ctx.env.USERPROFILE || '';
  for (const dir of [
    path.join(ctx.rootDir || '', '..', 'components', 'cheat-engine'),
    path.join(process.resourcesPath || '', '..', 'components', 'cheat-engine'),
    'C:\\Cheat Engine',
    'D:\\Cheat Engine',
    profile && path.join(profile, 'Desktop', 'Cheat Engine'),
    profile && path.join(profile, 'Downloads', 'Cheat Engine'),
    profile && path.join(profile, 'Downloads', 'Cheat Engine 7.5'),
  ]) {
    const hit = tryDir(dir, 'portable location');
    if (hit) return hit;
  }
  const reg = fromRegistry(ctx);
  if (reg) return { dir: reg, exe: exeIn(ctx, reg), how: 'registry uninstall entry' };
  return null;
}

// ---------------------------------------------------------------- payload

/** Files that make up the extension (vendor\aitools minus the autorun folder and the ps1). */
function extensionFiles(ctx) {
  const out = [];
  const walk = (dir, rel) => {
    for (const ent of listDir(ctx, dir)) {
      if (EXCLUDE.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const relative = rel ? path.join(rel, ent.name) : ent.name;
      if (ent.isDirectory()) walk(full, relative);
      else if (ent.isFile()) out.push({ from: full, rel: relative });
    }
  };
  if (existsDir(ctx, ctx.vendorDir)) walk(ctx.vendorDir, '');
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function copyState(ctx, from, to) {
  if (!existsFile(ctx, from)) return { state: 'source-missing' };
  if (!existsFile(ctx, to)) return { state: 'missing' };
  const src = stat(ctx, from);
  const dst = stat(ctx, to);
  if (src.size !== dst.size) return { state: 'differs' };
  const a = sha1(ctx, from);
  const b = sha1(ctx, to);
  return { state: a && b && a !== b ? 'differs' : 'current', size: src.size };
}

/** What would change; writes nothing. */
function plan(ctx, opts = {}) {
  const forced = opts.ceDir ? path.resolve(opts.ceDir) : null;
  const found = forced ? { dir: forced, exe: exeIn(ctx, forced), how: 'option' } : findCheatEngine(ctx, opts);
  if (!found || !found.dir) {
    return {
      ok: false,
      dryRun: true,
      ceDir: null,
      blockers: [
        'Cheat Engine was not found. Install it from https://www.cheatengine.org/downloads.php, ' +
          'or pass ceDir / set REV_CE_DIR to the folder that contains cheatengine-x86_64.exe.',
      ],
    };
  }
  if (!found.exe) {
    return {
      ok: false,
      dryRun: true,
      ceDir: found.dir,
      blockers: [`${found.dir} has no ${EXE_CANDIDATES.join(' or ')} -- that is not a Cheat Engine folder`],
    };
  }
  const extDst = path.join(found.dir, 'Extensions', 'AITools');
  const autoDst = path.join(found.dir, 'autorun');
  const loader = { from: path.join(ctx.vendorDir, 'autorun', LOADER_NAME), to: path.join(autoDst, LOADER_NAME) };
  const copies = extensionFiles(ctx).map((f) => {
    const to = path.join(extDst, f.rel);
    return Object.assign({ from: f.from, to, rel: f.rel }, copyState(ctx, f.from, to));
  });
  loader.state = copyState(ctx, loader.from, loader.to).state;
  const wanted = new Set(copies.map((c) => path.normalize(c.to).toLowerCase()));
  const extraneous = [];
  const sweep = (dir, rel) => {
    for (const ent of listDir(ctx, dir)) {
      const full = path.join(dir, ent.name);
      const relative = rel ? path.join(rel, ent.name) : ent.name;
      if (ent.isDirectory()) sweep(full, relative);
      else if (!wanted.has(path.normalize(full).toLowerCase())) extraneous.push(full);
    }
  };
  sweep(extDst, '');
  const pending = copies.filter((c) => c.state !== 'current').concat(loader.state !== 'current' ? [loader] : []);
  const blockers = [];
  if (!copies.length) blockers.push('vendor\\aitools is empty or missing -- nothing to install');
  if (loader.state === 'source-missing') blockers.push(`vendor\\aitools\\autorun\\${LOADER_NAME} is missing -- restore it inside REV`);
  return {
    ok: copies.length > 0 && loader.state !== 'source-missing',
    dryRun: true,
    ceDir: found.dir,
    exe: found.exe,
    how: found.how,
    extensionDir: extDst,
    autorunDir: autoDst,
    loader,
    files: copies,
    extraneous,
    pending: pending.length,
    upToDate: pending.length === 0,
    blockers,
    port: Number(opts.port || readJson(ctx, ctx.configFile).port || DEFAULT_PORT),
  };
}

// ---------------------------------------------------------------- writing

function writeConfig(ctx, patch) {
  const file = ctx.configFile;
  const merged = Object.assign({}, readJson(ctx, file), patch);
  try {
    ctx.fs.mkdirSync(path.dirname(file), { recursive: true });
    ctx.fs.writeFileSync(file, JSON.stringify(merged, null, 2) + '\n', 'utf8');
    return { file, wrote: true, config: merged };
  } catch (err) {
    return { file, wrote: false, error: err.message, config: merged };
  }
}

/** Do the copies. Returns { written, skipped, removed, error, needsElevation }. */
function writeCopies(ctx, p, opts = {}) {
  const written = [];
  const skipped = [];
  const removed = [];
  const missingSource = [];
  const mirror = opts.mirror !== false;

  const put = (from, to, label) => {
    const rel = label || path.relative(p.extensionDir, to) || path.basename(to);
    const st = copyState(ctx, from, to);
    if (st.state === 'source-missing') {
      missingSource.push(rel);
      return;
    }
    if (st.state === 'current' && !opts.overwrite) {
      skipped.push(rel);
      return;
    }
    ctx.fs.mkdirSync(path.dirname(to), { recursive: true });
    ctx.fs.copyFileSync(from, to);
    written.push(rel);
  };

  try {
    ctx.fs.mkdirSync(p.extensionDir, { recursive: true });
    ctx.fs.mkdirSync(p.autorunDir, { recursive: true });
    for (const c of p.files) put(c.from, c.to);
    put(p.loader.from, p.loader.to, 'autorun\\' + LOADER_NAME);
    if (mirror) {
      for (const extra of p.extraneous) {
        try {
          ctx.fs.unlinkSync(extra);
          removed.push(path.basename(extra));
        } catch {
          /* a stale file never breaks the stack */
        }
      }
    }
    return { written, skipped, removed, missingSource };
  } catch (err) {
    const needs = ELEVATION_ERRORS.test(err.code || '') || ELEVATION_ERRORS.test(err.message || '');
    return { written, skipped, removed, missingSource, error: err.message, needsElevation: needs };
  }
}

/**
 * Ask Windows for one elevated run of this same installer. The child writes its JSON
 * result to a temp file so the caller gets a structured answer back.
 */
function elevate(ctx, opts, p) {
  const dir = ctx.fs.mkdtempSync(path.join(ctx.tmpDir, 'rev-ce-install-'));
  const b64 = Buffer.from(
    JSON.stringify({
      ceDir: p.ceDir,
      port: p.port,
      apply: true,
      launch: !!opts.launch,
      uninstall: !!opts.uninstall,
      overwrite: !!opts.overwrite,
      mirror: opts.mirror !== false,
      elevated: true,
    })
  ).toString('base64');
  const outFile = path.join(dir, 'result.json');
  const codeFile = path.join(dir, 'exit.txt');
  const batch = path.join(dir, 'install.cmd');
  const lines = [
    '@echo off',
    `"${ctx.execPath}" "${ctx.entry}" --install-ce --json "${b64}" --out "${outFile}"`,
    `echo %ERRORLEVEL% > "${codeFile}"`,
    '',
  ];
  ctx.fs.writeFileSync(batch, lines.join('\r\n'), 'ascii');
  const ps = `$ErrorActionPreference='Stop'; $p = Start-Process -FilePath '${batch}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode`;
  const res = ctx.run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { timeout: 15 * 60000 });
  let payload = null;
  try {
    payload = JSON.parse(ctx.fs.readFileSync(outFile, 'utf8'));
  } catch {
    /* the UAC prompt was cancelled or the child crashed */
  }
  const exitCode = payload ? 0 : res && res.status != null ? res.status : null;
  return {
    attempted: true,
    batch,
    exitCode,
    status: payload ? (payload.ok ? 'ok' : 'failed') : 'no-result',
    result: payload,
    stderr: res && res.status !== 0 ? String(res.stderr || '').trim().slice(0, 400) : '',
  };
}

/**
 * Cheat Engine has no command-line headless mode (the only switches it parses are
 * FONTSIZE= / NOAUTORUN / .CETRAINER / DPIAWARE), so "headless" here means: start it
 * with its window hidden and drive everything through the AITools MCP socket. The
 * bridge does not need the GUI at all.
 *
 * REV_CE_WINDOW=1 (or REV_HEADLESS=0) opts back into a visible Cheat Engine window.
 */
function headless(env) {
  const e = env || process.env;
  if (String(e.REV_CE_WINDOW || '') === '1') return false;
  if (String(e.REV_HEADLESS || '') === '0') return false;
  return true;
}

function launchCheatEngine(ctx, p) {
  const exe = path.join(p.ceDir, p.exe || 'cheatengine-x86_64.exe');
  if (!existsFile(ctx, exe)) return { launched: false, error: exe + ' not found' };
  const hidden = headless(ctx.env);
  try {
    const spawn = ctx.spawn || ((file, args, opts) => child.spawn(file, args, opts));
    const proc = spawn(exe, [], { detached: true, stdio: 'ignore', cwd: p.ceDir, windowsHide: hidden });
    proc.unref();
    return { launched: true, pid: proc.pid || 0, hidden };
  } catch (err) {
    return { launched: false, error: err.message };
  }
}

/**
 * Install / update the AITools MCP extension.
 * opts: { ceDir, port, apply, launch, overwrite, mirror, uninstall, elevated, allowElevation }
 */
function install(ctx, opts = {}) {
  const p = plan(ctx, opts);
  if (!p.ok) return p;
  const out = Object.assign({}, p, { dryRun: !opts.apply, applied: null, elevation: null });
  delete out.pending;

  if (!opts.apply) {
    out.next = [
      out.upToDate
        ? 'extension is already current; call ce_install_extension with apply:true anyway to re-stage it'
        : `node scripts\\rev-install-ce.js --apply${opts.launch ? ' --launch' : ''}`,
      'then: ce_connect / ce_refresh_tools (or restart Cheat Engine if it was already open)',
    ];
    return out;
  }

  const written = writeCopies(ctx, p, opts);
  out.applied = written;
  out.wroteConfig = false;
  if (written.error) {
    if (written.needsElevation && opts.elevated !== true && opts.allowElevation !== false) {
      out.elevation = elevate(ctx, opts, p);
      if (out.elevation.result) {
        out.applied = out.elevation.result.applied || out.applied;
        out.wroteConfig = !!out.elevation.result.wroteConfig;
        out.ok = !!out.elevation.result.ok;
      } else {
        out.ok = false;
        out.blockers = [
          'the copy needs administrator rights and the elevated run returned nothing (UAC cancelled?)',
          `manual fallback: run "node scripts\\rev-install-ce.js --apply" from an elevated prompt`,
        ];
      }
    } else if (written.needsElevation) {
      out.ok = false;
      out.blockers = [
        `${p.ceDir} is protected: rerun with allowElevation/apply from an elevated process, or install a portable Cheat Engine outside Program Files`,
        `error: ${written.error}`,
      ];
    } else {
      out.ok = false;
      out.blockers = [written.error];
    }
  } else if (written.missingSource.length) {
    out.ok = false;
    out.blockers = [
      `vendor\\aitools is incomplete -- ${written.missingSource.length} file(s) have no source: ${written.missingSource.slice(0, 5).join(', ')}`,
      'restore the missing lua files inside REV (vendor\\aitools) and rerun',
    ];
  } else {
    out.ok = true;
    const cfg = writeConfig(ctx, {
      port: p.port,
      cheatEngineDir: p.ceDir,
      extensionInstalled: written.missingSource.length === 0,
      extensionInstalledAt: new Date().toISOString(),
    });
    out.wroteConfig = cfg.wrote;
    out.configFile = cfg.file;
    if (opts.launch) out.launch = launchCheatEngine(ctx, p);
    out.next = [
      out.launch && out.launch.launched
        ? 'wait ~3s for the autorun timer, then ce_connect'
        : 'restart Cheat Engine if it is open, then ce_connect',
      'verify with: node scripts\\rev-mcp-smoke.js',
    ];
  }
  return out;
}

function uninstall(ctx, opts = {}) {
  const p = plan(ctx, opts);
  if (!p.ok) return p;
  const removed = [];
  const errors = [];
  try {
    if (existsFile(ctx, p.loader.to)) {
      ctx.fs.unlinkSync(p.loader.to);
      removed.push(p.loader.to);
    }
    if (existsDir(ctx, p.extensionDir)) {
      ctx.fs.rmSync(p.extensionDir, { recursive: true, force: true });
      removed.push(p.extensionDir);
    }
  } catch (err) {
    errors.push(err.message);
  }
  const cfg = writeConfig(ctx, { extensionInstalled: false });
  const res = Object.assign({}, p, { dryRun: !!opts.dryRun, removed, errors, wroteConfig: cfg.wrote, ok: errors.length === 0 });
  delete res.files;
  delete res.pending;
  if (errors.length) {
    res.blockers = errors.concat([
      opts.elevated ? 'elevated removal still failed' : 'rerun elevated: node scripts\\rev-install-ce.js --uninstall (one UAC prompt)',
    ]);
    if (!opts.elevated && opts.allowElevation !== false && ELEVATION_ERRORS.test(errors.join(' '))) {
      res.elevation = elevate(ctx, Object.assign({}, opts, { uninstall: true }), p);
      if (res.elevation.result) {
        res.ok = !!res.elevation.result.ok;
        res.removed = res.elevation.result.removed || res.removed;
        res.errors = res.elevation.result.errors || [];
        res.blockers = res.ok ? [] : res.elevation.result.blockers || res.blockers;
      }
    }
  }
  return res;
}

// ---------------------------------------------------------------- hot load

/**
 * Lua that starts the MCP server inside an already-running Cheat Engine straight from the
 * vendored files -- no write to Program Files, no UAC. Used when the extension folder is
 * not (yet) installed but Cheat Engine is reachable.
 */
function hotLoadScript(ctx, port) {
  const base = forwardSlashes(ctx.vendorDir) + '/';
  const files = ['aibase.lua', 'skills.lua', 'tools/aitools.lua', 'mcpserver.lua'];
  const p = Number(port) || DEFAULT_PORT;
  return [
    '-- REV hot-load: run the vendored AITools MCP server without touching the CE folder',
    `local base = [[${base}]]`,
    'local order = {' + files.map((f) => `'${f}'`).join(', ') + '}',
    'for _, f in ipairs(order) do',
    '  local fh = io.open(base .. f, \'r\')',
    '  if fh then fh:close(); local ok, err = pcall(dofile, base .. f)',
    '    if not ok then print(\'[REV] \' .. f .. \' failed: \' .. tostring(err)) end',
    '  else print(\'[REV] missing \' .. base .. f) end',
    'end',
    'if MCPServer == nil then return \'[REV] MCPServer not defined (vendor files missing?)\' end',
    `if MCPServer.running then return '[REV] MCP server already running on port ' .. tostring(MCPServer.port) end`,
    `local started = MCPServer.start(${p}, true)`,
    `return started and '[REV] Cheat Engine MCP server listening on 127.0.0.1:${p}' or '[REV] could not bind the socket'`,
  ].join('\n');
}

// ---------------------------------------------------------------- status

function status(ctx) {
  const cfg = readJson(ctx, ctx.configFile);
  const found = findCheatEngine(ctx, { config: cfg });
  const out = {
    cheatEngineDir: found ? found.dir : null,
    detectedBy: found ? found.how : null,
    exe: found ? found.exe : null,
    port: Number(process.env.REV_CE_PORT || cfg.port || DEFAULT_PORT),
    vendorDir: ctx.vendorDir,
    vendorFiles: extensionFiles(ctx).length,
    extensionInstalled: !!cfg.extensionInstalled,
    socketListening: false,
  };
  if (found) {
    const p = plan(ctx, { ceDir: found.dir, port: out.port, config: cfg });
    out.extensionDir = p.extensionDir;
    out.loaderInstalled = p.loader.state === 'current';
    out.staleFiles = p.files.filter((f) => f.state !== 'current').map((f) => f.rel);
    if (p.loader.state !== 'current') out.staleFiles.push('autorun\\' + LOADER_NAME);
    out.upToDate = p.upToDate;
  }
  out.next = out.cheatEngineDir
    ? !out.vendorFiles
      ? 'vendor\\aitools is missing -- restore it inside REV'
      : out.upToDate
        ? 'extension is current; start Cheat Engine and call ce_connect'
        : 'ce_install_extension({ apply:true }) to stage the extension (one UAC prompt)'
    : 'install Cheat Engine, then ce_install_extension({ apply:true })';
  return out;
}

// ---------------------------------------------------------------- cli

function parseArgs(argv) {
  const opts = { apply: false, launch: false, uninstall: false, elevated: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--install-ce') opts.installCe = true;
    else if (a === '--elevated') opts.elevated = true;
    else if (a === '--apply') opts.apply = true;
    else if (a === '--launch') opts.launch = true;
    else if (a === '--uninstall') opts.uninstall = true;
    else if (a === '--overwrite') opts.overwrite = true;
    else if (a === '--no-mirror') opts.mirror = false;
    else if (a === '--json') opts.json = Buffer.from(argv[++i] || '{}', 'base64').toString('utf8');
    else if (a === '--out') opts.out = argv[++i];
    else if (/^--ce-dir=/i.test(a)) opts.ceDir = a.slice('--ce-dir='.length).replace(/^"|"$/g, '');
    else if (/^--port=/i.test(a)) opts.port = Number(a.slice('--port='.length));
  }
  if (opts.json) {
    try {
      Object.assign(opts, JSON.parse(opts.json));
    } catch {
      /* keep the flag form */
    }
  }
  if (opts.apply === undefined) opts.apply = false;
  return opts;
}

function summarize(opts, res) {
  const lines = [];
  lines.push(`ce_dir     : ${res.ceDir || 'NOT FOUND'}`);
  if (res.exe) lines.push(`exe        : ${res.exe} (${res.how})`);
  lines.push(`port       : ${res.port || DEFAULT_PORT}`);
  lines.push(`extension  : ${res.extensionDir || '-'}`);
  if (res.files) {
    const stale = res.files.filter((f) => f.state !== 'current').length + (res.loader && res.loader.state !== 'current' ? 1 : 0);
    lines.push(`files      : ${res.files.length} tracked, ${stale} to update`);
  }
  if (res.applied) lines.push(`written    : ${res.applied.written.length}, skipped ${res.applied.skipped.length}, removed ${res.applied.removed.length}`);
  if (res.elevation) lines.push(`elevated   : ${res.elevation.status} (exit ${res.elevation.exitCode})`);
  if (res.launch && res.launch.launched) lines.push(`launched   : pid ${res.launch.pid}`);
  lines.push(`mode       : ${res.dryRun ? 'dry run (add apply:true / --apply)' : 'applied'}${opts.elevated ? ' [elevated child]' : ''}`);
  if (res.blockers && res.blockers.length) lines.push('blockers   :\n  - ' + res.blockers.join('\n  - '));
  if (res.next && res.next.length && res.dryRun) lines.push('next       :\n  - ' + res.next.join('\n  - '));
  return lines.join('\n');
}

/** Entry point for `node dist/mcp/rev-mcp.cjs --install-ce ...` and scripts/rev-install-ce.js */
async function cliMain(argv, deps = {}) {
  const opts = parseArgs(argv || []);
  const ctx = deps.ctx || makeContext();
  const res = opts.uninstall ? uninstall(ctx, opts) : install(ctx, opts);
  const text = opts.out || opts.elevated ? JSON.stringify(res, null, 2) : summarize(opts, res);
  if (opts.out) {
    try {
      fs.writeFileSync(opts.out, JSON.stringify(res, null, 2), 'utf8');
    } catch {
      /* the parent falls back to the exit code */
    }
    try {
      fs.appendFileSync(opts.out + '.log', text + '\n', 'utf8');
    } catch {
      /* logging is a nicety */
    }
  } else {
    console.log(text);
  }
  return res.ok ? 0 : 2;
}

module.exports = {
  makeContext,
  findCheatEngine,
  extensionFiles,
  plan,
  install,
  uninstall,
  status,
  hotLoadScript,
  readConfig: readJson,
  writeConfig,
  headless,
  launchCheatEngine,
  cliMain,
  parseArgs,
  summarize,
  CONFIG_FILE,
  VENDOR_DIR,
  LOADER_NAME,
  DEFAULT_PORT,
};
