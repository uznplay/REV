'use strict';

/**
 * Isolated multi-slot Electron BrowserWindow driver for Muse (Meta AI).
 *
 * Key architecture:
 *  - Each account owns ONE persistent Electron session partition (`persist:muse_<id>`)
 *    and dedicated proxy configuration.
 *  - Each concurrent thread on that account acquires its OWN independent BrowserWindow
 *    slot from the account's slot pool, so `img_threads > 1` / `vid_threads > 1` run
 *    in true parallel with ZERO DOM/chat collisions.
 *  - Includes:
 *    - Verified HTTPS origin & account-center detour detection/escape
 *    - `watchHold`: auto-detects when user completes login in the login window
 *    - `waitIdle`: waits for generation spinner/stop-button to settle before finalizing
 *    - Pre-send media snapshot (never re-downloads old media)
 *    - Auto-approve confirmation buttons
 *    - Reply classification + automatic in-thread nudge loop
 *    - `dumpControls`: live DOM control inspector for diagnosing selector updates
 *    - Idle slot reaper & unique output filenames
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
try { require('dns').setDefaultResultOrder('ipv4first'); } catch {}
const {
  DEFAULT_APP_URL,
  APPROVE_LABEL_RE,
  isMuseOrigin,
  isAccountDetour,
  detourWhere,
  loadSelectors,
  classifyReply,
  nudgeText,
  sanitizeFilename,
  extractVerificationCodes,
  extractVerificationCode,
  summarizeSubscription,
} = require('./muse-logic');

const BAD_MEDIA_URL_RE = /avatar|profile_pic|mascot|idle|emoji|icon|hatch[-_]avatar|static\/media|_next\/static|hero-platforms|muse\.ai\/images\//i;

function getElectron() {
  try {
    return require('electron');
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function uniqueOutputPath(baseDir, stem, ext) {
  const safeStem = sanitizeFilename(stem, 'muse');
  const cleanExt = String(ext || 'png').replace(/^\./, '').toLowerCase() || 'png';
  let candidate = path.join(baseDir, `${safeStem}.${cleanExt}`);
  let n = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(baseDir, `${safeStem}_${n}.${cleanExt}`);
    n += 1;
  }
  return candidate;
}

class MuseBrowserDriver {
  constructor({ store, log, prepareNetwork }) {
    this.store = store;
    this.log = log || (() => { });
    this.prepareNetwork = prepareNetwork || null;
    /**
     * Map<accountId, Array<{ slotId: string, win: any, busy: boolean, lastUsed: number, held: boolean, proxyId: string|null }>>
     */
    this.pools = new Map();
    /** @type {Map<string, NodeJS.Timeout>} */
    this.holdWatchers = new Map();
    /** @type {Map<number, { vids: string[], imgs: string[] }>} */
    this._netMediaByWcId = new Map();
    /** @type {Map<string, Array<{ ts: string, slotId: string, level: string, message: string, sourceId: string, line: number }>>} */
    this._consoleLogsByAccount = new Map();
    /** @type {Map<string, Set<string>>} */
    this._seenMediaKeysByAccount = new Map();
    /** @type {Map<string, Set<string>>} */
    this._seenMediaHashesByAccount = new Map();
    /** @type {WeakMap<object, { username: string, password: string }>} */
    this._proxyCredsBySes = new WeakMap();
    this._appLoginHooked = false;
    this._slotSeq = 0;
  }

  _getPool(accountId) {
    const key = String(accountId);
    if (!this.pools.has(key)) this.pools.set(key, []);
    const alive = this.pools.get(key).filter((s) => s.win && !s.win.isDestroyed());
    this.pools.set(key, alive);
    return alive;
  }

  getSlotStats() {
    const out = {};
    for (const [accId, list] of this.pools.entries()) {
      const alive = list.filter((s) => s.win && !s.win.isDestroyed());
      out[accId] = {
        total: alive.length,
        busy: alive.filter((s) => s.busy).length,
        held: alive.filter((s) => s.held).length,
      };
    }
    return out;
  }

  _ensureAppLoginHook(electron) {
    if (this._appLoginHooked || !electron?.app) return;
    this._appLoginHooked = true;
    electron.app.on('login', (event, webContents, _details, authInfo, callback) => {
      if (!authInfo || !authInfo.isProxy) return;
      const ses = webContents?.session;
      const creds = ses ? this._proxyCredsBySes.get(ses) : null;
      if (creds && creds.username) {
        event.preventDefault();
        callback(creds.username, creds.password || '');
      }
    });
  }

  async _configureProxy(ses, proxy) {
    const electron = getElectron();
    this._ensureAppLoginHook(electron);
    if (!proxy) {
      this._proxyCredsBySes.delete(ses);
      await ses.setProxy({ mode: 'direct' });
      try { await ses.closeAllConnections(); } catch { /* ignore */ }
      return;
    }
    if (proxy.username) {
      this._proxyCredsBySes.set(ses, { username: proxy.username, password: proxy.password || '' });
    } else {
      this._proxyCredsBySes.delete(ses);
    }
    const scheme = String(proxy.scheme || 'http').toLowerCase();
    const rules = scheme.startsWith('socks')
      ? `${scheme}://${proxy.host}:${proxy.port}`
      : `http=${proxy.host}:${proxy.port};https=${proxy.host}:${proxy.port}`;
    await ses.setProxy({ proxyRules: rules });
    try { await ses.closeAllConnections(); } catch { /* ignore */ }
  }

  async checkSlotIp(account) {
    const slot = await this.acquireSlot(account, { visible: false });
    try {
      await slot.win.loadURL('https://api.ipify.org?format=json');
      const txt = await this._eval(slot.win, 'document.body?.innerText || ""').catch(() => '');
      const m = String(txt).match(/"ip"\s*:\s*"([^"]+)"/);
      return { ok: Boolean(m), ip: m ? m[1] : '', raw: txt };
    } finally {
      this.releaseSlot(account.id, slot);
    }
  }

  async _createSlot(account, { visible = false, held = false } = {}) {
    const electron = getElectron();
    if (!electron || !electron.BrowserWindow || !electron.session) {
      throw new Error('Muse Browser Driver yêu cầu chạy bên trong REV Browser (Electron).');
    }

    if (this.prepareNetwork) {
      await this.prepareNetwork(account);
    }

    const settings = this.store.getSettings();
    const proxy = this.store.hasHealthyProxy(account) ? this.store.getProxy(account.proxy_id) : null;
    const effectiveProxyKey = proxy ? proxy.id : '__hma_direct__';
    const vis = visible ? 'visible' : (settings.browser_visibility || 'offscreen');
    const partition = account.partition || `persist:muse_${account.id}`;
    const ses = electron.session.fromPartition(partition);
    await this._configureProxy(ses, proxy);

    const isOffscreen = vis === 'offscreen' && !held;
    const winOpts = {
      width: isOffscreen ? 1024 : 1280,
      height: isOffscreen ? 680 : 860,
      show: vis === 'visible' || held,
      frame: true,
      minimizable: true,
      maximizable: true,
      closable: true,
      skipTaskbar: isOffscreen,
      title: `Muse — ${account.name}`,
      backgroundColor: '#0b0f17',
      webPreferences: {
        partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        enableWebSQL: false,
        backgroundThrottling: false,
      },
    };
    if (isOffscreen) {
      winOpts.x = -3200;
      winOpts.y = -3200;
      winOpts.show = false;
    }

    const win = new electron.BrowserWindow(winOpts);
    win.setMenuBarVisibility(false);
    win.webContents.setAudioMuted(true);
    if (isOffscreen) {
      // Keep window rendered offscreen via showInactive() so Chromium computes full layout
      // (avoiding getBoundingClientRect()={0,0,0,0} / offsetParent=null bugs on React/Tailwind buttons!)
      try { win.setSkipTaskbar(true); win.showInactive(); } catch {}
    }
    // Pressing X hides the slot window back to background instead of destroying the live BrowserWindow!
    // Always allow close when the app itself is quitting so REV 2 never leaves zombie processes.
    win.on('close', (e) => {
      if (!win.__forceClose && !global.__revIsQuitting) {
        e.preventDefault();
        try {
          win.setPosition(-3200, -3200);
          win.hide();
        } catch { }
      }
    });

    // Lightweight resource filter per partition + Network media sniffer per webContentsId
    if (!ses.__museSlimFilterAttached) {
      ses.__museSlimFilterAttached = true;
      try {
        ses.webRequest.onBeforeRequest(
          { urls: ['*://*/*'] },
          (details, cb) => {
            if (ses.__museAllowAllRequests) return cb({});
            const u = String(details.url || '');
            const rt = String(details.resourceType || '');
            if (rt === 'font' || /\.(?:woff2?|ttf)(?:\?|$)/i.test(u) || /\/(?:tr|logging|telemetry)(?:\/|\?|$)/i.test(u)) {
              return cb({ cancel: true });
            }
            if (ses.__museSlimLogin && (rt === 'image' || rt === 'media')) {
              return cb({ cancel: true });
            }
            return cb({});
          }
        );
      } catch { /* ignore */ }
    }
    if (!ses.__museMediaSnifferAttached) {
      ses.__museMediaSnifferAttached = true;
      try {
        ses.webRequest.onCompleted({ urls: ['https://*/*'] }, (details) => {
          if (!details || !details.webContentsId) return;
          if (details.statusCode < 200 || details.statusCode >= 400) return;
          const u = String(details.url || '');
          if (!u || BAD_MEDIA_URL_RE.test(u)) return;
          const ct = String(details.responseHeaders?.['content-type'] || details.responseHeaders?.['Content-Type'] || '').toLowerCase();
          const len = Number(details.responseHeaders?.['content-length'] || details.responseHeaders?.['Content-Length'] || 0);
          const isVideo = ct.includes('video/mp4') || ct.includes('video/webm') || /\.mp4(\?|$)/i.test(u);
          const isLargeImage = ct.startsWith('image/') && !ct.includes('svg') && len >= 120000;
          // Ignore tiny UI/mascot video blobs (< 50KB) when Content-Length header is present
          if (isVideo && len > 0 && len < 50000) return;
          if (!isVideo && !isLargeImage) return;
          let bucket = this._netMediaByWcId.get(details.webContentsId);
          if (!bucket) {
            bucket = { vids: [], imgs: [] };
            this._netMediaByWcId.set(details.webContentsId, bucket);
          }
          if (isVideo && !bucket.vids.includes(u)) bucket.vids.push(u);
          if (isLargeImage && !bucket.imgs.includes(u)) bucket.imgs.push(u);
        });
      } catch { /* ignore */ }
    }

    win.webContents.on('login', (event, _req, authInfo, callback) => {
      if (authInfo && authInfo.isProxy && proxy && proxy.username) {
        event.preventDefault();
        callback(proxy.username, proxy.password || '');
      }
    });

    this._slotSeq += 1;
    const slot = {
      slotId: `slot_${this._slotSeq}`,
      win,
      busy: false,
      lastUsed: Date.now(),
      held: Boolean(held),
      proxyId: effectiveProxyKey,
    };

    // Capture per-account browser console logs so MCP agents can debug live Muse slots
    win.webContents.on('console-message', (_event, level, message, line, sourceId) => {
      const accKey = String(account.id);
      if (!this._consoleLogsByAccount.has(accKey)) this._consoleLogsByAccount.set(accKey, []);
      const bucket = this._consoleLogsByAccount.get(accKey);
      const lvlName = ['verbose', 'info', 'warn', 'error'][Number(level)] || String(level);
      bucket.push({
        ts: new Date().toISOString(),
        slotId: slot.slotId,
        level: lvlName,
        message: String(message || '').slice(0, 600),
        sourceId: String(sourceId || '').slice(0, 200),
        line: Number(line) || 0,
      });
      if (bucket.length > 200) bucket.splice(0, bucket.length - 200);
    });

    const pool = this._getPool(account.id);
    pool.push(slot);

    const wcId = win.webContents.id;
    win.on('closed', () => {
      this._netMediaByWcId.delete(wcId);
      const cur = this.pools.get(String(account.id));
      if (cur) {
        this.pools.set(
          String(account.id),
          cur.filter((s) => s.slotId !== slot.slotId)
        );
      }
    });

    this.log('info', `[${account.name}] Mở luồng trình duyệt ${slot.slotId} (${vis}${proxy ? `, proxy ${proxy.name}` : ', 🍁 HMA Canada'})`);
    return slot;
  }

  async acquireSlot(account, { visible = false, held = false } = {}) {
    if (this.prepareNetwork) {
      await this.prepareNetwork(account);
    }
    const pool = this._getPool(account.id);
    const settings = this.store.getSettings();
    const proxy = this.store.hasHealthyProxy(account) ? this.store.getProxy(account.proxy_id) : null;
    const effectiveProxyKey = proxy ? proxy.id : '__hma_direct__';
    const vis = visible ? 'visible' : (settings.browser_visibility || 'offscreen');

    // Reuse an idle, non-held slot first
    let slot = held
      ? pool.find((s) => s.held) || pool.find((s) => !s.busy)
      : pool.find((s) => !s.busy && !s.held);

    if (slot) {
      slot.busy = !held;
      slot.lastUsed = Date.now();
      if (held) slot.held = true;
      if (slot.proxyId !== effectiveProxyKey) {
        await this._configureProxy(slot.win.webContents.session, proxy);
        slot.proxyId = effectiveProxyKey;
      }
      this._applyVisibility(slot.win, vis, slot.held);
      return slot;
    }

    slot = await this._createSlot(account, { visible, held });
    slot.busy = !held;
    return slot;
  }

  releaseSlot(accountId, slot) {
    if (!slot) return;
    slot.busy = false;
    slot.lastUsed = Date.now();
    // Ensure slot is still tracked
    this._getPool(accountId);
  }

  _applyVisibility(win, vis, held = false) {
    if (!win || win.isDestroyed()) return;
    if (vis === 'visible' || held) {
      try { win.setSkipTaskbar(false); } catch {}
      const [x, y] = win.getPosition();
      if (x < -1000 || y < -1000) win.center();
      win.show();
      win.focus();
    } else if (vis === 'offscreen') {
      try {
        win.setSkipTaskbar(true);
        win.setPosition(-3200, -3200);
        win.showInactive();
      } catch {}
    } else {
      win.hide();
    }
  }

  applyVisibilityAll(vis) {
    for (const pool of this.pools.values()) {
      for (const s of pool) {
        if (!s.held && s.win && !s.win.isDestroyed()) {
          this._applyVisibility(s.win, vis, false);
        }
      }
    }
  }

  releaseHold(accountId) {
    const key = String(accountId);
    const watcher = this.holdWatchers.get(key);
    if (watcher) {
      clearInterval(watcher);
      this.holdWatchers.delete(key);
    }
    for (const s of this._getPool(key)) {
      s.held = false;
      s.lastUsed = Date.now();
    }
  }

  closeAccount(accountId) {
    const key = String(accountId);
    this.releaseHold(key);
    for (const s of this._getPool(key)) {
      if (s.win && !s.win.isDestroyed()) {
        try { s.win.__forceClose = true; s.win.destroy(); } catch { }
      }
    }
    this.pools.delete(key);
  }

  async purgeAccountPartition(account) {
    if (!account) return;
    this.closeAccount(account.id);
    const electron = getElectron();
    if (!electron || !electron.session) return;
    try {
      const partition = account.partition || `persist:muse_${account.id}`;
      const ses = electron.session.fromPartition(partition);
      await ses.clearStorageData();
      await ses.clearCache();
    } catch {
      // Ignore partition cleanup errors if Electron is shutting down
    }
  }

  _handleDetourStatus(account, detourKind, url = '') {
    if (detourKind === 'checkpoint') {
      const res = this.store.markAccountCheckpointed(account.id, url);
      if (res?.proxyQuarantined) {
        this.log(
          'error',
          `[${account.name}] Dính Checkpoint lần 2 trên cùng Proxy → đã tạm khóa Proxy bẩn 30 phút và sơ tán TK còn lại!`
        );
      } else {
        this.log(
          'warn',
          `[${account.name}] Dính Checkpoint — đã thu hồi suất Proxy${res?.promoted ? ` và tự đôn ${res.promoted} TK dự phòng vào thế chỗ` : ''}.`
        );
      }
      return 'checkpoint';
    }
    if (detourKind === 'login') {
      this.store.updateAccount(account.id, { cookie_status: 'logged_out' });
      return 'logged_out';
    }
    return null;
  }

  closeAll() {
    for (const id of [...this.pools.keys()]) {
      this.closeAccount(id);
    }
  }

  reapIdle(closeIdleMinutes = 5) {
    const mins = Number(closeIdleMinutes) || 0;
    if (mins <= 0) return 0;
    const cutoff = Date.now() - mins * 60 * 1000;
    let closed = 0;
    for (const [accId, list] of [...this.pools.entries()]) {
      const keep = [];
      for (const s of list) {
        if (!s.win || s.win.isDestroyed()) continue;
        if (!s.busy && !s.held && s.lastUsed < cutoff) {
          const acc = this.store.getAccount(accId);
          this.log('info', `[${acc?.name || accId}] Đóng luồng rảnh ${s.slotId} (${mins} phút)`);
          try { s.win.__forceClose = true; s.win.destroy(); } catch { }
          closed += 1;
        } else {
          keep.push(s);
        }
      }
      this.pools.set(accId, keep);
    }
    return closed;
  }

  async _eval(win, js) {
    if (!win || win.isDestroyed()) throw new Error('Browser window closed');
    return win.webContents.executeJavaScript(js, true);
  }

  async _isLoggedOutLanding(win) {
    if (!win || win.isDestroyed()) return false;
    return this._eval(
      win,
      `(() => {
        const hasComposer = Boolean(document.querySelector('textarea, [contenteditable="true"][role="textbox"], [data-testid*="composer"] textarea, [data-testid*="chat-input"]'));
        if (hasComposer) return false;
        const loginInput = document.querySelector('input[placeholder*="Số di động hoặc email" i], input[aria-label*="Số di động hoặc email" i], input[placeholder*="Mobile number or email" i], input[aria-label*="Mobile number or email" i], input[placeholder*="email" i][type="text"]');
        const bodyTxt = (document.body?.innerText || '').slice(0, 1200);
        const hasLoginHeading = /đăng nhập hoặc tạo tài khoản|log in or sign up|sign in to continue|your personal ai agent from meta/i.test(bodyTxt);
        return Boolean(loginInput && hasLoginHeading);
      })()`
    ).catch(() => false);
  }

  async _ensureLayoutPainted(win, selector = null) {
    if (!win || win.isDestroyed()) return false;
    for (let i = 0; i < 16; i += 1) {
      const state = await this._eval(
        win,
        `(() => {
          const sel = ${JSON.stringify(selector)};
          const list = sel ? [...document.querySelectorAll(sel)] : [...document.querySelectorAll('textarea, [contenteditable="true"], button')];
          if (list.some((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })) {
            return 'ready';
          }
          const hasLoginInput = Boolean(document.querySelector('input[placeholder*="Số di động hoặc email" i], input[aria-label*="Số di động hoặc email" i], input[placeholder*="Mobile number or email" i], input[aria-label*="Mobile number or email" i]'));
          const bodyTxt = (document.body?.innerText || '').slice(0, 800);
          if (hasLoginInput && /đăng nhập hoặc tạo tài khoản|log in or sign up/i.test(bodyTxt)) return 'logged_out';
          return 'waiting';
        })()`
      ).catch(() => 'waiting');
      if (state === 'ready') return true;
      if (state === 'logged_out') return false;
      if (i === 1 || i === 4) {
        try {
          const [x, y] = win.getPosition();
          if (x < -1000 || y < -1000) {
            win.setSkipTaskbar(true);
            win.setBounds({ x: -3200, y: -3200, width: 1280, height: 860 });
            win.showInactive();
          }
        } catch {}
      }
      await sleep(500);
    }
    return false;
  }

  async _loadUrlWithTimeout(win, url, timeoutMs = 35000) {
    let navTimer = null;
    try {
      return await Promise.race([
        win.loadURL(url),
        new Promise((_, reject) => {
          navTimer = setTimeout(() => {
            try { win.webContents.stop(); } catch {}
            reject(new Error(`ERR_TIMED_OUT loading '${url}' (${Math.round(timeoutMs / 1000)}s)`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (navTimer) clearTimeout(navTimer);
    }
  }

  async _gotoMuse(win, appUrl = DEFAULT_APP_URL) {
    const target = isMuseOrigin(appUrl, appUrl) ? appUrl : DEFAULT_APP_URL;
    await this._loadUrlWithTimeout(win, target, 35000);
    await sleep(1800);
    const cur = win.webContents.getURL();
    if (isAccountDetour(cur)) {
      return { ok: false, detour: detourWhere(cur), url: cur };
    }
    await this._ensureLayoutPainted(win, 'textarea, [contenteditable="true"]');
    if (await this._isLoggedOutLanding(win)) {
      return { ok: false, detour: 'login', url: cur };
    }
    return { ok: true, url: cur };
  }

  async _countMetaCookies(account) {
    const electron = getElectron();
    if (!electron || !electron.session) return 0;
    const partition = account.partition || `persist:muse_${account.id}`;
    const ses = electron.session.fromPartition(partition);
    await ses.cookies.flushStore().catch(() => { });
    const all = await ses.cookies.get({});
    return all.filter((c) => /meta\.ai|meta\.com|muse\.ai|facebook\.com/i.test(c.domain || '')).length;
  }

  _startHoldWatcher(account, slot) {
    const key = String(account.id);
    if (this.holdWatchers.has(key)) {
      clearInterval(this.holdWatchers.get(key));
    }
    const timer = setInterval(async () => {
      if (!slot.win || slot.win.isDestroyed()) {
        clearInterval(timer);
        this.holdWatchers.delete(key);
        return;
      }
      try {
        const settings = this.store.getSettings();
        const cur = slot.win.webContents.getURL();
        if (!isMuseOrigin(cur, settings.app_url) || isAccountDetour(cur)) return;
        const selectors = loadSelectors(settings.selectors);
        const hasComposer = await this._eval(
          slot.win,
          `Boolean(document.querySelector(${JSON.stringify(selectors.composer)}))`
        ).catch(() => false);
        if (hasComposer) {
          const cnt = await this._countMetaCookies(account);
          if (cnt > 0) {
            this.store.updateAccount(account.id, {
              cookie_status: 'ok',
              cookie_count: cnt,
              cookie_checked_at: new Date().toISOString(),
            });
            this.log('success', `[${account.name}] Phát hiện đăng nhập thành công (${cnt} cookie) — sẵn sàng chạy.`);
            clearInterval(timer);
            this.holdWatchers.delete(key);
          }
        }
      } catch {
        // Ignore transient navigation errors while user logs in.
      }
    }, 3000);
    if (timer.unref) timer.unref();
    this.holdWatchers.set(key, timer);
  }

  /**
   * Read rendered text from a web mailbox URL (works for JSON mailbox APIs, static HTML, and JS/SPA mailboxes).
   */
  async _readMailboxText(mailboxUrl, { sinceMs = 0 } = {}) {
    // 0) Direct JSON API support for gndaihub.site-style mailboxes (?email=...)
    try {
      const u = new URL(mailboxUrl);
      const emailParam = u.searchParams.get('email');
      if (emailParam && /\/mailbox/i.test(u.pathname)) {
        const apiListUrl = `${u.origin}/api/mailbox/messages?email=${encodeURIComponent(emailParam)}`;
        const res = await fetch(apiListUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36' },
        });
        if (res.ok) {
          const data = await res.json();
          let msgs = Array.isArray(data?.messages) ? data.messages : (Array.isArray(data) ? data : []);
          if (sinceMs > 0) {
            msgs = msgs.filter((m) => !m.receivedAt || Date.parse(m.receivedAt) >= sinceMs);
          }
          if (msgs.length > 0) {
            const chunks = [];
            for (const m of msgs.slice(0, 5)) {
              chunks.push(m.otp ? `OTP code ${m.otp}` : '', m.subject || '', m.preview || '', m.text || '', m.html || '', m.body || '', m.snippet || '');
              if (m.id && !m.otp && !m.text && !m.html && !m.body) {
                try {
                  const detailRes = await fetch(`${u.origin}/api/mailbox/messages/${encodeURIComponent(m.id)}`);
                  if (detailRes.ok) {
                    const detail = await detailRes.json();
                    const msgObj = detail?.message || detail;
                    chunks.push(msgObj?.subject || '', msgObj?.text || '', msgObj?.html || '', msgObj?.body || '');
                  }
                } catch { }
              }
            }
            const joined = chunks.filter(Boolean).join('\n');
            if (joined.trim()) return joined;
          }
          // When JSON mailbox API succeeded but has no new messages yet, return empty so we don't spin BrowserWindow
          return '';
        }
      }
    } catch {
      // Fall through to HTML/SPA readers
    }

    // 1) Try fast HTTP fetch first (only use if it already contains OTP-like digits)
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8000);
      const res = await fetch(mailboxUrl, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36' },
      });
      clearTimeout(t);
      if (res.ok) {
        const html = await res.text();
        if (extractVerificationCodes(html).length > 0 && !/loading|__next_error__/i.test(html.slice(0, 400))) {
          return html;
        }
      }
    } catch {
      // Fall through to hidden BrowserWindow for JS-rendered mailboxes.
    }

    // 2) Fallback: hidden ephemeral Electron BrowserWindow to render JS mailbox UI
    const electron = getElectron();
    if (!electron || !electron.BrowserWindow) return '';
    const win = new electron.BrowserWindow({
      width: 1000,
      height: 700,
      show: false,
      webPreferences: {
        partition: 'temp:muse_mailbox_reader',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    try {
      await win.loadURL(mailboxUrl);
      await sleep(3200);
      // Click any obvious "Refresh" / "Reload" button or newest email row if present
      const text = await win.webContents.executeJavaScript(`(() => {
        const bodyText = document.body ? document.body.innerText : '';
        return bodyText;
      })()`, true);
      if (extractVerificationCodes(text).length > 0) return text;
      // Try clicking the first email item matching Meta/Facebook/code/verification if inbox lists rows
      await win.webContents.executeJavaScript(`(() => {
        const candidates = [...document.querySelectorAll('a, tr, li, div[role="button"], button')]
          .filter((el) => el.offsetParent !== null && /meta|facebook|muse|code|verify|xác nhận|otp/i.test(el.innerText || ''));
        if (candidates.length) candidates[0].click();
      })()`, true).catch(() => { });
      await sleep(1800);
      return await win.webContents.executeJavaScript(`document.body ? document.body.innerText : ''`, true);
    } catch {
      return '';
    } finally {
      try { if (!win.isDestroyed()) win.destroy(); } catch { }
    }
  }

  async waitForMailboxCode(mailboxUrl, { timeoutMs = 120000, pollMs = 5000, ignoreCodes = new Set(), sinceMs = 0, isAborted } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (isAborted?.()) throw new Error('Đã dừng bởi người dùng');
      const text = await this._readMailboxText(mailboxUrl, { sinceMs });
      const code = extractVerificationCode(text, ignoreCodes);
      if (code) return code;
      await sleep(pollMs);
    }
    throw new Error('Hết thời gian chờ mã xác nhận từ mailbox.');
  }

  async _detectCaptcha(win) {
    return this._eval(
      win,
      `Boolean(
        document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], iframe[src*="captcha"], [data-sitekey]') ||
        /verify you are human|i am not a robot|security check|kiểm tra bảo mật/i.test((document.body?.innerText || '').slice(0, 2000))
      )`
    ).catch(() => false);
  }

  async _fastFetchMailbox(mailboxUrl) {
    try {
      const u = new URL(mailboxUrl);
      const emailParam = u.searchParams.get('email');
      if (emailParam && /\/mailbox/i.test(u.pathname)) {
        return await this._readMailboxText(mailboxUrl);
      }
    } catch { }
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 3000);
      const res = await fetch(mailboxUrl, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36' },
      });
      clearTimeout(t);
      if (res.ok) return await res.text();
    } catch { }
    return '';
  }

  async _reportProxyFailure(account, err, { switchImmediately = false, cooldownOnSwitchMs = 60 * 1000 } = {}) {
    if (!account?.proxy_id) return null;
    const proxy = this.store.getProxy(account.proxy_id);
    if (!proxy) return null;
    const msg = String(err?.message || err || '');
    const isHardProxyErr = /ERR_FAILED|ERR_PROXY|ERR_TUNNEL|ERR_TIMED_OUT|ERR_CONNECTION|ERR_NAME_NOT_RESOLVED|ERR_EMPTY_RESPONSE|ERR_SSL|Failed to fetch|net::ERR_/i.test(msg);
    if (!isHardProxyErr) return null;

    const fails = (proxy.fail_count || 0) + 1;
    const totalErrors = (proxy.total_errors || 0) + 1;
    const nowIso = new Date().toISOString();
    const shortErr = msg.slice(0, 120);

    if (fails < 3 && !switchImmediately) {
      this.store.updateProxy(proxy.id, {
        fail_count: fails,
        total_errors: totalErrors,
        cooldown_reason: shortErr,
        checked_at: nowIso,
      });
      this.log('warn', `[Proxy ${proxy.name}] Lỗi (${fails}/3 liên tiếp, tổng ${totalErrors} lỗi) — giữ nguyên IP để tránh nhảy IP.`);
      return null;
    }

    const lockMs = fails >= 3 ? 10 * 60 * 1000 : 5 * 60 * 1000;
    const until = new Date(Date.now() + lockMs).toISOString();
    this.store.updateProxy(proxy.id, {
      status: 'cooldown',
      fail_count: fails >= 3 ? 0 : fails,
      total_errors: totalErrors,
      reassigned_count: (proxy.reassigned_count || 0) + 1,
      cooldown_until: until,
      cooldown_reason: `Tạm khóa ${Math.round(lockMs / 60000)}p (${shortErr.slice(0, 60)})`,
      checked_at: nowIso,
    });
    this.log(
      'warn',
      `[Proxy ${proxy.name}] Lỗi (${shortErr.slice(0, 60)}) → tạm khóa ${Math.round(lockMs / 60000)} phút, báo Supabase & đổi proxy khác.`
    );

    const cap = this.store.getMaxAccountsPerProxy();
    const replacement = this.store.pickBestHealthyProxy(proxy.id, cap);
    if (replacement) {
      const accPatch = { proxy_id: replacement.id };
      if (cooldownOnSwitchMs > 0) {
        accPatch.cooldown_until = new Date(Date.now() + cooldownOnSwitchMs).toISOString();
        accPatch.cooldown_reason = `Hạ nhiệt ${Math.round(cooldownOnSwitchMs / 1000)}s khi đổi IP mới`;
      }
      this.store.updateAccount(account.id, accPatch);
      this.closeAccount(account.id);
      this.log(
        'info',
        `[${account.name}] Đã chuyển sang proxy khỏe ${replacement.name}${cooldownOnSwitchMs > 0 ? ` (hạ nhiệt ${Math.round(cooldownOnSwitchMs / 1000)}s chống ban)` : ' (thử login lại ngay)'}.`
      );
      return replacement;
    }
    if (this.store.isHmaAvailable()) {
      // Do NOT pile onto surviving proxies above cap; fall back cleanly to HMA Canada
      this.store.updateAccount(account.id, {
        proxy_id: null,
        cooldown_until: new Date(Date.now() + 15 * 1000).toISOString(),
        cooldown_reason: 'Chuyển sang 🍁 HMA Canada Fallback (15s)',
      });
      this.closeAccount(account.id);
      this.log(
        'warn',
        `[${account.name}] Hết proxy rảnh dưới ngưỡng (${cap} TK/proxy) → không dồn vào proxy sống, chuyển sang 🍁 HMA Canada Fallback.`
      );
      return { hmaFallback: true };
    }
    // HMA Fallback disabled & no healthy proxy available: put account on cooldown so it never leaks real machine IP
    this.store.updateAccount(account.id, {
      cooldown_until: new Date(Date.now() + 3 * 60 * 1000).toISOString(),
      cooldown_reason: 'Tạm nghỉ 3p (hết proxy khỏe dự phòng & HMA tắt)',
    });
    this.closeAccount(account.id);
    return null;
  }

  /**
   * Auto-login one account using email + mailbox OTP code polling.
   * Stops and reveals the window if CAPTCHA/human verification appears (never bypasses it).
   */
  async autoLoginWithMailbox(account, { isAborted, onStep, visible, closeAfterLogin = false, mode = 'login', allowAllRequests = false } = {}) {
    if (!account.email) throw new Error('Tài khoản chưa có email.');
    const settings = this.store.getSettings();
    const selectors = loadSelectors(settings.selectors);
    const isRegMode = mode === 'register';
    const useVisible = typeof visible === 'boolean' ? visible : (settings.browser_visibility === 'visible');
    let slot = await this.acquireSlot(account, { visible: useVisible, held: false });
    let win = slot.win;
    const slimSes = win && !win.isDestroyed() ? win.webContents.session : null;
    if (slimSes) {
      if (isRegMode || allowAllRequests) {
        slimSes.__museAllowAllRequests = true;
        slimSes.__museSlimLogin = false;
      } else if (closeAfterLogin && !useVisible) {
        slimSes.__museSlimLogin = true;
      }
    }
    let hideOnFinish = false;
    let destroyOnFail = false;

    try {
      onStep?.('Đang mở trang đăng nhập Muse…');
      // Run fast pre-snapshot of mailbox in parallel with loading https://muse.ai/ (no 8s delay!)
      const ignoreCodes = new Set();
      let isJsonMailbox = false;
      try {
        const mu = new URL(account.mailbox_url || '');
        isJsonMailbox = Boolean(mu.searchParams.get('email') && /\/mailbox/i.test(mu.pathname));
      } catch { }
      const preSnapPromise = account.mailbox_url && !isJsonMailbox
        ? this._fastFetchMailbox(account.mailbox_url).then((txt) => {
          for (const c of extractVerificationCodes(txt)) ignoreCodes.add(c);
        })
        : Promise.resolve();

      let loaded = false;
      let lastLoadErr = null;
      for (let attempt = 0; attempt < 3 && !loaded; attempt += 1) {
        try {
          if (attempt === 0) {
            await Promise.all([
              this._loadUrlWithTimeout(win, settings.app_url || DEFAULT_APP_URL, 35000),
              preSnapPromise,
            ]);
          } else {
            await this._loadUrlWithTimeout(win, settings.app_url || DEFAULT_APP_URL, 35000);
          }
          loaded = true;
        } catch (loadErr) {
          lastLoadErr = loadErr;
          if (attempt >= 2) break;
          const switched = await this._reportProxyFailure(account, loadErr, {
            switchImmediately: true,
            cooldownOnSwitchMs: 0,
          });
          if (switched && !switched.hmaFallback) {
            onStep?.(`Proxy lỗi → đã báo Supabase & đổi sang ${switched.name}, đang thử lại…`);
            account = this.store.getAccount(account.id) || account;
            slot = await this.acquireSlot(account, { visible: useVisible, held: false });
            win = slot.win;
          } else {
            break;
          }
        }
      }
      if (!loaded) throw lastLoadErr || new Error('ERR_FAILED: Không tải được trang Muse.');

      // Smart multi-step wait loop (up to 18s): handles redirects (muse.ai -> auth.meta.com),
      // auto-clicks login gate buttons ("Continue with email", "Log in", "Meta", etc.),
      // and stops immediately as soon as composer (already logged in) OR email input appears.
      let emailReady = false;
      let clickedGate = 0;
      const gateDeadline = Date.now() + 18000;

      while (Date.now() < gateDeadline) {
        if (isAborted?.()) throw new Error('Đã dừng bởi người dùng');
        if (await this._detectCaptcha(win)) {
          slot.held = true;
          this._applyVisibility(win, 'visible', true);
          this.log('warn', `[${account.name}] Gặp CAPTCHA / xác minh người dùng — đã mở cửa sổ để bạn hoàn tất thủ công.`);
          return { ok: false, needsManual: true, error: 'Cần xác minh CAPTCHA thủ công' };
        }

        const probe = await this._eval(
          win,
          `(() => {
            const composer = document.querySelector(${JSON.stringify(selectors.composer)});
            if (composer && composer.offsetParent !== null) return { state: 'logged_in' };

            const inputs = [...document.querySelectorAll('input')].filter((el) => el.offsetParent !== null && !el.disabled);
            const emailEl = inputs.find((el) => {
              const t = (el.type || '').toLowerCase();
              const n = (el.name || '').toLowerCase();
              const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
              const ph = (el.getAttribute('placeholder') || '').toLowerCase();
              const al = (el.getAttribute('aria-label') || '').toLowerCase();
              return t === 'email' || ac.includes('email') || n.includes('email') || ph.includes('email') || al.includes('email') || (t === 'text' && /auth|login|signin|meta/i.test(location.href));
            });
            if (emailEl) return { state: 'email_ready' };

            const clickables = [...document.querySelectorAll('button, a, [role="button"]')].filter((b) => b.offsetParent !== null && !b.disabled);
            const textOf = (b) => String(b.innerText || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
            const priority = [
              /continue with email|log ?in with email|sign ?in with email|use email|tiếp tục với email|đăng nhập bằng email/i,
              /use another (profile|account)|dùng tài khoản khác/i,
              /continue with meta|log ?in with meta|meta account/i,
              /^(log ?in|sign ?in|get started|continue|đăng nhập|bắt đầu)$/i,
            ];
            for (const re of priority) {
              const btn = clickables.find((b) => re.test(textOf(b)));
              if (btn) {
                btn.click();
                return { state: 'clicked', label: textOf(btn) };
              }
            }
            return { state: 'waiting', url: location.href };
          })()`
        ).catch(() => ({ state: 'navigating' }));

        if (probe.state === 'logged_in') {
          if (isAborted?.()) return { ok: false, error: 'Đã dừng hoặc quá thời gian.' };
          const cnt = await this._countMetaCookies(account);
          if (cnt > 0 && !isAborted?.()) {
            this.store.updateAccount(account.id, { cookie_status: 'ok', cookie_count: cnt, cookie_checked_at: new Date().toISOString(), note: '', cooldown_reason: '' });
            hideOnFinish = true;
            return { ok: true, alreadyLoggedIn: true, count: cnt };
          }
        }
        if (probe.state === 'email_ready') {
          emailReady = true;
          break;
        }
        if (probe.state === 'clicked') {
          clickedGate += 1;
          onStep?.(`Đang bấm "${probe.label}"…`);
          await sleep(1600);
          continue;
        }
        await sleep(750);
      }

      if (!emailReady) {
        const curUrl = win.webContents.getURL();
        const cnt = await this._countMetaCookies(account);
        if (cnt >= 10 && isMuseOrigin(curUrl, settings.app_url) && !isAccountDetour(curUrl)) {
          if (isAborted?.()) return { ok: false, error: 'Đã dừng hoặc quá thời gian.' };
          this.store.updateAccount(account.id, { cookie_status: 'ok', cookie_count: cnt, cookie_checked_at: new Date().toISOString(), note: '', cooldown_reason: '' });
          hideOnFinish = true;
          return { ok: true, alreadyLoggedIn: true, count: cnt };
        }
        slot.held = true;
        this._applyVisibility(win, 'visible', true);
        this.log('warn', `[${account.name}] Không thấy ô nhập email tại ${curUrl} (đã bấm ${clickedGate} nút) — đã mở cửa sổ để bạn đăng nhập tay.`);
        throw new Error(`Không tìm thấy ô nhập email tại ${curUrl} — đã mở cửa sổ để bạn đăng nhập tay.`);
      }

      const loginStartedAt = Date.now();
      // Fill email using React-compatible native setter (works reliably even when window is offscreen)
      onStep?.(`Đang điền email ${account.email}…`);
      await this._eval(
        win,
        `(() => {
          const inputs = [...document.querySelectorAll('input')].filter((el) => el.offsetParent !== null && !el.disabled);
          const el = inputs.find((el) => {
            const t = (el.type || '').toLowerCase();
            const n = (el.name || '').toLowerCase();
            const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
            const ph = (el.getAttribute('placeholder') || '').toLowerCase();
            const al = (el.getAttribute('aria-label') || '').toLowerCase();
            return t === 'email' || ac.includes('email') || n.includes('email') || ph.includes('email') || al.includes('email') || t === 'text' || t === '';
          });
          if (!el) return false;
          el.focus();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(el, ${JSON.stringify(account.email)}); else el.value = ${JSON.stringify(account.email)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`
      );
      await sleep(350);
      await this._eval(
        win,
        `(() => {
          const btns = [...document.querySelectorAll('button[type="submit"], button, [role="button"]')].filter((b) => b.offsetParent !== null && !b.disabled);
          const next = btns.find((b) => /^(continue|next|send code|submit|log ?in|sign ?in|tiếp tục|gửi mã|đăng nhập)/i.test((b.innerText || '').trim()))
            || btns.find((b) => b.type === 'submit');
          if (next) next.click();
        })()`
      ).catch(() => { });
      await sleep(3000);

      if (await this._detectCaptcha(win)) {
        slot.held = true;
        this._applyVisibility(win, 'visible', true);
        this.log('warn', `[${account.name}] Gặp CAPTCHA / xác minh người dùng — đã mở cửa sổ để bạn hoàn tất thủ công.`);
        return { ok: false, needsManual: true, error: 'Cần xác minh CAPTCHA thủ công' };
      }

      if (!account.mailbox_url) {
        slot.held = true;
        this._applyVisibility(win, 'visible', true);
        throw new Error('Đã điền email — thiếu link mailbox nên đã mở cửa sổ để bạn nhập mã tay.');
      }

      // Verify post-submit state (poll up to 10s until OTP input appears)
      let otpScreenReady = false;
      for (let w = 0; w < 6; w += 1) {
        await sleep(1500);
        if (isAborted?.()) throw new Error('Đã dừng bởi người dùng');
        const postSubmit = await this._eval(
          win,
          `(() => {
            const passEl = document.querySelector('input[type="password"]');
            if (passEl && passEl.offsetParent !== null) return { state: 'password_required' };
            const otpEl = document.querySelector('input[autocomplete="one-time-code"], input[name*="code" i], input[name*="otp" i], input[inputmode="numeric"], input[maxlength="1"], input[aria-label*="mã" i], input[aria-label*="code" i]');
            if (otpEl && otpEl.offsetParent !== null) return { state: 'otp_ready' };
            const btns = [...document.querySelectorAll('button[type="submit"], button, [role="button"]')].filter((b) => b.offsetParent !== null && !b.disabled);
            const sendBtn = btns.find((b) => /^(send code|get code|continue|next|tiếp tục|gửi mã)/i.test((b.innerText || '').trim()));
            if (sendBtn) { sendBtn.click(); return { state: 'clicked_send' }; }
            return { state: 'pending', url: location.href };
          })()`
        ).catch(() => ({ state: 'pending' }));

        if (postSubmit.state === 'password_required') {
          slot.held = true;
          this._applyVisibility(win, 'visible', true);
          this.log('warn', `[${account.name}] Trang yêu cầu mật khẩu — đã mở cửa sổ để bạn đăng nhập tay.`);
          return { ok: false, needsManual: true, error: 'Trang yêu cầu nhập mật khẩu thủ công' };
        }
        if (postSubmit.state === 'otp_ready') {
          otpScreenReady = true;
          break;
        }
      }

      onStep?.('Đang chờ mã OTP từ mailbox…');
      this.log('info', `[${account.name}] Đang chờ mã xác nhận từ mailbox cho ${account.email}…`);
      const code = await this.waitForMailboxCode(account.mailbox_url, {
        timeoutMs: 90000,
        pollMs: 3000,
        ignoreCodes,
        sinceMs: loginStartedAt - 10000,
        isAborted,
      });
      this.log('success', `[${account.name}] Đã lấy được mã OTP (${code}) — đang tự điền…`);
      onStep?.(`Đang điền mã OTP ${code}…`);

      // Fill OTP (handles both single input and multi-box 6-digit inputs)
      const otpFilled = await this._eval(
        win,
        `(() => {
          const code = ${JSON.stringify(code)};
          const single = document.querySelector('input[autocomplete="one-time-code"], input[name*="code" i], input[name*="otp" i], input[inputmode="numeric"], input[aria-label*="mã" i], input[aria-label*="code" i]');
          const boxes = [...document.querySelectorAll('input[maxlength="1"]')].filter((el) => el.offsetParent !== null);
          const setVal = (el, v) => {
            el.focus();
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(el, v); else el.value = v;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          };
          if (boxes.length >= code.length) {
            for (let i = 0; i < code.length; i++) setVal(boxes[i], code[i]);
            return { ok: true };
          }
          if (single) { setVal(single, code); return { ok: true }; }
          const fallback = document.querySelector('input[type="text"], input[type="tel"], input[type="number"]');
          if (fallback) { setVal(fallback, code); return { ok: true }; }
          return {
            ok: false,
            url: location.href,
            snippet: (document.body?.innerText || '').slice(0, 240),
            inputs: [...document.querySelectorAll('input')].map((i) => ({ type: i.type, aria: i.getAttribute('aria-label'), ph: i.placeholder })),
          };
        })()`
      );
      if (!otpFilled?.ok) {
        slot.held = true;
        this._applyVisibility(win, 'visible', true);
        throw new Error(`Đã lấy mã ${code} nhưng không tìm thấy ô nhập OTP tại ${otpFilled?.url || ''} (${JSON.stringify(otpFilled?.inputs || [])}) — ${(otpFilled?.snippet || '').replace(/\s+/g, ' ').slice(0, 120)}`);
      }
      await sleep(500);
      await this._eval(
        win,
        `(() => {
          const btns = [...document.querySelectorAll('button[type="submit"], button')].filter((b) => b.offsetParent !== null && !b.disabled);
          const next = btns.find((b) => /^(continue|verify|confirm|next|submit|log ?in|xác nhận|tiếp tục|tiếp|đăng nhập)/i.test((b.innerText || '').trim()));
          if (next) next.click();
        })()`
      ).catch(() => { });
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });

      // Wait up to 45s for registration DOB / onboarding / Muse composer to appear
      onStep?.(isRegMode ? 'Đang hoàn tất đăng ký tài khoản…' : 'Đang chờ đăng nhập hoàn tất…');
      const doneBy = Date.now() + 45000;
      let dobSubmitted = false;
      let onboardingClicks = 0;
      while (Date.now() < doneBy) {
        if (isAborted?.()) throw new Error('Đã dừng bởi người dùng');
        await sleep(2000);
        if (await this._detectCaptcha(win)) {
          slot.held = true;
          this._applyVisibility(win, 'visible', true);
          return { ok: false, needsManual: true, error: 'Cần xác minh CAPTCHA thủ công' };
        }
        const cur = win.webContents.getURL();
        const pageState = await this._eval(
          win,
          `(() => {
            const bodyTxt = String(document.body?.innerText || '');
            if (/bạn hiện không thể tạo tài khoản mới|cannot create a new account|registration blocked/i.test(bodyTxt)) {
              return { state: 'reg_blocked', snippet: bodyTxt.slice(-240) };
            }
            if (/xác nhận bạn là người thật|confirm you.?re human|checkpoint/i.test(bodyTxt) || /\\/checkpoints\\//i.test(location.href)) {
              return { state: 'checkpoint', url: location.href };
            }
            const selects = [...document.querySelectorAll('select')];
            const hasDob = selects.length >= 3 || /ngày sinh của bạn|date of birth|what.?s your birthday|when were you born/i.test(bodyTxt);
            if (hasDob && selects.length >= 3) {
              return { state: 'dob_ready', selectCount: selects.length };
            }
            const composer = document.querySelector(${JSON.stringify(selectors.composer)});
            if (composer && composer.offsetParent !== null) {
              return { state: 'logged_in' };
            }
            const btns = [...document.querySelectorAll('button, [role="button"]')].filter((b) => b.offsetParent !== null && !b.disabled);
            const onbBtn = btns.find((b) => /^(get started|start|accept|agree|continue|next|bắt đầu|đồng ý|chấp nhận|tiếp tục)$/i.test(String(b.innerText || '').trim()));
            if (onbBtn) return { state: 'onboarding_btn', label: String(onbBtn.innerText || '').trim() };
            return { state: 'waiting', url: location.href };
          })()`
        ).catch(() => ({ state: 'navigating' }));

        if (pageState.state === 'reg_blocked') {
          this.log('warn', `[${account.name}] Meta chặn tạo tài khoản mới trên proxy hiện tại (registrationBlocked).`);
          return { ok: false, registrationBlocked: true, error: 'Proxy bị Meta chặn tạo tài khoản mới (registrationBlocked).' };
        }
        if (pageState.state === 'checkpoint') {
          slot.held = true;
          this._applyVisibility(win, 'visible', true);
          this.log('warn', `[${account.name}] Gặp Checkpoint xác minh người thật — đã mở cửa sổ để bạn hoàn tất thủ công.`);
          return { ok: false, needsManual: true, checkpoint: true, error: 'Cần xác minh người thật (Checkpoint) thủ công.' };
        }
        if (pageState.state === 'dob_ready' && !dobSubmitted) {
          dobSubmitted = true;
          const day = String(1 + Math.floor(Math.random() * 28));
          const month = String(1 + Math.floor(Math.random() * 12));
          const year = String(1986 + Math.floor(Math.random() * 15));
          onStep?.(`Đang điền ngày sinh (${day}/${month}/${year})…`);
          await this._eval(
            win,
            `(() => {
              const selects = [...document.querySelectorAll('select')];
              const setSel = (sel, val) => {
                if (!sel) return;
                const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
                if (setter) setter.call(sel, String(val)); else sel.value = String(val);
                sel.dispatchEvent(new Event('input', { bubbles: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true }));
              };
              if (selects.length >= 3) {
                setSel(selects[0], ${JSON.stringify(day)});
                setSel(selects[1], ${JSON.stringify(month)});
                setSel(selects[2], ${JSON.stringify(year)});
              }
              const btn = document.querySelector('button[type="submit"]') || [...document.querySelectorAll('button')].find((b) => /xác nhận|confirm|continue|tiếp tục|create/i.test((b.innerText || '').trim()));
              if (btn) btn.click();
              return true;
            })()`
          ).catch(() => {});
          await sleep(4500);
          continue;
        }
        if (pageState.state === 'onboarding_btn' && isMuseOrigin(cur, settings.app_url) && !isAccountDetour(cur) && onboardingClicks < 3) {
          onboardingClicks += 1;
          onStep?.(`Đang bấm "${pageState.label}"…`);
          await this._eval(
            win,
            `(() => {
              const btns = [...document.querySelectorAll('button, [role="button"]')].filter((b) => b.offsetParent !== null && !b.disabled);
              const b = btns.find((x) => /^(get started|start|accept|agree|continue|next|bắt đầu|đồng ý|chấp nhận|tiếp tục)$/i.test(String(x.innerText || '').trim()));
              if (b) b.click();
            })()`
          ).catch(() => {});
          await sleep(2000);
          continue;
        }
        if (pageState.state === 'logged_in' && isMuseOrigin(cur, settings.app_url) && !isAccountDetour(cur)) {
          if (isAborted?.()) return { ok: false, error: 'Đã dừng hoặc quá thời gian.' };
          const cnt = await this._countMetaCookies(account);
          if (isAborted?.()) return { ok: false, error: 'Đã dừng hoặc quá thời gian.' };
          this.store.updateAccount(account.id, {
            cookie_status: 'ok',
            cookie_count: cnt,
            cookie_checked_at: new Date().toISOString(),
            note: '',
            cooldown_reason: '',
          });
          hideOnFinish = true;
          this.log('success', `[${account.name}] ${isRegMode ? 'Reg tài khoản Muse' : 'Auto Batch Login'} thành công (${account.email}, ${cnt} cookie).`);
          return { ok: true, count: cnt, code, registered: isRegMode };
        }
      }

      const cnt = await this._countMetaCookies(account);
      this.store.updateAccount(account.id, {
        cookie_status: cnt > 0 ? 'unknown' : 'logged_out',
        cookie_count: cnt,
        cookie_checked_at: new Date().toISOString(),
      });
      return { ok: false, error: 'Đã nhập OTP nhưng chưa thấy giao diện Muse — hãy kiểm tra cửa sổ tài khoản.' };
    } catch (err) {
      const msg = String(err?.message || err || '');
      if (/ERR_FAILED|ERR_PROXY|ERR_TIMED_OUT|ERR_CONNECTION|ERR_TUNNEL|ERR_NAME_NOT_RESOLVED|ERR_EMPTY_RESPONSE|ERR_SSL|net::ERR_/i.test(msg)) {
        destroyOnFail = true;
      }
      throw err;
    } finally {
      if (slimSes) {
        slimSes.__museSlimLogin = false;
        slimSes.__museAllowAllRequests = false;
      }
      this.releaseSlot(account.id, slot);
      const shouldDestroy = (destroyOnFail || closeAfterLogin) && !slot.held;
      if (shouldDestroy && win && !win.isDestroyed()) {
        try {
          await win.webContents.session.cookies.flushStore().catch(() => {});
          win.__forceClose = true;
          win.destroy();
        } catch {}
        this._getPool(account.id);
      } else if (hideOnFinish && settings.browser_visibility !== 'visible' && !slot.held && win && !win.isDestroyed()) {
        this._applyVisibility(win, settings.browser_visibility || 'offscreen', false);
      }
    }
  }

  async openForLogin(account) {
    const settings = this.store.getSettings();
    const target = settings.app_url || DEFAULT_APP_URL;
    let slot = await this.acquireSlot(account, { visible: true, held: true });
    try {
      await this._loadUrlWithTimeout(slot.win, target, 30000);
    } catch (err) {
      await this._reportProxyFailure(account, err).catch(() => {});
      try {
        slot.win.__forceClose = true;
        slot.win.destroy();
      } catch {}
      throw new Error(`Không mở được ${target} qua proxy hiện tại (${err?.message || err}). Hãy đổi proxy khác hoặc kiểm tra lại proxy của tài khoản.`);
    }
    slot.win.focus();
    this._startHoldWatcher(account, slot);
    this.log('info', `[${account.name}] Cửa sổ đăng nhập đã mở — đang tự theo dõi khi bạn đăng nhập xong.`);
    return { ok: true, accountId: account.id, slotId: slot.slotId };
  }

  async exportCookies(account) {
    const electron = getElectron();
    if (!electron || !electron.session || !account) return [];
    const partition = account.partition || `persist:muse_${account.id}`;
    const ses = electron.session.fromPartition(partition);
    const all = await ses.cookies.get({}).catch(() => []);
    const keepRe = /(?:^|\.)(?:muse\.ai|meta\.ai|meta\.com|facebook\.com|fb\.com|instagram\.com|whatsapp\.com)$/i;
    return (all || [])
      .filter((c) => c && c.name && c.domain && keepRe.test(String(c.domain).replace(/^\./, '')))
      .map((c) => ({
        name: String(c.name),
        value: String(c.value ?? ''),
        domain: String(c.domain),
        path: String(c.path || '/'),
        secure: c.secure !== false,
        httpOnly: Boolean(c.httpOnly),
        ...(c.expirationDate ? { expirationDate: Number(c.expirationDate) } : {}),
      }));
  }

  async importCookies(account, cookies, { silent = false } = {}) {
    const electron = getElectron();
    if (!electron || !electron.session) {
      throw new Error('Cookie import yêu cầu chạy bên trong REV Browser (Electron).');
    }
    const partition = account.partition || `persist:muse_${account.id}`;
    const ses = electron.session.fromPartition(partition);
    let ok = 0;
    for (const c of cookies) {
      try {
        const domain = String(c.domain || '.meta.ai');
        const host = domain.replace(/^\./, '');
        const url = `https://${host}${c.path || '/'}`;
        await ses.cookies.set({
          url,
          name: c.name,
          value: c.value,
          domain,
          path: c.path || '/',
          secure: c.secure !== false,
          httpOnly: Boolean(c.httpOnly),
          expirationDate: c.expirationDate,
        });
        ok += 1;
      } catch {
        // Ignore single malformed cookie.
      }
    }
    await ses.cookies.flushStore().catch(() => { });
    this.store.updateAccount(account.id, {
      cookie_count: ok,
      cookie_status: ok > 0 ? 'ok' : 'invalid',
      cookie_checked_at: new Date().toISOString(),
    });
    if (!silent) {
      this.log('success', `[${account.name}] Đã nạp ${ok}/${cookies.length} cookie.`);
    }
    return { ok: true, imported: ok, total: cookies.length };
  }

  async checkCookie(account) {
    const electron = getElectron();
    if (!electron || !electron.session) {
      return { ok: false, error: 'Requires Electron runtime' };
    }
    const settings = this.store.getSettings();
    const metaCount = await this._countMetaCookies(account);
    let status = metaCount > 0 ? 'ok' : 'logged_out';

    let slot = null;
    try {
      slot = await this.acquireSlot(account, { visible: false });
      const nav = await this._gotoMuse(slot.win, settings.app_url || DEFAULT_APP_URL);
      if (!nav.ok && (nav.detour === 'login' || nav.detour === 'checkpoint')) {
        status = nav.detour === 'checkpoint' ? 'checkpoint' : 'logged_out';
        if (status === 'checkpoint') {
          this._handleDetourStatus(account, 'checkpoint', nav.url);
        }
      } else {
        const selectors = loadSelectors(settings.selectors);
        const hasComposer = await this._eval(
          slot.win,
          `Boolean(document.querySelector(${JSON.stringify(selectors.composer)}))`
        ).catch(() => false);
        status = hasComposer ? 'ok' : (metaCount > 0 ? 'unknown' : 'logged_out');
      }
    } catch {
      // Keep cookie-count inference if window check fails transiently.
    } finally {
      this.releaseSlot(account.id, slot);
    }

    this.store.updateAccount(account.id, {
      cookie_count: metaCount,
      cookie_status: status,
      cookie_checked_at: new Date().toISOString(),
    });
    this.log(status === 'ok' ? 'success' : 'warn', `[${account.name}] Cookie: ${status} (${metaCount})`);
    return { ok: true, status, count: metaCount };
  }

  async refreshCookie(account) {
    const res = await this.checkCookie(account);
    if (res.ok && res.status === 'ok') {
      this.log('success', `[${account.name}] Đã làm mới phiên cookie (${res.count} cookie).`);
    }
    return res;
  }

  async checkQuota(account) {
    const settings = this.store.getSettings();
    let slot = null;
    try {
      slot = await this.acquireSlot(account, { visible: false });
      const win = slot.win;
      const cur = win.webContents.getURL();
      if (!isMuseOrigin(cur, settings.app_url)) {
        const nav = await this._gotoMuse(win, settings.app_url || DEFAULT_APP_URL);
        if (!nav.ok) return { ok: false, error: `Detour: ${nav.detour}` };
      }

      // Hook fetch inside page to capture Muse's Next.js `fetchSubscriptionAction` response if triggered
      await this._eval(
        win,
        `(() => {
          if (window.__museSubHooked) return;
          window.__museSubHooked = true;
          window.__museLastSub = null;
          const origFetch = window.fetch;
          window.fetch = async function(...args) {
            const res = await origFetch.apply(this, args);
            try {
              const url = String(args[0]?.url || args[0] || '');
              const cloned = res.clone();
              const txt = await cloned.text();
              if (/subscription|usage|tokens|weekly|free plan|additional/i.test(url + ' ' + txt.slice(0, 600))) {
                window.__museLastSub = txt.slice(0, 12000);
              }
            } catch {}
            return res;
          };
        })()`
      ).catch(() => { });

      // Wait up to 6s for dock button to mount (handles slower proxy loads), then open Settings dialog
      for (let w = 0; w < 6; w += 1) {
        const mounted = await this._eval(win, `Boolean(document.querySelector('[data-testid="hatch-dock-more"]'))`).catch(() => false);
        if (mounted) break;
        await sleep(1000);
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await sleep(attempt === 0 ? 500 : 1200);
        // Shortcut Ctrl+, opens Settings directly in Muse
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: ',', modifiers: ['control'] });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: ',', modifiers: ['control'] });
        await sleep(700);
        const hasDlg = await this._eval(win, `Boolean(document.querySelector('[role="dialog"]'))`).catch(() => false);
        if (hasDlg) break;

        await this._eval(
          win,
          `(() => {
            const btn = document.querySelector('[data-testid="hatch-dock-more"], button[aria-label*="Cài đặt" i], button[aria-label*="Settings" i]');
            if (!btn) return false;
            btn.focus();
            btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, ctrlKey: false, pointerType: 'mouse' }));
            btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
            return true;
          })()`
        ).catch(() => { });
        await sleep(800);

        await this._eval(
          win,
          `(() => {
            const items = [...document.querySelectorAll('[role="menuitem"], [role="tab"], button, a')]
              .filter((el) => el.offsetParent !== null);
            const target = items.find((el) => /^(cài đặt|settings|usage|plan|subscription|billing|hạn mức|mức sử dụng|sử dụng|gói)/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));
            if (target) {
              target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
              target.click();
            }
          })()`
        ).catch(() => { });
        await sleep(1000);
        const hasDlg2 = await this._eval(win, `Boolean(document.querySelector('[role="dialog"]'))`).catch(() => false);
        if (hasDlg2) break;
      }

      // Click nested Usage/General tab inside Settings modal if Usage isn't visible yet
      await this._eval(
        win,
        `(() => {
          const dlg = document.querySelector('[role="dialog"]');
          if (dlg && /(mức sử dụng|gói miễn phí|free plan|additional tokens|token bổ sung)/i.test(dlg.innerText || '')) return;
          const tabs = [...document.querySelectorAll('[role="dialog"] button, [role="dialog"] [role="tab"], [role="dialog"] a')]
            .filter((el) => el.offsetParent !== null);
          const uTab = tabs.find((el) => /(usage|plan|subscription|billing|quota|tokens|sử dụng|mức sử dụng|hạn mức|gói|chung|general)/i.test((el.innerText || '').trim()));
          if (uTab) uTab.click();
        })()`
      ).catch(() => { });
      await sleep(1000);

      const captured = await this._eval(
        win,
        `(() => {
          const dlg = document.querySelector('[role="dialog"]');
          const dlgText = dlg ? String(dlg.innerText || '') : '';
          const bodyText = String(document.body?.innerText || '').slice(0, 8000);
          return {
            dlgText,
            bodyText,
            subRaw: window.__museLastSub || '',
          };
        })()`
      );

      // Close Settings dialog cleanly
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });

      let subJson = null;
      if (captured.subRaw) {
        try { subJson = JSON.parse(captured.subRaw); } catch { }
      }
      const combinedText = `${captured.dlgText}\n${captured.subRaw}\n${captured.bodyText}`;
      const info = summarizeSubscription(combinedText, subJson);

      this.store.updateAccount(account.id, {
        quota_percent: info.quota_percent,
        quota_reset: info.quota_reset || account.quota_reset || '',
        quota_text: info.quota_text,
        quota_exhausted: info.quota_exhausted,
        quota_checked_at: new Date().toISOString(),
      });
      this.log(
        info.quota_exhausted ? 'warn' : 'success',
        `[${account.name}] Hạn mức: ${info.quota_text}`
      );
      return { ok: true, ...info };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    } finally {
      this.releaseSlot(account.id, slot);
    }
  }

  getConsoleLogs(accountId, limit = 100) {
    const bucket = this._consoleLogsByAccount.get(String(accountId)) || [];
    const max = Math.max(1, Math.min(200, Number(limit) || 100));
    return bucket.slice(-max);
  }

  clearConsoleLogs(accountId) {
    this._consoleLogsByAccount.delete(String(accountId));
  }

  async browserControl(account, { action, url, expression, visible = false, limit = 100 } = {}) {
    if (action === 'console_logs') {
      return { ok: true, accountId: account.id, logs: this.getConsoleLogs(account.id, limit) };
    }
    if (action === 'clear_console') {
      this.clearConsoleLogs(account.id);
      return { ok: true, accountId: account.id, cleared: true };
    }
    const pool = this._getPool(account.id);
    const readOnly = action === 'inspect' || action === 'eval' || action === 'screenshot';
    const existing = readOnly ? pool.find((s) => s.win && !s.win.isDestroyed()) : null;
    const slot = existing || (await this.acquireSlot(account, { visible: Boolean(visible), held: false }));
    const win = slot.win;
    if (win && !win.isDestroyed() && win.webContents?.session) {
      if (action === 'navigate' && arguments[1]?.allowAllRequests) {
        win.webContents.session.__museAllowAllRequests = true;
      }
    }
    try {
      if (action === 'navigate') {
        if (!url) throw new Error('Thiếu url');
        await win.loadURL(url);
        await sleep(1200);
        return { ok: true, url: win.webContents.getURL(), title: win.getTitle() };
      }
      if (action === 'eval') {
        if (!expression) throw new Error('Thiếu expression');
        const value = await this._eval(win, `(() => { ${expression} })()`);
        return { ok: true, url: win.webContents.getURL(), value };
      }
      if (action === 'screenshot') {
        const img = await win.webContents.capturePage();
        return {
          ok: true,
          url: win.webContents.getURL(),
          title: win.getTitle(),
          mime: 'image/png',
          base64: img.toPNG().toString('base64'),
        };
      }
      // default: inspect
      const cur = win.webContents.getURL();
      const settings = this.store.getSettings();
      if (!cur || cur === 'about:blank') {
        await win.loadURL(settings.app_url || DEFAULT_APP_URL);
        await sleep(1500);
      }
      const data = await this._eval(
        win,
        `(() => {
          const desc = (el) => ({
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute('type') || '',
            name: el.getAttribute('name') || '',
            role: el.getAttribute('role') || '',
            aria: el.getAttribute('aria-label') || '',
            testid: el.getAttribute('data-testid') || '',
            placeholder: el.getAttribute('placeholder') || '',
            text: String(el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
          });
          return {
            url: location.href,
            title: document.title,
            textSnippet: String(document.body?.innerText || '').slice(0, 1500),
            inputs: [...document.querySelectorAll('textarea, input, [contenteditable="true"]')].filter((e) => e.offsetParent !== null).slice(0, 25).map(desc),
            buttons: [...document.querySelectorAll('button, a, [role="button"]')].filter((e) => e.offsetParent !== null).slice(0, 35).map(desc),
            imagesCount: document.querySelectorAll('img[src]').length,
            videosCount: document.querySelectorAll('video[src], video source[src]').length,
          };
        })()`
      );
      return { ok: true, ...data };
    } finally {
      if (!existing) this.releaseSlot(account.id, slot);
    }
  }

  /**
   * Inspect live controls/selectors inside Muse so selector updates can be done cleanly.
   */
  async dumpControls(account) {
    const settings = this.store.getSettings();
    let slot = null;
    try {
      slot = await this.acquireSlot(account, { visible: false });
      const cur = slot.win.webContents.getURL();
      if (!isMuseOrigin(cur, settings.app_url)) {
        await this._gotoMuse(slot.win, settings.app_url || DEFAULT_APP_URL);
      }
      const data = await this._eval(
        slot.win,
        `(() => {
          const describe = (el) => ({
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute('type') || '',
            role: el.getAttribute('role') || '',
            aria: el.getAttribute('aria-label') || '',
            testid: el.getAttribute('data-testid') || '',
            placeholder: el.getAttribute('placeholder') || '',
            text: String(el.innerText || '').trim().slice(0, 60),
          });
          return {
            url: location.href,
            title: document.title,
            inputs: [...document.querySelectorAll('textarea, input, [contenteditable="true"]')].slice(0, 20).map(describe),
            buttons: [...document.querySelectorAll('button, a[role="button"]')].filter((b) => b.offsetParent !== null).slice(0, 30).map(describe),
            imagesCount: document.querySelectorAll('img[src]').length,
            videosCount: document.querySelectorAll('video[src], video source[src]').length,
            audiosCount: document.querySelectorAll('audio[src], audio source[src]').length,
          };
        })()`
      );
      return { ok: true, ...data };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    } finally {
      this.releaseSlot(account.id, slot);
    }
  }

  async _waitIdle(win, selectors, maxWaitMs = 20000) {
    const end = Date.now() + maxWaitMs;
    while (Date.now() < end) {
      const busy = await this._eval(
        win,
        `(() => {
          const stop = document.querySelector(${JSON.stringify(selectors.stopButton)});
          return Boolean(stop && stop.offsetParent !== null && !stop.disabled);
        })()`
      ).catch(() => false);
      if (!busy) return true;
      await sleep(1000);
    }
    return false;
  }

  async _attachFiles(win, fileInputSelector, filePaths = []) {
    const existing = filePaths.filter((p) => p && fs.existsSync(p));
    if (!existing.length) return 0;
    const dbg = win.webContents.debugger;
    let attachedHere = false;
    try {
      if (!dbg.isAttached()) {
        dbg.attach('1.3');
        attachedHere = true;
      }
      const findFileNode = async () => {
        const doc = await dbg.sendCommand('DOM.getDocument', { depth: -1 });
        for (const sel of [fileInputSelector, 'input[type="file"]']) {
          if (!sel) continue;
          const q = await dbg.sendCommand('DOM.querySelector', {
            nodeId: doc.root.nodeId,
            selector: sel,
          }).catch(() => null);
          if (q && q.nodeId) return q.nodeId;
        }
        return 0;
      };

      let nodeId = 0;
      for (let i = 0; i < 6; i += 1) {
        nodeId = await findFileNode();
        if (nodeId) break;
        if (i === 2) {
          // Click "+" / attach button near composer in case Muse mounts <input type="file"> lazily
          await this._eval(
            win,
            `(() => {
              const comp = document.querySelector('textarea, [contenteditable="true"][role="textbox"]');
              const compRect = comp ? comp.getBoundingClientRect() : null;
              const btns = [...document.querySelectorAll('button, [role="button"]')].filter((b) => b.offsetParent !== null && !b.disabled);
              const plus = btns.find((b) => {
                const lbl = (b.getAttribute('aria-label') || b.getAttribute('data-testid') || b.innerText || '').trim();
                if (/add|attach|upload|thêm|đính kèm|^\\+$/i.test(lbl)) return true;
                if (compRect) {
                  const r = b.getBoundingClientRect();
                  const nearLeft = r.right <= compRect.left + 60 && Math.abs(r.top - compRect.top) < 40;
                  if (nearLeft && b.querySelector('svg')) return true;
                }
                return false;
              });
              if (plus) plus.click();
            })()`
          ).catch(() => {});
        }
        await sleep(500);
      }

      if (!nodeId) {
        throw new Error(`Không tìm thấy ô đính kèm file (${fileInputSelector}).`);
      }
      await dbg.sendCommand('DOM.setFileInputFiles', {
        nodeId,
        files: existing,
      });
      await sleep(1500);
      return existing.length;
    } finally {
      if (attachedHere && dbg.isAttached()) {
        try { dbg.detach(); } catch { }
      }
    }
  }

  async _dismissPopups(win) {
    // Dismiss layered welcome/promo dialogs on fresh Muse accounts (e.g. "Walmart/Expedia/Shop Pay"
    // connectors announcement modal & "Tải ứng dụng xuống" banner) that block focus/clicks!
    let totalClosed = 0;
    for (let round = 0; round < 3; round += 1) {
      const closedCount = await this._eval(
        win,
        `(() => {
          let closed = 0;
          const closeBtns = [...document.querySelectorAll('button[aria-label="Đóng"], button[aria-label="Close"], button[aria-label="Dismiss"]')];
          for (const b of closeBtns) {
            if (b.disabled) continue;
            const r = b.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            const tid = b.getAttribute('data-testid') || '';
            if (tid === 'hatch-status-panel-close') continue;
            b.click();
            closed += 1;
          }
          const hasPromo = Boolean(document.querySelector('[data-testid="connector-announcement-row"]'));
          return { closed, hasPromo };
        })()`
      ).catch(() => ({ closed: 0, hasPromo: false }));
      totalClosed += Number(closedCount?.closed || 0);
      if (closedCount?.closed > 0 || closedCount?.hasPromo) {
        if (closedCount?.hasPromo && closedCount?.closed === 0) {
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
        }
        await sleep(500);
        continue;
      }
      break;
    }
    return totalClosed;
  }

  async _sendPrompt(win, selectors, promptText) {
    await this._dismissPopups(win);
    await this._ensureLayoutPainted(win, selectors.composer);
    const ok = await this._eval(
      win,
      `(() => {
        const cands = [...document.querySelectorAll(${JSON.stringify(selectors.composer)})];
        const el = cands.find((c) => { const r = c.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) || cands[0] || null;
        if (!el) return false;
        try { el.click(); } catch {}
        el.focus();
        const text = ${JSON.stringify(promptText)};
        if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, text); else el.value = text;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          document.execCommand('selectAll', false, null);
          document.execCommand('insertText', false, text);
          el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
        }
        return true;
      })()`
    );
    if (!ok) {
      throw new Error(`Không tìm thấy ô nhập prompt (${selectors.composer}).`);
    }
    await sleep(500);
    // Double-send protection: wait generously after clicking Send so slow React/Lexical updates
    // NEVER trigger a duplicate Return keypress (which burns 2x video quota + causes rapid-fire!)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const actionResult = await this._eval(
        win,
        `(() => {
          const el = document.querySelector(${JSON.stringify(selectors.composer)});
          if (!el) return 'no_composer';
          const curVal = String(el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : (el.innerText || el.textContent || '')).trim();
          if (!curVal) return 'cleared';
          const stopBtn = document.querySelector(${JSON.stringify(selectors.stopButton)});
          if (stopBtn && stopBtn.offsetParent !== null && !stopBtn.disabled) return 'generating';

          const badBtnRe = /mic|voice|giọng nói|record|attach|add|plus|upload|micro|ghi âm|thêm|đính kèm|đóng|close|thư viện|library|tìm kiếm|search|cài đặt|settings|gọi|call|trả lời|reply|tải ứng dụng|download|lời mời|invite|mời|cảm xúc|react|lựa chọn khác|more|lướt xem|browse/i;
          const compRect = el.getBoundingClientRect();
          const compCy = compRect.top + compRect.height / 2;

          // 1) Explicit Send / Gửi aria-label or data-testid button (never blind button[type="submit"]!)
          let btn = [...document.querySelectorAll('button[aria-label*="Send" i], button[aria-label*="Gửi" i], [data-testid*="send" i]')]
            .filter((b) => {
              if (b.disabled) return false;
              const meta = [b.getAttribute('aria-label') || '', b.getAttribute('data-testid') || '', b.innerText || ''].join(' ');
              if (badBtnRe.test(meta)) return false;
              const r = b.getBoundingClientRect();
              return b.offsetParent !== null || (r.width > 0 && r.height > 0);
            })
            .pop() || null;

          // 2) Geometric fallback: rightmost small icon button on the EXACT same row as the composer
          if (!btn && compRect.width > 0) {
            const allBtns = [...document.querySelectorAll('button, [role="button"]')].filter((b) => {
              if (b.disabled) return false;
              const meta = [b.getAttribute('aria-label') || '', b.getAttribute('data-testid') || '', b.innerText || ''].join(' ');
              if (badBtnRe.test(meta)) return false;
              const r = b.getBoundingClientRect();
              const cy = r.top + r.height / 2;
              return r.width >= 20 && r.width <= 64 && r.height >= 20 && r.height <= 64
                && r.left >= compRect.right - 20 && Math.abs(cy - compCy) < 42;
            });
            allBtns.sort((a, b) => b.getBoundingClientRect().left - a.getBoundingClientRect().left);
            btn = allBtns[0] || null;
          }

          if (btn) {
            btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
            btn.click();
            return 'clicked_btn';
          }
          el.focus();
          return 'no_send_btn';
        })()`
      ).catch(() => 'error');

      if (actionResult !== 'cleared' && actionResult !== 'generating') {
        const stillHasText = await this._eval(
          win,
          `(() => {
            const cands = [...document.querySelectorAll(${JSON.stringify(selectors.composer)})];
            const el = cands.find((c) => { const r = c.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) || cands[0] || null;
            if (!el) return false;
            return String(el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : (el.innerText || el.textContent || '')).trim().length > 0;
          })()`
        ).catch(() => true);
        if (stillHasText && attempt >= 1) {
          this.log('warn', `[sendPrompt diag attempt=${attempt} action=${actionResult}] stillHasText=true`);
        }
      }

      if (actionResult === 'cleared' || actionResult === 'generating') break;
      if (actionResult === 'no_send_btn') {
        await this._eval(win, `document.querySelector(${JSON.stringify(selectors.composer)})?.focus()`).catch(() => {});
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
      }
      // Give the UI up to 1.8s (3 polls x 600ms) to clear the composer or show Stop button before retrying!
      let accepted = false;
      for (let w = 0; w < 3; w += 1) {
        await sleep(600);
        const stateNow = await this._eval(
          win,
          `(() => {
            const stopBtn = document.querySelector(${JSON.stringify(selectors.stopButton)});
            if (stopBtn && stopBtn.offsetParent !== null && !stopBtn.disabled) return 'generating';
            const el = document.querySelector(${JSON.stringify(selectors.composer)});
            if (!el) return 'cleared';
            const v = String(el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : (el.innerText || el.textContent || '')).trim();
            return v.length === 0 ? 'cleared' : 'pending';
          })()`
        ).catch(() => 'pending');
        if (stateNow === 'cleared' || stateNow === 'generating') {
          accepted = true;
          break;
        }
      }
      if (accepted) break;
      if (attempt === 1) {
        await this._dismissPopups(win);
        await this._eval(win, `document.querySelector(${JSON.stringify(selectors.composer)})?.focus()`).catch(() => {});
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
        await sleep(900);
        const clearedAfterEnter = await this._eval(
          win,
          `(() => {
            const el = document.querySelector(${JSON.stringify(selectors.composer)});
            if (!el) return true;
            const v = String(el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : (el.innerText || el.textContent || '')).trim();
            return v.length === 0;
          })()`
        ).catch(() => false);
        if (clearedAfterEnter) break;
      } else if (attempt === 2) {
        throw new Error('Không thể gửi prompt tới Muse — nút Gửi không phản hồi (prompt vẫn còn trong ô nhập).');
      }
    }
    await sleep(500);
  }

  async _snapshotMedia(win, selectors, anchorTaskId = null, promptNeedle = '') {
    return this._eval(
      win,
      `(() => {
        // Scope strictly to the CHAT COLUMN using the composer's horizontal bounding box
        // so we NEVER touch the Muse mascot <video>/<img> in the right-hand status panel!
        const comp = document.querySelector(${JSON.stringify(selectors.composer)});
        const compRect = comp ? comp.getBoundingClientRect() : null;
        const statusClose = document.querySelector('[data-testid="hatch-status-panel-close"]');
        const statusPanel = statusClose ? (statusClose.closest('aside, section, [role="complementary"]') || statusClose.parentElement?.parentElement?.parentElement) : null;
        const anchorId = ${JSON.stringify(anchorTaskId ? String(anchorTaskId) : '')};
        const needle = ${JSON.stringify(String(promptNeedle || '').trim().slice(0, 32).toLowerCase())};
        let anchorEl = anchorId ? document.querySelector('[data-rev-anchor="' + anchorId + '"]') : null;
        // Re-acquire anchor if React remounted the user prompt bubble after "Vẫn đang gửi"!
        if (anchorId && !anchorEl && needle) {
          const matched = [...document.querySelectorAll('div, p, span')].filter((el) => {
            if (el.children.length > 2) return false;
            if (statusPanel && statusPanel.contains(el)) return false;
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) return false;
            if (compRect && compRect.width > 100 && (r.left > compRect.right + 20 || r.right < compRect.left - 20)) return false;
            const txt = String(el.innerText || '').trim().toLowerCase();
            return txt.length >= needle.length && txt.includes(needle);
          });
          if (matched.length) {
            anchorEl = matched[matched.length - 1];
            anchorEl.setAttribute('data-rev-anchor', anchorId);
          }
        }

        const isAfterAnchor = (el) => {
          if (!el) return false;
          if (el.closest('[data-rev-seen="1"]')) return false;
          if (!anchorEl) return true;
          const pos = anchorEl.compareDocumentPosition(el);
          return Boolean(pos & Node.DOCUMENT_POSITION_FOLLOWING);
        };

        const inChatColumn = (el) => {
          if (!el) return false;
          if (statusPanel && statusPanel.contains(el)) return false;
          const dlg = el.closest('[role="dialog"]');
          if (dlg) {
            // Never pick images/videos from promo/welcome/announcement modals!
            if (dlg.querySelector('[data-testid="connector-announcement-row"]')) return false;
            return true;
          }
          // Exclude user-sent message bubbles so uploaded reference images are NEVER mistaken for generated outputs
          if (el.closest('[data-message-author-role="user"], [data-testid*="user-message" i]')) return false;
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return false;
          if (compRect && compRect.width > 100) {
            if (r.left > compRect.right + 20) return false;
            if (r.right < compRect.left - 20) return false;
          }
          return true;
        };

        const badMediaRe = ${BAD_MEDIA_URL_RE};
        // ALLOWLIST + ANCHOR: target ONLY real Muse-generated chat image attachments
        // that were NOT present pre-send AND appear strictly AFTER this task's user prompt bubble!
        const attImgs = [...document.querySelectorAll('[data-testid="hatch-chat-attachment-presentation-image"] img')]
          .filter((el) => {
            if (!inChatColumn(el)) return false;
            if (!isAfterAnchor(el)) return false;
            const w = el.naturalWidth || el.width || 0;
            const h = el.naturalHeight || el.height || 0;
            if (Math.max(w, h) < 120) return false;
            const src = el.currentSrc || el.src || '';
            return Boolean(src) && !badMediaRe.test(src);
          })
          .sort((a, b) => ((b.naturalWidth || b.width || 0) * (b.naturalHeight || b.height || 0)) - ((a.naturalWidth || a.width || 0) * (a.naturalHeight || a.height || 0)))
          .map((el) => el.currentSrc || el.src)
          .filter(Boolean);
        // Only fall back to generic mediaImg selector when Muse does NOT render any presentation container on the page
        const hasHatchShell = Boolean(document.querySelector('[data-testid="hatch-chat-compose"], [data-testid="hatch-dock-rail"], [data-testid="hatch-chat-attachment-presentation-image"], [data-testid="hatch-chat-attachment-presentation-file"], [data-testid="hatch-chat-attachment-presentation-video"]'));
        const imgs = hasHatchShell
          ? attImgs
          : [...document.querySelectorAll(${JSON.stringify(selectors.mediaImg)})]
              .filter((el) => {
                if (!inChatColumn(el)) return false;
                const w = el.naturalWidth || el.width || 0;
                const h = el.naturalHeight || el.height || 0;
                if (Math.max(w, h) < 280) return false;
                const src = el.currentSrc || el.src || '';
                return Boolean(src) && !badMediaRe.test(src);
              })
              .sort((a, b) => ((b.naturalWidth || b.width || 0) * (b.naturalHeight || b.height || 0)) - ((a.naturalWidth || a.width || 0) * (a.naturalHeight || a.height || 0)))
              .map((el) => el.currentSrc || el.src)
              .filter(Boolean);

        const isMascotOrUiVideo = (v, src) => {
          if (!v || !src) return true;
          if (/avatar|mascot|idle|emoji|icon|hatch[-_]avatar|static\\/media/i.test(src)) return true;
          // Videos inside the media lightbox dialog are always real output videos even if loop+muted+!controls
          if (v.closest('[role="dialog"]')) return false;
          // Muse mascot is a small/square muted auto-looping video without playback controls
          if (v.loop && v.muted && !v.controls) return true;
          const r = v.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && Math.max(r.width, r.height) < 220) return true;
          return false;
        };

        const vids = [...document.querySelectorAll('video, video source')]
          .map((el) => ({ el, v: el.tagName === 'SOURCE' ? el.closest('video') : el, src: el.currentSrc || el.src || '' }))
          .filter(({ v, src }) => {
            if (isMascotOrUiVideo(v, src)) return false;
            if (!inChatColumn(v)) return false;
            if (!isAfterAnchor(v)) return false;
            return true;
          })
          .map(({ src }) => src);

        // Scope strictly to actual video card wrappers (never count plain timestamps like "12:30" inside text!)
        const presentationCards = [...document.querySelectorAll('[data-testid="hatch-chat-attachment-presentation-video"]')].filter((el) => inChatColumn(el) && isAfterAnchor(el)).length;
        const durationBadges = [...document.querySelectorAll('button *, [role="button"] *, a *')].filter((el) => {
          if (el.children.length !== 0) return false;
          const t = String(el.innerText || '').trim();
          if (!/^0?:\d{2}$|^\d{1,2}:\d{2}$/.test(t)) return false;
          const card = el.closest('button, [role="button"], a');
          if (!card || !inChatColumn(card) || !isAfterAnchor(card)) return false;
          // Must accompany an image/video thumbnail or preview wrapper inside the same clickable card
          if (!card.querySelector('img, video, canvas, svg')) return false;
          return true;
        }).length;
        const videoCardCount = Math.max(presentationCards, durationBadges);

        const audios = [...document.querySelectorAll('audio[src], audio source[src]')]
          .filter((el) => inChatColumn(el.tagName === 'SOURCE' ? el.closest('audio') : el))
          .map((el) => el.currentSrc || el.src)
          .filter(Boolean);

        // Prefer muse2api's exact agent bubble selector (excludes user uploads & .ms-auto right-aligned user bubbles!)
        const agentBubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')]
          .filter((e) => !e.closest('.ms-auto') && !e.closest('form') && inChatColumn(e));
        const msgs = agentBubbles.length
          ? agentBubbles
          : [...document.querySelectorAll(${JSON.stringify(selectors.assistantMessage)})].filter((el) => inChatColumn(el));
        const lastText = msgs.length ? String(msgs[msgs.length - 1].innerText || '').trim() : '';
        // Also collect ALL text strictly AFTER this task's prompt bubble (catches Vietnamese upgrade/limit cards immediately!)
        let postAnchorText = '';
        if (anchorEl) {
          const postBlocks = [...document.querySelectorAll('div, p, span, section, article')].filter((el) => {
            if (el.children.length > 3) return false;
            if (!inChatColumn(el)) return false;
            if (!isAfterAnchor(el)) return false;
            const txt = String(el.innerText || '').trim();
            return txt.length >= 12 && txt.length <= 600;
          });
          if (postBlocks.length) {
            postAnchorText = [...new Set(postBlocks.slice(-8).map((el) => String(el.innerText || '').trim()))].join('\\n').slice(0, 1200);
          }
        }
        const alertSel = ${JSON.stringify(selectors.alertBanner || '[role="alert"]')};
        const alerts = [...document.querySelectorAll(alertSel)]
          .filter((el) => el.offsetParent !== null)
          .map((el) => String(el.innerText || '').trim())
          .filter(Boolean);
        const stopBtn = document.querySelector(${JSON.stringify(selectors.stopButton)}) || document.querySelector('button[aria-label*="Stop" i]');
        const isGenerating = Boolean(stopBtn && stopBtn.offsetParent !== null && !stopBtn.disabled);
        // Scope "Interrupted" markers strictly inside the chat column so stale right-panel history NEVER false-fails!
        const interruptedCount = [...document.querySelectorAll('div, span, p')]
          .filter((el) => {
            if (el.children.length !== 0) return false;
            if (!inChatColumn(el)) return false;
            return /^(Interrupted|Đã bị gián đoạn|Task failed)$/i.test(String(el.innerText || '').trim());
          })
          .length;
        return {
          imgs: [...new Set(imgs)],
          vids: [...new Set(vids)],
          videoCardCount,
          audios: [...new Set(audios)],
          msgCount: msgs.length,
          lastText,
          postAnchorText,
          alertText: alerts.join(' | ').slice(0, 400),
          isGenerating,
          interruptedCount,
        };
      })()`
    );
  }

  /**
   * When Muse renders a video as a clickable thumbnail card ("0:08" badge), click the newest card
   * to open the video lightbox/player, extract the real <video> src, and close the lightbox.
   */
  async _extractVideoFromNewestCard(win, selectors, seenVids, anchorTaskId = null) {
    const clicked = await this._eval(
      win,
      `(() => {
        const comp = document.querySelector(${JSON.stringify(selectors.composer)});
        const compRect = comp ? comp.getBoundingClientRect() : null;
        const anchorId = ${JSON.stringify(anchorTaskId ? String(anchorTaskId) : '')};
        const anchorEl = anchorId ? document.querySelector('[data-rev-anchor="' + anchorId + '"]') : null;
        const isAfterAnchor = (el) => {
          if (!el) return false;
          if (el.closest('[data-rev-seen="1"]')) return false;
          if (!anchorEl) return true;
          return Boolean(anchorEl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
        };
        // Prefer muse2api's exact Muse presentation video card ("Open animated video ...") strictly AFTER prompt bubble
        const rawVidContainers = [...document.querySelectorAll('[data-testid$="-presentation-video"]')]
          .filter((el) => isAfterAnchor(el));
        if (rawVidContainers.length) {
          const newestWrap = rawVidContainers[rawVidContainers.length - 1];
          const openBtn = [...newestWrap.querySelectorAll('*')].find((e) => /^Open (animated )?video/i.test(e.getAttribute('aria-label') || ''))
            || newestWrap.closest('[role="button"], button, a')
            || newestWrap.querySelector('[role="button"], button')
            || newestWrap;
          openBtn.click();
          return true;
        }
        const badges = [...document.querySelectorAll('*')].filter((el) => {
          if (el.children.length !== 0) return false;
          const t = String(el.innerText || '').trim();
          if (!/^\\d{1,2}:\\d{2}$/.test(t)) return false;
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return false;
          if (compRect && compRect.width > 100 && (r.left > compRect.right + 20 || r.right < compRect.left - 20)) return false;
          const card = el.closest('button, a, [role="button"]') || el.parentElement;
          if (!card || !isAfterAnchor(card)) return false;
          return true;
        });
        if (!badges.length) return false;
        const newest = badges[badges.length - 1];
        const card = newest.closest('button, a, [role="button"]') || newest.parentElement;
        if (card) { card.click(); return true; }
        return false;
      })()`
    ).catch(() => false);

    if (!clicked) return [];

    // Poll inside the opened media viewer dialog up to 10s until <video src> loads
    let urls = [];
    for (let i = 0; i < 12; i += 1) {
      await sleep(850);
      urls = await this._eval(
        win,
        `(() => {
          const statusClose = document.querySelector('[data-testid="hatch-status-panel-close"]');
          const statusPanel = statusClose ? (statusClose.closest('aside, section, [role="complementary"]') || statusClose.parentElement?.parentElement?.parentElement) : null;
          const found = [];
          // Prefer real <video> mounted inside the open lightbox dialog (muse2api pattern: require videoWidth > 0!)
          const dlg = [...document.querySelectorAll('[role=dialog],[aria-modal=true]')]
            .find((d) => d.getClientRects().length > 0 && getComputedStyle(d).visibility !== 'hidden' && !d.querySelector('[data-testid="connector-announcement-row"]'));
          if (dlg) {
            for (const v of dlg.querySelectorAll('video')) {
              const src = v.currentSrc || v.src || '';
              if (src && v.videoWidth > 0 && !/avatar|mascot|idle|emoji|icon|hatch[-_]avatar|static\\/media/i.test(src)) {
                found.push(src);
              }
            }
            if (found.length) return [...new Set(found)];
          }
          for (const el of document.querySelectorAll('video, video source')) {
            const v = el.tagName === 'SOURCE' ? el.closest('video') : el;
            if (statusPanel && v && statusPanel.contains(v)) continue;
            const inDialog = Boolean(v && v.closest('[role="dialog"]'));
            if (!inDialog && v && v.loop && v.muted && !v.controls) continue;
            const src = el.currentSrc || el.src || '';
            if (src && !/avatar|mascot|idle|emoji|icon|hatch[-_]avatar|static\\/media/i.test(src)) found.push(src);
          }
          return [...new Set(found)];
        })()`
      ).catch(() => []);
      if (urls.filter((u) => !seenVids.has(u)).length > 0) break;
    }

    // Close lightbox modal cleanly (muse2api button[aria-label="Close"] first, Escape fallback)
    const closedBtn = await this._eval(
      win,
      `(() => {
        const dlg = [...document.querySelectorAll('[role=dialog],[aria-modal=true]')].find((e) => e.getClientRects().length > 0);
        if (!dlg) return 'none';
        const c = [...dlg.querySelectorAll('button,[role=button]')].find((b) => /^(close|đóng|关闭|關閉)$/i.test((b.getAttribute('aria-label') || '').trim()));
        if (c) { c.click(); return 'closed'; }
        return 'no-close';
      })()`
    ).catch(() => 'err');
    if (closedBtn !== 'closed') {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    }
    await sleep(300);

    return urls.filter((u) => !seenVids.has(u));
  }

  /**
   * Click newest generated image card to open Muse's lightbox [role="dialog"] and extract full-res/2K image URL
   * instead of saving the small 498x280 chat preview thumbnail.
   */
  async _extractFullResImage(win, selectors, previewUrls, seenImgs) {
    if (!previewUrls.length) return previewUrls;
    const opened = await this._eval(
      win,
      `(() => {
        const comp = document.querySelector(${JSON.stringify(selectors.composer)});
        const compRect = comp ? comp.getBoundingClientRect() : null;
        const targetSrc = ${JSON.stringify(previewUrls[previewUrls.length - 1])};
        const imgs = [...document.querySelectorAll('[data-testid="hatch-chat-attachment-presentation-image"] img, ' + ${JSON.stringify(selectors.mediaImg)})]
          .filter((el) => {
            if (el.closest('[role="dialog"]')) return false;
            if (el.closest('[data-message-author-role="user"], [data-testid*="user-message" i]')) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 120 || r.height < 80) return false;
            if (compRect && compRect.width > 100 && (r.left > compRect.right + 20 || r.right < compRect.left - 20)) return false;
            return true;
          });
        // Prefer muse2api's exact full-res preview trigger ("Open generated image ...")
        const genBtns = [...document.querySelectorAll('button[aria-label^="Open generated image"]')]
          .filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && (!compRect || compRect.width <= 100 || (r.left <= compRect.right + 20 && r.right >= compRect.left - 20));
          });
        if (genBtns.length) {
          genBtns[genBtns.length - 1].click();
          return true;
        }
        const img = imgs.find((el) => (el.currentSrc || el.src) === targetSrc) || null;
        if (!img) return false;
        const btn = img.closest('button, a, [role="button"]') || img;
        btn.click();
        return true;
      })()`
    ).catch(() => false);

    if (!opened) return previewUrls;

    let fullUrls = [];
    for (let i = 0; i < 6; i += 1) {
      await sleep(650);
      fullUrls = await this._eval(
        win,
        `(() => {
          const dlg = [...document.querySelectorAll('[role="dialog"]')].find((d) => !d.querySelector('[data-testid="connector-announcement-row"]'));
          if (!dlg) return [];
          const out = [];
          const dl = dlg.querySelector('a[download][href], a[href*="download" i]');
          if (dl && dl.href) out.push(dl.href);
          const imgs = [...dlg.querySelectorAll('img[src]')]
            .filter((el) => {
              const w = el.naturalWidth || el.width || 0;
              const h = el.naturalHeight || el.height || 0;
              return Math.max(w, h) >= 600 && !/avatar|icon|emoji/i.test(el.src || '');
            })
            .sort((a, b) => ((b.naturalWidth || 0) * (b.naturalHeight || 0)) - ((a.naturalWidth || 0) * (a.naturalHeight || 0)));
          for (const im of imgs) out.push(im.currentSrc || im.src);
          return [...new Set(out)].filter(Boolean);
        })()`
      ).catch(() => []);
      if (fullUrls.length > 0) break;
    }

    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await sleep(250);

    const freshFull = fullUrls.filter((u) => !seenImgs.has(u));
    return freshFull.length ? freshFull : previewUrls;
  }

  /**
   * Multi-turn chat session in ONE isolated /thread/new window (used by ReAct sub-agent tool loop
   * so Muse keeps full context across tool calls without reopening a browser per step).
   */
  async openChatSession(account) {
    const settings = this.store.getSettings();
    const selectors = loadSelectors(settings.selectors);
    const slot = await this.acquireSlot(account, { visible: false, held: false });
    const win = slot.win;
    const slimSes = win && !win.isDestroyed() ? win.webContents.session : null;
    if (slimSes) slimSes.__museSlimLogin = true;

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (slimSes) slimSes.__museSlimLogin = false;
      this.releaseSlot(account.id, slot);
      if (!slot.held && win && !win.isDestroyed()) {
        try {
          win.__forceClose = true;
          win.destroy();
        } catch {}
        this._getPool(account.id);
      }
    };

    try {
      const nav = await this._gotoMuse(win, settings.app_url || DEFAULT_APP_URL);
      if (!nav.ok) {
        if (nav.detour === 'login' || nav.detour === 'checkpoint') {
          this._handleDetourStatus(account, nav.detour, nav.url);
        }
        const err = new Error(`Tài khoản bị chuyển hướng (${nav.detour}): ${nav.url}`);
        err.code = 'ACCOUNT_DETOUR';
        throw err;
      }
      await this._ensureSessionAndWakeVm(win, account);
      await this._dismissPopups(win);

      const softPushed = await this._eval(
        win,
        `(() => {
          const router = window.next && window.next.router;
          if (!location.hostname.endsWith('muse.ai') || !router || typeof router.push !== 'function') return false;
          router.push('/thread/new');
          return true;
        })()`
      ).catch(() => false);
      if (softPushed) {
        const freshDl = Date.now() + 6000;
        while (Date.now() < freshDl) {
          await sleep(300);
          const ok = await this._eval(
            win,
            `(() => {
              const hydration = document.querySelector('[data-hatch-shell-hydration-state]');
              const ready = document.readyState === 'complete'
                && !!document.querySelector('textarea')
                && (!hydration || hydration.getAttribute('data-hatch-shell-hydration-state') === 'hydrated');
              const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')].filter((e) => !e.closest('.ms-auto') && !e.closest('form'));
              return ready && location.pathname === '/thread/new' && bubbles.length === 0;
            })()`
          ).catch(() => false);
          if (ok) break;
        }
      }
    } catch (err) {
      close();
      throw err;
    }

    const send = async (prompt, timeoutSec = 90) => {
      const beforeState = await this._eval(
        win,
        `(() => {
          const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')]
            .filter((e) => !e.closest('.ms-auto') && !e.closest('form'));
          return { count: bubbles.length, last: bubbles.length ? String(bubbles[bubbles.length - 1].innerText || '').trim() : '' };
        })()`
      ).catch(() => ({ count: 0, last: '' }));

      await this._sendPrompt(win, selectors, String(prompt || '').trim());
      const deadline = Date.now() + Math.max(20, Number(timeoutSec) || 90) * 1000;
      let lastText = '';
      let stablePolls = 0;

      while (Date.now() < deadline) {
        await sleep(1000);
        await this._denyInlineApprovals(win);
        const state = await this._eval(
          win,
          `(() => {
            const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')]
              .filter((e) => !e.closest('.ms-auto') && !e.closest('form'));
            const last = bubbles.length ? String(bubbles[bubbles.length - 1].innerText || '').trim() : '';
            const stop = document.querySelector('button[aria-label*="Stop" i]');
            const generating = Boolean(stop && stop.offsetParent !== null && !stop.disabled);
            return { count: bubbles.length, last, generating };
          })()`
        ).catch(() => ({ count: 0, last: '', generating: false }));

        const isNewReply = state.count > beforeState.count || (state.last && state.last !== beforeState.last);
        if (isNewReply && state.last) {
          if (state.last === lastText && !state.generating) {
            stablePolls += 1;
            if (stablePolls >= 2) return state.last;
          } else {
            lastText = state.last;
            stablePolls = 0;
          }
        }
      }
      if (lastText) return lastText;
      throw new Error(`Hết thời gian chờ phản hồi agent (${timeoutSec}s).`);
    };

    return { send, close, account };
  }

  /**
   * muse2api-compatible text/code chat runner for using logged-in Muse accounts
   * (including video-weekly-limited accounts!) as parallel sub-agent workers for Gemini Master Orchestrator.
   */
  async chat(account, { prompt, timeoutSec = 120, closeAfterChat = true } = {}) {
    const startedAt = Date.now();
    const settings = this.store.getSettings();
    const selectors = loadSelectors(settings.selectors);
    const textPrompt = String(prompt || '').trim();
    if (!textPrompt) throw new Error('Prompt trống.');

    const slot = await this.acquireSlot(account, { visible: false, held: false });
    const win = slot.win;
    const slimSes = win && !win.isDestroyed() ? win.webContents.session : null;
    if (slimSes) slimSes.__museSlimLogin = true; // Sub-agent chat doesn't need heavy images/videos!

    try {
      const nav = await this._gotoMuse(win, settings.app_url || DEFAULT_APP_URL);
      if (!nav.ok) {
        if (nav.detour === 'login' || nav.detour === 'checkpoint') {
          this._handleDetourStatus(account, nav.detour, nav.url);
        }
        const err = new Error(`Tài khoản bị chuyển hướng (${nav.detour}): ${nav.url}`);
        err.code = 'ACCOUNT_DETOUR';
        throw err;
      }

      await this._ensureSessionAndWakeVm(win, account);
      await this._dismissPopups(win);

      // Soft-route to a completely empty /thread/new (muse2api pattern)
      const softPushed = await this._eval(
        win,
        `(() => {
          const router = window.next && window.next.router;
          if (!location.hostname.endsWith('muse.ai') || !router || typeof router.push !== 'function') return false;
          router.push('/thread/new');
          return true;
        })()`
      ).catch(() => false);
      if (softPushed) {
        const freshDl = Date.now() + 6000;
        while (Date.now() < freshDl) {
          await sleep(300);
          const ok = await this._eval(
            win,
            `(() => {
              const hydration = document.querySelector('[data-hatch-shell-hydration-state]');
              const ready = document.readyState === 'complete'
                && !!document.querySelector('textarea')
                && (!hydration || hydration.getAttribute('data-hatch-shell-hydration-state') === 'hydrated');
              const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')].filter((e) => !e.closest('.ms-auto') && !e.closest('form'));
              return ready && location.pathname === '/thread/new' && bubbles.length === 0;
            })()`
          ).catch(() => false);
          if (ok) break;
        }
      }

      await this._sendPrompt(win, selectors, textPrompt);
      const deadline = Date.now() + Math.max(20, Number(timeoutSec) || 120) * 1000;
      let lastText = '';
      let stablePolls = 0;

      while (Date.now() < deadline) {
        await sleep(1100);
        await this._denyInlineApprovals(win);
        const state = await this._eval(
          win,
          `(() => {
            const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')]
              .filter((e) => !e.closest('.ms-auto') && !e.closest('form'));
            const last = bubbles.length ? String(bubbles[bubbles.length - 1].innerText || '').trim() : '';
            const stop = document.querySelector('button[aria-label*="Stop" i]');
            const generating = Boolean(stop && stop.offsetParent !== null && !stop.disabled);
            return { count: bubbles.length, last, generating };
          })()`
        ).catch(() => ({ count: 0, last: '', generating: false }));

        if (state.count > 0 && state.last) {
          if (state.last === lastText && !state.generating) {
            stablePolls += 1;
            if (stablePolls >= 2) {
              return {
                ok: true,
                text: lastText,
                accountId: account.id,
                accountName: account.name,
                elapsedMs: Date.now() - startedAt,
              };
            }
          } else {
            lastText = state.last;
            stablePolls = 0;
          }
        }
      }
      if (lastText) {
        return {
          ok: true,
          text: lastText,
          partial: true,
          accountId: account.id,
          accountName: account.name,
          elapsedMs: Date.now() - startedAt,
        };
      }
      throw new Error(`Hết thời gian chờ phản hồi chat (${timeoutSec}s).`);
    } finally {
      if (slimSes) slimSes.__museSlimLogin = false;
      this.releaseSlot(account.id, slot);
      if (closeAfterChat && !slot.held && win && !win.isDestroyed()) {
        try {
          win.__forceClose = true;
          win.destroy();
        } catch {}
        this._getPool(account.id);
      }
    }
  }

  /**
   * muse2api-style session verification + VM wake API (runs strictly through the account's own
   * Electron session so it inherits exact cookies & proxy with zero real-IP leak).
   */
  async _ensureSessionAndWakeVm(win, account) {
    const ses = win?.webContents?.session;
    if (!ses || typeof ses.fetch !== 'function') return { ok: true, skipped: true };
    const fetchJson = async (url, opts = {}) => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 10000);
      try {
        const res = await ses.fetch(url, {
          ...opts,
          signal: ctrl.signal,
          headers: {
            Accept: 'application/json',
            Origin: 'https://muse.ai',
            Referer: 'https://muse.ai/thread/new',
            ...(opts.headers || {}),
          },
        });
        let body = {};
        if (String(res.headers.get('content-type') || '').includes('application/json')) {
          body = await res.json().catch(() => ({}));
        }
        return { status: res.status, ok: res.ok, body };
      } finally {
        clearTimeout(t);
      }
    };
    try {
      const sess = await fetchJson('https://muse.ai/api/session');
      if (sess.status === 401 || sess.status === 403) {
        this.store.updateAccount(account.id, {
          cookie_status: 'logged_out',
          cookie_checked_at: new Date().toISOString(),
          note: `Session hết hạn (HTTP ${sess.status})`,
        });
        this.closeAccount(account.id);
        const err = new Error(`Session Muse hết hạn (HTTP ${sess.status}) — cần đăng nhập lại.`);
        err.code = 'ACCOUNT_DETOUR';
        err.failover = true;
        throw err;
      }
      const vmId = sess.body?.vm_id;
      let vmState = String(sess.body?.vm_state || '').toUpperCase();
      if (vmId && vmState && vmState !== 'RUNNING' && vmState !== 'DISABLED') {
        const uuid = typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        this.log('info', `[${account.name}] Đang đánh thức container Muse (${vmState} → RUNNING)…`);
        await fetchJson('https://muse.ai/api/hatch/vm/wake', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ vm_id: vmId, retry_count: 0, connect_attempt_id: uuid }),
        }).catch(() => {});
        const wakeDeadline = Date.now() + 14000;
        while (Date.now() < wakeDeadline) {
          await sleep(2000);
          const poll = await fetchJson('https://muse.ai/api/session').catch(() => null);
          if (poll?.ok && poll.body?.vm_state) {
            vmState = String(poll.body.vm_state).toUpperCase();
            if (vmState === 'RUNNING') {
              this.log('info', `[${account.name}] Container Muse đã sẵn sàng (RUNNING).`);
              break;
            }
          }
        }
      }
      return { ok: true, vmId, vmState };
    } catch (err) {
      if (err?.code === 'ACCOUNT_DETOUR') throw err;
      return { ok: true, skipped: true };
    }
  }

  /**
   * muse2api DENY_APPROVALS: automatically click Deny on inline public-link/file approval cards
   * so generation never blocks waiting for user confirmation and results stay private.
   */
  async _denyInlineApprovals(win) {
    return this._eval(
      win,
      `(() => {
        const denied = [];
        for (const card of document.querySelectorAll('[data-testid="hatch-inline-approval-card"]')) {
          const btn = [...card.querySelectorAll('button,[role=button]')]
            .find((b) => /^(deny|decline|reject|don.t allow|từ chối|không cho phép)$/i.test((b.innerText || '').trim()));
          if (btn && !btn.disabled) {
            btn.click();
            denied.push(card.getAttribute('aria-label') || 'approval request');
          }
        }
        return denied;
      })()`
    ).catch(() => []);
  }

  async _tryAutoApprove(win, selectors) {
    return this._eval(
      win,
      `(() => {
        const re = ${APPROVE_LABEL_RE.toString()};
        const btns = [...document.querySelectorAll(${JSON.stringify(selectors.approveButton)})];
        for (const b of btns) {
          if (b.disabled || b.offsetParent === null) continue;
          const label = String(b.innerText || b.getAttribute('aria-label') || '').trim();
          if (re.test(label)) { b.click(); return label; }
        }
        return null;
      })()`
    ).catch(() => null);
  }

  async _downloadMedia(win, mediaUrl, outputPath) {
    const urlStr = String(mediaUrl || '');
    const isHttp = /^https?:\/\//i.test(urlStr);

    // 1) Try Electron session.fetch (no browser CORS block, preserves cookies & proxy!)
    if (isHttp && win?.webContents?.session?.fetch) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const res = await win.webContents.session.fetch(urlStr, {
            headers: { Referer: 'https://muse.ai/' },
          });
          if (res.ok) {
            const buf = Buffer.from(await res.arrayBuffer());
            fs.mkdirSync(path.dirname(outputPath), { recursive: true });
            fs.writeFileSync(outputPath, buf);
            return { path: outputPath, bytes: buf.length, mime: res.headers.get('content-type') || 'application/octet-stream' };
          }
        } catch {
          if (attempt === 0) await sleep(600);
        }
      }
    }

    // 2) Try in-page fetch (without credentials first to avoid CORS wildcard error, then with credentials for blob/same-origin)
    if (win && !win.isDestroyed()) {
      try {
        const dataUrl = await this._eval(
          win,
          `(async () => {
            let res;
            try {
              res = await fetch(${JSON.stringify(urlStr)});
            } catch {
              res = await fetch(${JSON.stringify(urlStr)}, { credentials: 'include' });
            }
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const blob = await res.blob();
            return new Promise((resolve, reject) => {
              const fr = new FileReader();
              fr.onload = () => resolve(fr.result);
              fr.onerror = reject;
              fr.readAsDataURL(blob);
            });
          })()`
        );
        const m = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
        if (m) {
          const buf = Buffer.from(m[2], 'base64');
          fs.mkdirSync(path.dirname(outputPath), { recursive: true });
          fs.writeFileSync(outputPath, buf);
          return { path: outputPath, bytes: buf.length, mime: m[1] };
        }
      } catch {
        // Fall through to Node fetch
      }
    }

    // 3) Final fallback: direct Node fetch for https CDN URLs
    if (isHttp) {
      const res = await fetch(urlStr, { headers: { Referer: 'https://muse.ai/' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, buf);
      return { path: outputPath, bytes: buf.length, mime: res.headers.get('content-type') || 'application/octet-stream' };
    }

    throw new Error('Không đọc được dữ liệu media.');
  }

  _throwQuotaOrLimit(account, kind, rawText) {
    const now = Date.now();
    const fresh = this.store.getAccount(account.id) || account;
    const isWeekly = kind === 'weekly_limit';
    const isDaily = kind === 'daily_limit';
    const isHourly = !isWeekly && !isDaily && (/hourly|rate\s*limit|too many requests|slow down/i.test(String(rawText || '')));
    const waitMs = isWeekly
      ? 7 * 24 * 60 * 60 * 1000
      : (isDaily ? 24 * 60 * 60 * 1000 : (isHourly ? 65 * 60 * 1000 : 12 * 60 * 60 * 1000));

    // Preserve existing unlock timestamp if already in an active cooldown of same/longer tier
    // (never push a 7-day weekly limit back to now+7d when an account is accidentally re-hit!)
    const existingCd = fresh.cooldown_until ? Date.parse(fresh.cooldown_until) : 0;
    const existingReason = String(fresh.cooldown_reason || fresh.quota_text || '').toLowerCase();
    const existingIsWeekly = /weekly|tuần|7 ngày/.test(existingReason);
    const existingIsDaily = /daily|24h/.test(existingReason);
    const shouldKeepExisting =
      existingCd > now && (
        (isWeekly && existingIsWeekly) ||
        (isDaily && (existingIsDaily || existingIsWeekly)) ||
        isHourly
      );
    const until = shouldKeepExisting ? new Date(existingCd) : new Date(now + waitMs);
    const label = isWeekly
      ? 'Weekly limit (nghỉ 7 ngày)'
      : (isDaily ? 'Daily limit (nghỉ 24h)' : (isHourly ? 'Hourly limit (nghỉ 65p)' : 'Hết hạn mức'));
    this.store.updateAccount(account.id, {
      quota_exhausted: !isHourly,
      quota_percent: isHourly ? (fresh.quota_percent || 0) : 100,
      quota_text: label,
      quota_reset: isWeekly || existingIsWeekly
        ? until.toLocaleDateString('vi-VN')
        : until.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
      quota_checked_at: new Date().toISOString(),
      cooldown_until: until.toISOString(),
      cooldown_reason: label,
    });
    if (shouldKeepExisting) {
      this.log('info', `[${account.name}] Vẫn đang ${label} — giữ nguyên mốc mở khóa cũ (${until.toLocaleString('vi-VN')}), không cộng dồn.`);
    }
    this.closeAccount(account.id);
    const err = new Error(`Tài khoản hết hạn mức (${label}): ${String(rawText || '').slice(0, 140)}`);
    err.code = isWeekly ? 'WEEKLY_LIMIT' : (isDaily ? 'DAILY_LIMIT' : (isHourly ? 'HOURLY_LIMIT' : 'QUOTA_EXHAUSTED'));
    err.failover = true;
    throw err;
  }

  showSlotWindow(accountId, slotId = null) {
    const pool = this._getPool(accountId);
    const slot = (slotId && pool.find((s) => s.slotId === slotId)) || pool.find((s) => s.busy) || pool[0];
    if (!slot || !slot.win || slot.win.isDestroyed()) return false;
    try {
      slot.win.setBounds({ x: 120, y: 60, width: 1180, height: 760 });
      slot.win.show();
      slot.win.focus();
      return true;
    } catch {
      return false;
    }
  }

  hideSlotWindow(accountId, slotId = null) {
    const pool = this._getPool(accountId);
    const slot = (slotId && pool.find((s) => s.slotId === slotId)) || pool.find((s) => s.busy) || pool[0];
    if (!slot || !slot.win || slot.win.isDestroyed()) return false;
    try {
      slot.win.setPosition(-3200, -3200);
      slot.win.hide();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Execute one Muse generation step inside its own dedicated slot window.
   */
  async generateOnce({ account, task, promptText, refFiles = [], step = 'main', isAborted, onProgress, onSlot, outDir, ext }) {
    const settings = this.store.getSettings();
    const selectors = loadSelectors(settings.selectors);
    const wantVideo = step !== 'keyframe' && task.type === 'video';
    const timeoutSec = wantVideo ? Number(settings.video_timeout || 420) : Number(settings.image_timeout || 180);
    const maxNudges = Math.max(0, Number(settings.nudge_count ?? 0));
    const maxItems = wantVideo ? 1 : Math.min(4, Math.max(1, Number(task.count) || 1));

    const slot = await this.acquireSlot(account, { visible: false });
    onSlot?.(slot);
    const win = slot.win;
    let currentStage = '1/5 Mở Muse';

    try {
      this.log('info', `[${account.name}] ${task.name}: Bước 1/5 - Mở Muse (${slot.slotId})`);
      onProgress?.(10, `Đang mở Muse (${slot.slotId})…`);
      const nav = await this._gotoMuse(win, settings.app_url || DEFAULT_APP_URL);
      if (!nav.ok) {
        if (nav.detour === 'login' || nav.detour === 'checkpoint') {
          this._handleDetourStatus(account, nav.detour, nav.url);
        }
        const err = new Error(`Tài khoản bị chuyển hướng (${nav.detour}): ${nav.url}`);
        err.code = 'ACCOUNT_DETOUR';
        err.failover = true;
        throw err;
      }

      // Pre-flight session verify & VM wake via Muse API (through account's own proxy/cookies)
      await this._ensureSessionAndWakeVm(win, account);

      // Open a clean, EMPTY /thread/new via Next.js router first (muse2api SOFT_NEW_THREAD pattern)
      // — eliminates workspace disconnects & guarantees ZERO old videos/images/limit cards in the DOM!
      const openSideChat = async () => {
        await this._dismissPopups(win);
        const softPushed = await this._eval(
          win,
          `(() => {
            const router = window.next && window.next.router;
            if (!location.hostname.endsWith('muse.ai') || !router || typeof router.push !== 'function') return false;
            router.push('/thread/new');
            return true;
          })()`
        ).catch(() => false);
        if (softPushed) {
          const freshDeadline = Date.now() + 6000;
          while (Date.now() < freshDeadline) {
            await sleep(350);
            const isFresh = await this._eval(
              win,
              `(() => {
                const body = document.body ? document.body.innerText : '';
                const hydration = document.querySelector('[data-hatch-shell-hydration-state]');
                const ready = document.readyState === 'complete'
                  && !!document.querySelector('textarea')
                  && (!hydration || hydration.getAttribute('data-hatch-shell-hydration-state') === 'hydrated')
                  && !body.includes('Connecting...');
                const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')].filter((e) => !e.closest('.ms-auto') && !e.closest('form'));
                return ready && location.pathname === '/thread/new' && bubbles.length === 0;
              })()`
            ).catch(() => false);
            if (isFresh) return true;
          }
        }
        // Fallback: click UI chat switcher if Next.js router isn't exposed
        const chatSwitched = await this._eval(
          win,
          `(() => {
            const direct = document.querySelector(${JSON.stringify(selectors.newChatButton)});
            const isSwitcher = direct && direct.getAttribute('data-testid') === 'hatch-chat-switcher-trigger';
            if (direct && !isSwitcher) {
              direct.click();
              return 'direct';
            }
            const trigger = document.querySelector('[data-testid="hatch-chat-switcher-trigger"]') || direct;
            if (!trigger) return 'none';
            trigger.dispatchEvent(new PointerEvent('pointerdown', {
              bubbles: true, cancelable: true, view: window, button: 0, ctrlKey: false, pointerType: 'mouse'
            }));
            trigger.click();
            return 'opened_switcher';
          })()`
        ).catch(() => 'error');
        if (chatSwitched === 'opened_switcher') {
          await sleep(600);
          await this._eval(
            win,
            `(() => {
              const btns = Array.from(document.querySelectorAll('button, [role="menuitem"], a'));
              const newSide = btns.find(b => {
                const txt = (b.innerText || b.textContent || b.getAttribute('aria-label') || '').trim();
                return /đoạn chat phụ mới|new side chat|cuộc trò chuyện mới|new chat/i.test(txt);
              });
              if (newSide) {
                newSide.click();
                return true;
              }
              return false;
            })()`
          ).catch(() => false);
          await sleep(1000);
        } else {
          await sleep(900);
        }
      };

      currentStage = '2/5 Mở đoạn chat phụ mới';
      this.log('info', `[${account.name}] ${task.name}: Bước 2/5 - Mở đoạn chat phụ mới`);
      await openSideChat();
      let before = await this._snapshotMedia(win, selectors);
      // If chat still contains old media/messages from another parallel slot, reload Muse and open a fresh side chat once
      if ((before.imgs.length > 0 || before.vids.length > 0 || before.msgCount > 2) && before.isGenerating) {
        await this._gotoMuse(win, settings.app_url || DEFAULT_APP_URL);
        await openSideChat();
        before = await this._snapshotMedia(win, selectors);
      }
      const seenImgs = new Set(before.imgs);
      const seenVids = new Set(before.vids);
      const accMediaKey = String(account.id);
      if (!this._seenMediaKeysByAccount.has(accMediaKey)) this._seenMediaKeysByAccount.set(accMediaKey, new Set());
      if (!this._seenMediaHashesByAccount.has(accMediaKey)) this._seenMediaHashesByAccount.set(accMediaKey, new Set());
      const accSeenKeys = this._seenMediaKeysByAccount.get(accMediaKey);
      const accSeenHashes = this._seenMediaHashesByAccount.get(accMediaKey);
      const normMediaKey = (u) => {
        try {
          const parsed = new URL(String(u || ''));
          return parsed.origin + parsed.pathname;
        } catch {
          return String(u || '').split('?')[0];
        }
      };
      const isFreshUrl = (u) => {
        if (!u) return false;
        if (BAD_MEDIA_URL_RE.test(String(u))) return false;
        if (seenImgs.has(u) || seenVids.has(u)) return false;
        if (accSeenKeys.has(normMediaKey(u))) return false;
        return true;
      };

      if (refFiles.length) {
        currentStage = `3/5 Đính kèm ${refFiles.length} ảnh`;
        this.log('info', `[${account.name}] ${task.name}: Bước 3/5 - Đính kèm ${refFiles.length} ảnh tham chiếu`);
        onProgress?.(20, `Đang tải ${refFiles.length} ảnh tham chiếu…`);
        await this._attachFiles(win, selectors.fileInput, refFiles);
      }

      currentStage = '4/5 Gửi prompt';
      onProgress?.(30, 'Đang gửi prompt tới Muse…');
      // Capture pre-send baseline right before attaching / sending so fast outputs are NEVER swallowed into seenImgs/seenVids!
      const preSendSnap = await this._snapshotMedia(win, selectors);
      for (const u of preSendSnap.imgs) seenImgs.add(u);
      for (const u of preSendSnap.vids) seenVids.add(u);
      const beforeVideoCards = Math.max(Number(before.videoCardCount || 0), Number(preSendSnap.videoCardCount || 0));
      const beforeMsgCount = Math.max(Number(before.msgCount || 0), Number(preSendSnap.msgCount || 0));

      // Tag every existing attachment node in the DOM as seen BEFORE sending our prompt
      await this._eval(
        win,
        `(() => {
          for (const el of document.querySelectorAll('[data-testid="hatch-chat-attachment-presentation-image"], [data-testid="hatch-chat-attachment-presentation-video"]')) {
            el.setAttribute('data-rev-seen', '1');
          }
          for (const old of document.querySelectorAll('[data-rev-anchor]')) {
            old.removeAttribute('data-rev-anchor');
          }
        })()`
      ).catch(() => {});

      // Humanized jitter (900-2200ms) to avoid robotic synchronized bursts across accounts
      await sleep(900 + Math.floor(Math.random() * 1300));
      // Reset per-tab network media sniffer right before sending prompt
      this._netMediaByWcId.set(win.webContents.id, { vids: [], imgs: [] });
      await this._sendPrompt(win, selectors, promptText);
      // Tag the exact user message bubble containing our prompt as the DOM anchor for THIS task!
      const promptNeedle = String(task.prompt || promptText || '').trim().slice(0, 32).toLowerCase();
      await this._eval(
        win,
        `(() => {
          const needle = ${JSON.stringify(promptNeedle)};
          const tid = ${JSON.stringify(String(task.id))};
          if (!needle) return false;
          const all = [...document.querySelectorAll('div, p, span')].filter((el) => {
            if (el.children.length > 2) return false;
            const txt = String(el.innerText || '').trim().toLowerCase();
            return txt.length >= needle.length && txt.includes(needle);
          });
          if (all.length) {
            const target = all[all.length - 1];
            target.setAttribute('data-rev-anchor', tid);
            return true;
          }
          return false;
        })()`
      ).catch(() => false);
      this.log('info', `[${account.name}] ${task.name}: Bước 4/5 - Đã gửi prompt, chờ Muse phản hồi`);
      currentStage = '5/5 Chờ Muse tạo & tải media';
      await sleep(900);

      // Only add images that belong to user-uploaded references (already excluded by inChatColumn);
      // do NOT blindly swallow fast-rendered assistant media into seenImgs/seenVids!
      const threadUrl = win.webContents.getURL();
      this.store.recordThread(task.id, threadUrl, account.id);
      this.store.updateTask(task.id, { thread_url: threadUrl });

      let nudgesUsed = 0;
      let lastHandledText = String(preSendSnap.lastText || '').trim();
      let lastObservedText = lastHandledText;
      let stableTextPolls = 0;
      let lastAlertText = String(preSendSnap.alertText || '').trim();
      let lastInterruptedCount = Number(preSendSnap.interruptedCount || 0);
      let sawWorkingAck = false;
      let lastTextAt = Date.now();
      const startedAt = Date.now();
      const deadline = startedAt + timeoutSec * 1000;
      const foundUrls = [];

      while (Date.now() < deadline) {
        if (isAborted?.()) throw new Error('Đã dừng bởi người dùng');
        slot.lastUsed = Date.now();

        // Catch mid-generation logout / checkpoint redirect immediately
        const curUrl = win.webContents.getURL();
        if (isAccountDetour(curUrl)) {
          const where = detourWhere(curUrl);
          if (where === 'login' || where === 'checkpoint') {
            this._handleDetourStatus(account, where, curUrl);
          }
          const err = new Error(`Tài khoản bị chuyển hướng giữa chừng (${where}): ${curUrl}`);
          err.code = 'ACCOUNT_DETOUR';
          err.failover = true;
          throw err;
        }

        // muse2api pattern: deny inline public-link/file approval cards so tasks never stall & stay private
        const deniedCards = await this._denyInlineApprovals(win);
        if (Array.isArray(deniedCards) && deniedCards.length > 0) {
          this.log('info', `[${account.name}] Tự từ chối thẻ công khai (${deniedCards.join(', ')}) cho ${task.name}`);
        }
        if (settings.auto_approve !== false) {
          const approved = await this._tryAutoApprove(win, selectors);
          if (approved) {
            this.log('info', `[${account.name}] Tự bấm xác nhận "${approved}" cho ${task.name}`);
          }
        }

        const snap = await this._snapshotMedia(win, selectors, task.id, promptNeedle);
        let candidates = wantVideo
          ? snap.vids.filter((u) => isFreshUrl(u))
          : snap.imgs.filter((u) => isFreshUrl(u));

        // ONLY treat reply text as a new completed video if the text ACTUALLY changed after sending our prompt!
        // Prevents re-clicking an OLD video thumbnail card when side-chat switching stays on a prior chat.
        const preTextTrim = String(preSendSnap.lastText || '').trim();
        const curTextTrim = String(snap.lastText || '').trim();
        const textIsNew = Boolean(curTextTrim && curTextTrim !== preTextTrim);
        const videoDoneReply = wantVideo && textIsNew && !snap.isGenerating
          && /(here's your .*video|your .*video is ready|đây là video|video của bạn đã sẵn sàng|đã tạo xong video|video đã hoàn tất)/i.test(curTextTrim);
        if (wantVideo && candidates.length === 0 && ((snap.videoCardCount || 0) > beforeVideoCards || videoDoneReply)) {
          onProgress?.(78, 'Phát hiện thẻ video mới — đang lấy link tải…');
          const extracted = await this._extractVideoFromNewestCard(win, selectors, seenVids, task.id);
          candidates = extracted.filter((u) => isFreshUrl(u));
          if (extracted.length > 0 && candidates.length === 0) {
            for (const u of extracted) seenVids.add(u);
            this.log('warn', `[${account.name}] ${task.name}: Bỏ qua thẻ video cũ trùng URL từ task trước — tiếp tục chờ video mới.`);
          }
        }

        // Network Sniffer fallback: VIDEO ONLY, and ONLY after Muse finishes generating
        // and a post-anchor video card/element (or completion reply) actually exists!
        // Prevents grabbing an OLD video buffering above the prompt bubble while the new video is still rendering.
        if (
          wantVideo &&
          candidates.length === 0 &&
          !snap.isGenerating &&
          ((snap.videoCardCount || 0) > 0 || (snap.vids || []).length > 0 || videoDoneReply)
        ) {
          const netBucket = this._netMediaByWcId.get(win.webContents.id);
          if (netBucket) {
            const netHits = netBucket.vids.filter((u) => isFreshUrl(u));
            if (netHits.length > 0) {
              candidates = netHits;
            }
          }
        }

        if (candidates.length > 0) {
          await this._waitIdle(win, selectors, 15000);
          const finalSnap = await this._snapshotMedia(win, selectors, task.id, promptNeedle);
          const allNew = wantVideo
            ? finalSnap.vids.filter((u) => isFreshUrl(u))
            : finalSnap.imgs.filter((u) => isFreshUrl(u));
          let resolved = [...candidates, ...allNew];
          if (!wantVideo && resolved.length > 0) {
            resolved = await this._extractFullResImage(win, selectors, resolved, seenImgs);
            resolved = resolved.filter((u) => isFreshUrl(u));
          }
          for (const u of resolved) {
            if (!foundUrls.includes(u)) foundUrls.push(u);
          }
          if (!foundUrls.length) {
            await sleep(1500);
            continue;
          }
          onProgress?.(82, `Đã nhận ${foundUrls.length}/${maxItems} ${wantVideo ? 'video' : 'ảnh'}…`);
          break;
        }

        // 0) Detect "Interrupted" immediately so we never wait 420s on a dead generation!
        if ((snap.interruptedCount || 0) > lastInterruptedCount) {
          lastInterruptedCount = snap.interruptedCount;
          if (nudgesUsed < maxNudges) {
            nudgesUsed += 1;
            this.log('warn', `[${account.name}] ${task.name}: Muse báo Interrupted → nhắc tạo lại (${nudgesUsed}/${maxNudges})`);
            await this._sendPrompt(win, selectors, nudgeText('error', wantVideo ? 'video' : 'image', task.ratio || '16:9', nudgesUsed));
            lastTextAt = Date.now();
            await sleep(2500);
            continue;
          }
          throw new Error('Muse bị gián đoạn (Interrupted) khi đang tạo — chuyển thử lại ngay.');
        }

        // 0.5) Immediate limit/restriction check on ALL text strictly AFTER this task's prompt bubble
        // (catches Vietnamese upgrade cards & English 7-day limit messages WITHOUT waiting for stableTextPolls or !isGenerating!)
        const postTxt = String(snap.postAnchorText || '').trim();
        const immediateCandidate = postTxt || (String(snap.lastText || '').trim() !== String(preSendSnap.lastText || '').trim() ? String(snap.lastText || '').trim() : '');
        if (immediateCandidate) {
          const pKind = classifyReply(immediateCandidate);
          if (pKind === 'quota' || pKind === 'daily_limit' || pKind === 'weekly_limit') {
            this.store.updateTask(task.id, { last_reply: immediateCandidate.slice(0, 600) });
            this._throwQuotaOrLimit(account, pKind, immediateCandidate);
          }
          if (pKind === 'unsupported') {
            const freshAcc = this.store.getAccount(account.id) || account;
            const prevCd = freshAcc.cooldown_until ? Date.parse(freshAcc.cooldown_until) : 0;
            const prevIsRestrict = /hạn chế|vùng|region|không hỗ trợ|unsupported/i.test(String(freshAcc.cooldown_reason || ''));
            const keepPrev = prevCd > Date.now() && prevIsRestrict;
            const until = keepPrev ? new Date(prevCd) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
            this.store.updateAccount(account.id, {
              cooldown_until: until.toISOString(),
              cooldown_reason: wantVideo ? 'Hạn chế vùng/TK (nghỉ 7 ngày)' : 'Không hỗ trợ tính năng (nghỉ 7 ngày)',
              consecutive_errors: (freshAcc.consecutive_errors || 0) + 1,
            });
            this.log(
              'warn',
              `[${account.name}] ${task.name}: Muse báo hạn chế/không hỗ trợ (${immediateCandidate.slice(0, 120)}) → ${keepPrev ? `giữ nguyên mốc mở khóa cũ (${until.toLocaleDateString('vi-VN')})` : 'tạm nghỉ 7 ngày'}, đóng cửa sổ & chuyển TK khác`
            );
            this.closeAccount(account.id);
            const err = new Error(`Muse không hỗ trợ tính năng này trên tài khoản hiện tại: ${immediateCandidate.slice(0, 160)}`);
            err.code = 'UNSUPPORTED';
            err.failover = true;
            throw err;
          }
        }

        // 1) Inspect visible toast/alert error banners immediately
        const alertNow = String(snap.alertText || '').trim();
        if (alertNow && alertNow !== lastAlertText) {
          lastAlertText = alertNow;
          const aKind = classifyReply(alertNow);
          this.store.updateTask(task.id, { last_reply: alertNow });
          if (aKind === 'quota' || aKind === 'daily_limit' || aKind === 'weekly_limit') {
            this._throwQuotaOrLimit(account, aKind, alertNow);
          }
          if (aKind === 'error' || aKind === 'busy' || aKind === 'refusal') {
            // Do NOT spam nudge prompts on busy/error/refusal alerts (each nudge burns video quota on Muse!)
            if (aKind === 'busy') {
              this.log('warn', `[${account.name}] ${task.name}: Muse báo bận (${alertNow.slice(0, 80)}) — chờ phản hồi, không spam prompt mới.`);
            } else {
              throw new Error(`Muse báo lỗi (${aKind}): ${alertNow.slice(0, 180)}`);
            }
          }
        }

        // 2) Inspect streamed assistant text content (works even when msgCount stays constant!)
        const curText = String(snap.lastText || '').trim();
        if (curText && curText !== lastObservedText) {
          lastObservedText = curText;
          stableTextPolls = 0;
          lastTextAt = Date.now();
        } else if (curText && curText !== lastHandledText && !snap.isGenerating) {
          stableTextPolls += 1;
        }

        // Classify once Muse stops generating AND text stabilized for >= 2 polls (avoids interrupting streaming!)
        if (curText && curText !== lastHandledText && snap.msgCount >= beforeMsgCount && !snap.isGenerating && stableTextPolls >= 2) {
          lastHandledText = curText;
          stableTextPolls = 0;
          this.store.updateTask(task.id, { last_reply: curText.slice(0, 600) });
          const kind = classifyReply(curText);

          if (kind === 'quota' || kind === 'daily_limit' || kind === 'weekly_limit') {
            this._throwQuotaOrLimit(account, kind, curText);
          }
          if (kind === 'working') {
            sawWorkingAck = true;
          }
          if (kind === 'unsupported') {
            const freshAcc = this.store.getAccount(account.id) || account;
            const prevCd = freshAcc.cooldown_until ? Date.parse(freshAcc.cooldown_until) : 0;
            const prevIsRestrict = /hạn chế|vùng|region|không hỗ trợ|unsupported/i.test(String(freshAcc.cooldown_reason || ''));
            const keepPrev = prevCd > Date.now() && prevIsRestrict;
            const until = keepPrev ? new Date(prevCd) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
            this.store.updateAccount(account.id, {
              cooldown_until: until.toISOString(),
              cooldown_reason: wantVideo ? 'Hạn chế vùng/TK (nghỉ 7 ngày)' : 'Không hỗ trợ tính năng (nghỉ 7 ngày)',
              consecutive_errors: (freshAcc.consecutive_errors || 0) + 1,
            });
            this.log(
              'warn',
              `[${account.name}] ${task.name}: Muse báo hạn chế/không hỗ trợ (${curText.slice(0, 120)}) → ${keepPrev ? `giữ nguyên mốc mở khóa cũ (${until.toLocaleDateString('vi-VN')})` : 'tạm nghỉ 7 ngày'}, đóng cửa sổ & chuyển TK khác`
            );
            this.closeAccount(account.id);
            const err = new Error(`Muse không hỗ trợ tính năng này trên tài khoản hiện tại: ${curText.slice(0, 160)}`);
            err.code = 'UNSUPPORTED';
            err.failover = true;
            throw err;
          }
          if (kind === 'refusal' || kind === 'busy' || kind === 'error') {
            this.log('warn', `[${account.name}] ${task.name}: Muse trả lời (${kind}): ${curText.slice(0, 140)}`);
            throw new Error(`Muse không tạo được (${kind}): ${curText.slice(0, 180)}`);
          }
          if (kind === 'clarify') {
            if (nudgesUsed < Math.min(maxNudges, 1)) {
              nudgesUsed += 1;
              const nudge = nudgeText('clarify', wantVideo ? 'video' : 'image', task.ratio || '16:9', nudgesUsed);
              this.log('warn', `[${account.name}] ${task.name}: Muse hỏi xác nhận → tự chọn phương án mặc định (1/1)`);
              onProgress?.(50, 'Tự xác nhận cho Muse tạo…');
              await this._sendPrompt(win, selectors, nudge);
              lastTextAt = Date.now();
            } else {
              throw new Error(`Muse yêu cầu xác nhận: ${curText.slice(0, 180)}`);
            }
            continue;
          }
          // Any non-error assistant text (regardless of wording/form) means Muse acknowledged or is still rendering:
          // DO NOT send extra nudge prompts that burn account quota! Try DOM video card extraction once and wait for DOM/Network media.
          this.log('info', `[${account.name}] ${task.name}: Muse phản hồi (${curText.slice(0, 80)}) — chờ media…`);
          onProgress?.(60, wantVideo ? 'Muse đang dựng video…' : 'Muse đang vẽ ảnh…');
          if (wantVideo) {
            const tryVidRaw = await this._extractVideoFromNewestCard(win, selectors, seenVids).catch(() => []);
            const tryVid = tryVidRaw.filter((u) => isFreshUrl(u));
            if (tryVidRaw.length > 0 && tryVid.length === 0) {
              for (const u of tryVidRaw) seenVids.add(u);
              this.log('warn', `[${account.name}] ${task.name}: Bỏ qua thẻ video cũ trùng URL (fallback reply) — chờ video mới.`);
            }
            if (tryVid.length > 0) {
              for (const u of tryVid) if (!foundUrls.includes(u)) foundUrls.push(u);
              onProgress?.(82, `Đã nhận ${foundUrls.length}/${maxItems} video…`);
              break;
            }
          }
          lastTextAt = Date.now();
        } else if (!snap.isGenerating && !sawWorkingAck && Date.now() - lastTextAt > (wantVideo ? 210000 : 90000)) {
          throw new Error(`Muse không phản hồi tạo ${wantVideo ? 'video' : 'ảnh'} sau ${wantVideo ? 210 : 90}s (ngắt sớm tránh treo).`);
        }

        const elapsedPct = Math.min(75, Math.round(30 + ((Date.now() - startedAt) / (timeoutSec * 1000)) * 45));
        onProgress?.(elapsedPct, wantVideo ? 'Đang chờ Muse dựng video…' : 'Đang chờ Muse vẽ ảnh…');
        await sleep(2500);
      }

      if (!foundUrls.length) {
        throw new Error(`Hết thời gian chờ (${timeoutSec}s) nhưng Muse không trả về ${wantVideo ? 'video' : 'ảnh'}.`);
      }

      onProgress?.(90, 'Đang tải kết quả về máy…');
      const outputs = [];
      for (let i = 0; i < Math.min(foundUrls.length, maxItems); i += 1) {
        const suffix = step === 'keyframe' ? '_khung_dau' : (foundUrls.length > 1 ? `_${i + 1}` : '');
        const fileExt = wantVideo ? 'mp4' : (ext || settings.image_format || 'png');
        const finalExt = fileExt === 'original' ? 'webp' : fileExt;
        const outPath = uniqueOutputPath(outDir, `${task.name}${suffix}`, finalExt);
        const saved = await this._downloadMedia(win, foundUrls[i], outPath);
        const fileSha = crypto.createHash('sha256').update(fs.readFileSync(saved.path)).digest('hex');
        if (accSeenHashes.has(fileSha)) {
          try { fs.unlinkSync(saved.path); } catch {}
          accSeenKeys.add(normMediaKey(foundUrls[i]));
          throw new Error(`Phát hiện ${wantVideo ? 'video' : 'ảnh'} tải về trùng SHA-256 (${fileSha.slice(0, 10)}) với file cũ trên tài khoản này — hủy file trùng để thử lại.`);
        }
        accSeenHashes.add(fileSha);
        accSeenKeys.add(normMediaKey(foundUrls[i]));
        outputs.push({
          path: saved.path,
          bytes: saved.bytes,
          mime: saved.mime,
          type: wantVideo ? 'video' : 'image',
          hash: fileSha.slice(0, 12),
        });
      }

      this.log('success', `[${account.name}] ${task.name}: Bước 5/5 - Đã tải ${outputs.length} file (${outputs.map((o) => `${o.bytes}B`).join(', ')})`);
      return { outputs, threadUrl };
    } catch (err) {
      let curUrl = '';
      try { curUrl = win && !win.isDestroyed() ? win.webContents.getURL() : ''; } catch { }
      this.log('error', `[${account.name}] ${task.name} LỖI tại [${currentStage}]${curUrl ? ` (${curUrl})` : ''}: ${err?.message || err}`);
      throw err;
    } finally {
      this.releaseSlot(account.id, slot);
    }
  }
}

module.exports = { MuseBrowserDriver, uniqueOutputPath };
