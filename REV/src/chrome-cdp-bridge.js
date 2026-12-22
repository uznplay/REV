const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

function findChromeBinary() {
  for (const p of CHROME_CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function httpJson(url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (err) {
          reject(new Error(`Invalid JSON from ${url}: ${data.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

class ChromeCdpBridge {
  constructor({ port = 9222, userDataDir } = {}) {
    this.port = port;
    this.userDataDir = userDataDir;
    this.activeTargetId = null;
  }

  async isRunning() {
    try {
      await httpJson(`http://127.0.0.1:${this.port}/json/version`);
      return true;
    } catch {
      return false;
    }
  }

  async ensureRunning({ launchIfNeeded = true } = {}) {
    if (await this.isRunning()) return true;
    if (!launchIfNeeded) {
      throw new Error(
        `Chrome CDP not reachable on port ${this.port}. Start Chrome with --remote-debugging-port=${this.port}`
      );
    }

    const bin = findChromeBinary();
    if (!bin) {
      throw new Error('Could not find Google Chrome or Microsoft Edge executable on this machine.');
    }

    const args = [`--remote-debugging-port=${this.port}`];
    if (this.userDataDir) {
      fs.mkdirSync(this.userDataDir, { recursive: true });
      args.push(`--user-data-dir=${this.userDataDir}`);
    }
    args.push('https://www.google.com');

    const child = spawn(bin, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      if (await this.isRunning()) return true;
    }
    throw new Error(`Launched Chrome (${bin}) but CDP port ${this.port} did not become ready.`);
  }

  async listTabs() {
    await this.ensureRunning();
    const targets = await httpJson(`http://127.0.0.1:${this.port}/json/list`);
    const pages = targets.filter((t) => t.type === 'page');
    if (!this.activeTargetId && pages.length > 0) {
      this.activeTargetId = pages[0].id;
    }
    return pages.map((t) => ({
      id: t.id,
      title: t.title,
      url: t.url,
      active: t.id === this.activeTargetId,
      webSocketDebuggerUrl: t.webSocketDebuggerUrl,
    }));
  }

  async _getTarget(tabId) {
    const tabs = await this.listTabs();
    const target = tabId ? tabs.find((t) => t.id === tabId) : tabs.find((t) => t.id === this.activeTargetId) || tabs[0];
    if (!target || !target.webSocketDebuggerUrl) {
      throw new Error('No active Chrome tab available');
    }
    this.activeTargetId = target.id;
    return target;
  }

  async cdpSend(method, params = {}, tabId) {
    const target = await this._getTarget(tabId);
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      const id = 1;
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`Chrome CDP timeout for ${method}`));
      }, 20000);

      ws.once('open', () => {
        ws.send(JSON.stringify({ id, method, params }));
      });
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.id === id) {
            clearTimeout(timer);
            ws.close();
            if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
            else resolve(msg.result);
          }
        } catch {
          // ignore
        }
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  async createTab(url = 'https://www.google.com') {
    await this.ensureRunning();
    const target = await httpJson(
      `http://127.0.0.1:${this.port}/json/new?${encodeURIComponent(url)}`,
      'PUT'
    );
    this.activeTargetId = target.id;
    return { id: target.id, title: target.title, url: target.url, active: true };
  }

  async navigate(url, tabId) {
    await this.cdpSend('Page.enable', {}, tabId);
    const res = await this.cdpSend('Page.navigate', { url }, tabId);
    return { navigated: url, frameId: res.frameId };
  }

  async evaluate(expression, tabId) {
    const wrapped = `(async () => { ${expression} })()`;
    const res = await this.cdpSend(
      'Runtime.evaluate',
      { expression: wrapped, awaitPromise: true, returnByValue: true },
      tabId
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS error');
    }
    return res.result?.value;
  }

  async screenshot({ tabId, format = 'png' } = {}) {
    const res = await this.cdpSend('Page.captureScreenshot', { format }, tabId);
    return {
      mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
      base64: res.data,
    };
  }

  async click({ selector, tabId }) {
    return await this.evaluate(
      `const el = document.querySelector(${JSON.stringify(selector)});
       if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
       el.scrollIntoView({ block: 'center' });
       el.click();
       return { clicked: true, selector: ${JSON.stringify(selector)} };`,
      tabId
    );
  }

  async fill({ selector, value, tabId }) {
    return await this.evaluate(
      `const el = document.querySelector(${JSON.stringify(selector)});
       if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
       el.focus();
       el.value = ${JSON.stringify(value)};
       el.dispatchEvent(new Event('input', { bubbles: true }));
       el.dispatchEvent(new Event('change', { bubbles: true }));
       return { filled: true, selector: ${JSON.stringify(selector)} };`,
      tabId
    );
  }
}

module.exports = { ChromeCdpBridge };
