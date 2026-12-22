'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { session, app } = require('electron');

const DEFAULT_ACCOUNT_ID = 'default';

function nowIso() {
  return new Date().toISOString();
}

/**
 * Parse flexible proxy strings into Electron proxyRules + optional auth creds.
 * Supported formats:
 *   - "" or "direct"                      -> direct (no proxy)
 *   - "http://user:pass@host:port"        -> http proxy + auth
 *   - "socks5://user:pass@host:port"      -> socks5 proxy + auth
 *   - "http://host:port"                  -> http proxy
 *   - "host:port"                         -> http proxy
 *   - "host:port:user:pass"               -> http proxy + auth
 */
function parseProxy(raw) {
  const s = String(raw || '').trim();
  if (!s || /^direct(:\/\/)?$/i.test(s)) {
    return { raw: '', proxyRules: '', username: '', password: '', scheme: 'direct' };
  }

  // Handle host:port:user:pass (common proxy seller format)
  if (!s.includes('://') && s.split(':').length === 4) {
    const [host, port, username, password] = s.split(':').map((x) => x.trim());
    if (host && /^\d+$/.test(port)) {
      return {
        raw: s,
        scheme: 'http',
        proxyRules: `http://${host}:${port}`,
        username,
        password,
      };
    }
  }

  // Handle bare host:port
  const withScheme = s.includes('://') ? s : `http://${s}`;
  try {
    const u = new URL(withScheme);
    const scheme = u.protocol.replace(':', '').toLowerCase();
    const hostPort = `${u.hostname}${u.port ? ':' + u.port : ''}`;
    return {
      raw: s,
      scheme,
      proxyRules: `${scheme}://${hostPort}`,
      username: u.username ? decodeURIComponent(u.username) : '',
      password: u.password ? decodeURIComponent(u.password) : '',
    };
  } catch {
    throw new Error(`Định dạng proxy không hợp lệ: "${s}". Hỗ trợ: host:port, host:port:user:pass, http://user:pass@host:port, socks5://host:port`);
  }
}

/**
 * Parse cookies from either:
 *   1) JSON array (Cookie-Editor / EditThisCookie / Chrome export)
 *   2) Netscape cookies.txt format (tab-separated)
 */
function parseCookies(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('Nội dung cookie trống.');

  // 1. Try JSON array
  if (text.startsWith('[') || text.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new Error(`Cookie JSON không hợp lệ: ${e.message}`);
    }
    const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.cookies) ? parsed.cookies : [parsed]);
    const out = [];
    for (const c of arr) {
      if (!c || !c.name) continue;
      const domain = String(c.domain || '.youtube.com').trim();
      const host = domain.startsWith('.') ? domain.slice(1) : domain;
      const secure = Boolean(c.secure !== undefined ? c.secure : true);
      const cookiePath = String(c.path || '/');
      const details = {
        url: `${secure ? 'https' : 'http'}://${host}${cookiePath}`,
        name: String(c.name),
        value: String(c.value ?? ''),
        domain,
        path: cookiePath,
        secure,
        httpOnly: Boolean(c.httpOnly),
      };
      if (c.expirationDate && Number.isFinite(Number(c.expirationDate))) {
        details.expirationDate = Number(c.expirationDate);
      } else if (c.expires && Number.isFinite(Number(c.expires))) {
        details.expirationDate = Number(c.expires);
      }
      const ss = String(c.sameSite || '').toLowerCase();
      if (ss === 'no_restriction' || ss === 'none') details.sameSite = 'no_restriction';
      else if (ss === 'lax') details.sameSite = 'lax';
      else if (ss === 'strict') details.sameSite = 'strict';
      out.push(details);
    }
    if (!out.length) throw new Error('Không tìm thấy cookie hợp lệ trong JSON.');
    return out;
  }

  // 2. Parse Netscape cookies.txt
  const out = [];
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    let httpOnly = false;
    let body = line;
    if (body.startsWith('#HttpOnly_')) {
      httpOnly = true;
      body = body.slice('#HttpOnly_'.length);
    }
    const parts = body.split('\t');
    if (parts.length < 7) continue;
    const [domainRaw, _sub, cookiePath, secureStr, expStr, name, value] = parts;
    if (!name) continue;
    const domain = domainRaw.trim();
    const host = domain.startsWith('.') ? domain.slice(1) : domain;
    const secure = secureStr.trim().toUpperCase() === 'TRUE';
    const pathVal = cookiePath.trim() || '/';
    const exp = Number(expStr);
    const details = {
      url: `${secure ? 'https' : 'http'}://${host}${pathVal}`,
      name: name.trim(),
      value: value ?? '',
      domain,
      path: pathVal,
      secure,
      httpOnly,
    };
    if (Number.isFinite(exp) && exp > 0) {
      details.expirationDate = exp;
    }
    out.push(details);
  }
  if (!out.length) {
    throw new Error('Không đọc được cookie nào. Hãy dán JSON (Cookie-Editor) hoặc định dạng Netscape cookies.txt.');
  }
  return out;
}

class YouTubeAccountManager {
  constructor({ userDataDir, configureSession } = {}) {
    this.userDataDir = userDataDir;
    this.configureSession = typeof configureSession === 'function' ? configureSession : () => {};
    this.accountsFile = path.join(userDataDir, 'youtube-accounts.json');
    this.accounts = [];
    this.sessions = new Map(); // accountId -> Electron Session
    this.proxyCreds = new Map(); // Electron Session -> { username, password }
    this._loginHookInstalled = false;

    this._load();
    this._installProxyAuthHook();
  }

  _ensureDefaultAccount() {
    if (!this.accounts.some((a) => a.id === DEFAULT_ACCOUNT_ID)) {
      this.accounts.unshift({
        id: DEFAULT_ACCOUNT_ID,
        name: 'Kênh Mặc Định (REV)',
        partition: 'default',
        proxy: '',
        authType: 'login',
        cookiesCount: 0,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        channelName: '',
        channelHandle: '',
        channelId: '',
        channelAvatar: '',
        loginStatus: 'unknown', // 'ok' | 'logged_out' | 'unknown'
        managedChannels: [], // [{ name, handle, avatar, subtitle, active }]
        proxyStatus: null, // { ok, ip, latencyMs, error, checkedAt }
      });
    }
  }

  _load() {
    try {
      if (fs.existsSync(this.accountsFile)) {
        const raw = JSON.parse(fs.readFileSync(this.accountsFile, 'utf8'));
        if (Array.isArray(raw)) {
          this.accounts = raw;
        }
      }
    } catch {
      this.accounts = [];
    }
    this._ensureDefaultAccount();
    this._save();
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.accountsFile), { recursive: true });
      fs.writeFileSync(this.accountsFile, JSON.stringify(this.accounts, null, 2), 'utf8');
    } catch {
      /* ignore */
    }
  }

  _installProxyAuthHook() {
    if (this._loginHookInstalled) return;
    this._loginHookInstalled = true;
    app.on('login', (event, webContents, _details, authInfo, callback) => {
      if (!authInfo || !authInfo.isProxy) return;
      const ses = webContents?.session;
      const creds = ses ? this.proxyCreds.get(ses) : null;
      if (creds && creds.username) {
        event.preventDefault();
        callback(creds.username, creds.password || '');
      }
    });
  }

  list() {
    return this.accounts.map((a) => {
      let proxySummary = 'Direct';
      if (a.proxy) {
        try {
          const p = parseProxy(a.proxy);
          proxySummary = p.username ? `${p.proxyRules} (auth)` : p.proxyRules;
        } catch {
          proxySummary = a.proxy;
        }
      }
      return { ...a, proxySummary };
    });
  }

  get(id) {
    const targetId = id || DEFAULT_ACCOUNT_ID;
    return this.accounts.find((a) => a.id === targetId) || this.accounts.find((a) => a.id === DEFAULT_ACCOUNT_ID);
  }

  async getSession(id) {
    const acc = this.get(id);
    if (!acc) return session.defaultSession;
    if (acc.partition === 'default') {
      const ses = session.defaultSession;
      await this._applyProxyToSession(ses, acc.proxy);
      return ses;
    }
    if (!this.sessions.has(acc.id)) {
      const ses = session.fromPartition(acc.partition);
      this.configureSession(ses);
      this.sessions.set(acc.id, ses);
    }
    const ses = this.sessions.get(acc.id);
    await this._applyProxyToSession(ses, acc.proxy);
    return ses;
  }

  async _applyProxyToSession(ses, rawProxy) {
    const parsed = parseProxy(rawProxy);
    if (!parsed.proxyRules) {
      this.proxyCreds.delete(ses);
      await ses.setProxy({ mode: 'direct' });
      return;
    }
    if (parsed.username) {
      this.proxyCreds.set(ses, { username: parsed.username, password: parsed.password });
    } else {
      this.proxyCreds.delete(ses);
    }
    await ses.setProxy({
      proxyRules: parsed.proxyRules,
      proxyBypassRules: 'localhost,127.0.0.1',
    });
  }

  async add({ name = '', proxy = '' } = {}) {
    const cleanName = String(name || '').trim() || `Kênh ${this.accounts.length + 1} (chưa đồng bộ)`;
    const parsed = parseProxy(proxy);
    const id = `acc-${crypto.randomBytes(4).toString('hex')}`;
    const record = {
      id,
      name: cleanName,
      partition: `persist:yt-${id}`,
      proxy: parsed.raw,
      authType: 'login',
      cookiesCount: 0,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      channelName: '',
      channelHandle: '',
      channelId: '',
      channelAvatar: '',
      loginStatus: 'unknown',
      managedChannels: [],
      proxyStatus: null,
    };
    this.accounts.push(record);
    this._save();
    await this.getSession(id);
    return { id, accounts: this.list() };
  }

  async update(id, { name, proxy } = {}) {
    const acc = this.accounts.find((a) => a.id === id);
    if (!acc) throw new Error(`Không tìm thấy tài khoản: ${id}`);
    if (name !== undefined && String(name).trim()) {
      acc.name = String(name).trim();
    }
    if (proxy !== undefined) {
      const parsed = parseProxy(proxy);
      acc.proxy = parsed.raw;
    }
    acc.updatedAt = nowIso();
    this._save();
    if (acc.partition === 'default' || this.sessions.has(acc.id)) {
      await this.getSession(acc.id);
    }
    return this.list();
  }

  async remove(id) {
    if (id === DEFAULT_ACCOUNT_ID) {
      throw new Error('Không thể xóa tài khoản mặc định của REV Browser.');
    }
    const acc = this.accounts.find((a) => a.id === id);
    if (!acc) return this.list();
    if (this.sessions.has(id)) {
      const ses = this.sessions.get(id);
      this.proxyCreds.delete(ses);
      this.sessions.delete(id);
    }
    this.accounts = this.accounts.filter((a) => a.id !== id);
    this._save();
    return this.list();
  }

  async checkProxy(id) {
    const acc = this.get(id);
    if (!acc) throw new Error(`Không tìm thấy tài khoản: ${id}`);
    const ses = await this.getSession(acc.id);
    const start = Date.now();
    let status;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      const res = await ses.fetch('https://api.ipify.org?format=json', {
        signal: ctrl.signal,
        cache: 'no-store',
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      status = {
        ok: true,
        ip: data.ip || 'OK',
        latencyMs: Date.now() - start,
        error: '',
        checkedAt: nowIso(),
      };
    } catch (err) {
      status = {
        ok: false,
        ip: '',
        latencyMs: Date.now() - start,
        error: err?.name === 'AbortError' ? 'Timeout (12s)' : (err?.message || String(err)),
        checkedAt: nowIso(),
      };
    }
    acc.proxyStatus = status;
    acc.updatedAt = nowIso();
    this._save();
    return { accountId: acc.id, proxyStatus: status, accounts: this.list() };
  }

  async _readManagedChannels(tab) {
    try {
      const channels = await tab.webContents.executeJavaScript(
        `new Promise(async (resolve) => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const avatarBtn = document.querySelector('#avatar-btn, ytcp-header #avatar-btn, button[aria-label*="Account" i]');
          if (!avatarBtn) return resolve([]);
          avatarBtn.click();
          await sleep(1000);
          // Find "Switch account" / "Chuyển đổi tài khoản"
          const items = Array.from(document.querySelectorAll('tp-yt-paper-item, ytd-compact-link-renderer, ytcp-compact-link-renderer, a, button'));
          const switchBtn = items.find((el) => /switch account|chuyển đổi tài khoản/i.test((el.innerText || '').trim()));
          if (switchBtn) {
            switchBtn.click();
            await sleep(1100);
          }
          // Scrape all account rows in the Accounts switcher popup
          const rows = Array.from(document.querySelectorAll('ytd-account-item-renderer, ytcp-account-item-renderer, tp-yt-paper-icon-item, ytd-active-account-header-renderer'));
          const out = [];
          const seen = new Set();
          for (const r of rows) {
            const txt = (r.innerText || '').trim();
            if (!txt || txt.length > 200) continue;
            if (/add account|sign out|thêm tài khoản|đăng xuất|youtube studio|switch account/i.test(txt)) continue;
            const lines = txt.split(/\\n+/).map((s) => s.trim()).filter(Boolean);
            if (!lines.length) continue;
            const name = lines[0];
            if (seen.has(name)) continue;
            seen.add(name);
            const handle = lines.find((l) => l.startsWith('@')) || '';
            const subtitle = lines.filter((l) => l !== name && l !== handle).join(' · ');
            const img = r.querySelector('img');
            const avatar = img && img.src ? img.src : '';
            const active = Boolean(r.querySelector('yt-icon[icon="check"], #check-icon, [aria-selected="true"]') || /\\u2713/.test(txt) || r.hasAttribute('selected'));
            out.push({ name, handle, avatar, subtitle, active });
          }
          // Close the popup cleanly with Escape
          document.body.click();
          await sleep(200);
          resolve(out);
        })()`,
        true
      );
      return Array.isArray(channels) ? channels : [];
    } catch {
      return [];
    }
  }

  async recheckAccount(id, tabManager) {
    const acc = this.get(id);
    if (!acc) throw new Error(`Không tìm thấy tài khoản: ${id}`);
    // 1. Check proxy / internet connectivity
    await this.checkProxy(acc.id).catch(() => {});
    // 2. Check YouTube Studio login + real channel name + avatar + managed Brand/Editor channels
    let info = null;
    try {
      const syncRes = await this.syncChannelInfo(acc.id, tabManager, { listManaged: true });
      info = syncRes.info;
      acc.loginStatus = 'ok';
    } catch (err) {
      acc.loginStatus = 'logged_out';
      acc.updatedAt = nowIso();
      this._save();
      return {
        accountId: acc.id,
        loginStatus: 'logged_out',
        proxyStatus: acc.proxyStatus,
        error: err?.message || String(err),
        accounts: this.list(),
      };
    }
    this._save();
    return {
      accountId: acc.id,
      loginStatus: 'ok',
      proxyStatus: acc.proxyStatus,
      info,
      accounts: this.list(),
    };
  }

  async switchChannel(id, targetName, tabManager) {
    const acc = this.get(id);
    if (!acc) throw new Error(`Không tìm thấy tài khoản: ${id}`);
    if (!tabManager) throw new Error('TabManager unavailable');
    const cleanTarget = String(targetName || '').trim();
    if (!cleanTarget) throw new Error('Chưa chọn tên kênh cần chuyển.');

    let tab = null;
    for (const t of tabManager.tabs.values()) {
      const tAcc = t.accountId || DEFAULT_ACCOUNT_ID;
      if ((t.url || '').includes('studio.youtube.com') && t.profile === 'account' && tAcc === acc.id) {
        tab = t;
        break;
      }
    }
    if (!tab) {
      const ses = await this.getSession(acc.id);
      const created = tabManager.createTab('https://studio.youtube.com', {
        activate: true,
        profile: 'account',
        customSession: ses,
        accountId: acc.id,
      });
      tab = tabManager.tabs.get(created.id);
      await new Promise((r) => setTimeout(r, 2500));
    } else {
      tabManager.switchTab(tab.id);
    }

    const clicked = await tab.webContents.executeJavaScript(
      `new Promise(async (resolve) => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const avatarBtn = document.querySelector('#avatar-btn, ytcp-header #avatar-btn, button[aria-label*="Account" i]');
        if (!avatarBtn) return resolve({ ok: false, reason: 'no_avatar_btn' });
        avatarBtn.click();
        await sleep(600);
        const items = Array.from(document.querySelectorAll('tp-yt-paper-item, ytd-compact-link-renderer, a, button'));
        const switchBtn = items.find((el) => /switch account|chuyển đổi tài khoản/i.test((el.innerText || '').trim()));
        if (switchBtn) {
          switchBtn.click();
          await sleep(800);
        }
        const target = ${JSON.stringify(cleanTarget.toLowerCase())};
        const rows = Array.from(document.querySelectorAll('ytd-account-item-renderer, ytcp-account-item-renderer, tp-yt-paper-icon-item'));
        const match = rows.find((r) => (r.innerText || '').toLowerCase().includes(target));
        if (!match) {
          document.body.click();
          return resolve({ ok: false, reason: 'channel_not_found' });
        }
        match.click();
        resolve({ ok: true });
      })()`,
      true
    );

    if (!clicked?.ok) {
      throw new Error(`Không tìm thấy kênh "${cleanTarget}" trong danh sách chuyển đổi của tài khoản Google này.`);
    }

    await new Promise((r) => setTimeout(r, 3800));
    const synced = await this.syncChannelInfo(acc.id, tabManager, { listManaged: true });
    return { accountId: acc.id, switchedTo: cleanTarget, info: synced.info, accounts: this.list() };
  }

  async syncChannelInfo(id, tabManager, { listManaged = false } = {}) {
    const acc = this.get(id);
    if (!acc) throw new Error(`Không tìm thấy tài khoản: ${id}`);
    if (!tabManager) throw new Error('TabManager unavailable');

    // Find existing studio tab for this account, or open one
    let tab = null;
    for (const t of tabManager.tabs.values()) {
      const tAcc = t.accountId || DEFAULT_ACCOUNT_ID;
      if ((t.url || '').includes('studio.youtube.com') && t.profile === 'account' && tAcc === acc.id) {
        tab = t;
        break;
      }
    }
    if (!tab) {
      const ses = await this.getSession(acc.id);
      const created = tabManager.createTab('https://studio.youtube.com', {
        activate: false,
        profile: 'account',
        customSession: ses,
        accountId: acc.id,
      });
      tab = tabManager.tabs.get(created.id);
    }

    // Wait briefly for Studio to finish loading
    const start = Date.now();
    while (Date.now() - start < 20000) {
      if (tab.webContents.isDestroyed()) break;
      const u = tab.webContents.getURL() || '';
      if (!tab.webContents.isLoading() && (u.includes('studio.youtube.com/channel/') || u.includes('accounts.google.com'))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    await new Promise((r) => setTimeout(r, 1200));

    const url = tab.webContents.getURL() || '';
    if (url.includes('accounts.google.com') || url.includes('ServiceLogin')) {
      acc.loginStatus = 'logged_out';
      acc.authType = 'login';
      acc.cookiesCount = 0;
      acc.updatedAt = nowIso();
      this._save();
      throw new Error(`Tài khoản "${acc.name}" chưa đăng nhập Google. Hãy bấm "Mở kênh" để đăng nhập hoặc dán Cookie mới.`);
    }

    const info = await tab.webContents.executeJavaScript(
      `(() => {
        const m = location.href.match(/\\/channel\\/(UC[A-Za-z0-9_-]+)/);
        const channelId = m ? m[1] : '';
        const nameEl = document.querySelector('#entity-name, ytcp-navigation-drawer #entity-name, #channel-title, [id="entity-name"]');
        let channelName = nameEl ? (nameEl.innerText || '').trim() : '';
        if (!channelName) {
          const title = (document.title || '').replace(/\\s*-\\s*YouTube Studio$/i, '').trim();
          if (title && title.toLowerCase() !== 'channel dashboard' && title.toLowerCase() !== 'youtube studio') {
            channelName = title;
          }
        }
        const handleEl = document.querySelector('#channel-handle, .channel-handle');
        const channelHandle = handleEl ? (handleEl.innerText || '').trim() : '';
        // Grab real YouTube channel avatar
        const avatarEl = document.querySelector('#entity-avatar img, #avatar-btn img, ytcp-navigation-drawer yt-img-shadow img, img[src*="yt3.ggpht.com"], img[src*="yt3.googleusercontent.com"], img[src*="lh3.googleusercontent.com"]');
        const channelAvatar = avatarEl && avatarEl.src ? avatarEl.src : '';
        return { channelId, channelName, channelHandle, channelAvatar, url: location.href };
      })()`,
      true
    );

    if (info.channelId) acc.channelId = info.channelId;
    if (info.channelHandle) acc.channelHandle = info.channelHandle;
    if (info.channelAvatar) acc.channelAvatar = info.channelAvatar;
    if (info.channelName) {
      acc.channelName = info.channelName;
      acc.name = info.channelName; // Auto-sync display name to the REAL YouTube channel name!
    }
    acc.loginStatus = 'ok';
    if (listManaged) {
      const managed = await this._readManagedChannels(tab);
      if (managed.length > 0) {
        acc.managedChannels = managed;
      }
    }
    acc.updatedAt = nowIso();
    this._save();
    return { accountId: acc.id, info, accounts: this.list() };
  }

  async importCookies(id, rawCookies) {
    const acc = this.get(id);
    if (!acc) throw new Error(`Không tìm thấy tài khoản: ${id}`);
    const cookies = parseCookies(rawCookies);
    const ses = await this.getSession(acc.id);
    let ok = 0;
    let fail = 0;
    const errors = [];
    for (const c of cookies) {
      try {
        await ses.cookies.set(c);
        ok++;
      } catch (e) {
        fail++;
        if (errors.length < 3) errors.push(`${c.name}: ${e.message}`);
      }
    }
    await ses.cookies.flushStore().catch(() => {});
    acc.authType = 'cookie';
    acc.cookiesCount = ok;
    acc.updatedAt = nowIso();
    this._save();
    return {
      accountId: acc.id,
      accountName: acc.name,
      imported: ok,
      failed: fail,
      sampleErrors: errors,
      accounts: this.list(),
    };
  }
}

module.exports = { YouTubeAccountManager, DEFAULT_ACCOUNT_ID, parseProxy, parseCookies };
