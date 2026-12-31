const { WebSocketServer } = require('ws');
const { reToolsManager } = require('../re-tools-bridge');

class RpcServer {
  constructor({ port, tabManager, extensionManager, userscriptManager, agentSwarmManager, omniRouteManager, youtubeUploader, youtubeAccountManager, onClientCountChange }) {
    this.port = port;
    this.tabManager = tabManager;
    this.extensionManager = extensionManager;
    this.userscriptManager = userscriptManager;
    this.agentSwarmManager = agentSwarmManager;
    this.omniRouteManager = omniRouteManager || null;
    this.youtubeUploader = youtubeUploader || null;
    this.youtubeAccountManager = youtubeAccountManager || null;
    this.onClientCountChange = onClientCountChange || (() => {});
    this.wss = null;
    this.clients = new Set();
  }

  start() {
    return new Promise((resolve, reject) => {
      this.wss = new WebSocketServer({ host: '127.0.0.1', port: this.port });

      this.wss.on('listening', () => {
        resolve(this.port);
      });

      this.wss.on('error', (err) => {
        reject(err);
      });

      this.wss.on('connection', (ws) => {
        this.clients.add(ws);
        this.onClientCountChange(this.clients.size);

        ws.on('close', () => {
          this.clients.delete(ws);
          this.onClientCountChange(this.clients.size);
        });

        ws.on('message', async (raw) => {
          let req;
          try {
            req = JSON.parse(raw.toString('utf8'));
          } catch {
            return;
          }

          const { id, method, params } = req;
          try {
            const result = await this._dispatch(method, params || {});
            ws.send(JSON.stringify({ id, result }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                id,
                error: {
                  message: err?.message || String(err),
                },
              })
            );
          }
        });
      });
    });
  }

  async dispatch(method, params = {}) {
    return await this._dispatch(method, params);
  }

  async _dispatch(method, p) {
    const tm = this.tabManager;
    const em = this.extensionManager;
    const um = this.userscriptManager;

    switch (method) {
      case 'ping':
        return { ok: true, tabs: tm.listTabs().length };

      // Profile (Guest vs Logged-in Account)
      case 'profile.get':
        return tm.getProfile();
      case 'profile.set':
        return await tm.setProfile(p);

      // Tabs & Navigation
      case 'tab.list':
        return tm.listTabs();
      case 'tab.create':
        return tm.createTab(p.url, { activate: p.activate !== false, profile: p.profile });
      case 'tab.switch':
        return tm.switchTab(p.tabId);
      case 'tab.close':
        return tm.closeTab(p.tabId);
      case 'navigate':
        return await tm.navigate(p.url, p.tabId);
      case 'go_back':
        return tm.goBack(p.tabId);
      case 'go_forward':
        return tm.goForward(p.tabId);
      case 'reload':
        return tm.reload(p.tabId, p.ignoreCache);

      // Visual & DOM inspection
      case 'screenshot':
        return await tm.screenshot(p);
      case 'inspect_page':
        return await tm.inspectPage(p);
      case 'evaluate':
        return await tm.evaluate(p.expression, p.tabId, p.timeoutMs);

      // Element interaction
      case 'click':
        return await tm.click(p);
      case 'fill':
        return await tm.fill(p);
      case 'select_option':
        return await tm.selectOption(p);
      case 'scroll':
        return await tm.scroll(p);
      case 'wait_for_selector':
        return await tm.waitForSelector(p);
      case 'hover':
        return await tm.hover(p);
      case 'press_key':
        return await tm.pressKey(p);
      case 'type_text':
        return await tm.typeText(p);
      case 'drag_and_drop':
        return await tm.dragAndDrop(p);
      case 'upload_file':
        return await tm.uploadFile(p);

      // DevTools, Network, Console, Storage, Proxy, PDF
      case 'toggle_devtools':
        return tm.toggleDevTools(p.tabId, p.mode);
      case 'console_logs':
        return tm.getConsoleLogs(p);
      case 'network_requests':
        return tm.getNetworkRequests(p);
      case 'network_response_body':
        return await tm.getResponseBody(p);
      case 'network_block':
        return await tm.networkBlock(p);
      case 'network_mock':
        return await tm.networkMock(p);
      case 'network_clear_rules':
        return await tm.networkClearRules(p);
      case 'cdp_send':
        return await tm.cdpSend(p);
      case 'get_cookies':
        return await tm.getCookies(p);
      case 'set_cookie':
        return await tm.setCookie(p);
      case 'get_storage':
        return await tm.getStorage(p);
      case 'set_proxy':
        return await tm.setProxy(p);
      case 'export_pdf':
        return await tm.exportPdf(p);
      case 'focus_window':
        return tm.focusWindow();

      // Chrome Extensions (MV3)
      case 'extension.list':
        return em.list();
      case 'extension.load':
        return await em.load(p.path);
      case 'extension.unload':
        return em.unload(p.extensionId);
      case 'extension.create_and_load':
        return await em.createAndLoad(p);

      // Tampermonkey-style Userscripts
      case 'userscript.list':
        return um.list();
      case 'userscript.get':
        return um.get(p.id);
      case 'userscript.save':
        return um.save(p);
      case 'userscript.toggle':
        return um.toggle(p.id, p.enabled);
      case 'userscript.delete':
        return um.delete(p.id);

      // Multi-Tab Gemini Sub-Agent Swarm Orchestrator
      case 'agent.spawn':
        return await this.agentSwarmManager.spawn(p);
      case 'agent.assign':
        return await this.agentSwarmManager.assign(p);
      case 'agent.status':
        return await this.agentSwarmManager.status(p);
      case 'agent.result':
        return await this.agentSwarmManager.readResult(p);
      case 'agent.approve':
        return await this.agentSwarmManager.approve(p);
      case 'agent.list':
        return await this.agentSwarmManager.list();
      case 'agent.roles':
        return this.agentSwarmManager.listRoles(p);
      case 'agent.close':
        return await this.agentSwarmManager.close(p);
      case 'agent.loop_control':
        return this.agentSwarmManager.setLoopConfig(p);
      case 'agent.loop_status':
        return this.agentSwarmManager.getLoopConfig();

      // Master-Owned Goal State Machine (DSH-inspired CAS & Grading)
      case 'goal.create':
        return this.agentSwarmManager.createGoal(p);
      case 'goal.get':
        return this.agentSwarmManager.getGoal(p);
      case 'goal.list':
        return this.agentSwarmManager.listGoals();
      case 'goal.revise':
        return this.agentSwarmManager.reviseGoal(p);
      case 'goal.round':
        return await this.agentSwarmManager.runGoalRound(p);
      case 'goal.grade':
        return await this.agentSwarmManager.gradeGoal(p);

      // Reverse Engineering toolchain RPC (Ghidra, REA, dnSpy & dnSpy MCP)
      case 're.status':
        return await reToolsManager.getStatus();
      case 're.reconnect':
        return await reToolsManager.reconnect({ target: p.target || 'all', dnspyMode: p.dnspyMode || 'auto' });
      case 're.launchGhidra':
        return reToolsManager.launchGhidraGui();
      case 're.launchDnSpy':
        return reToolsManager.launchDnSpyGui(p.files || [], {
          enableMcpServer: p.enableMcpServer !== false,
        });

      // OmniRoute Unified AI Router
      case 'omniroute.status':
        if (!this.omniRouteManager) return { installed: false, status: 'unavailable' };
        await this.omniRouteManager.checkHealth();
        return this.omniRouteManager.getStatus();
      case 'omniroute.start':
        if (!this.omniRouteManager) throw new Error('OmniRouteManager unavailable');
        return await this.omniRouteManager.start();
      case 'omniroute.stop':
        if (!this.omniRouteManager) throw new Error('OmniRouteManager unavailable');
        return await this.omniRouteManager.stop();
      case 'omniroute.restart':
        if (!this.omniRouteManager) throw new Error('OmniRouteManager unavailable');
        return await this.omniRouteManager.restart();
      case 'omniroute.models':
        if (!this.omniRouteManager) throw new Error('OmniRouteManager unavailable');
        return await this.omniRouteManager.listModels(p.query || '');
      case 'omniroute.providers':
        if (!this.omniRouteManager) throw new Error('OmniRouteManager unavailable');
        return await this.omniRouteManager.listProviders();
      case 'omniroute.combos':
        if (!this.omniRouteManager) throw new Error('OmniRouteManager unavailable');
        return await this.omniRouteManager.listCombos();
      case 'omniroute.config_get':
        if (!this.omniRouteManager) throw new Error('OmniRouteManager unavailable');
        return this.omniRouteManager.getConfig();
      case 'omniroute.config_set':
        if (!this.omniRouteManager) throw new Error('OmniRouteManager unavailable');
        return this.omniRouteManager.updateConfig(p);
      case 'omniroute.open_dashboard':
        if (!this.omniRouteManager) throw new Error('OmniRouteManager unavailable');
        return tm.createTab(this.omniRouteManager.getBaseUrl(), { activate: true });
      case 'omniroute.chat': {
        if (!this.omniRouteManager) throw new Error('OmniRouteManager unavailable');
        const messages = Array.isArray(p.messages)
          ? [...p.messages]
          : p.prompt
            ? [{ role: 'user', content: String(p.prompt) }]
            : [];
        if (p.includePageContext) {
          const page = await tm.inspectPage({ tabId: p.tabId, maxLength: 6000 });
          const logs = (tm.getConsoleLogs({ tabId: p.tabId, limit: 20 }) || [])
            .filter((l) => l.level === 'error' || l.level === 'warning')
            .slice(-6);
          const ctx = [
            `URL: ${page?.url || 'unknown'}`,
            `Title: ${page?.title || 'unknown'}`,
            page?.text ? `\n--- Page Text ---\n${String(page.text).slice(0, 4500)}` : '',
            logs.length ? `\n--- Console Errors/Warnings ---\n${logs.map((l) => `[${l.level}] ${l.message}`).join('\n')}` : '',
          ]
            .filter(Boolean)
            .join('\n');
          messages.unshift({
            role: 'system',
            content: `Active REV Browser Tab Context:\n${ctx}`,
          });
        }
        return await this.omniRouteManager.chatCompletion({
          model: p.model,
          messages,
          temperature: p.temperature,
          maxTokens: p.maxTokens,
        });
      }

      // YouTube Auto-Uploader
      case 'youtube.status':
        if (!this.youtubeUploader) throw new Error('YouTubeUploader unavailable');
        return this.youtubeUploader.getState();
      case 'youtube.open_studio':
        if (!this.youtubeUploader) throw new Error('YouTubeUploader unavailable');
        return await this.youtubeUploader.openStudio(p.accountId);
      case 'youtube.accounts_list':
        if (!this.youtubeAccountManager) throw new Error('YouTubeAccountManager unavailable');
        return this.youtubeAccountManager.list();
      case 'youtube.accounts_add':
        if (!this.youtubeAccountManager) throw new Error('YouTubeAccountManager unavailable');
        return await this.youtubeAccountManager.add(p);
      case 'youtube.accounts_update':
        if (!this.youtubeAccountManager) throw new Error('YouTubeAccountManager unavailable');
        return await this.youtubeAccountManager.update(p.id, p);
      case 'youtube.accounts_remove':
        if (!this.youtubeAccountManager) throw new Error('YouTubeAccountManager unavailable');
        return await this.youtubeAccountManager.remove(p.id);
      case 'youtube.accounts_import_cookies':
        if (!this.youtubeAccountManager) throw new Error('YouTubeAccountManager unavailable');
        return await this.youtubeAccountManager.importCookies(p.id, p.cookies);
      case 'youtube.accounts_check_proxy':
        if (!this.youtubeAccountManager) throw new Error('YouTubeAccountManager unavailable');
        return await this.youtubeAccountManager.checkProxy(p.id);
      case 'youtube.accounts_sync_channel':
        if (!this.youtubeAccountManager) throw new Error('YouTubeAccountManager unavailable');
        return await this.youtubeAccountManager.syncChannelInfo(p.id, tm, { listManaged: Boolean(p.listManaged) });
      case 'youtube.accounts_recheck':
        if (!this.youtubeAccountManager) throw new Error('YouTubeAccountManager unavailable');
        return await this.youtubeAccountManager.recheckAccount(p.id, tm);
      case 'youtube.accounts_switch_channel':
        if (!this.youtubeAccountManager) throw new Error('YouTubeAccountManager unavailable');
        return await this.youtubeAccountManager.switchChannel(p.id, p.targetName, tm);
      case 'youtube.find_media': {
        const fs = require('fs');
        const path = require('path');
        const os = require('os');
        const rawDir = String(p.directory || '').trim().replace(/^["']+|["']+$/g, '').trim();
        const searchRoot = rawDir ? path.resolve(rawDir) : path.join(os.homedir(), 'Downloads');
        if (!fs.existsSync(searchRoot)) {
          throw new Error(`Thư mục không tồn tại hoặc không truy cập được qua mạng LAN: ${searchRoot}`);
        }
        const videoExts = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v', '.flv', '.wmv']);
        const imageExts = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
        const kind = String(p.kind || 'all').toLowerCase();
        const query = String(p.query || '').trim().toLowerCase();
        const recursive = p.recursive !== false;
        const limit = Math.max(1, Math.min(100, Number(p.limit) || 25));
        const maxDepth = recursive ? 4 : 0;
        const found = [];

        function walk(dir, depth) {
          if (found.length >= 250) return;
          let entries = [];
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const ent of entries) {
            if (found.length >= 250) return;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
              if (depth < maxDepth) walk(full, depth + 1);
            } else if (ent.isFile()) {
              const ext = path.extname(ent.name).toLowerCase();
              const isVid = videoExts.has(ext);
              const isImg = imageExts.has(ext);
              if (kind === 'video' && !isVid) continue;
              if (kind === 'image' && !isImg) continue;
              if (kind === 'all' && !isVid && !isImg) continue;
              if (query && !ent.name.toLowerCase().includes(query) && !full.toLowerCase().includes(query)) continue;
              try {
                const st = fs.statSync(full);
                found.push({
                  path: full,
                  name: ent.name,
                  type: isVid ? 'video' : 'image',
                  ext,
                  sizeMB: Number((st.size / (1024 * 1024)).toFixed(2)),
                  modifiedAt: st.mtime.toISOString(),
                  _mtime: st.mtimeMs,
                });
              } catch {}
            }
          }
        }
        walk(searchRoot, 0);
        found.sort((a, b) => b._mtime - a._mtime);
        return {
          directory: searchRoot,
          total: found.length,
          files: found.slice(0, limit).map(({ _mtime, ...rest }) => rest),
        };
      }
      case 'youtube.open_dashboard': {
        const port = global.__REV_EMBEDDED_MCP__?.port || 9334;
        const url = `http://127.0.0.1:${port}/youtube`;
        return tm.createTab(url, { activate: true, profile: 'account' });
      }
      case 'youtube.pick_videos': {
        const { dialog } = require('electron');
        const res = await dialog.showOpenDialog(tm.mainWindow, {
          title: 'Chọn video để đăng YouTube',
          properties: ['openFile', 'multiSelections'],
          filters: [
            { name: 'Video Files', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'flv', 'wmv'] },
            { name: 'All Files', extensions: ['*'] },
          ],
        });
        return res.canceled ? [] : res.filePaths;
      }
      case 'youtube.pick_thumbnail': {
        const { dialog } = require('electron');
        const res = await dialog.showOpenDialog(tm.mainWindow, {
          title: 'Chọn ảnh Thumbnail YouTube',
          properties: ['openFile'],
          filters: [
            { name: 'Image Files', extensions: ['jpg', 'jpeg', 'png', 'webp'] },
            { name: 'All Files', extensions: ['*'] },
          ],
        });
        return res.canceled ? '' : (res.filePaths[0] || '');
      }
      case 'youtube.enqueue': {
        if (!this.youtubeUploader) throw new Error('YouTubeUploader unavailable');
        const job = this.youtubeUploader.enqueue(p, {
          startImmediately: p.startImmediately !== false,
          prepend: Boolean(p.prepend),
        });
        return { job, state: this.youtubeUploader.getState() };
      }
      case 'youtube.start':
        if (!this.youtubeUploader) throw new Error('YouTubeUploader unavailable');
        this.youtubeUploader.startQueue().catch(() => {});
        return this.youtubeUploader.getState();
      case 'youtube.stop':
        if (!this.youtubeUploader) throw new Error('YouTubeUploader unavailable');
        return this.youtubeUploader.stopQueue();
      case 'youtube.retry':
        if (!this.youtubeUploader) throw new Error('YouTubeUploader unavailable');
        return this.youtubeUploader.retryJob(p.jobId, { autoStart: p.autoStart !== false });
      case 'youtube.remove':
        if (!this.youtubeUploader) throw new Error('YouTubeUploader unavailable');
        return this.youtubeUploader.removeJob(p.jobId);
      case 'youtube.clear_finished':
        if (!this.youtubeUploader) throw new Error('YouTubeUploader unavailable');
        return this.youtubeUploader.clearFinished();
      case 'youtube.clear_logs':
        if (!this.youtubeUploader) throw new Error('YouTubeUploader unavailable');
        return this.youtubeUploader.clearLogs();
      case 'youtube.check_state':
        if (!this.youtubeUploader) throw new Error('YouTubeUploader unavailable');
        return await this.youtubeUploader.checkVideoState(p.jobId);
      case 'youtube.open_url': {
        const { BrowserWindow } = require('electron');
        const targetUrl = String(p.url || '').trim();
        if (!targetUrl) throw new Error('Missing URL');
        const accId = p.accountId || 'default';
        const ses = this.youtubeAccountManager
          ? await this.youtubeAccountManager.getSession(accId)
          : tm.mainWindow.webContents.session;
        const win = new BrowserWindow({
          width: 1120,
          height: 700,
          title: p.title || 'YouTube Video Preview',
          backgroundColor: '#09090b',
          autoHideMenuBar: true,
          webPreferences: {
            session: ses,
            contextIsolation: true,
            nodeIntegration: false,
          },
        });
        win.loadURL(targetUrl).catch(() => {});
        win.show();
        win.focus();
        return { ok: true, url: targetUrl, accountId: accId };
      }

      default:
        throw new Error(`Unknown RPC method: ${method}`);
    }
  }
}

module.exports = { RpcServer };
