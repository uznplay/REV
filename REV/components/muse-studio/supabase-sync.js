'use strict';

/**
 * Supabase real-time shared state client for Muse Studio.
 * - Stores accounts, proxies, health scores, limits, region restrictions & cooldown timestamps
 *   in a central Supabase PostgreSQL DB shared across multiple machines.
 * - Zero external dependencies (uses Node built-in `fetch`).
 * - Security: NEVER hardcode or commit the Supabase Key. Only the default URL is in source.
 */

const os = require('os');

const DEFAULT_SUPABASE_URL = 'https://ypgvnzjbftdjuhciupzq.supabase.co';

function proxyKeyOf(p) {
  if (!p || !p.host || !p.port) return '';
  return `${String(p.host).trim().toLowerCase()}:${Number(p.port)}`;
}

function inferLimitType(acc) {
  if (!acc) return 'none';
  if (acc.cookie_status === 'checkpoint') return 'checkpoint';
  const cd = acc.cooldown_until ? Date.parse(acc.cooldown_until) : 0;
  if (!cd || cd <= Date.now()) return 'none';
  const r = String(acc.cooldown_reason || acc.quota_text || '').toLowerCase();
  if (/weekly|tuần|7 ngày/.test(r)) return 'weekly';
  if (/daily|24h|ngày/.test(r)) return 'daily';
  if (/hourly|65p|giờ|rate/.test(r)) return 'hourly';
  if (/hạn chế|vùng|region|không hỗ trợ|unsupported/.test(r)) return 'restriction';
  return acc.quota_exhausted ? 'weekly' : 'none';
}

function computeProxyScore(p) {
  if (!p || p.status === 'dead') return 0;
  const ce = Number(p.consecutive_errors ?? p.fail_count ?? 0);
  const lat = Number(p.latency_ms || 0);
  let score = 100 - ce * 20;
  if (lat > 4000) score -= 20;
  else if (lat > 2000) score -= 10;
  if (p.is_hosting) score -= 10;
  return Math.max(5, Math.min(100, score));
}

class SupabaseSyncClient {
  constructor({ store, log }) {
    this.store = store;
    this.log = log || (() => {});
    this.machineName = os.hostname() || 'unknown-pc';
    this.lastSyncAt = null;
    this.lastError = '';
    this.connected = false;
    this.remoteCounts = { accounts: 0, proxies: 0 };
    this._syncTimer = null;
    this._pushQueue = new Set();
    this._pushTimer = null;
    this._syncing = false;
    this.driver = null;
    this._hasCookiesColumn = true;
    this._warnedMissingCookiesCol = false;
    this._importingCookies = new Set();
  }

  setDriver(driver) {
    this.driver = driver;
  }

  getConfig() {
    const s = this.store.getSettings();
    const url = String(s.supabase_url || DEFAULT_SUPABASE_URL).trim().replace(/\/+$/, '');
    const key = String(s.supabase_key || '').trim();
    const enabled = s.supabase_enabled !== false && Boolean(url && key);
    return { url, key, enabled };
  }

  getStatus() {
    const cfg = this.getConfig();
    return {
      configured: Boolean(cfg.url && cfg.key),
      enabled: cfg.enabled,
      connected: this.connected,
      url: cfg.url,
      hasKey: Boolean(cfg.key),
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      remoteCounts: { ...this.remoteCounts },
      machineName: this.machineName,
    };
  }

  _headers(key, extra = {}) {
    return {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  async _req(path, { method = 'GET', body, prefer, timeoutMs = 12000 } = {}) {
    const cfg = this.getConfig();
    if (!cfg.url || !cfg.key) {
      throw new Error('Chưa nhập Supabase Key trong Cài đặt.');
    }
    const headers = this._headers(cfg.key, prefer ? { Prefer: prefer } : {});
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${cfg.url}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      if (!res.ok) {
        const msg = json?.message || json?.hint || text.slice(0, 180) || `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  async testConnection() {
    try {
      const cfg = this.getConfig();
      if (!cfg.key) {
        this.connected = false;
        this.lastError = 'Chưa nhập Supabase Key.';
        return { ok: false, error: this.lastError, ...this.getStatus() };
      }
      const accs = await this._req('/rest/v1/muse_accounts_live?select=email&limit=1');
      const pxs = await this._req('/rest/v1/muse_proxies?select=proxy_key&limit=1');
      this.connected = true;
      this.lastError = '';
      await this.pullAll({ silent: true });
      return {
        ok: true,
        sampleAccounts: Array.isArray(accs) ? accs.length : 0,
        sampleProxies: Array.isArray(pxs) ? pxs.length : 0,
        ...this.getStatus(),
      };
    } catch (err) {
      this.connected = false;
      this.lastError = err?.message || String(err);
      return { ok: false, error: this.lastError, ...this.getStatus() };
    }
  }

  async upsertProxy(proxy) {
    const cfg = this.getConfig();
    if (!cfg.enabled || !proxy) return false;
    const pkey = proxyKeyOf(proxy);
    if (!pkey) return false;
    const row = {
      proxy_key: pkey,
      name: String(proxy.name || pkey),
      scheme: String(proxy.scheme || 'http'),
      host: String(proxy.host),
      port: Number(proxy.port),
      username: String(proxy.username || ''),
      password: String(proxy.password || ''),
      status: String(proxy.status || 'unknown'),
      latency_ms: Number(proxy.latency_ms || 0),
      score: computeProxyScore(proxy),
      error_count: Number(proxy.error_count ?? proxy.total_errors ?? 0),
      consecutive_errors: Number(proxy.consecutive_errors ?? proxy.fail_count ?? 0),
      last_error: String(proxy.last_error || proxy.cooldown_reason || '').slice(0, 240),
      country: String(proxy.country || ''),
      last_checked_at: proxy.last_checked_at || proxy.checked_at || null,
    };
    await this._req('/rest/v1/muse_proxies?on_conflict=proxy_key', {
      method: 'POST',
      body: row,
      prefer: 'resolution=merge-duplicates,return=minimal',
    });
    if (row.status === 'cooldown' || row.status === 'dead' || row.consecutive_errors > 0) {
      this.log('info', `[Supabase] Đã cập nhật proxy ${pkey} (${row.status}, điểm ${row.score}${row.last_error ? `, lỗi: ${row.last_error.slice(0, 50)}` : ''}).`);
    }
    return true;
  }

  _isMissingCookiesColError(err) {
    const msg = String(err?.message || err || '');
    return /cookies_json|cookies_updated_at|PGRST204|42703/i.test(msg);
  }

  async _exportCookiesSafe(account) {
    if (!this._hasCookiesColumn || !this.driver || typeof this.driver.exportCookies !== 'function') return null;
    if (!account || account.cookie_status !== 'ok') return null;
    try {
      const list = await this.driver.exportCookies(account);
      return Array.isArray(list) && list.length > 0 ? list : null;
    } catch {
      return null;
    }
  }

  async upsertAccount(account) {
    const cfg = this.getConfig();
    if (!cfg.enabled || !account || !account.email) return false;
    const px = account.proxy_id ? this.store.getProxy(account.proxy_id) : null;
    const pkey = px ? proxyKeyOf(px) : null;
    const row = {
      email: String(account.email).trim().toLowerCase(),
      name: String(account.name || account.email.split('@')[0]),
      mailbox_url: String(account.mailbox_url || ''),
      enabled: account.enabled !== false,
      proxy_key: pkey,
      cookie_status: String(account.cookie_status || 'unknown'),
      cookie_count: Number(account.cookie_count || 0),
      quota_percent: Number(account.quota_percent || 0),
      quota_text: String(account.quota_text || '').slice(0, 200),
      quota_reset: String(account.quota_reset || '').slice(0, 60),
      quota_exhausted: Boolean(account.quota_exhausted),
      limit_type: inferLimitType(account),
      cooldown_until: account.cooldown_until || null,
      cooldown_reason: String(account.cooldown_reason || '').slice(0, 240),
      stats_done: Number(account.stats_done || 0),
      stats_error: Number(account.stats_error || 0),
      consecutive_errors: Number(account.consecutive_errors || 0),
      note: String(account.note || '').slice(0, 240),
      last_machine: this.machineName,
    };
    const exportedCookies = await this._exportCookiesSafe(account);
    let cookiesAttached = false;
    if (exportedCookies) {
      row.cookies_json = exportedCookies;
      row.cookies_updated_at = new Date().toISOString();
      row.cookie_count = exportedCookies.length;
      cookiesAttached = true;
    } else if (
      this._hasCookiesColumn &&
      (row.cookie_status === 'logged_out' || row.cookie_status === 'invalid' || row.cookie_status === 'checkpoint')
    ) {
      // Clear stale dead cookies on Supabase so neither this machine nor other machines loop re-importing dead cookies!
      row.cookies_json = null;
      row.cookies_updated_at = null;
    }
    try {
      await this._req('/rest/v1/muse_accounts?on_conflict=email', {
        method: 'POST',
        body: row,
        prefer: 'resolution=merge-duplicates,return=minimal',
      });
    } catch (err) {
      if (cookiesAttached && this._isMissingCookiesColError(err)) {
        this._hasCookiesColumn = false;
        cookiesAttached = false;
        delete row.cookies_json;
        delete row.cookies_updated_at;
        if (!this._warnedMissingCookiesCol) {
          this._warnedMissingCookiesCol = true;
          this.log('warn', '[Supabase] DB chưa có cột cookies_json — hãy chạy file supabase/muse_cookies_sync.sql để bật đồng bộ cookie.');
        }
        await this._req('/rest/v1/muse_accounts?on_conflict=email', {
          method: 'POST',
          body: row,
          prefer: 'resolution=merge-duplicates,return=minimal',
        });
      } else {
        throw err;
      }
    }
    this.log(
      'info',
      `[Supabase] Đã đẩy ${row.email} (${row.cookie_status}, ${row.cookie_count} cookie${cookiesAttached ? ', kèm cookies JSON' : ''}).`
    );
    return true;
  }

  /**
   * Atomically claim an account lease on Supabase (row-level FOR UPDATE lock).
   * Prevents 2 machines from ever grabbing the same account or exceeding global max_per_proxy.
   * Returns { claimed: true|false, reason?, locked_by?, locked_until? }.
   */
  async claimAccount(email, leaseSeconds = 300, maxPerProxy = 2) {
    const cfg = this.getConfig();
    const em = String(email || '').trim().toLowerCase();
    if (!cfg.enabled || !em) return { claimed: true, skipped: true };
    try {
      const res = await this._req('/rest/v1/rpc/claim_muse_account', {
        method: 'POST',
        body: {
          p_email: em,
          p_machine: this.machineName,
          p_lease_seconds: Math.max(30, Math.min(1800, Number(leaseSeconds) || 300)),
          p_max_per_proxy: Math.max(1, Math.min(20, Number(maxPerProxy) || 2)),
        },
        timeoutMs: 8000,
      });
      if (res && typeof res === 'object') return res;
      return { claimed: true };
    } catch (err) {
      const msg = String(err?.message || err || '');
      // Graceful fallback if SQL migration muse_distributed_lock.sql hasn't been run yet
      if (/could not find the function|PGRST202/i.test(msg)) {
        return { claimed: true, fallback: 'migration_pending' };
      }
      this.lastError = msg;
      return { claimed: true, fallback: 'rpc_error' };
    }
  }

  async releaseAccount(email) {
    const cfg = this.getConfig();
    const em = String(email || '').trim().toLowerCase();
    if (!cfg.enabled || !em) return false;
    try {
      await this._req('/rest/v1/rpc/release_muse_account', {
        method: 'POST',
        body: { p_email: em, p_machine: this.machineName },
        timeoutMs: 6000,
      });
      return true;
    } catch {
      return false;
    }
  }

  async deleteAccountByEmail(email) {
    const cfg = this.getConfig();
    const em = String(email || '').trim().toLowerCase();
    if (!cfg.enabled || !em) return false;
    await this._req(`/rest/v1/muse_accounts?email=eq.${encodeURIComponent(em)}`, {
      method: 'DELETE',
      prefer: 'return=minimal',
    });
    return true;
  }

  async deleteProxyByObj(proxy) {
    const cfg = this.getConfig();
    const pkey = proxyKeyOf(proxy);
    if (!cfg.enabled || !pkey) return false;
    await this._req(`/rest/v1/muse_proxies?proxy_key=eq.${encodeURIComponent(pkey)}`, {
      method: 'DELETE',
      prefer: 'return=minimal',
    });
    return true;
  }

  schedulePushAccount(accountId) {
    const cfg = this.getConfig();
    if (!cfg.enabled || !accountId) return;
    if (this._importingCookies.has(accountId)) return;
    this._pushQueue.add(`acc:${accountId}`);
    this._flushSoon();
  }

  schedulePushProxy(proxyId) {
    const cfg = this.getConfig();
    if (!cfg.enabled || !proxyId) return;
    this._pushQueue.add(`px:${proxyId}`);
    this._flushSoon();
  }

  _flushSoon() {
    if (this._pushTimer) return;
    this._pushTimer = setTimeout(async () => {
      this._pushTimer = null;
      const items = [...this._pushQueue];
      this._pushQueue.clear();
      for (const token of items) {
        try {
          if (token.startsWith('px:')) {
            const p = this.store.getProxy(token.slice(3));
            if (p) await this.upsertProxy(p);
          } else if (token.startsWith('acc:')) {
            const a = this.store.getAccount(token.slice(4));
            if (a) await this.upsertAccount(a);
          }
        } catch (err) {
          this.lastError = err?.message || String(err);
        }
      }
    }, 800);
    if (this._pushTimer.unref) this._pushTimer.unref();
  }

  async pushAllLocal() {
    const cfg = this.getConfig();
    if (!cfg.url || !cfg.key) throw new Error('Chưa nhập Supabase Key.');
    const proxies = this.store.listProxies();
    const accounts = this.store.listAccounts().filter((a) => a.email);
    let pushedPx = 0;
    let pushedAcc = 0;

    // Push proxies first (FK target) in chunks of 100
    for (let i = 0; i < proxies.length; i += 100) {
      const chunk = proxies.slice(i, i + 100).map((p) => ({
        proxy_key: proxyKeyOf(p),
        name: String(p.name || proxyKeyOf(p)),
        scheme: String(p.scheme || 'http'),
        host: String(p.host),
        port: Number(p.port),
        username: String(p.username || ''),
        password: String(p.password || ''),
        status: String(p.status || 'unknown'),
        latency_ms: Number(p.latency_ms || 0),
        score: computeProxyScore(p),
        error_count: Number(p.error_count ?? p.total_errors ?? 0),
        consecutive_errors: Number(p.consecutive_errors ?? p.fail_count ?? 0),
        last_error: String(p.last_error || p.cooldown_reason || '').slice(0, 240),
        country: String(p.country || ''),
        last_checked_at: p.last_checked_at || p.checked_at || null,
      })).filter((r) => r.proxy_key);
      if (!chunk.length) continue;
      await this._req('/rest/v1/muse_proxies?on_conflict=proxy_key', {
        method: 'POST',
        body: chunk,
        prefer: 'resolution=merge-duplicates,return=minimal',
      });
      pushedPx += chunk.length;
    }

    const pxById = Object.fromEntries(proxies.map((p) => [p.id, p]));
    // Push accounts in chunks of 50 (smaller chunks when cookies JSON is attached)
    const chunkSize = this._hasCookiesColumn ? 25 : 100;
    let cookiesPushed = 0;
    for (let i = 0; i < accounts.length; i += chunkSize) {
      const slice = accounts.slice(i, i + chunkSize);
      const chunk = [];
      for (const a of slice) {
        const px = a.proxy_id ? pxById[a.proxy_id] : null;
        const row = {
          email: String(a.email).trim().toLowerCase(),
          name: String(a.name || a.email.split('@')[0]),
          mailbox_url: String(a.mailbox_url || ''),
          enabled: a.enabled !== false,
          proxy_key: px ? proxyKeyOf(px) : null,
          cookie_status: String(a.cookie_status || 'unknown'),
          cookie_count: Number(a.cookie_count || 0),
          quota_percent: Number(a.quota_percent || 0),
          quota_text: String(a.quota_text || '').slice(0, 200),
          quota_reset: String(a.quota_reset || '').slice(0, 60),
          quota_exhausted: Boolean(a.quota_exhausted),
          limit_type: inferLimitType(a),
          cooldown_until: a.cooldown_until || null,
          cooldown_reason: String(a.cooldown_reason || '').slice(0, 240),
          stats_done: Number(a.stats_done || 0),
          stats_error: Number(a.stats_error || 0),
          consecutive_errors: Number(a.consecutive_errors || 0),
          note: String(a.note || '').slice(0, 240),
          last_machine: this.machineName,
        };
        const exp = await this._exportCookiesSafe(a);
        if (exp) {
          row.cookies_json = exp;
          row.cookies_updated_at = new Date().toISOString();
          row.cookie_count = exp.length;
          cookiesPushed += 1;
        }
        chunk.push(row);
      }
      if (!chunk.length) continue;
      try {
        await this._req('/rest/v1/muse_accounts?on_conflict=email', {
          method: 'POST',
          body: chunk,
          prefer: 'resolution=merge-duplicates,return=minimal',
        });
      } catch (err) {
        if (this._isMissingCookiesColError(err)) {
          this._hasCookiesColumn = false;
          cookiesPushed = 0;
          for (const r of chunk) {
            delete r.cookies_json;
            delete r.cookies_updated_at;
          }
          if (!this._warnedMissingCookiesCol) {
            this._warnedMissingCookiesCol = true;
            this.log('warn', '[Supabase] DB chưa có cột cookies_json — hãy chạy file supabase/muse_cookies_sync.sql để bật đồng bộ cookie.');
          }
          await this._req('/rest/v1/muse_accounts?on_conflict=email', {
            method: 'POST',
            body: chunk,
            prefer: 'resolution=merge-duplicates,return=minimal',
          });
        } else {
          throw err;
        }
      }
      pushedAcc += chunk.length;
    }

    this.connected = true;
    this.lastError = '';
    this.lastSyncAt = new Date().toISOString();
    this.remoteCounts = { accounts: pushedAcc, proxies: pushedPx };
    this.log('success', `[Supabase] Đã đẩy ${pushedAcc} tài khoản (${cookiesPushed} kèm cookies JSON) và ${pushedPx} proxy lên DB.`);
    return { ok: true, pushedAccounts: pushedAcc, pushedProxies: pushedPx, cookiesPushed, ...this.getStatus() };
  }

  async pullAll({ silent = false } = {}) {
    const cfg = this.getConfig();
    if (!cfg.enabled || this._syncing) return { ok: false, skipped: true };
    this._syncing = true;
    try {
      // Trigger server-side cooldown reset before reading (safe if pg_cron disabled)
      await this._req('/rest/v1/rpc/reset_expired_muse_cooldowns', { method: 'POST', body: {} }).catch(() => {});

      const liteCols = 'id,email,name,mailbox_url,enabled,proxy_key,cookie_status,cookie_count,cookies_updated_at,has_cookies,quota_percent,quota_text,quota_reset,quota_exhausted,limit_type,cooldown_until,cooldown_reason,locked_by,locked_until,is_locked,is_available,stats_done,stats_error,consecutive_errors,note,last_machine,updated_at';
      const [remoteProxies, remoteAccounts] = await Promise.all([
        this._req('/rest/v1/muse_proxies?select=*&limit=5000'),
        this._req(`/rest/v1/muse_accounts_live?select=${liteCols}&limit=5000`).catch((err) => {
          if (this._isMissingCookiesColError(err) || /has_cookies/i.test(String(err?.message || ''))) {
            return this._req('/rest/v1/muse_accounts_live?select=*&limit=5000');
          }
          throw err;
        }),
      ]);

      const pxByKey = new Map();
      for (const localPx of this.store.listProxies()) {
        const k = proxyKeyOf(localPx);
        if (k) pxByKey.set(k, localPx);
      }

      let changed = false;
      for (const rp of (remoteProxies || [])) {
        const local = pxByKey.get(rp.proxy_key);
        if (!local) {
          this.store.data.seq.proxy += 1;
          const created = {
            id: `px_${this.store.data.seq.proxy}_${Math.random().toString(16).slice(2, 10)}`,
            name: rp.name || rp.proxy_key,
            scheme: rp.scheme || 'http',
            host: rp.host,
            port: Number(rp.port),
            username: rp.username || '',
            password: rp.password || '',
            status: rp.status || 'unknown',
            latency_ms: Number(rp.latency_ms || 0),
            score: Number(rp.score ?? 100),
            error_count: Number(rp.error_count || 0),
            consecutive_errors: Number(rp.consecutive_errors || 0),
            last_error: rp.last_error || '',
            country: rp.country || '',
            last_checked_at: rp.last_checked_at || null,
            updated_at: rp.updated_at || new Date().toISOString(),
          };
          this.store.data.proxies.push(created);
          pxByKey.set(rp.proxy_key, created);
          changed = true;
        } else {
          const patch = {
            status: rp.status || local.status,
            latency_ms: Number(rp.latency_ms ?? local.latency_ms ?? 0),
            score: Number(rp.score ?? local.score ?? 100),
            error_count: Number(rp.error_count ?? local.error_count ?? 0),
            consecutive_errors: Number(rp.consecutive_errors ?? local.consecutive_errors ?? 0),
            last_error: rp.last_error ?? local.last_error ?? '',
            country: rp.country ?? local.country ?? '',
          };
          if (
            local.status !== patch.status ||
            local.score !== patch.score ||
            local.consecutive_errors !== patch.consecutive_errors
          ) {
            Object.assign(local, patch);
            changed = true;
          }
        }
      }

      const accByEmail = new Map();
      for (const localAcc of this.store.listAccounts()) {
        if (localAcc.email) accByEmail.set(String(localAcc.email).trim().toLowerCase(), localAcc);
      }

      const needCookies = [];
      let cookiesImported = 0;
      for (const ra of (remoteAccounts || [])) {
        const em = String(ra.email || '').trim().toLowerCase();
        if (!em) continue;
        const mappedPx = ra.proxy_key ? pxByKey.get(ra.proxy_key) : null;
        let local = accByEmail.get(em);
        if (!local) {
          this.store.data.seq.account += 1;
          const id = `acc_${this.store.data.seq.account}_${Math.random().toString(16).slice(2, 10)}`;
          const created = {
            id,
            stt: this.store.data.seq.account,
            name: ra.name || em.split('@')[0],
            email: em,
            mailbox_url: ra.mailbox_url || '',
            enabled: ra.enabled !== false,
            partition: `persist:muse_${id}`,
            proxy_id: mappedPx ? mappedPx.id : null,
            cookie_status: ra.cookie_status || 'unknown',
            cookie_count: Number(ra.cookie_count || 0),
            quota_percent: Number(ra.quota_percent || 0),
            quota_text: ra.quota_text || '',
            quota_reset: ra.quota_reset || '',
            quota_exhausted: Boolean(ra.quota_exhausted),
            limit_type: ra.limit_type || 'none',
            cooldown_until: ra.cooldown_until || null,
            cooldown_reason: ra.cooldown_reason || '',
            stats_done: Number(ra.stats_done || 0),
            stats_error: Number(ra.stats_error || 0),
            consecutive_errors: Number(ra.consecutive_errors || 0),
            note: ra.note || '',
            created_at: new Date().toISOString(),
            updated_at: ra.updated_at || new Date().toISOString(),
          };
          this.store.data.accounts.push(created);
          accByEmail.set(em, created);
          local = created;
          changed = true;
        } else {
          // Real-time authority for shared status/cooldown/limit/proxy fields!
          // Preserve local session partition & keep local cookie_status='ok' if this machine has active cookies.
          const remoteCd = ra.cooldown_until || null;
          const remoteExhausted = Boolean(ra.quota_exhausted);
          const remoteLockedBy = ra.locked_by || null;
          const remoteLockedUntil = ra.locked_until || null;
          if (
            local.cooldown_until !== remoteCd ||
            local.quota_exhausted !== remoteExhausted ||
            local.cooldown_reason !== (ra.cooldown_reason || '') ||
            local.limit_type !== (ra.limit_type || 'none') ||
            local.locked_by !== remoteLockedBy ||
            local.locked_until !== remoteLockedUntil ||
            (mappedPx && local.proxy_id !== mappedPx.id)
          ) {
            local.cooldown_until = remoteCd;
            local.cooldown_reason = ra.cooldown_reason || '';
            local.quota_exhausted = remoteExhausted;
            local.quota_percent = Number(ra.quota_percent ?? local.quota_percent ?? 0);
            local.quota_text = ra.quota_text || local.quota_text || '';
            local.limit_type = ra.limit_type || 'none';
            local.locked_by = remoteLockedBy;
            local.locked_until = remoteLockedUntil;
            if (mappedPx) local.proxy_id = mappedPx.id;
            changed = true;
          }
        }

        // Queue on-demand cookie fetch ONLY when DB row is actively 'ok' with valid cookies
        // (never re-import dead cookies from a logged_out/invalid/checkpoint row!)
        if (
          this.driver &&
          typeof this.driver.importCookies === 'function' &&
          ra.cookie_status === 'ok' &&
          (ra.has_cookies === true || (Array.isArray(ra.cookies_json) && ra.cookies_json.length > 0))
        ) {
          const remoteTs = ra.cookies_updated_at ? Date.parse(ra.cookies_updated_at) : 0;
          const localTs = local.cookies_synced_at ? Date.parse(local.cookies_synced_at) : 0;
          const localMissing = local.cookie_status !== 'ok' || !(local.cookie_count > 0);
          if (localMissing || (remoteTs > 0 && remoteTs > localTs && ra.last_machine !== this.machineName)) {
            needCookies.push({ em, local, ra });
          }
        }
      }

      // Fetch cookies_json on-demand in small batches (never pull all cookies every 20s!)
      if (needCookies.length > 0) {
        const inlineItems = needCookies.filter((x) => Array.isArray(x.ra.cookies_json) && x.ra.cookies_json.length > 0);
        const fetchItems = needCookies.filter((x) => !Array.isArray(x.ra.cookies_json) || x.ra.cookies_json.length === 0);
        const byEmail = new Map();
        for (const x of inlineItems) byEmail.set(x.em, x.ra.cookies_json);
        for (let i = 0; i < fetchItems.length; i += 25) {
          const slice = fetchItems.slice(i, i + 25);
          const inList = slice.map((x) => `"${x.em.replace(/"/g, '')}"`).join(',');
          const rows = await this._req(`/rest/v1/muse_accounts?select=email,cookies_json,cookies_updated_at&email=in.(${encodeURIComponent(inList)})`).catch(() => []);
          for (const row of (rows || [])) {
            if (row?.email && Array.isArray(row.cookies_json) && row.cookies_json.length > 0) {
              byEmail.set(String(row.email).toLowerCase(), row.cookies_json);
            }
          }
        }
        for (const { em, local, ra } of needCookies) {
          const cookies = byEmail.get(em);
          if (!cookies || !cookies.length) continue;
          this._importingCookies.add(local.id);
          try {
            const imp = await this.driver.importCookies(local, cookies, { silent: true });
            local.cookies_synced_at = ra.cookies_updated_at || new Date().toISOString();
            changed = true;
            if (imp?.imported > 0) {
              cookiesImported += 1;
              this.log('info', `[Supabase] Đã nạp ${imp.imported}/${cookies.length} cookie cho ${em} từ DB (dùng luôn, không cần login lại).`);
            }
          } catch {
            // ignore cookie import error
          } finally {
            this._importingCookies.delete(local.id);
          }
        }
      }

      if (changed) this.store.save();
      this.connected = true;
      this.lastError = '';
      this.lastSyncAt = new Date().toISOString();
      this.remoteCounts = {
        accounts: (remoteAccounts || []).length,
        proxies: (remoteProxies || []).length,
      };
      if (!silent) {
        this.log('info', `[Supabase] Đồng bộ xong: ${this.remoteCounts.accounts} TK, ${this.remoteCounts.proxies} proxy.`);
      }
      return { ok: true, changed, ...this.getStatus() };
    } catch (err) {
      this.connected = false;
      this.lastError = err?.message || String(err);
      return { ok: false, error: this.lastError };
    } finally {
      this._syncing = false;
    }
  }

  startBackgroundSync(intervalMs = 20000) {
    if (this._syncTimer) return;
    this._syncTimer = setInterval(() => {
      const cfg = this.getConfig();
      if (cfg.enabled) {
        this.pullAll({ silent: true }).catch(() => {});
      }
    }, intervalMs);
    if (this._syncTimer.unref) this._syncTimer.unref();
    // Initial pull after 2s
    const init = setTimeout(() => {
      const cfg = this.getConfig();
      if (cfg.enabled) this.pullAll({ silent: true }).catch(() => {});
    }, 2000);
    if (init.unref) init.unref();
  }
}

module.exports = { SupabaseSyncClient, DEFAULT_SUPABASE_URL };
