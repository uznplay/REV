'use strict';
/**
 * UnpackThemida (unlicense) integration for rev-mcp.
 *
 * Wraps `need adding/UnpackThemida-main/UnpackThemida-main` (`python -m unlicense`)
 * for dynamic unpacking of Themida / WinLicense 2.x and 3.x executables.
 */

const fs = require('fs');
const path = require('path');
const child = require('child_process');
const { jsonText, guard } = require('./mcp-text');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const NEED_ADDING = path.resolve(ROOT_DIR, '..', 'need adding');
const REQUIRED_MODULES = ['frida', 'unicorn', 'lief', 'fire', 'capstone', 'xxhash', 'pyscylla'];

function findUnlicenseDir() {
  const candidates = [
    process.env.REV_UNLICENSE_DIR,
    path.join(NEED_ADDING, 'UnpackThemida-main', 'UnpackThemida-main'),
    path.join(NEED_ADDING, 'UnpackThemida-main'),
    path.join(ROOT_DIR, 'vendor', 'UnpackThemida-main'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'unlicense', 'application.py'))) {
      return dir;
    }
  }
  return null;
}

function findPython() {
  const candidates = [
    process.env.REV_PYTHON,
    'C:\\Users\\uznpl\\AppData\\Local\\Programs\\Python\\Python310\\python.exe',
    'python',
    'python3',
  ].filter(Boolean);

  for (const cmd of candidates) {
    try {
      const res = child.spawnSync(cmd, ['--version'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      });
      if (res && res.status === 0) {
        return {
          command: cmd,
          version: (res.stdout || res.stderr || '').trim(),
        };
      }
    } catch {
      /* try next */
    }
  }
  return null;
}

function probePythonDeps(pythonCmd) {
  if (!pythonCmd) return { installed: [], missing: [...REQUIRED_MODULES] };
  const pyCode = [
    'import importlib.util, json',
    `mods = ${JSON.stringify(REQUIRED_MODULES)}`,
    'inst = [m for m in mods if importlib.util.find_spec(m) is not None]',
    'miss = [m for m in mods if m not in inst]',
    'print(json.dumps({"installed": inst, "missing": miss}))',
  ].join('; ');
  try {
    const res = child.spawnSync(pythonCmd, ['-c', pyCode], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    if (res && res.status === 0 && res.stdout) {
      return JSON.parse(res.stdout.trim());
    }
  } catch {
    /* ignore */
  }
  return { installed: [], missing: [...REQUIRED_MODULES] };
}

function getUnpackStatus() {
  const unlicenseDir = findUnlicenseDir();
  const python = findPython();
  const deps = probePythonDeps(python && python.command);
  return {
    available: !!(unlicenseDir && python),
    ready: !!(unlicenseDir && python && deps.missing.length === 0),
    unlicenseDir,
    python,
    dependencies: deps,
    installHint:
      deps.missing.length > 0 && python
        ? `"${python.command}" -m pip install frida "unicorn<2" "lief<0.14" fire capstone xxhash pyscylla`
        : null,
  };
}

function registerUnpackTools(server, { z }) {
  const registered = [];
  const add = (name, desc, schema, fn) => {
    registered.push(name);
    return server.tool(name, desc, schema, guard(fn));
  };

  add(
    'unpack_themida_status',
    'Check UnpackThemida (unlicense) availability, Python interpreter, and required packages (frida, unicorn, lief, fire, capstone, xxhash, pyscylla)',
    {},
    async () => jsonText(getUnpackStatus())
  );

  add(
    'unpack_themida',
    'Dynamically unpack a Themida/WinLicense 2.x or 3.x protected PE executable/DLL using UnpackThemida (unlicense). Warning: executes the target binary with Frida.',
    {
      path: z.string().describe('Path to the target PE executable or DLL'),
      targetVersion: z.number().int().min(2).max(3).optional().describe('Force Themida/WinLicense major version (2 or 3)'),
      forceOep: z.string().optional().describe('Override OEP RVA (e.g. "0x1234" or integer)'),
      noImports: z.boolean().optional().describe('Skip import recovery and only dump PE (default: false)'),
      timeout: z.number().int().min(1).max(300).optional().describe('OEP wait timeout in seconds (default: 15)'),
      verbose: z.boolean().optional().describe('Enable verbose unlicense logging (default: false)'),
      dryRun: z.boolean().optional().describe('Return the exact command and readiness check without executing (default: false)'),
    },
    async (args) => {
      const targetPath = path.resolve(args.path);
      if (!fs.existsSync(targetPath)) {
        return jsonText({ ok: false, error: `Target PE not found: ${targetPath}` });
      }

      const status = getUnpackStatus();
      if (!status.unlicenseDir) {
        return jsonText({ ok: false, error: 'UnpackThemida-main directory not found', status });
      }
      if (!status.python) {
        return jsonText({ ok: false, error: 'Python 3 interpreter not found', status });
      }

      const cliArgs = ['-m', 'unlicense', targetPath];
      if (args.verbose) cliArgs.push('--verbose=True');
      if (args.noImports) cliArgs.push('--no_imports=True');
      if (args.targetVersion) cliArgs.push(`--target_version=${args.targetVersion}`);
      if (args.forceOep) cliArgs.push(`--force_oep=${args.forceOep}`);
      cliArgs.push(`--timeout=${args.timeout || 15}`);

      if (args.dryRun) {
        return jsonText({
          ok: true,
          dryRun: true,
          cwd: status.unlicenseDir,
          command: `"${status.python.command}" ${cliArgs.join(' ')}`,
          status,
        });
      }

      if (status.dependencies.missing.length > 0) {
        return jsonText({
          ok: false,
          error: `Missing Python dependencies: ${status.dependencies.missing.join(', ')}`,
          installHint: status.installHint,
          status,
        });
      }

      const res = child.spawnSync(status.python.command, cliArgs, {
        cwd: status.unlicenseDir,
        encoding: 'utf8',
        windowsHide: true,
        timeout: ((args.timeout || 15) + 30) * 1000,
        env: { ...process.env, PYTHONPATH: status.unlicenseDir },
      });

      const parsed = path.parse(targetPath);
      const dumpedCandidate = path.join(parsed.dir, `unpacked_${parsed.base}`);
      return jsonText({
        ok: res.status === 0,
        exitCode: res.status,
        target: targetPath,
        dumpedFile: fs.existsSync(dumpedCandidate) ? dumpedCandidate : null,
        stdout: (res.stdout || '').slice(-12000),
        stderr: (res.stderr || '').slice(-12000),
      });
    }
  );

  return { registered, getUnpackStatus };
}

module.exports = { registerUnpackTools, getUnpackStatus, findUnlicenseDir };
