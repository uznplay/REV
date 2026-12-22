'use strict';

/**
 * Shared WebSocket RPC client for the REV Electron browser.
 *
 * Used by the standalone browser MCP, the unified MCP gateway and the IDE tool
 * surface. If no browser is listening yet it can spawn the Electron app on
 * demand (dev mode only; a packaged app is already running by definition).
 */

const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { workspace } = require('./platform/workspace');

class BrowserRpcClient {
  constructor(options = {}) {
    if (typeof options === 'string') options = { url: options };
    this.url = options.url || workspace.browser.rpcUrl;
    this.appDir = options.appDir || workspace.appDir;
    this.rpcPort = Number(options.rpcPort || workspace.browser.rpcPort);
    this.spawnOnDemand = options.spawnOnDemand !== false;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connecting = null;
    this.lastSpawnError = null;
  }

  _tryConnect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      ws.once('open', () => {
        this.ws = ws;
        ws.on('message', (raw) => {
          let msg;
          try {
            msg = JSON.parse(raw.toString('utf8'));
          } catch {
            return;
          }
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || 'RPC Error'));
          else entry.resolve(msg.result);
        });
        ws.on('close', () => {
          this.ws = null;
          for (const entry of this.pending.values()) {
            entry.reject(new Error('REV Browser connection closed'));
          }
          this.pending.clear();
        });
        ws.on('error', () => {});
        resolve(ws);
      });
      ws.once('error', reject);
    });
  }

  _spawnElectron() {
    if (!this.spawnOnDemand) return null;
    try {
      const electronBin = require('electron');
      const env = { ...process.env, REV_BROWSER_PORT: String(this.rpcPort) };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(electronBin, [this.appDir], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        env,
      });
      child.unref();
      return child;
    } catch (err) {
      this.lastSpawnError = err?.message || String(err);
      return null;
    }
  }

  async ensureConnected() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return this.ws;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      try {
        return await this._tryConnect();
      } catch {
        this._spawnElectron();
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 400));
          try {
            return await this._tryConnect();
          } catch {
            /* keep waiting */
          }
        }
        const hint = this.lastSpawnError ? ` (spawn error: ${this.lastSpawnError})` : '';
        throw new Error(`Could not connect to REV Browser on ${this.url}${hint}`);
      } finally {
        this.connecting = null;
      }
    })();

    return this.connecting;
  }

  async call(method, params = {}) {
    const ws = await this.ensureConnected();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`REV Browser RPC timeout: ${method}`));
      }, 30000);

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    for (const entry of this.pending.values()) {
      entry.reject(new Error('REV Browser RPC client closed'));
    }
    this.pending.clear();
  }
}

module.exports = { BrowserRpcClient };
