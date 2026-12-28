'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DEFAULT_SETTINGS } = require('./muse-logic');
const { detectHmaInstallation } = require('./hma-manager');

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix = '') {
  return `${prefix}${crypto.randomBytes(6).toString('hex')}`;
}

class MuseStore {
  constructor(dataDir, { hmaInstalled = null, hmaLicensed = null } = {}) {
    this.dataDir = dataDir;
    this._hmaInstalledOverride = typeof hmaInstalled === 'boolean' ? hmaInstalled : null;
    this._hmaLicensedOverride =
      typeof hmaLicensed === 'boolean'
        ? hmaLicensed
        : (typeof hmaInstalled === 'boolean' ? hmaInstalled : null);
    this._runtimeHmaState = {
      checked: false,
      installed: false,
      licenseValid: false,
      usable: false,
      licenseReason: '',
    };
    this.dbFile = path.join(dataDir, 'muse-studio.json');
    this.refsDir = path.join(dataDir, 'refs');
    this.defaultOutputDir = path.join(dataDir, 'output');
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.refsDir, { recursive: true });
    fs.mkdirSync(this.defaultOutputDir, { recursive: true });
    this._saveTimer = null;
    this.data = this._load();
  }

  _empty() {
    return {
      version: 1,
      seq: { project: 0, task: 0, account: 0, proxy: 0, merge: 0 },
      settings: { ...DEFAULT_SETTINGS, output_dir: this.defaultOutputDir },
      projects: [],
      tasks: [],
      task_threads: [],
      accounts: [],
      proxies: [],
      merges: [],
    };
  }

  _load() {
    try {
      if (fs.existsSync(this.dbFile)) {
        const raw = JSON.parse(fs.readFileSync(this.dbFile, 'utf8'));
        const base = this._empty();
        return {
          ...base,
          ...raw,
          seq: { ...base.seq, ...(raw.seq || {}) },
          settings: {
            ...base.settings,
            ...(raw.settings || {}),
            app_url:
              !raw.settings?.app_url || raw.settings.app_url === 'https://www.meta.ai/'
                ? base.settings.app_url
                : raw.settings.app_url,
            output_dir: raw.settings?.output_dir || this.defaultOutputDir,
          },
          projects: Array.isArray(raw.projects) ? raw.projects : [],
          tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
          task_threads: Array.isArray(raw.task_threads) ? raw.task_threads : [],
          accounts: Array.isArray(raw.accounts) ? raw.accounts : [],
          proxies: Array.isArray(raw.proxies) ? raw.proxies : [],
          merges: Array.isArray(raw.merges) ? raw.merges : [],
        };
      }
    } catch {
      // Fall back to fresh store if corrupted.
    }
    const fresh = this._empty();
    const def = {
      id: 1,
      name: 'Dự án mặc định',
      created_at: nowIso(),
    };
    fresh.seq.project = 1;
    fresh.projects.push(def);
    this.data = fresh;
    this.saveSync();
    return fresh;
  }

  save() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveSync();
    }, 150);
  }

  saveSync() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.dbFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.dbFile);
    } catch {
      // Swallow transient rename lock errors on Windows.
    }
  }

  ensureDefaultProject() {
    if (!this.data.projects.length) {
      this.data.seq.project += 1;
      const p = { id: this.data.seq.project, name: 'Dự án mặc định', created_at: nowIso() };
      this.data.projects.push(p);
      this.save();
    }
    return this.data.projects[0];
  }

  // ---- Settings ----
  getSettings() {
    return { ...this.data.settings };
  }

  updateSettings(partial = {}) {
    const allowed = Object.keys(DEFAULT_SETTINGS);
    for (const k of allowed) {
      if (k in partial && partial[k] !== undefined) {
        this.data.settings[k] = partial[k];
      }
    }
    // Keep app_url locked to HTTPS Muse/Meta AI origin for safety
    if (!String(this.data.settings.app_url || '').startsWith('https://')) {
      this.data.settings.app_url = DEFAULT_SETTINGS.app_url;
    }
    this.save();
    return this.getSettings();
  }

  // ---- Projects ----
  listProjects() {
    this.ensureDefaultProject();
    return this.data.projects.map((p) => {
      const tasks = this.data.tasks.filter((t) => t.project_id === p.id);
      return {
        ...p,
        stats: {
          total: tasks.length,
          wait: tasks.filter((t) => t.status === 'wait').length,
          running: tasks.filter((t) => t.status === 'running').length,
          done: tasks.filter((t) => t.status === 'done').length,
          error: tasks.filter((t) => t.status === 'error' || t.status === 'stopped').length,
        },
      };
    });
  }

  createProject(name) {
    const maxProjId = this.data.projects.reduce((m, x) => Math.max(m, Number(x.id) || 0), 0);
    const maxTaskProjId = this.data.tasks.reduce((m, t) => Math.max(m, Number(t.project_id) || 0), 0);
    this.data.seq.project = Math.max(Number(this.data.seq.project) || 0, maxProjId, maxTaskProjId) + 1;
    const p = {
      id: this.data.seq.project,
      name: String(name || `Dự án ${this.data.seq.project}`).trim(),
      created_at: nowIso(),
    };
    this.data.projects.push(p);
    this.save();
    return p;
  }

  renameProject(id, name) {
    const p = this.data.projects.find((x) => x.id === Number(id));
    if (!p) return null;
    p.name = String(name || p.name).trim();
    this.save();
    return p;
  }

  deleteProject(id) {
    const numId = Number(id);
    const idx = this.data.projects.findIndex((x) => x.id === numId);
    if (idx < 0) return false;
    this.data.projects.splice(idx, 1);
    this.data.tasks = this.data.tasks.filter((t) => t.project_id !== numId);
    this.ensureDefaultProject();
    this.save();
    return true;
  }

  // ---- Tasks ----
  listTasks({ projectId, status, search } = {}) {
    let list = [...this.data.tasks];
    if (projectId) list = list.filter((t) => t.project_id === Number(projectId));
    if (status && status !== 'all') {
      if (status === 'error') list = list.filter((t) => t.status === 'error' || t.status === 'stopped');
      else list = list.filter((t) => t.status === status);
    }
    if (search) {
      const q = String(search).toLowerCase();
      list = list.filter(
        (t) =>
          String(t.name || '').toLowerCase().includes(q) ||
          String(t.prompt || '').toLowerCase().includes(q)
      );
    }
    list.sort((a, b) => (a.stt || 0) - (b.stt || 0) || a.id - b.id);
    return list;
  }

  getTask(id) {
    return this.data.tasks.find((t) => t.id === Number(id)) || null;
  }

  addTasks(items = []) {
    const created = [];
    for (const item of items) {
      const projectId = Number(item.project_id || this.ensureDefaultProject().id);
      const existing = this.data.tasks.filter((t) => t.project_id === projectId);
      const nextStt = existing.reduce((m, t) => Math.max(m, Number(t.stt) || 0), 0) + 1;
      this.data.seq.task += 1;
      const t = {
        id: this.data.seq.task,
        project_id: projectId,
        stt: Number(item.stt) || nextStt,
        name: String(item.name || `${item.type === 'video' ? 'video' : 'image'}_${String(nextStt).padStart(3, '0')}`).trim(),
        type: item.type === 'video' ? 'video' : 'image',
        prompt: String(item.prompt || '').trim(),
        ratio: String(item.ratio || '16:9'),
        count: item.type === 'video' ? 1 : Math.min(4, Math.max(1, Number(item.count) || 1)),
        refs: Array.isArray(item.refs) ? item.refs : [],
        status: 'wait',
        progress: 0,
        message: 'Chờ chạy',
        account_id: null,
        thread_url: '',
        outputs: [],
        error: '',
        attempts: 0,
        created_at: nowIso(),
        updated_at: nowIso(),
        started_at: null,
        finished_at: null,
      };
      this.data.tasks.push(t);
      created.push(t);
    }
    this.save();
    return created;
  }

  updateTask(id, patch = {}) {
    const t = this.getTask(id);
    if (!t) return null;
    Object.assign(t, patch, { updated_at: nowIso() });
    this.save();
    return t;
  }

  recordThread(taskId, url, accountId) {
    if (!url) return;
    this.data.task_threads.push({
      task_id: Number(taskId),
      url: String(url),
      account_id: accountId || null,
      created_at: nowIso(),
    });
    if (this.data.task_threads.length > 5000) {
      this.data.task_threads.splice(0, this.data.task_threads.length - 5000);
    }
    this.save();
  }

  renumberProject(projectId) {
    const list = this.listTasks({ projectId });
    list.forEach((t, i) => {
      t.stt = i + 1;
      t.updated_at = nowIso();
    });
    this.save();
    return list;
  }

  deleteTasks(ids = []) {
    const set = new Set(ids.map(Number));
    const before = this.data.tasks.length;
    this.data.tasks = this.data.tasks.filter((t) => !set.has(t.id));
    this.save();
    return before - this.data.tasks.length;
  }

  // ---- Accounts ----
  listAccounts() {
    return [...this.data.accounts].sort((a, b) => (a.stt || 0) - (b.stt || 0));
  }

  getAccount(id) {
    return this.data.accounts.find((a) => a.id === String(id)) || null;
  }

  addAccount(input = {}) {
    const emailClean = String(input.email || '').trim();
    if (emailClean) {
      const dup = this.data.accounts.find((a) => String(a.email || '').trim().toLowerCase() === emailClean.toLowerCase());
      if (dup) {
        return { duplicate: true, account: dup };
      }
    }
    const requireProxy = this.getSettings().require_proxy !== false;
    const hmaAvail = this.isHmaAvailable();
    const maxPerProxy = this.getMaxAccountsPerProxy();
    const assignedProxyId = input.proxy_id || (this.pickBestHealthyProxy(null, maxPerProxy)?.id || null);
    if (requireProxy && !assignedProxyId && !hmaAvail) {
      let reason = 'Không có proxy khả dụng (và HMA Fallback đang tắt) — hãy thêm proxy hoặc bật HMA Canada Fallback trong Cài đặt.';
      if (!this.isHmaInstalled()) {
        reason = 'Máy chưa cài đặt HMA VPN và hiện không có proxy khả dụng nào — hãy thêm ít nhất 1 proxy.';
      } else if (!this.isHmaLicensed()) {
        reason = 'Ứng dụng HMA trên máy chưa có License hợp lệ và hiện không có proxy khả dụng nào — hãy kích hoạt License HMA hoặc thêm proxy.';
      }
      throw new Error(reason);
    }
    this.data.seq.account += 1;
    const stt = this.data.seq.account;
    const id = input.id || `acc_${stt}_${makeId()}`;
    const acc = {
      id,
      stt,
      name: String(input.name || `Tài khoản ${stt}`).trim(),
      email: emailClean,
      mailbox_url: String(input.mailbox_url || '').trim(),
      note: String(input.note || '').trim(),
      enabled: input.enabled !== false,
      threads: Math.max(1, Math.min(50, Number(input.threads ?? input.img_threads ?? input.vid_threads) || 1)),
      img_threads: Math.max(1, Math.min(50, Number(input.threads ?? input.img_threads) || 1)),
      vid_threads: Math.max(1, Math.min(50, Number(input.threads ?? input.vid_threads) || 1)),
      proxy_id: assignedProxyId,
      cookie_status: 'unknown', // unknown | ok | invalid | logged_out
      cookie_count: 0,
      cookie_checked_at: null,
      quota_percent: 0,
      quota_reset: '',
      quota_text: '',
      quota_checked_at: null,
      quota_exhausted: false,
      consecutive_errors: 0,
      cooldown_until: null,
      cooldown_reason: '',
      stats_done: 0,
      stats_error: 0,
      partition: `persist:muse_${id}`,
      created_at: nowIso(),
    };
    this.data.accounts.push(acc);
    this.save();
    if (this._onAccountChange) this._onAccountChange(acc.id);
    return acc;
  }

  updateAccount(id, patch = {}) {
    const a = this.getAccount(id);
    if (!a) return null;
    const allowed = [
      'name', 'email', 'mailbox_url', 'note', 'enabled', 'threads', 'img_threads', 'vid_threads', 'proxy_id',
      'cookie_status', 'cookie_count', 'cookie_checked_at',
      'quota_percent', 'quota_reset', 'quota_text', 'quota_checked_at', 'quota_exhausted',
      'consecutive_errors', 'cooldown_until', 'cooldown_reason',
      'stats_done', 'stats_error',
    ];
    for (const k of allowed) {
      if (k in patch && patch[k] !== undefined) a[k] = patch[k];
    }
    if ('threads' in patch || 'img_threads' in patch || 'vid_threads' in patch) {
      const t = Math.max(1, Math.min(50, Number(patch.threads ?? patch.img_threads ?? patch.vid_threads) || a.threads || 1));
      a.threads = t;
      a.img_threads = t;
      a.vid_threads = t;
    }
    if (patch.enabled === true && !('cooldown_until' in patch)) {
      a.cooldown_until = null;
      a.cooldown_reason = '';
      a.consecutive_errors = 0;
    }
    this.save();
    if (this._onAccountChange) this._onAccountChange(a.id);
    // If an account was disabled or invalidated, reclaim its proxy slot for waiting HMA-fallback accounts
    if (patch.enabled === false || patch.cookie_status === 'checkpoint' || patch.cookie_status === 'invalid') {
      if (patch.cookie_status === 'checkpoint' && a.proxy_id) {
        a.proxy_id = null;
        this.save();
      }
      this.backfillFreeProxySlots();
    } else if (patch.enabled === true && !a.proxy_id) {
      this.backfillFreeProxySlots();
    }
    return a;
  }

  deleteAccount(id) {
    const idx = this.data.accounts.findIndex((a) => a.id === String(id));
    if (idx < 0) return false;
    const [removed] = this.data.accounts.splice(idx, 1);
    this.save();
    if (removed && removed.email && this._onAccountDelete) this._onAccountDelete(removed.email);
    if (removed && removed.proxy_id) {
      this.backfillFreeProxySlots();
    }
    return removed || true;
  }

  // ---- Proxies ----
  listProxies() {
    const usage = {};
    const activeUsage = {};
    for (const a of this.data.accounts) {
      if (a.proxy_id) {
        usage[a.proxy_id] = (usage[a.proxy_id] || 0) + 1;
        if (this.isAccountOccupyingProxy(a)) {
          activeUsage[a.proxy_id] = (activeUsage[a.proxy_id] || 0) + 1;
        }
      }
    }
    return this.data.proxies.map((p) => {
      const score = this.computeProxyHealth(p);
      const grade = p.status === 'dead' ? 'Chết' : (p.status === 'cooldown' ? 'Tạm khóa' : (score >= 80 ? 'Tốt' : (score >= 50 ? 'Trung bình' : 'Yếu')));
      return {
        ...p,
        has_auth: Boolean(p.username),
        used_by: activeUsage[p.id] ?? (usage[p.id] || 0),
        total_bound: usage[p.id] || 0,
        ok_count: p.ok_count || 0,
        total_errors: p.total_errors || 0,
        fail_count: p.fail_count || 0,
        checkpoint_count: p.checkpoint_count || 0,
        reassigned_count: p.reassigned_count || 0,
        health_score: score,
        health_grade: grade,
      };
    });
  }

  computeProxyHealth(p) {
    if (!p) return 0;
    if (p.status === 'dead') return 0;
    let score = 100;
    score -= (p.fail_count || 0) * 15;
    score -= Math.min(30, (p.total_errors || 0) * 4);
    if (typeof p.latency_ms === 'number') {
      if (p.latency_ms > 3000) score -= 20;
      else if (p.latency_ms > 1500) score -= 10;
    }
    score += Math.min(10, Math.floor((p.ok_count || 0) / 2));
    if (p.status === 'cooldown') score = Math.min(score, 35);
    return Math.max(0, Math.min(100, Math.round(score)));
  }

  getProxy(id) {
    return this.data.proxies.find((p) => p.id === String(id)) || null;
  }

  addProxy(parsed) {
    if (!parsed) return null;
    const dup = this.data.proxies.find(
      (x) => String(x.host || '').toLowerCase() === String(parsed.host || '').toLowerCase() && Number(x.port) === Number(parsed.port)
    );
    if (dup) return null;
    this.data.seq.proxy += 1;
    const p = {
      id: `px_${this.data.seq.proxy}_${makeId()}`,
      name: parsed.name,
      raw: parsed.raw,
      scheme: parsed.scheme,
      host: parsed.host,
      port: parsed.port,
      username: parsed.username || '',
      password: parsed.password || '',
      proxyRules: parsed.proxyRules,
      status: 'untested', // untested | ok | dead | cooldown
      ok_count: 0,
      total_errors: 0,
      fail_count: 0,
      reassigned_count: 0,
      cooldown_until: null,
      cooldown_reason: '',
      ip: '',
      latency_ms: null,
      checked_at: null,
    };
    this.data.proxies.push(p);
    this.save();
    if (this._onProxyChange) this._onProxyChange(p.id);
    return p;
  }

  getMaxAccountsPerProxy() {
    return Math.max(1, Math.min(20, Number(this.getSettings().max_accounts_per_proxy) || 2));
  }

  setRuntimeHmaStatus(st = {}) {
    this._runtimeHmaState = {
      checked: true,
      installed: Boolean(st.installed),
      licenseValid: Boolean(st.licenseValid),
      usable: Boolean(st.installed && st.licenseValid),
      licenseReason: String(st.licenseReason || ''),
    };
  }

  isHmaInstalled() {
    if (typeof this._hmaInstalledOverride === 'boolean') return this._hmaInstalledOverride;
    const diskInstalled = detectHmaInstallation().installed;
    if (this._runtimeHmaState.checked) {
      return diskInstalled && Boolean(this._runtimeHmaState.installed);
    }
    return diskInstalled;
  }

  isHmaLicensed() {
    if (typeof this._hmaLicensedOverride === 'boolean') return this._hmaLicensedOverride;
    if (!this.isHmaInstalled()) return false;
    return this._runtimeHmaState.checked ? Boolean(this._runtimeHmaState.licenseValid) : false;
  }

  isHmaUsable() {
    return this.isHmaInstalled() && this.isHmaLicensed();
  }

  isHmaFallbackEnabled() {
    return this.getSettings().hma_fallback_enabled !== false;
  }

  /**
   * True ONLY when HMA Fallback is enabled in Settings, HMA VPN is installed on this PC,
   * AND HMA has an active valid License (`licenseInfo.status === 'valid'`).
   */
  isHmaAvailable() {
    return this.isHmaFallbackEnabled() && this.isHmaUsable();
  }

  /**
   * Dead, checkpointed, or disabled accounts do NOT consume active proxy slots.
   */
  isAccountOccupyingProxy(acc) {
    if (!acc || acc.enabled === false) return false;
    if (acc.cookie_status === 'checkpoint' || acc.cookie_status === 'invalid') return false;
    return true;
  }

  hasHealthyProxy(accOrId) {
    const acc = typeof accOrId === 'object' ? accOrId : this.getAccount(accOrId);
    if (!acc || !acc.proxy_id) return false;
    const p = this.getProxy(acc.proxy_id);
    if (!p || p.status === 'dead') return false;
    if (p.cooldown_until && Date.parse(p.cooldown_until) > Date.now()) return false;
    return true;
  }

  /**
   * Pick the least-loaded healthy proxy:
   *  - Only counts live/enabled non-checkpointed accounts towards `maxPerProxy` (default 2).
   *  - Always prefers proxies under `maxPerProxy` first.
   *  - When all healthy proxies have reached `maxPerProxy`:
   *      * If HMA is installed & enabled (`isHmaAvailable() === true`): returns `null` so extra accounts
   *        NEVER pile onto surviving proxies and instead fall back cleanly to HMA Canada.
   *      * If this machine does NOT have HMA installed (or HMA Fallback is OFF): gracefully falls back to
   *        the least-loaded healthy proxy (`healthy[0]`) so `2 TK/proxy` default NEVER breaks machines without HMA!
   */
  pickBestHealthyProxy(excludeProxyId = null, maxPerProxy = null) {
    const cap = Math.max(1, Number(maxPerProxy ?? this.getMaxAccountsPerProxy()) || 2);
    const now = Date.now();
    const usage = {};
    for (const a of this.data.accounts) {
      if (a.proxy_id && this.isAccountOccupyingProxy(a)) {
        usage[a.proxy_id] = (usage[a.proxy_id] || 0) + 1;
      }
    }
    const healthy = this.data.proxies
      .filter((p) => {
        if (!p || p.id === excludeProxyId) return false;
        if (p.status === 'dead') return false;
        if (p.cooldown_until && Date.parse(p.cooldown_until) > now) return false;
        return true;
      })
      .sort((a, b) => {
        const ua = usage[a.id] || 0;
        const ub = usage[b.id] || 0;
        if (ua !== ub) return ua - ub;
        return this.computeProxyHealth(b) - this.computeProxyHealth(a);
      });
    const underCap = healthy.filter((p) => (usage[p.id] || 0) < cap);
    if (underCap.length > 0) return underCap[0];
    // Machine has HMA -> strict cap (route overflow to HMA Canada). Machine has NO HMA -> spread evenly across healthy proxies!
    return this.isHmaAvailable() ? null : (healthy[0] || null);
  }

  /**
   * Automatically promote waiting HMA-fallback accounts (`proxy_id === null`, live & enabled)
   * into any healthy proxy that just freed up a slot below `max_accounts_per_proxy`
   * (e.g. after an account died/checkpointed/disabled/deleted).
   */
  backfillFreeProxySlots() {
    const cap = this.getMaxAccountsPerProxy();
    let promoted = 0;
    const waiting = this.listAccounts().filter(
      (a) => !a.proxy_id && this.isAccountOccupyingProxy(a)
    );
    for (const acc of waiting) {
      const usage = {};
      for (const a of this.data.accounts) {
        if (a.proxy_id && this.isAccountOccupyingProxy(a)) {
          usage[a.proxy_id] = (usage[a.proxy_id] || 0) + 1;
        }
      }
      const now = Date.now();
      const underCap = this.data.proxies
        .filter((p) => p && p.status !== 'dead' && (!p.cooldown_until || Date.parse(p.cooldown_until) <= now) && (usage[p.id] || 0) < cap)
        .sort((a, b) => (usage[a.id] || 0) - (usage[b.id] || 0) || this.computeProxyHealth(b) - this.computeProxyHealth(a));
      if (!underCap.length) break;
      acc.proxy_id = underCap[0].id;
      underCap[0].reassigned_count = (underCap[0].reassigned_count || 0) + 1;
      promoted += 1;
    }
    if (promoted > 0) this.save();
    return promoted;
  }

  /**
   * Handle an account hitting Meta Checkpoint:
   *  1. Marks `cookie_status = 'checkpoint'` and detaches its `proxy_id` so a dead account never hogs a proxy slot.
   *  2. Tracks `checkpoint_count` on that proxy: if >= 2 accounts get checkpointed on the same proxy IP,
   *     quarantines that dirty proxy for 30 minutes so it doesn't chain-ban more accounts!
   *  3. If the proxy is still clean, automatically backfills the freed slot with a waiting HMA-fallback account.
   */
  markAccountCheckpointed(accountId, detail = '') {
    const acc = this.getAccount(accountId);
    if (!acc) return null;
    const oldProxyId = acc.proxy_id;
    let proxyQuarantined = false;

    if (oldProxyId) {
      const px = this.getProxy(oldProxyId);
      if (px) {
        const cpCount = (px.checkpoint_count || 0) + 1;
        if (cpCount >= 2) {
          proxyQuarantined = true;
          this.updateProxy(px.id, {
            status: 'cooldown',
            checkpoint_count: 0,
            total_errors: (px.total_errors || 0) + 1,
            cooldown_until: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
            cooldown_reason: 'Tạm khóa 30p (≥ 2 TK dính Checkpoint trên IP này)',
          });
          // Evacuate any sibling account still sitting on this dirty proxy!
          for (const sibling of this.data.accounts) {
            if (sibling.id !== acc.id && sibling.proxy_id === px.id) {
              sibling.proxy_id = null;
            }
          }
        } else {
          this.updateProxy(px.id, { checkpoint_count: cpCount });
        }
      }
    }

    acc.cookie_status = 'checkpoint';
    acc.proxy_id = null;
    acc.cooldown_reason = detail ? `Checkpoint (${String(detail).slice(0, 60)})` : 'Bị Checkpoint — đã thu hồi suất Proxy';
    this.save();
    const promoted = this.backfillFreeProxySlots();
    return { account: acc, oldProxyId, proxyQuarantined, promoted };
  }

  /**
   * Auto-assign healthy proxies across accounts:
   *  - Dead / checkpointed / disabled accounts have their proxy_id cleared so they don't hog live slots.
   *  - When HMA is available (`isHmaAvailable() === true`): strictly caps at `max_accounts_per_proxy`;
   *    overflow accounts get `proxy_id: null` (HMA Canada Fallback).
   *  - When HMA is NOT installed on this PC (or disabled): fills `<= cap` first, then spreads remaining
   *    accounts evenly across healthy proxies so machines without HMA keep working seamlessly!
   */
  autoAssignProxies() {
    const cap = this.getMaxAccountsPerProxy();
    const hmaAvail = this.isHmaAvailable();
    const now = Date.now();
    const alive = this.listProxies()
      .filter((p) => p.status !== 'dead' && (!p.cooldown_until || Date.parse(p.cooldown_until) <= now))
      .sort((a, b) => (b.health_score || 0) - (a.health_score || 0));
    const accs = this.listAccounts();
    const counts = Object.fromEntries(alive.map((p) => [p.id, 0]));
    let assigned = 0;
    let hmaFallbackCount = 0;
    let skippedDeadCount = 0;

    // Release proxy slots held by dead / checkpointed / disabled accounts first
    const activeAccs = [];
    for (const a of accs) {
      if (!this.isAccountOccupyingProxy(a)) {
        if (a.proxy_id !== null) this.updateAccount(a.id, { proxy_id: null });
        skippedDeadCount += 1;
      } else {
        activeAccs.push(a);
      }
    }

    // Pass 1: preserve sticky healthy proxy assignments as long as they stay under `cap`
    const needAssignment = [];
    for (const a of activeAccs) {
      const cur = alive.find((p) => p.id === a.proxy_id);
      if (cur && counts[cur.id] < cap) {
        counts[cur.id] += 1;
        assigned += 1;
      } else {
        needAssignment.push(a);
      }
    }

    // Pass 2: assign remaining live accounts
    for (const a of needAssignment) {
      const candidates = (hmaAvail ? alive.filter((p) => counts[p.id] < cap) : alive)
        .sort((x, y) => counts[x.id] - counts[y.id] || (y.health_score || 0) - (x.health_score || 0));
      const chosen = candidates[0] || null;
      if (chosen) {
        if (a.proxy_id !== chosen.id) {
          this.updateAccount(a.id, { proxy_id: chosen.id });
          this.updateProxy(chosen.id, { reassigned_count: (chosen.reassigned_count || 0) + 1 });
        }
        counts[chosen.id] += 1;
        assigned += 1;
      } else {
        if (a.proxy_id !== null) {
          this.updateAccount(a.id, { proxy_id: null });
        }
        hmaFallbackCount += 1;
      }
    }

    return {
      assigned,
      hmaFallbackCount,
      skippedDeadCount,
      hmaAvailable: hmaAvail,
      maxPerProxy: cap,
      totalAccounts: accs.length,
    };
  }

  updateProxy(id, patch = {}) {
    const p = this.getProxy(id);
    if (!p) return null;
    Object.assign(p, patch);
    this.save();
    if (this._onProxyChange) this._onProxyChange(p.id);
    return p;
  }

  deleteProxy(id) {
    const strId = String(id);
    const idx = this.data.proxies.findIndex((p) => p.id === strId);
    if (idx < 0) return false;
    const [removed] = this.data.proxies.splice(idx, 1);
    for (const a of this.data.accounts) {
      if (a.proxy_id === strId) a.proxy_id = null;
    }
    this.save();
    if (removed && this._onProxyDelete) this._onProxyDelete(removed);
    return true;
  }

  // ---- Merges ----
  listMerges(projectId) {
    let list = [...this.data.merges];
    if (projectId) list = list.filter((m) => m.project_id === Number(projectId));
    return list.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  }

  addMerge(entry) {
    this.data.seq.merge += 1;
    const m = { id: this.data.seq.merge, ...entry, created_at: nowIso() };
    this.data.merges.unshift(m);
    this.save();
    return m;
  }
}

module.exports = { MuseStore };
