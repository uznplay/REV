const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { WebContentsView, session, clipboard, nativeImage } = require('electron');
const { matchesAny } = require('../shared/url-match');

const NEW_TAB_URL = pathToFileURL(path.join(__dirname, 'ui', 'newtab.html')).href;
const MAX_LOG_ENTRIES = 300;
const MAX_NETWORK_ENTRIES = 300;
const MAX_RESPONSE_BODY_CACHE_ENTRIES = 80;
const MAX_RESPONSE_BODY_CHARS = 256 * 1024;
const DEFAULT_EVALUATE_TIMEOUT_MS = 25000;
const MAX_EVALUATE_TIMEOUT_MS = 50000;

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

class TabManager {
  constructor(mainWindow, { userscriptManager, configureSession, onTabsChanged, onProfileChanged }) {
    this.mainWindow = mainWindow;
    this.userscriptManager = userscriptManager;
    this.configureSession = configureSession || (() => {});
    this.onTabsChanged = onTabsChanged || (() => {});
    this.onProfileChanged = onProfileChanged || (() => {});
    this.onTabLoadedListeners = new Set();
    this.tabs = new Map(); // tabId -> TabRecord
    this.activeTabId = null;
    this.nextTabNum = 1;
    this.toolbarHeight = 86; // Top chrome bar height in px
    this.rightSidebarWidth = 0; // Right integrated sidebar (OmniRoute Studio) width in px
    this.tabsHidden = true; // Start hidden so 50/50 Split-Screen Mode Launcher is visible first
    this.sidebarView = null;
    this.sidebarAppVisible = false;
    this.sidebarHeaderHeight = 112;
    this.sidebarCurrentUrl = '';
    this.blockedPatterns = [];
    this.mockRules = []; // [{ pattern, status, headers, body }]
    this.activeProfile = 'account'; // 'account' (persistent) | 'guest' (ephemeral clean session)
    this.guestCounter = 1;
    this.guestSession = null;
  }

  _getSessionForProfile(profile) {
    if (profile === 'guest') {
      if (!this.guestSession) {
        this.guestSession = session.fromPartition(`guest-${this.guestCounter++}`);
        this.configureSession(this.guestSession);
      }
      return this.guestSession;
    }
    return session.defaultSession;
  }

  getProfile() {
    return {
      activeProfile: this.activeProfile,
      guestPartitionActive: Boolean(this.guestSession),
    };
  }

  async setProfile({ profile = 'account', resetGuest = false, openNewTab = false, url = NEW_TAB_URL } = {}) {
    if (profile !== 'account' && profile !== 'guest') {
      throw new Error(`Invalid profile: ${profile}. Use "account" or "guest".`);
    }
    if (resetGuest && this.guestSession) {
      await this.guestSession.clearStorageData().catch(() => {});
      this.guestSession = null;
    }
    this.activeProfile = profile;
    this.onProfileChanged(this.getProfile());
    let newTab = null;
    if (openNewTab) {
      newTab = this.createTab(url, { activate: true, profile });
    }
    return {
      activeProfile: this.activeProfile,
      resetGuest: Boolean(resetGuest),
      newTab,
    };
  }

  setToolbarHeight(height) {
    this.toolbarHeight = height;
    this.layoutActiveTab();
  }

  setRightSidebarWidth(width) {
    this.rightSidebarWidth = Math.max(0, Number(width) || 0);
    this.layoutActiveTab();
  }

  setTabsHidden(hidden) {
    this.tabsHidden = Boolean(hidden);
    this.layoutActiveTab();
  }

  _ensureSidebarView() {
    if (this.sidebarView) return this.sidebarView;
    const ses = session.defaultSession;
    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    this.mainWindow.contentView.addChildView(view);
    view.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
      this.createTab(targetUrl, { activate: true });
      return { action: 'deny' };
    });
    view.webContents.on('did-navigate', (_e, url) => {
      this.sidebarCurrentUrl = url;
    });
    view.webContents.on('did-navigate-in-page', (_e, url) => {
      this.sidebarCurrentUrl = url;
    });
    this.sidebarView = view;
    return view;
  }

  async openSidebarApp(url, { headerHeight = 112 } = {}) {
    const view = this._ensureSidebarView();
    this.sidebarHeaderHeight = Math.max(40, Number(headerHeight) || 112);
    this.sidebarAppVisible = true;
    this.layoutActiveTab();
    if (url && url !== this.sidebarCurrentUrl) {
      this.sidebarCurrentUrl = url;
      await view.webContents.loadURL(url).catch(() => {});
    }
    return { ok: true, url: this.sidebarCurrentUrl };
  }

  setSidebarAppVisible(visible, { headerHeight } = {}) {
    this.sidebarAppVisible = Boolean(visible);
    if (headerHeight !== undefined) {
      this.sidebarHeaderHeight = Math.max(40, Number(headerHeight) || 112);
    }
    this.layoutActiveTab();
    return { visible: this.sidebarAppVisible, url: this.sidebarCurrentUrl };
  }

  reloadSidebarApp() {
    if (this.sidebarView && !this.sidebarView.webContents.isDestroyed()) {
      this.sidebarView.webContents.reload();
    }
    return { ok: true };
  }

  goBackSidebarApp() {
    if (this.sidebarView && !this.sidebarView.webContents.isDestroyed() && this.sidebarView.webContents.navigationHistory.canGoBack()) {
      this.sidebarView.webContents.navigationHistory.goBack();
    }
    return { ok: true };
  }

  layoutActiveTab() {
    const [width, height] = this.mainWindow.getContentSize();
    const bounds = {
      x: 0,
      y: this.toolbarHeight,
      width: Math.max(240, width - this.rightSidebarWidth),
      height: Math.max(0, height - this.toolbarHeight),
    };
    // Keep ALL tabs sized to the full viewport (stacked behind the active tab) so Chromium never
    // pauses layout/rAF/streaming for background AI tabs (Gemini, AI Studio, Qwen, Z.ai).
    for (const tab of this.tabs.values()) {
      try {
        tab.view.setBounds(bounds);
        tab.view.setVisible(!this.tabsHidden && tab.id === this.activeTabId);
      } catch {
        // ignore destroyed view
      }
    }

    if (this.sidebarView) {
      try {
        if (this.sidebarAppVisible && this.rightSidebarWidth > 0) {
          const topY = this.toolbarHeight + this.sidebarHeaderHeight;
          this.sidebarView.setBounds({
            x: Math.max(0, width - this.rightSidebarWidth + 1),
            y: topY,
            width: Math.max(0, this.rightSidebarWidth - 1),
            height: Math.max(0, height - topY),
          });
          this.sidebarView.setVisible(true);
        } else {
          this.sidebarView.setVisible(false);
          this.sidebarView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
        }
      } catch {
        // ignore destroyed sidebar view
      }
    }
  }

  _notify() {
    this.onTabsChanged(this.listTabs(), this.activeTabId);
  }

  createTab(url = NEW_TAB_URL, { activate = true, profile, customSession = null, accountId = null } = {}) {
    const tabProfile = profile === 'guest' || profile === 'account' ? profile : this.activeProfile;
    const tabSession = customSession || this._getSessionForProfile(tabProfile);
    const id = `tab-${this.nextTabNum++}`;
    const view = new WebContentsView({
      webPreferences: {
        session: tabSession,
        preload: path.join(__dirname, 'stealth-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        // A WebContentsView is always reported as hidden to the Page Visibility API (even when it
        // is the active view of a shown window), so Chromium throttles timers and stops rAF. Pages
        // that render their answer incrementally into a virtualized list — Google AI Studio's
        // ms-chat-turn virtual-scroll-container, Qwen's chat list — then never paint the streamed
        // reply, and the API bridge polls a frozen DOM until it times out. Disabling background
        // throttling also clears the Page Visibility override, so the tab renders normally.
        backgroundThrottling: false,
      },
    });
    // Opaque background so the active tab cleanly covers stacked background tabs underneath.
    view.setBackgroundColor('#14161a');

    const wc = view.webContents;
    const tab = {
      id,
      profile: tabProfile,
      accountId: accountId || null,
      view,
      webContents: wc,
      title: 'New Tab',
      url: url || 'about:blank',
      loading: false,
      consoleLogs: [],
      networkRequests: [],
      networkMap: new Map(),
      responseBodyCache: new Map(),
      debuggerAttached: false,
    };

    this.tabs.set(id, tab);

    // Capture console logs natively without attaching CDP debugger (keeps browser clean for Google Sign-In)
    wc.on('console-message', (event) => {
      const rawText = event.message || '';
      if (rawText.includes('blink.mojom.WidgetHost') && rawText.includes('Message') && rawText.includes('rejected')) {
        return;
      }
      const text = rawText.length > 2000 ? rawText.slice(0, 2000) + '…' : rawText;
      tab.consoleLogs.push({
        type: event.level || 'info',
        text,
        timestamp: Date.now(),
      });
      if (tab.consoleLogs.length > MAX_LOG_ENTRIES) {
        tab.consoleLogs.shift();
      }
    });

    // Capture basic network requests natively via session.webRequest (no CDP debugger needed)
    wc.session.webRequest.onCompleted((details) => {
      if (details.webContentsId !== wc.id) return;
      tab.networkRequests.push({
        requestId: String(details.id),
        url: details.url,
        method: details.method,
        resourceType: details.resourceType,
        status: details.statusCode,
        timestamp: Date.now(),
        failed: false,
      });
      if (tab.networkRequests.length > MAX_NETWORK_ENTRIES) {
        tab.networkRequests.shift();
      }
    });

    // Renderer / tab crash & unresponsive resilience without affecting other tabs or parallel sub-agents
    wc.on('render-process-gone', (_event, details) => {
      const reason = details?.reason || 'unknown';
      const exitCode = details?.exitCode ?? null;
      const errMsg = `Renderer process gone (reason=${reason}, exitCode=${exitCode})`;
      safeLog('error', `[TabManager] ${tab.id} (${tab.profile}): ${errMsg}`);
      tab.loading = false;
      tab.debuggerAttached = false;
      tab.consoleLogs.push({
        type: 'exception',
        text: errMsg,
        timestamp: Date.now(),
      });
      if (tab.consoleLogs.length > MAX_LOG_ENTRIES) {
        tab.consoleLogs.shift();
      }
      this._notify();
    });

    wc.on('unresponsive', () => {
      safeLog('warn', `[TabManager] ${tab.id} (${tab.profile}) webContents became unresponsive`);
      tab.consoleLogs.push({
        type: 'warning',
        text: 'Tab webContents became unresponsive',
        timestamp: Date.now(),
      });
      if (tab.consoleLogs.length > MAX_LOG_ENTRIES) {
        tab.consoleLogs.shift();
      }
    });

    wc.on('responsive', () => {
      safeLog('log', `[TabManager] ${tab.id} (${tab.profile}) webContents became responsive again`);
    });

    // Track navigation and inject userscripts
    wc.on('did-start-loading', () => {
      tab.loading = true;
      this._notify();
    });

    wc.on('did-stop-loading', () => {
      tab.loading = false;
      tab.url = wc.getURL();
      tab.title = wc.getTitle() || tab.url;
      this._notify();
    });

    wc.on('page-title-updated', (_e, title) => {
      tab.title = title;
      this._notify();
    });

    wc.on('did-navigate', (_e, newUrl) => {
      tab.url = newUrl;
      this._notify();
    });

    wc.on('did-navigate-in-page', (_e, newUrl) => {
      tab.url = newUrl;
      this._notify();
    });

    wc.on('dom-ready', () => {
      const currentUrl = wc.getURL();
      this.userscriptManager.injectForWebContents(wc, currentUrl, 'document_start');
      this.userscriptManager.injectForWebContents(wc, currentUrl, 'document_end');
    });

    wc.on('did-finish-load', () => {
      const currentUrl = wc.getURL();
      this.userscriptManager.injectForWebContents(wc, currentUrl, 'document_idle');
      for (const fn of this.onTabLoadedListeners) {
        try {
          fn(tab.id, currentUrl);
        } catch {
          /* ignore */
        }
      }
    });

    // Open target="_blank" links in a background tab by default so active Gemini/sub-agent tabs
    // are not unexpectedly hijacked away from their current view during parallel runs.
    wc.setWindowOpenHandler(({ url: targetUrl }) => {
      if (!targetUrl || targetUrl === 'about:blank') {
        return { action: 'deny' };
      }
      this.createTab(targetUrl, { activate: false, profile: tab.profile });
      return { action: 'deny' };
    });

    // Attach every tab immediately so its compositor stays live even when opened in background.
    this.mainWindow.contentView.addChildView(view, 0);
    if (activate || !this.activeTabId) {
      this.switchTab(id);
    } else {
      this.layoutActiveTab();
    }

    if (url) {
      wc.loadURL(url).catch((err) => {
        if (wc.isDestroyed()) return;
        safeLog('error', `[TabManager] Failed to load ${url}:`, err.message);
      });
    }

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || wc.isDestroyed()) return;
      const omni = global.__REV_OMNIROUTE_MANAGER__;
      const omniPort = omni?.config?.port || 20128;
      const isOmniUrl =
        validatedURL &&
        (validatedURL.startsWith(`http://127.0.0.1:${omniPort}`) ||
          validatedURL.startsWith(`http://localhost:${omniPort}`));
      if (isOmniUrl && (errorCode === -102 || String(errorDescription).includes('ERR_CONNECTION_REFUSED'))) {
        const loadingHtml = `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Đang khởi động OmniRoute...</title>
        <style>body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#14161a;color:#e6edf3;font-family:system-ui,sans-serif}
        .spin{width:34px;height:34px;border:3px solid #2b313c;border-top-color:#60a5fa;border-radius:50%;animation:s 1s linear infinite;margin-bottom:16px}
        @keyframes s{to{transform:rotate(360deg)}}h2{font-size:17px;margin:0 0 8px}p{font-size:13px;color:#94a3b8;margin:0}</style></head>
        <body><div class="spin"></div><h2>Đang khởi động OmniRoute (${validatedURL})...</h2><p>Lần đầu biên dịch mất ~60–90 giây. Trang sẽ tự tải lại ngay khi sẵn sàng.</p></body></html>`;
        wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(loadingHtml)}`).catch(() => {});
        if (omni) {
          omni.start().catch(() => {});
          omni.waitUntilReady(120000).then((ok) => {
            if (ok && !wc.isDestroyed()) {
              wc.loadURL(validatedURL).catch(() => {});
            }
          });
        }
      }
    });

    this._notify();
    return this._serializeTab(tab);
  }

  _attachDebugger(tab) {
    const wc = tab.webContents;
    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach('1.3');
      }
      tab.debuggerAttached = true;

      wc.debugger.on('message', (_event, method, params) => {
        if (method === 'Runtime.consoleAPICalled') {
          const text = (params.args || [])
            .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type))
            .join(' ');
          tab.consoleLogs.push({
            type: params.type,
            text,
            timestamp: Date.now(),
          });
          if (tab.consoleLogs.length > MAX_LOG_ENTRIES) {
            tab.consoleLogs.shift();
          }
        } else if (method === 'Runtime.exceptionThrown') {
          const desc =
            params.exceptionDetails?.exception?.description ||
            params.exceptionDetails?.text ||
            'Uncaught exception';
          tab.consoleLogs.push({
            type: 'exception',
            text: desc,
            timestamp: Date.now(),
          });
          if (tab.consoleLogs.length > MAX_LOG_ENTRIES) {
            tab.consoleLogs.shift();
          }
        } else if (method === 'Network.requestWillBeSent') {
          const entry = {
            requestId: params.requestId,
            url: params.request.url,
            method: params.request.method,
            resourceType: params.type,
            requestHeaders: params.request.headers,
            timestamp: Date.now(),
            status: null,
            mimeType: null,
            responseHeaders: null,
            failed: false,
            errorText: null,
          };
          tab.networkMap.set(params.requestId, entry);
          tab.networkRequests.push(entry);
          if (tab.networkRequests.length > MAX_NETWORK_ENTRIES) {
            const removed = tab.networkRequests.shift();
            if (removed) {
              tab.networkMap.delete(removed.requestId);
              tab.responseBodyCache?.delete(removed.requestId);
            }
          }
        } else if (method === 'Network.responseReceived') {
          const entry = tab.networkMap.get(params.requestId);
          if (entry) {
            entry.status = params.response.status;
            entry.statusText = params.response.statusText;
            entry.mimeType = params.response.mimeType;
            entry.responseHeaders = params.response.headers;
          }
        } else if (method === 'Network.loadingFinished') {
          const entry = tab.networkMap.get(params.requestId);
          if (entry && !entry.failed && tab.responseBodyCache) {
            const rt = entry.resourceType || '';
            const mime = entry.mimeType || '';
            const isTextLike =
              rt === 'XHR' ||
              rt === 'Fetch' ||
              rt === 'Document' ||
              /(json|text|xml|javascript|html|css|urlencoded)/i.test(mime);
            if (isTextLike && wc.debugger.isAttached()) {
              const reqId = params.requestId;
              wc.debugger
                .sendCommand('Network.getResponseBody', { requestId: reqId })
                .then((res) => {
                  if (!res || typeof res.body !== 'string') return;
                  if (res.body.length > MAX_RESPONSE_BODY_CHARS) return;
                  if (!tab.responseBodyCache) return;
                  tab.responseBodyCache.set(reqId, {
                    body: res.body,
                    base64Encoded: Boolean(res.base64Encoded),
                    url: entry.url,
                    status: entry.status,
                    mimeType: entry.mimeType,
                    cachedAt: Date.now(),
                  });
                  while (tab.responseBodyCache.size > MAX_RESPONSE_BODY_CACHE_ENTRIES) {
                    const oldestKey = tab.responseBodyCache.keys().next().value;
                    if (oldestKey === undefined) break;
                    tab.responseBodyCache.delete(oldestKey);
                  }
                })
                .catch(() => {});
            }
          }
        } else if (method === 'Network.loadingFailed') {
          const entry = tab.networkMap.get(params.requestId);
          if (entry) {
            entry.failed = true;
            entry.errorText = params.errorText;
          }
        } else if (method === 'Fetch.requestPaused') {
          const reqUrl = params.request?.url || '';
          const rule = this.mockRules.find((r) => matchesAny(reqUrl, [r.pattern]));
          if (rule) {
            const responseHeaders = Object.entries(rule.headers || { 'content-type': 'application/json' }).map(
              ([name, value]) => ({ name, value: String(value) })
            );
            const bodyStr = typeof rule.body === 'string' ? rule.body : JSON.stringify(rule.body ?? '');
            wc.debugger
              .sendCommand('Fetch.fulfillRequest', {
                requestId: params.requestId,
                responseCode: rule.status || 200,
                responseHeaders,
                body: Buffer.from(bodyStr, 'utf8').toString('base64'),
              })
              .catch(() => {});
          } else {
            wc.debugger
              .sendCommand('Fetch.continueRequest', { requestId: params.requestId })
              .catch(() => {});
          }
        }
      });

      wc.debugger.on('detach', () => {
        tab.debuggerAttached = false;
      });

      wc.debugger.sendCommand('Network.enable').catch(() => {});
      wc.debugger.sendCommand('Runtime.enable').catch(() => {});
    } catch (err) {
      safeLog('error', `[TabManager] CDP attach failed for ${tab.id}:`, err.message);
    }
  }

  switchTab(tabId) {
    const nextTab = this.tabs.get(tabId);
    if (!nextTab) throw new Error(`Tab not found: ${tabId}`);

    // Keep inactive tabs ATTACHED behind the active tab instead of calling removeChildView().
    // Removing a WebContentsView detaches Chromium's compositor so background AI tabs freeze
    // until the user clicks back to them. Re-adding nextTab.view moves it to the top z-index
    // while all other tabs keep rendering/streaming smoothly in the background!
    this.activeTabId = tabId;
    this.mainWindow.contentView.addChildView(nextTab.view);
    this.layoutActiveTab();
    this._notify();
    return this._serializeTab(nextTab);
  }

  closeTab(tabId) {
    const id = tabId || this.activeTabId;
    const tab = this.tabs.get(id);
    if (!tab) throw new Error(`Tab not found: ${id}`);

    const wasActive = this.activeTabId === id;

    try {
      this.mainWindow.contentView.removeChildView(tab.view);
    } catch {
      // ignore
    }
    if (wasActive) {
      this.activeTabId = null;
    }

    try {
      if (tab.webContents.debugger.isAttached()) {
        tab.webContents.debugger.detach();
      }
      if (!tab.webContents.isDestroyed()) {
        tab.webContents.close({ waitForBeforeUnload: false });
      }
    } catch {
      // ignore
    }

    this.tabs.delete(id);

    if (wasActive && this.tabs.size > 0) {
      const firstId = this.tabs.keys().next().value;
      try {
        this.switchTab(firstId);
      } catch {
        // ignore if replacement tab is being torn down
      }
    } else if (this.tabs.size === 0) {
      this.createTab(NEW_TAB_URL, { activate: true });
    }

    this._notify();
    return { closed: id };
  }

  getTab(tabId) {
    const id = tabId || this.activeTabId;
    const tab = this.tabs.get(id);
    if (!tab) throw new Error(`Tab not found: ${id}`);
    return tab;
  }

  _serializeTab(tab) {
    return {
      id: tab.id,
      profile: tab.profile,
      title: tab.title,
      url: tab.url,
      loading: tab.loading,
      active: tab.id === this.activeTabId,
      canGoBack: tab.webContents.navigationHistory
        ? tab.webContents.navigationHistory.canGoBack()
        : tab.webContents.canGoBack(),
      canGoForward: tab.webContents.navigationHistory
        ? tab.webContents.navigationHistory.canGoForward()
        : tab.webContents.canGoForward(),
      devToolsOpened: tab.webContents.isDevToolsOpened(),
    };
  }

  listTabs() {
    return Array.from(this.tabs.values()).map((t) => this._serializeTab(t));
  }

  async navigate(url, tabId) {
    const tab = this.getTab(tabId);
    let target = url.trim();
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
      target = target.includes('.') && !target.includes(' ')
        ? `https://${target}`
        : `https://www.google.com/search?q=${encodeURIComponent(target)}`;
    }
    const wc = tab.webContents;
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        wc.removeListener('dom-ready', onReady);
        wc.removeListener('did-finish-load', onReady);
        if (err && !String(err?.message || '').includes('ERR_ABORTED')) reject(err);
        else resolve();
      };
      const onReady = () => done();
      wc.once('dom-ready', onReady);
      wc.once('did-finish-load', onReady);
      const timer = setTimeout(() => done(), 4500);
      wc.loadURL(target).then(() => done(), (err) => done(err));
    });
    return this._serializeTab(tab);
  }

  goBack(tabId) {
    const tab = this.getTab(tabId);
    if (tab.webContents.navigationHistory?.canGoBack()) {
      tab.webContents.navigationHistory.goBack();
    } else if (tab.webContents.canGoBack()) {
      tab.webContents.goBack();
    }
    return this._serializeTab(tab);
  }

  goForward(tabId) {
    const tab = this.getTab(tabId);
    if (tab.webContents.navigationHistory?.canGoForward()) {
      tab.webContents.navigationHistory.goForward();
    } else if (tab.webContents.canGoForward()) {
      tab.webContents.goForward();
    }
    return this._serializeTab(tab);
  }

  reload(tabId, ignoreCache = false) {
    const tab = this.getTab(tabId);
    if (ignoreCache) tab.webContents.reloadIgnoringCache();
    else tab.webContents.reload();
    return this._serializeTab(tab);
  }

  toggleDevTools(tabId, mode = 'right') {
    const tab = this.getTab(tabId);
    if (tab.webContents.isDevToolsOpened()) {
      tab.webContents.closeDevTools();
    } else {
      tab.webContents.openDevTools({ mode });
    }
    this._notify();
    return { tabId: tab.id, devToolsOpened: tab.webContents.isDevToolsOpened() };
  }

  async evaluate(expression, tabId, timeoutMs = DEFAULT_EVALUATE_TIMEOUT_MS) {
    const tab = this.getTab(tabId);
    const wrapped = `(async () => { ${expression} })()`;
    const parsed = Number(timeoutMs);
    const effectiveTimeout =
      Number.isFinite(parsed) && parsed > 0
        ? Math.min(Math.max(Math.round(parsed), 1000), MAX_EVALUATE_TIMEOUT_MS)
        : DEFAULT_EVALUATE_TIMEOUT_MS;

    let timer = null;
    try {
      return await Promise.race([
        tab.webContents.executeJavaScript(wrapped, true),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new Error(
                `browser_evaluate timed out after ${effectiveTimeout}ms before hitting the 60s MCP deadline (the page script or an awaited fetch/promise did not settle). Wrap fetch() calls with AbortController timeout or split work into smaller steps.`
              )
            );
          }, effectiveTimeout);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async screenshot({ tabId, selector, format = 'png' } = {}) {
    const tab = this.getTab(tabId);
    const prevTabId = this.activeTabId;
    const needSwitch = prevTabId && prevTabId !== tab.id;
    let rect = undefined;

    try {
      if (needSwitch) {
        this.switchTab(tab.id);
        await new Promise((r) => setTimeout(r, 180));
      }
      if (selector) {
        const box = await tab.webContents.executeJavaScript(`
          (() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return null;
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
          })()
        `);
        if (!box || box.width <= 0 || box.height <= 0) {
          throw new Error(`Element not found or not visible: ${selector}`);
        }
        rect = box;
      }

      let buf;
      let size = null;
      try {
        const image = await tab.webContents.capturePage(rect);
        buf = format === 'jpeg' ? image.toJPEG(85) : image.toPNG();
        size = image.getSize();
      } catch (capErr) {
        // Fallback to CDP Page.captureScreenshot (works even when window is minimized or occluded)
        const wasAttached = tab.webContents.debugger.isAttached();
        if (!wasAttached) this._attachDebugger(tab);
        const cdpRes = await tab.webContents.debugger.sendCommand('Page.captureScreenshot', {
          format: format === 'jpeg' ? 'jpeg' : 'png',
          quality: format === 'jpeg' ? 85 : undefined,
          clip: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 } : undefined,
        });
        buf = Buffer.from(String(cdpRes?.data || ''), 'base64');
      }
      return {
        mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
        base64: buf.toString('base64'),
        size,
      };
    } finally {
      if (needSwitch && prevTabId && this.tabs.has(prevTabId)) {
        try { this.switchTab(prevTabId); } catch {}
      }
    }
  }

  async inspectPage({ tabId, selector, maxLength = 30000 } = {}) {
    const tab = this.getTab(tabId);
    return await tab.webContents.executeJavaScript(`
      (() => {
        const root = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : 'document.documentElement'};
        if (!root) return { error: 'Selector not found' };

        function buildSelector(el) {
          if (el.id) return '#' + CSS.escape(el.id);
          const testId = el.getAttribute('data-testid');
          if (testId) return '[data-testid="' + testId + '"]';
          const name = el.getAttribute('name');
          if (name) return el.tagName.toLowerCase() + '[name="' + name + '"]';
          let path = [];
          let cur = el;
          while (cur && cur.nodeType === 1 && cur !== document.body) {
            let sel = cur.tagName.toLowerCase();
            const siblings = cur.parentElement ? Array.from(cur.parentElement.children).filter(c => c.tagName === cur.tagName) : [];
            if (siblings.length > 1) {
              sel += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
            }
            path.unshift(sel);
            cur = cur.parentElement;
            if (path.length >= 4) break;
          }
          return path.join(' > ');
        }

        const interactive = Array.from(
          root.querySelectorAll('a, button, input, textarea, select, [role="button"], [onclick]')
        ).slice(0, 150).map((el) => {
          const r = el.getBoundingClientRect();
          return {
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute('type') || undefined,
            role: el.getAttribute('role') || undefined,
            text: (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 100),
            href: el.getAttribute('href') || undefined,
            selector: buildSelector(el),
            visible: r.width > 0 && r.height > 0,
          };
        });

        const html = root.outerHTML || '';
        return {
          url: location.href,
          title: document.title,
          interactiveElements: interactive,
          htmlSnippet: html.slice(0, ${Number(maxLength) || 30000}),
          truncated: html.length > ${Number(maxLength) || 30000},
        };
      })()
    `);
  }

  async humanClick({ selector, tabId }) {
    const tab = this.getTab(tabId);
    const info = await tab.webContents.executeJavaScript(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName.toLowerCase(),
          text: (el.innerText || '').trim().slice(0, 100),
          hasBox: r && r.width > 0 && r.height > 0,
          x: r ? r.left + r.width * (0.35 + Math.random() * 0.3) : 0,
          y: r ? r.top + r.height * (0.35 + Math.random() * 0.3) : 0,
        };
      })()
    `, true);
    if (!info?.hasBox) {
      return await this.click({ selector, tabId });
    }
    const x = Math.round(info.x);
    const y = Math.round(info.y);
    const rand = (min, max) => Math.floor(min + Math.random() * (max - min));
    tab.webContents.sendInputEvent({ type: 'mouseMove', x: Math.max(1, x - rand(4, 14)), y: Math.max(1, y - rand(3, 10)) });
    await new Promise((r) => setTimeout(r, rand(25, 65)));
    tab.webContents.sendInputEvent({ type: 'mouseMove', x, y });
    await new Promise((r) => setTimeout(r, rand(20, 55)));
    tab.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, rand(35, 85)));
    tab.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    return { clicked: true, trusted: true, tag: info.tag, text: info.text };
  }

  async click({ selector, tabId }) {
    const tab = this.getTab(tabId);
    return await tab.webContents.executeJavaScript(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.focus?.();
        el.click();
        return { clicked: true, tag: el.tagName.toLowerCase(), text: (el.innerText || '').trim().slice(0, 100) };
      })()
    `, true);
  }

  async fill({ selector, value, tabId, submit = false }) {
    const tab = this.getTab(tabId);
    return await tab.webContents.executeJavaScript(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.focus();
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, ${JSON.stringify(value)});
        else el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (${Boolean(submit)} && el.form) el.form.requestSubmit?.();
        return { filled: true, selector: ${JSON.stringify(selector)} };
      })()
    `, true);
  }

  async selectOption({ selector, value, tabId }) {
    const tab = this.getTab(tabId);
    return await tab.webContents.executeJavaScript(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { selected: el.value };
      })()
    `, true);
  }

  async scroll({ x = 0, y = 500, selector, tabId }) {
    const tab = this.getTab(tabId);
    return await tab.webContents.executeJavaScript(`
      (() => {
        if (${JSON.stringify(selector || null)}) {
          const el = document.querySelector(${JSON.stringify(selector || '')});
          if (!el) throw new Error('Element not found');
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return { scrolledToSelector: ${JSON.stringify(selector)} };
        }
        window.scrollBy(${Number(x) || 0}, ${Number(y) || 0});
        return { scrollX: window.scrollX, scrollY: window.scrollY };
      })()
    `, true);
  }

  async waitForSelector({ selector, timeoutMs = 10000, tabId }) {
    const tab = this.getTab(tabId);
    return await tab.webContents.executeJavaScript(`
      new Promise((resolve, reject) => {
        const sel = ${JSON.stringify(selector)};
        const existing = document.querySelector(sel);
        if (existing) return resolve({ found: true, selector: sel });
        const timer = setTimeout(() => {
          observer.disconnect();
          reject(new Error('Timeout waiting for selector: ' + sel));
        }, ${Number(timeoutMs) || 10000});
        const observer = new MutationObserver(() => {
          if (document.querySelector(sel)) {
            clearTimeout(timer);
            observer.disconnect();
            resolve({ found: true, selector: sel });
          }
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
      })
    `, true);
  }

  getConsoleLogs({ tabId, limit = 100 } = {}) {
    const tab = this.getTab(tabId);
    return tab.consoleLogs.slice(-limit);
  }

  getNetworkRequests({ tabId, limit = 100, urlFilter } = {}) {
    const tab = this.getTab(tabId);
    let list = tab.networkRequests;
    if (urlFilter) {
      const f = urlFilter.toLowerCase();
      list = list.filter((r) => r.url.toLowerCase().includes(f));
    }
    return list.slice(-limit);
  }

  async getResponseBody({ requestId, tabId }) {
    const tab = this.getTab(tabId);
    if (!tab.webContents.debugger.isAttached()) {
      this._attachDebugger(tab);
    }
    const entry = tab.networkMap?.get(requestId);
    try {
      const res = await tab.webContents.debugger.sendCommand('Network.getResponseBody', { requestId });
      if (res && typeof res.body === 'string' && res.body.length <= MAX_RESPONSE_BODY_CHARS && tab.responseBodyCache) {
        tab.responseBodyCache.set(requestId, {
          body: res.body,
          base64Encoded: Boolean(res.base64Encoded),
          url: entry?.url || null,
          status: entry?.status ?? null,
          mimeType: entry?.mimeType || null,
          cachedAt: Date.now(),
        });
        while (tab.responseBodyCache.size > MAX_RESPONSE_BODY_CACHE_ENTRIES) {
          const oldestKey = tab.responseBodyCache.keys().next().value;
          if (oldestKey === undefined) break;
          tab.responseBodyCache.delete(oldestKey);
        }
      }
      return res;
    } catch (err) {
      const cached = tab.responseBodyCache?.get(requestId);
      if (cached) {
        return {
          body: cached.body,
          base64Encoded: Boolean(cached.base64Encoded),
          cached: true,
          url: cached.url,
          status: cached.status,
          mimeType: cached.mimeType,
        };
      }
      const rawMsg = err?.message || String(err);
      if (!entry) {
        throw new Error(
          `Response body unavailable for requestId="${requestId}" (${rawMsg}). This requestId is not in ${tab.id}'s active network buffer (it may belong to another tab, be evicted past ${MAX_NETWORK_ENTRIES} requests, or the page navigated/reloaded). Re-run browser_network_requests to get a current requestId.`
        );
      }
      if (entry.failed) {
        throw new Error(
          `No response body for failed request ${entry.method || ''} ${entry.url} (requestId="${requestId}", error="${entry.errorText || 'unknown'}"). CDP: ${rawMsg}`
        );
      }
      const reason =
        entry.method === 'OPTIONS'
          ? 'CORS preflight requests do not carry a response body.'
          : entry.status >= 300 && entry.status < 400
            ? 'Redirect responses typically have no retained body.'
            : entry.status === 204 || entry.status === 304
              ? `HTTP ${entry.status} responses do not have a body.`
              : 'Chrome already evicted the response buffer (common after navigation, streaming, or large/binary responses).';
      throw new Error(
        `Response body unavailable for ${entry.method || ''} ${entry.url} (status=${entry.status ?? 'pending'}, mime=${entry.mimeType || 'unknown'}, requestId="${requestId}"): ${reason} CDP: ${rawMsg}`
      );
    }
  }

  async cdpSend({ method, params = {}, tabId }) {
    const tab = this.getTab(tabId);
    if (!tab.webContents.debugger.isAttached()) {
      tab.webContents.debugger.attach('1.3');
      tab.debuggerAttached = true;
    }
    return await tab.webContents.debugger.sendCommand(method, params);
  }

  async getCookies({ url, tabId } = {}) {
    const tab = this.getTab(tabId);
    const filter = url ? { url } : {};
    return await tab.webContents.session.cookies.get(filter);
  }

  async getStorage({ tabId } = {}) {
    const tab = this.getTab(tabId);
    return await tab.webContents.executeJavaScript(`
      (() => {
        const ls = {};
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          ls[k] = localStorage.getItem(k);
        }
        const ss = {};
        for (let i = 0; i < sessionStorage.length; i++) {
          const k = sessionStorage.key(i);
          ss[k] = sessionStorage.getItem(k);
        }
        return { localStorage: ls, sessionStorage: ss };
      })()
    `, true);
  }

  async _getElementCenter(tab, selector) {
    const pt = await tab.webContents.executeJavaScript(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()
    `, true);
    if (!pt) throw new Error(`Element not found: ${selector}`);
    return pt;
  }

  async hover({ selector, tabId }) {
    const tab = this.getTab(tabId);
    const pt = await this._getElementCenter(tab, selector);
    tab.webContents.sendInputEvent({ type: 'mouseMove', x: pt.x, y: pt.y });
    return { hovered: true, selector, x: pt.x, y: pt.y };
  }

  async pressKey({ key, modifiers = [], tabId }) {
    const tab = this.getTab(tabId);
    tab.webContents.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers });
    if (key.length === 1) {
      tab.webContents.sendInputEvent({ type: 'char', keyCode: key, modifiers });
    }
    tab.webContents.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers });
    return { pressed: key, modifiers };
  }

  async typeText({ text, selector, tabId }) {
    const tab = this.getTab(tabId);
    if (selector) {
      await this.humanClick({ selector, tabId });
      await new Promise((r) => setTimeout(r, 60 + Math.floor(Math.random() * 90)));
    }
    await tab.webContents.insertText(String(text));
    return { typed: true, length: String(text).length };
  }

  async pasteImage({ base64, mimeType = 'image/png', tabId, selector } = {}) {
    const tab = this.getTab(tabId);
    if (!base64) throw new Error('Image base64 is required');
    const buf = Buffer.from(String(base64), 'base64');
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) throw new Error('Invalid image buffer for clipboard paste');
    const prevTabId = this.activeTabId;
    const needSwitch = prevTabId && prevTabId !== tab.id;
    const prevText = clipboard.readText();
    clipboard.writeImage(img);
    try {
      if (needSwitch) {
        this.switchTab(tab.id);
        await new Promise((r) => setTimeout(r, 150));
      }
      if (selector) {
        await this.humanClick({ selector, tabId: tab.id }).catch(() => {});
        await new Promise((r) => setTimeout(r, 120));
      }
      tab.webContents.focus();
      tab.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'V', modifiers: ['control'] });
      await new Promise((r) => setTimeout(r, 40));
      tab.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'V', modifiers: ['control'] });
      await new Promise((r) => setTimeout(r, 750));
    } finally {
      if (needSwitch && prevTabId && this.tabs.has(prevTabId)) {
        try { this.switchTab(prevTabId); } catch {}
      }
      if (prevText) {
        try { clipboard.writeText(prevText); } catch {}
      }
    }
    return { pasted: true, mimeType, bytes: buf.length };
  }

  async dragAndDrop({ sourceSelector, targetSelector, tabId }) {
    const tab = this.getTab(tabId);
    const from = await this._getElementCenter(tab, sourceSelector);
    const to = await this._getElementCenter(tab, targetSelector);
    tab.webContents.sendInputEvent({ type: 'mouseMove', x: from.x, y: from.y });
    tab.webContents.sendInputEvent({ type: 'mouseDown', x: from.x, y: from.y, button: 'left', clickCount: 1 });
    tab.webContents.sendInputEvent({ type: 'mouseMove', x: to.x, y: to.y, button: 'left' });
    tab.webContents.sendInputEvent({ type: 'mouseUp', x: to.x, y: to.y, button: 'left', clickCount: 1 });
    return { dragged: true, from, to };
  }

  async uploadFile({ selector, files, tabId }) {
    const tab = this.getTab(tabId);
    if (!tab.webContents.debugger.isAttached()) {
      this._attachDebugger(tab);
    }
    const absFiles = (Array.isArray(files) ? files : [files]).map((f) => path.resolve(f));
    for (const f of absFiles) {
      if (!fs.existsSync(f)) throw new Error(`File not found: ${f}`);
    }
    const { root } = await tab.webContents.debugger.sendCommand('DOM.getDocument', { depth: -1 });
    const { nodeId } = await tab.webContents.debugger.sendCommand('DOM.querySelector', {
      nodeId: root.nodeId,
      selector,
    });
    if (!nodeId) throw new Error(`File input not found: ${selector}`);
    await tab.webContents.debugger.sendCommand('DOM.setFileInputFiles', {
      nodeId,
      files: absFiles,
    });
    return { uploaded: absFiles, selector };
  }

  async networkBlock({ patterns = [], tabId }) {
    const tab = this.getTab(tabId);
    this.blockedPatterns = Array.from(new Set([...this.blockedPatterns, ...patterns]));
    const ses = tab.webContents.session;
    if (!ses.__revBlockHookInstalled) {
      ses.__revBlockHookInstalled = true;
      ses.webRequest.onBeforeRequest((details, callback) => {
        if (this.blockedPatterns.length > 0 && matchesAny(details.url, this.blockedPatterns)) {
          return callback({ cancel: true });
        }
        callback({ cancel: false });
      });
    }
    return { blockedPatterns: this.blockedPatterns };
  }

  async networkMock({ pattern, status = 200, headers = { 'content-type': 'application/json' }, body = '', tabId }) {
    const tab = this.getTab(tabId);
    this.mockRules.push({ pattern, status, headers, body });
    if (!tab.webContents.debugger.isAttached()) {
      tab.webContents.debugger.attach('1.3');
    }
    await tab.webContents.debugger.sendCommand('Fetch.enable', {
      patterns: [{ urlPattern: '*' }],
    });
    return { mockRulesCount: this.mockRules.length, pattern, status };
  }

  async networkClearRules({ tabId } = {}) {
    const tab = this.getTab(tabId);
    this.blockedPatterns = [];
    this.mockRules = [];
    tab.webContents.session.webRequest.onBeforeRequest(null);
    if (tab.webContents.debugger.isAttached()) {
      await tab.webContents.debugger.sendCommand('Fetch.disable').catch(() => {});
    }
    return { cleared: true };
  }

  async setProxy({ proxyRules = 'direct://', tabId }) {
    const tab = this.getTab(tabId);
    if (!proxyRules || proxyRules === 'direct' || proxyRules === 'direct://') {
      await tab.webContents.session.setProxy({ mode: 'direct' });
      return { proxy: 'direct' };
    }
    await tab.webContents.session.setProxy({ proxyRules });
    return { proxy: proxyRules };
  }

  async setCookie({ url, name, value, domain, path: cookiePath = '/', httpOnly = false, secure = false, tabId }) {
    const tab = this.getTab(tabId);
    const details = { url, name, value, path: cookiePath, httpOnly, secure };
    if (domain) details.domain = domain;
    await tab.webContents.session.cookies.set(details);
    return { set: true, name, url };
  }

  async exportPdf({ outputPath, landscape = false, printBackground = true, tabId }) {
    const tab = this.getTab(tabId);
    const absPath = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const data = await tab.webContents.printToPDF({ landscape, printBackground });
    fs.writeFileSync(absPath, data);
    return { saved: absPath, bytes: data.length };
  }

  focusWindow() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (this.mainWindow.isMinimized()) this.mainWindow.restore();
      this.mainWindow.show();
      this.mainWindow.focus();
      return { focused: true };
    }
    return { focused: false };
  }
}

module.exports = { TabManager, NEW_TAB_URL };
