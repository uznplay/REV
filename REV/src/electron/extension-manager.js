const fs = require('fs');
const path = require('path');

function safeLog(level, ...args) {
  const method = level === 'warn' || level === 'error' ? level : 'log';
  const stream = method === 'error' ? process.stderr : process.stdout;
  if (!stream || stream.writableEnded || stream.destroyed) return;
  try {
    console[method](...args);
  } catch (err) {
    if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED' || err.code === 'EIO')) {
      return;
    }
  }
}

function resolveUnpackedPath(targetPath) {
  const abs = path.resolve(targetPath);
  if (abs.includes('app.asar') && !abs.includes('app.asar.unpacked')) {
    const unpacked = abs.replace('app.asar', 'app.asar.unpacked');
    if (fs.existsSync(unpacked)) return unpacked;
  }
  return abs;
}

function copyDirRecursiveSync(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursiveSync(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.writeFileSync(dstPath, fs.readFileSync(srcPath));
    }
  }
}

class ExtensionManager {
  constructor(session, baseDir) {
    this.session = session;
    this.extensionsDir = path.join(baseDir, 'extensions');
    fs.mkdirSync(this.extensionsDir, { recursive: true });
    this.loaded = new Map(); // id -> { id, name, version, path }
  }

  /**
   * Copy each bundled extension subdirectory into the writable extensionsDir
   * if missing, missing manifest.json, or bundled version differs from installed copy.
   * Handles both app.asar.unpacked and plain directories cleanly.
   */
  syncBundledExtensions(bundledDir) {
    const synced = [];
    if (!bundledDir) return synced;
    const sourceRoot = resolveUnpackedPath(bundledDir);
    if (!fs.existsSync(sourceRoot)) {
      safeLog('warn', `[ExtensionManager] Bundled extensions dir not found: ${sourceRoot}`);
      return synced;
    }
    fs.mkdirSync(this.extensionsDir, { recursive: true });
    for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcExt = path.join(sourceRoot, entry.name);
      const srcManifestPath = path.join(srcExt, 'manifest.json');
      if (!fs.existsSync(srcManifestPath)) continue;

      const dstExt = path.join(this.extensionsDir, entry.name);
      const dstManifestPath = path.join(dstExt, 'manifest.json');
      const srcManifest = this._readManifest(srcExt);
      const dstManifest = fs.existsSync(dstManifestPath) ? this._readManifest(dstExt) : null;
      const shouldCopy =
        !dstManifest ||
        (srcManifest?.version && srcManifest.version !== dstManifest.version);

      if (!shouldCopy) continue;
      try {
        copyDirRecursiveSync(srcExt, dstExt);
        synced.push({ name: entry.name, version: srcManifest?.version || null, path: dstExt });
        safeLog('log', `[ExtensionManager] Synced bundled extension: ${entry.name} -> ${dstExt}`);
      } catch (err) {
        safeLog('error', `[ExtensionManager] Failed to sync bundled extension ${entry.name}:`, err?.message || err);
      }
    }
    return synced;
  }

  _getExtensionsApi() {
    // Electron 35+ uses session.extensions; older versions use session.loadExtension directly
    if (this.session.extensions) {
      return {
        load: (extPath) => this.session.extensions.loadExtension(extPath, { allowFileAccess: true }),
        remove: (id) => this.session.extensions.removeExtension(id),
        getAll: () => this.session.extensions.getAllExtensions(),
      };
    }
    return {
      load: (extPath) => this.session.loadExtension(extPath, { allowFileAccess: true }),
      remove: (id) => this.session.removeExtension(id),
      getAll: () => this.session.getAllExtensions(),
    };
  }

  async load(extensionPath) {
    const absPath = resolveUnpackedPath(extensionPath);
    if (!fs.existsSync(path.join(absPath, 'manifest.json'))) {
      throw new Error(`manifest.json not found in ${absPath}`);
    }
    const api = this._getExtensionsApi();
    const ext = await api.load(absPath);
    const info = {
      id: ext.id,
      name: ext.name,
      version: ext.version,
      path: ext.path || absPath,
      popup: ext.manifest?.action?.default_popup || ext.manifest?.browser_action?.default_popup || null,
    };
    this.loaded.set(ext.id, info);
    return info;
  }

  unload(extensionId) {
    const api = this._getExtensionsApi();
    api.remove(extensionId);
    this.loaded.delete(extensionId);
    return { unloaded: extensionId };
  }

  _readManifest(extPath) {
    try {
      return JSON.parse(fs.readFileSync(path.join(extPath, 'manifest.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  // Resolve the extension's largest declared icon into a data URL so the browser chrome can render
  // it without direct filesystem access from the renderer.
  _readIcon(extPath, manifest) {
    try {
      const icons =
        manifest.icons || manifest.action?.default_icon || manifest.browser_action?.default_icon;
      let rel = null;
      if (typeof icons === 'string') {
        rel = icons;
      } else if (icons && typeof icons === 'object') {
        const sizes = Object.keys(icons)
          .map((k) => Number(k))
          .filter((n) => !Number.isNaN(n))
          .sort((a, b) => b - a);
        if (sizes.length) rel = icons[sizes[0]] || icons[String(sizes[0])];
      }
      if (!rel || !extPath) return null;
      const iconPath = path.join(extPath, rel);
      if (!fs.existsSync(iconPath)) return null;
      const extname = path.extname(iconPath).slice(1).toLowerCase();
      const mime =
        extname === 'svg'
          ? 'image/svg+xml'
          : extname === 'jpg' || extname === 'jpeg'
            ? 'image/jpeg'
            : extname === 'gif'
              ? 'image/gif'
              : extname === 'webp'
                ? 'image/webp'
                : 'image/png';
      return `data:${mime};base64,${fs.readFileSync(iconPath).toString('base64')}`;
    } catch {
      return null;
    }
  }

  list() {
    const api = this._getExtensionsApi();
    const all = api.getAll();
    return all.map((ext) => {
      const manifest = ext.manifest || this._readManifest(ext.path) || {};
      return {
        id: ext.id,
        name: ext.name,
        version: ext.version,
        path: ext.path,
        description: manifest.description || '',
        icon: this._readIcon(ext.path, manifest),
        popup: manifest.action?.default_popup || manifest.browser_action?.default_popup || null,
      };
    });
  }

  /**
   * Dynamically generate a Manifest V3 Chrome Extension and load it into Electron.
   */
  async createAndLoad({
    name,
    description = 'Generated by REV MCP Browser',
    version = '1.0.0',
    matches = ['<all_urls>'],
    runAt = 'document_idle',
    contentJs = '',
    contentCss = '',
    backgroundJs = '',
    permissions = [],
    hostPermissions = [],
  }) {
    if (!name) throw new Error('Extension name is required');
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '') || `ext-${Date.now()}`;

    const extDir = path.join(this.extensionsDir, slug);
    fs.mkdirSync(extDir, { recursive: true });

    // Unload existing extension at the same path if already loaded
    for (const existing of this.list()) {
      if (path.resolve(existing.path) === path.resolve(extDir)) {
        try {
          this.unload(existing.id);
        } catch {
          // ignore
        }
      }
    }

    const manifest = {
      manifest_version: 3,
      name,
      version,
      description,
      permissions: Array.isArray(permissions) ? permissions : [],
      host_permissions: Array.isArray(hostPermissions) && hostPermissions.length > 0
        ? hostPermissions
        : matches,
    };

    const contentScriptEntry = {
      matches,
      run_at: runAt,
    };

    if (contentJs) {
      fs.writeFileSync(path.join(extDir, 'content.js'), contentJs, 'utf8');
      contentScriptEntry.js = ['content.js'];
    }
    if (contentCss) {
      fs.writeFileSync(path.join(extDir, 'content.css'), contentCss, 'utf8');
      contentScriptEntry.css = ['content.css'];
    }
    if (contentScriptEntry.js || contentScriptEntry.css) {
      manifest.content_scripts = [contentScriptEntry];
    }

    if (backgroundJs) {
      fs.writeFileSync(path.join(extDir, 'background.js'), backgroundJs, 'utf8');
      manifest.background = { service_worker: 'background.js' };
    }

    fs.writeFileSync(
      path.join(extDir, 'manifest.json'),
      JSON.stringify(manifest, null, 2),
      'utf8'
    );

    return this.load(extDir);
  }

  /**
   * Auto-load all unpacked extensions present in the extensions/ directory on startup.
   */
  async loadSavedExtensions() {
    const results = [];
    if (!fs.existsSync(this.extensionsDir)) return results;
    for (const entry of fs.readdirSync(this.extensionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const extPath = path.join(this.extensionsDir, entry.name);
      if (fs.existsSync(path.join(extPath, 'manifest.json'))) {
        try {
          const info = await this.load(extPath);
          results.push(info);
        } catch (err) {
          safeLog('error', `[ExtensionManager] Failed to load ${extPath}:`, err.message);
        }
      }
    }
    return results;
  }
}

module.exports = { ExtensionManager };
