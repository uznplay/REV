'use strict';

/**
 * Process supervisor for the REV2 workspace.
 *
 * Owns the lifecycle of the managed components so the Electron app, the CLI and
 * the MCP servers all speak to the same instances instead of spawning their own
 * private copies of OmniRoute / dnSpy / REA.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { OmniRouteManager } = require('../electron/omniroute-manager');
const { reToolsManager } = require('../re-tools-bridge');
const { workspace } = require('./workspace');

function probeHttp(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const lib = url.startsWith('https:') ? require('https') : require('http');
    const req = lib.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c.toString('utf8')));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(body);
        } catch {
          /* not json */
        }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, body });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'timeout' });
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
  });
}

class RevSupervisor {
  constructor({ onOmniRouteStatus } = {}) {
    this.workspace = workspace;
    this.omniRoute = new OmniRouteManager({
      workspace,
      onStatusChange: typeof onOmniRouteStatus === 'function' ? onOmniRouteStatus : () => {},
    });
    this.browserChild = null;
  }

  async startOmniRoute(options = {}) {
    if (!this.workspace.omniroute.exists) {
      throw new Error(
        `OmniRoute component missing at ${this.workspace.omniroute.dir}. Run \`rev doctor\` for details.`
      );
    }
    return this.omniRoute.start(options);
  }

  async stopOmniRoute() {
    return this.omniRoute.stop();
  }

  /**
   * Launch the Electron host detached so the CLI can exit while the UI stays up.
   * No-op in a packaged build (the app is already the running process).
   */
  spawnBrowser({ startUrl } = {}) {
    if (process.versions.electron) {
      return { spawned: false, reason: 'already-running-inside-electron' };
    }
    let electronBin;
    try {
      electronBin = require('electron');
    } catch {
      throw new Error('Electron is not installed in the app workspace (apps/rev/node_modules).');
    }
    const env = {
      ...process.env,
      REV_BROWSER_PORT: String(this.workspace.browser.rpcPort),
      REV_EMBEDDED_MCP_PORT: String(this.workspace.browser.embeddedMcpPort),
    };
    if (startUrl || this.workspace.browser.startUrl) {
      env.REV_START_URL = startUrl || this.workspace.browser.startUrl;
    }
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronBin, [this.workspace.appDir], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env,
    });
    child.unref();
    this.browserChild = child;
    return { spawned: true, pid: child.pid || null, appDir: this.workspace.appDir };
  }

  async status() {
    const omniStatus = this.omniRoute.getStatus();
    const omniHealth = await this.omniRoute.checkHealth();
    let reStatus = null;
    try {
      reStatus = await reToolsManager.getStatus();
    } catch (err) {
      reStatus = { error: err?.message || String(err) };
    }
    const dnspyHealth = await probeHttp(`${this.workspace.rePaths().dnSpyHttpUrl}/health`, 800);
    return {
      workspace: this.workspace.status(),
      omniroute: {
        ...omniStatus,
        healthy: omniHealth,
        mode: this.omniRoute._effectiveMode(),
      },
      reverseEngineering: reStatus,
      dnspyHttp: { ok: dnspyHealth.ok, status: dnspyHealth.status || null, error: dnspyHealth.error || null },
    };
  }

  /** Human/agent friendly readiness report with explicit blockers. */
  async doctor() {
    const status = await this.status();
    const problems = [];
    const warnings = [];
    const w = status.workspace;

    if (!w.omniroute.exists) problems.push(`OmniRoute missing: ${w.omniroute.dir}`);
    if (!w.java.available) problems.push('Java JDK not found (required by Ghidra/REA)');
    if (!w.ghidra.headless) problems.push(`Ghidra analyzeHeadless not found under ${w.ghidra.dir}`);
    if (!w.rea.entry) problems.push(`REA entry not found under ${w.rea.dir}`);
    else if (!w.rea.built) problems.push(`REA is not built yet (${w.rea.dir}); run its build script`);
    if (!w.dnspy.headless && !status.dnspyHttp.ok) {
      problems.push(`dnSpy unavailable (no headless exe under ${w.dnspy.dir}, HTTP ${w.dnspy.mcpUrl} down)`);
    }
    if (!w.omniroute.runnerExists && !w.omniroute.hasBuild) {
      problems.push('OmniRoute has neither a build nor scripts/dev/run-next.mjs');
    }
    if (w.omniroute.mode === 'dev') {
      warnings.push(
        'OmniRoute has no production build; the first start compiles in dev mode (~30-60s, high RAM).'
      );
    }

    return {
      ok: problems.length === 0,
      problems,
      warnings,
      status,
    };
  }

  async shutdown() {
    await this.omniRoute.stop();
    try {
      await reToolsManager.closeAll();
    } catch {
      /* ignore */
    }
  }
}

module.exports = { RevSupervisor, probeHttp };
