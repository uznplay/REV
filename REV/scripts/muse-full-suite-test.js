'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const revAppDir = path.join(__dirname, '..');
const museDir = path.join(revAppDir, 'components', 'muse-studio');
const devMuseDir = path.join(revAppDir, '..', 'components', 'muse-studio');

const { MuseStore } = require(path.join(museDir, 'store'));
const { MuseEngine } = require(path.join(museDir, 'engine'));
const { HmaManager, evaluateHmaLicense, detectHmaInstallation } = require(path.join(museDir, 'hma-manager'));
const {
  parseProxy,
  classifyReply,
  pickNextAccount,
  DEFAULT_SETTINGS,
} = require(path.join(museDir, 'muse-logic'));

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const results = [];
async function runCase(id, title, fn) {
  const t0 = Date.now();
  try {
    const detail = (await fn()) || '';
    const ms = Date.now() - t0;
    results.push({ id, title, ok: true, ms, detail });
    console.log(`[PASS] ${id} (${ms}ms) — ${title}${detail ? ` | ${detail}` : ''}`);
  } catch (err) {
    const ms = Date.now() - t0;
    results.push({ id, title, ok: false, ms, error: err?.message || String(err) });
    console.error(`[FAIL] ${id} (${ms}ms) — ${title}\n       -> ${err?.message || err}`);
  }
}

async function main() {
  // TC-01: Syntax check all modified JS files
  await runCase('TC-01', 'Cú pháp toàn bộ module JS (Muse Studio + REV Electron)', () => {
    const files = [
      'components/muse-studio/hma-manager.js',
      'components/muse-studio/muse-logic.js',
      'components/muse-studio/store.js',
      'components/muse-studio/muse-driver.js',
      'components/muse-studio/engine.js',
      'components/muse-studio/routes.js',
      'components/muse-studio/mcp-tools.js',
      'src/electron/component-manager.js',
      'src/electron/ui/renderer.js',
    ];
    for (const rel of files) {
      execFileSync(process.execPath, ['--check', path.join(revAppDir, rel)]);
    }
    return `${files.length} files OK`;
  });

  // TC-02: Light UI structure & inline JS syntax
  await runCase('TC-02', 'Giao diện sáng Muse Studio (Donk Switch) & cú pháp script inline', () => {
    const html = fs.readFileSync(path.join(museDir, 'ui', 'index.html'), 'utf8');
    assert.ok(html.includes('--sidebar-bg: #f6f6f7'), 'Thiếu theme sidebar sáng');
    assert.ok(html.includes('data-tab="hma"'), 'Thiếu tab HMA Canada trên sidebar');
    assert.ok(html.includes('data-tab="logs"'), 'Thiếu tab Nhật ký trên sidebar');
    assert.ok(html.includes('data-s="hma_fallback_enabled"'), 'Thiếu toggle hma_fallback_enabled');
    assert.ok(html.includes('data-s="min_account_gap_seconds"'), 'Thiếu input min_account_gap_seconds');
    assert.ok(html.includes('colspan="8" class="muted" style="text-align:center;padding:36px">Chưa có proxy'), 'colspan bảng Proxy phải = 8');
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/i);
    assert.ok(scriptMatch, 'Không tìm thấy thẻ <script>');
    new vm.Script(scriptMatch[1], { filename: 'muse-ui-inline.js' });
    return 'Sidebar + Light theme + colspan=8 + JS OK';
  });

  // TC-03: Regression test for Launcher bug when dismissing HMA onboarding modal
  await runCase('TC-03', 'Chống lỗi đè tab New Tab lên màn hình Launcher khi bấm chọn HMA', () => {
    const renderer = fs.readFileSync(path.join(revAppDir, 'src', 'electron', 'ui', 'renderer.js'), 'utf8');
    const fnStart = renderer.indexOf('const closeHmaModal');
    assert.ok(fnStart >= 0, 'Thiếu hàm closeHmaModal');
    const block = renderer.slice(fnStart, fnStart + 420);
    assert.ok(block.includes("currentAppMode === 'launcher'"), 'Phải kiểm tra đang ở chế độ launcher');
    assert.ok(block.includes('setTabsHidden?.(true)'), 'Ở chế độ launcher phải giữ ẩn BrowserView');
    assert.ok(block.includes('if (!inLauncher)'), 'Chỉ được gọi setTabsHidden(false) khi không ở launcher');
    return 'Launcher guard verified';
  });

  // TC-04: HMA License validator
  await runCase('TC-04', 'Kiểm tra License HMA (không có bản quyền / hết hạn / hợp lệ / che key)', () => {
    assert.strictEqual(evaluateHmaLicense(null).licenseValid, false);
    assert.strictEqual(evaluateHmaLicense({ status: 'noSubscription' }).licenseValid, false);
    assert.strictEqual(evaluateHmaLicense({ status: 'valid', expirationTimestamp: 1000 }).licenseValid, false);
    const v = evaluateHmaLicense({
      status: 'valid',
      type: 'subscription',
      walletKey: 'ABCD12-EFGH34-IJKL56',
      expirationTimestamp: Math.floor((Date.now() + 86400000 * 30) / 1000),
    });
    assert.strictEqual(v.licenseValid, true);
    assert.strictEqual(v.walletKeyMasked, 'ABCD12-****-IJKL56');
    return 'Unlicensed/Expired/Valid/Mask OK';
  });

  // TC-05: licenseDeviceLimitReached & walletKey swap recovery
  await runCase('TC-05', 'Xử lý key HMA đạt giới hạn thiết bị & tự mở khóa khi đổi key mới', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc05-'));
    try {
      let key = '3X2PG3-LHRD5J-4J4KTE';
      let limited = true;
      const rpc = async (msgs) => {
        const out = [];
        for (const m of Array.isArray(msgs) ? msgs : [msgs]) {
          if (m.action === 'GetState') {
            out.push({
              action: 'GetState',
              data: {
                installed: true,
                vpnStatus: 'disconnected',
                gateways: [{ id: 'CA-ON-TORONTO', city: { name: 'Toronto' }, country: { id: 'ca' }, p2p: false }],
                publicIpInfo: { original: { ip: '171.229.63.145', country: { id: 'vn' } } },
                lastError: { code: 'none' },
                licenseInfo: { status: 'valid', type: 'trial', walletKey: key, expirationTimestamp: Math.floor((Date.now() + 86400000 * 10) / 1000) },
              },
            });
          } else if (m.action === 'Connect') {
            out.push(limited
              ? { action: 'Vpn_OnErrorOccurred_SvcNm', data: { code: 'licenseDeviceLimitReached', source: 'connection' } }
              : { action: 'Vpn_OnStateChanged_SvcNm', data: { data: { vpnStatus: 'connected', lastError: { code: 'none' } } } });
          } else out.push({ action: m.action, data: null });
        }
        return out;
      };
      const store = new MuseStore(tmp, { hmaInstalled: true });
      const eng = new MuseEngine(store);
      clearInterval(eng._loopTimer);
      clearInterval(eng._hmaWatchTimer);
      eng.hma = new HmaManager({ log: () => {}, rpcImpl: rpc });

      const c1 = await eng.hma.connectCanada({ settleMs: 10 });
      assert.strictEqual(c1.ok, false);
      assert.strictEqual(c1.status.usable, false);
      assert.strictEqual(c1.status.deviceLimitReached, true);

      const rec1 = await eng.reconcileHmaAvailability({ retries: 1, source: 'after_limit' });
      assert.strictEqual(rec1.shouldPromptOnboarding, false);
      assert.strictEqual(store.getSettings().hma_fallback_enabled, false);

      key = 'NEWKEY-AAAAAA-BBBBBB';
      limited = false;
      const rec2 = await eng.reconcileHmaAvailability({ retries: 1, source: 'new_key' });
      assert.strictEqual(rec2.usable, true);
      eng.shutdown();
      return 'Auto-disable on limit + auto-recover on key swap OK';
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // TC-06: Startup re-check + Ask once + Auto-disable on uninstall
  await runCase('TC-06', 'Vòng đời mở app: Chưa License -> Hợp lệ (Hỏi 1 lần) -> Gỡ HMA tự tắt', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc06-'));
    try {
      let installed = true;
      let licStatus = 'noSubscription';
      let calls = 0;
      const rpc = async () => {
        calls += 1;
        return [{
          action: 'GetState',
          data: {
            installed,
            vpnStatus: 'disconnected',
            lastError: { code: 'none' },
            licenseInfo: licStatus === 'valid'
              ? { status: 'valid', type: 'trial', walletKey: 'WKEY11-222222-333333', expirationTimestamp: Math.floor((Date.now() + 86400000 * 10) / 1000) }
              : { status: licStatus },
          },
        }];
      };
      const store = new MuseStore(tmp);
      store._hmaInstalledOverride = true;
      const eng = new MuseEngine(store);
      clearInterval(eng._loopTimer);
      clearInterval(eng._hmaWatchTimer);
      eng.hma = new HmaManager({ log: () => {}, rpcImpl: rpc });

      const b1 = await eng.reconcileHmaAvailability({ retries: 2 });
      assert.strictEqual(b1.usable, false);
      assert.strictEqual(b1.shouldPromptOnboarding, false);

      licStatus = 'valid';
      const b2 = await eng.reconcileHmaAvailability({ retries: 2 });
      assert.strictEqual(b2.shouldPromptOnboarding, true);

      await eng.submitHmaOnboarding({ enabled: true });
      const prevCalls = calls;
      const b3 = await eng.reconcileHmaAvailability({ retries: 2 });
      assert.ok(calls > prevCalls);
      assert.strictEqual(b3.shouldPromptOnboarding, false);

      installed = false;
      store._hmaInstalledOverride = false;
      const b4 = await eng.reconcileHmaAvailability({ retries: 2 });
      assert.strictEqual(b4.autoDisabledNow, true);
      assert.strictEqual(store.getSettings().hma_fallback_enabled, false);
      eng.shutdown();
      return 'Unlicensed -> Ask-Once -> No-Reprompt -> Uninstall-Disable OK';
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // TC-07: Machine without HMA
  await runCase('TC-07', 'Máy KHÔNG cài HMA: mặc định 2 TK/proxy không hỏng + chặn 0 proxy lộ IP gốc', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc07-'));
    try {
      const store = new MuseStore(tmp, { hmaInstalled: false, hmaLicensed: false });
      assert.throws(() => store.addAccount({ name: 'Zero', email: 'z@ex.com' }), /chưa cài đặt HMA VPN/i);
      const p1 = store.addProxy(parseProxy('203.0.113.10:8080:u:p'));
      const p2 = store.addProxy(parseProxy('203.0.113.11:8080:u:p'));
      store.updateProxy(p1.id, { status: 'ok' });
      store.updateProxy(p2.id, { status: 'ok' });
      const accs = [1, 2, 3, 4, 5].map((i) => store.addAccount({ name: `A${i}`, email: `a${i}@ex.com` }));
      assert.strictEqual(accs.filter((a) => a.proxy_id === null).length, 0);
      const counts = [accs.filter((a) => a.proxy_id === p1.id).length, accs.filter((a) => a.proxy_id === p2.id).length].sort();
      assert.deepStrictEqual(counts, [2, 3]);
      return '0-proxy blocked; 5 acc / 2 proxy balanced [2,3]';
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // TC-08: Strict cap with HMA installed
  await runCase('TC-08', 'Máy CÓ HMA: khóa cứng ≤ 2 TK/proxy, không dồn proxy sống', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc08-'));
    try {
      const store = new MuseStore(tmp, { hmaInstalled: true, hmaLicensed: true });
      const p1 = store.addProxy(parseProxy('198.51.100.1:8080:u:p'));
      store.updateProxy(p1.id, { status: 'ok' });
      const accs = [1, 2, 3, 4, 5].map((i) => store.addAccount({ name: `B${i}`, email: `b${i}@ex.com` }));
      assert.strictEqual(accs.filter((a) => a.proxy_id === p1.id).length, 2);
      assert.strictEqual(accs.filter((a) => a.proxy_id === null).length, 3);
      for (const a of accs) store.updateAccount(a.id, { proxy_id: p1.id });
      const res = store.autoAssignProxies();
      assert.strictEqual(res.assigned, 2);
      assert.strictEqual(res.hmaFallbackCount, 3);
      return 'Strict 2/proxy + auto-unpile 5->2(+3 HMA)';
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // TC-09: Checkpoint reclamation, delete backfill, dirty-proxy quarantine
  await runCase('TC-09', 'Checkpoint & Xoá TK: thu hồi suất proxy, đôn TK dự phòng & khóa IP bẩn', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc09-'));
    try {
      const store = new MuseStore(tmp, { hmaInstalled: true, hmaLicensed: true });
      const p1 = store.addProxy(parseProxy('198.51.100.2:8080:u:p'));
      store.updateProxy(p1.id, { status: 'ok' });
      const accs = [1, 2, 3, 4].map((i) => {
        const a = store.addAccount({ name: `C${i}`, email: `c${i}@ex.com` });
        return store.updateAccount(a.id, { cookie_status: 'ok', cookie_count: 5 });
      });
      const cp1 = store.markAccountCheckpointed(accs[0].id, 'checkpoint');
      assert.strictEqual(cp1.proxyQuarantined, false);
      assert.strictEqual(store.getAccount(accs[2].id).proxy_id, p1.id);
      store.deleteAccount(accs[1].id);
      assert.strictEqual(store.getAccount(accs[3].id).proxy_id, p1.id);
      const cp2 = store.markAccountCheckpointed(accs[2].id, 'checkpoint');
      assert.strictEqual(cp2.proxyQuarantined, true);
      assert.strictEqual(store.getProxy(p1.id).status, 'cooldown');
      assert.strictEqual(store.getAccount(accs[3].id).proxy_id, null);
      return 'Reclaim + Backfill + 30m Dirty-IP quarantine OK';
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // TC-10: Mutual-exclusion Proxy <-> HMA Canada wave switching
  await runCase('TC-10', 'Chuyển pha loại trừ Proxy ↔ HMA Canada & tự ngắt HMA khi xong hàng đợi', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc10-'));
    try {
      const store = new MuseStore(tmp, { hmaInstalled: true, hmaLicensed: true });
      store.updateSettings({ max_accounts_per_proxy: 1, delay_between_tasks: 0, min_account_gap_seconds: 0, total_threads: 4, concurrent_accounts: 4 });
      const p1 = store.addProxy(parseProxy('198.51.100.3:8080:u:p'));
      store.updateProxy(p1.id, { status: 'ok' });
      const aProxy = store.updateAccount(store.addAccount({ name: 'P', email: 'p@ex.com' }).id, { cookie_status: 'ok', cookie_count: 5 });
      const aHma = store.updateAccount(store.addAccount({ name: 'H', email: 'h@ex.com' }).id, { cookie_status: 'ok', cookie_count: 5 });
      assert.strictEqual(aProxy.proxy_id, p1.id);
      assert.strictEqual(aHma.proxy_id, null);

      const vpn = { connected: true, log: [] };
      const rpc = async (msgs) => {
        const out = [];
        for (const m of Array.isArray(msgs) ? msgs : [msgs]) {
          if (m.action === 'GetState') {
            out.push({
              action: 'GetState',
              data: {
                installed: true,
                vpnStatus: vpn.connected ? 'connected' : 'disconnected',
                activeGateway: vpn.connected ? { id: 'CA-ON-TORONTO', city: { name: 'Toronto' }, country: { id: 'ca' } } : null,
                gateways: [{ id: 'CA-ON-TORONTO', city: { name: 'Toronto' }, country: { id: 'ca' }, p2p: false }],
                publicIpInfo: { current: { ip: vpn.connected ? '149.88.1.2' : '171.229.63.145', country: { id: vpn.connected ? 'ca' : 'vn' } }, original: { ip: '171.229.63.145', country: { id: 'vn' } } },
                lastError: { code: 'none' },
                licenseInfo: { status: 'valid', expirationTimestamp: Math.floor((Date.now() + 86400000 * 10) / 1000) },
              },
            });
          } else if (m.action === 'Connect') {
            vpn.connected = true;
            vpn.log.push('CONNECT');
            out.push({ action: 'Vpn_OnStateChanged_SvcNm', data: { data: { vpnStatus: 'connected' } } });
          } else if (m.action === 'Disconnect' || m.action === 'Vpn_Disconnect_NmSvc') {
            if (vpn.connected) { vpn.connected = false; vpn.log.push('DISCONNECT'); }
            out.push({ action: 'Vpn_OnStateChanged_SvcNm', data: { data: { vpnStatus: 'disconnected' } } });
          } else out.push({ action: m.action, data: null });
        }
        return out;
      };

      const eng = new MuseEngine(store);
      clearInterval(eng._loopTimer);
      clearInterval(eng._hmaWatchTimer);
      eng.hma = new HmaManager({ log: () => {}, rpcImpl: rpc });
      const oc = eng.hma.connectCanada.bind(eng.hma);
      const od = eng.hma.ensureDisconnected.bind(eng.hma);
      eng.hma.connectCanada = (o = {}) => oc({ ...o, settleMs: 10 });
      eng.hma.ensureDisconnected = (o = {}) => od({ ...o, settleMs: 10 });
      eng.driver.generateOnce = async ({ account, task }) => {
        await eng.prepareNetworkForAccount(account);
        await sleep(70);
        if (account.id === aProxy.id) store.updateAccount(aProxy.id, { quota_exhausted: true });
        return { outputs: [{ type: 'image', path: path.join(tmp, `${task.id}.png`), bytes: 100 }] };
      };

      const [t1, t2] = store.addTasks([
        { prompt: 'p1', type: 'video' },
        { prompt: 'p2', type: 'image' },
      ]);
      eng.queue.push(t1.id, t2.id);
      await eng._dispatch();
      assert.strictEqual(vpn.connected, false);
      await sleep(130);
      await eng._dispatch();
      assert.strictEqual(vpn.connected, true);
      await sleep(140);
      assert.strictEqual(vpn.connected, false);
      assert.deepStrictEqual(vpn.log, ['DISCONNECT', 'CONNECT', 'DISCONNECT']);
      eng.shutdown();
      return 'DISCONNECT -> Proxy -> CONNECT(CA) -> DISCONNECT OK';
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // TC-11: Accurate Muse reply / limit classification
  await runCase('TC-11', 'Phân loại trả lời & báo limit Muse (hourly/daily/weekly/working/refusal)', () => {
    assert.strictEqual(classifyReply("You've reached your weekly video generation limit"), 'weekly_limit');
    assert.strictEqual(classifyReply('video_daily_budget_exhausted'), 'daily_limit');
    assert.strictEqual(classifyReply('Daily limit reached, come back tomorrow'), 'daily_limit');
    assert.strictEqual(classifyReply('Hourly video rate limit, please slow down'), 'quota');
    assert.strictEqual(classifyReply("I'm generating your video now, I'll send it when it's ready"), 'working');
    assert.strictEqual(classifyReply('Which style would you like me to use?'), 'clarify');
    assert.strictEqual(classifyReply("I'm sorry, I can't generate that content due to safety guidelines"), 'refusal');
    return '7/7 reply classes accurate';
  });

  // TC-12: Anti-rapid-fire defaults & account gap pacing
  await runCase('TC-12', 'Chống Rapid-Fire: mặc định an toàn & giãn cách tối thiểu từng tài khoản', () => {
    assert.strictEqual(DEFAULT_SETTINGS.nudge_count, 0, 'nudge_count mặc định phải = 0');
    assert.ok(DEFAULT_SETTINGS.video_timeout >= 420, 'video_timeout mặc định phải >= 420s');
    assert.ok(DEFAULT_SETTINGS.delay_between_tasks >= 12, 'delay_between_tasks mặc định phải >= 12s');
    assert.ok(DEFAULT_SETTINGS.min_account_gap_seconds >= 25, 'min_account_gap_seconds mặc định phải >= 25s');

    const now = Date.now();
    const accounts = [
      { id: 'a1', stt: 1, enabled: true, proxy_id: 'p1', cookie_status: 'ok', cookie_count: 5, threads: 1 },
      { id: 'a2', stt: 2, enabled: true, proxy_id: 'p2', cookie_status: 'ok', cookie_count: 5, threads: 1 },
    ];
    const p1 = pickNextAccount({
      accounts,
      runningByAccount: {},
      lastActivityByAccount: { a1: now - 5000, a2: now - 60000 },
      minAccountGapMs: 25000,
      taskType: 'video',
      cursor: 0,
    });
    assert.strictEqual(p1.account.id, 'a2', 'Phải bỏ qua a1 đang trong gap 25s');

    const p2 = pickNextAccount({
      accounts,
      runningByAccount: {},
      lastActivityByAccount: { a1: now - 5000, a2: now - 3000 },
      minAccountGapMs: 25000,
      taskType: 'video',
      cursor: 0,
    });
    assert.strictEqual(p2.account, null, 'Khi cả 2 TK đều chưa đủ gap 25s phải tạm chờ');
    return 'Defaults safe + per-account cooldown gap enforced';
  });

  // TC-13: Sync verification between repo source & dev component folder
  await runCase('TC-13', 'Đồng bộ 2 thư mục component (REV/REV/components vs REV/components)', () => {
    const checkFiles = ['ui/index.html', 'hma-manager.js', 'engine.js', 'muse-driver.js', 'muse-logic.js'];
    for (const f of checkFiles) {
      const s1 = fs.readFileSync(path.join(museDir, f));
      const s2 = fs.readFileSync(path.join(devMuseDir, f));
      assert.ok(s1.equals(s2), `File bị lệch: ${f}`);
    }
    return `${checkFiles.length}/${checkFiles.length} files identical`;
  });

  // TC-14: Live HMA check (read-only)
  await runCase('TC-14', 'Kiểm tra cài đặt HMA thực tế trên máy', () => {
    const inst = detectHmaInstallation();
    assert.strictEqual(typeof inst.installed, 'boolean');
    return inst.installed ? `Installed at ${inst.dir}` : 'Not installed (graceful Proxy-only mode)';
  });

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nSUMMARY: ${passed}/${results.length} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
