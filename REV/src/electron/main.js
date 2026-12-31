const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, session, dialog, Tray, Menu, nativeImage } = require('electron');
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
const { ArmorManager } = require('./armor-manager');
const { checkForUpdates, downloadAndLaunchUpdate, applyLightweightUpdate } = require('./github-updater');
const { getComponentsStatus, startInstallComponents, uninstallComponent } = require('./component-manager');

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
let tray = null;
let isQuitting = false;
let trayBalloonShown = false;

function createTrayIcon() {
  const iconPath = path.join(__dirname, 'ui', 'tray-icon.png');
  if (fs.existsSync(iconPath)) {
    const img = nativeImage.createFromPath(iconPath);
    if (!img.isEmpty()) return img.resize({ width: 16, height: 16 });
  }
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAW0lEQVR4nGNgGAWjgP6A8f///0wMDAwM/xiQAKM4yABGGJgK/v//z0RW45iQ1TAwMBD3P8L9jD+y+Y9wP+OPbP4j3M/4I5v/CPcz/sjmP8L9jD+y+Y9wP+OPbP4j3M8AAAw2J8Q7rQ7RAAAAAElFTkSuQmCC';
  return nativeImage.createFromDataURL(`data:image/png;base64,${pngBase64}`);
}

function minimizeToTray() {
  const t = ensureTray();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
  }
  if (!trayBalloonShown && process.platform === 'win32' && typeof t.displayBalloon === 'function') {
    trayBalloonShown = true;
    try {
      t.displayBalloon({
        title: 'REV 2 đang chạy ngầm',
        content: 'Nhấn vào biểu tượng REV 2 ở khay hệ thống (góc phải dưới) để mở lại.',
      });
    } catch { /* ignore */ }
  }
}

function restoreMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function restartApp() {
  isQuitting = true;
  try { app.releaseSingleInstanceLock(); } catch {}
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const workDir = app.isPackaged ? path.dirname(process.execPath) : ROOT_DIR;
    const args = process.argv.slice(1);
    const psQuote = (v) => `'${String(v).replace(/'/g, "''")}'`;
    if (process.platform === 'win32') {
      const argList = args.length
        ? ` -ArgumentList ${args.map(psQuote).join(',')}`
        : '';
      const cmd =
        `Start-Sleep -Milliseconds 1200; ` +
        `Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue; ` +
        `Start-Process -FilePath ${psQuote(process.execPath)}${argList} -WorkingDirectory ${psQuote(workDir)}`;
      const child = require('child_process').spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', cmd],
        { detached: true, stdio: 'ignore', windowsHide: true, env }
      );
      child.unref();
    } else {
      const child = require('child_process').spawn(process.execPath, args, {
        cwd: workDir,
        detached: true,
        stdio: 'ignore',
        env,
      });
      child.unref();
    }
  } catch {
    try { app.relaunch({ args: process.argv.slice(1), execPath: process.execPath }); } catch {}
  }
  setTimeout(() => app.exit(0), 200);
}

function ensureTray() {
  if (tray && !tray.isDestroyed()) return tray;
  tray = new Tray(createTrayIcon());
  tray.setToolTip('REV 2 — AI & RE Browser (Đang chạy ngầm)');
  const contextMenu = Menu.buildFromTemplate([
    { label: 'Mở REV 2', click: () => restoreMainWindow() },
    { type: 'separator' },
    {
      label: 'Khởi động lại (Restart)',
      click: () => restartApp(),
    },
    {
      label: 'Dừng & Thoát (Stop)',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(contextMenu);
  tray.on('click', () => restoreMainWindow());
  tray.on('double-click', () => restoreMainWindow());
  return tray;
}

function setupApplicationMenu() {
  const template = [
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    { role: 'help' },
    {
      label: 'Restart',
      click: () => restartApp(),
    },
    {
      label: 'Stop',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
let tabManager = null;
let extensionManager = null;
let userscriptManager = null;
let agentSwarmManager = null;
let omniRouteManager = null;
let youtubeAccountManager = null;
let youtubeUploader = null;
let armorManager = null;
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
  // writable storage directory with bundled extensions/userscripts on startup
  // (preferring app.asar.unpacked so Electron can load them reliably).
  extensionManager = new ExtensionManager(defaultSession, STORAGE_DIR);
  userscriptManager = new UserscriptManager(STORAGE_DIR);

  if (PACKAGED) {
    try {
      fs.mkdirSync(STORAGE_DIR, { recursive: true });
      const rawBundledExts = path.join(__dirname, '..', '..', 'extensions');
      const unpackedBundledExts = rawBundledExts.includes('app.asar.unpacked')
        ? rawBundledExts
        : rawBundledExts.replace('app.asar', 'app.asar.unpacked');
      const bundledExtsDir = fs.existsSync(unpackedBundledExts) ? unpackedBundledExts : rawBundledExts;
      extensionManager.syncBundledExtensions(bundledExtsDir);

      const usSource = path.join(__dirname, '..', '..', 'userscripts');
      const usTarget = path.join(STORAGE_DIR, 'userscripts');
      if (fs.existsSync(usSource) && !fs.existsSync(usTarget)) {
        fs.cpSync(usSource, usTarget, { recursive: true });
      }
    } catch (err) {
      safeLog('warn', '[REV Browser] Could not seed packaged storage:', err?.message || err);
    }
  }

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
    show: false,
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

  setupApplicationMenu();

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      minimizeToTray();
    }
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
  // On-demand only: do NOT auto-start OmniRoute or its health monitor on boot.
  // omniRouteManager stays initialized so all omniroute_* MCP tools work whenever invoked.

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

  armorManager = new ArmorManager({
    onStatusChange: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('armor:status-updated', status);
      }
    },
  });
  global.__REV_ARMOR_MANAGER__ = armorManager;
  // On-demand only: do NOT auto-start Armor divert on boot.
  // armorManager stays initialized so all armor_* MCP tools work whenever invoked.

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

  // Background auto-sync shared skills/rules from HCMYTB (https://hcmytb.vercel.app)
  try {
    const { syncBrainToLocal } = require('../brain-tools');
    syncBrainToLocal({ ide: 'antigravity' }).catch(() => {});
  } catch {
    /* ignore */
  }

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

  async function showMandatoryUpdateWindow(info) {
    return await new Promise((resolve) => {
      const updateWin = new BrowserWindow({
        width: 480,
        height: 360,
        resizable: false,
        minimizable: false,
        maximizable: false,
        title: 'Bắt buộc cập nhật REV 2',
        backgroundColor: '#14161a',
        autoHideMenuBar: true,
        webPreferences: {
          contextIsolation: false,
          nodeIntegration: true,
        },
      });

      const notesHtml = String(info.notes || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '<br>');

      const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
  * { box-sizing: border-box; font-family: 'Segoe UI', system-ui, sans-serif; }
  body { margin: 0; padding: 24px; background: #14161a; color: #f4f4f5; display: flex; flex-direction: column; height: 100vh; justify-content: space-between; }
  .badge { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 600; background: rgba(37,99,235,0.18); color: #60a5fa; border: 1px solid rgba(59,130,246,0.35); width: fit-content; }
  h2 { margin: 10px 0 6px; font-size: 18px; font-weight: 600; }
  .sub { font-size: 12.5px; color: #a1a1aa; margin-bottom: 12px; }
  .notes { flex: 1; overflow-y: auto; background: rgba(255,255,255,0.035); border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; padding: 10px 12px; font-size: 12px; color: #d4d4d8; line-height: 1.5; margin-bottom: 14px; }
  .prog-wrap { display: none; flex-direction: column; gap: 6px; margin-bottom: 14px; }
  .prog-row { display: flex; justify-content: space-between; font-size: 12px; color: #d4d4d8; }
  .track { width: 100%; height: 8px; border-radius: 999px; background: rgba(255,255,255,0.1); overflow: hidden; }
  .fill { width: 0%; height: 100%; border-radius: 999px; background: linear-gradient(90deg, #3b82f6, #10b981); transition: width 0.2s ease; }
  .err { display: none; color: #f87171; font-size: 12px; margin-bottom: 10px; }
  .actions { display: flex; justify-content: flex-end; gap: 8px; }
  button { height: 34px; padding: 0 16px; border-radius: 8px; font-size: 12.5px; font-weight: 600; cursor: pointer; border: none; transition: all 0.15s ease; }
  .btn-quit { background: rgba(255,255,255,0.08); color: #e4e4e7; border: 1px solid rgba(255,255,255,0.12); }
  .btn-quit:hover:not(:disabled) { background: rgba(255,255,255,0.15); }
  .btn-up { background: linear-gradient(135deg, #2563eb, #10b981); color: #fff; box-shadow: 0 2px 10px rgba(37,99,235,0.35); }
  .btn-up:hover:not(:disabled) { filter: brightness(1.08); }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
</style></head>
<body>
  <div>
    <div class="badge">Bắt buộc cập nhật</div>
    <h2>Đã có REV 2 phiên bản v${info.latestVersion}</h2>
    <div class="sub">Phiên bản hiện tại: v${info.currentVersion} &middot; Bộ cài: ${info.installerSizeMB || '?'} MB</div>
  </div>
  <div class="notes">${notesHtml || 'Vui lòng cập nhật lên phiên bản mới nhất để tiếp tục sử dụng.'}</div>
  <div class="prog-wrap" id="progWrap">
    <div class="prog-row"><span id="progTxt">Đang kết nối GitHub...</span><span id="progPct" style="color:#4ade80;font-weight:600;">0%</span></div>
    <div class="track"><div class="fill" id="progFill"></div></div>
  </div>
  <div class="err" id="errBox"></div>
  <div class="actions">
    <button class="btn-quit" id="btnQuit">Thoát</button>
    <button class="btn-up" id="btnUp">Cập nhật &amp; Cài ngay</button>
  </div>
  <script>
    const { ipcRenderer } = require('electron');
    const btnUp = document.getElementById('btnUp');
    const btnQuit = document.getElementById('btnQuit');
    const progWrap = document.getElementById('progWrap');
    const progTxt = document.getElementById('progTxt');
    const progPct = document.getElementById('progPct');
    const progFill = document.getElementById('progFill');
    const errBox = document.getElementById('errBox');
    btnQuit.onclick = () => ipcRenderer.send('rev:mandatory-quit');
    btnUp.onclick = () => {
      btnUp.disabled = true;
      btnUp.textContent = 'Đang tải...';
      errBox.style.display = 'none';
      progWrap.style.display = 'flex';
      ipcRenderer.send('rev:mandatory-start');
    };
    ipcRenderer.on('rev:mandatory-progress', (_e, p) => {
      const pct = Number(p.percent || 0);
      progFill.style.width = pct + '%';
      progPct.textContent = pct + '%';
      progTxt.textContent = p.totalMB > 0
        ? 'Đang tải: ' + p.downloadedMB + ' / ' + p.totalMB + ' MB (' + p.speedMBps + ' MB/s)'
        : 'Đang tải: ' + (p.downloadedMB || 0) + ' MB...';
      if (p.done) {
        progTxt.textContent = 'Tải xong! Đang mở trình cài đặt...';
      }
    });
    ipcRenderer.on('rev:mandatory-error', (_e, msg) => {
      errBox.textContent = msg || 'Lỗi tải bản cập nhật.';
      errBox.style.display = 'block';
      btnUp.disabled = false;
      btnUp.textContent = 'Thử lại';
    });
  </script>
</body>
</html>`;

      let started = false;
      const onStart = async () => {
        if (started) return;
        started = true;
        try {
          await downloadAndLaunchUpdate(info.installerUrl, info.installerName, {
            onProgress: (p) => {
              if (!updateWin.isDestroyed()) {
                updateWin.webContents.send('rev:mandatory-progress', p);
                if (p.done || p.error) updateWin.setProgressBar(-1);
                else if (p.totalBytes > 0) updateWin.setProgressBar(Math.max(0.02, p.percent / 100));
                else updateWin.setProgressBar(2, { mode: 'indeterminate' });
              }
            },
          });
          setTimeout(() => {
            app.quit();
            resolve(false);
          }, 800);
        } catch (err) {
          started = false;
          if (!updateWin.isDestroyed()) {
            updateWin.setProgressBar(-1);
            updateWin.webContents.send('rev:mandatory-error', err?.message || 'Lỗi tải bản cập nhật.');
          }
        }
      };
      const onQuit = () => {
        app.quit();
        resolve(false);
      };

      ipcMain.on('rev:mandatory-start', onStart);
      ipcMain.on('rev:mandatory-quit', onQuit);
      updateWin.on('closed', () => {
        ipcMain.removeListener('rev:mandatory-start', onStart);
        ipcMain.removeListener('rev:mandatory-quit', onQuit);
        app.quit();
        resolve(false);
      });

      updateWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    });
  }

  // Mandatory update check before showing the main window (blocks running outdated versions)
  let allowMainWindow = true;
  try {
    const info = await Promise.race([
      checkForUpdates(),
      new Promise((r) => setTimeout(() => r(null), 12000)),
    ]);
    if (info?.ok && info.updateAvailable && info.installerUrl) {
      allowMainWindow = false;
      await showMandatoryUpdateWindow(info);
    }
  } catch {
    /* allow startup if offline */
  }
  if (allowMainWindow && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
  }

  // On-demand only: do NOT auto-recheck YouTube jobs on startup.
  // User triggers YouTube checks by entering Auto YouTube mode or calling youtube_* MCP tools.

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
ipcMain.handle('ui:minimize-to-tray', () => {
  minimizeToTray();
  return { ok: true };
});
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
ipcMain.handle('components:status', () => getComponentsStatus());
ipcMain.handle('components:install', (_e, id) => startInstallComponents(id || 'all'));
ipcMain.handle('components:uninstall', (_e, id) => uninstallComponent(id));

// Coordinator - Worker - Verifier Swarm IPC
ipcMain.handle('swarm:state', (_e, opts) => {
  if (!agentSwarmManager) return { ok: false, error: 'AgentSwarmManager not ready' };
  return agentSwarmManager.getSwarmState(opts || {});
});
ipcMain.handle('swarm:task', (_e, payload) => {
  if (!agentSwarmManager) return { ok: false, error: 'AgentSwarmManager not ready' };
  return agentSwarmManager.createSwarmTask(payload || {});
});
ipcMain.handle('swarm:verify', (_e, payload) => {
  if (!agentSwarmManager) return { ok: false, error: 'AgentSwarmManager not ready' };
  return agentSwarmManager.verifyTask(payload || {});
});
ipcMain.handle('swarm:retry', (_e, payload) => {
  if (!agentSwarmManager) return { ok: false, error: 'AgentSwarmManager not ready' };
  return agentSwarmManager.retryTask(payload || {});
});
ipcMain.handle('swarm:board-get', (_e, opts) => {
  if (!agentSwarmManager) return { ok: false, error: 'AgentSwarmManager not ready' };
  return { ok: true, ...agentSwarmManager.getBoard(opts || {}) };
});
ipcMain.handle('swarm:board-post', (_e, payload) => {
  if (!agentSwarmManager) return { ok: false, error: 'AgentSwarmManager not ready' };
  return { ok: true, message: agentSwarmManager.postBoardMessage(payload || {}) };
});
ipcMain.handle('swarm:reset', (_e, opts) => {
  if (!agentSwarmManager) return { ok: false, error: 'AgentSwarmManager not ready' };
  return { ok: true, state: agentSwarmManager.resetSwarm(opts || {}) };
});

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
ipcMain.handle('armor:get-status', () => (armorManager ? armorManager.getStatus() : {}));
ipcMain.handle('armor:get-logs', () => (armorManager ? armorManager.getLogs() : []));
ipcMain.handle('armor:clear-logs', () => (armorManager ? armorManager.clearLogs() : []));
ipcMain.handle('armor:config-get', () => (armorManager ? armorManager.getConfig() : {}));
ipcMain.handle('armor:config-set', (_e, partial) => (armorManager ? armorManager.updateConfig(partial || {}) : {}));
ipcMain.handle('armor:cli', (_e, args) => (armorManager ? armorManager.runCli(Array.isArray(args) ? args : []) : { ok: false, error: 'ArmorManager unavailable' }));
ipcMain.handle('armor:trae-cli', (_e, args) => (armorManager ? armorManager.runTraeCli(Array.isArray(args) ? args : []) : { ok: false, error: 'ArmorManager unavailable' }));
ipcMain.handle('armor:test-providers', () => (armorManager ? armorManager.testProviders() : []));
ipcMain.handle('armor:divert-start', () => (armorManager ? armorManager.startDivert() : {}));
ipcMain.handle('armor:divert-stop', () => (armorManager ? armorManager.stopDivert() : {}));
ipcMain.handle('armor:hud-start', () => (armorManager ? armorManager.startHud() : {}));
ipcMain.handle('armor:hud-stop', () => (armorManager ? armorManager.stopHud() : {}));
ipcMain.handle('armor:open-hud', async () => {
  if (!armorManager || !tabManager) return null;
  const st = await armorManager.startHud();
  const url = st?.hud?.url || 'http://127.0.0.1:50101/';
  return tabManager.createTab(url, { activate: true });
});
ipcMain.handle('armor:open-dashboard', () => {
  if (!tabManager) return null;
  const port = embeddedMcpServer?.port || EMBEDDED_MCP_PORT || 9334;
  const targetUrl = `http://127.0.0.1:${port}/armor`;
  for (const t of tabManager.tabs.values()) {
    if ((t.url || '').startsWith(targetUrl)) {
      tabManager.switchTab(t.id);
      return tabManager.listTabs().find((x) => x.id === t.id) || null;
    }
  }
  return tabManager.createTab(targetUrl, { activate: true, profile: 'account' });
});
ipcMain.handle('youtube:retry', (_e, jobId) => (youtubeUploader ? youtubeUploader.retryJob(jobId, { autoStart: true }) : null));
ipcMain.handle('youtube:remove', (_e, jobId) => (youtubeUploader ? youtubeUploader.removeJob(jobId) : null));
ipcMain.handle('youtube:clear-finished', () => (youtubeUploader ? youtubeUploader.clearFinished() : null));
ipcMain.handle('youtube:clear-logs', () => (youtubeUploader ? youtubeUploader.clearLogs() : null));

app.on('before-quit', () => {
  isQuitting = true;
  global.__revIsQuitting = true;
  if (tray && !tray.isDestroyed()) {
    tray.destroy();
    tray = null;
  }
  if (embeddedMcpServer) {
    embeddedMcpServer.stop().catch(() => {});
  }
  if (omniRouteManager) {
    omniRouteManager.stopHealthMonitor();
    if (omniRouteManager.child) {
      omniRouteManager.stop().catch(() => {});
    }
  }
  if (armorManager) {
    armorManager.stopAll().catch(() => {});
  }
  // Force-close all secondary/offscreen BrowserWindows (e.g. Muse slot windows whose close handler hides them)
  try {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w && !w.isDestroyed()) {
        w.__forceClose = true;
        w.destroy();
      }
    }
  } catch {}
  // Guaranteed exit safety net so keep-alive sockets or background timers never leave zombie REV 2.exe processes
  const exitTimer = setTimeout(() => {
    try { app.exit(0); } catch { process.exit(0); }
  }, 600);
  if (exitTimer.unref) exitTimer.unref();
});

app.whenReady().then(createMainWindow).catch((err) => {
  safeLog('error', '[REV Browser] Fatal startup error:', err);
  app.quit();
});

app.on('window-all-closed', () => {
  if (isQuitting && process.platform !== 'darwin') {
    app.quit();
  }
});

process.on('uncaughtException', (err) => {
  safeLog('error', '[REV Browser] Uncaught exception:', err?.stack || err?.message || String(err));
});

process.on('unhandledRejection', (reason) => {
  safeLog('error', '[REV Browser] Unhandled rejection:', reason);
});
