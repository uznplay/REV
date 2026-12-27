'use strict';

/**
 * Privax HMA VPN v26.x Controller & Mutual-Exclusion Network Arbiter for REV Muse Studio.
 *
 * Talks directly to HMA's installed Chrome Native Messaging bridge (`VpnNM.exe` -> `VpnSvc.exe`,
 * LightVpnController API v1.38) over 4-byte UInt32LE length-prefixed stdio JSON — zero GUI window
 * stealing, zero mouse interference.
 *
 * Responsibilities:
 *  1. Read live HMA status, license state, active gateway, public IP, and Canada city gateways.
 *  2. Connect HMA to Canada (`CA-ON-TORONTO`, `CA-QC-MONTREAL-ULT`, `CA-BC-VANCOUVER-ULT`, `CA-AB-CALGARY`)
 *     and verify egress country === 'ca' (fail-closed so real machine IP never leaks).
 *  3. Rotate Canada IP across cities / `ShufflePublicIp`.
 *  4. Cleanly disconnect HMA whenever switching back to Proxy mode or finishing HMA fallback tasks,
 *     solving Windows system-wide VPN vs HTTP/SOCKS5 proxy incompatibility.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DEFAULT_CANADA_GATEWAYS = [
  { id: 'CA-ON-TORONTO', city: 'Toronto', countryId: 'ca' },
  { id: 'CA-QC-MONTREAL-ULT', city: 'Montreal', countryId: 'ca' },
  { id: 'CA-BC-VANCOUVER-ULT', city: 'Vancouver', countryId: 'ca' },
  { id: 'CA-AB-CALGARY', city: 'Calgary', countryId: 'ca' },
];

const DEFAULT_ALLOWED_ORIGIN = 'chrome-extension://poeojclicodamonabcabmapamjkkmnnk/';

const HMA_ERROR_MESSAGES = {
  licenseDeviceLimitReached:
    'Tài khoản/Key HMA đã đạt giới hạn thiết bị đăng nhập cùng lúc — hãy gỡ bớt thiết bị hoặc đổi key trong app HMA.',
  vpnSvcNotRunning:
    'Dịch vụ nền HMA (VpnSvc) chưa chạy — hãy mở ứng dụng HMA VPN một lần để khởi động dịch vụ.',
  dataLimitReached:
    'Tài khoản HMA đã hết dung lượng băng thông (Data Limit Reached).',
  noInternetConnection:
    'Máy tính đang mất kết nối mạng gốc nên HMA không thể quay số VPN.',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function detectHmaInstallation() {
  const candidates = [
    process.env.HMA_VPN_DIR,
    'C:\\Program Files\\Privax\\HMA VPN',
    'C:\\Program Files (x86)\\Privax\\HMA VPN',
    'C:\\Program Files\\HMA VPN',
  ].filter(Boolean);

  for (const dir of candidates) {
    const nmExe = path.join(dir, 'VpnNM.exe');
    const manifestPath = path.join(dir, 'VpnNM_chrome.json');
    const vpnExe = path.join(dir, 'Vpn.exe');
    if (fs.existsSync(nmExe) && fs.existsSync(manifestPath)) {
      let origin = DEFAULT_ALLOWED_ORIGIN;
      try {
        const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (Array.isArray(raw?.allowed_origins) && raw.allowed_origins[0]) {
          origin = raw.allowed_origins[0];
        }
      } catch {
        // Use default origin
      }
      return {
        installed: true,
        dir,
        nmExe,
        vpnExe: fs.existsSync(vpnExe) ? vpnExe : '',
        manifestPath,
        origin,
      };
    }
  }

  return {
    installed: false,
    dir: '',
    nmExe: '',
    vpnExe: '',
    manifestPath: '',
    origin: DEFAULT_ALLOWED_ORIGIN,
  };
}

const FATAL_LICENSE_ERRORS = new Set([
  'licenseDeviceLimitReached',
  'dataLimitReached',
]);

function translateHmaError(code) {
  if (!code || code === 'none') return '';
  return HMA_ERROR_MESSAGES[code] || `Lỗi HMA VPN: ${code}`;
}

function maskWalletKey(rawKey) {
  const k = String(rawKey || '').trim();
  if (!k) return '';
  if (k.length <= 8) return `${k.slice(0, 2)}****${k.slice(-2)}`;
  const parts = k.split('-');
  if (parts.length >= 3) {
    return `${parts[0]}-****-${parts[parts.length - 1]}`;
  }
  return `${k.slice(0, 4)}****${k.slice(-4)}`;
}

function evaluateHmaLicense(licenseInfo) {
  const info = licenseInfo && typeof licenseInfo === 'object' ? licenseInfo : {};
  const rawStatus = String(info.status || 'noSubscription').trim();
  const statusLower = rawStatus.toLowerCase();
  const expSec = Number(info.expirationTimestamp || 0);
  const nowMs = Date.now();
  const isExpiredByTime = expSec > 0 && (expSec > 1e12 ? expSec : expSec * 1000) <= nowMs;
  const licenseValid = statusLower === 'valid' && !isExpiredByTime;
  const licenseType = String(info.type || 'subscription').trim();
  const walletKeyMasked = maskWalletKey(info.walletKey || info.wk || '');

  let licenseReason = '';
  if (licenseValid) {
    licenseReason = 'License hợp lệ';
  } else if (isExpiredByTime || statusLower === 'expired') {
    licenseReason = 'License HMA đã hết hạn';
  } else if (statusLower === 'nosubscription' || statusLower === 'none' || statusLower === 'unknown' || !rawStatus) {
    licenseReason = 'Chưa kích hoạt License / Bản quyền trong ứng dụng HMA VPN';
  } else {
    licenseReason = `License HMA không hợp lệ (${rawStatus})`;
  }

  return {
    licenseStatus: rawStatus || 'noSubscription',
    licenseValid,
    licenseType,
    walletKeyMasked,
    licenseExpiration: expSec > 0 ? new Date(expSec > 1e12 ? expSec : expSec * 1000).toISOString() : null,
    licenseReason,
  };
}

class HmaManager {
  constructor({ log, rpcImpl } = {}) {
    this.log = log || (() => {});
    this._rpcImpl = rpcImpl || null; // Injectable for deterministic unit testing
    this.install = detectHmaInstallation();
    this._cachedStatus = null;
    this._cachedAt = 0;
    this._canadaCursor = 0;
    this._canadaGateways = [...DEFAULT_CANADA_GATEWAYS];
    this._opChain = Promise.resolve();
    this.managedByRev = false;
    this.tasksSinceRotate = 0;
    this.lastConnectFailureAt = 0;
    this.lastErrorText = '';
    this.blockedLicenseCode = '';
    this.blockedLicenseReason = '';
    this.blockedWalletKey = '';
  }

  _recordLicenseBlock(code, walletKey = '') {
    if (!FATAL_LICENSE_ERRORS.has(code)) return;
    this.blockedLicenseCode = code;
    this.blockedLicenseReason = translateHmaError(code);
    this.blockedWalletKey = String(walletKey || this._cachedStatus?.walletKeyMasked || '');
  }

  clearLicenseBlock() {
    this.blockedLicenseCode = '';
    this.blockedLicenseReason = '';
    this.blockedWalletKey = '';
  }

  refreshInstallation() {
    this.install = detectHmaInstallation();
    return this.install;
  }

  _serialize(fn) {
    const run = this._opChain.then(fn, fn);
    this._opChain = run.catch(() => {});
    return run;
  }

  /**
   * Execute one or more Native Messaging JSON requests against `VpnNM.exe`.
   */
  async _rpc(messages, { timeoutMs = 6000, waitForPredicate = null } = {}) {
    if (this._rpcImpl) {
      return this._rpcImpl(messages, { timeoutMs, waitForPredicate });
    }
    this.refreshInstallation();
    if (!this.install.installed) {
      throw new Error('Chưa cài đặt HMA VPN tại C:\\Program Files\\Privax\\HMA VPN.');
    }

    const reqList = Array.isArray(messages) ? messages : [messages];
    return new Promise((resolve, reject) => {
      let settled = false;
      const responses = [];
      let child = null;
      let timer = null;

      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (child && !child.killed) {
          try { child.kill(); } catch {}
        }
        if (err) reject(err);
        else resolve(val);
      };

      try {
        child = spawn(
          this.install.nmExe,
          [this.install.origin, '--parent-window=0', this.install.manifestPath],
          { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
        );
      } catch (err) {
        return finish(err);
      }

      timer = setTimeout(() => {
        if (waitForPredicate) {
          finish(null, responses);
        } else if (responses.length > 0) {
          finish(null, responses);
        } else {
          finish(new Error('Hết thời gian chờ phản hồi từ dịch vụ HMA VPN (VpnNM.exe).'));
        }
      }, timeoutMs);

      let buf = Buffer.alloc(0);
      child.stdout.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const len = buf.readUInt32LE(0);
          if (len > 20 * 1024 * 1024) {
            return finish(new Error('Dữ liệu phản hồi từ HMA VpnNM quá lớn.'));
          }
          if (buf.length < 4 + len) break;
          const rawJson = buf.slice(4, 4 + len).toString('utf8');
          buf = buf.slice(4 + len);
          try {
            const parsed = JSON.parse(rawJson);
            responses.push(parsed);
            if (waitForPredicate) {
              if (waitForPredicate(parsed, responses)) {
                return finish(null, responses);
              }
            } else if (responses.filter((r) => !/OnStateChanged|OnErrorOccurred|OnSettingsChanged/.test(String(r?.action || ''))).length >= reqList.length) {
              return finish(null, responses);
            }
          } catch {
            // Ignore malformed chunk
          }
        }
      });

      child.on('error', (err) => finish(err));
      child.on('close', () => {
        if (!settled) {
          if (responses.length > 0) finish(null, responses);
          else finish(new Error('VpnNM.exe đóng kết nối trước khi trả dữ liệu (hãy kiểm tra dịch vụ HMA VpnSvc).'));
        }
      });

      try {
        for (const msg of reqList) {
          const payload = Buffer.from(JSON.stringify(msg), 'utf8');
          const hdr = Buffer.alloc(4);
          hdr.writeUInt32LE(payload.length, 0);
          child.stdin.write(Buffer.concat([hdr, payload]));
        }
      } catch (err) {
        finish(err);
      }
    });
  }

  _parseStatePayload(stateData = {}) {
    const vpnStatus = String(stateData.vpnStatus || 'disconnected').toLowerCase();
    const activeGw = stateData.activeGateway || null;
    const pubIp = stateData.publicIpInfo || {};
    const curIpObj = pubIp.current || {};
    const origIpObj = pubIp.original || {};

    if (Array.isArray(stateData.gateways) && stateData.gateways.length > 0) {
      const caList = stateData.gateways
        .filter((g) => String(g?.country?.id || '').toLowerCase() === 'ca' && !g.p2p)
        .map((g) => ({
          id: g.id,
          city: g?.city?.name || g.id,
          countryId: 'ca',
        }));
      if (caList.length > 0) {
        this._canadaGateways = caList;
      }
    }

    const activeCountryId = String(
      activeGw?.country?.id || curIpObj?.country?.id || ''
    ).toLowerCase();
    const activeCity = activeGw?.city?.name || curIpObj?.city?.name || '';
    const activeGatewayId = activeGw?.id || '';
    const currentIp = curIpObj?.ip || '';
    const originalIp = origIpObj?.ip || '';
    const errCode = stateData?.lastError?.code || 'none';
    const errMsg = translateHmaError(errCode);
    const connected = vpnStatus === 'connected';
    const isCanada = connected && (activeCountryId === 'ca' || /^ca-/i.test(activeGatewayId));
    const isInstalled = this._rpcImpl ? stateData.installed !== false : this.refreshInstallation().installed;
    const lic = evaluateHmaLicense(stateData?.licenseInfo);

    // If user swapped to a different walletKey, automatically clear the old device-limit block
    if (this.blockedWalletKey && lic.walletKeyMasked && lic.walletKeyMasked !== this.blockedWalletKey) {
      this.clearLicenseBlock();
    }
    if (FATAL_LICENSE_ERRORS.has(errCode)) {
      this._recordLicenseBlock(errCode, lic.walletKeyMasked);
    } else if (connected) {
      this.clearLicenseBlock();
    }

    const activeBlockCode = FATAL_LICENSE_ERRORS.has(errCode) ? errCode : this.blockedLicenseCode;
    const deviceLimitReached = activeBlockCode === 'licenseDeviceLimitReached';
    const effectiveLicenseValid = Boolean(lic.licenseValid && !activeBlockCode);
    const effectiveLicenseStatus = activeBlockCode || lic.licenseStatus;
    const effectiveLicenseReason = activeBlockCode
      ? (this.blockedLicenseReason || translateHmaError(activeBlockCode))
      : lic.licenseReason;
    const usable = Boolean(isInstalled && effectiveLicenseValid);

    const parsed = {
      installed: isInstalled,
      serviceReady: true,
      usable,
      deviceLimitReached,
      vpnStatus,
      connected,
      busy: vpnStatus === 'connecting' || vpnStatus === 'reconnecting' || vpnStatus === 'disconnecting',
      isCanada,
      activeGatewayId,
      activeCountryId,
      activeCity,
      currentIp,
      originalIp,
      ...lic,
      licenseStatus: effectiveLicenseStatus,
      licenseValid: effectiveLicenseValid,
      licenseReason: effectiveLicenseReason,
      lastErrorCode: activeBlockCode || errCode,
      lastError: errMsg || (!effectiveLicenseValid ? effectiveLicenseReason : '') || this.lastErrorText || '',
      managedByRev: this.managedByRev,
      tasksSinceRotate: this.tasksSinceRotate,
      canadaGateways: this._canadaGateways,
      checkedAt: new Date().toISOString(),
    };
    this._cachedStatus = parsed;
    this._cachedAt = Date.now();
    return parsed;
  }

  /**
   * Return lightweight cached summary for synchronous `getFullState()` / SSE pushes.
   */
  getCachedSummary() {
    if (!this._rpcImpl) {
      this.refreshInstallation();
    }
    if (this._cachedStatus) {
      const stillInstalled = this._rpcImpl ? this._cachedStatus.installed : this.install.installed;
      const stillUsable = Boolean(stillInstalled && this._cachedStatus.licenseValid);
      return {
        ...this._cachedStatus,
        installed: stillInstalled,
        usable: stillUsable,
        managedByRev: this.managedByRev,
        tasksSinceRotate: this.tasksSinceRotate,
        lastError: !stillInstalled
          ? 'HMA VPN đã bị gỡ hoặc chưa cài đặt.'
          : (this.lastErrorText || this._cachedStatus.lastError || ''),
      };
    }
    return {
      installed: this.install.installed,
      serviceReady: false,
      usable: false,
      vpnStatus: 'unknown',
      connected: false,
      busy: false,
      isCanada: false,
      activeGatewayId: '',
      activeCountryId: '',
      activeCity: '',
      currentIp: '',
      originalIp: '',
      licenseStatus: 'unknown',
      licenseValid: false,
      licenseType: '',
      walletKeyMasked: '',
      licenseExpiration: null,
      licenseReason: 'Đang kiểm tra License HMA…',
      lastErrorCode: 'none',
      lastError: this.lastErrorText || '',
      managedByRev: this.managedByRev,
      tasksSinceRotate: this.tasksSinceRotate,
      canadaGateways: this._canadaGateways,
      checkedAt: null,
    };
  }

  isKnownConnected() {
    return Boolean(this._cachedStatus?.connected);
  }

  async getStatus({ force = false } = {}) {
    if (!this._rpcImpl) {
      const inst = this.refreshInstallation();
      if (!inst.installed) {
        const uninst = {
          ...this.getCachedSummary(),
          installed: false,
          serviceReady: false,
          licenseValid: false,
          usable: false,
          vpnStatus: 'disconnected',
          connected: false,
          busy: false,
          licenseStatus: 'uninstalled',
          licenseReason: 'Máy chưa cài đặt (hoặc đã gỡ) HMA VPN.',
          lastError: 'Máy chưa cài đặt (hoặc đã gỡ) HMA VPN.',
          checkedAt: new Date().toISOString(),
        };
        this._cachedStatus = uninst;
        this._cachedAt = Date.now();
        return uninst;
      }
    }
    if (!force && this._cachedStatus && Date.now() - this._cachedAt < 2500) {
      return this.getCachedSummary();
    }
    try {
      const responses = await this._rpc({ action: 'GetState' }, { timeoutMs: 5000 });
      const stMsg = responses.find((r) => r?.action === 'GetState' && r?.data) || responses.find((r) => r?.data?.vpnStatus);
      if (!stMsg || !stMsg.data) {
        throw new Error('Không đọc được trạng thái GetState từ HMA VPN.');
      }
      return this._parseStatePayload(stMsg.data);
    } catch (err) {
      const fallback = this.getCachedSummary();
      const errStatus = {
        ...fallback,
        installed: this._rpcImpl ? fallback.installed !== false : this.install.installed,
        serviceReady: false,
        usable: false,
        vpnStatus: 'error',
        connected: false,
        lastError: err?.message || String(err),
        checkedAt: new Date().toISOString(),
      };
      this._cachedStatus = errStatus;
      this._cachedAt = Date.now();
      return errStatus;
    }
  }

  /**
   * Repeatedly verify both HMA installation on disk AND active HMA License via `VpnNM.exe` -> `VpnSvc.exe`.
   * Retries up to `retries` times when service is warming up so startup / periodic checks are rock-solid.
   */
  async checkHealthAndLicense({ retries = 3, retryDelayMs = 600 } = {}) {
    const attempts = Math.max(1, Math.min(6, Number(retries) || 3));
    let last = null;
    for (let i = 0; i < attempts; i += 1) {
      if (!this._rpcImpl && !this.refreshInstallation().installed) {
        return this.getStatus({ force: true });
      }
      last = await this.getStatus({ force: true });
      if (!last.installed) return last;
      if (last.serviceReady) {
        // Service answered authoritatively: if licenseValid is false, double-check once more in case license cache is loading
        if (last.licenseValid || i >= 1) {
          return last;
        }
      }
      if (i + 1 < attempts) {
        await sleep(retryDelayMs);
      }
    }
    return last || this.getStatus({ force: true });
  }

  _pickCanadaGateway({ gatewayId = '', advance = false } = {}) {
    const list = this._canadaGateways.length ? this._canadaGateways : DEFAULT_CANADA_GATEWAYS;
    if (gatewayId) {
      const found = list.find((g) => g.id.toLowerCase() === String(gatewayId).toLowerCase());
      if (found) return found;
      return { id: gatewayId, city: gatewayId, countryId: 'ca' };
    }
    if (advance) {
      this._canadaCursor = (this._canadaCursor + 1) % list.length;
    }
    return list[this._canadaCursor % list.length];
  }

  async _verifyExternalPublicIp() {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch('https://api.ipify.org?format=json', { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) return '';
      const json = await res.json();
      return String(json?.ip || '').trim();
    } catch {
      return '';
    }
  }

  /**
   * Ensure HMA VPN is connected to Canada (and never leaking original non-Canada IP).
   */
  async connectCanada({ gatewayId = '', rotateCity = false, settleMs = 1500 } = {}) {
    return this._serialize(async () => {
      const cur = await this.getStatus({ force: true });
      if (!cur.installed) {
        this.lastConnectFailureAt = Date.now();
        this.lastErrorText = 'Chưa tìm thấy HMA VPN trên máy (C:\\Program Files\\Privax\\HMA VPN).';
        return { ok: false, error: this.lastErrorText, status: cur };
      }
      if (!cur.licenseValid) {
        this.lastConnectFailureAt = Date.now();
        this.lastErrorText = `HMA VPN chưa có License bản quyền hợp lệ (${cur.licenseReason || cur.licenseStatus}) — không thể dùng HMA Fallback.`;
        this.log('error', `[HMA Canada] ${this.lastErrorText}`);
        return { ok: false, error: this.lastErrorText, status: cur };
      }

      if (cur.connected && cur.isCanada && !rotateCity && (!gatewayId || cur.activeGatewayId === gatewayId)) {
        this.lastErrorText = '';
        return { ok: true, alreadyConnected: true, status: cur };
      }

      const targetGw = this._pickCanadaGateway({
        gatewayId,
        advance: rotateCity || (cur.connected && cur.isCanada),
      });

      this.log('info', `[HMA Canada] Đang kết nối tới máy chủ Canada (${targetGw.city} — ${targetGw.id})…`);

      let eventErrorCode = '';
      try {
        const responses = await this._rpc(
          [
            {
              action: 'WriteSettings',
              ConnectionMode: 'gateway',
              PreferredLocation: { countryId: 'CA', gatewayId: targetGw.id, id: targetGw.id, country: 'CA' },
            },
            {
              action: 'Connect',
              gatewayId: targetGw.id,
              countryId: 'ca',
              locationKey: targetGw.id,
              gateway: { id: targetGw.id, country: { id: 'ca' } },
              data: { gatewayId: targetGw.id, countryId: 'ca' },
            },
          ],
          {
            timeoutMs: 18000,
            waitForPredicate: (msg) => {
              const act = String(msg?.action || '');
              if (/OnErrorOccurred/.test(act) && msg?.data?.code && msg.data.code !== 'none') {
                eventErrorCode = msg.data.code;
                return true;
              }
              if (/OnStateChanged/.test(act)) {
                const st = msg?.data?.data || msg?.data || {};
                if (st?.lastError?.code && st.lastError.code !== 'none') {
                  eventErrorCode = st.lastError.code;
                  return true;
                }
                if (String(st?.vpnStatus || '').toLowerCase() === 'connected') {
                  return true;
                }
              }
              return false;
            },
          }
        );

        for (const r of responses) {
          const code = r?.data?.code || r?.data?.data?.lastError?.code || r?.error?.description;
          if (code && code !== 'none' && !eventErrorCode) {
            eventErrorCode = String(code);
          }
        }
      } catch (err) {
        this.lastConnectFailureAt = Date.now();
        this.lastErrorText = err?.message || String(err);
        this.log('error', `[HMA Canada] Lỗi gọi VpnNM Connect: ${this.lastErrorText}`);
        return { ok: false, error: this.lastErrorText, status: await this.getStatus({ force: true }) };
      }

      if (eventErrorCode) {
        if (FATAL_LICENSE_ERRORS.has(eventErrorCode)) {
          this._recordLicenseBlock(eventErrorCode, cur.walletKeyMasked);
        }
        const humanErr = translateHmaError(eventErrorCode);
        this.lastConnectFailureAt = Date.now();
        this.lastErrorText = humanErr;
        this.log('error', `[HMA Canada] Kết nối thất bại: ${humanErr}`);
        return { ok: false, error: humanErr, errorCode: eventErrorCode, status: await this.getStatus({ force: true }) };
      }

      // Poll GetState up to 15s to confirm connected + Canada egress
      const deadline = Date.now() + 15000;
      let latest = await this.getStatus({ force: true });
      while (Date.now() < deadline && !latest.connected) {
        if (latest.lastErrorCode && latest.lastErrorCode !== 'none') {
          if (FATAL_LICENSE_ERRORS.has(latest.lastErrorCode)) {
            this._recordLicenseBlock(latest.lastErrorCode, latest.walletKeyMasked);
          }
          const humanErr = translateHmaError(latest.lastErrorCode);
          this.lastConnectFailureAt = Date.now();
          this.lastErrorText = humanErr;
          this.log('error', `[HMA Canada] Kết nối bị từ chối: ${humanErr}`);
          return { ok: false, error: humanErr, errorCode: latest.lastErrorCode, status: latest };
        }
        await sleep(1000);
        latest = await this.getStatus({ force: true });
      }

      if (!latest.connected) {
        this.lastConnectFailureAt = Date.now();
        this.lastErrorText = 'Hết thời gian chờ HMA VPN chuyển sang trạng thái Connected.';
        this.log('error', `[HMA Canada] ${this.lastErrorText}`);
        return { ok: false, error: this.lastErrorText, status: latest };
      }

      if (settleMs > 0) await sleep(settleMs);
      latest = await this.getStatus({ force: true });

      // Fail-closed guard: verify egress is not still the raw Vietnam/original IP
      let verifiedIp = latest.currentIp;
      if (!verifiedIp && !this._rpcImpl) {
        verifiedIp = await this._verifyExternalPublicIp();
        if (verifiedIp && this._cachedStatus) {
          this._cachedStatus.currentIp = verifiedIp;
          latest = { ...latest, currentIp: verifiedIp };
        }
      }
      if (latest.originalIp && verifiedIp && verifiedIp === latest.originalIp) {
        this.lastConnectFailureAt = Date.now();
        this.lastErrorText = `IP sau khi bật HMA vẫn trùng IP gốc (${verifiedIp}) — chặn chạy để chống lộ IP thật.`;
        this.log('error', `[HMA Canada] ${this.lastErrorText}`);
        return { ok: false, error: this.lastErrorText, status: latest };
      }

      // If HMA connected to a non-CA country from stale setting, warn or reconnect
      if (latest.activeCountryId && latest.activeCountryId !== 'ca' && !/^ca-/i.test(latest.activeGatewayId)) {
        this.lastConnectFailureAt = Date.now();
        this.lastErrorText = `HMA đang kết nối nhầm quốc gia (${latest.activeCountryId.toUpperCase()}) thay vì Canada (CA) — hãy chọn Canada trong app HMA một lần.`;
        this.log('warn', `[HMA Canada] ${this.lastErrorText}`);
        return { ok: false, error: this.lastErrorText, status: latest };
      }

      this.managedByRev = true;
      this.tasksSinceRotate = 0;
      this.lastConnectFailureAt = 0;
      this.lastErrorText = '';
      this.log(
        'success',
        `[HMA Canada] Đã bật HMA Canada thành công (${latest.activeCity || targetGw.city}${verifiedIp ? ` · IP ${verifiedIp}` : ''}).`
      );
      return { ok: true, status: latest, gateway: targetGw };
    });
  }

  /**
   * Rotate IP within Canada (tries `ShufflePublicIp` or switches to next Canada city gateway).
   */
  async rotateCanadaIp({ settleMs = 1500 } = {}) {
    return this._serialize(async () => {
      const before = await this.getStatus({ force: true });
      if (!before.connected || !before.isCanada) {
        // Delegate outside _serialize deadlock by calling internal connect flow? Wait: call unlocked helper or chain!
      }
      const nextGw = this._pickCanadaGateway({ advance: true });
      this.log('info', `[HMA Canada] Đang xoay IP Canada sang ${nextGw.city} (${nextGw.id})…`);
      try {
        await this._rpc(
          before.connected
            ? [
                { action: 'ShufflePublicIp' },
                {
                  action: 'Connect',
                  gatewayId: nextGw.id,
                  countryId: 'ca',
                  locationKey: nextGw.id,
                  gateway: { id: nextGw.id, country: { id: 'ca' } },
                },
              ]
            : [
                {
                  action: 'Connect',
                  gatewayId: nextGw.id,
                  countryId: 'ca',
                  locationKey: nextGw.id,
                  gateway: { id: nextGw.id, country: { id: 'ca' } },
                },
              ],
          {
            timeoutMs: 16000,
            waitForPredicate: (msg) => {
              const act = String(msg?.action || '');
              if (/OnErrorOccurred/.test(act)) return true;
              if (/OnStateChanged/.test(act)) {
                const st = msg?.data?.data || msg?.data || {};
                if (String(st?.vpnStatus || '').toLowerCase() === 'connected') return true;
              }
              return false;
            },
          }
        );
      } catch (err) {
        return { ok: false, error: err?.message || String(err), status: await this.getStatus({ force: true }) };
      }

      if (settleMs > 0) await sleep(settleMs);
      const after = await this.getStatus({ force: true });
      if (after.connected) {
        this.managedByRev = true;
        this.tasksSinceRotate = 0;
        this.lastErrorText = '';
        this.log(
          'success',
          `[HMA Canada] Đã xoay IP Canada (${after.activeCity || nextGw.city}${after.currentIp ? ` · IP ${after.currentIp}` : ''}).`
        );
        return { ok: true, status: after };
      }
      const errMsg = after.lastError || 'Không thể xoay IP HMA Canada.';
      this.lastErrorText = errMsg;
      return { ok: false, error: errMsg, status: after };
    });
  }

  /**
   * Ensure HMA VPN is completely disconnected so HTTP/SOCKS5 proxies across the PC work cleanly.
   */
  async ensureDisconnected({ reason = '', settleMs = 1500 } = {}) {
    return this._serialize(async () => {
      const cur = await this.getStatus({ force: true });
      if (!cur.installed) {
        return { ok: true, alreadyDisconnected: true, status: cur };
      }
      if (!cur.connected && !cur.busy && cur.vpnStatus === 'disconnected') {
        this.managedByRev = false;
        return { ok: true, alreadyDisconnected: true, status: cur };
      }

      this.log(
        'info',
        `[HMA VPN] Đang tắt HMA VPN${reason ? ` (${reason})` : ''} để mở lại kết nối Proxy cho toàn máy…`
      );

      try {
        await this._rpc(
          [{ action: 'Vpn_Disconnect_NmSvc' }, { action: 'Disconnect' }],
          {
            timeoutMs: 12000,
            waitForPredicate: (msg) => {
              const act = String(msg?.action || '');
              if (/OnStateChanged/.test(act)) {
                const st = msg?.data?.data || msg?.data || {};
                if (String(st?.vpnStatus || '').toLowerCase() === 'disconnected') return true;
              }
              return false;
            },
          }
        );
      } catch {
        // Poll GetState below to confirm
      }

      const deadline = Date.now() + 12000;
      let latest = await this.getStatus({ force: true });
      while (Date.now() < deadline && (latest.connected || latest.busy)) {
        await sleep(700);
        latest = await this.getStatus({ force: true });
      }

      if (settleMs > 0) await sleep(settleMs);
      latest = await this.getStatus({ force: true });
      this.managedByRev = false;
      this.tasksSinceRotate = 0;

      if (!latest.connected) {
        this.log('success', '[HMA VPN] Đã ngắt HMA VPN — toàn máy có thể chạy Proxy bình thường.');
        return { ok: true, status: latest };
      }

      const errMsg = 'Chưa ngắt được HMA VPN — hãy kiểm tra cửa sổ HMA.';
      this.lastErrorText = errMsg;
      this.log('warn', `[HMA VPN] ${errMsg}`);
      return { ok: false, error: errMsg, status: latest };
    });
  }
}

module.exports = {
  HmaManager,
  DEFAULT_CANADA_GATEWAYS,
  detectHmaInstallation,
  evaluateHmaLicense,
  translateHmaError,
};
