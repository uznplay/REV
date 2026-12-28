'use strict';

/**
 * Unified workspace resolver for REV2.
 *
 * This is the single source of truth for every path used by the host app and by
 * the managed components (OmniRoute, Ghidra, REA, dnSpy). Nothing else should
 * hardcode a sibling directory or a drive letter.
 *
 * Resolution order for every path:
 *   1. explicit environment variable
 *   2. `config/rev.config.json` (and optional `config/rev.config.local.json`)
 *   3. the legacy `user-data/ide-mcp-config.json` (migration compatibility)
 *   4. the conventional `components/<name>` layout
 *   5. the historical sibling layout (`../OmniRoute-release-...`, `../rea-main`, ...)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIG_REL = path.join('config', 'rev.config.json');

const DEFAULTS = {
  name: 'REV2',
  version: '2.0.0',
  paths: {
    appDir: 'apps/rev',
    componentsDir: 'components',
    userDataDir: 'user-data',
    logsDir: 'logs',
  },
  components: {
    omniroute: {
      dir: 'components/omniroute',
      enabled: true,
      autoStart: false,
      mode: 'auto',
      host: '127.0.0.1',
      port: 20128,
      apiKey: '',
    },
    ghidra: { dir: 'components/ghidra', enabled: true },
    rea: { dir: 'components/rea', enabled: true },
    dnspy: { dir: 'components/dnspy', enabled: true, mcpUrl: 'http://127.0.0.1:3000' },
  },
  browser: {
    rpcPort: 9433,
    embeddedMcpPort: 9334,
    ideMcpPort: 11436,
    startUrl: '',
  },
  tunnel: { mode: 'none', ngrokDomain: '', ngrokAuthtoken: '' },
};

// Canonical component name -> historical directory names (sibling layout).
const LEGACY_DIRS = {
  omniroute: ['OmniRoute-release-v3.8.56', 'OmniRoute', 'omniroute'],
  ghidra: ['ghidra_12.2_PUBLIC', 'ghidra_12.2', 'ghidra_11.4_PUBLIC', 'ghidra'],
  rea: ['rea-main', 'rea'],
  dnspy: ['dnSpy-MCP-win-x64', 'dnSpy-MCP', 'dnspy'],
};

function isDir(p) {
  try {
    return Boolean(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(...sources) {
  const out = {};
  for (const source of sources) {
    if (!isPlainObject(source)) continue;
    for (const [key, value] of Object.entries(source)) {
      if (isPlainObject(value) && isPlainObject(out[key])) {
        out[key] = deepMerge(out[key], value);
      } else if (value !== undefined) {
        out[key] = value;
      }
    }
  }
  return out;
}

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function envStr(name, fallback) {
  const raw = process.env[name];
  return raw === undefined || raw === '' ? fallback : raw;
}

function findWorkspaceRoot(startDir = __dirname) {
  if (process.env.REV_WORKSPACE_ROOT) {
    return path.resolve(process.env.REV_WORKSPACE_ROOT);
  }

  // Packaged app: components live next to the executable. electron-builder's
  // portable target reports the real folder in PORTABLE_EXECUTABLE_DIR because
  // process.execPath points into a temp extraction directory.
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    return path.resolve(process.env.PORTABLE_EXECUTABLE_DIR);
  }
  const electronPackaged = Boolean(process.versions.electron) && !process.defaultApp;
  if (electronPackaged && process.resourcesPath) {
    return path.dirname(process.execPath);
  }
  // Standalone Node SEA / moved executable: accept a config folder beside it.
  const exeDir = process.execPath ? path.dirname(process.execPath) : null;
  if (exeDir && isFile(path.join(exeDir, CONFIG_REL))) {
    return exeDir;
  }

  let cur = path.resolve(startDir);
  for (let i = 0; i < 12; i += 1) {
    if (isFile(path.join(cur, CONFIG_REL))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  // Last resort: the historical app layout is `<root>/REV/src/platform`.
  return path.resolve(startDir, '..', '..');
}

function detectAppDir(root, config) {
  const configured = config?.paths?.appDir;
  const packagedAsar = process.resourcesPath ? path.join(process.resourcesPath, 'app.asar') : null;
  const candidates = [
    process.env.REV_APP_DIR,
    packagedAsar,
    configured ? path.resolve(root, configured) : null,
    path.join(root, 'apps', 'rev'),
    path.join(root, 'REV'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (isFile(path.join(dir, 'package.json'))) return dir;
  }
  return candidates[0] || root;
}

function isWritableDir(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function migrateLegacyConfig(legacy) {
  if (!isPlainObject(legacy)) return {};
  const out = { components: {}, tunnel: {} };
  if (legacy.ghidraHome) out.components.ghidra = { dir: legacy.ghidraHome };
  if (legacy.reaDir) out.components.rea = { dir: legacy.reaDir };
  if (legacy.dnSpyDir) out.components.dnspy = { dir: legacy.dnSpyDir };
  if (legacy.dnSpyMcpUrl) out.components.dnspy = { ...out.components.dnspy, mcpUrl: legacy.dnSpyMcpUrl };
  if (legacy.javaHome) out.javaHome = legacy.javaHome;
  if (legacy.ngrokDomain) out.tunnel.ngrokDomain = legacy.ngrokDomain;
  if (legacy.ngrokAuthtoken) out.tunnel.ngrokAuthtoken = legacy.ngrokAuthtoken;
  if (legacy.tunnelMode) out.tunnel.mode = legacy.tunnelMode;
  if (typeof legacy.tunnel === 'string') out.tunnel.mode = legacy.tunnel;
  else if (legacy.tunnel && typeof legacy.tunnel === 'object' && legacy.tunnel.mode) {
    out.tunnel.mode = legacy.tunnel.mode;
  }
  return out;
}

class Workspace {
  constructor() {
    this.root = findWorkspaceRoot(__dirname);
    this._load();
  }

  _load() {
    const root = this.root;
    const configCandidates = [
      path.join(root, CONFIG_REL),
      process.resourcesPath ? path.join(process.resourcesPath, CONFIG_REL) : null,
      process.resourcesPath ? path.join(process.resourcesPath, 'app.asar', CONFIG_REL) : null,
    ].filter(Boolean);
    const configFile = configCandidates.find(isFile) || configCandidates[0];
    const fileConfig = readJson(configFile) || {};
    const localConfig =
      readJson(path.join(path.dirname(configFile), 'rev.config.local.json')) || {};

    const appDir = detectAppDir(root, fileConfig);
    const packaged = appDir.includes('app.asar');
    const persistentBase = path.join(os.homedir(), '.rev2');
    const localUserData = localConfig?.paths?.userDataDir;
    const configuredUserData = localUserData || fileConfig?.paths?.userDataDir;
    const isDefaultRelUserData =
      configuredUserData === 'user-data' ||
      configuredUserData === 'REV/user-data' ||
      configuredUserData === 'REV\\user-data';
    const defaultUserData = packaged
      ? path.join(persistentBase, 'user-data')
      : !isWritableDir(appDir)
        ? isWritableDir(root)
          ? path.join(root, 'user-data')
          : path.join(persistentBase, 'user-data')
        : path.join(appDir, 'user-data');
    const userDataDir = path.resolve(
      root,
      process.env.REV_USER_DATA_DIR ||
        (packaged
          ? (localUserData && path.isAbsolute(localUserData) ? localUserData : defaultUserData)
          : (configuredUserData && !isDefaultRelUserData ? configuredUserData : defaultUserData))
    );
    const localLogsDir = localConfig?.paths?.logsDir;
    const logsDir = path.resolve(
      root,
      process.env.REV_LOG_DIR ||
        (packaged
          ? (localLogsDir && path.isAbsolute(localLogsDir) ? localLogsDir : path.join(userDataDir, 'logs'))
          : (localLogsDir || fileConfig?.paths?.logsDir || (!isWritableDir(root) ? path.join(userDataDir, 'logs') : path.join(root, 'logs'))))
    );

    // One-time safe migration for packaged builds: preserve legacy Muse Studio data
    // from installDir/REV/user-data/muse-studio into persistent ~/.rev2/user-data/muse-studio
    if (packaged && !process.env.REV_USER_DATA_DIR) {
      try {
        const destMuseDir = path.join(userDataDir, 'muse-studio');
        const destJson = path.join(destMuseDir, 'muse-studio.json');
        let destHasData = false;
        if (isFile(destJson)) {
          const parsed = readJson(destJson);
          destHasData = Boolean(
            parsed && ((parsed.accounts || []).length > 0 || (parsed.proxies || []).length > 0 || (parsed.tasks || []).length > 0)
          );
        }
        if (!destHasData) {
          const legacyCandidates = [
            path.join(root, 'REV', 'user-data', 'muse-studio'),
            path.join(root, 'user-data', 'muse-studio'),
          ];
          for (const legDir of legacyCandidates) {
            if (path.resolve(legDir).toLowerCase() === path.resolve(destMuseDir).toLowerCase()) continue;
            const legJson = path.join(legDir, 'muse-studio.json');
            if (!isFile(legJson)) continue;
            const parsed = readJson(legJson);
            const hasRealData = Boolean(
              parsed && ((parsed.accounts || []).length > 0 || (parsed.proxies || []).length > 0 || (parsed.tasks || []).length > 0)
            );
            if (!hasRealData) continue;
            fs.mkdirSync(destMuseDir, { recursive: true });
            fs.cpSync(legDir, destMuseDir, { recursive: true, force: false, errorOnExist: false });
            // Overwrite empty default muse-studio.json if present
            fs.copyFileSync(legJson, destJson);
            console.log(`[workspace] Migrated Muse Studio data from ${legDir} -> ${destMuseDir}`);
            break;
          }
        }
      } catch (err) {
        console.warn('[workspace] Legacy Muse Studio migration skipped:', err?.message || err);
      }
    }

    const legacyConfig = readJson(path.join(userDataDir, 'ide-mcp-config.json')) || {};
    const legacySecrets = readJson(path.join(userDataDir, 'rev.secrets.json')) || {};

    this.configFile = configFile;
    this.legacyConfigFile = path.join(userDataDir, 'ide-mcp-config.json');
    this.config = deepMerge(
      DEFAULTS,
      fileConfig,
      localConfig,
      migrateLegacyConfig(legacyConfig),
      legacySecrets
    );

    this.legacySecrets = { ...legacyConfig, ...legacySecrets };
    this.appDir = appDir;
    const defaultComponentsDir = packaged
      ? path.join(persistentBase, 'components')
      : path.resolve(root, this.config.paths.componentsDir);
    this.paths = {
      root,
      configDir: path.join(root, 'config'),
      componentsDir: process.env.REV_COMPONENTS_DIR
        ? path.resolve(root, process.env.REV_COMPONENTS_DIR)
        : defaultComponentsDir,
      appDir,
      userDataDir,
      logsDir,
      runDir: path.join(userDataDir, 'run'),
      stateDir: path.join(userDataDir, 'state'),
      // Tunnel helpers (cloudflared.exe / ngrok.exe) cannot be executed from
      // inside app.asar, so packaged builds use resources/tools.
      toolsDir:
        process.resourcesPath && appDir.includes('app.asar')
          ? path.join(process.resourcesPath, 'tools')
          : path.join(appDir, 'tools'),
    };

    this.browser = {
      rpcPort: envInt('REV_BROWSER_PORT', this.config.browser.rpcPort),
      embeddedMcpPort: envInt('REV_EMBEDDED_MCP_PORT', this.config.browser.embeddedMcpPort),
      ideMcpPort: envInt('REV_IDE_MCP_PORT', this.config.browser.ideMcpPort),
      startUrl: envStr('REV_START_URL', this.config.browser.startUrl || ''),
    };
    this.browser.rpcUrl = `ws://127.0.0.1:${this.browser.rpcPort}`;
    this.browser.embeddedMcpUrl = `http://127.0.0.1:${this.browser.embeddedMcpPort}`;

    this.omnirouteConfig = {
      ...this.config.components.omniroute,
      host: envStr('OMNIROUTE_HOST', this.config.components.omniroute.host || '127.0.0.1'),
      port: envInt('OMNIROUTE_PORT', this.config.components.omniroute.port || 20128),
      apiKey: envStr('OMNIROUTE_API_KEY', this.config.components.omniroute.apiKey || ''),
    };
    this.omniroute = this._resolveOmniRoute();
  }

  /** Re-read config from disk (useful after a user edits rev.config.json). */
  reload() {
    this._load();
    return this;
  }

  _componentCandidates(name) {
    const def = this.config.components?.[name] || {};
    const envKey = `REV_${name.toUpperCase()}_DIR`;
    const candidates = [
      process.env[envKey],
      def.dir ? path.resolve(this.root, def.dir) : null,
      path.join(this.paths.componentsDir, name),
      ...(LEGACY_DIRS[name] || []).map((dir) => path.join(this.root, dir)),
      ...(LEGACY_DIRS[name] || []).map((dir) => path.join(this.root, '..', dir)),
    ].filter(Boolean);
    return [...new Set(candidates.map((p) => path.resolve(p)))];
  }

  componentDir(name) {
    for (const candidate of this._componentCandidates(name)) {
      if (isDir(candidate)) return candidate;
    }
    return this._componentCandidates(name)[0] || path.join(this.paths.componentsDir, name);
  }

  component(name) {
    const dir = this.componentDir(name);
    return {
      name,
      dir,
      exists: isDir(dir),
      enabled: this.config.components?.[name]?.enabled !== false,
    };
  }

  _resolveOmniRoute() {
    const dir = this.componentDir('omniroute');
    const pkgFile = path.join(dir, 'package.json');
    const pkg = readJson(pkgFile) || {};
    const buildRoots = [path.join(dir, '.build', 'next'), path.join(dir, '.next')];
    const buildDir = buildRoots.find((p) => isFile(path.join(p, 'BUILD_ID'))) || null;
    const standaloneCandidates = [
      path.join(dir, '.build', 'next', 'standalone', 'server.js'),
      path.join(dir, '.build', 'next', 'standalone', 'apps', 'web', 'server.js'),
      path.join(dir, '.next', 'standalone', 'server.js'),
      path.join(dir, '.next', 'standalone', 'apps', 'web', 'server.js'),
    ];
    const standalone = standaloneCandidates.find(isFile) || null;
    const runner = path.join(dir, 'scripts', 'dev', 'run-next.mjs');
    return {
      dir,
      exists: isFile(pkgFile),
      version: pkg.version || null,
      runner,
      runnerExists: isFile(runner),
      buildDir,
      standalone,
      hasBuild: Boolean(buildDir),
    };
  }

  /** Mode actually usable right now: standalone > start/build > dev. */
  resolveOmniRouteMode() {
    const configured = (this.config.components?.omniroute?.mode || 'auto').toLowerCase();
    if (configured === 'standalone' && this.omniroute.standalone) return 'standalone';
    if ((configured === 'start' || configured === 'build') && this.omniroute.hasBuild) return 'start';
    if (configured === 'dev') return 'dev';
    if (this.omniroute.standalone) return 'standalone';
    if (this.omniroute.hasBuild) return 'start';
    return 'dev';
  }

  javaHome() {
    const cfg = this.config;
    const localApp = process.env.LOCALAPPDATA || '';
    const direct = [
      process.env.REV_JAVA_HOME,
      process.env.JAVA_HOME,
      cfg.javaHome,
      cfg.components?.ghidra?.javaHome,
    ].filter(Boolean);

    const scanRoots = [
      path.join(localApp, 'Programs'),
      'C:\\Program Files\\Java',
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\Zulu',
      'C:\\Program Files\\Amazon Corretto',
      'C:\\Program Files\\BellSoft',
    ];
    const discovered = [];
    for (const root of scanRoots) {
      if (!isDir(root)) continue;
      try {
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          if (entry.isDirectory() && /^jdk/i.test(entry.name)) discovered.push(path.join(root, entry.name));
        }
      } catch {
        /* ignore */
      }
    }

    // Prefer the newest JDK available (Ghidra 11+/12 needs 17+, 12.2 ships with 21+).
    const majorOf = (dir) => {
      try {
        const match = fs.readFileSync(path.join(dir, 'release'), 'utf8').match(/JAVA_VERSION="?(\d+)/);
        if (match) return Number(match[1]);
      } catch {
        /* no release file */
      }
      const match = path.basename(dir).match(/(?:jdk|jre)[-_]?(\d+)/i);
      return match ? Number(match[1]) : 0;
    };
    discovered.sort((a, b) => majorOf(b) - majorOf(a) || b.localeCompare(a));

    for (const candidate of [...direct, ...discovered]) {
      const javaExe = path.join(candidate, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
      if (isFile(javaExe)) return path.resolve(candidate);
    }
    return null;
  }

  /**
   * Shape-compatible replacement for re-tools-bridge#discoverRePaths().
   * Keep the field names stable so every existing caller keeps working.
   */
  rePaths() {
    const ghidraDir = this.componentDir('ghidra');
    const reaDir = this.componentDir('rea');
    const dnSpyDir = this.componentDir('dnspy');
    const javaHome = this.javaHome();

    const ghidraHeadless = isFile(path.join(ghidraDir, 'support', 'analyzeHeadless.bat'))
      ? path.join(ghidraDir, 'support', 'analyzeHeadless.bat')
      : isFile(path.join(ghidraDir, 'support', 'analyzeHeadless'))
        ? path.join(ghidraDir, 'support', 'analyzeHeadless')
        : null;
    const ghidraGui = isFile(path.join(ghidraDir, 'ghidraRun.bat'))
      ? path.join(ghidraDir, 'ghidraRun.bat')
      : isFile(path.join(ghidraDir, 'ghidraRun'))
        ? path.join(ghidraDir, 'ghidraRun')
        : null;

    const reaEntry = isFile(path.join(reaDir, 'scripts', 'rea.mjs'))
      ? path.join(reaDir, 'scripts', 'rea.mjs')
      : null;
    const reaBuilt = isFile(path.join(reaDir, 'dist', 'mcp', 'main.js'));

    const dnSpyHeadless = isFile(path.join(dnSpyDir, 'dnSpy.Extension.MCP.Headless.exe'))
      ? path.join(dnSpyDir, 'dnSpy.Extension.MCP.Headless.exe')
      : null;
    const dnSpyGui = isFile(path.join(dnSpyDir, 'dnSpy.exe')) ? path.join(dnSpyDir, 'dnSpy.exe') : null;
    const dnSpyConsole = isFile(path.join(dnSpyDir, 'dnSpy.Console.exe'))
      ? path.join(dnSpyDir, 'dnSpy.Console.exe')
      : null;

    return {
      javaHome,
      ghidraDir,
      ghidraHeadless,
      ghidraGui,
      reaDir,
      reaEntry,
      reaBuilt,
      reaGhidraBridgeDir: isDir(path.join(reaDir, 'bridge', 'ghidra'))
        ? path.join(reaDir, 'bridge', 'ghidra')
        : null,
      dnSpyDir,
      dnSpyHeadless,
      dnSpyGui,
      dnSpyConsole,
      dnSpyHttpUrl: (
        process.env.REV_DNSPY_MCP_URL ||
        this.config.components?.dnspy?.mcpUrl ||
        'http://127.0.0.1:3000'
      ).replace(/\/+$/, ''),
      dnSpySourceDir: this.config.dnSpySourceDir || null,
      dnSpyExtSourceDir: this.config.dnSpyExtSourceDir || null,
    };
  }

  tunnelConfig() {
    const raw = this.config.tunnel;
    const cfg = typeof raw === 'string' ? { mode: raw } : raw || {};
    return {
      mode: String(process.env.REV_IDE_MCP_TUNNEL || cfg.mode || 'none').toLowerCase(),
      ngrokDomain: process.env.NGROK_DOMAIN || cfg.ngrokDomain || '',
      ngrokAuthtoken: process.env.NGROK_AUTHTOKEN || cfg.ngrokAuthtoken || '',
    };
  }

  geminiConfig() {
    const legacy = this.legacySecrets || {};
    return {
      apiKey: process.env.GEMINI_API_KEY || legacy.geminiApiKey || '',
      visionModels: process.env.GEMINI_VISION_MODELS
        ? process.env.GEMINI_VISION_MODELS.split(',').map((s) => s.trim()).filter(Boolean)
        : legacy.geminiVisionModels || [],
    };
  }

  ensureDirs() {
    for (const dir of [this.paths.userDataDir, this.paths.logsDir, this.paths.runDir, this.paths.stateDir]) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {
        /* ignore */
      }
    }
    return this;
  }

  /** Machine-readable snapshot used by `rev doctor` and the dashboard. */
  status() {
    const re = this.rePaths();
    const components = {};
    for (const name of Object.keys(this.config.components || {})) {
      components[name] = this.component(name);
    }
    return {
      name: this.config.name,
      version: this.config.version,
      platform: `${process.platform}-${process.arch}`,
      node: process.version,
      electron: process.versions?.electron || null,
      paths: this.paths,
      browser: this.browser,
      components,
      omniroute: {
        ...this.omniroute,
        mode: this.resolveOmniRouteMode(),
        baseUrl: `http://${this.omnirouteConfig.host}:${this.omnirouteConfig.port}`,
      },
      java: { home: re.javaHome, available: Boolean(re.javaHome) },
      ghidra: { dir: re.ghidraDir, headless: re.ghidraHeadless, gui: re.ghidraGui },
      rea: { dir: re.reaDir, entry: re.reaEntry, built: re.reaBuilt },
      dnspy: {
        dir: re.dnSpyDir,
        gui: re.dnSpyGui,
        headless: re.dnSpyHeadless,
        mcpUrl: re.dnSpyHttpUrl,
      },
      tunnel: {
        mode: this.tunnelConfig().mode,
        ngrokDomain: this.tunnelConfig().ngrokDomain,
        ngrokAuthtoken: this.tunnelConfig().ngrokAuthtoken ? '***' : '',
      },
    };
  }
}

const workspace = new Workspace();

module.exports = {
  workspace,
  Workspace,
  DEFAULTS,
  deepMerge,
  readJson,
  isDir,
  isFile,
  findWorkspaceRoot,
};
