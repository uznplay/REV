'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const YOUTUBE_STUDIO_URL = 'https://studio.youtube.com';
const MAX_LOGS = 250;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function humanSleep(minMs, maxMs) {
  const min = Math.max(50, Number(minMs) || 300);
  const max = Math.max(min, Number(maxMs) || min + 250);
  const ms = Math.floor(min + Math.random() * (max - min));
  return sleep(ms);
}

function nowIso() {
  return new Date().toISOString();
}

function cleanTitleFromFile(filePath) {
  const base = path.basename(String(filePath || ''), path.extname(String(filePath || '')));
  return base.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Untitled Video';
}

function normalizeVisibility(v) {
  const s = String(v || 'private').trim().toLowerCase();
  if (['public', 'unlisted', 'private', 'schedule'].includes(s)) return s;
  return 'private';
}

function normalizeAiContent(v) {
  const s = String(v || 'no').trim().toLowerCase();
  if (['yes', 'no', 'skip'].includes(s)) return s;
  return 'no';
}

function normalizeEndScreenMode(v) {
  const s = String(v || 'auto_best').trim().toLowerCase();
  if (['off', 'auto_best', 'import_latest'].includes(s)) return s;
  return 'auto_best';
}

function normalizeCardsType(v) {
  const s = String(v || 'video').trim().toLowerCase();
  if (['video', 'playlist', 'mix'].includes(s)) return s;
  return 'video';
}

function formatFramestamp(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${mins}:${String(secs).padStart(2, '0')}:00`;
}

function extractVideoIdFromUrl(url) {
  const s = String(url || '');
  const m = s.match(/(?:v=|youtu\.be\/|\/shorts\/|\/video\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

function cleanPathInput(p) {
  const s = String(p || '').trim().replace(/^["']+|["']+$/g, '').trim();
  return s ? path.resolve(s) : '';
}

function normalizeTags(tags) {
  if (Array.isArray(tags)) {
    return tags
      .map((t) => String(t || '').trim())
      .filter(Boolean);
  }
  return String(tags || '')
    .split(/[,\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/**
 * Automated YouTube Studio uploader integrated into REV Browser.
 * Uses the real persistent Electron browser session (Account profile) and CDP
 * to upload videos, set metadata/thumbnail/tags/audience/visibility/schedule,
 * wait for upload completion, and publish.
 */
class YouTubeUploader {
  constructor({ tabManager, accountManager = null, userDataDir, onStateChange } = {}) {
    this.tabManager = tabManager;
    this.accountManager = accountManager;
    this.userDataDir = userDataDir;
    this.onStateChange = typeof onStateChange === 'function' ? onStateChange : () => { };
    this.queueFile = path.join(userDataDir, 'youtube-queue.json');

    this.jobs = [];
    this.logs = [];
    this.running = false;
    this.stopRequested = false;
    this.activeJobId = null;
    this.studioTabId = null;
    this.studioTabs = new Map(); // accountId -> tabId

    this._loadQueue();
  }

  _loadQueue() {
    try {
      if (fs.existsSync(this.queueFile)) {
        const raw = JSON.parse(fs.readFileSync(this.queueFile, 'utf8'));
        if (Array.isArray(raw)) {
          this.jobs = raw.map((j) => ({
            ...j,
            // Any job interrupted mid-run when browser closed resets to pending
            status: j.status === 'running' ? 'pending' : j.status,
            step: j.status === 'running' ? 'Chờ chạy lại' : j.step,
          }));
        }
      }
    } catch {
      this.jobs = [];
    }
  }

  _saveQueue() {
    try {
      fs.mkdirSync(path.dirname(this.queueFile), { recursive: true });
      fs.writeFileSync(this.queueFile, JSON.stringify(this.jobs, null, 2), 'utf8');
    } catch {
      /* ignore */
    }
  }

  _emit() {
    this._saveQueue();
    this.onStateChange(this.getState());
  }

  _log(message, level = 'info', jobId = null) {
    const entry = {
      ts: nowIso(),
      level,
      jobId,
      message: String(message),
    };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOGS) {
      this.logs.splice(0, this.logs.length - MAX_LOGS);
    }
    this.onStateChange(this.getState());
  }

  getState() {
    return {
      running: this.running,
      stopRequested: this.stopRequested,
      activeJobId: this.activeJobId,
      studioTabId: this.studioTabId,
      jobs: this.jobs.map((j) => ({ ...j })),
      logs: this.logs.slice(-80),
    };
  }

  clearLogs() {
    this.logs = [];
    this.onStateChange(this.getState());
    return this.getState();
  }

  async openStudio(accountId = 'default') {
    if (!this.tabManager) throw new Error('TabManager unavailable');
    const acc = this.accountManager ? this.accountManager.get(accountId) : null;
    const resolvedId = acc ? acc.id : 'default';
    const existing = this._findStudioTab(resolvedId);
    if (existing) {
      this.tabManager.switchTab(existing.id);
      this.studioTabId = existing.id;
      this.studioTabs.set(resolvedId, existing.id);
      return { tabId: existing.id, reused: true, url: existing.url, accountId: resolvedId, accountName: acc?.name || 'Default' };
    }
    const customSession = this.accountManager ? await this.accountManager.getSession(resolvedId) : null;
    const tab = this.tabManager.createTab(YOUTUBE_STUDIO_URL, {
      activate: true,
      profile: 'account',
      customSession,
      accountId: resolvedId,
    });
    this.studioTabId = tab.id;
    this.studioTabs.set(resolvedId, tab.id);
    return { tabId: tab.id, reused: false, url: YOUTUBE_STUDIO_URL, accountId: resolvedId, accountName: acc?.name || 'Default' };
  }

  enqueue(input = {}, { startImmediately = false, prepend = false } = {}) {
    const rawVideo = String(input.videoPath || '').trim().replace(/^["']+|["']+$/g, '').trim();
    const videoPath = cleanPathInput(rawVideo);
    if (!rawVideo || !fs.existsSync(videoPath)) {
      throw new Error(`Không tìm thấy file video: ${input.videoPath || '(trống)'}`);
    }

    let thumbnailPath = '';
    const rawThumb = String(input.thumbnailPath || '').trim().replace(/^["']+|["']+$/g, '').trim();
    if (rawThumb) {
      const resolvedThumb = cleanPathInput(rawThumb);
      if (!fs.existsSync(resolvedThumb)) {
        throw new Error(`Không tìm thấy ảnh thumbnail: ${input.thumbnailPath}`);
      }
      thumbnailPath = resolvedThumb;
    }

    const acc = this.accountManager ? this.accountManager.get(input.accountId) : null;
    const visibility = normalizeVisibility(input.visibility);
    let fileSize = 0;
    try { fileSize = fs.statSync(videoPath).size; } catch { }
    const job = {
      id: `yt-${crypto.randomBytes(4).toString('hex')}`,
      accountId: acc ? acc.id : (input.accountId || 'default'),
      accountName: acc ? acc.name : 'Kênh Mặc Định (REV)',
      videoPath,
      fileName: path.basename(videoPath),
      fileSize,
      thumbnailPath,
      title: (String(input.title || '').trim() || cleanTitleFromFile(videoPath)).slice(0, 100),
      description: String(input.description || '').slice(0, 5000),
      tags: normalizeTags(input.tags),
      madeForKids: Boolean(input.madeForKids),
      aiContent: normalizeAiContent(input.aiContent), // 'no' | 'yes' | 'skip'
      endScreenMode: normalizeEndScreenMode(input.endScreenMode), // 'off' | 'auto_best' | 'import_latest'
      cardsEnabled: input.cardsEnabled !== undefined ? Boolean(input.cardsEnabled) : true,
      cardsCount: Math.max(1, Math.min(5, Number(input.cardsCount) || 3)),
      cardsType: normalizeCardsType(input.cardsType), // 'video' | 'playlist' | 'mix'
      visibility,
      scheduleDate: String(input.scheduleDate || '').trim(), // YYYY-MM-DD
      scheduleTime: String(input.scheduleTime || '').trim(), // HH:mm
      autoPublish: input.autoPublish !== false,
      status: 'pending', // pending | running | done | ready_for_review | error | cancelled
      step: 'Đang chờ trong hàng đợi',
      progress: '',
      videoUrl: '',
      videoId: '',
      youtubeState: null, // { visibility, processing, restrictions, checkedAt }
      error: '',
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };

    if (prepend) {
      this.jobs.unshift(job);
    } else {
      this.jobs.push(job);
    }

    this._log(`Đã thêm vào hàng đợi: "${job.title}" (${job.fileName})`, 'info', job.id);
    this._emit();

    if (startImmediately && !this.running) {
      this.startQueue().catch(() => { });
    }

    return job;
  }

  removeJob(jobId) {
    if (this.activeJobId === jobId && this.running) {
      throw new Error('Không thể xóa video đang đăng. Hãy bấm Dừng trước.');
    }
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((j) => j.id !== jobId);
    if (this.jobs.length !== before) {
      this._emit();
    }
    return this.getState();
  }

  retryJob(jobId, { autoStart = true } = {}) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) throw new Error(`Không tìm thấy job: ${jobId}`);
    if (job.status === 'running') return this.getState();
    job.status = 'pending';
    job.step = 'Chờ thử lại';
    job.error = '';
    job.progress = '';
    job.updatedAt = nowIso();
    this._emit();
    if (autoStart && !this.running) {
      this.startQueue().catch(() => { });
    }
    return this.getState();
  }

  clearFinished() {
    this.jobs = this.jobs.filter((j) => !['done', 'ready_for_review', 'cancelled'].includes(j.status));
    this._emit();
    return this.getState();
  }

  stopQueue() {
    if (!this.running) {
      this.stopRequested = false;
      return this.getState();
    }
    this.stopRequested = true;
    this._log('Đã nhận yêu cầu dừng hàng đợi YouTube.', 'warn', this.activeJobId);
    this._emit();
    return this.getState();
  }

  async startQueue() {
    if (this.running) return this.getState();
    const hasPending = this.jobs.some((j) => j.status === 'pending');
    if (!hasPending) {
      this._log('Không có video nào đang chờ trong hàng đợi.', 'warn');
      return this.getState();
    }

    this.running = true;
    this.stopRequested = false;
    this._log('Bắt đầu chạy hàng đợi đăng YouTube tự động...', 'info');
    this._emit();

    try {
      while (!this.stopRequested) {
        const nextJob = this.jobs.find((j) => j.status === 'pending');
        if (!nextJob) break;

        this.activeJobId = nextJob.id;
        await this._runSingleJob(nextJob);
        this.activeJobId = null;

        if (!this.stopRequested) {
          // Safe natural gap between uploads (4–9s) so back-to-back multi-account runs don't look robotic
          await humanSleep(4000, 9000);
        }
      }
    } finally {
      this.running = false;
      this.activeJobId = null;
      this.stopRequested = false;
      this._log('Hàng đợi YouTube đã hoàn tất / dừng.', 'info');
      this._emit();
    }

    return this.getState();
  }

  _updateJob(job, patch) {
    Object.assign(job, patch, { updatedAt: nowIso() });
    this._emit();
  }

  _checkCancelled() {
    if (this.stopRequested) {
      throw new Error('CANCELLED_BY_USER');
    }
  }

  _findStudioTab(accountId = 'default') {
    if (!this.tabManager) return null;
    const targetId = accountId || 'default';
    const mappedId = this.studioTabs.get(targetId);
    if (mappedId && this.tabManager.tabs.has(mappedId)) {
      return this.tabManager.tabs.get(mappedId);
    }
    for (const tab of this.tabManager.tabs.values()) {
      const tabAcc = tab.accountId || 'default';
      if ((tab.url || '').includes('studio.youtube.com') && tab.profile === 'account' && tabAcc === targetId) {
        this.studioTabs.set(targetId, tab.id);
        return tab;
      }
    }
    return null;
  }

  async _ensureStudioTab(accountId = 'default', { activate = false } = {}) {
    const targetId = accountId || 'default';
    let tab = this._findStudioTab(targetId);
    if (!tab) {
      const customSession = this.accountManager ? await this.accountManager.getSession(targetId) : null;
      const created = this.tabManager.createTab(YOUTUBE_STUDIO_URL, {
        activate: Boolean(activate),
        profile: 'account',
        customSession,
        accountId: targetId,
      });
      tab = this.tabManager.tabs.get(created.id);
      this.studioTabId = tab.id;
      this.studioTabs.set(targetId, tab.id);
      await this._waitForLoad(tab, 30000);
    } else {
      if (activate) this.tabManager.switchTab(tab.id);
      this.studioTabId = tab.id;
      const curUrl = tab.webContents.getURL() || '';
      if (!curUrl.includes('studio.youtube.com')) {
        await this.tabManager.navigate(YOUTUBE_STUDIO_URL, tab.id);
        await this._waitForLoad(tab, 30000);
      }
    }
    return tab;
  }

  async _waitForLoad(tab, timeoutMs = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      this._checkCancelled();
      if (tab.webContents.isDestroyed()) throw new Error('Tab YouTube Studio đã bị đóng.');
      if (!tab.webContents.isLoading()) {
        const ready = await tab.webContents
          .executeJavaScript('document.readyState', true)
          .catch(() => '');
        if (ready === 'complete' || ready === 'interactive') {
          await sleep(800);
          return;
        }
      }
      await sleep(300);
    }
  }

  async _eval(tab, code) {
    if (tab.webContents.isDestroyed()) throw new Error('Tab YouTube Studio đã bị đóng.');
    return await tab.webContents.executeJavaScript(code, true);
  }

  /**
   * Deep shadow-DOM-piercing helper injected into evaluate expressions.
   */
  _deepQueryHelpers() {
    return `
      function deepQueryAll(selector, root = document) {
        const out = [];
        const seen = new Set();
        function walk(node) {
          if (!node) return;
          if (node.querySelectorAll) {
            try {
              for (const el of node.querySelectorAll(selector)) {
                if (!seen.has(el)) { seen.add(el); out.push(el); }
              }
            } catch {}
          }
          const children = node.children || node.childNodes || [];
          for (const child of children) {
            if (child && child.shadowRoot) walk(child.shadowRoot);
            if (child && child.nodeType === 1) walk(child);
          }
        }
        walk(root);
        return out;
      }
      function deepQuery(selector, root = document) {
        const all = deepQueryAll(selector, root);
        return all[0] || null;
      }
      function isVisible(el) {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return false;
        const st = getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
      }
    `;
  }

  async _waitForCondition(tab, fnBody, { timeoutMs = 20000, intervalMs = 400, label = 'condition' } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      this._checkCancelled();
      const res = await this._eval(
        tab,
        `(() => { ${this._deepQueryHelpers()} ${fnBody} })()`
      ).catch(() => null);
      if (res) return res;
      await sleep(intervalMs);
    }
    throw new Error(`Hết thời gian chờ: ${label}`);
  }

  /**
   * Set files on an <input type="file"> even if buried inside Shadow DOM,
   * using CDP Runtime.evaluate -> DOM.requestNode -> DOM.setFileInputFiles.
   */
  async _setFileInputDeep(tab, selector, filePath) {
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) throw new Error(`File không tồn tại: ${absPath}`);

    const dbg = tab.webContents.debugger;
    if (!dbg.isAttached()) {
      dbg.attach('1.3');
      tab.debuggerAttached = true;
    }

    const expr = `(() => {
      ${this._deepQueryHelpers()}
      const list = deepQueryAll(${JSON.stringify(selector)});
      if (!list.length) return null;
      return list[list.length - 1];
    })()`;

    await dbg.sendCommand('DOM.getDocument', { depth: 1 }).catch(() => { });
    const evalRes = await dbg.sendCommand('Runtime.evaluate', {
      expression: expr,
      returnByValue: false,
      awaitPromise: false,
    });

    const objectId = evalRes?.result?.objectId;
    if (!objectId) {
      throw new Error(`Không tìm thấy ô chọn file (${selector}) trên YouTube Studio.`);
    }

    const { nodeId } = await dbg.sendCommand('DOM.requestNode', { objectId });
    if (!nodeId) {
      throw new Error(`Không lấy được nodeId cho ô chọn file (${selector}).`);
    }

    await dbg.sendCommand('DOM.setFileInputFiles', {
      nodeId,
      files: [absPath],
    });
    await dbg.sendCommand('Runtime.releaseObject', { objectId }).catch(() => { });
  }

  async _fillContentEditable(tab, selectorList, text) {
    const ok = await this._eval(
      tab,
      `(() => {
        ${this._deepQueryHelpers()}
        const sels = ${JSON.stringify(selectorList)};
        let el = null;
        for (const s of sels) {
          const found = deepQueryAll(s).find(isVisible) || deepQuery(s);
          if (found) { el = found; break; }
        }
        if (!el) return { ok: false };
        el.scrollIntoView({ block: 'center' });
        el.focus();
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('delete', false, null);
        document.execCommand('insertText', false, ${JSON.stringify(String(text))});
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: ${JSON.stringify(String(text))} }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        el.blur();
        return { ok: true, value: (el.innerText || el.textContent || '').trim() };
      })()`
    );
    return ok;
  }

  async _clickFirstVisible(tab, selectorList) {
    return await this._eval(
      tab,
      `(() => {
        ${this._deepQueryHelpers()}
        const sels = ${JSON.stringify(selectorList)};
        for (const s of sels) {
          const candidates = deepQueryAll(s);
          const target = candidates.find(isVisible) || candidates[0];
          if (target) {
            target.scrollIntoView({ block: 'center' });
            target.click();
            return { clicked: true, selector: s };
          }
        }
        return { clicked: false };
      })()`
    );
  }

  async _extractVideoUrl(tab) {
    return await this._eval(
      tab,
      `(() => {
        ${this._deepQueryHelpers()}
        const dialog = deepQuery('ytcp-video-share-dialog, ytcp-uploads-still-processing-dialog, ytcp-uploads-dialog');
        const root = dialog || document;
        const links = deepQueryAll('a[href*="youtu.be/"], a[href*="youtube.com/watch"], a[href*="youtube.com/shorts/"]', root);
        for (const a of links) {
          if (a.href && !a.href.includes('studio.youtube.com')) return a.href;
        }
        return '';
      })()`
    ).catch(() => '');
  }

  async _runSingleJob(job) {
    this._updateJob(job, {
      status: 'running',
      step: 'Đang mở YouTube Studio...',
      error: '',
      progress: '',
    });
    this._log(`Bắt đầu đăng: "${job.title}"`, 'info', job.id);

    try {
      // 0. Safety Gate A: Proxy Fail-Closed — if this account has a proxy, verify it is LIVE before opening YouTube
      const targetAccountId = job.accountId || 'default';
      if (this.accountManager) {
        const acc = this.accountManager.get(targetAccountId);
        if (acc && acc.proxy) {
          this._updateJob(job, { step: 'Đang kiểm tra kết nối Proxy an toàn trước khi đăng...' });
          const pRes = await this.accountManager.checkProxy(targetAccountId);
          if (!pRes?.proxyStatus?.ok) {
            throw new Error(`Proxy của kênh "${acc.name}" đang DIE (${pRes?.proxyStatus?.error || 'mất kết nối'}). Đã chặn đăng để tránh lộ IP thật của máy.`);
          }
          this._log(`Proxy OK (${pRes.proxyStatus.ip} · ${pRes.proxyStatus.latencyMs}ms) — tiếp tục đăng an toàn.`, 'info', job.id);
        }
      }

      // 0. Safety Gate B: Warn if this exact video file was already uploaded earlier
      try {
        const stat = fs.statSync(job.videoPath);
        const dup = this.jobs.find(
          (j) => j.id !== job.id && j.status === 'done' && j.fileName === job.fileName && (!j.fileSize || j.fileSize === stat.size)
        );
        if (dup) {
          this._log(`Cảnh báo an toàn: file "${job.fileName}" đã từng đăng trước đó (lên kênh "${dup.accountName}"). Nên tránh đăng trùng để không bị đánh dấu spam.`, 'warn', job.id);
        }
      } catch { }

      // 1. Open/reuse YouTube Studio in the BACKGROUND (never steal focus from Dashboard!)
      const tab = await this._ensureStudioTab(targetAccountId, { activate: false });
      await humanSleep(900, 1800);

      // Check login state
      const currentUrl = tab.webContents.getURL() || '';
      if (currentUrl.includes('accounts.google.com') || currentUrl.includes('ServiceLogin')) {
        throw new Error(
          'Bạn chưa đăng nhập YouTube. Hãy đăng nhập tài khoản Google trên tab YouTube Studio rồi bấm "Thử lại".'
        );
      }

      // 2. Open upload dialog if not already open
      this._updateJob(job, { step: 'Đang mở hộp thoại tải video...' });
      const hasPickerAlready = await this._eval(
        tab,
        `(() => { ${this._deepQueryHelpers()} return Boolean(deepQuery('ytcp-uploads-file-picker input[type="file"], input[type="file"][name="Filedata"]')); })()`
      ).catch(() => false);

      if (!hasPickerAlready) {
        // First try direct upload icon button on Studio dashboard
        const directClick = await this._clickFirstVisible(tab, [
          '#upload-icon',
          'ytcp-icon-button#upload-icon',
        ]);

        if (!directClick.clicked) {
          // Click Create / Tạo button in top-right header
          const createClick = await this._clickFirstVisible(tab, [
            '#create-icon',
            'ytcp-button#create-icon',
            'button[aria-label*="Create" i]',
            'button[aria-label*="Tạo" i]',
          ]);
          if (!createClick.clicked) {
            // Try navigating directly to Studio upload URL
            await this.tabManager.navigate('https://studio.youtube.com/channel/UC/videos/upload?d=ud', tab.id);
            await this._waitForLoad(tab, 20000);
          } else {
            await sleep(700);
            // Click "Upload videos" / "Tải video lên" menu item
            await this._clickFirstVisible(tab, [
              'tp-yt-paper-item#text-item-0',
              '#text-item-0',
              'ytcp-text-menu tp-yt-paper-item',
            ]);
          }
        }
      }

      // Wait for file input
      await this._waitForCondition(
        tab,
        `return Boolean(deepQuery('ytcp-uploads-file-picker input[type="file"], input[type="file"][name="Filedata"]'));`,
        { timeoutMs: 20000, label: 'ô chọn file video trên YouTube Studio' }
      );

      // 3. Attach video file via CDP
      this._updateJob(job, { step: `Đang nạp file video (${job.fileName})...` });
      this._log(`Nạp file video: ${job.videoPath}`, 'info', job.id);
      await this._setFileInputDeep(
        tab,
        'ytcp-uploads-file-picker input[type="file"], input[type="file"][name="Filedata"]',
        job.videoPath
      );

      // 4. Wait for metadata editor dialog to appear
      this._updateJob(job, { step: 'Đang chờ giao diện nhập thông tin video...' });
      await this._waitForCondition(
        tab,
        `const box = deepQuery('#title-textarea #textbox') || deepQuery('ytcp-social-suggestions-textbox #textbox');
         return Boolean(box && isVisible(box));`,
        { timeoutMs: 45000, label: 'form chi tiết video (Tiêu đề / Mô tả)' }
      );
      await sleep(1000);

      // Try grabbing early video URL
      const earlyUrl = await this._extractVideoUrl(tab);
      if (earlyUrl) {
        this._updateJob(job, { videoUrl: earlyUrl });
      }

      // 5. Fill Title
      this._updateJob(job, { step: 'Đang điền tiêu đề...' });
      const titleRes = await this._fillContentEditable(
        tab,
        [
          '#title-textarea #textbox',
          'ytcp-social-suggestions-textbox[id="title-textarea"] #textbox',
          'div#textbox[aria-label*="title" i]',
          'div#textbox[aria-label*="tiêu đề" i]',
        ],
        job.title
      );
      if (!titleRes?.ok) {
        this._log('Cảnh báo: không điền được ô tiêu đề tự động.', 'warn', job.id);
      } else {
        this._log(`Đã điền tiêu đề: "${job.title}"`, 'info', job.id);
      }
      await humanSleep(600, 1300);

      // 6. Fill Description
      if (job.description) {
        this._updateJob(job, { step: 'Đang điền mô tả...' });
        const descRes = await this._fillContentEditable(
          tab,
          [
            '#description-textarea #textbox',
            'ytcp-social-suggestions-textbox[id="description-textarea"] #textbox',
            'div#textbox[aria-label*="Tell viewers" i]',
            'div#textbox[aria-label*="Giới thiệu" i]',
          ],
          job.description
        );
        if (descRes?.ok) {
          this._log(`Đã điền mô tả (${job.description.length} ký tự).`, 'info', job.id);
        }
        await humanSleep(600, 1200);
      }

      // 7. Upload Thumbnail (optional) - auto-convert .webp -> .jpg via Chromium Canvas because YouTube Studio only accepts JPG/PNG/GIF
      if (job.thumbnailPath) {
        this._updateJob(job, { step: 'Đang tải ảnh thumbnail...' });
        try {
          let thumbToUpload = job.thumbnailPath;
          const ext = path.extname(thumbToUpload).toLowerCase();
          if (ext === '.webp' || !['.jpg', '.jpeg', '.png', '.gif'].includes(ext)) {
            const b64 = fs.readFileSync(thumbToUpload).toString('base64');
            const mime = ext === '.webp' ? 'image/webp' : 'image/png';
            const jpegDataUrl = await this._eval(
              tab,
              `new Promise((resolve, reject) => {
                const img = new Image();
                img.onload = () => {
                  const c = document.createElement('canvas');
                  c.width = img.naturalWidth || 1280;
                  c.height = img.naturalHeight || 720;
                  const ctx = c.getContext('2d');
                  ctx.drawImage(img, 0, 0, c.width, c.height);
                  resolve(c.toDataURL('image/jpeg', 0.94));
                };
                img.onerror = () => reject(new Error('Image decode failed'));
                img.src = ${JSON.stringify(`data:${mime};base64,${b64}`)};
              })`
            );
            if (jpegDataUrl && jpegDataUrl.startsWith('data:image/jpeg;base64,')) {
              const convertedPath = path.join(this.userDataDir, `yt-thumb-${job.id}.jpg`);
              fs.mkdirSync(path.dirname(convertedPath), { recursive: true });
              fs.writeFileSync(convertedPath, Buffer.from(jpegDataUrl.split(',')[1], 'base64'));
              thumbToUpload = convertedPath;
              this._log(`Đã chuyển đổi thumbnail ${path.basename(job.thumbnailPath)} -> JPG để YouTube chấp nhận.`, 'info', job.id);
            }
          }
          // Try all possible file inputs inside thumbnail editor / uploader
          const thumbSel = 'ytcp-video-thumbnail-editor input#file-loader[type="file"], ytcp-thumbnail-uploader input[type="file"], input#file-loader[type="file"]';
          await this._setFileInputDeep(tab, thumbSel, thumbToUpload);
          await sleep(1800);
          // Also check if YouTube accepted it or popped a verify/error message
          const thumbCheck = await this._eval(
            tab,
            `(() => {
              ${this._deepQueryHelpers()}
              const ed = deepQuery('ytcp-video-thumbnail-editor, ytcp-thumbnail-uploader');
              if (!ed) return { ok: false, reason: 'no_editor' };
              const txt = (ed.innerText || '').toLowerCase();
              const inp = deepQuery('input#file-loader[type="file"], input[type="file"]', ed);
              const fileCount = inp && inp.files ? inp.files.length : 0;
              const imgs = deepQueryAll('img', ed).map(i => i.src || '').filter(s => s && !s.startsWith('data:image/svg'));
              const err = deepQuery('ytcp-error-message, .error-message, [aria-invalid="true"]', ed);
              return {
                ok: fileCount > 0 || imgs.some(s => s.startsWith('blob:') || s.includes('googleusercontent') || s.includes('ytimg')),
                fileCount,
                imgCount: imgs.length,
                hasErr: Boolean(err && isVisible(err)),
                errText: err ? (err.innerText || '').trim().slice(0, 100) : '',
                needsVerify: txt.includes('verify') || txt.includes('xác minh'),
              };
            })()`
          ).catch(() => ({ ok: false, reason: 'eval_error' }));

          if (thumbCheck.hasErr) {
            this._log(`Thumbnail bị YouTube từ chối: ${thumbCheck.errText || 'lỗi định dạng/kích thước'}`, 'warn', job.id);
          } else if (thumbCheck.ok) {
            this._log(`Đã gắn thumbnail thành công: ${path.basename(thumbToUpload)} (files=${thumbCheck.fileCount}, imgs=${thumbCheck.imgCount})`, 'info', job.id);
          } else {
            this._log(`Đã nạp thumbnail ${path.basename(thumbToUpload)} nhưng chưa thấy ảnh preview (có thể kênh cần xác minh SĐT hoặc đang xử lý).`, 'warn', job.id);
          }
          await sleep(800);
        } catch (thumbErr) {
          this._log(
            `Không gắn được thumbnail (có thể kênh chưa xác minh số điện thoại): ${thumbErr.message}`,
            'warn',
            job.id
          );
        }
      }

      // 8. Audience (Made for kids)
      this._updateJob(job, { step: 'Đang chọn đối tượng khán giả...' });
      const kidsSelector = job.madeForKids
        ? 'tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_MFK"]'
        : 'tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]';
      await this._clickFirstVisible(tab, [kidsSelector]);
      await humanSleep(550, 1100);

      // 8.5 Expand "Show more" once if we need AI Use disclosure or Tags
      const needShowMore = job.aiContent !== 'skip' || (job.tags && job.tags.length > 0);
      if (needShowMore) {
        const alreadyExpanded = await this._eval(
          tab,
          `(() => {
            ${this._deepQueryHelpers()}
            const tags = deepQuery('ytcp-form-input-container#tags-container input#text-input');
            const ai = deepQuery('ytcp-altered-content-select');
            return Boolean((tags && isVisible(tags)) || (ai && isVisible(ai)));
          })()`
        ).catch(() => false);
        if (!alreadyExpanded) {
          await this._clickFirstVisible(tab, [
            'ytcp-video-metadata-editor #toggle-button',
            '#toggle-button',
          ]);
          await sleep(700);
        }
      }

      // 8.6 AI Use / Altered content disclosure
      if (job.aiContent && job.aiContent !== 'skip') {
        this._updateJob(job, { step: `Đang chọn AI Use (${job.aiContent === 'yes' ? 'Yes' : 'No'})...` });
        await this._applyAiContentDisclosure(tab, job);
        await sleep(400);
      }

      // 9. Tags (optional)
      if (job.tags && job.tags.length > 0) {
        this._updateJob(job, { step: `Đang thêm ${job.tags.length} thẻ (tags)...` });
        const tagsString = job.tags.join(', ');
        const tagOk = await this._eval(
          tab,
          `(() => {
            ${this._deepQueryHelpers()}
            const input = deepQuery('ytcp-form-input-container#tags-container input#text-input')
              || deepQuery('input[aria-label*="Tags" i]')
              || deepQuery('input[aria-label*="Thẻ" i]');
            if (!input) return false;
            input.scrollIntoView({ block: 'center' });
            input.focus();
            input.value = ${JSON.stringify(tagsString + ',')};
            input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
            return true;
          })()`
        ).catch(() => false);
        if (tagOk) {
          this._log(`Đã thêm tags: ${tagsString}`, 'info', job.id);
        } else {
          this._log('Không tìm thấy ô nhập Tags, bỏ qua bước tags.', 'warn', job.id);
        }
        await sleep(500);
      }

      // 10. Advance to Video Elements step first
      this._updateJob(job, { step: 'Đang chuyển sang bước Video elements...' });
      await this._clickFirstVisible(tab, ['#next-button', 'ytcp-button#next-button']);
      await sleep(1000);

      // 10.1 Video Elements: End screen & Cards
      if (job.endScreenMode !== 'off' || job.cardsEnabled) {
        await this._applyVideoElements(tab, job);
      }

      // 10.2 Advance from Video Elements -> Checks -> Visibility
      this._updateJob(job, { step: 'Đang chuyển tới bước Chế độ hiển thị...' });
      for (let i = 0; i < 4; i++) {
        this._checkCancelled();
        const onVisibility = await this._eval(
          tab,
          `(() => {
            ${this._deepQueryHelpers()}
            const pub = deepQuery('tp-yt-paper-radio-button[name="PUBLIC"]');
            const priv = deepQuery('tp-yt-paper-radio-button[name="PRIVATE"]');
            return Boolean((pub && isVisible(pub)) || (priv && isVisible(priv)));
          })()`
        ).catch(() => false);
        if (onVisibility) break;

        await this._clickFirstVisible(tab, ['#next-button', 'ytcp-button#next-button']);
        await sleep(900);
      }

      // 11. Set Visibility / Schedule
      this._updateJob(job, { step: `Đang thiết lập chế độ: ${job.visibility}...` });
      if (job.visibility === 'schedule' && job.scheduleDate) {
        await this._applySchedule(tab, job);
      } else {
        const visMap = {
          public: 'PUBLIC',
          unlisted: 'UNLISTED',
          private: 'PRIVATE',
          schedule: 'PRIVATE',
        };
        const radioName = visMap[job.visibility] || 'PRIVATE';
        await this._clickFirstVisible(tab, [
          `tp-yt-paper-radio-button[name="${radioName}"]`,
        ]);
      }
      await sleep(600);

      // Refresh video URL before publishing
      const latestUrl = await this._extractVideoUrl(tab);
      if (latestUrl) {
        this._updateJob(job, { videoUrl: latestUrl });
      }

      // 12. Wait for video upload transfer to finish
      await this._waitForUploadTransfer(tab, job);

      // 13. Publish / Save
      if (!job.autoPublish) {
        this._updateJob(job, {
          status: 'ready_for_review',
          step: 'Đã điền xong — chờ bạn kiểm tra và bấm Xuất bản',
        });
        this._log(`Đã điền xong toàn bộ cho "${job.title}". Đang dừng trước nút Xuất bản theo cấu hình.`, 'info', job.id);
        return;
      }

      this._updateJob(job, { step: 'Đang bấm Lưu / Xuất bản...' });
      const doneClick = await this._clickFirstVisible(tab, [
        '#done-button button',
        '#done-button',
        'ytcp-button#done-button',
      ]);
      if (!doneClick.clicked) {
        throw new Error('Không tìm thấy nút Lưu / Xuất bản (#done-button).');
      }

      // Wait for either:
      //  (a) "We're still checking your content" popup -> MUST click "Got it" / "Publish anyway" / "Schedule anyway"
      //  (b) Final confirmation dialog ("Video scheduled" / "Video published" / ytcp-video-share-dialog / ytcp-uploads-still-processing-dialog)
      let gotItClicked = false;
      let confirmed = false;
      const confirmStart = Date.now();
      while (Date.now() - confirmStart < 25000) {
        this._checkCancelled();
        const check = await this._eval(
          tab,
          `(() => {
            ${this._deepQueryHelpers()}
            // 0. Check for Google "Verify it's you" security prompt -> focus window & pause, NEVER mark done!
            const isVerifyPrompt =
              bodyTxt.includes("verify it's you") ||
              bodyTxt.includes('verify it’s you') ||
              bodyTxt.includes("confirm it's really you") ||
              bodyTxt.includes('xác minh danh tính của bạn') ||
              bodyTxt.includes('xác nhận đó thực sự là bạn');
            if (isVerifyPrompt) {
              return { action: 'needs_verify' };
            }
            // 1. Check for "We're still checking your content" / confirmation modal
            const popups = deepQueryAll('ytcp-dialog, tp-yt-paper-dialog, ytcp-confirmation-dialog')
              .filter((d) => isVisible(d) && d.getBoundingClientRect().width > 180);
            for (const p of popups) {
              const ptxt = (p.innerText || '').toLowerCase();
              const isCheckWarn =
                ptxt.includes('still checking') ||
                ptxt.includes('checking your content') ||
                ptxt.includes('vẫn đang kiểm tra') ||
                ptxt.includes('taking another look') ||
                ptxt.includes('got it');
              if (isCheckWarn) {
                const btns = deepQueryAll('ytcp-button, button', p).filter(isVisible);
                const gotIt = btns.find((b) => {
                  const bt = (b.innerText || b.getAttribute('aria-label') || '').trim().toLowerCase();
                  return /^(got it|publish anyway|schedule anyway|save anyway|continue|đã hiểu|vẫn xuất bản|vẫn lên lịch|tiếp tục)$/i.test(bt);
                });
                if (gotIt) {
                  gotIt.scrollIntoView({ block: 'center' });
                  gotIt.click();
                  const inner = gotIt.querySelector && gotIt.querySelector('button');
                  if (inner) inner.click();
                  return { action: 'clicked_got_it', label: (gotIt.innerText || '').trim() };
                }
              }
            }
            // 2. Also check standalone "Got it" button anywhere on top layer
            const standaloneGotIt = deepQueryAll('button, ytcp-button')
              .filter(isVisible)
              .find((b) => /^(got it|đã hiểu|publish anyway|schedule anyway)$/i.test((b.innerText || '').trim()));
            if (standaloneGotIt) {
              standaloneGotIt.click();
              return { action: 'clicked_got_it_standalone', label: (standaloneGotIt.innerText || '').trim() };
            }
            // 3. Check if final published / scheduled dialog appeared
            const shareDlg = deepQuery('ytcp-video-share-dialog, ytcp-uploads-still-processing-dialog');
            if (shareDlg && isVisible(shareDlg)) {
              return { action: 'confirmed', via: shareDlg.tagName };
            }
            // 4. Check if upload dialog closed cleanly (meaning saved/scheduled finished)
            const uploadDlg = deepQuery('ytcp-uploads-dialog');
            if (!uploadDlg || !isVisible(uploadDlg)) {
              return { action: 'confirmed', via: 'dialog_closed' };
            }
            // 5. Check body text for "Video scheduled" / "Video published"
            const bodyTxt = (document.body.innerText || '').toLowerCase();
            if (
              bodyTxt.includes('video scheduled') ||
              bodyTxt.includes('video published') ||
              bodyTxt.includes('đã lên lịch video') ||
              bodyTxt.includes('đã xuất bản video')
            ) {
              return { action: 'confirmed', via: 'text_confirmed' };
            }
            // 6. Check if YouTube is still showing "Saving..."
            const saving = bodyTxt.includes('saving...');
            return { action: 'waiting', saving };
          })()`
        ).catch(() => ({ action: 'waiting' }));

        if (check.action === 'needs_verify') {
          this.tabManager.focusWindow();
          this.tabManager.switchTab(tab.id);
          this._updateJob(job, {
            status: 'needs_verify',
            step: 'YouTube yêu cầu xác minh danh tính ("Verify it\'s you")',
            error: 'Hãy hoàn tất xác minh Google trên tab kênh đang mở rồi bấm "Thử lại".',
          });
          this._log(`TẠM DỪNG "${job.title}": Google yêu cầu xác minh danh tính ("Verify it's you"). Đã bật tab kênh lên trước màn hình.`, 'warn', job.id);
          return;
        }
        if (check.action === 'clicked_got_it' || check.action === 'clicked_got_it_standalone') {
          gotItClicked = true;
          this._log(`Đã tự bấm nút "${check.label || 'Got it'}" trên cảnh báo "We're still checking your content".`, 'info', job.id);
          await sleep(1800);
          continue;
        }
        if (check.action === 'confirmed') {
          confirmed = true;
          this._log(`YouTube xác nhận đã lưu/xuất bản (${check.via}).`, 'info', job.id);
          break;
        }
        await sleep(900);
      }

      if (!confirmed) {
        this._log(`Hết thời gian chờ xác nhận popup sau khi bấm ${gotItClicked ? 'Got it' : 'Schedule/Publish'} — đang tự kiểm tra ngầm trạng thái thật trên YouTube...`, 'warn', job.id);
        this._updateJob(job, {
          status: 'ready_for_review',
          step: 'Đang kiểm tra trạng thái thật trên YouTube...',
        });
        await this.checkVideoState(job.id).catch(() => {});
        return;
      }

      // Give YouTube a moment to persist before closing dialog / navigating away
      await sleep(1800);
      const finalUrl = (await this._extractVideoUrl(tab)) || job.videoUrl;
      const finalVideoId = extractVideoIdFromUrl(finalUrl) || job.videoId || '';

      // Close confirmation dialog so next video in queue starts cleanly
      await this._clickFirstVisible(tab, [
        'ytcp-video-share-dialog #close-button button',
        'ytcp-video-share-dialog #close-button',
        'ytcp-uploads-still-processing-dialog #close-button button',
        'ytcp-uploads-still-processing-dialog #close-button',
        '#close-button',
      ]);
      await sleep(1500);

      this._updateJob(job, {
        status: 'done',
        step: 'Đăng xong — đang kiểm tra trạng thái trên YouTube...',
        progress: '100%',
        videoUrl: finalUrl,
        videoId: finalVideoId,
      });
      this._log(
        `Đăng thành công "${job.title}"${finalUrl ? ` -> ${finalUrl}` : ''}`,
        'success',
        job.id
      );

      // Post-upload verification: inspect actual video state on YouTube Studio (by videoId OR /videos/upload title fallback)
      await this.checkVideoState(job.id).catch((e) => {
        this._log(`Không kiểm tra được trạng thái sau đăng: ${e.message}`, 'warn', job.id);
      });
      if (job.youtubeState && /draft|bản nháp/i.test(job.youtubeState.visibility || '')) {
        this._updateJob(job, {
          status: 'ready_for_review',
          step: 'Cảnh báo: video đang ở trạng thái Draft trên YouTube — hãy mở kiểm tra',
        });
      } else if (job.status === 'done') {
        this._updateJob(job, { step: 'Đăng video thành công!' });
      }
    } catch (err) {
      const msg = err?.message || String(err);
      if (msg === 'NEEDS_VERIFY') {
        this._updateJob(job, {
          status: 'needs_verify',
          step: 'YouTube yêu cầu xác minh danh tính ("Verify it\'s you")',
          error: 'Hãy hoàn tất xác minh Google trên tab kênh đang mở rồi bấm "Thử lại".',
        });
        this._log(`TẠM DỪNG "${job.title}": Google yêu cầu xác minh danh tính ("Verify it's you"). Đã bật cửa sổ & tab kênh lên trước màn hình.`, 'warn', job.id);
      } else if (msg === 'CANCELLED_BY_USER') {
        this._updateJob(job, {
          status: 'cancelled',
          step: 'Đã dừng bởi người dùng',
          error: '',
        });
        this._log(`Đã dừng đăng "${job.title}".`, 'warn', job.id);
      } else {
        this._updateJob(job, {
          status: 'error',
          step: 'Lỗi khi đăng video',
          error: msg,
        });
        this._log(`Lỗi khi đăng "${job.title}": ${msg}`, 'error', job.id);
      }
    }
  }

  async _applyAiContentDisclosure(tab, job) {
    const wantYes = job.aiContent === 'yes';
    const res = await this._eval(
      tab,
      `(() => {
        ${this._deepQueryHelpers()}
        const wantYes = ${JSON.stringify(wantYes)};
        const directNames = wantYes
          ? ['VIDEO_HAS_ALTERED_CONTENT_YES', 'ALTERED_CONTENT_YES', 'HAS_ALTERED_CONTENT_YES']
          : ['VIDEO_HAS_ALTERED_CONTENT_NO', 'ALTERED_CONTENT_NO', 'HAS_ALTERED_CONTENT_NO'];
        for (const n of directNames) {
          const el = deepQuery('tp-yt-paper-radio-button[name="' + n + '"]');
          if (el) {
            el.scrollIntoView({ block: 'center' });
            el.click();
            return { ok: true, method: 'name:' + n };
          }
        }
        // Fallback: locate container mentioning AI use / Altered content
        const containers = deepQueryAll('ytcp-altered-content-select, ytcp-form-radiogroup, tp-yt-paper-radio-group, section, div');
        for (const c of containers) {
          const txt = (c.innerText || '').toLowerCase();
          if (
            txt.length < 1200 &&
            (txt.includes('ai use') || txt.includes('altered content') || txt.includes('was ai used') || txt.includes('nội dung đã thay đổi') || txt.includes('nội dung tổng hợp'))
          ) {
            const radios = deepQueryAll('tp-yt-paper-radio-button', c);
            if (radios.length >= 2) {
              const target = radios.find((r) => {
                const rt = (r.innerText || r.getAttribute('aria-label') || '').trim().toLowerCase();
                return wantYes ? (rt === 'yes' || rt.startsWith('yes') || rt === 'có') : (rt === 'no' || rt.startsWith('no') || rt === 'không');
              }) || (wantYes ? radios[0] : radios[1]);
              if (target) {
                target.scrollIntoView({ block: 'center' });
                target.click();
                return { ok: true, method: 'fallback-radio' };
              }
            }
          }
        }
        return { ok: false };
      })()`
    ).catch(() => ({ ok: false }));

    if (res?.ok) {
      this._log(`Đã chọn AI Use = ${wantYes ? 'Yes' : 'No'} (${res.method}).`, 'info', job.id);
    } else {
      this._log('Không tìm thấy mục AI Use / Altered content trên form (có thể YouTube ẩn mục này).', 'warn', job.id);
    }
  }

  async _waitButtonEnabled(tab, selectors, { timeoutMs = 45000, rowKeywords = null, buttonKeywords = null } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      this._checkCancelled();
      const state = await this._eval(
        tab,
        `(() => {
          ${this._deepQueryHelpers()}
          const sels = ${JSON.stringify(selectors)};
          const isDisabled = (el) => {
            if (!el) return true;
            if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true' || el.disabled === true) return true;
            const innerBtn = el.querySelector && el.querySelector('button');
            if (innerBtn && (innerBtn.disabled || innerBtn.getAttribute('aria-disabled') === 'true')) return true;
            return false;
          };
          for (const s of sels) {
            const el = deepQueryAll(s).find(isVisible) || deepQuery(s);
            if (el) {
              return { found: true, disabled: isDisabled(el), selector: s };
            }
          }
          const rowKw = ${JSON.stringify(rowKeywords)};
          const btnKw = ${JSON.stringify(buttonKeywords)};
          if (rowKw && rowKw.length) {
            const rows = deepQueryAll('ytcp-video-elements-row, .row, [class*="row"], ytcp-ve');
            for (const row of rows) {
              const rtxt = (row.innerText || '').toLowerCase();
              if (rtxt.length < 400 && rowKw.some((k) => rtxt.includes(k))) {
                const btns = deepQueryAll('ytcp-button, button', row);
                for (const b of btns) {
                  const btxt = (b.innerText || b.getAttribute('aria-label') || '').trim().toLowerCase();
                  if (!btnKw || btnKw.some((k) => btxt === k || btxt.includes(k))) {
                    return { found: true, disabled: isDisabled(b), selector: 'row:' + rowKw[0] };
                  }
                }
              }
            }
          }
          return { found: false, disabled: true };
        })()`
      ).catch(() => ({ found: false, disabled: true }));
      if (state.found && !state.disabled) return state;
      await sleep(1500);
    }
    return { found: false, disabled: true };
  }

  async _clickRowButton(tab, rowKeywords, buttonKeywords) {
    return await this._eval(
      tab,
      `(() => {
        ${this._deepQueryHelpers()}
        const rowKw = ${JSON.stringify(rowKeywords)};
        const btnKw = ${JSON.stringify(buttonKeywords)};
        const rows = deepQueryAll('ytcp-video-elements-row, .row, [class*="row"], ytcp-ve, div');
        for (const row of rows) {
          const rtxt = (row.innerText || '').toLowerCase();
          if (rtxt.length > 0 && rtxt.length < 300 && rowKw.some((k) => rtxt.includes(k))) {
            const btns = deepQueryAll('ytcp-button, button', row);
            for (const b of btns) {
              const btxt = (b.innerText || b.getAttribute('aria-label') || '').trim().toLowerCase();
              if (btnKw.some((k) => btxt === k || btxt.includes(k))) {
                b.scrollIntoView({ block: 'center' });
                b.click();
                return { clicked: true, label: btxt };
              }
            }
          }
        }
        return { clicked: false };
      })()`
    ).catch(() => ({ clicked: false }));
  }

  async _applyVideoElements(tab, job) {
    // 1. End screen
    if (job.endScreenMode && job.endScreenMode !== 'off') {
      this._updateJob(job, { step: `Đang thêm End screen (${job.endScreenMode})...` });
      try {
        if (job.endScreenMode === 'import_latest') {
          const ready = await this._waitButtonEnabled(
            tab,
            ['#import-from-video-button', 'ytcp-button#import-from-video-button'],
            { timeoutMs: 45000, rowKeywords: ['end screen', 'màn hình kết thúc'], buttonKeywords: ['import', 'nhập'] }
          );
          if (ready.found && !ready.disabled) {
            const c = await this._clickFirstVisible(tab, ['#import-from-video-button', 'ytcp-button#import-from-video-button']);
            if (!c.clicked) await this._clickRowButton(tab, ['end screen', 'màn hình kết thúc'], ['import', 'nhập']);
            await sleep(1400);
            const picked = await this._eval(
              tab,
              `(() => {
                ${this._deepQueryHelpers()}
                const cards = deepQueryAll('ytcp-entity-card, .video-card, ytcp-video-row, #video-list ytcp-video-list-cell-video');
                const visible = cards.filter(isVisible);
                if (!visible.length) return false;
                const chosen = visible[Math.floor(Math.random() * Math.min(visible.length, 5))];
                chosen.click();
                return true;
              })()`
            ).catch(() => false);
            if (picked) {
              await sleep(1000);
              await this._clickFirstVisible(tab, ['#save-button', 'ytcp-button#save-button']);
              await sleep(1200);
              this._log('Đã Import End screen từ video trong kênh.', 'info', job.id);
            } else {
              await this._clickFirstVisible(tab, ['#close-button', '#discard-button']);
              this._log('Không tìm thấy video để Import End screen, chuyển sang bỏ qua.', 'warn', job.id);
            }
          } else {
            this._log('Nút Import End screen chưa mở khóa (video đang xử lý hoặc quá ngắn).', 'warn', job.id);
          }
        } else {
          // auto_best: open End screen editor and pick a random best template
          const ready = await this._waitButtonEnabled(
            tab,
            ['#endscreens-button', 'ytcp-button#endscreens-button', '#endscreen-editor-button'],
            { timeoutMs: 60000, rowKeywords: ['end screen', 'màn hình kết thúc'], buttonKeywords: ['add', 'thêm', 'edit', 'chỉnh sửa'] }
          );
          if (ready.found && !ready.disabled) {
            const c = await this._clickFirstVisible(tab, ['#endscreens-button button', '#endscreens-button', '#endscreen-editor-button']);
            if (!c.clicked) await this._clickRowButton(tab, ['end screen', 'màn hình kết thúc'], ['add', 'thêm', 'edit', 'chỉnh sửa']);
            await sleep(2200);

            const pickedTemplate = await this._eval(
              tab,
              `(() => {
                ${this._deepQueryHelpers()}
                const cards = deepQueryAll(
                  'div.card.ytve-endscreen-template-picker, ytve-endscreen-template-picker .card, ytve-endscreen-template-picker .template-card'
                ).filter((el) => isVisible(el) && !/import|nhập/i.test(el.getAttribute('aria-label') || ''));
                if (!cards.length) return { ok: false, count: 0 };
                // Pick randomly among the top best templates (1 video+sub, 2 videos, etc.)
                const pool = cards.slice(0, Math.min(cards.length, 4));
                const idx = Math.floor(Math.random() * pool.length);
                const label = pool[idx].getAttribute('aria-label') || ('mẫu #' + (idx + 1));
                pool[idx].scrollIntoView({ block: 'center' });
                pool[idx].click();
                return { ok: true, count: cards.length, pickedIndex: idx, label };
              })()`
            ).catch(() => ({ ok: false, count: 0 }));

            if (pickedTemplate.ok) {
              await sleep(1200);
              await this._clickFirstVisible(tab, ['#save-button button', '#save-button', 'ytcp-button#save-button']);
              await sleep(1500);
              this._log(`Đã thêm End screen ngẫu nhiên (${pickedTemplate.label}).`, 'info', job.id);
            } else {
              await this._clickFirstVisible(tab, ['#discard-button button', '#discard-button', '#close-button']);
              await sleep(800);
              this._log('Không thấy danh sách mẫu End screen, đã bỏ qua.', 'warn', job.id);
            }
          } else {
            this._log('Nút Add End screen chưa khả dụng (video quá ngắn dưới 25s hoặc chưa xử lý xong SD).', 'warn', job.id);
          }
        }
      } catch (err) {
        this._log(`Bỏ qua End screen do lỗi: ${err.message}`, 'warn', job.id);
        await this._clickFirstVisible(tab, ['#discard-button', '#close-button']).catch(() => { });
        await sleep(600);
      }
    }

    // 2. Cards (evenly spaced along timeline)
    if (job.cardsEnabled) {
      const count = Math.max(1, Math.min(5, Number(job.cardsCount) || 3));
      this._updateJob(job, { step: `Đang thêm ${count} Cards rải đều timeline...` });
      try {
        const ready = await this._waitButtonEnabled(
          tab,
          ['#cards-button', 'ytcp-button#cards-button', '#cards-editor-button'],
          { timeoutMs: 45000, rowKeywords: ['cards', 'thẻ'], buttonKeywords: ['add', 'thêm', 'edit', 'chỉnh sửa'] }
        );
        if (!ready.found || ready.disabled) {
          this._log('Nút Add Cards chưa khả dụng, bỏ qua bước Cards.', 'warn', job.id);
          return;
        }

        const c = await this._clickFirstVisible(tab, ['#cards-button button', '#cards-button', '#cards-editor-button']);
        if (!c.clicked) await this._clickRowButton(tab, ['cards', 'thẻ'], ['add', 'thêm', 'edit', 'chỉnh sửa']);
        await sleep(2200);

        // Read video duration from preview <video> or timeline labels
        const duration = await this._eval(
          tab,
          `(() => {
            ${this._deepQueryHelpers()}
            const v = deepQuery('video');
            if (v && Number.isFinite(v.duration) && v.duration > 5) return v.duration;
            // Fallback: parse rightmost ruler timestamp like 1:03:00
            const text = document.body.innerText || '';
            const matches = text.match(/\\b(\\d+):(\\d{2}):\\d{2}\\b/g) || [];
            let maxSec = 0;
            for (const m of matches) {
              const parts = m.split(':').map(Number);
              const sec = parts[0] * 60 + parts[1];
              if (sec > maxSec) maxSec = sec;
            }
            return maxSec > 5 ? maxSec : 60;
          })()`
        ).catch(() => 60);

        const usableStart = duration > 40 ? Math.max(8, Math.floor(duration * 0.12)) : Math.max(3, Math.floor(duration * 0.12));
        const usableEnd = duration > 32 ? Math.floor(duration - 21) : Math.floor(duration * 0.85);
        const safeStart = usableEnd > usableStart + 2 ? usableStart : 3;
        const safeEnd = usableEnd > usableStart + 2 ? usableEnd : Math.max(6, Math.floor(duration - 3));

        const timestamps = [];
        if (count === 1) {
          timestamps.push(Math.round((safeStart + safeEnd) / 2));
        } else {
          for (let i = 0; i < count; i++) {
            const t = Math.round(safeStart + ((safeEnd - safeStart) * i) / (count - 1));
            timestamps.push(t);
          }
        }

        this._log(`Thời lượng ~${Math.round(duration)}s -> rải ${count} Cards tại: ${timestamps.map(formatFramestamp).join(', ')}`, 'info', job.id);

        const usedTitles = [];
        const placedTimestamps = [];
        let added = 0;

        const setFramestampViaCdp = async (targetRect, tsStr) => {
          const dbg = tab.webContents.debugger;
          if (!dbg.isAttached()) {
            dbg.attach('1.3');
            tab.debuggerAttached = true;
          }
          const cx = Math.round(targetRect.left + targetRect.width / 2);
          const cy = Math.round(targetRect.top + targetRect.height / 2);
          await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 });
          await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 });
          await sleep(120);
          // Select all (Ctrl+A) and delete
          await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
          await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
          await sleep(60);
          await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
          await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
          await sleep(80);
          await dbg.sendCommand('Input.insertText', { text: tsStr });
          await sleep(120);
          await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
          await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
          await sleep(150);
          await this._eval(tab, 'document.activeElement && document.activeElement.blur && document.activeElement.blur()').catch(() => { });
          await sleep(250);
        };

        for (let i = 0; i < timestamps.length; i++) {
          this._checkCancelled();
          const tsStr = formatFramestamp(timestamps[i]);
          const cardKind =
            job.cardsType === 'mix'
              ? (i % 2 === 0 ? 'video' : 'playlist')
              : job.cardsType;

          // Click Video/Playlist card option (first card shows list directly; subsequent cards click "+ Card" first)
          const clickedOption = await this._eval(
            tab,
            `(() => {
              ${this._deepQueryHelpers()}
              const kind = ${JSON.stringify(cardKind)};
              const re = kind === 'playlist' ? /^(playlist|danh sách phát)$/i : /^video$/i;
              const ariaRe = kind === 'playlist' ? /linking to a playlist|danh sách phát/i : /linking to a video|liên kết đến video/i;
              const editor = deepQuery('ytve-info-cards-editor') || document;
              // 1. Try direct option row or "+" icon button in the left panel
              const candidates = deepQueryAll('[role="button"], button, ytcp-icon-button, tp-yt-paper-item, div.card-type-row, ytve-info-cards-editor-options-panel *', editor);
              const byAria = candidates.find((el) => isVisible(el) && ariaRe.test(el.getAttribute('aria-label') || ''));
              if (byAria) {
                byAria.scrollIntoView({ block: 'center' });
                byAria.click();
                return 'direct_aria';
              }
              const byText = candidates.find((el) => {
                if (!isVisible(el)) return false;
                const b = el.getBoundingClientRect();
                if (b.height < 24 || b.height > 90 || b.width < 60) return false;
                const t = (el.innerText || '').trim();
                return re.test(t);
              });
              if (byText) {
                const plusBtn = byText.querySelector('button, ytcp-icon-button, [role="button"]') || byText;
                plusBtn.scrollIntoView({ block: 'center' });
                plusBtn.click();
                return 'direct_text';
              }
              // 2. Otherwise click "+ Card" / "+" button on editor header or timeline track to open card type menu
              const addBtn = deepQuery('#add-card-button button', editor)
                || deepQuery('#add-card-button', editor)
                || deepQuery('ytcp-button#add-card-button', editor)
                || deepQuery('ytve-info-cards-timeline-row ytcp-icon-button', editor)
                || deepQueryAll('button, ytcp-button, ytcp-icon-button', editor).find((el) => {
                  if (!isVisible(el)) return false;
                  const s = ((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '')).trim();
                  return /\\b(card|thẻ)\\b/i.test(s) && !/discard|hủy/i.test(s);
                });
              if (addBtn) {
                addBtn.scrollIntoView({ block: 'center' });
                addBtn.click();
                return 'menu_opened';
              }
              return 'none';
            })()`
          ).catch(() => 'none');

          if (clickedOption === 'menu_opened') {
            await sleep(600);
            await this._eval(
              tab,
              `(() => {
                ${this._deepQueryHelpers()}
                const kind = ${JSON.stringify(cardKind)};
                const re = kind === 'playlist' ? /playlist|danh sách phát/i : /^video/i;
                const items = deepQueryAll('tp-yt-paper-item, [role="menuitem"], ytcp-text-menu tp-yt-paper-item');
                const target = items.find((el) => isVisible(el) && re.test((el.innerText || '').trim()));
                if (target) { target.click(); return true; }
                return false;
              })()`
            ).catch(() => false);
          }

          if (clickedOption === 'none') {
            this._log(`Không tìm thấy nút thêm Card #${i + 1}, dừng thêm Cards.`, 'warn', job.id);
            break;
          }

          await sleep(1100);

          // Pick a random unused video/playlist from the topmost visible picker dialog
          const picked = await this._eval(
            tab,
            `(() => {
              ${this._deepQueryHelpers()}
              const used = new Set(${JSON.stringify(usedTitles)});
              const allDlgs = deepQueryAll('ytcp-video-pick-dialog, ytcp-entity-picker-dialog, tp-yt-paper-dialog, ytcp-dialog')
                .filter((d) => isVisible(d) && d.getBoundingClientRect().width > 220);
              const itemSelector = 'ytcp-entity-card, .entity-card, ytcp-video-card, .video-card, ytcp-video-list-cell-video, ytcp-video-pick-dialog-video-row, #entity-list [role="button"], #video-list [role="button"], .card-container, [role="option"]';
              // Search from topmost dialog backwards for one that actually contains video/playlist cards
              let items = [];
              for (let idx = allDlgs.length - 1; idx >= 0; idx--) {
                const found = deepQueryAll(itemSelector, allDlgs[idx])
                  .filter((el) => {
                    if (!isVisible(el)) return false;
                    const r = el.getBoundingClientRect();
                    return r.height >= 40 && r.width >= 100 && !el.closest('ytve-info-cards-editor-options-panel');
                  });
                if (found.length) { items = found; break; }
              }
              if (!items.length) {
                items = deepQueryAll('ytcp-entity-card, ytcp-video-card, ytcp-video-pick-dialog-video-row, ytcp-video-list-cell-video')
                  .filter((el) => isVisible(el) && el.getBoundingClientRect().height >= 40);
              }
              if (!items.length) return { ok: false, dlgCount: allDlgs.length };
              const pool = items.slice(0, Math.min(items.length, 12));
              const unused = pool.filter((el) => !used.has((el.innerText || '').trim().slice(0, 60)));
              const list = unused.length ? unused : pool;
              const chosen = list[Math.floor(Math.random() * list.length)];
              const label = (chosen.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
              chosen.scrollIntoView({ block: 'center' });
              chosen.click();
              return { ok: true, label, total: items.length };
            })()`
          ).catch(() => ({ ok: false }));

          if (picked.ok) {
            usedTitles.push(picked.label || `card-${i}`);
            added++;
            await sleep(900);
          } else {
            this._log(`Không chọn được ${cardKind} cho Card #${i + 1} (kênh chưa có ${cardKind} nào?).`, 'warn', job.id);
            await this._clickFirstVisible(tab, ['ytcp-entity-picker-dialog #close-button', '#close-button']);
            await sleep(500);
            break;
          }
        }

        if (added > 0) {
          // Wait briefly for all newly added cards' timestamp inputs to render
          await sleep(800);
          // Collect all card start-time inputs ("Teaser start time: ...") inside ytcp-media-timestamp-input.
          // Set them in descending timestamp order so YouTube re-sorting never shifts the remaining indexes!
          const desiredDesc = timestamps.slice(0, added).sort((a, b) => b - a);
          const cardCount = await this._eval(
            tab,
            `(() => {
              ${this._deepQueryHelpers()}
              const list = deepQueryAll('ytcp-media-timestamp-input').filter((w) => {
                if (!isVisible(w)) return false;
                const inp = deepQuery('input', w);
                if (!inp) return false;
                const aria = (inp.getAttribute('aria-label') || '').toLowerCase();
                return aria.includes('teaser start time') || aria.includes('thời gian bắt đầu');
              });
              return list.length;
            })()`
          ).catch(() => 0);

          this._log(`Tìm thấy ${cardCount} ô thời gian thẻ (ytcp-media-timestamp-input), bắt đầu giãn đều...`, 'info', job.id);

          for (let k = 0; k < Math.min(added, desiredDesc.length, cardCount); k++) {
            const targetTs = formatFramestamp(desiredDesc[k]);
            const rect = await this._eval(
              tab,
              `(() => {
                ${this._deepQueryHelpers()}
                const all = deepQueryAll('ytcp-media-timestamp-input').filter((w) => {
                  if (!isVisible(w)) return false;
                  const inp = deepQuery('input', w);
                  if (!inp) return false;
                  const aria = (inp.getAttribute('aria-label') || '').toLowerCase();
                  return aria.includes('teaser start time') || aria.includes('thời gian bắt đầu');
                });
                const fallback = all.length ? all : deepQueryAll('ytcp-media-timestamp-input').filter((w) => {
                  if (!isVisible(w)) return false;
                  const inp = deepQuery('input', w);
                  if (!inp) return false;
                  const aria = (inp.getAttribute('aria-label') || '').toLowerCase();
                  return !aria.includes('current timestamp') && !aria.includes('dấu thời gian hiện tại');
                });
                // Always pick the first card still sitting at 0:00:00 (safe against YouTube re-sorting!)
                const zeroOne = fallback.find((w) => {
                  const disp = deepQuery('#display', w);
                  return (disp ? disp.innerText : w.innerText || '').trim() === '0:00:00';
                });
                const wrapper = zeroOne || fallback[0];
                if (!wrapper) return null;
                wrapper.scrollIntoView({ block: 'center' });
                const r = wrapper.getBoundingClientRect();
                return { left: r.left, top: r.top, width: r.width, height: r.height };
              })()`
            ).catch(() => null);

            if (!rect) continue;
            await setFramestampViaCdp(rect, targetTs);
            await sleep(400);
          }

          // Verify actual displayed timestamps after spreading
          const finalTsList = await this._eval(
            tab,
            `(() => {
              ${this._deepQueryHelpers()}
              const wrappers = deepQueryAll('ytcp-media-timestamp-input').filter((w) => {
                if (!isVisible(w)) return false;
                const inp = deepQuery('input', w);
                if (!inp) return false;
                const aria = (inp.getAttribute('aria-label') || '').toLowerCase();
                return aria.includes('teaser start time') || aria.includes('thời gian bắt đầu');
              });
              return wrappers.map((w) => {
                const disp = deepQuery('#display', w);
                return (disp ? disp.innerText : w.innerText || '').trim();
              });
            })()`
          ).catch(() => []);

          placedTimestamps.push(...finalTsList);
          await this._clickFirstVisible(tab, ['#save-button button', '#save-button', 'ytcp-button#save-button']);
          await sleep(1800);
          this._log(`Đã gắn thành công ${added}/${count} Cards tại: ${placedTimestamps.join(', ') || '0:00:00'}.`, 'info', job.id);
        } else {
          await this._clickFirstVisible(tab, ['#discard-button button', '#discard-button', '#close-button']);
          await sleep(800);
        }
      } catch (err) {
        this._log(`Bỏ qua Cards do lỗi: ${err.message}`, 'warn', job.id);
        await this._clickFirstVisible(tab, ['#discard-button', '#close-button']).catch(() => { });
        await sleep(600);
      }
    }
  }

  async checkVideoState(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) throw new Error(`Không tìm thấy job: ${jobId}`);
    const videoId = job.videoId || extractVideoIdFromUrl(job.videoUrl);
    const tab = await this._ensureStudioTab(job.accountId || 'default', { activate: false });

    // Case A: We have a videoId -> inspect /video/<videoId>/edit directly
    if (videoId) {
      const editUrl = `https://studio.youtube.com/video/${videoId}/edit`;
      await this._eval(tab, `(() => { window.onbeforeunload = null; location.href = ${JSON.stringify(editUrl)}; })()`).catch(() => { });
      const navStart = Date.now();
      while (Date.now() - navStart < 15000) {
        const cur = tab.webContents.getURL() || '';
        if (cur.includes(videoId) && !tab.webContents.isLoading()) break;
        await sleep(350);
      }
      await sleep(2200);

      const state = await this._eval(
        tab,
        `(() => {
          ${this._deepQueryHelpers()}
          const bodyText = (document.body.innerText || '');
          const lower = bodyText.toLowerCase();
          // Detect video deleted / unavailable on YouTube Studio FIRST
          const isDeleted =
            lower.includes("couldn't find this video") ||
            lower.includes('could not find this video') ||
            lower.includes('video has been deleted') ||
            lower.includes('video has been removed') ||
            lower.includes('video is unavailable') ||
            lower.includes('oops, something went wrong') ||
            lower.includes('không tìm thấy video') ||
            lower.includes('video đã bị xóa') ||
            lower.includes('video không khả dụng') ||
            lower.includes('đã xảy ra lỗi');
          const hasEditor = Boolean(deepQuery('#title-textarea, ytcp-video-metadata-editor, ytcp-video-metadata-visibility'));
          if (isDeleted || (!hasEditor && !location.href.includes('accounts.google.com'))) {
            return {
              videoId: ${JSON.stringify(videoId)},
              deleted: true,
              visibility: 'Deleted on YouTube',
              restrictions: 'Removed',
              processing: 'Deleted',
              hasThumbnail: false,
              source: 'video_edit',
              checkedAt: new Date().toISOString(),
            };
          }
          const visEl = deepQuery('#visibility-text, ytcp-video-metadata-visibility #visibility-text, ytcp-video-metadata-visibility .dropdown-trigger-text, #second-container-line-1');
          let visibility = visEl ? (visEl.innerText || '').trim().replace(/\\s+/g, ' ') : '';
          if (!visibility) {
            const m = bodyText.match(/(Draft|Scheduled[^\\n]*|Private|Unlisted|Public|Bản nháp|Đã lên lịch[^\\n]*|Riêng tư|Không công khai|Công khai)/i);
            visibility = m ? m[1].trim() : 'Unknown';
          }
          const schedMatch = bodyText.match(/([A-Z][a-z]{2}\\s+\\d{1,2},\\s+\\d{4}[,\\s]+\\d{1,2}:\\d{2}\\s*(?:AM|PM)?|\\d{1,2}\\s+thg\\s+\\d{1,2},\\s+\\d{4}[^\\n]{0,20})/i);
          if (schedMatch && /scheduled|lên lịch/i.test(visibility) && !visibility.includes(schedMatch[1])) {
            visibility = visibility + ' (' + schedMatch[1].trim() + ')';
          }
          const restrEl = deepQuery('ytcp-video-restrictions-tooltip-body, #restrictions-text');
          let restrictions = restrEl ? (restrEl.innerText || '').trim().replace(/\\s+/g, ' ') : '';
          if (!restrictions) {
            const m = bodyText.match(/Restrictions\\s*\\n\\s*([^\\n]+)|Hạn chế\\s*\\n\\s*([^\\n]+)/i);
            restrictions = m ? (m[1] || m[2] || '').trim() : 'None';
          }
          const hdIcon = deepQuery('ytcp-video-info .video-quality-icons, #quality-icons');
          let processing = 'Ready';
          if (/processing|đang xử lý/i.test(bodyText)) {
            const pm = bodyText.match(/(Processing[^\\n]{0,40}|Đang xử lý[^\\n]{0,40})/i);
            processing = pm ? pm[1].trim() : 'Processing';
          } else if (hdIcon && /hd|4k/i.test(hdIcon.innerText || hdIcon.getAttribute('aria-label') || '')) {
            processing = 'HD Ready';
          }
          const customThumb = Boolean(deepQuery('ytcp-video-thumbnail-editor img[src*="ytimg.com"], ytcp-video-thumbnail-editor img[src*="googleusercontent.com"]'));
          return {
            videoId: ${JSON.stringify(videoId)},
            visibility,
            restrictions: restrictions || 'None',
            processing,
            hasThumbnail: customThumb,
            source: 'video_edit',
            checkedAt: new Date().toISOString(),
          };
        })()`
      ).catch((err) => ({
        videoId,
        visibility: 'Error',
        restrictions: err?.message || 'Could not read state',
        processing: 'Unknown',
        hasThumbnail: false,
        source: 'video_edit',
        checkedAt: new Date().toISOString(),
      }));

      const visLower = String(state.visibility || '').toLowerCase();
      const confirmedLive =
        visLower.includes('private') ||
        visLower.includes('unlisted') ||
        visLower.includes('public') ||
        visLower.includes('scheduled') ||
        visLower.includes('riêng tư') ||
        visLower.includes('công khai') ||
        visLower.includes('lên lịch');
      const statePatch = { videoId, youtubeState: state };
      if (state.deleted || visLower.includes('deleted')) {
        statePatch.status = 'cancelled';
        statePatch.step = 'Video đã bị xóa trên YouTube';
      } else if (confirmedLive && job.status === 'ready_for_review') {
        statePatch.status = 'done';
        statePatch.step = 'Đã xác nhận trên YouTube!';
      } else if (visLower.includes('draft') || visLower.includes('bản nháp')) {
        statePatch.status = 'ready_for_review';
        statePatch.step = 'Video đang ở trạng thái Draft trên YouTube';
      }
      this._updateJob(job, statePatch);
      this._log(
        `Trạng thái YouTube [${videoId}]: ${state.visibility} | Xử lý: ${state.processing} | Hạn chế: ${state.restrictions}`,
        'info',
        job.id
      );
      return this.getState();
    }

    // Case B: No videoId yet (e.g. Draft / Verify prompt interrupted "Creating link...") -> inspect /videos/upload list by title!
    const acc = this.accountManager ? this.accountManager.get(job.accountId || 'default') : null;
    const chId = acc?.channelId || '';
    const listUrl = chId
      ? `https://studio.youtube.com/channel/${chId}/videos/upload`
      : 'https://studio.youtube.com';
    await this._eval(tab, `(() => { window.onbeforeunload = null; location.href = ${JSON.stringify(listUrl)}; })()`).catch(() => { });
    const navStart = Date.now();
    while (Date.now() - navStart < 15000) {
      const cur = tab.webContents.getURL() || '';
      if (cur.includes('videos/upload') && !tab.webContents.isLoading()) break;
      await sleep(400);
    }
    await sleep(2500);

    const rowState = await this._eval(
      tab,
      `(() => {
        ${this._deepQueryHelpers()}
        const needle = ${JSON.stringify(String(job.title || '').toLowerCase().slice(0, 35))};
        const rows = deepQueryAll('ytcp-video-row');
        for (const r of rows) {
          const txt = (r.innerText || '').trim();
          if (needle && txt.toLowerCase().includes(needle)) {
            const link = deepQuery('a[href*="/video/"]', r);
            const m = link && link.href ? link.href.match(/\\/video\\/([A-Za-z0-9_-]{11})/) : null;
            const foundId = m ? m[1] : '';
            const visMatch = txt.match(/(Draft|Scheduled|Private|Unlisted|Public|Bản nháp|Đã lên lịch|Riêng tư|Không công khai|Công khai)/i);
            const procMatch = txt.match(/(Processing[^\\n]{0,30}|Checking[^\\n]{0,30}|Đang xử lý[^\\n]{0,30}|None)/i);
            return {
              found: true,
              videoId: foundId,
              visibility: visMatch ? visMatch[1] : 'Unknown',
              restrictions: /checking/i.test(txt) ? 'Checking...' : (/none/i.test(txt) ? 'None' : 'Check Studio'),
              processing: procMatch ? procMatch[1].trim() : 'Ready',
              hasThumbnail: Boolean(deepQuery('img[src*="ytimg.com"]', r)),
              source: 'videos_list',
              checkedAt: new Date().toISOString(),
            };
          }
        }
        return { found: false, visibility: 'Not found in Studio', restrictions: 'Unknown', processing: 'Unknown', hasThumbnail: false, source: 'videos_list', checkedAt: new Date().toISOString() };
      })()`
    ).catch(() => ({ found: false, visibility: 'Error', restrictions: 'Unknown', processing: 'Unknown', hasThumbnail: false, source: 'videos_list', checkedAt: new Date().toISOString() }));

    const patch = { youtubeState: rowState };
    if (rowState.videoId) {
      patch.videoId = rowState.videoId;
      patch.videoUrl = `https://youtu.be/${rowState.videoId}`;
    }
    this._updateJob(job, patch);
    this._log(
      `Kiểm tra danh sách kênh [${job.title}]: ${rowState.visibility}${rowState.videoId ? ` (ID: ${rowState.videoId})` : ''} | Hạn chế: ${rowState.restrictions}`,
      'info',
      job.id
    );
    return this.getState();
  }

  async _applySchedule(tab, job) {
    // Expand schedule section
    await this._clickFirstVisible(tab, [
      '#second-container-expand-button button',
      '#second-container-expand-button',
      '#schedule-radio-button',
      'tp-yt-paper-radio-button[name="SCHEDULE"]',
    ]);
    await sleep(800);

    // Datepicker: detect existing format (English "Dec 23, 2026" vs VI "23 thg 12, 2026" vs numeric)
    if (job.scheduleDate) {
      await this._clickFirstVisible(tab, ['#datepicker-trigger', 'ytcp-text-dropdown-trigger#datepicker-trigger']);
      await sleep(500);
      const dateApplied = await this._eval(
        tab,
        `(() => {
          ${this._deepQueryHelpers()}
          const iso = ${JSON.stringify(job.scheduleDate)}; // YYYY-MM-DD
          const [y, m, d] = iso.split('-').map(Number);
          const enMonths = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
          const input = deepQuery('ytcp-date-picker input') || deepQuery('tp-yt-paper-dialog input');
          if (!input) return { ok: false };
          const cur = (input.value || '').trim();
          let formatted = iso;
          if (/thg/i.test(cur)) {
            formatted = d + ' thg ' + m + ', ' + y;
          } else if (/[A-Za-z]{3}/.test(cur)) {
            formatted = enMonths[m - 1] + ' ' + d + ', ' + y;
          } else if (/\\d{1,2}\\/\\d{1,2}\\/\\d{4}/.test(cur)) {
            formatted = String(d).padStart(2, '0') + '/' + String(m).padStart(2, '0') + '/' + y;
          }
          input.focus();
          input.select();
          document.execCommand('insertText', false, formatted);
          if (input.value !== formatted) input.value = formatted;
          input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          input.blur();
          return { ok: true, cur, formatted, after: input.value };
        })()`
      ).catch(() => ({ ok: false }));
      await sleep(500);
      if (dateApplied?.ok) {
        this._log(`Đã đặt ngày hẹn giờ: ${dateApplied.formatted}`, 'info', job.id);
      }
    }

    if (job.scheduleTime) {
      // Open the time-of-day dropdown listbox and click the matching 15-minute slot item
      await this._clickFirstVisible(tab, [
        '#time-of-day-trigger input',
        '#time-of-day-trigger',
        'ytcp-form-input-container#time-of-day-container input',
      ]);
      await sleep(600);

      const timeApplied = await this._eval(
        tab,
        `(() => {
          ${this._deepQueryHelpers()}
          const raw = ${JSON.stringify(job.scheduleTime)}; // HH:mm (24h)
          const [rawH, rawM] = raw.split(':').map(Number);
          // YouTube Studio time dropdown uses 15-minute increments
          const totalMins = Math.round((rawH * 60 + rawM) / 15) * 15 % (24 * 60);
          const hh = Math.floor(totalMins / 60);
          const mm = totalMins % 60;
          const mmStr = String(mm).padStart(2, '0');
          const h24 = String(hh).padStart(2, '0') + ':' + mmStr;
          const h24Short = hh + ':' + mmStr;
          const isPm = hh >= 12;
          const h12 = (hh % 12) || 12;
          const en12 = h12 + ':' + mmStr + ' ' + (isPm ? 'PM' : 'AM');
          const vi12 = h12 + ':' + mmStr + ' ' + (isPm ? 'CH' : 'SA');
          const targets = [en12, vi12, h24, h24Short].map((s) => s.toLowerCase().replace(/\\s+/g, ''));

          const items = deepQueryAll('tp-yt-paper-listbox tp-yt-paper-item, ytcp-text-menu tp-yt-paper-item, tp-yt-paper-item')
            .filter(isVisible);
          const match = items.find((el) => {
            const norm = (el.innerText || '').trim().toLowerCase().replace(/\\s+/g, '');
            return targets.includes(norm);
          });
          if (match) {
            match.scrollIntoView({ block: 'center' });
            match.click();
            return { ok: true, method: 'dropdown-click', picked: (match.innerText || '').trim() };
          }
          // Fallback: type into input + Enter
          const input = deepQuery('#time-of-day-trigger input')
            || deepQuery('ytcp-form-input-container#time-of-day-container input');
          if (!input) return { ok: false };
          const cur = (input.value || '').trim();
          const formatted = /(AM|PM)/i.test(cur) ? en12 : /(SA|CH)/i.test(cur) ? vi12 : h24;
          input.focus();
          input.select();
          document.execCommand('insertText', false, formatted);
          if (input.value !== formatted) input.value = formatted;
          input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          input.blur();
          return { ok: true, method: 'input-fallback', picked: input.value };
        })()`
      ).catch(() => ({ ok: false }));
      await sleep(500);
      if (timeApplied?.ok) {
        this._log(`Đã đặt giờ hẹn giờ: ${timeApplied.picked} (${timeApplied.method})`, 'info', job.id);
      } else {
        this._log(`Cảnh báo: không chọn được giờ hẹn giờ ${job.scheduleTime}`, 'warn', job.id);
      }
    }
  }

  async _waitForUploadTransfer(tab, job) {
    const maxWaitMs = 60 * 60 * 1000; // up to 60 minutes for large videos
    const start = Date.now();
    let lastLabel = '';

    while (Date.now() - start < maxWaitMs) {
      this._checkCancelled();
      const statusInfo = await this._eval(
        tab,
        `(() => {
          ${this._deepQueryHelpers()}
          const labelEl = deepQuery('ytcp-video-upload-progress .progress-label')
            || deepQuery('.progress-label.ytcp-video-upload-progress')
            || deepQuery('span.progress-label');
          const doneBtn = deepQuery('#done-button');
          const disabled = doneBtn ? (doneBtn.hasAttribute('disabled') || doneBtn.getAttribute('aria-disabled') === 'true') : true;
          return {
            label: labelEl ? (labelEl.textContent || '').trim() : '',
            doneDisabled: disabled,
            needsVerify: (() => {
              const bt = (document.body.innerText || '').toLowerCase();
              return bt.includes("verify it's you") || bt.includes('verify it’s you') || bt.includes("confirm it's really you") || bt.includes('xác minh danh tính của bạn');
            })(),
          };
        })()`
      ).catch(() => ({ label: '', doneDisabled: false, needsVerify: false }));

      if (statusInfo.needsVerify) {
        this.tabManager.focusWindow();
        this.tabManager.switchTab(tab.id);
        throw new Error('NEEDS_VERIFY');
      }

      const label = statusInfo.label || '';
      const lower = label.toLowerCase();
      const stillUploading =
        lower.includes('uploading') ||
        lower.includes('đang tải lên') ||
        /\bupload\s+\d+%/.test(lower);

      if (label && label !== lastLabel) {
        lastLabel = label;
        this._updateJob(job, {
          step: stillUploading ? 'Đang tải video lên YouTube...' : 'Đã tải xong — chuẩn bị xuất bản...',
          progress: label,
        });
      }

      if (!stillUploading && !statusInfo.doneDisabled) {
        return;
      }
      await sleep(1500);
    }
    throw new Error('Quá thời gian chờ tải video lên YouTube (60 phút).');
  }
}

module.exports = { YouTubeUploader, YOUTUBE_STUDIO_URL };
