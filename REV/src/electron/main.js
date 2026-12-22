const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, session, dialog } = require('electron');
const { workspace } = require('../platform/workspace');
const { TabManager, NEW_TAB_URL } = require('./tab-manager');
const { ExtensionManager } = require('./extension-manager');
const { UserscriptManager } = require('./userscript-manager');
const { RpcServer } = require('./rpc-server');
const { AgentSwarmManager } = require('./agent-swarm-manager');
const { OmniRouteManager } = require('./omniroute-manager');
const { EmbeddedMcpServer } = require('./embedded-mcp-server');
const { YouTubeUploader } = require('./youtube-uploader');
const { YouTubeAccountManager } = require('./youtube-account-manager');
const { checkForUpdates, downloadAndLaunchUpdate, applyLightweightUpdate } = require('./github-updater');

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

const ROOT_DIR = workspace.appDir;
const USER_DATA_DIR = workspace.paths.userDataDir;
const PACKAGED = ROOT_DIR.includes('app.asar');
// In a packaged build the app bundle is read-only; user extensions/userscripts
// must live under writable user data instead.
const STORAGE_DIR = PACKAGED ? path.join(USER_DATA_DIR, 'storage') : ROOT_DIR;
const RPC_PORT = workspace.browser.rpcPort;
const EMBEDDED_MCP_PORT = workspace.browser.embeddedMcpPort;

// Persistent browser profile so cookies, logins, and cache behave like a real browser
app.setPath('userData', USER_DATA_DIR);
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'disable_non_proxied_udp');
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=4096');
app.commandLine.appendSwitch('log-level', '3');

// Clean modern Chrome User-Agent (removes Electron/x.y.z and app name tokens)
function buildCleanChromeUserAgent(defaultUa) {
  return defaultUa
    .replace(/\sElectron\/[\d.]+/g, '')
    .replace(/\srev-mcp-browser\/[\d.]+/gi, '');
}

let mainWindow = null;
let tabManager = null;
let extensionManager = null;
let userscriptManager = null;
let agentSwarmManager = null;
let omniRouteManager = null;
let youtubeAccountManager = null;
let youtubeUploader = null;
let rpcServer = null;
let embeddedMcpServer = null;
let connectedClients = 0;
let extensionPopupWindow = null;

function configureStealthSession(ses) {
  const cleanUa = buildCleanChromeUserAgent(ses.getUserAgent());
  ses.setUserAgent(cleanUa);

  const chromeVer = process.versions.chrome || '134.0.6998.205';
  const chromeMajor = chromeVer.split('.')[0] || '134';
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders };
    if (headers['User-Agent']) {
      headers['User-Agent'] = buildCleanChromeUserAgent(headers['User-Agent']);
    }
    if (headers['Sec-CH-UA']) {
      headers['Sec-CH-UA'] = `"Chromium";v="${chromeMajor}", "Not:A-Brand";v="24", "Google Chrome";v="${chromeMajor}"`;
    }
    if (headers['Sec-CH-UA-Full-Version-List']) {
      headers['Sec-CH-UA-Full-Version-List'] = `"Chromium";v="${chromeVer}", "Not:A-Brand";v="24.0.0.0", "Google Chrome";v="${chromeVer}"`;
    }
    callback({ requestHeaders: headers });
  });
}

// Chrome-style extension action popup: a small frameless window anchored under the toolbar icon.
// Electron has no native toolbar, so clicking a pinned extension icon must open this window itself.
function openExtensionPopup({ id, popup, anchor }) {
  if (!extensionManager || !id || !popup || !mainWindow || mainWindow.isDestroyed()) return false;

  if (extensionPopupWindow && !extensionPopupWindow.isDestroyed()) {
    extensionPopupWindow.destroy();
    extensionPopupWindow = null;
  }

  const width = 400;
  const content = mainWindow.getContentBounds();
  const rect = anchor || { right: content.width, bottom: 86 };
  const maxPopupH = Math.max(320, Math.min(680, content.height - Math.round(rect.bottom) - 16));
  const initialX = Math.max(content.x + 8, Math.min(Math.round(content.x + rect.right - width), content.x + content.width - width - 8));
  const y = Math.round(content.y + rect.bottom + 4);

  const win = new BrowserWindow({
    width,
    height: maxPopupH,
    x: initialX,
    y,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#14161a',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      session: session.defaultSession,
    },
  });
  win.setMenuBarVisibility(false);
  extensionPopupWindow = win;

  // Always open extension popup DevTools in a separate detached window so it never
  // squeezes inside the small popup frame, and keep popup alive while DevTools is open.
  const openPopupDevTools = (inspectPoint) => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return;
    if (!win.webContents.isDevToolsOpened()) {
      win.webContents.openDevTools({ mode: 'detach', activate: true });
    }
    if (inspectPoint) {
      win.webContents.inspectElement(inspectPoint.x, inspectPoint.y);
    }
  };

  win.webContents.on('before-input-event', (event, input) => {
    const isDevToolsShortcut =
      input.type === 'keyDown' &&
      (input.key === 'F12' ||
        ((input.control || input.meta) && input.shift && String(input.key || '').toLowerCase() === 'i'));
    if (isDevToolsShortcut) {
      event.preventDefault();
      openPopupDevTools();
    }
  });

  win.webContents.on('context-menu', (_event, params) => {
    const { Menu } = require('electron');
    const menu = Menu.buildFromTemplate([
      {
        label: 'Inspect Popup (Detached DevTools)',
        click: () => openPopupDevTools({ x: params.x, y: params.y }),
      },
      { type: 'separator' },
      { label: 'Reload Popup', click: () => !win.isDestroyed() && win.webContents.reload() },
      { label: 'Close Popup', click: () => cleanupPopupWin() },
    ]);
    menu.popup({ window: win });
  });

  // Extension pages that call window.open (e.g. the bridge popup's "Dashboard & Logs") open as a
  // normal REV tab instead of a stray window.
  win.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (tabManager) tabManager.createTab(targetUrl, { activate: true });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
    return { action: 'deny' };
  });

  let popupReadyTimer = null;
  let popupLoadTimer = null;
  let popupCleaned = false;
  const cleanupPopupWin = () => {
    if (popupCleaned) return;
    popupCleaned = true;
    if (popupReadyTimer) clearTimeout(popupReadyTimer);
    if (popupLoadTimer) clearTimeout(popupLoadTimer);
    if (!win.isDestroyed()) {
      win.destroy();
    }
    if (extensionPopupWindow === win) {
      extensionPopupWindow = null;
    }
  };

  win.once('ready-to-show', () => {
    if (popupCleaned || win.isDestroyed()) return;
    win.show();
    popupReadyTimer = setTimeout(() => {
      if (!popupCleaned && !win.isDestroyed()) {
        try {
          win.focus();
        } catch {
          /* ignore */
        }
      }
    }, 30);
    win.on('blur', () => {
      // Keep popup open while user is inspecting it in detached DevTools
      if (!win.isDestroyed() && !win.webContents.isDestroyed() && win.webContents.isDevToolsOpened()) {
        return;
      }
      cleanupPopupWin();
    });
  });
  win.on('closed', () => {
    popupCleaned = true;
    if (popupReadyTimer) clearTimeout(popupReadyTimer);
    if (popupLoadTimer) clearTimeout(popupLoadTimer);
    if (extensionPopupWindow === win) extensionPopupWindow = null;
  });

  win.loadURL(`chrome-extension://${id}/${popup}`).catch((err) => {
    safeLog('error', '[REV Browser] Failed to open extension popup:', err?.message || err);
    cleanupPopupWin();
  });

  // Size the window cleanly inside mainWindow bounds once the popup renders.
  win.webContents.once('did-finish-load', () => {
    popupLoadTimer = setTimeout(async () => {
      if (popupCleaned || win.isDestroyed() || win.webContents.isDestroyed()) return;
      try {
        const size = await win.webContents.executeJavaScript(
          '({ w: Math.max(document.body?.offsetWidth || 0, document.documentElement.scrollWidth), h: document.documentElement.scrollHeight })'
        );
        if (size && !popupCleaned && !win.isDestroyed()) {
          const curContent = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getContentBounds() : content;
          const availH = Math.max(300, Math.min(680, curContent.height - Math.round(rect.bottom) - 16));
          const needsVScroll = (size.h || 400) > availH;
          const w = Math.min(Math.max((size.w || width) + (needsVScroll ? 12 : 0), 320), Math.min(520, curContent.width - 16));
          const h = Math.min(Math.max(size.h || 400, 220), availH);
          const clampedX = Math.max(
            curContent.x + 8,
            Math.min(Math.round(curContent.x + rect.right - w), curContent.x + curContent.width - w - 8)
          );
          win.setBounds({ x: clampedX, y, width: w, height: h });
        }
      } catch {
        /* keep default size */
      }
    }, 60);
  });

  return true;
}

async function createMainWindow() {
  const defaultSession = session.defaultSession;
  const cleanUa = buildCleanChromeUserAgent(defaultSession.getUserAgent());
  app.userAgentFallback = cleanUa;
  configureStealthSession(defaultSession);

  // Packaged builds read the app bundle from app.asar (read-only). Seed the
  // writable storage directory with the bundled default extensions/userscripts
  // the first time the app runs.
  if (PACKAGED) {
    try {
      fs.mkdirSync(STORAGE_DIR, { recursive: true });
      for (const sub of ['extensions', 'userscripts']) {
        const source = path.join(__dirname, '..', '..', sub);
        const target = path.join(STORAGE_DIR, sub);
        if (fs.existsSync(source) && !fs.existsSync(target)) {
          fs.cpSync(source, target, { recursive: true });
        }
      }
    } catch (err) {
      safeLog('warn', '[REV Browser] Could not seed packaged storage:', err?.message || err);
    }
  }

  extensionManager = new ExtensionManager(defaultSession, STORAGE_DIR);
  userscriptManager = new UserscriptManager(STORAGE_DIR);

  // Auto-load any saved extensions in extensions/
  const loadedExts = await extensionManager.loadSavedExtensions();
  safeLog('log', '[REV Browser] Auto-loaded extensions:', loadedExts.map((e) => `${e.name} (${e.id})`));

  // Wake MV3 extension service workers via background page / startAll
  if (defaultSession.serviceWorkers?.startAll) {
    try {
      await defaultSession.serviceWorkers.startAll();
    } catch (err) {
      safeLog('warn', '[REV Browser] serviceWorkers.startAll:', err?.message || err);
    }
  }
  for (const ext of loadedExts) {
    try {
      if (!ext?.popup) continue;
      const swWin = new BrowserWindow({
        show: false,
        webPreferences: { session: defaultSession, contextIsolation: true, nodeIntegration: false },
      });
      let cleaned = false;
      const cleanupSwWin = () => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(timer);
        if (!swWin.isDestroyed()) {
          swWin.destroy();
        }
      };
      const timer = setTimeout(cleanupSwWin, 2500);
      swWin.webContents.once('did-finish-load', () => {
        setTimeout(cleanupSwWin, 300);
      });
      swWin.webContents.once('did-fail-load', cleanupSwWin);
      swWin.on('closed', () => {
        cleaned = true;
        clearTimeout(timer);
      });
      swWin.loadURL(`chrome-extension://${ext.id}/${ext.popup}`).catch(cleanupSwWin);
    } catch {
      /* ignore */
    }
  }

  mainWindow = new BrowserWindow({
    width: 1420,
    height: 920,
    minWidth: 960,
    minHeight: 620,
    title: 'REV 2 — AI & RE Browser',
    backgroundColor: '#14161a',
    webPreferences: {
      preload: path.join(__dirname, 'ui', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  await mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    safeLog(
      'error',
      '[REV Browser] Main UI renderer process gone:',
      JSON.stringify({ reason: details?.reason || 'unknown', exitCode: details?.exitCode ?? null })
    );
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html')).catch((err) => {
        safeLog('error', '[REV Browser] Failed to reload main UI after renderer crash:', err?.message || err);
      });
    }
  });

  tabManager = new TabManager(mainWindow, {
    userscriptManager,
    configureSession: configureStealthSession,
    onTabsChanged: (tabs, activeTabId) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ui:tabs-updated', { tabs, activeTabId });
      }
    },
    onProfileChanged: (profileState) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ui:profile-updated', profileState);
      }
    },
  });

  mainWindow.on('resize', () => {
    tabManager.layoutActiveTab();
  });

  omniRouteManager = new OmniRouteManager({
    rootDir: ROOT_DIR,
    userDataDir: USER_DATA_DIR,
    onStatusChange: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('omniroute:status-updated', status);
      }
    },
  });
  omniRouteManager.startHealthMonitor();
  if (omniRouteManager.getConfig().autoStart) {
    omniRouteManager.start().catch((err) => {
      safeLog('warn', '[REV Browser] OmniRoute auto-start skipped/failed:', err?.message || err);
    });
  }

  agentSwarmManager = new AgentSwarmManager(tabManager, { omniRouteManager });

  youtubeAccountManager = new YouTubeAccountManager({
    userDataDir: USER_DATA_DIR,
    configureSession: configureStealthSession,
  });

  youtubeUploader = new YouTubeUploader({
    tabManager,
    accountManager: youtubeAccountManager,
    userDataDir: USER_DATA_DIR,
    onStateChange: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('youtube:state-updated', state);
      }
    },
  });

  // Start WebSocket RPC bridge for MCP Server
  rpcServer = new RpcServer({
    port: RPC_PORT,
    tabManager,
    extensionManager,
    userscriptManager,
    agentSwarmManager,
    omniRouteManager,
    youtubeUploader,
    youtubeAccountManager,
    onClientCountChange: (count) => {
      connectedClients = count;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ui:mcp-status', { port: RPC_PORT, clients: count });
      }
    },
  });

  await rpcServer.start();

  embeddedMcpServer = new EmbeddedMcpServer({
    port: EMBEDDED_MCP_PORT,
    rpcServer,
    onActivity: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ui:embedded-mcp-status', status);
      }
    },
  });
  await embeddedMcpServer.start().catch((err) => {
    safeLog('warn', '[REV Browser] Embedded MCP server failed to start:', err?.message || err);
  });

  const bridgeScript = path.join(ROOT_DIR, 'src', 'gemini-extension-bridge.js');
  if (require('fs').existsSync(bridgeScript)) {
    const { startBridge } = require(bridgeScript);
    if (typeof startBridge === 'function') startBridge();
  }

  // Fallback bridge: if extension content script isn't active yet, drive the open Gemini tab via TabManager
  global.__REV_TAB_MANAGER__ = tabManager;
  global.__REV_EXTENSION_MANAGER__ = extensionManager;
  global.__REV_AGENT_SWARM__ = agentSwarmManager;
  global.__REV_OMNIROUTE_MANAGER__ = omniRouteManager;
  global.__REV_YOUTUBE_UPLOADER__ = youtubeUploader;
  global.__REV_YOUTUBE_ACCOUNTS__ = youtubeAccountManager;
  global.__REV_EMBEDDED_MCP__ = embeddedMcpServer;

  // Auto-check GitHub for newer releases shortly after startup (only notifies if a newer version exists)
  setTimeout(async () => {
    try {
      const info = await checkForUpdates();
      if (info?.ok && info.updateAvailable && (info.supportsQuickUpdate || info.installerUrl) && mainWindow && !mainWindow.isDestroyed()) {
        if (info.supportsQuickUpdate) {
          const { response } = await dialog.showMessageBox(mainWindow, {
            type: 'info',
            title: 'Có bản cập nhật REV 2 mới',
            message: `Đã có phiên bản mới: v${info.latestVersion}`,
            detail: `Phiên bản hiện tại: v${info.currentVersion}\n\n${info.notes || 'Chọn "Cập nhật nhanh" để chỉ tải phần code thay đổi (không cần tải lại toàn bộ bộ cài .exe).'}`,
            buttons: ['Cập nhật nhanh (nhẹ)', 'Tải bộ cài (.exe)', 'Để sau'],
            defaultId: 0,
            cancelId: 2,
          });
          if (response === 0) {
            await applyLightweightUpdate({ latestTag: info.latestTag, zipUrl: info.zipUrl });
            app.relaunch();
            app.exit(0);
          } else if (response === 1 && info.installerUrl) {
            await downloadAndLaunchUpdate(info.installerUrl, info.installerName);
          }
        } else if (info.installerUrl) {
          const { response } = await dialog.showMessageBox(mainWindow, {
            type: 'info',
            title: 'Có bản cập nhật REV 2 mới',
            message: `Đã có phiên bản mới: v${info.latestVersion} (${info.installerSizeMB || '?'} MB)`,
            detail: `Phiên bản hiện tại: v${info.currentVersion}\n\n${info.notes || 'Bấm "Tải & Cài ngay" để tự tải và mở bộ cài mới.'}`,
            buttons: ['Tải & Cài ngay', 'Để sau'],
            defaultId: 0,
            cancelId: 1,
          });
          if (response === 0) {
            await downloadAndLaunchUpdate(info.installerUrl, info.installerName);
          }
        }
      }
    } catch {
      /* silent when offline */
    }
  }, 3000);

  // Auto-recheck any recently uploaded videos still marked Pending / Unknown / Processing shortly after startup
  setTimeout(async () => {
    if (!youtubeUploader || youtubeUploader.running) return;
    const stale = (youtubeUploader.jobs || []).filter((j) => {
      if (j.status !== 'done' || !j.videoUrl) return false;
      const v = String(j.youtubeState?.visibility || '').toLowerCase();
      const p = String(j.youtubeState?.processing || '').toLowerCase();
      return !j.youtubeState || v === 'pending' || v === 'unknown' || v === 'error' || p.includes('processing') || p.includes('checking');
    }).slice(0, 5);
    for (const j of stale) {
      if (youtubeUploader.running) break;
      await youtubeUploader.checkVideoState(j.id).catch(() => {});
    }
  }, 8000);

  // Open initial tab
  const startUrl = process.env.REV_START_URL || NEW_TAB_URL;
  tabManager.createTab(startUrl, { activate: true });

  // Bring browser window to the front so the user sees it immediately
  mainWindow.show();
  mainWindow.focus();
}

// IPC handlers for browser chrome UI
ipcMain.handle('ui:get-state', () => ({
  tabs: tabManager ? tabManager.listTabs() : [],
  activeTabId: tabManager ? tabManager.activeTabId : null,
  profile: tabManager ? tabManager.getProfile() : { activeProfile: 'account' },
  port: RPC_PORT,
  clients: connectedClients,
  embeddedMcp: embeddedMcpServer ? embeddedMcpServer.getStatus() : null,
}));
ipcMain.handle('mcp:get-status', () => (embeddedMcpServer ? embeddedMcpServer.getStatus() : null));
ipcMain.handle('ui:set-profile', (_e, opts) => tabManager.setProfile(opts));
ipcMain.handle('ui:new-tab', (_e, url) => tabManager.createTab(url));
ipcMain.handle('ui:switch-tab', (_e, tabId) => tabManager.switchTab(tabId));
ipcMain.handle('ui:close-tab', (_e, tabId) => tabManager.closeTab(tabId));
ipcMain.handle('ui:navigate', (_e, url) => tabManager.navigate(url));
ipcMain.handle('ui:go-back', () => tabManager.goBack());
ipcMain.handle('ui:go-forward', () => tabManager.goForward());
ipcMain.handle('ui:reload', () => tabManager.reload());
ipcMain.handle('ui:toggle-devtools', () => tabManager.toggleDevTools());
ipcMain.handle('ui:set-toolbar-height', (_e, h) => {
  if (tabManager) tabManager.setToolbarHeight(Number(h) || 86);
  return { height: h };
});
ipcMain.handle('ui:set-right-sidebar-width', (_e, w) => {
  if (tabManager) tabManager.setRightSidebarWidth(Number(w) || 0);
  return { width: Number(w) || 0 };
});
ipcMain.handle('ui:set-tabs-hidden', (_e, hidden) => {
  if (tabManager) tabManager.setTabsHidden(Boolean(hidden));
  return { hidden: Boolean(hidden) };
});
ipcMain.handle('sidebar:open-app', async (_e, { url, headerHeight } = {}) => {
  if (!tabManager) return { ok: false };
  // If target is OmniRoute and not ready yet, show loading screen inside sidebar and auto-redirect
  if (omniRouteManager && url && url.startsWith(omniRouteManager.getBaseUrl())) {
    const healthy = await omniRouteManager.checkHealth();
    if (!healthy) {
      const loadingHtml = `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><style>body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#12151b;color:#e6edf3;font-family:system-ui,sans-serif;padding:20px;text-align:center}.spin{width:28px;height:28px;border:3px solid #2b313c;border-top-color:#60a5fa;border-radius:50%;animation:s 1s linear infinite;margin-bottom:14px}@keyframes s{to{transform:rotate(360deg)}}h3{font-size:14px;margin:0 0 6px}p{font-size:12px;color:#94a3b8;margin:0}</style></head><body><div class="spin"></div><h3>Đang khởi động OmniRoute...</h3><p>Lần đầu biên dịch mất ~30–60s. App sẽ tự tải vào Sidebar ngay khi sẵn sàng.</p></body></html>`;
      await tabManager.openSidebarApp(`data:text/html;charset=utf-8,${encodeURIComponent(loadingHtml)}`, { headerHeight });
      omniRouteManager.start().catch(() => {});
      omniRouteManager.waitUntilReady(120000).then((ok) => {
        if (ok && tabManager.sidebarAppVisible) {
          tabManager.openSidebarApp(url, { headerHeight }).catch(() => {});
        }
      });
      return { ok: true, loading: true, url };
    }
  }
  return await tabManager.openSidebarApp(url, { headerHeight });
});
ipcMain.handle('sidebar:set-app-visible', (_e, { visible, headerHeight } = {}) => {
  if (!tabManager) return { visible: false };
  return tabManager.setSidebarAppVisible(visible, { headerHeight });
});
ipcMain.handle('sidebar:reload-app', () => (tabManager ? tabManager.reloadSidebarApp() : { ok: false }));
ipcMain.handle('sidebar:back-app', () => (tabManager ? tabManager.goBackSidebarApp() : { ok: false }));
ipcMain.handle('sidebar:popout-app', (_e, url) => {
  if (!tabManager) return null;
  const target = url || tabManager.sidebarCurrentUrl;
  if (!target) return null;
  return tabManager.createTab(target, { activate: true });
});
ipcMain.handle('ui:list-addons', () => ({
  extensions: extensionManager ? extensionManager.list() : [],
  userscripts: userscriptManager ? userscriptManager.list() : [],
}));
ipcMain.handle('ui:unload-extension', (_e, id) => extensionManager.unload(id));
ipcMain.handle('ui:open-extension-popup', (_e, opts) => openExtensionPopup(opts || {}));
ipcMain.handle('ui:toggle-userscript', (_e, id) => userscriptManager.toggle(id));
ipcMain.handle('ui:delete-userscript', (_e, id) => userscriptManager.delete(id));

async function buildPageContextSnippet() {
  if (!tabManager) return '';
  try {
    const page = await tabManager.inspectPage({ maxLength: 6000 });
    const logs = tabManager.getConsoleLogs({ limit: 25 }) || [];
    const reqs = tabManager.getNetworkRequests({ limit: 25 }) || [];
    const errLogs = logs.filter((l) => l.level === 'error' || l.level === 'warning').slice(-8);
    const recentReqs = reqs.slice(-10).map((r) => `${r.method || 'GET'} ${r.status || '?'} ${r.url}`);

    return [
      `URL: ${page?.url || 'unknown'}`,
      `Title: ${page?.title || 'unknown'}`,
      page?.text ? `\n--- Page Text ---\n${String(page.text).slice(0, 4500)}` : '',
      errLogs.length
        ? `\n--- Console Warnings/Errors ---\n${errLogs.map((l) => `[${l.level}] ${l.message}`).join('\n')}`
        : '',
      recentReqs.length ? `\n--- Recent Network ---\n${recentReqs.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  } catch (err) {
    return `Could not read page context: ${err?.message || err}`;
  }
}

ipcMain.handle('omniroute:status', async () => {
  if (!omniRouteManager) return { status: 'stopped', installed: false };
  await omniRouteManager.checkHealth();
  return omniRouteManager.getStatus();
});
ipcMain.handle('omniroute:start', async () => omniRouteManager.start());
ipcMain.handle('omniroute:stop', async () => omniRouteManager.stop());
ipcMain.handle('omniroute:restart', async () => omniRouteManager.restart());
ipcMain.handle('omniroute:logs', () => (omniRouteManager ? omniRouteManager.getLogs() : []));
ipcMain.handle('omniroute:clear-logs', () => (omniRouteManager ? omniRouteManager.clearLogs() : []));
ipcMain.handle('omniroute:config-get', () => (omniRouteManager ? omniRouteManager.getConfig() : {}));
ipcMain.handle('omniroute:config-set', (_e, partial) => omniRouteManager.updateConfig(partial || {}));
ipcMain.handle('omniroute:models', async (_e, query) => omniRouteManager.listModels(query || ''));
ipcMain.handle('omniroute:providers', async () => omniRouteManager.listProviders());
ipcMain.handle('omniroute:combos', async () => omniRouteManager.listCombos());
ipcMain.handle('omniroute:open-dashboard', async () => {
  if (!omniRouteManager || !tabManager) return null;
  const targetUrl = omniRouteManager.getBaseUrl();
  const healthy = await omniRouteManager.checkHealth();
  if (healthy) {
    return tabManager.createTab(targetUrl, { activate: true });
  }

  // Open an immediate loading screen tab and redirect automatically once OmniRoute finishes booting
  const loadingHtml = `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Đang khởi động OmniRoute...</title>
  <style>body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#14161a;color:#e6edf3;font-family:system-ui,sans-serif}
  .spin{width:34px;height:34px;border:3px solid #2b313c;border-top-color:#60a5fa;border-radius:50%;animation:s 1s linear infinite;margin-bottom:16px}
  @keyframes s{to{transform:rotate(360deg)}}h2{font-size:17px;margin:0 0 8px}p{font-size:13px;color:#94a3b8;margin:0}</style></head>
  <body><div class="spin"></div><h2>Đang khởi động OmniRoute (${targetUrl})...</h2><p>Lần khởi chạy đầu tiên có thể mất 30–60 giây để biên dịch. Tab sẽ tự mở ngay khi sẵn sàng.</p></body></html>`;
  const tab = tabManager.createTab(`data:text/html;charset=utf-8,${encodeURIComponent(loadingHtml)}`, { activate: true });

  omniRouteManager.start().catch(() => {});
  omniRouteManager.waitUntilReady(120000).then((ok) => {
    if (ok && tab?.id) {
      tabManager.navigate(targetUrl, tab.id).catch(() => {});
    }
  });
  return tab;
});
ipcMain.handle('omniroute:chat', async (_e, payload = {}) => {
  if (!omniRouteManager) throw new Error('OmniRouteManager not initialized');
  const messages = Array.isArray(payload.messages) ? [...payload.messages] : [];
  if (payload.includePageContext) {
    const ctx = await buildPageContextSnippet();
    if (ctx) {
      messages.unshift({
        role: 'system',
        content: `You are REV 2 AI Copilot embedded inside REV Browser. Use the active browser tab context below to answer accurately in the user's language.\n\n${ctx}`,
      });
    }
  }
  return await omniRouteManager.chatCompletion({
    model: payload.model,
    messages,
    temperature: payload.temperature,
    maxTokens: payload.maxTokens,
  });
});

// YouTube Auto-Uploader IPC handlers
ipcMain.handle('youtube:get-state', () => (youtubeUploader ? youtubeUploader.getState() : { running: false, jobs: [], logs: [] }));
ipcMain.handle('youtube:open-studio', (_e, accountId) => (youtubeUploader ? youtubeUploader.openStudio(accountId) : null));
ipcMain.handle('youtube:open-dashboard', () => {
  if (!tabManager) return null;
  const port = embeddedMcpServer?.port || EMBEDDED_MCP_PORT || 9334;
  const targetUrl = `http://127.0.0.1:${port}/youtube`;
  for (const t of tabManager.tabs.values()) {
    if ((t.url || '').startsWith(targetUrl)) {
      tabManager.switchTab(t.id);
      return tabManager.listTabs().find((x) => x.id === t.id) || null;
    }
  }
  return tabManager.createTab(targetUrl, { activate: true, profile: 'account' });
});
ipcMain.handle('youtube:pick-videos', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Chọn video để đăng YouTube',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Video Files', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'flv', 'wmv'] },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  return res.canceled ? [] : res.filePaths;
});
ipcMain.handle('youtube:pick-thumbnail', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Chọn ảnh Thumbnail YouTube',
    properties: ['openFile'],
    filters: [
      { name: 'Image Files', extensions: ['jpg', 'jpeg', 'png', 'webp'] },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  return res.canceled ? '' : (res.filePaths[0] || '');
});
ipcMain.handle('youtube:enqueue', (_e, { job, startImmediately, prepend } = {}) => {
  if (!youtubeUploader) throw new Error('YouTubeUploader unavailable');
  return youtubeUploader.enqueue(job || {}, { startImmediately: Boolean(startImmediately), prepend: Boolean(prepend) });
});
ipcMain.handle('youtube:start', () => {
  if (!youtubeUploader) throw new Error('YouTubeUploader unavailable');
  youtubeUploader.startQueue().catch(() => {});
  return youtubeUploader.getState();
});
ipcMain.handle('youtube:stop', () => (youtubeUploader ? youtubeUploader.stopQueue() : null));
ipcMain.handle('youtube:retry', (_e, jobId) => (youtubeUploader ? youtubeUploader.retryJob(jobId, { autoStart: true }) : null));
ipcMain.handle('youtube:remove', (_e, jobId) => (youtubeUploader ? youtubeUploader.removeJob(jobId) : null));
ipcMain.handle('youtube:clear-finished', () => (youtubeUploader ? youtubeUploader.clearFinished() : null));
ipcMain.handle('youtube:clear-logs', () => (youtubeUploader ? youtubeUploader.clearLogs() : null));

app.on('before-quit', () => {
  if (embeddedMcpServer) {
    embeddedMcpServer.stop().catch(() => {});
  }
  if (omniRouteManager) {
    omniRouteManager.stopHealthMonitor();
    if (omniRouteManager.child) {
      omniRouteManager.stop().catch(() => {});
    }
  }
});

app.whenReady().then(createMainWindow).catch((err) => {
  safeLog('error', '[REV Browser] Fatal startup error:', err);
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

process.on('uncaughtException', (err) => {
  safeLog('error', '[REV Browser] Uncaught exception:', err?.stack || err?.message || String(err));
});

process.on('unhandledRejection', (reason) => {
  safeLog('error', '[REV Browser] Unhandled rejection:', reason);
});
