'use strict';

/**
 * Multi-account Muse Studio Engine.
 * Supports:
 *  - True parallel execution across accounts AND multiple slots per account
 *  - Rotate (round-robin) / Sequential account scheduling
 *  - Bulk account actions (check_cookie, check_quota, refresh_cookie, reset_quota, close_browser)
 *  - Periodic auto-quota recheck for exhausted accounts
 *  - Two-step keyframe mode (`off` | `auto` | `always`)
 *  - Automatic retry on transient errors
 *  - Library indexing across all projects & merges
 *  - Idle slot reaper
 *  - Video merge via ffmpeg concat demuxer
 *  - Live log ring buffer + SSE broadcast
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const {
  buildPromptForTask,
  keyframeNeeded,
  pickNextAccount,
  sanitizeFilename,
  generateRandomMailbox,
} = require('./muse-logic');
const { MuseBrowserDriver, uniqueOutputPath } = require('./muse-driver');
const { HmaManager } = require('./hma-manager');
const { SupabaseSyncClient } = require('./supabase-sync');
const { executeLocalTool, parseAgentAction, buildAgentSystemPrompt } = require('./subagent-tools');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class MuseEngine extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.logs = [];
    this.maxLogs = 500;
    this.queue = [];
    this.running = new Map();
    this.runningByAccount = {};
    this.lastActivityByAccount = {};
    this._autoLoginTriedAt = {};
    this._lastAutoLoginTriggerAt = 0;
    this._remoteLockedUntil = {};
    this.cursor = 0;
    this._loopTimer = null;
    this._reapTimer = null;
    this._quotaTimer = null;
    this._hmaWatchTimer = null;
    this._mergeActive = null;
    this._batchLogin = {
      active: false,
      aborted: false,
      total: 0,
      done: 0,
      succeeded: 0,
      failed: 0,
      items: [], // { accountId, email, status, step, error }
    };
    this._batchRegister = {
      active: false,
      aborted: false,
      total: 0,
      done: 0,
      succeeded: 0,
      failed: 0,
      items: [], // { accountId, email, proxyName, status, step, error }
    };

    this.hma = new HmaManager({
      log: (level, message) => this.log(level, message),
    });
    this.supabase = new SupabaseSyncClient({
      store,
      log: (level, message) => this.log(level, message),
    });
    this.store._onAccountChange = (id) => this.supabase.schedulePushAccount(id);
    this.store._onProxyChange = (id) => this.supabase.schedulePushProxy(id);
    this.store._onAccountDelete = (email) => this.supabase.deleteAccountByEmail(email).catch(() => {});
    this.store._onProxyDelete = (px) => this.supabase.deleteProxyByObj(px).catch(() => {});
    this.supabase.startBackgroundSync(20000);
    this._netMode = 'idle'; // 'idle' | 'proxy' | 'hma'
    this._dispatching = false;
    this._netSwitching = false;
    this._drainNotice = '';

    this.driver = new MuseBrowserDriver({
      store,
      log: (level, message) => this.log(level, message),
      prepareNetwork: (acc) => this.prepareNetworkForAccount(acc),
    });
    this.supabase.setDriver(this.driver);

    this._startupCheckPromise = this.reconcileHmaAvailability({ retries: 3, source: 'boot' }).catch(() => null);

    this._pendingResumeIds = [];
    this._startLoops();
    this._recoverInterruptedTasks();
  }

  _recoverInterruptedTasks() {
    const tasks = Array.isArray(this.store?.data?.tasks) ? this.store.data.tasks : [];
    const recoverIds = [];
    let recoveredRunning = 0;
    for (const t of tasks) {
      if (t.status === 'running') {
        t.status = 'wait';
        t.progress = 0;
        t.message = 'Tạm dừng từ phiên trước — chờ xác nhận chạy tiếp';
        t.updated_at = new Date().toISOString();
        recoveredRunning += 1;
      }
      if (t.status === 'wait') {
        recoverIds.push(t.id);
      }
    }
    if (!recoverIds.length) return;
    if (recoveredRunning > 0) this.store.saveSync();
    this._pendingResumeIds = recoverIds;
    this.log(
      'warn',
      `Phát hiện ${recoverIds.length} tác vụ dang dở/chờ từ phiên trước (${recoveredRunning} đang chạy) — tạm dừng, chờ bạn xác nhận chạy tiếp.`
    );
  }

  resumePendingTasks() {
    const ids = Array.isArray(this._pendingResumeIds) ? this._pendingResumeIds.slice() : [];
    const tasks = Array.isArray(this.store?.data?.tasks) ? this.store.data.tasks : [];
    const targetIds = ids.length ? ids : tasks.filter((t) => t.status === 'wait').map((t) => t.id);
    this._pendingResumeIds = [];
    let added = 0;
    for (const id of targetIds) {
      const cur = this.store.getTask(id);
      if (!cur || cur.status !== 'wait') continue;
      if (this.running.has(id) || this.queue.includes(id)) continue;
      this.queue.push(id);
      added += 1;
    }
    if (added > 0) {
      this.log('info', `Người dùng xác nhận chạy tiếp ${added} tác vụ dang dở/chờ.`);
      this._emitState();
      this._dispatch();
    }
    return { ok: true, resumed: added };
  }

  dismissPendingTasks() {
    const count = (this._pendingResumeIds || []).length;
    this._pendingResumeIds = [];
    this.log('info', `Đã bỏ qua tự chạy tiếp ${count} tác vụ từ phiên trước (giữ ở trạng thái chờ).`);
    this._emitState();
    return { ok: true, dismissed: count };
  }

  _startLoops() {
    if (!this._loopTimer) {
      this._loopTimer = setInterval(() => this._dispatch(), 800);
      if (this._loopTimer.unref) this._loopTimer.unref();
    }
    if (!this._reapTimer) {
      this._reapTimer = setInterval(() => {
        const s = this.store.getSettings();
        this.driver.reapIdle(s.close_idle_minutes);
      }, 60 * 1000);
      if (this._reapTimer.unref) this._reapTimer.unref();
    }
    if (!this._quotaTimer) {
      this._quotaTimer = setInterval(() => {
        this._autoQuotaRecheck().catch(() => {});
      }, 5 * 60 * 1000);
      if (this._quotaTimer.unref) this._quotaTimer.unref();
    }
    if (!this._hmaWatchTimer) {
      // Continuously re-verify HMA installation + License every 45s while app is open
      this._hmaWatchTimer = setInterval(() => {
        this.reconcileHmaAvailability({ retries: 2, source: 'periodic' }).catch(() => {});
      }, 45 * 1000);
      if (this._hmaWatchTimer.unref) this._hmaWatchTimer.unref();
    }
  }

  shutdown() {
    if (this._loopTimer) clearInterval(this._loopTimer);
    if (this._reapTimer) clearInterval(this._reapTimer);
    if (this._quotaTimer) clearInterval(this._quotaTimer);
    if (this._hmaWatchTimer) clearInterval(this._hmaWatchTimer);
    this._loopTimer = null;
    this._reapTimer = null;
    this._quotaTimer = null;
    this._hmaWatchTimer = null;
    this.stopAll();
    this.driver.closeAll();
    if ((this.hma.managedByRev || this._netMode === 'hma') && this.store.getSettings().hma_auto_disconnect !== false) {
      this.hma.ensureDisconnected({ reason: 'Đóng Muse Studio', settleMs: 0 }).catch(() => {});
    }
    this.store.saveSync();
  }

  _countRunningByMode() {
    let proxyRunning = 0;
    let hmaRunning = 0;
    for (const job of this.running.values()) {
      if (job.netMode === 'hma') hmaRunning += 1;
      else proxyRunning += 1;
    }
    return { proxyRunning, hmaRunning };
  }

  getHmaSummary() {
    const settings = this.store.getSettings();
    const cached = this.hma.getCachedSummary();
    return {
      ...cached,
      netMode: this._netMode,
      ...this._countRunningByMode(),
      fallbackEnabled: this.store.isHmaFallbackEnabled(),
      hmaUsable: this.store.isHmaUsable(),
      hmaAvailable: this.store.isHmaAvailable(),
      onboardingAsked: Boolean(settings.hma_onboarding_asked),
      autoDisabled: Boolean(settings.hma_auto_disabled),
      shouldPromptOnboarding: Boolean(this.store.isHmaUsable() && !settings.hma_onboarding_asked),
      autoDisconnect: settings.hma_auto_disconnect !== false,
    };
  }

  /**
   * Run authoritative HMA check (installation on disk + VpnSvc service + active License):
   *  - Runs on EVERY app startup, periodically in the background, and when Settings/Onboarding are opened.
   *  - If HMA is NOT installed (or was uninstalled later) OR has NO valid active License:
   *      -> automatically disables `hma_fallback_enabled = false`, records `hma_auto_disabled = true`,
   *         and re-balances accounts onto healthy proxies so zero accounts are stranded!
   *  - If HMA IS installed AND has a valid License:
   *      -> signals `shouldPromptOnboarding = true` ONLY if `hma_onboarding_asked === false` (one-time prompt).
   */
  async reconcileHmaAvailability({ retries = 3, source = 'check' } = {}) {
    const st = await this.hma.checkHealthAndLicense({ retries });
    this.store.setRuntimeHmaStatus(st);
    if (st.connected) this._netMode = 'hma';
    else if (this._netMode === 'hma' && this._countRunningByMode().hmaRunning === 0) this._netMode = 'idle';

    const settings = this.store.getSettings();
    let autoDisabledNow = false;
    let disableReason = '';

    if (!st.usable) {
      disableReason = !st.installed
        ? 'Máy chưa cài (hoặc đã gỡ) HMA VPN'
        : (st.licenseReason || 'HMA VPN chưa kích hoạt License bản quyền hợp lệ');
      if (settings.hma_fallback_enabled !== false) {
        this.store.updateSettings({
          hma_fallback_enabled: false,
          hma_auto_disabled: true,
        });
        autoDisabledNow = true;
        this.log(
          'warn',
          `[HMA Check] ${disableReason} → tự động tắt HMA Fallback và chuyển toàn bộ tài khoản về chế độ Proxy.`
        );
      }
      if (this.store.listProxies().some((p) => p.status !== 'dead')) {
        this.store.autoAssignProxies();
      }
      this._emitState();
      return {
        ok: true,
        source,
        usable: false,
        shouldPromptOnboarding: false,
        autoDisabledNow,
        disableReason,
        hma: this.getHmaSummary(),
        settings: this.store.getSettings(),
      };
    }

    const alreadyAsked = Boolean(settings.hma_onboarding_asked);
    const shouldPromptOnboarding = !alreadyAsked;
    this._emitState();
    return {
      ok: true,
      source,
      usable: true,
      shouldPromptOnboarding,
      autoDisabledNow: false,
      disableReason: '',
      hma: this.getHmaSummary(),
      settings: this.store.getSettings(),
    };
  }

  /**
   * Save the user's one-time onboarding decision ("Có dùng HMA Fallback hay không").
   * Never prompts again once answered; still auto-disables later if HMA is uninstalled or loses license.
   */
  async submitHmaOnboarding({ enabled = true } = {}) {
    const st = await this.hma.checkHealthAndLicense({ retries: 2 });
    this.store.setRuntimeHmaStatus(st);

    if (enabled && !st.usable) {
      const reason = !st.installed
        ? 'Không tìm thấy HMA VPN trên máy.'
        : `HMA VPN chưa có License hợp lệ (${st.licenseReason || st.licenseStatus}).`;
      this.store.updateSettings({
        hma_fallback_enabled: false,
        hma_onboarding_asked: true,
        hma_auto_disabled: true,
      });
      this._emitState();
      return { ok: false, error: reason, hma: this.getHmaSummary(), settings: this.store.getSettings() };
    }

    const useFallback = Boolean(enabled);
    const updated = this.store.updateSettings({
      hma_fallback_enabled: useFallback,
      hma_onboarding_asked: true,
      hma_auto_disabled: false,
    });

    if (!useFallback && this._countRunningByMode().hmaRunning === 0 && st.connected) {
      await this.hma.ensureDisconnected({ reason: 'Người dùng chọn không dùng HMA Fallback' }).catch(() => {});
      this._netMode = 'idle';
    }
    if (this.store.listProxies().length > 0) {
      this.store.autoAssignProxies();
    }

    this.log(
      'info',
      useFallback
        ? '[HMA Fallback] Đã bật chế độ dự phòng 🍁 HMA Canada khi hết/thiếu Proxy (đã lưu lựa chọn).'
        : '[HMA Fallback] Đã tắt chế độ dự phòng HMA theo lựa chọn của bạn (chỉ chạy bằng Proxy).'
    );
    this._emitState();
    return {
      ok: true,
      enabled: useFallback,
      hma: this.getHmaSummary(),
      settings: updated,
    };
  }

  async deleteAccountClean(accountId) {
    const acc = this.store.getAccount(accountId);
    if (!acc) return { ok: false, error: 'Not found' };
    this.stopAccountTasks(accountId, { requeue: true });
    await this.driver.purgeAccountPartition(acc);
    const removed = this.store.deleteAccount(accountId);
    this._emitState();
    return { ok: Boolean(removed) };
  }

  async hmaAction(action, { gatewayId = '' } = {}) {
    const { proxyRunning } = this._countRunningByMode();
    if (action === 'status') {
      this.hma.clearLicenseBlock();
      const rec = await this.reconcileHmaAvailability({ retries: 2, source: 'manual_status' });
      return { ok: true, hma: rec.hma, shouldPromptOnboarding: rec.shouldPromptOnboarding };
    }
    if (action === 'connect') {
      if (proxyRunning > 0) {
        return {
          ok: false,
          error: `Đang có ${proxyRunning} tác vụ chạy bằng Proxy — hãy chờ chạy xong hoặc bấm Dừng trước khi bật HMA (tránh làm đứt Proxy toàn máy).`,
        };
      }
      const res = await this.hma.connectCanada({ gatewayId });
      if (res.ok) this._netMode = 'hma';
      this._emitState();
      return { ...res, hma: this.getHmaSummary() };
    }
    if (action === 'rotate') {
      if (proxyRunning > 0) {
        return {
          ok: false,
          error: `Đang có ${proxyRunning} tác vụ chạy bằng Proxy — không thể bật/xoay HMA lúc này.`,
        };
      }
      const res = await this.hma.rotateCanadaIp();
      if (res.ok) this._netMode = 'hma';
      this._emitState();
      return { ...res, hma: this.getHmaSummary() };
    }
    if (action === 'disconnect') {
      const res = await this.hma.ensureDisconnected({ reason: 'Tắt HMA thủ công từ giao diện' });
      if (res.ok) this._netMode = 'idle';
      this._emitState();
      return { ...res, hma: this.getHmaSummary() };
    }
    return { ok: false, error: `Hành động HMA không hợp lệ: ${action}` };
  }

  /**
   * Enforce strict mutual exclusion between Proxy sessions and system-wide HMA VPN:
   *  - Proxy account -> ensures HMA VPN is DISCONNECTED first so Windows proxies work 100%.
   *  - Unproxied / exhausted-proxy account -> ensures no Proxy jobs are mid-flight, then CONNECTS HMA Canada.
   */
  async prepareNetworkForAccount(account) {
    const useProxy = this.store.hasHealthyProxy(account);
    const settings = this.store.getSettings();
    const { proxyRunning, hmaRunning } = this._countRunningByMode();

    if (useProxy) {
      if (hmaRunning > 0) {
        throw new Error('Đang có tác vụ HMA Canada chạy — chờ đợt HMA xong để tắt HMA rồi mới mở kết nối Proxy.');
      }
      const st = await this.hma.getStatus();
      if (st.connected || st.busy) {
        const dis = await this.hma.ensureDisconnected({ reason: `Mở kết nối Proxy cho ${account.name}` });
        if (!dis.ok) {
          throw new Error(dis.error || 'Không thể tắt HMA VPN để chạy Proxy.');
        }
      }
      this._netMode = 'proxy';
      return { mode: 'proxy' };
    }

    if (!this.store.isHmaInstalled()) {
      throw new Error('Máy chưa cài đặt HMA VPN và tài khoản này chưa có Proxy khỏe (chặn chạy mạng gốc).');
    }
    if (!this.store.isHmaLicensed()) {
      throw new Error('Ứng dụng HMA VPN chưa có License bản quyền hợp lệ và tài khoản chưa có Proxy khỏe.');
    }
    if (settings.hma_fallback_enabled === false) {
      throw new Error('Tài khoản chưa có Proxy khỏe và tùy chọn HMA Canada Fallback đang tắt trong Cài đặt.');
    }
    if (proxyRunning > 0) {
      throw new Error(`Đang có ${proxyRunning} luồng Proxy chạy — chờ luồng Proxy xong rồi mới bật HMA Canada (tránh đứt Proxy toàn máy).`);
    }

    const conn = await this.hma.connectCanada();
    if (!conn.ok) {
      if (conn.errorCode === 'licenseDeviceLimitReached' || conn.errorCode === 'dataLimitReached') {
        await this.reconcileHmaAvailability({ retries: 1, source: 'fatal_license_error' }).catch(() => {});
      }
      throw new Error(`HMA Canada Fallback chưa kết nối được: ${conn.error}`);
    }
    this._netMode = 'hma';
    return { mode: 'hma' };
  }

  log(level, message) {
    const entry = {
      id: Date.now() + Math.random(),
      ts: new Date().toISOString(),
      time: new Date().toTimeString().slice(0, 8),
      level: level || 'info',
      message: String(message || ''),
    };
    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.splice(0, this.logs.length - this.maxLogs);
    }
    try {
      if (this.store?.dataDir) {
        fs.mkdirSync(this.store.dataDir, { recursive: true });
        const logFile = path.join(this.store.dataDir, 'muse.log');
        fs.appendFileSync(logFile, `[${entry.ts}] [${entry.level.toUpperCase()}] ${entry.message}\n`, 'utf8');
      }
    } catch { /* ignore disk log errors */ }
    this.emit('event', { type: 'log', data: entry });
    return entry;
  }

  clearLogs() {
    this.logs = [];
    this.emit('event', { type: 'logs_cleared' });
  }

  _emitState() {
    this.emit('event', { type: 'state', data: this.getSummary() });
  }

  getBatchLoginStatus() {
    return {
      active: this._batchLogin.active,
      total: this._batchLogin.total,
      done: this._batchLogin.done,
      succeeded: this._batchLogin.succeeded,
      failed: this._batchLogin.failed,
      items: this._batchLogin.items.map((x) => ({ ...x })),
    };
  }

  stopBatchLogin() {
    this._batchLogin.aborted = true;
    this.log('warn', 'Đang dừng Auto Batch Login…');
    return this.getBatchLoginStatus();
  }

  async startBatchLogin(entries = [], { concurrency = 1, visible } = {}) {
    if (this._batchLogin.active) {
      return { ok: false, error: 'Auto Batch Login đang chạy — hãy chờ hoặc bấm Dừng.' };
    }
    if (!entries.length) {
      return { ok: false, error: 'Không có dòng email hợp lệ nào.' };
    }

    // Create or reuse accounts matching email; enforce strict proxy cap & allow HMA Canada fallback
    const items = [];
    let skippedDup = 0;
    let skippedNoProxy = 0;
    const maxPerProxy = this.store.getMaxAccountsPerProxy();
    const hmaEnabled = this.store.isHmaAvailable();
    const requireProxy = this.store.getSettings().require_proxy !== false;

    for (const entry of entries) {
      let acc = this.store.listAccounts().find((a) => String(a.email || '').toLowerCase() === entry.email.toLowerCase());
      if (acc) {
        if (entry.mailbox_url && !acc.mailbox_url) {
          acc = this.store.updateAccount(acc.id, { mailbox_url: entry.mailbox_url });
        }
        if (acc.cookie_status === 'ok' && entries.length > 1) {
          skippedDup += 1;
          continue;
        }
        if (requireProxy && !this.store.hasHealthyProxy(acc)) {
          const px = this.store.pickBestHealthyProxy(null, maxPerProxy);
          if (px) {
            acc = this.store.updateAccount(acc.id, { proxy_id: px.id });
          } else if (!hmaEnabled) {
            skippedNoProxy += 1;
            continue;
          } else if (acc.proxy_id) {
            acc = this.store.updateAccount(acc.id, { proxy_id: null });
          }
        }
      } else {
        try {
          const added = this.store.addAccount({
            name: entry.email.split('@')[0],
            email: entry.email,
            mailbox_url: entry.mailbox_url || '',
          });
          acc = added && added.duplicate ? added.account : added;
        } catch {
          skippedNoProxy += 1;
          continue;
        }
      }
      items.push({
        accountId: acc.id,
        email: entry.email,
        mailbox_url: entry.mailbox_url || '',
        status: 'pending',
        step: 'Chờ chạy',
        error: '',
      });
    }
    if (skippedDup || skippedNoProxy) {
      this.log('info', `Batch Login: bỏ qua ${skippedDup} TK trùng đã đăng nhập, ${skippedNoProxy} TK thiếu proxy.`);
    }
    if (!items.length) {
      return { ok: false, error: `Không có tài khoản cần đăng nhập mới (bỏ qua ${skippedDup} trùng, ${skippedNoProxy} thiếu proxy).` };
    }

    this._batchLogin = {
      active: true,
      aborted: false,
      total: items.length,
      done: 0,
      succeeded: 0,
      failed: 0,
      items,
    };
    this.log('info', `Bắt đầu Auto Batch Login cho ${items.length} tài khoản (song song: ${concurrency}).`);
    this._emitState();

    const workers = Math.max(1, Math.min(10, Number(concurrency) || 1));

    (async () => {
      let usedHmaInBatch = false;
      try {
        // Partition into Phase 1 (Healthy Proxy accounts — HMA OFF) and Phase 2 (HMA Canada Fallback accounts — HMA ON)
        const proxyQueue = [];
        const hmaQueue = [];
        for (const item of items) {
          let acc = this.store.getAccount(item.accountId);
          if (!this.store.hasHealthyProxy(acc)) {
            const px = this.store.pickBestHealthyProxy(null, maxPerProxy);
            if (px) {
              acc = this.store.updateAccount(acc.id, { proxy_id: px.id });
              this.log('info', `[${acc.name}] Tự gán proxy ${px.name} (dưới ngưỡng ${maxPerProxy} TK/proxy) trước khi đăng nhập.`);
            }
          }
          if (this.store.hasHealthyProxy(acc)) {
            proxyQueue.push(item);
          } else {
            hmaQueue.push(item);
          }
        }

        const runLoginItem = async (item) => {
          item.status = 'running';
          item.step = 'Đang khởi tạo…';
          const acc = this.store.getAccount(item.accountId);
          try {
            let loginTimer = null;
            let timedOut = false;
            const res = await Promise.race([
              this.driver.autoLoginWithMailbox(acc, {
                isAborted: () => this._batchLogin.aborted || timedOut,
                visible,
                closeAfterLogin: true,
                onStep: (msg) => {
                  if (timedOut) return;
                  item.step = msg;
                  this._emitState();
                },
              }),
              new Promise((_, reject) => {
                loginTimer = setTimeout(() => {
                  timedOut = true;
                  reject(new Error('ERR_TIMED_OUT: Quá thời gian đăng nhập (90s) — proxy chậm hoặc bị treo.'));
                }, 90000);
              }),
            ]).finally(() => { if (loginTimer) clearTimeout(loginTimer); });
            if (res.ok) {
              // Seed anti-rapid-fire cooldown right after login so the engine NEVER fires a video prompt 0.2s after OTP login!
              this.lastActivityByAccount[acc.id] = Date.now();
              this.store.updateAccount(acc.id, { cooldown_reason: '', note: '' });
              item.status = 'done';
              item.step = res.alreadyLoggedIn ? 'Đã đăng nhập sẵn' : 'Thành công';
              this._batchLogin.succeeded += 1;
            } else {
              item.status = res.needsManual ? 'manual' : 'error';
              item.error = res.error || 'Thất bại';
              item.step = item.error;
              this.store.updateAccount(acc.id, { note: `Login lỗi: ${String(item.error).slice(0, 120)}` });
              this._batchLogin.failed += 1;
            }
          } catch (err) {
            item.status = 'error';
            item.error = err?.message || String(err);
            item.step = item.error;
            this.store.updateAccount(acc.id, { note: `Login lỗi: ${String(item.error).slice(0, 120)}` });
            this._batchLogin.failed += 1;
            this.log('error', `[${item.email}] Batch Login lỗi: ${item.error}`);
          } finally {
            this._batchLogin.done += 1;
            this._emitState();
          }
        };

        // Phase 1: Run Proxy accounts with HMA guaranteed OFF
        if (proxyQueue.length > 0 && !this._batchLogin.aborted) {
          await this.hma.ensureDisconnected({ reason: 'Chạy Batch Login pha Proxy' });
          this._netMode = 'proxy';
          this._emitState();
          await Promise.all(
            Array.from({ length: Math.min(workers, proxyQueue.length) }, async () => {
              while (proxyQueue.length > 0 && !this._batchLogin.aborted) {
                const item = proxyQueue.shift();
                await runLoginItem(item);
              }
            })
          );
        }

        // Phase 2: Run surplus / unproxied accounts via HMA Canada Fallback
        if (hmaQueue.length > 0 && !this._batchLogin.aborted) {
          if (!this.store.isHmaAvailable()) {
            for (const item of hmaQueue) {
              item.status = 'error';
              item.error = 'Thiếu proxy dưới ngưỡng và HMA Fallback đang tắt';
              item.step = item.error;
              this._batchLogin.failed += 1;
              this._batchLogin.done += 1;
            }
            this._emitState();
          } else {
            // Wait if any regular proxy tasks are currently running before turning on HMA
            while (this._countRunningByMode().proxyRunning > 0 && !this._batchLogin.aborted) {
              await sleep(1500);
            }
            if (!this._batchLogin.aborted) {
              this.log('info', `[HMA Fallback] Chuyển sang pha HMA Canada để đăng nhập ${hmaQueue.length} tài khoản thiếu proxy…`);
              const conn = await this.hma.connectCanada();
              if (!conn.ok) {
                for (const item of hmaQueue) {
                  item.status = 'error';
                  item.error = `HMA Canada lỗi: ${conn.error}`;
                  item.step = item.error;
                  this._batchLogin.failed += 1;
                  this._batchLogin.done += 1;
                }
                this._emitState();
              } else {
                usedHmaInBatch = true;
                this._netMode = 'hma';
                this._emitState();
                let hmaLoginsOnIp = 0;
                while (hmaQueue.length > 0 && !this._batchLogin.aborted) {
                  if (hmaLoginsOnIp >= 3) {
                    await this.hma.rotateCanadaIp();
                    hmaLoginsOnIp = 0;
                  }
                  const item = hmaQueue.shift();
                  await runLoginItem(item);
                  hmaLoginsOnIp += 1;
                }
              }
            }
          }
        }
      } finally {
        this._batchLogin.active = false;
        if (
          usedHmaInBatch &&
          this._countRunningByMode().hmaRunning === 0 &&
          this.store.getSettings().hma_auto_disconnect !== false
        ) {
          await this.hma.ensureDisconnected({ reason: 'Hoàn tất Batch Login pha HMA Canada' }).catch(() => {});
          this._netMode = 'idle';
        }
        this.log('success', `Hoàn tất Batch Login: ${this._batchLogin.succeeded}/${this._batchLogin.total} thành công, ${this._batchLogin.failed} lỗi/thủ công.`);
        this._emitState();
      }
    })();

    return { ok: true, ...this.getBatchLoginStatus() };
  }

  getBatchRegisterStatus() {
    return {
      active: this._batchRegister.active,
      total: this._batchRegister.total,
      done: this._batchRegister.done,
      succeeded: this._batchRegister.succeeded,
      failed: this._batchRegister.failed,
      items: this._batchRegister.items.map((x) => ({ ...x })),
    };
  }

  stopBatchRegister() {
    this._batchRegister.aborted = true;
    this.log('warn', 'Đang dừng Auto Reg Acc Muse qua Proxy…');
    return this.getBatchRegisterStatus();
  }

  /**
   * Auto-register brand-new Muse accounts through healthy proxies:
   *  - Generates random @<domain> emails (or uses provided entries)
   *  - Strictly uses healthy proxies (never leaks real IP)
   *  - Handles OTP + Birthday (DOB) + onboarding + Checkpoint/CAPTCHA manual pause
   *  - Automatically rotates proxy + fresh email on registrationBlocked (403) or proxy failure
   */
  async startBatchRegister({
    count = 1,
    domain = 'gndaihub.site',
    entries = [],
    concurrency = 1,
    visible = false,
    maxProxyRetries = 4,
  } = {}) {
    if (this._batchRegister.active) {
      return { ok: false, error: 'Đang chạy Auto Reg Acc Muse — hãy chờ hoặc bấm Dừng.' };
    }
    if (this._batchLogin.active) {
      return { ok: false, error: 'Auto Batch Login đang chạy — hãy chờ hoàn tất trước khi Reg.' };
    }

    const healthyProxies = this.store.listProxies().filter(
      (p) => p && p.status !== 'dead' && (!p.cooldown_until || Date.parse(p.cooldown_until) <= Date.now())
    );
    if (!healthyProxies.length) {
      return { ok: false, error: 'Không có proxy khỏe nào khả dụng để Reg tài khoản Muse.' };
    }

    const targetList = Array.isArray(entries) && entries.length
      ? entries.map((e) => ({ ...e, autoGen: false }))
      : Array.from({ length: Math.max(1, Math.min(50, Number(count) || 1)) }, () => ({
          ...generateRandomMailbox(domain),
          autoGen: true,
        }));

    const items = targetList.map((e, idx) => ({
      index: idx + 1,
      accountId: '',
      email: e.email,
      mailbox_url: e.mailbox_url || '',
      autoGen: Boolean(e.autoGen),
      proxyId: e.proxy_id || '',
      proxyName: '',
      status: 'pending',
      step: 'Chờ chạy',
      error: '',
    }));

    this._batchRegister = {
      active: true,
      aborted: false,
      total: items.length,
      done: 0,
      succeeded: 0,
      failed: 0,
      items,
    };
    this.log('info', `Bắt đầu Auto Reg ${items.length} tài khoản Muse qua Proxy (song song: ${concurrency}).`);
    this._emitState();

    const workers = Math.max(1, Math.min(5, Number(concurrency) || 1));
    const triedProxyIdsGlobal = new Set();

    const pickCleanProxy = (excludeSet) => {
      const now = Date.now();
      const usage = {};
      for (const a of this.store.listAccounts()) {
        if (a.proxy_id && this.store.isAccountOccupyingProxy(a)) {
          usage[a.proxy_id] = (usage[a.proxy_id] || 0) + 1;
        }
      }
      const candidates = this.store.listProxies()
        .filter((p) => {
          if (!p || p.status === 'dead') return false;
          if (p.cooldown_until && Date.parse(p.cooldown_until) > now) return false;
          if (p.reg_cooldown_until && Date.parse(p.reg_cooldown_until) > now) return false;
          if (excludeSet && excludeSet.has(p.id)) return false;
          return true;
        })
        .sort((a, b) => {
          const ua = usage[a.id] || 0;
          const ub = usage[b.id] || 0;
          if (ua !== ub) return ua - ub;
          return this.store.computeProxyHealth(b) - this.store.computeProxyHealth(a);
        });
      return candidates[0] || null;
    };

    (async () => {
      try {
        if (this.store.isHmaAvailable() || this.hma.connected || this.hma.busy) {
          await this.hma.ensureDisconnected({ reason: 'Chạy Auto Reg Acc Muse qua Proxy' }).catch(() => {});
        }
        this._netMode = 'proxy';
        this._emitState();

        const queue = [...items];
        const runRegItem = async (item) => {
          item.status = 'running';
          const triedForItem = new Set();
          let currentAcc = null;
          let lastErr = '';

          for (let attempt = 0; attempt <= maxProxyRetries; attempt += 1) {
            if (this._batchRegister.aborted) {
              lastErr = 'Đã dừng bởi người dùng';
              break;
            }

            let px = item.proxyId && attempt === 0
              ? this.store.getProxy(item.proxyId)
              : pickCleanProxy(triedForItem);
            if (!px) px = pickCleanProxy(new Set());
            if (!px) {
              lastErr = 'Hết proxy khỏe khả dụng để Reg';
              break;
            }
            triedForItem.add(px.id);
            triedProxyIdsGlobal.add(px.id);

            // On retry after registrationBlocked on an auto-generated item, generate a fresh email too
            if (attempt > 0 && item.autoGen) {
              if (currentAcc) {
                await this.deleteAccountClean(currentAcc.id).catch(() => {});
                currentAcc = null;
              }
              const fresh = generateRandomMailbox(domain);
              item.email = fresh.email;
              item.mailbox_url = fresh.mailbox_url;
            }

            item.proxyId = px.id;
            item.proxyName = px.name;
            item.step = `Đang reg qua proxy ${px.name} (lần ${attempt + 1})…`;
            this._emitState();

            if (!currentAcc) {
              const added = this.store.addAccount({
                name: item.email.split('@')[0],
                email: item.email,
                mailbox_url: item.mailbox_url,
                proxy_id: px.id,
              });
              currentAcc = added && added.duplicate ? added.account : added;
              if (currentAcc && currentAcc.proxy_id !== px.id) {
                currentAcc = this.store.updateAccount(currentAcc.id, { proxy_id: px.id });
              }
            } else {
              currentAcc = this.store.updateAccount(currentAcc.id, { proxy_id: px.id });
            }
            item.accountId = currentAcc.id;

            try {
              let regTimer = null;
              let timedOut = false;
              const res = await Promise.race([
                this.driver.autoLoginWithMailbox(currentAcc, {
                  isAborted: () => this._batchRegister.aborted || timedOut,
                  visible: Boolean(visible),
                  closeAfterLogin: true,
                  mode: 'register',
                  allowAllRequests: true,
                  onStep: (msg) => {
                    if (timedOut) return;
                    item.step = `[${px.name}] ${msg}`;
                    this._emitState();
                  },
                }),
                new Promise((_, reject) => {
                  regTimer = setTimeout(() => {
                    timedOut = true;
                    reject(new Error('ERR_TIMED_OUT: Quá thời gian Reg (110s) — proxy chậm hoặc bị treo.'));
                  }, 110000);
                }),
              ]).finally(() => { if (regTimer) clearTimeout(regTimer); });

              if (res.ok) {
                this.lastActivityByAccount[currentAcc.id] = Date.now();
                this.store.updateAccount(currentAcc.id, { cooldown_reason: '', note: '' });
                item.status = 'done';
                item.step = `Reg thành công qua ${px.name} (${res.count || 0} cookie)`;
                this._batchRegister.succeeded += 1;
                this._batchRegister.done += 1;
                this._emitState();
                return;
              }

              if (res.needsManual) {
                item.status = 'manual';
                item.error = res.error || 'Cần xác minh thủ công';
                item.step = `[${px.name}] ${item.error}`;
                this.store.updateAccount(currentAcc.id, { note: item.error });
                this._batchRegister.failed += 1;
                this._batchRegister.done += 1;
                this._emitState();
                return;
              }

              if (res.registrationBlocked) {
                this.store.updateProxy(px.id, {
                  reg_cooldown_until: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
                });
                lastErr = res.error || 'registrationBlocked';
                this.driver.closeAccount(currentAcc.id);
                continue;
              }

              lastErr = res.error || 'Reg thất bại';
              break;
            } catch (err) {
              lastErr = err?.message || String(err);
              this.driver.closeAccount(currentAcc.id);
              const isProxyErr = /ERR_FAILED|ERR_PROXY|ERR_TIMED_OUT|ERR_CONNECTION|ERR_TUNNEL|ERR_NAME_NOT_RESOLVED|ERR_EMPTY_RESPONSE|ERR_SSL|net::ERR_/i.test(lastErr);
              if (isProxyErr && attempt < maxProxyRetries) {
                this.store.updateProxy(px.id, {
                  status: 'cooldown',
                  cooldown_until: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
                  cooldown_reason: `Reg proxy lỗi (${lastErr.slice(0, 60)})`,
                });
                continue;
              }
              break;
            }
          }

          // Clean up failed auto-generated temp account so account list stays clean
          if (currentAcc && item.autoGen) {
            await this.deleteAccountClean(currentAcc.id).catch(() => {});
            item.accountId = '';
          }
          item.status = 'error';
          item.error = lastErr || 'Thất bại';
          item.step = item.error;
          this._batchRegister.failed += 1;
          this._batchRegister.done += 1;
          this._emitState();
        };

        await Promise.all(
          Array.from({ length: Math.min(workers, queue.length) }, async () => {
            while (queue.length > 0 && !this._batchRegister.aborted) {
              const item = queue.shift();
              await runRegItem(item);
            }
          })
        );
      } finally {
        this._batchRegister.active = false;
        this.log('success', `Hoàn tất Reg Acc Muse: ${this._batchRegister.succeeded}/${this._batchRegister.total} thành công, ${this._batchRegister.failed} lỗi/thủ công.`);
        this._emitState();
      }
    })();

    return { ok: true, ...this.getBatchRegisterStatus() };
  }

  getSummary() {
    return {
      runningCount: this.running.size,
      queuedCount: this.queue.length,
      activeAccounts: Object.keys(this.runningByAccount).filter((k) => this.runningByAccount[k] > 0).length,
      mergeActive: this._mergeActive,
      hma: this.getHmaSummary(),
    };
  }

  getFullState(projectId) {
    const projects = this.store.listProjects();
    const activeProjectId = projectId || projects[0]?.id || 1;
    const slotStats = this.driver.getSlotStats();
    const accounts = this.store.listAccounts().map((a) => ({
      ...a,
      has_healthy_proxy: this.store.hasHealthyProxy(a),
      effective_net: this.store.hasHealthyProxy(a) ? 'proxy' : (this.store.isHmaAvailable() ? 'hma_canada' : 'blocked'),
      running_tasks: this.runningByAccount[a.id] || 0,
      slots: slotStats[a.id] || { total: 0, busy: 0, held: 0 },
    }));
    return {
      summary: this.getSummary(),
      pendingResumeCount: (this._pendingResumeIds || []).length,
      batchLogin: this.getBatchLoginStatus(),
      supabase: this.supabase.getStatus(),
      hma: this.getHmaSummary(),
      projects,
      activeProjectId,
      tasks: this.store.listTasks({ projectId: activeProjectId }),
      accounts,
      proxies: this.store.listProxies().map(({ password, ...rest }) => rest),
      merges: this.store.listMerges(activeProjectId),
      settings: this.store.getSettings(),
      logs: this.logs.slice(-150),
    };
  }

  getLibrary({ projectId, type, search } = {}) {
    const projects = Object.fromEntries(this.store.listProjects().map((p) => [p.id, p.name]));
    const q = String(search || '').trim().toLowerCase();
    const items = [];

    for (const t of this.store.listTasks({ projectId })) {
      if (!Array.isArray(t.outputs) || !t.outputs.length) continue;
      for (const out of t.outputs) {
        if (!out || !out.path) continue;
        if (type && type !== 'all' && out.type !== type) continue;
        if (q && !`${t.name} ${t.prompt} ${path.basename(out.path)}`.toLowerCase().includes(q)) continue;
        items.push({
          id: `${t.id}_${out.hash || path.basename(out.path)}`,
          taskId: t.id,
          projectId: t.project_id,
          projectName: projects[t.project_id] || `Dự án ${t.project_id}`,
          taskName: t.name,
          prompt: t.prompt,
          type: out.type || t.type,
          path: out.path,
          name: path.basename(out.path),
          bytes: out.bytes || 0,
          createdAt: t.finished_at || t.updated_at,
          exists: fs.existsSync(out.path),
        });
      }
    }

    const merges = this.store.listMerges(projectId).filter((m) => {
      if (type === 'image') return false;
      if (q && !String(m.name || '').toLowerCase().includes(q)) return false;
      return true;
    }).map((m) => ({
      ...m,
      projectName: projects[m.project_id] || `Dự án ${m.project_id}`,
      exists: fs.existsSync(m.path),
    }));

    items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return {
      items,
      merges,
      counts: {
        all: items.length,
        image: items.filter((i) => i.type === 'image').length,
        video: items.filter((i) => i.type === 'video').length,
      },
    };
  }

  enqueueTasks(ids = []) {
    let added = 0;
    for (const rawId of ids) {
      const id = Number(rawId);
      const t = this.store.getTask(id);
      if (!t) continue;
      if (this.running.has(id) || this.queue.includes(id)) continue;
      this.store.updateTask(id, {
        status: 'wait',
        progress: 0,
        error: '',
        message: 'Trong hàng đợi',
      });
      this.queue.push(id);
      added += 1;
    }
    if (added > 0) {
      this.log('info', `Đã đưa ${added} tác vụ vào hàng đợi.`);
      this._emitState();
      setImmediate(() => this._dispatch());
    }
    return added;
  }

  async openTaskBrowser(taskId) {
    const task = this.store.getTask(Number(taskId));
    if (!task) return { ok: false, error: 'Không tìm thấy tác vụ.' };
    const job = this.running.get(task.id);
    if (job && this.driver.showSlotWindow(job.accountId, job.slotId)) {
      return { ok: true, mode: 'live_slot' };
    }
    const acc = task.account_id ? this.store.getAccount(task.account_id) : null;
    if (!acc) return { ok: false, error: 'Tác vụ này chưa gắn tài khoản nào.' };
    if (this.driver.showSlotWindow(acc.id)) {
      return { ok: true, mode: 'existing_slot' };
    }
    const url = task.thread_url || this.store.getSettings().app_url || 'https://muse.ai/';
    await this.driver.openLoginWindow(acc, { url });
    return { ok: true, mode: 'opened_new' };
  }

  hideTaskBrowser(taskId) {
    const task = this.store.getTask(Number(taskId));
    if (!task) return { ok: false, error: 'Không tìm thấy tác vụ.' };
    const job = this.running.get(task.id);
    if (job && this.driver.hideSlotWindow(job.accountId, job.slotId)) {
      return { ok: true, mode: 'hidden_live' };
    }
    if (task.account_id && this.driver.hideSlotWindow(task.account_id)) {
      return { ok: true, mode: 'hidden_slot' };
    }
    return { ok: false, error: 'Không có cửa sổ trình duyệt nào đang mở cho tác vụ này.' };
  }

  stopTasks(ids = []) {
    const set = new Set(ids.map(Number));
    this.queue = this.queue.filter((id) => !set.has(id));
    for (const id of set) {
      const r = this.running.get(id);
      if (r) r.aborted = true;
      const t = this.store.getTask(id);
      if (t && (t.status === 'wait' || t.status === 'running')) {
        this.store.updateTask(id, { status: 'stopped', message: 'Đã dừng' });
      }
    }
    this._emitState();
  }

  stopAll() {
    this.queue = [];
    for (const [id, r] of this.running.entries()) {
      r.aborted = true;
      this.store.updateTask(id, { status: 'stopped', message: 'Đã dừng' });
    }
    if ((this.hma.managedByRev || this._netMode === 'hma') && this.store.getSettings().hma_auto_disconnect !== false) {
      this.hma.ensureDisconnected({ reason: 'Đã bấm Dừng tất cả' })
        .then(() => {
          this._netMode = 'idle';
          this._emitState();
        })
        .catch(() => {});
    }
    this._emitState();
  }

  async accountsActionAll(action) {
    const accounts = this.store.listAccounts().filter((a) => a.enabled || action === 'close_browser');
    if (action === 'stop_all') {
      this.stopAll();
      return { ok: true, stopped: true };
    }
    if (action === 'reset_quota') {
      for (const a of accounts) {
        this.store.updateAccount(a.id, {
          quota_percent: 0,
          quota_exhausted: false,
          quota_text: '0%',
          consecutive_errors: 0,
          cooldown_until: null,
          cooldown_reason: '',
        });
      }
      this.log('info', `Đã reset hạn mức & tạm nghỉ cho ${accounts.length} tài khoản.`);
      this._emitState();
      return { ok: true, count: accounts.length };
    }
    if (action === 'close_browser') {
      this.driver.closeAll();
      this.log('info', 'Đã đóng toàn bộ cửa sổ trình duyệt Muse.');
      this._emitState();
      return { ok: true, count: accounts.length };
    }

    const runOne = async (acc) => {
      if (action === 'check_cookie') return this.driver.checkCookie(acc);
      if (action === 'check_quota') return this.driver.checkQuota(acc);
      if (action === 'refresh_cookie') return this.driver.refreshCookie(acc);
      return { ok: false, error: `Unknown action: ${action}` };
    };

    // Run up to 3 accounts concurrently so RAM stays bounded
    const results = [];
    const queue = [...accounts];
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length > 0) {
        const acc = queue.shift();
        try {
          results.push({ id: acc.id, ...(await runOne(acc)) });
        } catch (err) {
          results.push({ id: acc.id, ok: false, error: err?.message || String(err) });
        }
      }
    });
    await Promise.all(workers);
    this._emitState();
    return {
      ok: true,
      action,
      total: results.length,
      succeeded: results.filter((r) => r.ok).length,
      results,
    };
  }

  stopAccountTasks(accountId, { requeue = true } = {}) {
    const targetId = String(accountId);
    let stoppedCount = 0;
    for (const [_taskId, job] of this.running.entries()) {
      if (String(job.accountId) === targetId) {
        job.aborted = true;
        job.requeue = requeue;
        stoppedCount += 1;
      }
    }
    this.driver.closeAccount(targetId);
    this.log('warn', `Đã tắt tài khoản ${targetId}: dừng ngay ${stoppedCount} luồng đang chạy.`);
    this._emitState();
    return stoppedCount;
  }

  async _autoQuotaRecheck() {
    const now = Date.now();
    // Skip background proxy TCP tests while HMA VPN is connected so proxies aren't falsely marked dead!
    const hmaSt = await this.hma.getStatus().catch(() => ({ connected: false }));
    if (!hmaSt.connected && this._countRunningByMode().hmaRunning === 0) {
      for (const p of this.store.listProxies()) {
        if (p.cooldown_until && Date.parse(p.cooldown_until) <= now) {
          const res = await this.testProxy(p.id).catch(() => ({ ok: false }));
          if (res.ok) {
            this.log('info', `[Proxy ${p.name}] Hết thời gian tạm khóa — đã mở lại (${res.latency_ms}ms).`);
          }
        }
      }
    }

    const allAccs = this.store.listAccounts();
    for (const acc of allAccs) {
      if (acc.cooldown_until && Date.parse(acc.cooldown_until) <= now) {
        const wasWeekly = /weekly/i.test(String(acc.cooldown_reason || acc.quota_text || ''));
        this.store.updateAccount(acc.id, {
          cooldown_until: null,
          cooldown_reason: '',
          consecutive_errors: 0,
          ...(wasWeekly ? { quota_exhausted: false, quota_percent: 0, quota_text: '0%', quota_reset: '' } : {}),
        });
        this.log('info', `[${acc.name}] Hết thời gian tạm nghỉ — tự động mở lại tài khoản.`);
      }
    }

    const settings = this.store.getSettings();
    const limit = Number(settings.quota_stop_percent) || 95;
    const locked = this.store
      .listAccounts()
      .filter((a) => {
        if (!a.enabled) return false;
        if (a.cooldown_until && Date.parse(a.cooldown_until) > now) return false;
        return a.quota_exhausted || (a.quota_percent || 0) >= limit;
      });
    for (const acc of locked) {
      if ((this.runningByAccount[acc.id] || 0) > 0) continue;
      await this.driver.checkQuota(acc).catch(() => {});
    }
  }

  _outputDirForTask(task) {
    const settings = this.store.getSettings();
    const base = settings.output_dir || this.store.defaultOutputDir;
    if (settings.subfolder_by_project !== false) {
      const proj = this.store.listProjects().find((p) => p.id === task.project_id);
      const folder = sanitizeFilename(proj?.name || `project_${task.project_id}`, 'project');
      const full = path.join(base, folder);
      fs.mkdirSync(full, { recursive: true });
      return full;
    }
    fs.mkdirSync(base, { recursive: true });
    return base;
  }

  async _dispatch() {
    if (this._dispatching || this._netSwitching || !this.queue.length) return;
    // Mandatory Supabase DB guard: block running tasks until DB URL & Key are configured
    const supaCfg = this.supabase.getConfig();
    if (this.store.getSettings().supabase_required !== false && (!supaCfg.url || !supaCfg.key)) {
      if (!this._supaWarned) {
        this._supaWarned = true;
        this.log('warn', '[Supabase] Bắt buộc nhập Supabase URL & Key trước khi chạy tác vụ.');
      }
      return;
    }
    this._supaWarned = false;
    this._dispatching = true;
    try {
      const settings = this.store.getSettings();
      const maxTotal = Math.max(1, Number(settings.total_threads) || 4);
      const maxAccs = Math.max(1, Number(settings.concurrent_accounts) || 2);
      const minAccountGapMs = Math.max(0, Number(settings.min_account_gap_seconds ?? 25)) * 1000;
      const hmaEnabled = this.store.isHmaAvailable();
      const accounts = this.store.listAccounts();

      let scanLimit = this.queue.length;
      let launchedThisTick = 0;
      // Launch at most 1 new task per dispatch tick (anti-rapid-fire smooth pacing!)
      while (this.queue.length > 0 && this.running.size < maxTotal && scanLimit > 0 && launchedThisTick < 1) {
        scanLimit -= 1;
        const taskId = this.queue[0];
        const task = this.store.getTask(taskId);
        if (!task) {
          this.queue.shift();
          continue;
        }

        const { proxyRunning, hmaRunning } = this._countRunningByMode();
        const activeAccIds = Object.keys(this.runningByAccount).filter((k) => this.runningByAccount[k] > 0);
        // Filter out accounts temporarily known to be leased by another machine
        const nowMs = Date.now();
        const isLocallyKnownLocked = (a) => {
          const skipUntil = this._remoteLockedUntil[a.id] || 0;
          if (skipUntil > nowMs) return true;
          if (a.locked_by && a.locked_by !== this.supabase.machineName && a.locked_until && Date.parse(a.locked_until) > nowMs) {
            return true;
          }
          return false;
        };
        const proxyAccounts = accounts.filter((a) => this.store.hasHealthyProxy(a) && !isLocallyKnownLocked(a));
        const hmaAccounts = hmaEnabled ? accounts.filter((a) => !this.store.hasHealthyProxy(a) && !isLocallyKnownLocked(a)) : [];

        // ---- WAVE 1: Healthy Proxy Accounts (HMA MUST BE OFF) ----
        let pickedAccount = null;
        let pickedMode = 'proxy';
        let pickedCursor = this.cursor;

        if (hmaRunning === 0 && proxyAccounts.length > 0) {
          const proxyPool =
            activeAccIds.length >= maxAccs
              ? proxyAccounts.filter((a) => activeAccIds.includes(a.id))
              : proxyAccounts;

          const pickRes = pickNextAccount({
            accounts: proxyPool,
            runningByAccount: this.runningByAccount,
            lastActivityByAccount: this.lastActivityByAccount,
            minAccountGapMs,
            taskType: task.type,
            quotaStopPercent: Number(settings.quota_stop_percent) || 95,
            mode: settings.schedule_mode || 'rotate',
            cursor: this.cursor,
            requireProxy: true,
            globalAccountThreads: settings.global_account_threads,
          });
          if (pickRes.account) {
            pickedAccount = pickRes.account;
            pickedCursor = pickRes.nextCursor;
            pickedMode = 'proxy';
          }
        }

        // ---- WAVE 2: HMA Canada Fallback Accounts (when no Proxy account is available) ----
        if (!pickedAccount && hmaEnabled && hmaAccounts.length > 0) {
          // Cap concurrent tasks sharing 1 HMA Canada IP at 2 max to prevent Meta IP rate-limit
          const hmaCap = Math.min(maxTotal, maxAccs, 2);
          const inHmaBackoff = this.hma.lastConnectFailureAt && Date.now() - this.hma.lastConnectFailureAt < 30000;
          if (!inHmaBackoff && hmaRunning < hmaCap) {
            const hmaPool =
              activeAccIds.length >= maxAccs
                ? hmaAccounts.filter((a) => activeAccIds.includes(a.id))
                : hmaAccounts;

            const pickHma = pickNextAccount({
              accounts: hmaPool,
              runningByAccount: this.runningByAccount,
              lastActivityByAccount: this.lastActivityByAccount,
              minAccountGapMs,
              taskType: task.type,
              quotaStopPercent: Number(settings.quota_stop_percent) || 95,
              mode: settings.schedule_mode || 'rotate',
              cursor: this.cursor,
              requireProxy: false,
              globalAccountThreads: settings.global_account_threads,
            });

            if (pickHma.account) {
              // If Proxy tasks are still running, wait for them to finish draining before turning on HMA!
              if (proxyRunning > 0) {
                if (this._drainNotice !== 'wait_proxy_drain') {
                  this._drainNotice = 'wait_proxy_drain';
                  this.log(
                    'info',
                    `[HMA Fallback] Thiếu proxy rảnh — đang chờ ${proxyRunning} luồng Proxy chạy nốt rồi tự bật 🍁 HMA Canada (tránh làm đứt Proxy toàn máy)…`
                  );
                }
                break;
              }
              pickedAccount = pickHma.account;
              pickedCursor = pickHma.nextCursor;
              pickedMode = 'hma';
            }
          }
        }

        if (!pickedAccount) {
          this._maybeAutoLoginOnShortage(accounts, settings, activeAccIds.length, maxAccs);
          this.queue.push(this.queue.shift());
          break;
        }

        // Execute clean network phase switch if needed before launching the job
        if (pickedMode === 'proxy') {
          const hmaSt = await this.hma.getStatus();
          if (hmaSt.connected || hmaSt.busy || this._netMode === 'hma') {
            this._netSwitching = true;
            const dis = await this.hma.ensureDisconnected({ reason: 'Chuyển pha về chạy Proxy' });
            this._netSwitching = false;
            if (!dis.ok) {
              this.log('error', `[HMA Arbitrator] Không thể tắt HMA để chạy Proxy: ${dis.error}`);
              break;
            }
          }
          this._netMode = 'proxy';
          this._drainNotice = '';
        } else {
          const rotateEvery = Math.max(1, Number(settings.hma_rotate_every_tasks) || 6);
          const needRotate = hmaRunning === 0 && this.hma.tasksSinceRotate >= rotateEvery;
          const hmaSt = await this.hma.getStatus();
          if (!hmaSt.connected || !hmaSt.isCanada || needRotate) {
            this._netSwitching = true;
            const conn = needRotate
              ? await this.hma.rotateCanadaIp()
              : await this.hma.connectCanada();
            this._netSwitching = false;
            if (!conn.ok) {
              if (conn.errorCode === 'licenseDeviceLimitReached' || conn.errorCode === 'dataLimitReached') {
                await this.reconcileHmaAvailability({ retries: 1, source: 'fatal_license_error' }).catch(() => {});
              }
              this.store.updateTask(task.id, {
                message: `Chờ HMA Canada (${conn.error})`,
              });
              this._emitState();
              break;
            }
          }
          this._netMode = 'hma';
          this.hma.tasksSinceRotate += 1;
          this._drainNotice = '';
        }

        // Atomic distributed lease claim on Supabase BEFORE launching job (0% multi-machine collision!)
        if (pickedAccount.email && this.supabase.getConfig().enabled) {
          const leaseSec = task.type === 'video' ? 480 : 240;
          const claim = await this.supabase.claimAccount(
            pickedAccount.email,
            leaseSec,
            this.store.getMaxAccountsPerProxy()
          );
          if (claim && claim.claimed === false) {
            const skipMs = claim.reason === 'locked_by_other' || claim.reason === 'proxy_full' ? 30000 : 120000;
            this._remoteLockedUntil[pickedAccount.id] = Date.now() + skipMs;
            if (claim.reason === 'locked_by_other' && claim.locked_by) {
              this.log('info', `[Supabase Lock] ${pickedAccount.name} đang được máy ${claim.locked_by} giữ — tự chọn TK khác.`);
            } else if (claim.reason === 'proxy_full') {
              this.log('info', `[Supabase Lock] Proxy của ${pickedAccount.name} đã đủ ngưỡng trên toàn hệ thống — tự chọn TK khác.`);
            } else if (claim.reason === 'cooldown' || claim.reason === 'quota_exhausted') {
              this.store.updateAccount(pickedAccount.id, {
                cooldown_until: claim.cooldown_until || pickedAccount.cooldown_until,
                cooldown_reason: claim.cooldown_reason || pickedAccount.cooldown_reason,
                quota_exhausted: claim.reason === 'quota_exhausted' ? true : pickedAccount.quota_exhausted,
              });
            }
            this.queue.push(this.queue.shift());
            continue;
          }
        }

        this.cursor = pickedCursor;
        this.queue.shift();
        this._startJob(task, pickedAccount, pickedMode);
        launchedThisTick += 1;
      }
    } finally {
      this._dispatching = false;
    }
  }

  _maybeAutoLoginOnShortage(accounts, settings, activeCount, maxAccs) {
    if (settings.auto_login_on_shortage === false) return;
    if (settings.login_mode === 'manual') return;
    if (this._batchLogin && this._batchLogin.active) return;
    if (activeCount >= maxAccs) return;
    const now = Date.now();
    if (now - (this._lastAutoLoginTriggerAt || 0) < 15000) return;

    // Login exactly as many reserve accounts as needed to fill concurrent_accounts (capped by queued+active tasks!)
    const usableLoggedIn = (accounts || []).filter((a) => {
      if (!a || a.enabled === false) return false;
      if (a.cookie_status !== 'ok') return false;
      if (a.quota_exhausted) return false;
      if (a.cooldown_until && Date.parse(a.cooldown_until) > now) return false;
      return true;
    }).length;
    const targetAccs = Math.min(maxAccs, this.queue.length + activeCount);
    const missing = targetAccs - usableLoggedIn;
    if (missing <= 0) return;

    const retryGapMs = 10 * 60 * 1000;
    const candidates = (accounts || [])
      .filter((a) => {
        if (!a || a.enabled === false) return false;
        if (a.cookie_status === 'ok') return false;
        if (a.cookie_status === 'checkpoint') return false;
        if (!a.email || !a.mailbox_url) return false;
        if (a.cooldown_until && Date.parse(a.cooldown_until) > now) return false;
        if (this._autoLoginTriedAt[a.id] && now - this._autoLoginTriedAt[a.id] < retryGapMs) return false;
        return true;
      })
      .sort((a, b) => {
        const aPx = this.store.hasHealthyProxy(a) ? 0 : 1;
        const bPx = this.store.hasHealthyProxy(b) ? 0 : 1;
        return aPx - bPx;
      })
      .slice(0, missing);

    if (!candidates.length) return;
    this._lastAutoLoginTriggerAt = now;
    for (const a of candidates) this._autoLoginTriedAt[a.id] = now;
    const entries = candidates.map((a) => ({
      accountId: a.id,
      email: a.email,
      mailbox_url: a.mailbox_url,
    }));
    const loginConc = Math.min(3, candidates.length);
    this.log(
      'info',
      `[Auto Login] Đang thiếu ${missing} TK để đạt ${targetAccs} luồng — tự động đăng nhập ${candidates.length} TK dự phòng (song song: ${loginConc}): ${candidates.map((a) => a.name).join(', ')}`
    );
    this.startBatchLogin(entries, { concurrency: loginConc, visible: false }).catch((err) => {
      this.log('warn', `[Auto Login] Không thể tự khởi động Batch Login: ${err?.message || err}`);
    });
  }

  _startJob(task, account, netMode = 'proxy') {
    const job = { accountId: account.id, netMode, aborted: false };
    this.running.set(task.id, job);
    this.runningByAccount[account.id] = (this.runningByAccount[account.id] || 0) + 1;
    this.lastActivityByAccount[account.id] = Date.now();

    this.store.updateTask(task.id, {
      status: 'running',
      account_id: account.id,
      progress: 5,
      message: `Đang chạy (${account.name}${netMode === 'hma' ? ' · 🍁 HMA CA' : ''})`,
      started_at: new Date().toISOString(),
      error: '',
    });
    this._emitState();

    this._runJob(task, account, job)
      .catch((err) => {
        const msg = err?.message || String(err);
        const settings = this.store.getSettings();
        const maxRetries = Math.max(0, Number(settings.retry_count ?? 2));
        const curTask = this.store.getTask(task.id);
        const attempts = (curTask?.attempts || 0) + 1;

        if (job.aborted) {
          const curAcc = this.store.getAccount(account.id);
          const hasOther = job.requeue && this.store.listAccounts().some(
            (a) =>
              a.id !== account.id &&
              a.enabled &&
              !a.quota_exhausted &&
              (!a.cooldown_until || Date.parse(a.cooldown_until) <= Date.now()) &&
              a.cookie_status !== 'logged_out' &&
              a.cookie_status !== 'invalid' &&
              a.cookie_status !== 'checkpoint'
          );
          if (hasOther) {
            this.store.updateTask(task.id, { status: 'wait', message: 'TK bị tắt → chuyển TK khác…' });
            this.log('warn', `[${account.name}] ${task.name}: tài khoản bị tắt → chuyển sang tài khoản khác`);
            this.queue.push(task.id);
          } else {
            this.store.updateTask(task.id, { status: 'stopped', message: 'Đã dừng', attempts });
            this.log('warn', `[${account.name}] ${task.name}: đã dừng`);
          }
          return;
        }

        // Automatic failover to another healthy account on quota / logout / detour / unsupported
        const now = Date.now();
        const isFailoverErr = Boolean(err?.failover) || /hết hạn mức|chưa đăng nhập|logged_out|ACCOUNT_DETOUR|QUOTA_EXHAUSTED/i.test(msg);
        const otherEligible = this.store.listAccounts().filter(
          (a) =>
            a.id !== account.id &&
            a.enabled &&
            !a.quota_exhausted &&
            (!a.cooldown_until || Date.parse(a.cooldown_until) <= now) &&
            a.cookie_status !== 'logged_out' &&
            a.cookie_status !== 'invalid' &&
            (typeof a.quota_percent !== 'number' || a.quota_percent < (Number(settings.quota_stop_percent) || 95))
        );

        if (!isFailoverErr) {
          if (account.proxy_id && /ERR_FAILED|ERR_PROXY|ERR_TUNNEL|ERR_TIMED_OUT|Failed to fetch|net::ERR_/i.test(msg)) {
            this.driver._reportProxyFailure(account, err).catch(() => {});
          }
          const isInternalUiErr = /Không tìm thấy ô đính kèm file|Không tìm thấy ô nhập prompt|Không tìm thấy nút gửi|Đã dừng bởi người dùng/i.test(msg);
          if (!isInternalUiErr) {
            const curAcc = this.store.getAccount(account.id);
            const consec = (curAcc?.consecutive_errors || 0) + 1;
            if (consec >= 3) {
              const until = new Date(now + 5 * 60 * 1000).toISOString();
              this.store.updateAccount(account.id, {
                consecutive_errors: 0,
                cooldown_until: until,
                cooldown_reason: 'Tạm nghỉ 5p (lỗi liên tiếp)',
              });
              this.log('warn', `[${account.name}] Lỗi liên tiếp ${consec} lần → tạm nghỉ 5 phút.`);
            } else {
              this.store.updateAccount(account.id, { consecutive_errors: consec });
            }
          }
        }

        if (isFailoverErr) {
          const failovers = (curTask?.failovers || 0) + 1;
          if (otherEligible.length > 0 && failovers <= Math.max(1, otherEligible.length)) {
            this.store.updateTask(task.id, {
              status: 'wait',
              failovers,
              error: msg,
              message: `Chuyển sang TK khác (${failovers})…`,
            });
            this.log('warn', `[${account.name}] ${task.name}: ${msg} → tự chuyển sang tài khoản khác (${failovers})`);
            this.queue.push(task.id);
            return;
          }
        }

        if (attempts <= maxRetries && !isFailoverErr) {
          this.store.updateTask(task.id, {
            status: 'wait',
            attempts,
            error: msg,
            message: `Thử lại ${attempts}/${maxRetries}…`,
          });
          this.log('warn', `[${account.name}] ${task.name} lỗi: ${msg} → xếp thử lại (${attempts}/${maxRetries})`);
          this.queue.push(task.id);
        } else {
          this.store.updateTask(task.id, {
            status: 'error',
            attempts,
            error: msg,
            message: msg,
            finished_at: new Date().toISOString(),
          });
          this.store.updateAccount(account.id, {
            stats_error: (account.stats_error || 0) + 1,
          });
          this.log('error', `[${account.name}] ${task.name} thất bại: ${msg}`);
        }
      })
      .finally(() => {
        this.running.delete(task.id);
        this.runningByAccount[account.id] = Math.max(0, (this.runningByAccount[account.id] || 1) - 1);
        this.lastActivityByAccount[account.id] = Date.now();
        // Release Supabase distributed lease immediately once this machine has no active task on the account
        if ((this.runningByAccount[account.id] || 0) === 0 && account.email) {
          this.supabase.releaseAccount(account.email).catch(() => {});
        }
        // Immediately close browser window if account is exhausted/cooldown/checkpoint or queue is empty to save RAM
        if ((this.runningByAccount[account.id] || 0) === 0) {
          const curAcc = this.store.getAccount(account.id);
          const isLimitedOrBad = curAcc && (
            curAcc.quota_exhausted ||
            curAcc.cookie_status === 'checkpoint' ||
            curAcc.cookie_status === 'logged_out' ||
            (curAcc.cooldown_until && Date.parse(curAcc.cooldown_until) > Date.now())
          );
          if (isLimitedOrBad || this.queue.length === 0) {
            this.driver.closeAccount(account.id);
          }
        }
        // Auto-disconnect HMA as soon as the queue finishes draining so the PC can run proxies freely
        if (
          this.running.size === 0 &&
          this.queue.length === 0 &&
          !this._batchLogin.active &&
          (this.hma.managedByRev || this._netMode === 'hma') &&
          this.store.getSettings().hma_auto_disconnect !== false
        ) {
          this.hma.ensureDisconnected({ reason: 'Hoàn tất hàng đợi HMA Fallback — mở lại Proxy cho toàn máy' })
            .then(() => {
              this._netMode = 'idle';
              this._emitState();
            })
            .catch(() => {});
        }
        this._emitState();
      });
  }

  async _runJob(task, account, job) {
    const settings = this.store.getSettings();
    const outDir = this._outputDirForTask(task);
    const refs = Array.isArray(task.refs) ? task.refs.filter((p) => p && fs.existsSync(p)) : [];
    const onProgress = (pct, message) => {
      this.store.updateTask(task.id, { progress: pct, message });
      this.emit('event', { type: 'task', data: this.store.getTask(task.id) });
    };

    let stepRefs = refs;
    let mainStep = 'main';
    let keyframeOut = null;

    if (task.type === 'video' && keyframeNeeded(settings.video_keyframe, refs.length)) {
      onProgress(15, 'Bước 1/2: Ghép ảnh khung đầu…');
      const kfPrompt = buildPromptForTask(task, settings, 'keyframe');
      const kfRes = await this.driver.generateOnce({
        account,
        task: { ...task, type: 'image', count: 1 },
        promptText: kfPrompt,
        refFiles: refs,
        step: 'keyframe',
        isAborted: () => job.aborted,
        onSlot: (s) => { job.slotId = s?.slotId; },
        onProgress: (p, m) => onProgress(Math.round(p * 0.45), `Khung đầu: ${m}`),
        outDir,
        ext: 'png',
      });
      keyframeOut = kfRes.outputs[0];
      stepRefs = [keyframeOut.path];
      mainStep = 'keyframe_video';
    }

    const promptText = buildPromptForTask(task, settings, mainStep);
    const res = await this.driver.generateOnce({
      account,
      task,
      promptText,
      refFiles: stepRefs,
      step: mainStep,
      isAborted: () => job.aborted,
      onSlot: (s) => { job.slotId = s?.slotId; },
      onProgress: (p, m) => onProgress(keyframeOut ? 45 + Math.round(p * 0.55) : p, m),
      outDir,
    });

    const outputs = keyframeOut ? [keyframeOut, ...res.outputs] : res.outputs;
    this.store.updateTask(task.id, {
      status: 'done',
      progress: 100,
      message: 'Hoàn thành',
      outputs,
      attempts: (task.attempts || 0) + 1,
      finished_at: new Date().toISOString(),
      error: '',
    });
    this.store.updateAccount(account.id, {
      stats_done: (account.stats_done || 0) + 1,
      consecutive_errors: 0,
      cooldown_until: null,
      cooldown_reason: '',
    });
    if (account.proxy_id) {
      const p = this.store.getProxy(account.proxy_id);
      if (p) {
        this.store.updateProxy(p.id, {
          ok_count: (p.ok_count || 0) + 1,
          fail_count: 0,
        });
      }
    }
    this.log('success', `[${account.name}] ${task.name} hoàn thành (${outputs.length} file)`);

    const delaySec = Math.max(0, Number(settings.delay_between_tasks) || 0);
    if (delaySec > 0) await sleep(delaySec * 1000);
  }

  async testProxy(proxyId, { skipHmaCheck = false } = {}) {
    const p = this.store.getProxy(proxyId);
    if (!p) return { ok: false, error: 'Proxy không tồn tại' };
    if (!skipHmaCheck) {
      const { hmaRunning } = this._countRunningByMode();
      if (hmaRunning > 0) {
        return {
          ok: false,
          skipped: true,
          error: 'Đang chạy tác vụ bằng HMA VPN — tạm hoãn test Proxy để tránh báo chết nhầm.',
        };
      }
      const hmaSt = await this.hma.getStatus();
      if (hmaSt.connected || hmaSt.busy) {
        if (this.store.getSettings().hma_auto_disconnect !== false) {
          const dis = await this.hma.ensureDisconnected({ reason: `Kiểm tra Proxy ${p.name}` });
          if (!dis.ok) {
            return { ok: false, skipped: true, error: 'HMA VPN đang bật nên toàn máy không test được Proxy.' };
          }
          this._netMode = 'idle';
        } else {
          return { ok: false, skipped: true, error: 'HMA VPN đang bật nên toàn máy không test được Proxy — hãy ngắt HMA trước.' };
        }
      }
    }
    const started = Date.now();
    try {
      const net = require('net');
      await new Promise((resolve, reject) => {
        const sock = net.createConnection({ host: p.host, port: p.port });
        const to = setTimeout(() => { sock.destroy(); reject(new Error('Timeout')); }, 6000);
        sock.on('connect', () => { clearTimeout(to); sock.destroy(); resolve(); });
        sock.on('error', (e) => { clearTimeout(to); reject(e); });
      });
      const latency = Date.now() - started;
      this.store.updateProxy(proxyId, {
        status: 'ok',
        ok_count: (p.ok_count || 0) + 1,
        fail_count: 0,
        cooldown_until: null,
        cooldown_reason: '',
        latency_ms: latency,
        checked_at: new Date().toISOString(),
      });
      return { ok: true, latency_ms: latency };
    } catch (err) {
      this.store.updateProxy(proxyId, {
        status: 'dead',
        total_errors: (p.total_errors || 0) + 1,
        fail_count: (p.fail_count || 0) + 1,
        latency_ms: null,
        checked_at: new Date().toISOString(),
      });
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async testAllProxies() {
    const { hmaRunning } = this._countRunningByMode();
    if (hmaRunning > 0) {
      return {
        ok: false,
        error: `Đang có ${hmaRunning} tác vụ chạy qua HMA Canada — hãy chờ xong hoặc ngắt HMA trước khi kiểm tra Proxy (vì bật HMA toàn máy không chạy được Proxy).`,
      };
    }
    const hmaSt = await this.hma.getStatus();
    if (hmaSt.connected || hmaSt.busy) {
      const dis = await this.hma.ensureDisconnected({ reason: 'Kiểm tra tất cả Proxy' });
      if (!dis.ok) {
        return { ok: false, error: dis.error || 'Không thể tắt HMA VPN trước khi test Proxy.' };
      }
      this._netMode = 'idle';
    }
    const proxies = this.store.listProxies();
    const results = await Promise.all(proxies.map((p) => this.testProxy(p.id, { skipHmaCheck: true })));
    return { ok: true, tested: results.length, alive: results.filter((r) => r.ok).length };
  }

  async mergeVideos({ projectId, taskIds = [], name = '' }) {
    if (this._mergeActive) {
      throw new Error('Đang có một tiến trình ghép video khác chạy.');
    }
    const settings = this.store.getSettings();
    const ffmpeg = settings.ffmpeg_path || 'ffmpeg';
    const tasks = (taskIds.length ? taskIds.map((id) => this.store.getTask(id)) : this.store.listTasks({ projectId }))
      .filter((t) => t && t.type === 'video' && t.status === 'done' && Array.isArray(t.outputs))
      .sort((a, b) => (a.stt || 0) - (b.stt || 0));

    const clips = [];
    for (const t of tasks) {
      const vid = t.outputs.find((o) => o && o.type === 'video' && fs.existsSync(o.path));
      if (vid) clips.push(vid.path);
    }
    if (clips.length < 2) {
      throw new Error('Cần ít nhất 2 clip video đã hoàn thành để ghép.');
    }

    const baseDir = settings.output_dir || this.store.defaultOutputDir;
    const outPath = uniqueOutputPath(baseDir, name || `merged_project_${projectId || 1}`, 'mp4');
    const listFile = path.join(os.tmpdir(), `muse-merge-${Date.now()}.txt`);
    fs.writeFileSync(
      listFile,
      clips.map((c) => `file '${c.replace(/'/g, "'\\''")}'`).join('\n'),
      'utf8'
    );

    this._mergeActive = { outPath, count: clips.length, startedAt: Date.now() };
    this._emitState();

    try {
      await new Promise((resolve, reject) => {
        execFile(
          ffmpeg,
          ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', outPath],
          { windowsHide: true, timeout: 600000 },
          (err, _stdout, stderr) => {
            if (err) {
              execFile(
                ffmpeg,
                [
                  '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
                  '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19',
                  '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outPath,
                ],
                { windowsHide: true, timeout: 900000 },
                (err2, _so2, se2) => {
                  if (err2) return reject(new Error(se2 || stderr || err2.message));
                  resolve();
                }
              );
              return;
            }
            resolve();
          }
        );
      });

      const stat = fs.statSync(outPath);
      const record = this.store.addMerge({
        project_id: Number(projectId || 1),
        name: path.basename(outPath),
        path: outPath,
        task_ids: tasks.map((t) => t.id),
        clips: clips.length,
        size: stat.size,
      });
      this.log('success', `Đã ghép ${clips.length} video → ${path.basename(outPath)}`);
      return record;
    } finally {
      this._mergeActive = null;
      try { fs.unlinkSync(listFile); } catch {}
      this._emitState();
    }
  }
  /**
   * Pick a logged-in Muse account for text/code sub-agent chat.
   * Explicitly INCLUDES video-weekly-limited accounts since Muse chat remains usable!
   */
  _pickChatAccount(excludeIds = new Set()) {
    const accounts = this.store.listAccounts().filter((a) => {
      if (!a || a.enabled === false) return false;
      if (a.cookie_status !== 'ok') return false;
      if (excludeIds.has(a.id)) return false;
      if (this._chatBusyAccounts && this._chatBusyAccounts.has(a.id)) return false;
      return true;
    });
    if (!accounts.length) return null;
    // Strict tier priority:
    //  Tier 0: healthy proxy + video-weekly-limited (best sub-agent worker, saves fresh video accounts!)
    //  Tier 1: healthy proxy + fresh
    //  Tier 2: no healthy proxy fallback
    const tierOf = (a) => {
      const hasPx = this.store.hasHealthyProxy(a);
      if (hasPx && a.quota_exhausted) return 0;
      if (hasPx) return 1;
      return 2;
    };
    const bestTier = Math.min(...accounts.map(tierOf));
    const pool = accounts.filter((a) => tierOf(a) === bestTier);
    this._chatCursor = (Number(this._chatCursor) || 0) % pool.length;
    const picked = pool[this._chatCursor];
    this._chatCursor = (this._chatCursor + 1) % pool.length;
    return picked;
  }

  async runChat({ prompt, model = 'muse-subagent', timeoutSec = 120, maxFailover = 3 } = {}) {
    if (!this._chatBusyAccounts) this._chatBusyAccounts = new Set();
    const tried = new Set();
    let lastErr = null;
    const attempts = Math.max(1, Math.min(5, Number(maxFailover) || 3));
    for (let i = 0; i < attempts; i += 1) {
      const acc = this._pickChatAccount(tried);
      if (!acc) {
        if (!lastErr) throw new Error('Không còn tài khoản Muse nào đã đăng nhập (cookie OK) khả dụng cho chat sub-agent.');
        break;
      }
      tried.add(acc.id);
      this._chatBusyAccounts.add(acc.id);
      try {
        this.log('info', `[Sub-Agent · ${model}] Giao tác vụ cho ${acc.name} (${acc.quota_exhausted ? 'TK limit video → tận dụng chat' : 'TK sẵn sàng'})`);
        const res = await this.driver.chat(acc, { prompt, timeoutSec, closeAfterChat: true });
        return { ...res, model };
      } catch (err) {
        lastErr = err;
        this.log('warn', `[Sub-Agent · ${model}] ${acc.name} lỗi: ${err?.message || err} → chuyển TK khác.`);
      } finally {
        this._chatBusyAccounts.delete(acc.id);
      }
    }
    throw lastErr || new Error('Tất cả tài khoản sub-agent đều lỗi.');
  }

  async delegateSubagents({ tasks = [], maxConcurrency = 3, timeoutSec = 120, model = 'muse-subagent' } = {}) {
    const list = (Array.isArray(tasks) ? tasks : []).filter((t) => t && String(t.prompt || '').trim());
    if (!list.length) return { ok: true, total: 0, succeeded: 0, failed: 0, results: [] };
    const workers = Math.max(1, Math.min(8, Number(maxConcurrency) || 3));
    const results = new Array(list.length);
    let idx = 0;
    let succeeded = 0;
    let failed = 0;

    await Promise.all(
      Array.from({ length: Math.min(workers, list.length) }, async () => {
        while (idx < list.length) {
          const cur = idx;
          idx += 1;
          const t = list[cur];
          const rolePrefix = t.role ? `[Role: ${t.role}]\n` : '';
          try {
            const out = await this.runChat({
              prompt: rolePrefix + String(t.prompt).trim(),
              model: t.model || model,
              timeoutSec: Number(t.timeoutSec) || timeoutSec,
            });
            results[cur] = {
              id: t.id || `sub_${cur + 1}`,
              role: t.role || 'Muse Worker',
              ok: true,
              account: out.accountName,
              text: out.text,
              elapsedMs: out.elapsedMs,
            };
            succeeded += 1;
          } catch (err) {
            results[cur] = {
              id: t.id || `sub_${cur + 1}`,
              role: t.role || 'Muse Worker',
              ok: false,
              error: err?.message || String(err),
            };
            failed += 1;
          }
        }
      })
    );
    return { ok: true, total: list.length, succeeded, failed, results };
  }

  /**
   * ReAct / MCP Bridge sub-agent loop: gives a logged-in Muse worker safe local tools
   * (list_dir, read_file, grep_search, optional write_file/edit_file/run_ps) inside `cwd`.
   */
  async runSubagentLoop({
    task,
    cwd,
    maxSteps = 8,
    allowWrite = false,
    allowShell = false,
    timeoutSec = 90,
  } = {}) {
    const taskStr = String(task || '').trim();
    if (!taskStr) throw new Error('Thiếu mô tả task.');
    const rootCwd = cwd || process.cwd();
    const stepsLimit = Math.max(1, Math.min(20, Number(maxSteps) || 8));
    if (!this._chatBusyAccounts) this._chatBusyAccounts = new Set();

    const acc = this._pickChatAccount();
    if (!acc) throw new Error('Không còn tài khoản Muse nào đã đăng nhập (cookie OK) khả dụng.');
    this._chatBusyAccounts.add(acc.id);
    const trace = [];
    const startedAt = Date.now();
    let session = null;

    try {
      this.log('info', `[Sub-Agent MCP] Khởi tạo ${acc.name} (${acc.quota_exhausted ? 'TK limit video → chat worker' : 'TK sẵn sàng'}) tại ${rootCwd}`);
      session = await this.driver.openChatSession(acc);
      let nextPrompt = buildAgentSystemPrompt({
        cwd: rootCwd,
        task: taskStr,
        allowWrite: Boolean(allowWrite),
        allowShell: Boolean(allowShell),
        maxSteps: stepsLimit,
      });

      for (let step = 1; step <= stepsLimit; step += 1) {
        const reply = await session.send(nextPrompt, timeoutSec);
        const action = parseAgentAction(reply);
        if (!action) {
          if (step === 1) {
            trace.push({ step, kind: 'format_nudge', raw: reply.slice(0, 300) });
            nextPrompt = 'Please reply strictly with ONE JSON object: {"tool":"...","args":{...}} or {"done":true,"answer":"..."}.';
            continue;
          }
          trace.push({ step, kind: 'final_text', raw: reply.slice(0, 400) });
          return {
            ok: true,
            account: acc.name,
            steps: step,
            elapsedMs: Date.now() - startedAt,
            trace,
            answer: reply,
          };
        }
        if (action.type === 'done') {
          trace.push({ step, kind: 'done' });
          this.log('success', `[Sub-Agent MCP] ${acc.name} hoàn tất sau ${step} bước (${Date.now() - startedAt}ms).`);
          return {
            ok: true,
            account: acc.name,
            steps: step,
            elapsedMs: Date.now() - startedAt,
            trace,
            answer: action.answer,
          };
        }
        const toolResult = await executeLocalTool({
          tool: action.tool,
          args: action.args,
          cwd: rootCwd,
          allowWrite: Boolean(allowWrite),
          allowShell: Boolean(allowShell),
        });
        this.log('info', `[Sub-Agent MCP · ${acc.name}] Bước ${step}/${stepsLimit}: ${action.tool}(${JSON.stringify(action.args).slice(0, 80)})`);
        trace.push({
          step,
          kind: 'tool',
          tool: action.tool,
          args: action.args,
          resultPreview: String(toolResult).slice(0, 400),
        });
        nextPrompt = `[Tool Result: ${action.tool}]\n${toolResult}\n\nRespond with ONLY ONE JSON object (next tool call or {"done":true,"answer":"..."}).`;
      }

      return {
        ok: true,
        account: acc.name,
        steps: stepsLimit,
        partial: true,
        elapsedMs: Date.now() - startedAt,
        trace,
        answer: `Đã chạy tối đa ${stepsLimit} bước tool. Xem trace để biết chi tiết.`,
      };
    } finally {
      if (session) session.close();
      this._chatBusyAccounts.delete(acc.id);
    }
  }
}

module.exports = { MuseEngine };
