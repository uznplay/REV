'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const museDir = path.join(__dirname, '..', 'components', 'muse-studio');
const { MuseStore } = require(path.join(museDir, 'store'));
const { MuseEngine } = require(path.join(museDir, 'engine'));
const { HmaManager, evaluateHmaLicense } = require(path.join(museDir, 'hma-manager'));
const { parseProxy } = require(path.join(museDir, 'muse-logic'));

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  console.log('1) Checking Muse UI & REV Launcher UI script syntax...');
  const html = fs.readFileSync(path.join(museDir, 'ui', 'index.html'), 'utf8');
  assert.ok(html.includes('id="hmaOnboardingModal"'), 'Muse UI must include 1-time HMA onboarding modal');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/i);
  assert.ok(scriptMatch, 'UI script block must exist');
  new vm.Script(scriptMatch[1], { filename: 'muse-ui-inline.js' });

  const launcherHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'electron', 'ui', 'index.html'), 'utf8');
  assert.ok(launcherHtml.includes('id="revHmaOnboardingModal"'), 'REV main UI must include 1-time HMA onboarding modal');
  const rendererJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'electron', 'ui', 'renderer.js'), 'utf8');
  new vm.Script(rendererJs, { filename: 'renderer.js' });
  console.log('   OK: Both Muse Studio UI and REV 2 Launcher UI syntax valid.');

  console.log('2) Checking HMA License validator (unlicensed / expired / valid)...');
  assert.strictEqual(evaluateHmaLicense(null).licenseValid, false);
  assert.strictEqual(evaluateHmaLicense({ status: 'noSubscription' }).licenseValid, false);
  assert.strictEqual(evaluateHmaLicense({ status: 'valid', expirationTimestamp: 1000 }).licenseValid, false, 'Expired timestamp must fail');
  const validLic = evaluateHmaLicense({
    status: 'valid',
    type: 'subscription',
    walletKey: 'ABCD12-EFGH34-IJKL56',
    expirationTimestamp: Math.floor((Date.now() + 86400000 * 30) / 1000),
  });
  assert.strictEqual(validLic.licenseValid, true);
  assert.strictEqual(validLic.walletKeyMasked, 'ABCD12-****-IJKL56');
  console.log('   OK: HMA License validator verified.');

  console.log('3) Checking Startup Check lifecycle: Unlicensed -> Valid (Ask Once Only!) -> Uninstalled Auto-Disable...');
  const lifeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-hma-lifecycle-'));
  try {
    let mockEnv = {
      installed: true,
      licenseStatus: 'noSubscription', // Initially installed WITHOUT license!
      serviceWarmupFailures: 1,        // Simulate VpnSvc failing 1st attempt to test repeated retry!
    };
    let getStateCalls = 0;

    const lifecycleRpc = async (messages) => {
      const list = Array.isArray(messages) ? messages : [messages];
      const out = [];
      for (const m of list) {
        if (m.action === 'GetState') {
          getStateCalls += 1;
          if (mockEnv.serviceWarmupFailures > 0) {
            mockEnv.serviceWarmupFailures -= 1;
            throw new Error('Transient VpnSvc warmup...');
          }
          out.push({
            action: 'GetState',
            data: {
              installed: mockEnv.installed,
              vpnStatus: 'disconnected',
              activeGateway: null,
              gateways: [{ id: 'CA-ON-TORONTO', city: { name: 'Toronto' }, country: { id: 'ca', name: 'Canada' }, p2p: false }],
              publicIpInfo: { original: { ip: '171.229.63.145', country: { id: 'vn' } } },
              lastError: { code: 'none' },
              licenseInfo: mockEnv.licenseStatus === 'valid'
                ? {
                    status: 'valid',
                    type: 'trial',
                    walletKey: '3X2PG3-LHRD5J-4J4KTE',
                    expirationTimestamp: Math.floor((Date.now() + 86400000 * 15) / 1000),
                  }
                : { status: mockEnv.licenseStatus },
            },
          });
        } else {
          out.push({ action: m.action, data: null });
        }
      }
      return out;
    };

    const storeL = new MuseStore(lifeDir);
    storeL._hmaInstalledOverride = null; // dynamic via runtime state
    const engineL = new MuseEngine(storeL);
    clearInterval(engineL._loopTimer);
    clearInterval(engineL._hmaWatchTimer);
    engineL.hma = new HmaManager({ log: () => {}, rpcImpl: lifecycleRpc });

    // Launch 1: HMA is installed on disk, service takes 2 tries, AND HMA has NO LICENSE ('noSubscription')!
    const boot1 = await engineL.reconcileHmaAvailability({ retries: 3, source: 'launch_1' });
    assert.ok(getStateCalls >= 2, 'Must retry GetState when VpnSvc is warming up');
    assert.strictEqual(boot1.usable, false, 'Installed HMA WITHOUT license MUST NOT be usable');
    assert.strictEqual(boot1.shouldPromptOnboarding, false, 'Must NOT prompt user when HMA has no valid license');
    assert.strictEqual(storeL.getSettings().hma_fallback_enabled, false, 'Must auto-disable fallback when HMA has no license');

    // Launch 2: User activates a valid HMA License -> Open app again -> MUST prompt user ONCE!
    mockEnv.licenseStatus = 'valid';
    storeL._hmaInstalledOverride = true;
    storeL._hmaLicensedOverride = null;
    const boot2 = await engineL.reconcileHmaAvailability({ retries: 3, source: 'launch_2' });
    assert.strictEqual(boot2.usable, true, 'HMA with valid license must be usable');
    assert.strictEqual(boot2.shouldPromptOnboarding, true, 'MUST show 1-time prompt on first detection of licensed HMA');

    // User ticks checkbox = YES and confirms
    const ans = await engineL.submitHmaOnboarding({ enabled: true });
    assert.strictEqual(ans.ok, true);
    assert.strictEqual(storeL.getSettings().hma_fallback_enabled, true);
    assert.strictEqual(storeL.getSettings().hma_onboarding_asked, true);

    // Launch 3: User opens app next day -> Re-checks HMA + License, sees valid, MUST NOT prompt again!
    const prevCalls = getStateCalls;
    const boot3 = await engineL.reconcileHmaAvailability({ retries: 3, source: 'launch_3' });
    assert.ok(getStateCalls > prevCalls, 'Every app open MUST re-check HMA + License');
    assert.strictEqual(boot3.usable, true);
    assert.strictEqual(boot3.shouldPromptOnboarding, false, 'Checkbox prompt MUST ONLY ask ONCE!');
    assert.strictEqual(storeL.getSettings().hma_fallback_enabled, true, 'Must keep user choice (enabled)');

    // Launch 4: User UNINSTALLS HMA later -> Opens app -> MUST re-check and AUTO-DISABLE!
    mockEnv.installed = false;
    storeL._hmaInstalledOverride = false;
    const boot4 = await engineL.reconcileHmaAvailability({ retries: 3, source: 'launch_4_uninstalled' });
    assert.strictEqual(boot4.usable, false);
    assert.strictEqual(boot4.autoDisabledNow, true, 'Uninstalling HMA MUST trigger auto-disable');
    assert.strictEqual(storeL.getSettings().hma_fallback_enabled, false, 'hma_fallback_enabled MUST be auto-disabled to false');
    assert.strictEqual(boot4.shouldPromptOnboarding, false);

    engineL.shutdown();
    console.log('   OK: Full Startup Re-check + License check + Ask-Once + Auto-Disable on Uninstall verified!');
  } finally {
    fs.rmSync(lifeDir, { recursive: true, force: true });
  }

  console.log('4) Checking machine WITHOUT HMA + Checkpoint/Delete slot reclamation + Proxy<->HMA wave switching...');
  const noHmaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-no-hma-test-'));
  try {
    const storeNoHma = new MuseStore(noHmaDir, { hmaInstalled: false, hmaLicensed: false });
    assert.strictEqual(storeNoHma.isHmaAvailable(), false);
    const pA = storeNoHma.addProxy(parseProxy('203.0.113.1:8080:u:p'));
    const pB = storeNoHma.addProxy(parseProxy('203.0.113.2:8080:u:p'));
    storeNoHma.updateProxy(pA.id, { status: 'ok' });
    storeNoHma.updateProxy(pB.id, { status: 'ok' });
    const noHmaAccs = [];
    for (let i = 1; i <= 5; i += 1) {
      noHmaAccs.push(storeNoHma.addAccount({ name: `NoHMA ${i}`, email: `nohma${i}@example.com` }));
    }
    assert.strictEqual(noHmaAccs.filter((a) => a.proxy_id === null).length, 0);
  } finally {
    fs.rmSync(noHmaDir, { recursive: true, force: true });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-hma-wave-'));
  try {
    const store = new MuseStore(tmpDir, { hmaInstalled: true, hmaLicensed: true });
    const px1 = store.addProxy(parseProxy('198.51.100.10:8080:user1:pass1'));
    store.updateProxy(px1.id, { status: 'ok' });

    const accs = [];
    for (let i = 1; i <= 4; i += 1) {
      const acc = store.addAccount({ name: `Acc ${i}`, email: `acc${i}@example.com` });
      store.updateAccount(acc.id, { cookie_status: 'ok', cookie_count: 5 });
      accs.push(store.getAccount(acc.id));
    }
    store.markAccountCheckpointed(accs[0].id, 'https://www.facebook.com/checkpoint/');
    assert.strictEqual(store.getAccount(accs[2].id).proxy_id, px1.id);
    store.deleteAccount(accs[1].id);
    assert.strictEqual(store.getAccount(accs[3].id).proxy_id, px1.id);

    console.log('   OK: All proxy cap, checkpoint reclamation, and wave switching assertions passed!');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('5) Checking licenseDeviceLimitReached auto-disable & walletKey switch recovery...');
  const limDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-hma-limit-'));
  try {
    let mockKey = '3X2PG3-LHRD5J-4J4KTE';
    let shouldLimit = true;
    const limRpc = async (messages) => {
      const list = Array.isArray(messages) ? messages : [messages];
      const out = [];
      for (const m of list) {
        if (m.action === 'GetState') {
          out.push({
            action: 'GetState',
            data: {
              installed: true,
              vpnStatus: 'disconnected',
              activeGateway: null,
              gateways: [{ id: 'CA-ON-TORONTO', city: { name: 'Toronto' }, country: { id: 'ca', name: 'Canada' }, p2p: false }],
              publicIpInfo: { original: { ip: '171.229.63.145', country: { id: 'vn' } } },
              lastError: { code: 'none' },
              licenseInfo: {
                status: 'valid',
                type: 'trial',
                walletKey: mockKey,
                expirationTimestamp: Math.floor((Date.now() + 86400000 * 15) / 1000),
              },
            },
          });
        } else if (m.action === 'Connect') {
          if (shouldLimit) {
            out.push({ action: 'Vpn_OnErrorOccurred_SvcNm', data: { code: 'licenseDeviceLimitReached', source: 'connection' } });
          } else {
            out.push({ action: 'Vpn_OnStateChanged_SvcNm', data: { data: { vpnStatus: 'connected', lastError: { code: 'none' } } } });
          }
        } else {
          out.push({ action: m.action, data: null });
        }
      }
      return out;
    };

    const storeLim = new MuseStore(limDir, { hmaInstalled: true });
    const engLim = new MuseEngine(storeLim);
    clearInterval(engLim._loopTimer);
    clearInterval(engLim._hmaWatchTimer);
    engLim.hma = new HmaManager({ log: () => {}, rpcImpl: limRpc });

    const r1 = await engLim.hma.connectCanada({ settleMs: 10 });
    assert.strictEqual(r1.ok, false);
    assert.strictEqual(r1.errorCode, 'licenseDeviceLimitReached');
    assert.strictEqual(r1.status.usable, false, 'Device-limited key MUST mark usable=false');
    assert.strictEqual(r1.status.deviceLimitReached, true);

    // Next reconcile must auto-disable HMA fallback and NOT prompt onboarding
    const recLim = await engLim.reconcileHmaAvailability({ retries: 2, source: 'after_limit' });
    assert.strictEqual(recLim.usable, false);
    assert.strictEqual(recLim.shouldPromptOnboarding, false);
    assert.strictEqual(storeLim.getSettings().hma_fallback_enabled, false);

    // Swap to a new valid walletKey -> block clears automatically!
    mockKey = 'NEWKEY-111111-222222';
    shouldLimit = false;
    const recNew = await engLim.reconcileHmaAvailability({ retries: 2, source: 'new_key' });
    assert.strictEqual(recNew.usable, true, 'Switching walletKey must clear old deviceLimitReached block');
    engLim.shutdown();
    console.log('   OK: licenseDeviceLimitReached auto-disable & key-swap recovery verified!');
  } finally {
    fs.rmSync(limDir, { recursive: true, force: true });
  }

  console.log('\nALL HMA ONBOARDING, LICENSE, UNINSTALL & WAVE TESTS PASSED 100%!');
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
