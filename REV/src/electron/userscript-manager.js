const fs = require('fs');
const path = require('path');
const { matchesAny } = require('../shared/url-match');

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

class UserscriptManager {
  constructor(baseDir) {
    this.dir = path.join(baseDir, 'userscripts');
    this.registryPath = path.join(this.dir, 'registry.json');
    fs.mkdirSync(this.dir, { recursive: true });
    this.scripts = this._loadRegistry();
  }

  _loadRegistry() {
    try {
      if (fs.existsSync(this.registryPath)) {
        return JSON.parse(fs.readFileSync(this.registryPath, 'utf8'));
      }
    } catch {
      // ignore corrupt registry
    }
    return {};
  }

  _saveRegistry() {
    fs.writeFileSync(this.registryPath, JSON.stringify(this.scripts, null, 2), 'utf8');
  }

  list() {
    return Object.values(this.scripts).map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      matches: s.matches,
      runAt: s.runAt,
      enabled: s.enabled,
      file: s.file,
      updatedAt: s.updatedAt,
    }));
  }

  get(id) {
    return this.scripts[id] || null;
  }

  save({
    id,
    name,
    description = '',
    matches = ['<all_urls>'],
    runAt = 'document_end',
    code = '',
    css = '',
    enabled = true,
  }) {
    if (!name && !id) throw new Error('Either id or name is required');
    const scriptId =
      id ||
      name
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-')
        .replace(/^-+|-+$/g, '') ||
      `script-${Date.now()}`;

    const filePath = path.join(this.dir, `${scriptId}.user.js`);
    const header = [
      '// ==UserScript==',
      `// @name         ${name || scriptId}`,
      `// @description  ${description}`,
      ...matches.map((m) => `// @match        ${m}`),
      `// @run-at       ${runAt}`,
      '// ==/UserScript==',
      '',
      code,
    ].join('\n');

    fs.writeFileSync(filePath, header, 'utf8');

    const record = {
      id: scriptId,
      name: name || scriptId,
      description,
      matches: Array.isArray(matches) ? matches : [matches],
      runAt,
      code,
      css,
      enabled: Boolean(enabled),
      file: filePath,
      updatedAt: new Date().toISOString(),
    };

    this.scripts[scriptId] = record;
    this._saveRegistry();
    return record;
  }

  toggle(id, enabled) {
    const script = this.scripts[id];
    if (!script) throw new Error(`Userscript not found: ${id}`);
    script.enabled = typeof enabled === 'boolean' ? enabled : !script.enabled;
    script.updatedAt = new Date().toISOString();
    this._saveRegistry();
    return script;
  }

  delete(id) {
    const script = this.scripts[id];
    if (!script) throw new Error(`Userscript not found: ${id}`);
    if (script.file && fs.existsSync(script.file)) {
      fs.unlinkSync(script.file);
    }
    delete this.scripts[id];
    this._saveRegistry();
    return { deleted: id };
  }

  /**
   * Inject all matching enabled userscripts for a given webContents and runAt phase.
   */
  async injectForWebContents(webContents, url, phase) {
    if (!url || url.startsWith('about:') || url.startsWith('chrome:') || url.startsWith('devtools:')) {
      return [];
    }

    const injected = [];
    for (const script of Object.values(this.scripts)) {
      if (!script.enabled) continue;
      if (script.runAt !== phase) continue;
      if (!matchesAny(url, script.matches)) continue;

      try {
        if (script.css) {
          await webContents.insertCSS(script.css);
        }
        if (script.code) {
          const wrapped = `
(function() {
  const __GM_PREFIX = 'rev_gm_${script.id.replace(/[^a-zA-Z0-9_]/g, '_')}_';
  function GM_addStyle(cssText) {
    const style = document.createElement('style');
    style.textContent = cssText;
    (document.head || document.documentElement).appendChild(style);
    return style;
  }
  function GM_getValue(key, defaultValue) {
    try {
      const raw = localStorage.getItem(__GM_PREFIX + key);
      return raw === null ? defaultValue : JSON.parse(raw);
    } catch { return defaultValue; }
  }
  function GM_setValue(key, value) {
    try { localStorage.setItem(__GM_PREFIX + key, JSON.stringify(value)); } catch {}
  }
  function GM_deleteValue(key) {
    try { localStorage.removeItem(__GM_PREFIX + key); } catch {}
  }
  const GM_info = { script: { name: ${JSON.stringify(script.name)}, id: ${JSON.stringify(script.id)} } };
  try {
${script.code}
  } catch (err) {
    console.error('[REV Userscript: ${script.id}]', err);
  }
})();
`;
          await webContents.executeJavaScript(wrapped, true);
        }
        injected.push(script.id);
      } catch (err) {
        safeLog('error', `[UserscriptManager] Failed to inject ${script.id}:`, err.message);
      }
    }
    return injected;
  }
}

module.exports = { UserscriptManager };
